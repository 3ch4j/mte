# Plan: reasoning levels + the `/thinking` command

> Status: direction decided 2026-11-23 (1.A, 2.A, 3.A, 4.A); owner added decisions 2026-11-23 after review round 1 (A1, A2, C1); owner decided H3 after review round 2; **implemented** on branch `feat/reasoning-effort` (slices 1-6). Evidence: `docs/results-reasoning-refactor.html`; the CI log and owner steps are pending (no pull request yet) — see §10.
> Branch: `feat/reasoning-effort`.
> Notes: `origin/feat/provider-flex` (EXTRA_BODY/EXTRA_HEADERS) does **not** go into main, so this PR does **not** add `EXTRA_BODY`; when the level is unset, no field is sent.

## 1. Goal

- Add reasoning/thinking levels for the model through the existing OpenAI-compatible endpoint.
- Controlled by the `/thinking` command in the REPL (session-only, like `/model`), and by `REASONING_EFFORT` in `.env` as the initial value.
- Do not break the tool loop: reasoning returned by the router must be kept in the correct sequence and sent back per the provider's rules (sanitize outbound when needed).
- Do not show reasoning in the UI. "Show reasoning" stays in the roadmap's "Later" section.

## 2. Out of scope

- Anthropic/Gemini's own APIs (Responses API, Messages API): architecture already deferred them. Anthropic/Gemini go through OpenRouter or another router.
- Showing `reasoning_content`/`reasoning_details` to the user.
- Exact token budget (`budget_tokens`) for Anthropic. V1 only has the level; the gateway maps it. A gateway that needs different JSON uses `EXTRA_BODY`.
- `max_tokens`/`max_completion_tokens` config.
- `/clear`, `/resume`, `/undo`, context pruning.
- Clearing the level automatically when `/model` changes the model. **Not doing it.** The user keeps the level; a gateway that does not accept it returns 400 and the error shows up normally.
- Retry/backoff on 400.

## 3. Why it is not just "adding a JSON field"

The request really does only add a few fields. But the harness always sends `tools` in every request, so:

