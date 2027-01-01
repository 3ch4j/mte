mod common;

use std::time::{Duration, Instant};

use common::{
    FakeServer, ResponseSpec, dummy_key, request, sse_data, sse_done, sse_event, tool_schema,
};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::{
    ChatProvider, ChatRequest, FinishReason, Message, ModelReply, Protocol, ProviderError, Role,
    StreamDelta, ToolCall, Usage,
};
use xlr_providers::anthropic::{build_body, build_headers};
use xlr_providers::{AnthropicProvider, ProviderConfig, anthropic_messages_url};

fn config(server: &FakeServer, model: &str) -> ProviderConfig {
    let mut config = ProviderConfig::new(server.base_url(), dummy_key("anthropic"), model);
    config.protocol = Protocol::Anthropic;
    config.max_retries = 0;
    config.retry_base_delay_ms = 1;
    config.retry_max_delay_ms = 5;
    config
}

async fn run_turn(
    provider: &AnthropicProvider,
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
fn anthropic_messages_url_variants() {
    assert_eq!(
        anthropic_messages_url("http://h/v1").unwrap().as_str(),
        "http://h/v1/messages"
    );
    assert_eq!(
        anthropic_messages_url("http://h").unwrap().as_str(),
        "http://h/messages"
    );
    assert_eq!(
        anthropic_messages_url("http://h/v1/messages/")
            .unwrap()
            .as_str(),
        "http://h/v1/messages"
    );
    assert_eq!(
        anthropic_messages_url("http://h/provider/v1/messages?api-version=2")
            .unwrap()
            .as_str(),
        "http://h/provider/v1/messages?api-version=2"
    );
    assert_eq!(
        anthropic_messages_url("https://h/v1/?x=1")
            .unwrap()
            .as_str(),
        "https://h/v1/messages?x=1"
    );
    assert!(anthropic_messages_url("ftp://h/v1").is_err());
    assert!(anthropic_messages_url("not a url").is_err());
}

#[tokio::test]
async fn streams_text_usage_and_sends_three_cache_breakpoints() {
    let secret = dummy_key("anthropic");
    let server = FakeServer::start(Box::new(|_req, _| {
        let emoji = sse_event(
            "content_block_delta",
            &json!({
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "🚀"}
            }),
        );
        let emoji_pos = emoji
            .windows(4)
            .position(|window| window == "🚀".as_bytes())
            .unwrap();
        let cut = emoji_pos + 2;
        ResponseSpec::sse(vec![
            sse_event(
                "message_start",
                &json!({
                    "type": "message_start",
                    "message": {
                        "usage": {
                            "input_tokens": 10,
                            "output_tokens": 1,
                            "cache_creation_input_tokens": 5,
                            "cache_read_input_tokens": 3
                        }
                    }
                }),
            ),
            sse_event(
                "content_block_start",
                &json!({
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": {"type": "text", "text": ""}
                }),
            ),
            sse_data(&json!({
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "Hello "}
            })),
            emoji[..cut].to_vec(),
            emoji[cut..].to_vec(),
            sse_event(
                "content_block_stop",
                &json!({"type": "content_block_stop", "index": 0}),
            ),
            sse_event(
                "message_delta",
                &json!({
                    "type": "message_delta",
                    "delta": {"stop_reason": "end_turn"},
                    "usage": {"output_tokens": 7}
                }),
            ),
            sse_event("message_stop", &json!({"type": "message_stop"})),
        ])
    }));
    let mut config = config(&server, "claude-test");
    config
        .headers
        .insert("Anthropic-Version".into(), "2024-01-01".into());
    config.headers.insert("X-Gateway".into(), "gw-value".into());
    let provider = AnthropicProvider::new(config).unwrap();
    let req = request(
        vec![Message::system("sys"), Message::user("hi")],
        vec![
            tool_schema(
                "read",
                "Read a file",
                json!({"type": "object", "properties": {"path": {"type": "string"}}}),
            ),
            tool_schema("write", "Write a file", json!({"type": "object"})),
        ],
    );
    let (result, deltas) = run_turn(&provider, &req).await;
    let reply = result.unwrap();
    assert_eq!(reply.message.content.as_deref(), Some("Hello 🚀"));
    assert_eq!(reply.finish_reason, Some(FinishReason::Stop));
    let usage = reply.usage.clone().unwrap();
    assert_eq!(usage.prompt_tokens, 18);
    assert_eq!(usage.completion_tokens, 7);
    assert_eq!(usage.total_tokens, Some(25));
    assert_eq!(usage.cached_tokens, Some(3));
    assert_eq!(usage.cache_write_tokens, Some(5));
    assert!(deltas.contains(&StreamDelta::Text("Hello ".into())));
    assert!(deltas.contains(&StreamDelta::Text("🚀".into())));

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let sent = &requests[0];
    assert_eq!(sent.path, "/v1/messages");
    assert_eq!(
        sent.headers.get("x-api-key").map(String::as_str),
        Some(secret.as_str())
    );
    assert!(!sent.headers.contains_key("authorization"));
    assert_eq!(
        sent.headers.get("anthropic-version").map(String::as_str),
        Some("2024-01-01")
    );
    assert_eq!(
        sent.headers.get("x-gateway").map(String::as_str),
        Some("gw-value")
    );
    assert_eq!(sent.body["model"], "claude-test");
    assert_eq!(sent.body["stream"], true);
    assert_eq!(sent.body["max_tokens"], 64000);
    assert_eq!(sent.body["system"][0]["type"], "text");
    assert_eq!(sent.body["system"][0]["text"], "sys");
    assert_eq!(sent.body["system"][0]["cache_control"]["type"], "ephemeral");
    assert_eq!(sent.body["tools"][1]["name"], "write");
    assert_eq!(sent.body["tools"][1]["cache_control"]["type"], "ephemeral");
    assert!(sent.body["tools"][0].get("cache_control").is_none());
    let messages = sent.body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 1);
    assert_eq!(messages[0]["role"], "user");
    assert_eq!(messages[0]["content"][0]["text"], "hi");
    assert_eq!(
        messages[0]["content"][0]["cache_control"]["type"],
        "ephemeral"
    );
    let cache_controls = sent.body.to_string().matches("\"cache_control\"").count();
    assert_eq!(cache_controls, 3);
}

