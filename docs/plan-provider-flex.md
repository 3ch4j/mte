# Plan: Provider Extras (`EXTRA_HEADERS`, `EXTRA_BODY`, `profile.extraBody`) (`feat/provider-flex`)

> **Status:** **SIGNED OFF** (including §8 doc edits: `CLAUDE.md`, `docs/architecture.md`, `docs/roadmap.md`).
> **Target branch:** `feat/provider-flex` branched fresh from `origin/main` (`63792e1`).
> **Read first:** `CLAUDE.md`, `docs/architecture.md` §1 and §8, `docs/plan-reasoning.md` (line 119: merge order), `src/provider.ts`, `src/providers.ts`, `src/index.ts`, `src/ui.ts`.

---

## 1. Goal

mte talks to any OpenAI-compatible router. Two settings let the user add what a router needs without a code change:

- **Extra HTTP headers:**
  - `.env` / `--config` mode: `EXTRA_HEADERS` (JSON object, header name → string value).
  - Profile mode (`~/.mte/providers.json`): already supported via `profile.headers`.
- **Extra top-level body fields:**
  - `.env` / `--config` mode: `EXTRA_BODY` (JSON object).
  - Profile mode (`~/.mte/providers.json`): new per-profile `extraBody` field, exposed in `mte providers add/edit --extra-body`, `mte providers show` (keys only), and `/providers` TUI add/edit forms.
  - `null` drops a default field (e.g. `stream_options`, `max_tokens`).

Main use case: pin the upstream provider on OpenRouter (`provider.order`, `allow_fallbacks: false`) per profile or via `.env`, without leaking OpenRouter-specific fields when switching `/providers` to OpenAI or DeepSeek.

## 2. Out of Scope

