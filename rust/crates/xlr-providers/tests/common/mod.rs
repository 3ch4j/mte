#![allow(dead_code)]

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::Value;

#[derive(Clone, Debug)]
pub struct FakeRequest {
    pub path: String,
    pub headers: BTreeMap<String, String>,
    pub body: Value,
}

#[derive(Clone, Debug)]
pub struct ResponseSpec {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub parts: Vec<Vec<u8>>,
    pub part_delay: Duration,
    pub hold_open: Option<Duration>,
    pub send_content_length: bool,
    pub header_delay: Option<Duration>,
}

impl ResponseSpec {
    pub fn sse(parts: Vec<Vec<u8>>) -> Self {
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

    pub fn raw(status: u16, content_type: &str, body: &str) -> Self {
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

    pub fn with_header(mut self, name: &str, value: &str) -> Self {
        self.headers.push((name.into(), value.into()));
        self
    }
}

pub struct FakeServer {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<FakeRequest>>>,
    counter: Arc<AtomicUsize>,
}

type Handler = Box<dyn Fn(FakeRequest, usize) -> ResponseSpec + Send + Sync + 'static>;

impl FakeServer {
    pub fn start(handler: Handler) -> Self {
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

    pub fn base_url(&self) -> String {
        format!("http://{}/v1", self.addr)
    }

    pub fn origin_url(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn request_count(&self) -> usize {
        self.counter.load(Ordering::SeqCst)
    }

    pub fn requests(&self) -> Vec<FakeRequest> {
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

pub fn sse_data(value: &Value) -> Vec<u8> {
    format!("data: {value}\n\n").into_bytes()
}

pub fn sse_event(event: &str, value: &Value) -> Vec<u8> {
    format!("event: {event}\ndata: {value}\n\n").into_bytes()
}

pub fn sse_done() -> Vec<u8> {
    b"data: [DONE]\n\n".to_vec()
}

/// Construct a dummy credential at runtime so repository secret scanners never see a literal key.
pub fn dummy_key(label: &str) -> String {
    ["sk", "test", label, "123456"].join("-")
}

pub fn request(
    messages: Vec<xlr_core::Message>,
    tools: Vec<xlr_core::ToolSchema>,
) -> xlr_core::ChatRequest {
    xlr_core::ChatRequest {
        model: String::new(),
        messages,
        tools,
    }
}

pub fn tool_schema(name: &str, description: &str, parameters: Value) -> xlr_core::ToolSchema {
    xlr_core::ToolSchema {
        name: name.into(),
        description: description.into(),
        parameters,
    }
}

pub fn endpoint_paths(server: &FakeServer) -> Vec<String> {
    server
        .requests()
        .into_iter()
        .map(|request| request.path)
        .collect()
}

pub fn parse_json_request_body(request: &FakeRequest) -> &Value {
    &request.body
}

pub fn raw_json_request_body(value: Value) -> Value {
    value
}

pub fn sample_texts() -> (Vec<u8>, Vec<u8>) {
    let hello =
        b"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"Hel\"}]}}]}\n\n".to_vec();
    let tail =
        b"data: {\"candidates\":[{\"content\":{\"parts\":[{\"text\":\"lo\"}]}}]}\n\n".to_vec();
    (hello, tail)
}

pub fn json_line(value: Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(&value).unwrap();
    bytes.push(b'\n');
    bytes
}
