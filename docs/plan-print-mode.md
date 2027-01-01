# Plan: Headless / Print Mode (`xlr -p` / `--print`)

**Status:** Signed off by Coordinator (standing mandate in `CLAUDE.md`)  
**Branch:** `feat/print-mode`

## 1. Goal

Add a non-interactive, single-turn print mode (`xlr -p` / `--print`) for scripting, shell pipelines, editor integrations, and CI. It reuses the existing agent loop, config/profile resolution, tools, skills, plugins, MCP clients, context tracker, and session persistence without starting a TUI bar, readline prompt, setup wizard, or model picker.

## 2. Out of Scope

- Changes to interactive REPL behavior (except `-h`/`--help` and rejecting print-only flags without `-p`).
- New provider wire protocols or changes to `provider.ts` / `adapters/`.
- Persistent edits to `.env` or `providers.json` from CLI flags (e.g. `--model` is strictly per-invocation).
- Resume/continue flags (`--resume`, `--continue`) in print mode.
- New dependencies.
- Edits to `CLAUDE.md`, `docs/architecture.md`, or `docs/roadmap.md` in this PR.

## 3. Exact Contract

### 3.1 CLI Flags & Parsing (`parseCliFlags`)

`xlr providers …` continues to be dispatched when `process.argv[2] === "providers"` before `parseCliFlags()`, so `xlr providers --help` still prints `PROVIDERS_USAGE`.

Supported top-level flags (parsed strictly; unknown flags exit non-zero naming the flag):

| Flag | Type | Meaning |
|------|------|---------|
| `--config <path>` | string | Override config `.env` path (existing behavior; empty value fails). |
| `--setup` | boolean | Run interactive setup wizard (existing behavior; refused with `-p`). |
| `-p`, `--print` | boolean | Enable non-interactive single-turn print mode. |
| `--model <name>` | string | Per-invocation model override (trimmed; empty/whitespace-only fails with exit 2; never writes `.env` or `providers.json`). |
| `--plan` | boolean | Start in fail-closed read-only plan mode (`readOnlyMode: () => true`). **Always takes precedence over `--yes`.** |
| `-y`, `--yes` | boolean | Auto-approve dangerous tools in `-p` mode (except protected paths and `--plan` mode). |
| `--json` | boolean | Emit NDJSON events to stdout instead of plain text. |
| `--max-turns <n>` | string | Positive integer (`>= 1`) override for agent `maxTurns` (invalid fails with exit 2). |
| `--no-session` | boolean | Do not create/write `~/.xlr/sessions/` JSONL or `.live/` files for this run. |
| `-h`, `--help` | boolean | Print concise `USAGE` text to stdout and exit `0`. |

Validation rules (exit code `2` on stderr with `Error: <message>`, no stack trace):

- Unknown flags or missing flag values exit `2` naming the flag.
- `--config ""` exits `2` (`Option '--config' needs a file path`).
- `--model` with empty/whitespace-only value exits `2` (`Option '--model' needs a model name`).
- `--max-turns` not matching `/^[1-9]\d*$/` (after trimming) or exceeding `Number.MAX_SAFE_INTEGER` exits `2` (`Option '--max-turns' must be a positive integer`).
- `--print` combined with `--setup` exits `2` (`--print cannot be combined with --setup`).
- Print-only flags (`--json`, `--yes`, `--no-session`) passed without `-p`/`--print` exit `2` naming the flag (e.g. `Option '--json' requires --print`).
- Unexpected positional arguments without `-p`/`--print` exit `2` (naming the unexpected argument).
- `--plan`, `--model`, and `--max-turns` without `-p`: rejected with exit `2` (requiring `--print`) so interactive behavior stays completely unchanged in this PR.

### 3.2 Prompt Resolution (`resolvePrintPrompt` & `readBoundedStdin`)

- `MAX_STDIN_BYTES = 2 * 1024 * 1024` (2 MiB).
- Positional arguments are joined with `" "`.
- If stdin is not a TTY (`!isStdinTTY`), read all bytes from stdin as UTF-8 up to `MAX_STDIN_BYTES`:
  - If the total byte length exceeds `MAX_STDIN_BYTES`, throw an error containing `stdin exceeds maximum size` (exit `2`).
  - Preserve CRLF and multi-byte UTF-8 faithfully (decode with `TextDecoder` / `Buffer.concat` so split multi-byte characters across chunks never corrupt).
