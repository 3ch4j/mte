//! Unified native process supervisor used by `shell` (and future stdio MCP).
//!
//! POSIX: spawn in a dedicated process group, kill the whole group (`-pgid`) on timeout/abort,
//! bounded grace reap. Windows: suspended spawn, Kill-On-Close Job Object assigned before resume,
//! fail closed if supervision cannot be established.

use std::collections::BTreeMap;
use std::io::Read;
use std::path::PathBuf;
use std::process::{ExitStatus, Stdio};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;

#[cfg(unix)]
#[path = "sys_unix.rs"]
mod sys;
#[cfg(windows)]
#[path = "sys_windows.rs"]
mod sys;

#[cfg(unix)]
pub use sys::process_is_alive;

const GRACE_REAP: Duration = Duration::from_millis(1000);
const READ_CHANNEL_CAPACITY: usize = 32;

#[derive(Clone, Debug)]
pub struct ProcessSpec {
    pub argv: Vec<String>,
    pub cwd: PathBuf,
    pub env: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopReason {
    Timeout,
    Cancelled,
    OutputLimit,
}

#[derive(Clone, Debug)]
pub struct ProcessOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub exit_code: Option<i32>,
    pub stop_reason: Option<StopReason>,
    pub output_limit_reached: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum ProcessError {
    #[error("{0}")]
    Spawn(String),
    #[error("process supervision unavailable: {0}")]
    Supervision(String),
    #[error("{0}")]
    Io(String),
}

enum ReadEvent {
    Stdout(Vec<u8>),
    Stderr(Vec<u8>),
}

fn spawn_reader<R: Read + Send + 'static>(
    mut reader: R,
    stdout: bool,
    tx: mpsc::Sender<ReadEvent>,
) {
    let _ = std::thread::Builder::new()
        .name("xlr-proc-reader".to_string())
        .spawn(move || {
            let mut buffer = [0u8; 8192];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(n) => {
                        let chunk = buffer[..n].to_vec();
                        let event = if stdout {
                            ReadEvent::Stdout(chunk)
                        } else {
                            ReadEvent::Stderr(chunk)
                        };
                        if tx.blocking_send(event).is_err() {
                            break;
                        }
                    }
                    Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });
}

fn append_bounded(
    buffer: &mut Vec<u8>,
    chunk: &[u8],
    total: &mut usize,
    limit: usize,
    reached: &mut bool,
) {
    if *reached || chunk.is_empty() {
        return;
    }
    let remaining = limit.saturating_sub(*total);
    if chunk.len() > remaining {
        buffer.extend_from_slice(&chunk[..remaining]);
        *total += remaining;
        *reached = true;
    } else {
        buffer.extend_from_slice(chunk);
        *total += chunk.len();
    }
}

/// Spawn and supervise one process. Never leaves a process tree running after timeout, loss of
/// cancellation, or output limit; waits at most [`GRACE_REAP`] for reaping after a kill.
pub async fn run_supervised(
    spec: ProcessSpec,
    timeout: Option<Duration>,
    cancel: CancellationToken,
    max_output_bytes: usize,
) -> Result<ProcessOutput, ProcessError> {
    run_supervised_with_output(spec, timeout, cancel, max_output_bytes, |_| {}).await
}

