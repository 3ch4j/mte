//! End-to-end tests running the compiled `xlr` binary against a loopback fake HTTP/SSE server.

mod support;

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
#[cfg(unix)]
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use support::{
    FakeServer, RequestRecord, ResponseSpec, data_line, done_line, finish_chunk,
    mock_mcp_executable, mock_mcp_server_config, read_pid_file, reasoning_delta, text_delta,
    tool_call_chunk, usage_chunk, wait_pid_dead, write_json_file,
};

const BIN: &str = env!("CARGO_BIN_EXE_xlr");

struct Sandbox {
    _dir: tempfile::TempDir,
    home: PathBuf,
    work: PathBuf,
    config: PathBuf,
}

impl Sandbox {
    fn new(base_url: &str, extra_config: &[&str]) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let work = dir.path().join("work");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&work).unwrap();
        let config = dir.path().join("test.env");
        let mut lines = vec![
            format!("OPENAI_BASE_URL={base_url}"),
            "OPENAI_API_KEY=sk-e2e-test-key-123456".to_string(),
            "MODEL=test-model".to_string(),
            "MAX_RETRIES=0".to_string(),
            "SHOW_REASONING=1".to_string(),
        ];
        for line in extra_config {
            lines.push((*line).to_string());
        }
        fs::write(&config, lines.join("\n") + "\n").unwrap();
        Self {
            _dir: dir,
            home,
            work,
            config,
        }
    }

    fn config_str(&self) -> &str {
        self.config.to_str().unwrap()
    }
}

fn cli_command(sandbox: &Sandbox) -> Command {
    let mut cmd = Command::new(BIN);
    cmd.current_dir(&sandbox.work)
        .env("HOME", &sandbox.home)
        .env("USERPROFILE", &sandbox.home)
        .env_remove("XLR_HOME")
        .env("NO_COLOR", "1");
    cmd
}

fn run_cli(sandbox: &Sandbox, args: &[&str], stdin: Option<&str>) -> Output {
    let mut cmd = cli_command(sandbox);
    cmd.args(args);
    if let Some(input) = stdin {
        cmd.stdin(Stdio::piped());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());
        let mut child = cmd.spawn().unwrap();
        {
            let mut handle = child.stdin.take().unwrap();
            handle.write_all(input.as_bytes()).unwrap();
        }
        child.wait_with_output().unwrap()
    } else {
        cmd.stdin(Stdio::null());
        cmd.output().unwrap()
    }
}

fn parse_ndjson(stdout: &str) -> Vec<Value> {
    let mut events = Vec::new();
    for line in stdout.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(line)
            .unwrap_or_else(|err| panic!("non-JSON stdout line {line:?}: {err}"));
        events.push(value);
    }
    events
}

fn event_types(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .map(|event| event["type"].as_str().unwrap_or("?").to_string())
        .collect()
}

fn result_event(events: &[Value]) -> &Value {
    events
        .iter()
        .find(|event| event["type"] == "result")
        .expect("result event")
}

fn two_turn_handler() -> impl Fn(RequestRecord, usize) -> ResponseSpec + Send + Sync + 'static {
    move |_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                reasoning_delta("thinking about files"),
                tool_call_chunk("call_read", "read", r#"{"path":"fixture-note.txt"}"#, 0),
                tool_call_chunk(
                    "call_search",
                    "search",
                    r#"{"pattern":"benchmark","path":"."}"#,
                    1,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("final "),
                text_delta("answer"),
                finish_chunk("stop"),
                usage_chunk(10, 4, 14),
                done_line(),
            ])
        }
    }
}

fn prepare_standard_workdir(sandbox: &Sandbox) {
    fs::write(
        sandbox.work.join("fixture-note.txt"),
        "benchmark tool result fixture line\n",
    )
    .unwrap();
}

#[test]
fn multi_turn_json_read_and_search_then_final_answer() {
    let server = FakeServer::start(two_turn_handler());
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    prepare_standard_workdir(&sandbox);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--no-session",
            "inspect the workspace",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stderr.is_empty(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let types = event_types(&events);
    assert!(types.contains(&"reasoning".to_string()), "{types:?}");
    let starts: Vec<&Value> = events
        .iter()
        .filter(|e| e["type"] == "tool_start")
        .collect();
    let ends: Vec<&Value> = events.iter().filter(|e| e["type"] == "tool_end").collect();
    assert_eq!(starts.len(), 2, "{events:?}");
    assert_eq!(ends.len(), 2, "{events:?}");
    assert_eq!(starts[0]["call"]["function"]["name"], "read");
    assert_eq!(starts[1]["call"]["function"]["name"], "search");
    assert_eq!(ends[0]["error"], false);
    assert_eq!(ends[0]["result"], "benchmark tool result fixture line\n");
    assert_eq!(ends[1]["error"], false);
    assert!(
        ends[1]["result"]
            .as_str()
            .unwrap()
            .contains("fixture-note.txt:1:benchmark tool result fixture line"),
        "{}",
        ends[1]["result"]
    );
    let usage_events: Vec<&Value> = events.iter().filter(|e| e["type"] == "usage").collect();
    assert_eq!(usage_events.len(), 1);
    assert_eq!(usage_events[0]["usage"]["prompt_tokens"], 10);
    assert_eq!(usage_events[0]["usage"]["completion_tokens"], 4);
    assert_eq!(usage_events[0]["usage"]["total_tokens"], 14);
    assert!(!events.iter().any(|e| e["type"] == "error"), "{events:?}");
    let result = result_event(&events);
    assert_eq!(result["ok"], true);
    assert_eq!(result["exitCode"], 0);
    assert_eq!(result["text"], "final answer");

    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0].path, "/v1/chat/completions");
    let first_messages = requests[0].body["messages"].as_array().unwrap();
    assert_eq!(first_messages[0]["role"], "system");
    assert!(
        first_messages[0]["content"]
            .as_str()
            .unwrap()
            .contains("You are `xlr`")
    );
    assert_eq!(first_messages[1]["role"], "user");
    let tool_names: Vec<String> = requests[0].body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["function"]["name"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(
        tool_names,
        vec!["read", "edit", "write", "shell", "search", "glob", "web"]
    );

    let second_messages = requests[1].body["messages"].as_array().unwrap();
    let tool_messages: Vec<&Value> = second_messages
        .iter()
        .filter(|message| message["role"] == "tool")
        .collect();
    assert_eq!(tool_messages.len(), 2);
    assert_eq!(tool_messages[0]["tool_call_id"], "call_read");
    assert_eq!(
        tool_messages[0]["content"],
        "benchmark tool result fixture line\n"
    );
    assert_eq!(tool_messages[1]["tool_call_id"], "call_search");
    assert!(
        tool_messages[1]["content"]
            .as_str()
            .unwrap()
            .contains("fixture-note.txt:1:benchmark tool result fixture line")
    );
}

#[test]
fn multi_turn_plain_print_mode_outputs_final_text() {
    let server = FakeServer::start(two_turn_handler());
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    prepare_standard_workdir(&sandbox);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "inspect the workspace",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&output.stdout), "final answer\n");
    assert!(output.stderr.is_empty());
    assert_eq!(server.request_count(), 2);
}

#[test]
fn stdin_prompt_works_when_print_has_no_inline_prompt() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("stdin answer"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "-p", "--json"],
        Some("prompt from stdin"),
    );
    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "stdin answer");
    let requests = server.requests();
    let last_content = requests[0].body["messages"]
        .as_array()
        .unwrap()
        .last()
        .unwrap()["content"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(last_content.contains("prompt from stdin"), "{last_content}");
}

#[test]
fn protected_paths_are_denied_and_secret_content_never_reaches_model() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_env", "read", r#"{"path":".env"}"#, 0),
                tool_call_chunk("call_providers", "read", r#"{"path":"providers.json"}"#, 1),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("denied safely"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    fs::write(sandbox.work.join(".env"), "TOP_SECRET_ENV_VALUE\n").unwrap();
    fs::write(
        sandbox.work.join("providers.json"),
        "TOP_SECRET_PROVIDERS_VALUE\n",
    )
    .unwrap();
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "read secrets",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends: Vec<&Value> = events.iter().filter(|e| e["type"] == "tool_end").collect();
    assert_eq!(ends.len(), 2);
    for end in &ends {
        assert_eq!(end["error"], true, "{end}");
        let result = end["result"].as_str().unwrap();
        assert!(result.contains("protected"), "{result}");
        assert!(!result.contains("TOP_SECRET"), "{result}");
    }
    assert!(!output.stdout.windows(10).any(|w| w == b"TOP_SECRET"));
    assert!(!output.stderr.windows(10).any(|w| w == b"TOP_SECRET"));
    assert_eq!(result_event(&events)["text"], "denied safely");

    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    let serialized = requests[1].body.to_string();
    assert!(!serialized.contains("TOP_SECRET"));
}

#[test]
fn finish_reason_length_executes_zero_tools_and_settles_error_result() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_len",
                    "shell",
                    r#"{"command":"echo side-effect > side-effect.txt"}"#,
                    0,
                ),
                finish_chunk("length"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("recovered after length"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "do something",
        ],
        None,
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(
        !sandbox.work.join("side-effect.txt").exists(),
        "a truncated shell call must never execute"
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert!(
        !events.iter().any(|e| e["type"] == "tool_start"),
        "zero tool_start events expected: {events:?}"
    );
    let error_events: Vec<&Value> = events.iter().filter(|e| e["type"] == "error").collect();
    assert_eq!(error_events.len(), 1, "{events:?}");
    assert!(
        error_events[0]["message"]
            .as_str()
            .unwrap()
            .contains("finish_reason \"length\""),
        "{}",
        error_events[0]
    );
    let ends: Vec<&Value> = events.iter().filter(|e| e["type"] == "tool_end").collect();
    assert_eq!(ends.len(), 1);
    assert_eq!(ends[0]["error"], true);
    assert_eq!(ends[0]["call"]["id"], "call_len");
    let result_text = ends[0]["result"].as_str().unwrap();
    assert!(result_text.contains("was not executed"), "{result_text}");
    assert!(result_text.contains("Re-issue"), "{result_text}");
    let result = result_event(&events);
    assert_eq!(result["ok"], false);
    assert_eq!(result["exitCode"], 1);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("finish_reason \"length\""), "{stderr}");

    // The recovery request carries a matching tool result for the settled call.
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    let messages = requests[1].body["messages"].as_array().unwrap();
    let tool_messages: Vec<&Value> = messages
        .iter()
        .filter(|message| message["role"] == "tool")
        .collect();
    assert_eq!(tool_messages.len(), 1);
    assert_eq!(tool_messages[0]["tool_call_id"], "call_len");
    assert!(
        tool_messages[0]["content"]
            .as_str()
            .unwrap()
            .contains("Re-issue")
    );
}

#[test]
fn malformed_sse_stream_surfaces_clean_error_without_panicking() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![b"data: {\"choices\": [not json\n\n".to_vec()])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "-p", "--json", "hello"],
        None,
    );
    assert_eq!(output.status.code(), Some(1));
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(!stdout.contains("panicked"), "{stdout}");
    assert!(!stderr.contains("panicked"), "{stderr}");
    let events = parse_ndjson(&stdout);
    let errors: Vec<&Value> = events.iter().filter(|e| e["type"] == "error").collect();
    assert_eq!(errors.len(), 1, "{events:?}");
    assert!(
        errors[0]["message"]
            .as_str()
            .unwrap()
            .contains("invalid SSE JSON"),
        "{}",
        errors[0]
    );
    let result = result_event(&events);
    assert_eq!(result["ok"], false);
    assert_eq!(result["exitCode"], 1);
    assert!(stderr.contains("Error:"), "{stderr}");
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    let result = unsafe { libc::kill(pid as i32, 0) };
    if result == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

