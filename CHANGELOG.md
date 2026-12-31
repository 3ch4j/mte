# Changelog

All notable changes to `xlr` (formerly `mte`) are documented here. The project
follows a [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) style and
uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

Planned as `0.2.0` once the rebrand and migration guide are finalized. No git
tag or npm publication is made for this entry.

### Changed

- **Breaking rename**: `mte` → `xlr`, home data `~/.mte` → `~/.xlr`,
  project-local configuration `<cwd>/.mte` → `<cwd>/.xlr`, and shell
  environment variables `MTE_*` → `XLR_*`. Existing `~/.mte` data is not read
  automatically.
- **Small cleanup (C1–C3)**: removed unused imports and dead bookkeeping in
  `src/commands.ts`, `src/mcp.ts`, `src/provider.ts`, and `src/tools/web.ts`;
  `src/term.ts` formatting debt is deferred. No behavior or protocol changes.
- **Documentation archival**: archived six unreferenced planning and incident
  documents under `docs/archive/` with an index README; historical records are
  retained for context only.

### Added

- **One-time `mte` → `xlr` migration script** (`scripts/migrate-mte-to-xlr.ts`):
  read-only `--dry-run` by default with a separate `--apply`; default allowlist
  of `sessions/`, `memory/`, and `privacy.json`; independent opt-ins
  `--include-providers` (`providers.json`, secrets) and `--include-agents-md`
  (`AGENTS.md`, instructions); hard exclusions requiring manual review
  (`trusted.json`, `mcp.json`, `mcp-state.json`, `tools/`, `skills/`); private
  `0700`/`0600` backup of selected items only; SHA-256 verification; symlink
  rejection; and refusal to overwrite an existing `~/.xlr`. Source `~/.mte`
  stays intact.
- **Offline deterministic baseline harness** (`scripts/bench-baseline.ts`):
  loopback fake SSE fixtures with temporary `HOME`/`USERPROFILE`, explicit
  config, and `--no-env-file`; default 30 runs with cold/warm startup and
  streaming timing boundaries, provider-wait vs UI-lag separation, structured
  byte breakdown, cancellation checks, and unknown usage reported as unknown.
  Established the 30-run offline parity baseline comparing `47cac43` with
  `4fd0f86` (harness head `b725056`).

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
