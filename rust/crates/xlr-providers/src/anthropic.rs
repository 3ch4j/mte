//! Anthropic Messages (`POST {base}/messages`) streaming adapter.
//!
//! Translation follows `src/adapters/anthropic.ts`: system/tools/messages mapping with up to three
//! ephemeral prompt-cache breakpoints, effort-based native thinking, signed thinking replay and
//! normalized usage.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;

use reqwest::header::HeaderMap;
use reqwest::{Client, Url};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::{
    ChatProvider, ChatRequest, FinishReason, Message, ModelReply, ProviderError, Role, StreamDelta,
    ToolCall, ToolSchema, Usage,
};

use crate::chat_completions::{MAX_TOKENS, ProviderConfig, collect_secrets};
use crate::redact::Redactor;
use crate::transport::{
    StreamParser, apply_extra_body, build_native_headers, build_reply, fail, finite_u64,
    parse_base_url, parse_tool_args, provider_error_text, replay_native_blocks, send_and_read,
};

const OWNED_BODY: [&str; 5] = ["model", "messages", "tools", "stream", "system"];

/// `anthropicMessagesUrl(baseUrl)`: drop one trailing `/messages`, append `/messages`, preserve
/// subpaths and the query string, never add `/v1`.
pub fn anthropic_messages_url(base_url: &str) -> Result<Url, String> {
    let mut url = parse_base_url(base_url)?;
    let mut path = url.path().trim_end_matches('/').to_string();
    if let Some(stripped) = path.strip_suffix("/messages") {
        path = stripped.trim_end_matches('/').to_string();
    }
    if !path.ends_with("/messages") {
        path.push_str("/messages");
    }
    url.set_path(&path);
    url.set_fragment(None);
    Ok(url)
}

/// Default headers plus the Anthropic version header; profile headers win case-insensitively.
pub fn build_headers(config: &ProviderConfig) -> Result<HeaderMap, String> {
    build_native_headers(
        config,
        &[
            ("Content-Type", "application/json"),
            ("anthropic-version", "2023-06-01"),
        ],
        "x-api-key",
    )
}

struct ToolIdMapper {
    mapped: HashMap<String, String>,
    used: HashSet<String>,
}

fn valid_tool_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn hash32(text: &str) -> u32 {
    let mut hash: u32 = 2_166_136_261;
    for unit in text.encode_utf16() {
        hash ^= unit as u32;
        hash = hash.wrapping_mul(16_777_619);
    }
    hash
}

impl ToolIdMapper {
    fn new() -> Self {
        Self {
            mapped: HashMap::new(),
            used: HashSet::new(),
        }
    }

    fn map(&mut self, id: &str) -> String {
        if let Some(known) = self.mapped.get(id) {
            return known.clone();
        }
        let mut out = id.to_string();
        if !valid_tool_id(&out) || self.used.contains(&out) {
            let base = format!("toolu_{:x}", hash32(id));
            out = base.clone();
            let mut suffix = 0u32;
            while self.used.contains(&out) {
                out = format!("{base}_{suffix}");
                suffix += 1;
            }
        }
        self.used.insert(out.clone());
        self.mapped.insert(id.to_string(), out.clone());
        out
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum TurnRole {
    User,
    Assistant,
}

struct Turn {
    role: TurnRole,
    content: Vec<Value>,
}

impl TurnRole {
    fn as_str(self) -> &'static str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
        }
    }
}

fn push_turn(turns: &mut Vec<Turn>, role: TurnRole, content: Vec<Value>) {
    if let Some(last) = turns.last_mut() {
        if last.role == role {
            last.content.extend(content);
            return;
        }
    }
    turns.push(Turn { role, content });
}

