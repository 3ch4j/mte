# Architecture

## Directory structure

```
src/
├── index.ts        # entry point: CLI dispatch, startup wiring, TUI/line-mode loop, event rendering, transcript/session sync, shutdown
├── config.ts       # config loading/validation, --setup wizard, model persistence, resolveConfig, checkGit
├── commands.ts     # slash-command handlers, /providers TUI flows, /model, /thinking, /context, /tree, memory, skills, MCP, plugins
├── providers-cli.ts # `xlr providers ...` CLI subcommand and shared profile/draft-discovery helpers
├── print.ts        # headless print mode (`-p`/`--print`, `--json` NDJSON, shared redaction/ANSI streaming, signal cleanup, exit codes)
├── agent.ts        # agent loop, tool execution, steering, follow-up, abort, persistence/context hooks, read-only plan gate
├── provider.ts     # streaming transport + URL builders + legacy `listModels` / strict `discoverModels` for all 4 protocols; dispatch + chat-completions; shared credential redaction/segmented errors; `usage` on done
├── retry.ts        # pure provider retry/backoff policy (Retry-After parsing, delays, abortable sleep)
├── model-info.ts   # pure ModelInfo metadata parsing, discovery URL validation, effort options/labels, model display formatting
├── model-catalog.ts # per-session opted-in live model catalog (connection generations, coalescing, backoff, snapshots)
├── adapters/
│   ├── anthropic.ts # native POST /v1/messages: cache_control, thinking replay, effort-based thinking, segmented errors
│   ├── responses.ts # native POST /v1/responses: stateless input, encrypted reasoning replay, segmented errors
│   └── gemini.ts    # native :streamGenerateContent: thoughtSignature replay, thinkingLevel, schema sanitizing, segmented errors
├── context.ts      # token estimation/usage tracking (fingerprint-validated), split-turn structured & chunked distillation, effective/session cap, overflow & reasoning-rejection classification
├── transcript.ts   # editable live transcript (`transcript.json` + rollback + validation)
├── session.ts      # append-only tree JSONL sessions + shadow-index git snapshots
├── memory.ts       # dual-scope sharded memory (~/.xlr/memory/<encoded-cwd>/ + _global/) + index.md
├── tasks.ts        # structured task list state, formatting, and `.live/tasks.json` mirror
├── skills.ts       # dual-scope `SKILL.md` / `<name>.md` discovery, frontmatter parsing, prompt expansion, CRUD
├── trust.ts        # SHA-256 content-hash trust store (`~/.xlr/trusted.json`) for project plugins & MCP servers
├── plugins.ts      # local Bun TS/JS plugin tool loader (`~/.xlr/tools/`, `<cwd>/.xlr/tools/`)
├── mcp.ts          # zero-dep JSON-RPC 2.0 MCP client (stdio + Streamable HTTP, MCP Tools only, reconnect/close lifecycle)
├── subagent.ts     # sequential `research` / `worker` subagent runner + `.live/subagents/` transcripts
├── runtime.ts      # shared interactive/print session runtime: protected paths, secret scrubbing, tool merging, live artifacts, compaction/recovery hooks, subagent runner
├── prompt.ts       # buildSystem(): system.md + dynamic environment & AGENTS.md + memory & skills index
├── system.md       # fixed system prompt
├── reasoning.ts    # pure reasoning/thinking body fragments, streaming merge, replay sanitize and DeepSeek placeholders
├── providers.ts    # provider profiles: ~/.xlr/providers.json store, presets, validation, auth-header builder, masking, pure mutations, edit merge
├── ui.ts           # functions for the UI (input routing, formatting, clean()); pure except write/edit target resolution (reads the file system)
├── md.ts           # pure line-buffered streaming Markdown renderer for assistant replies
├── theme.ts        # monochrome fx-dark 256-color palette and activity shimmer helper (NO_COLOR aware)
├── term.ts         # TTY mode: bottom-pinned prompt bar, picker/prompt/approval/activity rows, context meter; pure functions + one screen controller
└── tools/
    ├── index.ts    # registry (11 built-in tools + dynamic plugin/MCP tools)
    ├── guard.ts    # Tool type, resolveIn(), realTargetIn() (which also enforces the protected paths), replaceFile(), isInside(), isProtectedReal(), clip(), cutAt(), str(), int(), childEnv(), spawnTool(): leaf module, imports no tool
    ├── read.ts
    ├── edit.ts     # replace exactly one place (exact, unique match)
    ├── write.ts
    ├── shell.ts    # real `bash -c --` on POSIX when bash exists; `bun exec --` (Bun Shell) fallback on Windows
    ├── search.ts   # git grep
    ├── glob.ts     # glob file listing inside cwd (read-only)
    ├── memory.ts   # list/read/save/update/delete/consolidate/search/recall sharded memory (project/global/all; sandboxed outside cwd)
    ├── task.ts     # set/update/clear session task list (auto-approved)
    ├── skill.ts    # list/read (auto-approved) and save/delete ([y/n] approval, alwaysable: false, blocked in /plan)
    ├── subagent.ts # invoke sequential `research` or `worker` subagents (max depth 1)
    └── web.ts      # fetch a URL + Tavily search; SSRF guard, HTML → text

scripts/
├── bench-baseline.ts          # offline deterministic baseline harness (loopback fake SSE, temp HOME, 30-run timing/byte report)
├── check-platform-coverage.ts # verify every platform-manifest test ran once and passed on all required OSes (CI)
├── check-repo-policy.ts       # zero-dep static repo policy checks (package, tracked secrets, focused tests, conflicts, platform manifest)
├── ci-smoke.ts                # out-of-repo CLI smoke test (entrypoint, providers presets, print mode vs fake SSE, .env isolation)
├── eval-context.ts            # thin CLI entrypoint (`bun run eval:context`)
├── migrate-mte-to-xlr.ts      # standalone one-time ~/.mte -> ~/.xlr migration (dry-run default, explicit --apply)
├── eval/                      # typed eval harness v2, synthetic suites, judge/baseline diff, JSON/HTML reports
└── hooks/
    ├── agent-hooks.ts          # agent lifecycle hooks (pre-tool/post-tool/stop) for `.agents/hooks.json`
    └── git-hooks.ts            # local pre-commit and pre-push hooks
```

Principle: one file does one job, no needless classes/abstractions, no dependencies beyond Bun and git.

---

## 1. Provider (`provider.ts` + `adapters/`)

Supports four streaming protocols, fixed per profile by `ProviderProfile.protocol`:

- **`chat-completions`** (default): OpenAI-compatible `POST {base}/chat/completions`.
- **`responses`**: OpenAI `POST {base}/responses`, strictly stateless (`store: false`, full `input` every turn).
- **`anthropic`**: Anthropic `POST {base}/messages`, with ephemeral prompt caching and signed thinking replay.
- **`gemini`**: Google native `POST {base}/models/<model>:streamGenerateContent?alt=sse`.

`src/provider.ts` owns the shared transport (`openSse`, the `lines()` SSE reader, timeouts, retries, HTTP errors, abort
handling), the URL builders (`completionsUrl`, `responsesUrl`, `anthropicMessagesUrl`, `geminiStreamUrl`, `modelsUrl`),
the legacy `listModels` and strict `discoverModels` catalog paths, and the shared credential-redaction helpers. Each native
adapter owns only its outbound translation and inbound SSE events; `chat-completions` stays in `provider.ts`. `createProvider`
reads `cfg.protocol` on **every** request, so a live `/providers use` takes effect on the next one; there is no per-model
auto-routing and no model-name inspection.

> Do not use `/v1/completions` (old API, no `messages` and no tool calling).

```ts
type Provider = (messages: Message[], tools: ToolSchema[], signal: AbortSignal)
  => AsyncGenerator<
    | { type: "text"; delta: string }
    | { type: "done"; message: AssistantMessage; finishReason: string | null; usage?: Usage }
  >;
// Usage = { prompt_tokens; completion_tokens; total_tokens?; cached_tokens? }
```

**Model list (`modelsUrl`, `listModels`)**

- `modelsUrl(baseUrl)` is pure: trim trailing `/` from the pathname, drop one trailing `/chat/completions`, `/responses` or
  `/messages`, append `/models` unless already there, and keep the query string. `http://h/v1/chat/completions?x=1` becomes
  `http://h/v1/models?x=1`; `http://h` becomes `http://h/models`.
- `listModels(cfg, signal?, protocol = "chat-completions")` calls `GET modelsUrl(cfg.baseUrl)` with the headers
  `buildAuthHeaders(cfg, defaults)` returns: `Accept`, the profile's extra headers (case-insensitively replacing the default)
  and the auth header (`Authorization: Bearer` when a key is set, or wherever the profile points it). Anthropic adds
  `anthropic-version: 2023-06-01` to the defaults (a profile header of the same name still wins). It accepts
  `{ data: [{ id, owned_by? }] }`, a plain array, and for `gemini` Google's `{ models: [...] }` (id = `name` with a leading
  `models/` stripped, filtered by `supportedGenerationMethods` when that is a non-empty string array that omits
  `generateContent`, context window from `inputTokenLimit`, pagination via `nextPageToken` → `?pageToken=`). It skips an item
  without a non-empty string id and builds each row's metadata through `parseModelMetadata` (`ownedBy`, `contextWindow`,
  `displayName`, `maxOutputTokens`, `thinking`, `reasoningEfforts`, `maxReasoningEffort`, `maxReasoningTokens`; absent fields are
  omitted). An item whose `supported_endpoints` excludes the protocol's endpoint (`/chat/completions`, `/responses`,
  `/messages`, or `/generatecontent`+`/streamgeneratecontent`) is skipped by `supportsProtocolEndpoint(item, protocol)`;
  `supportsChatCompletions` remains as the chat-completions wrapper. Protocol filtering happens **before** the id is marked
  seen, so an endpoint-only duplicate never hides a usable model.
- **`extractContextWindow(item)`** (pure, exported) reads the model's context window from the `/models` metadata by the
  field names the router families use, in ONE fixed priority order, and returns the first valid positive safe integer
  (`typeof v === "number" && Number.isSafeInteger(v) && v >= 1`):
  1. `context_length` (OpenRouter, Together, Fireworks, DeepInfra, 9router, Ollama-compat)
  2. `context_window` (Groq, OpenAI-compatible gateways)
  3. `max_model_len` (vLLM, SGLang, TGI)
  4. `max_context_length` (LM Studio, custom routers)
  5. `max_input_tokens` (LiteLLM, Anthropic-compat)
  6. `input_token_limit` (Gemini / Google OpenAI-compat)
  7. `top_provider.context_length` (OpenRouter nested fallback)
  8. `limits.context` (aggregator gateways)
  9. `meta.n_ctx_train` (llama.cpp `/v1/models`)

  The output-limit fields (`max_tokens`, `max_output_tokens`, `max_completion_tokens`, `output_token_limit`) are never
  read: they cap the answer, not the context. An invalid value (`0`, a negative number or float, `NaN`, `Infinity`, a
  string, a boolean, `null`, an object) is skipped and the lookup continues with the next field, so one bad field never
  hides a good one. A non-object item yields `undefined`.
- **No cap**: no item or page limit. Pagination follows `has_more: true` with `last_id`, `next_cursor` or
  `next_page` in that order. A URL-like cursor is resolved against the page; another value goes in the query
  string under its own name plus the common aliases (`last_id`/`after_id`/`after`, `next_cursor`/`cursor`,
  `next_page`/`page`). The aliases of every family are removed first, so one page carries one family. A URL-like
  cursor must stay on the configured origin (same scheme, host and port, `http:`/`https:` only); another origin
  is refused with `pagination URL points to a different origin` before the request, so the Bearer key cannot
  follow a router-supplied page URL to another host. A repeated page URL is an error (`pagination looped at
  <url>`), never an infinite loop. Models are deduplicated by `id`, first occurrence and order kept.
- Timeout `connectTimeoutMs ?? idleTimeoutMs ?? 30_000` per page (`0`/non-finite = no timer, clamped at
  `2^31-1` ms); the caller's `AbortSignal` cancels the fetch and the body read. Errors are one line
  (`HTTP <status>: ...`, `invalid JSON: ...`, `response has no model list ...`, `timed out after ...`,
  `aborted`, `pagination looped ...`, `pagination URL points to a different origin ...`), and the API key is
  replaced with `[redacted]`.
- `createProvider` throws `No model selected. Run /model to choose one.` when the request starts with an empty
  `cfg.model`; creating the provider without a model is valid, so the picker can fill it in later.

**Strict discovery (`discoverModels`, `model-info.ts`)** — used by the custom provider wizard and opted-in live catalogs,
while the legacy `listModels` transport above keeps its existing behavior (including same-origin redirect handling):

- `validateDiscoveryUrl(raw)` runs **before any I/O**: accepts HTTPS anywhere or HTTP only on exact loopback (`localhost`,
  `127.0.0.1`, `[::1]`); rejects userinfo (including `https://@host`), fragments, relative URLs and unsupported schemes with
  `invalid provider URL: use HTTPS or loopback HTTP`. It strips trailing slashes and at most one recognized endpoint suffix
  (`/chat/completions`, `/responses`, `/messages`, `/models`), preserving the base path and verbatim query string; no
  speculative `/v1` is inserted. The wizard shows the destination host and derived catalog path without query before sending
  credentials.
- `discoverModels(cfg, opts?)` refuses **all** redirects (301/302/303/307/308, including same-origin 303) with zero
  follow-up traffic, enforces same-origin and base-path checks on every pagination cursor (rejecting userinfo/fragments),
  accepts `{ data: [...] }`, a plain array, and Gemini `{ models: [...] }` / `nextPageToken`, rejects 204, HTML/invalid JSON,
  missing lists, error envelopes, wholly invalid arrays and incomplete paging, and applies a 60 s whole-refresh deadline plus
  the per-page timeout. It filters unsafe IDs with `isSafeModelId`, drops model IDs/display names echoing configured
  credentials, strips terminal controls (`stripTerminalControls`), parses metadata with `parseModelMetadata`, and never puts
  raw headers, keys, queries or response bodies in errors.
- Discovery failures are typed `DiscoveryError`s (`Error & { discovery: DiscoveryErrorInfo }`) with codes `http`, `timeout`,
  `invalid_catalog`, `unsafe_destination`, `connection_failed`, `no_compatible_models`, `retry_later`, `aborted`; each
  carries `transient` / `authFailure` flags and any HTTP `status` plus parsed `Retry-After` delay on 429
  (`parseRetryAfter`). `makeDiscoveryError`, `isDiscoveryError` and `classifyDiscoveryError` classify legacy/text failures
  without inferring status from prose. Messages are one line: `model discovery: HTTP <status>` (`401`/`403` appends
  `; check key and auth header`, `404` appends `; check API base path`), `model discovery: timed out`, `model discovery:
  invalid catalog`, `model discovery: unsafe destination`, `model discovery: connection failed`, `model discovery:
  no compatible models`, `model discovery: retry later`, `model discovery: aborted`.

**Model metadata and capabilities (`model-info.ts`, pure)**

- `ModelInfo` carries the wire `id` plus optional `ownedBy`, `contextWindow`, `displayName`, `maxOutputTokens`, `thinking`
  (boolean), `reasoningEfforts` (non-empty subset/order of `LEVELS`), `maxReasoningEffort` and `maxReasoningTokens`.
- `parseModelMetadata(item, protocol, extractContextWindow)` reads the first valid value per field: `displayName` from
  `display_name` / `displayName` / non-Gemini `name`; `maxOutputTokens` from `max_output_tokens` / `outputTokenLimit` /
  `top_provider.max_completion_tokens`; `thinking` from boolean `supports_reasoning` / `supports_thinking` /
  `capabilities.thinking`, otherwise positive evidence from efforts, `max_reasoning_tokens`/`reasoning.max_tokens` or
  `supported_parameters` containing `reasoning`/`reasoning_effort`; `reasoningEfforts` from `supported_reasoning_efforts` /
  `reasoning_efforts`; `maxReasoningEffort` from `max_reasoning_effort` or the highest member of a complete recognized list;
  `maxReasoningTokens` from `max_reasoning_tokens` / `reasoning.max_tokens`. Explicit `thinking: false` suppresses all
  reasoning details; incomplete/unknown effort lists never restrict choices or derive a maximum; conflicting explicit
  maximum/list marks both unknown. Invalid values (`0`, negative, fractional, unsafe integers, strings, etc.) are ignored
  individually; output/reasoning limits are never derived from `contextWindow`.
- Effort helpers are the single source of truth for `/thinking`, the picker, Ctrl+T cycling and warnings: `effortOptionsFor`,
  `nextEffortFor`, `isRepresentableEffort` (levels an adapter cannot send exactly are shown as unavailable rather than
  silently substituted), `effortWarningFor` (`reasoning effort <level> is not advertised for <id>`) and
  `nativeMappedEffortLabel`. Formatting: `formatModelHeading` (`Name (id)` or `id`) and `formatModelDetails` (`Name (id) |
  context N | output N | thinking yes|no|unknown | effort ... | max ... | reasoning tokens ...`). `validateManualModelId`
  rejects blank/control-bearing IDs with `model ID is required` / `invalid model ID`.
- Capability lookups are **exact model ID**: `findExactCachedModel` / `ModelCatalog.getModel(id)` trim the id and never
  case-fold or suffix-match (so one deployment's metadata cannot attach to another model). Context-window resolution keeps
  the legacy `findCachedModel` fallback (exact key, then case-insensitive id, then a unique `/`-suffix match).

**Live model catalog (`model-catalog.ts`)** — per interactive session, opted in per profile by `autoDiscover: true`:

- `createModelCatalog(deps?)` owns the connection generation, one in-flight refresh promise (coalesced; concurrent callers,
  including picker/context/timer, share it), the latest completed snapshot (`models`, `byId`, `hasComplete`, `stale`, `loading`,
  `error`, `retryAfterAt`, `pausedAuth`, `pausedClient`, `lastSuccessAt`), timers and abort controllers. `setConnection`
  increments the generation and synchronously discards the old snapshot/aborts in-flight work before optionally fetching;
  responses, errors and timers from an obsolete generation are ignored. No credentials are stored in cache keys and there is
  no process-global registry.
- A complete successful refresh replaces the whole snapshot (including an empty list) and schedules the next poll 60 s after
  completion. Transient failures retain the last complete rows marked `stale` and retry after 120 s, 240 s, then 300 s,
  honoring a longer `Retry-After` on 429 (or the server deadline on a manual refresh, which returns `retry_later` until it
  passes); deadlines beyond `setTimeout`'s 32-bit range are checked in bounded intervals without early requests. 401/403 clears
  the catalog and pauses automatic retries (`pausedAuth`); other non-transient 4xx / `unsafe_destination` pause auto retries
  (`pausedClient`). `refresh({ manual, signal })` respects abort; `stop()` cancels scheduling, `dispose()` aborts everything.
- Only the active opted-in interactive profile polls (including when context is pinned or no model is set); startup,
  provider activation/switch, connection edits and `/model` call `syncCatalogConnection`/`refreshCatalog`. Background updates
  never change the active model, context, reasoning effort, max tokens or an in-flight request; the model picker subscribes
  live, preserves search/selection by ID, clears a vanished selection with `model list changed; select again`, and shows
  `stale catalog...` / `current model is no longer listed for this key` notices.

**Retries and redaction**

- `openSse` retries transient pre-stream failures through `retryOf(cfg)` / `retry.ts`: default 3 retries, exponential backoff
  from 500 ms capped at 30 s with jitter; retryable statuses `408, 429, 502, 503, 504, 529` plus retryable network errors (not
  aborts or stream-idle errors); `Retry-After` (delta seconds or HTTP date) overrides the computed delay, capped by
  `RETRY_MAX_MS`. `MAX_RETRIES` (0 disables), `RETRY_BASE_MS` and `RETRY_MAX_MS` in xlr's config configure it; each retry
  notifies `onRetry` (`retry` event: attempt, maxRetries, delayMs, status?, reason). User abort is never retried.
- All router/transport prose passes through shared credential redaction in `provider.ts`: `headerSecretsOf` collects the key,
  URL userinfo/sensitive query values and non-public header values (plus their parts); `urlSecretsOf` and
  `sanitizeUrlForError` handle URL secrets; `collectSecretPatterns` matches raw, URI-encoded and JSON-escaped variants
  (short secrets keep standalone token boundaries, long ones match unconditionally); `scanRedactPieces`/`scanRedact`/
  `redactSecret` are split-invariant and idempotent over `[redacted]` markers. `redactSegments`, `clipSegments`,
  `segmentedError`, `attachSegments` and `sanitizedSegmentsOf` carry sanitized pieces with `generated` provenance on error
  objects; the native adapters throw segmented errors for bad JSON, provider error events and non-SSE bodies so print mode can
  apply its additional secrets to literal runs only, never across a generated marker.

**Supported**

- Header `Authorization: Bearer <OPENAI_API_KEY>` by default. A **provider profile** (plan `docs/plan-providers.md`) can place the
  key elsewhere: `authHeader` (any RFC 9110 token, e.g. `x-api-key`, `api-key`) and `authScheme` (`""` sends the raw key with no
  `Bearer ` prefix; the default is `Bearer` for `authorization` and `""` for any other header, see `effectiveScheme`). Profile
  `headers` add gateway headers and replace a default of the same name **ignoring case**, so `Content-Type` and `Accept` stay
  single-valued (`Headers` would otherwise join `application/json` and `text/plain`). `buildAuthHeaders(cfg, defaults)` does the
  case-insensitive merge; `createProvider`, `listModels` and `discoverModels` all use it, and they read the fields from `cfg` on **every** request,
  so a live `/providers use` takes effect on the next one.
- Request URL: the protocol's builder — `completionsUrl(baseUrl)` (trim trailing `/`, drop one trailing `/chat/completions`,
  append `/chat/completions`), `responsesUrl` (drop one trailing `/responses` or `/chat/completions`, append `/responses`),
  `anthropicMessagesUrl` (drop one trailing `/messages`, append `/messages`) and `geminiStreamUrl(baseUrl, model)` (drop one
  trailing `/models[/<id>]`, append `/models/<encoded model>:streamGenerateContent`, set `alt=sse`). Subpaths and query strings
  are preserved (`http://h/provider/v1` → `…/provider/v1/chat/completions`; `?api-version=…` stays); the API key is never put
  in a URL. xlr never adds `/v1`.
