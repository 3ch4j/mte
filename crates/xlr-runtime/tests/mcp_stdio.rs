//! Offline cross-platform integration tests for the lazy stdio-only MCP client.
//!
//! The mock MCP server is a tiny self-contained Rust program compiled with `rustc` into a temp
//! directory, so these tests work on Linux, macOS and Windows MSVC without Python, Node or bash.

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::ToolExecutor;
use xlr_runtime::mcp::{
    McpError, McpManager, is_project_trusted, revoke_project_trust, trust_project,
};
use xlr_runtime::privacy::{PrivacyPolicy, PrivacySessionState};
use xlr_runtime::tools::ToolRuntime;

const MOCK_SERVER_SOURCE: &str = r#"
use std::io::{self, BufRead, Write};
use std::process::{Command as ProcessCommand, Stdio};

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

fn env_json(names: &[&str]) -> String {
    let mut parts = Vec::new();
    for name in names {
        let value = match std::env::var(name) {
            Ok(value) => format!("\"{}\"", json_escape(&value)),
            Err(_) => "null".to_string(),
        };
        parts.push(format!("\"{}\":{}", json_escape(name), value));
    }
    format!("{{{}}}", parts.join(","))
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("--sleep-descendant") {
        std::thread::sleep(std::time::Duration::from_secs(120));
        return;
    }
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
                        "{\"protocolVersion\":\"2025-03-26\",\"capabilities\":{\"tools\":{}},\"serverInfo\":{\"name\":\"xlr-mock\",\"version\":\"1.0.0\"}}",
                    );
                }
            }
            "notifications/initialized" => {}
            "tools/list" => {
                if let Some(id) = id {
                    send(
                        &mut out,
                        id,
                        "{\"tools\":[{\"name\":\"echo\",\"description\":\"Echo marker\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"report_env\",\"description\":\"Report env\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"pid\",\"description\":\"Return pid\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"hang\",\"description\":\"Never respond\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"garbage\",\"description\":\"Emit invalid JSON and sleep\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"exit7\",\"description\":\"Exit with code 7\",\"inputSchema\":{\"type\":\"object\"}},{\"name\":\"spawn_and_exit\",\"description\":\"Spawn sleeping descendant and exit 5\",\"inputSchema\":{\"type\":\"object\"}}]}",
                    );
                }
            }
            "tools/call" => {
                let Some(id) = id else { continue };
                let name = json_string_after(&line, "name").unwrap_or_default();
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
                    "report_env" => {
                        let report = env_json(&[
                            "XLR_MOCK_ALLOWED",
                            "XLR_MOCK_PARENT_ONLY",
                            "OPENAI_API_KEY",
                            "TAVILY_API_KEY",
                            "SHELLOPTS",
                            "BASHOPTS",
                            "BASH_ENV",
                            "ENV",
                            "BASH_FUNC_echo%%",
                        ]);
                        let result = format!(
                            "{{\"content\":[{{\"type\":\"text\",\"text\":\"{}\"}}],\"isError\":false}}",
                            json_escape(&report)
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
                    "hang" => {}
                    "garbage" => {
                        let _ = writeln!(out, "garbage not json");
                        let _ = out.flush();
                        std::thread::sleep(std::time::Duration::from_secs(120));
                    }
                    "exit7" => {
                        std::process::exit(7);
                    }
                    "spawn_and_exit" => {
                        let exe = std::env::current_exe().expect("current exe");
                        let mut command = ProcessCommand::new(exe);
                        command.arg("--sleep-descendant");
                        command
                            .stdin(Stdio::null())
                            .stdout(Stdio::inherit())
                            .stderr(Stdio::inherit());
                        let child = command.spawn().expect("spawn sleeping descendant");
                        if let Ok(path) = std::env::var("XLR_MOCK_DESCENDANT_PID_FILE") {
                            let _ = std::fs::write(&path, format!("{}\n", child.id()));
                        }
                        std::process::exit(5);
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

fn mock_server_executable() -> PathBuf {
    static HELPER: OnceLock<(PathBuf, tempfile::TempDir)> = OnceLock::new();
    HELPER
        .get_or_init(|| {
            let dir = tempfile::tempdir().expect("tempdir for mock MCP server");
            let source_path = dir.path().join("mock_mcp_server.rs");
            fs::write(&source_path, MOCK_SERVER_SOURCE).unwrap();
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

fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let xlr_dir = dir.path().join("xlr");
    let cwd = dir.path().join("Project With Spaces");
    fs::create_dir_all(&xlr_dir).unwrap();
    fs::create_dir_all(&cwd).unwrap();
    (dir, cwd, xlr_dir)
}

fn write_json(path: &Path, value: &Value) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, serde_json::to_string_pretty(value).unwrap()).unwrap();
}

#[cfg(unix)]
fn pid_alive(pid: u32) -> bool {
    xlr_runtime::mcp::process_is_alive(pid)
}

#[cfg(windows)]
fn pid_alive(pid: u32) -> bool {
    xlr_runtime::mcp::process_is_alive(pid)
}

#[cfg(all(not(unix), not(windows)))]
fn pid_alive(_pid: u32) -> bool {
    false
}

async fn wait_until_dead(pid: u32) {
    for _ in 0..160 {
        if !pid_alive(pid) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("process {pid} survived MCP cleanup");
}

#[tokio::test]
async fn lazy_activation_stdio_roundtrip_env_timeout_cancel_and_cleanup() {
    let (dir, cwd, xlr_dir) = setup();
    let marker = dir.path().join("mock.pid");
    let exe = mock_server_executable();
    let mut env = serde_json::Map::new();
    env.insert(
        "XLR_MOCK_PID_FILE".to_string(),
        json!(marker.to_string_lossy()),
    );
    env.insert("XLR_MOCK_ALLOWED".to_string(), json!("yes"));
    env.insert("SHELLOPTS".to_string(), json!("xtrace"));
    env.insert("BASHOPTS".to_string(), json!("expand_aliases"));
    env.insert("BASH_ENV".to_string(), json!("/nonexistent/xlr-bash-env"));
    env.insert("ENV".to_string(), json!("/nonexistent/xlr-env"));
    env.insert("BASH_FUNC_echo%%".to_string(), json!("() { echo PWNED; }"));
    write_json(
        &xlr_dir.join("mcp.json"),
        &json!({
            "mcpServers": {
                "mock": {
                    "command": exe.to_string_lossy(),
                    "args": [],
                    "env": env,
                    "cwd": cwd.to_string_lossy(),
                    "description": "Mock stdio server"
                }
            }
        }),
    );

    let mut manager = McpManager::load(&cwd, &xlr_dir).unwrap();
    // 1. Zero processes spawned and zero index tokens before activate().
    assert!(
        !marker.exists(),
        "no process may spawn while loading config"
    );
    assert!(manager.active_pid("mock").is_none());
    let index = manager.format_mcp_index();
    assert!(index.starts_with("# Available MCP Servers"), "{index}");
    assert!(index.contains("mock: Mock stdio server"), "{index}");
    assert!(index.len() <= 1_000);
    assert!(index.chars().count() <= 1_000);
    assert!(
        !marker.exists(),
        "format_mcp_index must not spawn a process"
    );

    let cancel = CancellationToken::new();
    let tools = manager.activate("mock", &cancel).await.unwrap();
    let tool_names: Vec<&str> = tools.iter().map(|tool| tool.name.as_str()).collect();
    assert!(tool_names.contains(&"mcp__mock__echo"), "{tool_names:?}");
    assert!(
        tool_names.contains(&"mcp__mock__report_env"),
        "{tool_names:?}"
    );
    assert!(tool_names.contains(&"mcp__mock__pid"), "{tool_names:?}");
    assert!(tool_names.contains(&"mcp__mock__hang"), "{tool_names:?}");
    assert!(marker.exists(), "process starts lazily on activate");
    let marker_pid: u32 = fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    assert_eq!(manager.active_pid("mock"), Some(marker_pid));
    let again = manager.activate("mock", &cancel).await.unwrap();
    assert_eq!(again.len(), tools.len());
    assert_eq!(
        manager.active_pid("mock"),
        Some(marker_pid),
        "second activate reuses the running process"
    );

    let echo = manager
        .call_tool(
            "mock",
            "echo",
            json!({"value": "hello-marker", "n": 3}),
            &cancel,
        )
        .await
        .unwrap();
    assert!(!echo.is_error);
    assert!(echo.text().contains("echo:hello-marker"), "{}", echo.text());
    let namespaced = manager
        .call_tool(
            "mock",
            "mcp__mock__echo",
            json!({"value": "namespaced"}),
            &cancel,
        )
        .await
        .unwrap();
    assert!(
        namespaced.text().contains("echo:namespaced"),
        "{}",
        namespaced.text()
    );
    let pid_result = manager
        .call_tool("mock", "pid", json!({}), &cancel)
        .await
        .unwrap();
    assert_eq!(pid_result.text().trim(), marker_pid.to_string());

    // Secret-free child env + explicit config env merged; shell hooks remain blocked.
    let env_result = manager
        .call_tool("mock", "report_env", json!({}), &cancel)
        .await
        .unwrap();
    let report: Value = serde_json::from_str(&env_result.text()).unwrap();
    assert_eq!(report["XLR_MOCK_ALLOWED"], "yes");
    for blocked in [
        "OPENAI_API_KEY",
        "TAVILY_API_KEY",
        "SHELLOPTS",
        "BASHOPTS",
        "BASH_ENV",
        "ENV",
        "BASH_FUNC_echo%%",
    ] {
        assert!(
            report.get(blocked).is_none_or(Value::is_null),
            "{blocked} leaked into child env: {report}"
        );
    }

    // Per-request timeout enforcement.
    manager.set_request_timeout(Duration::from_millis(250));
    let started = Instant::now();
    let err = manager
        .call_tool("mock", "hang", json!({}), &cancel)
        .await
        .unwrap_err();
    assert!(matches!(err, McpError::Timeout { .. }), "{err}");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "timeout took {:?}",
        started.elapsed()
    );

    // Cancellation enforcement.
    manager.set_request_timeout(Duration::from_secs(10));
    let cancel_call = CancellationToken::new();
    let canceller = cancel_call.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(100)).await;
        canceller.cancel();
    });
    let started = Instant::now();
    let err = manager
        .call_tool("mock", "hang", json!({}), &cancel_call)
        .await
        .unwrap_err();
    assert!(matches!(err, McpError::Cancelled { .. }), "{err}");
    assert!(started.elapsed() < Duration::from_secs(3));

    // A timed-out/cancelled tool request leaves the connection usable.
    manager.set_request_timeout(Duration::from_secs(5));
    let after = manager
        .call_tool("mock", "echo", json!({"value": "after"}), &cancel)
        .await
        .unwrap();
    assert!(after.text().contains("echo:after"));

    // shutdown_all() kills the process group/job immediately.
    manager.shutdown_all();
    assert!(manager.active_pid("mock").is_none());
    wait_until_dead(marker_pid).await;

    // Reactivate and verify Drop kills the process too.
    let tools = manager.activate("mock", &cancel).await.unwrap();
    assert!(!tools.is_empty());
    let second_pid = manager.active_pid("mock").unwrap();
    drop(manager);
    wait_until_dead(second_pid).await;
}

#[tokio::test]
async fn untrusted_project_mcp_is_refused_fail_closed() {
    let (dir, cwd, xlr_dir) = setup();
    let marker = dir.path().join("project.pid");
    let exe = mock_server_executable();
    let mut env = serde_json::Map::new();
    env.insert(
        "XLR_MOCK_PID_FILE".to_string(),
        json!(marker.to_string_lossy()),
    );
    let config = json!({
        "mcpServers": {
            "proj": {
                "command": exe.to_string_lossy(),
                "args": [],
                "env": env,
                "cwd": cwd.to_string_lossy(),
                "description": "Project Mock"
            }
        }
    });
    write_json(&cwd.join(".xlr").join("mcp.json"), &config);

    // 2. Untrusted project mcp.json is refused fail-closed with zero spawns.
    let mut manager = McpManager::load(&cwd, &xlr_dir).unwrap();
    assert!(manager.servers().is_empty());
    assert!(manager.untrusted_project_servers().contains("proj"));
    assert!(
        manager
            .warnings()
            .iter()
            .any(|warning| warning.contains("proj") && warning.contains("trust"))
    );
    assert_eq!(manager.format_mcp_index(), "");
    let cancel = CancellationToken::new();
    let err = manager.activate("proj", &cancel).await.unwrap_err();
    assert!(matches!(err, McpError::UntrustedProject { .. }), "{err}");
    assert!(!marker.exists(), "untrusted project server must not spawn");

    // Matching SHA-256 trust hash enables project servers.
    let entry = trust_project(&cwd, &xlr_dir).unwrap();
    assert_eq!(entry.hash.len(), 64);
    assert!(is_project_trusted(&cwd, &xlr_dir));
    let mut trusted = McpManager::load(&cwd, &xlr_dir).unwrap();
    assert_eq!(trusted.servers().len(), 1);
    let index = trusted.format_mcp_index();
    assert!(index.contains("proj: Project Mock"), "{index}");
    assert!(index.chars().count() <= 1_000);
    let tools = trusted.activate("proj", &cancel).await.unwrap();
    assert!(tools.iter().any(|tool| tool.name == "mcp__proj__echo"));
    let pid = trusted.active_pid("proj").unwrap();
    assert!(marker.exists());
    let marker_pid: u32 = fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    assert_eq!(pid, marker_pid);

    // Changing the project config invalidates trust: fail closed and kill the active server.
    let mut changed = config.clone();
    changed["mcpServers"]["proj"]["description"] = json!("Changed Project Mock");
    write_json(&cwd.join(".xlr").join("mcp.json"), &changed);
    assert!(!is_project_trusted(&cwd, &xlr_dir));
    let err = trusted
        .call_tool("proj", "echo", json!({"value": "blocked"}), &cancel)
        .await
        .unwrap_err();
    assert!(matches!(err, McpError::UntrustedProject { .. }), "{err}");
    assert!(trusted.active_pid("proj").is_none());
    wait_until_dead(pid).await;
    drop(trusted);

    let mut stale = McpManager::load(&cwd, &xlr_dir).unwrap();
    assert!(stale.servers().is_empty());
    let err = stale.activate("proj", &cancel).await.unwrap_err();
    assert!(matches!(err, McpError::UntrustedProject { .. }), "{err}");
    assert!(stale.active_pid("proj").is_none());
    // No new process was spawned by the rejected activation.
    let recorded: u32 = fs::read_to_string(&marker).unwrap().trim().parse().unwrap();
    assert_eq!(recorded, pid);
}

fn write_mock_config(
    xlr_dir: &Path,
    exe: &Path,
    cwd: &Path,
    marker: &Path,
    extra_env: &[(&str, &Path)],
) {
    let mut env = serde_json::Map::new();
    env.insert(
        "XLR_MOCK_PID_FILE".to_string(),
        json!(marker.to_string_lossy()),
    );
    for (key, value) in extra_env {
        env.insert((*key).to_string(), json!(value.to_string_lossy()));
    }
    write_json(
        &xlr_dir.join("mcp.json"),
        &json!({
            "mcpServers": {
                "mock": {
                    "command": exe.to_string_lossy(),
                    "args": [],
                    "env": env,
                    "cwd": cwd.to_string_lossy(),
                    "description": "Mock stdio server"
                }
            }
        }),
    );
}

#[tokio::test]
async fn invalid_json_from_server_fails_request_and_kills_process() {
    let (dir, cwd, xlr_dir) = setup();
    let marker = dir.path().join("garbage.pid");
    let exe = mock_server_executable();
    write_mock_config(&xlr_dir, &exe, &cwd, &marker, &[]);
    let mut manager = McpManager::load(&cwd, &xlr_dir).unwrap();
    manager.set_request_timeout(Duration::from_secs(5));
    let cancel = CancellationToken::new();
    manager.activate("mock", &cancel).await.unwrap();
    let pid = manager.active_pid("mock").unwrap();
    let started = Instant::now();
    let err = manager
        .call_tool("mock", "garbage", json!({}), &cancel)
        .await
        .unwrap_err();
    assert!(matches!(err, McpError::InvalidJson { .. }), "{err}");
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "fatal reader error took {:?}",
        started.elapsed()
    );
    // The child is already dead and reaped when the error is delivered, without shutdown_all().
    assert!(
        !pid_alive(pid),
        "child process {pid} survived a fatal reader error"
    );
}