- **DeepSeek thinking + tools**: must send back the `reasoning_content` of *every* previous assistant turn, including turns that did not call a tool. Missing → `400`. ([docs](https://api-docs.deepseek.com/guides/thinking_mode/))
- **OpenRouter + Claude/Gemini**: must send back `reasoning_details` in the exact original sequence and keep the `signature`; before sending, sanitize per the OpenRouter SDK (drop text without a signature, dedupe, keep `[]` — §7.5). Streaming must merge fragments correctly; wrong → `Invalid signature in thinking block`/`Corrupted thought signature`. ([docs](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens), [issue](https://github.com/OpenRouterTeam/ai-sdk-provider/issues/423))
- SDKs have gotten exactly this merge wrong before: ([1](https://github.com/OpenRouterTeam/ai-sdk-provider/issues/519), [2](https://github.com/agno-agi/agno/issues/8794)).

So this PR has **two layers**:

1. Request knob: `/thinking` + `REASONING_EFFORT`/`REASONING_FORMAT`.
2. Transport: receive reasoning from SSE, attach it to the assistant message, send it back in history.

Layer 2 is independent of `/thinking`: even with `/thinking default`, old reasoning in history must still be echoed — that is the provider's rule when `tools` are present.

## 4. Config contract

| Variable | Values | Default | Notes |
|---|---|---|---|
| `REASONING_FORMAT` | `openai`, `deepseek`, `openrouter` | `openai` | Shape of the body. Env-only, cannot be changed by command. |
| `REASONING_EFFORT` | `default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | unset | Initial value for the session; `/thinking` overrides. `default` = no field sent. |

Parse rules:

- Trim + lowercase. No whitespace inside.
- Empty `REASONING_EFFORT` or `default` → treated as unset.
- Unknown `REASONING_FORMAT` → startup error, naming the variable and the value.
- Unknown `REASONING_EFFORT` → startup error, naming the variable and the value.
- `REASONING_FORMAT` set but `REASONING_EFFORT` not set: **valid**. No field is sent until `/thinking <level>`.
- Valid level but the gateway does not support it: the harness sends it as-is; the gateway may return 400 or map it to the nearest level itself (OpenRouter/vLLM); the harness does not guess and does not detect a remap. Do not use a specific model example as the contract.

## 5. `/thinking` command

It is a REPL command, with the same strict rule as `/model`: **the whole line** is the command.

| Command | Behavior |
|---|---|
| `/thinking` | Prints two lines: `thinking: <format> · <level>` (or `thinking: <format> · default (no field sent)`), then `levels: default|none|minimal|low|medium|high|xhigh|max (the route may accept fewer)` |
| `/thinking high` | Sets the level for subsequent requests; does not write `.env` |
| `/thinking default` | Drops the field; the model decides |
| `/thinking none` | Explicitly disables, mapped by format (see §6) |
| `/thinking hgih` | Prints an error, keeps the old level |
| `/thinking about it` | Is a prompt sent to the model, not a command |
| `/thinking high now` | Is a prompt (accepts exactly one token) |
| `/thinking` while running | Allowed; the next request in the same turn uses the new level, like `/model` |

`/thinking` applies to **every model**, no auto-detect by model name. `REASONING_FORMAT` decides the body shape: providers that accept `reasoning_effort` (OpenAI/vLLM/LiteLLM/Gemini OpenAI-compat) use `openai`, DeepSeek uses `deepseek`, OpenRouter uses `openrouter`.

Details:

- `routeInput` adds the regex `^\/thinking(?:\s+(\S+))?$`; `Input.name` adds `"thinking"`.
- Multi-line paste is never a command (the `routeBlock` rule stays as-is).
- A validated level is printed through `clean()`; an unvalidated level may only appear in the error message, and also through `clean()` (blocks ESC/Cf).
- The command does not change history, does not delete old reasoning, does not change `REASONING_FORMAT`, does not write files.
- `/model` keeps `cfg.reasoningEffort` unchanged.
- `REASONING_FORMAT` is env-only: `/thinking` works for every model, but switching to a provider that needs a different shape (DeepSeek ↔ OpenRouter ↔ openai) requires restarting with that format. No auto-detect by model name; if the provider accepts `reasoning_effort`, format `openai` is the common path.
- Level is a property of the model; switching to a model that does not accept the field may return 400. The README states clearly that `/thinking default` drops only the level field: old reasoning already in history is still echoed, and only restarting the session (an empty history) leaves it behind; with `REASONING_FORMAT=deepseek` + `tools` the `reasoning_content: " "` placeholder is also still sent, and only `/thinking none` stops it.
- The confirmation also prints the harness allowlist; the harness still has no per-format/model allowlist and never guesses, and a route may accept fewer.

Proposed UI strings (English, per the current convention):

```
thinking: openai · high
levels: default|none|minimal|low|medium|high|xhigh|max (the route may accept fewer)
thinking: openai · default (no field sent)
levels: default|none|minimal|low|medium|high|xhigh|max (the route may accept fewer)
thinking: unknown level "hgih" (use default|none|minimal|low|medium|high|xhigh|max)
```

## 6. Body mapping

Level set:

| Format | Body added |
|---|---|
| `openai` | `{ "reasoning_effort": "<level>" }` |
| `deepseek` | `{ "reasoning_effort": "<level>", "thinking": { "type": "enabled" } }` |
| `openrouter` | `{ "reasoning": { "effort": "<level>" } }` |

Level `none`:

| Format | Body added |
|---|---|
| `openai` | `{ "reasoning_effort": "none" }` |
| `deepseek` | `{ "thinking": { "type": "disabled" } }` |
| `openrouter` | `{ "reasoning": { "effort": "none" } }` |

Level `default`/unset: no field added.

- `openai` also covers vLLM, LiteLLM and most gateways (vLLM accepts `reasoning_effort` at top level). Gemini OpenAI-compat accepts `reasoning_effort`, but Gemini 3+ returns a thought signature in `tool_calls[].extra_content` and requires it to be echoed back; `ToolCall` keeps this field (decided 4.A), so a tool loop directly with Gemini 3+ works.
- `deepseek` uses the `thinking.type` toggle: DeepSeek also accepts `reasoning_effort: "none"`, but when `thinking` is present, `type` wins; `none` sends `thinking.disabled`, other levels send `thinking.enabled` + `reasoning_effort`.
- `openrouter` uses the `reasoning` object; this is the path to Claude/Gemini behind OpenRouter.
- No model allowlist: the level is sent for every model; a provider that does not accept it returns 400 or remaps (no guessing).
- When an HTTP 400 comes back, the provider's error message appends, after the clipped error body, a hint naming what the harness itself added to that request, as a possible cause: the level (` (the reasoning level may be the cause: sent format <format>, level <level>; levels: default|none|minimal|low|medium|high|xhigh|max; a route may accept fewer. Try /thinking default to send no field)`; with `deepseek` and `tools` the level-only hint ends `Try /thinking default to drop the level field; the reasoning_content placeholder is then sent on tool-call turns` instead, because `default` still inserts the placeholder), the DeepSeek placeholder actually inserted (`reasoning_content` is named, and `/thinking none` is offered as the way out), or both (the hint then offers `/thinking none` for the placeholder and says `/thinking default` drops only the level field). No hint when nothing was added (level unset/`default` and no placeholder inserted) or for statuses other than 400. No body mapping changes.
- Ollama native `think` and other odd knobs: use `EXTRA_BODY`; do not add a format until needed.
- **Body merge order**: defaults → `EXTRA_BODY` (if present) → reasoning fragment. When the level is set, reasoning wins over its keys; when the level is unset, `EXTRA_BODY` is free to set them. `OWNED_BODY` (`model`, `messages`, `tools`, `stream`) remains inviolable.
- **Read cfg on every request**, do not cache the fragment in `createProvider`. `createProvider(cfg)` already reads `cfg.model` on every request; `/thinking` must work through the same mechanism. This is an invariant with its own test.

## 7. Reasoning transport

### 7.1 Data types

Add optional fields to `AssistantMessage`:

```ts
reasoning_content?: string;       // DeepSeek
reasoning?: string;               // OpenRouter, vLLM
reasoning_details?: object[];     // OpenRouter, opaque; no vendor type defined
```

`ToolCall` adds optional `extra_content?: object` (Gemini 3+ thought signature; keeps the vendor field as-is, no parsing). No change to the `Message`/`Provider` signature. The agent already pushes the whole `reply` object into history (`agent.ts`), so these fields are automatically sent back on the next request.

### 7.2 Collecting from SSE

- `delta.reasoning_content` (string) → appended to `reasoning_content`.
- `delta.reasoning` (string) → appended to `reasoning`.
- `delta.reasoning_details` (array) → merged per §7.3.
- `delta.tool_calls[].extra_content` (object) → kept as-is on the corresponding `ToolCall`; no parsing/changing; does not clear an existing value.
- A value that is not a string/array/object: ignored, no crash.
- Reasoning is **never** emitted as `AgentEvent.text`; `content` comes only from `delta.content`.
- `done.message` contains a field only when it has content (non-empty string); `reasoning_details` is the exception and must keep `[]` if the stream sent the field (DeepSeek V4 thinking returns `[]` and needs it echoed), and is dropped only when the stream did not send it. `delta.reasoning_details` that is not an array → ignored entirely, not stored/echoed (OpenRouter providers may return 500 if an assistant message carries a string `reasoning_details`).
- If the router sends both `reasoning` and `reasoning_content`, keep both exactly as received; do not choose one.
- DeepSeek: an empty/missing `reasoning_content` is still not stored; when sending a request with `tools` and thinking on, the provider inserts the `" "` placeholder per §7.4.

### 7.3 Merging `reasoning_details`

OpenRouter streams one part of the array per chunk; the exact sequence that non-streaming would return must be reconstructed. Do not use `index` as a key: in the stream `index` is usually always `0`, and a signature-only fragment may have no `index`/`id`.

Algorithm (per the OpenRouter SDK):

- Walk each detail in each chunk in order of appearance.
- `reasoning.text`:
  - If the last detail is `reasoning.text` and **has no** `signature` → append `text`, fill in `signature`/`format`/`id` if missing.
  - If the last detail already has `signature` → push a new detail (a new thinking block).
  - A signature-only fragment (no `text`) follows the branch above: it closes the open text block **even when the fragment carries a different `id`**; the block keeps its first `id`; if there is no unsigned text detail, push it. Consequence (D2, accepted): a standalone signed-hidden block (`text: ""`, signature only) directly after an unsigned text block folds into it and loses its own `id` and `format`; real Claude streams close a block with its signature before the next block starts, so this is recorded in architecture "Known risks".
- `reasoning.summary`: if the last detail is `reasoning.summary` → append `summary`, fill in `format`; otherwise → push.
- `reasoning.encrypted`: push the blob as-is; only append `data` when the `id` is the same (fragment of the same blob); do not append across different `id`s. A same-id fragment whose `data` already equals the blob's accumulated `data` is a **repeat**, not a continuation: it leaves `data` unchanged, also after a real continuation (`"AB"`, `"C"`, then `"ABC"` → `"ABC"`) and when both copies arrive in one chunk array. A same-id fragment with different `data` still appends. Accepted limit: a real continuation whose `data` happens to equal everything accumulated so far (`"A"` + `"A"`) cannot be told apart from a repeat and stays single; routers that repeat a whole blob are the case this protects.
- Other types: push as-is.
- Do not use `index` as a key; do not reorder; do not dedupe during merge.
- **General `id` rule (owner decided 2026-11-23, review r2 H3):** two fragments of the same type where **both** have an `id` and the `id`s differ are two blocks, for every type, before any of the append rules above. A fragment with no `id` still appends to the open block. Exceptions: `reasoning.encrypted` only appends when both share a real `id`, so a fragment with no `id` arriving after a blob with an `id` opens a new block; a signature-only fragment always closes the open text block regardless of `id` (splitting by `id` does not apply to it); two `id`s of object/array form are the same `id` when their JSON content is equal (same canonical form as the §7.5 dedupe), not compared by reference.
- **Missing fields (review r2 H1):** `null`, `undefined` and `""` all count as missing. The empty string is not an `id`, does not close a text block like a `signature`, and does not block a real value arriving in a later chunk.
- After merge, renumber `index` sequentially `0..n-1` to match the non-streaming sequence; if §7.5 filters/dedupes, renumber a final time after sanitize; keep the order.
- `id`/`format`: keep the first value; fill in from a later chunk if missing. Same rule for `tool_calls[].extra_content` **recursively at every depth**: an existing key is not replaced, a missing key is taken from a later chunk; arrays are leaves (no per-element merge); the input on both sides is not modified, the result is a new object (review r2 H2, r3 D3).
- Tests must compare the merged sequence with the corresponding non-streaming message; mandatory fixtures: all-zero `index`, signature-only without `index`, text/encrypted/text, several encrypted with different `id`.

### 7.4 History and the special branches

- **DeepSeek placeholder (decided 2.A):** when the request has thinking on (`format=deepseek`, level other than `none`, **including `default`/unset**) and `tools` are present, for an assistant message **with `tool_calls`** that is missing `reasoning_content` (zero-reasoning, or a tool-call turn produced while `/thinking none`), the provider inserts `reasoning_content: " "` when sending the request. History is not modified; agent.ts does not change. With `/thinking none`, nothing is inserted. A normal answering turn (no `tool_calls`) gets nothing inserted; hand-test if DeepSeek still returns 400, then reopen the decision. The empty string is rejected by the OpenRouter/DeepSeek routes; hand-test both direct and OpenRouter.
- An assistant message with `content: null` + `tool_calls`: still carries the reasoning fields.
- The agent's blank-content branch (`{ ...reply, content: null }`) keeps the reasoning fields.
- Backfilling a tool result / rolling back a user turn does not touch the reasoning fields.
- A reply with only reasoning, empty `content`, no tool_call: still the existing `empty` error, not stored.
- `finish_reason` `length`/`content_filter`: keep the current behavior.
- Abort mid-stream: store nothing, as today.
- Context pruning (step 4, later) **must not** drop reasoning fields from an assistant message while the request still has `tools`: DeepSeek 400, OpenRouter loses the signature. Write this invariant into architecture §6 when implementing.
- `/model` does not clear reasoning fields in history. Changing models mid-session with reasoning history may return 400; the README warns, no automatic history fix.
- OpenRouter may return `reasoning.encrypted` already `[REDACTED]` when streaming. We send it back as-is, **do not strip the blob**; if a real gateway rejects it, that is a known limitation, documented in the docs. Hand-test with a real router before merge.
- OpenRouter + Gemini: `reasoning.encrypted` is a thought signature tied to the upstream provider. OpenRouter switching upstream between tool turns may return 400 (`Thought signature is not valid`); this is an OpenRouter-side limitation, the harness cannot fix it. Document it; hand-test both the same upstream and a changed upstream. If upstream pinning is needed, it requires `EXTRA_BODY` (§11). Do not strip `reasoning.encrypted`; stripping loses continuity.

### 7.5 Replay sanitize (every format)

Do not echo `reasoning_details` raw; the OpenRouter SDK filters and dedupes to avoid 400. Runs in **every** format (`openai`, `deepseek`, `openrouter`); the format decides only the request-body shape and the DeepSeek placeholder. A message without a `reasoning_details` field comes out unchanged:

- `reasoning_details` that is not an array → drop the field.
- Drop `reasoning.text` whose `format` is `anthropic-claude-v1` or `google-gemini-v1` when `signature` is missing; a null/undefined `format` defaults to `anthropic-claude-v1` (`DEFAULT_REASONING_FORMAT`), so it is also dropped; `format: "unknown"` is kept as-is. Gemini relies on `reasoning.encrypted` for multi-turn.
- Dedupe the whole history by canonical key: `reasoning.summary` → `summary`; `reasoning.encrypted` → `id` if present, otherwise `data`; `reasoning.text` → `text` if it is a **non-empty** string, otherwise `signature` (following the SDK; the empty string is never a key, for any type); an entry with no key → dropped. `id`/`format` equal to `""` count as missing (`""` for `format` → defaults to Claude); `id` keeps its type, so `0` and `"0"` are two different keys (review r2 H1).
- Keep `reasoning_details: []` if the stream sent the field, even after everything was filtered out.
- After filtering/deduping, renumber `index` sequentially over the remaining list (no index gaps left).
- Drop the `reasoning` string only when the original `reasoning_details` was **non-empty** and sanitize filtered everything out. `reasoning_details: []` sent by the router itself → keep every string unchanged. A message with only strings and no `reasoning_details` (vLLM/OpenRouter string-only) → keep the strings. `reasoning_content` is **never** dropped, in any format.
- Do not strip Gemini's `reasoning.encrypted` on replay; it is a required blob (see the upstream limitation in §7.4).

These are the OpenRouter SDK's outbound rules (`convert-to-openrouter-chat-messages.ts`, `ReasoningDetailsDuplicateTracker`); L2/L4 tests must lock them in.

### 7.6 Known gaps

- `/thinking` prints `default (no field sent)` even when `REASONING_FORMAT=deepseek` sends the `reasoning_content` placeholder; the string is locked by the plan and the tests, change both at once if needed.

## 8. Files and slices

| Slice | File | Contents |
|---|---|---|
| 1 | `src/reasoning.ts` (new) | `bodyFor(format, level)`; `mergeReasoningDetails()`; `sanitizeReasoningForReplay(messages)`; `withDeepSeekPlaceholders(messages)`; pure, no I/O |
| 2 | `src/provider.ts` | Apply the fragment on every request; collect reasoning + `extra_content`; sanitize history + DeepSeek placeholder before sending; `done.message` carries the fields; do not emit text |
| 3 | `src/ui.ts` | `Input.name` adds `thinking`; `routeInput` strict regex |
| 4 | `src/index.ts` | `loadConfig` reads/validates; `thinking` case; prints the state; does not write files |
| 5 | `src/agent.ts` | No logic change needed; verify `AssistantMessage`/`ToolCall.extra_content` flows through correctly; placeholder lives in the provider, no marker stored |
| 6 | docs | `.env.example`, `README.md`, `docs/architecture.md` §1 + §6, `docs/roadmap.md` |

Order: 1 → 2 → 3/4 → docs. Slice 2 is where the tool loop is most likely to break; e2e tests must lock it in.

## 9. Test plan (written by the coordinator, L1–L4)

The fake router must **enforce the real rules**, not just return data. If the fake router does not 400 when the echo is missing, the suite will pass even if the code is wrong.

### L1 — contract basics

- Unset effort → body has no `reasoning_effort`/`reasoning`/`thinking`.
- 3 formats × (`high`, `none`) map to the correct body.
- `default` sends no field.
- Provider reads cfg on every request: call twice, change `cfg.reasoningEffort` in between, bodies differ.
- `delta.reasoning_content` does not leak into `text`; `delta.content` still streams in order.
- A stream with only `delta.reasoning` (vLLM/OpenRouter) still produces `done.message.reasoning`; this field does not leak into `text`.
- `done.message` carries `reasoning_content`; the next request has that field in the assistant message.
- `/thinking`, `/thinking high`, `/thinking default` route correctly; `/thinking` prints the exact string.

### L2 — format and framing

> The `reasoning_details` tests lock §7.3 + §7.5.

- SSE cut mid-JSON/UTF-8; multiple reasoning deltas append in order; empty/null deltas ignored.
- `reasoning_details` merge against the real stream shape: text fragments with `index: 0`, then a signature-only fragment with no `index`/`id` → one text detail with the full text + signature; text/encrypted/text split correctly on type transitions; several `reasoning.summary` with `index: 0` → one summary; two `reasoning.encrypted` with different `id` → two intact blobs, `data` not appended; several objects in one chunk; `signature` with a value and then `null` (overwrite mutant); `index` renumbered sequentially after merge; order preserved.
- DeepSeek e2e: 3 model turns + one extra user prompt after the last answering turn (4 requests), so the non-tool turn is covered too. The fake server 400s if a turn **produced** `reasoning_content` and the next request lacks it, or if an assistant message **with `tool_calls`** in history sends `""`/misses the field while the request has thinking on + `tools`; a normal answering turn missing the field is not 400. Zero-reasoning tool-call turn → provider sends `reasoning_content: " "`; `/thinking none` → no placeholder inserted; hand-test direct + OpenRouter.
- OpenRouter e2e: the fake server 400s if a detail that had `signature` is replayed with a missing/changed signature, or if the sequence is reordered/missing a detail. A signature is not required for `reasoning.encrypted` or for a model that does not return one (Gemini/GLM); compare each fixture with the corresponding non-streaming message.
- OpenRouter replay sanitize (§7.5): Gemini text+encrypted → text without signature dropped, encrypted kept; Anthropic unsigned text dropped, signed kept; text with no `format` + no signature dropped; `format: "unknown"` + no signature kept; duplicate id/text/summary across messages → only one; original details non-empty and all filtered out → drop the `reasoning` string, keep `reasoning_content`; original `reasoning_details: []` → keep both strings; two turns with `text: ""` and different signatures → both kept; a message with only `reasoning` (no details, string-only) → kept; `reasoning_details: []` kept; a string `reasoning_details` dropped.
- Gemini 3+ direct: `tool_calls[].extra_content.google.thought_signature` travels from the stream into `done.message.tool_calls` and the next request; the fake server 400s if it is missing/changed; test both `content: null` + `tool_calls`.
- Mandatory fixtures for mutation: multi-fragment summary; two encrypted blobs with different `id`; signature value → null; an all-`index: 0` stream; assistant `content: null` + `tool_calls`; `reasoning`-only; DeepSeek's 4th request; zero-reasoning tool-call turn.
- Tool loop: reasoning from **every** assistant turn is echoed, not just the last turn.
- `/thinking` strict: `/thinking about it`, `/thinking high now`, a multi-line block are prompts; the command works while busy.
- Env: trim/case; unknown format errors; unknown effort errors; format without effort is valid.

### L3 — errors and recovery

- Mid-stream error after reasoning has already arrived → error event, no assistant stored, the next prompt works.
- Abort mid-reasoning → nothing stored; the next prompt works.
- A reply with only reasoning, empty content → `empty` error, not stored.
- HTTP 400 on echo → error text includes status + body (clipped).
- `/thinking hgih` → prints an error, the old level stays; the next request is unchanged.
- `/thinking` with format `deepseek` + `none` → `thinking: { type: "disabled" }`.
- `/thinking none` after a thinking turn (history still has `reasoning_content`/`reasoning_details`) + a next request with `tools`: body matches the new level; record the actual behavior; per the §11 decision, no automatic history strip until decided.
- DeepSeek zero-reasoning tool-call turn: history has `tool_calls` but no `reasoning_content`; the next request has `tools` + thinking on → body has `reasoning_content: " "`; `/thinking none` → nothing inserted; never send `""`.
- DeepSeek normal answering turn (no `tool_calls`) missing `reasoning_content` → **no** placeholder inserted; body unchanged.
- `finish_reason=length` with reasoning → error event as today, the reply is still handled by the existing rules.

### L4 — real-world edges

- Usage-only chunk; router does not send `[DONE]`; reasoning arriving after `finish_reason` inside the drain window.
- `reasoning_content` and `content` in the same chunk; text order preserved.
- `reasoning_details` missing `id`/`format`; signature-only without `index`; several objects/chunk.
- `reasoning_details` is a string/object (not an array) → dropped, not stored/echoed; the next request does not 500.
- Gemini's `extra_content` survives the `content: null` + `tool_calls` branch and the next request.
- Very large reasoning (hundreds of KB) is not clipped, does not crash; it only costs context.
- `/model` keeps the level; old history is still echoed (pins the behavior, even when that is the bad case).
- `/thinking` several times in a row; the final body matches the final level.
- Both `reasoning` and `reasoning_content` present → echo both, do not choose one.
- Model returns `reasoning: null`/`reasoning_content: null` → ignored.

### Minimum mutations that must be caught

- Dropping the reasoning echo; echoing only the last turn; dropping the fields in the blank-content branch.
- Renaming fields (`reasoning_content` ↔ `reasoning`).
- Wrong format mapping; sending a field when unset; caching the fragment in `createProvider`.
- Merging details with the wrong key; merging by `index` instead of type transition; signature-only without index creating a new detail; overwriting `signature` with null (value → null); not appending `summary`; appending `data` across different encrypted `id`s; not renumbering `index`.
- Not filtering text without signature; not defaulting a nullish `format` to `anthropic-claude-v1`; not deduping; keeping `reasoning` when original details were non-empty but filtered out; dropping the string when the original was `[]`; dropping `reasoning_content`; deduping by `text: ""`; dropping `[]`; echoing a string `reasoning_details`; dropping the `reasoning` string when the message has no `reasoning_details` (string-only).
- Not inserting the DeepSeek placeholder; not inserting for level `default`/unset; inserting with `/thinking none`; using `""`; inserting into a turn without `tool_calls`.
- Dropping `extra_content` from tool_calls; changing/parsing the field.
- Emitting reasoning as `text`.
- Clearing the level on `/model`.
- Wrong level allowlist (accepting `hgih`).

## 10. Evidence before merge

- `bun test` 3 times, `bun run typecheck`, the CI log of the head commit.
- Screenshot of the tests + CI.
- pass/fail + duration table per level, mutation score.
- Detailed table per mutant: which test catches it.
- Hand-test (not in CI, no real router calls in tests):
  - DeepSeek thinking + at least 2 tool rounds.
  - DeepSeek zero-reasoning tool-call turn + `/thinking none` → `/thinking high`, both direct and OpenRouter (placeholder `" "`).
  - OpenRouter Claude + tool round (signature-only fragment without index).
  - OpenRouter Gemini + tool round, same upstream and changed upstream.
  - Gemini 3+ direct OpenAI-compat + tool round (`extra_content` thought signature).
  - `/thinking high` → `/thinking default` → next request.
  - Changing `/model` while the level is on.

## 11. Decided / open

**Decided**

- `/thinking` is a session-only command, applies to **every model**; does not write `.env`. No auto-detect by model name.
- `REASONING_FORMAT` env-only decides the body shape: `openai` (`reasoning_effort`), `deepseek` (`thinking` + `reasoning_effort`), `openrouter` (`reasoning.effort`). Providers that accept `reasoning_effort` (OpenAI/vLLM/LiteLLM/Gemini OpenAI-compat) use `openai`; DeepSeek uses `deepseek`; OpenRouter uses `openrouter`.
- `/model` does **not** clear the level, does not modify history.
- 3 formats: `openai`, `deepseek`, `openrouter`; keep `deepseek` because `thinking.type` states the mode explicitly (even though `reasoning_effort: "none"` also turns it off).
- Reasoning round-trip is in the same PR, including OpenRouter.
- No reasoning display.
- Provider reads cfg on every request.
- **OpenRouter (1.A):** §7.3 merge by type transition + renumber `index` + encrypted with the same `id`; §7.5 replay sanitize, which runs in **every** format, not only `openrouter` (filter unsigned Anthropic/Gemini text, dedupe by canonical key, keep `[]`, drop `reasoning` only when original details were non-empty and all filtered out, never drop `reasoning_content`).
- **DeepSeek zero-reasoning (2.A):** the provider inserts the `" "` placeholder when the request has thinking on + `tools` and an assistant message **with `tool_calls`** lacks `reasoning_content`; a normal answering turn gets none; history is not modified; `agent.ts` does not change.
- **CLAUDE.md item 7 (3.A):** keep the head-commit pinning wording; approval is only valid for the current head commit, a new push requires a fresh approval.
- **Gemini 3+ direct OpenAI-compat (4.A):** `ToolCall.extra_content` passthrough + test.
- `xhigh`/`max` are in the allowlist; a gateway may 400 or remap.
- No `off` alias for `none`.
- Do not print the `/thinking` level on the status bar.
- OpenRouter's `[REDACTED]`: send as-is + document; if the hand-test fails, a separate PR.

**Open (discuss next round)**

- `/thinking none` while history still has reasoning: hand-test; if 400, either strip history when turning it off completely, or require restart/`/clear` and document it. Currently: **no** automatic history fix (per the decision above).
- `feat/provider-flex` **decided**: not going into main in this PR, so no `EXTRA_BODY` is added; to pin Gemini upstream, a separate PR with `EXTRA_BODY` is needed.

## 12. References

- DeepSeek Thinking Mode: https://api-docs.deepseek.com/guides/thinking_mode/
- OpenRouter Reasoning Tokens: https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
- OpenRouter SDK merge/sanitize: https://github.com/OpenRouterTeam/ai-sdk-provider/blob/main/src/chat/convert-to-openrouter-chat-messages.ts
- Gemini thought signatures: https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures
- vLLM Reasoning Outputs: https://docs.vllm.ai/en/latest/features/reasoning_outputs
- Repo: `docs/architecture.md` §1 (provider), §6 (context), `docs/roadmap.md`.
