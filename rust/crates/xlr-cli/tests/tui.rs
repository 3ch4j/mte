//! End-to-end tests for the non-TTY interactive line mode of `xlr-rs`.

mod support;

use std::fs;
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::process::CommandExt;
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use support::{FakeServer, ResponseSpec, done_line, finish_chunk, text_delta, tool_call_chunk};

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
            if libc::setsid() < 0 {
                return Err(std::io::Error::last_os_error());
            }
            #[allow(clippy::unnecessary_cast)]
            let _ = libc::ioctl(slave_fd, libc::TIOCSCTTY as _, 0);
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
    let mut child = cmd.spawn().expect("spawn xlr-rs in PTY");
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
                "xlr-rs never drew the TTY prompt; output={:?}",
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
                "xlr-rs did not exit after SIGTERM; output={:?}",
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
