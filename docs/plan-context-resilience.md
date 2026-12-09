# Plan: Context Resilience, Split-Turn Compaction & Tool Spillover (`feat/context-resilience`)

> **Status:** **Approved** (owner sign-off 2026-12-09). This plan authorizes the corresponding updates to `docs/architecture.md` and `docs/roadmap.md` described in §5.
> **Primary readers:** Owner, Coordinator, Implementer.
> **Target branch:** `feat/context-resilience` off `main`.
> **Prerequisites to read first:** `CLAUDE.md`, `docs/architecture.md` §1–§8, `docs/plan-memory-context.md`, `src/context.ts`, `src/agent.ts`, `src/tools/guard.ts`, `src/session.ts`, `src/ui.ts`, `src/index.ts`.

---

## 1. Goal & Acceptance Criteria (Definition of Done)

**Goal:** Harden `mte`'s automatic context engine into a resilient, KV-cache-friendly safety net that survives long single-user-turn tool loops, prevents context rot on large-window models, recovers automatically from API overflow and cross-model reasoning rejection, and never silently loses large tool outputs.

**Done when all boxes are checked:**
- [ ] **Split-turn compaction (`src/context.ts`)**: `findCutPoint()` can cut inside a long single user turn (at any `assistant` boundary with zero pending tool calls), summarizing `history` (5-section format) and `prefix` (`SPLIT_FORMAT`) cleanly without violating chat-template alternation or orphaning `tool_calls`.
- [ ] **Anti-context-rot `softCap` & `/context cap` (`src/context.ts`, `src/ui.ts`, `src/index.ts`)**: `effectiveCompactLimit()` computes `min(window - RESERVE_TOKENS, floor(window * COMPACT_THRESHOLD), softCap)` where default `softCap = 200_000` applies when `window > 250_000`. `/context cap <val|off>` overrides or disables it for the session; `/context` reports the active cap and cache hit rate when available.
- [ ] **KV-cache preservation (`src/index.ts`)**: Remove automatic 60% in-place tool pruning from `beforeModelCall` so the prefix cache stays intact from 0% up to `effectiveCompactLimit`. (`pruneToolResults` and `PRUNE_THRESHOLD` remain exported for emergency fallback, oversized-chunk reduction, and existing tests.)
- [ ] **Fingerprint-validated `ContextTracker` (`src/context.ts`)**: `recordUsage()` records a SHA-256 fingerprint of `messages.slice(0, count)` and request context (`model`, `system`, `tools`); `status()` falls back to estimation whenever the prefix or request metadata has diverged.
- [ ] **Post-compaction sanity guard & archive (`src/context.ts`, `src/index.ts`)**: Reject compaction if `tokensAfter >= tokensBefore` (returning `skipped: true` with warning instead of replacing history). Before committing automatic compaction, archive the pre-compaction messages to `~/.mte/sessions/<encoded-cwd>/<session-id>.live/archives/compact-NNN.json` (`0o600`).
- [ ] **Reactive overflow & reasoning-strip recovery (`src/context.ts`, `src/agent.ts`, `src/index.ts`)**:
  - `isContextOverflowError(err)` detects HTTP 413 / `context_length_exceeded` / multi-router overflow messages (strictly excluding rate-limit / throttling errors) → triggers `onModelError` force-compaction + 1 automatic retry.
  - `isReasoningRejectError(err)` detects HTTP 400 reasoning/signature/thought errors (e.g. after `/model` switch) → strips opaque `reasoning*` / `tool_calls[].extra_content` via `stripReasoningFields()` + 1 automatic retry.
- [ ] **Tool output spillover (`src/tools/guard.ts`, `src/agent.ts`, `src/index.ts`)**: When a tool result exceeds `MAX_RESULT` (30,000 chars), write the full output atomically (`0o600`) to `~/.mte/sessions/<encoded-cwd>/<session-id>.live/outputs/tNNN_cK.txt` and include the exact path in `clip()`'s middle truncation marker.
- [ ] **Docs & Tests**: Update `docs/architecture.md` and `docs/roadmap.md` (requires owner sign-off on this plan). All coordinator public tests (`L1`–`L4`), hidden holdout tests, 3 consecutive `bun test` runs, `bun run typecheck`, CI, and 100% mutation check pass with clean logs.

