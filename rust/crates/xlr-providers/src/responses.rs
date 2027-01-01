//! OpenAI Responses (`POST {base}/responses`) streaming adapter.
//!
//! Strictly stateless (`store: false`, full `input` every turn), with optional encrypted reasoning
//! replay and opt-in `prompt_cache_key` from the provider config.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;

use reqwest::header::HeaderMap;
use reqwest::{Client, Url};
use serde_json::{Map, Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::{
    ChatProvider, ChatRequest, FinishReason, Message, ModelReply, ProviderError, Role, StreamDelta,
    ToolSchema, Usage,
};

use crate::chat_completions::{MAX_TOKENS, ProviderConfig, collect_secrets};
use crate::redact::Redactor;
use crate::transport::{
    StreamParser, apply_extra_body, build_native_headers, build_reply, fail, finite_u64,
    parse_base_url, provider_error_text, replay_native_blocks, send_and_read,
};

const OWNED_BODY: [&str; 7] = [
    "model",
    "messages",
    "tools",
    "stream",
    "input",
    "store",
    "instructions",
];

/// `responsesUrl(baseUrl)`: drop one trailing `/responses` or `/chat/completions`, append `/responses`,
/// preserve subpaths and the query string, never add `/v1`.
pub fn responses_url(base_url: &str) -> Result<Url, String> {
    let mut url = parse_base_url(base_url)?;
    let mut path = url.path().trim_end_matches('/').to_string();
    if let Some(stripped) = path.strip_suffix("/responses") {
        path = stripped.trim_end_matches('/').to_string();
    } else if let Some(stripped) = path.strip_suffix("/chat/completions") {
        path = stripped.trim_end_matches('/').to_string();
    }
    if !path.ends_with("/responses") {
        path.push_str("/responses");
    }
    url.set_path(&path);
    url.set_fragment(None);
    Ok(url)
}

/// Default Responses headers; profile headers win case-insensitively.
pub fn build_headers(config: &ProviderConfig) -> Result<HeaderMap, String> {
    build_native_headers(
        config,
        &[("Content-Type", "application/json")],
        "Authorization",
    )
}

fn system_text(messages: &[Message]) -> String {
    messages
        .iter()
        .filter(|message| message.role == Role::System)
        .map(Message::content_text)
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn translate(messages: &[Message], tools: &[ToolSchema]) -> (String, Vec<Value>, Vec<Value>) {
    let mut input: Vec<Value> = Vec::new();
    for message in messages {
        match message.role {
            Role::System => continue,
            Role::User => {
                input.push(json!({
                    "type": "message",
                    "role": "user",
                    "content": [{ "type": "input_text", "text": message.content_text() }],
                }));
            }
            Role::Tool => {
                input.push(json!({
                    "type": "function_call_output",
                    "call_id": message.tool_call_id.as_deref().unwrap_or(""),
                    "output": message.content_text(),
                }));
            }
            Role::Assistant => {
                for raw in replay_native_blocks(message, "responses") {
                    let Some(object) = raw.as_object() else {
                        continue;
                    };
                    if object.get("type").and_then(Value::as_str) != Some("reasoning") {
                        continue;
                    }
                    let mut clean = object.clone();
                    clean.remove("status");
                    input.push(Value::Object(clean));
                }
                if let Some(content) = &message.content {
                    if !content.is_empty() {
                        input.push(json!({
                            "type": "message",
                            "role": "assistant",
                            "content": [{ "type": "output_text", "text": content }],
                        }));
                    }
                }
                for call in message.tool_calls() {
                    let arguments = if call.function.arguments.trim().is_empty() {
                        "{}".to_string()
                    } else {
                        call.function.arguments.clone()
                    };
                    input.push(json!({
                        "type": "function_call",
                        "call_id": call.id,
                        "name": call.function.name,
                        "arguments": arguments,
                    }));
                }
            }
        }
    }
    let mapped_tools = tools
        .iter()
        .map(|tool| {
            json!({
                "type": "function",
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.parameters,
            })
        })
        .collect();
    (system_text(messages), input, mapped_tools)
}

fn apply_reasoning(body: &mut Map<String, Value>, effort: Option<&str>) {
    let Some(level) = effort.map(str::trim).filter(|level| !level.is_empty()) else {
        return;
    };
    let level = level.to_ascii_lowercase();
    if level == "default" {
        return;
    }
    if level == "none" {
        body.insert("reasoning".into(), json!({ "effort": "none" }));
        if let Some(Value::Array(include)) = body.get("include") {
            let filtered: Vec<Value> = include
                .iter()
                .filter(|item| item.as_str() != Some("reasoning.encrypted_content"))
                .cloned()
                .collect();
            if filtered.is_empty() {
                body.remove("include");
            } else {
                body.insert("include".into(), Value::Array(filtered));
            }
        }
        return;
    }
    let mut reasoning = body
        .get("reasoning")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    reasoning.insert("effort".into(), json!(level));
    body.insert("reasoning".into(), Value::Object(reasoning));
    let mut include = match body.get("include").and_then(Value::as_array) {
        Some(existing) => existing.clone(),
        None => Vec::new(),
    };
    let marker = Value::String("reasoning.encrypted_content".to_string());
    if !include.iter().any(|item| item == &marker) {
        include.push(marker);
    }
    body.insert("include".into(), Value::Array(include));
}

/// Build the stateless Responses request body.
pub fn build_body(config: &ProviderConfig, request: &ChatRequest) -> Value {
    let (instructions, input, tools) = translate(&request.messages, &request.tools);
    let mut body = Map::new();
    body.insert("model".into(), json!(config.model));
    body.insert("stream".into(), json!(true));
    body.insert("store".into(), json!(false));
    body.insert("max_output_tokens".into(), json!(MAX_TOKENS));
    if !instructions.is_empty() {
        body.insert("instructions".into(), json!(instructions));
    }
    if !tools.is_empty() {
        body.insert("tools".into(), Value::Array(tools));
    }
    body.insert("input".into(), Value::Array(input));

    apply_extra_body(&mut body, &config.extra_body, &OWNED_BODY);
    if let Some(key) = config
        .prompt_cache_key
        .as_deref()
        .filter(|key| !key.is_empty())
    {
        body.insert("prompt_cache_key".into(), json!(key));
    }
    apply_reasoning(&mut body, config.reasoning_effort.as_deref());
    Value::Object(body)
}

struct CallEntry {
    output_index: Option<usize>,
    item_id: Option<String>,
    id: String,
    name: String,
    arguments: String,
    initial_arguments: Option<String>,
}

impl CallEntry {
    fn new(output_index: Option<usize>) -> Self {
        Self {
            output_index,
            item_id: None,
            id: String::new(),
            name: String::new(),
            arguments: String::new(),
            initial_arguments: None,
        }
    }
}

#[derive(Default)]
struct ResponsesParser {
    content: String,
    native_blocks: Vec<Value>,
    native_index: HashMap<String, usize>,
    calls: Vec<CallEntry>,
    finish_reason: Option<FinishReason>,
    ended: bool,
    usage: Option<Usage>,
    text_seen_ids: HashSet<String>,
    text_seen_indices: HashSet<usize>,
    saw_text_delta_anonymous: bool,
    reasoning_seen_ids: HashSet<String>,
    reasoning_seen_indices: HashSet<usize>,
    saw_reasoning_delta_anonymous: bool,
    reasoning_streamed: String,
}

fn index_of(object: &Map<String, Value>) -> Option<usize> {
    object
        .get("output_index")
        .and_then(Value::as_u64)
        .map(|value| value as usize)
}

impl ResponsesParser {
    fn find_call(
        &self,
        index: Option<usize>,
        item_id: Option<&str>,
        call_id: Option<&str>,
    ) -> Option<usize> {
        if let Some(item_id) = item_id.filter(|id| !id.is_empty()) {
            if let Some(pos) = self
                .calls
                .iter()
                .position(|entry| entry.item_id.as_deref() == Some(item_id) || entry.id == item_id)
            {
                return Some(pos);
            }
        }
        if let Some(call_id) = call_id.filter(|id| !id.is_empty()) {
            if let Some(pos) = self
                .calls
                .iter()
                .position(|entry| entry.id == call_id || entry.item_id.as_deref() == Some(call_id))
            {
                return Some(pos);
            }
        }
        let index = index?;
        let pos = self
            .calls
            .iter()
            .position(|entry| entry.output_index == Some(index))?;
        let candidate = &self.calls[pos];
        if let Some(call_id) = call_id.filter(|id| !id.is_empty()) {
            if !candidate.id.is_empty() && candidate.id != call_id {
                return None;
            }
        }
        if let Some(item_id) = item_id.filter(|id| !id.is_empty()) {
            if let Some(existing) = candidate.item_id.as_deref() {
                if existing != item_id {
                    return None;
                }
            }
        }
        Some(pos)
    }

    fn register_call(
        &mut self,
        index: Option<usize>,
        item_id: Option<&str>,
        call_id: Option<&str>,
    ) -> usize {
        if let Some(pos) = self.find_call(index, item_id, call_id) {
            let entry = &mut self.calls[pos];
            if let Some(item_id) = item_id.filter(|id| !id.is_empty()) {
                entry.item_id = Some(item_id.to_string());
            }
            if entry.id.is_empty() {
                if let Some(call_id) = call_id.filter(|id| !id.is_empty()) {
                    entry.id = call_id.to_string();
                }
            }
            if entry.output_index.is_none() && index.is_some() {
                entry.output_index = index;
            }
            return pos;
        }
        let mut entry = CallEntry::new(index);
        entry.item_id = item_id.filter(|id| !id.is_empty()).map(str::to_string);
        entry.id = call_id
            .filter(|id| !id.is_empty())
            .unwrap_or("")
            .to_string();
        self.calls.push(entry);
        self.calls.len() - 1
    }

    fn store_reasoning_item(&mut self, item: &Map<String, Value>) {
        let encrypted = item
            .get("encrypted_content")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty());
        let has_summary = item
            .get("summary")
            .and_then(Value::as_array)
            .is_some_and(|summary| !summary.is_empty());
        let id = item
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty());
        if !encrypted && !has_summary && id.is_none() {
            return;
        }
        let key = match id {
            Some(id) => format!("id:{id}"),
            None => serde_json::to_string(item).unwrap_or_default(),
        };
        let mut clean = item.clone();
        clean.remove("status");
        let value = Value::Object(clean);
        if let Some(&pos) = self.native_index.get(&key) {
            if let Some(slot) = self.native_blocks.get_mut(pos) {
                *slot = value;
            }
        } else {
            self.native_index.insert(key, self.native_blocks.len());
            self.native_blocks.push(value);
        }
    }

    fn parse_usage(&mut self, response: &Map<String, Value>) {
        let Some(usage) = response.get("usage").and_then(Value::as_object) else {
            return;
        };
        let Some(prompt) = finite_u64(usage.get("input_tokens")) else {
            return;
        };
        let Some(completion) = finite_u64(usage.get("output_tokens")) else {
            return;
        };
        let total_tokens = finite_u64(usage.get("total_tokens"));
        let cached_tokens = usage
            .get("input_tokens_details")
            .and_then(Value::as_object)
            .and_then(|details| finite_u64(details.get("cached_tokens")));
        self.usage = Some(Usage {
            prompt_tokens: prompt,
            completion_tokens: completion,
            total_tokens,
            cached_tokens,
            cache_write_tokens: None,
        });
    }
}