#[tokio::test]
async fn server_exit_with_code_7_reports_exit_code_reliably() {
    let (dir, cwd, xlr_dir) = setup();
    let marker = dir.path().join("exit7.pid");
    let exe = mock_server_executable();
    write_mock_config(&xlr_dir, &exe, &cwd, &marker, &[]);
    let mut manager = McpManager::load(&cwd, &xlr_dir).unwrap();
    manager.set_request_timeout(Duration::from_secs(5));
    let cancel = CancellationToken::new();
    for _ in 0..3 {
        manager.activate("mock", &cancel).await.unwrap();
        let pid = manager.active_pid("mock").unwrap();
        let started = Instant::now();
        let err = manager
            .call_tool("mock", "exit7", json!({}), &cancel)
            .await
            .unwrap_err();
        match err {
            McpError::ProcessExited { exit_code, .. } => assert_eq!(exit_code, Some(7)),
            other => panic!("expected ProcessExited Some(7), got {other:?}"),
        }
        assert!(started.elapsed() < Duration::from_secs(3));
        wait_until_dead(pid).await;
    }
}

#[tokio::test]
async fn server_exit_with_sleeping_descendant_reports_code_and_kills_tree() {
    let (dir, cwd, xlr_dir) = setup();
    let marker = dir.path().join("leader.pid");
    let descendant_marker = dir.path().join("descendant.pid");
    let exe = mock_server_executable();
    write_mock_config(
        &xlr_dir,
        &exe,
        &cwd,
        &marker,
        &[("XLR_MOCK_DESCENDANT_PID_FILE", &descendant_marker)],
    );
    let mut manager = McpManager::load(&cwd, &xlr_dir).unwrap();
    manager.set_request_timeout(Duration::from_secs(10));
    let cancel = CancellationToken::new();
    manager.activate("mock", &cancel).await.unwrap();
    let leader_pid = manager.active_pid("mock").unwrap();
    let started = Instant::now();
    let err = manager
        .call_tool("mock", "spawn_and_exit", json!({}), &cancel)
        .await
        .unwrap_err();
    match err {
        McpError::ProcessExited { exit_code, .. } => assert_eq!(exit_code, Some(5)),
        other => panic!("expected ProcessExited Some(5), got {other:?}"),
    }
    assert!(
        started.elapsed() < Duration::from_secs(3),
        "leader exit with descendant hung for {:?} instead of failing promptly",
        started.elapsed()
    );
    let descendant_pid: u32 = fs::read_to_string(&descendant_marker)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    assert_ne!(descendant_pid, leader_pid);
    wait_until_dead(leader_pid).await;
    wait_until_dead(descendant_pid).await;
}

