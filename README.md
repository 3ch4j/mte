# xlr

A fast, lean terminal coding agent written in **100% Rust** — shipping as a single native binary (`~6.7 MiB`, `<1 ms` cold startup) with zero runtime dependencies.

`xlr` speaks all four major streaming provider protocols natively (no provider SDKs):

- OpenAI-compatible `/v1/chat/completions`
- OpenAI `/v1/responses` (stateless, encrypted reasoning replay, opt-in `prompt_cache_key`)
- Anthropic `/v1/messages` (prompt-cache breakpoints, signed thinking replay)
- Google Gemini `:streamGenerateContent?alt=sse` (`thinkingConfig`, `thoughtSignature` round-trip)

## Highlights

- **Lean 7-tool core**: `read`, `edit` (atomic single + Pi-style `edits[]` multi-edit preserving BOM/CRLF), `write`, `shell` (native POSIX process-group / Windows Kill-On-Close Job Object supervision, secret-free child env), `search` (`ignore` + `grep-regex` + `grep-searcher`, works inside and outside Git), `glob`, and `web` (SSRF + DNS pinning + per-hop redirect guard + charset decoding).
- **Minimal prompt footprint**: static instructions + 7-tool schemas total **`~5.8 KB`** (~51% smaller than v1). Memory (`~/.xlr/memory/`) and skills (`~/.xlr/skills/`, `<cwd>/.xlr/skills/`) live at the harness/file layer rather than burning meta-tool schema tokens.
- **Inline terminal UI (no alternate screen)**: native terminal scrollback and copy/paste keep working; incremental streaming Markdown renders prose immediately without waiting for `\n`, strips untrusted ANSI/control sequences before emitting trusted SGR, handles `Event::Resize` and grapheme-cluster editing (`unicode-segmentation`), shows live sanitized shell tail output, and restores terminal state on exit, `Ctrl+C`, `SIGTERM`/`SIGHUP`, or PTY hangup.
- **Safety, privacy & lazy stdio MCP**:
  - Policy-enforced `/plan` read-only mode checked before approval (`--plan` overrides `--yes`).
  - Interactive `[y/n/a]` approval on mutating tools (`edit`, `write`, `shell`); fail-closed denial in non-interactive `-p` mode without `--yes`.
  - Truncated replies (`finish_reason` `length` / `content_filter`) execute **zero** tool calls.
  - Fail-closed `privacy.json` v1 engine (`xlr-runtime::privacy`), append-only JSONL sessions (`xlr-runtime::session`, read-compatible with v1, isolated `sessions-v2/` writes), and lazy stdio-only MCP (`xlr-runtime::mcp`, 0 tokens / 0 child processes until activated, SHA-256 project trust).

## Build & Install

Requires Rust `1.85+` (edition 2024).

```sh
cargo build --locked --release
```

Install `xlr` onto your `PATH`:

```sh
mkdir -p ~/.local/bin
ln -sfn "$(pwd)/target/release/xlr" ~/.local/bin/xlr
```

Verify without contacting any provider:

```sh
xlr --version
xlr --help
```

## Usage

```sh
# Interactive inline REPL (TTY) or clean line mode (piped stdin)
xlr

# One-shot print mode
xlr -p "summarize this repository"
xlr -p --json "list the crates in this workspace"
xlr -p --yes "run cargo test"
xlr -p --plan "propose a refactor plan"
xlr --config /path/to/provider.env -p --model <model> "hello"
```

Interactive slash commands: `/help`, `/status`, `/clear`, `/plan [on|off]`, `/exit` (`/quit`).

Configuration precedence:
1. `--config <file>` explicit env file (bypasses `~/.xlr/providers.json`).
2. Active profile in `~/.xlr/providers.json` (v1 schema; protocol is selected per profile, never inferred from model names).
3. Installation `.env` fallback (never reads the target project's `<cwd>/.env`).

See [`.env.example`](.env.example) for environment variables and [`CHANGELOG.md`](CHANGELOG.md) for release history.

## Workspace layout

```text
crates/
  xlr-core       Domain types, agent turn loop, policy gates, prompt builder, clipping
  xlr-providers  Streaming HTTP/SSE transport, retries, redaction, 4 native adapters, UnifiedProvider
  xlr-runtime    Path guards, native process supervision, 7 tools, memory/skills, privacy, sessions, lazy stdio MCP
  xlr-cli        `xlr` binary: CLI flags, -p/--json print mode, incremental Markdown, inline TUI
```

## Development

```sh
cargo fmt --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
```

Install local Git hooks:

```sh
git config core.hooksPath .githooks
```

## License

[MIT](LICENSE)
