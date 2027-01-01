//! End-to-end tests for the non-TTY interactive line mode of `xlr-rs`.

mod support;

use std::fs;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use support::{FakeServer, ResponseSpec, done_line, finish_chunk, text_delta};

const BIN: &str = env!("CARGO_BIN_EXE_xlr-rs");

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
            "OPENAI_API_KEY=local-tui-test-key".to_string(),
            "MODEL=tui-test-model".to_string(),
            "MAX_RETRIES=0".to_string(),
            "SHOW_REASONING=0".to_string(),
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

fn run_line_cli(sandbox: &Sandbox, args: &[&str], stdin: &str) -> Output {
    let mut cmd = cli_command(sandbox);
    cmd.args(args);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    {
        let mut handle = child.stdin.take().unwrap();
        handle.write_all(stdin.as_bytes()).unwrap();
    }
    child.wait_with_output().unwrap()
}

#[test]
fn non_tty_line_mode_multi_turn_slash_commands_clear_and_no_ansi() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                text_delta(
                    "# Heading\n\nFirst **bold** answer with `code` and a list:\n\n- alpha\n- beta\n",
                ),
                finish_chunk("stop"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("Second answer after clear."),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let input = [
        "first prompt",
        "/status",
        "/plan on",
        "/status",
        "/clear",
        "/help",
        "/plan off",
        "second prompt",
        "/nope",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let output = run_line_cli(&sandbox, &["--config", sandbox.config_str()], &input);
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
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        !stdout.contains('\x1b'),
        "ANSI leaked with NO_COLOR=1: {stdout:?}"
    );
    assert!(
        !String::from_utf8_lossy(&output.stderr).contains('\x1b'),
        "ANSI leaked on stderr"
    );

    // Incremental Markdown rendered cleanly in plain output.
    assert!(
        stdout.contains("Heading\n\nFirst bold answer with code and a list:"),
        "{stdout}"
    );
    assert!(stdout.contains("• alpha\n• beta\n"), "{stdout}");
    assert!(!stdout.contains("**bold**"), "{stdout}");
    assert!(!stdout.contains("`code`"), "{stdout}");
    assert!(!stdout.contains("# Heading"), "{stdout}");

    // Slash commands.
    assert!(stdout.contains("model:    tui-test-model"), "{stdout}");
    assert!(stdout.contains("mode:     normal"), "{stdout}");
    assert!(stdout.contains("mode:     plan (read-only)"), "{stdout}");
    assert!(stdout.contains("plan mode: on (read-only)"), "{stdout}");
    assert!(stdout.contains("plan mode: off"), "{stdout}");
    assert!(stdout.contains("session cleared"), "{stdout}");
    assert!(stdout.contains("/plan [on|off]"), "{stdout}");
    assert!(stdout.contains("unknown command: /nope"), "{stdout}");
    assert!(stdout.contains("Second answer after clear."), "{stdout}");

    // /clear really reset the conversation history sent to the provider.
    let requests = server.requests();
    assert_eq!(
        requests.len(),
        2,
        "slash commands must not call the provider"
    );
    let second_messages = requests[1].body["messages"].as_array().unwrap();
    let serialized = serde_json::Value::Array(second_messages.clone()).to_string();
    assert!(serialized.contains("second prompt"), "{serialized}");
    assert!(
        !serialized.contains("first prompt"),
        "history survived /clear: {serialized}"
    );
    assert_eq!(second_messages[0]["role"], "system");
}

#[test]
fn non_tty_line_mode_streams_long_prose_incrementally_before_turn_end() {
    let long_prose: String = (0..96)
        .map(|index| format!("segment-{index:03}-no-linebreak"))
        .collect::<Vec<_>>()
        .join(" ");
    assert!(long_prose.len() > 2048);
    let prose_for_server = long_prose.clone();
    let server = FakeServer::start(move |_req, _| {
        ResponseSpec::sse(vec![
            text_delta("early-visible-marker "),
            text_delta(&prose_for_server),
            text_delta(" end-marker"),
            finish_chunk("stop"),
            done_line(),
        ])
        .part_delay(Duration::from_millis(300))
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let mut cmd = cli_command(&sandbox);
    cmd.args(["--config", sandbox.config_str()]);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    {
        let mut handle = child.stdin.take().unwrap();
        handle.write_all(b"stream this please\n").unwrap();
    }

    let buffer = Arc::new(Mutex::new(String::new()));
    let first_seen = Arc::new(Mutex::new(None::<Instant>));
    let stdout_pipe = child.stdout.take().unwrap();
    let stderr_pipe = child.stderr.take().unwrap();
    let buf_clone = Arc::clone(&buffer);
    let seen_clone = Arc::clone(&first_seen);
    let reader = thread::spawn(move || {
        let mut stdout = stdout_pipe;
        let mut chunk = [0u8; 2048];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    let text = String::from_utf8_lossy(&chunk[..n]).into_owned();
                    let mut guard = buf_clone.lock().unwrap();
                    guard.push_str(&text);
                    if guard.contains("early-visible-marker") {
                        let mut seen = seen_clone.lock().unwrap();
                        if seen.is_none() {
                            *seen = Some(Instant::now());
                        }
                    }
                }
                Err(_) => break,
            }
        }
    });
    let stderr_reader = thread::spawn(move || {
        let mut stderr = stderr_pipe;
        let mut text = String::new();
        let _ = stderr.read_to_string(&mut text);
        text
    });
    let status = child.wait().unwrap();
    let exit_time = Instant::now();
    reader.join().unwrap();
    let stderr = stderr_reader.join().unwrap();
    assert!(status.success(), "exit={:?} stderr={stderr}", status.code());
    assert!(stderr.is_empty(), "stderr={stderr}");
    let stdout = buffer.lock().unwrap().clone();
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");
    assert!(stdout.contains("early-visible-marker"), "{stdout}");
    assert!(stdout.contains(&long_prose), "{stdout}");
    assert!(stdout.contains("end-marker"), "{stdout}");
    let seen_at = first_seen
        .lock()
        .unwrap()
        .expect("first marker never observed");
    let early_lead = exit_time.saturating_duration_since(seen_at);
    assert!(
        early_lead >= Duration::from_millis(100),
        "long no-newline prose should stream before the turn ends (lead={early_lead:?})"
    );
    assert_eq!(server.request_count(), 1);
}

#[test]
fn non_tty_line_mode_eof_and_quit_exit_zero() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("eof answer"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_line_cli(&sandbox, &["--config", sandbox.config_str()], "hello\n");
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("eof answer"), "{stdout}");
    assert!(!stdout.contains('\x1b'));
    assert_eq!(server.request_count(), 1);

    let server2 = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("should not run"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox2 = Sandbox::new(&server2.base_url(), &[]);
    let output = run_line_cli(&sandbox2, &["--config", sandbox2.config_str()], "/quit\n");
    assert!(output.status.success());
    assert_eq!(server2.request_count(), 0);
}
