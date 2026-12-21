# Roadmap

Build in order, each step must run and be hand-testable before moving on to the next.

## Step 1: A working core

- [x] `provider.ts`: streaming `/v1/chat/completions`, accumulating tool_calls from fragments
- [x] `agent.ts`: loop, tool execution, steering, follow-up, abort
- [x] `tools/`: `read`, `write`, `shell`, `search`, `web`
- [x] `tools/web.ts`: fetch a URL + Tavily search (SSRF guard, HTML → text, offset; key only in mte's own config file)
- [x] `tools/edit.ts`: replace exactly one place (exact, unique match)
- [x] `index.ts` + `ui.ts`: minimal REPL, git check at startup, `[y/n]` confirmation (`[a]lways` for tools that can be remembered)
- [x] Test: scripted fake provider (loop, steering, follow-up, abort); fake SSE server (tool_calls split into fragments)
- [x] `term.ts`: prompt bar pinned to the bottom (scroll region, line editing, history, paste, status line); line mode kept as-is when not a TTY (PR 7)
- [x] Readable formatting: compact header, `◆` for the model's answer, tool block with the same margin (PR 10)

## Step 2: System prompt and long-term memory

- [x] `system.md` + `prompt.ts`: `buildSystem()` sends the static system prompt first in every request
- [x] `buildSystem()` dynamic part: cwd, OS, date, whether it is a git repo
- [x] Load `~/.mte/AGENTS.md` and `<cwd>/AGENTS.md`

## Step 2b: Reasoning level (`/thinking`)

> Ordering exception: inserted before Step 2 is done because it is independent of Step 2 (does not depend on the system prompt or `AGENTS.md`); owner approved 2026-11-23.

- [x] `reasoning.ts`: `bodyFor()` + `reasoning_details` merge + replay sanitize + DeepSeek placeholder
- [x] `provider.ts`: fragment per request, accumulate reasoning + `extra_content`, echo back in history
- [x] `/thinking` + `REASONING_FORMAT`/`REASONING_EFFORT`

## Step 2d: Provider profiles (`feat/providers`)

- [x] `providers.ts`: the `~/.mte/providers.json` store (`0600`, atomic write, corrupt file never rewritten), presets (incl. `commandcode`), validation, the case-insensitive auth-header builder, key masking, pure mutations
- [x] `mte providers list | presets | show | use | add | edit | remove` (wizard when run on a terminal; the key typed in raw mode)
- [x] `/providers …` in the session: the TUI menu and add/edit forms (`term.pick` + `term.prompt`), the live switch, `provider:` line under the banner
- [x] an active profile drives the session (`.env` only adds the optional settings); `--config` and env-only setups unchanged; `providers.json` protected like the `.env`
- [x] `completionsUrl` and per-profile `authHeader`/`authScheme`/`headers`; `authScheme: ""` (a raw key) round-trips

## Step 2e: Provider extras (`feat/provider-flex`)

> Plan: `docs/plan-provider-flex.md`.

- [x] `provider.ts`: `OWNED_BODY`, `parseExtraHeaders`/`parseExtraBody`/`validateExtraBody`, shallow `extraBody` merge (`null` deletes a key), names-only 400 hint
- [x] `providers.ts` + `ui.ts`: `ProviderProfile.extraBody` validation/round-trip, `providers show` prints keys only
- [x] `index.ts`: `.env` `EXTRA_HEADERS`/`EXTRA_BODY`, live `/providers` switch, CLI `--extra-body`, TUI add/edit prompt
- [x] Tests: `L1`–`L4` offline (`test/provider-flex.test.ts`), fake routers only

## Step 3: Sessions (`feat/memory-context`)

- [x] `session.ts`: append-only tree JSONL (`id`/`parentId`/`head`) under `~/.mte/sessions/<encoded-cwd>/`, `0o600` files
- [x] `buildSessionContext()`: active lineage, last compaction, tool-call repair, consecutive-user merge
- [x] Git shadow snapshots (`captureGitSnapshot`, `restoreGitSnapshot`) with a temporary `GIT_INDEX_FILE`; the real index, HEAD, stash and ignored files are never touched
- [x] `/resume` (list/pick by id or unique prefix, git-drift warning), `/clear`, `/undo` (chat head + files)
- [x] Checkpoints before every turn; append-only writes serialized (crash-safe, corrupt tail tolerated)

## Step 4: Context engine and sharded memory (`feat/memory-context`)

- [x] `provider.ts`: parse SSE `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`, `cached_tokens`), including usage-only chunks
- [x] `context.ts`: token estimation + real `usage` tracking (`createContextTracker`)
- [x] `context.ts`: cache-friendly selective tool pruning (~60% → 50%, dedup + superseded reads, stub format) and `findCutIndex()` user-turn boundaries
- [x] `context.ts`: structured 5-section incremental distillation + chunked map-reduce (`tools: []`, active model) + emergency fallback; `/compact [focus]`
- [x] `memory.ts` + `tools/memory.ts`: sharded project memory under `~/.mte/memory/<encoded-cwd>/`, atomic writes, `index.md` (≤ 2000 chars) in the system prompt, `memory` tool (`list`/`read`/`save`)
- [x] `/remember [topic:] <note>` and `/memory [list | read <topic>]`
- [x] TUI status-line context meter (`42.1k/128k (33%)`, warn ≥ 75%, error ≥ 90%)
- [x] `scripts/eval-context.ts` + `bun run eval:context`: opt-in live-router benchmark of `full`, `pruned`, `distilled-single`, `distilled-chunked` (never runs in `bun test`)