fn system_text(messages: &[Message]) -> String {
    messages
        .iter()
        .filter(|message| message.role == Role::System)
        .map(Message::content_text)
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn thinking_fields(effort: Option<&str>) -> Map<String, Value> {
    let Some(level) = effort.map(str::trim).filter(|level| !level.is_empty()) else {
        return Map::new();
    };
    let level = level.to_ascii_lowercase();
    if level == "default" {
        return Map::new();
    }
    let mut out = Map::new();
    if level == "none" {
        out.insert("thinking".into(), json!({ "type": "disabled" }));
        return out;
    }
    let mapped = match level.as_str() {
        "minimal" | "low" => "low",
        "medium" => "medium",
        "high" => "high",
        _ => "max",
    };
    out.insert("thinking".into(), json!({ "type": "adaptive" }));
    out.insert("output_config".into(), json!({ "effort": mapped }));
    out
}

fn translate(messages: &[Message], tools: &[ToolSchema]) -> (String, Vec<Turn>, Vec<Value>) {
    let mut map_id = ToolIdMapper::new();
    let mut turns: Vec<Turn> = Vec::new();
    for message in messages {
        match message.role {
            Role::System => continue,
            Role::User => {
                let content = message.content_text();
                if content.trim().is_empty() {
                    if turns.last().is_none_or(|turn| turn.role != TurnRole::User) {
                        push_turn(
                            &mut turns,
                            TurnRole::User,
                            vec![json!({ "type": "text", "text": " " })],
                        );
                    }
                    continue;
                }
                push_turn(
                    &mut turns,
                    TurnRole::User,
                    vec![json!({ "type": "text", "text": content })],
                );
            }
            Role::Tool => {
                let tool_use_id = map_id.map(message.tool_call_id.as_deref().unwrap_or(""));
                push_turn(
                    &mut turns,
                    TurnRole::User,
                    vec![json!({
                        "type": "tool_result",
                        "tool_use_id": tool_use_id,
                        "content": message.content_text(),
                    })],
                );
            }
            Role::Assistant => {
                let mut blocks: Vec<Value> = Vec::new();
                for raw in replay_native_blocks(message, "anthropic") {
                    let Some(object) = raw.as_object() else {
                        continue;
                    };
                    match object.get("type").and_then(Value::as_str) {
                        Some("thinking") => {
                            let has_signature = object
                                .get("signature")
                                .and_then(Value::as_str)
                                .is_some_and(|signature| !signature.is_empty());
                            if has_signature {
                                blocks.push(Value::Object(object.clone()));
                            }
                        }
                        Some("redacted_thinking") => blocks.push(Value::Object(object.clone())),
                        _ => {}
                    }
                }
                if let Some(content) = &message.content {
                    if !content.is_empty() {
                        blocks.push(json!({ "type": "text", "text": content }));
                    }
                }
                for call in message.tool_calls() {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": map_id.map(&call.id),
                        "name": call.function.name,
                        "input": parse_tool_args(&call.function.arguments),
                    }));
                }
                if !blocks.is_empty() {
                    push_turn(&mut turns, TurnRole::Assistant, blocks);
                }
            }
        }
    }
    if turns
        .first()
        .is_some_and(|turn| turn.role == TurnRole::Assistant)
    {
        turns.insert(
            0,
            Turn {
                role: TurnRole::User,
                content: vec![json!({ "type": "text", "text": " " })],
            },
        );
    }
    // Breakpoint 3: the last content block of the LAST user turn (system + last tool are the other two).
    for turn in turns.iter_mut().rev() {
        if turn.role != TurnRole::User {
            continue;
        }
        if let Some(last) = turn.content.last_mut() {
            let blank = last.get("type").and_then(Value::as_str) == Some("text")
                && last
                    .get("text")
                    .and_then(Value::as_str)
                    .is_some_and(|text| text.trim().is_empty());
            if !blank {
                if let Some(object) = last.as_object_mut() {
                    object.insert("cache_control".into(), json!({ "type": "ephemeral" }));
                }
            }
        }
        break;
    }
    let mapped_tools = tools
        .iter()
        .enumerate()
        .map(|(index, tool)| {
            let mut object = Map::new();
            object.insert("name".into(), json!(tool.name));
            object.insert("description".into(), json!(tool.description));
            object.insert("input_schema".into(), tool.parameters.clone());
            if index + 1 == tools.len() {
                object.insert("cache_control".into(), json!({ "type": "ephemeral" }));
            }
            Value::Object(object)
        })
        .collect();
    (system_text(messages), turns, mapped_tools)
}

