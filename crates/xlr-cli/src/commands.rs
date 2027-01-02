//! Pure interactive slash-command router, parser and formatters.

use crate::md::sanitize_text;
use xlr_runtime::{SessionStorage, SessionSummary};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlanSetting {
    Toggle,
    On,
    Off,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrivacyGrantTarget {
    Processing,
    Persistence,
    Disclosure,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PrivacyCommand {
    Status,
    On,
    Off,
    Grant(PrivacyGrantTarget),
    Revoke(Option<PrivacyGrantTarget>),
    Usage,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum McpCommand {
    Status,
    Trust,
    Untrust,
    Activate(String),
    Stop(String),
    Usage,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProviderCommand {
    List,
    Use(String),
    Usage,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ModelCommand {
    List,
    Use(String),
    Usage,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SlashCommand {
    Help,
    Status,
    Sessions,
    Resume(String),
    Clear,
    Plan(PlanSetting),
    Provider(ProviderCommand),
    Model(ModelCommand),
    Privacy(PrivacyCommand),
    Mcp(McpCommand),
    Exit,
    Unknown { input: String },
    Usage { command: &'static str },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum InputRoute {
    Empty,
    Prompt(String),
    Command(SlashCommand),
}

fn clean_line(raw: &str) -> String {
    let cleaned = sanitize_text(raw);
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_chars(&collapsed, 80)
}

fn truncate_chars(text: &str, limit: usize) -> String {
    if text.chars().count() <= limit {
        return text.to_string();
    }
    let mut out: String = text.chars().take(limit.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Parse a slash command from one line of input. Returns `None` for plain prompt text.
pub fn parse_command(line: &str) -> Option<SlashCommand> {
    let trimmed = line.trim();
    if !trimmed.starts_with('/') {
        return None;
    }
    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    let first = parts.first().copied().unwrap_or("/");
    let command = match first {
        "/help" if parts.len() == 1 => SlashCommand::Help,
        "/status" if parts.len() == 1 => SlashCommand::Status,
        "/sessions" => match parts.len() {
            1 => SlashCommand::Sessions,
            _ => SlashCommand::Usage {
                command: "/sessions",
            },
        },
        "/resume" => match parts.len() {
            2 => SlashCommand::Resume(parts[1].to_string()),
            _ => SlashCommand::Usage { command: "/resume" },
        },
        "/clear" if parts.len() == 1 => SlashCommand::Clear,
        "/exit" | "/quit" if parts.len() == 1 => SlashCommand::Exit,
        "/plan" => match parts.len() {
            1 => SlashCommand::Plan(PlanSetting::Toggle),
            2 => match parts[1].to_ascii_lowercase().as_str() {
                "on" => SlashCommand::Plan(PlanSetting::On),
                "off" => SlashCommand::Plan(PlanSetting::Off),
                _ => SlashCommand::Usage { command: "/plan" },
            },
            _ => SlashCommand::Usage { command: "/plan" },
        },
        "/provider" | "/providers" => {
            let provider = match parts.len() {
                1 => ProviderCommand::List,
                2 => match parts[1].to_ascii_lowercase().as_str() {
                    "list" => ProviderCommand::List,
                    "use" => ProviderCommand::Usage,
                    _ => ProviderCommand::Use(parts[1].to_string()),
                },
                3 if parts[1].eq_ignore_ascii_case("use") => {
                    ProviderCommand::Use(parts[2].to_string())
                }
                _ => ProviderCommand::Usage,
            };
            SlashCommand::Provider(provider)
        }
        "/model" => {
            let model = match parts.len() {
                1 => ModelCommand::List,
                2 => match parts[1].to_ascii_lowercase().as_str() {
                    "list" => ModelCommand::List,
                    "use" => ModelCommand::Usage,
                    _ => ModelCommand::Use(parts[1].to_string()),
                },
                3 if parts[1].eq_ignore_ascii_case("use") => {
                    ModelCommand::Use(parts[2].to_string())
                }
                _ => ModelCommand::Usage,
            };
            SlashCommand::Model(model)
        }
        "/privacy" => {
            let privacy = match parts.len() {
                1 => PrivacyCommand::Status,
                2 => match parts[1].to_ascii_lowercase().as_str() {
                    "status" => PrivacyCommand::Status,
                    "on" => PrivacyCommand::On,
                    "off" => PrivacyCommand::Off,
                    "revoke" => PrivacyCommand::Revoke(None),
                    _ => PrivacyCommand::Usage,
                },
                3 => {
                    let action = parts[1].to_ascii_lowercase();
                    let target = parts[2].to_ascii_lowercase();
                    match (action.as_str(), target.as_str()) {
                        ("grant", "processing") => {
                            PrivacyCommand::Grant(PrivacyGrantTarget::Processing)
                        }
                        ("grant", "persistence") => {
                            PrivacyCommand::Grant(PrivacyGrantTarget::Persistence)
                        }
                        ("grant", "disclosure") => {
                            PrivacyCommand::Grant(PrivacyGrantTarget::Disclosure)
                        }
                        ("revoke", "processing") => {
                            PrivacyCommand::Revoke(Some(PrivacyGrantTarget::Processing))
                        }
                        ("revoke", "persistence") => {
                            PrivacyCommand::Revoke(Some(PrivacyGrantTarget::Persistence))
                        }
                        ("revoke", "disclosure") => {
                            PrivacyCommand::Revoke(Some(PrivacyGrantTarget::Disclosure))
                        }
                        ("revoke", "all") => PrivacyCommand::Revoke(None),
                        _ => PrivacyCommand::Usage,
                    }
                }
                _ => PrivacyCommand::Usage,
            };
            SlashCommand::Privacy(privacy)
        }
        "/mcp" => {
            let mcp = match parts.len() {
                1 => McpCommand::Status,
                2 => match parts[1].to_ascii_lowercase().as_str() {
                    "status" => McpCommand::Status,
                    "trust" => McpCommand::Trust,
                    "untrust" => McpCommand::Untrust,
                    _ => McpCommand::Usage,
                },
                3 => match parts[1].to_ascii_lowercase().as_str() {
                    "activate" => McpCommand::Activate(parts[2].to_string()),
                    "stop" => McpCommand::Stop(parts[2].to_string()),
                    _ => McpCommand::Usage,
                },
                _ => McpCommand::Usage,
            };
            SlashCommand::Mcp(mcp)
        }
        _ => SlashCommand::Unknown {
            input: clean_line(trimmed),
        },
    };
    Some(command)
}

/// Route one input line: empty, prompt text, or a slash command.
pub fn route_input(line: &str) -> InputRoute {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return InputRoute::Empty;
    }
    match parse_command(trimmed) {
        Some(command) => InputRoute::Command(command),
        None => InputRoute::Prompt(trimmed.to_string()),
    }
}

pub fn format_help() -> String {
    [
        "xlr commands:",
        "  /help            Show this command list",
        "  /status          Show session, model, and mode status",
        "  /sessions        List saved sessions for this directory",
        "  /resume <id>     Resume a saved session by id or unique prefix",
        "  /clear           Start a fresh session",
        "  /plan [on|off]   Toggle read-only plan mode",
        "  /provider [list|<name>]  List provider profiles or switch profile for this session (read-only)",
        "  /model [list|<name>]     Show model metadata or switch model for this session",
        "  /privacy [status|on|off]  Show or toggle privacy mode",
        "  /privacy grant <processing|persistence|disclosure>  Grant an ephemeral privacy grant",
        "  /privacy revoke [processing|persistence|disclosure|all]  Revoke grants (default all)",
        "  /mcp [status|trust|untrust]  Show configured MCP servers or manage project trust",
        "  /mcp activate <server>  Activate a configured MCP server on demand",
        "  /mcp stop <server|all>  Stop active MCP server(s)",
        "  /exit, /quit     Quit xlr",
        "",
        "keys: Ctrl+C clears the line or aborts a turn (double exits); Ctrl+D exits on an empty line",
    ]
    .join("\n")
        + "\n"
}

pub fn format_usage(command: &str) -> String {
    match command {
        "/plan" => "usage: /plan [on|off]\n".to_string(),
        "/sessions" => "usage: /sessions\n".to_string(),
        "/provider" | "/providers" => "usage: /provider [list|use <name>|<name>]\n".to_string(),
        "/model" => "usage: /model [list|use <name>|<name>]\n".to_string(),
        "/resume" => "usage: /resume <id>\n".to_string(),
        "/privacy" => "usage: /privacy [status|on|off|grant <processing|persistence|disclosure>|revoke [processing|persistence|disclosure|all]]\n".to_string(),
        "/mcp" => "usage: /mcp [status|trust|untrust|activate <server>|stop <server|all>]\n".to_string(),
        other => format!("usage: {}\n", clean_line(other)),
    }
}

pub fn format_sessions(summaries: &[SessionSummary]) -> String {
    if summaries.is_empty() {
        return "no saved sessions\n".to_string();
    }
    let mut out = String::from("saved sessions:\n");
    for summary in summaries {
        let id = clean_line(&summary.id);
        let storage = match summary.storage {
            SessionStorage::V2 => "[v2]",
            SessionStorage::Legacy => "[v1 read-only]",
        };
        let count = summary.message_count;
        let messages = if count == 1 {
            "1 message".to_string()
        } else {
            format!("{count} messages")
        };
        let preview = sanitize_text(&summary.preview)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let preview = truncate_chars(&preview, 80);
        if preview.is_empty() {
            out.push_str(&format!("  {id}  {storage}  {messages}\n"));
        } else {
            out.push_str(&format!("  {id}  {storage}  {messages}  {preview}\n"));
        }
    }
    out
}

pub fn format_resumed(id: &str, storage: &str, messages: usize) -> String {
    let id = clean_line(id);
    let storage = clean_line(storage);
    let count = if messages == 1 {
        "1 message".to_string()
    } else {
        format!("{messages} messages")
    };
    format!("resumed session {id} [{storage}] ({count})\n")
}

pub fn format_unknown_command(input: &str) -> String {
    format!(
        "unknown command: {}. Type /help for available commands.\n",
        clean_line(input)
    )
}

pub fn format_plan_mode(enabled: bool) -> String {
    if enabled {
        "plan mode: on (read-only)\n".to_string()
    } else {
        "plan mode: off\n".to_string()
    }
}

pub fn format_cleared() -> String {
    "session cleared\n".to_string()
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PrivacyStatusInfo {
    pub privacy_mode: bool,
    pub tainted: bool,
    pub persistence_frozen: bool,
    pub processing_grant: bool,
    pub persistence_grant: bool,
    pub disclosure_destination: Option<String>,
    pub restricted_path_rule_count: usize,
}

fn privacy_grant_label(granted: bool) -> &'static str {
    if granted { "granted" } else { "none" }
}

fn privacy_disclosure_label(destination: &Option<String>) -> String {
    match destination {
        Some(destination) => {
            let clean = clean_line(destination);
            if clean.is_empty() {
                "granted".to_string()
            } else {
                clean
            }
        }
        None => "none".to_string(),
    }
}

pub fn format_privacy_status(info: &PrivacyStatusInfo) -> String {
    let mode = if info.privacy_mode { "on" } else { "off" };
    let tainted = if info.tainted { "yes" } else { "no" };
    let frozen = if info.persistence_frozen { "yes" } else { "no" };
    format!(
        "privacy:  mode {mode} · tainted {tainted} · persistence frozen {frozen}\n\
         grants:   processing {} · persistence {} · disclosure {}\n\
         rules:    {} restricted path rule(s)\n",
        privacy_grant_label(info.processing_grant),
        privacy_grant_label(info.persistence_grant),
        privacy_disclosure_label(&info.disclosure_destination),
        info.restricted_path_rule_count
    )
}

pub fn format_privacy_summary(info: &PrivacyStatusInfo) -> String {
    let mode = if info.privacy_mode { "on" } else { "off" };
    let tainted = if info.tainted { "yes" } else { "no" };
    let frozen = if info.persistence_frozen { "yes" } else { "no" };
    format!(
        "mode {mode} · tainted {tainted} · persistence frozen {frozen} · grants processing {} / persistence {} / disclosure {} · restricted paths {}",
        privacy_grant_label(info.processing_grant),
        privacy_grant_label(info.persistence_grant),
        privacy_disclosure_label(&info.disclosure_destination),
        info.restricted_path_rule_count
    )
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct McpServerStatus {
    pub name: String,
    pub scope: &'static str,
    pub disabled: bool,
    pub untrusted: bool,
    pub pid: Option<u32>,
    pub tool_count: usize,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct McpStatusInfo {
    pub servers: Vec<McpServerStatus>,
    pub warnings: Vec<String>,
}

impl McpStatusInfo {
    /// Counts of configured (trusted), active, and untrusted servers.
    pub fn counts(&self) -> (usize, usize, usize) {
        let untrusted = self
            .servers
            .iter()
            .filter(|server| server.untrusted)
            .count();
        let configured = self
            .servers
            .iter()
            .filter(|server| !server.untrusted)
            .count();
        let active = self
            .servers
            .iter()
            .filter(|server| !server.untrusted && !server.disabled && server.pid.is_some())
            .count();
        (configured, active, untrusted)
    }

    pub fn summary(&self) -> McpSummaryInfo {
        let (configured, active, untrusted) = self.counts();
        McpSummaryInfo {
            configured,
            active,
            untrusted,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct McpSummaryInfo {
    pub configured: usize,
    pub active: usize,
    pub untrusted: usize,
}

fn clean_message(raw: &str, limit: usize) -> String {
    let cleaned = sanitize_text(raw)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    truncate_chars(&cleaned, limit)
}

fn push_mcp_warnings(out: &mut String, warnings: &[String]) {
    if warnings.is_empty() {
        return;
    }
    out.push_str("warnings:\n");
    for warning in warnings {
        out.push_str(&format!("  - {}\n", clean_message(warning, 200)));
    }
}

pub fn format_mcp_status(info: &McpStatusInfo) -> String {
    if info.servers.is_empty() {
        let mut out = "no MCP servers configured\n".to_string();
        push_mcp_warnings(&mut out, &info.warnings);
        return out;
    }
    let mut out = String::from("MCP servers:\n");
    for server in &info.servers {
        let name = clean_line(&server.name);
        let scope = clean_line(server.scope);
        let (state, tools) = if server.untrusted {
            ("untrusted".to_string(), String::new())
        } else if server.disabled {
            ("disabled".to_string(), String::new())
        } else if let Some(pid) = server.pid {
            let tools = if server.tool_count == 1 {
                "1 tool".to_string()
            } else {
                format!("{} tools", server.tool_count)
            };
            (format!("active (pid {pid})"), tools)
        } else {
            ("idle".to_string(), String::new())
        };
        if tools.is_empty() {
            out.push_str(&format!("  {name}  [{scope}]  {state}\n"));
        } else {
            out.push_str(&format!("  {name}  [{scope}]  {state}  {tools}\n"));
        }
    }
    push_mcp_warnings(&mut out, &info.warnings);
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProviderProfileInfo {
    pub name: String,
    pub protocol: String,
    pub endpoint: String,
    pub model: Option<String>,
    pub active: bool,
}

pub fn format_provider_list(profiles: &[ProviderProfileInfo]) -> String {
    if profiles.is_empty() {
        return "no provider profiles configured\n".to_string();
    }
    let mut out = String::from("provider profiles:\n");
    for profile in profiles {
        let marker = if profile.active { "*" } else { " " };
        let name = clean_line(&profile.name);
        let protocol = clean_line(&profile.protocol);
        let endpoint = clean_line(&profile.endpoint);
        let model = profile
            .model
            .as_deref()
            .map(clean_line)
            .filter(|model| !model.is_empty());
        match model {
            Some(model) => out.push_str(&format!(
                "  {marker} {name}  {protocol}  {endpoint}  model {model}\n"
            )),
            None => out.push_str(&format!(
                "  {marker} {name}  {protocol}  {endpoint}  (no default model)\n"
            )),
        }
    }
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProfileModelInfo {
    pub name: String,
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelStatusInfo {
    pub model: String,
    pub context_window: u64,
    pub max_output_tokens: Option<u64>,
    pub source: String,
    pub active_profile: Option<String>,
    pub profile_models: Vec<ProfileModelInfo>,
}

pub fn format_model_status(info: &ModelStatusInfo) -> String {
    let model = clean_line(&info.model);
    let model = if model.is_empty() { "(none)" } else { &model };
    let source = clean_line(&info.source);
    let mut out = format!(
        "model:    {model}\ncontext:  {} tokens ({source})\n",
        info.context_window
    );
    if let Some(max) = info.max_output_tokens {
        out.push_str(&format!("max output: {max}\n"));
    }
    if let Some(profile) = &info.active_profile {
        let profile = clean_line(profile);
        if info.profile_models.is_empty() {
            out.push_str(&format!("profile:  {profile} (no declared models)\n"));
        } else {
            out.push_str(&format!("profile:  {profile}\ndeclared models:\n"));
            for entry in &info.profile_models {
                let name = clean_line(&entry.name);
                let marker = if name == model { "*" } else { " " };
                let mut line = format!("  {marker} {name}");
                if let Some(context) = entry.context_window {
                    line.push_str(&format!("  context {context}"));
                }
                if let Some(max) = entry.max_output_tokens {
                    line.push_str(&format!("  max output {max}"));
                }
                out.push_str(&line);
                out.push('\n');
            }
        }
    }
    out
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StatusInfo {
    pub model: String,
    pub protocol: String,
    /// Active profile name, or `None` when running from installation env config.
    pub provider_profile: Option<String>,
    pub context_window: u64,
    pub max_output_tokens: Option<u64>,
    pub metadata_source: String,
    pub cwd: String,
    pub session: String,
    pub messages: usize,
    pub plan_mode: bool,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    pub usage_calls: usize,
    pub privacy: Option<PrivacyStatusInfo>,
    pub mcp: Option<McpSummaryInfo>,
}

pub fn format_status(info: &StatusInfo) -> String {
    let model = clean_line(&info.model);
    let model = if model.is_empty() { "(none)" } else { &model };
    let protocol = clean_line(&info.protocol);
    let cwd = sanitize_text(&info.cwd).replace('\n', " ");
    let session = clean_line(&info.session);
    let session = if session.is_empty() {
        "(none)"
    } else {
        &session
    };
    let mode = if info.plan_mode {
        "plan (read-only)"
    } else {
        "normal"
    };
    let provider_line = match &info.provider_profile {
        Some(profile) => format!("provider: profile \"{}\" ({protocol})", clean_line(profile)),
        None => format!("provider: env ({protocol})"),
    };
    let metadata_source = clean_line(&info.metadata_source);
    let context_line = match info.max_output_tokens {
        Some(max) => format!(
            "context:  {} tokens ({metadata_source}, max output {max})",
            info.context_window
        ),
        None => format!(
            "context:  {} tokens ({metadata_source})",
            info.context_window
        ),
    };
    let count = if info.usage_calls == 1 { "" } else { "s" };
    let mut lines = vec![
        provider_line,
        format!("model:    {model}"),
        context_line,
        format!("cwd:      {cwd}"),
        format!("mode:     {mode}"),
        format!("session:  {session}"),
        format!(
            "history:  {} messages · tokens {} in / {} out ({} cached, {} call{count})",
            info.messages,
            info.prompt_tokens,
            info.completion_tokens,
            info.cached_tokens,
            info.usage_calls
        ),
    ];
    if let Some(privacy) = &info.privacy {
        lines.push(format!("privacy:  {}", format_privacy_summary(privacy)));
    }
    if let Some(mcp) = &info.mcp
        && (mcp.configured > 0 || mcp.active > 0 || mcp.untrusted > 0)
    {
        let mut parts = vec![
            format!("{} configured", mcp.configured),
            format!("{} active", mcp.active),
        ];
        if mcp.untrusted > 0 {
            parts.push(format!("{} untrusted", mcp.untrusted));
        }
        lines.push(format!("mcp:      {}", parts.join(" · ")));
    }
    lines.join("\n") + "\n"
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn routes_plain_prompts_empty_and_slash_commands() {
        assert_eq!(route_input("   "), InputRoute::Empty);
        assert_eq!(
            route_input("hello /world"),
            InputRoute::Prompt("hello /world".to_string())
        );
        assert_eq!(
            route_input("  /help  "),
            InputRoute::Command(SlashCommand::Help)
        );
        assert_eq!(
            route_input("/status"),
            InputRoute::Command(SlashCommand::Status)
        );
        assert_eq!(
            route_input("/clear"),
            InputRoute::Command(SlashCommand::Clear)
        );
        assert_eq!(
            route_input("/sessions"),
            InputRoute::Command(SlashCommand::Sessions)
        );
        assert_eq!(
            route_input("/resume abc123"),
            InputRoute::Command(SlashCommand::Resume("abc123".to_string()))
        );
        assert_eq!(
            route_input("/resume"),
            InputRoute::Command(SlashCommand::Usage { command: "/resume" })
        );
        assert_eq!(
            route_input("/resume a b"),
            InputRoute::Command(SlashCommand::Usage { command: "/resume" })
        );
        assert_eq!(
            route_input("/sessions extra"),
            InputRoute::Command(SlashCommand::Usage {
                command: "/sessions"
            })
        );
        assert_eq!(format_usage("/resume"), "usage: /resume <id>\n");
        assert_eq!(format_usage("/sessions"), "usage: /sessions\n");
        assert_eq!(
            route_input("/exit"),
            InputRoute::Command(SlashCommand::Exit)
        );
        assert_eq!(
            route_input("/quit"),
            InputRoute::Command(SlashCommand::Exit)
        );
    }

    #[test]
    fn plan_command_handles_toggle_on_off_and_bad_usage() {
        assert_eq!(
            route_input("/plan"),
            InputRoute::Command(SlashCommand::Plan(PlanSetting::Toggle))
        );
        assert_eq!(
            route_input("/plan on"),
            InputRoute::Command(SlashCommand::Plan(PlanSetting::On))
        );
        assert_eq!(
            route_input("/plan OFF"),
            InputRoute::Command(SlashCommand::Plan(PlanSetting::Off))
        );
        assert_eq!(
            route_input("/plan maybe"),
            InputRoute::Command(SlashCommand::Usage { command: "/plan" })
        );
        assert_eq!(
            route_input("/plan on extra"),
            InputRoute::Command(SlashCommand::Usage { command: "/plan" })
        );
        assert_eq!(format_usage("/plan"), "usage: /plan [on|off]\n");
    }

    #[test]
    fn unknown_commands_have_clean_bounded_messages_without_controls() {
        let cmd = parse_command("/bogus\x1b[31m command\x07").unwrap();
        let SlashCommand::Unknown { input } = cmd else {
            panic!("expected unknown: {cmd:?}");
        };
        assert!(!input.contains('\x1b'));
        assert!(!input.contains('\x07'));
        assert!(input.starts_with("/bogus"));
        let message = format_unknown_command("/bogus\x1b[2J");
        assert!(message.starts_with("unknown command: /bogus"));
        assert!(message.contains("/help"));
        assert!(!message.contains('\x1b'));
        let long = format!("//{}", "x".repeat(200));
        let message = format_unknown_command(&long);
        assert!(message.contains('…'));
        assert!(message.lines().next().unwrap().chars().count() < 140);
    }

    #[test]
    fn help_lists_every_supported_command() {
        let help = format_help();
        for expected in [
            "/help",
            "/status",
            "/sessions",
            "/resume <id>",
            "/clear",
            "/plan [on|off]",
            "/provider [list|<name>]",
            "/model [list|<name>]",
            "/privacy",
            "/exit",
            "/quit",
        ] {
            assert!(help.contains(expected), "missing {expected} in {help}");
        }
        assert!(!help.contains('\x1b'));
    }

    #[test]
    fn privacy_command_parses_status_mode_grants_and_revokes() {
        assert_eq!(
            route_input("/privacy"),
            InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Status))
        );
        assert_eq!(
            route_input("/privacy status"),
            InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Status))
        );
        assert_eq!(
            route_input("/privacy ON"),
            InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::On))
        );
        assert_eq!(
            route_input("/privacy off"),
            InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Off))
        );
        for (line, target) in [
            ("/privacy grant processing", PrivacyGrantTarget::Processing),
            (
                "/privacy grant persistence",
                PrivacyGrantTarget::Persistence,
            ),
            ("/privacy grant disclosure", PrivacyGrantTarget::Disclosure),
        ] {
            assert_eq!(
                route_input(line),
                InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Grant(target)))
            );
        }
        assert_eq!(
            route_input("/privacy revoke"),
            InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Revoke(None)))
        );
        assert_eq!(
            route_input("/privacy revoke all"),
            InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Revoke(None)))
        );
        assert_eq!(
            route_input("/privacy revoke processing"),
            InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Revoke(Some(
                PrivacyGrantTarget::Processing
            ))))
        );
        assert_eq!(
            route_input("/privacy revoke persistence"),
            InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Revoke(Some(
                PrivacyGrantTarget::Persistence
            ))))
        );
        assert_eq!(
            route_input("/privacy revoke disclosure"),
            InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Revoke(Some(
                PrivacyGrantTarget::Disclosure
            ))))
        );
        for bad in [
            "/privacy maybe",
            "/privacy grant",
            "/privacy grant all",
            "/privacy revoke bogus",
            "/privacy on extra",
        ] {
            assert_eq!(
                route_input(bad),
                InputRoute::Command(SlashCommand::Privacy(PrivacyCommand::Usage)),
                "{bad}"
            );
        }
        assert_eq!(
            format_usage("/privacy"),
            "usage: /privacy [status|on|off|grant <processing|persistence|disclosure>|revoke [processing|persistence|disclosure|all]]\n"
        );
    }

    #[test]
    fn status_and_plan_formatters_are_pure_and_sanitized() {
        let info = StatusInfo {
            model: "demo\x1b[31m-model".to_string(),
            protocol: "chat-completions".to_string(),
            provider_profile: None,
            context_window: 128_000,
            max_output_tokens: None,
            metadata_source: "default".to_string(),
            cwd: "/tmp/work\nnext".to_string(),
            session: "abc123 (v2)".to_string(),
            messages: 4,
            plan_mode: true,
            prompt_tokens: 12,
            completion_tokens: 3,
            cached_tokens: 1,
            usage_calls: 2,
            privacy: Some(PrivacyStatusInfo {
                privacy_mode: true,
                tainted: true,
                persistence_frozen: true,
                processing_grant: true,
                persistence_grant: false,
                disclosure_destination: Some("env|proto|https://x\x1b[31m|m".to_string()),
                restricted_path_rule_count: 2,
            }),
            mcp: None,
        };
        let status = format_status(&info);
        assert!(
            status.contains("provider: env (chat-completions)"),
            "{status}"
        );
        assert!(status.contains("model:    demo-model"), "{status}");
        assert!(!status.contains('\x1b'));
        assert!(status.contains("mode:     plan (read-only)"), "{status}");
        assert!(status.contains("session:  abc123 (v2)"), "{status}");
        assert!(status.contains("4 messages"), "{status}");
        assert!(status.contains("12 in / 3 out"), "{status}");
        assert!(status.contains("2 calls"), "{status}");
        assert!(status.contains("privacy:  mode on"), "{status}");
        assert!(status.contains("tainted yes"), "{status}");
        assert!(status.contains("processing granted"), "{status}");
        assert!(status.contains("restricted paths 2"), "{status}");
        let privacy_status = format_privacy_status(info.privacy.as_ref().unwrap());
        assert!(
            privacy_status.contains("privacy:  mode on"),
            "{privacy_status}"
        );
        assert!(privacy_status.contains("tainted yes"), "{privacy_status}");
        assert!(
            privacy_status.contains("persistence frozen yes"),
            "{privacy_status}"
        );
        assert!(
            privacy_status.contains("processing granted"),
            "{privacy_status}"
        );
        assert!(
            privacy_status.contains("persistence none"),
            "{privacy_status}"
        );
        assert!(
            privacy_status.contains("env|proto|https://x"),
            "{privacy_status}"
        );
        assert!(
            privacy_status.contains("2 restricted path rule(s)"),
            "{privacy_status}"
        );
        assert!(!privacy_status.contains('\x1b'));
        assert_eq!(format_plan_mode(true), "plan mode: on (read-only)\n");
        assert_eq!(format_plan_mode(false), "plan mode: off\n");
        assert_eq!(format_cleared(), "session cleared\n");
    }

    #[test]
    fn session_list_and_resume_formatters_are_clean_and_bounded() {
        assert_eq!(format_sessions(&[]), "no saved sessions\n");
        let summaries = vec![
            SessionSummary {
                id: "abc123".to_string(),
                path: "unused".into(),
                cwd: "/tmp/work".to_string(),
                model: "m".to_string(),
                created_at: "2026-01-01T00:00:00.000Z".to_string(),
                updated_at: "2026-01-01T00:00:02.000Z".to_string(),
                message_count: 4,
                preview: "first \x1b[31mquestion\x07\nnext".to_string(),
                git: None,
                storage: SessionStorage::V2,
            },
            SessionSummary {
                id: "legacy\x1b[2J".to_string(),
                path: "unused".into(),
                cwd: "/tmp/work".to_string(),
                model: "m".to_string(),
                created_at: "2026-01-01T00:00:00.000Z".to_string(),
                updated_at: "2026-01-01T00:00:01.000Z".to_string(),
                message_count: 1,
                preview: String::new(),
                git: None,
                storage: SessionStorage::Legacy,
            },
        ];
        let text = format_sessions(&summaries);
        assert!(text.starts_with("saved sessions:\n"), "{text}");
        assert!(
            text.contains("abc123  [v2]  4 messages  first question next"),
            "{text}"
        );
        assert!(text.contains("[v1 read-only]  1 message"), "{text}");
        assert!(!text.contains('\x1b'));
        assert!(!text.contains('\x07'));
        let resumed = format_resumed("abc123\x1b[31m", "v2", 4);
        assert_eq!(resumed, "resumed session abc123 [v2] (4 messages)\n");
        assert!(!resumed.contains('\x1b'));
    }

    #[test]
    fn mcp_command_parses_status_trust_activate_stop_and_usage() {
        assert_eq!(
            route_input("/mcp"),
            InputRoute::Command(SlashCommand::Mcp(McpCommand::Status))
        );
        assert_eq!(
            route_input("/mcp status"),
            InputRoute::Command(SlashCommand::Mcp(McpCommand::Status))
        );
        assert_eq!(
            route_input("/mcp trust"),
            InputRoute::Command(SlashCommand::Mcp(McpCommand::Trust))
        );
        assert_eq!(
            route_input("/mcp UNTRUST"),
            InputRoute::Command(SlashCommand::Mcp(McpCommand::Untrust))
        );
        assert_eq!(
            route_input("/mcp activate mock"),
            InputRoute::Command(SlashCommand::Mcp(McpCommand::Activate("mock".to_string())))
        );
        assert_eq!(
            route_input("/mcp stop mock"),
            InputRoute::Command(SlashCommand::Mcp(McpCommand::Stop("mock".to_string())))
        );
        assert_eq!(
            route_input("/mcp stop all"),
            InputRoute::Command(SlashCommand::Mcp(McpCommand::Stop("all".to_string())))
        );
        for bad in [
            "/mcp maybe",
            "/mcp trust extra",
            "/mcp activate",
            "/mcp stop",
            "/mcp activate a b",
        ] {
            assert_eq!(
                route_input(bad),
                InputRoute::Command(SlashCommand::Mcp(McpCommand::Usage)),
                "{bad}"
            );
        }
        assert_eq!(
            format_usage("/mcp"),
            "usage: /mcp [status|trust|untrust|activate <server>|stop <server|all>]\n"
        );
        let help = format_help();
        assert!(help.contains("/mcp"), "{help}");
        assert!(help.contains("/mcp activate <server>"), "{help}");
    }

    #[test]
    fn mcp_status_formatter_lists_states_warnings_and_sanitizes() {
        assert_eq!(
            format_mcp_status(&McpStatusInfo::default()),
            "no MCP servers configured\n"
        );
        let info = McpStatusInfo {
            servers: vec![
                McpServerStatus {
                    name: "zzz\x1b[31m".to_string(),
                    scope: "global",
                    disabled: false,
                    untrusted: false,
                    pid: None,
                    tool_count: 0,
                },
                McpServerStatus {
                    name: "mock".to_string(),
                    scope: "global",
                    disabled: false,
                    untrusted: false,
                    pid: Some(4321),
                    tool_count: 3,
                },
                McpServerStatus {
                    name: "off".to_string(),
                    scope: "project",
                    disabled: true,
                    untrusted: false,
                    pid: None,
                    tool_count: 0,
                },
                McpServerStatus {
                    name: "proj".to_string(),
                    scope: "project",
                    disabled: false,
                    untrusted: true,
                    pid: None,
                    tool_count: 0,
                },
            ],
            warnings: vec!["bad \x1b[2J warning\nnext".to_string()],
        };
        let text = format_mcp_status(&info);
        assert!(text.starts_with("MCP servers:\n"), "{text}");
        assert!(text.contains("zzz  [global]  idle"), "{text}");
        assert!(
            text.contains("mock  [global]  active (pid 4321)  3 tools"),
            "{text}"
        );
        assert!(text.contains("off  [project]  disabled"), "{text}");
        assert!(text.contains("proj  [project]  untrusted"), "{text}");
        assert!(text.contains("warnings:\n  - bad warning next"), "{text}");
        assert!(!text.contains('\x1b'));
        assert!(!text.contains('\x07'));
        assert_eq!(info.counts(), (3, 1, 1));
        let summary = info.summary();
        assert_eq!(summary.configured, 3);
        assert_eq!(summary.active, 1);
        assert_eq!(summary.untrusted, 1);
    }

    #[test]
    fn status_formatter_includes_mcp_summary_only_when_present() {
        let mut info = StatusInfo {
            model: "m".to_string(),
            protocol: "chat-completions".to_string(),
            provider_profile: None,
            context_window: 128_000,
            max_output_tokens: None,
            metadata_source: "default".to_string(),
            cwd: "/tmp/work".to_string(),
            session: "(none)".to_string(),
            messages: 0,
            plan_mode: false,
            prompt_tokens: 0,
            completion_tokens: 0,
            cached_tokens: 0,
            usage_calls: 0,
            privacy: None,
            mcp: Some(McpSummaryInfo {
                configured: 1,
                active: 1,
                untrusted: 0,
            }),
        };
        let status = format_status(&info);
        assert!(
            status.contains("mcp:      1 configured · 1 active"),
            "{status}"
        );
        assert!(!status.contains("untrusted"), "{status}");
        info.mcp = Some(McpSummaryInfo {
            configured: 0,
            active: 0,
            untrusted: 0,
        });
        assert!(!format_status(&info).contains("mcp:"), "{status}");
        info.mcp = Some(McpSummaryInfo {
            configured: 1,
            active: 0,
            untrusted: 2,
        });
        let status = format_status(&info);
        assert!(
            status.contains("mcp:      1 configured · 0 active · 2 untrusted"),
            "{status}"
        );
    }
    #[test]
    fn provider_and_model_commands_parse_list_use_and_usage() {
        assert_eq!(
            route_input("/provider"),
            InputRoute::Command(SlashCommand::Provider(ProviderCommand::List))
        );
        assert_eq!(
            route_input("/providers"),
            InputRoute::Command(SlashCommand::Provider(ProviderCommand::List))
        );
        assert_eq!(
            route_input("/provider list"),
            InputRoute::Command(SlashCommand::Provider(ProviderCommand::List))
        );
        assert_eq!(
            route_input("/providers LIST"),
            InputRoute::Command(SlashCommand::Provider(ProviderCommand::List))
        );
        assert_eq!(
            route_input("/provider local"),
            InputRoute::Command(SlashCommand::Provider(ProviderCommand::Use(
                "local".to_string()
            )))
        );
        assert_eq!(
            route_input("/provider use local"),
            InputRoute::Command(SlashCommand::Provider(ProviderCommand::Use(
                "local".to_string()
            )))
        );
        for bad in [
            "/provider use",
            "/provider use a b",
            "/provider a b",
            "/providers extra more",
        ] {
            assert_eq!(
                route_input(bad),
                InputRoute::Command(SlashCommand::Provider(ProviderCommand::Usage)),
                "{bad}"
            );
        }
        assert_eq!(
            route_input("/model"),
            InputRoute::Command(SlashCommand::Model(ModelCommand::List))
        );
        assert_eq!(
            route_input("/model list"),
            InputRoute::Command(SlashCommand::Model(ModelCommand::List))
        );
        assert_eq!(
            route_input("/model claude-sonnet-4"),
            InputRoute::Command(SlashCommand::Model(ModelCommand::Use(
                "claude-sonnet-4".to_string()
            )))
        );
        assert_eq!(
            route_input("/model use anthropic/claude-sonnet-4"),
            InputRoute::Command(SlashCommand::Model(ModelCommand::Use(
                "anthropic/claude-sonnet-4".to_string()
            )))
        );
        for bad in ["/model use", "/model use a b", "/model a b"] {
            assert_eq!(
                route_input(bad),
                InputRoute::Command(SlashCommand::Model(ModelCommand::Usage)),
                "{bad}"
            );
        }
        assert_eq!(
            format_usage("/provider"),
            "usage: /provider [list|use <name>|<name>]\n"
        );
        assert_eq!(
            format_usage("/model"),
            "usage: /model [list|use <name>|<name>]\n"
        );
        let help = format_help();
        assert!(help.contains("/provider [list|<name>]"), "{help}");
        assert!(help.contains("/model [list|<name>]"), "{help}");
    }

    #[test]
    fn provider_list_and_model_status_formatters_mark_active_and_sanitize() {
        assert_eq!(
            format_provider_list(&[]),
            "no provider profiles configured\n"
        );
        let profiles = vec![
            ProviderProfileInfo {
                name: "local".to_string(),
                protocol: "chat-completions".to_string(),
                endpoint: "http://127.0.0.1:1234/v1".to_string(),
                model: Some("m1".to_string()),
                active: true,
            },
            ProviderProfileInfo {
                name: "other\x1b[31m".to_string(),
                protocol: "anthropic".to_string(),
                endpoint: "https://api.example.com/v1".to_string(),
                model: None,
                active: false,
            },
        ];
        let text = format_provider_list(&profiles);
        assert!(text.starts_with("provider profiles:\n"), "{text}");
        assert!(
            text.contains("  * local  chat-completions  http://127.0.0.1:1234/v1  model m1"),
            "{text}"
        );
        assert!(
            text.contains("    other  anthropic  https://api.example.com/v1  (no default model)"),
            "{text}"
        );
        assert!(!text.contains('\x1b'));

        let info = ModelStatusInfo {
            model: "claude-sonnet-4".to_string(),
            context_window: 200_000,
            max_output_tokens: Some(8192),
            source: "profile-model".to_string(),
            active_profile: Some("local".to_string()),
            profile_models: vec![
                ProfileModelInfo {
                    name: "claude-sonnet-4".to_string(),
                    context_window: Some(100_000),
                    max_output_tokens: None,
                },
                ProfileModelInfo {
                    name: "plain".to_string(),
                    context_window: None,
                    max_output_tokens: Some(1024),
                },
            ],
        };
        let text = format_model_status(&info);
        assert!(text.contains("model:    claude-sonnet-4"), "{text}");
        assert!(
            text.contains("context:  200000 tokens (profile-model)"),
            "{text}"
        );
        assert!(text.contains("max output: 8192"), "{text}");
        assert!(text.contains("profile:  local"), "{text}");
        assert!(
            text.contains("  * claude-sonnet-4  context 100000"),
            "{text}"
        );
        assert!(text.contains("    plain  max output 1024"), "{text}");
        let info = ModelStatusInfo {
            model: "m".to_string(),
            context_window: 128_000,
            max_output_tokens: None,
            source: "default".to_string(),
            active_profile: None,
            profile_models: Vec::new(),
        };
        let text = format_model_status(&info);
        assert!(!text.contains("max output"), "{text}");
        assert!(!text.contains("profile:"), "{text}");
    }

    #[test]
    fn status_formatter_shows_profile_source_and_context_metadata() {
        let info = StatusInfo {
            model: "claude-sonnet-4".to_string(),
            protocol: "anthropic".to_string(),
            provider_profile: Some("work\x1b[31m".to_string()),
            context_window: 200_000,
            max_output_tokens: Some(4096),
            metadata_source: "builtin-catalog".to_string(),
            cwd: "/tmp/work".to_string(),
            session: "(none)".to_string(),
            messages: 0,
            plan_mode: false,
            prompt_tokens: 0,
            completion_tokens: 0,
            cached_tokens: 0,
            usage_calls: 0,
            privacy: None,
            mcp: None,
        };
        let status = format_status(&info);
        assert!(
            status.contains("provider: profile \"work\" (anthropic)"),
            "{status}"
        );
        assert!(
            status.contains("context:  200000 tokens (builtin-catalog, max output 4096)"),
            "{status}"
        );
        assert!(!status.contains('\x1b'));
    }
}
