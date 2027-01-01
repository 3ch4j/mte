//! Shared HTTP/SSE transport for the native provider protocols (`anthropic`, `responses`, `gemini`).
//!
//! Reuses the bounded SSE decoder, retry policy and credential redaction from the chat-completions
//! provider so every protocol has identical timeout, retry, drain, truncation and redaction behavior.

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use reqwest::header::{CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, RETRY_AFTER};
use reqwest::{Client, Response, Url};
use serde_json::{Map, Value};
use tokio_util::sync::CancellationToken;
use xlr_core::{FinishReason, Message, ModelReply, ProviderError, Role, StreamDelta, ToolCall};

use crate::chat_completions::{
    ERROR_BODY_LIMIT, JSON_BODY_LIMIT, ProviderConfig, SendFailure, classify_send_error,
    clip_chars, collapse_whitespace, collect_non_sse_raw, read_bounded_body, sleep_abortable,
};
use crate::redact::{Redactor, sanitize_terminal_controls, sanitize_urls_in_text};
use crate::retry::{is_retryable_status, parse_retry_after_ms, retry_delay_ms};
use crate::sse::{MAX_SSE_LINE_BYTES, SseEventAccumulator, SseLineDecoder};

/// Protocol-specific inbound SSE events. The transport owns framing, timeouts, retries and error
/// redaction; each adapter only interprets JSON payloads.
pub(crate) trait StreamParser {
    fn process_value(
        &mut self,
        event: Option<&str>,
        value: &Value,
        on_delta: &mut dyn FnMut(StreamDelta),
    ) -> Result<(), String>;
    fn is_ended(&self) -> bool;
    fn finish_reason(&self) -> Option<&FinishReason>;
    fn finish(&mut self) -> ModelReply;
}

pub(crate) fn parse_base_url(base_url: &str) -> Result<Url, String> {
    let url = Url::parse(base_url.trim())
        .map_err(|_| "invalid baseUrl: must be an http:// or https:// URL".to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("invalid baseUrl: must be an http:// or https:// URL".to_string());
    }
    if url.host_str().is_none() {
        return Err("invalid baseUrl: must be an http:// or https:// URL".to_string());
    }
    Ok(url)
}

fn put_header(list: &mut Vec<(String, String)>, name: &str, value: &str) {
    let lower = name.to_ascii_lowercase();
    list.retain(|(existing, _)| existing.to_ascii_lowercase() != lower);
    list.push((name.to_string(), value.to_string()));
}

/// Build merged request headers: protocol defaults -> profile headers -> auth header.
/// Profile headers replace defaults case-insensitively. `default_auth_header` is the protocol's
/// default auth header name when the profile does not override `auth_header`.
pub(crate) fn build_native_headers(
    config: &ProviderConfig,
    defaults: &[(&str, &str)],
    default_auth_header: &str,
) -> Result<HeaderMap, String> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    for (name, value) in defaults {
        put_header(&mut pairs, name, value);
    }
    for (name, value) in &config.headers {
        put_header(&mut pairs, name, value);
    }
    if !config.api_key.is_empty() {
        let header = config
            .auth_header
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or(default_auth_header);
        let scheme = match config.auth_scheme.as_deref() {
            Some(scheme) => scheme.to_string(),
            None => {
                if header.eq_ignore_ascii_case("authorization") {
                    "Bearer".to_string()
                } else {
                    String::new()
                }
            }
        };
        let value = if scheme.is_empty() {
            config.api_key.clone()
        } else {
            format!("{scheme} {}", config.api_key)
        };
        put_header(&mut pairs, header, &value);
    }
    let mut map = HeaderMap::new();
    for (name, value) in pairs {
        let header_name = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| "invalid HTTP header name in provider config".to_string())?;
        let header_value = HeaderValue::from_str(&value)
            .map_err(|_| format!("invalid HTTP header value for header \"{name}\""))?;
        map.insert(header_name, header_value);
    }
    Ok(map)
}

pub(crate) fn clean_server_text(redactor: &Redactor, raw: &str) -> String {
    // Redact the FULL raw text first, then sanitize URLs and strip terminal controls. Clipping
    // happens only after these steps so a secret straddling a clip boundary can never leak.
    let redacted = redactor.redact(raw);
    let urls_clean = sanitize_urls_in_text(&redacted);
    sanitize_terminal_controls(&urls_clean)
}

