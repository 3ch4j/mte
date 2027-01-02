//! End-to-end tests for the interactive inline TUI and non-TTY line mode of `xlr`.

mod support;

use std::fs;
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use support::{
    FakeServer, ResponseSpec, done_line, finish_chunk, mock_mcp_executable, mock_mcp_server_config,
    pid_alive, read_pid_file, text_delta, tool_call_chunk, wait_pid_dead, write_json_file,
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
fn non_tty_line_mode_flushes_prose_before_tool_rows() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                text_delta("Let me check the file."),
                tool_call_chunk("call_read", "read", r#"{"path":"note.txt"}"#, 0),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![text_delta("Done."), finish_chunk("stop"), done_line()])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    fs::write(sandbox.work.join("note.txt"), "note body\n").unwrap();
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str()],
        "check file\n/exit\n",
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
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");
    assert!(
        stdout.contains("Let me check the file.\n• Reading note.txt\n"),
        "tool row must start on its own line: {stdout:?}"
    );
    assert!(!stdout.contains("file.•"), "{stdout:?}");
    assert!(stdout.contains("Done."), "{stdout}");
    assert_eq!(server.request_count(), 2);
}

#[test]
fn non_tty_line_mode_plan_on_denies_mutating_shell_tool() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_plan_shell",
                    "shell",
                    r#"{"command":"echo marker > marker.txt"}"#,
                    0,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![text_delta("Done."), finish_chunk("stop"), done_line()])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str()],
        "/plan on\ncreate marker\n/exit\n",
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
    assert!(
        !sandbox.work.join("marker.txt").exists(),
        "read-only /plan mode must block mutating shell execution"
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");
    assert!(stdout.contains("plan mode: on (read-only)"), "{stdout}");
    assert!(
        stdout.contains("denied: read-only /plan mode blocks mutating tool \"shell\""),
        "{stdout}"
    );
    assert!(stdout.contains("Done."), "{stdout}");
    let requests = server.requests();
    assert_eq!(requests.len(), 2);
    let messages = requests[1].body["messages"].as_array().unwrap();
    let serialized = serde_json::Value::Array(messages.clone()).to_string();
    assert!(
        serialized.contains("denied: read-only /plan mode blocks mutating tool"),
        "{serialized}"
    );
}

#[test]
fn non_tty_line_mode_model_override_is_used_and_shown_in_status() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("override answer"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_line_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "--model",
            "override-model",
        ],
        "/status\nhello\n/exit\n",
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(stdout.contains("model:    override-model"), "{stdout}");
    assert!(stdout.contains("override answer"), "{stdout}");
    let requests = server.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].body["model"], "override-model");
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

#[cfg(unix)]
fn pty_contains(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty()
        && haystack
            .windows(needle.len())
            .any(|window| window == needle)
}

#[cfg(unix)]
fn drain_pty(fd: libc::c_int, output: &mut Vec<u8>) -> bool {
    let mut buffer = [0u8; 1024];
    loop {
        let count = unsafe { libc::read(fd, buffer.as_mut_ptr().cast(), buffer.len()) };
        if count > 0 {
            output.extend_from_slice(&buffer[..count as usize]);
        } else if count == 0 {
            return false;
        } else {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::WouldBlock {
                return true;
            }
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return false;
        }
    }
}

#[cfg(unix)]
fn pty_tcgetattr(fd: libc::c_int) -> libc::termios {
    let mut termios = unsafe { std::mem::zeroed::<libc::termios>() };
    let rc = unsafe { libc::tcgetattr(fd, &mut termios) };
    assert_eq!(
        rc,
        0,
        "tcgetattr failed: {}",
        std::io::Error::last_os_error()
    );
    termios
}