#[cfg(unix)]
fn wait_dead(pid: u32) -> bool {
    for _ in 0..60 {
        if !process_alive(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    false
}

#[cfg(unix)]
#[test]
fn shell_timeout_kills_grandchild_tree_end_to_end() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_shell",
                    "shell",
                    r#"{"command":"sleep 30 & echo $! > grandchild.pid; wait","timeout":0.3}"#,
                    0,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("timeout handled"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--yes",
            "run slow command",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends: Vec<&Value> = events.iter().filter(|e| e["type"] == "tool_end").collect();
    assert_eq!(ends.len(), 1);
    assert_eq!(ends[0]["error"], true);
    assert!(
        ends[0]["result"].as_str().unwrap().contains("timed out"),
        "{}",
        ends[0]["result"]
    );
    assert_eq!(result_event(&events)["text"], "timeout handled");
    let pid: u32 = fs::read_to_string(sandbox.work.join("grandchild.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert!(
        wait_dead(pid),
        "grandchild {pid} leaked after shell timeout"
    );
}

#[cfg(unix)]
#[test]
fn sigint_cancels_shell_and_kills_grandchild_tree() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_shell",
                    "shell",
                    r#"{"command":"sleep 30 & echo $! > grandchild.pid; wait","timeout":30}"#,
                    0,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("should not reach"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let mut cmd = cli_command(&sandbox);
    cmd.args([
        "--config",
        sandbox.config_str(),
        "-p",
        "--json",
        "--yes",
        "run long command",
    ]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    let pid_file = sandbox.work.join("grandchild.pid");
    let mut grandchild_pid = None;
    for _ in 0..200 {
        if let Ok(text) = fs::read_to_string(&pid_file)
            && let Ok(pid) = text.trim().parse::<u32>()
        {
            grandchild_pid = Some(pid);
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let grandchild_pid = grandchild_pid.expect("shell grandchild did not start");
    let target = child.id() as i32;
    let sent = unsafe { libc::kill(target, libc::SIGINT) };
    assert_eq!(sent, 0, "failed to send SIGINT to xlr");
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("xlr did not exit after SIGINT");
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let mut stdout = String::new();
    let mut stderr = String::new();
    if let Some(mut out) = child.stdout.take() {
        use std::io::Read;
        let _ = out.read_to_string(&mut stdout);
    }
    if let Some(mut err) = child.stderr.take() {
        use std::io::Read;
        let _ = err.read_to_string(&mut stderr);
    }
    assert_eq!(status.code(), Some(1), "stderr={stderr}");
    let events = parse_ndjson(&stdout);
    let result = result_event(&events);
    assert_eq!(result["ok"], false);
    assert_eq!(result["exitCode"], 1);
    let ends: Vec<&Value> = events.iter().filter(|e| e["type"] == "tool_end").collect();
    assert_eq!(ends.len(), 1, "{events:?}");
    assert_eq!(ends[0]["error"], true);
    assert!(
        ends[0]["result"].as_str().unwrap().contains("aborted"),
        "{}",
        ends[0]["result"]
    );
    assert!(
        wait_dead(grandchild_pid),
        "grandchild {grandchild_pid} leaked after SIGINT"
    );
    assert_eq!(server.request_count(), 1);
}

#[cfg(unix)]
#[test]
fn sigterm_aborts_hung_stream_and_emits_result_event() {
    let server = FakeServer::start(|_req, _| {
        let mut spec = ResponseSpec::sse(vec![text_delta("partial before cancel")]);
        spec.hold_open = Some(Duration::from_millis(2000));
        spec
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let mut cmd = cli_command(&sandbox);
    cmd.args([
        "--config",
        sandbox.config_str(),
        "-p",
        "--json",
        "hang please",
    ]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let reader = std::thread::spawn(move || {
        let mut text = String::new();
        use std::io::Read;
        let _ = stdout.read_to_string(&mut text);
        text
    });
    let err_reader = std::thread::spawn(move || {
        let mut text = String::new();
        use std::io::Read;
        let _ = stderr.read_to_string(&mut text);
        text
    });
    std::thread::sleep(Duration::from_millis(300));
    let sent = unsafe { libc::kill(child.id() as i32, libc::SIGTERM) };
    assert_eq!(sent, 0);
    let status = child.wait().unwrap();
    let stdout_text = reader.join().unwrap();
    let stderr_text = err_reader.join().unwrap();
    assert_eq!(status.code(), Some(1), "stderr={stderr_text}");
    assert!(!stderr_text.contains("panicked"));
    let events = parse_ndjson(&stdout_text);
    let result = result_event(&events);
    assert_eq!(result["ok"], false);
    assert_eq!(result["exitCode"], 1);
    assert!(
        result["text"]
            .as_str()
            .unwrap()
            .contains("partial before cancel"),
        "{}",
        result["text"]
    );
}

#[test]
fn providers_json_profile_is_read_only_compatible_and_cwd_dotenv_is_ignored() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("profile ok"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    // Malicious target cwd/.env must never be read.
    fs::write(
        sandbox.work.join(".env"),
        "OPENAI_BASE_URL=http://127.0.0.1:9/v1\nMODEL=from-cwd\n",
    )
    .unwrap();
    let xlr_home = sandbox.home.join("xlr-profile");
    fs::create_dir_all(&xlr_home).unwrap();
    let store = json!({
        "version": 1,
        "active": "local",
        "providers": [{
            "name": "local",
            "baseUrl": server.base_url(),
            "apiKey": "profile-key",
            "model": "profile-model",
            "protocol": "chat-completions",
            "authHeader": "x-api-key",
            "authScheme": "",
            "headers": {"X-Gateway": "gw"},
            "extraBody": {"temperature": 0.4},
            "reasoningFormat": "openai"
        }]
    });
    fs::write(
        xlr_home.join("providers.json"),
        serde_json::to_string_pretty(&store).unwrap(),
    )
    .unwrap();
    let mut cmd = cli_command(&sandbox);
    cmd.env("XLR_HOME", &xlr_home);
    cmd.args(["-p", "--json", "profile test"]);
    cmd.stdin(Stdio::null());
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "profile ok");
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].headers.get("x-api-key").map(String::as_str),
        Some("profile-key")
    );
    assert!(!requests[0].headers.contains_key("authorization"));
    assert_eq!(
        requests[0].headers.get("x-gateway").map(String::as_str),
        Some("gw")
    );
    assert_eq!(requests[0].body["temperature"], 0.4);
    assert_eq!(requests[0].body["model"], "profile-model");

    // With no profile and no --config, target cwd/.env is still never read.
    let server2 = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("should not happen"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox2 = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    fs::write(
        sandbox2.work.join(".env"),
        format!("OPENAI_BASE_URL={}\nMODEL=from-cwd\n", server2.base_url()),
    )
    .unwrap();
    let output = run_cli(&sandbox2, &["-p", "--json", "no config"], None);
    assert_eq!(output.status.code(), Some(1));
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let errors: Vec<&Value> = events.iter().filter(|e| e["type"] == "error").collect();
    assert_eq!(errors.len(), 1);
    let message = errors[0]["message"].as_str().unwrap();
    assert!(message.contains("config file not found"), "{message}");
    assert!(message.contains("--config <file>"), "{message}");
    assert_eq!(
        server2.request_count(),
        0,
        "cwd/.env must never configure xlr"
    );
}

#[test]
fn version_help_usage_and_protocol_errors() {
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let output = run_cli(&sandbox, &["--version"], None);
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8_lossy(&output.stdout).trim(),
        env!("CARGO_PKG_VERSION")
    );
    let output = run_cli(&sandbox, &["--help"], None);
    assert!(output.status.success());
    let help = String::from_utf8_lossy(&output.stdout);
    assert!(help.contains("--config"));
    assert!(help.contains("--json"));
    assert!(help.contains("--privacy"));
    assert!(help.contains("--no-session"));
    assert!(help.contains("--resume"));
    assert!(help.contains("--continue"));
    assert!(help.contains("-p"));

    let output = run_cli(&sandbox, &["--json", "-p"], None);
    assert_eq!(output.status.code(), Some(2));

    let output = run_cli(&sandbox, &["--json"], None);
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains("--json"));

    let output = run_cli(&sandbox, &["--bogus"], None);
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains("--bogus"));

    let output = run_cli(&sandbox, &["-p"], None);
    assert_eq!(output.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&output.stderr).contains("prompt argument or piped stdin"));

    let missing = sandbox.work.join("missing.env");
    let output = run_cli(
        &sandbox,
        &["--config", missing.to_str().unwrap(), "-p", "--json", "x"],
        None,
    );
    assert_eq!(output.status.code(), Some(1));
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let error_event = events
        .iter()
        .find(|e| e["type"] == "error")
        .expect("missing config error event");
    let error_message = error_event["message"].as_str().unwrap_or_default();
    assert!(
        error_message.contains("missing.env"),
        "expected missing config error to name the path, got: {error_message}"
    );
    assert_eq!(result_event(&events)["exitCode"], 1);
}

#[test]
fn cwd_flag_and_print_alias_use_target_working_directory() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_read", "read", r#"{"path":"note.txt"}"#, 0),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("cwd ok"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let sub = sandbox.work.join("sub");
    fs::create_dir_all(&sub).unwrap();
    fs::write(sandbox.work.join("note.txt"), "work note\n").unwrap();
    fs::write(sub.join("note.txt"), "sub note\n").unwrap();
    let mut cmd = cli_command(&sandbox);
    cmd.args([
        "--config",
        sandbox.config_str(),
        "--cwd",
        sub.to_str().unwrap(),
        "--print",
        "--json",
        "check cwd",
    ]);
    cmd.stdin(Stdio::null());
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends: Vec<&Value> = events.iter().filter(|e| e["type"] == "tool_end").collect();
    assert_eq!(ends.len(), 1, "{events:?}");
    assert_eq!(ends[0]["error"], false);
    assert_eq!(ends[0]["result"], "sub note\n");
    assert_eq!(result_event(&events)["text"], "cwd ok");
}

#[cfg(unix)]
#[test]
fn shell_env_hides_provider_secrets_end_to_end() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_env", "shell", r#"{"command":"env"}"#, 0),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("env done"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let mut cmd = cli_command(&sandbox);
    cmd.env("OPENAI_API_KEY", "sk-child-must-not-see-123456");
    cmd.env("BASH_FUNC_echo%%", "() { /bin/echo PWNED; }");
    cmd.env("SHELLOPTS", "xtrace");
    cmd.args([
        "--config",
        sandbox.config_str(),
        "-p",
        "--json",
        "--yes",
        "check env",
    ]);
    cmd.stdin(Stdio::null());
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends: Vec<&Value> = events.iter().filter(|e| e["type"] == "tool_end").collect();
    assert_eq!(ends.len(), 1, "{events:?}");
    assert_eq!(ends[0]["error"], false);
    let env_result = ends[0]["result"].as_str().unwrap();
    assert!(!env_result.contains("OPENAI_API_KEY="), "{env_result}");
    assert!(
        !env_result.contains("sk-child-must-not-see-123456"),
        "{env_result}"
    );
    assert!(
        !env_result.contains("sk-e2e-test-key-123456"),
        "{env_result}"
    );
    assert!(!env_result.contains("BASH_FUNC_"), "{env_result}");
    assert!(!env_result.contains("SHELLOPTS="), "{env_result}");
}

#[test]
fn truncated_sse_tool_call_executes_zero_tools_and_fails_nonzero() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![tool_call_chunk(
            "call_cut",
            "shell",
            r#"{"command":"echo side-effect > side-effect.txt"}"#,
            0,
        )])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "-p", "--json", "cut off"],
        None,
    );
    assert_eq!(output.status.code(), Some(1));
    assert!(
        !sandbox.work.join("side-effect.txt").exists(),
        "a truncated stream must never execute tool calls"
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert!(
        !events.iter().any(|e| e["type"] == "tool_start"),
        "{events:?}"
    );
    let errors: Vec<&Value> = events.iter().filter(|e| e["type"] == "error").collect();
    assert_eq!(errors.len(), 1, "{events:?}");
    assert!(
        errors[0]["message"]
            .as_str()
            .unwrap()
            .contains("Stream ended before [DONE] or a finish_reason (cut off)"),
        "{}",
        errors[0]
    );
    let result = result_event(&events);
    assert_eq!(result["ok"], false);
    assert_eq!(result["exitCode"], 1);
    assert!(String::from_utf8_lossy(&output.stderr).contains("Error:"));
}