---

## 2. Out of Scope

Do **not** implement any of the following in this PR (deferred to PR 2–PR 4):
- Live editable `transcript.json`, `transcript.last_good.json`, in-context meter, or `read`/`edit`/`write` allowlist for `.live/` (PR 2: `feat/editable-transcript`).
- `memory` tool CRUD (`search`/`update`/`delete`/`consolidate`/`recall`), `_global` scope, `index.md` v2, or `## Durable Memory Updates` (`ADD`/`SUPERSEDE`) flush (PR 3: `feat/memory-v2`).
- Upgraded `scripts/eval-context.ts` benchmark modes (PR 4: `feat/context-eval-v2`).
- New external npm dependencies or SQLite.

---

## 3. Exact Module Contracts

### 3.1 `src/context.ts`

#### Constants
```ts
export const RESERVE_TOKENS = 16_384;
export const DEFAULT_SOFT_CAP = 200_000;
export const SOFT_CAP_MIN_WINDOW = 250_000; // default softCap only activates when contextWindow > 250_000
```
*(Existing `PRUNE_THRESHOLD = 0.6`, `PRUNE_TARGET = 0.5`, `COMPACT_THRESHOLD = 0.8`, `KEEP_RECENT_RATIO = 0.2`, `KEEP_RECENT_MAX = 20_000`, `CHUNK_BUDGET_RATIO = 0.45`, `MIN_TOOL_PRUNE_CHARS = 400`, `DEFAULT_CONTEXT_WINDOW = 128_000` stay exported.)*

#### Effective Compaction Limit
```ts
export function effectiveCompactLimit(
  contextWindow: number,
  softCap?: number | null, // undefined -> default (200k if window > 250k); null -> explicitly off; number -> explicit cap
): number;
```
**Rules:**
- `base = Math.max(1, Math.min(contextWindow - RESERVE_TOKENS, Math.floor(contextWindow * COMPACT_THRESHOLD)))` (if `contextWindow <= RESERVE_TOKENS`, use `Math.max(1, Math.floor(contextWindow * COMPACT_THRESHOLD))`).
- Resolve `cap`:
  - `softCap === null` → no cap (`Infinity`).
  - `typeof softCap === "number" && Number.isSafeInteger(softCap) && softCap >= 1` → `softCap`.
  - `softCap === undefined` → `contextWindow > SOFT_CAP_MIN_WINDOW ? DEFAULT_SOFT_CAP : Infinity`.
- Return `Math.min(base, cap)`.

#### Fingerprint-Validated `ContextTracker`
```ts
export type ContextStatus = {
  used: number;
  limit: number;          // model contextWindow
  compactLimit: number;   // effectiveCompactLimit(limit, softCap)
  percent: number;        // 0..100+ integer relative to limit
  source: "usage" | "estimate";
  cachedTokens?: number;
  cacheHitRate?: number;  // 0..1 when prompt_tokens > 0 and cached_tokens is present
};

export type UsageFingerprint = {
  model?: string;
  systemHash?: string;
  toolsHash?: string;
};

export type ContextTracker = {
  status(messages: readonly Message[], fp?: UsageFingerprint): ContextStatus;
  recordUsage(usage: Usage, messagesAtCall: readonly Message[], fp?: UsageFingerprint): void;
  // Backward-compatible overload: recordUsage(usage: Usage, messageCountAtCall: number): void
  setLimit(contextWindow: number): void;
  setSoftCap(softCap: number | null | undefined): void;
  reset(): void;
};
```
**Rules:**
- When `recordUsage(usage, messagesAtCall, fp)` receives `Message[]`, compute `prefixHash = sha256(JSON.stringify(messagesAtCall))` and `metaHash = sha256(JSON.stringify([fp?.model ?? "", fp?.systemHash ?? "", fp?.toolsHash ?? ""]))`.
- In `status(messages, fp)`:
  - Use the recorded `usage` baseline ONLY if `last.count <= messages.length` AND (when `last.prefixHash` exists) `sha256(JSON.stringify(messages.slice(0, last.count))) === last.prefixHash` AND `metaHash` matches.
  - Otherwise fall back cleanly to `source: "estimate"`.