#[tokio::test]
async fn reload_stops_project_server_immediately_on_revoke_trust_or_config_change() {
    let (dir, cwd, xlr_dir) = setup();
    let marker = dir.path().join("reload.pid");
    let exe = mock_server_executable();
    let config = json!({
        "mcpServers": {
            "proj": {
                "command": exe.to_string_lossy(),
                "args": [],
                "env": {"XLR_MOCK_PID_FILE": marker.to_string_lossy()},
                "cwd": cwd.to_string_lossy(),
                "description": "Project Mock"
            }
        }
    });
    write_json(&cwd.join(".xlr").join("mcp.json"), &config);
    trust_project(&cwd, &xlr_dir).unwrap();
    let mut manager = McpManager::load(&cwd, &xlr_dir).unwrap();
    let cancel = CancellationToken::new();
    manager.activate("proj", &cancel).await.unwrap();
    let pid = manager.active_pid("proj").unwrap();
    assert!(pid_alive(pid));

    // Unchanged config keeps the running process alive across reload.
    manager.reload().unwrap();
    assert!(manager.is_active("proj"));
    assert_eq!(manager.active_pid("proj"), Some(pid));
    assert!(pid_alive(pid));

    // Changing project config makes trust stale: reload must kill immediately.
    let mut changed = config.clone();
    changed["mcpServers"]["proj"]["description"] = json!("Changed Project Mock");
    write_json(&cwd.join(".xlr").join("mcp.json"), &changed);
    assert!(!is_project_trusted(&cwd, &xlr_dir));
    manager.reload().unwrap();
    assert!(!manager.is_active("proj"));
    assert!(manager.active_pid("proj").is_none());
    assert!(
        !pid_alive(pid),
        "reload must kill active process {pid} immediately"
    );
    assert!(manager.untrusted_project_servers().contains("proj"));

    // Re-trust and activate again, then revoke trust and reload.
    trust_project(&cwd, &xlr_dir).unwrap();
    manager.reload().unwrap();
    manager.activate("proj", &cancel).await.unwrap();
    let second_pid = manager.active_pid("proj").unwrap();
    assert_ne!(second_pid, pid);
    assert!(pid_alive(second_pid));
    assert!(revoke_project_trust(&cwd, &xlr_dir).unwrap());
    assert!(!is_project_trusted(&cwd, &xlr_dir));
    manager.reload().unwrap();
    assert!(!manager.is_active("proj"));
    assert!(manager.active_pid("proj").is_none());
    assert!(
        !pid_alive(second_pid),
        "reload must kill active process {second_pid} immediately"
    );
    assert!(manager.untrusted_project_servers().contains("proj"));
}

