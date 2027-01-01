//! Bounded, Unicode-safe output clipping shared by the agent and runtime tools.

/// Maximum characters kept in a tool result (same budget as the TypeScript runtime).
pub const MAX_RESULT: usize = 30_000;

const MARKER_ROOM: usize = 40;

fn char_len(s: &str) -> usize {
    s.chars().count()
}

fn byte_at_char(s: &str, char_index: usize) -> usize {
    s.char_indices()
        .nth(char_index)
        .map(|(idx, _)| idx)
        .unwrap_or(s.len())
}

/// Cut `s` to at most `max` characters without splitting a UTF-8 scalar value.
/// Returns the byte index of the cut.
pub fn cut_at(s: &str, max: usize) -> usize {
    byte_at_char(s, max)
}

/// Byte index where the tail of at most `max` characters starts.
pub fn tail_at(s: &str, max: usize) -> usize {
    let total = char_len(s);
    byte_at_char(s, total.saturating_sub(max))
}

fn clip_window(
    s: &str,
    room: usize,
    head_fraction_num: usize,
    head_fraction_den: usize,
) -> (usize, usize) {
    let total = char_len(s);
    if room >= total {
        return (s.len(), s.len());
    }
    let head_chars = room.saturating_mul(head_fraction_num) / head_fraction_den;
    let tail_chars = room.saturating_sub(head_chars);

    let head_limit = byte_at_char(s, head_chars);
    let tail_limit = byte_at_char(s, total.saturating_sub(tail_chars));

    let mut end = head_limit;
    if let Some(pos) = s[..head_limit].rfind('\n') {
        if char_len(&s[..pos]) >= head_chars / 2 {
            end = pos;
        }
    }
    let mut start = tail_limit;
    if start > 0 {
        if let Some(rel) = s[start..].find('\n') {
            let candidate = start + rel + 1;
            let removed = char_len(&s[start..candidate]);
            if candidate <= s.len() && removed <= tail_chars / 2 {
                start = candidate;
            }
        }
    }
    if start < end {
        start = end;
    }
    (end, start)
}

/// Clip long output keeping a head (~2/3) and a tail (~1/3), with an explicit marker in the middle.
/// The result is at most `max` characters, marker included.
pub fn clip(s: &str, max: usize) -> String {
    let total = char_len(s);
    if total <= max {
        return s.to_string();
    }
    if max < 2 * MARKER_ROOM {
        return s[..byte_at_char(s, max)].to_string();
    }
    let min_marker = format!("\n… [clipped {total} chars] …\n");
    let mut room = max.saturating_sub(min_marker.chars().count());
    for _ in 0..4 {
        let (end, start) = clip_window(s, room, 2, 3);
        let omitted = char_len(&s[end..start]);
        let marker = format!("\n… [clipped {omitted} chars] …\n");
        let used = char_len(&s[..end]) + marker.chars().count() + char_len(&s[start..]);
        if used <= max {
            return format!("{}{}{}", &s[..end], marker, &s[start..]);
        }
        room = room.saturating_sub(used - max);
        if room < 2 {
            break;
        }
    }
    // Last resort: hard cut to the budget (never exceed `max`).
    s[..byte_at_char(s, max)].to_string()
}

/// Tail-biased clip for command output: a smaller head (~1/4) and a larger tail (~3/4) so errors,
/// exit codes and timeout notices at the end stay visible. The status suffix is preserved verbatim
/// as long as it fits in `max`.
pub fn clip_with_tail_status(body: &str, max: usize, status_suffix: &str) -> String {
    let suffix = if status_suffix.is_empty() {
        String::new()
    } else {
        format!("\n{status_suffix}")
    };
    let body_chars = char_len(body);
    let suffix_chars = char_len(&suffix);
    if body_chars + suffix_chars <= max {
        return format!("{body}{suffix}");
    }
    if suffix_chars >= max {
        // Pathological case: keep only the (bounded) suffix.
        return suffix.chars().skip(suffix_chars - max).collect();
    }

    // Reserve room for the marker with a conservative digit bound first.
    let mut room = max
        .saturating_sub(suffix_chars)
        .saturating_sub(MARKER_ROOM + 32);
    if room < 16 {
        // No room for a marker: keep the status suffix plus a bounded tail.
        let tail_chars = max.saturating_sub(suffix_chars + 1);
        let start = tail_at(body, tail_chars);
        if start == 0 {
            return format!("{body}{suffix}");
        }
        return format!("…{}", &body[start..]) + &suffix;
    }
    for _ in 0..6 {
        let (end, start) = clip_window(body, room, 1, 4);
        let omitted = char_len(&body[end..start]);
        let marker = format!("\n… [output truncated: {omitted} chars omitted] …\n");
        let used = char_len(&body[..end]) + marker.chars().count() + char_len(&body[start..]);
        if used + suffix_chars <= max {
            return format!("{}{}{}{}", &body[..end], marker, &body[start..], suffix);
        }
        let over = used + suffix_chars - max;
        if room <= over {
            break;
        }
        room -= over;
    }
    // Fallback: bounded head + status suffix, never exceeding `max`.
    let head_chars = max.saturating_sub(suffix_chars + 1);
    let end = cut_at(body, head_chars);
    format!("{}…{}", &body[..end], suffix)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_text_is_unchanged() {
        assert_eq!(clip("hello", MAX_RESULT), "hello");
        assert_eq!(
            clip_with_tail_status("out", MAX_RESULT, "exit code: 2"),
            "out\nexit code: 2"
        );
    }

    #[test]
    fn clip_is_bounded_and_keeps_head_and_tail() {
        let text = format!("HEAD{}TAIL", "x".repeat(100));
        let out = clip(&text, 80);
        assert!(out.chars().count() <= 80, "len {}", out.chars().count());
        assert!(out.starts_with("HEAD"));
        assert!(out.ends_with("TAIL"));
        assert!(out.contains("clipped"));
    }

    #[test]
    fn clip_never_splits_multibyte_characters() {
        let text = "🚀".repeat(100);
        let out = clip(&text, 60);
        assert!(out.chars().count() <= 60);
        assert!(out.chars().all(|c| c == '🚀' || !c.is_control()));
    }

    #[test]
    fn tail_status_stays_visible_in_tail_biased_clip() {
        let body = (0..200)
            .map(|i| format!("line-{i:03}"))
            .collect::<Vec<_>>()
            .join("\n");
        let out = clip_with_tail_status(&body, 120, "exit code: 7");
        assert!(out.chars().count() <= 120, "len {}", out.chars().count());
        assert!(out.ends_with("exit code: 7"));
        assert!(out.starts_with("line-000"));
        assert!(out.contains("output truncated"));
    }

    #[test]
    fn full_width_max_without_marker_room_cuts_safely() {
        let out = clip("abcdefghij", 5);
        assert_eq!(out, "abcde");
    }
}
