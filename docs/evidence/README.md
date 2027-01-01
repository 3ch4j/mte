# Review evidence

Publish Pass evidence for the **exact PR head**, as required by the [review workflow](../review-workflow.md#merge-gate). A new push invalidates older evidence. Use an immutable artifact linked from the PR, or a file keyed by PR and tested SHA.

Include:

- **Process audit:** signed-off plan, scope check, isolated review worktree and SHA, no unauthorized changes to coordinator tests, passing holdouts, and no unresolved blockers.
- **Automated checks:** what L1–L4 and the holdouts verify; full logs from three consecutive `cargo test --locked --workspace` runs, holdouts, Cargo metadata, rustfmt, Clippy, and exact-head CI. Inspect logs for skips, warnings, stderr errors, and flakes. Include test/CI screenshots, pass/fail counts and timings, and the mutation table identifying the test that caught each non-equivalent mutant.
- **Hands-on product verification:** attach the terminal transcript, screenshot, or recording. Record the OS, release build and launch commands, user inputs, expected and observed results, and pass/fail for each scenario. Test the actual release binary through the affected CLI/TUI flow using a disposable project and local fake provider. Redact secrets.

The [v1 evidence index](https://github.com/bachlongvi/xlr/blob/01ab26dadf98aa7c82cca9310161edc382f0b703/docs/evidence/README.md) and [PR #107 Windows baseline](https://github.com/bachlongvi/xlr/blob/01ab26dadf98aa7c82cca9310161edc382f0b703/docs/evidence/pr-107-windows-mcp-baseline.md) are historical records, not evidence of current Rust behavior.
