//! Credential redaction for provider error messages, including URL userinfo/query secrets and
//! terminal control sanitization.

use reqwest::Url;

/// Collects secrets (API key, URL userinfo/query secrets, non-public header values) and replaces
/// every variant with `[redacted]`.
#[derive(Clone, Debug, Default)]
pub struct Redactor {
    secrets: Vec<String>,
}

impl Redactor {
    pub fn new<I, S>(secrets: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        let mut out: Vec<String> = Vec::new();
        for secret in secrets {
            let secret = secret.into();
            if secret.is_empty() {
                continue;
            }
            for variant in secret_variants(&secret) {
                if !variant.is_empty() && !out.contains(&variant) {
                    out.push(variant);
                }
            }
        }
        // Longest first so a secret that contains another is redacted as one piece.
        out.sort_by_key(|s| std::cmp::Reverse(s.len()));
        Self { secrets: out }
    }

    pub fn is_empty(&self) -> bool {
        self.secrets.is_empty()
    }

    /// Replace every known secret variant in `text`. The `[redacted]` marker itself is left intact.
    pub fn redact(&self, text: &str) -> String {
        if self.secrets.is_empty() || text.is_empty() {
            return text.to_string();
        }
        let mut current = text.to_string();
        for secret in &self.secrets {
            if !current.contains(secret) {
                continue;
            }
            if secret.chars().count() >= 8 {
                current = current.replace(secret, "[redacted]");
            } else {
                current = replace_token_bounded(&current, secret, "[redacted]");
            }
        }
        current
    }

    /// Full provider-error sanitization: redact every known secret BEFORE clipping, sanitize any
    /// URL-shaped text (userinfo / sensitive query params), then strip terminal controls.
    pub fn sanitize(&self, text: &str) -> String {
        let redacted = self.redact(text);
        let urls_clean = sanitize_urls_in_text(&redacted);
        sanitize_terminal_controls(&urls_clean)
    }
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

fn replace_token_bounded(text: &str, needle: &str, replacement: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(pos) = rest.find(needle) {
        let before = rest[..pos].chars().next_back();
        let after = rest[pos + needle.len()..].chars().next();
        let bounded = !before.is_some_and(is_token_char) && !after.is_some_and(is_token_char);
        if bounded {
            out.push_str(&rest[..pos]);
            out.push_str(replacement);
            rest = &rest[pos + needle.len()..];
        } else {
            out.push_str(&rest[..pos + needle.len()]);
            rest = &rest[pos + needle.len()..];
        }
    }
    out.push_str(rest);
    out
}

fn secret_variants(secret: &str) -> Vec<String> {
    let mut out = vec![secret.to_string()];
    let encoded = percent_encode(secret);
    if encoded != secret {
        out.push(encoded);
    }
    let json_escaped = serde_json::to_string(secret)
        .ok()
        .map(|s| s.trim_matches('"').to_string())
        .unwrap_or_default();
    if !json_escaped.is_empty() && json_escaped != secret {
        out.push(json_escaped);
    }
    out
}

fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let unreserved = byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn percent_decode(value: &str) -> Option<String> {
    if !value.contains('%') {
        return None;
    }
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0usize;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            let high = (bytes[index + 1] as char).to_digit(16);
            let low = (bytes[index + 2] as char).to_digit(16);
            if let (Some(high), Some(low)) = (high, low) {
                out.push((high * 16 + low) as u8);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    let decoded = String::from_utf8_lossy(&out).into_owned();
    if decoded == value {
        None
    } else {
        Some(decoded)
    }
}

/// Sensitive query parameter names (case-insensitive), matching `urlSecretsOf` in `src/provider.ts`.
pub fn is_sensitive_query_param(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "key"
            | "api_key"
            | "api-key"
            | "apikey"
            | "token"
            | "access_token"
            | "access-token"
            | "secret"
            | "auth"
            | "password"
    )
}

fn push_secret_value(out: &mut Vec<String>, raw: &str) {
    if raw.is_empty() {
        return;
    }
    if !out.iter().any(|existing| existing == raw) {
        out.push(raw.to_string());
    }
    if let Some(decoded) = percent_decode(raw) {
        if !out.iter().any(|existing| existing == &decoded) {
            out.push(decoded);
        }
    }
}

/// Extract userinfo and sensitive query-string values from a configured URL.
pub fn url_secrets_of(url_str: &str) -> Vec<String> {
    let Ok(url) = Url::parse(url_str) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    let password = url.password().unwrap_or("");
    let username = url.username();
    if !password.is_empty() {
        push_secret_value(&mut out, password);
    }
    if !username.is_empty() && (!password.is_empty() || username.len() >= 8) {
        push_secret_value(&mut out, username);
    }
    for (key, value) in url.query_pairs() {
        if is_sensitive_query_param(&key) && !value.is_empty() {
            push_secret_value(&mut out, &value);
        }
    }
    out
}

/// Sanitize a URL for error text: mask userinfo secrets and sensitive query parameter values.
pub fn sanitize_url_for_error(url_str: &str) -> String {
    let Ok(mut url) = Url::parse(url_str) else {
        return url_str.to_string();
    };
    let original_password = url.password().unwrap_or("").to_string();
    let original_username = url.username().to_string();
    if !original_password.is_empty() {
        let _ = url.set_password(Some("***"));
    }
    if !original_username.is_empty()
        && (!original_password.is_empty() || original_username.len() >= 8)
    {
        let _ = url.set_username("***");
    }
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(key, value)| {
            if is_sensitive_query_param(&key) && !value.is_empty() {
                (key.into_owned(), "[redacted]".to_string())
            } else {
                (key.into_owned(), value.into_owned())
            }
        })
        .collect();
    if !pairs.is_empty() {
        url.query_pairs_mut().clear().extend_pairs(pairs);
    }
    url.to_string()
}