- If `usage.prompt_tokens > 0` and `usage.cached_tokens !== undefined`, compute `cacheHitRate = Math.min(1, usage.cached_tokens / usage.prompt_tokens)`.

#### Split-Turn Cut Boundary (`findCutPoint`)
```ts
export type CutPoint = {
  cut: number;         // 0 if nothing to cut; otherwise index in messages where kept tail begins
  turnStart: number;   // index of the user message opening the turn that contains `cut`
  split: boolean;      // true iff cut > turnStart (cutting inside a single long user turn)
};

export function findCutPoint(messages: readonly Message[], keepRecentTokens: number): CutPoint;
```
*(Keep `findCutIndex(messages, keepRecentTokens)` exported as a wrapper returning `findCutPoint(...).cut` for user-boundary callers or existing tests — note: existing `L2` tests check `findCutIndex` returns `0` or a `user` message index, so `findCutIndex` MUST preserve its exact user-boundary contract while `compactMessages` uses `findCutPoint`!)*

**Rules for `findCutPoint`:**
1. Walk `i = 0 .. messages.length - 1`, tracking `pending = new Set<string>()` of unresolved `tool_call_id`s:
   - Before processing `messages[i]`, check if `i` is a valid cut point:
     - `pending.size === 0`
     - AND `messages[i].role === "user"` OR `messages[i].role === "assistant"` (never cut directly on a `tool` message).
   - After checking, if `messages[i].role === "assistant"`, add all `tool_calls[].id` to `pending`. If `messages[i].role === "tool"`, delete `messages[i].tool_call_id` from `pending`.
2. If `pending.size > 0` at the end (dangling unclosed tool call), return `{ cut: 0, turnStart: 0, split: false }`.
3. Walk backward from `messages.length - 1` accumulating `estimateMessageTokens(messages[i])` until `>= keepRecentTokens` to find `target`.
4. Choose `cut` = the largest valid cut point with `0 < i <= target`. If none exists, return `{ cut: 0, turnStart: 0, split: false }`.
5. Compute `turnStart` = largest index `<= cut` where `messages[j].role === "user"` (or `0` if none).
6. `split = messages[cut].role !== "user" && turnStart < cut`.
7. Return `{ cut, turnStart, split }`.

#### Split-Turn Compaction & Sanity Guard (`compactMessages`)
- Extend `CompactResult`:
  ```ts
  export type CompactResult = {
    messages: Message[];
    summary: string;
    firstKeptIndex: number;
    tokensBefore: number;
    tokensAfter: number;
    chunks: number;
    split?: boolean;      // true when cut landed inside a long user turn
    skipped?: boolean;    // true when sanity guard rejected a non-shrinking summary
    fallback?: boolean;
    warning?: string;
  };
  ```
- When `split === true`:
  - `history = messages.slice(0, turnStart)` (if non-empty or `previousSummary` present): distill using the standard 5-section format (single-shot or chunked map-reduce if > `chunkBudget`).
  - `prefix = messages.slice(turnStart, cut)`: distill using `SPLIT_FORMAT`:
    ```markdown
    ## Original Request
    ## Early Progress
    ## Context Needed to Continue
    ```
    (with `tools: []`, preserving exact paths, decisions, constraints, pending work, and never inferring later messages).
  - Combine into one summary: `[historySummary, "## Current Turn (Earlier Steps)\n" + prefixSummary].filter(Boolean).join("\n\n")`.
  - Assemble: since `kept[0]` is `assistant`, prepend `{ role: "user", content: formatCompactionMessage(summary) }` directly before `kept` (guarantees `user` → `assistant`, zero consecutive `user` turns!).
