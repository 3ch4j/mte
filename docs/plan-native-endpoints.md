# Plan: Native Endpoints — Anthropic Messages, OpenAI Responses & Gemini Native (`feat/native-endpoints-44`)

> **Status:** Approved by the owner (plan and §7 doc updates); implementation in progress.
> **Branch:** `feat/native-endpoints-44` (based on `origin/main` @ `63792e1`).
> **Read first:** `CLAUDE.md`, `docs/architecture.md` §1, §6, §8, `docs/plan-providers.md`, `docs/plan-reasoning.md`,
> `src/provider.ts`, `src/providers.ts`, `src/reasoning.ts`, `src/context.ts`, `src/index.ts`, `src/ui.ts`.

---

## 1. Goal

Today `mte` speaks only OpenAI-compatible `POST /v1/chat/completions`. That blocks native-only endpoints and features:
Anthropic `/v1/messages` (including Claude prompt caching and signed `thinking` blocks), OpenAI `/v1/responses` (including
encrypted reasoning items for newer models), and Google Gemini native `:streamGenerateContent` (including native
`thoughtSignature` replay and `v1beta/models` metadata).

This feature adds first-class support for all three native streaming protocols alongside `chat-completions`, while keeping
`mte`'s zero-dependency architecture (plain Bun `fetch` + SSE parsing, no provider SDKs), canonical internal `Message`
format, and backward compatibility with all existing profiles, sessions, and transcripts:

- **Explicit per-profile protocol:** every `ProviderProfile` has a fixed `protocol` (`chat-completions` | `responses` |
  `anthropic` | `gemini`, defaulting to `chat-completions`). No per-model auto-routing.
- **Native streaming, tools, usage & caching:** full streaming text, tool-call accumulation, normalized `Usage` (including
  cache read tokens), and default-on Anthropic ephemeral prompt caching (`cache_control: { type: "ephemeral" }`).
- **Native `/thinking` & reasoning replay:** `/thinking` levels map to each protocol's native thinking parameters, and
  opaque vendor reasoning/signature blocks are stored on `AssistantMessage` and replayed verbatim on subsequent turns (and
  safely ignored when switching protocols mid-session or stripped on reactive recovery).
- **Native model discovery:** `listModels()` resolves the right `/models` endpoint, filters `supported_endpoints` against
  the profile's protocol, and parses Google's `{ models: [...] }` catalog format for `gemini`.

---

## 2. Out of Scope

- Per-model auto-routing (`protocol: "auto"`) within a single profile.
- Stateful OpenAI Responses (`previous_response_id` / `store: true`): `mte` relies on local history mutation (`/undo`,
  `/compact`, `/resume`, live editable `transcript.json`, `/providers` mid-session switching), so Responses runs
  **stateless** (`store: false`, full `input` every turn).
- Rendering reasoning/thinking text in the terminal UI ("Show reasoning" remains a separate roadmap item).
- Retry/backoff, multi-modal attachments (images/PDFs/audio), built-in server-side tools (web search / code interpreter),
  or structured outputs (`response_format`).
- Changing `providers.json` schema version (`version` stays `1`) or migrating existing `session.jsonl` / `transcript.json`
  files.
- Merging or rebasing `feat/provider-flex` (`EXTRA_BODY` / `extraBody`); this plan targets `origin/main` (`63792e1`).

---

## 3. Exact Contract

### 3.1 Protocol & Profile Schema (`src/providers.ts`)

```ts
export const PROTOCOLS = ["chat-completions", "responses", "anthropic", "gemini"] as const;
export type Protocol = (typeof PROTOCOLS)[number];
export const DEFAULT_PROTOCOL: Protocol = "chat-completions";
export const isProtocol = (s: string): s is Protocol => (PROTOCOLS as readonly string[]).includes(s);
```

`ProviderProfile` adds one optional field:

```ts
export type ProviderProfile = {
  name: string;
  baseUrl: string;
  apiKey: string;
  protocol?: Protocol; // default "chat-completions"; persisted only when set and !== "chat-completions" (or always if explicit)
  authHeader?: string;
  authScheme?: string;
  headers?: Record<string, string>;
  reasoningFormat: Format;
  model?: string;
};
```