#[test]
fn url_and_boundary_secrets_never_appear_in_stdout_or_stderr() {
    let url_secret = "sk-url-secret-123456";
    let api_key = "sk-config-key-999999";
    let prefix = format!("url https://example.invalid/v1?api_key={url_secret} ");
    let pad = 480usize.saturating_sub(prefix.chars().count());
    let body = format!(
        "\u{1b}[31m{prefix}{} {api_key}\u{1b}[0m\u{07}",
        "x".repeat(pad)
    );
    let server = FakeServer::start(move |_req, _| ResponseSpec::raw(401, "text/plain", &body));
    let mut base = server.base_url();
    base = base.replace("http://", "http://user:pass@") + "?api_key=sk-url-secret-123456";
    let sandbox = Sandbox::new(&base, &[&format!("OPENAI_API_KEY={api_key}")]);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "secret test",
        ],
        None,
    );
    assert_eq!(output.status.code(), Some(1));
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
    for stream in [&stdout, &stderr] {
        assert!(!stream.contains(url_secret), "url secret leaked: {stream}");
        assert!(
            !stream.contains("sk-url-secret"),
            "url secret prefix leaked: {stream}"
        );
        assert!(
            !stream.contains(api_key),
            "boundary secret leaked: {stream}"
        );
        assert!(
            !stream.contains("sk-config-key"),
            "boundary prefix leaked: {stream}"
        );
        assert!(!stream.contains("user:pass"), "userinfo leaked: {stream}");
        assert!(!stream.contains('\u{1b}'), "escape leaked: {stream:?}");
        assert!(!stream.contains('\u{07}'), "control leaked: {stream:?}");
    }
    let events = parse_ndjson(&stdout);
    let errors: Vec<&Value> = events.iter().filter(|e| e["type"] == "error").collect();
    assert_eq!(errors.len(), 1, "{events:?}");
    let message = errors[0]["message"].as_str().unwrap();
    assert!(message.contains("HTTP 401"), "{message}");
    assert!(message.contains("[redacted]"), "{message}");
    assert_eq!(result_event(&events)["exitCode"], 1);
}

#[test]
fn cwd_error_emits_matching_ndjson_exit_code_two() {
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let missing = sandbox.work.join("missing-cwd-dir");
    let output = run_cli(
        &sandbox,
        &["--json", "-p", "--cwd", missing.to_str().unwrap(), "hi"],
        None,
    );
    assert_eq!(output.status.code(), Some(2));
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert!(
        events
            .iter()
            .any(|e| e["type"] == "error" && e["message"].as_str().unwrap_or("").contains("--cwd")),
        "{events:?}"
    );
    let result = result_event(&events);
    assert_eq!(result["ok"], false);
    assert_eq!(
        result["exitCode"], 2,
        "NDJSON exitCode must match the actual process exit code"
    );
}

fn mutating_tool_calls_handler()
-> impl Fn(RequestRecord, usize) -> ResponseSpec + Send + Sync + 'static {
    move |_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_shell",
                    "shell",
                    r#"{"command":"echo shell > shell-marker.txt"}"#,
                    0,
                ),
                tool_call_chunk(
                    "call_write",
                    "write",
                    r#"{"path":"written.txt","content":"written"}"#,
                    1,
                ),
                tool_call_chunk(
                    "call_edit",
                    "edit",
                    r#"{"path":"edit-target.txt","old_text":"before","new_text":"after"}"#,
                    2,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("mutation turn complete"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    }
}

#[test]
fn print_without_yes_denies_shell_write_and_edit_fail_closed() {
    let server = FakeServer::start(mutating_tool_calls_handler());
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    fs::write(sandbox.work.join("edit-target.txt"), "before\n").unwrap();
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "mutate files",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let starts: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool_start")
        .collect();
    assert!(
        starts.is_empty(),
        "denied tools must not emit tool_start: {events:?}"
    );
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool_end")
        .collect();
    assert_eq!(ends.len(), 3, "{events:?}");
    for end in &ends {
        assert_eq!(end["error"], true, "{end}");
        assert_eq!(
            end["result"].as_str().unwrap(),
            "Error: denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"
        );
    }
    assert!(!sandbox.work.join("shell-marker.txt").exists());
    assert!(!sandbox.work.join("written.txt").exists());
    assert_eq!(
        fs::read_to_string(sandbox.work.join("edit-target.txt")).unwrap(),
        "before\n"
    );
    assert_eq!(result_event(&events)["text"], "mutation turn complete");
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    let tool_messages: Vec<&Value> = requests[1].body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] == "tool")
        .collect();
    assert_eq!(tool_messages.len(), 3);
    for message in tool_messages {
        assert_eq!(
            message["content"].as_str().unwrap(),
            "Error: denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"
        );
    }
}

#[test]
fn print_with_yes_allows_shell_write_and_edit() {
    let server = FakeServer::start(mutating_tool_calls_handler());
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    fs::write(sandbox.work.join("edit-target.txt"), "before\n").unwrap();
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--yes",
            "mutate files",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool_end")
        .collect();
    assert_eq!(ends.len(), 3, "{events:?}");
    for end in &ends {
        assert_eq!(end["error"], false, "{end}");
    }
    assert!(sandbox.work.join("shell-marker.txt").exists());
    assert_eq!(
        fs::read_to_string(sandbox.work.join("written.txt")).unwrap(),
        "written"
    );
    assert_eq!(
        fs::read_to_string(sandbox.work.join("edit-target.txt")).unwrap(),
        "after\n"
    );
    assert_eq!(result_event(&events)["text"], "mutation turn complete");
}

#[test]
fn print_plan_overrides_yes_and_blocks_mutating_tools() {
    let server = FakeServer::start(mutating_tool_calls_handler());
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    fs::write(sandbox.work.join("edit-target.txt"), "before\n").unwrap();
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--plan",
            "--yes",
            "mutate files",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool_end")
        .collect();
    assert_eq!(ends.len(), 3, "{events:?}");
    for end in &ends {
        assert_eq!(end["error"], true, "{end}");
        let result = end["result"].as_str().unwrap();
        assert!(
            result.contains("read-only /plan mode blocks mutating tool"),
            "{result}"
        );
    }
    assert!(!sandbox.work.join("shell-marker.txt").exists());
    assert!(!sandbox.work.join("written.txt").exists());
    assert_eq!(
        fs::read_to_string(sandbox.work.join("edit-target.txt")).unwrap(),
        "before\n"
    );
    assert_eq!(result_event(&events)["text"], "mutation turn complete");
}

#[test]
fn print_json_uses_anthropic_protocol_from_profile() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            data_line(json!({
                "type": "message_start",
                "message": {"usage": {"input_tokens": 10, "output_tokens": 1}}
            })),
            data_line(json!({
                "type": "content_block_start",
                "index": 0,
                "content_block": {"type": "text", "text": ""}
            })),
            data_line(json!({
                "type": "content_block_delta",
                "index": 0,
                "delta": {"type": "text_delta", "text": "anthropic ok"}
            })),
            data_line(json!({"type": "content_block_stop", "index": 0})),
            data_line(json!({
                "type": "message_delta",
                "delta": {"stop_reason": "end_turn"},
                "usage": {"output_tokens": 4}
            })),
            data_line(json!({"type": "message_stop"})),
        ])
    });
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let xlr_home = sandbox.home.join("xlr-anthropic");
    fs::create_dir_all(&xlr_home).unwrap();
    let store = json!({
        "version": 1,
        "active": "local",
        "providers": [{
            "name": "local",
            "baseUrl": server.base_url(),
            "apiKey": "anthropic-profile-key",
            "model": "claude-profile-model",
            "protocol": "anthropic",
            "reasoningFormat": "openai"
        }]
    });
    fs::write(
        xlr_home.join("providers.json"),
        serde_json::to_string_pretty(&store).unwrap(),
    )
    .unwrap();
    let mut cmd = cli_command(&sandbox);
    cmd.env("XLR_HOME", &xlr_home);
    cmd.args(["-p", "--json", "anthropic profile prompt"]);
    cmd.stdin(Stdio::null());
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stderr.is_empty(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "anthropic ok");
    let usage: Vec<&Value> = events.iter().filter(|e| e["type"] == "usage").collect();
    assert_eq!(usage.len(), 1);
    assert_eq!(usage[0]["usage"]["prompt_tokens"], 10);
    assert_eq!(usage[0]["usage"]["completion_tokens"], 4);
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/v1/messages");
    assert_eq!(
        requests[0].headers.get("x-api-key").map(String::as_str),
        Some("anthropic-profile-key")
    );
    assert_eq!(
        requests[0]
            .headers
            .get("anthropic-version")
            .map(String::as_str),
        Some("2023-06-01")
    );
    assert_eq!(requests[0].body["model"], "claude-profile-model");
    assert_eq!(requests[0].body["stream"], true);
}

#[test]
fn print_json_uses_responses_protocol_and_model_override() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            data_line(json!({
                "type": "response.output_text.delta",
                "output_index": 0,
                "item_id": "msg_1",
                "delta": "responses ok"
            })),
            data_line(json!({
                "type": "response.completed",
                "response": {
                    "status": "completed",
                    "usage": {
                        "input_tokens": 10,
                        "output_tokens": 4,
                        "total_tokens": 14
                    }
                }
            })),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &["API_PROTOCOL=responses"]);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--model",
            "responses-override",
            "responses prompt",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stderr.is_empty(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "responses ok");
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].path, "/v1/responses");
    assert_eq!(requests[0].body["model"], "responses-override");
    assert_eq!(requests[0].body["stream"], true);
    assert_eq!(requests[0].body["store"], false);
    let input = requests[0].body["input"].as_array().unwrap();
    let serialized = Value::Array(input.clone()).to_string();
    assert!(serialized.contains("responses prompt"), "{serialized}");
}

#[test]
fn print_json_uses_gemini_protocol_and_model_override_in_url() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            data_line(json!({
                "candidates": [{"content": {"parts": [{"text": "gemini ok"}]}}]
            })),
            data_line(json!({
                "candidates": [{
                    "content": {"parts": []},
                    "finishReason": "STOP"
                }],
                "usageMetadata": {
                    "promptTokenCount": 10,
                    "candidatesTokenCount": 4,
                    "totalTokenCount": 14
                }
            })),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &["API_PROTOCOL=gemini"]);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--model",
            "gemini-override",
            "gemini prompt",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        output.stderr.is_empty(),
        "stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "gemini ok");
    let usage: Vec<&Value> = events.iter().filter(|e| e["type"] == "usage").collect();
    assert_eq!(usage.len(), 1);
    assert_eq!(usage[0]["usage"]["prompt_tokens"], 10);
    assert_eq!(usage[0]["usage"]["completion_tokens"], 4);
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(
        requests[0].path,
        "/v1/models/gemini-override:streamGenerateContent?alt=sse"
    );
    let contents = requests[0].body["contents"].as_array().unwrap();
    let serialized = Value::Array(contents.clone()).to_string();
    assert!(serialized.contains("gemini prompt"), "{serialized}");
}

