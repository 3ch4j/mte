# xlr

A lightweight terminal coding agent built with TypeScript on Bun, designed for responsive streaming and efficient context use. `xlr` is a personal-first, general-purpose coding agent with zero external runtime dependencies beyond Bun and `git`. It supports four streaming protocols — OpenAI-compatible `/v1/chat/completions`, OpenAI `/v1/responses`, Anthropic `/v1/messages`, and Gemini `:streamGenerateContent` — across OpenRouter, LiteLLM, Ollama, 9router, OmniRoute, native APIs, and custom gateways.

## Highlights

- **11 built-in tools**: `read`, `edit`, `write`, `shell` (Bun Shell bash syntax, cross-platform), `search` (`git grep`), `glob`, `web` (URL fetch + optional Tavily search), `memory`, `task`, `skill`, and `subagent`.
- **Safety by default**: working-directory sandbox (with protected config/provider/trust/MCP/privacy files), user approval on mutating tools (`edit`, `write`, `shell`), `/plan` fail-closed read-only mode, SHA-256 project trust gate for local configs, plugins, MCP, and skills, and a built-in file-deletion guard in `shell`.
- **Context resilience & live transcript**: auto-detected model context windows from `GET /models`, anti-context-rot soft cap, split-turn chunked compaction, reactive overflow/reasoning recovery, 30 KB tool-output spillover, ephemeral `[context: ... · turn N/M · elapsed Xs]` meter, and live editable `<session>.live/transcript.json`.
- **Agent capabilities**: structured task tracking (`/tasks`) with `/plan` read-only mode, dual-scope skills (`~/.xlr/skills/`, `<cwd>/.xlr/skills/`) runnable as `/<skill-name>`, local Bun TS/JS plugins (`~/.xlr/tools/`, `<cwd>/.xlr/tools/`), built-in zero-dep MCP client (`stdio` + Streamable HTTP), and sequential `research`/`worker` subagents.
- **Memory & sessions**: startup `AGENTS.md` (`~/.xlr/AGENTS.md` and `<cwd>/AGENTS.md`), dual-scope sharded memory (`project` + `_global`) with `search`/`recall`/CRUD, append-only JSONL sessions (`/resume`), and shadow-index git checkpoints (`/undo`).
- **Multi-provider & reasoning**: named provider profiles in `~/.xlr/providers.json` with per-profile protocol, custom auth headers, `extraBody`, and live switching, plus reasoning format and effort controls.
- **Interactive terminal UI**: inline-scrollback terminal interface based on Vercel's [`fx`](https://fx.sh) coding agent harness, with streaming Markdown, live mid-turn steering, `>>` follow-up queue, and a bottom-pinned status/context bar.

## Safety, privacy, and device safeguards

- **Cross-tool safeguards**: capability and approval policy applies across built-in tools, `shell`, MCP, plugins, and subagents; approvals are scoped by session and operation, with a redacted session audit log. `/plan` blocks mutating actions fail-closed, and project-local configuration, plugins, MCP servers, and skills require SHA-256 project-trust confirmation.
- **Privacy separation**: `~/.xlr/privacy.json` (and a project `<cwd>/.xlr/privacy.json`, which may only tighten rules) define restricted paths and MCP servers. Local processing, persistence, and provider disclosure are separate default-deny grants managed with `/privacy`; restricted paths are aliased before entering history or provider requests, and only bounded, sanitized summaries can be disclosed to one exact destination fingerprint. Switching destination while a session holds restricted history requires a clean session instead of replaying restricted data.
- **Device and physical-effect limits**: serial/device opens, flashing, raw block writes, motion/bus writes, and other `physical_effect` actions are hard-denied pending separate safety review (no interactive `[y]`, `--yes`, or `autoApprove` override). `device_read` and `third_party_app` actions fail closed when required OS isolation is unavailable; today the host isolation probe reports only `env_only`, and static shell guards are defense-in-depth rather than an OS sandbox. See [`docs/threat-model-safeguards.md`](docs/threat-model-safeguards.md) for the full matrix and non-claims.

## Running as `xlr`

