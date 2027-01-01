//! `web` tool: public HTTP(S) fetch with SSRF checks, bounded body, HTML-to-text and paging.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::Duration;

use reqwest::Url;
use reqwest::header::{ACCEPT, ACCEPT_ENCODING, CONTENT_TYPE, LOCATION, USER_AGENT};
use reqwest::redirect::Policy;
use reqwest::{Client, Response};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::{MAX_RESULT, ToolOutcome, ToolSchema};

use crate::tools::{opt_nonneg_int_arg, opt_positive_int_arg, str_arg};

const MAX_URL: usize = 2048;
const MAX_BODY: usize = 2 * 1024 * 1024;
const MAX_TITLE: usize = 200;
const MAX_MIME: usize = 200;
const MAX_REDIRECTS: usize = 5;
const DEFAULT_TIMEOUT_MS: u64 = 30_000;
const ACCEPT_VALUE: &str =
    "text/html,application/xhtml+xml,application/json,text/plain,text/markdown;q=0.9,*/*;q=0.1";

#[derive(Clone, Debug)]
pub struct WebOptions {
    /// Test-only: allow loopback/private addresses for an offline local test server.
    pub allow_loopback: bool,
    pub timeout_ms: u64,
}

impl Default for WebOptions {
    fn default() -> Self {
        Self {
            allow_loopback: false,
            timeout_ms: DEFAULT_TIMEOUT_MS,
        }
    }
}

pub fn schema() -> ToolSchema {
    ToolSchema {
        name: "web".to_string(),
        description: "Open a public http(s) URL as readable plain text. Blocks private/loopback addresses; supports offset/limit paging.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "url": {"type": "string", "description": "http:// or https:// URL"},
                "offset": {"type": "integer", "minimum": 0, "description": "Character offset into page text (default 0)"},
                "limit": {"type": "integer", "minimum": 1, "description": "Max characters to return"}
            },
            "required": ["url"]
        }),
    }
}

fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, c, _d] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || (a == 100 && (b & 0xc0) == 64)
        || (a == 169 && b == 254)
        || (a == 172 && (b & 0xf0) == 16)
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (b & 0xfe) == 18)
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || (a & 0xf0) == 224
        || (a & 0xf0) == 240)
}

fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    let segments = ip.segments();
    let [a, b, c, d, e, f, g, h] = segments;
    if a == 0 && b == 0 && c == 0 && d == 0 && e == 0 && f == 0xffff {
        let v4 = Ipv4Addr::new((g >> 8) as u8, g as u8, (h >> 8) as u8, h as u8);
        return is_public_ipv4(v4);
    }
    if a == 0x64 && b == 0xff9b && c == 0 && d == 0 && e == 0 && f == 0 {
        let v4 = Ipv4Addr::new((g >> 8) as u8, g as u8, (h >> 8) as u8, h as u8);
        return is_public_ipv4(v4);
    }
    if a == 0x2001 && (b == 0xdb8 || b == 0 || (b & 0xfff0) == 0x10 || (b & 0xfff0) == 0x20) {
        return false;
    }
    if a == 0x2002 {
        return false;
    }
    if a == 0x3fff && (b & 0xf000) == 0 {
        return false;
    }
    (a & 0xe000) == 0x2000
}

fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

fn validate_url(url: &Url) -> Result<(), String> {
    if url.as_str().len() > MAX_URL {
        return Err(format!("url is too long (max {MAX_URL} chars)"));
    }
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("url must be an http:// or https:// URL".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("url has credentials".to_string());
    }
    if url.host().is_none() {
        return Err("url must be an http:// or https:// URL".to_string());
    }
    Ok(())
}

async fn resolve_pinned(
    url: &Url,
    allow_loopback: bool,
) -> Result<Option<(String, Vec<SocketAddr>)>, String> {
    if allow_loopback {
        return Ok(None);
    }
    let host = url
        .host_str()
        .ok_or_else(|| "url must be an http:// or https:// URL".to_string())?;
    let bare_host = host
        .strip_prefix('[')
        .and_then(|value| value.strip_suffix(']'))
        .unwrap_or(host);
    if let Ok(v4) = bare_host.parse::<Ipv4Addr>() {
        if !is_public_ipv4(v4) {
            return Err(format!("blocked: {v4} is not a public address"));
        }
        return Ok(None);
    }
    if let Ok(v6) = bare_host.parse::<Ipv6Addr>() {
        if !is_public_ipv6(v6) {
            return Err(format!("blocked: {v6} is not a public address"));
        }
        return Ok(None);
    }
    if host.contains('%') {
        return Err(format!("blocked: {host} is not a public address"));
    }
    let port = url
        .port_or_known_default()
        .unwrap_or(if url.scheme() == "https" { 443 } else { 80 });
    let addrs: Vec<SocketAddr> = tokio::net::lookup_host((host, port))
        .await
        .map_err(|_| format!("could not resolve host: {host}"))?
        .collect();
    if addrs.is_empty() {
        return Err(format!("could not resolve host: {host}"));
    }
    for addr in &addrs {
        if !is_public_ip(addr.ip()) {
            return Err(format!(
                "blocked: {host} resolves to a non-public address {}",
                addr.ip()
            ));
        }
    }
    Ok(Some((host.to_string(), addrs)))
}

fn format_error_chain(err: &dyn std::error::Error) -> String {
    let mut out = err.to_string();
    let mut source = err.source();
    while let Some(cause) = source {
        out.push_str(": ");
        out.push_str(&cause.to_string());
        source = cause.source();
    }
    out
}

