//! Streaming `chat-completions` provider using `reqwest` (rustls) + bounded SSE parsing.

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::header::{CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, RETRY_AFTER};
use reqwest::{Client, Response, Url};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::{
    ChatProvider, ChatRequest, FinishReason, Message, ModelReply, Protocol, ProviderError, Role,
    StreamDelta, ToolCall, Usage,
};

use crate::redact::{Redactor, sanitize_terminal_controls, sanitize_urls_in_text, url_secrets_of};
use crate::retry::{is_retryable_status, parse_retry_after_ms, retry_delay_ms};
use crate::sse::{SseEventAccumulator, SseLineDecoder};

pub const MAX_TOKENS: u64 = 64_000;
pub const MAX_SSE_LINE_BYTES: usize = crate::sse::MAX_SSE_LINE_BYTES;
pub(crate) const ERROR_BODY_LIMIT: usize = 64 * 1024;
pub(crate) const JSON_BODY_LIMIT: usize = 64 * 1024;
pub(crate) const RAW_CAPTURE_LIMIT: usize = 64 * 1024;

#[derive(Clone, Debug)]
pub struct ProviderConfig {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub protocol: Protocol,
    pub reasoning_effort: Option<String>,
    pub prompt_cache_key: Option<String>,
    pub auth_header: Option<String>,
    pub auth_scheme: Option<String>,
    pub headers: BTreeMap<String, String>,
    pub extra_body: Map<String, Value>,
    pub idle_timeout_ms: Option<u64>,
    pub connect_timeout_ms: Option<u64>,
    pub post_finish_drain_ms: u64,
    pub max_retries: u32,
    pub retry_base_delay_ms: u64,
    pub retry_max_delay_ms: u64,
}

impl Default for ProviderConfig {
    fn default() -> Self {
        Self {
            base_url: String::new(),
            api_key: String::new(),
            model: String::new(),
            protocol: Protocol::ChatCompletions,
            reasoning_effort: None,
            prompt_cache_key: None,
            auth_header: None,
            auth_scheme: None,
            headers: BTreeMap::new(),
            extra_body: Map::new(),
            idle_timeout_ms: Some(120_000),
            connect_timeout_ms: Some(120_000),
            post_finish_drain_ms: 2_000,
            max_retries: 3,
            retry_base_delay_ms: 500,
            retry_max_delay_ms: 30_000,
        }
    }
}

impl ProviderConfig {
    pub fn new(
        base_url: impl Into<String>,
        api_key: impl Into<String>,
        model: impl Into<String>,
    ) -> Self {
        Self {
            base_url: base_url.into(),
            api_key: api_key.into(),
            model: model.into(),
            ..Self::default()
        }
    }

    pub fn with_protocol(mut self, protocol: Protocol) -> Self {
        self.protocol = protocol;
        self
    }

    pub fn with_reasoning_effort(mut self, effort: impl Into<String>) -> Self {
        self.reasoning_effort = Some(effort.into());
        self
    }

    pub fn with_prompt_cache_key(mut self, key: impl Into<String>) -> Self {
        self.prompt_cache_key = Some(key.into());
        self
    }
}

/// `completionsUrl(baseUrl)`: trim trailing `/`, drop one trailing `/chat/completions`, append
/// `/chat/completions`; preserve subpaths and the query string, never add `/v1`.
pub fn completions_url(base_url: &str) -> Result<Url, String> {
    let mut url = Url::parse(base_url.trim())
        .map_err(|_| "invalid baseUrl: must be an http:// or https:// URL".to_string())?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err("invalid baseUrl: must be an http:// or https:// URL".to_string());
    }
    if url.host_str().is_none() {
        return Err("invalid baseUrl: must be an http:// or https:// URL".to_string());
    }
    let mut path = url.path().trim_end_matches('/').to_string();
    if let Some(stripped) = path.strip_suffix("/chat/completions") {
        path = stripped.to_string();
    }
    let new_path = if path.is_empty() {
        "/chat/completions".to_string()
    } else {
        format!("{path}/chat/completions")
    };
    url.set_path(&new_path);
    url.set_fragment(None);
    Ok(url)
}

pub fn effective_auth_scheme(header: &str, explicit: Option<&str>) -> String {
    match explicit {
        Some(scheme) => scheme.to_string(),
        None => {
            if header.eq_ignore_ascii_case("authorization") {
                "Bearer".to_string()
            } else {
                String::new()
            }
        }
    }
}

fn put_header(list: &mut Vec<(String, String)>, name: &str, value: &str) {
    let lower = name.to_ascii_lowercase();
    list.retain(|(existing, _)| existing.to_ascii_lowercase() != lower);
    list.push((name.to_string(), value.to_string()));
}

