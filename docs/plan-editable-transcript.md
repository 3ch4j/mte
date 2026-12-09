# Plan: Live Editable Transcript, `.live/` Allowlist & In-Context Meter (`feat/editable-transcript`)

> **Status:** **Approved** (owner sign-off 2026-12-09 via `/grill-me`). This plan authorizes the corresponding updates to `docs/architecture.md` (§2, §3, §5, §6) and `docs/roadmap.md` (Step 5b) described in §5.
> **Primary readers:** Owner, Coordinator, Implementer.
> **Target branch:** `feat/editable-transcript` off `main` (`8455c79`).
> **Prerequisites to read first:** `CLAUDE.md`, `docs/architecture.md` §2–§4 & §6–§8, `docs/plan-context-resilience.md`, `src/tools/guard.ts`, `src/tools/read.ts`, `src/tools/edit.ts`, `src/tools/write.ts`, `src/agent.ts`, `src/context.ts`, `src/index.ts`.

---

## 1. Goal & Acceptance Criteria (Definition of Done)

**Goal:** Let the LLM (and the user) inspect and curate the live conversation context directly through standard file tools (`read`, `edit`, `write`) on a sandboxed `transcript.json` inside `<session>.live/`, backed by strict protocol validation, automatic rollback to `transcript.last_good.json`, and a KV-cache-friendly in-context meter.

**Done when all boxes are checked:**
- [ ] **Transcript sync & validator (`src/transcript.ts`)**:
  - `validateTranscript(raw)` validates JSON/array shape, allowed roles (`user` / `assistant` / `tool`; never `system`), `assistant.tool_calls` ↔ `tool` pairing (no orphan results, no missing results, no duplicate IDs in a call), non-empty `assistant` messages, no consecutive `user` turns, and first message is `user`.
  - `createTranscriptSync(liveDir)` manages `<liveDir>/transcript.json` and `<liveDir>/transcript.last_good.json` (`0o700` dir, `0o600` atomic temp+rename files) with SHA-256 change detection.
  - `syncOut(messages)` writes both `transcript.json` and `transcript.last_good.json` atomically and records the synced hash.
  - `syncIn(currentMessages)` checks if `transcript.json` changed on disk since the last sync:
    - If unchanged or missing → `{ status: "unchanged" }`.
    - If changed and valid → updates `transcript.last_good.json` + hash, returns `{ status: "updated", messages }`.
    - If changed and invalid → atomically restores `transcript.json` from `transcript.last_good.json` (or `currentMessages` if no last-good file exists), updates hash, returns `{ status: "rolled_back", reason }`.
- [ ] **Sandboxed `.live/` allowlist (`src/tools/guard.ts`, `src/tools/read.ts`, `src/tools/edit.ts`, `src/tools/write.ts`)**:
  - `ToolCtx` gains `allowedReadDirs?: string[]` and `allowedWritePaths?: string[]`.
  - `realTargetIn(cwd, p, protectedPaths, opts?)` and `resolveIn(cwd, p, protectedPaths, opts?)` allow reading any real path inside `allowedReadDirs` (e.g. `<session>.live/`, covering `transcript.json`, `transcript.last_good.json`, `outputs/*`, `archives/*`) and writing/editing ONLY exact real paths in `allowedWritePaths` (only `<session>.live/transcript.json` — never `transcript.last_good.json`, `archives/`, or `outputs/`).
  - Symlinks/junctions inside `.live/` pointing outside `.live/` (or to any `protectedPaths`) are still strictly rejected.
  - `glob` and `search` remain strictly confined to `cwd`.
- [ ] **Agent loop integration (`src/agent.ts`)**:
  - `createAgent` gains optional `allowedReadDirs`, `allowedWritePaths`, `autoApproveWritePaths` (for seamless self-editing of `transcript.json` without `[y/n]` prompts — verified against real target, see §8), and `formatContextMeter?: (messages: readonly Message[]) => string | undefined`.
  - `AgentEvent` `context` union gains `"transcript_sync"` and `"transcript_rollback"` actions.
  - `formatContextMeter` appends a one-line ephemeral context meter to the tail of `sent` (only on a shallow copy of the last `user` or `tool` message; never stored in `agent.messages`, `session.jsonl`, or `transcript.json`), keeping `sent[0..N-2]` byte-identical for KV-cache preservation.