- **Post-compaction sanity guard**:
  - After assembling `result`, if `!result.fallback && result.tokensAfter >= result.tokensBefore`:
    - Return original `[...messages]` unchanged with `skipped: true`, `tokensAfter: tokensBefore`, `warning: "compaction summary did not reduce context size; kept original history"`.

#### Error Classification & Reasoning Strip
```ts
export function isContextOverflowError(err: unknown): boolean;
export function isReasoningRejectError(err: unknown): boolean;
export function stripReasoningFields(messages: readonly Message[]): { messages: Message[]; strippedCount: number };
```
**Rules:**
- `isContextOverflowError(err)`:
  - Extract error message / HTTP status / code from `err`.
  - **First**, return `false` if text matches `/rate limit|too many requests|throttl/i`.
  - Return `true` if status === `413` OR code === `"context_length_exceeded"` OR text matches:
    `/context[_ ](?:length|window).*(?:exceed|limit)|exceeds.*context (?:window|length)|maximum context|prompt (?:is )?too long|input token count.*exceeds|maximum prompt length|exceeded model token limit|context window exceeds|reduce the length of the messages|exceeds the available context size|exceeded the model'?s context size/i`.
- `isReasoningRejectError(err)`:
  - Return `true` only when error indicates HTTP `400` (or invalid request) AND text matches `/\breasoning\b|\bencrypted\b|\bthinking\b|\bsignature\b|\bthought\b/i`, AND does **not** match `/\beffort\b|\breasoning_effort\b/i` (effort validation errors cannot be fixed by stripping history).
- `stripReasoningFields(messages)`:
  - Pure (never mutates input). Removes `reasoning`, `reasoning_content`, `reasoning_details` from `assistant` messages and `extra_content` from `assistant.tool_calls[]`. Counts how many messages were modified in `strippedCount`.

---

### 3.2 `src/tools/guard.ts` — Spillover + Middle Truncation

```ts
export function clip(s: string, max?: number, spillPath?: string): string;
```
**Rules:**
- Existing `clip(s, max)` behavior is 100% unchanged when `spillPath` is omitted.
- When `spillPath` is provided and `s.length > max`:
  - Include `spillPath` in the middle marker: `\n… [clipped ${omitted} chars; full output: ${spillPath}] …\n`.
  - Account for the exact marker length so total returned string length is still `<= max` (when `max >= markerLen + 40`; if `max` is too tiny, fall back to plain `clip(s, max)`).
  - Never split a UTF-16 surrogate pair.

---

### 3.3 `src/agent.ts` — Reactive Recovery Hook & Tool Spillover Hook

Extend `createAgent` options (all optional so every existing test passes unchanged):
```ts
onModelError?: (
  err: unknown,
  messages: Message[],
  signal: AbortSignal,
  attempt: { overflowRetried: boolean; reasoningRetried: boolean },
) => Promise<{ action: "retry"; messages: Message[]; kind: "overflow" | "reasoning" } | { action: "fail" }>;

spillOutput?: (toolName: string, callIndex: number, turn: number, fullOutput: string) => Promise<string | undefined>;
```
Extend `AgentEvent`:
```ts
| { type: "context"; action: "prune" | "compact" | "fallback" | "overflow_retry" | "reasoning_strip"; before: number; after: number; chunks?: number; warning?: string }
```
**Rules:**
- When `o.provider(...)` throws (and `!signal.aborted`):
  - Before failing the turn, if `o.onModelError` is provided, call it with `{ overflowRetried, reasoningRetried }`.
  - If it returns `{ action: "retry", messages: next, kind }`:
    - Update `overflowRetried` (if `kind === "overflow"`) or `reasoningRetried` (if `kind === "reasoning"`) so each recovery path runs **at most once** per model call (zero infinite retry loops!).
    - Replace `messages` in-place (`messages.splice(0, messages.length, ...next)`) and retry the provider call immediately.
  - Otherwise propagate the error as before.
