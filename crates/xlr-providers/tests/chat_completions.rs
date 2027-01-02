//! Offline loopback fake-HTTP/SSE tests for the chat-completions provider. Never touches real network.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::{
    ChatProvider, ChatRequest, FinishReason, Message, Protocol, ProviderError, StreamDelta,
    ToolSchema,
};
use xlr_providers::{ChatCompletionsProvider, ProviderConfig};

#[derive(Clone, Debug)]
struct FakeRequest {
    path: String,
    headers: BTreeMap<String, String>,
    body: Value,
}

#[derive(Clone, Debug)]
struct ResponseSpec {
    status: u16,
    headers: Vec<(String, String)>,
    parts: Vec<Vec<u8>>,
    part_delay: Duration,
    hold_open: Option<Duration>,
    send_content_length: bool,
    header_delay: Option<Duration>,
}

impl ResponseSpec {
    fn sse(parts: Vec<Vec<u8>>) -> Self {
        Self {
            status: 200,
            headers: vec![(
                "Content-Type".into(),
                "text/event-stream; charset=utf-8".into(),
            )],
            parts,
            part_delay: Duration::from_millis(1),
            hold_open: None,
            send_content_length: false,
            header_delay: None,
        }
    }

    fn raw(status: u16, content_type: &str, body: &str) -> Self {
        Self {
            status,
            headers: vec![("Content-Type".into(), content_type.into())],
            parts: vec![body.as_bytes().to_vec()],
            part_delay: Duration::ZERO,
            hold_open: None,
            send_content_length: true,
            header_delay: None,
        }
    }

    fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }
}

struct FakeServer {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<FakeRequest>>>,
    counter: Arc<AtomicUsize>,
}

type Handler = Box<dyn Fn(FakeRequest, usize) -> ResponseSpec + Send + Sync + 'static>;

impl FakeServer {
    fn start(handler: Handler) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(false).unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let requests_clone = requests.clone();
        let counter = Arc::new(AtomicUsize::new(0));
        let counter_clone = counter.clone();
        std::thread::spawn(move || {
            for incoming in listener.incoming() {
                let Ok(mut stream) = incoming else { continue };
                let Some(request) = read_request(&mut stream) else {
                    continue;
                };
                let index = counter_clone.fetch_add(1, Ordering::SeqCst);
                requests_clone.lock().unwrap().push(request.clone());
                let spec = handler(request, index);
                write_response(&mut stream, &spec);
            }
        });
        Self {
            addr,
            requests,
            counter,
        }
    }

    fn base_url(&self) -> String {
        format!("http://{}/v1", self.addr)
    }

    fn request_count(&self) -> usize {
        self.counter.load(Ordering::SeqCst)
    }

    fn requests(&self) -> Vec<FakeRequest> {
        self.requests.lock().unwrap().clone()
    }
}