#[cfg(unix)]
#[test]
fn pty_sigterm_restores_termios_and_emits_paste_cursor_restore() {
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    #[cfg(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    #[cfg(not(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    )))]
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    assert_eq!(rc, 0, "openpty failed: {}", std::io::Error::last_os_error());
    let mut initial = pty_tcgetattr(slave);
    let required = libc::ECHO | libc::ICANON;
    if initial.c_lflag & required != required {
        initial.c_lflag |= required;
        let rc = unsafe { libc::tcsetattr(slave, libc::TCSANOW, &initial) };
        assert_eq!(
            rc,
            0,
            "tcsetattr failed: {}",
            std::io::Error::last_os_error()
        );
    }
    assert_ne!(initial.c_lflag & libc::ECHO, 0);
    assert_ne!(initial.c_lflag & libc::ICANON, 0);

    let mut cmd = cli_command(&sandbox);
    cmd.args(["--config", sandbox.config_str()]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let slave_fd = slave;
    let master_fd = master;
    unsafe {
        cmd.pre_exec(move || {
            libc::close(master_fd);
            if libc::dup2(slave_fd, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(slave_fd, 1) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(slave_fd, 2) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if slave_fd > 2 {
                libc::close(slave_fd);
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn().expect("spawn xlr in PTY");
    drop(cmd);
    let flags = unsafe { libc::fcntl(master, libc::F_GETFL) };
    assert!(flags >= 0);
    assert_eq!(
        unsafe { libc::fcntl(master, libc::F_SETFL, flags | libc::O_NONBLOCK) },
        0
    );

    let mut output = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let _ = drain_pty(master, &mut output);
        if pty_contains(&output, b"> ") {
            break;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = unsafe { libc::close(slave) };
            let _ = unsafe { libc::close(master) };
            panic!(
                "xlr never drew the TTY prompt; output={:?}",
                String::from_utf8_lossy(&output)
            );
        }
        let mut pollfd = libc::pollfd {
            fd: master,
            events: libc::POLLIN,
            revents: 0,
        };
        let _ = unsafe { libc::poll(&mut pollfd, 1, 20) };
    }
    let raw = pty_tcgetattr(slave);
    assert_eq!(raw.c_lflag & libc::ECHO, 0, "child should be in raw mode");
    assert_eq!(raw.c_lflag & libc::ICANON, 0, "child should be in raw mode");

    let sent = unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(sent, 0, "kill SIGTERM failed");

    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        let _ = drain_pty(master, &mut output);
        if let Some(status) = child.try_wait().expect("try_wait") {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = unsafe { libc::close(slave) };
            let _ = unsafe { libc::close(master) };
            panic!(
                "xlr did not exit after SIGTERM; output={:?}",
                String::from_utf8_lossy(&output)
            );
        }
        let mut pollfd = libc::pollfd {
            fd: master,
            events: libc::POLLIN,
            revents: 0,
        };
        let _ = unsafe { libc::poll(&mut pollfd, 1, 20) };
    };
    let drain_deadline = Instant::now() + Duration::from_millis(500);
    loop {
        let _ = drain_pty(master, &mut output);
        if pty_contains(&output, b"?2004l") && pty_contains(&output, b"?25h") {
            break;
        }
        if Instant::now() >= drain_deadline {
            break;
        }
        let mut pollfd = libc::pollfd {
            fd: master,
            events: libc::POLLIN,
            revents: 0,
        };
        let _ = unsafe { libc::poll(&mut pollfd, 1, 20) };
    }
    let restored = pty_tcgetattr(slave);
    let _ = unsafe { libc::close(slave) };
    let _ = unsafe { libc::close(master) };

    assert!(
        status.success(),
        "expected clean exit after SIGTERM, got {:?}",
        status.code()
    );
    assert_ne!(restored.c_lflag & libc::ECHO, 0, "ECHO was not restored");
    assert_ne!(
        restored.c_lflag & libc::ICANON,
        0,
        "ICANON was not restored"
    );
    let paste_off = output
        .windows(b"?2004l".len())
        .position(|window| window == b"?2004l")
        .expect("bracketed paste disable sequence (?2004l) missing");
    assert!(
        pty_contains(&output[paste_off..], b"?25h"),
        "cursor visibility restore (?25h) missing after ?2004l: {:?}",
        String::from_utf8_lossy(&output)
    );
}

fn write_tool_handler()
-> impl Fn(support::RequestRecord, usize) -> ResponseSpec + Send + Sync + 'static {
    move |_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_write",
                    "write",
                    r#"{"path":"created.txt","content":"hello"}"#,
                    0,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("write turn complete"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    }
}

#[test]
fn non_tty_line_mode_denies_mutating_write_without_yes_and_plan_overrides_yes() {
    let server = FakeServer::start(write_tool_handler());
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str()],
        "write a file\n/exit\n",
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
    assert!(!sandbox.work.join("created.txt").exists());
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains(
            "Error: denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"
        ),
        "{stdout}"
    );
    assert!(stdout.contains("write turn complete"), "{stdout}");

    let server_yes = FakeServer::start(write_tool_handler());
    let sandbox_yes = Sandbox::new(&server_yes.base_url(), &[]);
    let output = run_line_cli(
        &sandbox_yes,
        &["--config", sandbox_yes.config_str(), "--yes"],
        "write a file\n/exit\n",
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        fs::read_to_string(sandbox_yes.work.join("created.txt")).unwrap(),
        "hello"
    );

    let server_plan = FakeServer::start(write_tool_handler());
    let sandbox_plan = Sandbox::new(&server_plan.base_url(), &[]);
    let output = run_line_cli(
        &sandbox_plan,
        &["--config", sandbox_plan.config_str(), "--plan", "--yes"],
        "write a file\n/exit\n",
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(!sandbox_plan.work.join("created.txt").exists());
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("denied: read-only /plan mode blocks mutating tool \"write\""),
        "{stdout}"
    );
    assert!(stdout.contains("write turn complete"), "{stdout}");
}

#[test]
fn non_tty_line_mode_streams_live_shell_output_before_tool_end() {
    let command = if cfg!(windows) {
        "[Console]::Out.Write('live-one'); [Console]::Out.Flush(); Start-Sleep -Milliseconds 500; [Console]::Out.Write('live-two')"
    } else {
        "printf live-one; sleep 0.5; printf live-two"
    };
    let arguments = serde_json::json!({ "command": command }).to_string();
    let server = FakeServer::start(move |_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_live_shell", "shell", &arguments, 0),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("live done"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let mut cmd = cli_command(&sandbox);
    cmd.args(["--config", sandbox.config_str(), "--yes"]);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    {
        let mut handle = child.stdin.take().unwrap();
        handle.write_all(b"run live shell\n").unwrap();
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
                    if guard.contains("live-one") {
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
    assert!(stdout.contains("live-one"), "{stdout}");
    assert!(stdout.contains("live-two"), "{stdout}");
    assert!(stdout.contains("live done"), "{stdout}");
    let seen_at = first_seen
        .lock()
        .unwrap()
        .expect("live shell output was never observed");
    let lead = exit_time.saturating_duration_since(seen_at);
    assert!(
        lead >= Duration::from_millis(200),
        "live shell output should stream before the command finishes (lead={lead:?})"
    );
    assert_eq!(server.request_count(), 2);
}

#[cfg(unix)]
fn pty_write_all(fd: libc::c_int, bytes: &[u8]) {
    let mut offset = 0usize;
    while offset < bytes.len() {
        let written =
            unsafe { libc::write(fd, bytes[offset..].as_ptr().cast(), bytes.len() - offset) };
        if written <= 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            panic!("pty write failed: {err}");
        }
        offset += written as usize;
    }
}

#[cfg(unix)]
fn pty_wait_for(
    fd: libc::c_int,
    output: &mut Vec<u8>,
    cursor: &mut usize,
    needle: &[u8],
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        let _ = drain_pty(fd, output);
        if let Some(position) = output[*cursor..]
            .windows(needle.len())
            .position(|window| window == needle)
        {
            *cursor += position + needle.len();
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        let mut pollfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        let _ = unsafe { libc::poll(&mut pollfd, 1, 20) };
    }
}

#[cfg(unix)]
#[test]
fn pty_interactive_approval_a_always_is_cleared_by_clear_and_n_denies() {
    let server = FakeServer::start(|_req, index| match index {
        0 => ResponseSpec::sse(vec![
            tool_call_chunk(
                "call_write_1",
                "write",
                r#"{"path":"approved.txt","content":"hello1"}"#,
                0,
            ),
            finish_chunk("tool_calls"),
            done_line(),
        ]),
        1 => ResponseSpec::sse(vec![
            text_delta("first approved"),
            finish_chunk("stop"),
            done_line(),
        ]),
        2 => ResponseSpec::sse(vec![
            tool_call_chunk(
                "call_write_2",
                "write",
                r#"{"path":"second.txt","content":"hello2"}"#,
                0,
            ),
            finish_chunk("tool_calls"),
            done_line(),
        ]),
        _ => ResponseSpec::sse(vec![
            text_delta("second handled"),
            finish_chunk("stop"),
            done_line(),
        ]),
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    #[cfg(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    #[cfg(not(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    )))]
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    assert_eq!(rc, 0, "openpty failed: {}", std::io::Error::last_os_error());

    let mut cmd = cli_command(&sandbox);
    cmd.args(["--config", sandbox.config_str()]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let slave_fd = slave;
    let master_fd = master;
    unsafe {
        cmd.pre_exec(move || {
            libc::close(master_fd);
            if libc::dup2(slave_fd, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(slave_fd, 1) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(slave_fd, 2) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if slave_fd > 2 {
                libc::close(slave_fd);
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn().expect("spawn xlr in PTY");
    drop(cmd);
    let flags = unsafe { libc::fcntl(master, libc::F_GETFL) };
    assert!(flags >= 0);
    assert_eq!(
        unsafe { libc::fcntl(master, libc::F_SETFL, flags | libc::O_NONBLOCK) },
        0
    );

    let mut output = Vec::new();
    let mut cursor = 0usize;
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"> ",
            Duration::from_secs(5)
        ),
        "prompt never appeared: {:?}",
        String::from_utf8_lossy(&output)
    );
    pty_write_all(master, b"write one\r");
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"Allow write: approved.txt? [y/n/a]",
            Duration::from_secs(5),
        ),
        "approval prompt for first write missing: {:?}",
        String::from_utf8_lossy(&output)
    );
    pty_write_all(master, b"a");
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"first approved",
            Duration::from_secs(5),
        ),
        "first turn did not finish after 'a': {:?}",
        String::from_utf8_lossy(&output)
    );
    assert_eq!(
        fs::read_to_string(sandbox.work.join("approved.txt")).unwrap(),
        "hello1"
    );
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"> ",
            Duration::from_secs(5)
        ),
        "prompt did not return after first turn: {:?}",
        String::from_utf8_lossy(&output)
    );

    pty_write_all(master, b"/clear\r");
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"session cleared",
            Duration::from_secs(5),
        ),
        "/clear did not print confirmation: {:?}",
        String::from_utf8_lossy(&output)
    );
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"> ",
            Duration::from_secs(5)
        ),
        "prompt did not return after /clear: {:?}",
        String::from_utf8_lossy(&output)
    );

    pty_write_all(master, b"write two\r");
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"Allow write: second.txt? [y/n/a]",
            Duration::from_secs(5),
        ),
        "approval prompt was not re-issued after /clear cleared 'always': {:?}",
        String::from_utf8_lossy(&output)
    );
    pty_write_all(master, b"n");
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"second handled",
            Duration::from_secs(5),
        ),
        "second turn did not finish after 'n': {:?}",
        String::from_utf8_lossy(&output)
    );
    assert!(
        !sandbox.work.join("second.txt").exists(),
        "denied write must not create a file"
    );
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"> ",
            Duration::from_secs(5)
        ),
        "prompt did not return after second turn: {:?}",
        String::from_utf8_lossy(&output)
    );

    pty_write_all(master, b"/exit\r");
    let deadline = Instant::now() + Duration::from_secs(5);
    let status = loop {
        let _ = drain_pty(master, &mut output);
        if let Some(status) = child.try_wait().expect("try_wait") {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = unsafe { libc::close(slave) };
            let _ = unsafe { libc::close(master) };
            panic!(
                "xlr did not exit after /exit; output={:?}",
                String::from_utf8_lossy(&output)
            );
        }
        std::thread::sleep(Duration::from_millis(20));
    };
    let _ = unsafe { libc::close(slave) };
    let _ = unsafe { libc::close(master) };
    assert!(status.success(), "exit={:?}", status.code());
}