async fn open_url(start: Url, allow_loopback: bool) -> Result<(Response, String, usize), String> {
    let mut current = start;
    let mut redirects = 0usize;
    loop {
        let pinned = resolve_pinned(&current, allow_loopback).await?;
        let mut builder = Client::builder().redirect(Policy::none()).no_proxy();
        if let Some((host, addrs)) = pinned {
            builder = builder.resolve_to_addrs(&host, &addrs);
        }
        let client = builder
            .build()
            .map_err(|err| format!("fetch failed: {}", format_error_chain(&err)))?;
        let response = client
            .get(current.clone())
            .header(ACCEPT, ACCEPT_VALUE)
            .header(USER_AGENT, "xlr-web/1")
            .header(ACCEPT_ENCODING, "identity")
            .send()
            .await
            .map_err(|err| {
                let host = current.host_str().unwrap_or("unknown host");
                format!("fetch failed: {host}: {}", format_error_chain(&err))
            })?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .map(str::to_string)
                .ok_or_else(|| "redirect without a Location header".to_string())?;
            drop(response);
            if redirects >= MAX_REDIRECTS {
                return Err(format!("too many redirects (max {MAX_REDIRECTS})"));
            }
            let next = current
                .join(&location)
                .map_err(|_| "url must be an http:// or https:// URL".to_string())?;
            validate_url(&next)?;
            if current.scheme() == "https" && next.scheme() == "http" {
                return Err("redirect from https to http is not allowed".to_string());
            }
            redirects += 1;
            current = next;
            continue;
        }
        let final_url = current.to_string();
        return Ok((response, final_url, redirects));
    }
}

fn is_text_mime(mime: &str) -> bool {
    mime == "text/html"
        || mime == "application/xhtml+xml"
        || mime == "application/json"
        || mime == "application/xml"
        || mime == "application/javascript"
        || mime == "application/ecmascript"
        || mime == "application/x-javascript"
        || mime == "application/typescript"
        || mime == "application/yaml"
        || mime == "application/x-yaml"
        || mime == "application/toml"
        || mime == "application/x-sh"
        || mime.starts_with("text/")
        || mime.ends_with("+json")
        || mime.ends_with("+xml")
}

fn named_entity(name: &str) -> Option<&'static str> {
    Some(match name {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => "\u{a0}",
        "copy" => "©",
        "reg" => "®",
        "trade" => "™",
        "hellip" => "…",
        "mdash" => "—",
        "ndash" => "–",
        "lsquo" => "‘",
        "rsquo" => "’",
        "ldquo" => "“",
        "rdquo" => "”",
        "bull" => "•",
        "middot" => "·",
        "times" => "×",
        "divide" => "÷",
        "laquo" => "«",
        "raquo" => "»",
        "deg" => "°",
        "plusmn" => "±",
        "para" => "¶",
        "sect" => "§",
        "euro" => "€",
        "pound" => "£",
        "yen" => "¥",
        "cent" => "¢",
        "frac12" => "½",
        "frac14" => "¼",
        "frac34" => "¾",
        "sup2" => "²",
        "sup3" => "³",
        "micro" => "µ",
        "eacute" => "é",
        "egrave" => "è",
        "agrave" => "à",
        "ccedil" => "ç",
        "uuml" => "ü",
        "ouml" => "ö",
        "auml" => "ä",
        "szlig" => "ß",
        "ntilde" => "ñ",
        "alpha" => "α",
        "beta" => "β",
        "gamma" => "γ",
        "delta" => "δ",
        "pi" => "π",
        "omega" => "ω",
        "sigma" => "σ",
        "lambda" => "λ",
        "mu" => "μ",
        "larr" => "←",
        "rarr" => "→",
        "uarr" => "↑",
        "darr" => "↓",
        "harr" => "↔",
        "le" => "≤",
        "ge" => "≥",
        "ne" => "≠",
        "asymp" => "≈",
        "infin" => "∞",
        "sum" => "∑",
        "radic" => "√",
        "spades" => "♠",
        "clubs" => "♣",
        "hearts" => "♥",
        "diams" => "♦",
        "ensp" => "\u{2002}",
        "emsp" => "\u{2003}",
        "thinsp" => "\u{2009}",
        "zwnj" => "\u{200c}",
        "zwj" => "\u{200d}",
        "lrm" => "\u{200e}",
        "rlm" => "\u{200f}",
        _ => return None,
    })
}

fn cp1252(code: u32) -> char {
    match code {
        128 => '\u{20ac}',
        130 => '\u{201a}',
        131 => '\u{0192}',
        132 => '\u{201e}',
        133 => '\u{2026}',
        134 => '\u{2020}',
        135 => '\u{2021}',
        136 => '\u{02c6}',
        137 => '\u{2030}',
        138 => '\u{0160}',
        139 => '\u{2039}',
        140 => '\u{0152}',
        142 => '\u{017d}',
        145 => '\u{2018}',
        146 => '\u{2019}',
        147 => '\u{201c}',
        148 => '\u{201d}',
        149 => '\u{2022}',
        150 => '\u{2013}',
        151 => '\u{2014}',
        152 => '\u{02dc}',
        153 => '\u{2122}',
        154 => '\u{0161}',
        155 => '\u{203a}',
        156 => '\u{0153}',
        158 => '\u{017e}',
        159 => '\u{0178}',
        _ => char::from_u32(code).unwrap_or('\u{fffd}'),
    }
}

