# Plan: Flex Context — auto-detect model context window from the router (`feat/flex-context`)

> **Status:** approved by the owner. The owner also signed off on the `CLAUDE.md` and `docs/architecture.md`
> edits in §8 for this feature alone.
> **Branch:** `feat/flex-context` (branched off `feat/flex-model`, or `main` once `feat/flex-model` is merged).
> **Read first:** `CLAUDE.md`, `docs/architecture.md` §1, §5, §7c, §8, `docs/plan-flex-model.md`, `src/provider.ts`, `src/context.ts`, `src/index.ts`, `src/term.ts`, `src/ui.ts`.

---

## 1. Goal

Models served by the same router can have wildly different context windows (e.g. 32k, 128k, 200k, 1M, 2M). Today mte assumes one static `CONTEXT_WINDOW` (default `128_000`) for every model, so a 1M-context model prunes at 76.8k and compacts at 102.4k, while a 32k model overflows before compaction ever triggers.

With Flex Context:
- `listModels` parses the model's context window from the router's `GET /models` metadata whenever the router reports one.
- Leaving `CONTEXT_WINDOW` unset in `.env` enables automatic per-model context detection (falling back to `128_000` when the router omits it); setting `CONTEXT_WINDOW` in `.env` remains a hard override.
- Switching models via `/model` or starting with `MODEL=` already configured updates the active context limit, `ContextTracker`, prune/compact thresholds, and the status-bar meter live.
- `/context` lets the user inspect the active limit and source (`router`, `env`, `manual`, `default`), override it for the current session (`/context 1m`, `/context 200k`, `/context 131072`), or return to auto-detection (`/context auto`).

---

## 2. Out of Scope

- Hardcoded model-name lookup tables or regex matching (e.g. guessing 1M from `"gemini"` or `"gpt-4.1"`). Router metadata only, keeping mte router-agnostic.
- Writing `CONTEXT_WINDOW` back to `.env`. `/context` is session-only; `.env` is only edited by the user.
- Dynamic `max_tokens` (output ceiling) adjustment from router metadata. `MAX_TOKENS` in `src/provider.ts` stays `64_000` for now.
- Per-model secondary endpoints outside OpenAI-compatible `GET /models` (e.g. Ollama `/api/show` or llama.cpp `/props`).
- Pricing, tool-calling capability flags, or vision flags from `/models`.
- New dependencies.

---

## 3. Exact Contract

### 3.1 `ModelInfo` and `extractContextWindow` (`src/provider.ts`)

```ts
export type ModelInfo = {
  id: string;
  ownedBy?: string;
  contextWindow?: number;
};

export function extractContextWindow(item: unknown): number | undefined;
```

- `extractContextWindow(item)` inspects an item from `GET /models` and returns the first valid positive safe integer (`typeof v === "number" && Number.isSafeInteger(v) && v >= 1`) found in this exact priority order:
  1. `item.context_length` (OpenRouter, Together, Fireworks, DeepInfra, 9router, Ollama-compat)
  2. `item.context_window` (Groq, OpenAI-compat gateways)
  3. `item.max_model_len` (vLLM, SGLang, TGI)
  4. `item.max_context_length` (LM Studio, custom routers)
  5. `item.max_input_tokens` (LiteLLM, Anthropic-compat)
  6. `item.input_token_limit` (Gemini / Google OpenAI-compat)
  7. `item.top_provider?.context_length` (OpenRouter nested fallback)
  8. `item.limits?.context` (aggregator gateways)
  9. `item.meta?.n_ctx_train` (llama.cpp `/v1/models`)
- **Explicitly ignored fields:** `max_tokens`, `max_output_tokens`, `max_completion_tokens`, `output_token_limit` (these represent output limits, not context windows).
- Invalid values (`0`, negative numbers, floats, `NaN`, `Infinity`, strings, booleans, `null`, objects) are skipped and lookup continues to the next candidate field.
- In `listModels`, each valid item attaches `contextWindow` when `extractContextWindow(item)` returns a number (omitted otherwise). Existing deduplication (first occurrence wins) and pagination rules are unchanged.

