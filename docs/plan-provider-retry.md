# Plan: Provider Retry & Backoff (`feat/provider-retry`)

**Status:** Signed off by Coordinator (standing mandate in `CLAUDE.md`)  
**Branch:** `feat/provider-retry`

## 1. Goal

Make `mte` resilient to transient upstream router failures (rate limits, overloaded backends, gateway blips, and pre-response connection drops) across **all four protocols** (`chat-completions`, `anthropic`, `responses`, `gemini`) with bounded exponential backoff, jitter, `Retry-After` support, immediate Ctrl+C abort, and clear one-line retry status feedback in the UI — while preserving zero extra dependencies and never duplicating partial streamed output.

## 2. Out of Scope

- **No mid-stream retries.** Once the router responds `2xx` and streaming begins (`openSse` returns `SseConnection`), mid-stream stalls, truncated streams, bad JSON chunks, or in-stream SSE error events fail immediately with their existing errors. Partial text already emitted to the UI is never duplicated or silently replayed.
- **No retrying `connectTimeoutMs` / `idleTimeoutMs` timeouts.** Those timers already represent the user's configured maximum wait; retrying a stalled router would multiply the hang duration.
- **No retrying non-transient HTTP statuses.** Specifically `400`, `401`, `403`, `404`, `413`, `422`, and `500` fail immediately so auth errors, context-overflow recovery (`400`/`413`), reasoning-rejection recovery (`400`), and deterministic router bugs surface without delay.
- **No retrying `listModels` (`GET /models`).** Model listing is non-fatal background metadata; keeping it single-attempt avoids slowing startup when a local router is offline.
- **No per-profile retry fields in `providers.json` or new slash commands.** Retry settings live in mte's `.env` alongside `IDLE_TIMEOUT_MS` and `CONNECT_TIMEOUT_MS`.
- **No edits to `CLAUDE.md`, `docs/architecture.md`, or `docs/roadmap.md` in this PR.**

## 3. Exact Contract

### 3.1 New module: `src/retry.ts`

Exports:

```ts
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BASE_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;
export const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504, 529]);

export type RetryConfig = {
  maxRetries?: number;     // integer >= 0; 0 disables retries; default DEFAULT_MAX_RETRIES (3)
  baseDelayMs?: number;    // integer >= 0; default DEFAULT_RETRY_BASE_MS (500)
  maxDelayMs?: number;     // integer >= 0; default DEFAULT_RETRY_MAX_DELAY_MS (30_000)
  random?: () => number;   // [0, 1) jitter source; default Math.random
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; // default sleepAbortable
  now?: () => number;      // clock for HTTP-date Retry-After; default Date.now
};

export type RetryInfo = {
  attempt: number;    // 1-based retry number (1 .. maxRetries)
  maxRetries: number; // configured maxRetries
  delayMs: number;    // actual wait in ms before this retry
  status?: number;    // HTTP status when triggered by an HTTP response
  reason: string;     // concise single-line redacted reason (e.g. "HTTP 429" or network error message)
};
```

Functions:

1. **`isRetryableStatus(status: number): boolean`**
   - Returns `true` iff `RETRYABLE_STATUSES.has(status)` (`408`, `429`, `502`, `503`, `504`, `529`).
   - Returns `false` for all other numbers (including `200`, `400`, `401`, `403`, `404`, `413`, `422`, `500`, `NaN`, etc.).

2. **`parseRetryAfter(header: string | null | undefined, now?: () => number): number | undefined`**
   - Trims `header`. If null, undefined, or empty after trim → `undefined`.
   - **Delta-seconds**: if trimmed string matches `/^\d+(?:\.\d+)?$/`:
     - Parse with `Number(trimmed)`. If finite and `>= 0`, return `Math.ceil(n * 1000)` (so `"0"` → `0`, `"2"` → `2000`, `"1.5"` → `1500`).
     - Rejects negative numbers (`"-5"`), trailing units (`"5s"`), scientific notation (`"1e5"`), and non-numeric strings.
   - **HTTP-date**: otherwise try `Date.parse(trimmed)` (only if trimmed does not look like a bare negative number). If `Number.isFinite(parsed)`:
     - Return `Math.max(0, parsed - (now ?? Date.now)())` (past or current dates yield `0`, meaning retry immediately without waiting).
   - Otherwise return `undefined`.

