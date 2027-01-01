mod common;

use common::{
    FakeServer, ResponseSpec, dummy_key, request, sse_data, sse_done, sse_event, tool_schema,
};
use serde_json::json;
use tokio_util::sync::CancellationToken;
use xlr_core::{
    ChatProvider, ChatRequest, FinishReason, Message, ModelReply, Protocol, ProviderError, Role,
    StreamDelta,
};
use xlr_providers::responses::{build_body, build_headers};
use xlr_providers::{ProviderConfig, ResponsesProvider, UnifiedProvider, responses_url};

fn config(server: &FakeServer, model: &str) -> ProviderConfig {
    let mut config = ProviderConfig::new(server.base_url(), dummy_key("responses"), model);
    config.protocol = Protocol::Responses;
    config.max_retries = 0;
    config.retry_base_delay_ms = 1;
    config.retry_max_delay_ms = 5;
    config
}

async fn run_turn(
    provider: &ResponsesProvider,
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
fn responses_url_variants() {
    assert_eq!(
        responses_url("http://h/v1").unwrap().as_str(),
        "http://h/v1/responses"
    );
    assert_eq!(
        responses_url("http://h").unwrap().as_str(),
        "http://h/responses"
    );
    assert_eq!(
        responses_url("http://h/v1/responses/").unwrap().as_str(),
        "http://h/v1/responses"
    );
    assert_eq!(
        responses_url("http://h/provider/v1/chat/completions?api-version=2")
            .unwrap()
            .as_str(),
        "http://h/provider/v1/responses?api-version=2"
    );
    assert_eq!(
        responses_url("https://h/v1/responses?x=1")
            .unwrap()
            .as_str(),
        "https://h/v1/responses?x=1"
    );
    assert!(responses_url("ftp://h/v1").is_err());
    assert!(responses_url("not a url").is_err());
}

#[tokio::test]
async fn streams_text_usage_stateless_body_and_prompt_cache_key() {
    let secret = dummy_key("responses");
    let server = FakeServer::start(Box::new(|_req, _| {
        let emoji = sse_data(&json!({
            "type": "response.output_text.delta",
            "output_index": 0,
            "item_id": "msg_1",
            "delta": "🚀"
        }));
        let emoji_pos = emoji
            .windows(4)
            .position(|window| window == "🚀".as_bytes())
            .unwrap();
        let cut = emoji_pos + 2;
        ResponseSpec::sse(vec![
            sse_event(
                "response.output_text.delta",
                &json!({
                    "type": "response.output_text.delta",
                    "output_index": 0,
                    "item_id": "msg_1",
                    "delta": "Hel"
                }),
            ),
            sse_data(&json!({
                "type": "response.output_text.delta",
                "output_index": 0,
                "item_id": "msg_1",
                "delta": "lo "
            })),
            emoji[..cut].to_vec(),
            emoji[cut..].to_vec(),
            sse_event(
                "response.completed",
                &json!({
                    "type": "response.completed",
                    "response": {
                        "status": "completed",
                        "usage": {
                            "input_tokens": 12,
                            "output_tokens": 4,
                            "total_tokens": 16,
                            "input_tokens_details": {"cached_tokens": 5}
                        }
                    }
                }),
            ),
        ])
    }));
    let mut config = config(&server, "gpt-test");
    config.reasoning_effort = Some("high".into());
    config.prompt_cache_key = Some("session-cache-1".into());
    config.extra_body.insert("temperature".into(), json!(0.2));
    config.headers.insert(
        "Content-Type".into(),
        "application/json; charset=utf-8".into(),
    );
    let provider = ResponsesProvider::new(config).unwrap();
    let req = request(
        vec![Message::system("sys"), Message::user("hi")],
        vec![tool_schema(
            "read",
            "Read a file",
            json!({"type": "object", "properties": {"path": {"type": "string"}}}),
        )],
    );
    let (result, deltas) = run_turn(&provider, &req).await;
    let reply = result.unwrap();
    assert_eq!(reply.message.content.as_deref(), Some("Hello 🚀"));
    assert_eq!(reply.finish_reason, Some(FinishReason::Stop));
    let usage = reply.usage.unwrap();
    assert_eq!(usage.prompt_tokens, 12);
    assert_eq!(usage.completion_tokens, 4);
    assert_eq!(usage.total_tokens, Some(16));
    assert_eq!(usage.cached_tokens, Some(5));
    assert_eq!(usage.cache_write_tokens, None);
    assert!(deltas.contains(&StreamDelta::Text("Hel".into())));
    assert!(deltas.contains(&StreamDelta::Text("🚀".into())));

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let sent = &requests[0];
    assert_eq!(sent.path, "/v1/responses");
    assert_eq!(
        sent.headers.get("authorization").map(String::as_str),
        Some(format!("Bearer {secret}").as_str())
    );
    assert_eq!(
        sent.headers.get("content-type").map(String::as_str),
        Some("application/json; charset=utf-8")
    );
    assert_eq!(sent.body["model"], "gpt-test");
    assert_eq!(sent.body["stream"], true);
    assert_eq!(sent.body["store"], false);
    assert_eq!(sent.body["max_output_tokens"], 64000);
    assert_eq!(sent.body["instructions"], "sys");
    assert_eq!(sent.body["prompt_cache_key"], "session-cache-1");
    assert_eq!(sent.body["reasoning"]["effort"], "high");
    assert_eq!(sent.body["include"], json!(["reasoning.encrypted_content"]));
    assert_eq!(sent.body["temperature"], 0.2);
    assert_eq!(sent.body["input"][0]["type"], "message");
    assert_eq!(sent.body["input"][0]["role"], "user");
    assert_eq!(sent.body["input"][0]["content"][0]["type"], "input_text");
    assert_eq!(sent.body["input"][0]["content"][0]["text"], "hi");
    assert_eq!(sent.body["tools"][0]["type"], "function");
    assert_eq!(sent.body["tools"][0]["name"], "read");
}

#[test]
fn prompt_cache_key_is_opt_in_only_on_responses_and_reasoning_mapping() {
    let mut config = ProviderConfig::new("http://h/v1", dummy_key("responses"), "gpt-test");
    config.protocol = Protocol::Responses;
    let base = build_body(&config, &request(vec![Message::user("hi")], vec![]));
    assert!(base.get("prompt_cache_key").is_none());
    assert!(base.get("reasoning").is_none());
    assert!(base.get("include").is_none());

    config.prompt_cache_key = Some(String::new());
    let empty = build_body(&config, &request(vec![Message::user("hi")], vec![]));
    assert!(empty.get("prompt_cache_key").is_none());

    config.prompt_cache_key = Some("cache-key".into());
    config.reasoning_effort = Some("none".into());
    config.extra_body.insert(
        "include".into(),
        json!(["custom", "reasoning.encrypted_content"]),
    );
    let body = build_body(&config, &request(vec![Message::user("hi")], vec![]));
    assert_eq!(body["prompt_cache_key"], "cache-key");
    assert_eq!(body["reasoning"]["effort"], "none");
    assert_eq!(body["include"], json!(["custom"]));

    let mut extra = ProviderConfig::new("http://h/v1", dummy_key("responses"), "gpt-test");
    extra.reasoning_effort = Some("minimal".into());
    extra
        .extra_body
        .insert("reasoning".into(), json!({"summary": "auto"}));
    extra.extra_body.insert(
        "include".into(),
        json!(["custom", "reasoning.encrypted_content"]),
    );
    let body = build_body(&extra, &request(vec![Message::user("hi")], vec![]));
    assert_eq!(body["reasoning"]["effort"], "minimal");
    assert_eq!(body["reasoning"]["summary"], "auto");
    assert_eq!(
        body["include"],
        json!(["custom", "reasoning.encrypted_content"])
    );

    // Other protocols must never send prompt_cache_key from config.
    for protocol in [
        Protocol::Anthropic,
        Protocol::Gemini,
        Protocol::ChatCompletions,
    ] {
        let mut config = ProviderConfig::new("http://h/v1", dummy_key("other"), "m");
        config.protocol = protocol;
        config.prompt_cache_key = Some("must-not-send".into());
        let body = match protocol {
            Protocol::Anthropic => xlr_providers::anthropic::build_body(
                &config,
                &request(vec![Message::user("hi")], vec![]),
            ),
            Protocol::Gemini => xlr_providers::gemini::build_body(
                &config,
                &request(vec![Message::user("hi")], vec![]),
            ),
            _ => xlr_providers::build_body(&config, &request(vec![Message::user("hi")], vec![])),
        };
        assert!(
            body.get("prompt_cache_key").is_none(),
            "{protocol:?} sent prompt_cache_key"
        );
    }
    let _ = build_headers(&config).unwrap();
}

#[tokio::test]
async fn streams_split_tool_call_fragments_and_done() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![
            sse_event(
                "response.output_item.added",
                &json!({
                    "type": "response.output_item.added",
                    "output_index": 0,
                    "item": {
                        "type": "function_call",
                        "id": "fc_1",
                        "call_id": "call_1",
                        "name": "read",
                        "arguments": ""
                    }
                }),
            ),
            sse_event(
                "response.function_call_arguments.delta",
                &json!({
                    "type": "response.function_call_arguments.delta",
                    "output_index": 0,
                    "item_id": "fc_1",
                    "delta": "{\"path\":"
                }),
            ),
            sse_event(
                "response.function_call_arguments.delta",
                &json!({
                    "type": "response.function_call_arguments.delta",
                    "output_index": 0,
                    "item_id": "fc_1",
                    "delta": "\"a.txt\"}"
                }),
            ),
            sse_event(
                "response.function_call_arguments.done",
                &json!({
                    "type": "response.function_call_arguments.done",
                    "output_index": 0,
                    "item_id": "fc_1",
                    "arguments": "{\"path\":\"a.txt\"}"
                }),
            ),
            sse_event(
                "response.output_item.done",
                &json!({
                    "type": "response.output_item.done",
                    "output_index": 0,
                    "item": {
                        "type": "function_call",
                        "id": "fc_1",
                        "call_id": "call_1",
                        "name": "read",
                        "arguments": "{\"path\":\"a.txt\"}"
                    }
                }),
            ),
            sse_event(
                "response.completed",
                &json!({
                    "type": "response.completed",
                    "response": {
                        "status": "completed",
                        "usage": {"input_tokens": 5, "output_tokens": 3, "total_tokens": 8}
                    }
                }),
            ),
        ])
    }));
    let provider = ResponsesProvider::new(config(&server, "gpt-test")).unwrap();
    let req = request(
        vec![Message::user("read")],
        vec![tool_schema(
            "read",
            "Read a file",
            json!({"type": "object", "properties": {"path": {"type": "string"}}}),
        )],
    );
    let (result, _) = run_turn(&provider, &req).await;
    let reply = result.unwrap();
    assert_eq!(reply.finish_reason, Some(FinishReason::ToolCalls));
    let calls = reply.message.tool_calls.unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].id, "call_1");
    assert_eq!(calls[0].function.name, "read");
    assert_eq!(calls[0].function.arguments, "{\"path\":\"a.txt\"}");
    assert_eq!(reply.message.content.as_deref(), None);

    // A function_call item delivered only in `.done` with an empty id gets a synthetic id.
    let done_only = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![
            sse_event(
                "response.output_item.done",
                &json!({
                    "type": "response.output_item.done",
                    "output_index": 0,
                    "item": {
                        "type": "function_call",
                        "call_id": "",
                        "name": "ping",
                        "arguments": "{}"
                    }
                }),
            ),
            sse_event(
                "response.completed",
                &json!({"type": "response.completed", "response": {"status": "completed"}}),
            ),
        ])
    }));
    let provider = ResponsesProvider::new(config(&done_only, "gpt-test")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("ping")], vec![])).await;
    let reply = result.unwrap();
    let calls = reply.message.tool_calls.unwrap();
    assert_eq!(calls[0].function.name, "ping");
    assert!(calls[0].id.starts_with("call_"));
}