fn read_request(stream: &mut TcpStream) -> Option<FakeRequest> {
    stream.set_read_timeout(Some(Duration::from_secs(5))).ok()?;
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let header_end;
    loop {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..n]);
        if let Some(pos) = find_subslice(&buffer, b"\r\n\r\n") {
            header_end = pos;
            break;
        }
        if buffer.len() > 1024 * 1024 {
            return None;
        }
    }
    let header_text = String::from_utf8_lossy(&buffer[..header_end]).into_owned();
    let mut lines = header_text.split("\r\n");
    let request_line = lines.next()?;
    let path = request_line.split_whitespace().nth(1)?.to_string();
    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }
    let content_length = headers
        .get("content-length")
        .and_then(|value| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body_bytes = buffer[header_end + 4..].to_vec();
    while body_bytes.len() < content_length {
        let n = stream.read(&mut chunk).ok()?;
        if n == 0 {
            break;
        }
        body_bytes.extend_from_slice(&chunk[..n]);
    }
    let body = serde_json::from_slice(&body_bytes).unwrap_or(Value::Null);
    Some(FakeRequest {
        path,
        headers,
        body,
    })
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn write_response(stream: &mut TcpStream, spec: &ResponseSpec) {
    if let Some(delay) = spec.header_delay {
        std::thread::sleep(delay);
    }
    let reason = match spec.status {
        200 => "OK",
        401 => "Unauthorized",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        503 => "Service Unavailable",
        _ => "Status",
    };
    let mut head = format!("HTTP/1.1 {} {}\r\n", spec.status, reason);
    for (name, value) in &spec.headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    if spec.send_content_length {
        let total: usize = spec.parts.iter().map(Vec::len).sum();
        head.push_str(&format!("Content-Length: {total}\r\n"));
    }
    head.push_str("Connection: close\r\n\r\n");
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.flush();
    for part in &spec.parts {
        let _ = stream.write_all(part);
        let _ = stream.flush();
        if !spec.part_delay.is_zero() {
            std::thread::sleep(spec.part_delay);
        }
    }
    if let Some(hold) = spec.hold_open {
        std::thread::sleep(hold);
    }
    let _ = stream.shutdown(std::net::Shutdown::Both);
}

fn sse_line(value: &Value) -> Vec<u8> {
    format!("data: {value}\n\n").into_bytes()
}

fn request(tools: Vec<ToolSchema>) -> ChatRequest {
    ChatRequest {
        model: String::new(),
        messages: vec![Message::user("hello")],
        tools,
    }
}

fn provider_config(server: &FakeServer) -> ProviderConfig {
    let mut config =
        ProviderConfig::new(server.base_url(), "sk-test-secret-key-123456", "test-model");
    config.max_retries = 0;
    config.retry_base_delay_ms = 1;
    config.retry_max_delay_ms = 5;
    config
}

async fn run_turn(
    provider: &ChatCompletionsProvider,
    request: &ChatRequest,
    cancel: &CancellationToken,
) -> (
    Result<xlr_core::ModelReply, ProviderError>,
    Vec<StreamDelta>,
) {
    let mut deltas = Vec::new();
    let result = provider
        .complete_turn(request, cancel, &mut |delta| deltas.push(delta))
        .await;
    (result, deltas)
}

#[tokio::test]
async fn streams_text_reasoning_tool_calls_usage_and_done() {
    let server = FakeServer::start(Box::new(move |_req, _| {
        let reasoning =
            sse_line(&json!({"choices":[{"index":0,"delta":{"reasoning_content":"step "}}]}));
        let hello = sse_line(&json!({"choices":[{"index":0,"delta":{"content":"Hello "}}]}));
        let emoji = sse_line(&json!({"choices":[{"index":0,"delta":{"content":"🚀"}}]}));
        let args_tail = sse_line(
            &json!({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"read","arguments":"\"a.txt\"}"}}]},"finish_reason":"tool_calls"}]}),
        );
        let usage = sse_line(&json!({
            "choices": [],
            "usage": {
                "prompt_tokens": 10,
                "completion_tokens": 5,
                "total_tokens": 15,
                "prompt_tokens_details": {"cached_tokens": 2}
            }
        }));
        let done = b"data: [DONE]\n\n".to_vec();
        // Split the emoji event mid-UTF-8 byte sequence.
        let emoji_pos = emoji
            .windows(4)
            .position(|w| w == "🚀".as_bytes())
            .unwrap_or(emoji.len() / 2);
        let cut = (emoji_pos + 2).min(emoji.len());
        let mut parts = vec![
            reasoning,
            hello,
            emoji[..cut].to_vec(),
            emoji[cut..].to_vec(),
            sse_line(&json!({
                "choices": [{
                    "index": 0,
                    "delta": {"tool_calls": [{
                        "index": 0,
                        "id": "call_1",
                        "type": "function",
                        "function": {"name": "read", "arguments": "{\"path\":"}
                    }]}
                }]
            })),
            args_tail,
            usage,
            done,
        ];
        parts.shrink_to_fit();
        ResponseSpec::sse(parts)
    }));
    let provider = ChatCompletionsProvider::new(provider_config(&server)).unwrap();
    let tools = vec![ToolSchema {
        name: "read".into(),
        description: "Read a file".into(),
        parameters: json!({"type":"object","properties":{"path":{"type":"string"}}}),
    }];
    let cancel = CancellationToken::new();
    let (result, deltas) = run_turn(&provider, &request(tools), &cancel).await;
    let reply = result.unwrap();
    assert_eq!(reply.message.content.as_deref(), Some("Hello 🚀"));
    assert_eq!(reply.message.reasoning_content.as_deref(), Some("step "));
    let calls = reply.message.tool_calls.unwrap();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0].id, "call_1");
    assert_eq!(calls[0].function.name, "read");
    assert_eq!(calls[0].function.arguments, "{\"path\":\"a.txt\"}");
    assert_eq!(reply.finish_reason, Some(FinishReason::ToolCalls));
    let usage = reply.usage.unwrap();
    assert_eq!(usage.prompt_tokens, 10);
    assert_eq!(usage.completion_tokens, 5);
    assert_eq!(usage.total_tokens, Some(15));
    assert_eq!(usage.cached_tokens, Some(2));
    assert!(deltas.contains(&StreamDelta::Reasoning("step ".into())));
    assert!(deltas.contains(&StreamDelta::Text("Hello ".into())));
    assert!(deltas.contains(&StreamDelta::Text("🚀".into())));

    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/v1/chat/completions");
    assert_eq!(
        requests[0].headers.get("authorization").map(String::as_str),
        Some("Bearer sk-test-secret-key-123456")
    );
    assert_eq!(requests[0].body["model"], "test-model");
    assert_eq!(requests[0].body["stream"], true);
    assert_eq!(requests[0].body["stream_options"]["include_usage"], true);
    assert_eq!(requests[0].body["max_tokens"], 64000);
    assert_eq!(requests[0].body["messages"][0]["content"], "hello");
    assert_eq!(requests[0].body["tools"][0]["function"]["name"], "read");
}

