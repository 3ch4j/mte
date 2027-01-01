mod common;

use common::{FakeServer, ResponseSpec, dummy_key, request, sse_data, tool_schema};
use serde_json::json;
use tokio_util::sync::CancellationToken;
use xlr_core::{
    ChatProvider, ChatRequest, FinishReason, Message, ModelReply, Protocol, ProviderError,
    StreamDelta, ToolCall,
};
use xlr_providers::gemini::{build_body, build_headers, sanitize_gemini_schema};
use xlr_providers::{GeminiProvider, ProviderConfig, gemini_stream_url};

fn config(server: &FakeServer, model: &str) -> ProviderConfig {
    let mut config = ProviderConfig::new(server.base_url(), dummy_key("gemini"), model);
    config.protocol = Protocol::Gemini;
    config.max_retries = 0;
    config.retry_base_delay_ms = 1;
    config.retry_max_delay_ms = 5;
    config
}

async fn run_turn(
    provider: &GeminiProvider,
    request: &ChatRequest,
) -> (Result<ModelReply, ProviderError>, Vec<StreamDelta>) {
    let mut deltas = Vec::new();
    let result = provider
        .complete_turn(request, &CancellationToken::new(), &mut |delta| {
            deltas.push(delta)
        })
        .await;
    (result, deltas)
}

#[test]
fn gemini_stream_url_variants() {
    assert_eq!(
        gemini_stream_url("http://h/v1beta", "gemini-pro")
            .unwrap()
            .as_str(),
        "http://h/v1beta/models/gemini-pro:streamGenerateContent?alt=sse"
    );
    assert_eq!(
        gemini_stream_url("http://h/v1beta/", "models/gemini-pro")
            .unwrap()
            .as_str(),
        "http://h/v1beta/models/gemini-pro:streamGenerateContent?alt=sse"
    );
    assert_eq!(
        gemini_stream_url("http://h/v1beta/models/gemini-old", "gemini-new")
            .unwrap()
            .as_str(),
        "http://h/v1beta/models/gemini-new:streamGenerateContent?alt=sse"
    );
    assert_eq!(
        gemini_stream_url("http://h/v1beta?api-version=2", "gemini-pro")
            .unwrap()
            .as_str(),
        "http://h/v1beta/models/gemini-pro:streamGenerateContent?api-version=2&alt=sse"
    );
    assert_eq!(
        gemini_stream_url("http://h/v1beta?alt=json&x=1", "gemini-pro")
            .unwrap()
            .as_str(),
        "http://h/v1beta/models/gemini-pro:streamGenerateContent?alt=sse&x=1"
    );
    assert_eq!(
        gemini_stream_url("http://h/v1beta", "publishers/google/gemini")
            .unwrap()
            .as_str(),
        "http://h/v1beta/models/publishers%2Fgoogle%2Fgemini:streamGenerateContent?alt=sse"
    );
    assert_eq!(
        gemini_stream_url("http://h", "gemini-pro")
            .unwrap()
            .as_str(),
        "http://h/models/gemini-pro:streamGenerateContent?alt=sse"
    );
    assert!(gemini_stream_url("ftp://h/v1beta", "m").is_err());
    assert!(gemini_stream_url("not a url", "m").is_err());
}