Requires [Bun](https://bun.com) and `git`.

From a checkout:

```sh
bun install
bun start
```

To run it as `xlr` from anywhere, symlink the executable entrypoint onto your `PATH`:

```sh
mkdir -p ~/.local/bin
ln -s /path/to/repo/src/index.ts ~/.local/bin/xlr
```

This creates the symlink `~/.local/bin/xlr -> /path/to/repo/src/index.ts`. `src/index.ts` is executable and keeps the `#!/usr/bin/env -S bun --no-env-file` shebang, so the symlink runs `xlr` without loading the target project's `.env`. Make sure `~/.local/bin` is on your `PATH`.

Check the version without loading configuration or contacting a provider:

```sh
xlr --version
xlr -v
xlr --help
```

On the first run, `xlr` launches an interactive setup wizard and writes its own `.env` (next to `src/`, never reading the target project's `.env`). See [`.env.example`](.env.example) for all optional environment variables (`CONTEXT_WINDOW`, `TAVILY_API_KEY`, `REASONING_FORMAT`, `REASONING_EFFORT`, timeouts). See [`CHANGELOG.md`](CHANGELOG.md) for release history.

User state (sessions, memory, provider profiles, trust store, MCP configuration/state, privacy policy) lives in `~/.xlr/`; project-local configuration lives in `<cwd>/.xlr/`.

You can also manage configuration and named provider profiles from the CLI:

```sh
xlr --setup                   # re-run the setup wizard
xlr --config <file>           # use an alternate config file
xlr -c                        # continue the most recent session for this project
xlr -r <id>                   # resume a saved session by id or unique prefix
xlr -p "summarize this repo"  # run one non-interactive turn and exit (--json, --yes, --plan, --model, --max-turns, --no-session)
xlr providers list            # list saved provider profiles
xlr providers add openrouter  # add from a built-in preset
xlr providers use <name>      # switch active provider profile
```

## Migrating from `mte` to `xlr`

`xlr` is a breaking rename of `mte`: the CLI name, `~/.mte` → `~/.xlr`, `<cwd>/.mte` → `<cwd>/.xlr`, and `MTE_*` environment variables → `XLR_*` all change, and `xlr` does not read `~/.mte` automatically.

Use the standalone one-time migration script:

```sh
bun --no-env-file scripts/migrate-mte-to-xlr.ts [options]
```

It defaults to a read-only `--dry-run` plan report and writes nothing; pass `--apply` separately to migrate. `--apply` and `--dry-run` conflict.

By default it migrates only the allowlist `sessions/`, `memory/`, and `privacy.json`. Two independent opt-in flags extend the selection:

| Option | Effect |
| --- | --- |
| `--include-providers` | Also migrate `providers.json` (contains provider secrets). |
| `--include-agents-md` | Also migrate `AGENTS.md` (user instructions). |

These items are hard-excluded and require manual review (never copied): `trusted.json`, `mcp.json`, `mcp-state.json`, `tools/`, and `skills/`. Any other top-level item outside the allowlist is also reported as excluded. Re-add project trust and MCP configuration deliberately after review.

Safety properties of `--apply`:

- `~/.mte` is only read and is left intact; nothing is written to it.
- Only the selected items are staged, backed up, and published; the default private backup is `~/.mte-backup-<timestamp>` (or `--backup-dir <path>`), with directories `0700` and files `0600` on POSIX.
- Symbolic links are rejected in the source, target, backup target/ancestors, and entries.
- `privacy.json` is validated before publish, copied files are verified by SHA-256 against the source, and the source is re-checked for changes during copy.
- An existing `~/.xlr` is refused without overwriting (including a target that appears during publish); `--apply` is one-time. `--home <dir>` and `--help` are also available.

```sh
# Inspect the plan (default dry-run; writes nothing)
bun --no-env-file scripts/migrate-mte-to-xlr.ts

# Choose one --apply command (migration is one-time; a second --apply refuses existing ~/.xlr):
# Default allowlist only (sessions/, memory/, privacy.json):
bun --no-env-file scripts/migrate-mte-to-xlr.ts --apply

# Or opt in to providers.json (secrets) and/or AGENTS.md (instructions) in that single run:
bun --no-env-file scripts/migrate-mte-to-xlr.ts --apply --include-providers --include-agents-md
```

The script only migrates `~/.mte`; project-local `<cwd>/.mte/` directories are not scanned and must be reviewed and moved manually. Shell environment variables (`MTE_*`) also need to be renamed to `XLR_*` manually. The dry-run report never prints provider secret values.

## Router extras

When a router needs a header or a top-level body field `xlr` does not know, add it without a code change:

```sh
# .env / --config mode: one line of JSON each
EXTRA_HEADERS='{"X-Org":"acme","api-key":"k-123"}'
EXTRA_BODY='{"top_p":0.9,"max_tokens":8192,"provider":{"order":["anthropic"],"allow_fallbacks":false}}'
```

`EXTRA_BODY` is a shallow merge into the request body across all four protocols (`chat-completions`, `responses`, `anthropic`,
`gemini`); a `null` value deletes a default (`stream_options: null`, `max_tokens: null`, `max_output_tokens: null`,
`generationConfig: null`), while `model`, `messages`, `tools` and `stream` (plus `system` on `anthropic`, `input`/`store`/
`instructions` on `responses`, and `contents`/`systemInstruction` on `gemini`) stay owned by `xlr`. Use single quotes around the
JSON (an unquoted `#` starts a comment; write `\u0027` or use backticks for a `'` inside a value).

A named profile stores the same override with `xlr providers edit <name> --extra-body '<json>'` (`""` or `{}` clears it), or
`xlr providers add <preset-or-name> --url <url> --key <key> --extra-body '<json>'` for a new one (a preset supplies the URL, and
`--key` is required unless the preset is local). `xlr providers show` lists only the key names. Profile mode ignores the `.env`
extras: `profile.headers`/`profile.extraBody` are the only router-specific settings it reads.

## Custom providers and live model discovery

From `/providers` or interactive `xlr providers add`, choose **Custom** to paste an API base URL and masked key:

- **URL policy**: accepts absolute `https://` URLs (including subpaths/query strings) or loopback `http://` (`localhost`, `127.0.0.1`, `[::1]`). Rejects userinfo, fragments, and remote HTTP (`invalid provider URL: use HTTPS or loopback HTTP`). Strips trailing slashes and at most one recognized endpoint suffix (`/chat/completions`, `/responses`, `/messages`, `/models`), preserving base paths and query strings without speculating `/v1`.
- **Preview & redirects**: shows the destination host and derived catalog path (without query) before sending credentials. Discovery refuses every redirect (including same-origin `303`) and cross-origin pagination URLs without forwarding credentials; legacy list and POST policies stay unchanged.
- **Model metadata**: shows searchable `Name (id)` (or `id`) plus details for context window, output ceiling, thinking support, advertised reasoning efforts, maximum effort, and reasoning token ceiling (`unknown` when omitted). Levels the active adapter cannot send exactly are shown as `not available with this protocol`. Manual ID entry is always available even if discovery fails or returns an incomplete list.
- **Live catalog (`autoDiscover: true`)**: before saving, the wizard shows `Auto-refresh model list about once a minute while active: On / Off` (defaulting `On` for discovery and `Off` for manual setup) so you can toggle it before confirmation. For the active opted-in interactive profile, `xlr` schedules the next normal refresh 60 seconds after completion (roughly 60 scheduled GETs/hour per open process), plus on session entry, activation, connection edits, and `/model` opens.

Example redacted profile fragment (`~/.xlr/providers.json`):

```json
{
  "model": "demo-a",
  "autoDiscover": true
}
```

- **Opt-out & legacy mode**: omit `autoDiscover` or set `"autoDiscover": false` (or pass `--no-auto-discover` to `xlr providers add`/`edit`) to stop background polling and return to legacy behavior. Noninteractive `xlr providers add`/`edit` commands remain offline.
- **Stale, retry, and auth states**: transient failures (network, timeout, 408/429/5xx, invalid catalog) keep the last complete snapshot marked `stale` and retry after 120s, 240s, then 300s (honoring longer `Retry-After` on 429, including for manual refreshes with `model discovery: retry later`, and stepping in bounded intervals for very large deadlines). HTTP 401/403 clears the cached catalog and pauses automatic retries until you refresh or change the connection.
- **Downgrade note**: older versions may drop optional fields on save; re-enable discovery after upgrading if needed, or set `autoDiscover: false` and restart.

## MCP servers

MCP servers are configured in `~/.xlr/mcp.json` (global) and `<cwd>/.xlr/mcp.json` (project, gated by project trust) under `"mcpServers"`. Use `xlr`'s `/mcp inspect <server>` and `/mcp doctor` to review resolved policy metadata and diagnostics without revealing secret values.

- **Minimal stdio environment**: both global and project `stdio` servers start with a minimal allowlisted OS/terminal/locale environment, not your full shell environment. Declare every variable a server needs in its `env` block explicitly. `${VAR}` interpolation reads only from `xlr`'s filtered configuration env (never ambient `process.env` or a project `.env`):
  ```json
  {
    "mcpServers": {
      "local-search": {
        "command": "bun",
        "args": ["run", "server.ts"],
        "env": { "INDEX_DIR": "${MCP_INDEX_DIR}" }
      }
    }
  }
  ```
- **HTTPS by default**: remote HTTP servers must use `https://`. `http://` is permitted only for verified loopback hosts (`127.0.0.1`, `::1`, or `localhost` whose DNS resolves exclusively to loopback) when `"allowInsecureLoopback": true` is explicitly set; remote HTTP and non-loopback resolution are always refused.
- **Capabilities, sensitivity, and `autoApprove`**: optionally declare server-wide `capabilities`, per-tool `toolCapabilities`, and `sensitiveData`:
  - Valid capabilities: `offline_analysis`, `workspace_write`, `network`, `third_party_app`, `device_read`, `physical_effect`.
  - `autoApprove` applies only to tools explicitly classified with `offline_analysis` capabilities, when the server is not `sensitiveData: true` and server tool annotations do not escalate risk (`destructiveHint`, `openWorldHint`, `readOnlyHint: false`). Undeclared, non-`offline_analysis`, sensitive, drifted, or escalated tools still require approval.
  - `physical_effect` servers and tools are hard-denied pending separate safety review; they cannot be approved interactively, bypassed with `--yes`, or reached via `autoApprove`.

## In-session commands

| Command | Purpose |
|---|---|
| `/model [name]` | Pick or switch the active model |
| `/providers [subcommand]` | List, switch, add, edit, or remove provider profiles |
| `/thinking [level]` | Set reasoning effort (`default`\|`none`\|`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`) |
| `/reasoning [on\|off\|show\|hide]` | Toggle live reasoning display |
| `/context [limit\|auto\|cap <n\|off\|auto>]` | Inspect or override the context window and soft compaction cap |
| `/compact [focus]` | Manually compact conversation history |
| `/plan [on\|off]` | Toggle fail-closed read-only plan mode |
| `/privacy [status\|on\|off\|attach <path>\|grant <kind>\|revoke [kind\|all]]` | Inspect or manage local privacy controls and grants |
| `/tasks [clear]` | View or clear the active session task list |
| `/skills [list\|reload\|read <name>]` / `/skill <name> [args]` / `/<skill>` | List, reload, inspect, or run a discovered skill |
| `/plugins [list\|reload]` | List or reload local plugin tools |
| `/mcp [list\|reload]` / `/mcp status\|doctor [server]` / `/mcp inspect\|start\|stop\|reconnect\|enable\|disable <server>` | List, inspect, diagnose, control, or reconnect MCP tool servers |
| `/remember <note>` / `/memory ...` | Save, list, read, search, recall, or delete durable memory notes |
| `/resume [id]` / `/tree [id]` / `/export [path]` / `/undo` / `/clear` | Resume a session, browse/switch branches, export to Markdown, revert last turn, or start fresh |
| `/diff [--stat\|staged]` | Show working tree or staged git diff |
| `/status` / `/help` | Show session/provider/context status or list all commands (Tab completes `/commands` and skills) |
| `>> <message>` | Queue a follow-up prompt while a turn is running (plain text steers mid-turn) |
| `/exit` | Quit the session |

## Documentation

See [`docs/architecture.md`](docs/architecture.md) for the full design and module reference, [`docs/threat-model-safeguards.md`](docs/threat-model-safeguards.md) for the cross-path safeguard matrix, and [`docs/plan-xlr-refactor.md`](docs/plan-xlr-refactor.md) for the staged cleanup, rebrand, and measurement plan.

## Credits

`xlr`'s terminal UI is based on Vercel's [`fx`](https://fx.sh) coding agent harness.

## License

MIT — Copyright (c) 2026 Bach Vi. See [`LICENSE`](LICENSE).