#[tokio::test]
async fn eof_without_done_after_finish_reason_is_normal_end() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![
            sse_line(&json!({"choices":[{"index":0,"delta":{"content":"final"}}]})),
            sse_line(&json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})),
        ])
    }));
    let provider = ChatCompletionsProvider::new(provider_config(&server)).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let reply = result.unwrap();
    assert_eq!(reply.message.content.as_deref(), Some("final"));
    assert_eq!(reply.finish_reason, Some(FinishReason::Stop));
    assert_eq!(server.request_count(), 1);
}

#[tokio::test]
async fn post_finish_drain_reads_usage_and_does_not_wait_idle_timeout() {
    let server = FakeServer::start(Box::new(|_req, _| {
        let mut spec = ResponseSpec::sse(vec![
            sse_line(&json!({"choices":[{"index":0,"delta":{"content":"ok"}}]})),
            sse_line(&json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})),
        ]);
        // Send the usage-only chunk after a short delay while the connection stays open.
        spec.parts.push(sse_line(&json!({
            "choices": [],
            "usage": {"prompt_tokens": 1, "completion_tokens": 2, "total_tokens": 3}
        })));
        spec.part_delay = Duration::from_millis(20);
        spec.hold_open = Some(Duration::from_millis(1500));
        spec
    }));
    let mut config = provider_config(&server);
    config.idle_timeout_ms = Some(5000);
    config.post_finish_drain_ms = 250;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let started = Instant::now();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let elapsed = started.elapsed();
    let reply = result.unwrap();
    assert_eq!(reply.message.content.as_deref(), Some("ok"));
    assert_eq!(reply.usage.unwrap().total_tokens, Some(3));
    assert!(elapsed < Duration::from_millis(1200), "took {elapsed:?}");
}