pub(crate) fn fail(redactor: &Redactor, message: impl Into<String>) -> ProviderError {
    ProviderError::Failed(redactor.sanitize(&message.into()))
}

fn fail_server(redactor: &Redactor, prefix: &str, raw: &str, max_chars: usize) -> ProviderError {
    let cleaned = collapse_whitespace(&clean_server_text(redactor, raw));
    fail(
        redactor,
        format!("{prefix}{}", clip_chars(&cleaned, max_chars)),
    )
}

fn idle_duration(config: &ProviderConfig) -> Option<Duration> {
    config
        .idle_timeout_ms
        .filter(|&ms| ms > 0)
        .map(Duration::from_millis)
}

fn effective_drain_ms(config: &ProviderConfig) -> u64 {
    let configured = config.post_finish_drain_ms.max(1);
    match config.idle_timeout_ms {
        Some(idle) if idle > 0 => configured.min(idle),
        _ => configured,
    }
}

#[allow(clippy::too_many_arguments)]
fn process_payload<P: StreamParser>(
    payload: &str,
    event: Option<&str>,
    parser: &mut P,
    saw_data: &mut bool,
    strict: bool,
    redactor: &Redactor,
    on_delta: &mut dyn FnMut(StreamDelta),
) -> Result<bool, ProviderError> {
    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return Ok(false);
    }
    *saw_data = true;
    if trimmed == "[DONE]" {
        return Ok(true);
    }
    let value: Value = match serde_json::from_str(trimmed) {
        Ok(value) => value,
        Err(err) => {
            if strict {
                return Err(fail_server(
                    redactor,
                    "",
                    &format!("invalid SSE JSON: {err}"),
                    2000,
                ));
            }
            return Ok(false);
        }
    };
    if !value.is_object() {
        if strict {
            return Err(fail_server(
                redactor,
                "",
                "malformed SSE chunk: expected a JSON object",
                2000,
            ));
        }
        return Ok(false);
    }
    if let Err(message) = parser.process_value(event, &value, on_delta) {
        return Err(fail_server(redactor, "", &message, 2000));
    }
    Ok(false)
}