#[tokio::test]
async fn encrypted_reasoning_replay_and_delta_dedup() {
    let server = FakeServer::start(Box::new(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                sse_event(
                    "response.reasoning_summary_text.delta",
                    &json!({
                        "type": "response.reasoning_summary_text.delta",
                        "output_index": 0,
                        "item_id": "rs_1",
                        "delta": "thinking"
                    }),
                ),
                sse_event(
                    "response.output_item.done",
                    &json!({
                        "type": "response.output_item.done",
                        "output_index": 0,
                        "item": {
                            "type": "reasoning",
                            "id": "rs_1",
                            "status": "in_progress",
                            "summary": [{"type": "summary_text", "text": "thinking"}],
                            "encrypted_content": "enc-1"
                        }
                    }),
                ),
                sse_event(
                    "response.output_text.delta",
                    &json!({
                        "type": "response.output_text.delta",
                        "output_index": 1,
                        "item_id": "msg_1",
                        "delta": "answer"
                    }),
                ),
                sse_event(
                    "response.output_item.done",
                    &json!({
                        "type": "response.output_item.done",
                        "output_index": 1,
                        "item": {
                            "type": "message",
                            "id": "msg_1",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "answer"}]
                        }
                    }),
                ),
                sse_event(
                    "response.completed",
                    &json!({
                        "type": "response.completed",
                        "response": {"status": "completed", "usage": {"input_tokens": 1, "output_tokens": 2}}
                    }),
                ),
            ])
        } else {
            ResponseSpec::sse(vec![
                sse_event(
                    "response.output_item.done",
                    &json!({
                        "type": "response.output_item.done",
                        "output_index": 0,
                        "item": {
                            "type": "message",
                            "role": "assistant",
                            "content": [{"type": "output_text", "text": "done"}]
                        }
                    }),
                ),
                sse_event(
                    "response.completed",
                    &json!({"type": "response.completed", "response": {"status": "completed"}}),
                ),
            ])
        }
    }));
    let provider = ResponsesProvider::new(config(&server, "gpt-test")).unwrap();
    let (result, deltas) =
        run_turn(&provider, &request(vec![Message::user("think")], vec![])).await;
    let reply = result.unwrap();
    assert_eq!(reply.message.content.as_deref(), Some("answer"));
    assert_eq!(
        deltas
            .iter()
            .filter(|delta| matches!(delta, StreamDelta::Reasoning(_)))
            .count(),
        1,
        "summary delta must not be duplicated by item.done: {deltas:?}"
    );
    assert_eq!(
        deltas
            .iter()
            .filter(|delta| matches!(delta, StreamDelta::Text(_)))
            .count(),
        1,
        "text delta must not be duplicated by item.done: {deltas:?}"
    );
    let native = reply.message.native_reasoning.clone().unwrap();
    assert_eq!(native["protocol"], "responses");
    assert_eq!(native["blocks"][0]["type"], "reasoning");
    assert_eq!(native["blocks"][0]["encrypted_content"], "enc-1");
    assert!(native["blocks"][0].get("status").is_none());

    // Replay the encrypted reasoning item on the next stateless request.
    let history = vec![
        Message::user("think"),
        reply.message.clone(),
        Message::user("again"),
    ];
    let (result, _) = run_turn(&provider, &request(history, vec![])).await;
    assert_eq!(result.unwrap().message.content.as_deref(), Some("done"));
    let requests = server.requests();
    let replayed = &requests[1];
    let input = replayed.body["input"].as_array().unwrap();
    assert_eq!(input[0]["type"], "message");
    assert_eq!(input[1]["type"], "reasoning");
    assert_eq!(input[1]["encrypted_content"], "enc-1");
    assert!(input[1].get("status").is_none());
    assert_eq!(input[2]["type"], "message");
    assert_eq!(input[2]["role"], "assistant");
    assert_eq!(input[2]["content"][0]["type"], "output_text");
    assert_eq!(input[2]["content"][0]["text"], "answer");
    assert_eq!(input[3]["type"], "message");
    assert_eq!(input[3]["role"], "user");

    // Foreign protocol native_reasoning must not leak into input.
    let foreign = Message {
        role: Role::Assistant,
        content: Some("foreign".into()),
        tool_calls: None,
        tool_call_id: None,
        reasoning_content: None,
        native_reasoning: Some(
            json!({"protocol": "anthropic", "blocks": [{"type": "thinking", "signature": "s"}]}),
        ),
    };
    let body = build_body(
        &config(&server, "gpt-test"),
        &request(vec![Message::user("hi"), foreign], vec![]),
    );
    let input = body["input"].as_array().unwrap();
    assert_eq!(input.len(), 2);
    assert_eq!(input[1]["type"], "message");
}