#[tokio::test]
async fn default_anthropic_version_and_raw_api_key_header() {
    let secret = dummy_key("anthropic");
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![
            sse_event(
                "message_start",
                &json!({"type": "message_start", "message": {}}),
            ),
            sse_event(
                "content_block_start",
                &json!({
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": {"type": "text", "text": "ok"}
                }),
            ),
            sse_event(
                "content_block_stop",
                &json!({"type": "content_block_stop", "index": 0}),
            ),
            sse_event(
                "message_delta",
                &json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
            ),
            sse_event("message_stop", &json!({"type": "message_stop"})),
        ])
    }));
    let provider = AnthropicProvider::new(config(&server, "claude-test")).unwrap();
    let (result, deltas) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    assert_eq!(result.unwrap().message.content.as_deref(), Some("ok"));
    assert!(deltas.contains(&StreamDelta::Text("ok".into())));
    let requests = server.requests();
    assert_eq!(
        requests[0]
            .headers
            .get("anthropic-version")
            .map(String::as_str),
        Some("2023-06-01")
    );
    assert_eq!(
        requests[0].headers.get("x-api-key").map(String::as_str),
        Some(secret.as_str())
    );
}

#[tokio::test]
async fn streams_signed_thinking_tool_calls_and_replays_them() {
    let server = FakeServer::start(Box::new(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                sse_event(
                    "message_start",
                    &json!({
                        "type": "message_start",
                        "message": {"usage": {"input_tokens": 3, "output_tokens": 1}}
                    }),
                ),
                sse_event(
                    "content_block_start",
                    &json!({
                        "type": "content_block_start",
                        "index": 0,
                        "content_block": {"type": "thinking", "thinking": "", "signature": ""}
                    }),
                ),
                sse_event(
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "thinking_delta", "thinking": "step "}
                    }),
                ),
                sse_event(
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "signature_delta", "signature": "sig-1"}
                    }),
                ),
                sse_event(
                    "content_block_stop",
                    &json!({"type": "content_block_stop", "index": 0}),
                ),
                sse_event(
                    "content_block_start",
                    &json!({
                        "type": "content_block_start",
                        "index": 1,
                        "content_block": {
                            "type": "tool_use",
                            "id": "toolu_1",
                            "name": "read",
                            "input": {}
                        }
                    }),
                ),
                sse_event(
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": 1,
                        "delta": {"type": "input_json_delta", "partial_json": "{\"path\":"}
                    }),
                ),
                sse_event(
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": 1,
                        "delta": {"type": "input_json_delta", "partial_json": "\"a.txt\"}"}
                    }),
                ),
                sse_event(
                    "content_block_stop",
                    &json!({"type": "content_block_stop", "index": 1}),
                ),
                sse_event(
                    "message_delta",
                    &json!({
                        "type": "message_delta",
                        "delta": {"stop_reason": "tool_use"},
                        "usage": {"output_tokens": 9}
                    }),
                ),
                sse_event("message_stop", &json!({"type": "message_stop"})),
            ])
        } else {
            ResponseSpec::sse(vec![
                sse_event(
                    "content_block_start",
                    &json!({
                        "type": "content_block_start",
                        "index": 0,
                        "content_block": {"type": "text", "text": ""}
                    }),
                ),
                sse_event(
                    "content_block_delta",
                    &json!({
                        "type": "content_block_delta",
                        "index": 0,
                        "delta": {"type": "text_delta", "text": "done"}
                    }),
                ),
                sse_event(
                    "message_delta",
                    &json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
                ),
                sse_event("message_stop", &json!({"type": "message_stop"})),
            ])
        }
    }));
    let provider = AnthropicProvider::new(config(&server, "claude-test")).unwrap();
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
    assert_eq!(reply.finish_reason, Some(FinishReason::ToolCalls));
    assert!(deltas.contains(&StreamDelta::Reasoning("step ".into())));
    let calls = reply.message.tool_calls.clone().unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].id, "toolu_1");
    assert_eq!(calls[0].function.name, "read");
    assert_eq!(calls[0].function.arguments, "{\"path\":\"a.txt\"}");
    let native = reply.message.native_reasoning.as_ref().unwrap();
    assert_eq!(native["protocol"], "anthropic");
    assert_eq!(native["blocks"][0]["type"], "thinking");
    assert_eq!(native["blocks"][0]["thinking"], "step ");
    assert_eq!(native["blocks"][0]["signature"], "sig-1");

    // Replay from another protocol's id (invalid for Anthropic) plus signed thinking.
    let mut assistant = reply.message.clone();
    assistant.tool_calls.as_mut().unwrap()[0].id = "call:1".into();
    let history = vec![
        Message::system("sys"),
        Message::user("read"),
        assistant,
        Message::tool("call:1", "file body"),
    ];
    let (result, _) = run_turn(&provider, &request(history, tools)).await;
    assert_eq!(result.unwrap().message.content.as_deref(), Some("done"));

    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    let body = &requests[1].body;
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages.len(), 3);
    let assistant_blocks = messages[1]["content"].as_array().unwrap();
    assert_eq!(assistant_blocks[0]["type"], "thinking");
    assert_eq!(assistant_blocks[0]["signature"], "sig-1");
    assert_eq!(assistant_blocks[1]["type"], "tool_use");
    let mapped_id = assistant_blocks[1]["id"].as_str().unwrap();
    assert!(mapped_id.starts_with("toolu_"));
    assert!(
        mapped_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    );
    assert_eq!(assistant_blocks[1]["input"], json!({"path": "a.txt"}));
    let tool_result = &messages[2]["content"][0];
    assert_eq!(tool_result["type"], "tool_result");
    assert_eq!(tool_result["tool_use_id"], mapped_id);
    assert_eq!(tool_result["content"], "file body");
    assert_eq!(tool_result["cache_control"]["type"], "ephemeral");
}