- After a tool executes and returns `rawResult`:
  - If `rawResult.length > MAX_RESULT` and `o.spillOutput` is provided, call `spillPath = await o.spillOutput(c.function.name, callIdx, turn, rawResult)` (best-effort: if spillover write fails, fall back to `undefined` without breaking the tool call) and pass `spillPath` to `clip(rawResult, MAX_RESULT, spillPath)`.

---

### 3.4 `src/ui.ts` & `src/index.ts` — `/context cap`, Archive & Wiring

- **`/context` command extensions (`src/ui.ts`, `src/index.ts`)**:
  - `/context` — prints active usage, limit, source, active `softCap` (if any), and cache hit rate (if `cachedTokens` was reported):
    `context: 64.2k/1M (6%) · limit: 1M (router) · cap: 200k (default) · cache: 78%`
  - `/context cap <value>` (accepts `parseContextWindow` formats: `200k`, `400k`, `150000`) — sets session `softCap`, updates `tracker.setSoftCap(n)`, prints confirmation.
  - `/context cap off` — disables `softCap` for the session (`tracker.setSoftCap(null)`).
  - `/context cap auto` — resets `softCap` to default (`tracker.setSoftCap(undefined)`).
  - Invalid `/context cap <bad>` — prints usage error without mutating state.
- **`beforeModelCall` (`src/index.ts`)**:
  - No longer runs 60% in-place `pruneToolResults`.
  - Checks `status.used >= status.compactLimit`.
  - When triggered:
    1. Archives `messages` to `~/.mte/sessions/<encoded-cwd>/<session.id>.live/archives/compact-<NNN>.json` (`0o600`, best-effort).
    2. Calls `compactMessages(messages, { provider, contextWindow: cfg.contextWindow, system, previousSummary, signal, allowFallback: true })`.
    3. If `res.skipped` (sanity guard) or `res.chunks === 0 && !res.fallback`: emits warning if any, returns `undefined` (keeps original messages).
    4. Otherwise persists compaction entry in `session.jsonl`, runs `distillMemoryFromSummary`, resets tracker, emits `context` event, returns `res.messages`.
- **`onModelError` (`src/index.ts`)**:
  - If `!attempt.overflowRetried && isContextOverflowError(err)`: runs forced `compactMessages` (`allowFallback: true`), persists compaction, emits `{ type: "context", action: "overflow_retry", ... }`, returns `{ action: "retry", messages: res.messages, kind: "overflow" }`.
  - If `!attempt.reasoningRetried && isReasoningRejectError(err)`: runs `stripReasoningFields(messages)`; if `strippedCount > 0`, emits `{ type: "context", action: "reasoning_strip", ... }`, returns `{ action: "retry", messages: stripped, kind: "reasoning" }`.
  - Otherwise returns `{ action: "fail" }`.
- **`spillOutput` (`src/index.ts`)**:
  - Writes full tool output to `~/.mte/sessions/<encoded-cwd>/<session.id>.live/outputs/t<turn:03d>_c<callIdx>.txt` (`0o700` dir, `0o600` file, atomic via `writeFile` / `replaceFile`).

---

## 4. Security & Edge Cases

- **Permissions**: `.live/`, `outputs/`, and `archives/` directories are created `0o700` on POSIX; all files inside are `0o600` (tool outputs and archived transcripts may contain sensitive code/logs).
- **No repo pollution**: All `.live/` artifacts live under `~/.mte/sessions/<encoded-cwd>/`, never inside `<cwd>`.
- **Zero infinite retry loops**: Each reactive recovery path (`overflowRetried`, `reasoningRetried`) executes at most once per model call. Rate-limit errors (HTTP 429 or body matching `rate limit`/`throttl`) NEVER trigger overflow compaction.
- **Abort safety**: If `signal.aborted` during `onModelError` or compaction, abort immediately without mutating `messages` or retrying.
- **Test isolation**: All new tests use temp `HOME` directories and fake providers; never touch host `~/.mte/`.
- **Backward compatibility**: `findCutIndex`, `PRUNE_THRESHOLD`, `pruneToolResults`, and `clip(s, max)` keep their existing signatures and contracts so all existing tests stay green.

---

## 5. Planned Documentation Updates (Requires Owner Sign-Off)