#[cfg(unix)]
#[test]
fn pty_sigterm_during_approval_restores_terminal_and_denies_write() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_write_sigterm",
                    "write",
                    r#"{"path":"blocked.txt","content":"nope"}"#,
                    0,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("should not run"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    #[cfg(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    ))]
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    #[cfg(not(any(
        target_vendor = "apple",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly"
    )))]
    let rc = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    assert_eq!(rc, 0, "openpty failed: {}", std::io::Error::last_os_error());
    let mut initial = pty_tcgetattr(slave);
    let required = libc::ECHO | libc::ICANON;
    if initial.c_lflag & required != required {
        initial.c_lflag |= required;
        let rc = unsafe { libc::tcsetattr(slave, libc::TCSANOW, &initial) };
        assert_eq!(
            rc,
            0,
            "tcsetattr failed: {}",
            std::io::Error::last_os_error()
        );
    }

    let mut cmd = cli_command(&sandbox);
    cmd.args(["--config", sandbox.config_str()]);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let slave_fd = slave;
    let master_fd = master;
    unsafe {
        cmd.pre_exec(move || {
            libc::close(master_fd);
            if libc::dup2(slave_fd, 0) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(slave_fd, 1) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(slave_fd, 2) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if slave_fd > 2 {
                libc::close(slave_fd);
            }
            Ok(())
        });
    }
    let mut child = cmd.spawn().expect("spawn xlr in PTY");
    drop(cmd);
    let flags = unsafe { libc::fcntl(master, libc::F_GETFL) };
    assert!(flags >= 0);
    assert_eq!(
        unsafe { libc::fcntl(master, libc::F_SETFL, flags | libc::O_NONBLOCK) },
        0
    );

    let mut output = Vec::new();
    let mut cursor = 0usize;
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"> ",
            Duration::from_secs(5)
        ),
        "prompt never appeared: {:?}",
        String::from_utf8_lossy(&output)
    );
    pty_write_all(master, b"write blocked\r");
    assert!(
        pty_wait_for(
            master,
            &mut output,
            &mut cursor,
            b"Allow write: blocked.txt? [y/n/a]",
            Duration::from_secs(5),
        ),
        "approval prompt missing: {:?}",
        String::from_utf8_lossy(&output)
    );
    let raw = pty_tcgetattr(slave);
    assert_eq!(raw.c_lflag & libc::ECHO, 0, "child should be in raw mode");

    let sent = unsafe { libc::kill(child.id() as libc::pid_t, libc::SIGTERM) };
    assert_eq!(sent, 0, "kill SIGTERM failed");

    let deadline = Instant::now() + Duration::from_secs(2);
    let status = loop {
        let _ = drain_pty(master, &mut output);
        if let Some(status) = child.try_wait().expect("try_wait") {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = child.kill();
            let _ = child.wait();
            let _ = unsafe { libc::close(slave) };
            let _ = unsafe { libc::close(master) };
            panic!(
                "xlr did not exit within 2s after SIGTERM during approval; output={:?}",
                String::from_utf8_lossy(&output)
            );
        }
        let mut pollfd = libc::pollfd {
            fd: master,
            events: libc::POLLIN,
            revents: 0,
        };
        let _ = unsafe { libc::poll(&mut pollfd, 1, 20) };
    };
    let drain_deadline = Instant::now() + Duration::from_millis(500);
    loop {
        let _ = drain_pty(master, &mut output);
        if pty_contains(&output, b"?2004l") && pty_contains(&output, b"?25h") {
            break;
        }
        if Instant::now() >= drain_deadline {
            break;
        }
        let mut pollfd = libc::pollfd {
            fd: master,
            events: libc::POLLIN,
            revents: 0,
        };
        let _ = unsafe { libc::poll(&mut pollfd, 1, 20) };
    }
    let restored = pty_tcgetattr(slave);
    let _ = unsafe { libc::close(slave) };
    let _ = unsafe { libc::close(master) };

    assert!(status.success(), "exit={:?}", status.code());
    assert_ne!(restored.c_lflag & libc::ECHO, 0, "ECHO was not restored");
    assert_ne!(
        restored.c_lflag & libc::ICANON,
        0,
        "ICANON was not restored"
    );
    let paste_off = output
        .windows(b"?2004l".len())
        .position(|window| window == b"?2004l")
        .expect("bracketed paste disable sequence (?2004l) missing");
    assert!(
        pty_contains(&output[paste_off..], b"?25h"),
        "cursor visibility restore (?25h) missing after ?2004l: {:?}",
        String::from_utf8_lossy(&output)
    );
    assert!(
        !sandbox.work.join("blocked.txt").exists(),
        "write must not execute when SIGTERM interrupts approval"
    );
    assert_eq!(server.request_count(), 1);
}

// ---------------------------------------------------------------------------------------------------------------------
// Privacy CLI integration (interactive REPL)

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