#[tokio::test]
async fn retries_transient_429_and_5xx_then_succeeds() {
    let server = FakeServer::start(Box::new(|_req, index| match index {
        0 => ResponseSpec::raw(429, "text/plain", "rate limited").with_header("Retry-After", "0"),
        1 => ResponseSpec::raw(503, "text/plain", "boom"),
        _ => ResponseSpec::sse(vec![
            sse_line(&json!({"choices":[{"index":0,"delta":{"content":"recovered"}}]})),
            sse_line(&json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})),
            b"data: [DONE]\n\n".to_vec(),
        ]),
    }));
    let mut config = provider_config(&server);
    config.max_retries = 3;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let reply = result.unwrap();
    assert_eq!(reply.message.content.as_deref(), Some("recovered"));
    assert_eq!(server.request_count(), 3);
}

#[tokio::test]
async fn retry_limit_is_bounded() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::raw(503, "text/plain", "unavailable")
    }));
    let mut config = provider_config(&server);
    config.max_retries = 1;
    config.retry_base_delay_ms = 1;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("HTTP 503"), "{error}");
    assert_eq!(server.request_count(), 2);
}

#[tokio::test]
async fn credential_redaction_in_http_error_body() {
    let secret = "sk-test-secret-key-123456";
    let server = FakeServer::start(Box::new(move |_req, _| {
        ResponseSpec::raw(
            401,
            "text/plain",
            &format!("invalid credential {secret} for this endpoint"),
        )
    }));
    let provider = ChatCompletionsProvider::new(provider_config(&server)).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("HTTP 401"), "{error}");
    assert!(!error.contains(secret), "secret leaked: {error}");
    assert!(error.contains("[redacted]"), "{error}");
}

#[tokio::test]
async fn malformed_sse_json_surfaces_clean_error() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![b"data: {not-json\n\n".to_vec()])
    }));
    let provider = ChatCompletionsProvider::new(provider_config(&server)).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("invalid SSE JSON"), "{error}");
}

#[tokio::test]
async fn oversized_sse_line_errors_cleanly() {
    let server = FakeServer::start(Box::new(|_req, _| {
        let mut huge = b"data: ".to_vec();
        huge.extend(std::iter::repeat_n(b'x', 1024 * 1024 + 16));
        ResponseSpec::sse(vec![huge])
    }));
    let provider = ChatCompletionsProvider::new(provider_config(&server)).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("SSE line exceeds maximum size"), "{error}");
}

#[tokio::test]
async fn cancellation_interrupts_hung_stream() {
    let server = FakeServer::start(Box::new(|_req, _| {
        let mut spec = ResponseSpec::sse(vec![sse_line(&json!({
            "choices": [{"index": 0, "delta": {"content": "partial"}}]
        }))]);
        spec.hold_open = Some(Duration::from_millis(2000));
        spec
    }));
    let mut config = provider_config(&server);
    config.idle_timeout_ms = None;
    config.connect_timeout_ms = Some(5000);
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let cancel = CancellationToken::new();
    let cancel_clone = cancel.clone();
    let started = Instant::now();
    let mut deltas = Vec::new();
    let result = provider
        .complete_turn(&request(vec![]), &cancel, &mut |delta| {
            deltas.push(delta);
            cancel_clone.cancel();
        })
        .await;
    assert!(matches!(result, Err(ProviderError::Cancelled)));
    assert!(started.elapsed() < Duration::from_millis(800));
    assert!(deltas.contains(&StreamDelta::Text("partial".into())));
}

#[tokio::test]
async fn idle_timeout_mid_stream_is_not_retried() {
    let server = FakeServer::start(Box::new(|_req, _| {
        let mut spec = ResponseSpec::sse(vec![sse_line(&json!({
            "choices": [{"index": 0, "delta": {"content": "partial"}}]
        }))]);
        spec.hold_open = Some(Duration::from_millis(1500));
        spec
    }));
    let mut config = provider_config(&server);
    config.idle_timeout_ms = Some(150);
    config.connect_timeout_ms = Some(1000);
    config.max_retries = 3;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("idle timeout"), "{error}");
    assert_eq!(server.request_count(), 1);
}