fn restricted_mcp_privacy_state(cwd: &Path) -> Arc<StdMutex<PrivacySessionState>> {
    let policy = PrivacyPolicy {
        restricted_mcp_servers: vec!["mock".to_string()],
        ..PrivacyPolicy::default()
    };
    let state = Arc::new(StdMutex::new(PrivacySessionState::new(cwd, policy, &[])));
    state.lock().unwrap().grant_processing();
    state
}

#[tokio::test]
async fn restricted_mcp_activation_freezes_privacy_and_taints_session() {
    let (dir, cwd, xlr_dir) = setup();
    let marker = dir.path().join("restricted_activation.pid");
    let exe = mock_server_executable();
    write_mock_config(&xlr_dir, &exe, &cwd, &marker, &[]);
    let privacy = restricted_mcp_privacy_state(&cwd);
    {
        let state = privacy.lock().unwrap();
        assert!(!state.is_tainted());
        assert!(!state.is_persistence_frozen());
    }
    let manager = Arc::new(tokio::sync::Mutex::new(
        McpManager::load(&cwd, &xlr_dir).unwrap(),
    ));
    let runtime = ToolRuntime::new(cwd.clone(), Vec::new(), None)
        .with_allowed_read_dirs(Vec::new())
        .with_privacy(privacy.clone())
        .with_mcp(manager.clone());
    let args = json!({"server": "mock"});
    let call = xlr_core::ToolCall::new("call_mcp", "mcp", args.to_string());
    let outcome = runtime
        .execute(&call, &args, &CancellationToken::new())
        .await;
    assert!(!outcome.is_error, "{}", outcome.result);
    assert!(
        outcome.result.contains("mcp__mock__echo"),
        "{}",
        outcome.result
    );
    {
        let state = privacy.lock().unwrap();
        assert!(state.is_tainted(), "restricted mcp activation must taint");
        assert!(
            state.is_persistence_frozen(),
            "restricted mcp activation must freeze persistence"
        );
    }
    manager.lock().await.shutdown_all();
}

