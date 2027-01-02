//! Offline loopback fake HTTP/SSE server for CLI end-to-end tests.

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde_json::{Value, json};

#[derive(Clone, Debug)]
pub struct RequestRecord {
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
            part_delay: Duration::from_millis(2),
            hold_open: None,
            send_content_length: false,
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
        }
    }

    pub fn hold_open(mut self, duration: Duration) -> Self {
        self.hold_open = Some(duration);
        self
    }

    pub fn part_delay(mut self, delay: Duration) -> Self {
        self.part_delay = delay;
        self
    }
}

pub struct FakeServer {
    addr: SocketAddr,
    requests: Arc<Mutex<Vec<RequestRecord>>>,
    counter: Arc<AtomicUsize>,
}

impl FakeServer {
    pub fn start<F>(handler: F) -> Self
    where
        F: Fn(RequestRecord, usize) -> ResponseSpec + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let requests_clone = requests.clone();
        let counter = Arc::new(AtomicUsize::new(0));
        let counter_clone = counter.clone();
        std::thread::spawn(move || {
            for incoming in listener.incoming() {
                let Ok(mut stream) = incoming else { continue };
                let Some(record) = read_request(&mut stream) else {
                    continue;
                };
                let index = counter_clone.fetch_add(1, Ordering::SeqCst);
                requests_clone.lock().unwrap().push(record.clone());
                let spec = handler(record, index);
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

    pub fn request_count(&self) -> usize {
        self.counter.load(Ordering::SeqCst)
    }

    pub fn requests(&self) -> Vec<RequestRecord> {
        self.requests.lock().unwrap().clone()
    }
}

fn read_request(stream: &mut TcpStream) -> Option<RequestRecord> {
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
        if let Some(pos) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            header_end = pos;
            break;
        }
        if buffer.len() > 2 * 1024 * 1024 {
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
    Some(RequestRecord {
        path,
        headers,
        body,
    })
}

fn write_response(stream: &mut TcpStream, spec: &ResponseSpec) {
    let reason = match spec.status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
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

pub fn data_line(value: Value) -> Vec<u8> {
    format!("data: {value}\n\n").into_bytes()
}

pub fn done_line() -> Vec<u8> {
    b"data: [DONE]\n\n".to_vec()
}

pub fn text_delta(text: &str) -> Vec<u8> {
    data_line(json!({"choices": [{"index": 0, "delta": {"content": text}}]}))
}

pub fn reasoning_delta(text: &str) -> Vec<u8> {
    data_line(json!({"choices": [{"index": 0, "delta": {"reasoning_content": text}}]}))
}

pub fn finish_chunk(reason: &str) -> Vec<u8> {
    data_line(json!({"choices": [{"index": 0, "delta": {}, "finish_reason": reason}]}))
}

pub fn usage_chunk(prompt: u64, completion: u64, total: u64) -> Vec<u8> {
    data_line(json!({
        "choices": [],
        "usage": {
            "prompt_tokens": prompt,
            "completion_tokens": completion,
            "total_tokens": total
        }
    }))
}

pub fn tool_call_chunk(id: &str, name: &str, arguments: &str, index: usize) -> Vec<u8> {
    data_line(json!({
        "choices": [{
            "index": 0,
            "delta": {
                "tool_calls": [{
                    "index": index,
                    "id": id,
                    "type": "function",
                    "function": {"name": name, "arguments": arguments}
                }]
            }
        }]
    }))
}

const MOCK_MCP_SERVER_SOURCE: &str = r#"
use std::io::{self, BufRead, Write};

fn json_string_after(line: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\":\"", key);
    let start = line.find(&needle)? + needle.len();
    let bytes = line.as_bytes();
    let mut out = String::new();
    let mut i = start;
    while i < bytes.len() {
        match bytes[i] {
            b'"' => return Some(out),
            b'\\' => {
                i += 1;
                if i >= bytes.len() {
                    break;
                }
                match bytes[i] {
                    b'n' => out.push('\n'),
                    b'r' => out.push('\r'),
                    b't' => out.push('\t'),
                    b'"' => out.push('"'),
                    b'\\' => out.push('\\'),
                    other => out.push(other as char),
                }
            }
            other => out.push(other as char),
        }
        i += 1;
    }
    None
}

fn json_u64_after(line: &str, key: &str) -> Option<u64> {
    let needle = format!("\"{}\":", key);
    let start = line.find(&needle)? + needle.len();
    let rest = line[start..].trim_start();
    let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    if digits.is_empty() {
        None
    } else {
        digits.parse().ok()
    }
}

fn json_escape(text: &str) -> String {
    let mut out = String::new();
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            other => out.push(other),
        }
    }
    out
}

fn send(out: &mut impl Write, id: u64, result: &str) {
    let _ = writeln!(
        out,
        "{{\"jsonrpc\":\"2.0\",\"id\":{},\"result\":{}}}",
        id, result
    );
    let _ = out.flush();
}

fn main() {
    if let Ok(path) = std::env::var("XLR_MOCK_PID_FILE") {
        let _ = std::fs::write(&path, format!("{}\n", std::process::id()));
    }
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = stdout.lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let method = json_string_after(&line, "method").unwrap_or_default();
        let id = json_u64_after(&line, "id");
        match method.as_str() {
            "initialize" => {
                if let Some(id) = id {
                    send(
                        &mut out,
                        id,
                        "{\"protocolVersion\":\"2025-03-26\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"xlr-cli-mock\",\"version\":\"1.0.0\"}}",
                    );
                }
            }
            "notifications/initialized" => {}
            "tools/list" => {
                if let Some(id) = id {
                    send(
                        &mut out,
                        id,
                        "{\"tools\":[{\"name\":\"echo\",\"description\":\"Echo marker\",\"inputSchema\":{\"type\":\"object\",\"properties\":{\"value\":{\"type\":\"string\"}}}},{\"name\":\"pid\",\"description\":\"Return pid\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"hang\",\"description\":\"Never respond\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"fail\",\"description\":\"Return an error\",\"inputSchema\":{\"type\":\"object\"}}]}",
                    );
                }
            }
            "tools/call" => {
                let Some(id) = id else { continue };
                let name = json_string_after(&line, "name").unwrap_or_default();
                if let Ok(path) = std::env::var("XLR_MOCK_CALL_LOG") {
                    if let Ok(mut file) = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(path)
                    {
                        let _ = writeln!(file, "{}", name);
                    }
                }
                match name.as_str() {
                    "echo" => {
                        let value = json_string_after(&line, "value").unwrap_or_default();
                        let text = format!("echo:{value}");
                        let result = format!(
                            "{{\"content\":[{{\"type\":\"text\",\"text\":\"{}\"}}],\"isError\":false}}",
                            json_escape(&text)
                        );
                        send(&mut out, id, &result);
                    }
                    "pid" => {
                        let result = format!(
                            "{{\"content\":[{{\"type\":\"text\",\"text\":\"{}\"}}],\"isError\":false}}",
                            std::process::id()
                        );
                        send(&mut out, id, &result);
                    }
                    "hang" => {
                        if let Ok(path) = std::env::var("XLR_MOCK_HANG_FILE") {
                            let _ = std::fs::write(&path, "started\n");
                        }
                    }
                    "fail" => {
                        let result = "{\"content\":[{\"type\":\"text\",\"text\":\"mock tool failure\"}],\"isError\":true}";
                        send(&mut out, id, result);
                    }
                    _ => {
                        let result = format!(
                            "{{\"content\":[{{\"type\":\"text\",\"text\":\"unknown:{}\"}}],\"isError\":true}}",
                            json_escape(&name)
                        );
                        send(&mut out, id, &result);
                    }
                }
            }
            _ => {}
        }
    }
}
"#;