/// Build the Anthropic Messages request body.
pub fn build_body(config: &ProviderConfig, request: &ChatRequest) -> Value {
    let (system, turns, tools) = translate(&request.messages, &request.tools);
    let mut body = Map::new();
    body.insert("model".into(), json!(config.model));
    body.insert("stream".into(), json!(true));
    body.insert("max_tokens".into(), json!(MAX_TOKENS));
    if !system.trim().is_empty() {
        body.insert(
            "system".into(),
            json!([{
                "type": "text",
                "text": system,
                "cache_control": { "type": "ephemeral" },
            }]),
        );
    }
    if !tools.is_empty() {
        body.insert("tools".into(), Value::Array(tools));
    }
    body.insert(
        "messages".into(),
        Value::Array(
            turns
                .into_iter()
                .map(|turn| {
                    json!({
                        "role": turn.role.as_str(),
                        "content": turn.content,
                    })
                })
                .collect(),
        ),
    );

    apply_extra_body(&mut body, &config.extra_body, &OWNED_BODY);
    let mut thinking = thinking_fields(config.reasoning_effort.as_deref());
    if let (Some(Value::Object(thinking_out)), Some(Value::Object(body_out))) = (
        thinking.get("output_config").cloned(),
        body.get("output_config").cloned(),
    ) {
        let mut merged = body_out;
        for (key, value) in thinking_out {
            merged.insert(key, value);
        }
        thinking.insert("output_config".into(), Value::Object(merged));
    }
    let is_none = config
        .reasoning_effort
        .as_deref()
        .map(str::trim)
        .is_some_and(|level| level.eq_ignore_ascii_case("none"));
    for (key, value) in thinking {
        body.insert(key, value);
    }
    if is_none {
        if let Some(Value::Object(mut output)) = body.remove("output_config") {
            if output.remove("effort").is_some() {
                if output.is_empty() {
                    // Drop an emptied output_config object.
                } else {
                    body.insert("output_config".into(), Value::Object(output));
                }
            } else {
                body.insert("output_config".into(), Value::Object(output));
            }
        }
    }
    Value::Object(body)
}

fn map_stop_reason(reason: &str) -> FinishReason {
    match reason {
        "end_turn" => FinishReason::Stop,
        "tool_use" => FinishReason::ToolCalls,
        "max_tokens" | "model_context_window_exceeded" => FinishReason::Length,
        "refusal" => FinishReason::ContentFilter,
        other => FinishReason::from_wire(other),
    }
}

#[derive(Default)]
struct Slot {
    block_type: String,
    start: Value,
    text: String,
    thinking: String,
    signature: String,
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
struct AnthropicParser {
    content: String,
    native_blocks: Vec<Value>,
    calls: Vec<ToolCall>,
    slots: BTreeMap<usize, Slot>,
    finish_reason: Option<FinishReason>,
    ended: bool,
    input_tokens: Option<u64>,
    output_tokens: Option<u64>,
    cache_read: Option<u64>,
    cache_create: Option<u64>,
}

impl AnthropicParser {
    fn absorb_usage(&mut self, usage: Option<&Value>) {
        let Some(object) = usage.and_then(Value::as_object) else {
            return;
        };
        if let Some(value) = finite_u64(object.get("input_tokens")) {
            self.input_tokens = Some(value);
        }
        if let Some(value) = finite_u64(object.get("output_tokens")) {
            self.output_tokens = Some(value);
        }
        if let Some(value) = finite_u64(object.get("cache_read_input_tokens")) {
            self.cache_read = Some(value);
        }
        if let Some(value) = finite_u64(object.get("cache_creation_input_tokens")) {
            self.cache_create = Some(value);
        }
    }