#[allow(clippy::too_many_arguments)]
async fn read_stream_response<P: StreamParser>(
    config: &ProviderConfig,
    redactor: &Redactor,
    response: Response,
    cancel: &CancellationToken,
    expected_end: &str,
    parser: &mut P,
    on_delta: &mut dyn FnMut(StreamDelta),
) -> Result<(), ProviderError> {
    let idle = idle_duration(config);
    let content_type = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .map(|value| value.to_ascii_lowercase());
    if let Some(ct) = content_type {
        if ct.starts_with("application/json") || ct.contains("+json") {
            let bytes = read_bounded_body(response, JSON_BODY_LIMIT, idle, cancel).await?;
            let text = String::from_utf8_lossy(&bytes);
            let clean = clip_chars(
                &collapse_whitespace(&clean_server_text(redactor, &text)),
                500,
            );
            return Err(fail(
                redactor,
                format!("provider returned JSON instead of an SSE stream: {clean}"),
            ));
        }
        if !ct.is_empty() && !ct.contains("text/event-stream") {
            let bytes = read_bounded_body(response, ERROR_BODY_LIMIT, idle, cancel).await?;
            let text = String::from_utf8_lossy(&bytes);
            let clean = collapse_whitespace(&clean_server_text(redactor, &text));
            if clean.is_empty() {
                return Err(fail(redactor, "Stream closed with no data"));
            }
            return Err(fail(
                redactor,
                format!("Response is not an SSE stream: {}", clip_chars(&clean, 200)),
            ));
        }
    }

    let mut line_decoder = SseLineDecoder::new(MAX_SSE_LINE_BYTES);
    let mut event_acc = SseEventAccumulator::new(MAX_SSE_LINE_BYTES);
    let mut saw_data = false;
    let mut saw_done = false;
    let mut finish_deadline: Option<tokio::time::Instant> = None;
    let mut raw_non_sse = String::new();
    let mut stream = Box::pin(response.bytes_stream());

    'stream: loop {
        let next_item = if let Some(deadline) = finish_deadline {
            tokio::select! {
                _ = cancel.cancelled() => return Err(ProviderError::Cancelled),
                _ = tokio::time::sleep_until(deadline) => { break 'stream; }
                item = stream.next() => item,
            }
        } else if let Some(idle_duration) = idle {
            tokio::select! {
                _ = cancel.cancelled() => return Err(ProviderError::Cancelled),
                _ = tokio::time::sleep(idle_duration) => {
                    return Err(fail(redactor, format!(
                        "provider stream idle timeout after {}ms",
                        idle_duration.as_millis()
                    )));
                }
                item = stream.next() => item,
            }
        } else {
            tokio::select! {
                _ = cancel.cancelled() => return Err(ProviderError::Cancelled),
                item = stream.next() => item,
            }
        };

        match next_item {
            None => break 'stream,
            Some(Err(err)) => {
                if cancel.is_cancelled() {
                    return Err(ProviderError::Cancelled);
                }
                return Err(fail(
                    redactor,
                    format!("stream read error: {}", err.without_url()),
                ));
            }
            Some(Ok(bytes)) => {
                let lines = line_decoder
                    .push(&bytes)
                    .map_err(|err| fail(redactor, err.to_string()))?;
                for line in lines {
                    collect_non_sse_raw(&mut raw_non_sse, &line, saw_data);
                    let event = event_acc
                        .push_line(&line)
                        .map_err(|err| fail(redactor, err.to_string()))?;
                    let Some(payload) = event else { continue };
                    let event_name = event_acc.last_event().map(str::to_string);
                    let done = process_payload(
                        &payload,
                        event_name.as_deref(),
                        parser,
                        &mut saw_data,
                        true,
                        redactor,
                        on_delta,
                    )?;
                    if done {
                        saw_done = true;
                        break;
                    }
                }
                if saw_done {
                    break 'stream;
                }
                if (parser.is_ended() || parser.finish_reason().is_some())
                    && finish_deadline.is_none()
                {
                    let drain = Duration::from_millis(effective_drain_ms(config));
                    finish_deadline = Some(tokio::time::Instant::now() + drain);
                }
            }
        }
    }

    if !saw_done {
        // EOF / post-finish drain expiry: flush a complete trailing line or pending event leniently.
        match line_decoder.finish() {
            Ok(Some(line)) => {
                collect_non_sse_raw(&mut raw_non_sse, &line, saw_data);
                if let Ok(Some(payload)) = event_acc.push_line(&line) {
                    let event_name = event_acc.last_event().map(str::to_string);
                    if process_payload(
                        &payload,
                        event_name.as_deref(),
                        parser,
                        &mut saw_data,
                        false,
                        redactor,
                        on_delta,
                    )? {
                        saw_done = true;
                    }
                }
            }
            Ok(None) => {}
            Err(_) => {
                // A cut-off trailing line is dropped rather than failing a completed reply.
            }
        }
        if let Some(payload) = event_acc.finish() {
            let event_name = event_acc.last_event().map(str::to_string);
            if process_payload(
                &payload,
                event_name.as_deref(),
                parser,
                &mut saw_data,
                false,
                redactor,
                on_delta,
            )? {
                saw_done = true;
            }
        }
    }

    let ended = saw_done || parser.is_ended() || parser.finish_reason().is_some();
    if !ended {
        if saw_data {
            return Err(fail(
                redactor,
                format!("Stream ended before {expected_end} (cut off)"),
            ));
        }
        let clean = collapse_whitespace(&clean_server_text(redactor, &raw_non_sse));
        if !clean.is_empty() {
            return Err(fail(
                redactor,
                format!("Response is not an SSE stream: {}", clip_chars(&clean, 200)),
            ));
        }
        return Err(fail(redactor, "Stream closed with no data"));
    }
    Ok(())
}