#[tokio::test]
async fn zero_argument_tool_redacted_thinking_and_synthetic_id() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![
            sse_event(
                "content_block_start",
                &json!({
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": {"type": "redacted_thinking", "data": "opaque"}
                }),
            ),
            sse_event(
                "content_block_stop",
                &json!({"type": "content_block_stop", "index": 0}),
            ),
            sse_event(
                "content_block_start",
                &json!({
                    "type": "content_block_start",
                    "index": 1,
                    "content_block": {
                        "type": "tool_use",
                        "id": "",
                        "name": "ping",
                        "input": {}
                    }
                }),
            ),
            sse_event(
                "content_block_stop",
                &json!({"type": "content_block_stop", "index": 1}),
            ),
            sse_event(
                "message_delta",
                &json!({"type": "message_delta", "delta": {"stop_reason": "tool_use"}}),
            ),
            sse_event("message_stop", &json!({"type": "message_stop"})),
        ])
    }));
    let provider = AnthropicProvider::new(config(&server, "claude-test")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("ping")], vec![])).await;
    let reply = result.unwrap();
    let calls = reply.message.tool_calls.unwrap();
    assert_eq!(calls[0].function.name, "ping");
    assert_eq!(calls[0].function.arguments, "{}");
    assert!(calls[0].id.starts_with("call_"));
    let native = reply.message.native_reasoning.unwrap();
    assert_eq!(native["blocks"][0]["type"], "redacted_thinking");
    assert_eq!(native["blocks"][0]["data"], "opaque");

    let body = build_body(
        &config(&server, "claude-test"),
        &request(vec![Message::user("x")], vec![]),
    );
    assert_eq!(
        body["messages"][0]["content"][0]["cache_control"]["type"],
        "ephemeral"
    );
}

