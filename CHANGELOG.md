# Changelog

All notable changes to `xlr` (formerly `mte`) are documented here. The project
follows a [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) style and
uses [Semantic Versioning](https://semver.org/).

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

First packaged CLI release. `mte` remains a private, source-run package; there is
no npm publication in this release.

### Added

- **Core harness**: OpenAI-compatible streaming `/v1/chat/completions` provider,
  agent loop with steering, follow-up, approval, and abort; built-in `read`,
  `write`, `edit`, `shell`, `search`, `web`, `glob`, `memory`, `task`, `skill`,
  and `subagent` tools.
- **System prompt and memory**: static `system.md` guidance, dynamic environment
  context, `AGENTS.md` loading, and sharded project/global memory with search,
  recall, and compaction-time durable memory updates.
- **Sessions and context**: append-only JSONL sessions, `/resume`, `/tree`,
  `/clear`, `/undo`, `/export`, `/diff`, live editable `<session>.live/transcript.json`,
  live context meter, automatic and manual compaction, model context-window
  detection, split-turn compaction, soft caps, reactive context-overflow and
  reasoning-rejection recovery, and tool-output spillover.
- **Multi-provider support**: named provider profiles (`mte providers …` and
  `/providers`), per-profile protocol selection, custom auth headers, router
  extras (`EXTRA_HEADERS`, `EXTRA_BODY`, `extraBody`), reasoning effort and
  replay controls, and native Anthropic `/v1/messages`, OpenAI `/responses`
  (stateless), and Gemini `:streamGenerateContent` adapters.
- **Flexible provider discovery and live catalog**: custom provider wizard with
  destination preview, URL validation and redirect-refusing strict model
  discovery; model metadata (context window, output ceiling, effort/thinking
  capabilities) with exact-ID capability lookup; opted-in live catalog refresh
  (`autoDiscover`) with connection generations, coalescing, stale snapshots,
  backoff/Retry-After handling, and manual refresh sync.
- **Step 6 agent capabilities**: structured tasks (`/tasks`), fail-closed
  read-only `/plan` mode, dual-scope skills with slash invocation, local Bun
  plugins, zero-dependency stdio/Streamable HTTP MCP client, SHA-256 project
  trust gate, and sequential `research`/`worker` subagents.
- **Interfaces**: simple categorized terminal UI with pinned prompt bar,
  Markdown streaming, history, paste handling, slash-command completion, and
  headless single-turn print mode (`mte -p` / `--print`, `--json`, `--yes`,
  `--plan`, `--model`, `--max-turns`, `--no-session`).
- **Shared credential redaction**: split-invariant provider credential redaction
  shared by the provider/adapters, CLI diagnostics, and print mode (plain and
  NDJSON), including an incremental ANSI decoder for streaming output.
- **CLI release helpers**: `mte --version` and `mte -v` print the version from
  `package.json`; `mte --help` and `mte -h` show the version and both aliases.

### Changed

- **Security boundaries**: hardened filesystem, symlink, protected-path, git,
  session, and live-artifact boundaries; tightened shell deletion-guard parsing,
  child-process environment isolation, MCP/plugin/skill trust gates, redirect
  and SSRF protections, and secret redaction in CLI, print, provider, and error
  output.
- Hardened protocol adapters and streaming: tool-call slot handling, reasoning
  replay keyed by signature, retry on unsupported reasoning fields, MCP framing,
  compaction tail matching, and Gemini/Responses reasoning validation.
- Updated shell execution to use real bash on POSIX and documented the Bun Shell
  subset elsewhere; fixed terminal word wrapping, resize reflow, and grapheme
  editing performance.
- Upgraded core tools (`edit.replace_all`, binary-safe `read`, `search`
  case/glob/context options, `.gitignore`-aware `glob`) and added CLI session
  continuation (`-c` / `--continue`, `-r` / `--resume <id>`) plus REPL commands
  (`/help`, `/status`, `/diff`, `/export`).
- **CI and release engineering**: added cross-platform L1–L4 test coverage
  enforcement on Linux, macOS, and Windows via `test/platform-manifest.json` and
  the exact-SHA coverage verifier; added Biome lint/format checks, repository
  policy checks, Gitleaks secret scanning and `bun audit`, CodeQL, an
  out-of-repo CLI smoke test, and local git/agent hooks (`bun run verify:fast`,
  `bun run smoke`).
- **Documentation**: synced `docs/architecture.md` with the current source tree
  and modules, and documented the merge-gate evidence index and publishing flow.

### Fixed

- Security hardening across filesystem, git, transcript, network, trust, MCP,
  and shell boundaries; protocol adapter and reasoning recovery fixes; provider
  tool-call streaming fixes; UI and shell compatibility fixes; and flaky-test
  synchronization on Windows CI.

### Installation

Requires [Bun](https://bun.com) and `git`. Install dependencies and run from the
repository:

```sh
bun install
bun start
```

Check the installed source version with:

```sh
mte --version
```