### 3.2 `ContextTracker`, `parseContextWindow`, and `fmtTokens` (`src/context.ts`, `src/term.ts`)

- `DEFAULT_CONTEXT_WINDOW = 128_000` (exported from `src/context.ts`).
- `ContextTracker` gains `setLimit(contextWindow: number): void`:
  - Updates the tracker's active `limit` in place (only when `Number.isSafeInteger(contextWindow) && contextWindow >= 1`).
  - Does **not** clear `last` usage: changing the ceiling updates `limit` and `percent` on the next `status()` call without discarding the router's reported token count.
- `parseContextWindow(input: string): number | null` (pure, exported from `src/context.ts`):
  - Trims and lowercases `input`.
  - Accepts:
    - Plain positive integer: `/^\d+$/` (e.g. `128000`, `1048576`).
    - Shorthand with `k` or `m`: `/^(\d+(?:\.\d+)?)(k|m)$/` (`k` = × `1_000`, `m` = × `1_000_000`, rounded with `Math.round`; e.g. `128k` → `128_000`, `1m` → `1_000_000`, `1.5m` → `1_500_000`).
  - Returns the integer if `Number.isSafeInteger(n) && n >= 1`, otherwise `null` (rejects `0`, `0k`, negatives, scientific notation `1e6`, unknown units `128gb`, whitespace, garbage).
- `fmtTokens(n: number): string` (exported from `src/context.ts`, reused by `src/term.ts` and `src/index.ts`):
  - `n < 1_000` → `String(Math.round(n))` (e.g. `512`).
  - `1_000 <= n < 1_000_000` → `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k` (e.g. `128k`, `131.1k`, `200k`).
  - `n >= 1_000_000` → `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M` (e.g. `1M`, `1.05M`, `1.5M`, `2M`).

### 3.3 Config & Precedence (`src/index.ts`, `.env.example`)

- `loadConfig(env)` returns:
  - `contextWindowOverride: int("CONTEXT_WINDOW", 1)` (`number | undefined`).
  - `contextWindow: contextWindowOverride ?? DEFAULT_CONTEXT_WINDOW`.
- In `.env.example`, `CONTEXT_WINDOW` is commented out (`# CONTEXT_WINDOW=128000`) with a comment explaining that leaving it unset auto-detects the limit from `/models` (defaulting to `128000` if omitted), while setting it pins a hard override.
- Runtime context source: `type ContextSource = "env" | "manual" | "router" | "default"`.
- Precedence rules:
  1. **`manual`** (`/context <value>`): active for the rest of the session until `/context auto` (persists across `/model` switches).
  2. **`env`** (`CONTEXT_WINDOW` set in `.env`): hard override at startup and across `/model` switches until `/context <value>` or `/context auto` is run in the session.
  3. **`router`**: active in auto mode when the current model has `contextWindow` in the in-memory model metadata cache (`Map<string, ModelInfo>`).
  4. **`default`**: `128_000` in auto mode when the router does not report a context window for the current model or `/models` has not succeeded.
- Every context change runs `applyContext(limit, source)`:
  - Updates `cfg.contextWindow = limit` and `contextSource = source`.
  - Calls `tracker.setLimit(limit)` and `setMeter()`.
  - `beforeModelCall` (prune at 60%, compact at 80%) and `/compact` immediately use the updated `cfg.contextWindow`.

### 3.4 Startup Background Detection & `/model` Integration (`src/index.ts`)

- **Startup with `cfg.model !== ""` and `contextSource !== "env"`:**
  - Fire a non-blocking background `listModels(cfg)` without delaying startup, the header, or the first prompt.
  - Capture a monotonic `contextGen` counter (and `startModel = cfg.model`).
  - When it resolves: populate `modelCache`. If `contextGen` is unchanged, `cfg.model === startModel`, and `contextSource === "default"`, resolve and apply the router's `contextWindow` (refreshing the status bar meter via `setMeter()`).
  - On any error (network, HTTP, invalid JSON, timeout, abort): swallow silently and keep `128_000` (`default`).
  - When `CONTEXT_WINDOW` is set in `.env` (`contextSource === "env"`), **no** background `/models` request is made at startup.
