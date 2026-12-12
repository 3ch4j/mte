# mte

A lightweight terminal coding agent for **Mechatronics, Robotics, and AI**. Built with TypeScript on [Bun](https://bun.com) with zero external runtime dependencies beyond Bun and `git`, `mte` works with any OpenAI-compatible `/v1/chat/completions` endpoint (OpenRouter, LiteLLM, Ollama, 9router, OmniRoute, and custom gateways).

## Highlights

- **8 built-in tools**: `read`, `edit`, `write`, `shell` (Bun Shell bash syntax, cross-platform), `search` (`git grep`), `glob`, `web` (URL fetch + optional Tavily search), and `memory`.
- **Safety by default**: working-directory sandbox (with protected config/provider files), user approval on mutating tools (`edit`, `write`, `shell`), and a built-in file-deletion guard in `shell`.
- **Context resilience & live transcript**: auto-detected model context windows from `GET /models`, anti-context-rot soft cap, split-turn chunked compaction, reactive overflow/reasoning recovery, 30 KB tool-output spillover, ephemeral `[context: ... · turn N/M · elapsed Xs]` meter, and live editable `<session>.live/transcript.json`.
- **Memory & sessions**: startup `AGENTS.md` (`~/.mte/AGENTS.md` and `<cwd>/AGENTS.md`), dual-scope sharded memory (`project` + `_global`) with `search`/`recall`/CRUD, append-only JSONL sessions (`/resume`), and shadow-index git checkpoints (`/undo`).
- **Multi-provider & reasoning**: named provider profiles in `~/.mte/providers.json` with custom auth headers and live switching, plus reasoning format (`openai`, `deepseek`, `openrouter`) and effort controls.
- **Interactive terminal UI**: streaming Markdown, live mid-turn steering, `>>` follow-up queue, and a bottom-pinned status/context bar.

## Quick start

Requires [Bun](https://bun.com) and `git`.

```sh
bun install
bun start
```

On the first run, `mte` launches an interactive setup wizard and writes its own `.env` (next to `src/`, never reading the target project's `.env`). See [`.env.example`](.env.example) for all optional environment variables (`CONTEXT_WINDOW`, `TAVILY_API_KEY`, `REASONING_FORMAT`, `REASONING_EFFORT`, timeouts).

You can also manage named provider profiles from the CLI:

```sh
mte --setup                   # re-run the setup wizard
mte --config <file>           # use an alternate config file
mte providers list            # list saved provider profiles
mte providers add openrouter  # add from a built-in preset
mte providers use <name>      # switch active provider profile
```

### Router extras

When a router needs a header or a top-level body field mte does not know, add it without a code change:

```sh
# .env / --config mode: one line of JSON each
EXTRA_HEADERS='{"X-Org":"acme","api-key":"k-123"}'
EXTRA_BODY='{"top_p":0.9,"max_tokens":8192,"provider":{"order":["anthropic"],"allow_fallbacks":false}}'
```

`EXTRA_BODY` is a shallow merge into the request body across all four protocols (`chat-completions`, `responses`, `anthropic`,
`gemini`); a `null` value deletes a default (`stream_options: null`, `max_tokens: null`, `max_output_tokens: null`,
`generationConfig: null`), while `model`, `messages`, `tools` and `stream` (plus `system` on `anthropic`, `input`/`store`/
`instructions` on `responses`, and `contents`/`systemInstruction` on `gemini`) stay owned by mte. Use single quotes around the
JSON (an unquoted `#` starts a comment; write `\u0027` or use backticks for a `'` inside a value).

A named profile stores the same override with `mte providers edit <name> --extra-body '<json>'` (`""` or `{}` clears it), or
`mte providers add <preset-or-name> --url <url> --key <key> --extra-body '<json>'` for a new one (a preset supplies the URL, and
`--key` is required unless the preset is local). `mte providers show` lists only the key names. Profile mode ignores the `.env`
extras: `profile.headers`/`profile.extraBody` are the only router-specific settings it reads.

## In-session commands

| Command | Purpose |
|---|---|
| `/model [name]` | Pick or switch the active model |
| `/providers [subcommand]` | List, switch, add, edit, or remove provider profiles |
| `/thinking [level]` | Set reasoning effort (`default`\|`none`\|`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`) |
| `/context [limit\|auto\|cap <n>]` | Inspect or override the context window and soft compaction cap |
| `/compact [focus]` | Manually compact conversation history |
| `/remember <note>` / `/memory ...` | Save, list, read, search, recall, or delete durable memory notes |
| `/resume [id]` / `/undo` / `/clear` | Resume a past session, revert the last turn's file changes, or start fresh |
| `>> <message>` | Queue a follow-up prompt while a turn is running (plain text steers mid-turn) |
| `/exit` | Quit the session |

## Documentation

See [`docs/architecture.md`](docs/architecture.md) for the full design and module reference.

## License

MIT — Copyright (c) 2026 Bach Vi. See [`LICENSE`](LICENSE).