fn decode_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] != b'&' {
            let ch = input[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
            continue;
        }
        let rest = &input[i + 1..];
        if let Some(after_hash) = rest.strip_prefix('#') {
            let (radix, digits_start) = if let Some(hex) = after_hash
                .strip_prefix('x')
                .or_else(|| after_hash.strip_prefix('X'))
            {
                (16, hex)
            } else {
                (10, after_hash)
            };
            let digit_count = digits_start
                .bytes()
                .take_while(|byte| {
                    if radix == 16 {
                        byte.is_ascii_hexdigit()
                    } else {
                        byte.is_ascii_digit()
                    }
                })
                .count();
            if digit_count > 0 && digits_start.as_bytes().get(digit_count) == Some(&b';') {
                let digits = &digits_start[..digit_count];
                let code = u32::from_str_radix(digits, radix).ok();
                let ch = match code {
                    Some(code)
                        if code != 0 && code <= 0x10ffff && !(0xd800..=0xdfff).contains(&code) =>
                    {
                        cp1252(code)
                    }
                    _ => '\u{fffd}',
                };
                out.push(ch);
                let prefix_len = 1 + 1 + usize::from(radix == 16);
                i += prefix_len + digit_count + 1;
                continue;
            }
        } else {
            let name_len = rest
                .bytes()
                .take_while(|byte| byte.is_ascii_alphanumeric())
                .count();
            if name_len > 0 {
                let name = &rest[..name_len];
                let after = &rest[name_len..];
                if let Some(semicolon) = after.strip_prefix(';') {
                    if let Some(value) = named_entity(name) {
                        out.push_str(value);
                        i += 1 + name_len + 1;
                        continue;
                    }
                    let _ = semicolon;
                } else if matches!(name, "amp" | "lt" | "gt" | "quot" | "nbsp" | "copy" | "reg")
                    && !after
                        .as_bytes()
                        .first()
                        .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'=')
                {
                    if let Some(value) = named_entity(name) {
                        out.push_str(value);
                        i += 1 + name_len;
                        continue;
                    }
                }
            }
        }
        out.push('&');
        i += 1;
    }
    out
}