- **Backward compatibility:** existing `providers.json` entries without `protocol` load cleanly with effective protocol
  `"chat-completions"`. `cleanProfile()` omits `protocol` when undefined or `"chat-completions"`, and persists it for
  `"responses"`, `"anthropic"`, and `"gemini"`.
- **Validation:** `validateProfile(p)` rejects any non-undefined `p.protocol` that fails `isProtocol` with:
  `invalid protocol "<val>" (use chat-completions, responses, anthropic or gemini)`.
- **Presets (`PROVIDER_PRESETS`):** existing 8 presets remain unchanged (`protocol` omitted / `"chat-completions"`). Add
  3 new presets (and extend `Preset` with optional `protocol?`, `authHeader?`, `authScheme?`, `headers?`):

| Preset name | `baseUrl` | `protocol` | `authHeader` | `authScheme` | `headers` | `requiresKey` |
|---|---|---|---|---|---|---|
| `anthropic` | `https://api.anthropic.com/v1` | `anthropic` | `x-api-key` | `""` | `{ "anthropic-version": "2023-06-01" }` | `true` |
| `openai-responses` | `https://api.openai.com/v1` | `responses` | *(default)* | *(default)* | *(none)* | `true` |
| `gemini-native` | `https://generativelanguage.googleapis.com/v1beta` | `gemini` | `x-goog-api-key` | `""` | *(none)* | `true` |

- **Env-only / `--config` support (`.env`):** optional `API_PROTOCOL` (case-insensitive, trimmed, default
  `"chat-completions"`). Invalid values fail startup with
  `API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini (got "<val>")`.