#[test]
fn l3_interactive_invalid_privacy_policies_fail_closed_before_http() {
    for case in invalid_privacy_policy_cases() {
        let server = FakeServer::start(|_req, _| {
            ResponseSpec::raw(500, "text/plain", "privacy failure must never reach HTTP")
        });
        let sandbox = Sandbox::new(&server.base_url(), &[]);
        apply_invalid_privacy_policy(&sandbox, case);
        let output = run_line_cli(
            &sandbox,
            &["--config", sandbox.config_str()],
            "hello\n/exit\n",
        );
        assert_eq!(
            output.status.code(),
            Some(1),
            "case={case} stderr={}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("privacy"), "case={case} stderr={stderr}");
        assert_eq!(
            server.request_count(),
            0,
            "case={case}: HTTP request happened before privacy failure"
        );
    }
}

#[test]
fn l4_interactive_privacy_grants_taint_persistence_disclosure_and_clear() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_read",
                    "read",
                    r#"{"path":"restricted/secret.csv"}"#,
                    0,
                ),
                tool_call_chunk(
                    "call_write",
                    "write",
                    r#"{"path":"note.txt","content":"LEAKED_WRITE"}"#,
                    1,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else if index == 1 {
            ResponseSpec::sse(vec![
                text_delta("disclosed ok"),
                finish_chunk("stop"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("clean ok"),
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
        "TOPSECRET_INTERACTIVE_DATA\n",
    )
    .unwrap();
    fs::write(sandbox.work.join("public.txt"), "public\n").unwrap();

    let input = [
        "/privacy",
        "/privacy grant processing",
        "read the restricted file",
        "/status",
        "/privacy grant disclosure",
        "continue after disclosure",
        "/privacy off",
        "/privacy",
        "/clear",
        "/privacy",
        "/status",
        "/privacy revoke all",
        "clean session",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--yes"],
        &input,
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
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");

    assert!(
        stdout.contains("privacy:  mode off · tainted no · persistence frozen no"),
        "{stdout}"
    );
    assert!(stdout.contains("privacy grant: processing"), "{stdout}");
    assert!(stdout.contains("PRIVACY_PERSISTENCE_DENIED"), "{stdout}");
    assert!(stdout.contains("PRIVACY_DISCLOSURE_DENIED"), "{stdout}");
    assert!(
        stdout.contains("privacy:  mode off · tainted yes · persistence frozen yes"),
        "{stdout}"
    );
    assert!(stdout.contains("processing granted"), "{stdout}");
    assert!(
        stdout.contains("privacy grant: disclosure bound to"),
        "{stdout}"
    );
    assert!(stdout.contains("disclosed ok"), "{stdout}");
    assert!(stdout.contains("PRIVACY_TOOL_BLOCKED"), "{stdout}");
    assert!(
        stdout.contains("cannot be disabled while the session is tainted"),
        "{stdout}"
    );
    assert!(stdout.contains("session cleared"), "{stdout}");
    assert!(stdout.contains("privacy revoke: all"), "{stdout}");
    assert!(stdout.contains("clean ok"), "{stdout}");
    assert!(
        stdout
            .matches("grants:   processing none · persistence none · disclosure none")
            .count()
            >= 2,
        "expected initial and post-/clear clean grants: {stdout}"
    );
    assert!(
        stdout.matches("tainted no").count() >= 2,
        "expected tainted no before and after /clear: {stdout}"
    );
    assert!(
        !stdout.contains("LEAKED_WRITE"),
        "denied write content leaked: {stdout}"
    );
    assert!(!sandbox.work.join("note.txt").exists());

    let requests = server.requests();
    assert_eq!(
        requests.len(),
        3,
        "provider turn after taint without disclosure must issue zero HTTP requests"
    );
    let first = requests[0].body["messages"].as_array().unwrap();
    assert!(
        first.iter().any(|message| message["content"]
            .as_str()
            .unwrap_or_default()
            .contains("read the restricted file")),
        "{first:?}"
    );
    let second = requests[1].body["messages"].as_array().unwrap();
    assert!(
        second.iter().any(|message| message["content"]
            .as_str()
            .unwrap_or_default()
            .contains("continue after disclosure")),
        "{second:?}"
    );
    let second_json = serde_json::Value::Array(second.clone()).to_string();
    assert!(
        second_json.contains("TOPSECRET_INTERACTIVE_DATA"),
        "restricted content should be disclosed only after the bound disclosure grant: {second_json}"
    );
    let third = requests[2].body["messages"].as_array().unwrap();
    assert!(
        third.iter().any(|message| message["content"]
            .as_str()
            .unwrap_or_default()
            .contains("clean session")),
        "{third:?}"
    );
    let third_json = serde_json::Value::Array(third.clone()).to_string();
    assert!(
        !third_json.contains("TOPSECRET_INTERACTIVE_DATA"),
        "clean session after /clear must not carry restricted content: {third_json}"
    );
}

#[test]
fn l1_interactive_privacy_grant_disclosure_reports_unknown_destination() {
    let server =
        FakeServer::start(|_req, _| ResponseSpec::raw(500, "text/plain", "no request expected"));
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    // A config without MODEL yields no computable destination fingerprint.
    fs::write(
        &sandbox.config,
        format!(
            "OPENAI_BASE_URL={}\nOPENAI_API_KEY=local-test-key\nMAX_RETRIES=0\n",
            server.base_url()
        ),
    )
    .unwrap();
    let input = "/privacy grant disclosure\n/privacy\n/exit\n";
    let output = run_line_cli(&sandbox, &["--config", sandbox.config_str()], input);
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(output.stderr.is_empty());
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(stdout.contains("PRIVACY_DESTINATION_UNKNOWN"), "{stdout}");
    assert!(stdout.contains("disclosure none"), "{stdout}");
    assert_eq!(server.request_count(), 0);
}

// ---------------------------------------------------------------------------------------------------------------------
// Session CLI integration (interactive REPL)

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

fn v2_dir(sandbox: &Sandbox) -> PathBuf {
    xlr_runtime::session_v2_dir(&sandbox.work, &xlr_dir(sandbox))
}

fn legacy_dir(sandbox: &Sandbox) -> PathBuf {
    xlr_runtime::legacy_session_dir(&sandbox.work, &xlr_dir(sandbox))
}

#[test]
fn l1_interactive_no_session_creates_zero_files() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("hi answer"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--no-session"],
        "hello\n/exit\n",
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    assert!(String::from_utf8_lossy(&output.stdout).contains("hi answer"));
    assert_eq!(server.request_count(), 1);
    assert!(jsonl_files(&v2_dir(&sandbox)).is_empty());
    assert!(jsonl_files(&legacy_dir(&sandbox)).is_empty());
}

#[test]
fn l2_interactive_sessions_resume_clear_and_status() {
    let server = FakeServer::start(|_req, index| {
        let text = match index {
            0 => "first answer",
            1 => "resumed answer",
            _ => "after clear answer",
        };
        ResponseSpec::sse(vec![text_delta(text), finish_chunk("stop"), done_line()])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let first = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str()],
        "/status\nfirst prompt\n/status\n/sessions\n/exit\n",
    );
    assert!(
        first.status.success(),
        "exit={:?} stderr={}",
        first.status.code(),
        String::from_utf8_lossy(&first.stderr)
    );
    assert!(
        first.stderr.is_empty(),
        "stderr={}",
        String::from_utf8_lossy(&first.stderr)
    );
    let first_stdout = String::from_utf8_lossy(&first.stdout).into_owned();
    assert!(!first_stdout.contains('\x1b'), "{first_stdout:?}");
    assert!(first_stdout.contains("session:  (none)"), "{first_stdout}");
    assert!(first_stdout.contains("first answer"), "{first_stdout}");
    let files = jsonl_files(&v2_dir(&sandbox));
    assert_eq!(files.len(), 1, "{files:?}");
    let id = xlr_runtime::inspect_session(&files[0]).unwrap().id;
    assert!(
        first_stdout.contains(&format!("session:  {id} (v2)")),
        "{first_stdout}"
    );
    assert!(
        first_stdout.contains(&format!("{id}  [v2]  2 messages  first prompt")),
        "{first_stdout}"
    );

    let input = format!(
        "/resume {id}\n/status\nresumed prompt\n/clear\n/status\n/sessions\nsecond prompt\n/exit\n"
    );
    let second = run_line_cli(&sandbox, &["--config", sandbox.config_str()], &input);
    assert!(
        second.status.success(),
        "exit={:?} stderr={}",
        second.status.code(),
        String::from_utf8_lossy(&second.stderr)
    );
    assert!(
        second.stderr.is_empty(),
        "stderr={}",
        String::from_utf8_lossy(&second.stderr)
    );
    let second_stdout = String::from_utf8_lossy(&second.stdout).into_owned();
    assert!(!second_stdout.contains('\x1b'), "{second_stdout:?}");
    assert!(
        second_stdout.contains(&format!("resumed session {id} [v2] (2 messages)")),
        "{second_stdout}"
    );
    assert!(
        second_stdout.contains(&format!("session:  {id} (v2)")),
        "{second_stdout}"
    );
    assert!(second_stdout.contains("resumed answer"), "{second_stdout}");
    assert!(second_stdout.contains("session cleared"), "{second_stdout}");
    assert!(
        second_stdout.contains("session:  (none)"),
        "{second_stdout}"
    );
    assert!(
        second_stdout.contains(&format!("{id}  [v2]  4 messages  first prompt")),
        "{second_stdout}"
    );
    assert!(
        second_stdout.contains("after clear answer"),
        "{second_stdout}"
    );

    // /resume appended the resumed turn to the old v2 file, and /clear then started a new v2
    // file without mutating the old one on the next turn.
    let files_after = jsonl_files(&v2_dir(&sandbox));
    assert_eq!(files_after.len(), 2, "{files_after:?}");
    let old_store = xlr_runtime::load_session(&files[0]).unwrap();
    let old_messages: Vec<String> = old_store
        .active_messages()
        .iter()
        .map(|message| message.content_text().to_string())
        .collect();
    assert_eq!(
        old_messages,
        vec![
            "first prompt",
            "first answer",
            "resumed prompt",
            "resumed answer"
        ]
    );
    let old_text = fs::read_to_string(&files[0]).unwrap();
    assert!(!old_text.contains("second prompt"), "{old_text}");
    assert!(!old_text.contains("after clear answer"), "{old_text}");
    let new_file = files_after.iter().find(|path| *path != &files[0]).unwrap();
    let new_id = xlr_runtime::inspect_session(new_file).unwrap().id;
    assert_ne!(new_id, id);
    let new_store = xlr_runtime::load_session(new_file).unwrap();
    let new_messages: Vec<String> = new_store
        .active_messages()
        .iter()
        .map(|message| message.content_text().to_string())
        .collect();
    assert_eq!(new_messages, vec!["second prompt", "after clear answer"]);

    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    let resumed_sent = requests[1].body["messages"].to_string();
    assert!(resumed_sent.contains("first prompt"), "{resumed_sent}");
    assert!(resumed_sent.contains("first answer"), "{resumed_sent}");
    assert!(resumed_sent.contains("resumed prompt"), "{resumed_sent}");
    let cleared_sent = requests[2].body["messages"].to_string();
    assert!(!cleared_sent.contains("first prompt"), "{cleared_sent}");
    assert!(!cleared_sent.contains("resumed answer"), "{cleared_sent}");
    assert!(cleared_sent.contains("second prompt"), "{cleared_sent}");
}

#[test]
fn l3_interactive_failed_turn_then_success_persists_user_and_assistant() {
    let server = FakeServer::start(|_req, index| match index {
        0 => ResponseSpec::raw(500, "text/plain", "boom"),
        1 => ResponseSpec::sse(vec![
            text_delta("recovered answer"),
            finish_chunk("stop"),
            done_line(),
        ]),
        _ => ResponseSpec::sse(vec![
            text_delta("resumed answer"),
            finish_chunk("stop"),
            done_line(),
        ]),
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let first = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str()],
        "first prompt\nsecond prompt\n/exit\n",
    );
    assert!(
        first.status.success(),
        "exit={:?} stderr={}",
        first.status.code(),
        String::from_utf8_lossy(&first.stderr)
    );
    assert!(
        first.stderr.is_empty(),
        "stderr={}",
        String::from_utf8_lossy(&first.stderr)
    );
    let first_stdout = String::from_utf8_lossy(&first.stdout).into_owned();
    assert!(first_stdout.contains("recovered answer"), "{first_stdout}");
    assert_eq!(server.request_count(), 2, "{first_stdout}");

    let files = jsonl_files(&v2_dir(&sandbox));
    assert_eq!(files.len(), 1, "{files:?}");
    let store = xlr_runtime::load_session(&files[0]).unwrap();
    let id = store.id().to_string();
    let messages = store.active_messages();
    let contents: Vec<(&str, &str)> = messages
        .iter()
        .map(|message| (role_name(message.role), message.content_text()))
        .collect();
    assert_eq!(
        contents,
        vec![
            ("user", "first prompt\n\nsecond prompt"),
            ("assistant", "recovered answer")
        ],
        "failed first prompt must be persisted together with the second prompt and reply"
    );

    let resumed = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--resume", &id],
        "third prompt\n/exit\n",
    );
    assert!(
        resumed.status.success(),
        "exit={:?} stderr={}",
        resumed.status.code(),
        String::from_utf8_lossy(&resumed.stderr)
    );
    assert!(
        resumed.stderr.is_empty(),
        "stderr={}",
        String::from_utf8_lossy(&resumed.stderr)
    );
    let resumed_stdout = String::from_utf8_lossy(&resumed.stdout).into_owned();
    assert!(
        resumed_stdout.contains("resumed answer"),
        "{resumed_stdout}"
    );
    let requests = server.requests();
    assert_eq!(requests.len(), 3);
    let sent = requests[2].body["messages"].as_array().unwrap();
    let sent_roles: Vec<&str> = sent
        .iter()
        .filter_map(|message| message["role"].as_str())
        .collect();
    assert_eq!(sent_roles, vec!["system", "user", "assistant", "user"]);
    assert_eq!(
        sent[1]["content"], "first prompt\n\nsecond prompt",
        "{sent:?}"
    );
    assert_eq!(sent[2]["content"], "recovered answer", "{sent:?}");
    assert_eq!(sent[3]["content"], "third prompt", "{sent:?}");
}

fn role_name(role: xlr_core::Role) -> &'static str {
    match role {
        xlr_core::Role::System => "system",
        xlr_core::Role::User => "user",
        xlr_core::Role::Assistant => "assistant",
        xlr_core::Role::Tool => "tool",
    }
}

#[test]
fn l4_reading_restricted_without_persistence_grant_writes_zero_session_bytes() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_read",
                    "read",
                    r#"{"path":"restricted/secret.csv"}"#,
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
    write_project_privacy_policy(
        &sandbox,
        r#"{"version":1,"restrictedPaths":["restricted","restricted/**"]}"#,
    );
    fs::create_dir_all(sandbox.work.join("restricted")).unwrap();
    fs::write(
        sandbox.work.join("restricted/secret.csv"),
        "RESTRICTED_SESSION_DATA\n",
    )
    .unwrap();
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--yes"],
        "/privacy grant processing\nread secret\n/exit\n",
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(stdout.contains("PRIVACY_DISCLOSURE_DENIED"), "{stdout}");
    assert_eq!(server.request_count(), 1);
    assert!(jsonl_files(&v2_dir(&sandbox)).is_empty());
    assert!(jsonl_files(&legacy_dir(&sandbox)).is_empty());
}

#[test]
fn l4_resuming_tainted_v2_enforces_disclosure_and_destination_binding() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_read",
                    "read",
                    r#"{"path":"restricted/secret.csv"}"#,
                    0,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta(&format!("answer-{index}")),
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
        "RESTRICTED_V2_RESUME_DATA\n",
    )
    .unwrap();

    let create_input = [
        "/privacy grant processing",
        "/privacy grant disclosure",
        "/privacy grant persistence",
        "read secret",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let created = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--yes"],
        &create_input,
    );
    assert!(
        created.status.success(),
        "exit={:?} stderr={}",
        created.status.code(),
        String::from_utf8_lossy(&created.stderr)
    );
    assert!(created.stderr.is_empty());
    let created_stdout = String::from_utf8_lossy(&created.stdout).into_owned();
    assert!(created_stdout.contains("answer-1"), "{created_stdout}");
    assert_eq!(server.request_count(), 2, "{created_stdout}");
    let files = jsonl_files(&v2_dir(&sandbox));
    assert_eq!(files.len(), 1, "{files:?}");
    let id = xlr_runtime::inspect_session(&files[0]).unwrap().id;
    let original_bytes = fs::read(&files[0]).unwrap();
    let store = xlr_runtime::load_session(&files[0]).unwrap();
    let header_privacy = store.header().privacy.as_ref().unwrap();
    assert!(header_privacy.restricted);
    assert!(header_privacy.destination_id.is_some());
    assert!(header_privacy.destination_hash.is_some());

    // Resume without a disclosure grant: blocked before HTTP, file unchanged.
    let before = server.request_count();
    let blocked = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--resume", &id],
        "next prompt\n/exit\n",
    );
    assert!(
        blocked.status.success(),
        "exit={:?} stderr={}",
        blocked.status.code(),
        String::from_utf8_lossy(&blocked.stderr)
    );
    let blocked_stdout = String::from_utf8_lossy(&blocked.stdout).into_owned();
    assert!(
        blocked_stdout.contains("PRIVACY_DISCLOSURE_DENIED"),
        "{blocked_stdout}"
    );
    assert_eq!(server.request_count(), before);
    assert_eq!(fs::read(&files[0]).unwrap(), original_bytes);

    // Explicit disclosure grant for the bound destination allows the send.
    let allowed = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--resume", &id],
        "/privacy grant disclosure\nnext prompt\n/exit\n",
    );
    assert!(
        allowed.status.success(),
        "exit={:?} stderr={}",
        allowed.status.code(),
        String::from_utf8_lossy(&allowed.stderr)
    );
    let allowed_stdout = String::from_utf8_lossy(&allowed.stdout).into_owned();
    assert!(allowed_stdout.contains("answer-2"), "{allowed_stdout}");
    assert_eq!(server.request_count(), before + 1);
    // Resumed restricted sessions stay persistence-frozen.
    assert_eq!(fs::read(&files[0]).unwrap(), original_bytes);

    // Changing provider/model destination is rejected with a mismatch even after granting.
    let before = server.request_count();
    let mismatch = run_line_cli(
        &sandbox,
        &[
            "--config",
            sandbox.config_str(),
            "--resume",
            &id,
            "--model",
            "other-model",
        ],
        "/privacy grant disclosure\nnext prompt\n/exit\n",
    );
    assert!(
        mismatch.status.success(),
        "exit={:?} stderr={}",
        mismatch.status.code(),
        String::from_utf8_lossy(&mismatch.stderr)
    );
    let mismatch_stdout = String::from_utf8_lossy(&mismatch.stdout).into_owned();
    assert!(
        mismatch_stdout.contains("PRIVACY_DESTINATION_MISMATCH"),
        "{mismatch_stdout}"
    );
    assert_eq!(server.request_count(), before);
    assert_eq!(fs::read(&files[0]).unwrap(), original_bytes);
}