#[tokio::test]
async fn streams_text_usage_and_sends_sanitized_body() {
    let secret = dummy_key("gemini");
    let server = FakeServer::start(Box::new(|_req, _| {
        let emoji = sse_data(&json!({
            "candidates": [{"content": {"parts": [{"text": "🚀"}]}}]
        }));
        let emoji_pos = emoji
            .windows(4)
            .position(|window| window == "🚀".as_bytes())
            .unwrap();
        let cut = emoji_pos + 2;
        ResponseSpec::sse(vec![
            sse_data(&json!({
                "candidates": [{"content": {"parts": [{"text": "Hel"}]}}]
            })),
            sse_data(&json!({
                "candidates": [{"content": {"parts": [{"text": "lo "}]}}]
            })),
            emoji[..cut].to_vec(),
            emoji[cut..].to_vec(),
            sse_data(&json!({
                "candidates": [{
                    "content": {"parts": []},
                    "finishReason": "STOP"
                }],
                "usageMetadata": {
                    "promptTokenCount": 9,
                    "candidatesTokenCount": 4,
                    "thoughtsTokenCount": 2,
                    "totalTokenCount": 15,
                    "cachedContentTokenCount": 3
                }
            })),
        ])
    }));
    let mut config = config(&server, "gemini-test-model");
    config.reasoning_effort = Some("high".into());
    config.extra_body.insert("temperature".into(), json!(0.3));
    let provider = GeminiProvider::new(config).unwrap();
    let req = request(
        vec![Message::system("sys"), Message::user("hi")],
        vec![tool_schema(
            "read",
            "Read a file",
            json!({
                "$schema": "http://json-schema.org/draft-07/schema#",
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "path": {
                        "type": "string",
                        "additionalProperties": {"type": "string"}
                    }
                }
            }),
        )],
    );
    let (result, deltas) = run_turn(&provider, &req).await;
    let reply = result.unwrap();
    assert_eq!(reply.message.content.as_deref(), Some("Hello 🚀"));
    assert_eq!(reply.finish_reason, Some(FinishReason::Stop));
    let usage = reply.usage.unwrap();
    assert_eq!(usage.prompt_tokens, 9);
    assert_eq!(usage.completion_tokens, 6);
    assert_eq!(usage.total_tokens, Some(15));
    assert_eq!(usage.cached_tokens, Some(3));
    assert_eq!(usage.cache_write_tokens, None);
    assert!(deltas.contains(&StreamDelta::Text("Hel".into())));
    assert!(deltas.contains(&StreamDelta::Text("🚀".into())));

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let sent = &requests[0];
    assert_eq!(
        sent.path,
        "/v1/models/gemini-test-model:streamGenerateContent?alt=sse"
    );
    assert_eq!(
        sent.headers.get("authorization").map(String::as_str),
        Some(format!("Bearer {secret}").as_str())
    );
    assert_eq!(
        sent.headers.get("content-type").map(String::as_str),
        Some("application/json")
    );
    assert_eq!(sent.body["systemInstruction"]["parts"][0]["text"], "sys");
    assert_eq!(sent.body["contents"][0]["role"], "user");
    assert_eq!(sent.body["contents"][0]["parts"][0]["text"], "hi");
    assert_eq!(
        sent.body["tools"][0]["functionDeclarations"][0]["name"],
        "read"
    );
    let parameters = &sent.body["tools"][0]["functionDeclarations"][0]["parameters"];
    assert!(parameters.get("$schema").is_none());
    assert!(parameters.get("additionalProperties").is_none());
    assert!(
        parameters["properties"]["path"]
            .get("additionalProperties")
            .is_none()
    );
    assert_eq!(sent.body["generationConfig"]["maxOutputTokens"], 64000);
    assert_eq!(
        sent.body["generationConfig"]["thinkingConfig"]["thinkingLevel"],
        "HIGH"
    );
    assert_eq!(
        sent.body["generationConfig"]["thinkingConfig"]["includeThoughts"],
        true
    );
    assert_eq!(sent.body["temperature"], 0.3);
}

