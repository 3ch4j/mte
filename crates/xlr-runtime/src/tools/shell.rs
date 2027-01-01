//! `shell` tool: unified native process supervisor + tail-biased output clipping.
//!
//! POSIX shell dialect: `bash -c -- <command>` when bash is on PATH, else `sh -c <command>`.
//! Windows shell dialect: `powershell.exe -NoProfile -NonInteractive -Command <command>`.

use std::path::Path;
#[cfg(not(windows))]
use std::path::PathBuf;
use std::time::Duration;

use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::{MAX_RESULT, ToolOutcome, ToolSchema, clip::clip_with_tail_status};

use crate::guard::child_env;
use crate::process::{ProcessSpec, StopReason, run_supervised_with_output};
use crate::tools::{optional_number_arg, str_arg};

pub const MAX_OUTPUT_BYTES: usize = 1_000_000;
const DEFAULT_TIMEOUT_SECS: f64 = 120.0;
const MAX_TIMEOUT_SECS: f64 = 2_147_483.0;

pub fn schema() -> ToolSchema {
    #[cfg(windows)]
    let description = "Run a shell command (powershell.exe -NoProfile -NonInteractive) in the working directory. Returns stdout and stderr; a non-zero exit appends 'exit code: N'.";
    #[cfg(not(windows))]
    let description = "Run a shell command (bash) in the working directory. Returns stdout and stderr; a non-zero exit appends 'exit code: N'.";
    ToolSchema {
        name: "shell".to_string(),
        description: description.to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "command": {"type": "string", "description": "Command line to run"},
                "timeout": {"type": "number", "description": "Seconds before the command is killed (default 120)"}
            },
            "required": ["command"]
        }),
    }
}

fn format_number(value: f64) -> String {
    if value.fract() == 0.0 {
        format!("{}", value as i64)
    } else {
        format!("{value}")
    }
}

#[cfg(not(windows))]
fn find_in_path(program: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(program);
        if candidate.is_file() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(&candidate) {
                    if meta.permissions().mode() & 0o111 != 0 {
                        return Some(candidate);
                    }
                }
            }
            #[cfg(not(unix))]
            {
                return Some(candidate);
            }
        }
    }
    None
}

fn shell_argv(command: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        vec![
            "powershell.exe".to_string(),
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-Command".to_string(),
            command.to_string(),
        ]
    }
    #[cfg(not(windows))]
    {
        if find_in_path("bash").is_some() {
            vec![
                "bash".to_string(),
                "-c".to_string(),
                "--".to_string(),
                command.to_string(),
            ]
        } else {
            vec!["sh".to_string(), "-c".to_string(), command.to_string()]
        }
    }
}

fn output_text(stdout: &[u8], stderr: &[u8]) -> String {
    let mut text = String::from_utf8_lossy(stdout).into_owned();
    text.push_str(&String::from_utf8_lossy(stderr));
    text
}

pub async fn run_shell(
    cwd: &Path,
    api_key: Option<&str>,
    args: &Value,
    cancel: &CancellationToken,
    max_output_bytes: usize,
) -> ToolOutcome {
    run_shell_streaming(cwd, api_key, args, cancel, max_output_bytes, |_| {}).await
}

/// Incremental UTF-8 decoder for process chunks that may split a multi-byte character.
#[derive(Default)]
struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    fn push(&mut self, bytes: &[u8]) -> String {
        if bytes.is_empty() {
            return String::new();
        }
        self.pending.extend_from_slice(bytes);
        let mut text = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(valid) => {
                    text.push_str(valid);
                    self.pending.clear();
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        if let Ok(valid) = std::str::from_utf8(&self.pending[..valid_up_to]) {
                            text.push_str(valid);
                        }
                    }
                    match err.error_len() {
                        Some(invalid_len) => {
                            text.push('\u{FFFD}');
                            self.pending.drain(..valid_up_to + invalid_len);
                        }
                        None => {
                            self.pending.drain(..valid_up_to);
                            break;
                        }
                    }
                }
            }
        }
        text
    }
}