- Body: `chat-completions` sends `model`, `messages`, `tools`, `stream: true`, `stream_options: { include_usage: true }`;
  the native bodies are documented in `docs/plan-native-endpoints.md` §3.5–§3.7. All four send `max_tokens`/`max_output_tokens`/
  `maxOutputTokens` = `MAX_TOKENS` (64,000).
- **Router extras** (`feat/provider-flex`, plan `docs/plan-provider-flex.md`). Two env-mode settings in xlr's own `.env`
  (`EXTRA_HEADERS`, `EXTRA_BODY`; parsed by `loadConfig`, never from `process.env`) and two profile fields (`headers`,
  `extraBody`). Mode separation: a profile-driven session uses only `profile.headers`/`profile.extraBody` and ignores the
  `.env` extras; env/`--config` mode uses only the env extras. `EXTRA_HEADERS` is one JSON object of RFC 9110 token names to
  ASCII string values (not `Content-Length`/`Transfer-Encoding`; no case-insensitive duplicates) and merges through the
  unchanged `buildAuthHeaders` precedence `defaults → headers → extraHeaders → authHeader` on every request across all four
  protocols, `GET /models` included. `EXTRA_BODY` and `profile.extraBody` are one shallow JSON object merged into the request
  across all four protocols as `defaults → extraBody → thinking/reasoning`: a `null` value deletes that default key
  (`stream_options`, `max_tokens`, `max_output_tokens`, `generationConfig`, etc.), the protocol's active `/thinking` level
  still wins its own keys (including `generationConfig.thinkingConfig` on Gemini), and `model`, `messages`, `tools`, `stream`
  stay owned by xlr (plus `system` on `anthropic`, `input`/`store`/`instructions` on `responses`, and `contents`/
  `systemInstruction` on `gemini` — rejected upfront per protocol by `ownedBodyFor(protocol)` in `loadConfig`,
  `validateProfile`, CLI/TUI, and skipped defensively in every adapter). `__proto__` and `""` keys are refused. Errors are one line naming the variable/field and
  at most the key/header, never a value and never the JSON parser's message; the `.env` values are documented with single
  quotes (an unquoted `#` truncates, `\u0027` or backticks handle a `'` inside a value). `xlr providers add/edit --extra-body <json>`
  sets it (`""`/`{}` clears on edit), `xlr providers show` prints key names only, and the `/providers` TUI add/edit forms ask
  for `Extra body JSON` (Enter keeps on edit/skips on add, `{}`/`clear` removes) and re-ask on a bad value.
- Read SSE: `data:` lines. `chat-completions` ends at `[DONE]`; `anthropic` at `message_stop`, `responses` at
  `response.completed`/`response.incomplete`, `gemini` at a candidate `finishReason`. Unknown SSE event types, content block
  types and JSON fields are ignored, never thrown. `anthropic` falls back to `chunk.type` when a proxy omits `event:` lines;
  every native adapter also accepts a stray `[DONE]` as the end marker.
- `delta.content` → emit a `text` event immediately
- `delta.tool_calls` arrive in pieces, grouped by `index`: `arguments` are **appended**, `name` is **overwritten** (some routers send the name repeatedly). An `index` that is not an integer (omitted, or `null` as some routers send) counts as missing. Without an `index`, a non-empty `id` starts a new call when it differs from the latest call's id, or when the latest call has no id but already has a name and the chunk carries one too; every other chunk extends the latest call
- An HTTP 400 appends a hint after the clipped error body when the request carried reasoning data xlr itself added: a level other than `default`, at least one inserted DeepSeek placeholder, or both (any 400 can also be context overflow or a bad tool schema, so the hint names what was sent as a possible cause instead of guessing). Level: ` (the reasoning level may be the cause: sent format <format>, level <level>; levels: default|none|minimal|low|medium|high|xhigh|max; a route may accept fewer. Try /thinking default to send no field)`; with `deepseek` and `tools` it ends `Try /thinking default to drop the level field; the reasoning_content placeholder is then sent on tool-call turns` instead, because `default` still inserts the placeholder. Placeholder only: ` (the reasoning_content placeholder may be the cause: sent format <format> with the placeholder on tool-call turns; … Try /thinking none to stop the placeholder)`. Both: the hint names both and offers `/thinking none` for the placeholder while saying `/thinking default` drops only the level field, because `default` still sends the placeholder. No hint when nothing was added or for non-400 statuses. Router extras add a second, independent names-only segment on a 400: ` (extra settings may be the cause: extraBody keys <k1>, <k2>; extraHeaders names <h1>)`, each segment only when non-empty and never a value; `err.body` stays the router's raw body so the recovery classifiers are unaffected
- A chunk with `{ error }` → throw
- `AbortSignal` so Ctrl+C can stop it
- `usage` (requested with `stream_options: { include_usage: true }`): a usage-only chunk has no `choices` (or `choices: []`) and arrives after the finish_reason, so it is read **before** chunks without a delta are skipped. `prompt_tokens` and `completion_tokens` are accepted only as finite non-negative numbers (a chunk with a bad field is ignored whole); `total_tokens` is optional; `cached_tokens` comes from `prompt_tokens_details.cached_tokens` first, then `cache_read_input_tokens`. The latest valid usage object is attached to the `done` event as `usage?`; when the router sends none, the field is omitted
- The `done` event's `finishReason` is the last non-empty `finish_reason` (`null` if the router only sends `[DONE]`)
- `idleTimeoutMs` (default 120s): no byte for that long in the middle of the stream throws an `idle` error. `connectTimeoutMs` (defaults to `idleTimeoutMs`) bounds the wait for headers (slow prefill). A value `<= 0` or non-finite means no timer is set; a value above `2^31-1` ms is clamped (otherwise `setTimeout` fires immediately). An HTTP error body that never ends is also bounded by `idleTimeoutMs`
- After `finish_reason`, read only a short stretch more (`min(2s, idleTimeoutMs)`) to get the `usage` / `[DONE]` chunk: some routers send no `[DONE]` and never close the connection, so treat that as a normal end instead of waiting out `idleTimeoutMs`. A last line cut off mid-way when it hangs: usable if it parses, otherwise dropped