#[tokio::test]
async fn extra_body_and_auth_headers_are_sent_and_owned_keys_ignored() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![
            sse_line(&json!({"choices":[{"index":0,"delta":{"content":"ok"}}]})),
            sse_line(&json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})),
            b"data: [DONE]\n\n".to_vec(),
        ])
    }));
    let mut config = ProviderConfig::new(server.base_url(), "profile-key", "model-x");
    config.auth_header = Some("x-api-key".into());
    config.auth_scheme = Some(String::new());
    config.headers.insert("X-Gateway".into(), "gw-value".into());
    config.extra_body.insert("temperature".into(), json!(0.3));
    config
        .extra_body
        .insert("stream_options".into(), Value::Null);
    config.extra_body.insert("model".into(), json!("hijack"));
    config.max_retries = 0;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    assert!(result.is_ok());
    let requests = server.requests();
    assert_eq!(
        requests[0].headers.get("x-api-key").map(String::as_str),
        Some("profile-key")
    );
    assert!(!requests[0].headers.contains_key("authorization"));
    assert_eq!(
        requests[0].headers.get("x-gateway").map(String::as_str),
        Some("gw-value")
    );
    assert_eq!(requests[0].body["temperature"], 0.3);
    assert_eq!(requests[0].body["model"], "model-x");
    assert!(requests[0].body.get("stream_options").is_none());
}

#[tokio::test]
async fn json_error_response_surfaces_clean_error() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::raw(
            200,
            "application/json",
            r#"{"error":{"message":"bad gateway"}}"#,
        )
    }));
    let provider = ChatCompletionsProvider::new(provider_config(&server)).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("JSON instead of an SSE stream"), "{error}");
}

#[tokio::test]
async fn empty_model_unsupported_protocol_and_bad_url_fail_before_network() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::raw(500, "text/plain", "unexpected")
    }));
    let mut config = provider_config(&server);
    config.model = String::new();
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("No model selected")
    );

    let mut config = provider_config(&server);
    config.protocol = Protocol::Anthropic;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    assert!(result.unwrap_err().to_string().contains("not supported"));

    let mut config = provider_config(&server);
    config.base_url = "ftp://example.invalid/v1".into();
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    assert!(result.unwrap_err().to_string().contains("invalid baseUrl"));
    assert_eq!(server.request_count(), 0);
}

#[tokio::test]
async fn http_500_is_not_retried() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::raw(500, "text/plain", "deterministic router bug")
    }));
    let mut config = provider_config(&server);
    config.max_retries = 3;
    config.retry_base_delay_ms = 1;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("HTTP 500"), "{error}");
    assert_eq!(server.request_count(), 1, "HTTP 500 must fail on attempt 1");
}

#[tokio::test]
async fn connect_timeout_is_not_retried() {
    let server = FakeServer::start(Box::new(|_req, _| {
        let mut spec = ResponseSpec::sse(vec![
            sse_line(&json!({"choices":[{"index":0,"delta":{"content":"late"}}]})),
            sse_line(&json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})),
            b"data: [DONE]\n\n".to_vec(),
        ]);
        spec.header_delay = Some(Duration::from_millis(800));
        spec
    }));
    let mut config = provider_config(&server);
    config.connect_timeout_ms = Some(100);
    config.idle_timeout_ms = Some(5000);
    config.max_retries = 3;
    config.retry_base_delay_ms = 1;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let started = Instant::now();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("timed out"), "{error}");
    assert_eq!(
        server.request_count(),
        1,
        "a connection timeout must fail on attempt 1"
    );
    assert!(
        started.elapsed() < Duration::from_millis(700),
        "took {:?}",
        started.elapsed()
    );
}