/// Build the case-insensitive merged request headers: defaults -> profile headers -> auth header.
pub fn build_request_headers(config: &ProviderConfig) -> Result<HeaderMap, String> {
    let mut pairs: Vec<(String, String)> = Vec::new();
    put_header(&mut pairs, "Accept", "text/event-stream");
    put_header(&mut pairs, "Content-Type", "application/json");
    for (name, value) in &config.headers {
        put_header(&mut pairs, name, value);
    }
    if !config.api_key.is_empty() {
        let header = config
            .auth_header
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Authorization");
        let scheme = effective_auth_scheme(header, config.auth_scheme.as_deref());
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

/// Build the `chat-completions` request body, including `stream_options` and shallow `extra_body` overrides.
pub fn build_body(config: &ProviderConfig, request: &ChatRequest) -> Value {
    let mut body = Map::new();
    body.insert("model".to_string(), Value::String(config.model.clone()));
    // `native_reasoning` is opaque vendor data owned by the native adapters; never serialize it
    // onto the `chat-completions` wire (clone so caller history is never mutated).
    let wire_messages: Vec<Message> = request
        .messages
        .iter()
        .cloned()
        .map(|mut message| {
            message.native_reasoning = None;
            message
        })
        .collect();
    body.insert(
        "messages".to_string(),
        serde_json::to_value(&wire_messages).unwrap_or_else(|_| Value::Array(Vec::new())),
    );
    if !request.tools.is_empty() {
        body.insert(
            "tools".to_string(),
            Value::Array(request.tools.iter().map(|tool| tool.to_wire()).collect()),
        );
    }
    body.insert("stream".to_string(), Value::Bool(true));
    body.insert(
        "stream_options".to_string(),
        json!({ "include_usage": true }),
    );
    body.insert("max_tokens".to_string(), json!(MAX_TOKENS));

    const OWNED: [&str; 4] = ["model", "messages", "tools", "stream"];
    for (key, value) in &config.extra_body {
        if key.is_empty() || key == "__proto__" || OWNED.contains(&key.as_str()) {
            continue;
        }
        if value.is_null() {
            body.remove(key);
        } else {
            body.insert(key.clone(), value.clone());
        }
    }
    Value::Object(body)
}

pub(crate) fn collect_secrets(config: &ProviderConfig) -> Vec<String> {
    let mut secrets = Vec::new();
    if !config.api_key.is_empty() {
        secrets.push(config.api_key.clone());
    }
    secrets.extend(url_secrets_of(&config.base_url));
    for (name, value) in &config.headers {
        let lower = name.to_ascii_lowercase();
        if value.is_empty()
            || matches!(
                lower.as_str(),
                "content-type" | "accept" | "user-agent" | "anthropic-version" | "anthropic-beta"
            )
            || lower.starts_with("x-stainless-")
        {
            continue;
        }
        secrets.push(value.clone());
        for part in value.split(|c: char| c.is_whitespace() || c == ',' || c == ';') {
            let part = part.trim();
            if part.len() >= 8
                && !matches!(
                    part.to_ascii_lowercase().as_str(),
                    "bearer" | "basic" | "token" | "digest" | "apikey" | "api-key"
                )
            {
                secrets.push(part.to_string());
            }
        }
    }
    secrets
}

pub struct ChatCompletionsProvider {
    config: ProviderConfig,
    client: Client,
    redactor: Redactor,
}

impl ChatCompletionsProvider {
    pub fn new(config: ProviderConfig) -> Result<Self, ProviderError> {
        let redactor = Redactor::new(collect_secrets(&config));
        // Connect/header wait is bounded by the explicit header timeout in complete_turn so a
        // connectTimeoutMs expiry is classified and never retried.
        let client = Client::builder().build().map_err(|err| {
            ProviderError::failed(
                redactor.sanitize(&format!("failed to initialize HTTP client: {err}")),
            )
        })?;
        Ok(Self {
            config,
            client,
            redactor,
        })
    }

    pub fn config(&self) -> &ProviderConfig {
        &self.config
    }

    fn clean_server_text(&self, raw: &str) -> String {
        // Redact the FULL raw text first, then sanitize URLs and strip terminal controls. Clipping
        // happens only after these steps so a secret straddling a clip boundary can never leak.
        let redacted = self.redactor.redact(raw);
        let urls_clean = sanitize_urls_in_text(&redacted);
        sanitize_terminal_controls(&urls_clean)
    }

    fn fail(&self, message: impl Into<String>) -> ProviderError {
        ProviderError::Failed(self.redactor.sanitize(&message.into()))
    }

    fn fail_server(&self, prefix: &str, raw: &str, max_chars: usize) -> ProviderError {
        let cleaned = collapse_whitespace(&self.clean_server_text(raw));
        self.fail(format!("{prefix}{}", clip_chars(&cleaned, max_chars)))
    }

    fn idle_duration(&self) -> Option<Duration> {
        self.config
            .idle_timeout_ms
            .filter(|&ms| ms > 0)
            .map(Duration::from_millis)
    }

    fn effective_drain_ms(&self) -> u64 {
        let configured = self.config.post_finish_drain_ms.max(1);
        match self.config.idle_timeout_ms {
            Some(idle) if idle > 0 => configured.min(idle),
            _ => configured,
        }
    }

    async fn read_stream_response(
        &self,
        response: Response,
        cancel: &CancellationToken,
        on_delta: &mut dyn FnMut(StreamDelta),
    ) -> Result<ModelReply, ProviderError> {
        let idle = self.idle_duration();
        let content_type = response
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .map(|value| value.to_ascii_lowercase());
        if let Some(ct) = content_type {
            if ct.starts_with("application/json") || ct.contains("+json") {
                let bytes = read_bounded_body(response, JSON_BODY_LIMIT, idle, cancel).await?;
                let text = String::from_utf8_lossy(&bytes);
                let clean = clip_chars(&collapse_whitespace(&self.clean_server_text(&text)), 500);
                return Err(self.fail(format!(
                    "provider returned JSON instead of an SSE stream: {clean}"
                )));
            }
            if !ct.is_empty() && !ct.contains("text/event-stream") {
                let bytes = read_bounded_body(response, ERROR_BODY_LIMIT, idle, cancel).await?;
                let text = String::from_utf8_lossy(&bytes);
                let clean = collapse_whitespace(&self.clean_server_text(&text));
                if clean.is_empty() {
                    return Err(self.fail("Stream closed with no data"));
                }
                return Err(self.fail(format!(
                    "Response is not an SSE stream: {}",
                    clip_chars(&clean, 200)
                )));
            }
        }

        let mut line_decoder = SseLineDecoder::new(MAX_SSE_LINE_BYTES);
        let mut event_acc = SseEventAccumulator::new(MAX_SSE_LINE_BYTES);
        let mut state = StreamState::default();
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
                        return Err(self.fail(format!(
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
                    return Err(self.fail(format!("stream read error: {}", err.without_url())));
                }
                Some(Ok(bytes)) => {
                    let lines = line_decoder
                        .push(&bytes)
                        .map_err(|err| self.fail(err.to_string()))?;
                    for line in lines {
                        collect_non_sse_raw(&mut raw_non_sse, &line, state.saw_data);
                        let event = event_acc
                            .push_line(&line)
                            .map_err(|err| self.fail(err.to_string()))?;
                        let Some(payload) = event else { continue };
                        match state.process_event(&payload, true, on_delta) {
                            Ok(EventOutcome::Done) => {
                                saw_done = true;
                                break;
                            }
                            Ok(EventOutcome::Continue) => {}
                            Err(message) => {
                                return Err(self.fail_server("", &message, 2000));
                            }
                        }
                    }
                    if saw_done {
                        break 'stream;
                    }
                    if state.finish_reason.is_some() && finish_deadline.is_none() {
                        let drain = Duration::from_millis(self.effective_drain_ms());
                        finish_deadline = Some(tokio::time::Instant::now() + drain);
                    }
                }
            }
        }

        if !saw_done {
            // EOF / post-finish drain expiry: flush a complete trailing line or pending event leniently.
            match line_decoder.finish() {
                Ok(Some(line)) => {
                    collect_non_sse_raw(&mut raw_non_sse, &line, state.saw_data);
                    if let Ok(Some(payload)) = event_acc.push_line(&line) {
                        match state.process_event(&payload, false, on_delta) {
                            Ok(_) => {}
                            Err(message) => {
                                return Err(self.fail_server("", &message, 2000));
                            }
                        }
                    }
                }
                Ok(None) => {}
                Err(_) => {
                    // A cut-off trailing line is dropped rather than failing a completed reply.
                }
            }
            if let Some(payload) = event_acc.finish() {
                match state.process_event(&payload, false, on_delta) {
                    Ok(_) => {}
                    Err(message) => {
                        return Err(self.fail_server("", &message, 2000));
                    }
                }
            }
        }

        let ended = saw_done || state.finish_reason.is_some();
        if !ended {
            if state.saw_data {
                return Err(self.fail("Stream ended before [DONE] or a finish_reason (cut off)"));
            }
            let clean = collapse_whitespace(&self.clean_server_text(&raw_non_sse));
            if !clean.is_empty() {
                return Err(self.fail(format!(
                    "Response is not an SSE stream: {}",
                    clip_chars(&clean, 200)
                )));
            }
            return Err(self.fail("Stream closed with no data"));
        }

        Ok(state.into_reply())
    }
}

impl ChatProvider for ChatCompletionsProvider {
    fn complete_turn<'a>(
        &'a self,
        request: &'a ChatRequest,
        cancel: &'a CancellationToken,
        on_delta: &'a mut dyn FnMut(StreamDelta),
    ) -> Pin<Box<dyn Future<Output = Result<ModelReply, ProviderError>> + 'a>> {
        Box::pin(async move {
            if self.config.protocol != Protocol::ChatCompletions {
                return Err(self.fail(format!(
                    "provider protocol \"{}\" is not supported in this Slice 1 build (only chat-completions)",
                    self.config.protocol.as_str()
                )));
            }
            if self.config.model.trim().is_empty() {
                return Err(ProviderError::failed(
                    "No model selected. Run /model to choose one.",
                ));
            }
            let url = completions_url(&self.config.base_url).map_err(|err| self.fail(err))?;
            let headers = build_request_headers(&self.config).map_err(|err| self.fail(err))?;
            let body = build_body(&self.config, request);
            let idle = self.idle_duration();
            let header_timeout = self
                .config
                .connect_timeout_ms
                .filter(|&ms| ms > 0)
                .map(Duration::from_millis);
            let max_retries = self.config.max_retries.min(16);
            let mut attempt: u32 = 0;

            loop {
                if cancel.is_cancelled() {
                    return Err(ProviderError::Cancelled);
                }
                let send_future = self
                    .client
                    .post(url.clone())
                    .headers(headers.clone())
                    .json(&body)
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
                        return Err(self.fail(message));
                    }
                    Err(SendFailure::Http(message)) => {
                        let message = format!("provider request failed: {message}");
                        if attempt < max_retries {
                            let delay = retry_delay_ms(
                                attempt,
                                self.config.retry_base_delay_ms,
                                self.config.retry_max_delay_ms,
                                None,
                            );
                            if !sleep_abortable(delay, cancel).await {
                                return Err(ProviderError::Cancelled);
                            }
                            attempt += 1;
                            continue;
                        }
                        return Err(self.fail(message));
                    }
                };

                let status = response.status();
                if status.is_success() {
                    return self.read_stream_response(response, cancel, on_delta).await;
                }

                let code = status.as_u16();
                let retry_after = response
                    .headers()
                    .get(RETRY_AFTER)
                    .and_then(|value| value.to_str().ok())
                    .and_then(parse_retry_after_ms);
                let body_bytes =
                    read_bounded_body(response, ERROR_BODY_LIMIT, idle, cancel).await?;
                let body_text = String::from_utf8_lossy(&body_bytes);
                // Redact the FULL raw body before collapsing/clipping to 500 chars.
                let clean_body = clip_chars(
                    &collapse_whitespace(&self.clean_server_text(&body_text)),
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
                        self.config.retry_base_delay_ms,
                        self.config.retry_max_delay_ms,
                        retry_after,
                    );
                    if !sleep_abortable(delay, cancel).await {
                        return Err(ProviderError::Cancelled);
                    }
                    attempt += 1;
                    continue;
                }
                return Err(self.fail(message));
            }
        })
    }
}