**Not supported (for later)**: per-model auto-routing (`protocol: "auto"`), stateful Responses (`previous_response_id`/`store: true`), non-streaming mode, image input, built-in server tools and structured outputs. Model reasoning is **never** mixed into `AgentEvent.text`/assistant content; opt-in display of streamed reasoning (`SHOW_REASONING=1` in xlr's config or `/reasoning on|show`) is a separate `reasoning` event rendered by `ui.ts` (`createReasoningStream`), and raw provider `reasoning_content` is not printed verbatim by default.

**Reasoning/thinking** (plan: `docs/plan-reasoning.md`). Two layers, one place:

- **Body**: `createProvider` reads `cfg.reasoningFormat` and `cfg.reasoningEffort` on **every request** (not cached at creation, otherwise `/model` and `/thinking` would have no effect). Format `openai` → `reasoning_effort`; `deepseek` → `thinking: { type: enabled|disabled }` + `reasoning_effort` (level `none` sends only the toggle); `openrouter` → `reasoning: { effort }`. Level `default`/unset sends **no** field. The fragment is merged AFTER the default keys, so it wins its own key when set. With `REASONING_FORMAT=deepseek` and a request that has `tools`, an assistant message with `tool_calls` still carries `reasoning_content: " "` at every level except `none`.
- **Transport**: `delta.reasoning_content`/`delta.reasoning` are **appended** to `done.message`, `delta.reasoning_details` are merged by **type transition** and then re-indexed 0..n-1 (`reasoning.ts`), `delta.tool_calls[].extra_content` (Gemini 3+ thought signature) is kept as-is without parsing. Reasoning is **never** emitted as `AgentEvent.text`: `content` comes only from `delta.content`. The agent pushes the whole `reply` object into history (`agent.ts`), so these fields are automatically sent again on the next request.
- **Outbound rules** (`src/reasoning.ts`, pure): the replay is sanitized in **every** format (`openai`, `deepseek`, `openrouter`), not only `openrouter` (drop Claude/Gemini `reasoning.text` that lacks a `signature`, nullish `format` defaults to `anthropic-claude-v1`; dedupe across the whole history by canonical key; keep `reasoning_details: []` when the stream sent the field; drop the `reasoning` string only when the ORIGINAL `reasoning_details` array is non-empty and every detail was filtered out; `reasoning_content` is never dropped; drop the field if it is not an array). DeepSeek inserts `reasoning_content: " "` for an assistant message **with `tool_calls`** that lacks the field, at every level except `none` (including `default`/unset) when the request has `tools` — without mutating history.
- **Native reasoning** (`AssistantMessage.native_reasoning`): each native adapter stores its opaque blocks (`{ protocol, blocks }`): Anthropic `thinking` (only with a non-empty signature) and `redacted_thinking`, Responses reasoning items with `encrypted_content`/non-empty `summary`/`id`, Gemini `thought` parts and `thoughtSignature` parts. Blocks are replayed **only** by the adapter of the same protocol; foreign blocks from a mid-session `/providers` switch are skipped, so text and tool calls still translate cleanly. `stripReasoningFields` removes `native_reasoning` too (reactive recovery). `/thinking` maps to each protocol's modern controls: Anthropic `adaptive` + `output_config.effort`, Responses `reasoning.effort` + `include: ["reasoning.encrypted_content"]`, Gemini `thinkingLevel`; `default`/unset sends no thinking field.

**Use only the common part** that every router understands: the 4 roles `system`/`user`/`assistant`/`tool`, `tools` as `{ type: "function", function }`, `max_tokens` (not `max_completion_tokens`), no `response_format` or `parallel_tool_calls`. A deliberate exception to this rule: `reasoning`, `reasoning_content`, `reasoning_details` and `tool_calls[].extra_content` are opaque vendor data; when a router sends them they are echoed back, and `reasoning_details` first goes through the replay sanitize in every format (see the Outbound rules bullet above). The opt-in reasoning request keys are the other exception: `reasoning_effort`, `thinking` and `reasoning: { effort }` are sent by `bodyFor()` only when a level other than `default` is set, and only in the format's documented shape (see the Body bullet above).

---

## 2. Agent loop (`agent.ts`)

```
prompt(text)
 └ loop (at most 50 turns):
     prune/compact context if needed
     stream model → push the assistant message into history
     has tool_calls → run tool              → loop again
     has steering   → insert a user message → loop again
     has follow-up  → take 1 message        → loop again
     nothing left   → end
```

**Public API**

| Function | Effect |
|---|---|
| `prompt(text)` | Start a run |
| `steer(text)` | Cut in while running |
| `followUp(text)` | Queue, run after the current one finishes |
| `abort()` | Stop the current run (Ctrl+C) |
| `onEvent(e)` | Events for the UI |

```ts
createAgent({
  provider, tools, cwd, system?, maxTurns? /* default 50 */,
  env?, protectedPaths?, allowedReadDirs?, allowedWritePaths?, autoApproveWritePaths?,
  beforeModelCall?, onUsage?, onMessage?, onModelError?, spillOutput?, formatContextMeter?,
  readOnlyMode?, tasks?, onSkillsChanged?, allowProjectSkills?, runSubagent?, approve, onEvent,
})
  // => { messages, emit, replaceMessages, clearApprovals, prompt, steer, followUp, abort }
```

- `messages` is the live history and does not contain the system message; `system` (if present) leads every request.
- `beforeModelCall(messages, signal)` runs at the top of **every** loop turn, before the provider call. Returning a `Message[]` replaces the live history in place (prune/compact); returning nothing keeps it. A throw ends the turn like any other run error.
- `onUsage(usage, messageCount)` is called after the reply is committed; `messageCount` is the history length at that moment (the trailing part a later `status()` must add to the recorded usage). Its return value is attached to the emitted `usage` event as `context`.
- `onMessage(message, usage?)` is enqueued immediately for every committed `user` (after the merge rule), `assistant` and `tool` message; the session JSONL append hook keeps its order through one chain, is never awaited in the loop hot path (a slow disk cannot delay an approval or a tool), and is flushed before the run's `end` event. A throw from it never breaks the run. `emit` lets the entry point publish `context` events through the same `onEvent` path; `replaceMessages(next)` replaces the whole history and throws `agent is busy: cannot modify history while running` during a run.
- `onModelError(err, messages, signal, { overflowRetried, reasoningRetried })` is the reactive recovery hook of plan `docs/plan-context-resilience.md` §3.3. When the provider call throws (and the run is not aborted), the loop asks it once: `{ action: "retry", messages: next, kind }` replaces the live history in place (`messages.splice(0, messages.length, ...next)`) and retries the SAME provider call immediately; `{ action: "fail" }` (or no hook) propagates the error exactly as before. `kind: "overflow"` sets `overflowRetried`, `kind: "reasoning"` sets `reasoningRetried`, and each is passed back on every later failure, so each recovery path runs **at most once per model call** — there is no retry loop. The abort signal is checked before and after the hook: an aborted run never retries.
- `spillOutput(toolName, callIndex, turn, fullOutput)` is the tool-output spillover hook: it is called only when a tool result is longer than `MAX_RESULT`, and its returned path (if any) goes into `clip(rawResult, MAX_RESULT, spillPath)` as the `full output: <path>` marker. Best-effort: a throw (or `undefined`) leaves the clipped result exactly as it was, so a failed spillover write never breaks a tool call.
- `prompt()` resolves after the run's single `end` event and **never rejects because of a run error** (errors go through the `error` event). Calling it while a run is in progress rejects ("busy"); two runs never overlap.
- `steer()` and `followUp()` while idle: do nothing.
- **Rollback**: when a run ends (finished, error or abort), every user text the model has not answered is withdrawn: the prompt (cancelled with Ctrl+C), the steering or follow-up whose model call failed. That way no run ends with a user turn, a retry after an error sends nothing twice, and replies and tool rounds already produced are kept. `user` events were already emitted, so the UI still shows what was just withdrawn and the user can type it again. When a steering is withdrawn, that round's tool results already written as `skipped: user sent a new message` are rewritten to `skipped: the run was cancelled` (no result cites a message that no longer exists); a steering that was answered stays as it is. Consistent with "never save anything half-done".
- **User turn merge rule** (one place only: `addUser`, used by `prompt`, steering and follow-up): if the last message in history is an unanswered user turn (empty reply mid-run, or several steering messages waiting), the new text is **appended** to it with `"\n\n"` (replace the last object with a new one, no in-place mutation) instead of adding a second adjacent user turn, because strict chat templates (Mistral/Gemma on vLLM, llama.cpp) reject two consecutive user turns. The `user` event is still emitted for each text.
- An `onEvent` that throws (a UI bug) never breaks the loop: every event goes through an `emit` that swallows exceptions, so `prompt()` does not reject even when `onEvent` throws at `end` or `error`.
- On `abort()`, a tool in progress gets at most ~1s to clean up after itself (for example kill its process tree) before the run ends, so the next run does not overlap the cleanup; a fully stuck tool is left running in the background.
- Text that is only whitespace counts as empty: a reply with no tool_call is an `empty` error and is not saved; with a tool_call it is saved with `content: null`.
- `approve(call, tool, signal)` receives the run's signal so the UI can cancel the approval prompt (`[y/n]`, or `[y/n/a]` for a tool that can be remembered) on Ctrl+C; if the UI never answers (or the tool ignores the signal), `abort()` still ends the run (the tool is left running in the background, result `aborted`).
- Every `tool_call` of the last assistant message always has a result: if anything throws along the way (a UI `onEvent` error, a tool returning a non-string...), the missing part is filled with an error result so the session is not corrupted. Non-string tool results are coerced to string.
- `finish_reason` is `length` or `content_filter`: emit an `error` event, but the reply is still processed (a truncated tool_call still gets exactly one result).
- Empty reply (no text, no tool_call): emit an `error` event, never save an empty message; pending steering/follow-up is still handled.
- Provider error or `maxTurns` reached: `error` event then `end`; nothing half-done is saved, and the next run still works. The steering/follow-up queue is dropped when the run ends.

**Events** (the UI listens only to these events; the loop never calls `console.log`):

```ts
type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string } // opt-in display (SHOW_REASONING / `/reasoning`); never in content
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: string; error: boolean }
  | { type: "user"; text: string; via: "prompt" | "steer" | "follow_up" }
  | { type: "usage"; usage: Usage; context?: ContextStatus }
  | { type: "context"; action: "prune" | "compact" | "fallback" | "overflow_retry" | "reasoning_strip" | "transcript_sync" | "transcript_rollback"; before: number; after: number; chunks?: number; warning?: string }
  | { type: "retry"; attempt: number; maxRetries: number; delayMs: number; status?: number; reason: string }
  | { type: "tasks"; tasks: TaskItem[] }
  | { type: "subagent_start"; id: string; profile: "research" | "worker"; model: string; task: string }
  | { type: "subagent_tool"; id: string; call: ToolCall; phase: "start" | "end"; error?: boolean }
  | { type: "subagent_end"; id: string; profile: "research" | "worker"; turns: number; error?: string }
  | { type: "error"; error: unknown }
  | { type: "end" };
```

`context` actions: `prune` (selective tool pruning), `compact` (distillation), `fallback` (emergency truncation), `overflow_retry` (the router said the prompt is too long: force-compacted and retried once), `reasoning_strip` (the router rejected the echoed reasoning data: stripped it from the history and retried once), `transcript_sync` (a valid edit to `<session>.live/transcript.json` was adopted into live history), and `transcript_rollback` (an invalid edit to `transcript.json` was rejected and restored from `transcript.last_good.json`). `retry` mirrors provider retry attempts (`onRetry`); `tasks` is emitted when the task tool updates the task list; `subagent_*` events carry child progress to the parent UI. The tool schema list is rebuilt when the tool getter changes (`/mcp reconnect`, `/plugins reload`), and a replaced/removed tool loses its session-wide `always` approval.

**Editable transcript & in-context meter hooks** (`createAgent` optional hooks):
- `allowedReadDirs` / `allowedWritePaths` / `autoApproveWritePaths` (getters so `/clear` and `/resume` rotate the active `.live/` immediately): `read` may read inside `<session>.live/`; `edit`/`write` may write ONLY the exact real path `<session>.live/transcript.json` and skip `approve()` only after verifying the real target matches `autoApproveWritePaths` (fail-closed).
- `formatContextMeter(messages, meta?)`: appends a one-line ephemeral context/turn/elapsed meter (`meta = { turn, maxTurns, elapsedMs }`, with `now` injectable for tests) to a shallow copy of `sent[sent.length - 1]` (only when `last.role` is `"user"` or `"tool"`) right before calling the provider; ignores blank/whitespace strings, never mutates `messages`, `session.jsonl`, or `transcript.json`, keeping `sent[0..N-2]` byte-identical for KV-cache preservation.

### Steering and follow-up

| | Steering | Follow-up |
|---|---|---|
| Meaning | "Stop, do it differently" | "Once this job is done, do the other one" |
| When inserted | Right after the tool that is running | When the agent is about to stop |
| Remaining tools in the turn | Skipped, returns `skipped: user sent a new message` | Run to completion |
| Several messages waiting | Insert all at once (merged into one user turn, see the user turn merge rule above) | One message at a time |

In the UI: typing while the agent is running is **steering** by default; follow-up uses the `>>` prefix or Alt+Enter.

### Abort

Each run has an `AbortController`, passed down to `fetch` and to the shell's `spawnTool()`, so the child process is really killed. A tool that has not run yet gets the result `aborted`.

---

## 3. Tool execution

```ts
type Tool = {
  name: string;
  description: string;
  parameters: object;          // JSON Schema
  dangerous?: boolean | ((args: any) => boolean); // needs approve() before running; a predicate decides per call
  requiresApproval?: boolean | ((args: any) => boolean); // optional override (default derived from dangerous)
  readOnlyAllowed?: boolean | ((args: any) => boolean); // explicit /plan gate override; false = blocked in /plan
  alwaysable?: boolean;        // false: `[a]lways` is neither offered nor remembered
  run(args: any, ctx: ToolCtx): Promise<string>;
};
// ToolCtx = {
//   cwd; signal; env?; protectedPaths?; allowedReadDirs?; allowedWritePaths?; tasks?; onSkillsChanged?;
//   allowProjectSkills?; runSubagent? }
```

**Rules**

- Empty `arguments`, or ones that are only whitespace, are treated as `{}` before parsing. Other cases: `JSON.parse` inside try/catch; invalid JSON → return the error to the model as the tool result so the model can fix it itself (the tool does not run). `arguments` must parse to a JSON **object**; an array/`null`/number is an error.
- The tools in one run run **one at a time, in call order**.
- `tool_end.error` is `true` for anything that did not run normally (denied, skipped, aborted, bad arguments, unknown tool, tool threw) and `false` only for a normal result. `tool_start` is emitted only when the tool really starts.
- `dangerous` tools call `approve()` → the UI shows `[y]es / [n]o / [a]lways`, except tools with `alwaysable: false` (`write`, `edit`, `skill`): only `[y]es / [n]o`. `dangerous` may be a predicate (`skill` only for `save`/`delete`; `subagent` only for `worker`, with `requiresApproval: false` so inner mutating tools still ask); a throwing predicate is treated as dangerous (fail-closed). `/plan` blocks dangerous or `readOnlyAllowed === false` calls before approval.
- Every child process goes through `spawnTool()` (guard.ts); nothing calls `Bun.spawn` directly. It always sets `env` from `childEnv()` (a copy of the current env; the caller may add its own variables such as `LC_ALL=C` and `childEnv()` drops `TAVILY_API_KEY`, `OPENAI_API_KEY`, `EXTRA_HEADERS`, `EXTRA_BODY` and shell startup hooks), because `Bun.spawn` by default uses the env snapshot taken at startup and does not see that xlr removed secrets from `process.env`, so a hand-written spawn site would leak them into the child process (see §8 "No key leak").
- A tool that throws → becomes a tool result; the loop does not crash.
- Tool output is clipped to at most `MAX_RESULT` = 30000 characters (a constant shared by `clip()` and `read`, guard.ts). `clip()` keeps **head (~2/3) and tail (~1/3)**, with the `clipped` marker in between: the tail holds the exit code, errors, and where it hung. The result is **at most `max`, marker included**. When the caller passes a `spillPath` (`clip(s, max, spillPath)`), the full output has already been written to `<session>.live/outputs/tNNN_cK.txt` and the marker names it: `… [clipped N chars; full output: <path>] …`. The marker's own length counts toward `max`; a `max` too small for it falls back to the plain marker. Both cut points prefer a line boundary (so a partial line after the marker does not look like a real line, for example a `search` hit losing its path); when no usable newline exists it cuts by character, still preserving the tail. It never cuts inside a surrogate pair: every cut goes through `cutAt()` (and the tail checks for the second half of a pair), so no half an emoji is left for the router.
- `shell` and `search` separately keep at most ~1,000,000 characters before `clip()` handles it, and `search` reads output chunk by chunk (stream), stopping git when it hits the limit. `read` clips by `MAX_RESULT` and line boundaries, including the "Use offset=" trailer line: `read` must clip itself first because `clip()` would drop the middle of the range it read, so the hint at the end must fit inside the limit to avoid being cut.
- **Every `tool_call` always has exactly one tool result**, even when skipped or aborted. A missing one makes the API reject the next request.
- `read` rejects files over `MAX_READ_FILE_BYTES` (20 MiB) and NUL-containing binary files before decoding, and reads the remaining bytes with `TextDecoder("utf-8", { ignoreBOM: true })` (invalid UTF-8 is replaced, not thrown); the whole file is still held in memory, bounded by that cap.

### 11 tools

| Tool | How | Notes |
|---|---|---|
| `read` | `Bun.file(path).stat()/slice()/bytes()` + `TextDecoder` + clip by line | Blocks paths outside `cwd` (and protected paths); rejects non-files, binary files (NUL in the first 8 KiB), and files over 20 MiB (`MAX_READ_FILE_BYTES`); `offset` (first line, 1-based, default 1) and `limit` (number of lines, default 2000), both must be positive integers (`minimum: 1` in the schema so the model knows up front); `null` is treated as not passed (models often send `null` for optional parameters); when asked for the whole file and it fits (≤ 2000 lines and ≤ 30000 characters) it returns the text verbatim, adding nothing; likewise, a range from any offset that is the whole rest of the file, fits `limit` lines and fits 30000 characters is also returned verbatim, without a trailer; otherwise it returns exactly the selected lines (keeping CRLF), clipped at a line boundary so that **both body and trailer are ≤ 30000 characters** (reserving ~120 characters for the trailer), then adds the line `[showing lines A-B of N. Use offset=B+1 to read more.]` when there are lines after B; if the first line is longer than the limit, it returns the head with a "truncated" note, and if there are lines after it the note also says `Use offset=<next line> to read on.` (not an error); a line that only just crosses the body threshold but still fits within 30000 when sharing space with the note/trailer is returned verbatim, instead of getting a fake "truncated" label; an `offset` past the end of the file is an error, with a message stating the file's line count; an empty file returns `""` when offset is 1 (or absent), while offset ≥ 2 is an error "offset 2 is past the end: the file has 0 lines" |
| `write` | `replaceFile(realTargetIn(cwd, path, protectedPaths), content)` | `dangerous`; blocks paths outside `cwd` and the xlr config; writes the one checked real target (links followed once, never re-resolved by the OS) through `replaceFile` like `edit`, which also creates missing parent directories; the approval prompt shows the real target (`realTargetIn`, following links too) + the first 5 lines (no full diff yet), and a non-string `content` shows as `+ (not a string: the tool will refuse)`; `alwaysable: false`: every write asks, there is no `[a]lways` |
| `edit` | replace `old_string` with `new_string` by `slice` at the single match | `dangerous`; `alwaysable: false` (like `write`: a link can make two edits to the same path land in two different files); blocks paths outside `cwd` and the xlr config via `realTargetIn(cwd, path, protectedPaths)`, and then reads and writes exactly that real target (not the lexical path); check order: arguments → valid UTF-16 (no lone surrogate) → empty `old_string` → both strings equal → path → `stat` → read/decode → match; `stat` instead of `exists()` to tell `file not found` from `not a file` (directory/FIFO, never opens a FIFO); reads with `bytes()` + `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })`, not `.text()` (keeps the BOM, bad bytes → `not a UTF-8 text file`); exact match, exactly once, overlaps counted (`aa` in `aaa`) → `signal.throwIfAborted()` (stat/read can run past an abort; a cancelled edit never writes); every error branch `throw`s before `replaceFile`, the file stays byte-for-byte unchanged; empty `new_string` deletes; result `edited <path>` |
| `shell` | POSIX: `spawnTool([bash, "-c", "--", command], ...)` when `Bun.which("bash")` exists; Windows: `spawnTool([process.execPath, "exec", "--", command], ...)` (forces Bun Shell even if Git Bash is installed) | `dangerous`; spawns through `spawnTool()` (no API key leak, see §8); has `timeout`, killed via `signal`; kills the whole process tree (POSIX: process group + SIGKILL; Windows: `taskkill /T /F`); delete guard (`findDeleteCommand`) refuses deletion commands before spawn; a command starting with `-` is still a command (`-- <command>`); collects at most ~1,000,000 characters of output, beyond which it cancels the reader, stops the command (kill as on timeout) and reports `output limit reached` with the head of the output; if the command exited by itself right at the limit, the result still reports that the limit was reached (no silent clipping); clips with `cutAt()` so it never leaves half an emoji |
| `glob` | `new Bun.Glob(pattern).scan({ cwd: realpath(target), dot: false, onlyFiles: true, followSymlinks: false })` | Read-only discovery; the pattern must stay inside `cwd` (no absolute, no `..` segment); results under `.git/` are dropped, links escaping `cwd` or naming the protected config are dropped silently; sorted, capped by `limit` (default 200) with a narrowing hint |
| `memory` | `listShards` / `readShard` / `appendMemoryNote` / `updateMemoryNote` / `deleteMemoryNote` / `consolidateShard` / `searchMemory` / `recallMemory` (`src/memory.ts`) | Not `dangerous`; `readOnlyAllowed` permits `list`, `read`, `search`, `recall` in `/plan` (writes blocked in `/plan` and under `--no-session`). Strictly sandboxed inside `~/.xlr/memory/<encoded-cwd>/` and `~/.xlr/memory/_global/` (`scope: "project" | "global" | "all"`). `action: "list" | "read" | "save" | "update" | "delete" | "consolidate" | "search" | "recall"`. `topic` matches `/^[a-z0-9][a-z0-9-]{0,47}$/` and cannot be `index`; writes use `replaceFile` (`0o600` on POSIX) and refuse symlinks escaping the memory root |
| `task` | `TaskBridge` (`src/tasks.ts`) | Auto-approved structured session task list (`pending` \| `in_progress` \| `done` \| `blocked`, max 30), persisted in session JSONL (`type: "tasks"`) and mirrored to `<session>.live/tasks.json` |
| `skill` | `discoverSkills` / `readSkill` / `readSkillFile` / `saveSkill` / `deleteSkill` (`src/skills.ts`) | `list`/`read` are auto-approved; `save`/`delete` set `dangerous: (args) => args?.action === "save" \|\| args?.action === "delete"` with `alwaysable: false` (require `[y/n]` approval and are blocked in `/plan`). Project `.xlr/skills/` rejects symlinks and enforces frontmatter name match |
| `subagent` | `createSubagentRunner` (`src/subagent.ts`) | Sequential `research` (read-only, auto-approved, allowed in `/plan`) or `worker` (full tools excluding `subagent`, max depth 1, blocked in `/plan`) subagent runs; child transcripts live under `<session>.live/subagents/` |
| `search` | `git grep --no-index --no-color --exclude-standard -z -n -I -E -e <pattern> -- :(literal)<path>` | Spawns through `spawnTool()` (like `shell`); works outside a repo too, still respecting `.gitignore`; `-z` so file names are not quoted; git walks through links/junctions, so only results whose realpath equals the ordinary path are kept (no linking: it drops both paths out of `cwd` and duplicates); the pathspec comes from the realpath so letter case is correct; stdout is read chunk by chunk (like `shell.collect()`), keeping the partial record between two chunks, filtering and formatting each hit as it arrives — it does not buffer the whole output (a broad pattern can produce hundreds of MB); once it reaches ~1,000,000 characters it cancels the reader, kills git (on any early exit: limit hit, read error, abort) and returns what it kept; only a complete record becomes a hit, never a dangling row at the end (when the cap is hit it kills git at once, without waiting for the pipe to close), plus a `truncated` note saying the output was cut at the limit, so narrow the path or the pattern (because of the early stop the total hit count is unknown); an enormous record (a 40 MB bundle line) keeps the record's prefix — starting with the path — as a hit and stops, without buffering the whole record; stderr is drained in parallel; abort (including a signal already aborted before starting) → "search aborted"; exit code > 1 is an error, unless we ourselves killed git because the limit was hit |
| `web` | `fetch` GET + `HTMLRewriter` (`url` mode); `POST https://api.tavily.com/search` with `Authorization: Bearer` (`query` mode) | Not `dangerous`: no approval, the agent calls it on its own (web content is untrusted data, not instructions). Schema `required: []`; exactly one of `url`/`query` is checked at run time. `url`: `http`/`https` only, at most 2048 chars once serialized, no credentials (`null` for `url`/`query`/`offset` means absent; `offset: 0` is accepted beside `query`); IP literals and every non-public DNS address are refused, and every redirect is checked again (`redirect: "manual"`, at most 5 hops, `https` → `http` refused); 30s timeout including DNS, 2 MiB body cap, result at most 30k chars (head kept), `offset` in 0-based chars. `HTMLRewriter` drops script/style/noscript/template/svg/iframe (an unclosed `<svg>` ends at the first HTML breakout tag), separates table cells with a space, takes only the first non-SVG `<title>`, and keeps `<pre>` (CRLF → LF, the leading newline dropped); only ASCII whitespace collapses (`&nbsp;` stays as a space); the charset comes only from the header. A network failure is `fetch failed: <host>: <message>` / `search failed: <message>`. `query` needs `TAVILY_API_KEY` and returns title/URL/snippet (at most 5); it never fetches results itself, the model calls `url` to read a page |

`resolveIn(cwd, p)`: `path.resolve`, check each segment via `path.relative` (not `..`, not absolute), then check again that the realpath of the nearest existing ancestor (a `write` target may not exist yet) lies inside the realpath of `cwd`. Symlinks/junctions pointing outside and dangling symlinks are rejected. The "real target" part (realpath of the nearest existing ancestor + the segments that do not exist yet) lives in a single function `realTargetIn(cwd, p, protectedPaths)` (guard.ts): `resolveIn` calls it to check, the tools that write (`write`, `edit`) call it themselves and then read and write exactly that path, and the approval prompt shows exactly it, so what the user reads is what was checked. It is also where `protectedPaths` (the xlr config) is enforced, for reads and writes alike: the real target is judged once, so no caller can hold one that skipped the config check (there is no separate protected-path check step). A new tool that needs to read or write files goes through `resolveIn` or `realTargetIn(cwd, p, protectedPaths)` and uses the path it returns.

`replaceFile(real, data)` (guard.ts) is the one way a tool writes a file: it takes the REAL path from `realTargetIn` (so the OS never follows links again at write time), writes the data to a temp file next to it and then `rename`s it over the target, so a failed write (disk full, killed process) leaves the old file whole instead of empty or half-written; on error the temp file is removed. The temp file is named `.xlr-<8 random hex>.tmp`, a fixed short name, so a 255-byte target name does not fail with `ENAMETOOLONG`. A target that is a directory is refused with `EISDIR` right after `stat`, before any temp file is created, and an existing file must be writable (`access W_OK`): a read-only file is still refused, as before, even though `rename` alone would replace it. An existing file keeps its permission bits but never `setuid`, `setgid` or the sticky bit (`mode & 0o777`); the temp file is created `0o600` and written under that mode, and only after the data is in is it `chmod`ed to its final mode (the old file's `mode & 0o777`, or for a new file the usual create mode `0o666 & ~umask`, as `Bun.write` would have given it), so a private file is never briefly world-readable and never acquires a special bit. Before `mkdir` (which creates missing parent directories), again before the temp file is created, and again before the `rename`, `realTarget(dir)` must still be `dir`: a link swapped in for an ancestor after the check makes that comparison fail and the write is refused, with nothing created outside `cwd`. Known limits: owner and hard links are not kept (`rename` makes a new inode), and a swap in the instant between the last check and the `rename` is not caught.

Parameters that must be strings go through `str()`; on a wrong type the tool throws an error naming the parameter, and never overwrites a file with a coerced value.

---

## 4. System prompt (`system.md` + `prompt.ts`)

The **fixed part comes first**, the **dynamic part last**, so a router forwarding to Anthropic/OpenAI can cache the beginning.

```
[system.md: fixed]
  role, tool rules, safety, style
[dynamic part: computed once when the session opens]
  cwd, operating system, date, whether it is a git repo
  the contents of ~/.xlr/AGENTS.md and <cwd>/AGENTS.md
```

`buildSystem(cwd, opts?)` reads `system.md` (a concise, FreeHand-inspired runtime & safety prompt) with `Bun.file(...).text()` (not a text import: its type is not reliable under `bun check`) and builds the whole prompt once at startup. It appends `# Environment` (`cwd`, `os`, local `date`, and whether `cwd` is inside a git repo, detected by walking up for a `.git` directory or file without spawning `git`), then the non-blank contents of `~/.xlr/AGENTS.md` (global) and `<cwd>/AGENTS.md` (project), in that order, then `# Project Memory Index` whenever the project scope or `_global` has at least one shard (the compact map of topic shards; the model reads a shard on demand with the `memory` tool). The injected text comes from `readCombinedMemoryIndex`: one shared `MAX_INDEX_CHARS` (2,000) budget, project rows first, then `_global` rows under a `## Global` subheading with only the remaining budget (clipped at line boundaries). `index.ts` passes the string to `createAgent({ system })`; the agent keeps its own history (without the system message) and puts it first in **every** request. Switching models or reasoning levels does not rebuild it, and `/remember` updates the shard/index on disk but not the prompt of the running session (the prefix stays cacheable).

Do not put anything that changes per turn (time of day, `git status`) into the system prompt: it loses the cache.

---

## 5. Memory and sessions

**a) Long-term rules: `AGENTS.md`** (the common convention of Codex, opencode...)

- `~/.xlr/AGENTS.md`: the user's general preferences
- `<cwd>/AGENTS.md`: the project's conventions
- Loaded into the dynamic part of the system prompt.
- `AGENTS.md` stays the repo-local, hand-edited memory; the model can still change it with `write`.

**b) Sharded memory v2: `project` + `_global`** (`memory.ts`, `tools/memory.ts`)

- **Scopes**: `project` shards live in `~/.xlr/memory/<encoded-cwd>/`; `_global` shards live in `~/.xlr/memory/_global/` (`globalMemoryDir`). `scope` defaults to `"project"` for single-shard operations and `"all"` for `list`/`search`/`recall`. `encodeProjectPath(cwd)` always starts with `-` (POSIX) or a drive prefix (Windows), so `_global` can never collide with an encoded project directory.
- **`index.md` v2**: `rebuildMemoryIndex` writes one row per shard, `- \`<topic>\` (<N> lines): <summary>`, and appends ` · <E> note(s) · <YYYY-MM-DD>` when the shard has entries (the latest bullet date). The prefix stays byte-compatible with the previous format. Only `index.md` is injected into the system prompt, as `# Project Memory Index`; topic shards (`decisions`, `gotchas`, `architecture`, `preferences`, plus any `[a-z0-9-]+` name) are read on demand through the `memory` tool.
- **Combined budget**: `readCombinedMemoryIndex` spends a single `MAX_INDEX_CHARS` (2,000) budget. Project rows come first; `_global` rows follow under `## Global` only when the remaining budget still fits the header and at least one row. Every clip happens at a line boundary.
- **Notes**: appended as `- [YYYY-MM-DD] <note>` with case-insensitive dedup; a shard is capped at `MAX_SHARD_CHARS` (16,000). Every write goes through `replaceFile` (temp file + rename) and is `0o600` on POSIX; directories are `0o700`.
- **CRUD**: `updateMemoryNote` and `deleteMemoryNote` match a case-sensitive substring against whole logical bullet entries (the bullet line plus its continuation lines up to the next bullet, heading or blank line). `0` matches (`no matching memory note in "<topic>"`) and `> 1` matches (`ambiguous memory match in "<topic>" (<count> notes match); provide a more specific substring`) throw before any disk write. `update` replaces the entry with a fresh `- [YYYY-MM-DD] <replacement>`; `delete` removes it and unlinks a shard that would keep only its heading. `consolidateShard` upserts the whole shard (auto-prepends `# <topic>\n\n`, rejects empty content), which is how a full shard is compacted.
- **Retrieval**: `searchMemory` is a case-insensitive substring search with `scope`, optional `topic`, and exact `[scope:topic:line]` hits. `recallMemory` is a zero-dependency token search: stop-word-filtered tokens, IDF-weighted overlap plus a topic-name bonus, normalized by `sqrt(entryTokens + 1)`, top-K with date desc → project before `_global` → topic as tie-breakers. No embeddings, no vector store.
- **Sandbox**: `topic` must match `/^[a-z0-9][a-z0-9-]{0,47}$/` and not be `index`. Both scopes run `realTarget` + `isInside` on every shard and index path, so a symlink cannot escape either scope directory; `listShards`/`searchMemory`/`recallMemory` skip links that do.
- **Compaction flush**: `distillMemoryFromSummary` parses the `## Durable Memory Updates` section first. `- ADD [topic] <note>` (or `[global:topic]`) appends; `- SUPERSEDE [topic] <old> => <new>` calls `updateMemoryNote`, falls back to an append when `<old>` has 0 matches (or the shard is missing) so no durable fact is lost, and skips an ambiguous match (`> 1`). A section that contains only `- none`/`- n/a` is an intentional no-op. When the section is absent (a legacy summary, or the model omitted section 6), the old extraction still copies `## Decisions & Rationale` into `decisions` and `## Verified Facts & Dead Ends` into `gotchas`. Every failure is best-effort: a full shard never aborts compaction.
- `/remember [global:] [topic:] <note>` and `/memory [list | read [global:]<topic> | search <query> | recall <query> | delete [global:]<topic> <match>]` expose the same store to the user.

**c) Session history: append-only tree JSONL** (`session.ts`)