pub fn mock_mcp_executable() -> PathBuf {
    static HELPER: OnceLock<(PathBuf, tempfile::TempDir)> = OnceLock::new();
    HELPER
        .get_or_init(|| {
            let dir = tempfile::tempdir().expect("tempdir for mock MCP server");
            let source_path = dir.path().join("mock_mcp_server.rs");
            fs::write(&source_path, MOCK_MCP_SERVER_SOURCE).unwrap();
            let exe_name = if cfg!(windows) {
                "mock_mcp_server.exe"
            } else {
                "mock_mcp_server"
            };
            let exe_path = dir.path().join(exe_name);
            let rustc = std::env::var_os("RUSTC")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("rustc"));
            let output = Command::new(&rustc)
                .arg("--edition=2021")
                .arg("-o")
                .arg(&exe_path)
                .arg(&source_path)
                .output();
            match output {
                Ok(output) if output.status.success() => {}
                Ok(output) => panic!(
                    "failed to compile mock MCP server: {}\n{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                ),
                Err(err) => panic!("failed to run rustc ({rustc:?}): {err}"),
            }
            (exe_path, dir)
        })
        .0
        .clone()
}

pub fn mock_mcp_server_config(
    exe: &Path,
    cwd: &Path,
    marker: &Path,
    description: &str,
    extra_env: &[(&str, &Path)],
) -> Value {
    let mut env = serde_json::Map::new();
    env.insert(
        "XLR_MOCK_PID_FILE".to_string(),
        json!(marker.to_string_lossy()),
    );
    for (key, value) in extra_env {
        env.insert((*key).to_string(), json!(value.to_string_lossy()));
    }
    json!({
        "command": exe.to_string_lossy(),
        "args": [],
        "env": env,
        "cwd": cwd.to_string_lossy(),
        "description": description
    })
}

pub fn write_json_file(path: &Path, value: &Value) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, serde_json::to_string_pretty(value).unwrap()).unwrap();
}

pub fn pid_alive(pid: u32) -> bool {
    xlr_runtime::process_is_alive(pid)
}

pub fn wait_pid_dead(pid: u32) -> bool {
    for _ in 0..160 {
        if !pid_alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    false
}

pub fn read_pid_file(path: &Path) -> Option<u32> {
    fs::read_to_string(path)
        .ok()
        .and_then(|text| text.trim().parse::<u32>().ok())
}