pub(crate) enum SendFailure {
    TimedOut(u128),
    Http(String),
}

pub(crate) fn classify_send_error(err: reqwest::Error) -> Result<Response, SendFailure> {
    if err.is_timeout() {
        Err(SendFailure::TimedOut(0))
    } else {
        Err(SendFailure::Http(err.without_url().to_string()))
    }
}

pub(crate) async fn sleep_abortable(ms: u64, cancel: &CancellationToken) -> bool {
    if ms == 0 {
        return !cancel.is_cancelled();
    }
    tokio::select! {
        _ = cancel.cancelled() => false,
        _ = tokio::time::sleep(Duration::from_millis(ms)) => !cancel.is_cancelled(),
    }
}

pub(crate) async fn read_bounded_body(
    response: Response,
    limit: usize,
    idle: Option<Duration>,
    cancel: &CancellationToken,
) -> Result<Vec<u8>, ProviderError> {
    let mut stream = Box::pin(response.bytes_stream());
    let mut out = Vec::new();
    loop {
        if out.len() >= limit {
            break;
        }
        let item = if let Some(idle_duration) = idle {
            tokio::select! {
                _ = cancel.cancelled() => return Err(ProviderError::Cancelled),
                _ = tokio::time::sleep(idle_duration) => break,
                item = stream.next() => item,
            }
        } else {
            tokio::select! {
                _ = cancel.cancelled() => return Err(ProviderError::Cancelled),
                item = stream.next() => item,
            }
        };
        match item {
            None => break,
            Some(Err(_)) => break,
            Some(Ok(bytes)) => {
                let take = limit.saturating_sub(out.len()).min(bytes.len());
                out.extend_from_slice(&bytes[..take]);
            }
        }
    }
    Ok(out)
}