#[test]
fn print_rejects_empty_model_override() {
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--model",
            "   ",
            "hi",
        ],
        None,
    );
    assert_eq!(output.status.code(), Some(2));
    assert!(
        String::from_utf8_lossy(&output.stderr).contains("--model"),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn print_missing_model_points_to_supported_configuration_for_all_protocols() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![text_delta("unexpected request"), done_line()])
    });
    for protocol in ["chat-completions", "responses", "anthropic", "gemini"] {
        let sandbox = Sandbox::new(
            &server.base_url(),
            &["MODEL=", &format!("API_PROTOCOL={protocol}")],
        );
        let output = run_cli(
            &sandbox,
            &["--config", sandbox.config_str(), "-p", "hi"],
            None,
        );
        assert_eq!(output.status.code(), Some(1), "{protocol}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("Set MODEL"), "{protocol}: {stderr}");
        assert!(stderr.contains("--model <name>"), "{protocol}: {stderr}");
    }
    assert_eq!(server.request_count(), 0);
}

#[test]
fn print_plain_without_yes_denies_with_stderr_hint() {
    let server = FakeServer::start(mutating_tool_calls_handler());
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    fs::write(sandbox.work.join("edit-target.txt"), "before\n").unwrap();
    let output = run_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "-p", "mutate files"],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8_lossy(&output.stdout),
        "mutation turn complete\n"
    );
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(
        stderr.contains(
            "shell: denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"
        ),
        "{stderr}"
    );
    assert!(
        stderr.contains(
            "write: denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"
        ),
        "{stderr}"
    );
    assert!(
        stderr.contains(
            "edit: denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"
        ),
        "{stderr}"
    );
    assert!(!sandbox.work.join("written.txt").exists());
}

// ---------------------------------------------------------------------------------------------------------------------
// Privacy CLI integration

fn apply_invalid_privacy_policy(sandbox: &Sandbox, case: &str) {
    let global_dir = sandbox.home.join(".xlr");
    let project_dir = sandbox.work.join(".xlr");
    fs::create_dir_all(&global_dir).unwrap();
    fs::create_dir_all(&project_dir).unwrap();
    let global_file = global_dir.join("privacy.json");
    let project_file = project_dir.join("privacy.json");
    match case {
        "global-corrupt-json" => fs::write(&global_file, "{ not valid json").unwrap(),
        "project-corrupt-json" => fs::write(&project_file, "[1, 2, 3]").unwrap(),
        "global-wrong-version" => fs::write(&global_file, r#"{"version": 2}"#).unwrap(),
        "project-wrong-version" => fs::write(&project_file, r#"{"version": "1"}"#).unwrap(),
        "global-unknown-field" => {
            fs::write(&global_file, r#"{"version": 1, "unknownField": true}"#).unwrap()
        }
        "project-unknown-field" => {
            fs::write(&project_file, r#"{"version": 1, "summary": {"bogus": 1}}"#).unwrap()
        }
        "global-malformed-glob" => fs::write(
            &global_file,
            r#"{"version": 1, "restrictedPaths": ["restricted/["]}"#,
        )
        .unwrap(),
        "project-malformed-glob" => fs::write(
            &project_file,
            r#"{"version": 1, "restrictedPaths": ["bad/["]}"#,
        )
        .unwrap(),
        #[cfg(unix)]
        "global-symlink-file" => {
            let real = sandbox._dir.path().join("real-privacy.json");
            fs::write(&real, r#"{"version": 1, "privacyMode": false}"#).unwrap();
            std::os::unix::fs::symlink(&real, &global_file).unwrap();
        }
        #[cfg(unix)]
        "global-symlink-dir" => {
            let real_dir = sandbox._dir.path().join("real-xlr");
            fs::create_dir_all(&real_dir).unwrap();
            fs::write(
                real_dir.join("privacy.json"),
                r#"{"version": 1, "privacyMode": false}"#,
            )
            .unwrap();
            fs::remove_dir_all(&global_dir).unwrap();
            std::os::unix::fs::symlink(&real_dir, &global_dir).unwrap();
        }
        other => panic!("unknown invalid policy case: {other}"),
    }
}

fn invalid_privacy_policy_cases() -> Vec<&'static str> {
    let mut cases = vec![
        "global-corrupt-json",
        "project-corrupt-json",
        "global-wrong-version",
        "project-wrong-version",
        "global-unknown-field",
        "project-unknown-field",
        "global-malformed-glob",
        "project-malformed-glob",
    ];
    #[cfg(unix)]
    {
        cases.push("global-symlink-file");
        cases.push("global-symlink-dir");
    }
    cases
}

fn write_project_privacy_policy(sandbox: &Sandbox, json: &str) {
    let dir = sandbox.work.join(".xlr");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("privacy.json"), json).unwrap();
}

fn tool_results_by_id(request: &RequestRecord) -> std::collections::BTreeMap<String, String> {
    let mut results = std::collections::BTreeMap::new();
    let messages = request.body["messages"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    for message in messages {
        if message["role"] == "tool" {
            let id = message["tool_call_id"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let content = message["content"].as_str().unwrap_or_default().to_string();
            results.insert(id, content);
        }
    }
    results
}

fn tool_end_by_id(events: &[Value]) -> std::collections::BTreeMap<String, Value> {
    let mut results = std::collections::BTreeMap::new();
    for event in events {
        if event["type"] == "tool_end" {
            let id = event["call"]["id"].as_str().unwrap_or_default().to_string();
            results.insert(id, event.clone());
        }
    }
    results
}

#[test]
fn l3_invalid_privacy_policies_fail_closed_before_http_plain_and_json() {
    for case in invalid_privacy_policy_cases() {
        let server = FakeServer::start(|_req, _| {
            ResponseSpec::raw(500, "text/plain", "privacy failure must never reach HTTP")
        });
        let sandbox = Sandbox::new(&server.base_url(), &[]);
        apply_invalid_privacy_policy(&sandbox, case);

        let plain = run_cli(
            &sandbox,
            &["--config", sandbox.config_str(), "-p", "hello"],
            None,
        );
        assert_eq!(
            plain.status.code(),
            Some(1),
            "case={case} stderr={}",
            String::from_utf8_lossy(&plain.stderr)
        );
        let stderr = String::from_utf8_lossy(&plain.stderr);
        assert!(stderr.contains("privacy"), "case={case} stderr={stderr}");

        let json = run_cli(
            &sandbox,
            &["--config", sandbox.config_str(), "-p", "--json", "hello"],
            None,
        );
        assert_eq!(
            json.status.code(),
            Some(1),
            "case={case} stderr={}",
            String::from_utf8_lossy(&json.stderr)
        );
        let events = parse_ndjson(&String::from_utf8_lossy(&json.stdout));
        let error = events
            .iter()
            .find(|event| event["type"] == "error")
            .unwrap_or_else(|| panic!("case={case} missing error event: {events:?}"));
        let message = error["message"].as_str().unwrap_or_default();
        assert!(message.contains("privacy"), "case={case}: {message}");
        assert_eq!(result_event(&events)["exitCode"], 1, "case={case}");
        assert_eq!(
            server.request_count(),
            0,
            "case={case}: HTTP request happened before privacy failure"
        );
    }
}

#[test]
fn l1_privacy_flag_blocks_shell_and_web_even_with_yes() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_shell",
                    "shell",
                    r#"{"command":"touch shell_ran.txt"}"#,
                    0,
                ),
                tool_call_chunk(
                    "call_web",
                    "web",
                    r#"{"url":"http://127.0.0.1:9/never-fetched"}"#,
                    1,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("blocked"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--yes",
            "--privacy",
            "run tools",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends = tool_end_by_id(&events);
    let shell = &ends["call_shell"];
    assert_eq!(shell["error"], true, "{shell}");
    assert!(
        shell["result"]
            .as_str()
            .unwrap_or_default()
            .starts_with("Error: PRIVACY_BASH_BLOCKED"),
        "{shell}"
    );
    let web = &ends["call_web"];
    assert_eq!(web["error"], true, "{web}");
    assert!(
        web["result"]
            .as_str()
            .unwrap_or_default()
            .contains("PRIVACY_WEB_BLOCKED"),
        "{web}"
    );
    assert!(!sandbox.work.join("shell_ran.txt").exists());
    assert_eq!(server.request_count(), 2);
}

#[test]
fn l1_privacy_shell_is_blocked_before_approval_without_yes() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_shell",
                    "shell",
                    r#"{"command":"touch shell_ran.txt"}"#,
                    0,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("blocked"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--privacy",
            "run shell",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends = tool_end_by_id(&events);
    let shell = &ends["call_shell"];
    let result = shell["result"].as_str().unwrap_or_default();
    assert!(result.starts_with("Error: PRIVACY_BASH_BLOCKED"), "{shell}");
    assert!(!result.contains("denied (non-interactive mode"), "{shell}");
    assert!(!sandbox.work.join("shell_ran.txt").exists());
    assert_eq!(server.request_count(), 2);
}

#[test]
fn l1_privacy_restricted_paths_denied_across_file_tools_without_grant() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_read",
                    "read",
                    r#"{"path":"restricted/secret.csv"}"#,
                    0,
                ),
                tool_call_chunk("call_search", "search", r#"{"pattern":"TOPSECRET"}"#, 1),
                tool_call_chunk(
                    "call_search_path",
                    "search",
                    r#"{"pattern":"TOPSECRET","path":"restricted"}"#,
                    2,
                ),
                tool_call_chunk("call_glob", "glob", r#"{"pattern":"**/*"}"#, 3),
                tool_call_chunk(
                    "call_edit",
                    "edit",
                    r#"{"path":"restricted/secret.csv","old_text":"TOPSECRET_OPERATOR_DATA","new_text":"LEAKED"}"#,
                    4,
                ),
                tool_call_chunk(
                    "call_write",
                    "write",
                    r#"{"path":"restricted/new.txt","content":"LEAKED_CONTENT"}"#,
                    5,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("checked"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    write_project_privacy_policy(
        &sandbox,
        r#"{"version":1,"restrictedPaths":["restricted","restricted/**"]}"#,
    );
    fs::create_dir_all(sandbox.work.join("restricted")).unwrap();
    fs::write(
        sandbox.work.join("restricted/secret.csv"),
        "TOPSECRET_OPERATOR_DATA\n",
    )
    .unwrap();
    fs::write(sandbox.work.join("normal.txt"), "public\n").unwrap();

    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--yes",
            "inspect everything",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let requests = server.requests();
    assert_eq!(requests.len(), 2, "expected first turn and final turn");
    let results = tool_results_by_id(&requests[1]);
    let read = &results["call_read"];
    assert!(read.contains("PRIVACY_PROCESSING_DENIED"), "{read}");
    assert!(!read.contains("TOPSECRET_OPERATOR_DATA"), "{read}");
    assert_eq!(results["call_search"], "No matches");
    assert!(
        results["call_search_path"].contains("PRIVACY_PROCESSING_DENIED"),
        "{}",
        results["call_search_path"]
    );
    assert_eq!(results["call_glob"], "normal.txt");
    assert!(!results["call_glob"].contains("secret.csv"));
    assert!(
        results["call_edit"].contains("PRIVACY_PROCESSING_DENIED"),
        "{}",
        results["call_edit"]
    );
    assert!(
        results["call_write"].contains("PRIVACY_PROCESSING_DENIED"),
        "{}",
        results["call_write"]
    );
    assert_eq!(
        fs::read_to_string(sandbox.work.join("restricted/secret.csv")).unwrap(),
        "TOPSECRET_OPERATOR_DATA\n"
    );
    assert!(!sandbox.work.join("restricted/new.txt").exists());
}

#[cfg(unix)]
#[test]
fn l1_privacy_symlink_to_restricted_file_is_denied() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_read", "read", r#"{"path":"link.csv"}"#, 0),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("checked"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    write_project_privacy_policy(
        &sandbox,
        r#"{"version":1,"restrictedPaths":["restricted","restricted/**"]}"#,
    );
    fs::create_dir_all(sandbox.work.join("restricted")).unwrap();
    fs::write(
        sandbox.work.join("restricted/secret.csv"),
        "SYMLINK_SECRET_BODY\n",
    )
    .unwrap();
    std::os::unix::fs::symlink(
        sandbox.work.join("restricted/secret.csv"),
        sandbox.work.join("link.csv"),
    )
    .unwrap();
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "read link",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    let results = tool_results_by_id(&requests[1]);
    let read = &results["call_read"];
    assert!(read.contains("PRIVACY_PROCESSING_DENIED"), "{read}");
    assert!(!read.contains("SYMLINK_SECRET_BODY"), "{read}");
}

// ---------------------------------------------------------------------------------------------------------------------
// Session CLI integration

fn xlr_dir(sandbox: &Sandbox) -> PathBuf {
    sandbox.home.join(".xlr")
}

fn jsonl_files(dir: &std::path::Path) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("jsonl"))
        .collect();
    files.sort();
    files
}

fn v2_session_dir(sandbox: &Sandbox) -> PathBuf {
    xlr_runtime::session_v2_dir(&sandbox.work, &xlr_dir(sandbox))
}

fn legacy_session_dir_for(sandbox: &Sandbox) -> PathBuf {
    xlr_runtime::legacy_session_dir(&sandbox.work, &xlr_dir(sandbox))
}

fn write_session_jsonl(dir: &std::path::Path, file_name: &str, id: &str, cwd: &str) {
    fs::create_dir_all(dir).unwrap();
    let lines = [
        json!({
            "id": id,
            "parentId": null,
            "ts": "2026-01-01T10:00:00.000Z",
            "type": "session",
            "version": 1,
            "cwd": cwd,
            "model": "test-model"
        }),
        json!({
            "id": format!("{id}u"),
            "parentId": id,
            "ts": "2026-01-01T10:00:01.000Z",
            "type": "message",
            "message": {"role": "user", "content": "saved question"}
        }),
        json!({
            "id": format!("{id}a"),
            "parentId": format!("{id}u"),
            "ts": "2026-01-01T10:00:02.000Z",
            "type": "message",
            "message": {"role": "assistant", "content": "saved answer"}
        }),
    ];
    let text: String = lines
        .iter()
        .map(|line| format!("{}\n", serde_json::to_string(line).unwrap()))
        .collect();
    fs::write(dir.join(file_name), text).unwrap();
}

#[test]
fn l1_print_persists_v2_and_resume_continue_send_prior_history() {
    let server = FakeServer::start(|_req, index| {
        let text = match index {
            0 => "first answer",
            1 => "second answer",
            _ => "third answer",
        };
        ResponseSpec::sse(vec![text_delta(text), finish_chunk("stop"), done_line()])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let first = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "first prompt",
        ],
        None,
    );
    assert!(
        first.status.success(),
        "exit={:?} stderr={}",
        first.status.code(),
        String::from_utf8_lossy(&first.stderr)
    );
    let first_events = parse_ndjson(&String::from_utf8_lossy(&first.stdout));
    assert_eq!(result_event(&first_events)["text"], "first answer");

    let xlr_home = xlr_dir(&sandbox);
    let first_files = jsonl_files(&v2_session_dir(&sandbox));
    assert_eq!(first_files.len(), 1, "{first_files:?}");
    let sessions = xlr_runtime::list_sessions(&sandbox.work, &xlr_home).unwrap();
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].storage, xlr_runtime::SessionStorage::V2);
    assert_eq!(sessions[0].message_count, 2);
    let id = sessions[0].id.clone();
    let prefix = &id[..id.len().min(6)];

    let second = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--resume",
            prefix,
            "second prompt",
        ],
        None,
    );
    assert!(
        second.status.success(),
        "exit={:?} stderr={}",
        second.status.code(),
        String::from_utf8_lossy(&second.stderr)
    );
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    let resumed_messages = requests[1].body["messages"].to_string();
    assert!(
        resumed_messages.contains("first prompt"),
        "{resumed_messages}"
    );
    assert!(
        resumed_messages.contains("first answer"),
        "{resumed_messages}"
    );
    assert!(
        resumed_messages.contains("second prompt"),
        "{resumed_messages}"
    );

    let third = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--continue",
            "third prompt",
        ],
        None,
    );
    assert!(
        third.status.success(),
        "exit={:?} stderr={}",
        third.status.code(),
        String::from_utf8_lossy(&third.stderr)
    );
    assert_eq!(server.request_count(), 3);
    let continued_messages = server.requests()[2].body["messages"].to_string();
    assert!(
        continued_messages.contains("first prompt"),
        "{continued_messages}"
    );
    assert!(
        continued_messages.contains("second answer"),
        "{continued_messages}"
    );
    assert!(
        continued_messages.contains("third prompt"),
        "{continued_messages}"
    );
    let sessions = xlr_runtime::list_sessions(&sandbox.work, &xlr_home).unwrap();
    assert_eq!(
        sessions.len(),
        1,
        "resume/continue must append to the same file"
    );
    assert_eq!(sessions[0].message_count, 6);
    let store = xlr_runtime::load_session(&first_files[0]).unwrap();
    assert_eq!(store.active_messages().len(), 6);
}