- **`/model` picker (`chooseModel`):**
  - After `listModels` succeeds, populate/refresh `modelCache`.
  - Picker item label: `${clean(m.id)} (${fmtTokens(m.contextWindow)})` when `m.contextWindow` is known, else `clean(m.id)`. The `value` stays `m.id` so selection and `saveModelToEnv` are unchanged.
  - Line-mode list: `1. <id> (<fmtTokens>)` when `m.contextWindow` is known, else `1. <id>`.
  - On selection (Enter): set `cfg.model`, resolve context (if in auto mode), save model to `.env`, and print:
    `model: <clean(picked)> (context: <fmtTokens(cfg.contextWindow)> <contextSource>)`
- **`/model <name>`:**
  - Set `cfg.model`, resolve context from `modelCache` (if in auto mode), save model to `.env`, and print:
    `model: <clean(cfg.model)> (context: <fmtTokens(cfg.contextWindow)> <contextSource>)`
  - If in auto mode and `cfg.model` is not yet in `modelCache`, fire a silent background `listModels(cfg)` guarded by `contextGen` to populate `modelCache` and apply the router limit if the user is still on `cfg.model` and still in auto mode.

### 3.5 `/context` Command (`src/ui.ts`, `src/index.ts`)

- `routeInput` accepts `/context` and `/context <one-token>` (same single-token rule as `/model`, `/thinking`, `/resume`; multi-word sentences like `/context is full` remain normal prompts).
- All user-visible strings are English:
  - **`/context` (no args)** — works even while busy:
    `context: <fmtTokens(used)>/<fmtTokens(limit)> (<percent>%) · limit: <limit> (<source>)`
  - **`/context <value>`** — works even while busy:
    - Valid (`parseContextWindow(args)` returns `n`): calls `applyContext(n, "manual")` and prints:
      `context: <fmtTokens(n)> (manual)`
    - Invalid: keeps current limit/source and prints:
      `context: invalid limit "<clean(args)>" (use a positive integer, e.g. 128000, 128k, 1m, or "auto")`
  - **`/context auto`**:
    - Clears any `manual` or `env` override for the current session.
    - If `cfg.model` is empty: applies `DEFAULT_CONTEXT_WINDOW` (`default`) and prints `context: 128k (default)`.
    - If `modelCache` already has `cfg.model`: applies `router` (if `contextWindow` present) or `default`, and prints `context: <fmtTokens(limit)> (<source>)`.
    - If `modelCache` does not have `cfg.model`:
      - If `busy`: applies `DEFAULT_CONTEXT_WINDOW` (`default`) and prints `context: 128k (default; model metadata unavailable while busy)`.
      - If idle: fetches `listModels(cfg, ctl.signal)` (with TUI spinner `Loading models` and Ctrl+C abort, identical to `/model`), populates `modelCache`, applies `router` or `default`, and prints `context: <fmtTokens(limit)> (<source>)` (printing a one-line warning if the fetch failed or was cancelled).

---

## 4. Config, Security, Edge Cases