pub(crate) fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(crate) fn clip_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        text.chars().take(max_chars).collect::<String>() + "…"
    }
}

pub(crate) fn collect_non_sse_raw(raw: &mut String, line: &str, saw_data: bool) {
    if saw_data || raw.len() >= RAW_CAPTURE_LIMIT {
        return;
    }
    if line.starts_with(':')
        || line.starts_with("data:")
        || line.starts_with("event:")
        || line.starts_with("id:")
        || line.starts_with("retry:")
    {
        return;
    }
    raw.push_str(line);
    raw.push('\n');
}

#[derive(Default)]
struct AccumCall {
    id: String,
    name: String,
    arguments: String,
    wire_index: Option<usize>,
}

#[derive(Default)]
struct ToolCallAccumulator {
    calls: Vec<AccumCall>,
    latest: Option<usize>,
}

impl ToolCallAccumulator {
    fn push(&mut self, fragment: &Value) {
        let Some(obj) = fragment.as_object() else {
            return;
        };
        // Non-integer indices (missing, null, string, negative) count as missing.
        let wire_index = obj
            .get("index")
            .and_then(Value::as_u64)
            .and_then(|n| usize::try_from(n).ok());
        let id = obj
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let function = obj.get("function").and_then(Value::as_object);
        let name = function
            .and_then(|f| f.get("name"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let arguments = function
            .and_then(|f| f.get("arguments"))
            .and_then(Value::as_str);

        if let Some(wire) = wire_index {
            let pos = match self.calls.iter().position(|c| c.wire_index == Some(wire)) {
                Some(pos) => pos,
                None => {
                    self.calls.push(AccumCall {
                        wire_index: Some(wire),
                        ..Default::default()
                    });
                    self.calls.len() - 1
                }
            };
            self.apply(pos, id, name, arguments);
            self.latest = Some(pos);
            return;
        }

        let mut start_new = self.calls.is_empty();
        if !start_new {
            if let Some(latest_pos) = self.latest {
                if let Some(latest) = self.calls.get(latest_pos) {
                    if let Some(fragment_id) = id {
                        let id_differs = latest.id != fragment_id;
                        let latest_no_id_has_name_and_chunk_has_name =
                            latest.id.is_empty() && !latest.name.is_empty() && name.is_some();
                        if id_differs || latest_no_id_has_name_and_chunk_has_name {
                            start_new = true;
                        }
                    }
                } else {
                    start_new = true;
                }
            } else {
                start_new = true;
            }
        }
        let pos = if start_new {
            self.calls.push(AccumCall::default());
            self.calls.len() - 1
        } else {
            self.latest.unwrap_or(0)
        };
        self.apply(pos, id, name, arguments);
        self.latest = Some(pos);
    }

    fn apply(&mut self, pos: usize, id: Option<&str>, name: Option<&str>, arguments: Option<&str>) {
        let Some(call) = self.calls.get_mut(pos) else {
            return;
        };
        if let Some(id) = id {
            call.id = id.to_string();
        }
        if let Some(name) = name {
            call.name = name.to_string(); // overwrite, some routers repeat the name
        }
        if let Some(arguments) = arguments {
            call.arguments.push_str(arguments); // append fragments
        }
    }

    fn finish(&mut self) -> Option<Vec<ToolCall>> {
        if self.calls.is_empty() {
            return None;
        }
        let mut calls = std::mem::take(&mut self.calls);
        // Stable sort keeps creation order among calls with missing indices.
        calls.sort_by_key(|call| call.wire_index.unwrap_or(usize::MAX));
        Some(
            calls
                .into_iter()
                .map(|call| ToolCall::new(call.id, call.name, call.arguments))
                .collect(),
        )
    }
}

#[derive(Default)]
struct StreamState {
    content: String,
    reasoning: String,
    tool_calls: ToolCallAccumulator,
    finish_reason: Option<FinishReason>,
    usage: Option<Usage>,
    saw_data: bool,
}

#[derive(Debug)]
enum EventOutcome {
    Continue,
    Done,
}

impl StreamState {
    fn process_event(
        &mut self,
        payload: &str,
        strict: bool,
        on_delta: &mut dyn FnMut(StreamDelta),
    ) -> Result<EventOutcome, String> {
        let trimmed = payload.trim();
        if trimmed.is_empty() {
            return Ok(EventOutcome::Continue);
        }
        self.saw_data = true;
        if trimmed == "[DONE]" {
            return Ok(EventOutcome::Done);
        }
        let value: Value = match serde_json::from_str(trimmed) {
            Ok(value) => value,
            Err(err) => {
                if strict {
                    return Err(format!("invalid SSE JSON: {err}"));
                }
                return Ok(EventOutcome::Continue);
            }
        };
        let Some(obj) = value.as_object() else {
            if strict {
                return Err("malformed SSE chunk: expected a JSON object".to_string());
            }
            return Ok(EventOutcome::Continue);
        };

        if let Some(error) = obj.get("error").filter(|v| !v.is_null()) {
            return Err(format!("provider error: {}", error_message(error)));
        }

        if let Some(usage_value) = obj.get("usage").filter(|v| !v.is_null()) {
            if let Some(usage) = parse_usage(usage_value) {
                self.usage = Some(usage);
            }
        }

        if let Some(choices) = obj.get("choices").and_then(Value::as_array) {
            for choice in choices {
                let Some(choice_obj) = choice.as_object() else {
                    continue;
                };
                if let Some(delta) = choice_obj.get("delta").and_then(Value::as_object) {
                    if let Some(content) = delta.get("content").and_then(Value::as_str) {
                        if !content.is_empty() {
                            self.content.push_str(content);
                            on_delta(StreamDelta::Text(content.to_string()));
                        }
                    }
                    for key in ["reasoning_content", "reasoning"] {
                        if let Some(reasoning) = delta.get(key).and_then(Value::as_str) {
                            if !reasoning.is_empty() {
                                self.reasoning.push_str(reasoning);
                                on_delta(StreamDelta::Reasoning(reasoning.to_string()));
                            }
                        }
                    }
                    if let Some(tool_calls) = delta.get("tool_calls").and_then(Value::as_array) {
                        for fragment in tool_calls {
                            self.tool_calls.push(fragment);
                        }
                    }
                }
                if let Some(reason) = choice_obj.get("finish_reason").and_then(Value::as_str) {
                    if !reason.is_empty() {
                        self.finish_reason = Some(FinishReason::from_wire(reason));
                    }
                }
            }
        }
        Ok(EventOutcome::Continue)
    }

    fn into_reply(mut self) -> ModelReply {
        let message = Message {
            role: Role::Assistant,
            content: if self.content.is_empty() {
                None
            } else {
                Some(self.content)
            },
            tool_calls: self.tool_calls.finish(),
            tool_call_id: None,
            reasoning_content: if self.reasoning.is_empty() {
                None
            } else {
                Some(self.reasoning)
            },
            native_reasoning: None,
        };
        ModelReply {
            message,
            finish_reason: self.finish_reason,
            usage: self.usage,
        }
    }
}

fn parse_usage(value: &Value) -> Option<Usage> {
    let obj = value.as_object()?;
    let prompt_tokens = obj.get("prompt_tokens")?.as_u64()?;
    let completion_tokens = obj.get("completion_tokens")?.as_u64()?;
    let total_tokens = optional_u64(obj.get("total_tokens"))?;
    let cached_tokens = match obj
        .get("prompt_tokens_details")
        .and_then(Value::as_object)
        .and_then(|details| details.get("cached_tokens"))
    {
        Some(field) => optional_u64(Some(field))?,
        None => optional_u64(obj.get("cache_read_input_tokens"))?,
    };
    Some(Usage {
        prompt_tokens,
        completion_tokens,
        total_tokens,
        cached_tokens,
        cache_write_tokens: None,
    })
}

/// `Ok(None)` for missing/null, `Ok(Some(v))` for a valid non-negative integer, `None` for invalid.
fn optional_u64(field: Option<&Value>) -> Option<Option<u64>> {
    match field {
        None => Some(None),
        Some(Value::Null) => Some(None),
        Some(value) => value.as_u64().map(Some),
    }
}

fn error_message(value: &Value) -> String {
    if let Some(text) = value.as_str() {
        return text.to_string();
    }
    if let Some(obj) = value.as_object() {
        if let Some(message) = obj.get("message").and_then(Value::as_str) {
            return message.to_string();
        }
    }
    serde_json::to_string(value).unwrap_or_else(|_| "<error>".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use xlr_core::FunctionCall;

    #[test]
    fn completions_url_preserves_subpath_and_query_and_does_not_duplicate() {
        assert_eq!(
            completions_url("http://h/v1").unwrap().as_str(),
            "http://h/v1/chat/completions"
        );
        assert_eq!(
            completions_url("http://h/provider/v1/chat/completions?x=1")
                .unwrap()
                .as_str(),
            "http://h/provider/v1/chat/completions?x=1"
        );
        assert_eq!(
            completions_url("http://h").unwrap().as_str(),
            "http://h/chat/completions"
        );
        assert_eq!(
            completions_url("https://h/v1/?api-version=2")
                .unwrap()
                .as_str(),
            "https://h/v1/chat/completions?api-version=2"
        );
        assert!(completions_url("ftp://h/v1").is_err());
        assert!(completions_url("not a url").is_err());
    }

    #[test]
    fn headers_merge_case_insensitively_and_follow_profile_auth() {
        let mut config = ProviderConfig::new("http://h/v1", "secret-key", "m");
        config
            .headers
            .insert("X-Gateway".to_string(), "gw".to_string());
        config
            .headers
            .insert("content-type".to_string(), "application/custom".to_string());
        let headers = build_request_headers(&config).unwrap();
        assert_eq!(headers.get("content-type").unwrap(), "application/custom");
        assert_eq!(headers.get("accept").unwrap(), "text/event-stream");
        assert_eq!(headers.get("x-gateway").unwrap(), "gw");
        assert_eq!(headers.get("authorization").unwrap(), "Bearer secret-key");

        let mut config = ProviderConfig::new("http://h/v1", "secret-key", "m");
        config.auth_header = Some("x-api-key".into());
        let headers = build_request_headers(&config).unwrap();
        assert_eq!(headers.get("x-api-key").unwrap(), "secret-key");
        assert!(headers.get("authorization").is_none());

        let mut config = ProviderConfig::new("http://h/v1", "secret-key", "m");
        config.auth_header = Some("Authorization".into());
        config.auth_scheme = Some(String::new());
        let headers = build_request_headers(&config).unwrap();
        assert_eq!(headers.get("authorization").unwrap(), "secret-key");
    }

    #[test]
    fn body_has_defaults_and_extra_body_merges_and_deletes() {
        let mut config = ProviderConfig::new("http://h/v1", "k", "test-model");
        config.extra_body.insert("temperature".into(), json!(0.2));
        config
            .extra_body
            .insert("stream_options".into(), Value::Null);
        config.extra_body.insert("model".into(), json!("hijack"));
        config.extra_body.insert("__proto__".into(), json!("no"));
        let request = ChatRequest {
            model: String::new(),
            messages: vec![Message::user("hi")],
            tools: vec![xlr_core::ToolSchema {
                name: "read".into(),
                description: "d".into(),
                parameters: json!({"type":"object"}),
            }],
        };
        let body = build_body(&config, &request);
        assert_eq!(body["model"], "test-model");
        assert_eq!(body["stream"], true);
        assert_eq!(body["max_tokens"], MAX_TOKENS);
        assert!(body.get("stream_options").is_none());
        assert_eq!(body["temperature"], 0.2);
        assert_eq!(body["tools"][0]["type"], "function");
        assert_eq!(body["tools"][0]["function"]["name"], "read");
    }

    #[test]
    fn body_strips_native_reasoning_from_chat_completions_messages() {
        let config = ProviderConfig::new("http://h/v1", "k", "test-model");
        let mut assistant = Message::assistant(Some("answer".into()), vec![]);
        assistant.native_reasoning = Some(json!({
            "protocol": "anthropic",
            "blocks": [{"type": "thinking", "thinking": "t", "signature": "s"}]
        }));
        let request = ChatRequest {
            model: String::new(),
            messages: vec![Message::user("hi"), assistant],
            tools: vec![],
        };
        let body = build_body(&config, &request);
        assert!(!body.to_string().contains("native_reasoning"));
        assert!(
            request.messages[1].native_reasoning.is_some(),
            "caller history must not be mutated"
        );
    }

    #[test]
    fn tool_call_fragments_accumulate_by_index_and_name_is_overwritten() {
        let mut acc = ToolCallAccumulator::default();
        acc.push(&json!({"index":0,"id":"c1","type":"function","function":{"name":"read","arguments":""}}));
        acc.push(&json!({"index":0,"function":{"name":"read","arguments":"{\"path\":"}}));
        acc.push(&json!({"index":0,"function":{"arguments":"\"a.txt\"}"}}));
        acc.push(&json!({"index":1,"id":"c2","function":{"name":"search","arguments":"{}"}}));
        let calls = acc.finish().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].id, "c1");
        assert_eq!(calls[0].function.name, "read");
        assert_eq!(calls[0].function.arguments, "{\"path\":\"a.txt\"}");
        assert_eq!(calls[1].function.name, "search");
    }

    #[test]
    fn tool_call_missing_or_string_index_is_handled_safely() {
        let mut acc = ToolCallAccumulator::default();
        acc.push(&json!({"id":"c1","function":{"name":"read","arguments":"{\"p\":"}}));
        acc.push(&json!({"index":"0","function":{"arguments":"\"x\"}"}}));
        acc.push(&json!({"index":null,"function":{"arguments":"}"}}));
        let calls = acc.finish().unwrap();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "c1");
        assert_eq!(calls[0].function.arguments, "{\"p\":\"x\"}}");

        // A new non-empty id without an index starts a new call.
        let mut acc = ToolCallAccumulator::default();
        acc.push(&json!({"id":"c1","function":{"name":"read","arguments":"{}"}}));
        acc.push(&json!({"id":"c2","function":{"name":"search","arguments":"{}"}}));
        let calls = acc.finish().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].id, "c1");
        assert_eq!(calls[1].id, "c2");
    }

    #[test]
    fn usage_accepts_trailing_chunk_and_cached_fallbacks() {
        let usage = parse_usage(&json!({
            "prompt_tokens": 12,
            "completion_tokens": 3,
            "total_tokens": 15,
            "prompt_tokens_details": {"cached_tokens": 4}
        }))
        .unwrap();
        assert_eq!(usage.prompt_tokens, 12);
        assert_eq!(usage.completion_tokens, 3);
        assert_eq!(usage.total_tokens, Some(15));
        assert_eq!(usage.cached_tokens, Some(4));

        let usage = parse_usage(&json!({
            "prompt_tokens": 1,
            "completion_tokens": 2,
            "cache_read_input_tokens": 7
        }))
        .unwrap();
        assert_eq!(usage.cached_tokens, Some(7));
        assert_eq!(usage.total_tokens, None);
    }

    #[test]
    fn usage_with_bad_number_is_ignored_whole() {
        assert!(parse_usage(&json!({"prompt_tokens": -1, "completion_tokens": 2})).is_none());
        assert!(parse_usage(&json!({"prompt_tokens": "x", "completion_tokens": 2})).is_none());
        assert!(parse_usage(&json!({"completion_tokens": 2})).is_none());
        assert!(
            parse_usage(&json!({"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": -5}))
                .is_none()
        );
    }

    #[test]
    fn stream_state_processes_chunks_and_error_events() {
        let mut state = StreamState::default();
        let mut deltas = Vec::new();
        let mut on_delta = |d| deltas.push(d);
        let outcome = state
            .process_event(
                r#"{"choices":[{"index":0,"delta":{"content":"hel","reasoning_content":"think-"},"finish_reason":null}]}"#,
                true,
                &mut on_delta,
            )
            .unwrap();
        assert!(matches!(outcome, EventOutcome::Continue));
        state
            .process_event(
                r#"{"choices":[{"index":0,"delta":{"content":"lo","tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#,
                true,
                &mut on_delta,
            )
            .unwrap();
        state
            .process_event(
                r#"{"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":6,"total_tokens":11}}"#,
                true,
                &mut on_delta,
            )
            .unwrap();
        assert_eq!(
            deltas,
            vec![
                StreamDelta::Text("hel".into()),
                StreamDelta::Reasoning("think-".into()),
                StreamDelta::Text("lo".into())
            ]
        );
        let reply = state.into_reply();
        assert_eq!(reply.message.content.as_deref(), Some("hello"));
        assert_eq!(reply.message.reasoning_content.as_deref(), Some("think-"));
        assert_eq!(reply.finish_reason, Some(FinishReason::ToolCalls));
        assert_eq!(reply.usage.unwrap().total_tokens, Some(11));
        assert_eq!(reply.message.tool_calls.unwrap()[0].function.name, "read");

        let mut state = StreamState::default();
        let err = state
            .process_event(r#"{"error":{"message":"bad key"}}"#, true, &mut |_| {})
            .unwrap_err();
        assert!(err.contains("provider error: bad key"));

        let mut state = StreamState::default();
        assert!(matches!(
            state.process_event("[DONE]", true, &mut |_| {}).unwrap(),
            EventOutcome::Done
        ));
        assert!(state.process_event("{broken", true, &mut |_| {}).is_err());
        assert!(matches!(
            state.process_event("{broken", false, &mut |_| {}).unwrap(),
            EventOutcome::Continue
        ));
    }

    #[test]
    fn stream_state_tracks_saw_data_but_missing_finish_reason_stays_ended_false() {
        let mut state = StreamState::default();
        let payload = r#"{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"read","arguments":"{}"}}]}}]}"#;
        state.process_event(payload, true, &mut |_| {}).unwrap();
        assert!(state.saw_data);
        assert!(state.finish_reason.is_none());
        assert!(state.tool_calls.finish().is_some());
        // A finish_reason (or [DONE]) is what marks the stream as ended.
        let mut state = StreamState::default();
        let payload = r#"{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}"#;
        state.process_event(payload, true, &mut |_| {}).unwrap();
        assert!(state.saw_data);
        assert_eq!(state.finish_reason, Some(FinishReason::Stop));
        let mut state = StreamState::default();
        assert!(matches!(
            state.process_event("[DONE]", true, &mut |_| {}).unwrap(),
            EventOutcome::Done
        ));
        assert!(state.saw_data);
    }

    #[test]
    fn non_sse_raw_collection_ignores_sse_framing_and_caps_size() {
        let mut raw = String::new();
        collect_non_sse_raw(&mut raw, ": comment", false);
        collect_non_sse_raw(&mut raw, "event: message", false);
        collect_non_sse_raw(&mut raw, "data: {}", false);
        collect_non_sse_raw(&mut raw, "plain html line", false);
        assert_eq!(raw, "plain html line\n");
        // Once SSE data was seen, non-data lines no longer accumulate raw fallback prose.
        collect_non_sse_raw(&mut raw, "ignored after data", true);
        assert_eq!(raw, "plain html line\n");
    }

    #[test]
    fn tool_call_new_struct_shape() {
        let call = ToolCall::new("id", "read", "{}");
        assert_eq!(
            call.function,
            FunctionCall {
                name: "read".into(),
                arguments: "{}".into()
            }
        );
        assert_eq!(call.kind, "function");
    }
}