3. **`computeRetryDelay(attempt: number, opts?: { retryAfterMs?: number; baseDelayMs?: number; maxDelayMs?: number; random?: () => number }): number`**
   - `attempt` is 1-based (`1, 2, 3, ...`; values `< 1` clamp to `1`).
   - `base = sanitizeNonNeg(opts?.baseDelayMs, DEFAULT_RETRY_BASE_MS)`
   - `cap = sanitizeNonNeg(opts?.maxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS)`
   - If `opts?.retryAfterMs !== undefined && Number.isFinite(opts.retryAfterMs) && opts.retryAfterMs >= 0`:
     - Return `Math.min(Math.round(opts.retryAfterMs), cap)`.
   - Otherwise exponential backoff with bounded jitter:
     - `exp = base * (2 ** (Math.max(1, Math.floor(attempt)) - 1))`
     - `capped = Math.min(exp, cap)`
     - `r = clamp(opts?.random ? opts.random() : Math.random(), 0, 1)` (non-finite `r` falls back to `0.5`).
     - Return `Math.round(capped * (0.75 + 0.25 * r))`.
   - Always returns a finite integer in `[0, cap]`. When `cap === 0` or `base === 0` (without `retryAfterMs`), returns `0`.

4. **`sleepAbortable(ms: number, signal?: AbortSignal): Promise<void>`**
   - Checks `if (signal?.aborted)` FIRST (even when `ms <= 0`): rejects immediately with `signal.reason ?? abortError()` (where `abortError()` creates an `Error("Aborted")` with `name = "AbortError"`).
   - If `ms <= 0` or `!Number.isFinite(ms)`: resolves immediately.
   - Sets a timer for `Math.min(ms, 2 ** 31 - 1)` ms and registers a `{ once: true }` `"abort"` listener on `signal` (if provided).
   - If `signal` aborts while sleeping: clears the timer immediately and rejects with `signal.reason ?? abortError()`.
   - When the timer completes normally: removes the `"abort"` listener before resolving (no listener leak).

5. **`isRetryableNetworkError(err: unknown): boolean`**
   - Returns `false` if:
     - `err` is an `AbortError` (`err instanceof Error && err.name === "AbortError"` or DOMException `"AbortError"`),
     - `err` has a numeric `status` property (already handled by `isRetryableStatus`),
     - `err` is an idle/connect timeout error (`/^Stream idle:/i.test(message)`).
   - Returns `true` for transport/network failures thrown by `fetch()` before response headers arrive (e.g. `ECONNRESET`, `ECONNREFUSED`, `ETIMEDOUT`, `EPIPE`, `ENOTFOUND`, `EAI_AGAIN`, `socket closed`, `Unable to connect`, `fetch failed`, `TypeError` from `fetch`).

### 3.2 Transport Integration (`src/provider.ts` and `src/adapters/*.ts`)

- Extend `ProviderConfig` with optional live fields:
  ```ts
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  onRetry?: (info: RetryInfo) => void;
  retrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  retryRandom?: () => number;
  retryNow?: () => number;
  ```
- Export helper `retryOf(cfg: ProviderConfig): RetryConfig & { onRetry?: (info: RetryInfo) => void }` which reads these fields live on every request.
- Update `openSse(opts)` to accept optional `retry?: RetryConfig & { onRetry?: (info: RetryInfo) => void }`:
  - `maxRetries`: integer `>= 0` (if `undefined`, defaults to `DEFAULT_MAX_RETRIES = 3`; negative/non-finite clamps to `0`).
  - Loops `for (let attempt = 0; ; attempt++)`:
    1. If `opts.signal.aborted`, throw `opts.signal.reason ?? abortError()` immediately (never issues another `fetch`).
    2. Creates a **fresh** `idle = new AbortController()` and fresh `connect = watch(connectMs)` for this attempt.
    3. Calls `fetch(opts.url, { method: "POST", headers: opts.headers, body: JSON.stringify(opts.body), signal: AbortSignal.any([opts.signal, idle.signal]) })`:
       - If `fetch` throws `e`:
         - Clears `connect` timer.
         - If `idle.signal.aborted` → throw `idleError(connectMs)` (NOT retried).
         - If `opts.signal.aborted` → throw `e` (NOT retried).
         - Build redacted error: `const msg = redactSecret(e instanceof Error ? e.message : String(e), opts.apiKey);`
         - If `attempt < maxRetries && isRetryableNetworkError(e)`:
           - `delayMs = computeRetryDelay(attempt + 1, { baseDelayMs, maxDelayMs, random })`
           - Notify `onRetry` inside `try { ... } catch {}` with `{ attempt: attempt + 1, maxRetries, delayMs, reason: clip(msg.replace(/\s+/g, " ").trim() || "network error", 120) }`.
           - `await sleep(delayMs, opts.signal)`.
           - Continue loop!
         - Otherwise `throw new Error(msg)`.
    4. If `!res.ok`:
       - Read error body with `watch(idleMs)` (same abort & stall handling as before, redacting `opts.apiKey`).
       - If `opts.signal.aborted` → throw user abort (NOT retried).
       - Construct `err = httpError(res.status, text, res.status === 400 ? (opts.hint ?? "") : "")`.
       - If `isRetryableStatus(res.status) && attempt < maxRetries`:
         - `retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), now)`.
         - `delayMs = computeRetryDelay(attempt + 1, { retryAfterMs, baseDelayMs, maxDelayMs, random })`.
         - Notify `onRetry` inside `try { ... } catch {}` with `{ attempt: attempt + 1, maxRetries, delayMs, status: res.status, reason: \`HTTP \${res.status}\` }`.
         - `await sleep(delayMs, opts.signal)`.
         - Continue loop!
       - Otherwise `throw err` (preserving `err.status`, `err.body`, and `err.message` verbatim).
    5. If `!res.body` → `throw new Error("Stream closed with no data")` (NOT retried).
    6. Return `{ body: res.body, idle, idleError, watch, redact, idleMs, drainMs }`.