Upon owner sign-off of this plan, update:
1. **`docs/architecture.md`**:
   - §2 Agent loop: document `onModelError` reactive recovery, `spillOutput`, and new `context` event actions (`overflow_retry`, `reasoning_strip`).
   - §6 Context: document removal of 60% auto-prune (KV-cache preservation), split-turn compaction (`findCutPoint` + `SPLIT_FORMAT`), anti-context-rot `softCap` + `/context cap`, fingerprint-validated `ContextTracker`, sanity guard, reactive overflow/reasoning recovery, and tool output spillover.
2. **`docs/roadmap.md`**:
   - Add Step 5a (`feat/context-resilience`) checkboxes and tick them in the PR.

---

## 6. Implementation Slices

1. **Slice 0 (Docs)**: Update `docs/architecture.md` and `docs/roadmap.md` per §5.
2. **Slice 1 (`src/tools/guard.ts`)**: Extend `clip(s, max, spillPath)` with spillover path marker while preserving `<= max` and surrogate safety.
3. **Slice 2 (`src/context.ts`)**: Add `effectiveCompactLimit`, `findCutPoint`, split-turn compaction + sanity guard in `compactMessages`, fingerprint-validated `ContextTracker` + `cacheHitRate`, `isContextOverflowError`, `isReasoningRejectError`, `stripReasoningFields`.
4. **Slice 3 (`src/agent.ts`)**: Wire `onModelError` (1x retry guard per kind) and `spillOutput` into the loop.
5. **Slice 4 (`src/ui.ts` + `src/index.ts`)**: Add `/context cap <val|off|auto>`, remove 60% auto-prune from `beforeModelCall`, wire `effectiveCompactLimit`, compaction archival, `onModelError` handlers, and `spillOutput` writer.

---

## 7. Test Plan (`L1`–`L4` + Hidden Holdout + Mutation Check)

- **`test/context.test.ts`** (extend):
  - `L1`: `effectiveCompactLimit` (small window, >250k default 200k cap, explicit cap, `null` off), `findCutPoint` normal & split-turn, `compactMessages` split-turn produces valid `user`→`assistant` sequence, `stripReasoningFields`, `isContextOverflowError` / `isReasoningRejectError`.
  - `L2`: `ContextTracker` fingerprint invalidation on message mutation / model change / system change + `cacheHitRate` calculation; `clip(s, max, spillPath)` length bound, line boundary, and UTF-16 surrogate pair safety.
  - `L3`: Sanity guard rejects non-shrinking summary (`skipped: true`); rate-limit error never triggers `isContextOverflowError`; effort validation 400 error never triggers `isReasoningRejectError`; abort mid-compaction leaves history untouched.
  - `L4`: Single 30-tool-call user turn splits cleanly without orphaning any `tool_call_id`; dangling open tool call returns `cut: 0`; split-turn combined with chunked map-reduce when `history` exceeds `chunkBudget`.
- **`test/agent.test.ts` & `test/repl.test.ts`** (extend):
  - `L1`–`L4`: Reactive overflow 413 → force compact → retry succeeds; second overflow does NOT loop infinitely; reasoning 400 after `/model` → strips reasoning → retry succeeds; tool output > `MAX_RESULT` spills full text to `.live/outputs/` (`0o600`) and includes path in clipped tool result; `/context cap 300k`, `/context cap off`, `/context cap auto`, invalid `/context cap foo`; `beforeModelCall` does NOT prune at 60% (prefix stays identical for KV cache).
- **Hidden holdout tests** (kept in coordinator's isolated workspace):
  - Adversarial multi-provider overflow strings, concurrent abort during `onModelError`, spillover write failure (`EACCES`) degrades gracefully without failing the tool call, split-turn compaction followed by `/undo` and `/resume`.

---

## 8. Open Decisions

All architectural decisions were resolved during `/grill-me` (2026-12-09). **Awaiting owner sign-off** on this plan (and the §5 `docs/architecture.md` / `docs/roadmap.md` updates) before implementation begins on branch `feat/context-resilience`.