#[test]
fn body_translation_merges_turns_maps_thinking_and_skips_foreign_reasoning() {
    let mut config = ProviderConfig::new("http://h/v1", dummy_key("anthropic"), "claude-test");
    config.protocol = Protocol::Anthropic;
    let foreign = Message {
        role: Role::Assistant,
        content: Some("answer".into()),
        tool_calls: None,
        tool_call_id: None,
        reasoning_content: None,
        native_reasoning: Some(json!({
            "protocol": "responses",
            "blocks": [{"type": "reasoning", "encrypted_content": "enc"}]
        })),
    };
    let history = vec![
        Message::system("sys"),
        Message::user("   "),
        foreign,
        Message::tool("call_1", "result"),
        Message::user("follow-up"),
    ];
    let body = build_body(&config, &request(history, vec![]));
    assert_eq!(body["system"][0]["text"], "sys");
    let messages = body["messages"].as_array().unwrap();
    assert_eq!(messages[0]["role"], "user");
    assert_eq!(messages[0]["content"][0]["text"], " ");
    assert_eq!(messages[1]["role"], "assistant");
    assert_eq!(messages[1]["content"].as_array().unwrap().len(), 1);
    assert_eq!(messages[1]["content"][0]["text"], "answer");
    // tool result and the following user message merge into one user turn.
    assert_eq!(messages[2]["role"], "user");
    let blocks = messages[2]["content"].as_array().unwrap();
    assert_eq!(blocks.len(), 2);
    assert_eq!(blocks[0]["type"], "tool_result");
    assert_eq!(blocks[1]["text"], "follow-up");
    assert_eq!(blocks[1]["cache_control"]["type"], "ephemeral");
    assert!(blocks[0].get("cache_control").is_none());

    // Thinking/effort mapping.
    for (effort, thinking_type, effort_value) in [
        (Some("default"), None, None),
        (Some("none"), Some("disabled"), None),
        (Some("minimal"), Some("adaptive"), Some("low")),
        (Some("low"), Some("adaptive"), Some("low")),
        (Some("medium"), Some("adaptive"), Some("medium")),
        (Some("high"), Some("adaptive"), Some("high")),
        (Some("xhigh"), Some("adaptive"), Some("max")),
        (Some("max"), Some("adaptive"), Some("max")),
    ] {
        let mut config = ProviderConfig::new("http://h/v1", dummy_key("anthropic"), "claude-test");
        config.reasoning_effort = effort.map(str::to_string);
        let body = build_body(&config, &request(vec![Message::user("hi")], vec![]));
        match thinking_type {
            None => assert!(body.get("thinking").is_none()),
            Some(kind) => assert_eq!(body["thinking"]["type"], kind),
        }
        match effort_value {
            None => assert!(body.get("output_config").is_none()),
            Some(value) => assert_eq!(body["output_config"]["effort"], value),
        }
    }

    let mut extra = ProviderConfig::new("http://h/v1", dummy_key("anthropic"), "claude-test");
    extra.extra_body.insert("temperature".into(), json!(0.2));
    extra.extra_body.insert("model".into(), json!("hijack"));
    extra.extra_body.insert("system".into(), json!("hijack"));
    extra.reasoning_effort = Some("none".into());
    let body = build_body(&extra, &request(vec![Message::user("hi")], vec![]));
    assert_eq!(body["temperature"], 0.2);
    assert_eq!(body["model"], "claude-test");
    assert_eq!(body["system"], Value::Null);
    assert_eq!(body["thinking"]["type"], "disabled");
    let _ = build_headers(&extra).unwrap();
}

#[tokio::test]
async fn retries_429_and_503_but_not_500() {
    let transient = FakeServer::start(Box::new(|_req, index| match index {
        0 => ResponseSpec::raw(429, "text/plain", "rate limited").with_header("Retry-After", "0"),
        1 => ResponseSpec::raw(503, "text/plain", "unavailable"),
        _ => ResponseSpec::sse(vec![
            sse_event(
                "content_block_start",
                &json!({
                    "type": "content_block_start",
                    "index": 0,
                    "content_block": {"type": "text", "text": ""}
                }),
            ),
            sse_event(
                "content_block_delta",
                &json!({
                    "type": "content_block_delta",
                    "index": 0,
                    "delta": {"type": "text_delta", "text": "recovered"}
                }),
            ),
            sse_event(
                "message_delta",
                &json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
            ),
            sse_event("message_stop", &json!({"type": "message_stop"})),
        ]),
    }));
    let mut transient_config = config(&transient, "claude-test");
    transient_config.max_retries = 3;
    let provider = AnthropicProvider::new(transient_config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    assert_eq!(
        result.unwrap().message.content.as_deref(),
        Some("recovered")
    );
    assert_eq!(transient.request_count(), 3);

    let deterministic = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::raw(500, "text/plain", "deterministic bug")
    }));
    let mut deterministic_config = config(&deterministic, "claude-test");
    deterministic_config.max_retries = 3;
    let provider = AnthropicProvider::new(deterministic_config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    assert!(result.unwrap_err().to_string().contains("HTTP 500"));
    assert_eq!(deterministic.request_count(), 1);
}