- **CLI & TUI (`/providers`, `mte providers`):**
  - `mte providers add/edit` accepts `--protocol <protocol>` and prompts for protocol in the interactive wizard (defaulting
    to the chosen preset's protocol or `"chat-completions"`). When a preset supplies `authHeader`, `authScheme`, or
    `headers`, `add` copies them onto the new profile unless overridden by flags.
  - When `protocol` is native (`responses`, `anthropic`, or `gemini`), `reasoningFormat` is unused on the wire: the
    interactive wizard/TUI hides the `reasoningFormat` step and `/providers list` / `show` omit `reasoningFormat` (showing
    `protocol` instead), while `providers.json` still persists `reasoningFormat: "openai"` by default to keep schema v1
    uniform and backward-compatible.
  - `/providers` TUI menu/form allows selecting `protocol` (`term.pick` over `PROTOCOLS`), and `/providers list` / `show`
    display `protocol` (shown in `show` always; shown in `list` whenever non-default).
  - Switching active profile via `/providers use` updates `cfg.protocol` live for the next request.

### 3.2 Canonical Message & Opaque Native Reasoning (`src/provider.ts`, `src/context.ts`)

`Message` keeps its existing shape so `agent.ts`, `session.ts`, `transcript.ts`, and `context.ts` require zero structural
changes. `AssistantMessage` adds one optional opaque field:

```ts
export type NativeProtocol = Exclude<Protocol, "chat-completions">;

export type NativeReasoning = {
  protocol: NativeProtocol;
  blocks: unknown[];
};

export type AssistantMessage = {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCall[];
  reasoning_content?: string;
  reasoning?: string;
  reasoning_details?: Detail[];
  native_reasoning?: NativeReasoning;
};
```

- **Protocol-scoped replay:** a native adapter replays `m.native_reasoning.blocks` **only** when
  `m.native_reasoning?.protocol === currentProtocol`. Foreign protocol blocks are silently skipped on outbound
  translation, allowing seamless mid-session `/providers` switches across protocols.
- **Reactive recovery (`src/context.ts`):**
  - `stripReasoningFields(messages)` also strips `native_reasoning` from assistant messages (counting them in
    `strippedCount`).
  - `EFFORT_WORDS` in `isReasoningRejectError` is expanded to
    `/\beffort\b|\breasoning_effort\b|\boutput_config\b|\bbudget_tokens\b|\bthinking_budget\b|\bthinking_level\b|\bthinkingLevel\b/i`
    so invalid thinking-effort/level config errors are never misclassified as history-replay errors.
  - `CONTEXT_OVERFLOW` continues to match Anthropic (`prompt is too long`), OpenAI Responses (`context_length_exceeded`),
    and Gemini (`input token count ... exceeds`).

### 3.3 Endpoint URLs & Model Discovery (`src/provider.ts`)

All URL builders preserve subpaths and query strings (`?api-version=...`) and never place `apiKey` in the URL.

- **Endpoint URL builders:**
  - `completionsUrl(baseUrl)` — unchanged (`.../chat/completions`).
  - `responsesUrl(baseUrl)` — trim trailing `/`, strip one trailing `/responses` or `/chat/completions`, append
    `/responses`.
  - `anthropicMessagesUrl(baseUrl)` — trim trailing `/`, strip one trailing `/messages`, append `/messages`.
  - `geminiStreamUrl(baseUrl, model)` — trim trailing `/`, strip one trailing `/models/...` if present, strip any leading
    `"models/"` from `model`, append `/models/${encodeURIComponent(cleanModel)}:streamGenerateContent`, set `alt=sse` on
    query params.
- **Models URL & `listModels(cfg, signal)`:**
  - `modelsUrl(baseUrl)` strips one trailing `/chat/completions`, `/responses`, or `/messages` before appending `/models`.
  - `listModels` accepts optional `protocol?: Protocol` (default `"chat-completions"`).
  - For `anthropic`: merges default header `anthropic-version: 2023-06-01` before `cfg.headers`/`cfg.extraHeaders` (so
    direct Anthropic `/v1/models` succeeds out of the box).
  - For `gemini`: parses `{ models: [...] }` (Google's native schema) in addition to `{ data: [...] }` / array:
    - Model `id` = `item.name` with leading `"models/"` stripped.
    - Filters out items where `supportedGenerationMethods` is a non-empty string array that does not include
      `"generateContent"`.
    - Reads `contextWindow` from `inputTokenLimit` (via `extractContextWindow`, extended with `i.inputTokenLimit`).
    - Paginates via `nextPageToken` → `?pageToken=<token>` (same loop-detection and same-origin guards as existing cursor
      pagination).
  - **Endpoint filtering (`supportsProtocolEndpoint(item, protocol)`):** replaces `supportsChatCompletions` inside
    `listModels` (`supportsChatCompletions` stays exported as a thin wrapper for backward compatibility). When
    `item.supported_endpoints` is a non-empty array containing strings, require a match ending with:
    - `chat-completions` → `/chat/completions`
    - `responses` → `/responses`
    - `anthropic` → `/messages`
    - `gemini` → `/generatecontent` or `/streamgeneratecontent`

### 3.4 Shared Transport & Error Contract (`src/provider.ts`)

`createProvider(cfg)` accepts `protocol?: Protocol` (read on **every** request so `/providers use` takes effect live)
and dispatches to the matching protocol adapter:

- Same `idleTimeoutMs`, `connectTimeoutMs`, `drainMs`, `AbortSignal` handling, and `lines()` SSE reader across all 4
  protocols.
- Non-2xx HTTP errors always throw `httpError(status, body, hint)` with raw `err.status` and `err.body` (up to 4,000
  chars) preserved untouched for `isContextOverflowError` / `isReasoningRejectError`.
- 400 reasoning hint names only what `mte` added for that protocol (e.g. `thinking` / `budget_tokens` for Anthropic,
  `reasoning.effort` for Responses, `thinkingConfig` for Gemini), staying silent when `/thinking` is `default`/unset.
- Empty `tool_call.id` is normalized to `call_<uuidWithoutDashes>` across all protocols.

### 3.5 Anthropic Messages Adapter (`src/adapters/anthropic.ts`)

**Headers:** `buildAuthHeaders(cfg, { "Content-Type": "application/json", "anthropic-version": "2023-06-01" })`.

**Outbound request body:**
- `model`: `cfg.model`
- `stream`: `true`
- `max_tokens`: `MAX_TOKENS` (`64_000`).
- `system`: all `role: "system"` messages joined with `"\n\n"`. When non-empty, sent as:
  `[{ type: "text", text, cache_control: { type: "ephemeral" } }]`.
- `tools`: omitted when `tools.length === 0`. Otherwise mapped to
  `{ name, description, input_schema: parameters }`, with `cache_control: { type: "ephemeral" }` on the **last** tool.
- `messages`:
  - `user` → `{ role: "user", content: [{ type: "text", text: m.content }] }`
  - `tool` → `{ role: "user", content: [{ type: "tool_result", tool_use_id: m.tool_call_id, content: m.content }] }`
  - Consecutive `user`-role messages (e.g. multiple `tool_result`s, or `tool_result` followed by steering `user` text) are
    merged into a single `user` message by concatenating their `content` block arrays.
  - `assistant` → `{ role: "assistant", content: blocks }` where `blocks` contains in order:
    1. Replayed `m.native_reasoning.blocks` if `m.native_reasoning?.protocol === "anthropic"` (each `thinking` block must
       carry a non-empty `signature`; `redacted_thinking` blocks replayed verbatim).
    2. `{ type: "text", text: m.content }` if `m.content` is non-empty.
    3. For each `tc` in `m.tool_calls`: `{ type: "tool_use", id: tc.id, name: tc.function.name, input: parseToolArgs(tc.function.arguments) }`
       (invalid/empty JSON arguments fall back to `{}` so replay never crashes).
  - **Prompt caching breakpoint #3:** attach `cache_control: { type: "ephemeral" }` to the last content block of the last
    `user` message (total breakpoints ≤ 3, within Anthropic's limit of 4).
- `/thinking` mapping (modern, effort-based — no hardcoded token budget tables):
  - `undefined` / `"default"` → omit `thinking` and `output_config` (let the model decide).
  - `"none"` → `thinking: { type: "disabled" }`.
  - `"minimal"` / `"low"` → `thinking: { type: "adaptive" }`, `output_config: { effort: "low" }`.
  - `"medium"` → `thinking: { type: "adaptive" }`, `output_config: { effort: "medium" }`.
  - `"high"` → `thinking: { type: "adaptive" }`, `output_config: { effort: "high" }`.
  - `"xhigh"` / `"max"` → `thinking: { type: "adaptive" }`, `output_config: { effort: "max" }`.

**Inbound SSE stream:**
- Parses `event:` + `data:` frames (also falls back to `chunk.type` inside JSON if `event:` line is omitted by a proxy).
- `message_start`: capture `message.usage` (`input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`).
- `content_block_start`: initialize slot at `index` for `text`, `tool_use` (`id`, `name`, `arguments: ""`), `thinking`
  (`thinking: ""`, `signature: ""`), or `redacted_thinking` (`data`).
- `content_block_delta`:
  - `text_delta`: append `content`, yield `{ type: "text", delta: d.text }`.
  - `input_json_delta`: append `d.partial_json` to the slot's `arguments`.
  - `thinking_delta`: append `d.thinking` to the slot's `thinking`.
  - `signature_delta`: append `d.signature` to the slot's `signature`.
- `content_block_stop`: finalize slot; keep `thinking` blocks only when `signature` is non-empty, keep `redacted_thinking`
  verbatim in `native_reasoning.blocks`.
- `message_delta`: read `delta.stop_reason` (`end_turn` → `"stop"`, `tool_use` → `"tool_calls"`, `max_tokens` →
  `"length"`, else raw string) and update `usage.completion_tokens` from `usage.output_tokens`.
- `message_stop`: mark `ended = true`.
- `error`: throw `Provider error: <clipped JSON>`.
- **Usage normalization:**
  - `prompt_tokens = input_tokens + (cache_creation_input_tokens ?? 0) + (cache_read_input_tokens ?? 0)`
  - `completion_tokens = output_tokens`
  - `total_tokens = prompt_tokens + completion_tokens`
  - `cached_tokens = cache_read_input_tokens` (when finite ≥ 0)

### 3.6 OpenAI Responses Adapter (`src/adapters/responses.ts`)

**Headers:** `buildAuthHeaders(cfg, { "Content-Type": "application/json" })`.

**Outbound request body:**
- `model`: `cfg.model`
- `stream`: `true`
- `store`: `false` (strictly stateless)
- `max_output_tokens`: `MAX_TOKENS`
- `instructions`: all `role: "system"` messages joined with `"\n\n"` (omitted if empty).
- `tools`: omitted when `tools.length === 0`. Otherwise mapped to `{ type: "function", name, description, parameters }`.
- `input`: array of items:
  - `user` → `{ type: "message", role: "user", content: [{ type: "input_text", text: m.content }] }`
  - `assistant`:
    1. Replayed `m.native_reasoning.blocks` if `m.native_reasoning?.protocol === "responses"`.
    2. If `m.content`: `{ type: "message", role: "assistant", content: [{ type: "output_text", text: m.content }] }`.
    3. For each `tc` in `m.tool_calls`: `{ type: "function_call", call_id: tc.id, name: tc.function.name, arguments: tc.function.arguments }`.
  - `tool` → `{ type: "function_call_output", call_id: m.tool_call_id, output: m.content }`.
- `/thinking` mapping:
  - `undefined` / `"default"` → omit `reasoning` and `include`.
  - `"none"` → `reasoning: { effort: "none" }`.
  - `"minimal"`..`"max"` → `reasoning: { effort: level }`, `include: ["reasoning.encrypted_content"]`.

**Inbound SSE stream:**
- `response.output_text.delta`: append `content`, yield `{ type: "text", delta }`.
- `response.output_item.added`: if `item.type === "function_call"`, register slot by `output_index` (and `item.id`) with
  `call_id`, `name`, `arguments: item.arguments ?? ""`.
- `response.function_call_arguments.delta`: append `delta` to matching slot.
- `response.function_call_arguments.done`: if slot's `arguments` is still empty and `arguments` is provided, set it.
- `response.output_item.done`:
  - If `item.type === "function_call"`: fill any missing `call_id` / `name` / `arguments` on the slot.
  - If `item.type === "reasoning"`: keep item in `native_reasoning.blocks` when it has `encrypted_content` (or non-empty
    `summary` / `id`), stripping transient `status` if needed for clean stateless replay.
- `response.completed` / `response.incomplete`:
  - Mark `ended = true`.
  - `finishReason`: for `incomplete`, `"length"` if `response.incomplete_details?.reason === "max_output_tokens"` else
    `response.incomplete_details?.reason ?? "incomplete"`; for `completed`, `"tool_calls"` if any tool calls else `"stop"`.
  - `usage`: `prompt_tokens = input_tokens`, `completion_tokens = output_tokens`, `total_tokens`,
    `cached_tokens = input_tokens_details?.cached_tokens`.
- `response.failed` / `error`: throw `Provider error: <clipped JSON>`.

### 3.7 Gemini Native Adapter (`src/adapters/gemini.ts`)

**Headers:** `buildAuthHeaders(cfg, { "Content-Type": "application/json" })`. (Default preset sets `authHeader: "x-goog-api-key"`,
`authScheme: ""`.)

**Outbound request body:**
- `systemInstruction`: `{ parts: [{ text }] }` from joined `role: "system"` messages (omitted if empty).
- `tools`: omitted when `tools.length === 0`. Otherwise
  `[{ functionDeclarations: tools.map(t => ({ name, description, parameters: sanitizeGeminiSchema(t.function.parameters) })) }]`
  where `sanitizeGeminiSchema` recursively strips `$schema` and `additionalProperties` (which Gemini `v1beta` rejects with
  HTTP 400).
- `contents`:
  - `user` → `{ role: "user", parts: [{ text: m.content }] }`.
  - `model` (from `assistant`): `parts` combining:
    1. Replayed `m.native_reasoning.blocks` if `m.native_reasoning?.protocol === "gemini"` (verbatim `thought` /
       `thoughtSignature` parts).
    2. `{ text: m.content }` if `m.content` is non-empty.
    3. For each `tc` in `m.tool_calls`:
       `{ functionCall: { ...(tc.id && { id: tc.id }), name: tc.function.name, args: parseToolArgs(tc.function.arguments) }, ...(thoughtSig && { thoughtSignature: thoughtSig }) }`
       where `thoughtSig` is read from `tc.extra_content?.google?.thought_signature` (same shape Gemini's OpenAI-compat
       uses, so it even interoperates cleanly!).
  - `tool` → `{ role: "user", parts: [{ functionResponse: { ...(m.tool_call_id && { id: m.tool_call_id }), name: resolvedName, response: { output: m.content } } }] }`,
    resolving `name` from the matching `tool_call_id` in prior assistant messages (fallback `"tool"` if orphaned).
  - Consecutive `user` turns are merged by concatenating `parts`.
- `generationConfig`:
  - `maxOutputTokens`: `MAX_TOKENS`.
  - `/thinking` mapping (modern, level-based — no hardcoded token budget tables):
    - `undefined` / `"default"` → omit `thinkingConfig` (let the model decide).
    - `"none"` → `thinkingConfig: { thinkingBudget: 0 }`.
    - `"minimal"` → `thinkingConfig: { thinkingLevel: "MINIMAL", includeThoughts: true }`.
    - `"low"` → `thinkingConfig: { thinkingLevel: "LOW", includeThoughts: true }`.
    - `"medium"` → `thinkingConfig: { thinkingLevel: "MEDIUM", includeThoughts: true }`.
    - `"high"` / `"xhigh"` / `"max"` → `thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true }`.

**Inbound SSE stream:**
- Each `data:` JSON line is a `GenerateContentResponse`.
- If `chunk.error`: throw `Provider error: <clipped JSON>`.
- Read `chunk.usageMetadata`:
  - `prompt_tokens = promptTokenCount`
  - `completion_tokens = (candidatesTokenCount ?? 0) + (thoughtsTokenCount ?? 0)`
  - `total_tokens = totalTokenCount`
  - `cached_tokens = cachedContentTokenCount`
- Read `candidate = chunk.candidates?.[0]`:
  - For each `part` in `candidate.content?.parts ?? []`:
    - If `part.thought === true`: store in `native_reasoning.blocks` (never yield as UI text).
    - Else if `part.functionCall`: append a `ToolCall` (`id: part.functionCall.id || ""`, `name: part.functionCall.name`,
      `arguments: JSON.stringify(part.functionCall.args ?? {})`, and if `typeof part.thoughtSignature === "string"` attach
      `extra_content: { google: { thought_signature: part.thoughtSignature } }`).
    - Else if `typeof part.text === "string"`:
      - If `part.text` is non-empty: append `content`, yield `{ type: "text", delta: part.text }`.
      - If `typeof part.thoughtSignature === "string"`: store `{ text: "", thoughtSignature: part.thoughtSignature }` in
        `native_reasoning.blocks`.
    - Else if `typeof part.thoughtSignature === "string"`: store part verbatim in `native_reasoning.blocks`.
  - If `candidate.finishReason`: mark `ended = true`, map `STOP` → (tool calls ? `"tool_calls"` : `"stop"`), `MAX_TOKENS`
    → `"length"`, else `candidate.finishReason.toLowerCase()`.

---

## 4. Config, Security & Edge Cases

- **No API keys in URLs or logs:** Gemini native uses `x-goog-api-key` header, never `?key=`. `listModels` redacts
  `cfg.apiKey` in error messages identically across all protocols.
- **Same-origin pagination guard:** applies to Gemini `pageToken` and Anthropic `last_id`/`after_id` pagination.
- **No prototype pollution / untrusted stream data:** all JSON parsed from SSE streams is defensively validated (`isObj`,
  finite non-negative usage numbers, safe fallback `{}` for malformed tool JSON arguments).
- **Mid-stream abort & stall watchdog:** all 3 native adapters share the exact `lines()` + `watch(ended ? drainMs : idleMs)`
  machinery so stalled responses, abrupt EOF before completion, non-SSE HTML error pages, and user `Ctrl+C` aborts behave
  identically to `chat-completions`.
- **Uniform output ceiling (`MAX_TOKENS = 64_000`):** all 4 protocols send `MAX_TOKENS` (`64_000`) uniformly, matching
  existing `chat-completions` behavior (no per-model output cap guessing).
- **Future-proof, forward-looking design (no legacy-model anchoring):**
  - Adapters never inspect model names, never maintain per-model tables, and never hardcode brittle `budget_tokens`
    tables that go stale as models rotate.
  - All 3 native protocols use their modern effort/level-based thinking controls (`adaptive` + `output_config.effort` on
    Anthropic, `reasoning.effort` + encrypted reasoning on Responses, `thinkingLevel` on Gemini), with `/thinking default`
    sending no thinking field so any model uses its native default.
  - Unknown SSE event types, unknown content block types, and unknown JSON fields are ignored gracefully (never throw),
    and opaque vendor reasoning blocks are stored & replayed verbatim so new reasoning shapes survive without code edits.
- **Anthropic `tool_use.id` sanitization:** Anthropic requires tool IDs to match `/^[a-zA-Z0-9_-]{1,64}$/`. When replaying
  history from another protocol whose IDs contain disallowed characters (e.g. `:` or `.`) or exceed 64 chars, the Anthropic
  adapter deterministically maps them 1:1 per request across `tool_use.id` and `tool_result.tool_use_id` without mutating
  stored `messages`.
- **Empty assistant turn / empty tool arguments:** `content` is `null` when tool calls exist and no text arrived, `""`
  otherwise; Anthropic `tool_use.input` and Gemini `functionCall.args` always receive a plain JSON object `{}` if
  `arguments` is empty or non-object.
- **Consecutive user/tool turns:** Anthropic and Gemini require alternating roles; adapters merge consecutive `user` /
  `tool_result` / `functionResponse` turns cleanly without mutating the caller's `messages` array.
- **Existing `chat-completions` invariance:** zero behavior change when `protocol` is unset or `"chat-completions"`.

---

## 5. Files & Implementation Slices

| Slice | Files | Responsibility |
|---|---|---|
| **Slice 1: Profile & Protocol Schema** | `src/providers.ts`, `src/ui.ts`, `src/index.ts`, `.env.example` | `PROTOCOLS` / `Protocol` type, `ProviderProfile.protocol`, 3 new presets (`anthropic`, `openai-responses`, `gemini-native`), `API_PROTOCOL` env var, CLI/TUI `/providers` & `mte providers` support, live `cfg.protocol` switch. |
| **Slice 2: Shared Stream / URL / Model Discovery** | `src/provider.ts`, `src/context.ts` | `NativeReasoning` type on `AssistantMessage`, `responsesUrl` / `anthropicMessagesUrl` / `geminiStreamUrl`, `modelsUrl` + `supportsProtocolEndpoint` + Gemini `listModels` parsing, `stripReasoningFields` + `isReasoningRejectError` updates, protocol dispatch in `createProvider`. |
| **Slice 3: Anthropic Messages Adapter** | `src/adapters/anthropic.ts` | Outbound translation (system, tools, 3-breakpoint ephemeral cache control, role merging, thinking budgets, signature replay) + SSE parser + usage normalization. |
| **Slice 4: OpenAI Responses Adapter** | `src/adapters/responses.ts` | Stateless outbound translation (`store: false`, `instructions`, `input`, `reasoning.effort`, `include: ["reasoning.encrypted_content"]`, encrypted reasoning replay) + SSE parser + usage normalization. |
| **Slice 5: Gemini Native Adapter** | `src/adapters/gemini.ts` | Outbound translation (`systemInstruction`, schema-sanitized `functionDeclarations`, `functionResponse` name resolution, `thinkingConfig`, `thought`/`thoughtSignature` replay) + SSE parser + usage normalization. |
| **Slice 6: Docs & Roadmap** | `docs/architecture.md`, `docs/roadmap.md`, `CLAUDE.md` | Document native protocols & adapters *(requires explicit owner sign-off before editing)*. |

---

## 6. Test Plan (`L1`–`L4` + Hidden Holdout)

All tests run offline against local fake HTTP/SSE servers and temp `HOME` (never a real API):

- **L1 — Contract basics:**
  - `ProviderProfile.protocol` validation, persistence (`cleanProfile` omits default, persists non-default), presets, and
    `API_PROTOCOL` parsing.
  - Happy-path streaming text, single & multiple tool calls, and normalized `Usage` (incl. `cached_tokens`) for each of
    `anthropic`, `responses`, and `gemini`.
  - URL builders (`responsesUrl`, `anthropicMessagesUrl`, `geminiStreamUrl`, `modelsUrl`) and `listModels` for all 4
    protocols (including Gemini `{ models: [...] }` + `nextPageToken` and `supported_endpoints` filtering).
- **L2 — Format & framing:**
  - Split TCP chunks, CRLF line endings, multi-byte UTF-8 split across chunks, JSON tool arguments fragmented across many
    deltas (`input_json_delta`, `response.function_call_arguments.delta`), Anthropic `event:` omitted fallback, and
    consecutive `tool` + `user` message merging.
  - Anthropic 3-breakpoint `cache_control` placement (system + last tool + last user turn), Responses stateless `store: false`
    + `instructions`, Gemini `sanitizeGeminiSchema` stripping `$schema`/`additionalProperties`.
- **L3 — Errors & recovery:**
  - Non-2xx HTTP errors preserve `err.status` and raw `err.body`; in-stream `error` / `response.failed` events throw
    `Provider error: ...`; non-SSE body and truncated EOF before completion throw clear errors.
  - Stall watchdog (connect timeout, mid-stream idle timeout, drain after finish) and `AbortSignal` mid-stream.
  - `isContextOverflowError`, `isReasoningRejectError` (incl. rejecting `budget_tokens` / `thinking_budget` config errors),
    and `stripReasoningFields` stripping `native_reasoning`.
- **L4 — Real-world edges:**
  - Full multi-turn tool loops with native `/thinking` enabled and signature/encrypted-reasoning replay on all 3 protocols.
  - Mid-session protocol switch (e.g. `anthropic` → `responses` → `gemini` → `chat-completions`): foreign `native_reasoning`
    blocks never leak onto another protocol's wire format while text + tool calls translate cleanly.
  - Empty `tool_call.id` synthetic generation, malformed tool-call JSON arguments fallback `{}` on replay, Gemini
    `thoughtSignature` round-trip on `functionCall` parts, and key redaction on `listModels` errors.
- **Hidden holdout tests:** independent black-box edge/contract cases run in an isolated reviewer workspace against the
  PR head commit before merge.

---

## 7. Proposed Doc Changes Requiring Owner Sign-Off

Per `CLAUDE.md`, edits to the following files require explicit owner sign-off:

1. `docs/architecture.md` (§1 Provider, §8 Config & Profiles): document the 4 protocols, `src/adapters/*.ts`,
   `ProviderProfile.protocol`, `API_PROTOCOL`, and `AssistantMessage.native_reasoning`.
2. `docs/roadmap.md`: add Step 5e (Native Endpoints) checkboxes and remove "Responses API / Anthropic's, Gemini's own API"
   from `## Later`.
3. `CLAUDE.md` (Conventions): update the "Provider speaks `POST /v1/chat/completions`" bullet to reflect the 4 supported
   protocols (`chat-completions`, `responses`, `anthropic`, `gemini`).

---

## 8. Open Decisions / Sign-Off

All major design decisions were resolved during `/grill-me`:
- [x] **Scope:** all 3 native protocols (`anthropic`, `responses`, `gemini`) alongside `chat-completions`.
- [x] **Routing:** 1 fixed `protocol` per profile (no per-model auto-routing).
- [x] **Native features:** Anthropic ephemeral prompt caching ON by default + native `/thinking` & signature/encrypted
      reasoning replay for all 3 protocols.
- [x] **Base branch:** `origin/main` (`63792e1`) on `feat/native-endpoints-44`.
- [x] **Output token ceiling:** uniform `MAX_TOKENS = 64_000` across all 4 protocols.
- [x] **Future-proof thinking & protocol design:** no legacy-model anchoring, no model-name regexes, no hardcoded token
      budget tables — modern effort/level-based native thinking (`adaptive` + `output_config.effort` on Anthropic,
      `reasoning.effort` on Responses, `thinkingLevel` on Gemini), `/thinking default` omits the field, and unknown SSE
      events/fields are ignored gracefully.
- [x] **`reasoningFormat` UX on native profiles:** hidden from wizard/TUI/`list`/`show` for native protocols, persisted as
      `"openai"` by default in `providers.json` v1 for backward compatibility.

**Owner approval:**
- [x] Approve `docs/plan-native-endpoints.md` to begin implementation.
- [x] Approve the proposed updates in §7 to `docs/architecture.md`, `docs/roadmap.md`, and `CLAUDE.md`.