- [ ] **Session persistence (`src/session.ts`)**: Add `type: "transcript"` entry (`appendTranscript({ messages, tokensBefore, tokensAfter })`) to `session.jsonl` so edits to `transcript.json` survive `/resume` and still participate cleanly in `/undo`. `buildSessionContext()` treats the latest of `"compaction"` or `"transcript"` as the active base snapshot.
- [ ] **Session wiring & system prompt (`src/index.ts`, `src/system.md`)**:
  - `transcript.json` is synced out at session start, after each turn, after compaction/recovery, and after `/clear`, `/undo`, `/resume`, `/compact`.
  - In `beforeModelCall`: `syncIn` runs **before** the auto-compaction threshold check so an LLM/user context trim can prevent unnecessary compaction. When an edit happened mid-turn (or while idle before a new prompt), `syncIn` merges any in-flight tail appended after the last `syncOut` (e.g. `A1 + T1` of the `edit` call itself, or a new user prompt) so the LLM sees its edit succeeded and never loops. On `updated`, `session.appendTranscript(...)` persists the snapshot, `tracker.reset()` runs, and `transcript_sync` is emitted. On `rolled_back`, `transcript_rollback` is emitted and a one-turn rollback note is surfaced in the ephemeral meter so the LLM knows its edit was rejected and why.
  - `src/system.md` documents the live transcript workflow briefly (static, cacheable text).
- [ ] **Docs & Tests**: Update `docs/architecture.md` and `docs/roadmap.md` (requires owner sign-off on this plan). All coordinator public tests (`L1`–`L4`), hidden holdout tests, 3 consecutive `bun test` runs, `bun run typecheck`, CI, and 100% mutation check pass with clean logs.

---

## 2. Out of Scope

Do **not** implement any of the following in this PR (deferred to PR 3–PR 4):
- `memory` tool CRUD (`search`/`update`/`delete`/`consolidate`/`recall`), `_global` scope, `index.md` v2, or `## Durable Memory Updates` (`ADD`/`SUPERSEDE`) flush (PR 3: `feat/memory-v2`).
- Upgraded `scripts/eval-context.ts` benchmark modes (PR 4: `feat/context-eval-v2`).
- New external npm dependencies or SQLite.

---

## 3. Exact Module Contracts

### 3.1 `src/transcript.ts` (new module)

```ts
import type { Message } from "./provider.ts";

export type TranscriptValidation =
  | { ok: true; messages: Message[] }
  | { ok: false; reason: string };

export function validateTranscript(raw: unknown): TranscriptValidation;

export type SyncInResult =
  | { status: "unchanged" }
  | { status: "updated"; messages: Message[] }
  | { status: "rolled_back"; reason: string };

export type TranscriptSync = {
  readonly liveDir: string;
  readonly transcriptPath: string;
  readonly lastGoodPath: string;
  syncOut(messages: readonly Message[]): Promise<void>;
  syncIn(currentMessages: readonly Message[]): Promise<SyncInResult>;
};

export function createTranscriptSync(liveDir: string): TranscriptSync;
```

**Validation rules (`validateTranscript(raw)`):**
1. `raw` must be an `Array` with `raw.length >= 1` (`"transcript must be a non-empty JSON array"`).
2. Every item `raw[i]` must be a non-null plain object (`!Array.isArray(item)`).
3. `item.role` must be `"user"`, `"assistant"`, or `"tool"` (`"message[i]: invalid role ..."` — `"system"` is explicitly rejected).
4. `raw[0].role` must be `"user"` (`"transcript must start with a user message"`).
5. **No consecutive `user` messages**: if `i > 0 && raw[i].role === "user" && raw[i - 1].role === "user"` → invalid (`"message[i]: consecutive user messages are not allowed"`).
6. **Per-role shape**:
   - `user`: `typeof content === "string"` (`"message[i]: user content must be a string"`).
   - `assistant`:
     - `content === null || typeof content === "string"` (`"message[i]: assistant content must be a string or null"`).
     - If `tool_calls !== undefined`: must be a non-empty `Array`; each call `c` must have non-empty string `c.id`, `c.type === "function"`, non-null object `c.function` with non-empty string `c.function.name` and string `c.function.arguments`; `c.id` must be unique within `tool_calls`.
     - Must not be empty: either `(typeof content === "string" && content.trim().length > 0)` OR `(Array.isArray(tool_calls) && tool_calls.length > 0)` (`"message[i]: empty assistant message"`).
     - Opaque reasoning fields (`reasoning`, `reasoning_content`, `reasoning_details`, `tool_calls[].extra_content`) are preserved verbatim when present.
   - `tool`: `typeof tool_call_id === "string" && tool_call_id.length > 0` and `typeof content === "string"`.
