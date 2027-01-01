# XLR repository guide

## Run and verify

- Rust `1.85+` (edition 2024), workspace rooted at `Cargo.toml` with committed `Cargo.lock`.
- Standard verification suite:
  ```sh
  cargo metadata --locked --format-version 1 > /dev/null
  cargo fmt --check
  cargo clippy --locked --workspace --all-targets -- -D warnings
  cargo test --locked --workspace
  cargo build --locked --release
  ```
- Run from source with `cargo run -- --version` or build the release binary at `target/release/xlr`.
- Integration tests use local loopback fake HTTP/SSE servers, temporary `HOME`/`USERPROFILE`, and real PTY/process harnesses — never make live paid API calls in tests.

## Workspace boundaries

- `crates/xlr-core`: UI- and OS-independent domain types, turn loop (`Agent`), `/plan` + approval gates, prompt builder, clipping. Every tool call receives exactly one ordered result (including on abort, parse failure, denial, or `length`/`content_filter` truncation, which executes zero calls).
- `crates/xlr-providers`: native streaming adapters (`chat-completions`, `responses`, `anthropic`, `gemini`) and `UnifiedProvider`. Protocol selection is strictly per profile, never inferred from model names. No provider SDKs. Retries only `{408, 429, 502, 503, 504, 529}` (never HTTP 500 or connect timeouts); redact secrets before clipping.
- `crates/xlr-runtime`: canonical path guards, native process supervision (POSIX process groups / Windows Kill-On-Close Job Objects), 7 built-in tools (`read`, `edit`, `write`, `shell`, `search`, `glob`, `web`), memory & skills indexers, fail-closed `privacy.rs`, append-only JSONL `session.rs`, and lazy stdio-only `mcp.rs`. Never read target `<cwd>/.env`.
- `crates/xlr-cli`: `xlr` binary wiring CLI flags, `-p`/`--json` print mode, incremental streaming Markdown (`md.rs`), and inline non-alt-screen TUI (`tui.rs`).

## Feature and review workflow

- Read [the review workflow](docs/review-workflow.md) before planning a feature, reviewing a PR, or preparing a merge. Review the exact PR head in a separate worktree and give a reproduction, file/line, and root cause for each blocker.
- Never commit hardcoded `sk-...` literals in tests (Gitleaks scans full PR commit history).
- Keep all `#[cfg(unix)]` / `#[cfg(windows)]` / `#[cfg(target_vendor = "apple")]` boundaries clean for 3-OS CI (`ubuntu-latest`, `macos-15-intel`, `windows-latest`).

## Response style

- Keep LLM outputs concise, succinct, and directly to the point. Avoid filler, repetition, and unnecessary preamble.