fn find_tag_end(bytes: &[u8], start: usize) -> Option<usize> {
    let mut quote = 0u8;
    let mut i = start;
    while i < bytes.len() {
        let byte = bytes[i];
        if quote != 0 {
            if byte == quote {
                quote = 0;
            }
        } else if byte == b'"' || byte == b'\'' {
            quote = byte;
        } else if byte == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn find_ci(bytes: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from + needle.len() > bytes.len() {
        return None;
    }
    let first = needle[0].to_ascii_lowercase();
    let mut i = from;
    while i + needle.len() <= bytes.len() {
        if bytes[i].to_ascii_lowercase() == first
            && bytes[i..i + needle.len()].eq_ignore_ascii_case(needle)
        {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn is_ascii_ws(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '\n' | '\r' | '\u{000c}')
}

fn collapse_ascii_whitespace(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_ws = false;
    for ch in text.chars() {
        if is_ascii_ws(ch) {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(ch);
            in_ws = false;
        }
    }
    out
}

const SKIP_RAW: [&str; 5] = ["script", "style", "noscript", "template", "iframe"];
const BLOCK_TAGS: [&str; 30] = [
    "p",
    "div",
    "li",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "tr",
    "blockquote",
    "section",
    "article",
    "header",
    "footer",
    "nav",
    "ul",
    "ol",
    "table",
    "dt",
    "dd",
    "dl",
    "hr",
    "caption",
    "summary",
    "figcaption",
    "figure",
    "details",
    "main",
    "aside",
];
const BREAKOUT_TAGS: &[&str] = &[
    "b",
    "big",
    "blockquote",
    "body",
    "br",
    "center",
    "code",
    "dd",
    "div",
    "dl",
    "dt",
    "em",
    "embed",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "head",
    "hr",
    "i",
    "img",
    "li",
    "listing",
    "menu",
    "meta",
    "nobr",
    "ol",
    "p",
    "pre",
    "ruby",
    "s",
    "small",
    "span",
    "strike",
    "strong",
    "sub",
    "sup",
    "table",
    "tt",
    "u",
    "ul",
    "var",
];

fn is_block_tag(tag: &str) -> bool {
    BLOCK_TAGS.contains(&tag) || matches!(tag, "address" | "fieldset" | "legend" | "option")
}

#[derive(Clone, Debug)]
enum HtmlPiece {
    Break,
    Text { pre: bool, text: String },
}

struct HtmlTextBuilder {
    parts: Vec<String>,
    len: usize,
    seen: bool,
    first_content_pre: bool,
    last_content_pre: bool,
    last_pre_end: usize,
    pending: String,
    pre_pending: String,
}

fn byte_at_char(s: &str, char_index: usize) -> usize {
    if char_index == 0 {
        return 0;
    }
    s.char_indices()
        .nth(char_index)
        .map(|(index, _)| index)
        .unwrap_or(s.len())
}

impl HtmlTextBuilder {
    fn new() -> Self {
        Self {
            parts: Vec::new(),
            len: 0,
            seen: false,
            first_content_pre: false,
            last_content_pre: false,
            last_pre_end: 0,
            pending: String::new(),
            pre_pending: String::new(),
        }
    }

    fn add(&mut self, text: String) {
        if text.is_empty() {
            return;
        }
        self.len += text.chars().count();
        self.parts.push(text);
    }

    fn ends_with(&self, suffix: &str) -> bool {
        let need: Vec<char> = suffix.chars().collect();
        if need.is_empty() {
            return true;
        }
        if self.len < need.len() {
            return false;
        }
        let mut tail: Vec<char> = Vec::with_capacity(need.len());
        'outer: for part in self.parts.iter().rev() {
            for ch in part.chars().rev() {
                tail.push(ch);
                if tail.len() == need.len() {
                    break 'outer;
                }
            }
        }
        tail.reverse();
        tail == need
    }

    fn trim_blank_tail(&mut self) {
        while let Some(last) = self.parts.last_mut() {
            let before = last.chars().count();
            let trimmed_len = last.trim_end_matches([' ', '\t']).len();
            let after = last[..trimmed_len].chars().count();
            self.len -= before.saturating_sub(after);
            if trimmed_len == 0 {
                self.parts.pop();
            } else {
                last.truncate(trimmed_len);
                return;
            }
        }
    }

    fn flush_pre(&mut self) {
        if self.pre_pending.is_empty() {
            return;
        }
        if !self.seen {
            self.seen = true;
            self.first_content_pre = true;
        }
        self.last_content_pre = true;
        let normalized = self.pre_pending.replace("\r\n", "\n").replace('\r', "\n");
        let decoded = decode_entities(&normalized).replace('\u{a0}', " ");
        self.pre_pending.clear();
        self.add(decoded);
        self.last_pre_end = self.len;
    }

    fn flush(&mut self) {
        if self.pending.is_empty() {
            return;
        }
        let pending = std::mem::take(&mut self.pending);
        let decoded = decode_entities(&pending);
        let mut text = collapse_ascii_whitespace(&decoded).replace('\u{a0}', " ");
        if self.len == 0 {
            text = text.trim_start_matches(' ').to_string();
        } else if (self.ends_with(" ") || self.ends_with("\n")) && text.starts_with(' ') {
            text.remove(0);
        }
        if text.is_empty() {
            return;
        }
        if !self.seen {
            self.seen = true;
            self.first_content_pre = false;
        }
        self.last_content_pre = false;
        self.add(text);
    }

    fn line(&mut self) {
        self.flush_pre();
        self.flush();
        if self.len == 0 {
            return;
        }
        if !self.last_content_pre {
            self.trim_blank_tail();
        }
        if !self.ends_with("\n\n") {
            self.add("\n".to_string());
        }
    }

    fn finish(self) -> String {
        let mut out: String = self.parts.concat();
        if !self.first_content_pre {
            out = out
                .trim_start_matches(|ch: char| ch.is_whitespace())
                .to_string();
        }
        let shift = self.len.saturating_sub(out.chars().count());
        if self.last_content_pre {
            let cut_chars = self
                .last_pre_end
                .saturating_sub(shift)
                .min(out.chars().count());
            let cut_byte = byte_at_char(&out, cut_chars);
            let head = &out[..cut_byte];
            let tail = out[cut_byte..].trim_end_matches(|ch: char| ch.is_whitespace());
            format!("{head}{tail}")
        } else {
            out.trim_end_matches(|ch: char| ch.is_whitespace())
                .to_string()
        }
    }
}

pub fn html_to_text(html: &str) -> (String, String) {
    let bytes = html.as_bytes();
    let mut pieces: Vec<HtmlPiece> = Vec::new();
    let mut title_raw = String::new();
    let mut i = 0usize;
    let mut skip_raw: Option<String> = None;
    let mut svg_depth = 0usize;
    let mut in_head = false;
    let mut title_count = 0usize;
    let mut title_depth = 0usize;
    let mut title_capture = false;
    let mut pre_depth = 0usize;
    let mut pre_start = false;

    while i < bytes.len() {
        if let Some(raw_tag) = skip_raw.clone() {
            let mut needle = Vec::with_capacity(raw_tag.len() + 2);
            needle.extend_from_slice(b"</");
            needle.extend_from_slice(raw_tag.as_bytes());
            if let Some(pos) = find_ci(bytes, &needle, i) {
                i = match find_tag_end(bytes, pos + needle.len()) {
                    Some(end) => end + 1,
                    None => bytes.len(),
                };
                skip_raw = None;
            } else {
                break;
            }
            continue;
        }
        if bytes[i] == b'<' {
            if html[i..].starts_with("<!--") {
                i = html[i + 4..]
                    .find("-->")
                    .map(|rel| i + 4 + rel + 3)
                    .unwrap_or(bytes.len());
                continue;
            }
            if i + 1 < bytes.len() && (bytes[i + 1] == b'!' || bytes[i + 1] == b'?') {
                i = find_tag_end(bytes, i + 2)
                    .map(|end| end + 1)
                    .unwrap_or(bytes.len());
                continue;
            }
            let Some(tag_end) = find_tag_end(bytes, i + 1) else {
                break;
            };
            let inner = html[i + 1..tag_end].trim();
            let closing = inner.starts_with('/');
            let mut name_part = inner.trim_start_matches('/').trim_start();
            let self_closing = inner.ends_with('/');
            if let Some(end) =
                name_part.find(|ch: char| ch.is_whitespace() || ch == '/' || ch == '>')
            {
                name_part = &name_part[..end];
            }
            let tag = name_part.to_ascii_lowercase();
            i = tag_end + 1;

            if svg_depth > 0 && !closing && BREAKOUT_TAGS.contains(&tag.as_str()) {
                svg_depth = 0;
            }
            if svg_depth > 0 {
                if tag == "svg" {
                    if closing {
                        svg_depth -= 1;
                    } else if !self_closing {
                        svg_depth += 1;
                    }
                } else if !closing && !self_closing && SKIP_RAW.contains(&tag.as_str()) {
                    skip_raw = Some(tag);
                }
                continue;
            }
            if tag.is_empty() {
                continue;
            }
            if !closing {
                if tag == "svg" {
                    if !self_closing {
                        svg_depth = 1;
                    }
                    continue;
                }
                if SKIP_RAW.contains(&tag.as_str()) {
                    skip_raw = Some(tag);
                    continue;
                }
                if tag == "head" {
                    in_head = true;
                    continue;
                }
                if tag == "body" {
                    in_head = false;
                    continue;
                }
                if tag == "title" {
                    title_count += 1;
                    if title_depth == 0 {
                        title_capture = title_count == 1;
                    }
                    title_depth += 1;
                    continue;
                }
                let closes_head =
                    is_block_tag(&tag) || tag == "pre" || tag == "br" || tag == "td" || tag == "th";
                if in_head && closes_head {
                    in_head = false;
                }
                if in_head {
                    continue;
                }
                if tag == "pre" {
                    pieces.push(HtmlPiece::Break);
                    pre_depth += 1;
                    pre_start = true;
                } else if tag == "br" {
                    pieces.push(HtmlPiece::Break);
                } else if tag == "td" || tag == "th" {
                    pieces.push(HtmlPiece::Text {
                        pre: false,
                        text: " ".to_string(),
                    });
                } else if is_block_tag(&tag) {
                    pieces.push(HtmlPiece::Break);
                }
            } else {
                if tag == "title" {
                    if title_depth > 0 {
                        title_depth -= 1;
                        if title_depth == 0 {
                            title_capture = false;
                        }
                    }
                    continue;
                }
                if tag == "head" {
                    in_head = false;
                    continue;
                }
                if in_head {
                    continue;
                }
                if tag == "pre" {
                    if pre_depth > 0 {
                        pre_depth -= 1;
                        pre_start = false;
                        pieces.push(HtmlPiece::Break);
                    }
                } else if is_block_tag(&tag) {
                    pieces.push(HtmlPiece::Break);
                }
            }
            continue;
        }
        let next = html[i..]
            .find('<')
            .map(|rel| i + rel)
            .unwrap_or(bytes.len());
        let text = &html[i..next];
        i = next;
        if svg_depth > 0 {
            continue;
        }
        if title_depth > 0 {
            if title_count == 1 && title_capture {
                title_raw.push_str(text);
            }
            continue;
        }
        if in_head {
            if text.trim().is_empty() {
                continue;
            }
            in_head = false;
        }
        if text.is_empty() {
            continue;
        }
        if pre_depth > 0 {
            let mut chunk = text;
            if pre_start && !chunk.is_empty() {
                pre_start = false;
                if let Some(rest) = chunk.strip_prefix("\r\n") {
                    chunk = rest;
                } else if let Some(rest) = chunk
                    .strip_prefix('\n')
                    .or_else(|| chunk.strip_prefix('\r'))
                {
                    chunk = rest;
                }
            }
            if !chunk.is_empty() {
                pieces.push(HtmlPiece::Text {
                    pre: true,
                    text: chunk.to_string(),
                });
            }
        } else {
            pieces.push(HtmlPiece::Text {
                pre: false,
                text: text.to_string(),
            });
        }
    }

    let mut builder = HtmlTextBuilder::new();
    for piece in pieces {
        match piece {
            HtmlPiece::Break => builder.line(),
            HtmlPiece::Text { pre: true, text } => {
                builder.flush();
                builder.pre_pending.push_str(&text);
            }
            HtmlPiece::Text { pre: false, text } => {
                builder.flush_pre();
                builder.pending.push_str(&text);
            }
        }
    }
    builder.flush_pre();
    builder.flush();
    let text = builder.finish();

    let title_decoded = decode_entities(&title_raw);
    let title = title_decoded
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let title = if title.chars().count() > MAX_TITLE {
        title.chars().take(MAX_TITLE).collect()
    } else {
        title
    };
    (text, title)
}

fn header_charset(content_type: &str) -> Option<String> {
    for part in content_type.split(';') {
        let Some((key, value)) = part.split_once('=') else {
            continue;
        };
        if !key.trim().eq_ignore_ascii_case("charset") {
            continue;
        }
        let mut value = value.trim();
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = &value[1..value.len() - 1];
        }
        let value = value.trim();
        if !value.is_empty() {
            return Some(value.to_ascii_lowercase());
        }
    }
    None
}

fn decode_windows_1252(bytes: &[u8]) -> String {
    bytes
        .iter()
        .map(|&byte| {
            if (0x80..=0x9f).contains(&byte) {
                cp1252(u32::from(byte))
            } else {
                char::from(byte)
            }
        })
        .collect()
}

fn decode_body(bytes: &[u8], charset: Option<&str>) -> String {
    let single_byte = matches!(
        charset,
        Some(
            "windows-1252" | "cp1252" | "iso-8859-1" | "latin1" | "latin-1" | "us-ascii" | "ascii"
        )
    );
    if single_byte {
        decode_windows_1252(bytes)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

async fn read_body(mut response: Response, final_url: &str) -> Result<(Vec<u8>, bool), String> {
    let mut bytes = Vec::new();
    let mut cut = false;
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let room = MAX_BODY.saturating_sub(bytes.len());
                if chunk.len() > room {
                    bytes.extend_from_slice(&chunk[..room]);
                    cut = true;
                    break;
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(err) => {
                let host = Url::parse(final_url)
                    .ok()
                    .and_then(|url| url.host_str().map(str::to_string))
                    .unwrap_or_else(|| "unknown host".to_string());
                return Err(format!("fetch failed: {host}: {err}"));
            }
        }
    }
    Ok((bytes, cut))
}

async fn fetch_page(
    url_arg: &str,
    offset: usize,
    limit: usize,
    allow_loopback: bool,
) -> Result<String, String> {
    if url_arg.len() > MAX_URL {
        return Err(format!("url is too long (max {MAX_URL} chars)"));
    }
    let mut current =
        Url::parse(url_arg).map_err(|_| "url must be an http:// or https:// URL".to_string())?;
    validate_url(&current)?;
    if current.as_str().len() > MAX_URL {
        return Err(format!("url is too long (max {MAX_URL} chars)"));
    }
    let (response, final_url, redirects) = open_url(current.clone(), allow_loopback).await?;
    current = Url::parse(&final_url).unwrap_or(current);
    let status = response.status().as_u16();
    let raw_content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let raw_mime = raw_content_type
        .as_deref()
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .map(str::to_ascii_lowercase)
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "text/plain".to_string());
    let mime: String = raw_mime.chars().take(MAX_MIME).collect();
    if !is_text_mime(&mime) {
        return Err(format!("unsupported content type: {mime}"));
    }
    let (bytes, cut) = read_body(response, &final_url).await?;
    let charset = raw_content_type.as_deref().and_then(header_charset);
    let text = decode_body(&bytes, charset.as_deref());
    let is_html = mime == "text/html" || mime == "application/xhtml+xml";
    let (page_text, title) = if is_html {
        html_to_text(&text)
    } else {
        (text, String::new())
    };
    let mut header = format!("HTTP {status} · {final_url} · {mime}");
    if redirects > 0 {
        header.push_str(&format!(" · redirects: {redirects}"));
    }
    if cut {
        header.push_str(" · body cut at 2 MiB");
    }
    if !title.is_empty() {
        header.push_str(&format!(" · title: {title}"));
    }
    let prefix = format!("{header}\n\n");
    let total = page_text.chars().count();
    if total == 0 {
        if offset > 0 {
            return Err(format!(
                "offset {offset} is past the end: the page has 0 characters"
            ));
        }
        let note = if bytes.is_empty() {
            "(empty body)"
        } else {
            "(no readable text: the page may need JavaScript)"
        };
        return Ok(format!("{prefix}{note}"));
    }
    if offset > total {
        return Err(format!(
            "offset {offset} is past the end: the page has {total} characters"
        ));
    }
    if offset == total {
        return Ok(format!("{prefix}(end of page)"));
    }
    let start_byte = xlr_core::clip::cut_at(&page_text, offset);
    let rest = &page_text[start_byte..];
    let rest_chars = rest.chars().count();
    let prefix_chars = prefix.chars().count();
    let available = MAX_RESULT.saturating_sub(prefix_chars).saturating_sub(160);
    let mut end_chars = limit.min(rest_chars).min(available.max(1));
    if end_chars < rest_chars {
        loop {
            let end_byte = xlr_core::clip::cut_at(rest, end_chars);
            let end_chars_now = end_byte_chars(rest, end_byte);
            let trailer = format!(
                "\n[showing chars {}-{} of {total}. Use offset={} to read on.]",
                offset,
                offset + end_chars_now,
                offset + end_chars_now
            );
            let total_len = prefix_chars + end_chars_now + trailer.chars().count();
            if total_len <= MAX_RESULT || end_chars_now == 0 {
                break;
            }
            let over = total_len - MAX_RESULT;
            end_chars = end_chars_now.saturating_sub(over);
            if end_chars == 0 {
                break;
            }
        }
    }
    let end_byte = xlr_core::clip::cut_at(rest, end_chars);
    let end_chars_now = end_byte_chars(rest, end_byte);
    let body = &rest[..end_byte];
    let trailer = if end_chars_now < rest_chars {
        format!(
            "\n[showing chars {}-{} of {total}. Use offset={} to read on.]",
            offset,
            offset + end_chars_now,
            offset + end_chars_now
        )
    } else {
        String::new()
    };
    let _ = current;
    Ok(format!("{prefix}{body}{trailer}"))
}

fn end_byte_chars(s: &str, byte: usize) -> usize {
    s[..byte.min(s.len())].chars().count()
}

pub async fn run_web(args: &Value, cancel: &CancellationToken, opts: &WebOptions) -> ToolOutcome {
    let parsed = (|| -> Result<(String, usize, usize), String> {
        let url = str_arg(args, "url")?;
        let offset = opt_nonneg_int_arg(args, "offset", 0, 1_000_000_000)?;
        let limit = opt_positive_int_arg(args, "limit", MAX_RESULT)?.min(MAX_RESULT);
        Ok((url, offset, limit))
    })();
    let (url, offset, limit) = match parsed {
        Ok(values) => values,
        Err(err) => return ToolOutcome::error(format!("Error: {err}")),
    };
    if cancel.is_cancelled() {
        return ToolOutcome::error("Error: web aborted");
    }
    let timeout = Duration::from_millis(opts.timeout_ms);
    let result = tokio::select! {
        _ = cancel.cancelled() => Err("web aborted".to_string()),
        outcome = tokio::time::timeout(timeout, fetch_page(&url, offset, limit, opts.allow_loopback)) => {
            match outcome {
                Ok(result) => result,
                Err(_) => Err(format!("fetch timed out after {} ms", opts.timeout_ms)),
            }
        }
    };
    match result {
        Ok(text) => ToolOutcome::ok(text),
        Err(err) => ToolOutcome::error(format!("Error: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::thread;

    fn serve(responses: Vec<Vec<u8>>) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        thread::spawn(move || {
            for response in responses {
                let Ok((mut stream, _)) = listener.accept() else {
                    return;
                };
                let mut buffer = [0u8; 4096];
                let mut request = Vec::new();
                while let Ok(read) = stream.read(&mut buffer) {
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                    if request.windows(4).any(|window| window == b"\r\n\r\n") {
                        break;
                    }
                }
                let _ = stream.write_all(&response);
                let _ = stream.flush();
            }
        });
        format!("http://{addr}")
    }

    fn response(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n",
            body.len()
        )
        .into_bytes();
        out.extend_from_slice(body);
        out
    }

    fn cancel() -> CancellationToken {
        CancellationToken::new()
    }

    #[test]
    fn schema_is_url_only_with_paging() {
        let schema = schema();
        assert_eq!(schema.name, "web");
        assert_eq!(schema.parameters["required"], json!(["url"]));
        assert!(schema.parameters["properties"]["offset"].is_object());
        assert!(schema.parameters["properties"]["limit"].is_object());
    }

    #[test]
    fn ssrf_ip_classification_and_scheme_checks() {
        for ip in [
            "127.0.0.1",
            "10.0.0.1",
            "172.16.1.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "0.0.0.0",
            "224.0.0.1",
            "198.18.0.1",
        ] {
            let parsed: IpAddr = ip.parse().unwrap();
            assert!(!is_public_ip(parsed), "{ip}");
        }
        for ip in ["8.8.8.8", "1.1.1.1", "93.184.216.34"] {
            let parsed: IpAddr = ip.parse().unwrap();
            assert!(is_public_ip(parsed), "{ip}");
        }
        for ip in [
            "::1",
            "fe80::1",
            "fc00::1",
            "::ffff:127.0.0.1",
            "2001:db8::1",
            "2002::1",
        ] {
            let parsed: IpAddr = ip.parse().unwrap();
            assert!(!is_public_ip(parsed), "{ip}");
        }
        let parsed: IpAddr = "2606:2800:220:1:248:1893:25c8:1946".parse().unwrap();
        assert!(is_public_ip(parsed));

        for bad in [
            "ftp://example.com/x",
            "file:///etc/passwd",
            "http://user:pass@example.com/",
            "http://127.0.0.1/",
            "http://[::1]/",
        ] {
            let url = Url::parse(bad).unwrap();
            let Some(host) = url.host_str() else {
                assert!(validate_url(&url).is_err(), "{bad}");
                continue;
            };
            let bare = host
                .strip_prefix('[')
                .and_then(|value| value.strip_suffix(']'))
                .unwrap_or(host);
            let err = validate_url(&url).and_then(|()| {
                if let Ok(v4) = bare.parse::<Ipv4Addr>() {
                    if !is_public_ipv4(v4) {
                        return Err(format!("blocked: {v4} is not a public address"));
                    }
                }
                if let Ok(v6) = bare.parse::<Ipv6Addr>() {
                    if !is_public_ipv6(v6) {
                        return Err(format!("blocked: {v6} is not a public address"));
                    }
                }
                Ok(())
            });
            assert!(err.is_err(), "{bad} should be rejected");
        }
    }

    #[test]
    fn html_strips_scripts_styles_and_tags_and_extracts_title() {
        let html = r#"<!doctype html><html><head><title>Hello &amp; World</title><style>.x{color:red}</style></head><body><script>if (a < b) {}</script><h1>Heading</h1><p>First <b>bold</b> &amp; second&nbsp;part.</p><p>Next line&hellip;</p></body></html>"#;
        let (text, title) = html_to_text(html);
        assert_eq!(title, "Hello & World");
        assert_eq!(text, "Heading\n\nFirst bold & second part.\n\nNext line…");
        assert_eq!(
            decode_entities("&#65;&#x42;&copy &amp; &#129;"),
            "AB© & \u{81}"
        );
        assert!(!text.contains("color"));
        assert!(
            !html_to_text("<svg><title>no</title><text>x</text></svg><p>ok</p>")
                .0
                .contains("no")
        );
    }

    #[test]
    fn html_pre_whitespace_inline_collapse_nbsp_title_and_svg_match_ts() {
        // <pre> keeps indentation, internal spaces and blank lines.
        let (text, _) = html_to_text("<pre>  indented\n    code</pre>");
        assert_eq!(text, "  indented\n    code");

        // One optional newline right after <pre> is dropped; a second blank line is kept.
        let (text, _) = html_to_text("<pre>\r\n\nkept</pre>");
        assert_eq!(text, "\nkept");

        // Source newlines inside inline text collapse to spaces; block breaks stay lines.
        let (text, _) = html_to_text("<p>spaced    out\n text</p>");
        assert_eq!(text, "spaced out text");

        // A later <title> is still captured/suppressed from body and never becomes body text.
        let (text, title) = html_to_text(
            "<title>First</title><title>Second</title><p>Body</p><title>Third</title><p>End</p>",
        );
        assert_eq!(title, "First");
        assert_eq!(text, "Body\n\nEnd");
        assert!(!text.contains("Second"));
        assert!(!text.contains("Third"));

        // Unclosed <svg> does not swallow subsequent HTML after a breakout tag.
        let (text, _) = html_to_text("<svg><text>svgSecret</text><p>shown</p>");
        assert_eq!(text, "shown");
        assert!(!text.contains("svgSecret"));
        let (text, _) = html_to_text("<svg><text>svgSecret</text><div>shown</div></svg>");
        assert_eq!(text, "shown");
        assert!(!text.contains("svgSecret"));
        let (text, _) = html_to_text("<svg><text>svgSecret</text><p>shown</p></svg><p>after</p>");
        assert_eq!(text, "shown\n\nafter");
        assert!(!text.contains("svgSecret"));

        // Non-breaking space runs are not collapsed (they become spaces after ASCII collapsing).
        let (text, _) = html_to_text("<p>a&nbsp;&nbsp;&nbsp;b</p>");
        assert_eq!(text, "a   b");
    }

    #[test]
    fn header_charset_parsing_handles_case_quotes_and_labels() {
        assert_eq!(
            header_charset("text/html; CHARSET=\"Windows-1252\"").as_deref(),
            Some("windows-1252")
        );
        assert_eq!(
            header_charset("text/html; charset='ISO-8859-1'").as_deref(),
            Some("iso-8859-1")
        );
        assert_eq!(header_charset("text/plain"), None);
        assert_eq!(decode_body(b"caf\xe9", Some("windows-1252")), "café");
        assert_eq!(decode_body(b"ascii", Some("latin1")), "ascii");
    }

    #[tokio::test]
    async fn decodes_windows_1252_charset_from_content_type() {
        let base = serve(vec![response(
            "200 OK",
            "Content-Type: text/html; charset=windows-1252\r\n",
            b"<p>caf\xe9</p>",
        )]);
        let opts = WebOptions {
            allow_loopback: true,
            timeout_ms: 5_000,
        };
        let out = run_web(&json!({"url": base}), &cancel(), &opts).await;
        assert!(!out.is_error, "{}", out.result);
        assert!(out.result.contains("café"), "{}", out.result);
    }

    #[tokio::test]
    async fn fetches_html_loopback_and_pages_with_offset_and_limit() {
        let body = b"<html><head><title>Test Page</title></head><body><script>secret()</script><p>Hello world from the test page.</p></body></html>";
        let base = serve(vec![
            response("200 OK", "Content-Type: text/html; charset=utf-8\r\n", body),
            response("200 OK", "Content-Type: text/html; charset=utf-8\r\n", body),
        ]);
        let opts = WebOptions {
            allow_loopback: true,
            timeout_ms: 5_000,
        };
        let out = run_web(&json!({"url": format!("{base}/page")}), &cancel(), &opts).await;
        assert!(!out.is_error, "{}", out.result);
        assert!(out.result.starts_with("HTTP 200 · "), "{}", out.result);
        assert!(out.result.contains("· text/html"), "{}", out.result);
        assert!(out.result.contains("· title: Test Page"), "{}", out.result);
        assert!(
            out.result.contains("Hello world from the test page."),
            "{}",
            out.result
        );
        assert!(!out.result.contains("secret"));

        let out = run_web(
            &json!({"url": format!("{base}/page"), "offset": 6, "limit": 5}),
            &cancel(),
            &WebOptions {
                allow_loopback: true,
                timeout_ms: 5_000,
            },
        )
        .await;
        assert!(!out.is_error, "{}", out.result);
        assert!(out.result.contains("world"), "{}", out.result);
        assert!(out.result.contains("showing chars 6-11"), "{}", out.result);
        assert!(
            out.result.contains("Use offset=11 to read on."),
            "{}",
            out.result
        );
    }

    #[tokio::test]
    async fn rejects_loopback_without_test_flag_and_follows_limited_redirects() {
        let body = b"plain text body";
        let blocked_base = serve(vec![response(
            "200 OK",
            "Content-Type: text/plain\r\n",
            body,
        )]);
        let blocked = run_web(
            &json!({"url": format!("{blocked_base}/")}),
            &cancel(),
            &WebOptions::default(),
        )
        .await;
        assert!(blocked.is_error);
        assert!(
            blocked.result.contains("not a public address"),
            "{}",
            blocked.result
        );

        let base = serve(vec![
            response("302 Found", "Location: /final\r\n", b""),
            response("200 OK", "Content-Type: text/plain\r\n", body),
        ]);
        let opts = WebOptions {
            allow_loopback: true,
            timeout_ms: 5_000,
        };
        let redirected = run_web(&json!({"url": format!("{base}/start")}), &cancel(), &opts).await;
        assert!(!redirected.is_error, "{}", redirected.result);
        assert!(
            redirected.result.contains("redirects: 1"),
            "{}",
            redirected.result
        );
        assert!(
            redirected.result.contains("plain text body"),
            "{}",
            redirected.result
        );
    }

    #[tokio::test]
    async fn rejects_too_many_redirects_and_caps_large_bodies() {
        let opts = WebOptions {
            allow_loopback: true,
            timeout_ms: 5_000,
        };
        let redirect_base = serve(
            (0..6)
                .map(|_| response("302 Found", "Location: /next\r\n", b""))
                .collect(),
        );
        let out = run_web(
            &json!({"url": format!("{redirect_base}/start")}),
            &cancel(),
            &opts,
        )
        .await;
        assert!(out.is_error);
        assert!(
            out.result.contains("too many redirects (max 5)"),
            "{}",
            out.result
        );

        let mut big = vec![b'a'; MAX_BODY + 16];
        big[0] = b'<';
        let big_base = serve(vec![response(
            "200 OK",
            "Content-Type: text/plain\r\n",
            &big,
        )]);
        let out = run_web(&json!({"url": big_base}), &cancel(), &opts).await;
        assert!(!out.is_error, "{}", out.result);
        assert!(out.result.contains("body cut at 2 MiB"), "{}", out.result);
        assert!(out.result.chars().count() <= MAX_RESULT);
    }

    #[tokio::test]
    async fn rejects_unsafe_redirect_targets() {
        let opts = WebOptions {
            allow_loopback: true,
            timeout_ms: 5_000,
        };
        let credential_base = serve(vec![response(
            "302 Found",
            "Location: http://user:pass@example.com/\r\n",
            b"",
        )]);
        let out = run_web(
            &json!({"url": format!("{credential_base}/start")}),
            &cancel(),
            &opts,
        )
        .await;
        assert!(out.is_error);
        assert!(out.result.contains("url has credentials"), "{}", out.result);

        let scheme_base = serve(vec![response(
            "302 Found",
            "Location: ftp://example.com/file\r\n",
            b"",
        )]);
        let out = run_web(
            &json!({"url": format!("{scheme_base}/start")}),
            &cancel(),
            &opts,
        )
        .await;
        assert!(out.is_error);
        assert!(out.result.contains("http:// or https://"), "{}", out.result);
    }

    #[tokio::test]
    async fn dns_resolved_private_addresses_are_blocked_without_test_flag() {
        let url = Url::parse("http://localhost:9/").unwrap();
        let err = resolve_pinned(&url, false).await.unwrap_err();
        assert!(
            err.contains("non-public") || err.contains("could not resolve host"),
            "{err}"
        );
        if err.contains("could not resolve host") {
            return;
        }
        assert!(err.contains("localhost"), "{err}");
    }

    #[tokio::test]
    async fn rejects_bad_arguments_and_unsupported_content() {
        let out = run_web(&json!({}), &cancel(), &WebOptions::default()).await;
        assert!(out.is_error);
        assert!(out.result.contains("url"), "{}", out.result);
        let out = run_web(
            &json!({"url": "ftp://example.com"}),
            &cancel(),
            &WebOptions::default(),
        )
        .await;
        assert!(out.is_error);
        assert!(out.result.contains("http:// or https://"), "{}", out.result);

        let base = serve(vec![response(
            "200 OK",
            "Content-Type: image/png\r\n",
            b"not text",
        )]);
        let opts = WebOptions {
            allow_loopback: true,
            timeout_ms: 5_000,
        };
        let out = run_web(&json!({"url": base}), &cancel(), &opts).await;
        assert!(out.is_error);
        assert!(
            out.result.contains("unsupported content type: image/png"),
            "{}",
            out.result
        );
    }
}
