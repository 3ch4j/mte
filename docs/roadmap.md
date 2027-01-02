# Rust roadmap

This roadmap tracks the shipped Rust binary separately from library code. A feature is complete here only when its normal entry point works and is testable. Follow the [feature and review workflow](review-workflow.md) for new work.

## Shipped in v0.2.0

- [x] Root Cargo workspace (`xlr-core`, `xlr-providers`, `xlr-runtime`, `xlr-cli`) with a single `xlr` executable.
- [x] `--config` and read-only provider profiles; native streaming Chat Completions, Responses, Anthropic, and Gemini adapters; bounded retries and credential redaction.
- [x] Seven built-in tools, guarded file access, supervised subprocesses, `/plan`, approvals, and zero tool execution on cut-off replies.
- [x] Interactive inline TUI and piped line mode; plain and NDJSON print mode; incremental Markdown and live shell output in the TUI.
- [x] Global/project instructions, read-only memory indexes, and file-based skill discovery in the prompt.
- [x] Locked Cargo checks, release builds and binary smoke tests on Linux, macOS, and Windows.

## Rust libraries available, CLI integration pending

- [x] Strict privacy policy loader and disclosure/persistence policy engine.
- [x] Append-only JSONL session store, read-only v1 compatibility, and explicit library import to v2.
- [x] Lazy stdio MCP client with project trust and filtered subprocess environment.
- [x] Enforce privacy policy on the actual CLI read, persistence, and provider-disclosure paths. Verify denial and invalid-config paths end to end.
- [x] Wire session saving and resume into the CLI, enforcing privacy and keeping v1 files read-only.
- [x] Expose explicit MCP activation in the CLI with trust, approval, cancellation, and cleanup tested end to end. No subprocesses should start before activation.

## Follow-ups to scope separately

- [ ] Provide model/profile navigation and model metadata, with explicit override precedence.
- [ ] Bound long conversations and define compaction/recovery behavior, with offline regression fixtures.

See the [Rust architecture](architecture.md) for current boundaries and the [archive](archive/README.md) for earlier plans. Items from earlier releases are not commitments to reintroduce them.