- All 4 protocol callers pass `retry: retryOf(cfg)` into `openSse`:
  - `src/provider.ts` (`streamChatCompletions`)
  - `src/adapters/anthropic.ts` (`streamAnthropic`)
  - `src/adapters/responses.ts` (`streamResponses`)
  - `src/adapters/gemini.ts` (`streamGemini`)

### 3.3 Agent Event & UI Integration (`src/agent.ts`, `src/index.ts`, `.env.example`)

- `src/agent.ts`:
  - Add union member to `AgentEvent`:
    ```ts
    | { type: "retry"; attempt: number; maxRetries: number; delayMs: number; status?: number; reason: string }
    ```
- `src/index.ts`:
  - Parse in `settingsOf(env)`:
    - `maxRetries: int("MAX_RETRIES", 0)`
    - `retryBaseDelayMs: int("RETRY_BASE_MS", 0)`
    - `retryMaxDelayMs: int("RETRY_MAX_MS", 0)`
    - Error format matches existing `int()`: `${name} must be an integer >= 0 (got "${v}")`.
  - Wire `cfg.onRetry = (info) => agent.emit({ type: "retry", ...info })` once `agent` is created (subagents inherit `cfg` via `{ ...cfg, model }`).
  - Handle `case "retry":` in `onEvent`:
    - Formats wait as `${(e.delayMs / 1000).toFixed(1)}s` when `e.delayMs >= 1000`, else `${e.delayMs}ms`.
    - Builds single-line status: `retrying (${e.attempt}/${e.maxRetries}) in ${wait} — ${clean(e.reason)}`.
    - Updates `term?.setActivity(msg)` and prints `section(theme.dim(msg, color))`.
    - On `case "text":` / `case "tool_start":`, restores `term?.setActivity("Thinking")` (or tool activity) if a retry activity was shown.
- `.env.example`:
  - Document optional `MAX_RETRIES`, `RETRY_BASE_MS`, `RETRY_MAX_MS` with defaults and `0` to disable.

## 4. Security & Edge Cases

1. **API key redaction**: Both the `RetryInfo.reason` emitted to the UI and the final thrown `Error` pass through `redactSecret(..., opts.apiKey)`. A router or proxy echoing the key in a network error or 429/503 body never leaks it.
2. **`Retry-After` DoS guard**: A malicious or misconfigured router sending `Retry-After: 99999999` or a far-future HTTP-date is always clamped to `maxDelayMs` (default `30_000` ms).
3. **Timer & listener hygiene**: Every attempt creates a fresh `AbortController` and clears its connect/error-body timers in `finally`. `sleepAbortable` removes its `"abort"` event listener on normal completion and clears its `setTimeout` on abort.
4. **Callback isolation**: If `onRetry` throws synchronously, the exception is caught and ignored so a UI bug never aborts a valid retry.
5. **Interaction with `onModelError` (reactive recovery)**:
   - `400` and `413` are NOT retryable in `openSse`, so overflow compaction and reasoning-strip recovery in `agent.ts` trigger immediately with zero extra delay.
   - `429` IS retried in `openSse` up to `maxRetries` times; if all retries still return `429`, the final `HTTP 429` error surfaces to `onModelError`, where `isContextOverflowError` returns `false` (rate limits still never trigger compaction).
   - **Existing test update (coordinator-approved)**: `test/context-resilience-e2e.test.ts` ("a rate-limit answer with an overflow wording never compacts") uses a fake server that returns `429` only on `n === 1` and `200` on `n === 2` while asserting `expect(bodies).toHaveLength(1)` under default env. Because transient `429` retry is now enabled by default (`MAX_RETRIES=3`), that test's fake server must pass `MAX_RETRIES: "0"` (or return `429` on every request with `RETRY_BASE_MS: "0"`), preserving its exact invariant that `429` never triggers compaction. Passing `MAX_RETRIES: "0"` keeps it fast and preserves `expect(bodies).toHaveLength(1)`.