## Step 5a: Context resilience (`feat/context-resilience`)

> Plan: `docs/plan-context-resilience.md`.

- [x] `context.ts`: split-turn compaction (`findCutPoint`, `SPLIT_FORMAT`) for a long single user turn, never orphaning a `tool_call`
- [x] `context.ts`: effective compaction limit (`RESERVE_TOKENS`, `DEFAULT_SOFT_CAP`, `SOFT_CAP_MIN_WINDOW`, `effectiveCompactLimit`) and `/context cap <value|off|auto>`
- [x] `index.ts`: no automatic 60% in-place pruning before the compaction line (KV-cache-friendly prefix); `pruneToolResults`/`PRUNE_THRESHOLD` stay exported
- [x] `context.ts`: fingerprint-validated `ContextTracker` (SHA-256 prefix + request metadata), `compactLimit` and `cacheHitRate` in `status()`
- [x] `context.ts` + `index.ts`: post-compaction sanity guard and pre-compaction archives under `<session>.live/archives/`
- [x] `context.ts` + `agent.ts` + `index.ts`: reactive recovery (`isContextOverflowError` → force-compact + 1 retry, `isReasoningRejectError` → `stripReasoningFields` + 1 retry), rate-limit safe
- [x] `tools/guard.ts` + `agent.ts` + `index.ts`: tool output spillover to `<session>.live/outputs/tNNN_cK.txt` with the exact path in the `clip()` marker
- [x] Tests: `L1`–`L4` for every contract above, offline and under a temp `HOME`

## Step 5b: Editable live transcript (`feat/editable-transcript`)

> Plan: `docs/plan-editable-transcript.md`.

- [x] `transcript.ts`: `validateTranscript` (protocol & tool-call pairing invariants) and `createTranscriptSync` (`transcript.json` + `transcript.last_good.json`, atomic `0o600`, SHA-256 change detection, in-flight tail merge, automatic rollback)
- [x] `session.ts`: `type: "transcript"` entry (`appendTranscript`) so transcript edits survive `/resume` and still participate in `/undo`
- [x] `tools/guard.ts` + `read.ts` + `edit.ts` + `write.ts`: sandboxed `.live/` allowlist (`allowedReadDirs` for `.live/`, `allowedWritePaths` strictly for `transcript.json`), symlink & `protectedPaths` safe
- [x] `agent.ts`: `allowedReadDirs`/`allowedWritePaths`/`autoApproveWritePaths` (fail-closed), KV-cache-friendly ephemeral `formatContextMeter`, `transcript_sync` & `transcript_rollback` events
- [x] `index.ts` + `system.md`: wire `TranscriptSync` into `beforeModelCall`/recovery/session commands, in-context meter with one-turn rollback feedback, static workflow note in `system.md`
- [x] Tests: `L1`–`L4` unit + E2E for every contract above, offline and under a temp `HOME`

## Step 5c: Memory v2 (`feat/memory-v2`)

> Plan: `docs/plan-memory-v2.md`.