/// Send one streaming POST with the shared retry/timeout/redaction contract, then parse SSE events
/// with `parser` and finalize its reply.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn send_and_read<P: StreamParser>(
    config: &ProviderConfig,
    client: &Client,
    redactor: &Redactor,
    url: Url,
    headers: HeaderMap,
    body: &Value,
    cancel: &CancellationToken,
    expected_end: &str,
    parser: &mut P,
    on_delta: &mut dyn FnMut(StreamDelta),
) -> Result<ModelReply, ProviderError> {
    let idle = idle_duration(config);
    let header_timeout = config
        .connect_timeout_ms
        .filter(|&ms| ms > 0)
        .map(Duration::from_millis);
    let max_retries = config.max_retries.min(16);
    let mut attempt: u32 = 0;

    loop {
        if cancel.is_cancelled() {
            return Err(ProviderError::Cancelled);
        }
        let send_future = client
            .post(url.clone())
            .headers(headers.clone())
            .json(body)
            .send();
        let attempt_result = tokio::select! {
            _ = cancel.cancelled() => return Err(ProviderError::Cancelled),
            result = async {
                match header_timeout {
                    Some(limit) => match tokio::time::timeout(limit, send_future).await {
                        Ok(Ok(response)) => Ok(response),
                        Ok(Err(err)) => classify_send_error(err),
                        Err(_) => Err(SendFailure::TimedOut(limit.as_millis())),
                    },
                    None => match send_future.await {
                        Ok(response) => Ok(response),
                        Err(err) => classify_send_error(err),
                    },
                }
            } => result,
        };

        let response = match attempt_result {
            Ok(response) => response,
            Err(SendFailure::TimedOut(ms)) => {
                // connectTimeoutMs is the user's maximum wait: never retried.
                let message = if ms == 0 {
                    "provider request timed out".to_string()
                } else {
                    format!("provider request timed out after {ms}ms")
                };
                return Err(fail(redactor, message));
            }
            Err(SendFailure::Http(message)) => {
                let message = format!("provider request failed: {message}");
                if attempt < max_retries {
                    let delay = retry_delay_ms(
                        attempt,
                        config.retry_base_delay_ms,
                        config.retry_max_delay_ms,
                        None,
                    );
                    if !sleep_abortable(delay, cancel).await {
                        return Err(ProviderError::Cancelled);
                    }
                    attempt += 1;
                    continue;
                }
                return Err(fail(redactor, message));
            }
        };

        let status = response.status();
        if status.is_success() {
            read_stream_response(
                config,
                redactor,
                response,
                cancel,
                expected_end,
                parser,
                on_delta,
            )
            .await?;
            return Ok(parser.finish());
        }

        let code = status.as_u16();
        let retry_after = response
            .headers()
            .get(RETRY_AFTER)
            .and_then(|value| value.to_str().ok())
            .and_then(parse_retry_after_ms);
        let body_bytes = read_bounded_body(response, ERROR_BODY_LIMIT, idle, cancel).await?;
        let body_text = String::from_utf8_lossy(&body_bytes);
        // Redact the FULL raw body before collapsing/clipping to 500 chars.
        let clean_body = clip_chars(
            &collapse_whitespace(&clean_server_text(redactor, &body_text)),
            500,
        );
        let message = if clean_body.is_empty() {
            format!("HTTP {code}")
        } else {
            format!("HTTP {code}: {clean_body}")
        };
        if is_retryable_status(code) && attempt < max_retries {
            let delay = retry_delay_ms(
                attempt,
                config.retry_base_delay_ms,
                config.retry_max_delay_ms,
                retry_after,
            );
            if !sleep_abortable(delay, cancel).await {
                return Err(ProviderError::Cancelled);
            }
            attempt += 1;
            continue;
        }
        return Err(fail(redactor, message));
    }
}

/// `native_reasoning.blocks` replayed ONLY when it belongs to `protocol`; foreign blocks are skipped.
pub(crate) fn replay_native_blocks<'a>(message: &'a Message, protocol: &str) -> &'a [Value] {
    let Some(native) = &message.native_reasoning else {
        return &[];
    };
    if native.get("protocol").and_then(Value::as_str) != Some(protocol) {
        return &[];
    }
    native
        .get("blocks")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

