//! `xlr` — Rust terminal coding agent CLI (`-p` print mode and inline interactive REPL).

mod commands;
mod md;
mod privacy;
mod sessions;
mod theme;
mod tui;

use std::io::{IsTerminal, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::{Arc, Mutex};
use tokio_util::sync::CancellationToken;
use xlr_core::{Agent, AgentConfig, AgentEvent, ApproveFn, build_system_prompt};
use xlr_providers::{ProviderConfig, UnifiedProvider};
use xlr_runtime::{
    DestinationFingerprint, LoadedMcpConfig, McpManager, McpManagerOptions, McpServerConfig,
    PrivacyLoadOptions, PrivacySessionState, ResolveConfigOptions, ToolRuntime,
    build_prompt_context_with_privacy, compute_destination_fingerprint, format_mcp_index,
    load_privacy_policy_with_options, resolve_config,
};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_STDIN_BYTES: usize = 2 * 1024 * 1024;
pub(crate) const DENY_HINT: &str =
    "denied (non-interactive mode; pass --yes to auto-approve dangerous tools)";

const HELP: &str = "\
xlr — lightweight terminal coding agent

usage:
  xlr --version
  xlr --help
  xlr --config <env-file> -p [options] [prompt]
  xlr -p <prompt>
  xlr [--config <env-file>] [options]

options:
  --version, -v        Print the version and exit
  --help, -h           Show this help text and exit
  --config <file>      Explicit env config file (bypasses ~/.xlr/providers.json)
  --profile <name>     Use a named profile from ~/.xlr/providers.json (read-only)
  --context-window <n> Override the model context window in tokens (>= 1)
  -p, --print [prompt] Run one non-interactive turn and exit (stdin prompt when omitted)
  --model <name>       Override the model for this invocation
  --plan               Read-only plan mode (overrides --yes)
  -y, --yes            Auto-approve dangerous tools
  --json               Emit NDJSON events on stdout (requires --print)
  --privacy            Enable privacy mode and enforce privacy.json policy (fail closed)
  --cwd <dir>          Working directory (default: current directory)
  --max-turns <n>      Positive integer turn limit (requires --print)
  --no-session         Do not create or write session files (print and interactive)
  --resume <id>        Resume a saved session by exact id or unique prefix
  -c, --continue       Resume the newest saved session for this directory

Without --print, xlr runs an inline interactive REPL on a TTY (or clean line mode when stdin
is piped): slash commands /help, /status, /sessions, /resume <id>, /clear, /plan [on|off],
/provider [list|<name>], /model [list|<name>], /privacy, /mcp, /exit (/quit), and prompts.
";

#[derive(Clone, Debug, Default)]
struct Flags {
    config: Option<PathBuf>,
    profile: Option<String>,
    context_window: Option<u64>,
    print: bool,
    json: bool,
    cwd: Option<PathBuf>,
    max_turns: Option<usize>,
    no_session: bool,
    resume: Option<String>,
    continue_latest: bool,
    model: Option<String>,
    plan: bool,
    yes: bool,
    privacy: bool,
    inline_prompt: Option<String>,
    positionals: Vec<String>,
    version: bool,
    help: bool,
}

fn parse_flags(args: &[String]) -> Result<Flags, String> {
    let mut flags = Flags::default();
    let mut index = 0usize;
    let mut end_of_options = false;
    while index < args.len() {
        let arg = &args[index];
        if end_of_options {
            flags.positionals.push(arg.clone());
            index += 1;
            continue;
        }
        if arg == "--" {
            end_of_options = true;
            index += 1;
            continue;
        }
        if arg == "--version" || arg == "-v" {
            flags.version = true;
            index += 1;
            continue;
        }
        if arg == "--help" || arg == "-h" {
            flags.help = true;
            index += 1;
            continue;
        }
        if arg == "--config" {
            let Some(value) = args.get(index + 1) else {
                return Err("Option '--config' needs a value".to_string());
            };
            if value.is_empty() {
                return Err("Option '--config' needs a file path".to_string());
            }
            flags.config = Some(PathBuf::from(value));
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--config=") {
            if value.is_empty() {
                return Err("Option '--config' needs a file path".to_string());
            }
            flags.config = Some(PathBuf::from(value));
            index += 1;
            continue;
        }
        if arg == "--profile" {
            let Some(value) = args.get(index + 1) else {
                return Err("Option '--profile' needs a profile name".to_string());
            };
            flags.profile = Some(parse_profile_name(value)?);
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--profile=") {
            flags.profile = Some(parse_profile_name(value)?);
            index += 1;
            continue;
        }
        if arg == "--context-window" {
            let Some(value) = args.get(index + 1) else {
                return Err("Option '--context-window' needs a positive integer".to_string());
            };
            flags.context_window = Some(parse_context_window(value)?);
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--context-window=") {
            flags.context_window = Some(parse_context_window(value)?);
            index += 1;
            continue;
        }
        if arg == "-p" || arg == "--print" {
            flags.print = true;
            if let Some(next) = args.get(index + 1)
                && !next.starts_with('-')
            {
                flags.inline_prompt = Some(next.clone());
                index += 2;
                continue;
            }
            index += 1;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--print=") {
            flags.print = true;
            if !value.is_empty() {
                flags.inline_prompt = Some(value.to_string());
            }
            index += 1;
            continue;
        }
        if arg == "--json" {
            flags.json = true;
            index += 1;
            continue;
        }
        if arg == "--no-session" {
            flags.no_session = true;
            index += 1;
            continue;
        }
        if arg == "--resume" {
            let Some(value) = args.get(index + 1) else {
                return Err("Option '--resume' needs a session id".to_string());
            };
            flags.resume = Some(parse_resume_id(value)?);
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--resume=") {
            flags.resume = Some(parse_resume_id(value)?);
            index += 1;
            continue;
        }
        if arg == "--continue" || arg == "-c" {
            flags.continue_latest = true;
            index += 1;
            continue;
        }
        if arg == "--plan" {
            flags.plan = true;
            index += 1;
            continue;
        }
        if arg == "--yes" || arg == "-y" {
            flags.yes = true;
            index += 1;
            continue;
        }
        if arg == "--privacy" {
            flags.privacy = true;
            index += 1;
            continue;
        }
        if arg == "--model" {
            let Some(value) = args.get(index + 1) else {
                return Err("Option '--model' needs a model name".to_string());
            };
            flags.model = Some(parse_model(value)?);
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--model=") {
            flags.model = Some(parse_model(value)?);
            index += 1;
            continue;
        }
        if arg == "--cwd" {
            let Some(value) = args.get(index + 1) else {
                return Err("Option '--cwd' needs a value".to_string());
            };
            if value.trim().is_empty() {
                return Err("Option '--cwd' needs a directory".to_string());
            }
            flags.cwd = Some(PathBuf::from(value));
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--cwd=") {
            if value.trim().is_empty() {
                return Err("Option '--cwd' needs a directory".to_string());
            }
            flags.cwd = Some(PathBuf::from(value));
            index += 1;
            continue;
        }
        if arg == "--max-turns" {
            let Some(value) = args.get(index + 1) else {
                return Err("Option '--max-turns' needs a value".to_string());
            };
            flags.max_turns = Some(parse_max_turns(value)?);
            index += 2;
            continue;
        }
        if let Some(value) = arg.strip_prefix("--max-turns=") {
            flags.max_turns = Some(parse_max_turns(value)?);
            index += 1;
            continue;
        }
        if arg.starts_with('-') && arg != "-" {
            return Err(format!("Unknown option '{arg}'"));
        }
        flags.positionals.push(arg.clone());
        index += 1;
    }

    if flags.help || flags.version {
        return Ok(flags);
    }
    if flags.resume.is_some() && flags.continue_latest {
        return Err("Options '--resume' and '--continue' cannot be combined".to_string());
    }
    if flags.config.is_some() && flags.profile.is_some() {
        return Err("Options '--config' and '--profile' cannot be combined".to_string());
    }
    if !flags.print {
        if flags.json {
            return Err("Option '--json' requires --print".to_string());
        }
        if flags.max_turns.is_some() {
            return Err("Option '--max-turns' requires --print".to_string());
        }
        if let Some(first) = flags.positionals.first() {
            return Err(format!("Unexpected argument '{first}'"));
        }
    }
    Ok(flags)
}

fn parse_model(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("Option '--model' needs a model name".to_string());
    }
    Ok(trimmed.to_string())
}