    fn finish_slot(&mut self, slot: Slot) {
        match slot.block_type.as_str() {
            "tool_use" => {
                let initial = match slot.start.get("input") {
                    Some(Value::Object(map)) if !map.is_empty() => {
                        serde_json::to_string(&Value::Object(map.clone()))
                            .unwrap_or_else(|_| "{}".to_string())
                    }
                    _ => "{}".to_string(),
                };
                let arguments = if slot.arguments.is_empty() {
                    initial
                } else {
                    slot.arguments
                };
                self.calls
                    .push(ToolCall::new(slot.id, slot.name, arguments));
            }
            "thinking" => {
                if !slot.signature.is_empty() {
                    let mut start = match slot.start {
                        Value::Object(object) => object,
                        _ => Map::new(),
                    };
                    start.insert("type".into(), json!("thinking"));
                    start.insert("thinking".into(), json!(slot.thinking));
                    start.insert("signature".into(), json!(slot.signature));
                    self.native_blocks.push(Value::Object(start));
                }
            }
            "redacted_thinking" => self.native_blocks.push(slot.start),
            _ => {}
        }
    }
}

impl StreamParser for AnthropicParser {
    fn process_value(
        &mut self,
        event: Option<&str>,
        value: &Value,
        on_delta: &mut dyn FnMut(StreamDelta),
    ) -> Result<(), String> {
        let object = value
            .as_object()
            .ok_or_else(|| "malformed SSE chunk: expected a JSON object".to_string())?;
        let chunk_type = object.get("type").and_then(Value::as_str);
        let event = event.unwrap_or("");
        let event_type = if event.is_empty() {
            chunk_type.unwrap_or("")
        } else {
            event
        };
        if chunk_type == Some("error")
            || event_type == "error"
            || object.get("error").is_some_and(|error| !error.is_null())
        {
            let envelope = object
                .get("error")
                .cloned()
                .unwrap_or_else(|| value.clone());
            return Err(provider_error_text(&envelope));
        }
        match event_type {
            "message_start" => {
                let usage = object
                    .get("message")
                    .and_then(Value::as_object)
                    .and_then(|message| message.get("usage"));
                self.absorb_usage(usage);
            }
            "content_block_start" => {
                let index = object
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize)
                    .unwrap_or(0);
                let start = object
                    .get("content_block")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let start_object = start.as_object().cloned().unwrap_or_default();
                let block_type = start_object
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string();
                let slot = Slot {
                    block_type: block_type.clone(),
                    text: start_object
                        .get("text")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    thinking: start_object
                        .get("thinking")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    signature: start_object
                        .get("signature")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    id: start_object
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    name: start_object
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                    arguments: String::new(),
                    start: Value::Object(start_object),
                };
                let initial_text = slot.text.clone();
                let initial_thinking = slot.thinking.clone();
                if let Some(previous) = self.slots.remove(&index) {
                    self.finish_slot(previous);
                }
                self.slots.insert(index, slot);
                if block_type == "text" && !initial_text.is_empty() {
                    self.content.push_str(&initial_text);
                    on_delta(StreamDelta::Text(initial_text));
                } else if block_type == "thinking" && !initial_thinking.is_empty() {
                    on_delta(StreamDelta::Reasoning(initial_thinking));
                }
            }
            "content_block_delta" => {
                let index = object
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize)
                    .unwrap_or(0);
                let Some(delta) = object.get("delta").and_then(Value::as_object) else {
                    return Ok(());
                };
                let delta_type = delta.get("type").and_then(Value::as_str).unwrap_or("");
                let mut emit_text: Option<String> = None;
                let mut emit_reasoning: Option<String> = None;
                if let Some(slot) = self.slots.get_mut(&index) {
                    match (slot.block_type.as_str(), delta_type) {
                        ("text", "text_delta") => {
                            if let Some(text) = delta.get("text").and_then(Value::as_str) {
                                slot.text.push_str(text);
                                if !text.is_empty() {
                                    emit_text = Some(text.to_string());
                                }
                            }
                        }
                        ("tool_use", "input_json_delta") => {
                            if let Some(partial) = delta.get("partial_json").and_then(Value::as_str)
                            {
                                slot.arguments.push_str(partial);
                            }
                        }
                        ("thinking", "thinking_delta") => {
                            if let Some(thinking) = delta.get("thinking").and_then(Value::as_str) {
                                slot.thinking.push_str(thinking);
                                if !thinking.is_empty() {
                                    emit_reasoning = Some(thinking.to_string());
                                }
                            }
                        }
                        ("thinking", "signature_delta") => {
                            if let Some(signature) = delta.get("signature").and_then(Value::as_str)
                            {
                                slot.signature.push_str(signature);
                            }
                        }
                        _ => {}
                    }
                }
                if let Some(text) = emit_text {
                    self.content.push_str(&text);
                    on_delta(StreamDelta::Text(text));
                }
                if let Some(reasoning) = emit_reasoning {
                    on_delta(StreamDelta::Reasoning(reasoning));
                }
            }
            "content_block_stop" => {
                let index = object
                    .get("index")
                    .and_then(Value::as_u64)
                    .map(|value| value as usize)
                    .unwrap_or(0);
                if let Some(slot) = self.slots.remove(&index) {
                    self.finish_slot(slot);
                }
            }
            "message_delta" => {
                if let Some(reason) = object
                    .get("delta")
                    .and_then(Value::as_object)
                    .and_then(|delta| delta.get("stop_reason"))
                    .and_then(Value::as_str)
                {
                    if !reason.is_empty() {
                        self.finish_reason = Some(map_stop_reason(reason));
                    }
                }
                let usage = object.get("usage").filter(|usage| !usage.is_null());
                self.absorb_usage(usage);
            }
            "message_stop" => self.ended = true,
            _ => {}
        }
        Ok(())
    }

    fn is_ended(&self) -> bool {
        self.ended
    }

    fn finish_reason(&self) -> Option<&FinishReason> {
        self.finish_reason.as_ref()
    }

    fn finish(&mut self) -> ModelReply {
        let slots = std::mem::take(&mut self.slots);
        for (_, slot) in slots {
            self.finish_slot(slot);
        }
        let content = std::mem::take(&mut self.content);
        let calls = std::mem::take(&mut self.calls);
        let native_blocks = std::mem::take(&mut self.native_blocks);
        let finish_reason = self.finish_reason.take();
        let usage = match (self.input_tokens, self.output_tokens) {
            (Some(input), Some(output)) => {
                let prompt = input
                    .saturating_add(self.cache_create.unwrap_or(0))
                    .saturating_add(self.cache_read.unwrap_or(0));
                Some(Usage {
                    prompt_tokens: prompt,
                    completion_tokens: output,
                    total_tokens: Some(prompt.saturating_add(output)),
                    cached_tokens: self.cache_read,
                    cache_write_tokens: self.cache_create,
                })
            }
            _ => None,
        };
        build_reply(
            content,
            calls,
            native_blocks,
            "anthropic",
            finish_reason,
            usage,
        )
    }
}