- Files live outside the repo: `~/.xlr/sessions/<encoded-cwd>/<YYYYMMDD-HHMMSS>_<id>.jsonl` (`0o600`, dir `0o700`).
- Every line is one entry with `id`/`parentId`: a `session` header (cwd, model, start git state), `message` (the exact `Message` object + optional `usage`), `checkpoint` (turn number + git shadow snapshot), `compaction` (summary, `firstKeptEntryId`, before/after tokens, chunks), `transcript` (edited `messages` snapshot + before/after tokens from `<session>.live/transcript.json`), `tasks` (structured task list snapshot), or `head` (`targetId`, reason `undo`/`resume`/`tree`). The last line decides the active leaf; a `head` entry makes its target active, so an undo or branch switch keeps the old branch in the same file. `buildSessionTree` returns the tree nodes (`formatTreeLine` labels) for `/tree`.
- Appends are serialized through one promise queue and compute their parent inside it, so concurrent writes form a chain and never interleave lines. `loadSession` drops only a truncated **last** line; a missing/invalid header throws `invalid session file: ...`.
- `buildSessionContext(entries, leafId?)` walks the active lineage (cycle-guarded), applies the latest of `"compaction"` or `"transcript"` (for `"compaction"`: summary message + messages from `firstKeptEntryId`; for `"transcript"`: the snapshot `messages` + any subsequent `"message"` entries), merges a summary with a following user turn, and repairs history so every retained `assistant(tool_calls)` has exactly its tool results and no two `user` turns are adjacent.
- `/resume` lists sessions (id, message count, first-user preview), loads one and replaces `agent.messages`; when the recorded `git.head`/`git.branch` differs from the current repo it warns `⚠ Repo state changed since session was saved (...)`. `/clear` starts a fresh session; `/undo` moves the head to the checkpoint's parent and rebuilds the context.

**d) Git shadow snapshots** (`captureGitSnapshot`, `restoreGitSnapshot`)

- Capture: only inside a work tree; `head`/`branch` from `rev-parse`/`branch --show-current` (unborn HEAD → `""`), then `git add -A` + `git write-tree` with a **temporary `GIT_INDEX_FILE`** in the OS temp dir (never pre-created: git rejects a 0-byte index). The tree covers tracked + untracked non-ignored files; the temp index is always removed.
- Restore: refuses when `snapshot.head` no longer matches the current HEAD (external commits/branch switch) unless forced, and when the tree is already identical (no-op). Files in the current tree but not the target tree are unlinked strictly inside `cwd`; the target tree is written with `read-tree` + `checkout-index -a -f` under another shadow index. The user's real `.git/index`, `HEAD`, stash and every `.gitignore`'d file are never touched.
- Every git child goes through `spawnTool()` with inherited `GIT_*` overrides cleared and `LC_ALL=C`.

---

## 6. Context (`context.ts`)

Layers, cheap first, expensive last (plan `docs/plan-context-resilience.md`). The loop runs the compaction check through
`beforeModelCall` **before every model call**; the budget is the ACTIVE context window `cfg.contextWindow`, which follows
the selected model by default (see "Flex context" below) and falls back to `128_000`.

| Layer | When | What it does | Calls the LLM? |
|---|---|---|---|
| 1. Clip output | Every tool run | Limit to 30KB; longer results are also spilled to `.live/outputs/` | No |
| 2. Structured distillation | `used >= status.compactLimit` or `/compact [focus]` | Summary in 5 sections of older turns; a long single user turn is split and summarised too | Yes, active model, `tools: []` |
| 3. Emergency fallback | Layer 2 throws/returns empty while automatic | Drop older turns, keep previous summary + recent tail, warn | No |
| 4. Reactive recovery | The router rejects the request | `onModelError`: force-compact on overflow, strip reasoning on a 400 reasoning rejection, retry once | Yes (compaction) |

- **No automatic pruning (KV-cache preservation)**: `beforeModelCall` no longer prunes tool results at 60%. Nothing in the
  history is rewritten before `status.compactLimit`, so the request prefix stays byte-identical from 0% up to the
  compaction line and a router's prompt cache keeps hitting (`cacheHitRate` in `status()` reports it). `pruneToolResults`
  and `PRUNE_THRESHOLD` stay exported (emergency fallback, oversized-chunk reduction, existing tests); the `context`
  event still carries the `prune` action for a caller that prunes explicitly.
- **Effective compaction limit** (`effectiveCompactLimit(contextWindow, softCap?)`): `base = min(window - RESERVE_TOKENS,
  floor(window * COMPACT_THRESHOLD))` (`RESERVE_TOKENS = 16_384`; a window at or below the reserve uses
  `max(1, floor(window * COMPACT_THRESHOLD))`), then `min(base, cap)`. The cap is `softCap` when it is a safe integer ≥ 1,
  `Infinity` when it is `null` (off), and otherwise the DEFAULT cap `200_000` — but only for a window above
  `SOFT_CAP_MIN_WINDOW = 250_000`, so a large-window model stops at 200k instead of rotting its context. `status()`
  reports the result as `compactLimit`, next to `limit`; every context decision still reads the ACTIVE limit.
- **Token accounting**: `estimateTextTokens` splits ASCII prose (~4 chars/token), symbol-dense code/JSON (~3.2) and non-ASCII/Vietnamese/CJK (~1.8); `estimateMessageTokens` counts role overhead, content, tool-call names/arguments and all reasoning fields. `createContextTracker` reports `estimate` before any usage and `usage` afterwards: `prompt_tokens + completion_tokens` for the counted history, plus an estimate of tool results/user turns appended since. `reset()` runs on `/clear`, `/undo`, `/resume`, `/compact`. `setLimit(contextWindow)` (exported `DEFAULT_CONTEXT_WINDOW = 128_000`) moves the ceiling **in place** and keeps the recorded usage: the router's count still describes the conversation, only the percentage it is measured against moves (a valid value only: `Number.isSafeInteger` and `>= 1`). `setSoftCap(number | null | undefined)` moves the anti-context-rot cap the same way (`undefined` = default rule, `null` = off).
- **Fingerprint-validated usage**: `recordUsage(usage, messagesAtCall, fp?)` stores a SHA-256 of
  `JSON.stringify(messagesAtCall)` plus a SHA-256 of the request metadata `fp = { model?, systemHash?, toolsHash? }`.
  `status(messages, fp?)` uses that baseline only while the prefix still hashes the same and the metadata matches;
  otherwise it falls back to `estimate`, so a mutated/replaced history or a `/model`/system/tools switch is never
  measured with a count that described another request. The legacy `recordUsage(usage, count)` overload skips the
  prefix hash, and a `status()` call without `fp` skips the metadata check, so every existing caller keeps its behavior.
  `cacheHitRate` is `min(1, cached_tokens / prompt_tokens)` when the router reported both.
- **Flex context** (`DEFAULT_CONTEXT_WINDOW`, `parseContextWindow`, `fmtTokens`, all in `context.ts`): the limit's source is one of `env` (`CONTEXT_WINDOW` in `.env`), `manual` (`/context <value>`), `router` (the `/models` metadata of the current model) or `default` (`128_000`). Precedence is manual > env > router > default; `manual` and `env` survive `/model` switches, while `router`/`default` are the auto mode that follows the current model. Every change goes through one `applyContext(limit, source)` in `index.ts`: it assigns `cfg.contextWindow` (so `beforeModelCall`, `/compact` and `pruneToolResults` read it immediately), calls `tracker.setLimit(limit)` and refreshes the TUI meter. `parseContextWindow` accepts a plain positive integer (`128000`) or a k/m shorthand (`128k`, `1m`, `1.5m`, case-insensitive, trimmed); `fmtTokens` renders `512`, `12.4k`, `128k`, `1M`, `1.05M`.
- **Usage**: the tracker prefers real SSE `usage` (see §1); the TUI meter shows `42.1k/128k (33%)` from `status()`.
- **Cut boundary** (`findCutPoint`, with `findCutIndex` kept as the user-boundary wrapper): `findCutPoint(messages,
  keepRecentTokens)` walks the history with a set of unresolved `tool_call_id`s and records every index where nothing is
  pending and the message is a `user` or an `assistant` message (never a `tool` message, never inside an
  `assistant(tool_calls)` + `tool` group). A dangling tool call at the end returns `{ cut: 0 }`. It then walks back from the
  last message until the recent tail reaches `keepRecentTokens` (that index is `target`) and cuts at the LAST valid
  boundary at or before it: `{ cut, turnStart, split }`, where `turnStart` is the user message that opens the turn
  containing `cut` and `split` is true when the cut landed inside that turn. `findCutIndex` keeps its old contract — 0 or the
  index of a `user` message — for existing callers and tests.
- **Distillation** (`compactMessages`): computes the cut with `findCutPoint`, keeps the recent tail verbatim and asks the **active** provider/model (no separate compaction-model override, no tool schemas) for exactly `## Goal & Invariants`, `## Decisions & Rationale`, `## Files & Symbols`, `## Verified Facts & Dead Ends`, `## Active Work & Next Step`, and `## Durable Memory Updates`. The sixth section is a compact directive list for the durable-memory flush: `- ADD [topic] <note>`, `- ADD [global:topic] <note>`, `- SUPERSEDE [topic] <old> => <new>` or `- none`. It stays intact in the summary; `context.ts` never writes memory itself. `previousSummary` triggers an incremental merge; `focus` prioritises a topic. When the older slice exceeds `max(4000, 45% of the window)`, it is partitioned at user boundaries and each chunk is mapped (a single oversized turn has its tool results pruned first), then one reduce call merges previous + chunk summaries. When `split` is true, the slice BEFORE the turn (`messages[0..turnStart)`) is distilled with the six-section format as usual and the turn's own earlier steps (`messages[turnStart..cut)`) with `SPLIT_FORMAT` (`## Original Request`, `## Early Progress`, `## Context Needed to Continue`; never inferred from later messages), each chunked the same way when it exceeds the chunk budget; the one summary is the prior-turns summary followed by `## Current Turn (Earlier Steps)` and the earlier-steps summary.
- **Assembly**: the summary is wrapped as `[Context summary from earlier turns]`. A cut that lands on a `user` message merges it into that user turn, so no two `user` turns are ever adjacent (`firstKeptIndex` points at it). A split cut lands on an `assistant` message, so the summary becomes its own `user` message directly before the kept tail — still exactly one `user` → `assistant` step.
- **Sanity guard**: a compaction that would not shrink the prompt (`tokensAfter >= tokensBefore`) is rejected. The original
  history is returned unchanged with `skipped: true`, `tokensAfter = tokensBefore` and
  `warning: "compaction summary did not reduce context size; kept original history"`; nothing is persisted and no summary
  replaces the old one. A `fallback` result is never rejected (it is the last resort).
- **Fallback**: only automatic compaction passes `allowFallback`; an explicit `/compact` reports the provider error. On failure the older slice is dropped (not summarised), `previousSummary` and the recent tail stay, `fallback: true` and `warning: "compaction failed (<reason>); fell back to truncation"` are returned. An aborted signal rethrows without mutating history.
- **Reactive recovery** (`isContextOverflowError`, `isReasoningRejectError`, `stripReasoningFields`; all pure):
  `isContextOverflowError` first returns false for any rate-limit/throttling text (HTTP 429, `rate limit`, `throttl`),
  then true for HTTP 413, `code: "context_length_exceeded"`, or the multi-router overflow messages listed in the plan. A
  rate-limit error therefore never triggers compaction. `isReasoningRejectError` needs an HTTP 400 / invalid-request status
  AND reasoning/encrypted/thinking/signature/thought text AND no `effort`/`reasoning_effort` text: an effort-validation
  error is a request-shape problem that stripping history cannot fix. `stripReasoningFields(messages)` is pure and returns
  new messages without `reasoning`, `reasoning_content`, `reasoning_details` on assistant messages and without
  `tool_calls[].extra_content`, plus `strippedCount`.
- **Invariant**: none of these layers may remove reasoning fields from a retained assistant message or orphan a `tool_call` from its result (DeepSeek 400 / OpenRouter signature loss). Removing them is the explicit, retried
  `reasoning_strip` recovery only.
- **Live editable transcript (`src/transcript.ts`)**: `<session>.live/transcript.json` exposes the active `Message[]` array for direct inspection and curation by the LLM (or user), paired with `<session>.live/transcript.last_good.json` (`0o700` dir, `0o600` atomic writes). `syncOut(messages)` writes both files (`last_good` first) and records a SHA-256 hash plus the synced message count. `createTranscriptWriter` serializes `syncOut` calls per active session so a queued write cannot land in a rotated session. Before every model call (`beforeModelCall`), `syncIn(currentMessages)` runs before auto-compaction: if `transcript.json` changed on disk, `validateTranscript` checks JSON/array shape, allowed roles (`user`/`assistant`/`tool`, never `system`), `user`-first, no consecutive `user` turns, non-empty `assistant` messages, valid native reasoning blocks, and exact `assistant.tool_calls` ↔ `tool` pairing. Valid edits merge any in-flight tail appended after the synced count (e.g. the `edit` tool call + result or a new user prompt), persist a `type: "transcript"` entry in `session.jsonl`, update `transcript.last_good.json`, reset `ContextTracker`, and emit `transcript_sync`. Invalid edits atomically restore `transcript.json` from `transcript.last_good.json` (falling back to `currentMessages`), emit `transcript_rollback`, and surface the reason once in the next turn's ephemeral in-context meter.

---

## 7. Terminal UI (`ui.ts`)

**Memory commands (v2).** `/remember [global:] [topic:] <note>` writes a note; the optional `global:` prefix selects the `_global` scope, and a topic may follow it as `global:<topic>: <note>` or `global:<topic> <note>` (no topic means `decisions`). `/memory` exposes the store: `list` (project and `_global` shards), `read [global:]<topic>`, `search <query>`, `recall <query>`, and `delete [global:]<topic> <match>`. A whole-line command only: `/memory is broken` stays text for the model.

No dependencies beyond Bun; `theme.ts` builds ANSI strings directly, `readline` is used only for line-mode input and setup wizards (`index.ts`, `providers-cli.ts`), and `ui.ts` contains only functions that return plain strings, pure except where it asks the file system where a `write`/`edit` prompt would really write (`formatApproval*`, approval details). The loop and the UI are separated by `onEvent` / `approve`.

*(The mock-up below is the PR 6–9 version; the current interface follows §7c.)*

```
xlr · model claude-sonnet · localhost:20128
cwd C:\project · /model · /exit · ctrl+c stops the turn

› find the chat function declaration, then add a timeout

Let me look first.
● search "function chat"
  └ src/provider.ts:12
● write src/provider.ts
    - const res = await fetch(url, { method: "POST", body })
    + const res = await fetch(url, { method: "POST", body, signal: AbortSignal.timeout(60_000) })
┌ shell wants to run: bun test
└ allow? [y]es / [n]o / [a]lways
● shell bun test
  └ 3 pass · 0 fail (+12 hidden lines)

Added a 60s timeout to chat(), tests still pass.

› type a message…
ctrl+c stops the turn · /clear · /model · /exit            12.4k tokens · 3 turns
```

The animated spinner and the fixed bottom bar are hand-written with ANSI strings in `term.ts` (see §7b), not Ink/OpenTUI: the repo has no dependencies beyond Bun and git. *(The owner decided this in PR 7.)*

**Done (PR 6)**: banner, git warning, `[y/n/a]`, `/model`, `/exit`, steering/follow-up. Not done: `/help`, `/clear`, `/resume`, `/undo`, the token bar, Alt+Enter, the full `write` diff (it shows the path + first 5 lines). The mock-up above is the target; the current version differs in that: there is no `-`/`+` diff for `write` (only the path and the `+` lines), there is no token bar and no `/clear`, and `… (+N hidden lines)` sits on its own line; the `tool_start` line does not add quotes around the arguments (`● search function chat`); for `write`, the box `┌ write wants to run: <real target>` with the `+` lines appears BEFORE approval, and only after approval comes `● write <path as the model sent>` and the result line; there is no `type a message…` hint line.

---

## 7b. Bottom-pinned prompt bar (`term.ts`, PR 7)

**When it is on.** When `stdin.isTTY && stdout.isTTY` and `NO_TUI` is not `1`. Every other case (pipe, CI, the whole existing test suite) uses the line mode in §7/§8, without changing a single byte. `NO_TUI=1` is the escape hatch when a terminal draws the bar wrongly. A terminal that reports 0 columns or 0 rows (a PTY with no size set: `docker exec -t`, `script`, some CI) also uses line mode: `isTui()` requires `columns > 0` and `rows ≥ 4` (below 4 rows the bar and the scroll region cannot both fit, so line mode it is). Readline is created only when a line really needs reading (the wizard, or line mode) and is closed when the bar comes up. In TUI mode with an existing config it does **not** exist: readline swallows half a typed line when it is closed, so characters typed while the config is still being read must be left for the bar to read (the console keeps them, and those bytes reach the bar after entering raw mode). If the wizard does run, the queued lines are handed to the bar as submissions (`Term.send`).

**Layout.** The `rows × cols` screen splits into two parts. On top is the scroll region: rows `1` to `rows - h`, set with DECSTBM `ESC[1;{rows-h}r`. Below is the bar, `h` rows high, made of: top border, 1 to 5 input rows (growing with content), bottom border, status line. Border style, `running` position, status line and size scale follow §7c.

```
◆ … output scrolls here (banner, answers, tool blocks, approval box) …

───────────────────────────────── ⠋ running
› stop, do it differently▌
────────────────────────────────────────────
C:\xlr-try                    deepseek-flash
```

- **A single write path for output.** Everything xlr prints (streamed text, tool lines, approval box, `↳`, errors, banner) goes through one function. That function saves the cursor, jumps to the end of the scroll region, writes, then puts the cursor back where it belongs in the bar. No other path writes straight to `stdout`, so output never draws over the bar. Command output (`/model`, error lines, the approval box) goes through `writeLine`: it emits a newline first when the line above is unfinished, so an answer that ends mid-line followed by `/model` does not glue together as `modelmodel: …`. The last grapheme of a delta that the next delta can still join is held back for that delta: it ends with ZWJ or VS16, is a lone flag character (regional indicator), or is an emoji presented as emoji (`\p{Emoji_Presentation}`, like 😀 👨) that a ZWJ at the start of the next delta could join. Letter-like characters such as ©, ™, ✔, ▶ are not held. `writeLine` treats the held part as an unfinished line (a newline before printing). Thus `col` counts a joined grapheme exactly once, even when the split is before a ZWJ (`👨` | `\u200d👩`) or between the two halves of a flag. If the next delta does not join, the held part is written before it; at the end of the turn the held part is flushed.
- **Resize** (`stdout` emits `resize`; batching and the clear region follow §7c): recompute `h` and the scroll region, redraw the bar at the new bottom row. In a short window the bar shrinks by the rule of `renderBar` below, and the scroll region always keeps at least 2 rows (xterm, VTE and tmux ignore a 1-row DECSTBM).
- **First draw and when the bar changes height.** The first draw pushes the old screen up by exactly `h` lines before drawing the bar, so whatever the shell printed stays on screen (no alt screen: output must stay in the scrollback). When the bar grows, the last output line scrolls up to sit against the bar; when the bar shrinks, the scroll region scrolls down (`ESC[nT`) so output sits against the bar, leaving no gap. A bar height change does not lose the column of an unfinished output line: that line moves with it, and the next delta continues right after its last character instead of overwriting the start of the line. Only a window resize makes output start a new line.
- **Restore the terminal.** Every exit path (`/exit`, Ctrl+C while idle, Ctrl+D, EOF, SIGTERM, SIGHUP, `crash`) does: erase the bar's rows (so no "dead bar" is left on screen), reset the scroll region `ESC[r`, turn off bracketed paste `ESC[?2004l`, show the cursor, turn off raw mode, move the cursor to the very bottom. The exit code is as in §8. `crash` calls `close()` BEFORE printing the stack; otherwise the stack is printed over the bar and is unreadable. After the stack, whatever the running turn still reports (errors, `crash: the running turn was aborted`) is still printed, below the stack; only the redundant `› ` prompt of line mode is gone.

**Reading keys** (`parseKeys(text) → { events, rest }`, pure). Input is an already decoded string: the caller uses `TextDecoder` with `stream: true`, so UTF-8 cut between two chunks never reaches here. An incomplete escape sequence at the end of a chunk is returned in `rest`, and the caller prepends it to the next chunk. The events:

| Key | Input bytes | Event |
|---|---|---|
| printable character (including Vietnamese, emoji) | — | `{ kind: "text", text }` (a run of consecutive characters merged) |
| Enter | `\r` (or `\n`) | `enter` |
| Backspace | `\x7f` or `\b` | `backspace` |
| Delete | `ESC[3~` | `delete` |
| ← → ↑ ↓ | `ESC[D/C/A/B` or `ESCOD/C/A/B` | `left`, `right`, `up`, `down` |
| Home / End | `ESC[H`, `ESC[1~`, `ESC[7~`, `ESCOH`, `\x01` / `ESC[F`, `ESC[4~`, `ESC[8~`, `ESCOF`, `\x05` | `home`, `end` |
| Tab | `\t` | part of `text` (like Tab in a paste, not dropped) |
| Ctrl+C / Ctrl+D / Ctrl+S | `\x03` / `\x04` / `\x13` | `ctrlC`, `ctrlD`, `ctrlS` |
| Paste | between `ESC[200~` and `ESC[201~` | `{ kind: "paste", text }`: one event, CRLF and CR become LF, control characters inside are text, not keys |

An unrecognised escape sequence is skipped and produces no garbage text. `ESC O` reads parameter bytes (`0x20`-`0x3f`) and then a final byte just like CSI, so `ESC O 2 P` (Shift+F1 on Konsole, old xterm) or `ESC O 1;5A` is an unknown sequence: the whole sequence is dropped, it does not become the text `2P`. An unknown `ESC x` drops exactly one grapheme cluster (`Intl.Segmenter`), not one code point: `ESC` + a skin-tone emoji, a flag, a ZWJ family or a letter with a combining mark does not leave half a cluster as typed text; a cluster split across two chunks by the terminal is a known limitation (if the second half arrives on its own it becomes text). `ESC [ [` + one final byte is F1-F5 on the Linux console: an unknown sequence, the whole sequence is dropped, it does not take the second `[` as the final byte and then type the following letter as text. A paste without `ESC[201~` yet has all of that part in `rest`; past 1 MiB with still no `ESC[201~`, the part received so far is returned as one `paste` event (with the pure `parseKeys`, that is the entire remainder of the string), so a broken terminal cannot leave the bar frozen and hold unbounded memory. After that `createTerm` still treats the bytes that follow as belonging to the over-cap paste: they are dropped and never become keys (a CR in there is not Enter, an `/exit` line is not a command), until `ESC[201~` arrives or input goes silent for 100 ms. Only then are keys read again, so a Ctrl+C pressed afterwards still works. The first time bytes are dropped, xlr prints one line into the scroll region: `paste over 1 MiB: the rest was dropped`. An open paste that goes silent for 2 seconds (`PASTE_STALE`) is also a broken paste, but under a different rule: the part received goes into the draft as text, and every byte that arrives afterwards also goes into the draft as text — CR/LF is a newline, CRLF and CR normalised as in a paste body — so they never become keys: no sending, no command, no answer to an approval question. That "paste not closed" state ends when `ESC[201~` arrives (dropped, not typed) or when the user presses a key a paste cannot contain — Ctrl+C, Ctrl+D, Esc on its own, or an arrow / Home / End / Delete key (a complete escape sequence that forms a key) — that key works as usual; printable characters and Enter do not end it (Enter is a newline). Meanwhile the status line says `paste not closed: Enter adds a line · Esc to leave`; there is no "dropped" notice line because nothing was dropped. At most the last 5 bytes that could still be the start of `ESC[201~` are kept waiting for the terminator when switching into that state (`markerTail`). `ESC ESC`: the first ESC is a lone Esc key, the second ESC starts a new sequence. Likewise, `ESC` followed by a control byte (below `0x20` or `0x7f`: Ctrl+C, Enter, Backspace, Ctrl+D, Tab…) makes ESC a lone Esc key and that byte still its own key: terminals often pack several keys into one chunk, and a Ctrl+C pressed right after Esc must not be lost. `ESC CR` (and `ESC LF`) is an exception: it is Alt+Enter — one newline in the input box (`{ kind: "text", text: "\n" }`), never sent (the owner decided this in PR 8, so a slip does not send a half-written prompt). An incomplete escape sequence at the end of `rest` (a lone ESC, or `ESC [`, `ESC O` without a final byte; an open paste does not count) waits another 50 ms: if nothing arrives it is dropped, so a key typed right after it is not swallowed as its final byte. `createTerm` does this (the pure `parseKeys` has no clock), and while a paste is open it scans only the new part of the paste, not from the start again. The result does not depend on where the terminal cuts chunks: the same byte sequence cut anywhere gives the same key sequence and the same content sent. A dangling part of the previous chunk (an incomplete escape sequence) is never pasted into a paste body; text typed before `ESC[200~` in the same chunk is never lost, even when that paste exceeds the cap. (fix(term): a stale paste's tail is pasted text, never keys (review r4 R1))

**Line editing** (`edit(state, event) → { state, submit? }`, pure). `state` holds `text`, `cursor`, `history` and the position in history. The cursor and deletion follow **grapheme clusters** (`Intl.Segmenter`): a joined emoji or a letter with a combining mark is one step. `enter` returns `submit` with the whole `text` and then empties the input box. Text with at least one non-whitespace character and different from the last entry is added to history. ↑ and ↓ walk the session history; ↓ past the newest entry returns the draft being typed. Editing an entry recalled from history does not change history. `paste` inserts the whole block at the cursor. Inserting text can merge two graphemes into one (a base letter meets a combining mark, one half of a ZWJ emoji), and deleting a grapheme between two others can also merge them (the two halves of a flag either side of a character), so after every insert or delete the cursor jumps to the nearest grapheme boundary forward: a cursor inside a grapheme has nowhere to step, and every arrow and delete key becomes a no-op. Each key segments graphemes only around the cursor, not the whole draft, and that window starts at a real grapheme boundary (not in the middle of a flag run or a cluster longer than the window), so the result matches segmenting the whole string: with a 1 MB draft, one `edit` with an arrow or delete key takes under 20 ms.

**Drawing the bar** (`renderBar(state, { cols, rows, busy, frame, model, cwd, ask? }, memo?) → { lines, cursor: { row, col }, memo }`, pure: `memo` is the previous draw's layout, kept and passed in by `createTerm`; there is no module state, and it is dropped when the bar closes). Every line has width `Bun.stringWidth(line) ≤ cols` (display width, not `.length`). The number of input rows is the number of text rows needed after wrapping by `cols`, at most 5. Past 5, only the 5 rows containing the cursor are shown, and only the part around those rows is built: `renderBar` with a 1 MB draft of Latin or Vietnamese text builds in under 50 ms; with 1 MB of all emoji, CJK, tabs or combining marks, under 250 ms (the owner decided this in PR 8: this kind of draft is rare, and reaching 50 ms would require per-row caching). A newline is always a newline, in every script. All text in the bar goes through `clean()`. Status line *(PR 7–9 version; the current version is in §7c)*: while running it is `{spinner} running`, while idle it is `idle`, when a paste has gone 2 seconds without a terminator `paste not closed: Enter adds a line · Esc to leave`, then `· model · cwd`; cwd is clipped from the left with `…` to fit `cols`, and `\t`/`\n` in model or cwd become spaces before width measurement (one line, no broken layout). The cursor is placed AFTER knowing whether the grapheme wraps, so the cursor sits at the right spot when the break is on the next row instead of the last column of the row above. When `ask` has a value (waiting for tool approval), the first input row starts with the approval question instead of `› `. The spinner changes frame only while running, at most 10 times per second; while idle no timer runs. Each spinner frame rewrites only the **status line** (place the cursor on that row, `ESC[2K`, the status line, then return the cursor to the bar), not the whole bar (a large draft would flicker, and over SSH every row is a repaint). The full `draw()` runs only when the input box, cursor, `ask`, size or `busy` changes; the rendered input rows are cached by exactly those.

**Semantics unchanged from §8.** A `paste` only inserts a block into the bar, it does not send immediately: the user reviews or edits it and then presses Enter. Enter sends the whole bar content through `routeBlock(text.split("\n"), busy)`: one line is handled like `routeInput`, several lines are never a command. In TTY mode this mechanism replaces line gathering with `setImmediate`. A terminal without bracketed paste support sends a paste as characters with Enter mixed in, so an Enter followed immediately by another key (in the same chunk, or within 15 ms) is a newline in the input box, not a send; CRLF is one newline. Only an Enter after which nothing arrives for 15 ms sends, and that deadline counts from when the chunk containing the Enter was fully processed (after that chunk's own bar draw, so the time to draw a large draft does not count as nothing arriving), and it does not move when a chunk turns out to contain nothing. "Something arriving" counts an open paste (same chunk or not); an open escape sequence must be waited for: if it completes into a key, that is something arriving (a newline, before that key), if it completes into no key it does not count, and Enter sends as soon as that is known. That newline always stays in the right order, before whatever comes after it. An LF that is only the second half of a CRLF (dropped) does not count as something arriving, and is dropped only if it arrives within those 15 ms: a Ctrl+J pressed later is still Enter. A pending Enter is applied immediately (sending the draft as it was when Enter was typed) when stdin ends, and when an approval question comes up, so an Enter meant as a steer never becomes an empty answer to the approval question. While idle, the sent sentence is printed back into the scroll region as `› <sentence>` (through `clean()`), because raw mode does not echo typed characters. While running, the sentence sent is a steer and still prints the `↳` line as before. Tool approval: the content box is printed in the scroll region, the question lives in the bar, and the answer is typed in the bar under exactly the rules in §8 (empty Enter is "no", `a` on `write` asks again, an unclear answer asks again). When the question comes up, the draft being typed is put aside and the input row starts empty (a `y` draft never approves a tool by itself); when the answer is done, the draft comes back. Approval answers do not go into history, so ↑ does not recall `y`. When stdin ends, queued submissions are still processed to completion before `read()` returns `undefined`. Ctrl+C: while running, stop the turn; while idle, exit with code 0. Ctrl+D: only works when the input box is empty; while idle it exits with code 0, **while running it is ignored** (stopping a run is Ctrl+C's job). *(Unlike line mode, where EOF mid-turn exits with code 1: the owner decided this in PR 7 so a slip does not kill a long turn.)*

**Exact signatures** (tests follow exactly these types):

```ts
type Key = { kind: "text" | "paste"; text: string }
  | { kind: "enter" | "backspace" | "delete" | "left" | "right" | "up" | "down" | "home" | "end" | "ctrlC" | "ctrlD" | "ctrlT" | "ctrlS" };
type Editor = { text: string; cursor: number /* UTF-16 position in text, always on a grapheme boundary */; history: string[] /* oldest first, newest last */ };
type BarMemo = { text: string; cols: number; prefix: string; pad: string;  // the previous draw's layout: this exact draft, this exact cols/prefix/pad
  g: { rows: string[] /* text of each row */; starts: number[] /* text offset each row starts at */; total: number /* row count */; cur: { row: number; col: number } } };  // internal `Layout` of term.ts, not exported
export function initEditor(): Editor;                                   // text "", cursor 0, history []
export function parseKeys(text: string): { events: Key[]; rest: string };
export function edit(s: Editor, k: Key): { state: Editor; submit?: string };   // does not mutate s (returns a new state)
export function renderBar(s: Editor, o: { cols: number; rows: number; busy: boolean; frame: number; model: string; cwd: string; ask?: string }, memo?: BarMemo)
  : { lines: string[]; cursor: { row: number; col: number }; memo: BarMemo };   // row: index into lines; col: display column, both from 0; memo: pass back on the next draw
```

`lines` from top to bottom: `lines[0]` is the top border, then the input rows, then the bottom border, and finally the status line. The top border is a `─` string, the bottom border is a `─` string (§7c). The first input row starts with `› ` (or with `ask` while waiting for approval); continuation rows indent 2 columns. `lines` may contain SGR colour codes; width is measured with `Bun.stringWidth`, which ignores colour codes. `rows` is the screen height: `lines.length` never exceeds `rows - 2`, so the scroll region always keeps at least 2 rows. The number of input rows is limited by the remaining room, and there is always at least 1. When `rows < 6` both borders are dropped: the bar is just the input rows and the status line; the maximum number of input rows follows the scale in §7c. A screen shorter than 4 rows is not supported.

**Tests.** The pure part has unit tests. E2E runs in a real PTY (`Bun.spawn({ terminal: { cols, rows, data } })`, also on Windows via ConPTY) with a fake router: the bar sits on the bottom rows; a long stream does not draw over the bar; text typed during the stream appears only in the bar and reaches the model as a steer; a multi-line paste is one prompt; approval `y`/`n` typed in the bar; a PTY resize redraws the bar at the new bottom; on exit, the final output has `ESC[r` and the right exit code; `NO_TUI=1` in a PTY runs line mode.

---

## 7c. Compact `fx`-style interface (`feat/ui-fx`)

`xlr`'s terminal UI layout and inline-scrollback interaction model are based on Vercel's [`fx`](https://fx.sh) coding agent harness.

Plan: `docs/plan-ui-fx.md` (with subsequent categorized palette/badge updates in `docs/plan-simple-ui.md`). This section **wins** over anything in §7, §7b, §8 that says otherwise about layout, displayed strings, approval and tool results. Logic not stated here (reading keys, line editing, paste, routing, fail-closed approval, `clean()`, exit code) stays as it is.

### Target screen

```
xlr · deepseek-flash · ~/xlr (feat/ui-fx)

┃ Checking the tree first.

I'll inspect the repo status and term.ts.

● 2 tools
├ Ran git status
└ Read src/term.ts

⏺ Thinking
────────────────────────────────────────────────────────────────────
› also run the tests▌
────────────────────────────────────────────────────────────────────
deepseek-flash · high · ~/xlr (feat/ui-fx)
```

While asking for approval in TUI mode, the details print cleanly in the scroll region (no grey fill) and the footer switches to an interactive selector (`▸ 1. Yes`, `  2. No`, optional `  3. Always`, controlled via `↑`/`↓`/`Tab`, `1–3`/`y`/`n`/`a`, `Enter`, `Esc`).

### Palette (`theme.ts`)

Monochrome `fx-dark` 256-color palette (`240` dividers, `245` status/dim/output, `252` accent, `255` bright/code/user rail, `71` diff add, `167` diff del & error, `220` warning). When `NO_COLOR` is set (non-empty), all style wrappers return plain text with zero ANSI escapes.

### Header

A single compact line: `xlr · <model> · <cwd>` (with `~` home substitution, and ` (<branch>)` when inside a git repo), followed by the git warning if any. `hello guys !` is retired.

### User message card

In TUI mode, submitted prompts echo into scrollback via `formatUserCard`: a `YOU` badge line (palette `user`) followed by body rows wrapped to `cols − 2`, each prefixed with a cyan `│ ` rail.

### Model answers (`md.ts`)

Assistant replies stream through a line-buffered Markdown renderer (`createMarkdownStream`): each line is cleaned via `clean()` before trusted SGR escapes are applied, then flushed on `\n` or on any non-text boundary (`tool_start`, `tool_end`, approval, error, `end`). Supports fenced code blocks, headings, unordered/ordered lists, blockquotes, horizontal rules, inline code, bold, and italic. No `◆ ` prefix.

### Compact tool rows & grouping (`ui.ts`)

No grey background boxes (`ESC[48;5;236m` is retired). While a tool runs, the transient activity row displays its present-participle label (`Reading ...`, `Editing ...`, `Running ...`). Completed consecutive tools are batched until the next text segment, approval, user steer/follow-up, error, or turn end:
- Single tool: `● <summary>` (or `✗ <summary>` on error) plus optional indented `  └ <detail>` lines (dim) for shell output or errors.
- Multiple tools: `● <N> tools` followed by `├` / `└` child rows (`Read <path>`, `Edited <target> +A/-R`, `Wrote <target> +N`, `Ran <cmd>`, `Searched <pattern>`, `Fetched <url>`, `Searched web "<query>"`).

### Bar (`renderBar`), Activity row & Status line (`term.ts`)

`renderBar(s, { cols, rows, busy, frame, model, cwd, home?, activity?, effort?, branch?, color?, context?, plan?, tasks?, ask?, approval?, picker?, prompt? }, memo?)`:
- **Activity row**: when `busy` and `rows ≥ 6`, `lines[0]` is a transient shimmer row (`⏺ Thinking` / `⏺ Running ...`) immediately above the top divider. Each 100 ms tick rewrites only this single row. When `busy` becomes `false`, the row vanishes cleanly via DECSTBM scroll-down (`ESC[1T`). When `rows < 6`, the activity indicator moves into the status line.
- **Borders**: both borders are plain `─` repeated to `cols` in `divider` (`38;5;240m`), present iff `rows ≥ 6`.
- **Size scale**: `maxIn = clamp(⌊rows / 4⌋, 1, 5)` (with room for one gap row on rows ≥ 5), clamped so `lines.length ≤ rows − 2` always leaves at least 2 scrollback rows.
- **Status line**: left-aligned, dim (`38;5;245m`), ` · `-separated: `model [· [PLAN]] [· effort] [· ~/cwd [(branch)]] [· tasks done/total] [· 42.1k/128k (33%)]`. When `model` is empty, `(no model)` takes its place in `warn` (`38;5;220m`) from 20 columns on; below 20 it is dropped with the model segment. The context meter formats used/limit with `fmtTokens` (`context.ts`, shared with `/context` and the picker): `850/128k (1%)` below 1k, `42.1k/128k (33%)` above, and `900k/1M (90%)` at a million or more (`M` with up to two decimals: `1M`, `1.05M`, `10M`), and is `warn` (`38;5;220m`) at ≥ 75%, `error` (`38;5;167m`) at ≥ 90%. Narrow fallbacks, in order: `<55` cols drops the meter, `<40` drops cwd/branch and tasks, `<30` drops effort, `<20` drops model/PLAN. Unclosed-paste notice overrides the whole row when active; on tiny screens the activity text prefixes the model in the status line.
- **Resize**: 50 ms debounce, single redraw clearing the union of the reflow zone and old bar rows, preserving draft, activity, and active approval selector.

### Inline picker (`term.pick`)

Replaces the input rows between the dividers while it is open (no fill), stashes the draft, and hides the cursor. `↑`/`↓` move, `Tab`/`Ctrl+T` move forward, `Enter` selects (through optional `canConfirm`), `Esc`/`Ctrl+C` cancel. Items carry `{ value, label, detail? }`; `PickRequest` also supports `notice`, `status`, `saved`, `subscribe` (live refresh patches) and `canConfirm`. The picker renders at most `room - 2` rows (title, optional notice row, windowed items, optional one-line detail for the highlighted item, and one hint row), so a 500- or 2,000-item list stays inside the bar.

- `searchable`: typed characters append to a case-insensitive filter, Backspace removes one grapheme cluster
  (an emoji, flag or combining-mark letter is one step, never half of it). Every space-separated word must occur
  in the label or value. The title is `Select model (N) · type to filter` with no query,
  `Select model (k/N) · filter: <query>` with one. Selection is clamped to the visible items and starts at the
  first match when the filter changes. When the filter matches nothing, Enter is ignored (the picker stays open
  so the query can be fixed); only Esc/Ctrl+C close it.
- `onSave` (Ctrl+S): saves the highlighted **visible** item through the caller's hook. The hint row shows `saving...`, then the returned string (or `saved as default`); the item gets the `(default)` suffix. A failure shows `save failed: <reason>` and leaves the old default. The picker stays open, and the model is not changed.
- **Live refresh:** a `subscribe` callback patches `items`, `notice`, `status` or the title in place without closing the picker; selection follows the item **value** (stable ID), keeping the filter text. If the highlighted/current value disappears, selection is cleared (`selected: -1`, requiring a fresh choice) and Enter/Ctrl+S recheck `canConfirm`/membership against the latest snapshot, showing `model list changed; select again` when stale; a refresh from another connection generation is ignored.
- The **model picker** for an opted-in catalog labels each item with `formatModelHeading` (`Name (id)` or `id`) and shows `formatModelDetails` for the highlighted row (`context ... | output ... | thinking yes|no|unknown | effort ... | max ... | reasoning tokens ...`); the legacy (non-catalog) picker keeps `<id> (<fmtTokens(contextWindow)>)` as its label and also shows the details line. The value stays the model id, the saved default gets the `(default)` suffix, and an opted-in picker adds an `Enter model ID manually...` item. A stale catalog or a selected id missing from a complete snapshot appears in the `notice` row (`stale catalog...` / `current model is no longer listed for this key`).
- The **effort picker** (`/thinking` with no argument) uses `effortOptionsFor(model, protocol)`: advertised levels in provider order plus a separate `default` reset; levels the protocol cannot send exactly are shown as `(not available with this protocol: ...)` and cannot be confirmed; an unadvertised current setting stays visible with `(not advertised)`; `thinking: false` offers reset only; stale-catalog notice and live subscription use the same catalog hooks.
- Without `searchable`/`onSave` (the `/resume`, `/tree`, provider and custom wizard pickers) the base behavior is unchanged.

### Inline prompt (`term.prompt`)

Plan: `docs/plan-providers.md` §3.8. The single-line text field used by the `/providers` add/edit forms (a name, a URL, an
API key). It replaces the input rows between the dividers like the picker, stashes the draft, and renders three rows: the title,
`› <value>`, and a hint row (`Enter confirm · Esc cancel`).

- `promptEdit(state, key)` is pure: `Enter` submits the text, `Esc`/`Ctrl+C`/`Ctrl+D` cancel, a `paste` loses its line breaks
  (the field is one line), cursor moves and deletes go by grapheme cluster. ↑/↓, Ctrl+T and Ctrl+S do nothing (no history here).
- `promptRows(req, state, cols, color)` is pure: it draws `•` per grapheme for `mask: true` (an API key is never echoed), fills
  the row with the `placeholder` while the value is empty, scrolls a long value so the cursor keeps a column of room, and returns
  `cursor.row` **relative to its own three rows**.
- `renderBar` adds the rows already pushed above the block (the activity row) to that `cursor.row`, so the cursor lands on the
  input row rather than on the title. The prompt **keeps the cursor visible**: unlike the picker and the approval selector, it is
  a text field the user types into, and a masked value shows no other position marker.
- The value is handed to the caller only: it never enters the editor history and never reaches the scroll region. `Esc`, `Ctrl+C`,
  EOF and `close()` resolve `undefined`; an approval question takes precedence (a prompt is closed first).
- Every grapheme drawn in the field goes through `clean()` (a tab becomes a space), so a value that came from a saved profile or a
  hand-edited store cannot send an escape to the terminal; the cursor still maps through the raw text.

### Approval

- **Scrollback details**: `formatApprovalDetails` prints 2-space indented details with no grey background (`shell`: `$ <wrapped command>` up to 20 lines; `write`: `write <real target>` + green `+` lines; `edit`: `edit <real target>` + `(N same lines)` + red `-` / green `+` lines).
- **TUI selector (`term.askChoice`)**: replaces the input rows between the dividers while stashing the draft and hiding the cursor (`ESC[?25l`). `↑`/`↓`/`Tab` move selection, `Enter` confirms, `Esc` denies (`"no"`), `1`/`y` → `"yes"`, `2`/`n` → `"no"`, `3`/`a` → `"always"` (only when `alwaysable`; ignored otherwise), `Ctrl+C` aborts (`"no"`). Collapses to a single compact row on tiny screens (`rows < 10`).
- **Line mode / `NO_TUI=1`**: prints `formatAsk` (`Allow <tool>: <arg>?  [y]es [n]o [a]lways `) and reads text input through `parseApproval`, with all fail-closed rules unchanged.

### English strings

Every string the program prints is English (the design docs are in English too). Table of exact strings:

| Where | String |
|---|---|
| running | `⠋ running` |
| paste over the cap | `paste over 1 MiB: the rest was dropped` |
| paste not closed | `paste not closed: Enter adds a line · Esc to leave` |
| result's hidden lines | `… (+N hidden lines)` |
| command too long | `… (+N hidden lines: command too long, deny if unsure)` |
| write has more lines | `(+N more lines)` |
| edit: unchanged context | `(N same lines above)` / `(N same lines below)`, `line` when N = 1 |
| edit: one side unchanged | `- (no lines removed)` / `+ (no lines added)` |
| edit: empty or non-string side | `(empty: the tool will refuse)`, `(deletes the matched text)`, `(not a string: the tool will refuse)` |
| write outside cwd | `(outside the working directory or invalid: the tool will refuse)` |
| always | `[a]lways = every <tool> call, for the rest of the session` |
| git: inside `.git` | `inside the .git directory, not a working tree` |
| git: not a repo | ``⚠ This folder is not a git repo (git is used for undo). Run `git init` to enable it.`` |
| git: exit code | `git exited with code N` |
| git: other error | `⚠ Could not check git: <why>` |
| wizard: opening | `Config will be written to <file>` |
| wizard: base URL | `OPENAI_BASE_URL (e.g. http://localhost:20128/v1): ` |
| wizard: key | `OPENAI_API_KEY (leave empty for a local router): ` |
| wizard: Tavily key (first run) | `TAVILY_API_KEY (Tavily Search key — create one at https://app.tavily.com/home, paste it here; Enter to skip, web search will be off): ` |
| wizard: Tavily key (`--setup`) | `TAVILY_API_KEY (Tavily Search key — https://app.tavily.com/home; Enter keeps the old key): ` |
| wizard: Tavily left empty | `web search off: TAVILY_API_KEY is not set (URL fetch still works). Create a key at https://app.tavily.com/home to enable web search.` |
| wizard: invalid value | `invalid value, try again` |
| wizard: cannot save | `this value cannot be saved correctly in a .env file, change it and try again` |
| wizard: value pair | `  these values cannot be written together to the .env file (their quotes interfere), start again` |
| wizard: old file | `the old file has a multi-line value containing a wizard variable name; fix it by hand or delete the file, then run --setup again` |
| `--setup` overwrite | `overwrite <file>? [y/N] ` |
| `--config` missing | `config file not found; use --setup to create it` |
| no model | `No model selected. Run /model to choose one, or /model <name> to set manually.` |
| status: no model | `(no model)` |
| model picker: title, empty filter | `Select model (N) · type to filter` |
| model picker: title, filtered | `Select model (k/N) · filter: <query>` |
| model picker: hint | `↑/↓ move · Enter select · Ctrl+S save default · Esc cancel` |
| model picker: Ctrl+S saved | `saved as default` |
| model picker: Ctrl+S failed | `save failed: <reason>` |
| line mode: manual hint | `use /model <name> to select` |
| model list failed | `model list failed: <error>` then `use /model <name> to set one manually` |
| model list empty | `model list is empty` then `use /model <name> to set one manually` |
| model list cancelled | `model list cancelled` |
| context: status | `context: <fmtTokens(used)>/<fmtTokens(limit)> (<percent>%) · limit: <limit> (<source>) · cap: <n> (<default|manual>)` — the ` · cap: …` field only appears for an ACTIVE cap (` · cap: off` after an explicit `/context cap off`), and ` · cache: <n>%` only when the router reported cached tokens |
| context: manual | `context: <fmtTokens(n)> (manual)` |
| context: invalid | `context: invalid limit "<arg>" (use a positive integer, e.g. 128000, 128k, 1m, or "auto")` |
| context: auto | `context: <fmtTokens(limit)> (<source>)` |
| context: auto while busy | `context: 128k (default; model metadata unavailable while busy)` |
| context: cap set | `context cap: <fmtTokens(n)> (manual)` |
| context: cap off | `context cap: off` |
| context: cap auto | `context cap: <fmtTokens(n)> (default)` or `context cap: off` |
| context: cap invalid | `context: invalid cap "<arg>" (use a positive integer, e.g. 200k, or "off"/"auto")` |
| model selected | `model: <id> (context: <fmtTokens> <source>)` |
| prompt hint | `Enter confirm · Esc cancel` |
| provider startup / switch | `provider: <name> (<host>)` / `provider: <name> (<host>) · model: <id> (context: <fmtTokens> <source>)` |
| providers list: no profiles | `no saved providers` |
| providers list: no active profile | `no active provider: using the .env config` (with the router, `… (using the .env config (<host>))` in the in-session list) |
| providers list row | `▸ <name> · <host> · key <mask> · <format>[ · <model>]` (`▸` marks the active one) |
| providers mask | `(none)` (empty key), `••••` (8 characters or fewer), `<first 4>…<last 4>` |
| providers store warning | `providers file is readable by other users; chmod 600 <file>` |
| providers saved | `saved provider "<name>" (<host> · key <mask>)` |
| providers active (CLI) | `provider "<name>" is active: xlr now uses <host>[ · model <id>]` |
| providers removed (CLI) | `removed provider "<name>"` / `active provider: <name>` (use) |
| providers cancelled | `cancelled` |
| providers menu | `Providers`, `+ Add provider...`, `✎ Edit provider...`, `✕ Remove provider...` |
| providers remove confirm | `Remove provider <name>?` → `No, keep it` / `Yes, remove it and its key` (TUI); `<name>` + `and its key? [y/N]` (line mode) |
| providers: busy | `cannot run /providers while a turn is in progress (press Ctrl+C to stop first)` |
| providers: bad name | `invalid provider name "<name>" (lowercase letters, digits, dot, dash, underscore; max 48)` |
| providers: bad URL | `invalid baseUrl "<url>" (must be an http:// or https:// URL)` |
| providers: bad protocol | `invalid protocol "<p>" (use chat-completions, responses, anthropic or gemini)` |
| providers: bad format | `invalid format "<f>" (use openai, deepseek, openrouter)` |
| providers: unknown name | `no provider "<name>" (see /providers list)` / `no provider "<name>" (see `xlr providers list`)` |
| providers: key needed | `the <preset> preset needs an API key` |

Strings that were already English (`model: …`, `Error: …`, `stdin closed: the running turn was aborted`, `↳ steer: …`) stay as they are.

---

## 8. Entry point (`index.ts`, `config.ts`, `commands.ts`, `providers-cli.ts`): config, wizard, REPL

- **CLI dispatch**: `index.ts` routes `xlr providers ...` to `providersCli` before anything else, then parses flags with `parseCliFlags` (`util.parseArgs` strict; flag errors print one line and exit `2`), handles `--help` (`USAGE`, exit `0`), routes `-p`/`--print` to `print.ts` before any TUI/readline work, and otherwise runs the interactive startup/loop. `-c`/`--continue` resumes the most recent project session, `-r`/`--resume <id>` a session by id/unique prefix (both also work with `--print` unless `--no-session`); `--config`/`--setup` select the config file and wizard. Config loading, validation, `resolveConfig`, the wizard, `saveModelToEnv` and `checkGit` live in `config.ts`; slash commands and `/providers` TUI flows in `commands.ts`; `xlr providers` CLI parsing/forms in `providers-cli.ts`; shared session/compaction/transcript wiring in `runtime.ts`.
- **Config belongs to xlr, not to cwd.** The single source is one file, read with `parseEnv` from `node:util`: the path comes from argv `--config <file>` or `--config=<file>` (`util.parseArgs` strict: an unknown flag or a missing value prints one line naming the flag and then exits non-zero, never falling back to the default config or the wizard), defaulting to `<xlr repo>/.env`. No config variable is read from `process.env` (not even the file path): Bun loads the cwd's `.env` into `process.env` by itself, so a project that can set the config path can redirect xlr's model and key. So that the project's `.env` (`HTTP(S)_PROXY`, `NODE_TLS_*`...) also does not leak into xlr's own `fetch`, the shebang is `#!/usr/bin/env -S bun --no-env-file` and the `start` script is `bun --no-env-file src/index.ts` (verified: the `bun link` shim on Windows keeps the shebang's flag).
- **Variables**: `OPENAI_BASE_URL` (required, must be an `http:` or `https:` URL), `MODEL` (optional; `/model` or the startup picker chooses one, and an unset value is `""`); `OPENAI_API_KEY` (default empty, a local router needs none); `API_PROTOCOL` (optional, one of `chat-completions`/`responses`/`anthropic`/`gemini`, default `chat-completions`, trimmed and case-insensitive: the wire protocol of an env/`--config` session; a saved profile supplies its own fixed protocol); `TAVILY_API_KEY` (optional; without it `web` `url` mode still works and `query` mode is a configuration error; read only from xlr's config file, never `process.env`, see "Key protection" below); `CONTEXT_WINDOW` (optional: unset means the limit follows the router's `/models` metadata per model, falling back to 128000; set means a hard override for every model — see "Context window (flex context)" below); `IDLE_TIMEOUT_MS`, `CONNECT_TIMEOUT_MS`, `MAX_RETRIES`, `RETRY_BASE_MS`, `RETRY_MAX_MS` (optional integers >= 0; 0 disables the timer/retries; see §1 retries); `REASONING_FORMAT` (optional, one of `openai`/`deepseek`/`openrouter`, default `openai`: the body shape of `chat-completions`, env-only so a session cannot change it and unused by native protocols); `REASONING_EFFORT` (optional, the starting level: `default`/`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`; empty or `default` = send no field; `/thinking` overrides it within the session); `SHOW_REASONING` (optional boolean: `on`/`off`/`true`/`false`/`1`/`0`/`yes`/`no`, default off); `SUBAGENT_MODEL` (optional subagent model override; a per-call `subagent` tool `model` argument wins). All are trimmed + lowercased; an unknown value is a startup error naming the variable and the value (`API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini (got "<val>")`); `REASONING_FORMAT` without `REASONING_EFFORT` is valid (nothing sent until `/thinking`). In `--print` mode errors use value-free safe form (`safeErrors: true`). Config errors: one line `Error: ... (file path)` naming the variable, on stderr, exit 1, no stack.
- **Extras**: `EXTRA_HEADERS` and `EXTRA_BODY` (optional, one line of JSON each) are read only by `loadConfig`, so they apply in env/`--config` mode across all four protocols and are ignored when an active profile drives the session; a profile uses its own `headers`/`extraBody` instead. `EXTRA_HEADERS` maps header names to string values; `EXTRA_BODY` is a shallow body override where `null` deletes a default key. Startup errors match §1 exactly and name the variable and at most one key/header, never a value. `--setup` keeps both lines byte-for-byte, and `childEnv()` drops both names so a shell child never inherits them.
- **Explicit `--config`**: if the user passes `--config` and the path does not exist, print an error naming the path with the hint `use --setup to create it` and exit 1, without asking the 3 questions and without creating a file (a mistyped path must not silently open the wizard). If the path is a directory (not a file), the error is `config path is not a file`, even with `--setup`. With no flag and no file at the default path, the wizard runs by itself. Only an ENOENT error means the file does not exist yet; other errors (EACCES, ENOTDIR, ELOOP...) exit at once with that exact error, without opening the wizard.
- **`--setup`** (`parseArgs`: `setup` is a boolean): always runs the wizard and writes to `--config <file>` or the default path. Before asking anything (`ensureWritable`), the target must be writable: the NEAREST existing ancestor must be a writable directory (a missing directory is created by the write itself, so `--config <new directory>/.env` still works), and the target file, if it exists, must not be read-only; otherwise print `config file is not writable: <path>` to stderr, exit 1, without asking for the key (Windows cannot read directory permissions this way, but a read-only file is still caught). If the file exists, first ask `overwrite <path>? [y/N]`; only `y`/`yes` writes, any other answer exits 0 without touching the file. The wizard replaces exactly 3 keys `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `TAVILY_API_KEY` (including the `export X=` form; the `MODEL` question is gone); every other line (`MODEL`, `CONTEXT_WINDOW`, timeouts, comments, blank lines, multi-line quoted values) is kept byte for byte, without CRLF normalisation. The write is atomic (the only way to write, including the first run): an old `<file>.tmp` is deleted first so the temp file is always created fresh, then `Bun.write` writes the content with `mode: 0o600` AND on POSIX `chmodSync(tmp, 0o600)` right before the rename (Bun.write does not guarantee applying the mode at creation — CI saw a 0644 file; Windows has no mode, so the file keeps the directory's ACL), the new content is written there and renamed over the old file, so an error halfway does not lose the config; if the write or rename fails, the `.tmp` is deleted (never leave the API key behind in a temp file; `.env.tmp` is also in `.gitignore`). Renaming replaces the file, so a `--config` that is a symlink becomes a regular file (the link target keeps the old version) and a file in an unwritable directory errors out (acceptable). If a multi-line value in the old file contains the name of one of the three keys, it stops before asking and writes nothing.

  Result for the three inputs (`--config` passed?, `--setup`?, file exists?):

  | `--config` | `--setup` | file exists | result |
  |---|---|---|---|
  | no | no | no | wizard runs |
  | no | no | yes | read the file |
  | no | yes | no | wizard runs |
  | no | yes | yes | asks `overwrite <path>? [y/N]`, then the wizard |
  | yes | no | no | error, exit 1 (hint `use --setup to create it`) |
  | yes | no | yes | read the file |
  | yes | yes | no | wizard creates the file |
  | yes | yes | yes | asks `overwrite <path>? [y/N]`, then the wizard |
  | any | any | is a directory | error `config path is not a file`, exit 1 |

- **First run** (no file, default path): asks `OPENAI_BASE_URL`, `OPENAI_API_KEY` (may be left empty) and `TAVILY_API_KEY`, writes the file and enters the session right away (written like `--setup`, see the bullet above: through `<file>.tmp` at mode 0600, then renamed). It does not ask for a model. A bad URL asks again; a value that cannot be saved correctly into the `.env` file also only makes that value be asked again. The whole file is written using the first quote style (no quotes, `"`, `'`, `` ` ``) under which `parseEnv(whole file)` reads back exactly all three values (it checks the whole file, because one line can change how the next line is read, for example an unclosed quote); if no style works (for example a value containing all three quote types), it asks again from the start.
- **Startup without `MODEL`**: in the TUI, after the header and the status row, `index.ts` runs the `/model` flow automatically (load the list, open the picker). Esc or a router error prints a short warning and keeps the user in the CLI. In line mode it prints `No model selected. Run /model to choose one, or /model <name> to set manually.` and makes no network request. A prompt while `cfg.model` is empty prints the same line and never reaches the agent (the provider also refuses, defensively).
- **`saveModelToEnv(envFile, model)`** rewrites only the `MODEL=` line (or appends one; several old `MODEL=` lines collapse to one), keeps every other line and its CRLF/LF ending byte for byte, uses the first quote style that makes `parseEnv` read the whole file back exactly, and writes atomically through a unique `<file>.<pid>.<random>.tmp` (`0o600`, `chmodSync` on POSIX, `renameSync`, the temp file removed on failure). Calls for the same resolved path are serialized through a promise chain, so Ctrl+S followed immediately by Enter runs in call order and the last call is the last write; different paths do not block each other. A read-only config or an IO error returns one warning line instead of throwing, so the session continues with the new model.
- **`/model <name>` and `/model`**: `/model <name>` changes the model for the rest of the session, keeps history, and **saves it as the new default** (`setProviderModel` in provider mode, `saveModelToEnv` in env mode). `createProvider(cfg)` reads `cfg.model` on every request, so `/model` only assigns `cfg.model` (agent and history stay as they are). It works while a run is in progress; with no argument while busy it prints the busy refusal. Every selection resolves the context window (`resolveModelContext` or a background `/models` fetch for an uncached model in auto mode) and prints `model: <clean(id)> (context: <fmtTokens> <source>)`. With no argument it loads the router's list: in the TUI it opens the searchable picker (current model pre-selected, the saved model marked `(default)`, hint `↑/↓ move · Enter select · Ctrl+S save default · Esc cancel`, `Loading models` activity, Ctrl+C aborts); Enter selects, resolves the limit, and saves; Ctrl+S saves the highlighted one as the default without changing the session model; Esc/Ctrl+C keeps the current model. The legacy (non-opted-in) picker labels each row `<id> (<fmtTokens(contextWindow)>)` (or plain `<id>`) and shows `formatModelDetails` for the highlighted row; the opted-in catalog picker labels rows with `formatModelHeading` + `formatModelDetails`, adds `Enter model ID manually...`, subscribes to live catalog snapshots, shows stale/delisted notices, and rechecks catalog generation + membership for both Enter and Ctrl+S (`model list changed; select again`); manual ID entry validates with `validateManualModelId` (`model ID is required` / `invalid model ID`) and is exempt from membership. Provider-mode saves re-read `providers.json`, verify the profile identity (`provider changed; reopen provider settings`) and only then apply/write, so a concurrent CLI edit or connection change cannot be overwritten. Line mode (legacy) prints `model: <current or (none)>`, `1. <id> (<fmtTokens> when known)` … `N. <id>`, and `use /model <name> to select`; opted-in line mode prints `formatModelDetails` rows and `use /model <name> to select`. A load failure is `model list failed: <error>` (plus `(current: <model>)` when non-empty) with the manual hint; an empty list is `model list is empty` with the manual hint (opted-in empty success prints `model discovery: no compatible models`); a cancelled load prints `model list cancelled`; startup with no model and a cancelled picker prints `No model selected. Run /model to choose one, or /model <name> to set manually.` A command is the whole line and nothing else (`routeInput`, see the command-parsing bullet below). Every other line starting with `/` (such as `/tmp is full`, `/model is returning 404, why?`, `/exit right now`, `/context is full`) is a normal prompt (or a steer while running) sent to the model: a sentence never changes the model name, the context limit or the session. An empty line while idle just redraws `› `. **Pasting several lines**: lines arriving in the same turn (same chunk, before the event loop goes idle — gathered with `setImmediate`) are joined with `\n` into ONE batch (`routeBlock`), and only then classified: a prompt while idle, a steer while running. A multi-line batch is never a command, even when the first line is `/exit` or `/model`: the whole block is text sent to the model. The pending read is kept when the batch ends (no line is lost).
- **`/thinking [level]`** is the third session-only command, with the same strict rule as `/model`: the whole line, and **no** token or exactly **one** whitespace-free token (`routeInput`), so `/thinking about it` or `/thinking high now` is a prompt sent to the model. It works while a run is in progress. With no argument it prints `thinking: <format-or-protocol> · <level>` (or `· default (no field sent)`; under `REASONING_FORMAT=deepseek`, `· default (no level field; reasoning_content placeholder still sent on tool-call turns — /thinking none to stop it)`) followed by `levels: ...`: with exact model metadata (`getCapabilityModel()` from the catalog or `findExactCachedModel`), levels come from `effortOptionsFor(model, protocol)` (advertised order + `default`; an unrepresentable level is marked `(not available with this protocol: <mapped>)`; `thinking: false` shows `default (reset only; model does not advertise thinking)`; `thinking: true` with unknown list notes `thinking supported; effort list unknown — protocol guidance`); without metadata it prints the allowlist `default|none|minimal|low|medium|high|xhigh|max` with `(the route may accept fewer)`. In the TUI with no argument it opens the effort picker instead (`/thinking` picker: advertised levels + `default (reset)`, unavailable levels blocked by `canConfirm`, current unadvertised level kept with `(not advertised)`, stale-catalog notice and live subscription when opted in, hint `↑/↓ move · Enter select · Esc cancel · Ctrl+T cycle`); Ctrl+T cycles with `nextEffortFor`. `default` removes the field for later requests; an allowlisted level assigns `cfg.reasoningEffort`, effective from the next request (the provider reads cfg per request); an unknown value prints `thinking: unknown level "<x>" (use default|none|minimal|low|medium|high|xhigh|max)` and **keeps the old level**. A known but unadvertised level is still a manual override and prints `⚠ reasoning effort <level> is not advertised for <id>`; `default` omits only xlr's field (it never removes `extraBody` or replay fields). The command does not change history (old reasoning is still echoed), does not change `REASONING_FORMAT`, does not write the file; `/model` does not clear the level. On a native protocol the confirmation names the protocol instead of the unused `reasoningFormat`, and the level maps to that protocol's own thinking fields (Anthropic `adaptive`+`output_config.effort`, Responses `reasoning.effort`, Gemini `thinkingLevel`); `default` sends no thinking field. With `REASONING_FORMAT=deepseek` and a request that has `tools`, the tool-call turn still carries the placeholder `reasoning_content: " "` at every level except `none`, including `default`/unset.
- **Context window (flex context)** — `feat/flex-context`, plan `docs/plan-flex-context.md`. `loadConfig` (in `config.ts`) returns `contextWindowOverride` (`int("CONTEXT_WINDOW", 1)`, `undefined` when unset) and `contextWindow` (`contextWindowOverride ?? DEFAULT_CONTEXT_WINDOW`); the session's `ContextSource` starts at `env` when the key is set and `default` otherwise. Precedence is `manual` (`/context <value>`) > `env` > `router` > `default`: `applyContext(limit, source)` is the only writer (cfg, tracker, meter). **Startup**: with a configured model and no `CONTEXT_WINDOW` (`contextSource !== "env"`), `index.ts` fires a non-blocking background refresh after the agent exists: on an opted-in catalog profile it calls `modelCatalog.refresh({ manual: false })` (the catalog callback also fills the legacy `modelCache` from complete snapshots and clears it on auth failure); otherwise it calls `listModels` and fills `modelCache` (`Map<string, ModelInfo>`). It never delays the header, first prompt or picker, and applies the router's limit only while a monotonic `contextGen` counter is unchanged, `cfg.model` is still the model it started for, and the session is in auto mode. Any failure keeps `128_000` (`default`) and is silent (a 401/403 model-list refusal may print one warning). The request uses the same `cfg` (xlr's own `.env`, legacy same-origin pagination guard; discovery uses strict `discoverModels`), and a shared `AbortController` is aborted by `shutdown()`, so a hanging `/models` never delays exit. `contextGen` is bumped by every explicit decision (`/model` selection or `/model <name>`, `/context <value>`, `/context auto`) and `routerGen` by a `providers` switch, and the catalog adds its own connection `generation`, so a slow answer from startup, an earlier `/model <name>`, or the previous router can never clobber a later state; an answer from the previous router is discarded before the cache is touched. In `env`/`--config` mode no `/models` request is made at startup or by `/model`. Context-window lookup keeps the legacy `findCachedModel` fallback (exact key, case-insensitive id, unique `/`-suffix); reasoning/effort **capability** lookup uses exact IDs only (`getCapabilityModel()` → `ModelCatalog.getModel` when opted in, else `findExactCachedModel`).
- **`/context [value|auto|cap <value|off|auto>]`** (session-only, never writes `.env`; works while a turn runs): with no argument it prints `context: <fmtTokens(used)>/<fmtTokens(limit)> (<percent>%) · limit: <limit> (<source>)` from `tracker.status` and the active source, then ` · cap: <n> (<default|manual>)` only while a cap applies (` · cap: off` after an explicit `cap off`) and ` · cache: <n>%` when the router reported cached tokens. With a value, `parseContextWindow` accepts a plain integer or a k/m shorthand; a valid one calls `applyContext(n, "manual")` and prints `context: <fmtTokens(n)> (manual)`, and it stays pinned across `/model` switches. An invalid one keeps the current limit and source and prints `context: invalid limit "<clean(arg)>" (use a positive integer, e.g. 128000, 128k, 1m, or "auto")`. `auto` clears the `manual`/`env` override: an empty model applies `128k (default)`; a model already in the cache applies `router` or `default`; with a cold cache it refreshes like `/model` — opted-in profiles call `refreshCatalog({ manual: true })` and recheck captured context/router/catalog generations and selected model after the await (printing the discovery error when it fails), legacy profiles call `loadModels()` (`listModels`); spinner `Loading models`, Ctrl+C aborts; it then prints `context: <fmtTokens(limit)> (<source>)` — except while a turn runs, where no request is made and it prints `context: 128k (default; model metadata unavailable while busy)`. `cap <value>` sets the session `softCap` (`tracker.setSoftCap(n)`, `context cap: <n> (manual)`), `cap off` disables it (`null`, `context cap: off`), `cap auto` restores the default rule (`undefined`, `context cap: 200k (default)` for a window above 250k, `context cap: off` otherwise), and `cap <junk>` prints `context: invalid cap "<clean(arg)>" (use a positive integer, e.g. 200k, or "off"/"auto")` without changing anything. `cap` also lowers `status.compactLimit`, so the next `beforeModelCall` compacts at the new line.
- **Provider profiles** — plans `docs/plan-providers.md` and `docs/plan-flex-providers.md`; store and logic in `src/providers.ts`. Named profiles live in xlr's own
  `~/.xlr/providers.json` (`0600`, parent `0700`, atomic unique-temp write, serialized per path) as
  `{ version: 1, active: string | null, providers: ProviderProfile[] }`, where a profile is `name` (lowercase, `[a-z0-9][a-z0-9._-]{0,47}`),
  `baseUrl` (http/https), `apiKey` (opaque, `""` = a local router), optional `protocol` (`chat-completions`/`responses`/`anthropic`/
  `gemini`; omitted means `chat-completions`, and `cleanProfile` omits the default so old stores round-trip unchanged), optional
  `authHeader`, optional `authScheme` (an explicit `""` is a raw key and is persisted as such — never turned back into `"Bearer"`),
  optional `headers`, optional `extraBody` (a shallow top-level body override, `null` deletes a default key), `reasoningFormat`
  (still schema-v1; unused on the wire by native protocols), optional `model`, and optional `autoDiscover` (boolean; opt-in live
  catalog refresh; non-boolean rejected as `autoDiscover must be a boolean`). `validateProfile` also refuses forbidden header
  names (`FORBIDDEN_HEADERS`), CR/LF/non-ASCII values and `__proto__` keys; `mergeEditedProfile` refuses a stale edit with
  `provider changed; reopen provider settings` and otherwise preserves unrelated fields changed on disk.
  **Config resolution** (`resolveConfig`, in `config.ts`): an explicit `--config` keeps its priority and `providers.json` is not consulted at all; with
  no flag an **active** profile supplies the router, key, auth fields, `headers`/`extraBody`, `autoDiscover`, reasoning format and model, and the `.env` (when
  it exists — a missing one is normal, not an error) only adds `TAVILY_API_KEY`, the timeouts, retry settings, `CONTEXT_WINDOW`,
  `REASONING_EFFORT`, `SHOW_REASONING` and `SUBAGENT_MODEL`; with no active profile the `.env` drives the session and the saved profiles still travel in memory, so
  `/providers list|use|edit|remove` never replace the store with an empty one. The store's mode warning
  (`providers file is readable by other users; chmod 600 <file>`) belongs to the file and is printed whether or not a profile is active.
  Errors are one line naming the file (`cannot read`, `invalid JSON`, `invalid schema: …`; the JSON parser's own message/token is never echoed), and a corrupt file is **never** rewritten: the
  REPL prints that line as `⚠ …` and continues with an empty in-memory store (every mutation re-reads the file, so the broken file is
  never written over and `/providers list` still works), while the CLI exits 1. Non-interactive startup with no `.env` and no active
  profile reports the store diagnostic or `config file not found; use --setup to create it or configure a provider profile`.
- **`xlr providers …`** (own command, no session): `list` (default), `presets`, `show [name]`, `use <name>`, `add`, `edit`, `remove`
  (`rm`), `--url/--key/--auth-header/--auth-scheme/--header/--protocol/--extra-body/--format/--model/--auto-discover/--no-auto-discover/--use/--yes/--help`.
  `--extra-body <json>` sets the profile's shallow body override (`""` or `{}` clears it on `edit`); `show` prints `extraBody`
  key names only, never values; `formatProviderDetail` masks the key and query strings. A preset fills the URL, its protocol and
  its auth fields; `--protocol` overrides it. With any flag (`--url`, preset, `--key`, `--protocol`, `--extra-body`,
  `--auto-discover`/`--no-auto-discover`) `add`/`edit` are **offline** scripted commands (no discovery network request). Without
  flags and without a preset/name they run the interactive wizard on stdin: a preset path asks fields, while a custom name or
  `custom` runs `customAddWizard` — validated URL (`validateDiscoveryUrl`, HTTPS or loopback HTTP), suggested unique profile name
  (`suggestProfileName`), masked key via raw-mode prompting (`readMasked`, grapheme bullets, wizard readline closed first),
  optional advanced protocol/auth/headers/format/extra-body, then `Discover models` (`discoverModels` with strict policy,
  cancellable) / `Enter model ID` / `Cancel`, model detail selection, and the `Auto-refresh model list about once a minute while
  active: On / Off` toggle (default On for discovery, Off for manual) before confirmation and save. Origin changes clear the old
  key and custom headers; protocol is confirmed for `/responses`/`/messages` URL suffixes. For a native
  protocol the interactive wizard skips the `reasoningFormat` step (the store still persists `reasoningFormat: "openai"` by default
  for schema v1), and `list`/`show` display the protocol instead of `reasoningFormat` (`show` always; `list` whenever it is not
  the default);
  the first profile — the one added to an empty store — is activated automatically (a store with rows and `active: null` keeps that
  choice; `--use` activates any profile). Every mutating command prints a
  mask only (`saved provider "<name>" (<host> · key <mask>)`), never the key. `edit` takes optional `--url`/`--key`/… flags or walks
  the fields, re-reads the latest store and merges through `mergeEditedProfile`.
- **`/providers [list|presets|show [name]|use <name>|add [name]|edit [name]|remove [name]]`**: `routeInput` accepts the bare command and
  exactly these subcommands (plus the `rm` alias); a sentence such as `/providers are broken today` stays text for the model. A bare `/providers` opens the TUI
  menu (the profiles plus `+ Add provider...`, `✎ Edit provider...`, `✕ Remove provider...`) or prints the list in line mode. `add` with no argument in the TUI
  offers the presets plus `Custom (URL & model discovery)`, which runs `customWizardTui` (same URL/name/key/advanced steps with
  `term.prompt`/`term.pick`, mandatory destination preview, `Discover models` / `Enter model ID` / `Cancel`, failure choices
  Retry / Edit connection / Manual ID / Cancel, searchable model picker with `formatModelDetails`, and an auto-refresh toggle
  defaulting On for discovery/Off for manual, then save and first-profile activation). The regular TUI forms use `term.pick`
  for fixed choices and `term.prompt` for free text (masked for the key), plus an optional `Extra body JSON` step (Enter keeps
  the saved keys on edit and skips on add, `{}`/`clear` removes; a bad value re-asks with a one-line error that never echoes it);
  editing re-reads the store and merges through `mergeEditedProfile`, refusing a changed profile with `provider changed; reopen
  provider settings`; `remove` with no name opens a picker over saved profiles (`no saved providers` when empty) and a confirm
  that defaults to `No, keep it`. Line mode prints a usage line or the CLI command instead of a form; a line-mode `remove <name>` asks the same `[y/N]` the CLI asks, and `n`, anything but yes, or EOF keeps the profile. A bare `rm` is the alias of `remove` in both modes. `/providers` while a turn runs prints the busy refusal, exactly like `/clear`. Editing an inactive profile leaves the active catalog untouched; removing the active profile stops its catalog polling while the current session keeps using it until switched.
- **The live switch** (`applyProviderSwitch`): the active profile rewrites the live `cfg` in place (`baseUrl`, `apiKey`, `protocol`,
  `authHeader`, `authScheme`, `extraHeaders`, `extraBody`, `autoDiscover`, `reasoningFormat`, `model`; extra fields are deleted when the new profile does not set them), clears the legacy `modelCache`, bumps `routerGen` and `contextGen` (an answer from the
  previous router is discarded whole — it applies no limit and never refills the cache, even when both profiles name the same model id), synchronously calls `syncCatalogConnection(profile, { fetch: false })` to advance the catalog generation (and abort the previous connection's work), and scrubs the new key/header values from `process.env` (`scrubProcessSecrets`, 8+ characters only). It saves `setActiveProvider` (reloading the store first; `⚠ could not save …` keeps the session alive), calls `resolveModelContext()` (auto mode drops to `128k default`; `env`/`manual` stays pinned) and then fetches only as needed: in auto mode `loadContextForSwitch` refreshes the catalog (or `listModels` in legacy mode) with a 5 s foreground budget; when opted in with pinned context/no model it triggers `refreshCatalog` in the background. History is untouched. A profile without a model sets `cfg.model = ""`: the TUI opens the `/model` picker, line mode prints
  `No model selected. Run /model to choose one, or /model <name> to set manually.`; `resolveModelContext()` has already run before that
  branch, so the previous router's limit is gone either way. With a model it prints
  `provider: <name> (<host>) · model: <id> (context: <fmtTokens> <source>)`; at startup the same line is printed under the banner. `/model`
  saves into the profile (`setProviderModel`) in provider mode and into the `.env` `MODEL=` line in env mode: the mode comes from the
  resolver, not from the live profile, so a session that removed its own active profile keeps saving into the store (and says the
  profile is gone) instead of creating a `MODEL`-only `.env` that would fail the next startup with `OPENAI_BASE_URL is not set`.
  With `--config`, a `/providers use` only persists the active choice and says the session keeps `--config` until restarted without
  it. `syncCatalogConnection` is enabled only for the active opted-in profile in interactive profile mode (never `--config`, print
  mode or inactive profiles); `modelCatalog.dispose()` runs in `shutdown()` and aborts its timers/in-flight requests.
- **protected paths**: `buildProtectedPaths(envFile, cwd, home)` (`runtime.ts`) adds the real `.env`, real `providers.json`, `~/.xlr/mcp.json`, `<cwd>/.xlr/mcp.json` and the trust store (`extraProtectedPaths`, each resolved through `realOrResolve` so missing files do not throw) to the agent's `protectedPaths`; every file tool refuses them through links too, and `childEnv()` strips provider/tavily/extras from spawned shells.
- **Sessions, memory and context wiring**: `index.ts` and `print.ts` share `createSessionRuntime` (`runtime.ts`) for protected paths, secret scrubbing, tool merging, live artifacts, compaction/recovery hooks, transcript sync and subagent execution. After the system prompt is built, the interactive path creates a session (`~/.xlr/sessions/<encoded-cwd>/`; a failure warns once and runs without persistence), a `ContextTracker`, and passes `beforeModelCall`/`onUsage`/`onMessage`/`onModelError`/`spillOutput` to the agent. `beforeModelCall` no longer prunes: it compacts only when `tracker.status(messages, fp).used >= status.compactLimit`. Before committing an automatic compaction it archives the pre-compaction `messages` to `<session-id>.live/archives/compact-NNN.json` (`0o700` dir, `0o600` file, best-effort; NNN increments per session, starting at 001), then calls `compactMessages` (automatic compaction passes `allowFallback`), and on a `skipped` sanity guard (or `chunks === 0` without `fallback`) it keeps the original history and returns nothing. Otherwise it persists a `compaction` entry naming the first kept session entry, runs `distillMemoryFromSummary` best-effort, resets the tracker and emits a `context` event. `onUsage` records SSE usage (with the request fingerprint) and returns the status carried by the `usage` event to the TUI meter; `onMessage` appends every committed message to the session. `onModelError` compacts at once on `isContextOverflowError` (emitting `overflow_retry`, once) and strips the reasoning fields on `isReasoningRejectError` (emitting `reasoning_strip`, once); any other error, or a second one of the same kind, fails the turn as before. `spillOutput` writes a result longer than `MAX_RESULT` to `<session-id>.live/outputs/t<turn>_c<call>.txt` (`0o700` dir, `0o600` file, atomic temp+rename; the turn counter restarts with every prompt, so an existing name gets a `-2`, `-3`… suffix rather than overwriting a file the history still cites) and returns the path for the `clip()` marker; a failed write returns `undefined` and the clipped result is unchanged. All `.live/` artifacts live under `~/.xlr/sessions/<encoded-cwd>/`, never in `<cwd>`. At each prompt the turn's git state is captured, and its `checkpoint` (turn number + `captureGitSnapshot`) is appended with the turn's first persisted message, so a run that persists nothing (aborted or failed before a reply) leaves no checkpoint behind and `/undo` always returns to the pre-turn history and files. A retracted run also makes `/undo` print `nothing to undo`, so it never steps over an older turn.
- **Command parsing**: `routeInput` is the single grammar; a command is the whole line and nothing else. Exact whole-line forms: `/exit`, `/clear`, `/undo`, `/help`, `/status`, `/diff` (or `/diff --stat` or `/diff staged`), `/tasks` or `/tasks clear`, `/plan [on|off]` (no token or one token), `/plugins [list|reload]`, `/mcp [list|reconnect [server]]`, `/skills [list|reload|read <name>]`, single-token commands `/model`, `/thinking`, `/reasoning`, `/resume`, `/context`, `/tree`, `/export` with **no** token or exactly one whitespace-free token, `/context cap [token]`, `/compact [focus…]`, `/remember [global:] [topic:] <note…>`, `/memory [list|read [global:]<topic>|search <query…>|recall <query…>|delete [global:]<topic> <match…>]`, `/skill <name> [args]`, `/skills ...`, and `/providers` with no argument or one of `list`, `presets`, `show [name]`, `use [name]`, `add [name]`, `edit [name]`, `remove [name]` (`rm` alias). Anything else starting with `/` (including `/undo that`, `/resume the work`, `/context is full`, `/context cap 200k now`, `/providers are broken today`, `/memory delete decisions`) is a prompt/steer, and a multi-line block is never a command. Commands are checked before steering while a run is active, and session/UI-mutating ones refuse with `cannot run /<cmd> while a turn is in progress (press Ctrl+C to stop first)` (`/model` with no argument, `/clear`, `/undo`, `/resume`, `/tree`, `/compact`, `/providers`, `/diff`, `/export`, `/skill`, `/mcp`, `/plugins`); `/exit` mid-run aborts and exits 0, while `/thinking`, `/reasoning`, `/context`, `/tasks`, `/plan`, `/remember`, `/memory`, `/help`, `/status` are safe at any time.
- **`/clear`** replaces history with `[]`, starts a fresh session (`cleared: started new session <id>`), resets the tracker and clears the TUI meter.
- **`/undo`** uses the last checkpoint: `moveHead(parentBeforeTurn, "undo")`, rebuilds the context, then restores the git snapshot (`undid last turn (restored N files, removed M files)`; when HEAD moved or the folder is not a repo: `undid last turn in chat; files not restored: <reason>`). With no checkpoint it prints `nothing to undo`.
- **`/resume [id]`** lists sessions (TUI picker, or a numbered table plus `resume with /resume <id>` in line mode), accepts an exact id or unique prefix (`no session matches "<id>"` / `session id "<id>" is ambiguous (N matches)`), replaces history, resets the tracker and prints `resumed session <id> (<N> messages)`. Git drift prints `⚠ Repo state changed since session was saved (saved: <branch>@<shortHead>, now: <branch>@<shortHead>). /undo will not overwrite newer commits.`
- **`/compact [focus]`** calls `compactMessages` with the active provider and `tools: []`, persists the `compaction` entry, distils durable memory, replaces history and prints `compacted: <before> → <after> tokens (<chunks> chunk(s))`; a provider error is reported (`compact failed: …`) instead of falling back. Ctrl+C aborts it (`compact aborted`).
- **`/remember [global:] [topic:] <note>`** appends to memory (topic defaults to `decisions`; a topic prefix must be valid, and `global:` selects `~/.xlr/memory/_global/`) and prints `remembered in memory/<topic>.md`/`remembered in memory/_global/<topic>.md` (or the `already in …` form). **`/memory [list | read [global:]<topic> | search <query> | recall <query> | delete [global:]<topic> <match>]`** lists shards (`memory/<topic>.md · N lines · M chars` + summary, and the `_global/` path for global ones), prints a shard through `clean()`, or runs the same search/recall/delete helpers as the `memory` tool. Compaction prints one line when the durable flush changed something: `memory: +N added, ~M updated (topic, global:topic)` (zero counts are omitted; no line when nothing changed).
- **Context meter**: the TUI status row shows `<used>/<limit> (<percent>%)` (format and colour thresholds in §7c), refreshed on every `usage`/`end`, by `/compact`, `/resume` and `/undo`, and by every context change (`/model`, `/context`, the background `/models` answer).
- **Approval** (approval block, compact question and strings per §7c): while waiting for the approval answer, the next stdin line is the answer (never a steer); an unclear answer asks again; an abort signal returns "no"; an empty answer (only Enter) is also "no": Enter never runs a tool. Prompt: `shell` shows the whole command (wrapped by width, not clipped) up to 20 displayed lines, beyond which it adds `… (+N hidden lines: command too long, deny if unsure)` with N being the number of SOURCE lines (separated by newline) not fully shown, and a line shown only in part also counts as hidden; the work is bounded by the shown part (only a prefix enough to fill 20 lines goes through `clean()`, the rest is only scanned to count newlines; `write` takes only the first 5 lines and counts the total by scanning newlines); `write` shows the real target relative to the real cwd (symlinks/junctions are followed, see "Tool results" below) and the `+` lines; `edit` shows the same real target, then the `-` lines (`old_string`) and the `+` lines (`new_string`), at most 3 of each, as in §7c. `a` (always) applies to the whole TOOL NAME for the rest of the session, and the prompt states the scope: `[a]lways: every <tool> call from now on, for the rest of the session`. For `write` and `edit` (`alwaysable: false`) `[a]lways` is never shown and never remembered: typing `a` there is not an answer, the UI asks the same prompt again and sends nothing to the agent (the agent is also defensive, fail-closed: only `yes`/`always` runs a tool, `always` for a tool that cannot be remembered counts as a `yes`, every other value — including `undefined` from a broken UI — is a refusal), so the next write still asks — because a link can make two writes to the same path land in two different targets. A final line ending with `
` is not an extra line: exactly 20 lines ending with a newline have no hidden lines (it used to report `+1 hidden line`); `write` has counted this way from the start. A new `dangerous` tool must add a branch in `formatApproval` (ui.ts), otherwise it falls into the 500-character clip branch and loses its tail.
- **No key leak**: `scrubProcessSecrets(values)` (`runtime.ts`) deletes `TAVILY_API_KEY` by name and every `process.env` entry whose value (or trimmed value) equals a supplied secret of at least 8 characters (the API key, extra-header values and provider-header values; short placeholders such as `true`/`ollama` are left alone so unrelated vars like `CI=true` survive). `Bun.spawn` by default uses the env snapshot taken at startup (deleting from `process.env` never reaches a child process), so every child process is spawned through `spawnTool()` (guard.ts), which always passes `env: childEnv()`, a copy of the current env that also drops `TAVILY_API_KEY`, `OPENAI_API_KEY`, `EXTRA_HEADERS`, `EXTRA_BODY` and shell startup hooks (`BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, `BASH_FUNC_*`). Print mode scrubs `processSecrets` (API/Tavily/extra-header values) through the same helper and also redacts `headerSecretsOf` URL/userinfo/header parts from output.
- **No orphan commands**: stdin EOF, SIGTERM, SIGHUP, `uncaughtException` and `unhandledRejection` (the same `crash` handler) call `abort()`, wait for the run (the agent waits ~1s for tools to clean up), and only then exit. EOF, SIGTERM or SIGHUP while a run is in progress is a failure: print `stdin closed: the running turn was aborted` (or `SIGTERM: ...`, `SIGHUP: ...`) and exit 1; while idle exit 0. A milder exit reason arriving later does not lower an exit code that is already non-zero. `crash` prints the whole stack (only config errors have no stack). Ctrl+C: while running, stop the run; while idle, exit (except while asking for config: the handler is registered only after that step, so Ctrl+C there stops the process with the OS default, not the 0/1 codes listed below). Exit codes: 0 for `/exit`, Ctrl+C while idle, EOF/SIGTERM/SIGHUP while idle, and declining the `--setup` overwrite; 1 for startup errors, EOF/SIGTERM/SIGHUP mid-run, and a crash.
- **Control characters**: everything the model or a tool produces that the UI prints (`tool_start` lines, tool results, the approval prompt, streamed text, error lines, `die()`, git warnings, `↳` lines, the banner) goes through `clean()` from ui.ts: the rule is by Unicode property, not a list: every control (Cc), format (Cf), line/paragraph separator (Zl/Zp) and `Default_Ignorable_Code_Point` character (including bidi, zero-width, soft hyphen, hangul filler U+3164/115F/1160/FFA0, variation selectors, CGJ U+034F, the tag block) becomes a visible form (`\x1b`, `\u{202e}`), CR becomes `␍`, with U+2800 appended (an empty braille cell: draws as nothing but is not default-ignorable). Kept as is: tab, newline, ZWJ (U+200D), ZWNJ (U+200C) and VS16 (U+FE0F, only selects the emoji presentation such as `❤️`): none of them changes order or hides text; and ordinary unicode (Vietnamese, 🚀). Other variation selectors (U+FE00-FE0E, U+E0100-E01EF) are still escaped. Otherwise `rm -rf ~ #<ESC>[2K<CR>bun test` could draw over the command line the user is about to approve.
- **Tool results** (drawn as blocks per §7c; English strings per the table in §7c): the `tool_start` line (`formatToolStart`) only handles the head of the arguments when they are very long (and for `write` and `edit` it shows the real target, see the end of the bullet; `cwd` is the second parameter, defaulting to `process.cwd()` — the agent's cwd, because xlr never changes cwd) (it shows more of the head when collapsing whitespace shortens the text), while the result is still produced by processing the whole string. The tool result shows the first 3 lines and the last line (the tail holds the exit code/error, see `clip()`), with `(+N hidden lines)` in between; it only collapses when at least 2 lines would be hidden (one hidden line takes the same space as the marker line itself), so from 5 lines down everything is shown. Only the lines that are shown go through `clean()` (a result can be 30 KB long). The `write` and `edit` approval prompts show the REAL TARGET relative to cwd (`realTargetIn`, following symlinks/junctions too: `innocent/pre-commit` with `innocent -> .git/hooks` shows as `.git/hooks/pre-commit`; not the string the model sent, because a long prefix followed by `/../../.git/hooks/x` would have the important part cut off), wrapped rather than clipped like the `shell` command; outside cwd (the tool will refuse) it shows the original path with a note; then, for `write`, the first 5 lines and `(+N lines)` if there are more, and a non-string `content` as `+ (not a string: the tool will refuse)`; for `edit`, the shared context trimmed into a `same lines` row, then at most 3 `-` lines (`old_string`) + `(-N more lines)` and at most 3 `+` lines (`new_string`) + `(+N more lines)`, with the empty-string and non-string rows of §7c; every line there goes through `clean()` before being clipped to the maximum width (escaping characters makes text longer, so the width must be bounded AFTER escaping). The banner (model, cwd) and the `/model` line also go through `clean()`. A steer or follow-up that is accepted makes the UI print a `↳` line again; after every `/...` command while idle it prints `› ` again.
- **CRLF in streamed text**: `\r\n` is normalised to `\n` before `clean()`, and the final tail of a delta whose pair may arrive in the next delta is held back: a CR (CRLF split across two deltas is still correct) or a lone high surrogate (an emoji split in two stays whole); a tail that never gets a pair goes through `clean()` and is printed before the next output (a lone CR becomes `␍`). Tool output splits lines on `\r?\n`; a `shell` command with CRLF still shows `␍`. The `write` content preview drops a trailing CR on each line, so CRLF content shows like LF in the `+` lines.
- **Bounded exit**: after `abort()` xlr waits at most ~2s for the run and then exits, so a stuck run does not hang the exit.
- **Git check** (`checkGit`, `config.ts`): ok only when `git rev-parse --is-inside-work-tree` exits 0 and prints `true` (inside a `.git/` directory it prints `false`); it also resolves the branch via `branch --show-current` with a `symbolic-ref --short HEAD` fallback for detached/unborn states. "Not a repo" suggests `git init`; other errors (`safe.directory`, missing git...) show git's own error line, without suggesting `git init`. It runs through `spawnTool()` with `gitEnv()`/`safeGitArgs()` and `LC_ALL=C` (the `not a git repository` message is matched in English); wait at most 2s before the first prompt line, and if the deadline passes, skip it without a warning (the git process is not killed).
- `main` only runs when `import.meta.main`, so tests can import `loadConfig` / `checkGit`.

### Key protection and deployment (V1)

`TAVILY_API_KEY` is read only from xlr's config file (`--config <file>` or the `.env` next to `src/`), never from `process.env` or the project's `.env`. The wizard writes the file with mode `0600` (Windows uses the directory's ACL); on POSIX a config readable by group/other only gets a startup warning `config file is readable by other users; chmod 600 <file>`, it is not fixed silently. The key only travels `loadConfig → ctx.env → Authorization` to the fixed `https://api.tavily.com` (no variable changes the endpoint) and never reaches a model message, a child process, output, a log or an error. Every search redirect is refused, so the key never goes to another host. When the config lives in `cwd`, `read`/`write`/`edit`/`search` refuse its path (through links too); `shell` can still read it if the user approves the command — a known limit. For `shell`: if the config lives in `cwd` (running xlr inside its own repo), or a `.env`/`.env.*` in `cwd` or any ancestor of it is the config or a link to it (`bun run` walks up to the nearest `package.json` and loads the `.env` files there, so xlr run in `<xlr>/src` must still block `<xlr>/.env`), `bun exec` and child Bun processes run with `--no-env-file`/`BUN_OPTIONS`, so neither the config nor a project `.env` is auto-loaded; otherwise a project `.env` still loads as usual. **Never put `TAVILY_API_KEY` in a project `.env`**: xlr ignores it, but when the config is outside `cwd`, a shell child may load the project `.env` and see the key.

xlr is local-first: each person runs their own instance with their own key. A hosted deployment runs one user per instance, mounts a `0600` config and runs `xlr --config /run/secrets/xlr.env`; never bake the key into an image, CI or repo. V1 supports neither env-only platforms nor several users sharing one key/container.

Known limits: the SSRF guard checks DNS before fetching, but Bun's fetch resolves DNS again, so DNS rebinding is still possible (closing it means speaking HTTP/TLS ourselves — out of V1). Later: `Bun.secrets` keychain, a `TAVILY_BASE_URL` for a search proxy, `TAVILY_API_KEY_FILE`.

---

## 9. Agent capabilities (Step 6)

Full module contracts live in `docs/plan-step-6-capabilities.md`. Four cohesive, zero-dependency capabilities extend the core harness:

- **Tasks & read-only plan mode (`tasks.ts`, `tools/task.ts`)**: structured task list (`pending` | `in_progress` | `done` | `blocked`, max 30) persisted in session JSONL (`type: "tasks"`) and mirrored to `<session>.live/tasks.json`, surviving `/resume` and compaction and rolling back on `/undo`. `/plan [on|off]` enables a fail-closed `readOnlyMode` check in `agent.ts` before `approve()` and before any `always` / `autoApproveWritePaths` bypass.
- **Skills & custom slash commands (`skills.ts`, `tools/skill.ts`)**: dual-scope discovery under `~/.xlr/skills/` and `<cwd>/.xlr/skills/` supporting `<name>/SKILL.md` (with companion files, skipping `.git`, `node_modules`, and dotfiles) and single-file `<name>.md`. A compact `# Available Skills` index is frozen into the system prompt for KV-cache stability; skills run via `/<skill-name> [args]`, `/skill <name> [args]`, `/skills [list|reload|read <name>]`, and the `skill` tool (`list`/`read` auto-approved; `save`/`delete` require `[y/n]` approval with `alwaysable: false` and are blocked in `/plan`).
- **Local plugin tools & zero-dep MCP client (`plugins.ts`, `mcp.ts`, `trust.ts`)**: loads local Bun TS/JS tool modules from `~/.xlr/tools/` and `<cwd>/.xlr/tools/`, and connects to JSON-RPC 2.0 MCP servers (`stdio` process groups and Streamable HTTP, MCP Tools only, exposed as `mcp__<server>__<tool>`). Project-local plugins and MCP configs are gated by a SHA-256 content-hash trust store (`~/.xlr/trusted.json`); `/plugins` and `/mcp` inspect, trust, reload, or reconnect live, with generation-guarded reconnect/close lifecycle handling.
- **Subagents (`subagent.ts`, `tools/subagent.ts`)**: synchronous, sequential subagent runs with built-in `research` (read-only, auto-approved, allowed in `/plan`) and `worker` (full tools excluding `subagent` for max depth 1, blocked in `/plan`, delegating mutating approvals to the user) profiles. Model resolution follows per-call `model` → `SUBAGENT_MODEL` → active session model; child transcripts are written under `<session>.live/subagents/`.

---

## Known risks

- Router falls back to a model that does not support tool calling, or returns `tool_calls` in the wrong format.
- Router does not return `usage` while streaming → token counting is only an estimate, so compaction may run late.
- Killing `shell`'s process tree is verified on Windows (`taskkill /T`) and Linux (process group). A descendant that escapes the tree (`start /b`, `server &`, `setsid`) keeps running and may hold the pipe: after the command exits or is stopped (timeout/abort), `run()` only waits ~1s more and then returns the output it has (a success if the command exited by itself, a `timed out` error if it was timed out). Upgrade path: job object / cgroup.
- `bunfig.toml` in cwd: xlr runs under `bun` right inside the project directory, so `preload` in the project's `bunfig.toml` runs before `main()`, just like every `bun` command run in that repo (the `--no-env-file` flag only blocks `.env`). No `--config=` value works on all three operating systems to block it: `/dev/null` works only on POSIX (Windows reports `EINVAL`, xlr does not start), `NUL` works only on Windows; verified both when run directly and through the `bun link` shim. Do not run xlr in an untrusted repo. Upgrade path when packaging for others: a per-OS launcher (`sh` with `/dev/null`, `.cmd` with `NUL`).
- **Signature-only `reasoning.text` closes the open unsigned text block even on a different `id`.** A standalone signed-hidden block (`text: ""`, signature only) that directly follows an unsigned text block therefore folds into it and loses its own `id` and `format`; accepted because real Claude streams close a block with its signature before the next block starts (plan §7.3).

---

## 10. Additional runtime modules & security boundaries

- **Security boundaries (PR #70)**: full contract lives in `docs/plan-security-boundaries.md`. Key controls in `src/` include `canonicalPath` ancestor resolution and `assertSafeLiveDir` symlink refusal (`tools/guard.ts`, `transcript.ts`), `safeGitArgs` (`-c core.fsmonitor=false -c core.hooksPath=/dev/null`) and `gitEnv()` clearing `GIT_CONFIG*` / filter env vars (`session.ts`), `fetchSameOrigin` same-origin-only redirects and `pinnedFetch` DNS IP pinning (`provider.ts`, `tools/web.ts`), `trustProject` `expectedHash` TOCTOU check and `describeProjectTrust` (`trust.ts`), `filterMcpConfigEnv` and project stdio MCP env allowlist (`mcp.ts`), `redactSecret` / `urlSecretsOf` / `sanitizeUrlForError` / `headerSecretsOf` and expanded `FORBIDDEN_HEADERS` (`provider.ts`, `providers.ts`), `skill` `save`/`delete` approval + `/plan` block (`tools/skill.ts`), and the hardened `findDeleteCommand` parser (`tools/shell.ts`). Shared `buildProtectedPaths`/`extraProtectedPaths`, `scrubProcessSecrets` and `mergeActiveTools` live in `runtime.ts`.
- **Shared credential redaction (PR #81)**: `provider.ts` owns the reusable redaction primitives (`collectSecretPatterns`, `scanRedactPieces`/`scanRedact`, `redactSecret`, `redactSegments`, `clipSegments`, `attachSegments`/`sanitizedSegmentsOf`/`segmentedError`). Secrets are the API key, URL userinfo/sensitive query parameters, and non-public header values/parts; patterns include raw, URI-encoded and JSON-escaped forms, match longest/earliest with standalone token-boundary rules for short (<8 char) secrets, and treat generated `[redacted]`/`[REDACTED]` markers atomically for idempotence. Native adapters throw segmented errors carrying `generated` provenance + raw token boundaries, so a later pass never redacts across a generated marker. `print.ts` applies its own credential set to literal runs only (`redactSegmentsForPrint`), streams split-invariantly through `createPieceStream`/`createSecretStream`, and in plain mode runs a bounded incremental ANSI decoder (`createAnsiDecoder`: CSI/OSC/DCS/8-bit C1/ECMA-48 cancellation, no payload buffer) with a pre-ANSI masked pass plus post-ANSI visible scan so escapes and credentials split across chunks never leak or double-redact. `formatNdjsonEvent` sanitizes every string with `clean(redactSecrets(...))` except protocol constants (`type`, `call.type`). Full contract: `docs/plan-print-mode.md`, `docs/plan-print-secret-redaction.md`, `docs/plan-print-redaction-*.md`.
- **Headless print mode (`src/print.ts`)**: non-interactive single-prompt CLI mode (`xlr -p` / `--print`, `--json` NDJSON events `text`/`reasoning`/`tool_start`/`tool_end`/`usage`/`error`/`result`, `--model`, `--plan`, `-y`/`--yes`, `--max-turns`, `--no-session`, and `-c`/`--continue` / `-r`/`--resume <id>` to load session history). Prompt is positional text and/or piped stdin combined; stdin is bounded by `MAX_STDIN_BYTES` (2 MiB). `--plan` always overrides `--yes` (fail-closed read-only mode); without `--yes` dangerous tools are denied (`denied (non-interactive mode; pass --yes to auto-approve dangerous tools)`); `--no-session` skips session/transcript/.live writes and blocks memory writes. Config uses safe/value-free diagnostics; warnings are redacted and queued until secrets are known. Uses shared session runtime (compaction/recovery/transcript/subagents), bounds MCP cleanup to 1 s, aborts on SIGINT/SIGTERM/SIGHUP and exits `0` (ok), `1` (config/runtime/abort), or `2` (CLI usage parse error in `index.ts`). Full spec: `docs/plan-print-mode.md`.
- **Editable live transcript (`src/transcript.ts`)**: atomic mirror at `<session>.live/transcript.json` with `transcript.last_good.json` rollback, `validateTranscript` (including `isValidNativeReasoning`/`isValidGeminiThoughtPart`), `createTranscriptSync`, `createTranscriptWriter`, and `.live/` symlink/regular-file checks (`assertSafeLiveDir`, `writePrivateFile`). Full spec: `docs/plan-editable-transcript.md`.
- **Branch browser (`/tree`)**: `/tree` lists `buildSessionTree` nodes (TUI searchable picker or line-mode table with `formatTreeLine`); `/tree <id>` accepts an exact id or unique prefix (`tree: no entry matches ...` / `... is ambiguous (N matches)`), refuses while busy, moves the active head with `moveHead(target, "tree")`, rebuilds `buildSessionContext`, hydrates usage/tasks, clears approvals, refreshes transcript and prints `switched to <id> (<N> messages)` (or `already at <id>`). Full spec: `docs/plan-tree-browser.md`.
- **Custom provider discovery & live catalog (`provider.ts`, `model-info.ts`, `model-catalog.ts`, `providers-cli.ts`, `commands.ts`)**: URL-validated custom provider wizard, strict redirect-refusing `discoverModels`, metadata/effort capabilities (`ModelInfo`, `parseModelMetadata`, `effortOptionsFor`), exact-ID capability lookup (`findExactCachedModel`/`ModelCatalog.getModel`) vs legacy context fallback (`findCachedModel`), and opted-in `autoDiscover` live catalog polling with connection generations, coalescing, stale snapshots, Retry-After/backoff, and picker refreshes. Full design: `docs/plan-flex-providers.md`.
- **CI and repository verification (`scripts/`)**: `check-repo-policy.ts` (zero-dep static policy: package deps, tracked secrets, focused tests, conflict markers, platform manifest), `check-platform-coverage.ts` (CI manifest coverage across Linux/macOS/Windows), `ci-smoke.ts` (out-of-repo CLI smoke: entrypoint, `providers presets`, print mode against a fake SSE server, `.env` isolation), and local hooks in `scripts/hooks/` (`agent-hooks.ts` pre-tool/post-tool/stop, `git-hooks.ts` pre-commit/pre-push). `bun run verify:fast` runs lint, `bun check` typecheck and repo policy; see `docs/plan-ci-hardening.md` and `docs/plan-ci-platform-test-coverage.md`.