#[test]
fn l1_print_no_session_creates_zero_files() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("no session answer"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--no-session",
            "hello",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(server.request_count(), 1);
    assert!(jsonl_files(&v2_session_dir(&sandbox)).is_empty());
    assert!(jsonl_files(&legacy_session_dir_for(&sandbox)).is_empty());
}

#[test]
fn l3_resume_errors_exit_one_zero_requests_and_conflicting_flags_exit_two() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::raw(500, "text/plain", "resume failure must never reach HTTP")
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);

    let missing = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--resume",
            "missing",
            "hello",
        ],
        None,
    );
    assert_eq!(missing.status.code(), Some(1));
    let events = parse_ndjson(&String::from_utf8_lossy(&missing.stdout));
    let errors: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "error")
        .collect();
    assert_eq!(errors.len(), 1, "{events:?}");
    let message = errors[0]["message"].as_str().unwrap();
    assert!(message.contains("missing"), "{message}");
    assert_eq!(result_event(&events)["exitCode"], 1);
    assert_eq!(server.request_count(), 0);
    assert!(jsonl_files(&v2_session_dir(&sandbox)).is_empty());

    let none = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--continue",
            "hello",
        ],
        None,
    );
    assert_eq!(none.status.code(), Some(1));
    let events = parse_ndjson(&String::from_utf8_lossy(&none.stdout));
    let errors: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "error")
        .collect();
    assert_eq!(errors.len(), 1, "{events:?}");
    assert!(
        errors[0]["message"]
            .as_str()
            .unwrap()
            .contains("no saved sessions"),
        "{}",
        errors[0]
    );
    assert_eq!(result_event(&events)["exitCode"], 1);
    assert_eq!(server.request_count(), 0);

    let cwd = fs::canonicalize(&sandbox.work).unwrap();
    let v2_dir = v2_session_dir(&sandbox);
    write_session_jsonl(
        &v2_dir,
        "20260101-000001_abcd111111111111.jsonl",
        "abcd111111111111",
        &cwd.to_string_lossy(),
    );
    write_session_jsonl(
        &v2_dir,
        "20260101-000002_abcd222222222222.jsonl",
        "abcd222222222222",
        &cwd.to_string_lossy(),
    );
    let ambiguous = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--resume",
            "abcd",
            "hello",
        ],
        None,
    );
    assert_eq!(ambiguous.status.code(), Some(1));
    let events = parse_ndjson(&String::from_utf8_lossy(&ambiguous.stdout));
    let errors: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "error")
        .collect();
    assert_eq!(errors.len(), 1, "{events:?}");
    assert!(
        errors[0]["message"].as_str().unwrap().contains("ambiguous"),
        "{}",
        errors[0]
    );
    assert_eq!(result_event(&events)["exitCode"], 1);
    assert_eq!(server.request_count(), 0);

    let conflict = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--continue",
            "--resume",
            "abcd111111111111",
            "hello",
        ],
        None,
    );
    assert_eq!(conflict.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&conflict.stderr);
    assert!(stderr.contains("cannot be combined"), "{stderr}");

    // An errored first turn with only an unanswered user prompt persists nothing.
    let failing = FakeServer::start(|_req, _| ResponseSpec::raw(500, "text/plain", "boom"));
    let failed_sandbox = Sandbox::new(&failing.base_url(), &[]);
    let failed = run_cli(
        &failed_sandbox,
        &[
            "--config",
            failed_sandbox.config_str(),
            "-p",
            "--json",
            "unanswered prompt",
        ],
        None,
    );
    assert_eq!(failed.status.code(), Some(1));
    assert!(jsonl_files(&v2_session_dir(&failed_sandbox)).is_empty());
}

#[test]
fn l3_resumed_unanswered_user_retains_new_prompt_and_assistant_reply() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("fresh answer"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let cwd = fs::canonicalize(&sandbox.work).unwrap();
    let xlr_home = xlr_dir(&sandbox);
    let mut seeded = xlr_runtime::create_session(&cwd, "test-model", &xlr_home).unwrap();
    let id = seeded.id().to_string();
    seeded
        .append_message(xlr_core::Message::user("saved question"), None)
        .unwrap();
    seeded
        .append_message(
            xlr_core::Message::assistant(Some("saved answer".to_string()), Vec::new()),
            None,
        )
        .unwrap();
    seeded
        .append_message(xlr_core::Message::user("unanswered question"), None)
        .unwrap();
    let path = seeded.path().to_path_buf();

    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--resume",
            &id,
            "new prompt",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "fresh answer");
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let sent = requests[0].body["messages"].as_array().unwrap();
    let sent_roles: Vec<&str> = sent
        .iter()
        .filter_map(|message| message["role"].as_str())
        .collect();
    assert_eq!(sent_roles, vec!["system", "user", "assistant", "user"]);
    assert_eq!(sent[1]["content"], "saved question", "{sent:?}");
    assert_eq!(sent[2]["content"], "saved answer", "{sent:?}");
    assert_eq!(sent[3]["content"], "new prompt", "{sent:?}");

    let store = xlr_runtime::load_session(&path).unwrap();
    let active = store.active_messages();
    let new_prompt_count = active
        .iter()
        .filter(|message| message.content_text().contains("new prompt"))
        .count();
    assert_eq!(new_prompt_count, 1, "{active:?}");
    let last = active.last().unwrap();
    assert_eq!(last.role, xlr_core::Role::Assistant);
    assert_eq!(last.content_text(), "fresh answer");
    let context = store.context();
    let context_last = context.messages.last().unwrap();
    assert_eq!(context_last.role, xlr_core::Role::Assistant);
    assert_eq!(context_last.content_text(), "fresh answer");
    let context_user = &context.messages[context.messages.len() - 2];
    assert_eq!(context_user.role, xlr_core::Role::User);
    assert!(
        context_user.content_text().contains("new prompt"),
        "{}",
        context_user.content_text()
    );
}