7. **Tool-call pairing**:
   - When an `assistant` message has `tool_calls`, open `pending = new Set(tool_calls.map(c => c.id))`.
   - While `pending.size > 0`: the next message MUST be `role === "tool"` with `tool_call_id` in `pending` (otherwise fail with `"message[i]: expected tool result for pending tool_call_id ..."`). Remove it from `pending`.
   - When `pending.size === 0`: a `role === "tool"` message is an orphan (`"message[i]: orphan tool result for tool_call_id ..."`).
   - After the last message, `pending.size` MUST be `0` (`"unanswered tool_call_id(s) at end of transcript: ..."`).

**Sync rules (`createTranscriptSync(liveDir)`):**
- `transcriptPath = join(liveDir, "transcript.json")`, `lastGoodPath = join(liveDir, "transcript.last_good.json")`.
- Tracks `lastSyncedHash: string | undefined` and `lastSyncedCount: number` (length of `messages` at the last `syncOut`).
- `syncOut(messages)`:
  - Creates `liveDir` (`0o700` on POSIX).
  - Serializes `JSON.stringify(messages, null, 2) + "\n"`.
  - Writes `transcriptPath` and `lastGoodPath` atomically (temp file `0o600` + `rename`).
  - Records `lastSyncedHash = sha256(serialized)` and `lastSyncedCount = messages.length`.
  - Note: empty `messages` (`[]`, e.g. right after startup or `/clear`) is written as `"[]\n"` so the file exists and is inspectable; `syncIn` ignores it while unchanged.