impl StreamParser for ResponsesParser {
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
        match event_type {
            "response.output_text.delta" => {
                if let Some(delta) = object.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        self.content.push_str(delta);
                        on_delta(StreamDelta::Text(delta.to_string()));
                        if let Some(id) = object.get("item_id").and_then(Value::as_str) {
                            if !id.is_empty() {
                                self.text_seen_ids.insert(id.to_string());
                            }
                        }
                        if let Some(index) = index_of(object) {
                            self.text_seen_indices.insert(index);
                        }
                        if object
                            .get("item_id")
                            .and_then(Value::as_str)
                            .is_none_or(str::is_empty)
                            && index_of(object).is_none()
                        {
                            self.saw_text_delta_anonymous = true;
                        }
                    }
                }
            }
            "response.reasoning_summary_text.delta" | "response.reasoning_text.delta" => {
                if let Some(delta) = object.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        self.reasoning_streamed.push_str(delta);
                        on_delta(StreamDelta::Reasoning(delta.to_string()));
                        if let Some(id) = object.get("item_id").and_then(Value::as_str) {
                            if !id.is_empty() {
                                self.reasoning_seen_ids.insert(id.to_string());
                            }
                        }
                        if let Some(index) = index_of(object) {
                            self.reasoning_seen_indices.insert(index);
                        }
                        if object
                            .get("item_id")
                            .and_then(Value::as_str)
                            .is_none_or(str::is_empty)
                            && index_of(object).is_none()
                        {
                            self.saw_reasoning_delta_anonymous = true;
                        }
                    }
                }
            }
            "response.output_item.added" => {
                let Some(item) = object.get("item").and_then(Value::as_object) else {
                    return Ok(());
                };
                match item.get("type").and_then(Value::as_str) {
                    Some("function_call") => {
                        let index = index_of(object);
                        let item_id = item.get("id").and_then(Value::as_str);
                        let call_id = item.get("call_id").and_then(Value::as_str);
                        let pos = self.register_call(index, item_id, call_id);
                        let entry = &mut self.calls[pos];
                        if let Some(call_id) = call_id.filter(|id| !id.is_empty()) {
                            if entry.id.is_empty() {
                                entry.id = call_id.to_string();
                            }
                        }
                        if entry.name.is_empty() {
                            if let Some(name) = item.get("name").and_then(Value::as_str) {
                                if !name.is_empty() {
                                    entry.name = name.to_string();
                                }
                            }
                        }
                        if let Some(arguments) = item.get("arguments").and_then(Value::as_str) {
                            if !arguments.is_empty() && entry.initial_arguments.is_none() {
                                entry.initial_arguments = Some(arguments.to_string());
                            }
                        }
                    }
                    Some("reasoning") => self.store_reasoning_item(item),
                    _ => {}
                }
            }
            "response.function_call_arguments.delta" => {
                if let Some(delta) = object.get("delta").and_then(Value::as_str) {
                    if !delta.is_empty() {
                        let index = index_of(object);
                        let item_id = object.get("item_id").and_then(Value::as_str);
                        let pos = match self.find_call(index, item_id, None) {
                            Some(pos) => pos,
                            None => self.register_call(index, item_id, None),
                        };
                        self.calls[pos].arguments.push_str(delta);
                    }
                }
            }
            "response.function_call_arguments.done" => {
                let index = index_of(object);
                let item_id = object.get("item_id").and_then(Value::as_str);
                if let Some(pos) = self.find_call(index, item_id, None) {
                    if self.calls[pos].arguments.is_empty() {
                        if let Some(arguments) = object.get("arguments").and_then(Value::as_str) {
                            self.calls[pos].arguments = arguments.to_string();
                        }
                    }
                }
            }
            "response.output_item.done" => {
                let Some(item) = object.get("item").and_then(Value::as_object) else {
                    return Ok(());
                };
                match item.get("type").and_then(Value::as_str) {
                    Some("function_call") => {
                        let index = index_of(object);
                        let item_id = item.get("id").and_then(Value::as_str);
                        let call_id = item.get("call_id").and_then(Value::as_str);
                        let pos = self.register_call(index, item_id, call_id);
                        let entry = &mut self.calls[pos];
                        if let Some(call_id) = call_id.filter(|id| !id.is_empty()) {
                            if entry.id.is_empty() {
                                entry.id = call_id.to_string();
                            }
                        }
                        if entry.name.is_empty() {
                            if let Some(name) = item.get("name").and_then(Value::as_str) {
                                entry.name = name.to_string();
                            }
                        }
                        if let Some(arguments) = item.get("arguments").and_then(Value::as_str) {
                            if !arguments.is_empty() {
                                entry.arguments = arguments.to_string();
                            }
                        }
                    }
                    Some("reasoning") => {
                        self.store_reasoning_item(item);
                        let mut parts: Vec<String> = Vec::new();
                        if let Some(summary) = item.get("summary").and_then(Value::as_array) {
                            for part in summary {
                                let Some(part) = part.as_object() else {
                                    continue;
                                };
                                if part.get("type").and_then(Value::as_str) == Some("summary_text")
                                {
                                    if let Some(text) = part.get("text").and_then(Value::as_str) {
                                        if !text.is_empty() {
                                            parts.push(text.to_string());
                                        }
                                    }
                                }
                            }
                        }
                        let summary_text = parts.join("\n");
                        if !summary_text.is_empty() {
                            let index = index_of(object);
                            let item_id = item.get("id").and_then(Value::as_str);
                            let consumed = item_id
                                .filter(|id| !id.is_empty())
                                .is_some_and(|id| self.reasoning_seen_ids.remove(id))
                                || index.is_some_and(|index| {
                                    self.reasoning_seen_indices.remove(&index)
                                })
                                || (self.saw_reasoning_delta_anonymous
                                    && self.reasoning_streamed.ends_with(&summary_text));
                            if !consumed {
                                self.reasoning_streamed.push_str(&summary_text);
                                on_delta(StreamDelta::Reasoning(summary_text));
                            }
                        }
                    }
                    Some("message") => {
                        let mut parts: Vec<String> = Vec::new();
                        if let Some(content) = item.get("content").and_then(Value::as_array) {
                            for part in content {
                                let Some(part) = part.as_object() else {
                                    continue;
                                };
                                if part.get("type").and_then(Value::as_str) == Some("output_text") {
                                    if let Some(text) = part.get("text").and_then(Value::as_str) {
                                        if !text.is_empty() {
                                            parts.push(text.to_string());
                                        }
                                    }
                                }
                            }
                        }
                        let text = parts.join("");
                        if !text.is_empty() {
                            let index = index_of(object);
                            let item_id = item.get("id").and_then(Value::as_str);
                            let consumed = item_id
                                .filter(|id| !id.is_empty())
                                .is_some_and(|id| self.text_seen_ids.remove(id))
                                || index.is_some_and(|index| self.text_seen_indices.remove(&index))
                                || (item_id.is_none_or(str::is_empty)
                                    && index.is_none()
                                    && self.saw_text_delta_anonymous
                                    && (self.content == text || self.content.ends_with(&text)));
                            if !consumed {
                                self.content.push_str(&text);
                                on_delta(StreamDelta::Text(text));
                            }
                        }
                    }
                    _ => {}
                }
            }
            "response.completed" | "response.incomplete" => {
                let empty = Map::new();
                let response = object
                    .get("response")
                    .and_then(Value::as_object)
                    .unwrap_or(&empty);
                let status = response.get("status").and_then(Value::as_str);
                if status == Some("failed") || status == Some("cancelled") {
                    let envelope = response
                        .get("error")
                        .cloned()
                        .unwrap_or_else(|| value.clone());
                    return Err(provider_error_text(&envelope));
                }
                if event_type == "response.incomplete" || status == Some("incomplete") {
                    let reason = response
                        .get("incomplete_details")
                        .and_then(Value::as_object)
                        .and_then(|details| details.get("reason"))
                        .and_then(Value::as_str)
                        .filter(|reason| !reason.is_empty());
                    self.finish_reason = Some(match reason {
                        Some("max_output_tokens") => FinishReason::Length,
                        Some("content_filter") => FinishReason::ContentFilter,
                        Some(other) => FinishReason::from_wire(other),
                        None => FinishReason::Length,
                    });
                } else {
                    self.finish_reason = Some(if self.calls.is_empty() {
                        FinishReason::Stop
                    } else {
                        FinishReason::ToolCalls
                    });
                }
                self.parse_usage(response);
                self.ended = true;
            }
            "response.failed" | "response.cancelled" | "error" => {
                let envelope = object
                    .get("error")
                    .or_else(|| {
                        object
                            .get("response")
                            .and_then(Value::as_object)
                            .and_then(|response| response.get("error"))
                    })
                    .cloned()
                    .unwrap_or_else(|| value.clone());
                return Err(provider_error_text(&envelope));
            }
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
        let entries = std::mem::take(&mut self.calls);
        let calls = entries
            .into_iter()
            .map(|entry| {
                let arguments = if entry.arguments.is_empty() {
                    entry.initial_arguments.unwrap_or_default()
                } else {
                    entry.arguments
                };
                xlr_core::ToolCall::new(entry.id, entry.name, arguments)
            })
            .collect();
        let content = std::mem::take(&mut self.content);
        let native_blocks = std::mem::take(&mut self.native_blocks);
        let finish_reason = self.finish_reason.take();
        build_reply(
            content,
            calls,
            native_blocks,
            "responses",
            finish_reason,
            self.usage.take(),
        )
    }
}

/// Streaming OpenAI Responses provider.
pub struct ResponsesProvider {
    config: ProviderConfig,
    client: Client,
    redactor: Redactor,
}

impl ResponsesProvider {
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

impl ChatProvider for ResponsesProvider {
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
            let url =
                responses_url(&self.config.base_url).map_err(|err| fail(&self.redactor, err))?;
            let headers = build_headers(&self.config).map_err(|err| fail(&self.redactor, err))?;
            let body = build_body(&self.config, request);
            let mut parser = ResponsesParser::default();
            send_and_read(
                &self.config,
                &self.client,
                &self.redactor,
                url,
                headers,
                &body,
                cancel,
                "response.completed",
                &mut parser,
                on_delta,
            )
            .await
        })
    }
}