- Combining positional and stdin:
  - Trim only for emptiness checks when deciding whether each part is present.
  - Positional non-empty AND stdin non-empty → `${positional}\n\n${stdin}`.
  - Positional non-empty AND stdin empty/whitespace-only → `${positional}`.
  - Positional empty AND stdin non-empty → `${stdin}`.
  - Both empty/whitespace-only → exit `2` with `--print requires a prompt argument or piped stdin`.

### 3.3 Approval & Security (`createPrintApprove`)

- Without `--yes`: every dangerous tool call returns `"no"` (fail-closed) with no prompt and no hang. The agent's denial message or print mode clearly communicates why:
  - In `src/print.ts`, `createPrintApprove(yes: boolean)` returns `"yes"` when `yes` is `true`, and `"no"` when `yes` is `false`.
  - When a dangerous tool is denied because `--yes` was not passed, emit the clear hint `denied (non-interactive mode; pass --yes to auto-approve dangerous tools)` in the tool result (or return `{ decision: "no" }` and let `agent.ts` handle it if `src/agent.ts` accepts an optional denial message — minimal change: check whether `approve` returns `Approval` only; if so, keeping `approve` returning `"no"` is clean, **and** emit a one-line note to stderr in plain mode / in `tool_end` or accept a small optional `denyReason` on `agent.ts` — **spec decision**: let `createAgent` option or `agent.ts` keep its existing contract unless needed; better: in `src/agent.ts`, do NOT break existing tests; check if `tool_end` result is inspected: in `print.ts` plain mode write `denied (non-interactive mode; pass --yes to auto-approve dangerous tools)` to stderr when a dangerous tool is denied without `--yes`, and in `--json` mode emit the `tool_end` event with `result` containing `denied (non-interactive mode; pass --yes to auto-approve dangerous tools)`).
- `--plan` always wins over `--yes`: `readOnlyMode: () => Boolean(flags.plan)`.
- Protected paths (`.env`, `providers.json`, `mcp.json`, `trusted.json`) remain blocked by `agent.ts` / `tools/guard.ts` even when `--yes` is passed.
- Untrusted project plugins / `.xlr/mcp.json` are never prompted for trust in `-p` mode; they remain skipped and any warning goes to stderr (never stdout).
- Secrets share the provider's redaction rules. After config resolution succeeds, print output protects the API key, the Tavily key, existing full `extraHeaders` values, the provider-recognized header credential parts (`headerSecretsOf`) and `urlSecretsOf(cfg.baseUrl)` values; empty and duplicate values are ignored. Config warnings are replayed only after that list is collected, and config failures stay value-free at their source because no reliable credential list exists before resolution. No additional files or environment variables are read to discover secrets. Short secrets (`< 8` chars) are masked only when neither neighbor is ASCII alphanumeric; longer secrets (`>= 8` chars) are masked in literal, URI-component encoded, and JSON-escaped forms (`[REDACTED]`) across all stdout, stderr, and `--json` output written by print mode, without rematching generated markers. The provider's default `[redacted]` marker is unchanged. `process.env` scrubbing and MCP config-env filtering keep their original inputs (full API/Tavily keys and full header values), unchanged from interactive mode.

### 3.4 Config & Startup in `-p` Mode

- Never launches the interactive `setup()` wizard and never calls `ask()`.
- Missing config file with no active provider profile → exit `1` with a clear error on stderr (no wizard prompt).
- Empty `MODEL` (neither configured via `.env`/profile nor passed via `--model`) → exit `1` with `Error: No model selected. Set MODEL in config or pass --model <name>.` on stderr (never opens model picker).
- Never calls `createTerm()` or sets raw mode on stdin.
- Startup warnings (e.g. missing `TAVILY_API_KEY`? Note: keep plain stdout clean; warnings go to stderr, and skip noisy `web search off` banner on stdout — write config mode warning / untrusted project warning / MCP/plugin/skill warnings to stderr).
- `--model <name>` sets `cfg.model = model` in memory only; never calls `saveModelToEnv` or `saveProviders`.
- `--no-session` skips `createSession()` and all `.live/` writes (`transcriptSync` is `undefined`, `spillOutput` is `undefined`, `archiveMessages` is skipped).
- Does NOT run background `/models` fetches in `-p` mode (avoids unnecessary requests and open timers).