#[test]
fn l4_resuming_legacy_v1_is_read_only_and_imports_to_fresh_v2_without_metadata() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("fresh answer"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let cwd = fs::canonicalize(&sandbox.work).unwrap();
    let xlr_home = xlr_dir(&sandbox);
    let legacy_dir = xlr_runtime::legacy_session_dir(&cwd, &xlr_home);
    fs::create_dir_all(&legacy_dir).unwrap();
    let v1_path = legacy_dir.join("20260101-100000_legacy.jsonl");
    let lines = [
        json!({
            "id": "legacyid000001",
            "parentId": null,
            "ts": "2026-01-01T10:00:00.000Z",
            "type": "session",
            "version": 1,
            "cwd": cwd.to_string_lossy(),
            "model": "test-model",
            "privacy": {
                "restricted": false,
                "destinationId": "legacy-secret-dest|chat-completions|https://old|m",
                "destinationHash": "deadbeefdeadbeef"
            }
        }),
        json!({
            "id": "legacyid000001u",
            "parentId": "legacyid000001",
            "ts": "2026-01-01T10:00:01.000Z",
            "type": "message",
            "message": {"role": "user", "content": "legacy question"}
        }),
        json!({
            "id": "legacyid000001a",
            "parentId": "legacyid000001u",
            "ts": "2026-01-01T10:00:02.000Z",
            "type": "message",
            "message": {"role": "assistant", "content": "legacy answer"}
        }),
    ];
    let original: String = lines
        .iter()
        .map(|line| format!("{}\n", serde_json::to_string(line).unwrap()))
        .collect();
    fs::write(&v1_path, &original).unwrap();
    let before_bytes = fs::read(&v1_path).unwrap();
    let before_meta = fs::metadata(&v1_path).unwrap();
    let before_len = before_meta.len();
    let before_modified = before_meta.modified().unwrap();

    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--resume",
            "legacyid000001",
            "follow up",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "fresh answer");
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    let sent = requests[0].body["messages"].to_string();
    assert!(sent.contains("legacy question"), "{sent}");
    assert!(sent.contains("legacy answer"), "{sent}");
    assert!(sent.contains("follow up"), "{sent}");

    // The legacy v1 file is byte-for-byte untouched (content, length, mtime).
    assert_eq!(fs::read(&v1_path).unwrap(), before_bytes);
    let after_meta = fs::metadata(&v1_path).unwrap();
    assert_eq!(after_meta.len(), before_len);
    assert_eq!(after_meta.modified().unwrap(), before_modified);
    assert_eq!(jsonl_files(&legacy_dir), vec![v1_path.clone()]);

    // New turn lives only in a fresh v2 file under sessions-v2 without inherited metadata.
    let v2_dir = xlr_runtime::session_v2_dir(&cwd, &xlr_home);
    let files = jsonl_files(&v2_dir);
    assert_eq!(files.len(), 1, "{files:?}");
    let new_text = fs::read_to_string(&files[0]).unwrap();
    assert!(!new_text.contains("legacy-secret-dest"), "{new_text}");
    assert!(!new_text.contains("deadbeefdeadbeef"), "{new_text}");
    let store = xlr_runtime::load_session(&files[0]).unwrap();
    assert!(!store.is_legacy_read_only());
    assert_ne!(store.id(), "legacyid000001");
    let messages: Vec<String> = store
        .active_messages()
        .iter()
        .map(|message| message.content_text().to_string())
        .collect();
    assert_eq!(
        messages,
        vec![
            "legacy question",
            "legacy answer",
            "follow up",
            "fresh answer"
        ]
    );
}

#[test]
fn l4_resuming_restricted_legacy_blocks_http_and_writes_zero_session_bytes() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::raw(500, "text/plain", "blocked session must never reach HTTP")
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let cwd = fs::canonicalize(&sandbox.work).unwrap();
    let xlr_home = xlr_dir(&sandbox);
    let legacy_dir = xlr_runtime::legacy_session_dir(&cwd, &xlr_home);
    fs::create_dir_all(&legacy_dir).unwrap();
    let v1_path = legacy_dir.join("20260101-100000_restricted.jsonl");
    let lines = [
        json!({
            "id": "restrictedv1001",
            "parentId": null,
            "ts": "2026-01-01T10:00:00.000Z",
            "type": "session",
            "version": 1,
            "cwd": cwd.to_string_lossy(),
            "model": "test-model",
            "privacy": {
                "restricted": true
            }
        }),
        json!({
            "id": "restrictedv1001u",
            "parentId": "restrictedv1001",
            "ts": "2026-01-01T10:00:01.000Z",
            "type": "message",
            "message": {"role": "user", "content": "restricted legacy question"}
        }),
        json!({
            "id": "restrictedv1001a",
            "parentId": "restrictedv1001u",
            "ts": "2026-01-01T10:00:02.000Z",
            "type": "message",
            "message": {"role": "assistant", "content": "restricted legacy answer"}
        }),
    ];
    let original: String = lines
        .iter()
        .map(|line| format!("{}\n", serde_json::to_string(line).unwrap()))
        .collect();
    fs::write(&v1_path, &original).unwrap();

    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--resume",
            "restrictedv1001",
            "hello",
        ],
        None,
    );
    assert_eq!(output.status.code(), Some(1));
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert!(
        events.iter().any(|event| {
            event["type"] == "error"
                && event["message"]
                    .as_str()
                    .unwrap_or_default()
                    .contains("PRIVACY_DISCLOSURE_DENIED")
        }),
        "{events:?}"
    );
    assert_eq!(server.request_count(), 0);
    assert!(jsonl_files(&xlr_runtime::session_v2_dir(&cwd, &xlr_home)).is_empty());
    assert_eq!(fs::read_to_string(&v1_path).unwrap(), original);
}

// ---------------------------------------------------------------------------------------------------------------------
// MCP CLI integration (print mode)

fn write_mcp_config_json(
    path: &Path,
    name: &str,
    exe: &Path,
    cwd: &Path,
    marker: &Path,
    description: &str,
    extra_env: &[(&str, &Path)],
) {
    let server = mock_mcp_server_config(exe, cwd, marker, description, extra_env);
    let mut servers = serde_json::Map::new();
    servers.insert(name.to_string(), server);
    write_json_file(path, &json!({"mcpServers": servers}));
}

#[test]
fn l1_mcp_startup_loads_config_but_spawns_zero_subprocesses() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("plain answer"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let marker = sandbox.work.join("mcp.pid");
    let exe = mock_mcp_executable();
    write_mcp_config_json(
        &xlr_dir(&sandbox).join("mcp.json"),
        "mock",
        &exe,
        &sandbox.work,
        &marker,
        "Mock stdio server",
        &[],
    );
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--no-session",
            "say hi",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        !marker.exists(),
        "startup/config loading must never spawn an MCP subprocess"
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "plain answer");
    let requests = server.requests();
    let system = requests[0].body["messages"][0]["content"].as_str().unwrap();
    assert!(system.contains("# Available MCP Servers"), "{system}");
    assert!(system.contains("mock: Mock stdio server"), "{system}");
    let tool_names: Vec<&str> = requests[0].body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str())
        .collect();
    assert!(tool_names.contains(&"mcp"), "{tool_names:?}");
    assert!(!tool_names.contains(&"mcp__mock__echo"), "{tool_names:?}");
}

#[test]
fn l1_mcp_activation_tool_call_and_cleanup_after_exit() {
    let server = FakeServer::start(|_req, index| match index {
        0 => ResponseSpec::sse(vec![
            tool_call_chunk("call_mcp", "mcp", r#"{"server":"mock"}"#, 0),
            finish_chunk("tool_calls"),
            done_line(),
        ]),
        1 => ResponseSpec::sse(vec![
            tool_call_chunk(
                "call_echo",
                "mcp__mock__echo",
                r#"{"value":"hello-mcp"}"#,
                0,
            ),
            finish_chunk("tool_calls"),
            done_line(),
        ]),
        _ => ResponseSpec::sse(vec![
            text_delta("mcp done"),
            finish_chunk("stop"),
            done_line(),
        ]),
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let marker = sandbox.work.join("mcp.pid");
    let exe = mock_mcp_executable();
    write_mcp_config_json(
        &xlr_dir(&sandbox).join("mcp.json"),
        "mock",
        &exe,
        &sandbox.work,
        &marker,
        "Mock stdio server",
        &[],
    );
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--yes",
            "--no-session",
            "use the mock server",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let starts: Vec<&str> = events
        .iter()
        .filter(|event| event["type"] == "tool_start")
        .filter_map(|event| event["call"]["function"]["name"].as_str())
        .collect();
    assert_eq!(starts, vec!["mcp", "mcp__mock__echo"], "{events:?}");
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool_end")
        .collect();
    assert_eq!(ends.len(), 2, "{events:?}");
    assert_eq!(ends[0]["error"], false, "{}", ends[0]);
    let activated = ends[0]["result"].as_str().unwrap();
    assert!(activated.contains("mcp__mock__echo"), "{activated}");
    assert!(activated.contains("Echo marker"), "{activated}");
    assert_eq!(ends[1]["error"], false, "{}", ends[1]);
    assert_eq!(ends[1]["result"], "echo:hello-mcp");
    assert_eq!(result_event(&events)["text"], "mcp done");

    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    let first_tools: Vec<&str> = requests[0].body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str())
        .collect();
    assert!(first_tools.contains(&"mcp"), "{first_tools:?}");
    assert!(!first_tools.contains(&"mcp__mock__echo"), "{first_tools:?}");
    let second_tools: Vec<&str> = requests[1].body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str())
        .collect();
    assert!(
        second_tools.contains(&"mcp__mock__echo"),
        "{second_tools:?}"
    );
    let system = requests[0].body["messages"][0]["content"].as_str().unwrap();
    assert!(system.contains("mock: Mock stdio server"), "{system}");

    let pid = read_pid_file(&marker).expect("MCP pid marker missing after activation");
    assert!(wait_pid_dead(pid), "MCP subprocess {pid} survived xlr exit");
}

#[test]
fn l3_mcp_untrusted_project_server_is_refused_fail_closed() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_mcp", "mcp", r#"{"server":"proj"}"#, 0),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("refused"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let marker = sandbox.work.join("project.pid");
    let exe = mock_mcp_executable();
    write_mcp_config_json(
        &sandbox.work.join(".xlr").join("mcp.json"),
        "proj",
        &exe,
        &sandbox.work,
        &marker,
        "Project Mock",
        &[],
    );
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--yes",
            "--no-session",
            "activate project server",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(
        !marker.exists(),
        "untrusted project MCP server must never spawn"
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool_end")
        .collect();
    assert_eq!(ends.len(), 1, "{events:?}");
    assert_eq!(ends[0]["error"], true, "{}", ends[0]);
    let result = ends[0]["result"].as_str().unwrap();
    assert!(
        result.contains("proj") && result.contains("not trusted"),
        "{result}"
    );
    let requests = server.requests();
    let system = requests[0].body["messages"][0]["content"].as_str().unwrap();
    assert!(!system.contains("# Available MCP Servers"), "{system}");
    let tools: Vec<&str> = requests[0].body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str())
        .collect();
    assert!(tools.contains(&"mcp"), "{tools:?}");
}