fn parse_profile_name(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("Option '--profile' needs a profile name".to_string());
    }
    if trimmed.contains(['\r', '\n']) || trimmed.chars().any(char::is_control) {
        return Err("Option '--profile' needs a single-line profile name".to_string());
    }
    Ok(trimmed.to_string())
}

fn parse_context_window(value: &str) -> Result<u64, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Option '--context-window' must be a positive integer".to_string());
    }
    let parsed: u64 = trimmed
        .parse()
        .map_err(|_| "Option '--context-window' must be a positive integer".to_string())?;
    if parsed == 0 {
        return Err("Option '--context-window' must be a positive integer".to_string());
    }
    Ok(parsed)
}

fn parse_resume_id(value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err("Option '--resume' needs a session id".to_string());
    }
    Ok(trimmed.to_string())
}

fn parse_max_turns(value: &str) -> Result<usize, String> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || !trimmed.bytes().all(|b| b.is_ascii_digit())
        || trimmed.starts_with('0')
    {
        return Err("Option '--max-turns' must be a positive integer".to_string());
    }
    trimmed
        .parse::<usize>()
        .map_err(|_| "Option '--max-turns' must be a positive integer".to_string())
}

fn read_bounded_stdin() -> Result<String, String> {
    if std::io::stdin().is_terminal() {
        return Ok(String::new());
    }
    let mut bytes = Vec::new();
    let stdin = std::io::stdin();
    let mut handle = stdin.lock().take(MAX_STDIN_BYTES as u64 + 1);
    handle
        .read_to_end(&mut bytes)
        .map_err(|err| format!("cannot read stdin: {err}"))?;
    if bytes.len() > MAX_STDIN_BYTES {
        return Err(format!(
            "stdin exceeds maximum size ({MAX_STDIN_BYTES} bytes)"
        ));
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

fn resolve_prompt(flags: &Flags) -> Result<String, String> {
    let mut parts: Vec<String> = Vec::new();
    if let Some(inline) = &flags.inline_prompt {
        parts.push(inline.clone());
    }
    parts.extend(flags.positionals.iter().cloned());
    let positional = parts.join(" ");
    let stdin = read_bounded_stdin()?;
    let has_pos = !positional.trim().is_empty();
    let has_stdin = !stdin.trim().is_empty();
    if has_pos && has_stdin {
        Ok(format!("{positional}\n\n{stdin}"))
    } else if has_pos {
        Ok(positional)
    } else if has_stdin {
        Ok(stdin)
    } else {
        Err("--print requires a prompt argument or piped stdin".to_string())
    }
}

struct Output {
    json: bool,
    show_reasoning: bool,
    stdout: std::io::Stdout,
    accumulated_text: String,
    plain_emitted: bool,
    plain_last_char: Option<char>,
    had_error: bool,
}

impl Output {
    fn new(json: bool, show_reasoning: bool) -> Self {
        Self {
            json,
            show_reasoning,
            stdout: std::io::stdout(),
            accumulated_text: String::new(),
            plain_emitted: false,
            plain_last_char: None,
            had_error: false,
        }
    }

    fn write_line(&mut self, line: &str) {
        let mut out = self.stdout.lock();
        let _ = out.write_all(line.as_bytes());
        let _ = out.write_all(b"\n");
        let _ = out.flush();
    }

    fn write_raw(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        let mut out = self.stdout.lock();
        let _ = out.write_all(text.as_bytes());
        let _ = out.flush();
    }

    fn emit_error(&mut self, message: &str) {
        self.had_error = true;
        let normalized: String = message.split_whitespace().collect::<Vec<_>>().join(" ");
        if self.json {
            let event = serde_json::json!({"type": "error", "message": normalized});
            if let Ok(line) = serde_json::to_string(&event) {
                self.write_line(&line);
            }
        }
        let mut stderr = std::io::stderr().lock();
        let _ = writeln!(stderr, "Error: {normalized}");
        let _ = stderr.flush();
    }

    fn handle_event(&mut self, event: AgentEvent) {
        match event {
            AgentEvent::Text { delta } => {
                if delta.is_empty() {
                    return;
                }
                self.accumulated_text.push_str(&delta);
                if self.json {
                    let value = serde_json::json!({"type": "text", "delta": delta});
                    if let Ok(line) = serde_json::to_string(&value) {
                        self.write_line(&line);
                    }
                } else {
                    self.plain_emitted = true;
                    self.plain_last_char = delta.chars().last();
                    self.write_raw(&delta);
                }
            }
            AgentEvent::Reasoning { delta } => {
                if self.json && self.show_reasoning && !delta.is_empty() {
                    let value = serde_json::json!({"type": "reasoning", "delta": delta});
                    if let Ok(line) = serde_json::to_string(&value) {
                        self.write_line(&line);
                    }
                }
            }
            AgentEvent::ToolStart { call } => {
                if self.json {
                    let value = serde_json::json!({"type": "tool_start", "call": call});
                    if let Ok(line) = serde_json::to_string(&value) {
                        self.write_line(&line);
                    }
                }
            }
            AgentEvent::ToolEnd {
                call,
                result,
                error,
            } => {
                if self.json {
                    let value = serde_json::json!({
                        "type": "tool_end",
                        "call": call,
                        "result": result,
                        "error": error,
                    });
                    if let Ok(line) = serde_json::to_string(&value) {
                        self.write_line(&line);
                    }
                } else if error && result.contains(DENY_HINT) {
                    let mut stderr = std::io::stderr().lock();
                    let _ = writeln!(stderr, "Error: {}: {DENY_HINT}", call.function.name);
                    let _ = stderr.flush();
                }
            }
            AgentEvent::ToolOutput { .. } => {}
            AgentEvent::Usage { usage } => {
                if self.json {
                    let value = serde_json::json!({"type": "usage", "usage": usage});
                    if let Ok(line) = serde_json::to_string(&value) {
                        self.write_line(&line);
                    }
                }
            }
            AgentEvent::Error { message } => self.emit_error(&message),
            AgentEvent::End => {}
        }
    }

    fn finalize_with_code(&mut self, ok: bool, code: i32) -> i32 {
        if !self.json && self.plain_emitted && self.plain_last_char != Some('\n') {
            self.write_raw("\n");
        }
        if self.json {
            let value = serde_json::json!({
                "type": "result",
                "ok": ok,
                "text": self.accumulated_text,
                "exitCode": code,
            });
            if let Ok(line) = serde_json::to_string(&value) {
                self.write_line(&line);
            }
        }
        code
    }

    fn finalize(&mut self, ok: bool) -> i32 {
        let code = if ok { 0 } else { 1 };
        self.finalize_with_code(ok, code)
    }

    fn finalize_setup_error(&mut self, message: &str, code: i32) -> i32 {
        self.emit_error(message);
        self.finalize_with_code(false, code)
    }
}

pub(crate) fn load_mcp_manager(cwd: &Path, xlr_dir: &Path) -> McpManager {
    match McpManager::load(cwd, xlr_dir) {
        Ok(manager) => manager,
        Err(_) => McpManager::from_loaded(
            cwd,
            xlr_dir,
            LoadedMcpConfig::default(),
            McpManagerOptions::default(),
        ),
    }
}

/// Build the compact `# Available MCP Servers` section for the system prompt, omitting disabled
/// servers and any server the privacy policy does not permit exposing. Returns `None` (0 prompt
/// bytes added) when no server is eligible.
pub(crate) fn mcp_prompt_index(
    manager: &McpManager,
    privacy: &PrivacySessionState,
    destination: Option<&DestinationFingerprint>,
) -> Option<String> {
    let eligible: Vec<McpServerConfig> = manager
        .servers()
        .iter()
        .filter(|server| {
            !server.disabled && privacy.can_expose_mcp_server(&server.name, destination)
        })
        .cloned()
        .collect();
    if eligible.is_empty() {
        return None;
    }
    let index = format_mcp_index(&eligible);
    if index.is_empty() { None } else { Some(index) }
}

async fn run_print(flags: Flags, prompt: String) -> i32 {
    let cwd = match resolve_cwd(flags.cwd.as_deref()) {
        Ok(cwd) => cwd,
        Err(message) => {
            let mut out = Output::new(flags.json, false);
            return out.finalize_setup_error(&message, 2);
        }
    };
    let loaded = match resolve_config(
        &ResolveConfigOptions::new(&cwd)
            .with_config(flags.config.clone())
            .with_profile(flags.profile.clone())
            .with_context_window(flags.context_window),
    ) {
        Ok(loaded) => loaded,
        Err(err) => {
            let mut out = Output::new(flags.json, false);
            return out.finalize_setup_error(&err.to_string(), 1);
        }
    };
    let show_reasoning = loaded.config.show_reasoning;
    let mut output = Output::new(flags.json, show_reasoning);
    let policy = match load_privacy_policy_with_options(
        &cwd,
        &loaded.xlr_dir,
        PrivacyLoadOptions {
            force_privacy_mode: flags.privacy,
        },
    ) {
        Ok(policy) => policy,
        Err(err) => return output.finalize_setup_error(&err.to_string(), 1),
    };
    let protected_paths = loaded.protected_paths(&cwd);
    let mut privacy_state = PrivacySessionState::new(&cwd, policy, &protected_paths);
    let resumed = match sessions::resolve_resume(
        &cwd,
        &loaded.xlr_dir,
        flags.resume.as_deref(),
        flags.continue_latest,
    ) {
        Ok(resumed) => resumed,
        Err(message) => return output.finalize_setup_error(&message, 1),
    };
    if let Some(session) = &resumed {
        sessions::apply_resumed_privacy(&mut privacy_state, session.context.privacy.as_ref());
    }
    let network = loaded.config.network.clone();
    let model = flags
        .model
        .clone()
        .unwrap_or_else(|| loaded.config.model.clone());
    let destination = compute_destination_fingerprint(
        &loaded.config.base_url,
        loaded.config.protocol.as_str(),
        &model,
        loaded.active_profile.as_deref(),
    );
    let mcp_manager = load_mcp_manager(&cwd, &loaded.xlr_dir);
    let mcp_index = mcp_prompt_index(&mcp_manager, &privacy_state, destination.as_ref());
    let mcp = Arc::new(tokio::sync::Mutex::new(mcp_manager));
    let mcp_for_tools = mcp.clone();
    let code = async move {
        let mut prompt_context =
            match build_prompt_context_with_privacy(&cwd, &loaded.xlr_dir, Some(&privacy_state)) {
                Ok(context) => context,
                Err(err) => return output.finalize_setup_error(&err, 1),
            };
        prompt_context.mcp_index = mcp_index;
        let system = build_system_prompt(&prompt_context);
        let mut persistence = sessions::SessionPersistence::new(
            cwd.clone(),
            loaded.xlr_dir.clone(),
            model.clone(),
            flags.no_session,
        );
        let (resumed_messages, mut persisted_len) = resumed
            .as_ref()
            .map(|session| sessions::prepare_resumed_messages(session.context.messages.clone()))
            .unwrap_or_default();
        if let Some(session) = resumed {
            persistence.attach_resumed(session);
        }
        let provider_config = ProviderConfig {
            base_url: loaded.config.base_url.clone(),
            api_key: loaded.config.api_key.clone(),
            model,
            protocol: loaded.config.protocol,
            reasoning_effort: None,
            prompt_cache_key: None,
            auth_header: loaded.config.auth_header.clone(),
            auth_scheme: loaded.config.auth_scheme.clone(),
            headers: loaded.config.headers.clone(),
            extra_body: loaded.config.extra_body.clone(),
            idle_timeout_ms: network.idle_timeout_ms,
            connect_timeout_ms: network.connect_timeout_ms,
            post_finish_drain_ms: network.post_finish_drain_ms,
            max_retries: network.max_retries,
            retry_base_delay_ms: network.retry_base_delay_ms,
            retry_max_delay_ms: network.retry_max_delay_ms,
        };
        let provider = match UnifiedProvider::new(provider_config) {
            Ok(provider) => provider,
            Err(err) => return output.finalize_setup_error(&err.to_string(), 1),
        };
        let privacy = Arc::new(Mutex::new(privacy_state));
        let provider = privacy::PrivacyProvider::new(provider, privacy.clone(), destination);
        let api_key = if loaded.config.api_key.is_empty() {
            None
        } else {
            Some(loaded.config.api_key.clone())
        };
        let tools = ToolRuntime::new(cwd.clone(), protected_paths, api_key)
            .with_privacy(privacy.clone())
            .with_mcp(mcp_for_tools);
        let approve: ApproveFn = if flags.yes {
            Arc::new(|_, _| Ok(()))
        } else {
            Arc::new(|_, _| Err(DENY_HINT.to_string()))
        };
        let mut agent = Agent::new(
            Some(system),
            AgentConfig {
                max_turns: flags.max_turns.unwrap_or(50),
                recover_on_length: true,
            },
        )
        .with_plan_mode(flags.plan)
        .with_approval(approve);
        if !resumed_messages.is_empty() {
            agent.set_messages(resumed_messages);
        }

        let cancel = CancellationToken::new();
        spawn_signal_task(cancel.clone());

        let outcome = agent
            .run(&prompt, &provider, &tools, &cancel, &mut |event| {
                output.handle_event(event)
            })
            .await;
        if !outcome.aborted {
            let end = agent.messages().len();
            let start = persisted_len.min(end);
            let new_messages = agent.messages()[start..end].to_vec();
            let committed = persistence.commit_turn(&new_messages, privacy.as_ref());
            persisted_len += committed;
        }
        let _ = persisted_len;
        let ok = !output.had_error && !outcome.aborted;
        output.finalize(ok)
    }
    .await;
    mcp.lock().await.shutdown_all();
    code
}

fn resolve_cwd(cwd: Option<&Path>) -> Result<PathBuf, String> {
    let path = match cwd {
        Some(path) => {
            if path.is_absolute() {
                path.to_path_buf()
            } else {
                std::env::current_dir()
                    .map_err(|err| format!("cannot read current directory: {err}"))?
                    .join(path)
            }
        }
        None => std::env::current_dir()
            .map_err(|err| format!("cannot read current directory: {err}"))?,
    };
    match std::fs::canonicalize(&path) {
        Ok(real) if real.is_dir() => Ok(real),
        Ok(_) => Err(format!("--cwd is not a directory: {}", path.display())),
        Err(_) => Err(format!("--cwd directory not found: {}", path.display())),
    }
}

fn spawn_signal_task(cancel: CancellationToken) {
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            let mut sigint = signal(SignalKind::interrupt()).ok();
            let mut sigterm = signal(SignalKind::terminate()).ok();
            let mut sighup = signal(SignalKind::hangup()).ok();
            tokio::select! {
                _ = async {
                    match sigint.as_mut() {
                        Some(sig) => { sig.recv().await; }
                        None => std::future::pending::<()>().await,
                    }
                } => {}
                _ = async {
                    match sigterm.as_mut() {
                        Some(sig) => { sig.recv().await; }
                        None => std::future::pending::<()>().await,
                    }
                } => {}
                _ = async {
                    match sighup.as_mut() {
                        Some(sig) => { sig.recv().await; }
                        None => std::future::pending::<()>().await,
                    }
                } => {}
            }
            cancel.cancel();
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
            cancel.cancel();
        }
    });
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let flags = match parse_flags(&args) {
        Ok(flags) => flags,
        Err(message) => {
            let mut stderr = std::io::stderr().lock();
            let _ = writeln!(stderr, "Error: {message}");
            let _ = stderr.flush();
            return ExitCode::from(2);
        }
    };
    if flags.version {
        let mut stdout = std::io::stdout().lock();
        let _ = writeln!(stdout, "{VERSION}");
        let _ = stdout.flush();
        return ExitCode::SUCCESS;
    }
    if flags.help {
        let mut stdout = std::io::stdout().lock();
        let _ = stdout.write_all(HELP.as_bytes());
        let _ = stdout.flush();
        return ExitCode::SUCCESS;
    }
    let prompt = if flags.print {
        match resolve_prompt(&flags) {
            Ok(prompt) => Some(prompt),
            Err(message) => {
                let mut stderr = std::io::stderr().lock();
                let _ = writeln!(stderr, "Error: {message}");
                let _ = stderr.flush();
                return ExitCode::from(2);
            }
        }
    } else {
        None
    };
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(err) => {
            let mut stderr = std::io::stderr().lock();
            let _ = writeln!(stderr, "Error: cannot start async runtime: {err}");
            let _ = stderr.flush();
            return ExitCode::from(1);
        }
    };
    let code = match prompt {
        Some(prompt) => runtime.block_on(run_print(flags, prompt)),
        None => {
            let options = tui::InteractiveOptions {
                config: flags.config.clone(),
                profile: flags.profile.clone(),
                context_window: flags.context_window,
                cwd: flags.cwd.clone(),
                max_turns: flags.max_turns.unwrap_or(50),
                model: flags.model.clone(),
                plan: flags.plan,
                yes: flags.yes,
                privacy: flags.privacy,
                no_session: flags.no_session,
                resume: flags.resume.clone(),
                continue_latest: flags.continue_latest,
            };
            runtime.block_on(tui::run_interactive(options))
        }
    };
    std::process::exit(code);
}