#[tokio::test]
async fn incomplete_maps_finish_reasons_and_errors_are_redacted() {
    for (reason, expected) in [
        ("max_output_tokens", FinishReason::Length),
        ("content_filter", FinishReason::ContentFilter),
    ] {
        let server = FakeServer::start(Box::new(move |_req, _| {
            ResponseSpec::sse(vec![sse_event(
                "response.incomplete",
                &json!({
                    "type": "response.incomplete",
                    "response": {
                        "status": "incomplete",
                        "incomplete_details": {"reason": reason}
                    }
                }),
            )])
        }));
        let provider = ResponsesProvider::new(config(&server, "gpt-test")).unwrap();
        let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
        let reply = result.unwrap();
        assert_eq!(reply.finish_reason, Some(expected));
        assert_eq!(reply.message.content.as_deref(), Some(""));
    }

    let secret = dummy_key("responses");
    let secret_clone = secret.clone();
    let failed = FakeServer::start(Box::new(move |_req, _| {
        ResponseSpec::sse(vec![sse_event(
            "response.failed",
            &json!({
                "type": "response.failed",
                "response": {"error": {"message": format!("bad key {secret_clone}")}}
            }),
        )])
    }));
    let provider = ResponsesProvider::new(config(&failed, "gpt-test")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("provider error: bad key"), "{error}");
    assert!(!error.contains(&secret), "{error}");
    assert!(error.contains("[redacted]"), "{error}");
}