- **No config leakage:** background `listModels` uses the exact same `cfg` (mte's own `.env`, never cwd `.env` or `process.env`) and same-origin pagination guard as `/model`.
- **Race conditions:** a monotonic `contextGen` counter ensures a slow background `listModels` from startup or an earlier `/model <name>` can never overwrite a later `/model`, `/context <value>`, or `/context auto`. Cache population still happens safely.
- **Shutdown safety:** background `listModels` is aborted on `shutdown()` (via a shared `AbortController`) so a hanging `/models` endpoint never delays process exit.
- **Sanitization:** every echoed `/context <arg>` value passes through `clean()`.
- **Router quirks:**
  - `max_tokens: 4096` in `/models` is ignored (never mistaken for a 4k context window).
  - Non-integer, zero, negative, or string values in context fields are ignored without crashing `listModels`.
  - Very large values (e.g. `2_000_000`, `10_000_000`) format cleanly as `2M`, `10M` in the status bar and picker without overflowing narrow terminals.
- **Switching from larger to smaller context:** switching from a 1M model to a 128k model mid-session immediately updates `tracker.setLimit(128_000)` and the status meter (which may jump to warn/error %); the very next `beforeModelCall` will prune/compact cleanly against the new 128k ceiling.
- **Backward compatibility:** existing configs with `CONTEXT_WINDOW=128000` set in `.env` continue to treat it as an explicit override (`env`) with zero surprise behavior change.

---

## 5. Files and Slices

| File | Change |
|---|---|
| `src/provider.ts` | Extend `ModelInfo` with `contextWindow?: number`, add exported `extractContextWindow`, wire into `listModels`. |
| `src/context.ts` | Add `DEFAULT_CONTEXT_WINDOW`, `parseContextWindow`, `fmtTokens`, and `ContextTracker.setLimit`. |
| `src/term.ts` | Import and reuse `fmtTokens` from `src/context.ts` so `1M` / `1.05M` render cleanly in `statusLine`. |
| `src/ui.ts` | Add `"context"` to `routeInput` (no args or single token). |
| `src/index.ts` | `loadConfig.contextWindowOverride`, `ContextSource`, `modelCache`, `applyContext`, `resolveModelContext`, background startup fetch (aborted on shutdown), picker/line-mode context badges, `/context` command handler. |
| `test/context-flex.test.ts` | NEW coordinator-style tests, L1–L4. |
| `test/context.test.ts`, `test/model-flex.test.ts`, `test/repl.test.ts` | Update only if any existing assertion checks the exact `/model` output line or `fmtTokens` `1000k` formatting. |
| `docs/plan-flex-context.md` | This plan. |
| `docs/architecture.md`, `CLAUDE.md` | Owner-approved contract updates (§8). |
| `.env.example`, `README.md` | Comment out `CONTEXT_WINDOW=128000` with auto-detect explanation; document `/context`. |

Slices, in order:
1. **Provider metadata (`src/provider.ts`)**: `extractContextWindow`, `ModelInfo.contextWindow`, `listModels` wiring + unit tests.
2. **Context engine & formatting (`src/context.ts`, `src/term.ts`)**: `DEFAULT_CONTEXT_WINDOW`, `parseContextWindow`, `fmtTokens` (with `M` support), `ContextTracker.setLimit` + unit tests.
3. **Command routing & REPL wiring (`src/ui.ts`, `src/index.ts`)**: `contextWindowOverride`, `modelCache`, `applyContext`, background startup fetch + shutdown abort, `/model` badges & resolution, `/context` command.
4. **Docs & full verification**: `.env.example`, `README.md`, `docs/architecture.md`, `CLAUDE.md`, `bun run typecheck`, `bun test` (3 runs), hidden holdout tests, mutation check.

---

## 6. Test Plan (`test/context-flex.test.ts`)

All network tests use a local `Bun.serve` fake; no real router is called.

- **L1 contract basics**
  - `extractContextWindow` reads each of the 9 supported fields in priority order and ignores `max_tokens` / `max_output_tokens` / `max_completion_tokens`.
  - `listModels` returns `contextWindow` on `ModelInfo` when present and omits it when absent.
  - `parseContextWindow` handles plain integers, `k`, `m`, decimals (`1.5m`), case-insensitivity.
  - `fmtTokens` formats `<1k`, `k`, and `M` (`512`, `128k`, `131.1k`, `1M`, `1.05M`, `2M`).
  - `ContextTracker.setLimit` updates `limit` and `percent` while preserving recorded `usage`.
  - `loadConfig` sets `contextWindowOverride = undefined` when `CONTEXT_WINDOW` is unset and `number` when set.
- **L2 format and framing**
  - `routeInput` parses `/context`, `/context 1m`, `/context auto`, and leaves `/context is big` as a prompt.
  - `statusLine` renders `12k/1M (1%)` and `900k/1M (90%)` with correct warn/error tone.
  - `/model` picker labels and line-mode output include `(<fmtTokens>)` when router reports context and omit it when absent.
  - Priority order when a router item has multiple fields (e.g. `context_length` + `max_model_len` + `top_provider.context_length`).
- **L3 errors and recovery**
  - `extractContextWindow` skips `0`, `-1`, `128.5`, `NaN`, `Infinity`, `"128000"`, `true`, `null`, `{}` and falls through to the next valid field.
  - `parseContextWindow` rejects `0`, `0k`, `-100`, `abc`, `1e6`, `128gb`, `1.2.3m`.
  - `/context invalid` prints the error line and keeps the previous limit and source.
  - Background startup `/models` returning HTTP 500 / invalid JSON / timeout fails silently and leaves `128_000` (`default`) intact.
  - `/context auto` when `/models` fails prints a warning and falls back to `128k (default)`.
- **L4 real-world edges**
  - Startup with `MODEL=big-1m` and unset `CONTEXT_WINDOW`: background `/models` resolves and updates limit to `1M` (`router`) without blocking startup; subsequent `beforeModelCall` does not prune at 100k tokens.
  - Startup with `MODEL=big-1m` and `CONTEXT_WINDOW=64000` in `.env`: no background `/models` request is sent; limit stays `64k` (`env`) even after `/model small-32k`.
  - Race condition: slow startup `/models` resolves *after* user runs `/context 256k` or `/model other` — cache is populated, but user's active override/model is NOT clobbered.
  - Switching mid-session from `1M` model to `32k` model via `/model` updates `tracker` and triggers prune/compact on the next turn.
  - `/context 500k` persists across `/model` switches until `/context auto` restores router detection.
  - `/context auto` works after an `env` override (session-only; `.env` is untouched).
  - Clean shutdown while background `/models` is still pending (never hangs exit).

---

## 7. Verification Before Merge

- `bun run typecheck`.
- `bun test` three consecutive runs, all green, logs inspected.
- Hidden holdout tests pass on the PR head commit.
- 100% non-equivalent mutants caught.
- Hand check in a real terminal: startup with `MODEL` + unset `CONTEXT_WINDOW`, `/model` picker showing context sizes, switching between 128k and 1M models, `/context`, `/context 200k`, `/context auto`.
- Pass evidence artifact per `CLAUDE.md`.

---

## 8. Doc Changes (requiring owner sign-off)

- `CLAUDE.md`: note that `listModels` also extracts optional `contextWindow` metadata from `/models`, and `CONTEXT_WINDOW` in `.env` is an optional override (unset = auto-detect from router, fallback `128_000`).
- `docs/architecture.md` §1: `ModelInfo.contextWindow` and `extractContextWindow` field list.
- `docs/architecture.md` §5: `ContextTracker.setLimit`, dynamic context budget.
- `docs/architecture.md` §7c: `fmtTokens` `M` suffix formatting, `/model` picker context badge.
- `docs/architecture.md` §8: `CONTEXT_WINDOW` optional override semantics, background startup detection, `/context` command.
- `.env.example`, `README.md`: comment out `CONTEXT_WINDOW=128000` and document auto-detect + `/context`.

---

## 9. Decisions

| ID | Question | Decision |
|---|---|---|
| D1 | Detection source: router `/models` only, or also a hardcoded model-name table? | Router `/models` metadata only; fallback to `128_000` when omitted. |
| D2 | Precedence between router metadata and `.env` `CONTEXT_WINDOW`? | `CONTEXT_WINDOW` in `.env` is a hard override; auto-detect runs when unset in `.env`. |
| D3 | Add `/context` command for inspection and session override? | Yes: `/context`, `/context <128k\|1m\|int>`, `/context auto`. |
| D4 | Startup when `MODEL=` is already set in `.env`? | Non-blocking background `GET /models` when in auto mode; silent fallback on error; skipped when `CONTEXT_WINDOW` is pinned in `.env`. |
| D5 | Does a manual `/context <value>` persist across `/model` switches? | Yes, until `/context auto` (mirrors `env` override predictability and is always shown in `/model` output). |
| D6 | Does `/context` write to `.env`? | No, session-only (like `/thinking`). |