- [x] `memory.ts`: dual scope (`project` + `_global`), `updateMemoryNote`/`deleteMemoryNote` (unique case-sensitive substring on whole logical bullet entries), `consolidateShard`, `searchMemory` (line hits) and `recallMemory` (zero-dep IDF-weighted top-K), all sandboxed and atomic `0o600`
- [x] `memory.ts`: `index.md` v2 metadata (` · <E> note(s) · <YYYY-MM-DD>`) and `readCombinedMemoryIndex` (project rows first, `_global` under `## Global`, one `MAX_INDEX_CHARS` budget, line-boundary clipping)
- [x] `memory.ts`: `distillMemoryFromSummary` v2 (`ADD`/`SUPERSEDE`, `global:topic`, `- none` no-op, legacy fallback when section 6 is absent, best-effort)
- [x] `tools/memory.ts`: full CRUD + `search`/`recall` + `scope` (`project`/`global`/`all`), still auto-approved (strictly sandboxed outside `cwd`)
- [x] `prompt.ts` + `context.ts`: combined index injection under `# Project Memory Index`; 6th distillation section `## Durable Memory Updates`
- [x] `ui.ts` + `index.ts` + `system.md`: `/remember global:` and `/memory list|read|search|recall|delete`, one-line compaction-flush status, static v2 memory guidance
- [x] Tests: `L1`–`L4` unit + E2E for every contract above, offline and under a temp `HOME` (coordinator's public + hidden suites)

## Step 5d: Context Eval v2 (`feat/context-eval-v2`)

> Plan: `docs/plan-context-eval-v2.md`.

- [x] `scripts/eval/`: typed eval harness v2 (`schemaVersion: 2`) with `parseEvalArgs`, target/judge resolution, probe scoring, structural invariants
- [x] Six deterministic synthetic suites (`compaction-basic`, `compaction-split`, `compaction-multiround`, `memory-flush`, `memory-recall`, `cache-stability`) + `session-replay`
- [x] `--judge` qualitative scoring (summaries + continuity only), baseline diff with hard invariant flips, `--fail-on-regression` / `--min-score` gates
- [x] Sandboxed temp `HOME`/`cwd` per suite, `--concurrency N` pool, per-suite error isolation, JSON/HTML reports with secret redaction
- [x] `scripts/eval-context.ts` thin CLI entrypoint (`bun run eval:context`), `--list`
- [x] Tests: `L1`–`L4` offline under temp `HOME`, never a real router

## Step 5e: Native Endpoints (`feat/native-endpoints-44`)

> Plan: `docs/plan-native-endpoints.md`.

- [x] `providers.ts`: `PROTOCOLS`/`Protocol`, per-profile `protocol` (default `chat-completions`), `API_PROTOCOL`, 3 native presets, validation/persistence
- [x] `provider.ts`: shared transport (`openSse`/`lines`/timeouts), `responsesUrl`/`anthropicMessagesUrl`/`geminiStreamUrl`, `supportsProtocolEndpoint`, Gemini `{ models: [...] }` discovery, `native_reasoning`
- [x] `adapters/anthropic.ts`: system/tools/messages translation, 3-breakpoint ephemeral cache, adaptive effort thinking, signed-thinking replay, usage normalization
- [x] `adapters/responses.ts`: strict stateless `store: false` body, encrypted reasoning replay, effort mapping, usage normalization
- [x] `adapters/gemini.ts`: `systemInstruction`, sanitized function schemas, functionResponse name resolution, `thinkingLevel`, `thoughtSignature` replay
- [x] `context.ts`: strip `native_reasoning`, expanded effort-word classifier, existing overflow matching for all 3 native error wordings
- [x] `/providers` wizard/TUI/CLI `--protocol`, `list`/`show` protocol display, live protocol switch; native `reasoningFormat` hidden
- [x] Tests: `L1`–`L4` offline fake HTTP/SSE servers + temp `HOME`, plus hidden holdout tests and mutation check

## Step 6: Agent capabilities (`feat/step-6-capabilities`)

> Plan: `docs/plan-step-6-capabilities.md`.

- [x] `tasks.ts` + `tools/task.ts`: structured task tracking (`set`/`update`/`clear`), `/tasks [clear]`, JSONL persistence (`type: "tasks"`) + `.live/tasks.json` mirror, `/plan [on|off]` fail-closed read-only mode
- [x] `skills.ts` + `tools/skill.ts`: dual-scope `SKILL.md` and `<name>.md` discovery (`~/.mte/skills/`, `<cwd>/.mte/skills/`), compact `# Available Skills` prompt catalog, `/<skill-name> [args]`, `/skill <name> [args]`, `/skills [list|reload|read <name>]`
- [x] `plugins.ts` + `mcp.ts` + `trust.ts`: local Bun TS/JS plugin loader (`~/.mte/tools/`, `<cwd>/.mte/tools/`), zero-dep JSON-RPC 2.0 MCP client (`stdio` + Streamable HTTP, Tools only, `mcp__<server>__<tool>`), SHA-256 project trust gate (`~/.mte/trusted.json`), `/plugins` & `/mcp` commands
- [x] `subagent.ts` + `tools/subagent.ts`: sequential `research` (read-only, allowed in `/plan`) and `worker` (full tools, depth 1, blocked in `/plan`) subagents, `SUBAGENT_MODEL` / per-call `model` override, transcripts under `<session>.live/subagents/`
- [x] Tests: `L1`–`L4` unit + E2E + review-finding regressions (`test/step6-*.test.ts`), offline under temp `HOME`

## Later (only when really needed)

- [x] Retry/backoff (PR #57, `docs/plan-provider-retry.md`)
- [x] Show reasoning (PR #59, `docs/plan-show-reasoning.md`)
- [x] Interactive `/tree` branch browser (PR #60, `docs/plan-tree-browser.md`)
- [x] Headless print mode (`mte -p` / `--print`, PR #62, `docs/plan-print-mode.md`)
- [x] CLI session continuation (`-c` / `--continue`, `-r` / `--resume <id>`)
- [x] Core tool upgrades (`edit.replace_all`, `read` binary guard, `search` `ignore_case`/`glob`/`context`, `glob` `.gitignore` + `include_ignored`)
- [x] REPL UX commands (`/help`, `/status`, `/diff [--stat|staged]`, `/export [path]`, slash-command Tab completion, `KEY_ARG` for all 11 tools)
- Ink or OpenTUI