#[tokio::test]
async fn streams_thoughts_function_calls_and_replays_thought_signatures() {
    let server = FakeServer::start(Box::new(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![sse_data(&json!({
                "candidates": [{
                    "content": {"parts": [
                        {"thought": true, "text": "plan"},
                        {
                            "functionCall": {
                                "id": "call_1",
                                "name": "read",
                                "args": {"path": "a.txt"}
                            },
                            "thoughtSignature": "sig-fc"
                        },
                        {"text": "answer", "thoughtSignature": "sig-text"}
                    ]},
                    "finishReason": "STOP"
                }],
                "usageMetadata": {"promptTokenCount": 3, "candidatesTokenCount": 2}
            }))])
        } else {
            ResponseSpec::sse(vec![sse_data(&json!({
                "candidates": [{
                    "content": {"parts": [{"text": "done"}]},
                    "finishReason": "STOP"
                }]
            }))])
        }
    }));
    let provider = GeminiProvider::new(config(&server, "gemini-test-model")).unwrap();
    let tools = vec![tool_schema(
        "read",
        "Read a file",
        json!({"type": "object", "properties": {"path": {"type": "string"}}}),
    )];
    let (result, deltas) = run_turn(
        &provider,
        &request(vec![Message::user("read")], tools.clone()),
    )
    .await;
    let reply = result.unwrap();
    assert_eq!(reply.message.content.as_deref(), Some("answer"));
    assert_eq!(reply.finish_reason, Some(FinishReason::ToolCalls));
    assert!(deltas.contains(&StreamDelta::Reasoning("plan".into())));
    assert!(deltas.contains(&StreamDelta::Text("answer".into())));
    let calls = reply.message.tool_calls.clone().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].id, "call_1");
    assert_eq!(calls[0].function.name, "read");
    assert_eq!(calls[0].function.arguments, "{\"path\":\"a.txt\"}");
    assert_eq!(
        calls[0].extra_content.as_ref().unwrap()["google"]["thought_signature"],
        "sig-fc"
    );
    let native = reply.message.native_reasoning.clone().unwrap();
    assert_eq!(native["protocol"], "gemini");
    let blocks = native["blocks"].as_array().unwrap();
    assert_eq!(blocks[0]["thought"], true);
    assert_eq!(blocks[0]["text"], "plan");
    // The functionCall signature belongs on the ToolCall, never as a sibling native block.
    assert!(
        blocks
            .iter()
            .all(|block| block["thoughtSignature"] != "sig-fc")
    );
    assert!(
        blocks
            .iter()
            .any(|block| block["thoughtSignature"] == "sig-text" && block["text"] == "")
    );

    let history = vec![
        Message::user("read"),
        reply.message.clone(),
        Message::tool("call_1", "file body"),
    ];
    let (result, _) = run_turn(&provider, &request(history, tools)).await;
    assert_eq!(result.unwrap().message.content.as_deref(), Some("done"));
    let requests = server.requests();
    let body = &requests[1].body;
    let contents = body["contents"].as_array().unwrap();
    assert_eq!(contents.len(), 3);
    assert_eq!(contents[0]["role"], "user");
    assert_eq!(contents[1]["role"], "model");
    let model_parts = contents[1]["parts"].as_array().unwrap();
    assert!(
        model_parts
            .iter()
            .any(|part| part["thought"] == true && part["text"] == "plan")
    );
    // thoughtSignature is attached to the functionCall part itself, not a sibling part.
    assert!(
        model_parts
            .iter()
            .all(|part| !(part["thoughtSignature"] == "sig-fc"
                && part.get("functionCall").is_none()))
    );
    assert!(
        model_parts
            .iter()
            .any(|part| part["thoughtSignature"] == "sig-text" && part["text"] == "")
    );
    assert!(model_parts.iter().any(|part| part["text"] == "answer"));
    assert!(model_parts.iter().any(|part| {
        part["functionCall"]["id"] == "call_1"
            && part["functionCall"]["name"] == "read"
            && part["functionCall"]["args"] == json!({"path": "a.txt"})
            && part["thoughtSignature"] == "sig-fc"
    }));
    let response = contents[2]["parts"][0]["functionResponse"].clone();
    assert_eq!(response["id"], "call_1");
    assert_eq!(response["name"], "read");
    assert_eq!(response["response"]["output"], "file body");
}

#[tokio::test]
async fn streams_multiple_tool_calls_and_synthetic_id() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![sse_data(&json!({
            "candidates": [{
                "content": {"parts": [
                    {"functionCall": {"name": "read", "args": {"path": "a"}}},
                    {"functionCall": {"id": "call_2", "name": "write", "args": {"path": "b"}}}
                ]},
                "finishReason": "STOP"
            }]
        }))])
    }));
    let provider = GeminiProvider::new(config(&server, "gemini-test-model")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("go")], vec![])).await;
    let reply = result.unwrap();
    assert_eq!(reply.finish_reason, Some(FinishReason::ToolCalls));
    let calls = reply.message.tool_calls.unwrap();
    assert_eq!(calls.len(), 2);
    assert!(calls[0].id.starts_with("call_"));
    assert_eq!(calls[0].function.name, "read");
    assert_eq!(calls[0].function.arguments, "{\"path\":\"a\"}");
    assert_eq!(calls[1].id, "call_2");
    assert_eq!(calls[1].function.name, "write");
    assert!(calls[0].extra_content.is_none());
    assert!(calls[1].extra_content.is_none());
}