// ---------------------------------------------------------------------------------------------------------------------
// MCP CLI integration (interactive REPL)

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
    write_json_file(path, &serde_json::json!({"mcpServers": servers}));
}

#[test]
fn l2_interactive_mcp_status_activate_stop_help_and_status() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::raw(
            500,
            "text/plain",
            "no HTTP request expected for slash commands",
        )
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
    let input = [
        "/help",
        "/status",
        "/mcp",
        "/mcp status",
        "/mcp activate mock",
        "/mcp status",
        "/mcp stop mock",
        "/mcp status",
        "/mcp stop all",
        "/status",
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
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");
    assert!(stdout.contains("/mcp activate <server>"), "{stdout}");
    assert!(stdout.contains("/mcp stop <server|all>"), "{stdout}");
    assert!(
        stdout.contains("mcp:      1 configured · 0 active"),
        "{stdout}"
    );
    assert!(stdout.contains("MCP servers:"), "{stdout}");
    assert!(stdout.contains("mock  [global]  idle"), "{stdout}");
    assert!(stdout.contains("activated MCP server \"mock\""), "{stdout}");
    assert!(stdout.contains("mcp__mock__echo"), "{stdout}");
    assert!(stdout.contains("Echo marker"), "{stdout}");
    assert!(stdout.contains("active (pid "), "{stdout}");
    assert!(stdout.contains("stopped MCP server mock"), "{stdout}");
    assert!(stdout.contains("no active MCP servers"), "{stdout}");
    assert_eq!(server.request_count(), 0);

    let pid = read_pid_file(&marker).expect("MCP pid marker missing");
    assert!(
        wait_pid_dead(pid),
        "MCP subprocess {pid} survived interactive exit"
    );
}

#[test]
fn l2_interactive_mcp_trust_activate_untrust_project_server() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::raw(
            500,
            "text/plain",
            "no HTTP request expected for slash commands",
        )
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
    let input = [
        "/mcp status",
        "/mcp activate proj",
        "/mcp trust",
        "/mcp status",
        "/mcp activate proj",
        "/mcp untrust",
        "/mcp status",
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
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");
    assert!(stdout.contains("proj  [project]  untrusted"), "{stdout}");
    assert!(
        stdout.contains("mcp activate failed: MCP server \"proj\" is not trusted"),
        "{stdout}"
    );
    assert!(stdout.contains("project trusted: "), "{stdout}");
    assert!(stdout.contains("proj  [project]  idle"), "{stdout}");
    assert!(stdout.contains("activated MCP server \"proj\""), "{stdout}");
    assert!(stdout.contains("mcp__proj__echo"), "{stdout}");
    assert!(stdout.contains("project untrusted"), "{stdout}");
    assert!(
        stdout.matches("proj  [project]  untrusted").count() >= 2,
        "expected untrusted before trust and after untrust: {stdout}"
    );
    assert_eq!(server.request_count(), 0);
    let pid = read_pid_file(&marker).expect("project MCP pid marker missing");
    assert!(
        wait_pid_dead(pid),
        "project MCP subprocess {pid} survived exit"
    );
}

#[test]
fn l3_interactive_mcp_restricted_requires_processing_grant_and_freezes_persistence() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::raw(
            500,
            "text/plain",
            "no HTTP request expected for slash commands",
        )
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
        &serde_json::json!({"version": 1, "restrictedMcpServers": ["mock"]}),
    );
    let input = [
        "/mcp activate mock",
        "/privacy grant processing",
        "/mcp activate mock",
        "/status",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--no-session"],
        &input,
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
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("mcp activate failed: PRIVACY_PROCESSING_DENIED"),
        "{stdout}"
    );
    assert!(stdout.contains("activated MCP server \"mock\""), "{stdout}");
    assert!(stdout.contains("mcp__mock__echo"), "{stdout}");
    assert!(
        stdout.contains("tainted yes · persistence frozen yes"),
        "{stdout}"
    );
    assert!(
        stdout.contains("mcp:      1 configured · 1 active"),
        "{stdout}"
    );
    assert_eq!(server.request_count(), 0);
    let pid = read_pid_file(&marker).expect("MCP pid marker missing");
    assert!(
        wait_pid_dead(pid),
        "restricted MCP subprocess {pid} survived exit"
    );
}

