# XLR repository guide

## North star

Build a minimal terminal coding agent: one native binary, reliable in real-world use, and easy to maintain. Give each file one clear responsibility. Prefer straightforward Rust and existing workspace utilities; add a dependency or abstraction only when it makes the project meaningfully simpler or more reliable.

## Run and verify

- Use a current stable Rust toolchain. The locked dependencies require Rust `1.96.0` or newer, and the workspace declares `rust-version = "1.96"`. The edition 2024 workspace and committed `Cargo.lock` live at the repository root.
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

- `crates/xlr-core`: UI- and OS-independent domain types, turn loop (`Agent`), `/plan` + approval gates, prompt builder, clipping. The loop never prints or renders; it emits `AgentEvent`s and requests approval through a callback. Every tool call receives exactly one ordered result (including on abort, parse failure, denial, or `length`/`content_filter` truncation, which executes zero calls).
- `crates/xlr-providers`: native streaming adapters (`chat-completions`, `responses`, `anthropic`, `gemini`) and `UnifiedProvider`. Select the protocol in the profile or with `API_PROTOCOL` in an env file, never from model names. No provider SDKs. Retry only HTTP `{408, 429, 502, 503, 504, 529}` and non-timeout send failures before streaming (never HTTP 500 or connect timeouts); redact secrets before clipping.
- `crates/xlr-runtime`: canonical path guards, native process supervision (POSIX process groups / Windows Kill-On-Close Job Objects), 7 built-in tools (`read`, `edit`, `write`, `shell`, `search`, `glob`, `web`), memory & skills indexers, fail-closed `privacy.rs`, append-only JSONL `session.rs`, and lazy stdio-only `mcp.rs`. Never read target `<cwd>/.env`.
- `crates/xlr-cli`: `xlr` binary wiring CLI flags, `-p`/`--json` print mode, incremental streaming Markdown (`md.rs`), and inline non-alt-screen TUI (`tui.rs`). Privacy, persistent sessions, and MCP are library modules, not active CLI features.

Keep provider-specific request shapes and opaque reasoning data within the relevant protocol. Provider extras must not override fields owned by the adapter. Specify context-budget defaults, metadata sources, and override precedence when a feature changes them.

## Roles and decision authority

- **Owner:** sets project direction and standing rules; resolves high-risk decisions and deadlocks. Changes to this guide, the architecture, or the roadmap require explicit owner approval before merge.
- **Coordinator:** chooses and prioritizes work within that mandate, resolves routine scope and design decisions, signs off on the written plan, delegates implementation, and owns independent testing and review. The Coordinator may squash-merge a feature PR without additional approval once every [merge gate](docs/review-workflow.md#merge-gate) passes on the exact PR head.
- **Implementer:** defaults to `omp` with the owner's configured modes. Implements the approved plan in its own branch and worktree, opens the PR, flags problems with the plan or tests, and fixes blockers.

## Feature and review workflow

- Read [the review workflow](docs/review-workflow.md) before planning a feature, reviewing a PR, or preparing a merge. Review the exact PR head in a separate worktree and give a reproduction, file/line, and root cause for each blocker.
- Before approving a merge, launch the release binary built from the exact PR head, interact with it through the terminal, and capture [hands-on product evidence](docs/review-workflow.md#hands-on-product-verification). Passing CI alone does not satisfy this gate.
- Keep [the architecture](docs/architecture.md) and [Rust roadmap](docs/roadmap.md) in sync with the code. Tick a roadmap item in the PR that makes it testable through its intended entry point. Use the [archive index](docs/archive/README.md) for historical designs only.
- Never commit hardcoded `sk-...` literals in tests (Gitleaks scans full PR commit history).
- Keep all `#[cfg(unix)]` / `#[cfg(windows)]` / `#[cfg(target_vendor = "apple")]` boundaries clean for 3-OS CI (`ubuntu-latest`, `macos-15-intel`, `windows-latest`).

## Response style

- Keep LLM outputs concise, succinct, and directly to the point. Avoid filler, repetition, and unnecessary preamble.
