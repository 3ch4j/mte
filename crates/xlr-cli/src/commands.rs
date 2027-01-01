//! Pure interactive slash-command router, parser and formatters.

use crate::md::sanitize_text;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlanSetting {
    Toggle,
    On,
    Off,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SlashCommand {
    Help,
    Status,
    Clear,
    Plan(PlanSetting),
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
        "  /clear           Start a fresh session",
        "  /plan [on|off]   Toggle read-only plan mode",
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
        other => format!("usage: {}\n", clean_line(other)),
    }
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
pub struct StatusInfo {
    pub model: String,
    pub protocol: String,
    pub cwd: String,
    pub messages: usize,
    pub plan_mode: bool,
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub cached_tokens: u64,
    pub usage_calls: usize,
}

pub fn format_status(info: &StatusInfo) -> String {
    let model = clean_line(&info.model);
    let model = if model.is_empty() { "(none)" } else { &model };
    let protocol = clean_line(&info.protocol);
    let cwd = sanitize_text(&info.cwd).replace('\n', " ");
    let mode = if info.plan_mode {
        "plan (read-only)"
    } else {
        "normal"
    };
    let count = if info.usage_calls == 1 { "" } else { "s" };
    let lines = [
        format!("provider: env ({protocol})"),
        format!("model:    {model}"),
        format!("cwd:      {cwd}"),
        format!("mode:     {mode}"),
        format!(
            "session:  {} messages · tokens {} in / {} out ({} cached, {} call{count})",
            info.messages,
            info.prompt_tokens,
            info.completion_tokens,
            info.cached_tokens,
            info.usage_calls
        ),
    ];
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
            "/clear",
            "/plan [on|off]",
            "/exit",
            "/quit",
        ] {
            assert!(help.contains(expected), "missing {expected} in {help}");
        }
        assert!(!help.contains('\x1b'));
    }

    #[test]
    fn status_and_plan_formatters_are_pure_and_sanitized() {
        let info = StatusInfo {
            model: "demo\x1b[31m-model".to_string(),
            protocol: "chat-completions".to_string(),
            cwd: "/tmp/work\nnext".to_string(),
            messages: 4,
            plan_mode: true,
            prompt_tokens: 12,
            completion_tokens: 3,
            cached_tokens: 1,
            usage_calls: 2,
        };
        let status = format_status(&info);
        assert!(
            status.contains("provider: env (chat-completions)"),
            "{status}"
        );
        assert!(status.contains("model:    demo-model"), "{status}");
        assert!(!status.contains('\x1b'));
        assert!(status.contains("mode:     plan (read-only)"), "{status}");
        assert!(status.contains("4 messages"), "{status}");
        assert!(status.contains("12 in / 3 out"), "{status}");
        assert!(status.contains("2 calls"), "{status}");
        assert_eq!(format_plan_mode(true), "plan mode: on (read-only)\n");
        assert_eq!(format_plan_mode(false), "plan mode: off\n");
        assert_eq!(format_cleared(), "session cleared\n");
    }
}
