//! Inline interactive REPL for `xlr`.
//!
//! The default interactive mode never enters the alternate screen: all output flows into the
//! native terminal scrollback so normal scrolling, selection and copy/paste keep working. TTY
//! input uses crossterm raw mode behind an RAII guard that always restores the terminal mode,
//! bracketed paste and cursor visibility. Non-TTY stdin (piped) uses a clean line mode that
//! routes slash commands and prompts through the same agent loop and incremental renderer.

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::io::{self, BufRead, IsTerminal, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use crossterm::cursor::{Hide, Show};
use crossterm::event::{
    self, DisableBracketedPaste, EnableBracketedPaste, Event, KeyCode, KeyEvent, KeyEventKind,
    KeyModifiers,
};
use crossterm::execute;
use crossterm::style::ResetColor;
use crossterm::terminal::{disable_raw_mode, enable_raw_mode};
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio_util::sync::CancellationToken;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;
use xlr_core::{
    Agent, AgentConfig, AgentEvent, ApproveFn, Protocol, RunOutcome, ToolCall, Usage,
    build_system_prompt,
};
use xlr_providers::{ProviderConfig, UnifiedProvider};
use xlr_runtime::{
    Config, DestinationFingerprint, McpManager, McpScope, NetworkSettings, PrivacyGrantKind,
    PrivacyLoadOptions, PrivacySessionState, PrivacyStatusSummary, Profile, ResolveConfigOptions,
    ResolvedModelMetadata, ToolRuntime, build_prompt_context_with_privacy,
    compute_destination_fingerprint, format_mcp_activation, list_sessions,
    load_privacy_policy_with_options, normalize_endpoint, resolve_config,
    resolve_model_metadata_for, revoke_project_trust, trust_project,
};

use crate::commands::{
    self, InputRoute, McpCommand, McpServerStatus, McpStatusInfo, ModelCommand, PlanSetting,
    PrivacyCommand, PrivacyGrantTarget, PrivacyStatusInfo, ProviderCommand, SlashCommand,
    StatusInfo,
};
use crate::md::{ControlFilter, MarkdownStream, sanitize_text};
use crate::privacy::PrivacyProvider;
use crate::sessions::{self, SessionPersistence};
use crate::theme;

const MAX_TAIL_LINE_LEN: usize = 8192;
const MIN_TERMINAL_COLS: usize = 20;

pub struct InteractiveOptions {
    pub config: Option<PathBuf>,
    pub profile: Option<String>,
    pub context_window: Option<u64>,
    pub cwd: Option<PathBuf>,
    pub max_turns: usize,
    pub model: Option<String>,
    pub plan: bool,
    pub yes: bool,
    pub privacy: bool,
    pub no_session: bool,
    pub resume: Option<String>,
    pub continue_latest: bool,
}

#[derive(Clone, Debug, Default)]
struct UsageTotals {
    prompt: u64,
    completion: u64,
    cached: u64,
    calls: usize,
}

impl UsageTotals {
    fn add(&mut self, usage: &Usage) {
        self.prompt = self.prompt.saturating_add(usage.prompt_tokens);
        self.completion = self.completion.saturating_add(usage.completion_tokens);
        self.cached = self.cached.saturating_add(usage.cached_tokens.unwrap_or(0));
        self.calls += 1;
    }
}

#[derive(Clone)]
struct ProviderSettings {
    base_url: String,
    api_key: String,
    protocol: Protocol,
    auth_header: Option<String>,
    auth_scheme: Option<String>,
    headers: BTreeMap<String, String>,
    extra_body: serde_json::Map<String, serde_json::Value>,
    network: NetworkSettings,
}

impl ProviderSettings {
    fn from_config(config: &Config) -> Self {
        Self {
            base_url: config.base_url.clone(),
            api_key: config.api_key.clone(),
            protocol: config.protocol,
            auth_header: config.auth_header.clone(),
            auth_scheme: config.auth_scheme.clone(),
            headers: config.headers.clone(),
            extra_body: config.extra_body.clone(),
            network: config.network.clone(),
        }
    }

    fn from_profile(profile: &Profile, network: &NetworkSettings) -> Self {
        Self {
            base_url: profile.base_url.clone(),
            api_key: profile.api_key.clone(),
            protocol: profile.protocol,
            auth_header: profile.auth_header.clone(),
            auth_scheme: profile.auth_scheme.clone(),
            headers: profile.headers.clone(),
            extra_body: profile.extra_body.clone(),
            network: network.clone(),
        }
    }

    fn provider_config(&self, model: &str) -> ProviderConfig {
        ProviderConfig {
            base_url: self.base_url.clone(),
            api_key: self.api_key.clone(),
            model: model.to_string(),
            protocol: self.protocol,
            auth_header: self.auth_header.clone(),
            auth_scheme: self.auth_scheme.clone(),
            headers: self.headers.clone(),
            extra_body: self.extra_body.clone(),
            idle_timeout_ms: self.network.idle_timeout_ms,
            connect_timeout_ms: self.network.connect_timeout_ms,
            post_finish_drain_ms: self.network.post_finish_drain_ms,
            max_retries: self.network.max_retries,
            retry_base_delay_ms: self.network.retry_base_delay_ms,
            retry_max_delay_ms: self.network.retry_max_delay_ms,
            reasoning_effort: None,
            prompt_cache_key: None,
        }
    }
}

fn build_privacy_provider(
    settings: &ProviderSettings,
    model: &str,
    privacy: &Arc<Mutex<PrivacySessionState>>,
    destination: Option<DestinationFingerprint>,
) -> Result<PrivacyProvider<UnifiedProvider>, String> {
    let provider =
        UnifiedProvider::new(settings.provider_config(model)).map_err(|err| err.to_string())?;
    Ok(PrivacyProvider::new(provider, privacy.clone(), destination))
}

fn api_key_option(api_key: &str) -> Option<String> {
    if api_key.is_empty() {
        None
    } else {
        Some(api_key.to_string())
    }
}

struct Session {
    cwd: PathBuf,
    xlr_dir: PathBuf,
    model: String,
    protocol: String,
    provider_settings: ProviderSettings,
    provider_profile: Option<String>,
    profiles: Vec<Profile>,
    explicit_config: bool,
    env_context_window: Option<u64>,
    cli_context_window: Option<u64>,
    model_metadata: ResolvedModelMetadata,
    system: String,
    agent_config: AgentConfig,
    provider: PrivacyProvider<UnifiedProvider>,
    tools: ToolRuntime,
    agent: Agent,
    approver: ApproveFn,
    always_approved: Arc<Mutex<HashSet<String>>>,
    usage: UsageTotals,
    privacy: Arc<Mutex<PrivacySessionState>>,
    destination: Option<DestinationFingerprint>,
    persistence: SessionPersistence,
    mcp: Arc<tokio::sync::Mutex<McpManager>>,
    /// Number of leading `agent.messages()` entries already persisted (or imported on resume).
    persisted_len: usize,
}

impl Session {
    #[allow(clippy::too_many_arguments)]
    fn new(
        cwd: PathBuf,
        xlr_dir: PathBuf,
        model: String,
        provider_settings: ProviderSettings,
        provider_profile: Option<String>,
        profiles: Vec<Profile>,
        explicit_config: bool,
        env_context_window: Option<u64>,
        cli_context_window: Option<u64>,
        model_metadata: ResolvedModelMetadata,
        system: String,
        agent_config: AgentConfig,
        provider: PrivacyProvider<UnifiedProvider>,
        tools: ToolRuntime,
        approver: ApproveFn,
        always_approved: Arc<Mutex<HashSet<String>>>,
        plan_mode: bool,
        privacy: Arc<Mutex<PrivacySessionState>>,
        destination: Option<DestinationFingerprint>,
        persistence: SessionPersistence,
        mcp: Arc<tokio::sync::Mutex<McpManager>>,
    ) -> Self {
        let protocol = provider_settings.protocol.as_str().to_string();
        let agent = Agent::new(Some(system.clone()), agent_config.clone())
            .with_approval(approver.clone())
            .with_plan_mode(plan_mode);
        Self {
            cwd,
            xlr_dir,
            model,
            protocol,
            provider_settings,
            provider_profile,
            profiles,
            explicit_config,
            env_context_window,
            cli_context_window,
            model_metadata,
            system,
            agent_config,
            provider,
            tools,
            agent,
            approver,
            always_approved,
            usage: UsageTotals::default(),
            privacy,
            destination,
            persistence,
            mcp,
            persisted_len: 0,
        }
    }

    fn current_profile(&self) -> Option<&Profile> {
        let name = self.provider_profile.as_deref()?;
        self.profiles.iter().find(|profile| profile.name == name)
    }

    fn clear(&mut self) {
        if let Ok(mut always) = self.always_approved.lock() {
            always.clear();
        }
        self.privacy
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .reset_for_clean_session();
        self.persistence.detach_for_clear();
        self.agent = Agent::new(Some(self.system.clone()), self.agent_config.clone())
            .with_approval(self.approver.clone());
        self.usage = UsageTotals::default();
        self.persisted_len = 0;
    }

    async fn run_turn(
        &mut self,
        prompt: &str,
        cancel: &CancellationToken,
        emit: &mut dyn FnMut(AgentEvent),
    ) -> RunOutcome {
        let start = self.persisted_len.min(self.agent.messages().len());
        let outcome = self
            .agent
            .run(prompt, &self.provider, &self.tools, cancel, emit)
            .await;
        if !outcome.aborted {
            let end = self.agent.messages().len();
            let start = start.min(end);
            let new_messages = self.agent.messages()[start..end].to_vec();
            let committed = self
                .persistence
                .commit_turn(&new_messages, self.privacy.as_ref());
            self.persisted_len += committed;
        }
        outcome
    }

    fn resume(&mut self, id: &str) -> Result<String, String> {
        let resumed = sessions::resolve_resume(&self.cwd, &self.xlr_dir, Some(id), false)?
            .ok_or_else(|| "a session id is required".to_string())?;
        let (messages, persisted_len) =
            sessions::prepare_resumed_messages(resumed.context.messages.clone());
        let privacy_meta = resumed.context.privacy.clone();
        let session_id = resumed.store.id().to_string();
        let storage = if resumed.store.is_legacy_read_only() {
            "v1 read-only"
        } else {
            "v2"
        };
        {
            let mut state = self
                .privacy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            sessions::apply_resumed_privacy(&mut state, privacy_meta.as_ref());
        }
        self.agent.set_messages(messages);
        self.persisted_len = persisted_len;
        self.usage = UsageTotals::default();
        self.persistence.attach_resumed(resumed);
        Ok(commands::format_resumed(
            &session_id,
            storage,
            self.agent.messages().len(),
        ))
    }

    fn privacy_status(&self) -> PrivacyStatusInfo {
        let summary = self
            .privacy
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .status_summary();
        privacy_status_info(&summary)
    }

    async fn mcp_status(&self) -> McpStatusInfo {
        let manager = self.mcp.lock().await;
        let mut servers = Vec::new();
        for server in manager.servers() {
            let active = manager.is_active(&server.name);
            let pid = if active {
                manager.active_pid(&server.name)
            } else {
                None
            };
            let tool_count = if active {
                manager
                    .tools(&server.name)
                    .map(|tools| tools.len())
                    .unwrap_or(0)
            } else {
                0
            };
            servers.push(McpServerStatus {
                name: server.name.clone(),
                scope: match server.scope {
                    McpScope::Global => "global",
                    McpScope::Project => "project",
                },
                disabled: server.disabled,
                untrusted: false,
                pid,
                tool_count,
            });
        }
        for name in manager.untrusted_project_servers() {
            servers.push(McpServerStatus {
                name: name.clone(),
                scope: "project",
                disabled: false,
                untrusted: true,
                pid: None,
                tool_count: 0,
            });
        }
        McpStatusInfo {
            servers,
            warnings: manager.warnings().to_vec(),
        }
    }

    async fn status_info(&self) -> StatusInfo {
        let session_label = {
            let state = self
                .privacy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            self.persistence.status_label(&state)
        };
        let mcp = self.mcp_status().await.summary();
        StatusInfo {
            model: self.model.clone(),
            protocol: self.protocol.clone(),
            provider_profile: self.provider_profile.clone(),
            context_window: self.model_metadata.context_window,
            max_output_tokens: self.model_metadata.max_output_tokens,
            metadata_source: self.model_metadata.source.as_str().to_string(),
            cwd: self.cwd.to_string_lossy().into_owned(),
            session: session_label,
            messages: self.agent.messages().len(),
            plan_mode: self.agent.plan_mode(),
            prompt_tokens: self.usage.prompt,
            completion_tokens: self.usage.completion,
            cached_tokens: self.usage.cached,
            usage_calls: self.usage.calls,
            privacy: Some(self.privacy_status()),
            mcp: Some(mcp),
        }
    }
}

fn privacy_status_info(summary: &PrivacyStatusSummary) -> PrivacyStatusInfo {
    PrivacyStatusInfo {
        privacy_mode: summary.privacy_mode,
        tainted: summary.tainted,
        persistence_frozen: summary.persistence_frozen,
        processing_grant: summary.grants.processing,
        persistence_grant: summary.grants.persistence,
        disclosure_destination: summary.grants.disclosure_destination_id.clone(),
        restricted_path_rule_count: summary.restricted_path_rule_count,
    }
}

struct CommandOutcome {
    output: String,
    exit: bool,
}

fn out(text: String) -> CommandOutcome {
    CommandOutcome {
        output: text,
        exit: false,
    }
}

async fn execute_command(
    session: &mut Session,
    command: SlashCommand,
    cancel: &CancellationToken,
) -> CommandOutcome {
    match command {
        SlashCommand::Help => out(commands::format_help()),
        SlashCommand::Status => out(commands::format_status(&session.status_info().await)),
        SlashCommand::Sessions => match list_sessions(&session.cwd, &session.xlr_dir) {
            Ok(summaries) => out(commands::format_sessions(&summaries)),
            Err(err) => out(format!("sessions: {}\n", clean_label(&err.to_string()))),
        },
        SlashCommand::Resume(id) => match session.resume(&id) {
            Ok(message) => out(message),
            Err(message) => out(format!("resume failed: {}\n", clean_label(&message))),
        },
        SlashCommand::Clear => {
            session.clear();
            out(commands::format_cleared())
        }
        SlashCommand::Plan(setting) => {
            let enabled = match setting {
                PlanSetting::Toggle => !session.agent.plan_mode(),
                PlanSetting::On => true,
                PlanSetting::Off => false,
            };
            session.agent.set_plan_mode(enabled);
            out(commands::format_plan_mode(enabled))
        }
        SlashCommand::Privacy(command) => out(execute_privacy_command(session, command)),
        SlashCommand::Mcp(command) => out(execute_mcp_command(session, command, cancel).await),
        SlashCommand::Provider(command) => out(execute_provider_command(session, command)),
        SlashCommand::Model(command) => out(execute_model_command(session, command)),
        SlashCommand::Exit => CommandOutcome {
            output: String::new(),
            exit: true,
        },
        SlashCommand::Unknown { input } => out(commands::format_unknown_command(&input)),
        SlashCommand::Usage { command } => out(commands::format_usage(command)),
    }
}

async fn execute_mcp_command(
    session: &mut Session,
    command: McpCommand,
    cancel: &CancellationToken,
) -> String {
    match command {
        McpCommand::Usage => commands::format_usage("/mcp"),
        McpCommand::Status => {
            let status = session.mcp_status().await;
            commands::format_mcp_status(&status)
        }
        McpCommand::Trust => match trust_project(&session.cwd, &session.xlr_dir) {
            Ok(entry) => {
                let mut manager = session.mcp.lock().await;
                if let Err(err) = manager.reload() {
                    return format!("mcp trust failed: {}\n", clean_label(&err.to_string()));
                }
                format!("project trusted: {}\n", clean_label(&entry.hash))
            }
            Err(err) => format!("mcp trust failed: {}\n", clean_label(&err.to_string())),
        },
        McpCommand::Untrust => match revoke_project_trust(&session.cwd, &session.xlr_dir) {
            Ok(removed) => {
                let mut manager = session.mcp.lock().await;
                let project_servers: Vec<String> = manager
                    .servers()
                    .iter()
                    .filter(|server| server.scope == McpScope::Project)
                    .map(|server| server.name.clone())
                    .collect();
                for name in project_servers {
                    manager.stop(&name);
                }
                if let Err(err) = manager.reload() {
                    return format!("mcp untrust failed: {}\n", clean_label(&err.to_string()));
                }
                if removed {
                    "project untrusted\n".to_string()
                } else {
                    "project was not trusted\n".to_string()
                }
            }
            Err(err) => format!("mcp untrust failed: {}\n", clean_label(&err.to_string())),
        },
        McpCommand::Activate(server) => {
            let server = server.trim().to_string();
            if server.is_empty() {
                return commands::format_usage("/mcp");
            }
            let restricted = {
                let state = session
                    .privacy
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                match state.check_mcp_server_access(&server) {
                    Ok(restricted) => restricted,
                    Err(denial) => return format!("mcp activate failed: {denial}\n"),
                }
            };
            let result = {
                let mut manager = session.mcp.lock().await;
                manager.activate(&server, cancel).await
            };
            match result {
                Ok(tools) => {
                    if restricted {
                        let mut state = session
                            .privacy
                            .lock()
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        state.freeze_persistence_before_restricted();
                    }
                    format_mcp_activation(&server, &tools)
                }
                Err(err) => format!("mcp activate failed: {}\n", clean_label(&err.to_string())),
            }
        }
        McpCommand::Stop(target) => {
            let target = target.trim().to_string();
            if target.is_empty() {
                return commands::format_usage("/mcp");
            }
            let mut manager = session.mcp.lock().await;
            if target.eq_ignore_ascii_case("all") {
                let active_names: Vec<String> = manager
                    .servers()
                    .iter()
                    .filter(|server| manager.active_pid(&server.name).is_some())
                    .map(|server| server.name.clone())
                    .collect();
                let mut stopped = 0usize;
                for name in active_names {
                    if manager.stop(&name) {
                        stopped += 1;
                    }
                }
                if stopped == 0 {
                    "no active MCP servers\n".to_string()
                } else if stopped == 1 {
                    "stopped 1 MCP server\n".to_string()
                } else {
                    format!("stopped {stopped} MCP servers\n")
                }
            } else if manager.stop(&target) {
                format!("stopped MCP server {}\n", clean_label(&target))
            } else {
                format!("MCP server {} is not active\n", clean_label(&target))
            }
        }
    }
}

fn execute_provider_command(session: &mut Session, command: ProviderCommand) -> String {
    match command {
        ProviderCommand::Usage => commands::format_usage("/provider"),
        ProviderCommand::List => {
            if session.explicit_config {
                return "providers: --config bypasses providers.json profiles\n".to_string();
            }
            let profiles: Vec<commands::ProviderProfileInfo> = session
                .profiles
                .iter()
                .map(|profile| {
                    let endpoint = normalize_endpoint(&profile.base_url)
                        .map(|normalized| normalized.endpoint)
                        .unwrap_or_else(|| "(invalid endpoint)".to_string());
                    commands::ProviderProfileInfo {
                        name: profile.name.clone(),
                        protocol: profile.protocol.as_str().to_string(),
                        endpoint,
                        model: profile.model.clone(),
                        active: session.provider_profile.as_deref() == Some(profile.name.as_str()),
                    }
                })
                .collect();
            commands::format_provider_list(&profiles)
        }
        ProviderCommand::Use(name) => switch_provider(session, &name),
    }
}

fn valid_switch_name(raw: &str) -> Option<&str> {
    let name = raw.trim();
    if name.is_empty()
        || name.contains(['\r', '\n'])
        || name.chars().any(char::is_control)
        || name.chars().any(char::is_whitespace)
    {
        return None;
    }
    Some(name)
}

fn switch_provider(session: &mut Session, raw_name: &str) -> String {
    let Some(name) = valid_switch_name(raw_name) else {
        return "provider switch failed: invalid profile name\n".to_string();
    };
    if session.explicit_config {
        return "provider switch failed: --config bypasses providers.json profiles\n".to_string();
    }
    let Some(profile) = session
        .profiles
        .iter()
        .find(|profile| profile.name == name)
        .cloned()
    else {
        let available: Vec<&str> = session
            .profiles
            .iter()
            .map(|profile| profile.name.as_str())
            .collect();
        let detail = if available.is_empty() {
            "no profiles configured".to_string()
        } else {
            format!("available: {}", available.join(", "))
        };
        return format!(
            "provider switch failed: unknown profile \"{}\" ({detail})\n",
            clean_label(name)
        );
    };
    let mut warning = None;
    let model = match profile
        .model
        .as_deref()
        .map(str::trim)
        .filter(|model| !model.is_empty())
    {
        Some(model) => model.to_string(),
        None => {
            warning = Some(format!(
                "warning: profile \"{}\" has no default model; keeping model \"{}\"\n",
                clean_label(&profile.name),
                clean_label(&session.model)
            ));
            session.model.clone()
        }
    };
    let next_dest = compute_destination_fingerprint(
        &profile.base_url,
        profile.protocol.as_str(),
        &model,
        Some(&profile.name),
    );
    {
        let state = session
            .privacy
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Err(denial) = state.check_destination_switch(next_dest.as_ref()) {
            return format!(
                "provider switch denied: {}: {}\n",
                denial.code, denial.message
            );
        }
    }
    let next_settings =
        ProviderSettings::from_profile(&profile, &session.provider_settings.network);
    let next_provider =
        match build_privacy_provider(&next_settings, &model, &session.privacy, next_dest.clone()) {
            Ok(provider) => provider,
            Err(err) => return format!("provider switch failed: {}\n", clean_label(&err)),
        };
    let metadata = resolve_model_metadata_for(
        &model,
        session.cli_context_window,
        Some(&profile),
        session.env_context_window,
    );
    session.model = model.clone();
    session.protocol = profile.protocol.as_str().to_string();
    session.provider_profile = Some(profile.name.clone());
    session.provider_settings = next_settings;
    session.model_metadata = metadata.clone();
    session.destination = next_dest;
    session.provider = next_provider;
    session.tools.api_key = api_key_option(&session.provider_settings.api_key);
    session.persistence.set_model(model.clone());
    let mut out = format!(
        "provider: {} ({}) · model {}\ncontext:  {} tokens ({})\n",
        clean_label(&profile.name),
        clean_label(profile.protocol.as_str()),
        clean_label(&model),
        metadata.context_window,
        metadata.source.as_str()
    );
    if let Some(warning) = warning {
        out.push_str(&warning);
    }
    out
}

fn model_status_info(session: &Session) -> commands::ModelStatusInfo {
    let profile_models = session
        .current_profile()
        .map(|profile| {
            profile
                .models
                .iter()
                .map(|(name, entry)| commands::ProfileModelInfo {
                    name: name.clone(),
                    context_window: entry.context_window,
                    max_output_tokens: entry.max_output_tokens,
                })
                .collect()
        })
        .unwrap_or_default();
    commands::ModelStatusInfo {
        model: session.model.clone(),
        context_window: session.model_metadata.context_window,
        max_output_tokens: session.model_metadata.max_output_tokens,
        source: session.model_metadata.source.as_str().to_string(),
        active_profile: session.provider_profile.clone(),
        profile_models,
    }
}

fn execute_model_command(session: &mut Session, command: ModelCommand) -> String {
    match command {
        ModelCommand::Usage => commands::format_usage("/model"),
        ModelCommand::List => commands::format_model_status(&model_status_info(session)),
        ModelCommand::Use(name) => switch_model(session, &name),
    }
}

fn switch_model(session: &mut Session, raw_name: &str) -> String {
    let Some(name) = valid_switch_name(raw_name) else {
        return "model switch failed: invalid model name\n".to_string();
    };
    let next_dest = compute_destination_fingerprint(
        &session.provider_settings.base_url,
        session.provider_settings.protocol.as_str(),
        name,
        session.provider_profile.as_deref(),
    );
    {
        let state = session
            .privacy
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Err(denial) = state.check_destination_switch(next_dest.as_ref()) {
            return format!("model switch denied: {}: {}\n", denial.code, denial.message);
        }
    }
    let next_provider = match build_privacy_provider(
        &session.provider_settings,
        name,
        &session.privacy,
        next_dest.clone(),
    ) {
        Ok(provider) => provider,
        Err(err) => return format!("model switch failed: {}\n", clean_label(&err)),
    };
    let metadata = resolve_model_metadata_for(
        name,
        session.cli_context_window,
        session.current_profile(),
        session.env_context_window,
    );
    session.model = name.to_string();
    session.destination = next_dest;
    session.provider = next_provider;
    session.model_metadata = metadata.clone();
    session.persistence.set_model(name.to_string());
    let mut out = format!(
        "model:    {}\ncontext:  {} tokens ({})\n",
        clean_label(name),
        metadata.context_window,
        metadata.source.as_str()
    );
    if let Some(max) = metadata.max_output_tokens {
        out.push_str(&format!("max output: {max}\n"));
    }
    out
}

fn clean_label(text: &str) -> String {
    sanitize_text(text)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn execute_privacy_command(session: &mut Session, command: PrivacyCommand) -> String {
    match command {
        PrivacyCommand::Status => commands::format_privacy_status(&session.privacy_status()),
        PrivacyCommand::On => {
            let result = session
                .privacy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .set_privacy_mode(true);
            match result {
                Ok(()) => "privacy mode: on\n".to_string(),
                Err(denial) => format!("privacy: {denial}\n"),
            }
        }
        PrivacyCommand::Off => {
            let result = session
                .privacy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .set_privacy_mode(false);
            match result {
                Ok(()) => "privacy mode: off\n".to_string(),
                Err(denial) => format!("privacy: {denial}\n"),
            }
        }
        PrivacyCommand::Grant(target) => {
            let destination = session.destination.clone();
            let mut state = session
                .privacy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match target {
                PrivacyGrantTarget::Processing => {
                    state.grant_processing();
                    "privacy grant: processing\n".to_string()
                }
                PrivacyGrantTarget::Persistence => {
                    state.grant_persistence();
                    "privacy grant: persistence\n".to_string()
                }
                PrivacyGrantTarget::Disclosure => match destination {
                    Some(destination) => {
                        state.grant_disclosure(&destination);
                        format!(
                            "privacy grant: disclosure bound to {} ({})\n",
                            clean_label(&destination.id),
                            clean_label(&destination.hash)
                        )
                    }
                    None => format!(
                        "privacy: {}: outbound destination is unknown; cannot bind disclosure grant\n",
                        xlr_runtime::PrivacyErrorCode::PrivacyDestinationUnknown
                    ),
                },
            }
        }
        PrivacyCommand::Revoke(kind) => {
            let mut state = session
                .privacy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let label = match kind {
                None => {
                    state.revoke(None);
                    "all"
                }
                Some(PrivacyGrantTarget::Processing) => {
                    state.revoke(Some(PrivacyGrantKind::Processing));
                    "processing"
                }
                Some(PrivacyGrantTarget::Persistence) => {
                    state.revoke(Some(PrivacyGrantKind::Persistence));
                    "persistence"
                }
                Some(PrivacyGrantTarget::Disclosure) => {
                    state.revoke(Some(PrivacyGrantKind::Disclosure));
                    "disclosure"
                }
            };
            format!("privacy revoke: {label}\n")
        }
        PrivacyCommand::Usage => commands::format_usage("/privacy"),
    }
}

/// Resolve cwd/config/provider/tools and run either the TTY REPL or the non-TTY line mode.
pub async fn run_interactive(options: InteractiveOptions) -> i32 {
    let cwd = match crate::resolve_cwd(options.cwd.as_deref()) {
        Ok(cwd) => cwd,
        Err(message) => return setup_error(&message, 2),
    };
    let loaded = match resolve_config(
        &ResolveConfigOptions::new(&cwd)
            .with_config(options.config.clone())
            .with_profile(options.profile.clone())
            .with_context_window(options.context_window),
    ) {
        Ok(loaded) => loaded,
        Err(err) => return setup_error(&err.to_string(), 1),
    };
    let xlr_dir = loaded.xlr_dir.clone();
    let policy = match load_privacy_policy_with_options(
        &cwd,
        &loaded.xlr_dir,
        PrivacyLoadOptions {
            force_privacy_mode: options.privacy,
        },
    ) {
        Ok(policy) => policy,
        Err(err) => return setup_error(&err.to_string(), 1),
    };
    let protected_paths = loaded.protected_paths(&cwd);
    let mut privacy_state = PrivacySessionState::new(&cwd, policy, &protected_paths);
    let resumed = match sessions::resolve_resume(
        &cwd,
        &xlr_dir,
        options.resume.as_deref(),
        options.continue_latest,
    ) {
        Ok(resumed) => resumed,
        Err(message) => return setup_error(&message, 1),
    };
    if let Some(session) = &resumed {
        sessions::apply_resumed_privacy(&mut privacy_state, session.context.privacy.as_ref());
    }
    let model = options
        .model
        .clone()
        .unwrap_or_else(|| loaded.config.model.clone());
    let provider_settings = ProviderSettings::from_config(&loaded.config);
    let provider_profile = loaded.active_profile.clone();
    let profiles = loaded.profiles.clone();
    let explicit_config = options.config.is_some();
    let env_context_window = loaded.env_context_window;
    let cli_context_window = options.context_window;
    let model_metadata = resolve_model_metadata_for(
        &model,
        cli_context_window,
        loaded.profile_ref(),
        env_context_window,
    );
    let destination = compute_destination_fingerprint(
        &loaded.config.base_url,
        loaded.config.protocol.as_str(),
        &model,
        loaded.active_profile.as_deref(),
    );
    let mcp_manager = crate::load_mcp_manager(&cwd, &xlr_dir);
    let mcp_index = crate::mcp_prompt_index(&mcp_manager, &privacy_state, destination.as_ref());
    let mcp = Arc::new(tokio::sync::Mutex::new(mcp_manager));
    let mcp_for_session = mcp.clone();
    let code = async move {
        let mut prompt_context =
            match build_prompt_context_with_privacy(&cwd, &loaded.xlr_dir, Some(&privacy_state)) {
                Ok(context) => context,
                Err(err) => return setup_error(&err, 1),
            };
        prompt_context.mcp_index = mcp_index;
        let system = build_system_prompt(&prompt_context);
        let mut persistence = SessionPersistence::new(
            cwd.clone(),
            xlr_dir.clone(),
            model.clone(),
            options.no_session,
        );
        let (resumed_messages, resumed_persisted_len) = resumed
            .as_ref()
            .map(|session| sessions::prepare_resumed_messages(session.context.messages.clone()))
            .unwrap_or_default();
        if let Some(session) = resumed {
            persistence.attach_resumed(session);
        }
        let privacy = Arc::new(Mutex::new(privacy_state));
        let provider =
            match build_privacy_provider(&provider_settings, &model, &privacy, destination.clone())
            {
                Ok(provider) => provider,
                Err(err) => return setup_error(&err, 1),
            };
        let api_key = api_key_option(&provider_settings.api_key);
        let tools = ToolRuntime::new(cwd.clone(), protected_paths, api_key)
            .with_privacy(privacy.clone())
            .with_mcp(mcp_for_session.clone());
        let agent_config = AgentConfig {
            max_turns: options.max_turns,
            recover_on_length: true,
        };
        let stdin_tty = io::stdin().is_terminal();
        let stdout_tty = io::stdout().is_terminal();
        let tty = stdin_tty && stdout_tty;
        let router = Arc::new(ApprovalRouter::default());
        let always_approved = Arc::new(Mutex::new(HashSet::new()));
        let approver: ApproveFn = if options.yes {
            Arc::new(|_, _| Ok(()))
        } else if tty {
            let always = always_approved.clone();
            let router = router.clone();
            let color = !theme::no_color(true);
            Arc::new(move |call, _args| prompt_tty_approval(call, &always, &router, color))
        } else {
            Arc::new(|_, _| Err(crate::DENY_HINT.to_string()))
        };
        let mut session = Session::new(
            cwd,
            xlr_dir,
            model,
            provider_settings,
            provider_profile,
            profiles,
            explicit_config,
            env_context_window,
            cli_context_window,
            model_metadata,
            system,
            agent_config,
            provider,
            tools,
            approver,
            always_approved,
            options.plan,
            privacy,
            destination,
            persistence,
            mcp_for_session,
        );
        if !resumed_messages.is_empty() {
            session.agent.set_messages(resumed_messages);
        }
        session.persisted_len = resumed_persisted_len;
        if tty {
            run_tty(&mut session, router).await
        } else {
            run_line_mode(&mut session).await
        }
    }
    .await;
    mcp.lock().await.shutdown_all();
    code
}

fn setup_error(message: &str, code: i32) -> i32 {
    let mut stderr = io::stderr().lock();
    let _ = writeln!(stderr, "Error: {message}");
    let _ = stderr.flush();
    code
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure line editor

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EditorKey {
    Char(char),
    Paste(String),
    Backspace,
    Delete,
    Left,
    Right,
    Home,
    End,
    Up,
    Down,
    Enter,
    CtrlA,
    CtrlE,
    CtrlC,
    CtrlD,
    CtrlU,
    CtrlW,
    Escape,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum EditorEvent {
    None,
    Submit(String),
    Cleared,
    ExitArmed,
    Exit,
    Abort,
}

#[derive(Clone, Debug, Default)]
pub struct LineEditor {
    buffer: String,
    cursor: usize,
    history: Vec<String>,
    history_index: Option<usize>,
    draft: String,
    ctrl_c_armed: bool,
    busy: bool,
}

fn prev_boundary(text: &str, index: usize) -> usize {
    text[..index]
        .grapheme_indices(true)
        .next_back()
        .map(|(position, _)| position)
        .unwrap_or(0)
}

fn next_boundary(text: &str, index: usize) -> usize {
    text[index..]
        .grapheme_indices(true)
        .next()
        .map(|(position, grapheme)| index + position + grapheme.len())
        .unwrap_or(text.len())
}

fn sanitize_paste(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    sanitize_text(&normalized).replace('\t', "    ")
}

impl LineEditor {
    pub fn new() -> Self {
        Self::default()
    }

    #[allow(dead_code)]
    pub fn with_history(history: Vec<String>) -> Self {
        Self {
            history,
            ..Self::default()
        }
    }

    #[allow(dead_code)]
    pub fn buffer(&self) -> &str {
        &self.buffer
    }

    #[allow(dead_code)]
    pub fn cursor_position(&self) -> usize {
        self.cursor
    }

    /// Display width of the text before the cursor, treating pasted newlines as one column
    /// (matching `display_single_line`, which renders them as spaces). Width is measured per
    /// extended grapheme cluster so combining marks, flags and ZWJ emoji stay one unit.
    pub fn cursor_col(&self) -> usize {
        self.buffer[..self.cursor]
            .graphemes(true)
            .map(|grapheme| {
                if grapheme == "\n" {
                    1
                } else {
                    let display: String = grapheme
                        .chars()
                        .map(|ch| if ch == '\n' { ' ' } else { ch })
                        .collect();
                    UnicodeWidthStr::width(display.as_str())
                }
            })
            .sum()
    }

    pub fn display_single_line(&self) -> String {
        self.buffer
            .chars()
            .map(|ch| if ch == '\n' { ' ' } else { ch })
            .collect()
    }

    #[allow(dead_code)]
    pub fn history(&self) -> &[String] {
        &self.history
    }

    pub fn set_busy(&mut self, busy: bool) {
        if self.busy != busy {
            self.busy = busy;
            self.ctrl_c_armed = false;
        }
    }

    #[allow(dead_code)]
    pub fn clear(&mut self) {
        self.reset_input();
        self.ctrl_c_armed = false;
    }

    fn reset_input(&mut self) {
        self.buffer.clear();
        self.cursor = 0;
        self.history_index = None;
        self.draft.clear();
    }

    fn insert_str(&mut self, text: &str) {
        self.buffer.insert_str(self.cursor, text);
        self.cursor += text.len();
    }

    fn delete_word_back(&mut self) {
        let mut start = self.cursor;
        while start > 0 {
            let prev = prev_boundary(&self.buffer, start);
            let grapheme = &self.buffer[prev..start];
            if grapheme.chars().all(char::is_whitespace) {
                start = prev;
            } else {
                break;
            }
        }
        while start > 0 {
            let prev = prev_boundary(&self.buffer, start);
            let grapheme = &self.buffer[prev..start];
            if grapheme.chars().all(char::is_whitespace) {
                break;
            }
            start = prev;
        }
        if start < self.cursor {
            self.buffer.drain(start..self.cursor);
            self.cursor = start;
        }
    }

    fn history_prev(&mut self) {
        if self.history.is_empty() {
            return;
        }
        let next_index = match self.history_index {
            None => {
                self.draft = self.buffer.clone();
                self.history.len() - 1
            }
            Some(0) => return,
            Some(index) => index - 1,
        };
        self.history_index = Some(next_index);
        self.buffer = self.history[next_index].clone();
        self.cursor = self.buffer.len();
    }

    fn history_next(&mut self) {
        let Some(index) = self.history_index else {
            return;
        };
        if index + 1 < self.history.len() {
            let next = index + 1;
            self.history_index = Some(next);
            self.buffer = self.history[next].clone();
        } else {
            self.history_index = None;
            self.buffer = std::mem::take(&mut self.draft);
        }
        self.cursor = self.buffer.len();
    }

    pub fn handle_key(&mut self, key: EditorKey) -> EditorEvent {
        if self.busy {
            return match key {
                EditorKey::CtrlC => {
                    if self.ctrl_c_armed {
                        self.ctrl_c_armed = false;
                        EditorEvent::Exit
                    } else {
                        self.ctrl_c_armed = true;
                        EditorEvent::Abort
                    }
                }
                _ => EditorEvent::None,
            };
        }
        if !matches!(key, EditorKey::CtrlC) {
            self.ctrl_c_armed = false;
        }
        match key {
            EditorKey::Escape => EditorEvent::None,
            EditorKey::Char(ch) => {
                if !ch.is_control() {
                    let mut encoded = [0u8; 4];
                    self.insert_str(ch.encode_utf8(&mut encoded));
                }
                EditorEvent::None
            }
            EditorKey::Paste(text) => {
                let cleaned = sanitize_paste(&text);
                if !cleaned.is_empty() {
                    self.insert_str(&cleaned);
                }
                EditorEvent::None
            }
            EditorKey::Backspace => {
                if self.cursor > 0 {
                    let prev = prev_boundary(&self.buffer, self.cursor);
                    self.buffer.drain(prev..self.cursor);
                    self.cursor = prev;
                }
                EditorEvent::None
            }
            EditorKey::Delete => {
                if self.cursor < self.buffer.len() {
                    let next = next_boundary(&self.buffer, self.cursor);
                    self.buffer.drain(self.cursor..next);
                }
                EditorEvent::None
            }
            EditorKey::Left => {
                if self.cursor > 0 {
                    self.cursor = prev_boundary(&self.buffer, self.cursor);
                }
                EditorEvent::None
            }
            EditorKey::Right => {
                if self.cursor < self.buffer.len() {
                    self.cursor = next_boundary(&self.buffer, self.cursor);
                }
                EditorEvent::None
            }
            EditorKey::Home | EditorKey::CtrlA => {
                self.cursor = 0;
                EditorEvent::None
            }
            EditorKey::End | EditorKey::CtrlE => {
                self.cursor = self.buffer.len();
                EditorEvent::None
            }
            EditorKey::CtrlU => {
                self.buffer.drain(0..self.cursor);
                self.cursor = 0;
                EditorEvent::None
            }
            EditorKey::CtrlW => {
                self.delete_word_back();
                EditorEvent::None
            }
            EditorKey::Up => {
                self.history_prev();
                EditorEvent::None
            }
            EditorKey::Down => {
                self.history_next();
                EditorEvent::None
            }
            EditorKey::Enter => {
                let text = self.buffer.clone();
                if text.trim().is_empty() {
                    self.reset_input();
                    return EditorEvent::None;
                }
                if self.history.last().map(String::as_str) != Some(text.as_str()) {
                    self.history.push(text.clone());
                }
                self.reset_input();
                self.ctrl_c_armed = false;
                EditorEvent::Submit(text)
            }
            EditorKey::CtrlC => {
                if !self.buffer.is_empty() {
                    self.reset_input();
                    self.ctrl_c_armed = true;
                    EditorEvent::Cleared
                } else if self.ctrl_c_armed {
                    self.ctrl_c_armed = false;
                    EditorEvent::Exit
                } else {
                    self.ctrl_c_armed = true;
                    EditorEvent::ExitArmed
                }
            }
            EditorKey::CtrlD => {
                if self.buffer.is_empty() {
                    EditorEvent::Exit
                } else {
                    if self.cursor < self.buffer.len() {
                        let next = next_boundary(&self.buffer, self.cursor);
                        self.buffer.drain(self.cursor..next);
                    }
                    EditorEvent::None
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure live shell tail ring buffer, activity indicator, approval helper

/// Ring buffer keeping the last `limit` sanitized lines of running command output.
#[derive(Clone, Debug)]
pub struct TailBuffer {
    limit: usize,
    completed: VecDeque<String>,
    partial: String,
    filter: ControlFilter,
    carry_cr: bool,
    capture_live: bool,
    live_lines: Vec<String>,
}

impl TailBuffer {
    pub fn new(limit: usize) -> Self {
        Self {
            limit: limit.max(1),
            completed: VecDeque::new(),
            partial: String::new(),
            filter: ControlFilter::new(),
            carry_cr: false,
            capture_live: false,
            live_lines: Vec::new(),
        }
    }

    /// Reset and begin capturing completed lines for incremental live rendering.
    pub fn begin_live(&mut self) {
        self.clear();
        self.capture_live = true;
    }

    pub fn take_live_lines(&mut self) -> Vec<String> {
        std::mem::take(&mut self.live_lines)
    }

    pub fn partial(&self) -> &str {
        &self.partial
    }

    fn push_completed(&mut self, line: String) {
        if self.capture_live {
            self.live_lines.push(line.clone());
        }
        if self.completed.len() == self.limit {
            self.completed.pop_front();
        }
        self.completed.push_back(line);
    }

    fn push_clean_char(&mut self, ch: char) {
        if ch == '\n' {
            let line = std::mem::take(&mut self.partial);
            self.push_completed(line);
            return;
        }
        self.partial.push(ch);
        if self.partial.len() > MAX_TAIL_LINE_LEN {
            let mut cut = self.partial.len() - MAX_TAIL_LINE_LEN;
            while cut < self.partial.len() && !self.partial.is_char_boundary(cut) {
                cut += 1;
            }
            self.partial.drain(..cut);
        }
    }

    pub fn push_chunk(&mut self, chunk: &str) {
        for ch in chunk.chars() {
            if self.carry_cr {
                self.carry_cr = false;
                if ch == '\n' {
                    if let Some(clean) = self.filter.feed('\n') {
                        self.push_clean_char(clean);
                    }
                    continue;
                }
                if let Some(clean) = self.filter.feed('\r') {
                    self.push_clean_char(clean);
                }
            }
            if ch == '\r' {
                self.carry_cr = true;
                continue;
            }
            if let Some(clean) = self.filter.feed(ch) {
                self.push_clean_char(clean);
            }
        }
    }

    #[allow(dead_code)]
    pub fn push_line(&mut self, line: &str) {
        self.push_chunk(line);
        self.push_chunk("\n");
    }

    /// Up to the last `limit` lines, including the current partial line when non-empty.
    pub fn snapshot(&self) -> Vec<String> {
        let mut lines: Vec<String> = self.completed.iter().cloned().collect();
        if !self.partial.is_empty() {
            lines.push(self.partial.clone());
            if lines.len() > self.limit {
                lines.remove(0);
            }
        }
        lines
    }

    #[allow(dead_code)]
    pub fn render(&self) -> String {
        self.snapshot().join("\n")
    }

    #[allow(dead_code)]
    pub fn flush_partial(&mut self) {
        if !self.partial.is_empty() {
            let line = std::mem::take(&mut self.partial);
            self.push_completed(line);
        }
        self.filter.reset();
        self.carry_cr = false;
    }

    pub fn clear(&mut self) {
        self.completed.clear();
        self.partial.clear();
        self.filter.reset();
        self.carry_cr = false;
        self.capture_live = false;
        self.live_lines.clear();
    }
}

/// Feed one live shell chunk through the persistent tail state and return only newly visible
/// sanitized rows: completed lines first, then any appended partial-line delta.
fn live_tail_rows(tail: &mut TailBuffer, partial_emitted: &mut String, chunk: &str) -> Vec<String> {
    if chunk.is_empty() {
        return Vec::new();
    }
    tail.push_chunk(chunk);
    let mut rows = Vec::new();
    for line in tail.take_live_lines() {
        let remainder = if !partial_emitted.is_empty() && line.starts_with(partial_emitted.as_str())
        {
            line[partial_emitted.len()..].to_string()
        } else {
            line
        };
        partial_emitted.clear();
        if !remainder.is_empty() {
            rows.push(remainder);
        }
    }
    let partial = tail.partial().to_string();
    if !partial.is_empty() {
        if partial.starts_with(partial_emitted.as_str()) {
            if partial.len() > partial_emitted.len() {
                let delta = partial[partial_emitted.len()..].to_string();
                if !delta.is_empty() {
                    rows.push(delta);
                }
                *partial_emitted = partial;
            }
        } else {
            rows.push(partial.clone());
            *partial_emitted = partial;
        }
    }
    rows
}

/// Emit any still-unemitted trailing partial delta once when the tool ends.
fn flush_live_tail(tail: &mut TailBuffer, partial_emitted: &mut String) -> Vec<String> {
    let mut rows = Vec::new();
    let partial = tail.partial().to_string();
    if !partial.is_empty() {
        if partial.starts_with(partial_emitted.as_str()) {
            if partial.len() > partial_emitted.len() {
                let delta = partial[partial_emitted.len()..].to_string();
                if !delta.is_empty() {
                    rows.push(delta);
                }
            }
        } else {
            rows.push(partial);
        }
    }
    partial_emitted.clear();
    rows
}

#[derive(Clone, Debug, Default)]
pub struct ActivityIndicator {
    label: Option<String>,
    frame: usize,
}

fn truncate_chars(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut out: String = text.chars().take(limit.saturating_sub(1)).collect();
    out.push('…');
    out
}

impl ActivityIndicator {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set(&mut self, label: &str) {
        let clean = sanitize_text(label)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let clean = truncate_chars(&clean, 80);
        self.label = if clean.is_empty() { None } else { Some(clean) };
    }

    pub fn clear(&mut self) {
        self.label = None;
    }

    #[allow(dead_code)]
    pub fn active(&self) -> bool {
        self.label.is_some()
    }

    pub fn tick(&mut self) {
        self.frame = self.frame.wrapping_add(1);
    }

    pub fn render(&self, color: bool) -> String {
        match &self.label {
            Some(label) => theme::activity_row(label, self.frame, color),
            None => String::new(),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApprovalChoice {
    Yes,
    No,
    Always,
}

/// Parse one approval answer. Empty input is always `No` so it can never run a tool.
pub fn parse_approval(input: &str) -> Option<ApprovalChoice> {
    match input.trim().to_ascii_lowercase().as_str() {
        "y" | "yes" => Some(ApprovalChoice::Yes),
        "" | "n" | "no" => Some(ApprovalChoice::No),
        "a" | "always" => Some(ApprovalChoice::Always),
        _ => None,
    }
}

/// Parse one TTY key as an approval answer. Esc, Ctrl+C and Enter all fail closed to `No`.
pub fn parse_approval_key(key: &EditorKey) -> Option<ApprovalChoice> {
    match key {
        EditorKey::Char(ch) => parse_approval(&ch.to_string()),
        EditorKey::Enter | EditorKey::Escape | EditorKey::CtrlC => Some(ApprovalChoice::No),
        _ => None,
    }
}

enum ApprovalInput {
    Key(EditorKey),
    Cancelled,
}

/// Routes raw TTY keys to an active approval prompt instead of the line editor, so queued text
/// and approval input can never mix. `abort_pending` wakes a blocked prompt on signals or EOF.
#[derive(Default)]
struct ApprovalRouter {
    sender: Mutex<Option<std::sync::mpsc::Sender<ApprovalInput>>>,
    aborted: AtomicBool,
}

impl ApprovalRouter {
    fn install(&self) -> std::sync::mpsc::Receiver<ApprovalInput> {
        let (tx, rx) = std::sync::mpsc::channel();
        let mut guard = self
            .sender
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.is_aborted() {
            let _ = tx.send(ApprovalInput::Cancelled);
        }
        *guard = Some(tx);
        rx
    }

    fn clear(&self) {
        let mut guard = self
            .sender
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = None;
    }

    fn abort_pending(&self) {
        self.aborted.store(true, Ordering::SeqCst);
        let guard = self
            .sender
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send(ApprovalInput::Cancelled);
        }
    }

    fn is_aborted(&self) -> bool {
        self.aborted.load(Ordering::SeqCst)
    }

    /// Returns true when the key was consumed by an active approval prompt.
    fn route_key(&self, key: &EditorKey) -> bool {
        let guard = self
            .sender
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(tx) = guard.as_ref() {
            if !self.is_aborted() {
                let _ = tx.send(ApprovalInput::Key(key.clone()));
            }
            true
        } else {
            false
        }
    }
}

struct ApprovalRouteGuard<'a> {
    router: &'a ApprovalRouter,
}

impl Drop for ApprovalRouteGuard<'_> {
    fn drop(&mut self) {
        self.router.clear();
    }
}

/// Shared TTY signal/cancellation state so a signal immediately wakes a blocked approval prompt
/// and cancels the in-flight turn instead of waiting for the event loop.
struct TtyControl {
    router: Arc<ApprovalRouter>,
    signal_received: AtomicBool,
    current_cancel: Mutex<Option<CancellationToken>>,
}

impl TtyControl {
    fn new(router: Arc<ApprovalRouter>) -> Self {
        Self {
            router,
            signal_received: AtomicBool::new(false),
            current_cancel: Mutex::new(None),
        }
    }

    fn on_signal(&self) {
        self.signal_received.store(true, Ordering::SeqCst);
        let token = self
            .current_cancel
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        if let Some(token) = token {
            token.cancel();
        }
        self.router.abort_pending();
    }

    fn signal_received(&self) -> bool {
        self.signal_received.load(Ordering::SeqCst)
    }

    fn set_current_cancel(&self, token: Option<CancellationToken>) {
        *self
            .current_cancel
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = token;
    }
}

/// Prompt inline in the TTY and block until the user chooses `y`, `n`/Esc/Ctrl+C, or `a`.
fn prompt_tty_approval(
    call: &ToolCall,
    always: &Mutex<HashSet<String>>,
    router: &ApprovalRouter,
    color: bool,
) -> Result<(), String> {
    if router.is_aborted() {
        return Err("aborted".to_string());
    }
    let name = call.function.name.as_str();
    if always
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .contains(name)
    {
        return if router.is_aborted() {
            Err("aborted".to_string())
        } else {
            Ok(())
        };
    }
    let detail = tool_arg_text(call);
    let prompt = format_approval_prompt(name, &detail, true, color);
    let receiver = router.install();
    let _guard = ApprovalRouteGuard { router };
    let mut out = io::stdout();
    let _ = write_crlf(&mut out, &format!("\n{prompt} "));
    let choice = loop {
        match receiver.recv() {
            Ok(ApprovalInput::Cancelled) | Err(_) => {
                let _ = write_crlf(&mut out, "\n");
                return Err("aborted".to_string());
            }
            Ok(ApprovalInput::Key(key)) => {
                if router.is_aborted() {
                    let _ = write_crlf(&mut out, "\n");
                    return Err("aborted".to_string());
                }
                if let Some(choice) = parse_approval_key(&key) {
                    break choice;
                }
            }
        }
    };
    let _ = write_crlf(&mut out, "\n");
    if router.is_aborted() {
        return Err("aborted".to_string());
    }
    match choice {
        ApprovalChoice::Yes => {
            if router.is_aborted() {
                Err("aborted".to_string())
            } else {
                Ok(())
            }
        }
        ApprovalChoice::No => Err(String::new()),
        ApprovalChoice::Always => {
            if router.is_aborted() {
                return Err("aborted".to_string());
            }
            always
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .insert(name.to_string());
            if router.is_aborted() {
                Err("aborted".to_string())
            } else {
                Ok(())
            }
        }
    }
}

/// Clean one-line approval prompt: `Allow <tool>: <detail>? [y/n/a]`.
pub fn format_approval_prompt(tool: &str, detail: &str, alwaysable: bool, color: bool) -> String {
    let clean = |text: &str| {
        sanitize_text(text)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let tool = clean(tool);
    let detail = truncate_chars(&clean(detail), 60);
    let choices = if alwaysable { "[y/n/a]" } else { "[y/n]" };
    let question = if detail.is_empty() {
        format!("Allow {tool}? {choices}")
    } else {
        format!("Allow {tool}: {detail}? {choices}")
    };
    if theme::no_color(color) {
        return question;
    }
    let tool_part = theme::bold(&tool, color);
    let choices_part = theme::accent(choices, color);
    if detail.is_empty() {
        format!("Allow {tool_part}? {choices_part}")
    } else {
        format!("Allow {tool_part}: {detail}? {choices_part}")
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Turn rendering (incremental Markdown + tool/status lines)

struct TurnUi {
    out: io::Stdout,
    crlf: bool,
    color: bool,
    md: MarkdownStream,
    activity: ActivityIndicator,
    tail: TailBuffer,
    tail_call: Option<String>,
    tail_partial_emitted: String,
    live_streamed: bool,
    usage: UsageTotals,
    live_cols: Option<Arc<AtomicUsize>>,
    applied_cols: usize,
}

impl TurnUi {
    fn new(color: bool, cols: usize, crlf: bool) -> Self {
        Self {
            out: io::stdout(),
            crlf,
            color,
            md: MarkdownStream::new(color, cols),
            activity: ActivityIndicator::new(),
            tail: TailBuffer::new(3),
            tail_call: None,
            tail_partial_emitted: String::new(),
            live_streamed: false,
            usage: UsageTotals::default(),
            live_cols: None,
            applied_cols: cols,
        }
    }

    fn with_live_cols(mut self, live_cols: Arc<AtomicUsize>) -> Self {
        self.live_cols = Some(live_cols);
        self
    }

    fn sync_cols(&mut self) {
        if let Some(shared) = &self.live_cols {
            let cols = shared.load(Ordering::Relaxed);
            if cols != self.applied_cols {
                self.md.set_cols(cols);
                self.applied_cols = cols;
            }
        }
    }

    /// Finish any open Markdown line before writing a tool/status/error row, so rows never glue
    /// onto streaming prose that had no trailing newline yet.
    fn flush_markdown_line(&mut self) {
        let tail = self.md.flush();
        if !tail.is_empty() {
            self.write_text(&tail);
            if !tail.ends_with('\n') {
                self.write_text("\n");
            }
        }
    }

    fn write_text(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.crlf {
            let _ = write_crlf(&mut self.out, text);
        } else {
            let _ = write_plain(&mut self.out, text);
        }
    }

    fn write_tail_rows(&mut self, rows: &[String]) {
        let rail = theme::dim("│", self.color);
        for row in rows {
            if !row.is_empty() {
                self.write_text(&format!("  {rail} {row}\n"));
            }
        }
    }

    fn handle_event(&mut self, event: AgentEvent) {
        self.sync_cols();
        match event {
            AgentEvent::Text { delta } => {
                let rendered = self.md.push(&delta);
                self.write_text(&rendered);
            }
            AgentEvent::Reasoning { .. } => {}
            AgentEvent::ToolStart { call } => {
                self.flush_markdown_line();
                if call.function.name == "shell" {
                    self.tail.begin_live();
                    self.tail_partial_emitted.clear();
                    self.tail_call = Some(call.id.clone());
                    self.live_streamed = false;
                } else {
                    self.tail_call = None;
                    self.tail_partial_emitted.clear();
                }
                let label = format_tool_activity(&call);
                self.activity.set(&label);
                self.activity.tick();
                let row = self.activity.render(self.color);
                if !row.is_empty() {
                    self.write_text(&row);
                    self.write_text("\n");
                }
            }
            AgentEvent::ToolOutput { call_id, chunk } => {
                if self.tail_call.as_deref() != Some(call_id.as_str()) || chunk.is_empty() {
                    return;
                }
                let rows = live_tail_rows(&mut self.tail, &mut self.tail_partial_emitted, &chunk);
                if !rows.is_empty() {
                    self.live_streamed = true;
                    self.write_tail_rows(&rows);
                }
            }
            AgentEvent::ToolEnd {
                call,
                result,
                error,
            } => {
                self.flush_markdown_line();
                self.activity.clear();
                if call.function.name == "shell" {
                    let mut streamed = self.live_streamed;
                    let flush_rows =
                        flush_live_tail(&mut self.tail, &mut self.tail_partial_emitted);
                    if !flush_rows.is_empty() {
                        streamed = true;
                        self.write_tail_rows(&flush_rows);
                    }
                    self.tail_call = None;
                    self.live_streamed = false;
                    self.tail.clear();
                    self.tail.push_chunk(&result);
                    let lines = self.tail.snapshot();
                    if error {
                        let last = lines
                            .last()
                            .cloned()
                            .unwrap_or_else(|| "failed".to_string());
                        let clean = truncate_chars(
                            &sanitize_text(&last)
                                .split_whitespace()
                                .collect::<Vec<_>>()
                                .join(" "),
                            120,
                        );
                        let row = format!(
                            "{} {}",
                            theme::error("✗", self.color),
                            theme::error(&clean, self.color)
                        );
                        self.write_text(&row);
                        self.write_text("\n");
                    } else if !streamed {
                        let start = lines.len().saturating_sub(3);
                        let rail = theme::dim("│", self.color);
                        for line in &lines[start..] {
                            self.write_text(&format!("  {rail} {line}\n"));
                        }
                    }
                } else if error {
                    let clean = truncate_chars(
                        &sanitize_text(&result)
                            .split_whitespace()
                            .collect::<Vec<_>>()
                            .join(" "),
                        120,
                    );
                    let row = format!(
                        "{} {}",
                        theme::error("✗", self.color),
                        theme::error(&clean, self.color)
                    );
                    self.write_text(&row);
                    self.write_text("\n");
                }
            }
            AgentEvent::Usage { usage } => self.usage.add(&usage),
            AgentEvent::Error { message } => {
                self.flush_markdown_line();
                let clean = sanitize_text(&message)
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                let row = format!("{} {}\n", theme::error("Error:", self.color), clean);
                self.write_text(&row);
            }
            AgentEvent::End => {}
        }
    }

    fn finish(&mut self) {
        self.sync_cols();
        let tail = self.md.flush();
        self.write_text(&tail);
    }
}

fn tool_arg_text(call: &ToolCall) -> String {
    let key = match call.function.name.as_str() {
        "shell" => "command",
        "read" | "write" | "edit" => "path",
        "search" | "glob" => "pattern",
        "web" => "url",
        "mcp" => "server",
        _ => "",
    };
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&call.function.arguments)
        && !key.is_empty()
        && let Some(text) = value.get(key).and_then(|item| item.as_str())
    {
        return text.to_string();
    }
    call.function.arguments.clone()
}

fn format_tool_activity(call: &ToolCall) -> String {
    let verb = match call.function.name.as_str() {
        "shell" => "Running",
        "read" => "Reading",
        "write" => "Writing",
        "edit" => "Editing",
        "search" => "Searching",
        "glob" => "Finding",
        "web" => "Fetching",
        "mcp" => "Activating MCP",
        other if other.starts_with("mcp__") => "Calling MCP",
        other => other,
    };
    let arg = sanitize_text(&tool_arg_text(call))
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let arg = truncate_chars(&arg, 80);
    if arg.is_empty() {
        verb.to_string()
    } else {
        format!("{verb} {arg}")
    }
}

fn write_plain(out: &mut impl Write, text: &str) -> io::Result<()> {
    out.write_all(text.as_bytes())?;
    out.flush()
}

fn write_crlf(out: &mut impl Write, text: &str) -> io::Result<()> {
    let mut buffer = String::with_capacity(text.len() + 16);
    for ch in text.chars() {
        match ch {
            '\n' => buffer.push_str("\r\n"),
            '\r' => {}
            other => buffer.push(other),
        }
    }
    out.write_all(buffer.as_bytes())?;
    out.flush()
}

// ---------------------------------------------------------------------------------------------------------------------
// Non-TTY line mode

enum LineInput {
    Line(String),
    Eof,
    Error(String),
}

#[derive(Debug)]
enum LoopEvent {
    Key(EditorKey),
    Resize(usize),
    Signal,
    Eof,
}

fn clamp_terminal_cols(cols: usize) -> usize {
    cols.max(MIN_TERMINAL_COLS)
}

fn apply_resize(cols: &mut usize, new_cols: usize) {
    *cols = clamp_terminal_cols(new_cols);
}

#[cfg(unix)]
fn spawn_signal_watcher<T: Send + 'static>(
    tx: UnboundedSender<T>,
    signal: T,
    on_signal: impl Fn() + Send + 'static,
) {
    use tokio::signal::unix::{SignalKind, signal as unix_signal};
    let sigterm = unix_signal(SignalKind::terminate()).ok();
    let sighup = unix_signal(SignalKind::hangup()).ok();
    tokio::spawn(async move {
        let mut sigterm = sigterm;
        let mut sighup = sighup;
        tokio::select! {
            _ = async {
                match sigterm.as_mut() {
                    Some(stream) => { let _ = stream.recv().await; }
                    None => std::future::pending::<()>().await,
                }
            } => {}
            _ = async {
                match sighup.as_mut() {
                    Some(stream) => { let _ = stream.recv().await; }
                    None => std::future::pending::<()>().await,
                }
            } => {}
            _ = tokio::signal::ctrl_c() => {}
        }
        on_signal();
        let _ = tx.send(signal);
    });
}

#[cfg(not(unix))]
fn spawn_signal_watcher<T: Send + 'static>(
    tx: UnboundedSender<T>,
    signal: T,
    on_signal: impl Fn() + Send + 'static,
) {
    tokio::spawn(async move {
        let _ = tokio::signal::ctrl_c().await;
        on_signal();
        let _ = tx.send(signal);
    });
}

async fn run_line_mode(session: &mut Session) -> i32 {
    let color = io::stdout().is_terminal() && !theme::no_color(true);
    let (signal_tx, mut signal_rx) = mpsc::unbounded_channel::<()>();
    spawn_signal_watcher(signal_tx, (), || {});
    let (line_tx, mut line_rx) = mpsc::unbounded_channel::<LineInput>();
    std::thread::spawn(move || {
        let stdin = io::stdin();
        loop {
            let mut raw = Vec::new();
            let read = {
                let mut lock = stdin.lock();
                lock.read_until(b'\n', &mut raw)
            };
            match read {
                Ok(0) => {
                    let _ = line_tx.send(LineInput::Eof);
                    break;
                }
                Ok(_) => {
                    let line = String::from_utf8_lossy(&raw);
                    let line = line.trim_end_matches(['\r', '\n']).to_string();
                    if line_tx.send(LineInput::Line(line)).is_err() {
                        break;
                    }
                }
                Err(err) => {
                    let _ = line_tx.send(LineInput::Error(err.to_string()));
                    break;
                }
            }
        }
    });
    tokio::task::yield_now().await;
    loop {
        let input = tokio::select! {
            biased;
            _ = signal_rx.recv() => return 0,
            maybe = line_rx.recv() => match maybe {
                Some(input) => input,
                None => return 0,
            },
        };
        match input {
            LineInput::Eof => return 0,
            LineInput::Error(err) => {
                let mut stderr = io::stderr().lock();
                let _ = writeln!(stderr, "Error: {err}");
                let _ = stderr.flush();
                return 1;
            }
            LineInput::Line(line) => match commands::route_input(&line) {
                InputRoute::Empty => continue,
                InputRoute::Command(command) => {
                    let cancel = CancellationToken::new();
                    let mut interrupted = false;
                    let outcome = {
                        let future = execute_command(session, command, &cancel);
                        tokio::pin!(future);
                        loop {
                            tokio::select! {
                                biased;
                                result = &mut future => break result,
                                maybe = signal_rx.recv(), if !interrupted => {
                                    let _ = maybe;
                                    interrupted = true;
                                    cancel.cancel();
                                }
                            }
                        }
                    };
                    if !outcome.output.is_empty() {
                        let mut out = io::stdout();
                        let _ = write_plain(&mut out, &outcome.output);
                    }
                    if interrupted || outcome.exit {
                        return 0;
                    }
                }
                InputRoute::Prompt(prompt) => {
                    if run_line_turn(session, &prompt, color, &mut signal_rx).await {
                        return 0;
                    }
                }
            },
        }
    }
}

async fn run_line_turn(
    session: &mut Session,
    prompt: &str,
    color: bool,
    signal_rx: &mut UnboundedReceiver<()>,
) -> bool {
    let cancel = CancellationToken::new();
    let mut ui = TurnUi::new(color, 80, false);
    let mut interrupted = false;
    let _outcome = {
        let mut emit = |event: AgentEvent| ui.handle_event(event);
        let turn = session.run_turn(prompt, &cancel, &mut emit);
        tokio::pin!(turn);
        loop {
            tokio::select! {
                biased;
                result = &mut turn => break result,
                maybe = signal_rx.recv(), if !interrupted => {
                    let _ = maybe;
                    interrupted = true;
                    cancel.cancel();
                }
            }
        }
    };
    ui.finish();
    session.usage.prompt = session.usage.prompt.saturating_add(ui.usage.prompt);
    session.usage.completion = session.usage.completion.saturating_add(ui.usage.completion);
    session.usage.cached = session.usage.cached.saturating_add(ui.usage.cached);
    session.usage.calls += ui.usage.calls;
    interrupted
}

// ---------------------------------------------------------------------------------------------------------------------
// Interactive TTY mode (inline, never alternate screen)

struct TerminalGuard {
    active: bool,
}

impl TerminalGuard {
    fn enter() -> io::Result<Self> {
        enable_raw_mode()?;
        let guard = Self { active: true };
        let mut out = io::stdout();
        execute!(out, EnableBracketedPaste, Show)?;
        out.flush()?;
        Ok(guard)
    }

    fn hide_cursor(&mut self) -> io::Result<()> {
        let mut out = io::stdout();
        execute!(out, Hide)?;
        out.flush()
    }

    fn show_cursor(&mut self) -> io::Result<()> {
        let mut out = io::stdout();
        execute!(out, Show)?;
        out.flush()
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        if !self.active {
            return;
        }
        let mut out = io::stdout();
        let _ = execute!(out, DisableBracketedPaste, Show, ResetColor);
        let _ = out.flush();
        let _ = disable_raw_mode();
        self.active = false;
    }
}

fn map_key_event(key: KeyEvent) -> Option<EditorKey> {
    if !matches!(key.kind, KeyEventKind::Press | KeyEventKind::Repeat) {
        return None;
    }
    let ctrl = key.modifiers.contains(KeyModifiers::CONTROL);
    let alt = key.modifiers.contains(KeyModifiers::ALT);
    match key.code {
        KeyCode::Char(ch) => {
            if ctrl {
                return match ch.to_ascii_lowercase() {
                    'a' => Some(EditorKey::CtrlA),
                    'c' => Some(EditorKey::CtrlC),
                    'd' => Some(EditorKey::CtrlD),
                    'e' => Some(EditorKey::CtrlE),
                    'u' => Some(EditorKey::CtrlU),
                    'w' => Some(EditorKey::CtrlW),
                    _ => None,
                };
            }
            match ch {
                '\x01' => Some(EditorKey::CtrlA),
                '\x03' => Some(EditorKey::CtrlC),
                '\x04' => Some(EditorKey::CtrlD),
                '\x05' => Some(EditorKey::CtrlE),
                '\x15' => Some(EditorKey::CtrlU),
                '\x17' => Some(EditorKey::CtrlW),
                c if c.is_control() => None,
                _ if alt => None,
                c => Some(EditorKey::Char(c)),
            }
        }
        KeyCode::Enter => {
            if alt {
                Some(EditorKey::Paste("\n".to_string()))
            } else {
                Some(EditorKey::Enter)
            }
        }
        KeyCode::Esc => Some(EditorKey::Escape),
        KeyCode::Backspace => Some(EditorKey::Backspace),
        KeyCode::Delete => Some(EditorKey::Delete),
        KeyCode::Left => Some(EditorKey::Left),
        KeyCode::Right => Some(EditorKey::Right),
        KeyCode::Home => Some(EditorKey::Home),
        KeyCode::End => Some(EditorKey::End),
        KeyCode::Up => Some(EditorKey::Up),
        KeyCode::Down => Some(EditorKey::Down),
        _ => None,
    }
}

#[cfg(unix)]
fn stdin_closed() -> bool {
    let mut pollfd = libc::pollfd {
        fd: libc::STDIN_FILENO,
        events: libc::POLLIN,
        revents: 0,
    };
    let ready = unsafe { libc::poll(&mut pollfd, 1, 0) };
    ready > 0 && (pollfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)) != 0
}

#[cfg(not(unix))]
fn stdin_closed() -> bool {
    false
}

fn spawn_input_reader(
    tx: UnboundedSender<LoopEvent>,
    router: Arc<ApprovalRouter>,
) -> Arc<AtomicBool> {
    let stop = Arc::new(AtomicBool::new(false));
    let stop_flag = stop.clone();
    let reader_tx = tx.clone();
    let reader_router = router.clone();
    std::thread::spawn(move || {
        while !stop_flag.load(Ordering::Relaxed) {
            if stdin_closed() {
                break;
            }
            match event::poll(Duration::from_millis(40)) {
                Ok(true) => match event::read() {
                    Ok(Event::Key(key)) => {
                        let Some(mapped) = map_key_event(key) else {
                            continue;
                        };
                        if reader_router.route_key(&mapped) {
                            continue;
                        }
                        if reader_tx.send(LoopEvent::Key(mapped)).is_err() {
                            break;
                        }
                    }
                    Ok(Event::Paste(text)) => {
                        let paste = EditorKey::Paste(text);
                        if reader_router.route_key(&paste) {
                            continue;
                        }
                        if reader_tx.send(LoopEvent::Key(paste)).is_err() {
                            break;
                        }
                    }
                    Ok(Event::Resize(cols, _rows)) => {
                        if reader_tx.send(LoopEvent::Resize(cols as usize)).is_err() {
                            break;
                        }
                    }
                    Ok(_) => {}
                    Err(_) => break,
                },
                Ok(false) => {}
                Err(_) => break,
            }
        }
        reader_router.abort_pending();
        if !stop_flag.load(Ordering::Relaxed) {
            let _ = reader_tx.send(LoopEvent::Eof);
        }
    });
    #[cfg(unix)]
    {
        let monitor_stop = stop.clone();
        std::thread::spawn(move || {
            while !monitor_stop.load(Ordering::Relaxed) {
                if stdin_closed() {
                    router.abort_pending();
                    if !monitor_stop.load(Ordering::Relaxed) {
                        let _ = tx.send(LoopEvent::Eof);
                    }
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
        });
    }
    #[cfg(not(unix))]
    drop(tx);
    stop
}

fn draw_prompt(
    out: &mut io::Stdout,
    editor: &LineEditor,
    prompt_styled: &str,
    prompt_width: usize,
) -> io::Result<()> {
    let display = editor.display_single_line();
    let column = prompt_width + editor.cursor_col();
    let mut buffer = String::new();
    buffer.push_str("\r\x1b[2K");
    buffer.push_str(prompt_styled);
    buffer.push_str(&display);
    buffer.push('\r');
    if column > 0 {
        buffer.push_str(&format!("\x1b[{column}C"));
    }
    out.write_all(buffer.as_bytes())?;
    out.flush()
}

async fn run_tty(session: &mut Session, router: Arc<ApprovalRouter>) -> i32 {
    let color = !theme::no_color(true);
    let mut guard = match TerminalGuard::enter() {
        Ok(guard) => guard,
        Err(err) => return setup_error(&format!("cannot enter terminal raw mode: {err}"), 1),
    };
    let control = Arc::new(TtyControl::new(router.clone()));
    let (tx, mut rx) = mpsc::unbounded_channel::<LoopEvent>();
    {
        let control = control.clone();
        spawn_signal_watcher(tx.clone(), LoopEvent::Signal, move || control.on_signal());
    }
    let stop = spawn_input_reader(tx, router);
    tokio::task::yield_now().await;
    let code = tty_loop(session, color, &mut rx, &mut guard, &control).await;
    stop.store(true, Ordering::Relaxed);
    drop(guard);
    code
}

async fn run_tty_command(
    session: &mut Session,
    command: SlashCommand,
    rx: &mut UnboundedReceiver<LoopEvent>,
    control: &TtyControl,
) -> (CommandOutcome, bool) {
    let cancel = CancellationToken::new();
    control.set_current_cancel(Some(cancel.clone()));
    if control.signal_received() {
        cancel.cancel();
    }
    let mut exit_requested = false;
    let outcome = {
        let future = execute_command(session, command, &cancel);
        tokio::pin!(future);
        loop {
            tokio::select! {
                biased;
                result = &mut future => break result,
                maybe = rx.recv() => match maybe {
                    Some(LoopEvent::Key(EditorKey::CtrlC)) => cancel.cancel(),
                    Some(LoopEvent::Signal | LoopEvent::Eof) => {
                        exit_requested = true;
                        cancel.cancel();
                    }
                    Some(_) => {}
                    None => {
                        exit_requested = true;
                        cancel.cancel();
                    }
                }
            }
        }
    };
    control.set_current_cancel(None);
    if control.signal_received() {
        exit_requested = true;
    }
    (outcome, exit_requested)
}

async fn tty_loop(
    session: &mut Session,
    color: bool,
    rx: &mut UnboundedReceiver<LoopEvent>,
    guard: &mut TerminalGuard,
    control: &TtyControl,
) -> i32 {
    let mut cols = clamp_terminal_cols(
        crossterm::terminal::size()
            .map(|(width, _)| width as usize)
            .unwrap_or(80),
    );
    let prompt_styled = format!("{} ", theme::accent(">", color));
    let prompt_width = 2usize;
    let mut editor = LineEditor::new();
    let mut out = io::stdout();
    let _ = draw_prompt(&mut out, &editor, &prompt_styled, prompt_width);
    loop {
        let loop_event = match rx.recv().await {
            Some(event) => event,
            None => {
                let _ = write_crlf(&mut out, "\n");
                return 0;
            }
        };
        let key = match loop_event {
            LoopEvent::Signal | LoopEvent::Eof => return 0,
            LoopEvent::Resize(new_cols) => {
                apply_resize(&mut cols, new_cols);
                let _ = draw_prompt(&mut out, &editor, &prompt_styled, prompt_width);
                continue;
            }
            LoopEvent::Key(key) => key,
        };
        let event = editor.handle_key(key);
        match event {
            EditorEvent::None | EditorEvent::Cleared | EditorEvent::Abort => {
                let _ = draw_prompt(&mut out, &editor, &prompt_styled, prompt_width);
            }
            EditorEvent::ExitArmed => {
                let _ = out.write_all(b"\r\x1b[2K");
                let hint = theme::dim("press Ctrl+C again to exit", color);
                let _ = write_crlf(&mut out, &format!("{hint}\n"));
                let _ = draw_prompt(&mut out, &editor, &prompt_styled, prompt_width);
            }
            EditorEvent::Exit => {
                let _ = write_crlf(&mut out, "\n");
                return 0;
            }
            EditorEvent::Submit(text) => {
                if write_crlf(&mut out, "\n").is_err() {
                    return 1;
                }
                match commands::route_input(&text) {
                    InputRoute::Empty => {
                        let _ = draw_prompt(&mut out, &editor, &prompt_styled, prompt_width);
                    }
                    InputRoute::Command(command) => {
                        let (outcome, exit_requested) =
                            run_tty_command(session, command, rx, control).await;
                        if !outcome.output.is_empty() {
                            let _ = write_crlf(&mut out, &outcome.output);
                        }
                        if exit_requested || outcome.exit {
                            return 0;
                        }
                        let _ = draw_prompt(&mut out, &editor, &prompt_styled, prompt_width);
                    }
                    InputRoute::Prompt(prompt) => {
                        let quit = run_tty_turn(
                            session,
                            &prompt,
                            color,
                            &mut cols,
                            &mut editor,
                            rx,
                            guard,
                            control,
                        )
                        .await;
                        if quit {
                            let _ = write_crlf(&mut out, "\n");
                            return 0;
                        }
                        let _ = draw_prompt(&mut out, &editor, &prompt_styled, prompt_width);
                    }
                }
            }
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_tty_turn(
    session: &mut Session,
    prompt: &str,
    color: bool,
    cols: &mut usize,
    editor: &mut LineEditor,
    rx: &mut UnboundedReceiver<LoopEvent>,
    guard: &mut TerminalGuard,
    control: &TtyControl,
) -> bool {
    editor.set_busy(true);
    let cancel = CancellationToken::new();
    control.set_current_cancel(Some(cancel.clone()));
    let live_cols = Arc::new(AtomicUsize::new(*cols));
    let mut ui = TurnUi::new(color, *cols, true).with_live_cols(live_cols.clone());
    let live_for_select = live_cols.clone();
    let mut exit_requested = false;
    if control.signal_received() {
        exit_requested = true;
        cancel.cancel();
    }
    let _ = guard.hide_cursor();
    let outcome = {
        let mut emit = |event: AgentEvent| ui.handle_event(event);
        let turn = session.run_turn(prompt, &cancel, &mut emit);
        tokio::pin!(turn);
        loop {
            tokio::select! {
                biased;
                result = &mut turn => break result,
                maybe = rx.recv() => {
                    match maybe {
                        Some(LoopEvent::Key(EditorKey::CtrlC)) => match editor.handle_key(EditorKey::CtrlC) {
                            EditorEvent::Abort => cancel.cancel(),
                            EditorEvent::Exit => {
                                exit_requested = true;
                                cancel.cancel();
                            }
                            _ => {}
                        },
                        Some(LoopEvent::Resize(new_cols)) => {
                            let clamped = clamp_terminal_cols(new_cols);
                            *cols = clamped;
                            live_for_select.store(clamped, Ordering::Relaxed);
                        }
                        Some(LoopEvent::Signal | LoopEvent::Eof) => {
                            exit_requested = true;
                            cancel.cancel();
                        }
                        Some(LoopEvent::Key(_)) => {}
                        None => cancel.cancel(),
                    }
                }
            }
        }
    };
    control.set_current_cancel(None);
    if control.signal_received() {
        exit_requested = true;
    }
    ui.finish();
    session.usage.prompt = session.usage.prompt.saturating_add(ui.usage.prompt);
    session.usage.completion = session.usage.completion.saturating_add(ui.usage.completion);
    session.usage.cached = session.usage.cached.saturating_add(ui.usage.cached);
    session.usage.calls += ui.usage.calls;
    editor.set_busy(false);
    let _ = guard.show_cursor();
    let _ = outcome;
    exit_requested
}

#[cfg(test)]
mod tests {
    use super::*;

    fn type_text(editor: &mut LineEditor, text: &str) {
        for ch in text.chars() {
            editor.handle_key(EditorKey::Char(ch));
        }
    }

    #[test]
    fn editor_moves_by_unicode_width_and_edits_emoji_safely() {
        let mut editor = LineEditor::new();
        type_text(&mut editor, "a🚀b");
        assert_eq!(editor.buffer(), "a🚀b");
        assert_eq!(editor.cursor_position(), "a🚀b".len());
        assert_eq!(editor.cursor_col(), 4);
        editor.handle_key(EditorKey::Home);
        assert_eq!(editor.cursor_position(), 0);
        editor.handle_key(EditorKey::Right);
        assert_eq!(editor.cursor_position(), 1);
        assert_eq!(editor.cursor_col(), 1);
        editor.handle_key(EditorKey::Right);
        assert_eq!(editor.cursor_position(), 5);
        assert_eq!(editor.cursor_col(), 3);
        editor.handle_key(EditorKey::CtrlE);
        assert_eq!(editor.cursor_position(), editor.buffer().len());
        editor.handle_key(EditorKey::Left);
        assert_eq!(editor.cursor_position(), 5);
        editor.handle_key(EditorKey::Backspace);
        assert_eq!(editor.buffer(), "ab");
        assert_eq!(editor.cursor_position(), 1);
        editor.handle_key(EditorKey::Delete);
        assert_eq!(editor.buffer(), "a");
        editor.handle_key(EditorKey::End);
        type_text(&mut editor, " 日本 🚀");
        editor.handle_key(EditorKey::CtrlA);
        assert_eq!(editor.cursor_position(), 0);
        editor.handle_key(EditorKey::CtrlE);
        editor.handle_key(EditorKey::CtrlU);
        assert_eq!(editor.buffer(), "");
        assert_eq!(editor.cursor_position(), 0);
    }

    #[test]
    fn editor_combining_mark_moves_and_deletes_as_one_grapheme() {
        let combining = "e\u{0301}";
        let mut editor = LineEditor::new();
        type_text(&mut editor, combining);
        assert_eq!(editor.buffer(), combining);
        assert_eq!(editor.buffer().graphemes(true).count(), 1);
        assert_eq!(editor.cursor_col(), 1);
        editor.handle_key(EditorKey::Backspace);
        assert_eq!(editor.buffer(), "");

        let mut editor = LineEditor::new();
        type_text(&mut editor, &format!("{combining}x"));
        editor.handle_key(EditorKey::Home);
        assert_eq!(editor.cursor_position(), 0);
        editor.handle_key(EditorKey::Right);
        assert_eq!(editor.cursor_position(), combining.len());
        editor.handle_key(EditorKey::Right);
        assert_eq!(editor.cursor_position(), format!("{combining}x").len());
        editor.handle_key(EditorKey::Left);
        assert_eq!(editor.cursor_position(), combining.len());
        editor.handle_key(EditorKey::Left);
        assert_eq!(editor.cursor_position(), 0);
        editor.handle_key(EditorKey::Delete);
        assert_eq!(editor.buffer(), "x");
        assert_eq!(editor.cursor_position(), 0);
    }

    #[test]
    fn editor_zwj_family_and_flag_are_single_graphemes() {
        let family = "👨‍👩‍👧‍👦";
        assert_eq!(family.graphemes(true).count(), 1);
        let mut editor = LineEditor::new();
        type_text(&mut editor, family);
        assert_eq!(editor.buffer(), family);
        assert_eq!(editor.buffer().graphemes(true).count(), 1);
        assert_eq!(editor.cursor_col(), 2);
        editor.handle_key(EditorKey::Left);
        assert_eq!(editor.cursor_position(), 0);
        editor.handle_key(EditorKey::Right);
        assert_eq!(editor.cursor_position(), family.len());
        editor.handle_key(EditorKey::Backspace);
        assert_eq!(editor.buffer(), "");

        let flag = "🇻🇳";
        assert_eq!(flag.graphemes(true).count(), 1);
        let mut editor = LineEditor::new();
        type_text(&mut editor, flag);
        assert_eq!(editor.buffer().graphemes(true).count(), 1);
        assert_eq!(editor.cursor_col(), 2);
        editor.handle_key(EditorKey::Left);
        assert_eq!(editor.cursor_position(), 0);
        editor.handle_key(EditorKey::Delete);
        assert_eq!(editor.buffer(), "");

        let mut editor = LineEditor::new();
        type_text(&mut editor, &format!("{family}x"));
        editor.handle_key(EditorKey::Backspace);
        assert_eq!(editor.buffer(), family);
        editor.handle_key(EditorKey::Backspace);
        assert_eq!(editor.buffer(), "");
        assert_eq!(editor.cursor_col(), 0);
    }

    #[test]
    fn editor_ctrl_w_deletes_previous_word() {
        let mut editor = LineEditor::new();
        type_text(&mut editor, "one two three");
        editor.handle_key(EditorKey::CtrlW);
        assert_eq!(editor.buffer(), "one two ");
        editor.handle_key(EditorKey::CtrlW);
        assert_eq!(editor.buffer(), "one ");
        editor.handle_key(EditorKey::Backspace);
        assert_eq!(editor.buffer(), "one");
    }

    #[test]
    fn editor_history_up_down_roundtrips_and_preserves_draft() {
        let mut editor = LineEditor::new();
        type_text(&mut editor, "first");
        assert_eq!(
            editor.handle_key(EditorKey::Enter),
            EditorEvent::Submit("first".to_string())
        );
        type_text(&mut editor, "second");
        assert_eq!(
            editor.handle_key(EditorKey::Enter),
            EditorEvent::Submit("second".to_string())
        );
        assert_eq!(editor.history(), &["first", "second"]);
        type_text(&mut editor, "draft");
        editor.handle_key(EditorKey::Up);
        assert_eq!(editor.buffer(), "second");
        editor.handle_key(EditorKey::Up);
        assert_eq!(editor.buffer(), "first");
        editor.handle_key(EditorKey::Up);
        assert_eq!(editor.buffer(), "first");
        editor.handle_key(EditorKey::Down);
        assert_eq!(editor.buffer(), "second");
        editor.handle_key(EditorKey::Down);
        assert_eq!(editor.buffer(), "draft");
        editor.handle_key(EditorKey::Down);
        assert_eq!(editor.buffer(), "draft");
    }

    #[test]
    fn editor_bracketed_paste_is_atomic_and_sanitized() {
        let mut editor = LineEditor::new();
        type_text(&mut editor, "ab");
        editor.handle_key(EditorKey::Left);
        editor.handle_key(EditorKey::Paste("X\x1b[31mY\x07\r\nZ\t!".to_string()));
        assert_eq!(editor.buffer(), "aXY\nZ    !b");
        assert_eq!(editor.cursor_position(), 1 + "XY\nZ    !".len());
        let mut plain = LineEditor::new();
        plain.handle_key(EditorKey::Paste("line1\r\nline2\rline3".to_string()));
        assert_eq!(plain.buffer(), "line1\nline2\nline3");
        assert_eq!(plain.display_single_line(), "line1 line2 line3");
        assert_eq!(plain.cursor_col(), "line1 line2 line3".len());
    }

    #[test]
    fn editor_ctrl_c_and_ctrl_d_exit_rules() {
        let mut editor = LineEditor::new();
        type_text(&mut editor, "abc");
        assert_eq!(editor.handle_key(EditorKey::CtrlC), EditorEvent::Cleared);
        assert_eq!(editor.buffer(), "");
        assert_eq!(editor.handle_key(EditorKey::CtrlC), EditorEvent::Exit);
        let mut editor = LineEditor::new();
        assert_eq!(editor.handle_key(EditorKey::CtrlC), EditorEvent::ExitArmed);
        assert_eq!(editor.handle_key(EditorKey::CtrlC), EditorEvent::Exit);
        let mut editor = LineEditor::new();
        type_text(&mut editor, "x");
        assert_eq!(editor.handle_key(EditorKey::CtrlD), EditorEvent::None);
        assert_eq!(editor.buffer(), "x");
        editor.handle_key(EditorKey::Backspace);
        assert_eq!(editor.handle_key(EditorKey::CtrlD), EditorEvent::Exit);
    }

    #[test]
    fn editor_busy_ctrl_c_aborts_then_exits_and_ignores_other_keys() {
        let mut editor = LineEditor::new();
        editor.set_busy(true);
        type_text(&mut editor, "ignored");
        assert_eq!(editor.buffer(), "");
        assert_eq!(editor.handle_key(EditorKey::CtrlC), EditorEvent::Abort);
        assert_eq!(editor.handle_key(EditorKey::CtrlC), EditorEvent::Exit);
        editor.set_busy(false);
        assert_eq!(editor.handle_key(EditorKey::CtrlC), EditorEvent::ExitArmed);
    }

    #[test]
    fn editor_enter_ignores_empty_and_clears_submitted_text() {
        let mut editor = LineEditor::new();
        assert_eq!(editor.handle_key(EditorKey::Enter), EditorEvent::None);
        type_text(&mut editor, "   ");
        assert_eq!(editor.handle_key(EditorKey::Enter), EditorEvent::None);
        assert_eq!(editor.buffer(), "");
        type_text(&mut editor, "hi");
        editor.handle_key(EditorKey::Enter);
        assert!(editor.buffer().is_empty());
        assert_eq!(editor.history(), &["hi"]);
    }

    #[test]
    fn tail_buffer_keeps_last_n_sanitized_lines() {
        let mut tail = TailBuffer::new(2);
        tail.push_chunk("one\n");
        tail.push_chunk("\x1b[31mtwo\x1b[0m\r\n");
        tail.push_chunk("three\npartial");
        assert_eq!(
            tail.snapshot(),
            vec!["three".to_string(), "partial".to_string()]
        );
        assert_eq!(tail.render(), "three\npartial");
        tail.push_chunk(" more\nfour\n");
        assert_eq!(
            tail.snapshot(),
            vec!["partial more".to_string(), "four".to_string()]
        );
        assert!(!tail.render().contains('\x1b'));
        tail.flush_partial();
        assert_eq!(
            tail.snapshot(),
            vec!["partial more".to_string(), "four".to_string()]
        );
        tail.push_chunk("tail");
        tail.flush_partial();
        assert_eq!(
            tail.snapshot(),
            vec!["four".to_string(), "tail".to_string()]
        );
        tail.clear();
        assert!(tail.snapshot().is_empty());
    }

    #[test]
    fn tail_buffer_strips_controls_and_handles_osc_split_across_chunks() {
        let mut tail = TailBuffer::new(4);
        tail.push_chunk("safe \x1b]0;tit");
        tail.push_chunk("le\x07 text\x00\x7f\u{9b}31m done\n");
        assert_eq!(tail.snapshot(), vec!["safe  text done".to_string()]);
        let mut tail = TailBuffer::new(4);
        tail.push_line("line1");
        tail.push_line("line2");
        assert_eq!(
            tail.snapshot(),
            vec!["line1".to_string(), "line2".to_string()]
        );
    }

    #[test]
    fn live_tail_rows_preserve_split_osc_and_crlf_state() {
        let mut tail = TailBuffer::new(8);
        tail.begin_live();
        let mut partial_emitted = String::new();
        let mut rows = Vec::new();
        for chunk in ["\x1b]0;tit", "le\x07safe\n", "abc\r", "\ndef\n"] {
            rows.extend(live_tail_rows(&mut tail, &mut partial_emitted, chunk));
        }
        rows.extend(flush_live_tail(&mut tail, &mut partial_emitted));
        assert_eq!(rows, vec!["safe", "abc", "def"]);
        assert!(!rows.iter().any(|row| row.contains("le")));
        let abc = rows.iter().position(|row| row == "abc").unwrap();
        assert_eq!(rows.get(abc + 1).map(String::as_str), Some("def"));
    }

    #[test]
    fn activity_indicator_sanitizes_and_renders_plain_when_color_off() {
        let mut activity = ActivityIndicator::new();
        assert!(!activity.active());
        assert_eq!(activity.render(false), "");
        activity.set("Running \x1b[31mecho\x07 hi");
        assert!(activity.active());
        assert_eq!(activity.render(false), "• Running echo hi");
        assert!(!activity.render(false).contains('\x1b'));
        activity.tick();
        if theme::no_color(true) {
            assert!(!activity.render(true).contains('\x1b'));
        } else {
            assert!(activity.render(true).contains('\x1b'));
        }
        activity.clear();
        assert!(!activity.active());
    }

    #[test]
    fn approval_parser_and_prompt_are_pure_and_clean() {
        assert_eq!(parse_approval("y"), Some(ApprovalChoice::Yes));
        assert_eq!(parse_approval(" YES "), Some(ApprovalChoice::Yes));
        assert_eq!(parse_approval(""), Some(ApprovalChoice::No));
        assert_eq!(parse_approval("no"), Some(ApprovalChoice::No));
        assert_eq!(parse_approval("a"), Some(ApprovalChoice::Always));
        assert_eq!(parse_approval("always"), Some(ApprovalChoice::Always));
        assert_eq!(parse_approval("maybe"), None);
        assert_eq!(
            parse_approval_key(&EditorKey::Char('y')),
            Some(ApprovalChoice::Yes)
        );
        assert_eq!(
            parse_approval_key(&EditorKey::Char('a')),
            Some(ApprovalChoice::Always)
        );
        assert_eq!(
            parse_approval_key(&EditorKey::Char('n')),
            Some(ApprovalChoice::No)
        );
        assert_eq!(
            parse_approval_key(&EditorKey::Escape),
            Some(ApprovalChoice::No)
        );
        assert_eq!(
            parse_approval_key(&EditorKey::CtrlC),
            Some(ApprovalChoice::No)
        );
        assert_eq!(
            parse_approval_key(&EditorKey::Enter),
            Some(ApprovalChoice::No)
        );
        assert_eq!(parse_approval_key(&EditorKey::Char('x')), None);
        let prompt = format_approval_prompt("shell", "echo \x1b[31mhi\x07\nnow", true, false);
        assert_eq!(prompt, "Allow shell: echo hi now? [y/n/a]");
        assert!(!prompt.contains('\x1b'));
        let prompt = format_approval_prompt("write", "file.txt", false, false);
        assert!(prompt.ends_with("[y/n]"), "{prompt}");
        let colored = format_approval_prompt("shell", "ls", true, true);
        if theme::no_color(true) {
            assert_eq!(colored, "Allow shell: ls? [y/n/a]");
        } else {
            assert!(colored.contains("\x1b[1mshell\x1b[0m"), "{colored}");
        }
    }

    #[test]
    fn key_mapping_handles_ctrl_alt_enter_and_ignores_release() {
        let ctrl_c = KeyEvent::new(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert_eq!(map_key_event(ctrl_c), Some(EditorKey::CtrlC));
        let ctrl_d = KeyEvent::new(KeyCode::Char('d'), KeyModifiers::CONTROL);
        assert_eq!(map_key_event(ctrl_d), Some(EditorKey::CtrlD));
        let raw_ctrl_u = KeyEvent::new(KeyCode::Char('\u{15}'), KeyModifiers::NONE);
        assert_eq!(map_key_event(raw_ctrl_u), Some(EditorKey::CtrlU));
        let alt_enter = KeyEvent::new(KeyCode::Enter, KeyModifiers::ALT);
        assert_eq!(
            map_key_event(alt_enter),
            Some(EditorKey::Paste("\n".to_string()))
        );
        let mut release = KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE);
        release.kind = KeyEventKind::Release;
        assert_eq!(map_key_event(release), None);
    }

    #[test]
    fn resize_updates_stored_width_and_markdown_rule_width() {
        let mut cols = clamp_terminal_cols(120);
        assert_eq!(cols, 120);
        apply_resize(&mut cols, 64);
        assert_eq!(cols, 64);
        apply_resize(&mut cols, 5);
        assert_eq!(cols, MIN_TERMINAL_COLS);

        let mut md = MarkdownStream::new(false, cols);
        apply_resize(&mut cols, 42);
        md.set_cols(cols);
        assert_eq!(md.push("---\n"), format!("{}\n", "─".repeat(42)));
        md.set_cols(2);
        assert_eq!(md.push("---\n"), "───\n");
    }

    #[test]
    fn tool_activity_is_one_clean_bounded_line() {
        let call = ToolCall::new(
            "call_1",
            "shell",
            r#"{"command":"echo \u001b[31mhi\u0007 now\nnext"}"#,
        );
        let label = format_tool_activity(&call);
        assert_eq!(label, "Running echo hi now next");
        assert!(!label.contains('\x1b'));
        assert!(!label.contains('\n'));
    }
}