fn wait_for_output_contains(
    buffer: &Arc<Mutex<String>>,
    child: &mut std::process::Child,
    needle: &str,
    timeout: Duration,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        if buffer.lock().unwrap().contains(needle) {
            return true;
        }
        if let Some(status) = child.try_wait().unwrap() {
            panic!(
                "xlr exited early ({status:?}) while waiting for {needle:?}: {}",
                buffer.lock().unwrap()
            );
        }
        if Instant::now() > deadline {
            return false;
        }
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn l2_interactive_mcp_tool_plan_on_blocks_with_yes_without_tools_call() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_echo",
                    "mcp__mock__echo",
                    r#"{"value":"plan-blocked"}"#,
                    0,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("plan blocked answer"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let marker = sandbox.work.join("mcp.pid");
    let call_log = sandbox.work.join("mcp-calls.log");
    let exe = mock_mcp_executable();
    write_mcp_config_json(
        &xlr_dir(&sandbox).join("mcp.json"),
        "mock",
        &exe,
        &sandbox.work,
        &marker,
        "Mock stdio server",
        &[("XLR_MOCK_CALL_LOG", &call_log)],
    );
    let input = [
        "/mcp activate mock",
        "/plan on",
        "call echo under plan mode",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--yes", "--no-session"],
        &input,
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
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");
    assert!(stdout.contains("activated MCP server \"mock\""), "{stdout}");
    assert!(stdout.contains("mcp__mock__echo"), "{stdout}");
    assert!(stdout.contains("plan mode: on (read-only)"), "{stdout}");
    assert!(
        stdout.contains("denied: read-only /plan mode blocks mutating tool \"mcp__mock__echo\""),
        "{stdout}"
    );
    assert!(stdout.contains("plan blocked answer"), "{stdout}");
    let calls = fs::read_to_string(&call_log).unwrap_or_default();
    assert!(
        calls.trim().is_empty(),
        "tools/call must not run under /plan mode: {calls}"
    );
    assert_eq!(server.request_count(), 2);
    let requests = server.requests();
    let sent = serde_json::Value::Array(requests[1].body["messages"].as_array().unwrap().clone())
        .to_string();
    assert!(
        sent.contains("denied: read-only /plan mode blocks mutating tool"),
        "{sent}"
    );
    assert!(!sent.contains("echo:plan-blocked"), "{sent}");
    let pid = read_pid_file(&marker).expect("MCP pid marker missing");
    assert!(
        wait_pid_dead(pid),
        "MCP subprocess {pid} survived interactive exit"
    );
}

#[test]
fn l2_interactive_mcp_tool_without_yes_denied_without_tools_call() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_echo",
                    "mcp__mock__echo",
                    r#"{"value":"approval-blocked"}"#,
                    0,
                ),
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
    let call_log = sandbox.work.join("mcp-calls.log");
    let exe = mock_mcp_executable();
    write_mcp_config_json(
        &xlr_dir(&sandbox).join("mcp.json"),
        "mock",
        &exe,
        &sandbox.work,
        &marker,
        "Mock stdio server",
        &[("XLR_MOCK_CALL_LOG", &call_log)],
    );
    let input = [
        "/mcp activate mock",
        "/plan off",
        "call echo without yes",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--no-session"],
        &input,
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
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");
    assert!(stdout.contains("activated MCP server \"mock\""), "{stdout}");
    assert!(stdout.contains("mcp__mock__echo"), "{stdout}");
    assert!(stdout.contains("plan mode: off"), "{stdout}");
    assert!(
        stdout
            .contains("denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"),
        "{stdout}"
    );
    let calls = fs::read_to_string(&call_log).unwrap_or_default();
    assert!(
        calls.trim().is_empty(),
        "tools/call must not run without approval: {calls}"
    );
    assert_eq!(server.request_count(), 2);
    let requests = server.requests();
    let sent = serde_json::Value::Array(requests[1].body["messages"].as_array().unwrap().clone())
        .to_string();
    assert!(
        sent.contains("denied (non-interactive mode; pass --yes to auto-approve dangerous tools)"),
        "{sent}"
    );
    assert!(!sent.contains("echo:approval-blocked"), "{sent}");
    let pid = read_pid_file(&marker).expect("MCP pid marker missing");
    assert!(
        wait_pid_dead(pid),
        "MCP subprocess {pid} survived interactive exit"
    );
}

#[test]
fn l3_interactive_restricted_mcp_tool_activation_taints_and_freezes_with_zero_session_bytes() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_mcp", "mcp", r#"{"server":"mock"}"#, 0),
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
        &serde_json::json!({"version": 1, "restrictedMcpServers": ["mock"]}),
    );
    let input = [
        "/privacy grant processing",
        "activate restricted mock via tool",
        "/privacy status",
        "/privacy",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--yes"],
        &input,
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
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");
    assert!(stdout.contains("privacy grant: processing"), "{stdout}");
    assert!(stdout.contains("Activating MCP mock"), "{stdout}");
    assert!(
        stdout.contains("Error: PRIVACY_DISCLOSURE_DENIED"),
        "{stdout}"
    );
    assert!(
        stdout.contains("privacy:  mode off · tainted yes · persistence frozen yes"),
        "{stdout}"
    );
    assert!(
        stdout.contains("grants:   processing granted · persistence none · disclosure none"),
        "{stdout}"
    );
    assert_eq!(server.request_count(), 1);
    assert!(jsonl_files(&v2_dir(&sandbox)).is_empty());
    assert!(jsonl_files(&legacy_dir(&sandbox)).is_empty());
    let pid = read_pid_file(&marker).expect("MCP pid marker missing");
    assert!(
        wait_pid_dead(pid),
        "restricted MCP subprocess {pid} survived exit"
    );
}

