//! Google Gemini native (`POST {base}/models/{model}:streamGenerateContent?alt=sse`) adapter.
//!
//! Level-based thinking (`thinkingLevel`), v1beta schema sanitization, `functionResponse` name
//! resolution by `tool_call_id`, native thinking config, `native_reasoning` thought replay and
//! `functionCall` `thoughtSignature` round-tripping through `ToolCall.extra_content`.

use std::collections::HashMap;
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

const OWNED_BODY: [&str; 7] = [
    "model",
    "messages",
    "tools",
    "stream",
    "contents",
    "systemInstruction",
    "system_instruction",
];

const CONTENT_FILTER_REASONS: [&str; 9] = [
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
    "MODEL_ARMOR",
];

/// `encodeURIComponent` for one path segment.
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        let unreserved = byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            );
        if unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn set_query_param(url: &mut Url, key: &str, value: &str) {
    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut replaced = false;
    for (existing_key, existing_value) in url.query_pairs() {
        if existing_key == key {
            if !replaced {
                pairs.push((key.to_string(), value.to_string()));
                replaced = true;
            }
        } else {
            pairs.push((existing_key.into_owned(), existing_value.into_owned()));
        }
    }
    if !replaced {
        pairs.push((key.to_string(), value.to_string()));
    }
    let mut query = url.query_pairs_mut();
    query.clear().extend_pairs(pairs);
}

/// `geminiStreamUrl(baseUrl, model)`: drop one trailing `/models[/<id>]`, strip any leading
/// `models/` from the model, append `/models/<encoded model>:streamGenerateContent`, and set
/// `alt=sse` while preserving existing query parameters.
pub fn gemini_stream_url(base_url: &str, model: &str) -> Result<Url, String> {
    let mut url = parse_base_url(base_url)?;
    let mut path = url.path().trim_end_matches('/').to_string();
    if let Some(position) = path.rfind("/models") {
        let tail = &path[position + "/models".len()..];
        let is_models_endpoint = tail.is_empty()
            || tail
                .strip_prefix('/')
                .is_some_and(|rest| !rest.is_empty() && !rest.contains('/'));
        if is_models_endpoint {
            path.truncate(position);
        }
    }
    let path = path.trim_end_matches('/');
    let clean_model = model.trim().trim_start_matches("models/");
    let new_path = format!(
        "{path}/models/{}:streamGenerateContent",
        encode_uri_component(clean_model)
    );
    url.set_path(&new_path);
    set_query_param(&mut url, "alt", "sse");
    url.set_fragment(None);
    Ok(url)
}

/// Default Gemini headers; profile headers win case-insensitively.
pub fn build_headers(config: &ProviderConfig) -> Result<HeaderMap, String> {
    build_native_headers(
        config,
        &[("Content-Type", "application/json")],
        "Authorization",
    )
}