### 3.5 Output Formats & Exit Codes

#### Plain mode (default, no `--json`)
- **stdout**: ONLY the assistant's `text` delta stream. If the run produced non-empty text and it does not end with `\n`, append one `\n`. If the run produced no text (empty assistant reply), write nothing to stdout. No header banner, no ANSI SGR codes, no `◆`, no tool group box, no prompt `› `.
- **stderr**: errors (`Error: <msg>\n`), startup warnings, and the `--yes` denial hint when a dangerous tool is denied without `--yes`.
- If `cfg.showReasoning` is true, reasoning is NOT mixed into plain stdout (keep plain stdout purely the assistant answer). In `--json` mode, `reasoning` events are emitted when `cfg.showReasoning` is true.

#### JSON mode (`--json`)
- **stdout**: ONLY valid NDJSON lines (one JSON object + `\n` per event):
  - `{ "type": "text", "delta": string }`
  - `{ "type": "reasoning", "delta": string }` (only when `cfg.showReasoning` is true)
  - `{ "type": "tool_start", "call": ToolCall }`
  - `{ "type": "tool_end", "call": ToolCall, "result": string, "error": boolean }`
  - `{ "type": "usage", "usage": Usage }`
  - `{ "type": "error", "message": string }`
  - Final line (always emitted, including on error/abort):
    `{ "type": "result", "ok": boolean, "text": string, "exitCode": 0 | 1 }`
- All string *fields* in NDJSON events pass through `clean()` and secret redaction; schema keys, event `type` discriminators and `call.type` are preserved even when a configured secret equals one of those values. Warnings stay on stderr.
- Streamed text and shown reasoning are redacted split-invariantly: each channel keeps only the undecided raw suffix (bounded by the longest secret variant, plus the left-token context needed for short secrets) and emits safe prefixes immediately. Usage, tool events and channel switches do not flush a pending suffix; per-channel order is preserved. Pending input is drained once on completion, error or abort before the terminal record. A credential split across deltas, events or chunks never appears in plain stdout or any NDJSON field.
- Error messages are redacted raw before whitespace is collapsed. A started JSON run emits exactly one terminal `result`, whose `text` equals the joined sanitized text deltas (excluding reasoning), and nothing follows it. Plain mode keeps streaming the answer text only.
- **stderr**: only CLI usage errors (before entering agent run) or startup warnings. On agent/config/provider errors after `-p` starts (once flags are valid), `--json` emits `{ "type": "error", "message": ... }` and `{ "type": "result", "ok": false, "text": ..., "exitCode": 1 }` on stdout.

#### Exit codes
- `0`: completed normally (`--help`, or print turn succeeded without error/abort).
- `1`: config error (missing config, empty model, invalid config), provider/runtime error, or abort (`SIGINT`/`SIGTERM`/`SIGHUP`).
- `2`: CLI argument/usage error (unknown flag, missing/invalid flag value, invalid flag combination, empty prompt, stdin over `MAX_STDIN_BYTES`).

### 3.6 Signal Handling & Cleanup

- `SIGINT`, `SIGTERM`, `SIGHUP` abort the running agent turn, clean up MCP servers (bounded by `1_000 ms`), and exit `1`.
- In `--json` mode, an aborted run emits `{ "type": "error", "message": "aborted" }` (if no error event already emitted) and `{ "type": "result", "ok": false, "text": ..., "exitCode": 1 }` before exiting `1`.
- Normal completion closes MCP servers cleanly (bounded by `1_000 ms`) before exiting.

## 4. Files & Slices

1. **`src/print.ts`** (new, single job: headless print mode):
   - Exports: `MAX_STDIN_BYTES`, `USAGE`, `CliFlags`, `parseCliFlags`, `readBoundedStdin`, `resolvePrintPrompt`, `createPrintApprove`, `redactSecrets`, `formatNdjsonEvent`, `runPrintMode`.