#[tokio::test]
async fn connect_timeout_is_not_retried() {
    let server = FakeServer::start(Box::new(|_req, _| {
        let mut spec = ResponseSpec::sse(vec![sse_done()]);
        spec.header_delay = Some(Duration::from_millis(800));
        spec
    }));
    let mut config = config(&server, "claude-test");
    config.connect_timeout_ms = Some(100);
    config.idle_timeout_ms = Some(5000);
    config.max_retries = 3;
    let provider = AnthropicProvider::new(config).unwrap();
    let started = Instant::now();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    assert!(result.unwrap_err().to_string().contains("timed out"));
    assert_eq!(server.request_count(), 1);
    assert!(started.elapsed() < Duration::from_millis(700));
}

#[tokio::test]
async fn truncated_stream_and_non_sse_are_rejected() {
    let truncated = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![sse_event(
            "content_block_delta",
            &json!({
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "partial"}
            }),
        )])
    }));
    let provider = AnthropicProvider::new(config(&truncated, "claude-test")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    let error = result.unwrap_err().to_string();
    assert!(
        error.contains("Stream ended before message_stop"),
        "{error}"
    );
    assert!(error.contains("cut off"), "{error}");

    // `message_delta` with stop_reason is not `message_stop`: EOF before `message_stop` is cut off.
    let stop_only = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![sse_event(
            "message_delta",
            &json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
        )])
    }));
    let provider = AnthropicProvider::new(config(&stop_only, "claude-test")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("message_stop"), "{error}");
    assert!(error.contains("cut off"), "{error}");

    let secret = dummy_key("anthropic");
    let secret_clone = secret.clone();
    let non_sse = FakeServer::start(Box::new(move |_req, _| {
        ResponseSpec::raw(
            200,
            "text/plain",
            &format!("plain page echoing {secret_clone}"),
        )
    }));
    let provider = AnthropicProvider::new(config(&non_sse, "claude-test")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("Response is not an SSE stream"), "{error}");
    assert!(!error.contains(&secret), "{error}");
    assert!(error.contains("[redacted]"), "{error}");
}

#[tokio::test]
async fn http_error_body_and_url_secrets_redacted_before_clip() {
    let api_key = dummy_key("anthropic");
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
        "{}/v1?api_key={url_secret}",
        server.origin_url().replace("http://", "http://user:pass@")
    );
    let mut config = ProviderConfig::new(base, api_key.clone(), "claude-test");
    config.protocol = Protocol::Anthropic;
    config.max_retries = 0;
    let provider = AnthropicProvider::new(config).unwrap();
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

#[test]
fn message_and_usage_fields_are_optional_for_old_json() {
    let old_message: Message = serde_json::from_value(json!({
        "role": "assistant",
        "content": "hi"
    }))
    .unwrap();
    assert!(old_message.native_reasoning.is_none());
    let without = serde_json::to_value(&old_message).unwrap();
    assert!(without.get("native_reasoning").is_none());

    let mut with_native = old_message.clone();
    with_native.native_reasoning = Some(json!({"protocol": "anthropic", "blocks": []}));
    let encoded = serde_json::to_value(&with_native).unwrap();
    assert_eq!(encoded["native_reasoning"]["protocol"], "anthropic");

    let old_usage: Usage = serde_json::from_value(json!({
        "prompt_tokens": 1,
        "completion_tokens": 2
    }))
    .unwrap();
    assert_eq!(old_usage.cache_write_tokens, None);
    let encoded = serde_json::to_value(&old_usage).unwrap();
    assert!(encoded.get("cache_write_tokens").is_none());
    let with_cache = Usage {
        cache_write_tokens: Some(4),
        ..old_usage
    };
    assert_eq!(
        serde_json::to_value(&with_cache).unwrap()["cache_write_tokens"],
        4
    );
}

#[test]
fn tool_call_shape_still_has_kind() {
    let call = ToolCall::new("id", "read", "{}");
    assert_eq!(call.kind, "function");
}