/// Run `shell` and forward decoded output chunks to `on_output` as they arrive.
pub async fn run_shell_streaming<F: FnMut(&str)>(
    cwd: &Path,
    api_key: Option<&str>,
    args: &Value,
    cancel: &CancellationToken,
    max_output_bytes: usize,
    mut on_output: F,
) -> ToolOutcome {
    let command = match str_arg(args, "command") {
        Ok(command) => command,
        Err(err) => return ToolOutcome::error(format!("Error: {err}")),
    };
    if command.trim().is_empty() {
        return ToolOutcome::error("Error: command is empty");
    }
    let timeout_secs = match optional_number_arg(args, "timeout") {
        Ok(Some(value)) if value > 0.0 => value.min(MAX_TIMEOUT_SECS),
        Ok(_) => DEFAULT_TIMEOUT_SECS,
        Err(err) => return ToolOutcome::error(format!("Error: {err}")),
    };
    if cancel.is_cancelled() {
        return ToolOutcome::error(format!("Error: command aborted: {command}"));
    }

    let spec = ProcessSpec {
        argv: shell_argv(&command),
        cwd: cwd.to_path_buf(),
        env: child_env(api_key),
    };
    let mut decoder = Utf8Stream::default();
    let result = run_supervised_with_output(
        spec,
        Some(Duration::from_secs_f64(timeout_secs)),
        cancel.clone(),
        max_output_bytes,
        |bytes| {
            let text = decoder.push(bytes);
            if !text.is_empty() {
                on_output(&text);
            }
        },
    )
    .await;

    let output = match result {
        Ok(output) => output,
        Err(err) => return ToolOutcome::error(format!("Error: {err}")),
    };
    let text = output_text(&output.stdout, &output.stderr);

    match output.stop_reason {
        Some(StopReason::Timeout) => {
            let status_line = format!("command timed out after {}s", format_number(timeout_secs));
            let header = format!("Error: {status_line}: {command}");
            let result = if text.trim().is_empty() {
                header
            } else {
                clip_with_tail_status(&format!("{header}\n{text}"), MAX_RESULT, &header)
            };
            ToolOutcome::error(result)
        }
        Some(StopReason::Cancelled) => {
            let header = format!("Error: command aborted: {command}");
            let result = if text.trim().is_empty() {
                header
            } else {
                clip_with_tail_status(&format!("{header}\n{text}"), MAX_RESULT, &header)
            };
            ToolOutcome::error(result)
        }
        Some(StopReason::OutputLimit) => {
            let status_line = format!("command output limit reached ({max_output_bytes} bytes)");
            let header = format!("Error: {status_line}: {command}");
            let result = if text.trim().is_empty() {
                header
            } else {
                clip_with_tail_status(&format!("{header}\n{text}"), MAX_RESULT, &header)
            };
            ToolOutcome::error(result)
        }
        None => {
            if output.output_limit_reached {
                let header = format!(
                    "Error: command output limit reached ({max_output_bytes} bytes): {command}"
                );
                return ToolOutcome::error(clip_with_tail_status(
                    &format!("{header}\n{text}"),
                    MAX_RESULT,
                    &header,
                ));
            }
            match output.exit_code {
                Some(code) => {
                    let suffix = if code == 0 {
                        String::new()
                    } else {
                        format!("exit code: {code}")
                    };
                    ToolOutcome::ok(clip_with_tail_status(&text, MAX_RESULT, &suffix))
                }
                None => {
                    let header = format!("Error: command did not exit: {command}");
                    ToolOutcome::error(if text.trim().is_empty() {
                        header
                    } else {
                        clip_with_tail_status(&text, MAX_RESULT, &header)
                    })
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use crate::process::process_is_alive;

    fn cancel() -> CancellationToken {
        CancellationToken::new()
    }

    #[test]
    fn utf8_stream_decodes_split_multibyte_chunks() {
        let mut stream = Utf8Stream::default();
        let bytes = "hi 🚀 ok".as_bytes();
        let split = bytes.iter().position(|&b| b >= 0xf0).unwrap() + 2;
        assert_eq!(stream.push(&bytes[..split]), "hi ");
        assert_eq!(stream.push(&bytes[split..]), "🚀 ok");
        assert_eq!(stream.push(&[0xff, b'a']), "\u{FFFD}a");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn runs_command_and_reports_exit_code() {
        let dir = tempfile::tempdir().unwrap();
        let outcome = run_shell(
            dir.path(),
            None,
            &json!({"command": "printf hello; printf err >&2; exit 4"}),
            &cancel(),
            MAX_OUTPUT_BYTES,
        )
        .await;
        assert!(!outcome.is_error);
        assert!(outcome.result.starts_with("helloerr"));
        assert!(outcome.result.ends_with("exit code: 4"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn empty_command_and_bad_timeout_are_errors() {
        let dir = tempfile::tempdir().unwrap();
        let outcome = run_shell(
            dir.path(),
            None,
            &json!({"command": "  "}),
            &cancel(),
            MAX_OUTPUT_BYTES,
        )
        .await;
        assert!(outcome.is_error);
        assert!(outcome.result.contains("command is empty"));
        let outcome = run_shell(
            dir.path(),
            None,
            &json!({"command": "echo hi", "timeout": "nope"}),
            &cancel(),
            MAX_OUTPUT_BYTES,
        )
        .await;
        assert!(outcome.is_error);
        assert!(outcome.result.contains("must be a number"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn timeout_kills_grandchild_and_keeps_timeout_visible() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("grandchild.pid");
        let command = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
        let outcome = run_shell(
            dir.path(),
            None,
            &json!({"command": command, "timeout": 0.3}),
            &cancel(),
            MAX_OUTPUT_BYTES,
        )
        .await;
        assert!(outcome.is_error);
        assert!(outcome.result.contains("timed out"), "{}", outcome.result);
        assert!(outcome.result.len() <= MAX_RESULT + 64);
        let pid: u32 = std::fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let mut alive = process_is_alive(pid);
        for _ in 0..40 {
            if !alive {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
            alive = process_is_alive(pid);
        }
        assert!(!alive, "grandchild {pid} survived shell timeout");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn cancellation_kills_grandchild() {
        let dir = tempfile::tempdir().unwrap();
        let pid_file = dir.path().join("grandchild.pid");
        let command = format!("sleep 30 & echo $! > '{}'; wait", pid_file.display());
        let token = CancellationToken::new();
        let token_clone = token.clone();
        let cwd = dir.path().to_path_buf();
        let handle = tokio::spawn(async move {
            run_shell(
                &cwd,
                None,
                &json!({"command": command, "timeout": 30}),
                &token,
                MAX_OUTPUT_BYTES,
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
        token_clone.cancel();
        let outcome = handle.await.unwrap();
        assert!(outcome.is_error);
        assert!(outcome.result.contains("aborted"));
        let mut alive = process_is_alive(pid);
        for _ in 0..40 {
            if !alive {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
            alive = process_is_alive(pid);
        }
        assert!(!alive, "grandchild {pid} survived shell cancellation");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn long_output_is_tail_biased_and_bounded() {
        let dir = tempfile::tempdir().unwrap();
        let outcome = run_shell(
            dir.path(),
            None,
            &json!({"command": "i=0; while [ $i -lt 5000 ]; do echo \"line-$i-abcdefghijklmnopqrstuvwxyz\"; i=$((i+1)); done"}),
            &cancel(),
            MAX_OUTPUT_BYTES,
        )
        .await;
        assert!(!outcome.is_error);
        assert!(
            outcome.result.chars().count() <= MAX_RESULT,
            "len {}",
            outcome.result.chars().count()
        );
        assert!(outcome.result.contains("output truncated"));
        assert!(outcome.result.contains("line-0-"));
        assert!(outcome.result.contains("line-4999-"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn output_limit_stops_flood_and_reports_error() {
        let dir = tempfile::tempdir().unwrap();
        let outcome = run_shell(
            dir.path(),
            None,
            &json!({"command": "yes 1234567890 | head -c 200000"}),
            &cancel(),
            1000,
        )
        .await;
        assert!(outcome.is_error);
        assert!(outcome.result.contains("output limit reached"));
        assert!(outcome.result.chars().count() <= MAX_RESULT);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn child_env_hides_provider_key() {
        let dir = tempfile::tempdir().unwrap();
        // Set a recognisable provider key in the parent env; the child must not inherit it.
        unsafe {
            std::env::set_var("OPENAI_API_KEY", "sk-shell-secret-value-123456");
        }
        let outcome = run_shell(
            dir.path(),
            Some("sk-shell-secret-value-123456"),
            &json!({"command": "env"}),
            &cancel(),
            MAX_OUTPUT_BYTES,
        )
        .await;
        unsafe {
            std::env::remove_var("OPENAI_API_KEY");
        }
        assert!(!outcome.is_error);
        assert!(!outcome.result.contains("sk-shell-secret-value-123456"));
        assert!(!outcome.result.contains("OPENAI_API_KEY="));
    }
    #[cfg(windows)]
    #[test]
    fn windows_shell_dialect_is_explicit_powershell() {
        let argv = shell_argv("Write-Output hi");
        assert_eq!(
            argv,
            vec![
                "powershell.exe".to_string(),
                "-NoProfile".to_string(),
                "-NonInteractive".to_string(),
                "-Command".to_string(),
                "Write-Output hi".to_string(),
            ]
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn runs_command_with_powershell_on_windows() {
        let dir = tempfile::tempdir().unwrap();
        let outcome = run_shell(
            dir.path(),
            None,
            &json!({"command": "[IO.File]::WriteAllText('hi.txt','hi'); exit 4"}),
            &cancel(),
            MAX_OUTPUT_BYTES,
        )
        .await;
        assert!(!outcome.is_error, "{}", outcome.result);
        assert!(
            outcome.result.contains("exit code: 4"),
            "{}",
            outcome.result
        );
        assert_eq!(
            std::fs::read_to_string(dir.path().join("hi.txt")).unwrap(),
            "hi"
        );
    }
}