#[test]
fn l3_mcp_activation_without_yes_denies_without_spawning() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_mcp", "mcp", r#"{"server":"mock"}"#, 0),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("denied answer"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let marker = sandbox.work.join("mcp.pid");
    let exe = mock_mcp_executable();
    write_mcp_config_json(
        &xlr_dir(&sandbox).join("mcp.json"),
        "mock",
        &exe,
        &sandbox.work,
        &marker,
        "Mock stdio server",
        &[],
    );
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--no-session",
            "activate without yes",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!marker.exists(), "denied activation must not spawn");
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool_end")
        .collect();
    assert_eq!(ends.len(), 1, "{events:?}");
    assert_eq!(ends[0]["error"], true, "{}", ends[0]);
    let result = ends[0]["result"].as_str().unwrap();
    assert!(
        result
            .contains("denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"),
        "{result}"
    );
}

#[test]
fn l3_mcp_activation_blocked_by_plan_mode_even_with_yes() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_mcp", "mcp", r#"{"server":"mock"}"#, 0),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("plan blocked"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let marker = sandbox.work.join("mcp.pid");
    let exe = mock_mcp_executable();
    write_mcp_config_json(
        &xlr_dir(&sandbox).join("mcp.json"),
        "mock",
        &exe,
        &sandbox.work,
        &marker,
        "Mock stdio server",
        &[],
    );
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "-p",
            "--json",
            "--plan",
            "--yes",
            "--no-session",
            "plan activate",
        ],
        None,
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!marker.exists(), "plan-blocked activation must not spawn");
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool_end")
        .collect();
    assert_eq!(ends.len(), 1, "{events:?}");
    assert_eq!(ends[0]["error"], true, "{}", ends[0]);
    let result = ends[0]["result"].as_str().unwrap();
    assert!(
        result.contains("read-only /plan mode blocks mutating tool \"mcp\""),
        "{result}"
    );
}

