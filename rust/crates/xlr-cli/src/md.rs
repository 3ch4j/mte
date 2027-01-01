//! Incremental streaming Markdown renderer for interactive replies.
//!
//! Unlike the old line-buffered TypeScript renderer, stable prose is emitted as soon as it is
//! unambiguous: a single paragraph without a newline starts appearing on the very first delta.
//! Only a short line-start prefix that could still become a block opener and unclosed inline
//! delimiter spans (with a bounded lookahead) are held. Every char of model text passes through
//! [`ControlFilter`] first: ANSI CSI/OSC/DCS sequences, C0/C1 controls and DEL are stripped
//! before any trusted SGR escape from [`crate::theme`] is added, so model text can never inject
//! terminal control sequences. Every styled span ends with its own reset.

use crate::theme;

const MAX_INLINE_LOOKAHEAD: usize = 256;
const MAX_PREFIX_LEN: usize = 128;
const MAX_LEADING_WS: usize = 8;
const MAX_CSI_LEN: usize = 256;
const MAX_OSC_LEN: usize = 4096;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Fence {
    ch: char,
    len: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FilterState {
    Normal,
    Esc,
    EscIntermediate,
    Csi,
    Osc,
    OscEsc,
    Str,
    StrEsc,
}

/// Incremental terminal-control filter.
///
/// Recognises ESC-based CSI/OSC/DCS and their 8-bit C1 forms and drops them, including sequences
/// split across deltas. Standalone CR becomes the visible `␍`; tabs/newlines pass through; all
/// other C0/C1 controls and DEL are dropped.
#[derive(Clone, Debug)]
pub(crate) struct ControlFilter {
    state: FilterState,
    count: usize,
}

impl Default for ControlFilter {
    fn default() -> Self {
        Self::new()
    }
}

impl ControlFilter {
    pub(crate) fn new() -> Self {
        Self {
            state: FilterState::Normal,
            count: 0,
        }
    }

    pub(crate) fn reset(&mut self) {
        self.state = FilterState::Normal;
        self.count = 0;
    }

    pub(crate) fn feed(&mut self, ch: char) -> Option<char> {
        let mut current = Some(ch);
        while let Some(c) = current.take() {
            match self.state {
                FilterState::Normal => {
                    if c == '\x1b' {
                        self.state = FilterState::Esc;
                        self.count = 0;
                        continue;
                    }
                    if ('\u{80}'..='\u{9f}').contains(&c) {
                        match c {
                            '\u{9b}' => self.state = FilterState::Csi,
                            '\u{9d}' => self.state = FilterState::Osc,
                            '\u{90}' | '\u{98}' | '\u{9e}' | '\u{9f}' => {
                                self.state = FilterState::Str
                            }
                            _ => {}
                        }
                        self.count = 0;
                        continue;
                    }
                    if c == '\n' || c == '\t' {
                        return Some(c);
                    }
                    if c == '\r' {
                        return Some('␍');
                    }
                    if (c as u32) < 0x20 || c == '\x7f' {
                        continue;
                    }
                    return Some(c);
                }
                FilterState::Esc => {
                    self.count = 0;
                    if c == '[' {
                        self.state = FilterState::Csi;
                    } else if c == ']' {
                        self.state = FilterState::Osc;
                    } else if matches!(c, 'P' | 'X' | '^' | '_') {
                        self.state = FilterState::Str;
                    } else if c == '\x1b' {
                        self.state = FilterState::Esc;
                    } else if c.is_ascii() && (0x20..=0x2f).contains(&(c as u32)) {
                        self.state = FilterState::EscIntermediate;
                    } else if c.is_ascii() && (0x30..=0x7e).contains(&(c as u32)) {
                        // Standard two-byte Fe/Fp/Fs ESC sequence (e.g. ESC 7, ESC 8, ESC c,
                        // ESC =, ESC >, ESC D, ESC M, ESC E): consume both bytes.
                        self.state = FilterState::Normal;
                    } else {
                        // A stray ESC not starting a known sequence: drop it and keep the char.
                        self.state = FilterState::Normal;
                        current = Some(c);
                    }
                }
                FilterState::EscIntermediate => {
                    self.count += 1;
                    if c.is_ascii() && (0x30..=0x7e).contains(&(c as u32)) {
                        self.state = FilterState::Normal;
                        self.count = 0;
                    } else if self.count > 8 || c == '\n' || c == '\x1b' {
                        self.state = FilterState::Normal;
                        self.count = 0;
                        if c == '\n' || c == '\x1b' {
                            current = Some(c);
                        }
                    }
                }
                FilterState::Csi => {
                    if c == '\n' || c == '\r' {
                        self.state = FilterState::Normal;
                        self.count = 0;
                        current = Some(c);
                        continue;
                    }
                    if c == '\x1b' {
                        self.state = FilterState::Esc;
                        self.count = 0;
                        continue;
                    }
                    self.count += 1;
                    if (c.is_ascii() && (0x40..=0x7e).contains(&(c as u32)))
                        || self.count >= MAX_CSI_LEN
                    {
                        self.state = FilterState::Normal;
                        self.count = 0;
                    }
                }
                FilterState::Osc | FilterState::Str => {
                    if c == '\x07' || c == '\u{9c}' {
                        self.state = FilterState::Normal;
                        self.count = 0;
                    } else if c == '\x1b' {
                        self.state = if matches!(self.state, FilterState::Osc) {
                            FilterState::OscEsc
                        } else {
                            FilterState::StrEsc
                        };
                    } else if c == '\n' || c == '\r' {
                        self.state = FilterState::Normal;
                        self.count = 0;
                        current = Some(c);
                    } else {
                        self.count += 1;
                        if self.count >= MAX_OSC_LEN {
                            self.state = FilterState::Normal;
                            self.count = 0;
                        }
                    }
                }
                FilterState::OscEsc | FilterState::StrEsc => {
                    if c == '\\' {
                        self.state = FilterState::Normal;
                        self.count = 0;
                    } else if c == '\x1b' {
                        // Stay in the escape-terminator wait state.
                    } else if c == '\n' || c == '\r' {
                        self.state = FilterState::Normal;
                        self.count = 0;
                        current = Some(c);
                    } else {
                        self.state = if matches!(self.state, FilterState::OscEsc) {
                            FilterState::Osc
                        } else {
                            FilterState::Str
                        };
                        self.count += 1;
                        if self.count >= MAX_OSC_LEN {
                            self.state = FilterState::Normal;
                            self.count = 0;
                        }
                    }
                }
            }
        }
        None
    }
}

/// Sanitize a complete string (ANSI/CSI/OSC/C0/C1/DEL stripped; CRLF → LF style lines).
pub(crate) fn sanitize_text(text: &str) -> String {
    let mut filter = ControlFilter::new();
    let mut out = String::new();
    let mut carry_cr = false;
    for ch in text.chars() {
        if carry_cr {
            carry_cr = false;
            if ch == '\n' {
                if let Some(c) = filter.feed('\n') {
                    out.push(c);
                }
                continue;
            }
            if let Some(c) = filter.feed('\r') {
                out.push(c);
            }
        }
        if ch == '\r' {
            carry_cr = true;
            continue;
        }
        if let Some(c) = filter.feed(ch) {
            out.push(c);
        }
    }
    if carry_cr && let Some(c) = filter.feed('\r') {
        out.push(c);
    }
    filter.reset();
    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum NormalState {
    LineStart,
    Heading { skip_ws: bool },
    Quote { skip_one_ws: bool },
    Inline { skip_ws: bool },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CodeMode {
    Normal,
    OpeningFence { counting: bool },
    InCode,
}

#[derive(Clone, Debug)]
enum PendingInline {
    None,
    TicksOpen(String),
    Code { ticks: usize, content: String },
    Star,
    Bold(String),
    Italic(String),
}

#[derive(Clone, Debug)]
struct InlineEngine {
    pending: PendingInline,
}

impl InlineEngine {
    fn new() -> Self {
        Self {
            pending: PendingInline::None,
        }
    }

    fn reset(&mut self) {
        self.pending = PendingInline::None;
    }

    fn feed(&mut self, ch: char, out: &mut String, color: bool) {
        loop {
            match std::mem::replace(&mut self.pending, PendingInline::None) {
                PendingInline::None => {
                    match ch {
                        '`' => self.pending = PendingInline::TicksOpen("`".to_string()),
                        '*' => self.pending = PendingInline::Star,
                        _ => out.push(ch),
                    }
                    return;
                }
                PendingInline::TicksOpen(mut ticks) => {
                    if ch == '`' {
                        ticks.push('`');
                        if ticks.len() > 64 {
                            out.push_str(&ticks);
                            return;
                        }
                        self.pending = PendingInline::TicksOpen(ticks);
                        return;
                    }
                    let count = ticks.chars().count();
                    let mut content = String::new();
                    content.push(ch);
                    self.pending = PendingInline::Code {
                        ticks: count,
                        content,
                    };
                    return;
                }
                PendingInline::Code { ticks, mut content } => {
                    content.push(ch);
                    if ch == '`' {
                        let run = content.chars().rev().take_while(|c| *c == '`').count();
                        if run >= ticks {
                            let chars: Vec<char> = content.chars().collect();
                            let code: String = chars[..chars.len() - run].iter().collect();
                            out.push_str(&theme::bright(&code, color));
                            let leftover = run - ticks;
                            if leftover > 0 {
                                self.pending = PendingInline::TicksOpen("`".repeat(leftover));
                            }
                            return;
                        }
                    }
                    if content.chars().count() > MAX_INLINE_LOOKAHEAD {
                        for _ in 0..ticks {
                            out.push('`');
                        }
                        out.push_str(&content);
                        return;
                    }
                    self.pending = PendingInline::Code { ticks, content };
                    return;
                }
                PendingInline::Star => {
                    if ch == '*' {
                        self.pending = PendingInline::Bold(String::new());
                        return;
                    }
                    if ch.is_whitespace() {
                        out.push('*');
                        // Re-run this char as ordinary prose.
                        continue;
                    }
                    self.pending = PendingInline::Italic(ch.to_string());
                    return;
                }
                PendingInline::Bold(mut content) => {
                    content.push(ch);
                    if content.ends_with("**") {
                        let inner = &content[..content.len() - 2];
                        if !inner.is_empty() {
                            out.push_str(&theme::bold(inner, color));
                            return;
                        }
                    }
                    if content.chars().count() > MAX_INLINE_LOOKAHEAD {
                        out.push_str("**");
                        out.push_str(&content);
                        return;
                    }
                    self.pending = PendingInline::Bold(content);
                    return;
                }
                PendingInline::Italic(mut content) => {
                    if ch == '*'
                        && content
                            .chars()
                            .last()
                            .is_some_and(|prev| !prev.is_whitespace() && prev != '*')
                    {
                        out.push_str(&theme::italic(&content, color));
                        return;
                    }
                    content.push(ch);
                    if content.chars().count() > MAX_INLINE_LOOKAHEAD {
                        out.push('*');
                        out.push_str(&content);
                        return;
                    }
                    self.pending = PendingInline::Italic(content);
                    return;
                }
            }
        }
    }

    fn finish_line(&mut self, out: &mut String) {
        match std::mem::replace(&mut self.pending, PendingInline::None) {
            PendingInline::None => {}
            PendingInline::TicksOpen(ticks) => out.push_str(&ticks),
            PendingInline::Code { ticks, content } => {
                for _ in 0..ticks {
                    out.push('`');
                }
                out.push_str(&content);
            }
            PendingInline::Star => out.push('*'),
            PendingInline::Bold(content) => {
                out.push_str("**");
                out.push_str(&content);
            }
            PendingInline::Italic(content) => {
                out.push('*');
                out.push_str(&content);
            }
        }
    }
}

fn is_ws(ch: char) -> bool {
    ch == ' ' || ch == '\t'
}

fn rule_marker(text: &str) -> Option<char> {
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0usize;
    let mut leading = 0usize;
    while index < chars.len() && is_ws(chars[index]) && leading < 3 {
        index += 1;
        leading += 1;
    }
    if index < chars.len() && is_ws(chars[index]) {
        return None;
    }
    let marker = *chars.get(index)?;
    if !matches!(marker, '-' | '*' | '_') {
        return None;
    }
    let mut count = 0usize;
    for ch in &chars[index..] {
        if *ch == marker {
            count += 1;
        } else if !is_ws(*ch) {
            return None;
        }
    }
    (count >= 3).then_some(marker)
}

fn parse_ul(text: &str) -> Option<(String, String, String)> {
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0usize;
    let mut leading = String::new();
    while index < chars.len() && is_ws(chars[index]) {
        leading.push(chars[index]);
        index += 1;
    }
    let marker = *chars.get(index)?;
    if !matches!(marker, '-' | '*' | '+') {
        return None;
    }
    index += 1;
    let mut ws = 0usize;
    while index < chars.len() && is_ws(chars[index]) {
        index += 1;
        ws += 1;
    }
    if ws == 0 {
        return None;
    }
    let rest: String = chars[index..].iter().collect();
    Some((leading, marker.to_string(), rest))
}

fn parse_ol(text: &str) -> Option<(String, String, String)> {
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0usize;
    let mut leading = String::new();
    while index < chars.len() && is_ws(chars[index]) {
        leading.push(chars[index]);
        index += 1;
    }
    let digits_start = index;
    while index < chars.len() && chars[index].is_ascii_digit() {
        index += 1;
    }
    if index == digits_start {
        return None;
    }
    let sep = *chars.get(index)?;
    if !matches!(sep, '.' | ')') {
        return None;
    }
    index += 1;
    let marker: String = chars[digits_start..index].iter().collect();
    let mut ws = 0usize;
    while index < chars.len() && is_ws(chars[index]) {
        index += 1;
        ws += 1;
    }
    if ws == 0 {
        return None;
    }
    let rest: String = chars[index..].iter().collect();
    Some((leading, marker, rest))
}

fn parse_fence_run_all(text: &str) -> Option<Fence> {
    let rest = text.trim_start_matches(is_ws);
    let first = rest.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    if !rest.chars().all(|ch| ch == first) {
        return None;
    }
    let len = rest.chars().count();
    (len >= 3).then_some(Fence { ch: first, len })
}

fn closes_fence(line: &str, fence: Fence) -> bool {
    let rest = line.trim_start_matches(is_ws);
    let mut chars = rest.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if first != fence.ch {
        return false;
    }
    let run = 1 + rest
        .chars()
        .skip(1)
        .take_while(|ch| *ch == fence.ch)
        .count();
    if run < fence.len {
        return false;
    }
    rest.chars().skip(run).all(is_ws)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrefixAction {
    Pending,
    Prose,
    Fence {
        fence: Fence,
        counting: bool,
    },
    Heading,
    Quote,
    List {
        leading: String,
        marker: String,
        rest: String,
        ordered: bool,
    },
}

fn classify_prefix(prefix: &str) -> PrefixAction {
    let total = prefix.chars().count();
    let ws_len = prefix.chars().take_while(|ch| is_ws(*ch)).count();
    if total > MAX_PREFIX_LEN {
        if let Some(fence) = parse_fence_run_all(prefix) {
            return PrefixAction::Fence {
                fence,
                counting: true,
            };
        }
        return PrefixAction::Prose;
    }
    let rest: String = prefix.chars().skip(ws_len).collect();
    if rest.is_empty() {
        return if ws_len > MAX_LEADING_WS {
            PrefixAction::Prose
        } else {
            PrefixAction::Pending
        };
    }
    if ws_len > MAX_LEADING_WS {
        return PrefixAction::Prose;
    }
    let first = rest.chars().next().unwrap_or('\0');
    if first == '`' || first == '~' {
        let run = rest.chars().take_while(|ch| *ch == first).count();
        let rest_len = rest.chars().count();
        if run == rest_len {
            return PrefixAction::Pending;
        }
        if run >= 3 {
            return PrefixAction::Fence {
                fence: Fence {
                    ch: first,
                    len: run,
                },
                counting: false,
            };
        }
        return PrefixAction::Prose;
    }
    if first == '>' {
        if ws_len <= 3 && rest == ">" {
            return PrefixAction::Quote;
        }
        return PrefixAction::Prose;
    }
    if first == '#' {
        if ws_len > 3 {
            return PrefixAction::Prose;
        }
        let hashes = rest.chars().take_while(|ch| *ch == '#').count();
        if hashes > 6 {
            return PrefixAction::Prose;
        }
        if hashes == rest.chars().count() {
            return PrefixAction::Pending;
        }
        let after = rest.chars().nth(hashes).unwrap_or('\0');
        if is_ws(after) {
            return PrefixAction::Heading;
        }
        return PrefixAction::Prose;
    }
    if first == '+' {
        if rest == "+" {
            return PrefixAction::Pending;
        }
        if let Some((leading, marker, rest_content)) = parse_ul(prefix) {
            return PrefixAction::List {
                leading,
                marker,
                rest: rest_content,
                ordered: false,
            };
        }
        return PrefixAction::Prose;
    }
    if first == '-' || first == '*' || first == '_' {
        let chars: Vec<char> = rest.chars().collect();
        if first == '_' {
            if chars.iter().all(|ch| *ch == '_' || is_ws(*ch)) {
                return PrefixAction::Pending;
            }
            return PrefixAction::Prose;
        }
        if chars.iter().all(|ch| *ch == first || is_ws(*ch)) {
            return PrefixAction::Pending;
        }
        if let Some((leading, marker, rest_content)) = parse_ul(prefix) {
            return PrefixAction::List {
                leading,
                marker,
                rest: rest_content,
                ordered: false,
            };
        }
        return PrefixAction::Prose;
    }
    if first.is_ascii_digit() {
        let digits = rest.chars().take_while(|ch| ch.is_ascii_digit()).count();
        let rest_chars: Vec<char> = rest.chars().collect();
        if digits == rest_chars.len() {
            return if digits > 12 {
                PrefixAction::Prose
            } else {
                PrefixAction::Pending
            };
        }
        if digits > 12 {
            return PrefixAction::Prose;
        }
        if matches!(rest_chars[digits], '.' | ')') {
            let after_marker = digits + 1;
            if after_marker == rest_chars.len() {
                return PrefixAction::Pending;
            }
            if is_ws(rest_chars[after_marker]) {
                if let Some((leading, marker, rest_content)) = parse_ol(prefix) {
                    return PrefixAction::List {
                        leading,
                        marker,
                        rest: rest_content,
                        ordered: true,
                    };
                }
            }
            return PrefixAction::Prose;
        }
        return PrefixAction::Prose;
    }
    PrefixAction::Prose
}

/// Incremental streaming Markdown renderer.
///
/// `color` enables the trusted monochrome palette from [`crate::theme`]; with `color = false`
/// (or `NO_COLOR`) the returned strings contain zero ANSI bytes.
#[derive(Clone, Debug)]
pub struct MarkdownStream {
    color: bool,
    cols: usize,
    filter: ControlFilter,
    carry_cr: bool,
    mode: CodeMode,
    fence: Option<Fence>,
    state: NormalState,
    prefix: String,
    inline: InlineEngine,
    code_buf: String,
    line_active: bool,
}

impl MarkdownStream {
    /// Create a stream rendering with optional trusted SGR color and rule width `cols`.
    pub fn new(color: bool, cols: usize) -> Self {
        Self {
            color,
            cols: cols.max(3),
            filter: ControlFilter::new(),
            carry_cr: false,
            mode: CodeMode::Normal,
            fence: None,
            state: NormalState::LineStart,
            prefix: String::new(),
            inline: InlineEngine::new(),
            code_buf: String::new(),
            line_active: false,
        }
    }

    /// Convenience constructor with the default 80-column divider width.
    #[allow(dead_code)]
    pub fn with_color(color: bool) -> Self {
        Self::new(color, 80)
    }

    /// Update the rule width after a terminal resize; narrow widths clamp to at least 3 columns.
    pub fn set_cols(&mut self, cols: usize) {
        self.cols = cols.max(3);
    }

    fn emit_code_line(&self, line: &str, out: &mut String) {
        out.push_str("  ");
        out.push_str(&theme::dim("│", self.color));
        out.push(' ');
        out.push_str(&theme::bright(line, self.color));
        out.push('\n');
    }

    fn resolve_as_prose(&mut self, out: &mut String) {
        let prefix = std::mem::take(&mut self.prefix);
        self.state = NormalState::Inline { skip_ws: false };
        self.line_active = true;
        for ch in prefix.chars() {
            self.inline.feed(ch, out, self.color);
        }
    }

    fn resolve_list(
        &mut self,
        leading: String,
        marker: String,
        rest: String,
        ordered: bool,
        out: &mut String,
    ) {
        self.prefix.clear();
        out.push_str(&leading);
        let glyph = if ordered { marker } else { "•".to_string() };
        out.push_str(&theme::accent(&glyph, self.color));
        out.push(' ');
        self.state = NormalState::Inline {
            skip_ws: rest.is_empty(),
        };
        self.line_active = true;
        for ch in rest.chars() {
            self.inline.feed(ch, out, self.color);
        }
    }

    fn resolve_pending_line(&mut self, prefix: &str, out: &mut String) {
        if prefix.is_empty() || prefix.chars().all(is_ws) {
            out.push('\n');
            return;
        }
        if let Some(fence) = parse_fence_run_all(prefix) {
            self.fence = Some(fence);
            self.mode = CodeMode::InCode;
            self.code_buf.clear();
            return;
        }
        if let Some(_marker) = rule_marker(prefix) {
            let divider = "─".repeat(self.cols);
            out.push_str(&theme::divider(&divider, self.color));
            out.push('\n');
            return;
        }
        if let Some((leading, marker, rest)) = parse_ul(prefix) {
            self.resolve_list(leading, marker, rest, false, out);
            self.inline.finish_line(out);
            out.push('\n');
            self.inline.reset();
            return;
        }
        if let Some((leading, marker, rest)) = parse_ol(prefix) {
            self.resolve_list(leading, marker, rest, true, out);
            self.inline.finish_line(out);
            out.push('\n');
            self.inline.reset();
            return;
        }
        self.state = NormalState::Inline { skip_ws: false };
        for ch in prefix.chars() {
            self.inline.feed(ch, out, self.color);
        }
        self.inline.finish_line(out);
        out.push('\n');
        self.inline.reset();
    }

    fn handle_line_start_char(&mut self, ch: char, out: &mut String) {
        if ch == '\n' {
            let prefix = std::mem::take(&mut self.prefix);
            self.resolve_pending_line(&prefix, out);
            self.state = NormalState::LineStart;
            self.inline.reset();
            self.line_active = false;
            return;
        }
        self.prefix.push(ch);
        match classify_prefix(&self.prefix) {
            PrefixAction::Pending => {}
            PrefixAction::Prose => self.resolve_as_prose(out),
            PrefixAction::Fence { fence, counting } => {
                self.prefix.clear();
                self.fence = Some(fence);
                self.mode = CodeMode::OpeningFence { counting };
                self.line_active = false;
            }
            PrefixAction::Heading => {
                self.prefix.clear();
                self.state = NormalState::Heading { skip_ws: true };
                self.line_active = true;
            }
            PrefixAction::Quote => {
                self.prefix.clear();
                out.push_str(&theme::dim("│", self.color));
                out.push(' ');
                self.state = NormalState::Quote { skip_one_ws: true };
                self.line_active = true;
            }
            PrefixAction::List {
                leading,
                marker,
                rest,
                ordered,
            } => self.resolve_list(leading, marker, rest, ordered, out),
        }
    }

    fn feed_char(&mut self, ch: char, out: &mut String) {
        match self.mode {
            CodeMode::OpeningFence { counting } => {
                if ch == '\n' {
                    self.mode = CodeMode::InCode;
                    self.code_buf.clear();
                } else if counting {
                    let mut done = false;
                    if let Some(fence) = self.fence.as_mut() {
                        if ch == fence.ch {
                            fence.len += 1;
                        } else {
                            done = true;
                        }
                    }
                    let next = if done { false } else { counting };
                    self.mode = CodeMode::OpeningFence { counting: next };
                }
            }
            CodeMode::InCode => {
                if ch == '\n' {
                    let line = std::mem::take(&mut self.code_buf);
                    if let Some(fence) = self.fence {
                        if closes_fence(&line, fence) {
                            self.fence = None;
                            self.mode = CodeMode::Normal;
                            self.state = NormalState::LineStart;
                            self.prefix.clear();
                            self.line_active = false;
                        } else {
                            self.emit_code_line(&line, out);
                        }
                    }
                } else {
                    self.code_buf.push(ch);
                }
            }
            CodeMode::Normal => match self.state.clone() {
                NormalState::LineStart => self.handle_line_start_char(ch, out),
                NormalState::Heading { skip_ws } => {
                    if ch == '\n' {
                        out.push('\n');
                        self.state = NormalState::LineStart;
                        self.line_active = false;
                    } else if skip_ws && is_ws(ch) {
                        // Heading marker run consumed all leading whitespace.
                    } else {
                        self.state = NormalState::Heading { skip_ws: false };
                        let text = ch.to_string();
                        out.push_str(&theme::bold(&theme::bright(&text, self.color), self.color));
                        self.line_active = true;
                    }
                }
                NormalState::Quote { skip_one_ws } => {
                    if ch == '\n' {
                        self.inline.finish_line(out);
                        out.push('\n');
                        self.state = NormalState::LineStart;
                        self.line_active = false;
                    } else if skip_one_ws && is_ws(ch) {
                        self.state = NormalState::Quote { skip_one_ws: false };
                        self.line_active = true;
                    } else {
                        self.state = NormalState::Quote { skip_one_ws: false };
                        self.line_active = true;
                        self.inline.feed(ch, out, self.color);
                    }
                }
                NormalState::Inline { skip_ws } => {
                    if ch == '\n' {
                        self.inline.finish_line(out);
                        out.push('\n');
                        self.state = NormalState::LineStart;
                        self.line_active = false;
                    } else {
                        self.line_active = true;
                        if skip_ws {
                            if is_ws(ch) {
                                return;
                            }
                            self.state = NormalState::Inline { skip_ws: false };
                        }
                        self.inline.feed(ch, out, self.color);
                    }
                }
            },
        }
    }

    /// Push a model delta and return the sanitized, rendered output that is safe to print now.
    pub fn push(&mut self, delta: &str) -> String {
        if delta.is_empty() {
            return String::new();
        }
        let mut out = String::new();
        for ch in delta.chars() {
            if self.carry_cr {
                self.carry_cr = false;
                if ch == '\n' {
                    if let Some(clean) = self.filter.feed('\n') {
                        self.feed_char(clean, &mut out);
                    }
                    continue;
                }
                if let Some(clean) = self.filter.feed('\r') {
                    self.feed_char(clean, &mut out);
                }
            }
            if ch == '\r' {
                self.carry_cr = true;
                continue;
            }
            if let Some(clean) = self.filter.feed(ch) {
                self.feed_char(clean, &mut out);
            }
        }
        out
    }

    /// Emit any remaining held text cleanly, reset fence state exactly once, and clear state so a
    /// second flush is a no-op and later pushes start on a fresh line.
    pub fn flush(&mut self) -> String {
        let mut out = String::new();
        if self.carry_cr {
            self.carry_cr = false;
            if let Some(clean) = self.filter.feed('\r') {
                self.feed_char(clean, &mut out);
            }
        }
        self.filter.reset();
        match self.mode {
            CodeMode::OpeningFence { .. } => {}
            CodeMode::InCode => {
                let line = std::mem::take(&mut self.code_buf);
                if !line.is_empty()
                    && let Some(fence) = self.fence
                    && !closes_fence(&line, fence)
                {
                    self.emit_code_line(&line, &mut out);
                }
            }
            CodeMode::Normal => match self.state.clone() {
                NormalState::LineStart => {
                    let prefix = std::mem::take(&mut self.prefix);
                    if !prefix.is_empty() {
                        self.resolve_pending_line(&prefix, &mut out);
                    } else if self.line_active {
                        out.push('\n');
                    }
                }
                NormalState::Heading { .. }
                | NormalState::Quote { .. }
                | NormalState::Inline { .. } => {
                    self.inline.finish_line(&mut out);
                    out.push('\n');
                }
            },
        }
        self.mode = CodeMode::Normal;
        self.fence = None;
        self.state = NormalState::LineStart;
        self.prefix.clear();
        self.inline.reset();
        self.code_buf.clear();
        self.line_active = false;
        self.carry_cr = false;
        self.filter.reset();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn render(color: bool, input: &str) -> String {
        let mut stream = MarkdownStream::new(color, 12);
        let mut out = stream.push(input);
        out.push_str(&stream.flush());
        out
    }

    #[test]
    fn long_no_newline_prose_streams_early_without_duplication() {
        let prose: String = (0..256)
            .map(|index| format!("segment-{index:03}-no-linebreak"))
            .collect::<Vec<_>>()
            .join(" ");
        assert!(prose.len() > 4096);
        let mut stream = MarkdownStream::new(false, 80);
        let mut all = String::new();
        let mut seen_early = false;
        let mut emitted_before_flush = String::new();
        for chunk in prose.as_bytes().chunks(97) {
            // Chunks are ASCII here, so this keeps valid UTF-8 boundaries.
            let delta = std::str::from_utf8(chunk).unwrap();
            let out = stream.push(delta);
            if !out.is_empty() && !out.contains('\n') {
                seen_early = true;
            }
            emitted_before_flush.push_str(&out);
            all.push_str(&out);
        }
        assert!(
            seen_early,
            "stable prose must emit visible text before newline or flush"
        );
        assert!(!emitted_before_flush.is_empty());
        assert_eq!(emitted_before_flush, prose);
        all.push_str(&stream.flush());
        assert_eq!(all, format!("{prose}\n"));
        assert!(stream.flush().is_empty(), "second flush must be empty");
        assert_eq!(all.matches("segment-000-no-linebreak").count(), 1);
        assert_eq!(all.matches("segment-255-no-linebreak").count(), 1);
    }

    #[test]
    fn long_prose_visibly_streams_in_small_chunks_before_flush() {
        let text = "a".repeat(5000);
        let mut stream = MarkdownStream::new(true, 80);
        let first = stream.push(&text[..64]);
        assert_eq!(first, "a".repeat(64));
        let mut rest = String::new();
        for chunk in text.as_bytes()[64..].chunks(128) {
            rest.push_str(&stream.push(std::str::from_utf8(chunk).unwrap()));
        }
        assert_eq!(rest, "a".repeat(5000 - 64));
        assert_eq!(stream.flush(), "\n");
        assert!(!first.contains('\x1b'));
    }

    #[test]
    fn split_utf8_and_emoji_chunks_roundtrip() {
        let text = "UTF-8 boundary check: Xin chào tiếng Việt 日本語 🚀🤖🧪 café — done";
        let mut stream = MarkdownStream::new(false, 80);
        let mut out = String::new();
        let mut boundaries: Vec<usize> = text
            .char_indices()
            .map(|(index, _)| index)
            .filter(|index| *index > 0)
            .collect();
        boundaries.truncate(20);
        let mut start = 0usize;
        for end in boundaries
            .into_iter()
            .skip(1)
            .chain(std::iter::once(text.len()))
        {
            if end <= start {
                continue;
            }
            out.push_str(&stream.push(&text[start..end]));
            start = end;
        }
        out.push_str(&stream.flush());
        assert_eq!(out, format!("{text}\n"));
    }

    #[test]
    fn crlf_split_across_deltas_stays_one_break_and_lone_cr_is_visible() {
        let mut stream = MarkdownStream::new(false, 80);
        let mut out = String::new();
        out.push_str(&stream.push("one\r"));
        assert_eq!(out, "one");
        out.push_str(&stream.push("\ntwo\r\nthree\r"));
        out.push_str(&stream.push("\n"));
        out.push_str(&stream.flush());
        assert_eq!(out, "one\ntwo\nthree\n");

        let mut lone = MarkdownStream::new(false, 80);
        let mut out = lone.push("abc\r");
        out.push_str(&lone.flush());
        assert_eq!(out, "abc␍\n");
    }

    #[test]
    fn fenced_code_blocks_backtick_and_tilde_render_with_rail() {
        let input = "before\n```ts\nlet x = 1;\n  indented\n```\n~~~\nraw ~ tick`\n~~~\nafter\n";
        let out = render(false, input);
        assert_eq!(
            out,
            "before\n  │ let x = 1;\n  │   indented\n  │ raw ~ tick`\nafter\n"
        );
    }

    #[test]
    fn code_fence_closing_fence_finalizes_on_newline() {
        let mut stream = MarkdownStream::new(false, 80);
        let out = stream.push("```\nline one\n");
        assert_eq!(out, "  │ line one\n");
        // Partial closing fence is buffered as code until newline disambiguates it.
        let partial = stream.push("``");
        assert_eq!(partial, "");
        let close = stream.push("`\nnext");
        assert_eq!(close, "next");
        let rest = stream.flush();
        assert_eq!(rest, "\n");
    }

    #[test]
    fn unclosed_fence_on_flush_emits_once_and_resets_state() {
        let mut stream = MarkdownStream::new(false, 80);
        let out1 = stream.push("```\ncode line");
        assert_eq!(out1, "");
        let out2 = stream.flush();
        assert_eq!(out2, "  │ code line\n");
        assert_eq!(stream.flush(), "");
        assert_eq!(stream.push("plain after"), "plain after");
        assert_eq!(stream.flush(), "\n");
    }

    #[test]
    fn headings_quotes_lists_and_rules_render_cleanly() {
        let input = "# Title\n\n## Subtitle\n\n> quoted text\n>\n- item one\n  - nested\n1. first\n2) second\n---\n***\n___\n";
        let out = render(false, input);
        assert_eq!(
            out,
            "Title\n\nSubtitle\n\n│ quoted text\n│ \n• item one\n  • nested\n1. first\n2) second\n────────────\n────────────\n────────────\n"
        );
    }

    #[test]
    fn heading_and_list_prefixes_stream_after_disambiguation() {
        let mut stream = MarkdownStream::new(false, 80);
        assert_eq!(stream.push("#"), "");
        assert_eq!(stream.push(" Hi"), "Hi");
        assert_eq!(stream.push(" there\n-"), " there\n");
        assert_eq!(stream.push(" item\n"), "• item\n");
        let mut stream = MarkdownStream::new(false, 80);
        assert_eq!(stream.push("- x"), "• x");
        assert_eq!(stream.flush(), "\n");
        let mut stream = MarkdownStream::new(false, 80);
        assert_eq!(stream.push("plain"), "plain", "ordinary prose is immediate");
    }

    #[test]
    fn inline_code_bold_italic_and_unmatched_delimiters() {
        let out = render(false, "a `code` b **bold** c *italic* d\n");
        assert_eq!(out, "a code b bold c italic d\n");
        let out = render(
            false,
            "unclosed `tick **bold *italic and plain\nnext **ok** `done`\n",
        );
        assert_eq!(
            out,
            "unclosed `tick **bold *italic and plain\nnext ok done\n"
        );
        let mut stream = MarkdownStream::new(false, 80);
        assert_eq!(stream.push("a `unclosed tail without newline"), "a ");
        assert_eq!(stream.flush(), "`unclosed tail without newline\n");
    }

    #[test]
    fn inline_styles_are_trusted_sgr_and_split_across_deltas() {
        let mut stream = MarkdownStream::new(true, 80);
        let mut out = String::new();
        out.push_str(&stream.push("**bo"));
        assert_eq!(out, "");
        out.push_str(&stream.push("ld** and `co"));
        out.push_str(&stream.push("de` and *it"));
        out.push_str(&stream.push("alic*\n"));
        out.push_str(&stream.flush());
        if theme::no_color(true) {
            assert_eq!(out, "bold and code and italic\n");
            assert!(!out.contains('\x1b'));
        } else {
            assert!(out.contains("\x1b[1mbold\x1b[0m"), "{out:?}");
            assert!(out.contains("\x1b[97mcode\x1b[0m"), "{out:?}");
            assert!(out.contains("\x1b[3mitalic\x1b[0m"), "{out:?}");
            assert!(out.ends_with("\n"));
            assert_eq!(
                out.matches('\x1b').count(),
                out.matches("\x1b[0m").count() * 2,
                "every style opener has its own reset"
            );
        }
    }

    #[test]
    fn control_sequences_from_model_text_are_stripped_before_trusted_sgr() {
        let mut stream = MarkdownStream::new(false, 80);
        let mut out = String::new();
        out.push_str(&stream.push("safe \x1b[31mred\x1b[0m "));
        out.push_str(&stream.push("\x1b]0;title"));
        assert!(!out.contains("title"), "OSC payload held until terminator");
        out.push_str(&stream.push("\x07 \x07\x00\x7f\u{9b}31mZ"));
        out.push_str(&stream.push("\n"));
        out.push_str(&stream.flush());
        assert_eq!(out, "safe red  Z\n");
        assert!(!out.contains('\x1b'));
        assert!(!out.contains('\x07'));
        assert!(!out.contains('\u{7f}'));
        assert!(!out.contains('\u{9b}'));

        let split = render(false, "a\x1b[3");
        assert_eq!(split, "a\n");
        let mut stream = MarkdownStream::new(false, 80);
        let mut out = stream.push("a\x1b[3");
        out.push_str(&stream.push("1mb"));
        out.push_str(&stream.flush());
        assert_eq!(out, "ab\n");

        let mut stream = MarkdownStream::new(true, 80);
        let out = stream.push("\x1b[31m**bold**\x1b[0m\n");
        assert!(
            !out.contains("\x1b[31m"),
            "model SGR must never pass through"
        );
        if theme::no_color(true) {
            assert_eq!(out, "bold\n");
            assert!(!out.contains('\x1b'));
        } else {
            assert!(out.contains("\x1b[1mbold\x1b[0m"), "{out:?}");
            assert!(out.contains('\x1b'));
        }
    }

    #[test]
    fn color_false_never_emits_ansi_for_any_construct() {
        let input = "# H\n\n> q\n- l\n1. o\n---\n`c` **b** *i*\n```\ncode\n```\n";
        let out = render(false, input);
        assert!(!out.contains('\x1b'), "{out:?}");
        let out = render(true, input);
        if !theme::no_color(true) {
            assert!(out.contains('\x1b'));
        }
    }

    #[test]
    fn flush_handles_pending_prefix_and_empty_lines_once() {
        let mut stream = MarkdownStream::new(false, 80);
        assert_eq!(stream.push(""), "");
        assert_eq!(stream.flush(), "");
        assert_eq!(stream.flush(), "");

        let mut stream = MarkdownStream::new(false, 80);
        assert_eq!(stream.push("#"), "");
        assert_eq!(stream.flush(), "#\n");
        assert_eq!(stream.flush(), "");

        let mut stream = MarkdownStream::new(false, 80);
        assert_eq!(stream.push("-"), "");
        assert_eq!(stream.flush(), "-\n");

        let mut stream = MarkdownStream::new(false, 80);
        assert_eq!(stream.push("   "), "");
        assert_eq!(stream.flush(), "\n");

        let mut stream = MarkdownStream::new(false, 80);
        assert_eq!(stream.push("\n\n"), "\n\n");
        assert_eq!(stream.flush(), "");
    }

    #[test]
    fn set_cols_updates_rule_width_and_clamps_narrow_widths() {
        let mut stream = MarkdownStream::new(false, 80);
        stream.set_cols(10);
        assert_eq!(stream.push("---\n"), "──────────\n");
        stream.set_cols(1);
        assert_eq!(stream.push("---\n"), "───\n");
        stream.set_cols(0);
        assert_eq!(stream.push("---\n"), "───\n");
    }

    #[test]
    fn control_filter_strips_two_byte_esc_sequences_including_split_deltas() {
        assert_eq!(render(false, "a\x1b7b"), "ab\n");
        assert_eq!(render(false, "a\x1b8b"), "ab\n");
        assert_eq!(render(false, "a\x1bcb"), "ab\n");
        assert_eq!(render(false, "a\x1b=b\x1b>c\x1bDd\x1bMe\x1bEf"), "abcdef\n");
        let mut stream = MarkdownStream::new(false, 80);
        let mut out = stream.push("a\x1b");
        assert_eq!(out, "a");
        out.push_str(&stream.push("7b\x1b"));
        assert_eq!(out, "ab");
        out.push_str(&stream.push("8c"));
        out.push_str(&stream.flush());
        assert_eq!(out, "abc\n");
    }

    #[test]
    fn block_opener_candidates_disambiguate_to_plain_prose() {
        assert_eq!(render(false, "#not-heading\n"), "#not-heading\n");
        assert_eq!(render(false, "-not-list\n"), "-not-list\n");
        assert_eq!(render(false, "*italic*\n"), "italic\n");
        assert_eq!(render(false, "--prose\n"), "--prose\n");
        assert_eq!(render(false, "1.no-space\n"), "1.no-space\n");
        assert_eq!(render(false, "```\ncode\n"), "  │ code\n");
        assert_eq!(render(false, "~~~\ncode\n"), "  │ code\n");
        assert_eq!(render(false, "``not-fence``\n"), "not-fence\n");
    }
}
