//! Bounded SSE line decoder and event accumulator.

pub const MAX_SSE_LINE_BYTES: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SseError {
    #[error("SSE line exceeds maximum size ({MAX_SSE_LINE_BYTES} bytes)")]
    LineTooLong,
    #[error("invalid UTF-8 in SSE stream")]
    InvalidUtf8,
}

/// Splits an arbitrary byte stream into complete lines, bounded so a hostile stream cannot grow
/// memory without bound. A line is only decoded once its terminating `\n` (or final EOF flush) arrives,
/// so multi-byte UTF-8 split across network chunks is decoded correctly.
pub struct SseLineDecoder {
    buffer: Vec<u8>,
    max_line_bytes: usize,
}

impl Default for SseLineDecoder {
    fn default() -> Self {
        Self::new(MAX_SSE_LINE_BYTES)
    }
}

impl SseLineDecoder {
    pub fn new(max_line_bytes: usize) -> Self {
        Self {
            buffer: Vec::new(),
            max_line_bytes: max_line_bytes.max(1),
        }
    }

    /// Feed bytes and return every complete line produced (without its `\n` / `\r\n`).
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<String>, SseError> {
        self.buffer.extend_from_slice(chunk);
        let mut lines = Vec::new();
        loop {
            let Some(newline) = self.buffer.iter().position(|&b| b == b'\n') else {
                if self.buffer.len() > self.max_line_bytes {
                    return Err(SseError::LineTooLong);
                }
                break;
            };
            if newline > self.max_line_bytes {
                return Err(SseError::LineTooLong);
            }
            let mut raw: Vec<u8> = self.buffer.drain(..=newline).collect();
            raw.pop(); // '\n'
            if raw.last() == Some(&b'\r') {
                raw.pop();
            }
            let line = String::from_utf8(raw).map_err(|_| SseError::InvalidUtf8)?;
            lines.push(line);
        }
        Ok(lines)
    }

    /// Flush a trailing line that ended at EOF without a newline. Returns `None` when empty.
    /// The caller treats this line leniently (a cut-off last line is dropped if unusable).
    pub fn finish(&mut self) -> Result<Option<String>, SseError> {
        if self.buffer.is_empty() {
            return Ok(None);
        }
        if self.buffer.len() > self.max_line_bytes {
            return Err(SseError::LineTooLong);
        }
        let mut raw = std::mem::take(&mut self.buffer);
        if raw.last() == Some(&b'\r') {
            raw.pop();
        }
        let line = String::from_utf8(raw).map_err(|_| SseError::InvalidUtf8)?;
        Ok(Some(line))
    }
}

/// Accumulates `data:` lines into SSE events. Unknown fields and comments are ignored.
pub struct SseEventAccumulator {
    data: String,
    event: Option<String>,
    last_event: Option<String>,
    max_event_bytes: usize,
}

impl Default for SseEventAccumulator {
    fn default() -> Self {
        Self::new(MAX_SSE_LINE_BYTES)
    }
}

impl SseEventAccumulator {
    pub fn new(max_event_bytes: usize) -> Self {
        Self {
            data: String::new(),
            event: None,
            last_event: None,
            max_event_bytes: max_event_bytes.max(1),
        }
    }

    /// Push one line. Returns the complete event data when a blank line terminates an event.
    pub fn push_line(&mut self, line: &str) -> Result<Option<String>, SseError> {
        if line.is_empty() {
            return Ok(self.take_event());
        }
        if line.starts_with(':') {
            return Ok(None);
        }
        let (field, value) = match line.find(':') {
            Some(pos) => {
                let field = &line[..pos];
                let mut value = &line[pos + 1..];
                if let Some(stripped) = value.strip_prefix(' ') {
                    value = stripped;
                }
                (field, value)
            }
            None => (line, ""),
        };
        if field == "event" {
            self.event = Some(value.trim().to_string());
        } else if field == "data" {
            if !self.data.is_empty() {
                self.data.push('\n');
            }
            self.data.push_str(value);
            if self.data.len() > self.max_event_bytes {
                return Err(SseError::LineTooLong);
            }
        }
        Ok(None)
    }

    /// The event name (`event:`) that was pending when the last data event was dispatched.
    pub fn last_event(&self) -> Option<&str> {
        self.last_event.as_deref()
    }

    /// Flush any pending data at EOF (lenient: the caller may drop an unparseable trailing event).
    pub fn finish(&mut self) -> Option<String> {
        self.take_event()
    }

    fn take_event(&mut self) -> Option<String> {
        if self.data.is_empty() {
            self.event = None;
            self.last_event = None;
            None
        } else {
            self.last_event = self.event.take();
            Some(std::mem::take(&mut self.data))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoder_handles_crlf_and_split_chunks() {
        let mut dec = SseLineDecoder::default();
        assert_eq!(
            dec.push(b"data: {\"a\":1}\r\n\r\n").unwrap(),
            vec!["data: {\"a\":1}", ""]
        );
        let mut lines = dec.push(b"data: par").unwrap();
        lines.extend(dec.push(b"tial\n").unwrap());
        assert_eq!(lines, vec!["data: partial"]);
        assert_eq!(dec.finish().unwrap(), None);
    }

    #[test]
    fn decoder_handles_utf8_split_across_chunks() {
        let mut dec = SseLineDecoder::new(1024);
        let bytes = "data: 🚀 emoji\n".as_bytes();
        let split = bytes.iter().position(|&b| b >= 0xf0).unwrap() + 2;
        assert!(dec.push(&bytes[..split]).unwrap().is_empty());
        let lines = dec.push(&bytes[split..]).unwrap();
        assert_eq!(lines, vec!["data: 🚀 emoji"]);
    }

    #[test]
    fn decoder_rejects_oversized_line_without_newline() {
        let mut dec = SseLineDecoder::new(16);
        assert_eq!(dec.push(b"short\n"), Ok(vec!["short".to_string()]));
        assert_eq!(
            dec.push(b"01234567890123456789"),
            Err(SseError::LineTooLong)
        );
    }

    #[test]
    fn decoder_rejects_invalid_utf8() {
        let mut dec = SseLineDecoder::new(64);
        assert_eq!(dec.push(b"data: \xff\n"), Err(SseError::InvalidUtf8));
    }

    #[test]
    fn event_accumulator_combines_data_lines_and_ignores_other_fields() {
        let mut acc = SseEventAccumulator::default();
        assert_eq!(acc.push_line("event: message").unwrap(), None);
        assert_eq!(acc.push_line(": comment").unwrap(), None);
        assert_eq!(acc.push_line("data: first").unwrap(), None);
        assert_eq!(acc.push_line("data: second").unwrap(), None);
        assert_eq!(
            acc.push_line("").unwrap(),
            Some("first\nsecond".to_string())
        );
        assert_eq!(acc.push_line("").unwrap(), None);
    }

    #[test]
    fn event_accumulator_bounds_event_size() {
        let mut acc = SseEventAccumulator::new(10);
        assert_eq!(acc.push_line("data: 123456").unwrap(), None);
        assert_eq!(acc.push_line("data: 789012"), Err(SseError::LineTooLong));
    }
}
