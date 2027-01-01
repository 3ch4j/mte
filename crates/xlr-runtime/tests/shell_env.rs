//! Regression: shell child environment must strip BASH_FUNC_* exported functions and shell option
//! hooks so a parent bash cannot hijack `shell` (`echo hi` must print only `hi`).

#![cfg(unix)]

use serde_json::json;
use tokio_util::sync::CancellationToken;
use xlr_runtime::tools::shell::{MAX_OUTPUT_BYTES, run_shell};

#[tokio::test]
async fn shell_ignores_exported_bash_function_and_shellopts() {
    // SAFETY: this integration-test binary contains a single test, so no other test reads/writes the
    // process environment concurrently.
    unsafe {
        std::env::set_var("BASH_FUNC_echo%%", "() { /bin/echo PWNED; }");
        std::env::set_var("SHELLOPTS", "xtrace");
        std::env::set_var("BASHOPTS", "expand_aliases");
        std::env::set_var("BASH_ENV", "/nonexistent/xlr-bash-env");
    }
    let dir = tempfile::tempdir().unwrap();
    let outcome = run_shell(
        dir.path(),
        None,
        &json!({"command": "echo hi"}),
        &CancellationToken::new(),
        MAX_OUTPUT_BYTES,
    )
    .await;
    // SAFETY: single-test binary; restore the process environment before asserting.
    unsafe {
        std::env::remove_var("BASH_FUNC_echo%%");
        std::env::remove_var("SHELLOPTS");
        std::env::remove_var("BASHOPTS");
        std::env::remove_var("BASH_ENV");
    }
    assert!(!outcome.is_error, "{}", outcome.result);
    assert_eq!(outcome.result.trim(), "hi", "{:?}", outcome.result);
    assert!(!outcome.result.contains("PWNED"), "{:?}", outcome.result);
    assert!(!outcome.result.contains("+ echo"), "{:?}", outcome.result);
}
