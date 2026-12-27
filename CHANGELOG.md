# Changelog

All notable changes to `mte` are documented here. The project follows a
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) style and uses
[Semantic Versioning](https://semver.org/).

## [0.1.0] - 2026-12-27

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
- **Agent capabilities**: structured tasks (`/tasks`), fail-closed read-only
  `/plan` mode, dual-scope skills with slash invocation, local Bun plugins,
  zero-dependency stdio/Streamable HTTP MCP client, SHA-256 project trust gate,
  and sequential `research`/`worker` subagents.
- **Interfaces**: simple categorized terminal UI with pinned prompt bar,
  Markdown streaming, history, paste handling, slash-command completion, and
  headless single-turn print mode (`mte -p` / `--print`, `--json`, `--yes`,
  `--plan`, `--model`, `--max-turns`, `--no-session`).
- **CLI release helpers**: `mte --version` and `mte -v` print the version from
  `package.json`; `mte --help` and `mte -h` show the version and both aliases.

### Changed

- Hardened filesystem, symlink, protected-path, git, session, and live-artifact
  boundaries; tightened shell deletion-guard parsing, child-process environment
  isolation, MCP/plugin/skill trust gates, redirect and SSRF protections, and
  secret redaction in CLI, print, provider, and error output.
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