pub(crate) fn native_reasoning_value(protocol: &str, blocks: Vec<Value>) -> Option<Value> {
    if blocks.is_empty() {
        None
    } else {
        Some(serde_json::json!({
            "protocol": protocol,
            "blocks": blocks,
        }))
    }
}

/// Tool arguments replayed by native protocols require a plain JSON object; invalid/empty -> `{}`.
pub(crate) fn parse_tool_args(args: &str) -> Value {
    let trimmed = args.trim();
    if trimmed.is_empty() {
        return serde_json::json!({});
    }
    match serde_json::from_str::<Value>(trimmed) {
        Ok(value @ Value::Object(_)) => value,
        _ => serde_json::json!({}),
    }
}

fn synthetic_call_id() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let counter = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos() as u64)
        .unwrap_or(0);
    let mut z =
        counter.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ nanos.rotate_left(17) ^ 0xD1B5_4A32_D192_ED03;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^= z >> 31;
    let other = z.rotate_left(29) ^ counter.wrapping_mul(0x2545_F491_4F6C_DD1D);
    format!("call_{z:016x}{other:016x}")
}

pub(crate) fn finalize_tool_calls(mut calls: Vec<ToolCall>) -> Vec<ToolCall> {
    for call in &mut calls {
        if call.id.is_empty() {
            call.id = synthetic_call_id();
        }
    }
    calls
}

pub(crate) fn finite_u64(value: Option<&Value>) -> Option<u64> {
    match value? {
        Value::Number(number) => number.as_u64().or_else(|| {
            let float = number.as_f64()?;
            if float.is_finite() && float >= 0.0 && float.fract() == 0.0 && float <= u64::MAX as f64
            {
                Some(float as u64)
            } else {
                None
            }
        }),
        _ => None,
    }
}

/// Extract a human-readable provider error message from an error envelope.
pub(crate) fn error_message(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    if let Some(object) = value.as_object() {
        if let Some(message) = object.get("message").and_then(Value::as_str) {
            return message.to_string();
        }
    }
    serde_json::to_string(value).unwrap_or_else(|_| "<error>".to_string())
}

pub(crate) fn provider_error_text(value: &Value) -> String {
    format!("provider error: {}", error_message(value))
}

/// Shallow `extra_body` merge with owned keys protected and `null` deleting defaults.
pub(crate) fn apply_extra_body(
    body: &mut Map<String, Value>,
    extra: &Map<String, Value>,
    owned: &[&str],
) {
    for (key, value) in extra {
        if key.is_empty() || key == "__proto__" || owned.contains(&key.as_str()) {
            continue;
        }
        if value.is_null() {
            body.remove(key);
        } else {
            body.insert(key.clone(), value.clone());
        }
    }
}

pub(crate) fn build_reply_message(
    content: String,
    tool_calls: Vec<ToolCall>,
    native_blocks: Vec<Value>,
    protocol: &str,
    finish_reason: &mut Option<FinishReason>,
) -> Message {
    let tool_calls = finalize_tool_calls(tool_calls);
    if matches!(finish_reason, Some(FinishReason::Stop)) && !tool_calls.is_empty() {
        *finish_reason = Some(FinishReason::ToolCalls);
    }
    let content = if !content.is_empty() {
        Some(content)
    } else if tool_calls.is_empty() {
        Some(String::new())
    } else {
        None
    };
    Message {
        role: Role::Assistant,
        content,
        tool_calls: if tool_calls.is_empty() {
            None
        } else {
            Some(tool_calls)
        },
        tool_call_id: None,
        reasoning_content: None,
        native_reasoning: native_reasoning_value(protocol, native_blocks),
    }
}

/// Build a `MessageReply` with `finish_reason` already finalized.
pub(crate) fn build_reply(
    content: String,
    tool_calls: Vec<ToolCall>,
    native_blocks: Vec<Value>,
    protocol: &str,
    finish_reason: Option<FinishReason>,
    usage: Option<xlr_core::Usage>,
) -> ModelReply {
    let mut finish_reason = finish_reason;
    let message = build_reply_message(
        content,
        tool_calls,
        native_blocks,
        protocol,
        &mut finish_reason,
    );
    ModelReply {
        message,
        finish_reason,
        usage,
    }
}