#[test]
fn l3_interactive_restricted_mcp_tool_call_taints_untainted_session_with_zero_session_bytes() {
    let server = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_echo",
                    "mcp__mock__echo",
                    r#"{"value":"direct-restricted"}"#,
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
    let marker = sandbox.work.join("mcp.pid");
    let call_log = sandbox.work.join("mcp-calls.log");
    let exe = mock_mcp_executable();
    write_mcp_config_json(
        &xlr_dir(&sandbox).join("mcp.json"),
        "mock",
        &exe,
        &sandbox.work,
        &marker,
        "Mock stdio server",
        &[("XLR_MOCK_CALL_LOG", &call_log)],
    );
    write_json_file(
        &xlr_dir(&sandbox).join("privacy.json"),
        &serde_json::json!({"version": 1, "restrictedMcpServers": ["mock"]}),
    );
    let input = [
        "/privacy grant processing",
        "/mcp activate mock",
        "/clear",
        "/privacy grant processing",
        "/privacy status",
        "call restricted echo directly",
        "/privacy status",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let output = run_line_cli(
        &sandbox,
        &["--config", sandbox.config_str(), "--yes"],
        &input,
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
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(!stdout.contains('\x1b'), "ANSI leaked: {stdout:?}");
    assert!(
        stdout.contains("privacy:  mode off · tainted no · persistence frozen no"),
        "{stdout}"
    );
    assert!(stdout.contains("session cleared"), "{stdout}");
    assert!(stdout.contains("PRIVACY_DISCLOSURE_DENIED"), "{stdout}");
    assert!(
        stdout.contains("privacy:  mode off · tainted yes · persistence frozen yes"),
        "{stdout}"
    );
    let calls = fs::read_to_string(&call_log).unwrap_or_default();
    assert!(
        calls.lines().any(|line| line.trim() == "echo"),
        "expected direct tools/call despite activation privacy state: {calls}"
    );
    assert_eq!(server.request_count(), 1);
    assert!(jsonl_files(&v2_dir(&sandbox)).is_empty());
    assert!(jsonl_files(&legacy_dir(&sandbox)).is_empty());
    let pid = read_pid_file(&marker).expect("MCP pid marker missing");
    assert!(
        wait_pid_dead(pid),
        "restricted MCP subprocess {pid} survived exit"
    );
}

#[test]
fn l2_interactive_mcp_untrust_kills_project_server_before_exit() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::raw(
            500,
            "text/plain",
            "no HTTP request expected for slash commands",
        )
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
    let mut cmd = cli_command(&sandbox);
    cmd.args(["--config", sandbox.config_str(), "--no-session"]);
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let stdout_pipe = child.stdout.take().unwrap();
    let stderr_pipe = child.stderr.take().unwrap();
    let buffer = Arc::new(Mutex::new(String::new()));
    let buf_clone = Arc::clone(&buffer);
    let reader = thread::spawn(move || {
        let mut stdout = stdout_pipe;
        let mut chunk = [0u8; 2048];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    let text = String::from_utf8_lossy(&chunk[..n]).into_owned();
                    buf_clone.lock().unwrap().push_str(&text);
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

    stdin.write_all(b"/mcp trust\n").unwrap();
    stdin.flush().unwrap();
    assert!(
        wait_for_output_contains(
            &buffer,
            &mut child,
            "project trusted: ",
            Duration::from_secs(10)
        ),
        "project trust output missing: {}",
        buffer.lock().unwrap()
    );
    stdin.write_all(b"/mcp activate proj\n").unwrap();
    stdin.flush().unwrap();
    assert!(
        wait_for_output_contains(
            &buffer,
            &mut child,
            "activated MCP server \"proj\"",
            Duration::from_secs(10)
        ),
        "activation output missing: {}",
        buffer.lock().unwrap()
    );
    let pid = read_pid_file(&marker).expect("project MCP pid marker missing");
    assert!(
        pid_alive(pid),
        "project MCP subprocess {pid} should be alive after activation"
    );

    stdin.write_all(b"/mcp untrust\n").unwrap();
    stdin.flush().unwrap();
    assert!(
        wait_for_output_contains(
            &buffer,
            &mut child,
            "project untrusted",
            Duration::from_secs(10)
        ),
        "untrust output missing: {}",
        buffer.lock().unwrap()
    );
    assert!(
        wait_pid_dead(pid),
        "project MCP subprocess {pid} must die immediately on /mcp untrust before /exit"
    );
    assert!(
        child.try_wait().unwrap().is_none(),
        "xlr exited before /exit was sent"
    );

    stdin.write_all(b"/mcp status\n").unwrap();
    stdin.flush().unwrap();
    assert!(
        wait_for_output_contains(
            &buffer,
            &mut child,
            "proj  [project]  untrusted",
            Duration::from_secs(10)
        ),
        "post-untrust status missing: {}",
        buffer.lock().unwrap()
    );
    stdin.write_all(b"/exit\n").unwrap();
    stdin.flush().unwrap();
    drop(stdin);
    let status = child.wait().unwrap();
    reader.join().unwrap();
    let stderr = stderr_reader.join().unwrap();
    assert!(status.success(), "exit={:?} stderr={stderr}", status.code());
    assert!(stderr.is_empty(), "stderr={stderr}");
    let stdout = buffer.lock().unwrap().clone();
    assert!(stdout.contains("proj  [project]  untrusted"), "{stdout}");
    assert_eq!(server.request_count(), 0);
}

// ---------------------------------------------------------------------------------------------------------------------
// Model/profile navigation and destination-switch gate

fn run_line_cli_xlr_home(sandbox: &Sandbox, xlr_home: &Path, args: &[&str], stdin: &str) -> Output {
    let mut cmd = cli_command(sandbox);
    cmd.env("XLR_HOME", xlr_home);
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

fn write_provider_store(xlr_home: &Path, store: &serde_json::Value) -> PathBuf {
    fs::create_dir_all(xlr_home).unwrap();
    let path = xlr_home.join("providers.json");
    fs::write(&path, serde_json::to_string_pretty(store).unwrap()).unwrap();
    path
}

#[test]
fn l2_interactive_provider_and_model_navigation_routes_switches() {
    let server_a = FakeServer::start(|req, _| {
        let model = req.body["model"].as_str().unwrap_or("?").to_string();
        ResponseSpec::sse(vec![
            text_delta(&format!("from-a:{model}")),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let server_b = FakeServer::start(|req, _| {
        let model = req.body["model"].as_str().unwrap_or("?").to_string();
        ResponseSpec::sse(vec![
            text_delta(&format!("from-b:{model}")),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let xlr_home = sandbox.home.join("xlr-nav");
    let store = serde_json::json!({
        "version": 1,
        "active": "alpha",
        "providers": [
            {
                "name": "alpha",
                "baseUrl": server_a.base_url(),
                "apiKey": "alpha-secret-key",
                "model": "alpha-model",
                "protocol": "chat-completions",
                "reasoningFormat": "openai",
                "contextWindow": 100000,
                "maxOutputTokens": 4096,
                "models": {"alpha-model": {"contextWindow": 55000}}
            },
            {
                "name": "beta",
                "baseUrl": server_b.base_url(),
                "apiKey": "beta-secret-key",
                "model": "beta-model",
                "protocol": "chat-completions",
                "reasoningFormat": "openai"
            },
            {
                "name": "weird",
                "baseUrl": "https://user:cred-password@api.example.invalid/v1?api_key=QUERYSECRET",
                "apiKey": "weird-secret-key",
                "model": "weird-model",
                "reasoningFormat": "openai"
            }
        ]
    });
    let providers_path = write_provider_store(&xlr_home, &store);
    let original_bytes = fs::read(&providers_path).unwrap();
    let input = [
        "/provider list",
        "/provider",
        "/help",
        "/status",
        "/model",
        "alpha prompt",
        "/model use switched-model",
        "switched prompt",
        "/provider beta",
        "/provider list",
        "/status",
        "/model list",
        "gamma prompt",
        "/provider nope",
        "/provider use",
        "/model use a b",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let output = run_line_cli_xlr_home(&sandbox, &xlr_home, &[], &input);
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();

    // Provider list marks the active profile and sanitizes endpoints; no secrets leak.
    assert!(stdout.contains("provider profiles:"), "{stdout}");
    assert!(
        stdout.contains("  * alpha  chat-completions  http://127.0.0.1:"),
        "{stdout}"
    );
    assert!(stdout.contains("model alpha-model"), "{stdout}");
    assert!(
        stdout.contains(
            "    weird  chat-completions  https://api.example.invalid/v1  model weird-model"
        ),
        "{stdout}"
    );
    assert!(stdout.contains("/provider [list|<name>]"), "{stdout}");
    assert!(stdout.contains("/model [list|<name>]"), "{stdout}");
    assert!(
        stdout.contains("provider: profile \"alpha\" (chat-completions)"),
        "{stdout}"
    );
    assert!(
        stdout.contains("context:  55000 tokens (profile-model, max output 4096)"),
        "{stdout}"
    );
    assert!(
        stdout.contains("declared models:\n  * alpha-model  context 55000"),
        "{stdout}"
    );
    assert!(stdout.contains("from-a:alpha-model"), "{stdout}");

    // /model <name> rebuilt the provider without switching destination.
    assert!(stdout.contains("model:    switched-model"), "{stdout}");
    assert!(
        stdout.contains("context:  100000 tokens (profile)"),
        "{stdout}"
    );
    assert!(stdout.contains("from-a:switched-model"), "{stdout}");

    // /provider beta switched endpoint, key, model, and metadata.
    assert!(
        stdout.contains("provider: beta (chat-completions) · model beta-model"),
        "{stdout}"
    );
    assert!(stdout.contains("  * beta  chat-completions"), "{stdout}");
    assert!(
        stdout.contains("provider: profile \"beta\" (chat-completions)"),
        "{stdout}"
    );
    assert!(
        stdout.contains("context:  128000 tokens (default)"),
        "{stdout}"
    );
    assert!(
        stdout.contains("profile:  beta (no declared models)"),
        "{stdout}"
    );
    assert!(stdout.contains("from-b:beta-model"), "{stdout}");
    let b_requests = server_b.requests();
    assert_eq!(b_requests.len(), 1);
    assert_eq!(
        b_requests[0]
            .headers
            .get("authorization")
            .map(String::as_str),
        Some("Bearer beta-secret-key")
    );
    let a_requests = server_a.requests();
    assert_eq!(a_requests.len(), 2);
    assert_eq!(a_requests[0].body["model"], "alpha-model");
    assert_eq!(
        a_requests[0]
            .headers
            .get("authorization")
            .map(String::as_str),
        Some("Bearer alpha-secret-key")
    );
    assert_eq!(a_requests[1].body["model"], "switched-model");

    // Unknown profile and bad usage leave the session unchanged.
    assert!(
        stdout.contains("provider switch failed: unknown profile \"nope\""),
        "{stdout}"
    );
    assert!(stdout.contains("available: alpha, beta, weird"), "{stdout}");
    assert!(
        stdout.contains("usage: /provider [list|use <name>|<name>]"),
        "{stdout}"
    );
    assert!(
        stdout.contains("usage: /model [list|use <name>|<name>]"),
        "{stdout}"
    );

    // Never leak API keys, credentials, or query strings.
    for secret in [
        "alpha-secret-key",
        "beta-secret-key",
        "weird-secret-key",
        "cred-password",
        "QUERYSECRET",
    ] {
        assert!(!stdout.contains(secret), "leaked {secret}: {stdout}");
    }
    // providers.json remained read-only for the entire session.
    assert_eq!(fs::read(&providers_path).unwrap(), original_bytes);
}

#[test]
fn l2_config_mode_bypasses_profiles_and_model_list_handles_no_profile() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("config ok"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new(&server.base_url(), &[]);
    let xlr_home = sandbox.home.join("xlr-config-mode");
    let store = serde_json::json!({
        "version": 1,
        "active": "alpha",
        "providers": [{
            "name": "alpha",
            "baseUrl": server.base_url(),
            "apiKey": "config-mode-profile-key",
            "model": "alpha-model",
            "reasoningFormat": "openai"
        }]
    });
    let _ = write_provider_store(&xlr_home, &store);
    let output = run_line_cli_xlr_home(
        &sandbox,
        &xlr_home,
        &["--config", sandbox.config_str()],
        "/provider\n/provider alpha\n/model\n/status\n/exit\n",
    );
    assert!(output.status.success(), "exit={:?}", output.status.code());
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("providers: --config bypasses providers.json profiles"),
        "{stdout}"
    );
    assert!(
        stdout.contains("provider switch failed: --config bypasses providers.json profiles"),
        "{stdout}"
    );
    assert!(
        stdout.contains("context:  128000 tokens (default)"),
        "{stdout}"
    );
    assert!(
        stdout.contains("provider: env (chat-completions)"),
        "{stdout}"
    );
    assert!(!stdout.contains("config-mode-profile-key"), "{stdout}");
    assert_eq!(server.request_count(), 0);
}

#[test]
fn l4_tainted_session_refuses_model_and_provider_switch_until_clear() {
    let server_a = FakeServer::start(|_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk(
                    "call_read",
                    "read",
                    r#"{"path":"restricted/secret.txt"}"#,
                    0,
                ),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("from-a-answer"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let server_b = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("from-b-answer"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    write_project_privacy_policy(
        &sandbox,
        r#"{"version":1,"restrictedPaths":["restricted","restricted/**"]}"#,
    );
    fs::create_dir_all(sandbox.work.join("restricted")).unwrap();
    fs::write(
        sandbox.work.join("restricted/secret.txt"),
        "RESTRICTED_NAV_DATA\n",
    )
    .unwrap();
    let xlr_home = sandbox.home.join("xlr-privacy-nav");
    let store = serde_json::json!({
        "version": 1,
        "active": "alpha",
        "providers": [
            {
                "name": "alpha",
                "baseUrl": server_a.base_url(),
                "apiKey": "privacy-alpha-key",
                "model": "alpha-model",
                "reasoningFormat": "openai"
            },
            {
                "name": "beta",
                "baseUrl": server_b.base_url(),
                "apiKey": "privacy-beta-key",
                "model": "beta-model",
                "reasoningFormat": "openai"
            }
        ]
    });
    let providers_path = write_provider_store(&xlr_home, &store);
    let original_bytes = fs::read(&providers_path).unwrap();
    let input = [
        "/privacy grant processing",
        "read secret",
        "/status",
        "/model other-model",
        "/provider beta",
        "/status",
        "/clear",
        "/model other-model",
        "/status",
        "/provider beta",
        "/status",
        "after clear prompt",
        "/exit",
    ]
    .join("\n")
        + "\n";
    let output = run_line_cli_xlr_home(&sandbox, &xlr_home, &["--yes"], &input);
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    // Tainted switch attempts are refused with the exact privacy replay code.
    assert!(
        stdout.contains("model switch denied: PRIVACY_REPLAY_BLOCKED:"),
        "{stdout}"
    );
    assert!(
        stdout.contains("provider switch denied: PRIVACY_REPLAY_BLOCKED:"),
        "{stdout}"
    );
    // Status after both refusals still shows the original profile and model.
    assert_eq!(
        stdout
            .matches("provider: profile \"alpha\" (chat-completions)")
            .count(),
        3,
        "{stdout}"
    );
    assert_eq!(
        stdout.matches("model:    alpha-model").count(),
        2,
        "{stdout}"
    );
    // After /clear the switch succeeds and the prompt reaches the new profile endpoint.
    assert!(
        stdout.contains("provider: beta (chat-completions) · model beta-model"),
        "{stdout}"
    );
    assert!(
        stdout.contains("provider: profile \"beta\" (chat-completions)"),
        "{stdout}"
    );
    assert!(stdout.contains("from-b-answer"), "{stdout}");
    let a_requests = server_a.requests();
    assert_eq!(
        a_requests.len(),
        1,
        "only the restricted read turn hit alpha"
    );
    assert_eq!(a_requests[0].body["model"], "alpha-model");
    let b_requests = server_b.requests();
    assert_eq!(b_requests.len(), 1);
    assert_eq!(b_requests[0].body["model"], "beta-model");
    assert_eq!(
        b_requests[0]
            .headers
            .get("authorization")
            .map(String::as_str),
        Some("Bearer privacy-beta-key")
    );
    assert_eq!(fs::read(&providers_path).unwrap(), original_bytes);
}

#[test]
fn l2_provider_switch_hides_new_profile_key_from_shell_env() {
    let second_secret = "test-key-second-222";
    let command = if cfg!(windows) {
        "Get-ChildItem Env: | ForEach-Object { $_.Name + '=' + $_.Value }"
    } else {
        "env"
    };
    let shell_args = serde_json::json!({ "command": command }).to_string();
    let server = FakeServer::start(move |_req, index| {
        if index == 0 {
            ResponseSpec::sse(vec![
                tool_call_chunk("call_provider_env", "shell", &shell_args, 0),
                finish_chunk("tool_calls"),
                done_line(),
            ])
        } else {
            ResponseSpec::sse(vec![
                text_delta("provider env done"),
                finish_chunk("stop"),
                done_line(),
            ])
        }
    });
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let xlr_home = sandbox.home.join("xlr-provider-secret");
    let store = serde_json::json!({
        "version": 1,
        "active": "first",
        "providers": [
            {
                "name": "first",
                "baseUrl": "http://127.0.0.1:9/v1",
                "apiKey": "test-key-first-111",
                "model": "first-model",
                "reasoningFormat": "openai"
            },
            {
                "name": "second",
                "baseUrl": server.base_url(),
                "apiKey": second_secret,
                "model": "second-model",
                "reasoningFormat": "openai"
            }
        ]
    });
    write_provider_store(&xlr_home, &store);
    let mut cmd = cli_command(&sandbox);
    cmd.env("XLR_HOME", &xlr_home);
    cmd.env("CUSTOM_SECOND_SECRET", second_secret);
    cmd.arg("--yes");
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().unwrap();
    {
        let mut handle = child.stdin.take().unwrap();
        handle
            .write_all(b"/provider second\nprint provider env\n/exit\n")
            .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("provider: second (chat-completions) · model second-model"),
        "{stdout}"
    );
    assert!(
        !stdout.contains(second_secret),
        "switched provider key leaked to output: {stdout}"
    );
    let requests = server.requests();
    assert_eq!(requests.len(), 2, "expected prompt and tool continuation");
    for request in &requests {
        assert!(
            !request.body.to_string().contains(second_secret),
            "switched provider key reached model request: {}",
            request.body
        );
    }
}

#[test]
fn l2_provider_switch_preserves_cli_context_window_override() {
    let server = FakeServer::start(|_req, _| {
        ResponseSpec::sse(vec![
            text_delta("should not be called"),
            finish_chunk("stop"),
            done_line(),
        ])
    });
    let sandbox = Sandbox::new("http://127.0.0.1:9/v1", &[]);
    let xlr_home = sandbox.home.join("xlr-provider-context");
    let store = serde_json::json!({
        "version": 1,
        "active": "first",
        "providers": [
            {
                "name": "first",
                "baseUrl": server.base_url(),
                "apiKey": "test-key-first-111",
                "model": "first-model",
                "reasoningFormat": "openai"
            },
            {
                "name": "second",
                "baseUrl": server.base_url(),
                "apiKey": "test-key-second-222",
                "model": "second-model",
                "reasoningFormat": "openai",
                "contextWindow": 99000,
                "models": {"second-model": {"contextWindow": 77000}}
            }
        ]
    });
    write_provider_store(&xlr_home, &store);
    let output = run_line_cli_xlr_home(
        &sandbox,
        &xlr_home,
        &["--context-window", "40000"],
        "/provider second\n/status\n/exit\n",
    );
    assert!(
        output.status.success(),
        "exit={:?} stderr={}",
        output.status.code(),
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout = String::from_utf8_lossy(&output.stdout).into_owned();
    assert!(
        stdout.contains("provider: second (chat-completions) · model second-model"),
        "{stdout}"
    );
    assert!(
        stdout.contains("context:  40000 tokens (cli-flag)"),
        "{stdout}"
    );
    assert!(!stdout.contains("99000"), "{stdout}");
    assert!(!stdout.contains("77000"), "{stdout}");
    assert_eq!(server.request_count(), 0);
}