#[test]
fn body_thinking_schema_extra_body_and_function_response_resolution() {
    for (effort, expected) in [
        (None, None),
        (Some("default"), None),
        (Some("none"), Some(json!({"thinkingBudget": 0}))),
        (
            Some("minimal"),
            Some(json!({"thinkingLevel": "MINIMAL", "includeThoughts": true})),
        ),
        (
            Some("low"),
            Some(json!({"thinkingLevel": "LOW", "includeThoughts": true})),
        ),
        (
            Some("medium"),
            Some(json!({"thinkingLevel": "MEDIUM", "includeThoughts": true})),
        ),
        (
            Some("high"),
            Some(json!({"thinkingLevel": "HIGH", "includeThoughts": true})),
        ),
        (
            Some("xhigh"),
            Some(json!({"thinkingLevel": "HIGH", "includeThoughts": true})),
        ),
        (
            Some("max"),
            Some(json!({"thinkingLevel": "HIGH", "includeThoughts": true})),
        ),
    ] {
        let mut config = ProviderConfig::new("http://h/v1beta", dummy_key("gemini"), "m");
        config.reasoning_effort = effort.map(str::to_string);
        let body = build_body(&config, &request(vec![Message::user("hi")], vec![]));
        match expected {
            None => assert!(body["generationConfig"].get("thinkingConfig").is_none()),
            Some(value) => assert_eq!(body["generationConfig"]["thinkingConfig"], value),
        }
    }

    let mut config = ProviderConfig::new("http://h/v1beta", dummy_key("gemini"), "m");
    config.reasoning_effort = Some("medium".into());
    config.extra_body.insert(
        "generationConfig".into(),
        json!({"temperature": 0.5, "thinking_config": "drop"}),
    );
    config.extra_body.insert("contents".into(), json!("hijack"));
    let body = build_body(&config, &request(vec![Message::user("hi")], vec![]));
    assert_eq!(body["generationConfig"]["temperature"], 0.5);
    assert!(body["generationConfig"].get("thinking_config").is_none());
    assert_eq!(
        body["generationConfig"]["thinkingConfig"]["thinkingLevel"],
        "MEDIUM"
    );
    assert_eq!(body["contents"][0]["parts"][0]["text"], "hi");

    let mut nulled = ProviderConfig::new("http://h/v1beta", dummy_key("gemini"), "m");
    nulled.reasoning_effort = Some("none".into());
    nulled
        .extra_body
        .insert("generationConfig".into(), serde_json::Value::Null);
    let body = build_body(&nulled, &request(vec![Message::user("hi")], vec![]));
    assert_eq!(
        body["generationConfig"],
        json!({"thinkingConfig": {"thinkingBudget": 0}})
    );

    let sanitized = sanitize_gemini_schema(&json!({
        "$schema": "s",
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "items": {
                "type": "array",
                "items": {
                    "type": "object",
                    "$schema": "nested",
                    "additionalProperties": true,
                    "properties": {"x": {"type": "string"}}
                }
            }
        }
    }));
    assert_eq!(
        sanitized,
        json!({
            "type": "object",
            "properties": {
                "items": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {"x": {"type": "string"}}
                    }
                }
            }
        })
    );

    // Orphan tool result falls back to name "tool" and omitted empty id; foreign reasoning is skipped.
    let mut plain = ProviderConfig::new("http://h/v1beta", dummy_key("gemini"), "m");
    plain.reasoning_effort = None;
    let assistant = Message {
        role: xlr_core::Role::Assistant,
        content: Some("answer".into()),
        tool_calls: None,
        tool_call_id: None,
        reasoning_content: None,
        native_reasoning: Some(json!({
            "protocol": "anthropic",
            "blocks": [{"type": "thinking", "signature": "s"}]
        })),
    };
    let body = build_body(
        &plain,
        &request(
            vec![
                Message::system("sys"),
                Message::user("first"),
                Message::user("second"),
                assistant,
                Message::tool("", "orphan"),
            ],
            vec![],
        ),
    );
    assert_eq!(body["systemInstruction"]["parts"][0]["text"], "sys");
    let contents = body["contents"].as_array().unwrap();
    assert_eq!(contents.len(), 3);
    assert_eq!(contents[0]["role"], "user");
    assert_eq!(contents[0]["parts"].as_array().unwrap().len(), 2);
    assert_eq!(contents[1]["role"], "model");
    assert_eq!(contents[1]["parts"].as_array().unwrap().len(), 1);
    assert_eq!(contents[1]["parts"][0]["text"], "answer");
    assert_eq!(contents[2]["role"], "user");
    assert_eq!(contents[2]["parts"][0]["functionResponse"]["name"], "tool");
}