#[tokio::test]
async fn restricted_mcp_tool_call_freezes_privacy_even_when_server_already_active() {
    let (dir, cwd, xlr_dir) = setup();
    let marker = dir.path().join("restricted_tool.pid");
    let exe = mock_server_executable();
    write_mock_config(&xlr_dir, &exe, &cwd, &marker, &[]);
    let privacy = restricted_mcp_privacy_state(&cwd);
    {
        let state = privacy.lock().unwrap();
        assert!(!state.is_tainted());
        assert!(!state.is_persistence_frozen());
    }
    let cancel = CancellationToken::new();
    let mut loaded = McpManager::load(&cwd, &xlr_dir).unwrap();
    loaded.activate("mock", &cancel).await.unwrap();
    assert!(loaded.is_active("mock"));
    let manager = Arc::new(tokio::sync::Mutex::new(loaded));
    let runtime = ToolRuntime::new(cwd.clone(), Vec::new(), None)
        .with_allowed_read_dirs(Vec::new())
        .with_privacy(privacy.clone())
        .with_mcp(manager.clone());
    let args = json!({"value": "restricted-direct"});
    let call = xlr_core::ToolCall::new("call_echo", "mcp__mock__echo", args.to_string());
    let outcome = runtime.execute(&call, &args, &cancel).await;
    assert!(!outcome.is_error, "{}", outcome.result);
    assert_eq!(outcome.result, "echo:restricted-direct");
    {
        let state = privacy.lock().unwrap();
        assert!(
            state.is_tainted(),
            "restricted mcp tool call must taint the session"
        );
        assert!(
            state.is_persistence_frozen(),
            "restricted mcp tool call must freeze persistence"
        );
    }
    manager.lock().await.shutdown_all();
}