#[tokio::test]
async fn retries_429_and_503_but_not_500() {
    let transient = FakeServer::start(Box::new(|_req, index| match index {
        0 => ResponseSpec::raw(429, "text/plain", "rate limited").with_header("Retry-After", "0"),
        1 => ResponseSpec::raw(503, "text/plain", "unavailable"),
        _ => ResponseSpec::sse(vec![
            sse_data(&json!({
                "type": "response.output_text.delta",
                "delta": "recovered"
            })),
            sse_event(
                "response.completed",
                &json!({"type": "response.completed", "response": {"status": "completed"}}),
            ),
        ]),
    }));
    let mut transient_config = config(&transient, "gpt-test");
    transient_config.max_retries = 3;
    let provider = ResponsesProvider::new(transient_config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    assert_eq!(
        result.unwrap().message.content.as_deref(),
        Some("recovered")
    );
    assert_eq!(transient.request_count(), 3);

    let deterministic = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::raw(500, "text/plain", "deterministic bug")
    }));
    let mut deterministic_config = config(&deterministic, "gpt-test");
    deterministic_config.max_retries = 3;
    let provider = ResponsesProvider::new(deterministic_config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    assert!(result.unwrap_err().to_string().contains("HTTP 500"));
    assert_eq!(deterministic.request_count(), 1);
}