/// Additive companion to [`run_supervised`] that forwards each stdout/stderr byte chunk to
/// `on_chunk` as soon as it is read, for live tail previews. Supervision and output bounds are
/// identical to [`run_supervised`].
pub async fn run_supervised_with_output<F: FnMut(&[u8])>(
    spec: ProcessSpec,
    timeout: Option<Duration>,
    cancel: CancellationToken,
    max_output_bytes: usize,
    mut on_chunk: F,
) -> Result<ProcessOutput, ProcessError> {
    if cancel.is_cancelled() {
        return Ok(ProcessOutput {
            stdout: Vec::new(),
            stderr: Vec::new(),
            exit_code: None,
            stop_reason: Some(StopReason::Cancelled),
            output_limit_reached: false,
        });
    }
    let program = spec
        .argv
        .first()
        .ok_or_else(|| ProcessError::Spawn("empty argv".to_string()))?;
    let mut command = std::process::Command::new(program);
    command.args(&spec.argv[1..]);
    command.current_dir(&spec.cwd);
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command.env_clear();
    for (key, value) in &spec.env {
        command.env(key, value);
    }

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_SUSPENDED: the child must not run before it is assigned to the Job Object.
        const CREATE_SUSPENDED: u32 = 0x0000_0004;
        command.creation_flags(CREATE_SUSPENDED);
    }

    let mut child = command
        .spawn()
        .map_err(|err| ProcessError::Spawn(format!("cannot start process: {err}")))?;
    let pid = child.id();

    #[cfg(unix)]
    let tree = sys::ProcessTree::new(pid);
    #[cfg(windows)]
    let tree = {
        use std::os::windows::io::AsRawHandle;
        let handle = child.as_raw_handle();
        match sys::assign_and_resume(handle, pid) {
            Ok(tree) => tree,
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ProcessError::Supervision(err));
            }
        }
    };

    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = tree.kill();
            let _ = child.kill();
            let _ = child.wait();
            return Err(ProcessError::Io("stdout pipe unavailable".to_string()));
        }
    };
    let stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            let _ = tree.kill();
            let _ = child.kill();
            let _ = child.wait();
            return Err(ProcessError::Io("stderr pipe unavailable".to_string()));
        }
    };

    let (read_tx, mut read_rx) = mpsc::channel::<ReadEvent>(READ_CHANNEL_CAPACITY);
    spawn_reader(stdout, true, read_tx.clone());
    spawn_reader(stderr, false, read_tx.clone());
    drop(read_tx);

    let (wait_tx, mut wait_rx) = oneshot::channel::<std::io::Result<ExitStatus>>();
    let _ = std::thread::Builder::new()
        .name("xlr-proc-wait".to_string())
        .spawn(move || {
            let result = child.wait();
            let _ = wait_tx.send(result);
        });

    let started = tokio::time::Instant::now();
    let deadline = timeout.map(|duration| started + duration);
    let mut grace_deadline: Option<tokio::time::Instant> = None;
    let mut stop_reason: Option<StopReason> = None;
    let mut output_limit_reached = false;
    let mut stdout_buf: Vec<u8> = Vec::new();
    let mut stderr_buf: Vec<u8> = Vec::new();
    let mut total = 0usize;
    let mut pipes_closed = false;
    let mut wait_done = false;
    let mut exit_status: Option<ExitStatus> = None;

    enum Wake {
        Cancel,
        Timeout,
        Grace,
        Chunk(Option<ReadEvent>),
        Exit(Result<std::io::Result<ExitStatus>, oneshot::error::RecvError>),
    }

    loop {
        if wait_done && pipes_closed {
            break;
        }
        let cancel_future = cancel.cancelled();
        tokio::pin!(cancel_future);
        let wake = tokio::select! {
            biased;
            _ = &mut cancel_future, if stop_reason.is_none() && exit_status.is_none() => Wake::Cancel,
            _ = tokio::time::sleep_until(deadline.unwrap_or(started)), if deadline.is_some() && stop_reason.is_none() && exit_status.is_none() => Wake::Timeout,
            _ = tokio::time::sleep_until(grace_deadline.unwrap_or(started)), if grace_deadline.is_some() => Wake::Grace,
            event = read_rx.recv(), if !pipes_closed => Wake::Chunk(event),
            status = &mut wait_rx, if !wait_done => Wake::Exit(status),
        };

        match wake {
            Wake::Cancel => {
                if stop_reason.is_none() {
                    stop_reason = Some(StopReason::Cancelled);
                    let _ = tree.kill();
                    grace_deadline = Some(tokio::time::Instant::now() + GRACE_REAP);
                }
            }
            Wake::Timeout => {
                if stop_reason.is_none() {
                    stop_reason = Some(StopReason::Timeout);
                    let _ = tree.kill();
                    grace_deadline = Some(tokio::time::Instant::now() + GRACE_REAP);
                }
            }
            Wake::Chunk(event) => match event {
                None => pipes_closed = true,
                Some(ReadEvent::Stdout(bytes)) => {
                    let remaining = max_output_bytes.saturating_sub(total);
                    let take = bytes.len().min(remaining);
                    if take > 0 && !output_limit_reached {
                        on_chunk(&bytes[..take]);
                    }
                    append_bounded(
                        &mut stdout_buf,
                        &bytes,
                        &mut total,
                        max_output_bytes,
                        &mut output_limit_reached,
                    );
                }
                Some(ReadEvent::Stderr(bytes)) => {
                    let remaining = max_output_bytes.saturating_sub(total);
                    let take = bytes.len().min(remaining);
                    if take > 0 && !output_limit_reached {
                        on_chunk(&bytes[..take]);
                    }
                    append_bounded(
                        &mut stderr_buf,
                        &bytes,
                        &mut total,
                        max_output_bytes,
                        &mut output_limit_reached,
                    );
                }
            },
            Wake::Exit(result) => {
                wait_done = true;
                match result {
                    Ok(Ok(status)) => {
                        exit_status = Some(status);
                        if grace_deadline.is_none() {
                            grace_deadline = Some(tokio::time::Instant::now() + GRACE_REAP);
                        }
                    }
                    _ => {
                        // Waiter thread failed unexpectedly: stop waiting and reap through grace.
                        if grace_deadline.is_none() {
                            grace_deadline = Some(tokio::time::Instant::now() + GRACE_REAP);
                        }
                    }
                }
            }
            Wake::Grace => {
                if stop_reason.is_none() {
                    // The child exited normally but a descendant kept the pipes open.
                    let _ = tree.kill();
                }
                break;
            }
        }

        if output_limit_reached && stop_reason.is_none() {
            stop_reason = Some(StopReason::OutputLimit);
            let _ = tree.kill();
            grace_deadline = Some(tokio::time::Instant::now() + GRACE_REAP);
        }
    }

    Ok(ProcessOutput {
        stdout: stdout_buf,
        stderr: stderr_buf,
        exit_code: exit_status.and_then(|status| status.code()),
        stop_reason,
        output_limit_reached,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::guard::child_env;

    fn spec(argv: Vec<String>, dir: &std::path::Path) -> ProcessSpec {
        ProcessSpec {
            argv,
            cwd: dir.to_path_buf(),
            env: child_env(None),
        }
    }

    #[cfg(unix)]
    fn sh_spec(script: &str, dir: &std::path::Path) -> ProcessSpec {
        spec(
            vec!["sh".to_string(), "-c".to_string(), script.to_string()],
            dir,
        )
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn captures_stdout_stderr_and_exit_code() {
        let dir = tempfile::tempdir().unwrap();
        let output = run_supervised(
            sh_spec("printf 'out'; printf 'err' >&2; exit 3", dir.path()),
            Some(Duration::from_secs(5)),
            CancellationToken::new(),
            1024 * 1024,
        )
        .await
        .unwrap();
        assert_eq!(output.stdout, b"out");
        assert_eq!(output.stderr, b"err");
        assert_eq!(output.exit_code, Some(3));
        assert!(output.stop_reason.is_none());
        assert!(!output.output_limit_reached);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_kills_process_group_including_grandchild() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("child.pid");
        let script = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
        let started = std::time::Instant::now();
        let output = run_supervised(
            sh_spec(&script, dir.path()),
            Some(Duration::from_millis(200)),
            CancellationToken::new(),
            1024 * 1024,
        )
        .await
        .unwrap();
        assert_eq!(output.stop_reason, Some(StopReason::Timeout));
        assert!(started.elapsed() < Duration::from_secs(3));
        let pid_text = std::fs::read_to_string(&pid_file).unwrap();
        let pid: u32 = pid_text.trim().parse().unwrap();
        let mut alive = process_is_alive(pid);
        for _ in 0..40 {
            if !alive {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
            alive = process_is_alive(pid);
        }
        assert!(
            !alive,
            "grandchild process {pid} survived process-group kill"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancellation_kills_process_group_including_grandchild() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("child.pid");
        let script = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
        let cancel = CancellationToken::new();
        let cancel_clone = cancel.clone();
        let cwd = dir.path().to_path_buf();
        let handle = tokio::spawn(async move {
            run_supervised(
                sh_spec(&script, &cwd),
                Some(Duration::from_secs(30)),
                cancel,
                1024 * 1024,
            )
            .await
        });
        let pid = loop {
            if let Ok(text) = std::fs::read_to_string(&pid_file) {
                if let Ok(pid) = text.trim().parse::<u32>() {
                    break pid;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        cancel_clone.cancel();
        let output = handle.await.unwrap().unwrap();
        assert_eq!(output.stop_reason, Some(StopReason::Cancelled));
        let mut alive = process_is_alive(pid);
        for _ in 0..40 {
            if !alive {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
            alive = process_is_alive(pid);
        }
        assert!(!alive, "grandchild process {pid} survived cancellation");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn streaming_callback_respects_output_limit() {
        let dir = tempfile::tempdir().unwrap();
        let mut streamed = 0usize;
        let output = run_supervised_with_output(
            sh_spec("yes 1234567890 | head -c 200000", dir.path()),
            Some(Duration::from_secs(5)),
            CancellationToken::new(),
            1000,
            |chunk| streamed += chunk.len(),
        )
        .await
        .unwrap();
        assert!(output.output_limit_reached);
        assert_eq!(output.stop_reason, Some(StopReason::OutputLimit));
        assert_eq!(streamed, output.stdout.len() + output.stderr.len());
        assert!(streamed <= 1000, "streamed {streamed} bytes");
        assert!(streamed > 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn output_limit_stops_command_and_bounds_buffers() {
        let dir = tempfile::tempdir().unwrap();
        let output = run_supervised(
            sh_spec("yes 1234567890 | head -c 500000", dir.path()),
            Some(Duration::from_secs(5)),
            CancellationToken::new(),
            1000,
        )
        .await
        .unwrap();
        assert!(output.output_limit_reached);
        assert_eq!(output.stop_reason, Some(StopReason::OutputLimit));
        assert!(output.stdout.len() + output.stderr.len() <= 1000);
    }

    #[tokio::test]
    async fn pre_cancelled_never_spawns_process() {
        let dir = tempfile::tempdir().unwrap();
        let cancel = CancellationToken::new();
        cancel.cancel();
        // A nonexistent program would produce a Spawn error if the supervisor tried to launch it.
        let output = run_supervised(
            spec(
                vec!["__xlr_missing_program_for_cancel_test__".to_string()],
                dir.path(),
            ),
            Some(Duration::from_secs(5)),
            cancel,
            1024,
        )
        .await
        .unwrap();
        assert_eq!(output.stop_reason, Some(StopReason::Cancelled));
        assert!(output.exit_code.is_none());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_captures_output_and_exit_code() {
        let dir = tempfile::tempdir().unwrap();
        let output = run_supervised(
            spec(
                vec![
                    "cmd.exe".to_string(),
                    "/C".to_string(),
                    "echo out & echo err 1>&2 & exit 3".to_string(),
                ],
                dir.path(),
            ),
            Some(Duration::from_secs(10)),
            CancellationToken::new(),
            1024 * 1024,
        )
        .await
        .unwrap();
        assert!(
            String::from_utf8_lossy(&output.stdout)
                .to_lowercase()
                .contains("out"),
            "stdout={:?}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert!(
            String::from_utf8_lossy(&output.stderr)
                .to_lowercase()
                .contains("err"),
            "stderr={:?}",
            String::from_utf8_lossy(&output.stderr)
        );
        assert_eq!(output.exit_code, Some(3));
        assert!(output.stop_reason.is_none());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_timeout_terminates_supervised_job() {
        let dir = tempfile::tempdir().unwrap();
        let started = std::time::Instant::now();
        let output = run_supervised(
            spec(
                vec![
                    "powershell.exe".to_string(),
                    "-NoProfile".to_string(),
                    "-NonInteractive".to_string(),
                    "-Command".to_string(),
                    "Start-Sleep -Seconds 30".to_string(),
                ],
                dir.path(),
            ),
            Some(Duration::from_millis(200)),
            CancellationToken::new(),
            1024 * 1024,
        )
        .await
        .unwrap();
        assert_eq!(output.stop_reason, Some(StopReason::Timeout));
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