/// Strip `$schema` and `additionalProperties` recursively (Gemini v1beta rejects them).
pub fn sanitize_gemini_schema(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(sanitize_gemini_schema).collect()),
        Value::Object(object) => {
            let mut out = Map::new();
            for (key, item) in object {
                if key == "$schema" || key == "additionalProperties" {
                    continue;
                }
                out.insert(key.clone(), sanitize_gemini_schema(item));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn is_valid_gemini_thought_part(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    for key in object.keys() {
        if !matches!(
            key.as_str(),
            "thought" | "text" | "thoughtSignature" | "thought_signature"
        ) {
            return false;
        }
    }
    if object
        .get("thought")
        .is_some_and(|value| !value.is_boolean())
    {
        return false;
    }
    if object.get("text").is_some_and(|value| !value.is_string()) {
        return false;
    }
    if object
        .get("thoughtSignature")
        .is_some_and(|value| !value.is_string())
    {
        return false;
    }
    if object
        .get("thought_signature")
        .is_some_and(|value| !value.is_string())
    {
        return false;
    }
    let is_thought = object.get("thought").and_then(Value::as_bool) == Some(true);
    let has_signature = object
        .get("thoughtSignature")
        .and_then(Value::as_str)
        .is_some_and(|signature| !signature.is_empty())
        || object
            .get("thought_signature")
            .and_then(Value::as_str)
            .is_some_and(|signature| !signature.is_empty());
    if !is_thought && !has_signature {
        return false;
    }
    if !is_thought {
        if let Some(text) = object.get("text").and_then(Value::as_str) {
            if !text.is_empty() {
                return false;
            }
        }
    }
    true
}

fn system_text(messages: &[Message]) -> String {
    messages
        .iter()
        .filter(|message| message.role == Role::System)
        .map(Message::content_text)
        .collect::<Vec<_>>()
        .join("\n\n")
}

struct Turn {
    role: &'static str,
    parts: Vec<Value>,
}

fn push_turn(turns: &mut Vec<Turn>, role: &'static str, parts: Vec<Value>) {
    if let Some(last) = turns.last_mut() {
        if last.role == role {
            last.parts.extend(parts);
            return;
        }
    }
    turns.push(Turn { role, parts });
}

fn translate(messages: &[Message], tools: &[ToolSchema]) -> (String, Vec<Turn>, Vec<Value>) {
    let mut tool_names: HashMap<String, String> = HashMap::new();
    for message in messages {
        if message.role != Role::Assistant {
            continue;
        }
        for call in message.tool_calls() {
            if !call.id.is_empty() {
                tool_names.insert(call.id.clone(), call.function.name.clone());
            }
        }
    }
    let mut contents: Vec<Turn> = Vec::new();
    for message in messages {
        match message.role {
            Role::System => continue,
            Role::User => {
                push_turn(
                    &mut contents,
                    "user",
                    vec![json!({ "text": message.content_text() })],
                );
            }
            Role::Tool => {
                let id = message.tool_call_id.as_deref();
                let name = id
                    .and_then(|id| tool_names.get(id))
                    .cloned()
                    .unwrap_or_else(|| "tool".to_string());
                let mut function_response = Map::new();
                if let Some(id) = id.filter(|id| !id.is_empty()) {
                    function_response.insert("id".into(), json!(id));
                }
                function_response.insert("name".into(), json!(name));
                function_response.insert(
                    "response".into(),
                    json!({ "output": message.content_text() }),
                );
                push_turn(
                    &mut contents,
                    "user",
                    vec![json!({ "functionResponse": function_response })],
                );
            }
            Role::Assistant => {
                let mut parts: Vec<Value> = Vec::new();
                for raw in replay_native_blocks(message, "gemini") {
                    if is_valid_gemini_thought_part(raw) {
                        parts.push(raw.clone());
                    }
                }
                if let Some(content) = &message.content {
                    if !content.is_empty() {
                        parts.push(json!({ "text": content }));
                    }
                }
                for call in message.tool_calls() {
                    let mut function_call = Map::new();
                    if !call.id.is_empty() {
                        function_call.insert("id".into(), json!(call.id));
                    }
                    function_call.insert("name".into(), json!(call.function.name));
                    function_call.insert("args".into(), parse_tool_args(&call.function.arguments));
                    // Gemini 3+ thought signature travels on the `functionCall` part itself.
                    let signature = call
                        .extra_content
                        .as_ref()
                        .and_then(Value::as_object)
                        .and_then(|extra| extra.get("google"))
                        .and_then(Value::as_object)
                        .and_then(|google| google.get("thought_signature"))
                        .and_then(Value::as_str)
                        .filter(|signature| !signature.is_empty());
                    let mut part = Map::new();
                    part.insert("functionCall".into(), Value::Object(function_call));
                    if let Some(signature) = signature {
                        part.insert("thoughtSignature".into(), json!(signature));
                    }
                    parts.push(Value::Object(part));
                }
                if !parts.is_empty() {
                    push_turn(&mut contents, "model", parts);
                }
            }
        }
    }
    if contents.first().is_some_and(|turn| turn.role == "model") {
        contents.insert(
            0,
            Turn {
                role: "user",
                parts: vec![json!({ "text": " " })],
            },
        );
    }
    let declarations = tools
        .iter()
        .map(|tool| {
            json!({
                "name": tool.name,
                "description": tool.description,
                "parameters": sanitize_gemini_schema(&tool.parameters),
            })
        })
        .collect();
    (system_text(messages), contents, declarations)
}

fn thinking_config(effort: Option<&str>) -> Option<Value> {
    let level = effort.map(str::trim).filter(|level| !level.is_empty())?;
    let level = level.to_ascii_lowercase();
    if level == "default" {
        return None;
    }
    if level == "none" {
        return Some(json!({ "thinkingBudget": 0 }));
    }
    let mapped = match level.as_str() {
        "minimal" => "MINIMAL",
        "low" => "LOW",
        "medium" => "MEDIUM",
        _ => "HIGH",
    };
    Some(json!({
        "thinkingLevel": mapped,
        "includeThoughts": true,
    }))
}

/// Build the Gemini `streamGenerateContent` request body.
pub fn build_body(config: &ProviderConfig, request: &ChatRequest) -> Value {
    let (system, contents, declarations) = translate(&request.messages, &request.tools);
    let mut body = Map::new();
    if !system.is_empty() {
        body.insert(
            "systemInstruction".into(),
            json!({ "parts": [{ "text": system }] }),
        );
    }
    if !declarations.is_empty() {
        body.insert(
            "tools".into(),
            json!([{ "functionDeclarations": declarations }]),
        );
    }
    body.insert(
        "contents".into(),
        Value::Array(
            contents
                .into_iter()
                .map(|turn| {
                    json!({
                        "role": turn.role,
                        "parts": turn.parts,
                    })
                })
                .collect(),
        ),
    );
    body.insert(
        "generationConfig".into(),
        json!({ "maxOutputTokens": MAX_TOKENS }),
    );

    apply_extra_body(&mut body, &config.extra_body, &OWNED_BODY);
    if let Some(thinking) = thinking_config(config.reasoning_effort.as_deref()) {
        // Active `/thinking` wins `thinkingConfig` even when extra_body replaced or nulled generationConfig.
        body.remove("generation_config");
        let mut base_generation = body
            .get("generationConfig")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        base_generation.remove("thinking_config");
        base_generation.insert("thinkingConfig".into(), thinking);
        body.insert("generationConfig".into(), Value::Object(base_generation));
    }
    Value::Object(body)
}

#[derive(Default)]
struct GeminiParser {
    content: String,
    native_blocks: Vec<Value>,
    calls: Vec<ToolCall>,
    finish_reason: Option<FinishReason>,
    ended: bool,
    prompt_tokens: Option<u64>,
    completion_tokens: Option<u64>,
    total_tokens: Option<u64>,
    cached_tokens: Option<u64>,
}

impl StreamParser for GeminiParser {
    fn process_value(
        &mut self,
        _event: Option<&str>,
        value: &Value,
        on_delta: &mut dyn FnMut(StreamDelta),
    ) -> Result<(), String> {
        let object = value
            .as_object()
            .ok_or_else(|| "malformed SSE chunk: expected a JSON object".to_string())?;
        if let Some(error) = object.get("error").filter(|error| !error.is_null()) {
            return Err(provider_error_text(error));
        }
        if let Some(usage) = object.get("usageMetadata").and_then(Value::as_object) {
            if let Some(value) = finite_u64(usage.get("promptTokenCount")) {
                self.prompt_tokens = Some(value);
            }
            let candidates = finite_u64(usage.get("candidatesTokenCount"));
            let thoughts = finite_u64(usage.get("thoughtsTokenCount"));
            if candidates.is_some() || thoughts.is_some() {
                self.completion_tokens = Some(
                    candidates
                        .unwrap_or(0)
                        .saturating_add(thoughts.unwrap_or(0)),
                );
            }
            if let Some(value) = finite_u64(usage.get("totalTokenCount")) {
                self.total_tokens = Some(value);
            }
            if let Some(value) = finite_u64(usage.get("cachedContentTokenCount")) {
                self.cached_tokens = Some(value);
            }
        }
        if object
            .get("promptFeedback")
            .and_then(Value::as_object)
            .and_then(|feedback| feedback.get("blockReason"))
            .and_then(Value::as_str)
            .is_some_and(|reason| !reason.is_empty() && reason != "BLOCK_REASON_UNSPECIFIED")
        {
            self.ended = true;
            self.finish_reason = Some(FinishReason::ContentFilter);
        }

        let Some(candidate) = object
            .get("candidates")
            .and_then(Value::as_array)
            .and_then(|candidates| candidates.first())
            .and_then(Value::as_object)
        else {
            return Ok(());
        };
        let empty_parts: Vec<Value> = Vec::new();
        let parts = candidate
            .get("content")
            .and_then(Value::as_object)
            .and_then(|content| content.get("parts"))
            .and_then(Value::as_array)
            .unwrap_or(&empty_parts);
        for part in parts {
            let Some(part) = part.as_object() else {
                continue;
            };
            if part.get("thought").and_then(Value::as_bool) == Some(true) {
                self.native_blocks.push(Value::Object(part.clone()));
                if let Some(text) = part.get("text").and_then(Value::as_str) {
                    if !text.is_empty() {
                        on_delta(StreamDelta::Reasoning(text.to_string()));
                    }
                }
                continue;
            }
            if let Some(function_call) = part.get("functionCall").and_then(Value::as_object) {
                let id = function_call
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let name = function_call
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let args = match function_call.get("args") {
                    Some(Value::Null) | None => json!({}),
                    Some(value) => value.clone(),
                };
                let arguments = serde_json::to_string(&args).unwrap_or_else(|_| "{}".to_string());
                let mut call = ToolCall::new(id, name, arguments);
                if let Some(signature) = part.get("thoughtSignature").and_then(Value::as_str) {
                    call.extra_content = Some(json!({
                        "google": { "thought_signature": signature }
                    }));
                }
                self.calls.push(call);
                continue;
            }
            if let Some(text) = part.get("text").and_then(Value::as_str) {
                if !text.is_empty() {
                    self.content.push_str(text);
                    on_delta(StreamDelta::Text(text.to_string()));
                }
                if let Some(signature) = part.get("thoughtSignature").and_then(Value::as_str) {
                    self.native_blocks
                        .push(json!({ "text": "", "thoughtSignature": signature }));
                }
                continue;
            }
            if part
                .get("thoughtSignature")
                .and_then(Value::as_str)
                .is_some()
            {
                self.native_blocks.push(Value::Object(part.clone()));
            }
        }
        if let Some(reason) = candidate
            .get("finishReason")
            .and_then(Value::as_str)
            .filter(|reason| !reason.is_empty() && *reason != "FINISH_REASON_UNSPECIFIED")
        {
            self.ended = true;
            self.finish_reason = Some(if reason == "STOP" {
                if self.calls.is_empty() {
                    FinishReason::Stop
                } else {
                    FinishReason::ToolCalls
                }
            } else if reason == "MAX_TOKENS" {
                FinishReason::Length
            } else if CONTENT_FILTER_REASONS.contains(&reason) {
                FinishReason::ContentFilter
            } else {
                FinishReason::from_wire(&reason.to_ascii_lowercase())
            });
        }
        Ok(())
    }

    fn is_ended(&self) -> bool {
        self.ended
    }

    fn finish(&mut self) -> ModelReply {
        let content = std::mem::take(&mut self.content);
        let calls = std::mem::take(&mut self.calls);
        let native_blocks = std::mem::take(&mut self.native_blocks);
        let finish_reason = self.finish_reason.take();
        let usage = match (self.prompt_tokens, self.completion_tokens) {
            (Some(prompt), Some(completion)) => Some(Usage {
                prompt_tokens: prompt,
                completion_tokens: completion,
                total_tokens: self.total_tokens,
                cached_tokens: self.cached_tokens,
                cache_write_tokens: None,
            }),
            _ => None,
        };
        build_reply(
            content,
            calls,
            native_blocks,
            "gemini",
            finish_reason,
            usage,
        )
    }
}

/// Streaming Gemini native provider.
pub struct GeminiProvider {
    config: ProviderConfig,
    client: Client,
    redactor: Redactor,
}

impl GeminiProvider {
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

impl ChatProvider for GeminiProvider {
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
            let url = gemini_stream_url(&self.config.base_url, &self.config.model)
                .map_err(|err| fail(&self.redactor, err))?;
            let headers = build_headers(&self.config).map_err(|err| fail(&self.redactor, err))?;
            let body = build_body(&self.config, request);
            let mut parser = GeminiParser::default();
            send_and_read(
                &self.config,
                &self.client,
                &self.redactor,
                url,
                headers,
                &body,
                cancel,
                "a finishReason",
                &mut parser,
                on_delta,
            )
            .await
        })
    }
}