- Per-model extras, and any `/extra` slash command.
- Deep merge. The body merge is top-level (shallow) only.
- Schema checks of router-specific fields (e.g. OpenRouter's `provider` object). The router validates them.
- Per-provider branches (`if openrouter …`). The feature is provider-agnostic.
- Retry or backoff.
- Any change to `src/reasoning.ts` (formats, replay rules).
- Showing extras in the banner, status line, `/thinking`, or debug output.
- Translating `max_tokens` to `max_completion_tokens`, or any other field translation.
- Multi-line JSON values in `.env`. The documented form is one line.
- Changing `buildAuthHeaders()` precedence or `completionsUrl()` (both already live on `main` from PR #42).

## 3. Current State (checked on `origin/main` `63792e1`)

- `completionsUrl()` (`src/provider.ts:132-139`) is **already implemented** (strips trailing `/`, drops one trailing `/chat/completions`, appends `/chat/completions`, preserves query string). Edge-case coverage stays verified in tests.
- `src/providers.ts` is **already implemented**: `ProviderProfile` has `headers?: Record<string, string>`, `authHeader`, `authScheme`; `validateProfile()` validates header names (RFC 9110 token, forbids `Content-Length`/`Transfer-Encoding`, rejects case-insensitive duplicates) and values (printable ASCII + tab); `buildAuthHeaders()` merges `defaults → cfg.headers → cfg.extraHeaders → authHeader` (case-insensitively, auth wins).
- `src/index.ts` has two config modes:
  - `mode: "profile"` (`loadProfileConfig(env, profile)`): router-specific settings come strictly from the active `ProviderProfile`; `.env` only supplies session-wide settings via `settingsOf(env)`.
  - `mode: "env"` (`loadConfig(env)`, also used for `--config`): router-specific settings come from `.env`.
  - `/providers` switches the active profile in-place on `cfg` (lines 1014-1019).
- `createProvider()` (`src/provider.ts:305-340`) already accepts `extraHeaders` and passes `cfg` to `buildAuthHeaders(cfg, { "Content-Type": "application/json" })`. `listModels()` also uses `buildAuthHeaders(cfg, { Accept: "application/json" })`. `extraBody` does not exist yet.

## 4. Exact Contract

### 4.1 Mode Separation & Precedence

- **Router-specific separation:**
  - In **`profile` mode** (active profile in `~/.mte/providers.json`): `cfg.extraHeaders` comes strictly from `profile.headers`, and `cfg.extraBody` comes strictly from `profile.extraBody`. Any `EXTRA_HEADERS` / `EXTRA_BODY` in `.env` are ignored (same rule as `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `REASONING_FORMAT`).
  - In **`env` / `--config` mode**: `cfg.extraHeaders` comes from `EXTRA_HEADERS`, and `cfg.extraBody` comes from `EXTRA_BODY` in mte's `.env` (read via `parseEnv`, never `process.env`).
  - Switching profiles via `/providers` updates both `cfg.extraHeaders` and `cfg.extraBody` in-place (clearing them when the new profile does not set them).
- **Header precedence (`buildAuthHeaders` unchanged):**
  - Order stays `defaults` (`Content-Type` / `Accept`) → `cfg.headers` → `cfg.extraHeaders` → `authHeader` (case-insensitive replacement; `authHeader` wins when `apiKey` is non-empty).
  - In `.env` mode, to supply a custom `Authorization` header via `EXTRA_HEADERS`, leave `OPENAI_API_KEY` empty.
  - `cfg.extraHeaders` continues to apply to both `POST /chat/completions` and `GET /models` via `buildAuthHeaders()`.

### 4.2 `EXTRA_HEADERS` (`.env` / `--config` mode, parsed in `loadConfig`)

- Value: one JSON object, header name → string value. Example: `EXTRA_HEADERS='{"api-key":"k-123","X-Org":"acme"}'`.
- Unset, blank, or `{}`: no extra headers.
- Empty string header value is allowed.
- Startup errors (exit 1 through `die()`):

| Case | Message |
|---|---|
| Not JSON | `EXTRA_HEADERS is not valid JSON (quote the value with single quotes, see .env.example)` |
| Not a JSON object (array, string, number, boolean, null) | `EXTRA_HEADERS must be a JSON object of header names and string values` |
| A value is not a string | `EXTRA_HEADERS value for "<name>" must be a string` |
| A name is not an HTTP token (space, colon, empty, non-ASCII) | `EXTRA_HEADERS name "<name>" is not a valid HTTP header name` |
| `Content-Length` or `Transfer-Encoding` (any case) | `EXTRA_HEADERS cannot set "<name>": the HTTP client sets it` |
| Two names equal ignoring case | `EXTRA_HEADERS sets "<name>" more than once` |
| A value has a character outside printable ASCII and tab | `EXTRA_HEADERS value for "<name>" must be plain ASCII text` |

### 4.3 `EXTRA_BODY` (`.env`) and `profile.extraBody` (`providers.json`)

- Value: one JSON object. Top-level keys merge into the `POST /chat/completions` request body.
  Example: `EXTRA_BODY='{"top_p":0.9,"max_tokens":8192,"provider":{"order":["<provider-slug>"],"allow_fallbacks":false}}'`.
- Unset, blank, or `{}`: nothing.
- Merge order per request in `createProvider`:
  1. Defaults: `model`, `messages`, `tools` (only when non-empty), `max_tokens` (`MAX_TOKENS`, 64000), `stream: true`, `stream_options: { include_usage: true }`.
  2. `cfg.extraBody` keys (shallow). Each key replaces the same key from step 1, unless the key is owned.
  3. `bodyFor(format, level)`, only when `/thinking` level is set (not `default`). It wins its own keys. At level `default` it adds nothing, so `extraBody` controls `reasoning_effort`, `reasoning`, or `thinking`.
- Shallow merge: a nested object replaces the whole value of its top-level key.
- `null` drops the key from the body (e.g. `stream_options: null` or `max_tokens: null`). A `null` for a key not present in the body sends nothing. Note: dropping `stream_options` stops usage chunks, so `src/context.ts` falls back to estimates.
- Owned keys `model`, `messages`, `tools`, and `stream` (plus protocol-specific owned keys: `system` on `anthropic`; `input`, `store`, `instructions` on `responses`; `contents`, `systemInstruction` on `gemini`) are rejected upfront per protocol at startup / profile validation (`ownedBodyFor(protocol)`). Every adapter also skips them defensively so a direct call cannot override them.
- Native endpoints (`anthropic`, `responses`, `gemini`, merged from #51/#52): all four protocols share `buildAuthHeaders`, `applyExtraBody`, and `extraSettingsHint`. On `gemini`, `extraBody` remains a strict shallow top-level merge; when `/thinking` is active (not `default`), `thinkingConfig` is overlaid onto `body.generationConfig` so `/thinking` still wins.
- Keys `__proto__` and `""` are rejected (using `Object.prototype.hasOwnProperty` / `Object.keys` / `Object.entries` + raw JSON check for `"__proto__"` so prototype assignment never silently swallows the key).
- Values can be any JSON. Nested objects and Unicode pass through unchanged.
- `cleanProfile()` in `src/providers.ts` keeps `extraBody` whenever it has at least one own key (preserving keys whose value is `null`!) and omits `extraBody` when empty/undefined.
- Startup / parse errors (`.env` mode, exit 1):

| Case | Message |
|---|---|
| Not JSON | `EXTRA_BODY is not valid JSON (quote the value with single quotes, see .env.example)` |
| Not a JSON object | `EXTRA_BODY must be a JSON object` |
| Owned key `<key>` | `EXTRA_BODY cannot set "<key>": mte sets it on every request` |
| `__proto__` or `""` | `EXTRA_BODY key "<key>" is not allowed` |

- Profile validation errors (`validateProfile` in `src/providers.ts`): same rules (must be plain JSON object, no owned keys, no `__proto__` or `""`), one-line error naming at most the key, never values.

**Error text rules (both variables and profile validation):**
- One line. Names the variable/field and, at most, one key or header name. Never echoes a value.
- The JSON parser's own message is never echoed (engines may quote input tokens).

**`.env` quoting** (documented in `.env.example`, verified with `node:util` `parseEnv`):
- Single quotes keep the JSON verbatim, `#` included.
- Unquoted `#` starts a comment and truncates the value → startup error names the variable.
- Double quotes preserve backslashes, so JSON containing `"` cannot be double-quoted.
- A `'` inside a JSON string: write `\u0027` (or wrap in backticks).

### 4.4 CLI & TUI Exposure (`providers`)

- **CLI (`mte providers add` / `mte providers edit`):**
  - New flag `--extra-body <json>` (in `parseProviderArgs` and `PROVIDERS_USAGE`).
  - Passing `""` or `"{}"` clears `extraBody` on `edit` (and is a no-op on `add`).
  - Invalid JSON or invalid keys fail with a single-line error naming at most the key, never values.
- **`mte providers show` (`formatProviderDetail` in `src/ui.ts`):**
  - When `profile.extraBody` is non-empty, prints key names only (e.g. `extraBody: max_tokens, provider`), never values.
- **TUI (`/providers add` / `/providers edit` in `src/index.ts`):**
  - Adds a prompt for `Extra body JSON` (optional; Enter keeps current on edit / skips on add; `{}` or `clear` / empty-when-explicitly-cleared — specifically: empty Enter keeps current on edit, `{}` clears it; on add, empty Enter skips).
  - Validates with `parseExtraBody()` and re-prompts with a one-line error if invalid (never echoing values).

### 4.5 Security

- `EXTRA_HEADERS`, `EXTRA_BODY`, and `profile.extraBody` follow the same protection rules as `OPENAI_API_KEY`:
  - Read only from mte's config file / `providers.json`, never from or copied into `process.env` (`childEnv()` never passes them to shell children).
  - Values are never printed: not in banner, status line, `/thinking`, `mte providers show`, error text, or the HTTP 400 hint.
  - `0600` permission checks already cover `.env` and `providers.json`.
  - `--setup` preserves `EXTRA_HEADERS` and `EXTRA_BODY` lines in `.env` byte-for-byte.

### 4.6 HTTP 400 Hint

On HTTP 400, when `cfg.extraBody` or `cfg.extraHeaders` has keys, append to `err.message` (never to `err.body`, so `isContextOverflowError` / `isReasoningRejectError` still read only the router's raw body):
` (extra settings may be the cause: extraBody keys <k1>, <k2>; extraHeaders names <h1>)`
- Each segment appears only when non-empty.
- Shows names/keys only, never values.
- Silent when neither is set or when status ≠ 400.
- Existing `reasoningHint` stays unchanged (both hints can appear if both were sent).

## 5. Files and Slices

| File | Change |
|---|---|
| `src/provider.ts` | Add `OWNED_BODY`, `parseExtraHeaders()`, `parseExtraBody()`, `validateExtraBody()` (pure, exported). Extend `createProvider` cfg with `extraBody?: Record<string, unknown>`, apply merge order §4.3, add 400 hint §4.6. |
| `src/providers.ts` | Add `extraBody?: Record<string, unknown>` to `ProviderProfile`, validate in `validateProfile()`, preserve in `cleanProfile()` (including `null`-valued keys). |
| `src/index.ts` | Parse `EXTRA_HEADERS` & `EXTRA_BODY` in `loadConfig()`; wire `profile.extraBody` in `loadProfileConfig()`, `withFields()`, `/providers` live switch, `mte providers add/edit` (`--extra-body`), and `/providers` TUI add/edit forms. |
| `src/ui.ts` | Display `extraBody` key names only in `formatProviderDetail()`. |
| `test/provider-flex.test.ts` | NEW. L1–L4 tests covering `.env` mode, `profile` mode, CLI/TUI validation, merge order, `null` drop, owned keys, URL edges, 400 hint, security/redaction. |
| `.env.example` | Commented `EXTRA_HEADERS` / `EXTRA_BODY` examples and quoting note. |
| `README.md` | Document `EXTRA_HEADERS`, `EXTRA_BODY`, and `--extra-body`. |
| `CLAUDE.md` | §8 signed-off exception line under Conventions. |
| `docs/architecture.md` | §8 signed-off updates to §1 and §8. |
| `docs/roadmap.md` | §8 signed-off Step entry for `feat/provider-flex`. |

Not changed: `src/reasoning.ts`, `src/agent.ts`, `src/term.ts`, `buildAuthHeaders()` precedence, `completionsUrl()`.

Slices:
1. **Parsers & `createProvider` merge + 400 hint** (`src/provider.ts`).
2. **Profile schema & validation** (`src/providers.ts`) + `formatProviderDetail` (`src/ui.ts`).
3. **Config wiring, live `/providers` switch, CLI `--extra-body` & TUI prompt** (`src/index.ts`).
4. **Tests (`test/provider-flex.test.ts`), mutation check, and docs** (`.env.example`, `README.md`, `CLAUDE.md`, `docs/architecture.md`, `docs/roadmap.md`).

## 6. Test Plan (`test/provider-flex.test.ts`)

Uses a local `Bun.serve` fake (no real router calls):

- **L1 contract basics:**
  - `.env` mode: `EXTRA_HEADERS` and `EXTRA_BODY` reach the server; nested objects arrive unchanged; no extras leaves body/headers identical to today.
  - `profile` mode: `profile.extraBody` reaches the server; `.env` `EXTRA_HEADERS`/`EXTRA_BODY` are ignored when a profile is active.
  - Switching `/providers` updates `cfg.extraBody` and `cfg.extraHeaders` (and clears them when the target profile has none).
- **L2 format & framing:**
  - Single-quoted `EXTRA_BODY` with `#`, nested JSON, Vietnamese text, emoji; `\u0027` and backtick forms; unquoted `#` fails naming `EXTRA_BODY`.
  - Blank, whitespace-only, and `{}` are no-ops.
  - `completionsUrl()` wire checks (trailing `/`, `/chat/completions`, query string `?api-version=...`, bare host).
  - `providers.json` round-trip preserves `extraBody` including `null`-valued keys (`stream_options: null`).
- **L3 errors & security:**
  - Every row of both error tables; one-line message naming variable/key only, never echoing secret values (e.g. `sk-SECRET-VALUE-42`).
  - Non-object JSON, non-string header values, non-ASCII / control chars in header values, `Content-Length`/`Transfer-Encoding` (any case), case-insensitive duplicate headers.
  - Owned keys (`model`, `messages`, `tools`, `stream`) rejected by `loadConfig` and `validateProfile`, and skipped defensively in `createProvider`.
  - `__proto__` and `""` rejected (including raw `"__proto__"` in JSON).
  - `process.env` untouched after `loadConfig`.
  - `formatProviderDetail` prints `extraBody` keys only, never values.
- **L4 real-world edges:**
  - `stream_options: null` and `max_tokens: null` drop those keys; `max_tokens: 8192` overrides 64000; `null` for unknown key sends nothing.
  - `OPENAI_API_KEY` empty + `EXTRA_HEADERS='{"authorization":"Token abc"}'` sends `Authorization: Token abc`. When `OPENAI_API_KEY` is set, `buildAuthHeaders` keeps `authHeader` winning.
  - Extras apply across multiple consecutive requests; `extraHeaders` also sent on `GET /models`.
  - Reasoning interplay: `format: openai`, level `high` + `extraBody.reasoning_effort: "low"` → `"high"`; level `default` → `"low"`.
  - Shallow merge: `extraBody.provider` replaces whole object.
  - HTTP 400 with extras: `err.message` adds names-only hint (no values); `err.body` stays raw router body; no hint without extras or on non-400.

## 7. Verification Before Merge

- `bun test` three times, all green, no skipped tests.
- `bun run typecheck` passes.
- Mutation check catches all non-equivalent mutants (missing merge, wrong merge order, `null` not dropped, owned keys not guarded, `__proto__` not rejected, value leaked in error/hint/show, `.env` leaking into profile mode, `process.env` polluted).

## 8. Signed-Off Doc Changes

- **`CLAUDE.md` (Conventions):** Add exception noting `EXTRA_HEADERS` / `EXTRA_BODY` (`.env`) and `profile.headers` / `profile.extraBody` (`providers.json`) may add headers or top-level body keys; `model`, `messages`, `tools`, and `stream` stay owned by mte.
- **`docs/architecture.md` (§1, §8):** Document `extraBody` merge order (`defaults → extraBody → bodyFor`), `null` drop, owned keys, mode separation, `EXTRA_HEADERS`/`EXTRA_BODY` env vars and error rules, and `ProviderProfile.extraBody`.
- **`docs/roadmap.md`:** Add `feat/provider-flex` step entry.

## 9. Resolved Decisions

| ID | Decision | Resolution |
|---|---|---|
| D1 | Scope vs `main` (`63792e1`) | Both `.env` (`EXTRA_HEADERS`, `EXTRA_BODY`) and per-profile `extraBody` in `providers.json`. `completionsUrl()` is already on `main`. |
| D2 | Mode precedence (`profile` vs `.env`) | Strict router-specific separation: `profile` mode uses only `profile.headers` & `profile.extraBody`; `.env` extras apply only in `env` / `--config` mode. |
| D3 | Header precedence (`Authorization` vs `EXTRA_HEADERS`) | Keep `buildAuthHeaders()` unchanged (`authHeader` wins; leave `OPENAI_API_KEY` empty in `.env` mode to set custom `Authorization`). Applies to both `GET /models` and `POST /chat/completions`. |
| D4 | `extraBody` contract & field name | Shallow merge `defaults → extraBody → bodyFor`, `null` drops keys (`stream_options`, `max_tokens`), owned keys (`model`, `messages`, `tools`, `stream`) + `__proto__` + `""` rejected. Field name in `providers.json`: `extraBody`. |
| D5 | CLI / TUI / `show` exposure | Full support: CLI `--extra-body '<json>'`, `mte providers show` (keys only), and TUI `/providers add/edit` JSON prompt. |
| D6 | HTTP 400 hint | Yes — names only in `err.message`, never values, never mutating `err.body`. |
| D7 | Branch & §8 sign-off | Fresh `feat/provider-flex` branch from `main` (`63792e1`); plan and §8 doc edits signed off. |