#[test]
fn orphan_tool_result_falls_back_to_tool_name_and_synthetic_id() {
    let key = dummy_key("gemini");
    let mut config = ProviderConfig::new("http://h/v1beta", key.clone(), "m");
    config.auth_header = Some("x-goog-api-key".into());
    config.auth_scheme = Some(String::new());
    let headers = build_headers(&config).unwrap();
    assert_eq!(
        headers.get("x-goog-api-key").unwrap().to_str().unwrap(),
        key
    );
    assert!(headers.get("authorization").is_none());
    let _ = build_headers(&ProviderConfig::new("http://h/v1beta", "", "m")).unwrap();

    let body = build_body(
        &config,
        &request(vec![Message::tool("call_1", "orphan")], vec![]),
    );
    let contents = body["contents"].as_array().unwrap();
    assert_eq!(contents.len(), 1);
    let response = &contents[0]["parts"][0]["functionResponse"];
    assert_eq!(response["id"], "call_1");
    assert_eq!(response["name"], "tool");
    assert_eq!(response["response"]["output"], "orphan");
    let call = ToolCall::new("call_1", "read", "{}");
    assert_eq!(call.kind, "function");
}

#[tokio::test]
async fn retries_429_and_503_but_not_500() {
    let transient = FakeServer::start(Box::new(|_req, index| match index {
        0 => ResponseSpec::raw(429, "text/plain", "rate limited").with_header("Retry-After", "0"),
        1 => ResponseSpec::raw(503, "text/plain", "unavailable"),
        _ => ResponseSpec::sse(vec![sse_data(&json!({
            "candidates": [{
                "content": {"parts": [{"text": "recovered"}]},
                "finishReason": "STOP"
            }]
        }))]),
    }));
    let mut transient_config = config(&transient, "gemini-test-model");
    transient_config.max_retries = 3;
    let provider = GeminiProvider::new(transient_config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    assert_eq!(
        result.unwrap().message.content.as_deref(),
        Some("recovered")
    );
    assert_eq!(transient.request_count(), 3);

    let deterministic = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::raw(500, "text/plain", "deterministic bug")
    }));
    let mut deterministic_config = config(&deterministic, "gemini-test-model");
    deterministic_config.max_retries = 3;
    let provider = GeminiProvider::new(deterministic_config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    assert!(result.unwrap_err().to_string().contains("HTTP 500"));
    assert_eq!(deterministic.request_count(), 1);
}

#[tokio::test]
async fn truncated_stream_and_non_sse_are_rejected() {
    let truncated = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![sse_data(&json!({
            "candidates": [{"content": {"parts": [{"text": "partial"}]}}]
        }))])
    }));
    let provider = GeminiProvider::new(config(&truncated, "gemini-test-model")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    let error = result.unwrap_err().to_string();
    assert!(
        error.contains("Stream ended before a finishReason"),
        "{error}"
    );
    assert!(error.contains("cut off"), "{error}");

    let secret = dummy_key("gemini");
    let secret_clone = secret.clone();
    let non_sse = FakeServer::start(Box::new(move |_req, _| {
        ResponseSpec::raw(
            200,
            "text/plain",
            &format!("plain page echoing {secret_clone}"),
        )
    }));
    let provider = GeminiProvider::new(config(&non_sse, "gemini-test-model")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("Response is not an SSE stream"), "{error}");
    assert!(!error.contains(&secret), "{error}");
    assert!(error.contains("[redacted]"), "{error}");
}

#[tokio::test]
async fn http_error_body_and_url_secrets_redacted_before_clip() {
    let api_key = dummy_key("gemini");
    let url_secret = dummy_key("url");
    let prefix = format!("url https://example.invalid/v1?api_key={url_secret} ");
    let pad = 480usize.saturating_sub(prefix.chars().count());
    let body = format!(
        "\u{1b}[31m{prefix}{} {api_key}\u{1b}[0m\u{07}",
        "x".repeat(pad)
    );
    let server = FakeServer::start(Box::new(move |_req, _| {
        ResponseSpec::raw(401, "text/plain", &body)
    }));
    let base = format!(
        "{}/v1beta?api_key={url_secret}",
        server.origin_url().replace("http://", "http://user:pass@")
    );
    let mut config = ProviderConfig::new(base, api_key.clone(), "gemini-test-model");
    config.protocol = Protocol::Gemini;
    config.max_retries = 0;
    let provider = GeminiProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("HTTP 401"), "{error}");
    assert!(!error.contains(&api_key), "{error}");
    assert!(!error.contains(&url_secret), "{error}");
    assert!(!error.contains("user:pass"), "{error}");
    assert!(error.contains("[redacted]"), "{error}");
    assert!(!error.contains('\u{1b}'));
    assert!(!error.contains('\u{07}'));
}