#[tokio::test]
async fn truncated_stream_and_non_sse_are_rejected() {
    let truncated = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![sse_data(&json!({
            "type": "response.output_text.delta",
            "delta": "partial"
        }))])
    }));
    let provider = ResponsesProvider::new(config(&truncated, "gpt-test")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    let error = result.unwrap_err().to_string();
    assert!(
        error.contains("Stream ended before response.completed"),
        "{error}"
    );
    assert!(error.contains("cut off"), "{error}");

    let secret = dummy_key("responses");
    let secret_clone = secret.clone();
    let json_body = FakeServer::start(Box::new(move |_req, _| {
        ResponseSpec::raw(
            200,
            "application/json",
            &format!("{{\"error\":\"json page echoing {secret_clone}\"}}"),
        )
    }));
    let provider = ResponsesProvider::new(config(&json_body, "gpt-test")).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![Message::user("hi")], vec![])).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("JSON instead of an SSE stream"), "{error}");
    assert!(!error.contains(&secret), "{error}");
    assert!(error.contains("[redacted]"), "{error}");
}

#[tokio::test]
async fn http_error_body_and_url_secrets_redacted_before_clip() {
    let api_key = dummy_key("responses");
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
    let mut config = ProviderConfig::new(base, api_key.clone(), "gpt-test");
    config.protocol = Protocol::Responses;
    config.max_retries = 0;
    let provider = ResponsesProvider::new(config).unwrap();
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

#[tokio::test]
async fn unified_provider_dispatches_strictly_by_protocol() {
    let server = FakeServer::start(Box::new(|req, _| {
        if req.path.contains("/chat/completions") {
            ResponseSpec::sse(vec![
                sse_data(&json!({
                    "choices": [{"index": 0, "delta": {"content": "ok"}, "finish_reason": "stop"}]
                })),
                sse_done(),
            ])
        } else if req.path.contains("/responses") {
            ResponseSpec::sse(vec![
                sse_data(&json!({"type": "response.output_text.delta", "delta": "ok"})),
                sse_event(
                    "response.completed",
                    &json!({"type": "response.completed", "response": {"status": "completed"}}),
                ),
            ])
        } else if req.path.contains("/messages") {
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
                        "delta": {"type": "text_delta", "text": "ok"}
                    }),
                ),
                sse_event(
                    "message_delta",
                    &json!({"type": "message_delta", "delta": {"stop_reason": "end_turn"}}),
                ),
                sse_event("message_stop", &json!({"type": "message_stop"})),
            ])
        } else {
            ResponseSpec::sse(vec![sse_data(&json!({
                "candidates": [{
                    "content": {"parts": [{"text": "ok"}]},
                    "finishReason": "STOP"
                }]
            }))])
        }
    }));
    let cases = [
        (Protocol::ChatCompletions, "claude-sonnet-4"),
        (Protocol::Responses, "gemini-2.5-pro"),
        (Protocol::Anthropic, "gpt-4.1"),
        (Protocol::Gemini, "claude-3-7-sonnet"),
    ];
    for (protocol, model) in cases {
        let mut config = ProviderConfig::new(server.base_url(), dummy_key("dispatch"), model);
        config.protocol = protocol;
        config.max_retries = 0;
        let provider = UnifiedProvider::new(config).unwrap();
        assert_eq!(provider.config().protocol, protocol);
        let mut deltas = Vec::new();
        let reply = provider
            .complete_turn(
                &request(vec![Message::user("hi")], vec![]),
                &CancellationToken::new(),
                &mut |delta| deltas.push(delta),
            )
            .await
            .unwrap();
        assert_eq!(reply.message.content.as_deref(), Some("ok"), "{protocol:?}");
        assert!(deltas.contains(&StreamDelta::Text("ok".into())));
    }
    let paths: Vec<String> = server
        .requests()
        .into_iter()
        .map(|request| request.path)
        .collect();
    assert_eq!(
        paths,
        vec![
            "/v1/chat/completions".to_string(),
            "/v1/responses".to_string(),
            "/v1/messages".to_string(),
            "/v1/models/claude-3-7-sonnet:streamGenerateContent?alt=sse".to_string(),
        ]
    );
}