2. **`src/index.ts`** (minimal wiring):
   - Keep `process.argv[2] === "providers"` dispatch first.
   - Replace `parseFlags()` with `parseCliFlags()` (exit `2` on usage errors; print `USAGE` and exit `0` on `-h`/`--help`).
   - When `flags.print` is true, dispatch to `runPrintMode(...)` reusing `loadConfig` / `loadProfileConfig` / `resolveConfig` (in non-interactive mode: never calling `setup()`/`ask()`).
   - Keep interactive startup and behavior unchanged when `flags.print` is false.
3. **`test/print-mode.test.ts`** (Coordinator's public `L1`–`L4` tests, offline with fake SSE server + temp `HOME` + subprocess E2E).

## 5. Test Plan

- **L1 contract basics**:
  - `xlr -p "hello"` outputs only assistant text + trailing newline (no banner, no ANSI).
  - `--model <name>` overrides the sent `model` field without modifying `.env`.
  - `--json` emits valid NDJSON event stream ending with `{ type: "result", ok: true, text, exitCode: 0 }`.
  - `-h` / `--help` prints usage and exits `0`; `xlr providers --help` still prints `PROVIDERS_USAGE`.
  - `--no-session` creates no files under `~/.xlr/sessions/`.
- **L2 format and framing**:
  - Piped stdin alone (`echo "hi" | xlr -p`).
  - Positional + piped stdin combined as `${positional}\n\n${stdin}`.
  - Multiple positional args joined with `" "`.
  - Multi-byte UTF-8 stdin and chunked SSE text deltas reassemble cleanly with exact trailing newline.
  - `--json` with tool call emits `tool_start`, `tool_end`, `text`, `usage`, and `result` as individually valid JSON lines.
- **L3 errors and recovery**:
  - Empty prompt (no positional, empty/closed stdin) exits `2`.
  - `--print --setup` exits `2`.
  - Invalid `--max-turns` (`0`, `-1`, `abc`, `1.5`), empty `--model ""`, unknown flag `--bogus`, missing `--config` value, and `--json`/`--yes`/`--no-session`/`--plan`/`--max-turns`/`--model` without `-p` exit `2`.
  - Missing config with no active profile exits `1` (never runs wizard or hangs).
  - Empty `MODEL` with no `--model` exits `1` naming `MODEL` / `--model` (never opens picker).
  - Provider HTTP 500 exits `1`, prints clean error to stderr (plain mode) or `error` + `result(ok:false, exitCode:1)` NDJSON (JSON mode).
  - Dangerous tool (`write`/`shell`) is denied without `--yes` (file not written; denial hint mentioning `--yes` reported).
  - `--plan` blocks writes even when combined with `--yes`.
  - Protected paths (`.env`, `providers.json`) are blocked even with `--yes`.
  - Secrets (API key, Tavily key, header value >= 8 chars) never appear in stdout, stderr, or `--json`.
- **L4 real-world edges**:
  - `--yes` auto-approves dangerous tool (`write`) and completes the turn with exit `0`.
  - `--max-turns 1` stops after 1 model turn instead of looping indefinitely.
  - Stdin exceeding `MAX_STDIN_BYTES` exits `2` with a clear error.
  - `SIGTERM` mid-stream aborts cleanly with exit `1`.
  - Untrusted project plugin (`.xlr/tools/*.ts`) is skipped with warning on stderr and never hangs or leaks into stdout.

## 6. Resolved Design Decisions

1. **Print-only flags without `-p`**: `--json`, `--yes`, `--no-session`, `--plan`, `--model`, and `--max-turns` all require `-p`/`--print` and fail with exit `2` otherwise, preventing silent no-ops and keeping interactive mode unchanged.
2. **Approval precedence**: `--plan` > protected paths > `--yes` > default fail-closed deny.
3. **No background `/models` request in `-p`**: keeps single-shot invocations fast, deterministic, and free of stray HTTP requests.
4. **Exit code separation**: `0` ok, `1` config/runtime/provider/abort error, `2` CLI usage/prompt/stdin-size error.
5. **Reasoning output**: hidden from plain stdout so piped answers stay machine-usable; emitted as `{ type: "reasoning", delta }` in `--json` when `SHOW_REASONING=1` / `cfg.showReasoning`.