#[tokio::test]
async fn truncated_sse_stream_errors_and_never_returns_partial_tool_calls() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::sse(vec![sse_line(&json!({
            "choices": [{
                "index": 0,
                "delta": {
                    "tool_calls": [{
                        "index": 0,
                        "id": "call_cut",
                        "type": "function",
                        "function": {"name": "read", "arguments": "{\"path\":\"a.txt\"}"}
                    }]
                }
            }]
        }))])
    }));
    let provider = ChatCompletionsProvider::new(provider_config(&server)).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(
        error.contains("Stream ended before [DONE] or a finish_reason (cut off)"),
        "{error}"
    );
}

#[tokio::test]
async fn non_sse_plain_text_200_body_is_rejected_cleanly() {
    let secret = "sk-test-secret-key-123456";
    let server = FakeServer::start(Box::new(move |_req, _| {
        ResponseSpec::raw(
            200,
            "text/plain",
            &format!("plain text page echoing {secret}"),
        )
    }));
    let provider = ChatCompletionsProvider::new(provider_config(&server)).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("Response is not an SSE stream"), "{error}");
    assert!(!error.contains(secret), "{error}");
    assert!(error.contains("[redacted]"), "{error}");
}

#[tokio::test]
async fn empty_200_body_reports_stream_closed_with_no_data() {
    let server = FakeServer::start(Box::new(|_req, _| {
        ResponseSpec::raw(200, "text/event-stream", "")
    }));
    let provider = ChatCompletionsProvider::new(provider_config(&server)).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("Stream closed with no data"), "{error}");
}

#[tokio::test]
async fn url_query_secret_and_boundary_secret_are_redacted_before_clip() {
    let url_secret = "sk-url-secret-123456";
    let api_key = "sk-config-key-999999";
    let prefix = format!("url https://example.invalid/v1?api_key={url_secret} ");
    let pad = 480usize.saturating_sub(prefix.chars().count());
    // The API key starts around character 481, straddling the 500-char clip boundary.
    let body = format!(
        "\u{1b}[31m{prefix}{} {api_key}\u{1b}[0m\u{07}",
        "x".repeat(pad)
    );
    let server = FakeServer::start(Box::new(move |_req, _| {
        ResponseSpec::raw(401, "text/plain", &body)
    }));
    let mut base = server.base_url();
    base = base.replace("http://", "http://user:pass@") + "?api_key=sk-url-secret-123456";
    let mut config = ProviderConfig::new(base, api_key, "test-model");
    config.max_retries = 0;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    let error = result.unwrap_err().to_string();
    assert!(error.contains("HTTP 401"), "{error}");
    assert!(!error.contains(api_key), "{error}");
    assert!(!error.contains("sk-config-key"), "{error}");
    assert!(!error.contains(url_secret), "{error}");
    assert!(!error.contains("sk-url-secret"), "{error}");
    assert!(!error.contains("user:pass"), "{error}");
    assert!(error.contains("[redacted]"), "{error}");
    assert!(!error.contains('\u{1b}'), "escape leaked: {error:?}");
    assert!(!error.contains('\u{07}'), "control leaked: {error:?}");
}

#[tokio::test]
async fn http_date_retry_after_in_the_past_retries_immediately() {
    let server = FakeServer::start(Box::new(|_req, index| match index {
        0 => ResponseSpec::raw(429, "text/plain", "rate limited")
            .with_header("Retry-After", "Sun, 06 Nov 1994 08:49:37 GMT"),
        _ => ResponseSpec::sse(vec![
            sse_line(&json!({"choices":[{"index":0,"delta":{"content":"ok"}}]})),
            sse_line(&json!({"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]})),
            b"data: [DONE]\n\n".to_vec(),
        ]),
    }));
    let mut config = provider_config(&server);
    config.max_retries = 1;
    config.retry_base_delay_ms = 5_000;
    config.retry_max_delay_ms = 10_000;
    let provider = ChatCompletionsProvider::new(config).unwrap();
    let started = Instant::now();
    let (result, _) = run_turn(&provider, &request(vec![]), &CancellationToken::new()).await;
    assert!(result.is_ok());
    assert_eq!(server.request_count(), 2);
    assert!(started.elapsed() < Duration::from_secs(1));
}
