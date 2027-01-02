# Changelog

All notable changes to `xlr` are documented here. The project follows a
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) style and uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

- Document the current Rust CLI, its configuration, runtime boundaries, and roadmap. Earlier plans and reports remain available in the [archive index](docs/archive/README.md).
- Track Cargo dependencies in Dependabot. Replace obsolete setup and model-picker hints with supported configuration and `--model` guidance.
- Raise the workspace minimum Rust version to `1.96.0` (`rust-version = "1.96"`), fix current Clippy lints, and add an explicit Rust `1.96.0` locked workspace check to CI.
- Document the project's Pi, FreeHand, and `fx` references as historical design notes and the current Rust Pi-style conventions.

## [0.2.0] - 2027-01-02

Complete v2 runtime cutover to a single-binary **100% Rust** workspace (`xlr`).

### Changed

- **100% Rust v2 runtime**: promoted the 4-crate Rust workspace (`xlr-core`,
  `xlr-providers`, `xlr-runtime`, `xlr-cli`) to repository root as binary `xlr`
  and removed the legacy TypeScript/Bun runtime, test suite, and scripts.
- **Lean 7-tool core**: `read`, `edit` (with atomic `edits[]` multi-edit),
  `write`, `shell` (native POSIX process-group / Windows Job Object
  supervision), `search` (`ignore`/`grep-regex`/`grep-searcher`), `glob`, and
  `web` (SSRF + DNS pinning + per-hop redirect guard + charset decoding).
  Reduced initial static prompt + tool schema payload by ~51% (`5,834 B`).
- **Breaking rename**: `mte` → `xlr`, home data `~/.mte` → `~/.xlr`,
  project-local configuration `<cwd>/.mte` → `<cwd>/.xlr`, and shell
  environment variables `MTE_*` → `XLR_*`. Existing `~/.mte` data is not read
  automatically.
- **Truncation safety**: cut-off assistant replies (`finish_reason` `length` or
  `content_filter`) execute zero tool calls and settle each call 1:1 with an
  explicit error result.

### Added

- **All 4 native streaming protocols**: OpenAI Chat Completions, OpenAI
  Responses (stateless + opt-in `prompt_cache_key`), Anthropic Messages (3 cache
  breakpoints + signed thinking replay), and Google Gemini native
  (`thoughtSignature` round-trip) dispatched strictly by profile protocol via
  `UnifiedProvider`.
- **Incremental streaming Markdown & inline TUI**: non-alt-screen REPL with
  grapheme-cluster editing, `Event::Resize`, live sanitized shell tail preview,
  policy-enforced `/plan` read-only mode, inline `[y/n/a]` approval prompts, and
  guaranteed terminal restoration on exit, `SIGTERM`/`SIGHUP`/`SIGINT`, or PTY
  hangup.
- **Runtime security & persistence modules**: fail-closed `privacy.json` v1
  engine (`xlr-runtime::privacy`), append-only JSONL session store
  (`xlr-runtime::session`, read-compatible with v1, isolated `sessions-v2/`
  writes), and lazy stdio-only MCP client (`xlr-runtime::mcp`, 0 tokens / 0
  processes until activated, SHA-256 project trust).
- **Pure Rust 3-OS CI & hooks**: `rustfmt`, `clippy -D warnings`, locked
  `Cargo.lock`, Gitleaks, and full workspace tests + release smoke checks on
  Linux, macOS 15 Intel, and Windows MSVC.

## [0.1.0] - 2026-12-30

First CLI release, under the name `mte`. The [complete release notes and historical installation instructions](https://github.com/bachlongvi/xlr/blob/01ab26dadf98aa7c82cca9310161edc382f0b703/CHANGELOG.md#010---2026-12-30) apply to v0.1.0 only. For the current CLI, follow the [README](README.md#build--install).
