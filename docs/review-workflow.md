# Feature and review workflow

## Plan and test ownership

- Start features on a branch off `main`. Before coding, the Coordinator signs off on `docs/plan-<feature>.md`: goal, scope, exact contract and errors, security and edge cases, affected files, and test plan. Check the current Rust source and consult the relevant section of [architecture.md](architecture.md). Changes to the architecture, roadmap, or [repository guide](../AGENTS.md) require owner sign-off before merge.
- The Coordinator hands the signed-off plan to the implementer, who works in a separate worktree and opens the PR. Escalate unresolved disagreements and high-risk decisions to the owner.
- The coordinator designs black-box tests from the plan independently of the implementation. Commit public tests under `L1 ` (contract), `L2 ` (format/framing), `L3 ` (errors/recovery), and `L4 ` (real-world edges); keep holdouts outside the implementation branch. Changes to coordinator-owned tests require agreement. Report holdout failures by contract and symptom without sharing the holdout code until resolved.

## Review

- Verify the exact PR head in a separate worktree. Review the diff and affected regression surface. For every blocker, record a concrete reproduction or trace, file/line, and root cause. Contract violations, security or data loss, state/protocol bugs, crashes, races, flakes, misleading failures, and failing checks block merge. Cosmetic nits do not.
- Fix each blocker at its root, add a regression test, and verify the new head in a clean review worktree. In follow-up rounds, review the new diff and affected regressions; do not re-report resolved findings. Escalate remaining blockers to the owner after three review rounds.

## Hands-on product verification

- In the isolated review worktree, build the exact PR head with `cargo build --locked --workspace --release`. Launch that `target/release/xlr` binary (`xlr.exe` on Windows) in an interactive terminal or PTY and drive it yourself with real input. Use a disposable project and configuration, and a local fake provider when a model response is needed.
- Complete a representative user flow: start XLR, submit a prompt, observe the streamed response, and exit cleanly. Then exercise the user-facing behavior affected by the PR through its normal CLI/TUI entry point, including a relevant failure, denial, or cancellation path when applicable. For changes with no user-facing behavior, record that scope and still run the representative flow. CI, automated tests, and `--help`/`--version` alone do not count as hands-on verification.
- Attach a terminal transcript, screenshot, or recording to the Pass evidence. Record the head SHA, OS, build and launch commands, user inputs, expected and observed results, and pass/fail for each scenario. Redact secrets. Missing, blocked, or failed hands-on verification blocks merge; a new push requires fresh evidence.

## Merge gate

The Coordinator may squash-merge a feature PR once all gates pass on the exact current PR head. A new push invalidates prior evidence. Do not merge if any gate is missing, pending, stale, or failing:

- Signed-off plan, in-scope diff, no unresolved blockers, and isolated review.
- [Hands-on product verification](#hands-on-product-verification) passed and its evidence is attached for this exact head.
- Three consecutive clean `cargo test --locked --workspace` runs, passing independent holdouts, and no unauthorized changes to coordinator tests.
- Mutation checks catch every non-equivalent mutant. Add a test and rerun if one survives.
- Rust quality checks pass: `cargo metadata --locked --format-version 1`, `cargo fmt --check`, and `cargo clippy --locked --workspace --all-targets -- -D warnings` (compiles and lints all workspace targets). The [CI gate](../.github/workflows/ci.yml) must be green, including the explicit Rust `1.96.0` locked workspace check, secret scan, workspace tests, release builds, and binary smoke checks on Linux, macOS, and Windows where configured.
- Inspect the full logs for all three test runs, holdouts, Rust quality checks, and CI for unresolved skips, warnings, stderr errors, and flakes.
- Publish [Pass evidence](evidence/README.md) for that head: process audit, what each test level and holdout checks, logs and inspection notes, test/CI screenshots, counts and durations by level, and a mutation table naming the test that caught each mutant.