/// Streaming Anthropic Messages provider.
pub struct AnthropicProvider {
    config: ProviderConfig,
    client: Client,
    redactor: Redactor,
}

impl AnthropicProvider {
    pub fn new(config: ProviderConfig) -> Result<Self, ProviderError> {
        let redactor = Redactor::new(collect_secrets(&config));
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
}

impl ChatProvider for AnthropicProvider {
    fn complete_turn<'a>(
        &'a self,
        request: &'a ChatRequest,
        cancel: &'a CancellationToken,
        on_delta: &'a mut dyn FnMut(StreamDelta),
    ) -> Pin<Box<dyn Future<Output = Result<ModelReply, ProviderError>> + 'a>> {
        Box::pin(async move {
            if self.config.model.trim().is_empty() {
                return Err(ProviderError::failed(
                    "No model selected. Run /model to choose one.",
                ));
            }
            let url = anthropic_messages_url(&self.config.base_url)
                .map_err(|err| fail(&self.redactor, err))?;
            let headers = build_headers(&self.config).map_err(|err| fail(&self.redactor, err))?;
            let body = build_body(&self.config, request);
            let mut parser = AnthropicParser::default();
            send_and_read(
                &self.config,
                &self.client,
                &self.redactor,
                url,
                headers,
                &body,
                cancel,
                "message_stop",
                &mut parser,
                on_delta,
            )
            .await
        })
    }
}