6. **Stalled error body on retryable status**: If a `503` response's error body stalls and triggers `idle`, `res.text()` falls back to `"(error body stalled or unreadable)"` and the attempt can still cleanly retry (using a fresh `idle` controller on the next attempt!). If the user aborts while reading a `503` error body, the abort immediately propagates with no retry.

## 5. Files & Slices

1. **Slice 1 (`src/retry.ts`)**: Pure retry policy module (`isRetryableStatus`, `parseRetryAfter`, `computeRetryDelay`, `sleepAbortable`, `isRetryableNetworkError`, constants & types).
2. **Slice 2 (`src/provider.ts`, `src/adapters/anthropic.ts`, `src/adapters/responses.ts`, `src/adapters/gemini.ts`)**: `ProviderConfig` retry fields, `retryOf`, retry loop in `openSse`, wired into all 4 protocol streams.
3. **Slice 3 (`src/agent.ts`, `src/index.ts`, `.env.example`, `test/context-resilience-e2e.test.ts`)**: `AgentEvent` `"retry"`, env parsing (`MAX_RETRIES`, `RETRY_BASE_MS`, `RETRY_MAX_MS`), `cfg.onRetry` wiring + UI rendering, `.env.example` docs, and `MAX_RETRIES: "0"` in the 429 no-compaction E2E test.

## 6. Test Plan

- **Public tests (`test/provider-retry.test.ts`, written black-box by Coordinator from this plan)**:
  - **L1 contract basics**: `isRetryableStatus` classification; `parseRetryAfter` delta-seconds and HTTP-date; `computeRetryDelay` exponential backoff + jitter bounds + `Retry-After` override; `openSse` / `createProvider` retries transient 429/502/503/504/529/408 and succeeds; `maxRetries: 0` disables retries; `loadConfig` parses `MAX_RETRIES`/`RETRY_BASE_MS`/`RETRY_MAX_MS`.
  - **L2 format and framing**: `Retry-After` decimals (`"1.5"`), `"0"`, whitespace, past HTTP-date (`0`ms), invalid values (`"-5"`, `"5s"`, `"abc"`, `"1e5"`); `Retry-After` clamped to `maxDelayMs`; `computeRetryDelay` with `cap < base` and `base = 0`; retry works identically across all 4 protocols (`chat-completions`, `anthropic`, `responses`, `gemini`).
  - **L3 errors and recovery**: Non-retryable statuses (`400`, `401`, `403`, `404`, `413`, `422`, `500`) fail on attempt 1 with zero retries; exhausted retries throw the last `httpError` with `.status` and `.body` intact; `connectTimeoutMs` timeout is NOT retried; mid-stream stall/cutoff/error event after `200` is NOT retried; transient network error (`ECONNREFUSED` / dropped socket) retries and succeeds or fails after `maxRetries`; invalid env vars (`MAX_RETRIES=-1`, `RETRY_BASE_MS=abc`, `RETRY_MAX_MS=1.5`) fail `loadConfig` cleanly.
  - **L4 real-world edges**: Abort during backoff sleep cancels immediately without firing next request; pre-aborted signal makes zero requests; `apiKey` echoed in 429/503 body or network error is redacted in both `onRetry.reason` and final error; throwing `onRetry` callback never breaks retry; stalled 503 error body still retries cleanly with a fresh `idle` controller; REPL E2E test shows dim `retrying (1/3) ...` line and recovers with the final answer.
- **Hidden holdout tests** (kept outside PR branch during implementation): Additional black-box edge cases covering jitter distribution, listener leak checks, subagent retry inheritance, live `cfg.maxRetries` mutation, concurrent streams, and error-status transition sequences (`503 → 401` stops immediately on `401`).

## 7. Resolved Design Decisions

- **Default `MAX_RETRIES = 3`, `RETRY_BASE_MS = 500`, `RETRY_MAX_MS = 30000`**: Enabled out of the box so users survive transient rate limits and gateway blips automatically; `MAX_RETRIES=0` opts out cleanly.
- **500 is not retried**: Prevents masking deterministic router/schema bugs and preserves existing `repl.test.ts` / `provider.test.ts` error expectations.
- **Retry lives in `openSse`, not `agent.ts`**: Keeps all 4 protocols uniform, guarantees zero retries after response headers arrive (zero duplicate streamed text), and keeps `ProviderEvent` backward-compatible.
