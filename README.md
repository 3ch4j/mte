# xlr

A lean terminal coding agent written in Rust, distributed as a single native executable.

`xlr` speaks all four major streaming provider protocols natively (no provider SDKs):

- OpenAI-compatible `/v1/chat/completions`
- OpenAI `/v1/responses` (stateless, encrypted reasoning replay)
- Anthropic `/v1/messages` (prompt-cache breakpoints, signed thinking replay)
- Google Gemini `:streamGenerateContent?alt=sse` (`thinkingConfig`, `thoughtSignature` round-trip)

## Highlights

- **Seven built-in tools**: `read`, `edit` (atomic multi-edit), `write`, `shell` (supervised process trees and filtered child environment), `search`, `glob`, and `web` (public HTTP(S) fetch, with DNS pinning and redirect checks).
- **File-based context**: global and project `AGENTS.md`, a memory index, and skill discovery without additional tool schemas.
- **Inline terminal UI**: native scrollback, incremental Markdown, live shell output, and terminal cleanup. Print mode supports plain text and newline-delimited JSON.
- **Execution controls**: `/plan` blocks mutating calls even with `--yes`; TTY approvals or `--yes` are required to run them. Replies cut off by `length` or `content_filter` run no tools. These controls are [not a sandbox](docs/threat-model-safeguards.md).

## Build & Install

Build from the workspace root with Rust `1.96.0` or newer (current stable is recommended; this is the minimum enforced by the workspace `rust-version` and locked dependencies):

```sh
cargo build --locked --release
```

The executable is `target/release/xlr` (`target/release/xlr.exe` on Windows). Run it directly or put it on your `PATH`. On Linux/macOS, for example:

```sh
mkdir -p ~/.local/bin
ln -sfn "$(pwd)/target/release/xlr" ~/.local/bin/xlr
```

`xlr --version` and `xlr --help` do not require provider configuration.

## Usage

Copy [`.env.example`](.env.example) to a private config file outside the project you are working on. Set `OPENAI_BASE_URL`, `MODEL`, and `OPENAI_API_KEY` if the endpoint needs one. Set `API_PROTOCOL` for an endpoint other than Chat Completions.

```sh
# Interactive inline REPL (TTY) or line mode (piped stdin)
xlr --config "$HOME/.config/xlr/provider.env"

# One-shot print mode with a model override
xlr --config "$HOME/.config/xlr/provider.env" -p --model "my-provider-model" "summarize this repository"
xlr --config "$HOME/.config/xlr/provider.env" -p --json --plan "propose a refactor plan"
```

Interactive slash commands: `/help`, `/status`, `/sessions`, `/resume <id>`, `/clear`, `/plan [on|off]`, `/privacy`, `/mcp`, `/exit` (`/quit`). Use `--help` for all flags. **`/clear` resets plan mode and remembered approvals.** Run `/plan on` again if you want to stay read-only.

Configuration precedence:
1. `--config <file>` bypasses the provider profile store.
2. The active profile in [`~/.xlr/providers.json`](docs/architecture.md#provider-profile-example) (schema v1, read-only). An installation `.env`, if present, supplies settings such as retries and reasoning display, not the profile's endpoint or request extras.
3. Installation `.env` next to the executable or in its parent directory. Automatic discovery never loads the target project's `.env`.

**Current CLI limits:** conversation state is in memory. Privacy policies, persistent sessions, and explicit stdio MCP activation are active in the binary; there is no setup wizard, model picker, or context compaction.

## Workspace layout

```text
crates/
  xlr-core       Domain types, agent turn loop, policy gates, prompt builder, clipping
  xlr-providers  Streaming HTTP/SSE transport, retries, redaction, 4 native adapters, UnifiedProvider
  xlr-runtime    Path guards, native process supervision, 7 tools, memory/skills, privacy, sessions, lazy stdio MCP
  xlr-cli        `xlr` binary: CLI flags, -p/--json print mode, incremental Markdown, inline TUI
```

## References and design history

The planning documents for the earlier TypeScript runtime named [Pi](https://github.com/earendil-works/pi) and [FreeHand](https://github.com/microsoft/FreeHand) as research references, and the v1 prompt rework was described as FreeHand-inspired. Its README described the inline-scrollback terminal interface as based on Vercel's [`fx`](https://fx.sh) coding agent harness. These are historical design notes, not claims of code reuse or a direct port.

In the current Rust workspace, two Pi-style conventions remain: file-based skill discovery (`SKILL.md` directories and `<name>.md` files) in [`skills.rs`](crates/xlr-runtime/src/skills.rs) and the optional `edits[]` multi-edit form in [`edit.rs`](crates/xlr-runtime/src/tools/edit.rs). The current prompt builder is [`prompt.rs`](crates/xlr-core/src/prompt.rs), and the inline terminal UI is implemented natively in [`tui.rs`](crates/xlr-cli/src/tui.rs). Earlier plans and reports are preserved in the pre-cutover docs snapshot linked from the [archive index](docs/archive/README.md).

## Development

```sh
cargo metadata --locked --format-version 1 > /dev/null
cargo fmt --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo build --locked --release
```

Install local Git hooks:

```sh
git config core.hooksPath .githooks
```

See the [architecture](docs/architecture.md), [Rust roadmap](docs/roadmap.md), and [review workflow](docs/review-workflow.md). [Release notes](CHANGELOG.md) and [archived designs](docs/archive/README.md) are separate from current instructions.

## License

[MIT](LICENSE)
