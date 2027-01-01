//! Semantic category palette for the simple terminal UI.
//!
//! The palette is deliberately monochrome: weight, brightness, dimness and italics carry
//! structure while error/success stay as quiet semantic accents. Every wrapper returns plain
//! text when `color == false` or when `NO_COLOR` is set to a non-empty value, so not a single
//! ANSI byte leaves this module then. Callers pass untrusted text only after it has been
//! cleaned by `md::ControlFilter` / `md::sanitize_text`.

const RESET: &str = "\x1b[0m";
const BOLD: &str = "\x1b[1m";
const DIM: &str = "\x1b[2m";
const ITALIC: &str = "\x1b[3m";
const BRIGHT: &str = "\x1b[97m";
const ACCENT: &str = "\x1b[1;37m";
const DIVIDER: &str = "\x1b[90m";
const ERROR: &str = "\x1b[1;31m";
#[allow(dead_code)]
const SUCCESS: &str = "\x1b[32m";

/// Pure `NO_COLOR` rule: disabled by `color == false`, or by any non-empty `NO_COLOR` value.
pub fn no_color_with(color: bool, no_color_env: Option<&str>) -> bool {
    !color || no_color_env.is_some_and(|value| !value.is_empty())
}

/// True when output must be plain (no ANSI bytes at all).
pub fn no_color(color: bool) -> bool {
    let env = std::env::var_os("NO_COLOR");
    let env = env.as_ref().and_then(|value| value.to_str());
    no_color_with(color, env)
}

/// Wrap `text` in the given SGR code. Empty text never gets an escape pair.
pub fn paint(code: &str, text: &str, color: bool) -> String {
    if no_color(color) || text.is_empty() {
        return text.to_string();
    }
    format!("{code}{text}{RESET}")
}

pub fn bold(text: &str, color: bool) -> String {
    paint(BOLD, text, color)
}

pub fn bright(text: &str, color: bool) -> String {
    paint(BRIGHT, text, color)
}

pub fn dim(text: &str, color: bool) -> String {
    paint(DIM, text, color)
}

pub fn italic(text: &str, color: bool) -> String {
    paint(ITALIC, text, color)
}

pub fn accent(text: &str, color: bool) -> String {
    paint(ACCENT, text, color)
}

pub fn divider(text: &str, color: bool) -> String {
    paint(DIVIDER, text, color)
}

pub fn error(text: &str, color: bool) -> String {
    paint(ERROR, text, color)
}

#[allow(dead_code)]
pub fn success(text: &str, color: bool) -> String {
    paint(SUCCESS, text, color)
}

/// Braille spinner glyphs for the transient activity row.
const SPINNER: [char; 10] = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/// Two-column activity mark (`• `) used by the inline status row.
pub const ACTIVITY_MARK: &str = "• ";

/// Static or animated activity row. `NO_COLOR` renders `• <label>` with zero escape bytes.
pub fn activity_row(label: &str, frame: usize, color: bool) -> String {
    if no_color(color) {
        return format!("{ACTIVITY_MARK}{label}");
    }
    let glyph = SPINNER[frame % SPINNER.len()];
    format!(
        "{} {}",
        accent(&glyph.to_string(), color),
        dim(label, color)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn no_color_honours_flag_and_nonempty_env_only() {
        assert!(no_color_with(false, None));
        assert!(!no_color_with(true, None));
        assert!(no_color_with(true, Some("1")));
        assert!(no_color_with(true, Some("0")));
        assert!(!no_color_with(true, Some("")));
    }

    #[test]
    fn plain_wrappers_emit_zero_ansi_when_color_off() {
        for text in ["hello", "", "🚀 日本"] {
            assert_eq!(bold(text, false), text);
            assert_eq!(bright(text, false), text);
            assert_eq!(dim(text, false), text);
            assert_eq!(italic(text, false), text);
            assert_eq!(accent(text, false), text);
            assert_eq!(divider(text, false), text);
            assert_eq!(error(text, false), text);
            assert_eq!(success(text, false), text);
        }
        assert!(!activity_row("Thinking", 3, false).contains('\x1b'));
        assert_eq!(activity_row("Thinking", 3, false), "• Thinking");
    }

    #[test]
    fn colored_wrappers_are_self_contained_and_reset() {
        assert_eq!(BOLD, "\x1b[1m");
        assert_eq!(BRIGHT, "\x1b[97m");
        assert_eq!(DIM, "\x1b[2m");
        assert_eq!(ITALIC, "\x1b[3m");
        assert_eq!(ACCENT, "\x1b[1;37m");
        assert_eq!(DIVIDER, "\x1b[90m");
        assert_eq!(ERROR, "\x1b[1;31m");
        assert_eq!(SUCCESS, "\x1b[32m");
        if no_color(true) {
            assert_eq!(bold("x", true), "x");
            return;
        }
        for (out, code) in [
            (bold("x", true), "\x1b[1m"),
            (bright("x", true), "\x1b[97m"),
            (dim("x", true), "\x1b[2m"),
            (italic("x", true), "\x1b[3m"),
            (accent("x", true), "\x1b[1;37m"),
            (divider("x", true), "\x1b[90m"),
            (error("x", true), "\x1b[1;31m"),
            (success("x", true), "\x1b[32m"),
        ] {
            assert!(out.starts_with(code), "{out:?}");
            assert!(out.ends_with(RESET), "{out:?}");
            assert!(out.contains('x'));
        }
        assert_eq!(bold("", true), "");
        let row = activity_row("Running ls", 1, true);
        assert!(row.contains("Running ls"));
        assert!(row.ends_with(RESET));
    }
}