- `syncIn(currentMessages)`:
  - Reads `transcriptPath` as UTF-8 text. If `ENOENT`, returns `{ status: "unchanged" }`.
  - Computes `hash = sha256(text)`. If `hash === lastSyncedHash`, returns `{ status: "unchanged" }`.
  - Parses JSON inside `try/catch`; on syntax error, rolls back with `"invalid JSON: <message>"`.
  - Runs `validateTranscript(parsed)`. If `ok: false`, rolls back with `res.reason`.
  - **In-flight tail merge**: if `currentMessages.length > lastSyncedCount`, let `tail = currentMessages.slice(lastSyncedCount)` (e.g. `A1(edit) + T1("edited transcript.json")` from a mid-turn edit, or a new user prompt typed after an idle hand-edit). Merge `merged = [...res.messages]` + `tail`:
    - If `merged.at(-1)?.role === "user"` and `tail[0]?.role === "user"`, merge them into one `user` message (`${last.content}\n\n${tail[0].content}`) and append `tail.slice(1)` (preserving no-consecutive-user invariant).
    - Otherwise append `tail` directly.
    - Re-run `validateTranscript(merged)`: if invalid, roll back with that reason.
  - On valid `merged`:
    - Writes `lastGoodPath` atomically (`0o600`) with `JSON.stringify(merged, null, 2) + "\n"`.
    - Sets `lastSyncedHash = hash` and `lastSyncedCount = merged.length` (the caller's subsequent `syncOut` will refresh `transcript.json` with `merged` if a tail was appended).
    - Returns `{ status: "updated", messages: merged }`.
  - On invalid / rollback:
    - Reads `lastGoodPath` if it exists (and parses as valid JSON), otherwise serializes `currentMessages`.
    - Atomically overwrites `transcriptPath` (`0o600`) with the restored text and updates `lastSyncedHash = sha256(restoredText)` and `lastSyncedCount = currentMessages.length`.
    - Returns `{ status: "rolled_back", reason }`.

### 3.1b `src/session.ts` — `type: "transcript"` persistence

Extend `SessionEntry`:
```ts
| { id: string; parentId: string; ts: string; type: "transcript"; messages: Message[]; tokensBefore: number; tokensAfter: number }
```
Extend `SessionStore`:
```ts
appendTranscript(data: { messages: Message[]; tokensBefore: number; tokensAfter: number }): Promise<SessionEntry>;
```
**Rules:**
- `loadSession`: validates that a `type: "transcript"` entry has `Array.isArray(parsed.messages)` (otherwise throws `invalid session file: line N has invalid transcript`).
- `buildSessionContext(entries, leafId?)`:
  - Walk backward from the end of active lineage to find the latest `"compaction"` OR `"transcript"` entry (whichever has the higher index).
  - If `"transcript"` is latest at `transcriptIdx`:
    - Start from `base = entry.messages` + all `type: "message"` entries in `chain.slice(transcriptIdx + 1)`.
    - Run `sanitizeMessages([...base, ...subsequent])`.
    - `lastUsage` comes only from messages after `transcriptIdx`.
    - `latestSummary` is extracted if `base[0]` is a `user` message starting with `SUMMARY_HEADER` (else `undefined`).
  - If `"compaction"` is latest (or none): unchanged existing behavior.
- `/undo` works automatically because `appendTranscript` is appended after the turn's `checkpoint`, so moving head to `parentBeforeTurn` restores pre-edit history.

---

### 3.2 `src/tools/guard.ts`, `src/tools/read.ts`, `src/tools/edit.ts`, `src/tools/write.ts`

Extend `ToolCtx`:
```ts
export type ToolCtx = {
  cwd: string;
  signal: AbortSignal;
  env?: Record<string, string | undefined>;
  protectedPaths?: string[];
  allowedReadDirs?: string[];    // real directories outside cwd that read() may read (e.g. session .live/)
  allowedWritePaths?: string[];  // exact real file paths outside cwd that edit()/write() may modify (e.g. transcript.json)
};

export type PathAccessOpts = {
  allowedDirs?: readonly string[];
  allowedPaths?: readonly string[];
};

export function realTargetIn(
  cwd: string,
  p: string,
  protectedPaths?: readonly string[],
  opts?: PathAccessOpts,
): string;

export function resolveIn(
  cwd: string,
  p: string,
  protectedPaths?: readonly string[],
  opts?: PathAccessOpts,
): string;
```

**Rules:**
- Existing 2- and 3-arg calls to `realTargetIn` / `resolveIn` behave 100% identically to before.
- Path resolution order for `abs = resolve(cwd, p)`:
  1. If `isInside(cwd, abs)`: resolve `real = realTarget(abs)`; valid iff `isInside(realpathSync.native(cwd), real)`.
  2. Else if `opts?.allowedDirs?.length`: find an `allowedDir` where `isInside(resolve(allowedDir), abs)` (or `isInside(realOr(allowedDir), abs)`); if found, resolve `real = realTarget(abs)`; valid iff `isInside(realOr(allowedDir), real)`.
  3. Else if `opts?.allowedPaths?.length`: resolve `real = realTarget(abs)` ONLY when `foldPath(abs)` matches `foldPath(resolve(ap))` or `foldPath(realOr(ap))` for some `ap` in `allowedPaths`; valid iff `foldPath(real) === foldPath(realOr(ap))` (so symlinks pointing elsewhere are rejected).
  4. If none matched → throw `new Error(\`path is outside the working directory: ${p}\`)`.
  5. Always check `if (isProtectedReal(real, protectedPaths)) throw new Error(\`path is protected (mte config): ${p}\`)`.
  6. Return `real`.
- Tool wiring:
  - `read.ts`: passes `{ allowedDirs: allowedReadDirs }` to `resolveIn`.
  - `edit.ts`: passes `{ allowedPaths: allowedWritePaths }` to `realTargetIn`.
  - `write.ts`: passes `{ allowedPaths: allowedWritePaths }` to `realTargetIn`.
  - `glob.ts`, `search.ts`: unchanged (strictly `cwd` only).

---

### 3.3 `src/agent.ts`

Extend `createAgent` options (all optional, backward-compatible):
```ts
allowedReadDirs?: () => string[] | undefined;   // getter so /clear and /resume switch the active .live/ immediately
allowedWritePaths?: () => string[] | undefined; // getter returning [transcriptPath] for the active session
autoApproveWritePaths?: () => string[] | undefined; // exact real paths where edit/write skip approve()
formatContextMeter?: (messages: readonly Message[]) => string | undefined;
```
Extend `AgentEvent`:
```ts
| {
    type: "context";
    action: "prune" | "compact" | "fallback" | "overflow_retry" | "reasoning_strip" | "transcript_sync" | "transcript_rollback";
    before: number;
    after: number;
    chunks?: number;
    warning?: string;
  }
```

**Rules:**
- **Tool execution**: pass `allowedReadDirs: o.allowedReadDirs?.()` and `allowedWritePaths: o.allowedWritePaths?.()` in `ToolCtx`.
- **Approval bypass for `transcript.json`**:
  - Only applies when `tool.name === "edit" || tool.name === "write"` and `o.autoApproveWritePaths?.()?.length`.
  - Verify `typeof args.path === "string"` and resolve its real target via `realTargetIn(o.cwd, args.path, o.protectedPaths, { allowedPaths: autoPaths })`. Only if that succeeds AND matches one of `autoPaths` (via `foldPath(real) === foldPath(realOr(ap))`) is `approve()` skipped. On any error/mismatch, fall through to normal `approve()` (fail-closed!).
- **Ephemeral in-context meter**:
  - Right before `o.provider(sent, schemas, signal)` inside `loop()`:
  - If `o.formatContextMeter` is provided, call `const meter = o.formatContextMeter(messages)` (wrapped in `try/catch` so a hook error never breaks the loop).
  - If `meter` is a non-empty string and `sent.length > 0`:
    - Let `last = sent[sent.length - 1]`.
    - If `last.role === "user" || last.role === "tool"`:
      - Replace `sent[sent.length - 1]` with `{ ...last, content: `${last.content}\n\n${meter}` }` (shallow copy; `messages` is NEVER mutated).

---

### 3.4 `src/index.ts`, `src/ui.ts`, `src/system.md`

- **Active `TranscriptSync` lifecycle (`src/index.ts`)**:
  - Helper `refreshTranscriptSync()` creates `createTranscriptSync(liveRoot())` whenever `session` changes (startup, `/clear`, `/resume`), and calls `syncOut(agent.messages)` (best-effort `.catch(() => {})` so an unwritable `HOME` never crashes the session).
  - Also calls `syncOut(agent.messages)` after `/undo`, `/compact`, `onModelError` recovery, and in `onEvent` on `e.type === "end"`.
- **`beforeModelCall` order (`src/index.ts`)**:
  1. If `transcriptSync`:
     - `const sync = await transcriptSync.syncIn(messages)`.
     - If `sync.status === "updated"`:
       - Compute `beforeTokens` / `afterTokens`.
       - Replace `messages` (`next = sync.messages`), `tracker.reset()`, clear `lastRollbackReason`.
       - Emit `{ type: "context", action: "transcript_sync", before: beforeTokens, after: afterTokens }`.
       - Continue with `working = sync.messages` into the auto-compaction check!
     - If `sync.status === "rolled_back"`:
       - Set `lastRollbackReason = sync.reason`.
       - Emit `{ type: "context", action: "transcript_rollback", before: tokens, after: tokens, warning: \`invalid transcript.json (${sync.reason}); rolled back to last good state\` }`.
  2. Check `status.used >= status.compactLimit` on `working` (unchanged PR 1 logic).
  3. If compaction ran: `await transcriptSync?.syncOut(res.messages).catch(() => {})` and return `res.messages`.
  4. Otherwise: `await transcriptSync?.syncOut(working).catch(() => {})` (ensures `transcript.json` has the latest user/tool messages before the model runs) and return `sync.status === "updated" ? working : undefined`.
- **In-context meter (`formatContextMeter` in `src/index.ts`)**:
  - Format:
    `[context: ${fmtTokens(st.used)}/${fmtTokens(st.limit)} (${st.percent}%) · compact at ${fmtTokens(st.compactLimit)} · transcript: ${transcriptSync.transcriptPath}]`
  - If `lastRollbackReason` is set, append ` · note: last transcript.json edit rolled back (${lastRollbackReason})` and clear `lastRollbackReason` (shown once so the model can fix its edit).
- **UI (`src/index.ts` `onEvent`)**:
  - `transcript_sync`: prints a dim status line (e.g. `context: synced transcript.json (84.2k → 31.5k)`).
  - `transcript_rollback`: prints a warning line (e.g. `⚠ invalid transcript.json (...); rolled back to last good state`).
- **System prompt (`src/system.md`)**:
  - Add a short, static bullet under `# Agent Loop & Tool Coordination`: explains that `<session>.live/transcript.json` holds the live message history (and `<session>.live/outputs/` holds clipped tool outputs), that the model may `read` spilled outputs and `read`/`edit`/`write` `transcript.json` to drop stale tool outputs or dead-end turns when context grows heavy, and that invalid edits roll back automatically to `transcript.last_good.json`.

---

## 4. Security & Edge Cases

- **Strict write scoping**: `edit`/`write` outside `cwd` is allowed ONLY for the exact real path `<session>.live/transcript.json` — never `transcript.last_good.json`, `archives/*`, `outputs/*`, `~/.mte/.env`, `~/.mte/providers.json`, or any sibling session's `.live/` directory.
- **Symlink defense**: If a symlink is placed inside `.live/` pointing outside `.live/` (or to a `protectedPath`), `realTargetIn` rejects it.
- **Permissions**: `.live/` stays `0o700`, `transcript.json` and `transcript.last_good.json` stay `0o600`, written atomically via temp+rename (`replaceFile` / `writePrivate`).
- **Session switch isolation**: Using getters (`allowedReadDirs()`, `allowedWritePaths()`, `autoApproveWritePaths()`) guarantees that after `/clear` or `/resume`, the old session's `.live/` is immediately no longer accessible and the new session's `.live/` is active.
- **KV-cache preservation**: Ephemeral meter is attached only to `sent[sent.length - 1]` (never stored in `messages`); `sent[0..N-2]` remains byte-identical across turns.
- **Multi-step edits in one turn**: Because validation happens in `beforeModelCall` (not inside `edit.run`), the LLM can perform two sequential `edit` calls in one turn (e.g. remove an `assistant` message and its `tool` result) without spurious intermediate rejection.
- **Disk errors**: Best-effort `syncOut` / `syncIn` never crashes a turn if `HOME` is read-only or disk is full.

---

## 5. Planned Documentation Updates (Requires Owner Sign-Off)

Upon owner sign-off of this plan, update:
1. **`docs/architecture.md`**:
   - §2 Agent loop: document `allowedReadDirs`/`allowedWritePaths`/`autoApproveWritePaths`, `formatContextMeter`, and `transcript_sync` / `transcript_rollback` context events.
   - §3 Tool execution: document `allowedDirs`/`allowedPaths` on `realTargetIn`/`resolveIn` for `.live/` read & `transcript.json` write scoping.
   - §6 Context: document `src/transcript.ts` (live editable `transcript.json`, `transcript.last_good.json` rollback, validation invariants, KV-cache-friendly in-context meter).
2. **`docs/roadmap.md`**:
   - Add Step 5b (`feat/editable-transcript`) checkboxes and tick them in the PR.

---

## 6. Implementation Slices

1. **Slice 0 (Docs)**: Update `docs/architecture.md` and `docs/roadmap.md` per §5 (already drafted on `feat/editable-transcript`; tick Step 5b boxes in `docs/roadmap.md` once implemented).
2. **Slice 1 (`src/transcript.ts` + `src/session.ts`)**: Implement `validateTranscript` and `createTranscriptSync` (`syncOut`, `syncIn` with in-flight tail merge, SHA-256 hash tracking, atomic `0o600` writes, rollback to `transcript.last_good.json`), plus `type: "transcript"` / `appendTranscript` / `buildSessionContext` in `src/session.ts`.
3. **Slice 2 (`src/tools/guard.ts`, `read.ts`, `edit.ts`, `write.ts`)**: Add `allowedReadDirs` / `allowedWritePaths` to `ToolCtx` and `opts` to `realTargetIn` / `resolveIn`, keeping symlink & `protectedPaths` defenses intact.
4. **Slice 3 (`src/agent.ts`)**: Wire `allowedReadDirs`, `allowedWritePaths`, `autoApproveWritePaths` (fail-closed real-path check), `formatContextMeter` (ephemeral tail copy), and new `AgentEvent` context actions.
5. **Slice 4 (`src/index.ts`, `src/system.md`)**: Wire `TranscriptSync` into `beforeModelCall` / `/clear` / `/undo` / `/resume` / `/compact` / `onModelError` / `end`, format in-context meter + one-turn rollback feedback, print UI events, and document the workflow in `src/system.md`.

---

## 7. Test Plan (`L1`–`L4` + Hidden Holdout + Mutation Check)

- **`test/editable-transcript.test.ts`** (new public coordinator suite, `L1`–`L4`):
  - `L1`: `validateTranscript` accepts valid histories (including `tool_calls` + `tool` pairs + reasoning fields); `syncOut` writes `0o600` `transcript.json` + `transcript.last_good.json`; `syncIn` detects valid edit and returns `updated`; `read` reads `.live/outputs/*` and `transcript.json`; `edit`/`write` modifies `transcript.json`; ephemeral meter appears on `sent` tail without mutating `agent.messages`.
  - `L2`: `validateTranscript` rejects every protocol violation (non-array, empty array, `system` role, assistant-first, consecutive `user`, empty `assistant`, orphan `tool`, missing `tool` result, duplicate `tool_call.id`, malformed `tool_calls`); `syncIn` ignores untouched file (hash match); `syncOut`/`syncIn` preserve UTF-8 / CJK / emoji / reasoning fields verbatim.
  - `L3`: Corrupt JSON or invalid schema in `transcript.json` triggers automatic rollback from `transcript.last_good.json`, emits `transcript_rollback`, and surfaces rollback reason in the next turn's ephemeral meter; `edit`/`write` targeting `transcript.last_good.json`, `archives/*`, `outputs/*`, or symlink escaping `.live/` is strictly refused; `protectedPaths` still refused.
  - `L4`: Multi-step edit in one turn (LLM edits `transcript.json` twice in one turn to drop an assistant+tool pair) succeeds at `beforeModelCall`; LLM trimming `transcript.json` below `compactLimit` avoids triggering auto-compaction; KV-cache check verifies `sent[0..N-2]` is byte-identical across turns; session switch (`/clear`, `/resume`) rotates `.live/` allowlist so old session files are refused.
- **`test/editable-transcript-e2e.test.ts`** (real entry point, fake SSE router, temp `HOME`):
  - Full E2E: spilled tool output → LLM calls `read` on `.live/outputs/t000_c0.txt` → succeeds without approval; LLM edits `transcript.json` → `transcript_sync` event emitted and next router request receives the edited history; broken edit → `transcript_rollback` event emitted, file restored, and next router request receives intact history + rollback note.
- **Hidden holdout tests** (kept outside PR branch in coordinator's isolated workspace):
  - Symlink swap attack on `transcript.json` attempting approval bypass, `transcript.last_good.json` missing/corrupt during rollback (falls back to in-memory `currentMessages`), concurrent `/undo` + `syncOut`, read-only `HOME` graceful degradation.

---

## 8. Resolved Decisions (Owner Sign-Off 2026-12-09)

1. **Transcript format:** Plain JSON `Message[]` array (1-to-1 with `agent.messages` and `archives/compact-NNN.json`).
2. **Approval & `.live/` scope:** Auto-approve `edit`/`write` **only** when the resolved real path is the active session's `<session>.live/transcript.json` (fail-closed); `read` allowed for the entire `<session>.live/`; all project files still ask `[y/n]` and all other outside paths are refused.
3. **Validation timing & tail merge:** Validate at turn boundary (`beforeModelCall`) so multi-step edits in one turn work; on valid edit, merge any in-flight tail appended since the last `syncOut` (e.g. `A1 + T1` of the `edit` call or a new user prompt) and validate the combined result; on invalid edit, roll back from `transcript.last_good.json` and surface the rollback reason in the next turn's ephemeral meter.
4. **In-context meter:** Always append the 1-line ephemeral meter to a shallow copy of the tail of `sent` whenever `.live/` is active (never stored in `agent.messages`, `session.jsonl`, or `transcript.json`), keeping `sent[0..N-2]` byte-identical for KV-cache.
5. **Cross-`/resume` persistence:** Add `type: "transcript"` entry to `session.jsonl` (`appendTranscript`) so edits survive `/resume` and still participate in `/undo`.
6. **Docs sign-off:** Owner approved updates to `docs/architecture.md` (§2, §3, §5, §6) and `docs/roadmap.md` (Step 5b).