/// Sanitize URL-shaped tokens found in arbitrary error text.
pub fn sanitize_urls_in_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = find_url_start(rest) {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        let end = tail
            .char_indices()
            .find(|&(idx, c)| idx > 0 && (c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>')))
            .map(|(idx, _)| idx)
            .unwrap_or(tail.len());
        let token = &tail[..end];
        out.push_str(&sanitize_url_for_error(token));
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

fn find_url_start(text: &str) -> Option<usize> {
    let http = text.find("http://");
    let https = text.find("https://");
    match (http, https) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

/// Strip terminal escape sequences (OSC, CSI, 2-byte ESC) and C0/C1 controls while keeping `\n`/`\t`.
pub fn sanitize_terminal_controls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' {
            match chars.peek().copied() {
                Some(']') => {
                    chars.next();
                    // OSC: consume until BEL or ESC backslash.
                    let mut previous_esc = false;
                    for next in chars.by_ref() {
                        if next == '\u{07}' {
                            break;
                        }
                        if previous_esc && next == '\\' {
                            break;
                        }
                        previous_esc = next == '\u{1b}';
                    }
                }
                Some('[') => {
                    chars.next();
                    // CSI: consume parameter/intermediate bytes until a final byte '@'..='~'.
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                Some(_) => {
                    // Two-byte escape sequence.
                    chars.next();
                }
                None => {}
            }
            continue;
        }
        if c == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
            continue;
        }
        let code = c as u32;
        if (code < 0x20 && c != '\n' && c != '\t') || (0x7f..=0x9f).contains(&code) {
            continue;
        }
        out.push(c);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_long_secret_and_encoded_variants() {
        let secret = "sk-test-secret-value-123";
        let redactor = Redactor::new([secret]);
        let text = format!("key {secret} encoded {}", percent_encode(secret));
        let out = redactor.redact(&text);
        assert!(!out.contains(secret));
        assert!(!out.contains(&percent_encode(secret)));
        assert!(out.contains("[redacted]"));
    }

    #[test]
    fn short_secret_keeps_token_boundaries() {
        let redactor = Redactor::new(["abc"]);
        let out = redactor.redact("xabcx abc");
        assert_eq!(out, "xabcx [redacted]");
    }

    #[test]
    fn redaction_is_idempotent() {
        let redactor = Redactor::new(["sk-1234567890"]);
        let once = redactor.redact("failed with sk-1234567890");
        let twice = redactor.redact(&once);
        assert_eq!(once, twice);
        assert!(once.contains("[redacted]"));
    }

    #[test]
    fn url_secrets_extract_userinfo_and_sensitive_query_values() {
        let secrets = url_secrets_of(
            "http://user:pass@example.invalid/v1?api_key=sk-url-secret-123456&token=abc&model=x&password=hunter2&secret=s3",
        );
        for expected in ["pass", "sk-url-secret-123456", "abc", "hunter2", "s3"] {
            assert!(
                secrets.iter().any(|secret| secret == expected),
                "missing {expected}: {secrets:?}"
            );
        }
        assert!(!secrets.iter().any(|secret| secret == "x"));
        let long_user = url_secrets_of("https://longusername@example.invalid/v1");
        assert!(long_user.iter().any(|secret| secret == "longusername"));
    }

    #[test]
    fn sanitize_url_masks_userinfo_and_sensitive_query() {
        let sanitized = sanitize_url_for_error(
            "https://user:supersecret@example.invalid/v1/chat?api_key=sk-abc&model=x#frag",
        );
        assert!(!sanitized.contains("supersecret"), "{sanitized}");
        assert!(!sanitized.contains("sk-abc"), "{sanitized}");
        assert!(sanitized.contains("example.invalid"));
        assert!(sanitized.contains("model=x"));
        let text = sanitize_urls_in_text(
            "failed url https://user:supersecret@example.invalid/v1?api_key=sk-abc now",
        );
        assert!(!text.contains("supersecret"), "{text}");
        assert!(!text.contains("sk-abc"), "{text}");
    }

    #[test]
    fn terminal_controls_and_ansi_are_stripped_before_output() {
        let raw = "\u{1b}[31mred\u{1b}[0m \u{1b}]0;title\u{07}line\r\nnext\u{07}\u{7f}";
        let clean = sanitize_terminal_controls(raw);
        assert_eq!(clean, "red line\nnext");
        assert!(!clean.contains('\u{1b}'));
        assert!(!clean.contains('\u{07}'));
        assert!(!clean.contains('\u{7f}'));
    }

    #[test]
    fn redactor_sanitize_handles_full_secret_before_any_clipping() {
        let secret = ["sk", "boundary", "token", "123456"].join("-");
        let redactor = Redactor::new([secret.as_str()]);
        let body = format!("{} {secret} tail", "x".repeat(490));
        let clean = redactor.sanitize(&body);
        assert!(!clean.contains(&secret));
        assert!(clean.contains("[redacted]"));
    }
}