#[test]
fn l3_mcp_privacy_denies_unclassified_and_restricted_without_grant() {
    for (policy, expected_code) in [
        (
            r#"{"version":1,"requireMcpClassification":true}"#,
            "PRIVACY_CLASSIFICATION_UNKNOWN",
        ),
        (
            r#"{"version":1,"restrictedMcpServers":["mock"]}"#,
            "PRIVACY_PROCESSING_DENIED",
        ),
    ] {
        let server = FakeServer::start(|_req, index| {
            if index == 0 {
                ResponseSpec::sse(vec![
                    tool_call_chunk("call_mcp", "mcp", r#"{"server":"mock"}"#, 0),
                    finish_chunk("tool_calls"),
                    done_line(),
                ])
            } else {
                ResponseSpec::sse(vec![
                    text_delta("privacy denied"),
                    finish_chunk("stop"),
                    done_line(),
                ])
            }
        });
        let sandbox = Sandbox::new(&server.base_url(), &[]);
        let marker = sandbox.work.join("mcp.pid");
        let exe = mock_mcp_executable();
        write_mcp_config_json(
            &xlr_dir(&sandbox).join("mcp.json"),
            "mock",
            &exe,
            &sandbox.work,
            &marker,
            "Mock stdio server",
            &[],
        );
        write_json_file(
            &xlr_dir(&sandbox).join("privacy.json"),
            &serde_json::from_str(policy).unwrap(),
        );
        let output = run_cli(
            &sandbox,
            &[
                "--config",
                sandbox.config_str(),
                "-p",
                "--json",
                "--yes",
                "--no-session",
                "privacy activate",
            ],
            None,
        );
        assert!(
            output.status.success(),
            "policy={policy} exit={:?} stderr={}",
            output.status.code(),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(
            !marker.exists(),
            "policy={policy}: privacy-denied activation must not spawn"
        );
        let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
        let ends: Vec<&Value> = events
            .iter()
            .filter(|event| event["type"] == "tool_end")
            .collect();
        assert_eq!(ends.len(), 1, "policy={policy}: {events:?}");
        assert_eq!(ends[0]["error"], true, "policy={policy}: {}", ends[0]);
        let result = ends[0]["result"].as_str().unwrap();
        assert!(
            result.contains(expected_code),
            "policy={policy}: expected {expected_code} in {result}"
        );
        let requests = server.requests();
        let system = requests[0].body["messages"][0]["content"].as_str().unwrap();
        assert!(
            !system.contains("# Available MCP Servers"),
            "policy={policy}: hidden server index leaked into prompt: {system}"
        );
    }
}

#[cfg(unix)]
#[test]
fn l4_sigint_aborts_hung_mcp_call_and_kills_subprocess_tree() {
    let server = FakeServer::start(|_req, index| match index {
        0 => ResponseSpec::sse(vec![
            tool_call_chunk("call_mcp", "mcp", r#"{"server":"mock"}"#, 0),
            finish_chunk("tool_calls"),
            done_line(),
        ]),
        1 => ResponseSpec::sse(vec![
            tool_call_chunk("call_hang", "mcp__mock__hang", r#"{}"#, 0),
            finish_chunk("tool_calls"),
            done_line(),
        ]),
        _ => ResponseSpec::sse(vec![
            text_delta("should not reach"),
            finish_chunk("stop"),
            done_line(),
        ]),
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let marker = sandbox.work.join("mcp.pid");
    let hang_marker = sandbox.work.join("hang.started");
    let exe = mock_mcp_executable();
    write_mcp_config_json(
        &xlr_dir(&sandbox).join("mcp.json"),
        "mock",
        &exe,
        &sandbox.work,
        &marker,
        "Mock stdio server",
        &[("XLR_MOCK_HANG_FILE", &hang_marker)],
    );
    let mut cmd = cli_command(&sandbox);
    cmd.args([
        "--config",
        sandbox.config_str(),
        "-p",
        "--json",
        "--yes",
        "--no-session",
        "hang on mcp",
    ]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    let deadline = Instant::now() + Duration::from_secs(10);
    while !hang_marker.exists() || !marker.exists() {
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("hung MCP call never started");
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!("xlr exited early: {status:?}");
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let pid = read_pid_file(&marker).expect("MCP pid marker");
    let target = child.id() as i32;
    let sent = unsafe { libc::kill(target, libc::SIGINT) };
    assert_eq!(sent, 0, "failed to send SIGINT to xlr");
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        if let Some(status) = child.try_wait().unwrap() {
            break status;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            panic!("xlr did not exit after SIGINT during MCP call");
        }
        std::thread::sleep(Duration::from_millis(25));
    };
    let mut stdout = String::new();
    let mut stderr = String::new();
    if let Some(mut out) = child.stdout.take() {
        use std::io::Read;
        let _ = out.read_to_string(&mut stdout);
    }
    if let Some(mut err) = child.stderr.take() {
        use std::io::Read;
        let _ = err.read_to_string(&mut stderr);
    }
    assert_eq!(status.code(), Some(1), "stderr={stderr}");
    let events = parse_ndjson(&stdout);
    let result = result_event(&events);
    assert_eq!(result["ok"], false);
    assert_eq!(result["exitCode"], 1);
    let ends: Vec<&Value> = events
        .iter()
        .filter(|event| event["type"] == "tool_end")
        .collect();
    assert_eq!(ends.len(), 2, "{events:?}");
    assert_eq!(ends[0]["error"], false, "{}", ends[0]);
    assert_eq!(ends[1]["error"], true, "{}", ends[1]);
    let last = ends[1]["result"].as_str().unwrap();
    assert!(
        last.contains("cancelled") || last.contains("aborted"),
        "{last}"
    );
    assert!(
        wait_pid_dead(pid),
        "MCP subprocess {pid} leaked after SIGINT exit"
    );
    assert_eq!(server.request_count(), 2);
}

// ---------------------------------------------------------------------------------------------------------------------
// Model/profile navigation, metadata precedence, and CLI validation

fn profile_store(active: &str, providers: Value) -> Value {
    json!({"version": 1, "active": active, "providers": providers})
}

#[test]
fn l1_profile_flag_routes_to_selected_profile_without_modifying_providers_json() {
    let server_alpha = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("alpha ok"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let server_beta = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("beta ok"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let xlr_home = sandbox.home.join("xlr-profiles");
    fs::create_dir_all(&xlr_home).unwrap();
    let store = profile_store(
        "alpha",
        json!([
            {
                "name": "alpha",
                "baseUrl": server_alpha.base_url(),
                "apiKey": "alpha-profile-key",
                "model": "alpha-model",
                "protocol": "chat-completions",
                "reasoningFormat": "openai",
                "contextWindow": 100000,
                "maxOutputTokens": 4096,
                "models": {"alpha-model": {"contextWindow": 55000}}
            },
            {
                "name": "beta",
                "baseUrl": server_beta.base_url(),
                "apiKey": "beta-profile-key",
                "model": "beta-model",
                "protocol": "chat-completions",
                "reasoningFormat": "openai"
            }
        ]),
    );
    let providers_path = xlr_home.join("providers.json");
    let original_bytes = serde_json::to_string_pretty(&store).unwrap().into_bytes();
    fs::write(&providers_path, &original_bytes).unwrap();

    let mut cmd = cli_command(&sandbox);
    cmd.env("XLR_HOME", &xlr_home);
    cmd.args(["-p", "--json", "--profile", "beta", "route me"]);
    cmd.stdin(Stdio::null());
    let output = cmd.output().unwrap();
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "beta ok");
    assert_eq!(server_alpha.request_count(), 0);
    let requests = server_beta.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].body["model"], "beta-model");
    assert_eq!(
        requests[0].headers.get("authorization").map(String::as_str),
        Some("Bearer beta-profile-key")
    );
    // providers.json is strictly read-only.
    assert_eq!(fs::read(&providers_path).unwrap(), original_bytes);

    // --profile=<name> form and default active profile routing.
    let output = {
        let mut cmd = cli_command(&sandbox);
        cmd.env("XLR_HOME", &xlr_home);
        cmd.args(["-p", "--json", "--profile=alpha", "route alpha"]);
        cmd.stdin(Stdio::null());
        cmd.output().unwrap()
    };
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let events = parse_ndjson(&String::from_utf8_lossy(&output.stdout));
    assert_eq!(result_event(&events)["text"], "alpha ok");
    assert_eq!(server_beta.request_count(), 1);
    let alpha_requests = server_alpha.requests();
    assert_eq!(alpha_requests.len(), 1);
    assert_eq!(alpha_requests[0].body["model"], "alpha-model");
    assert_eq!(
        alpha_requests[0]
            .headers
            .get("authorization")
            .map(String::as_str),
        Some("Bearer alpha-profile-key")
    );
    assert_eq!(fs::read(&providers_path).unwrap(), original_bytes);

    // Interactive /status and /model report the active profile and metadata.
    let output = {
        let mut cmd = cli_command(&sandbox);
        cmd.env("XLR_HOME", &xlr_home);
        cmd.args(["--profile", "alpha"]);
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = cmd.spawn().unwrap();
        {
            let mut handle = child.stdin.take().unwrap();
            handle.write_all(b"/status\n/model\n/exit\n").unwrap();
        }
        child.wait_with_output().unwrap()
    };
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("provider: profile \"alpha\" (chat-completions)"),
        "{stdout}"
    );
    assert!(stdout.contains("model:    alpha-model"), "{stdout}");
    assert!(
        stdout.contains("context:  55000 tokens (profile-model, max output 4096)"),
        "{stdout}"
    );
    assert!(
        stdout.contains("declared models:\n  * alpha-model  context 55000"),
        "{stdout}"
    );
    assert_eq!(
        server_alpha.request_count(),
        1,
        "slash commands make zero HTTP calls"
    );
}

#[test]
fn l1_context_window_precedence_in_config_and_profile_modes() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![text_delta("ok"), finish_chunk("stop"), done_line()])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);

    // --config mode: --context-window beats config CONTEXT_WINDOW.
    let with_env = format!(
        "OPENAI_BASE_URL={}\nOPENAI_API_KEY=test-key\nMODEL=claude-sonnet-4\nCONTEXT_WINDOW=64000\n",
        server.base_url()
    );
    let cfg_env = sandbox.home.join("cfg-env.env");
    fs::write(&cfg_env, &with_env).unwrap();
    let output = run_cli(
        &sandbox,
        &[
            "--config",
            cfg_env.to_str().unwrap(),
            "--context-window",
            "32000",
        ],
        Some("/status\n/exit\n"),
    );
    assert!(output.status.success(), "exit={:?}", output.status.code());
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("provider: env (chat-completions)"),
        "{stdout}"
    );
    assert!(
        stdout.contains("context:  32000 tokens (cli-flag)"),
        "{stdout}"
    );
    let output = run_cli(
        &sandbox,
        &["--config", cfg_env.to_str().unwrap()],
        Some("/status\n/exit\n"),
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(stdout.contains("context:  64000 tokens (env)"), "{stdout}");

    // No CONTEXT_WINDOW: builtin catalog for a known model, default 128000 otherwise.
    let cfg_catalog = sandbox.home.join("cfg-catalog.env");
    fs::write(
        &cfg_catalog,
        format!(
            "OPENAI_BASE_URL={}\nOPENAI_API_KEY=test-key\nMODEL=claude-sonnet-4\n",
            server.base_url()
        ),
    )
    .unwrap();
    let output = run_cli(
        &sandbox,
        &["--config", cfg_catalog.to_str().unwrap()],
        Some("/model\n/exit\n"),
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("context:  200000 tokens (builtin-catalog)"),
        "{stdout}"
    );
    let cfg_default = sandbox.home.join("cfg-default.env");
    fs::write(
        &cfg_default,
        format!(
            "OPENAI_BASE_URL={}\nOPENAI_API_KEY=test-key\nMODEL=unknown-local-model\n",
            server.base_url()
        ),
    )
    .unwrap();
    let output = run_cli(
        &sandbox,
        &["--config", cfg_default.to_str().unwrap()],
        Some("/model\n/exit\n"),
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("context:  128000 tokens (default)"),
        "{stdout}"
    );

    // Profile mode: profile-model > profile > catalog (env CONTEXT_WINDOW is covered in unit tests).
    let xlr_home = sandbox.home.join("xlr-ctx");
    fs::create_dir_all(&xlr_home).unwrap();
    let store = profile_store(
        "alpha",
        json!([{
            "name": "alpha",
            "baseUrl": server.base_url(),
            "apiKey": "test-key",
            "model": "alpha-model",
            "reasoningFormat": "openai",
            "contextWindow": 100000,
            "maxOutputTokens": 4096,
            "models": {
                "alpha-model": {"contextWindow": 55000},
                "plain-model": {}
            }
        }]),
    );
    fs::write(
        xlr_home.join("providers.json"),
        serde_json::to_string_pretty(&store).unwrap(),
    )
    .unwrap();
    let mut cmd = cli_command(&sandbox);
    cmd.env("XLR_HOME", &xlr_home);
    cmd.args(["--context-window=40000"]);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    {
        let mut handle = child.stdin.take().unwrap();
        handle
            .write_all(b"/status\n/model use claude-sonnet-4\n/status\n/model use plain-model\n/model\n/exit\n")
            .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "exit={:?}", output.status.code());
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    // CLI flag is preserved across /model switches despite profile metadata.
    assert!(
        stdout.contains("context:  40000 tokens (cli-flag, max output 4096)"),
        "{stdout}"
    );
    assert!(
        stdout.contains("context:  40000 tokens (cli-flag)"),
        "{stdout}"
    );
    assert_eq!(server.request_count(), 0);

    // Without the CLI flag: profile-model wins for alpha-model, profile-wide for others.
    let mut cmd = cli_command(&sandbox);
    cmd.env("XLR_HOME", &xlr_home);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    {
        let mut handle = child.stdin.take().unwrap();
        handle
            .write_all(b"/model use other-model\n/status\n/exit\n")
            .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(output.status.success(), "exit={:?}", output.status.code());
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("context:  100000 tokens (profile, max output 4096)"),
        "{stdout}"
    );
}

#[test]
fn l3_profile_and_context_window_flag_validation() {
    let server = FakeServer::start(|_req, _| ResponseSpec::raw(500, "text/plain", "no"));
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let xlr_home = sandbox.home.join("xlr-validate");
    fs::create_dir_all(&xlr_home).unwrap();
    let store = profile_store(
        "local",
        json!([{
            "name": "local",
            "baseUrl": server.base_url(),
            "apiKey": "validation-key",
            "model": "local-model",
            "reasoningFormat": "openai"
        }]),
    );
    fs::write(
        xlr_home.join("providers.json"),
        serde_json::to_string_pretty(&store).unwrap(),
    )
    .unwrap();

    let combined = {
        let mut cmd = cli_command(&sandbox);
        cmd.env("XLR_HOME", &xlr_home);
        cmd.args([
            "--config",
            sandbox.config_str(),
            "--profile",
            "local",
            "-p",
            "hi",
        ]);
        cmd.stdin(Stdio::null());
        cmd.output().unwrap()
    };
    assert_eq!(combined.status.code(), Some(2));
    assert!(
        String::from_utf8_lossy(&combined.stderr).contains("--config"),
        "{}",
        String::from_utf8_lossy(&combined.stderr)
    );

    for args in [
        vec![
            "--config",
            sandbox.config_str(),
            "--context-window",
            "0",
            "-p",
            "hi",
        ],
        vec![
            "--config",
            sandbox.config_str(),
            "--context-window",
            "abc",
            "-p",
            "hi",
        ],
        vec![
            "--config",
            sandbox.config_str(),
            "--context-window",
            "-1",
            "-p",
            "hi",
        ],
        vec!["--context-window", "1.5", "-p", "hi"],
        vec!["--profile", "", "-p", "hi"],
        vec!["--profile=   ", "-p", "hi"],
    ] {
        let mut cmd = cli_command(&sandbox);
        cmd.env("XLR_HOME", &xlr_home);
        cmd.args(&args);
        cmd.stdin(Stdio::null());
        let output = cmd.output().unwrap();
        assert_eq!(output.status.code(), Some(2), "args={args:?}");
    }
    assert_eq!(server.request_count(), 0);

    // Unknown profile: exits 1 with zero HTTP requests, plain and JSON modes.
    let mut cmd = cli_command(&sandbox);
    cmd.env("XLR_HOME", &xlr_home);
    cmd.args(["--profile", "bogus", "-p", "hi"]);
    cmd.stdin(Stdio::null());
    let plain = cmd.output().unwrap();
    assert_eq!(plain.status.code(), Some(1));
    let stderr = String::from_utf8_lossy(&plain.stderr).into_owned();
    assert!(stderr.contains("unknown profile \"bogus\""), "{stderr}");
    assert!(stderr.contains("available profiles: local"), "{stderr}");
    assert!(!stderr.contains("validation-key"), "{stderr}");

    let json_out = {
        let mut cmd = cli_command(&sandbox);
        cmd.env("XLR_HOME", &xlr_home);
        cmd.args(["--profile", "bogus", "-p", "--json", "hi"]);
        cmd.stdin(Stdio::null());
        cmd.output().unwrap()
    };
    assert_eq!(json_out.status.code(), Some(1));
    let events = parse_ndjson(&String::from_utf8_lossy(&json_out.stdout));
    let errors: Vec<&Value> = events.iter().filter(|e| e["type"] == "error").collect();
    assert_eq!(errors.len(), 1);
    assert!(
        errors[0]["message"]
            .as_str()
            .unwrap()
            .contains("unknown profile \"bogus\"")
    );
    assert_eq!(result_event(&events)["exitCode"], 1);
    assert_eq!(result_event(&events)["ok"], false);
    assert_eq!(server.request_count(), 0);

    // Missing providers.json with --profile fails closed with zero requests.
    let empty_home = sandbox.home.join("empty-xlr");
    fs::create_dir_all(&empty_home).unwrap();
    let missing = {
        let mut cmd = cli_command(&sandbox);
        cmd.env("XLR_HOME", &empty_home);
        cmd.args(["--profile", "local", "-p", "--json", "hi"]);
        cmd.stdin(Stdio::null());
        cmd.output().unwrap()
    };
    assert_eq!(missing.status.code(), Some(1));
    let events = parse_ndjson(&String::from_utf8_lossy(&missing.stdout));
    let errors: Vec<&Value> = events.iter().filter(|e| e["type"] == "error").collect();
    assert_eq!(errors.len(), 1);
    assert!(
        errors[0]["message"]
            .as_str()
            .unwrap()
            .contains("providers.json"),
        "{errors:?}"
    );
    assert_eq!(result_event(&events)["exitCode"], 1);
    assert_eq!(server.request_count(), 0);
}

#[test]
fn l3_invalid_profile_metadata_schema_fails_closed_before_http() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("should not happen"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let xlr_home = sandbox.home.join("xlr-schema");
    fs::create_dir_all(&xlr_home).unwrap();
    for bad in [
        json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SCHEMA_SECRET","model":"m","reasoningFormat":"openai","contextWindow":0}]}),
        json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SCHEMA_SECRET","model":"m","reasoningFormat":"openai","contextWindow":-1}]}),
        json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SCHEMA_SECRET","model":"m","reasoningFormat":"openai","maxOutputTokens":"8"}]}),
        json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SCHEMA_SECRET","model":"m","reasoningFormat":"openai","models":"m"}]}),
        json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SCHEMA_SECRET","model":"m","reasoningFormat":"openai","models":["bad\nname"]}]}),
        json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SCHEMA_SECRET","model":"m","reasoningFormat":"openai","models":{"m":{"contextWindow":0}}}]}),
    ] {
        fs::write(
            xlr_home.join("providers.json"),
            serde_json::to_string_pretty(&bad).unwrap(),
        )
        .unwrap();
        let mut cmd = cli_command(&sandbox);
        cmd.env("XLR_HOME", &xlr_home);
        cmd.args(["-p", "--json", "hi"]);
        cmd.stdin(Stdio::null());
        let output = cmd.output().unwrap();
        assert_eq!(output.status.code(), Some(1), "{bad}");
        let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
        let stderr = String::from_utf8_lossy(&output.stderr).into_owned();
        assert!(!stdout.contains("SCHEMA_SECRET"), "{stdout}");
        assert!(!stderr.contains("SCHEMA_SECRET"), "{stderr}");
        let events = parse_ndjson(&stdout);
        let errors: Vec<&Value> = events.iter().filter(|e| e["type"] == "error").collect();
        assert_eq!(errors.len(), 1, "{stdout}");
        assert!(
            errors[0]["message"]
                .as_str()
                .unwrap()
                .contains("invalid schema"),
            "{errors:?}"
        );
        assert_eq!(result_event(&events)["exitCode"], 1);
    }
    assert_eq!(server.request_count(), 0);
}

#[test]
fn help_documents_profile_context_window_and_navigation_commands() {
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let output = run_cli(&sandbox, &["--help"], None);
    assert!(output.status.success());
    let help = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(help.contains("--profile <name>"), "{help}");
    assert!(help.contains("--context-window <n>"), "{help}");
    assert!(help.contains("/provider"), "{help}");
    assert!(help.contains("/model"), "{help}");
}
