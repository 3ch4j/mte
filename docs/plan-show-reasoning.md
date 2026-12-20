# Plan: Show Reasoning (`feat/show-reasoning`)

**Status:** Signed off by Coordinator (standing mandate in `CLAUDE.md`)  
**Branch:** `feat/show-reasoning`

## 1. Goal

Let users see the model's live reasoning/thinking stream across **all four protocols** (`chat-completions`, `anthropic`, `responses`, `gemini`) via an opt-in, toggleable display (`SHOW_REASONING` env var + `/reasoning [on|off|show|hide]` slash command), rendered cleanly in dim indented text with full ANSI/control-character sanitization and zero extra dependencies — while keeping default output unchanged (`showReasoning = false`) and preserving all existing reasoning accumulation and replay contracts.

## 2. Out of Scope

- **No changes to reasoning wire replay or `AssistantMessage` fields.** `content` stays strictly the model's answer alone; `reasoning_content`, `reasoning`, `reasoning_details`, and `native_reasoning` continue to accumulate and replay verbatim exactly as before.
- **No showing encrypted or redacted reasoning blobs.** Anthropic `redacted_thinking` / `signature_delta`, OpenAI Responses `encrypted_content`, OpenRouter `reasoning.encrypted` data, and Gemini `thoughtSignature` are **never** emitted as display text.
- **No persistence of `/reasoning` toggle to `.env` or `providers.json`.** Like `/context` and `/plan`, `/reasoning` is session-only; `SHOW_REASONING` in mte's `.env` sets the startup default.
- **No changes to `/thinking` or `formatThinking` output.** `/thinking` continues to control the outbound effort level; `/reasoning` orthogonally controls UI display of inbound reasoning.
- **No collapsible TUI widgets or subagent reasoning streaming.** Only the main agent turn's reasoning stream is rendered.
- **No edits to `CLAUDE.md`, `docs/architecture.md`, or `docs/roadmap.md` in this PR.**

## 3. Exact Contract

### 3.1 Event Types (`src/provider.ts` & `src/agent.ts`)

- Extend `ProviderEvent` in `src/provider.ts`:
  ```ts
  export type ProviderEvent =
    | { type: "text"; delta: string }
    | { type: "reasoning"; delta: string }
    | { type: "done"; message: AssistantMessage; finishReason: string | null; usage?: Usage };
  ```
- Extend `AgentEvent` in `src/agent.ts`:
  ```ts
  | { type: "reasoning"; delta: string }
  ```
- **Invariant:** A `reasoning` event is NEVER emitted with an empty `delta` (`""`).
- **Agent loop (`src/agent.ts`):** When the provider yields `{ type: "reasoning", delta }` with non-empty `delta`, forward `emit({ type: "reasoning", delta })`. Reasoning deltas are never appended to `message.content` or stored separately by the agent loop.

### 3.2 Protocol Emission Rules

1. **`chat-completions` (`src/provider.ts`)**
   - `reasoningContent`, `reasoning`, and `details` continue to accumulate independently on `AssistantMessage` exactly as before.
   - For display emission, each SSE chunk (`choice.delta`) emits **at most one** `{ type: "reasoning", delta }` event using strict priority to avoid duplicating text when gateways echo the same reasoning across multiple fields:
     1. `typeof delta.reasoning_content === "string" && delta.reasoning_content` → emit `delta.reasoning_content`.
     2. Else if `typeof delta.reasoning === "string" && delta.reasoning` → emit `delta.reasoning`.
     3. Else if `Array.isArray(delta.reasoning_details)`: collect non-empty string values from items where:
        - `isObj(d) && d.type === "reasoning.text" && typeof d.text === "string" && d.text` → `d.text`
        - `isObj(d) && d.type === "reasoning.summary" && typeof d.summary === "string" && d.summary` → `d.summary`
        Join collected strings with `""`; if non-empty, emit `{ type: "reasoning", delta }`.
        Items with `type === "reasoning.encrypted"` or any other type are **never** emitted.

2. **`anthropic` (`src/adapters/anthropic.ts`)**
   - On `content_block_start` when `blockType === "thinking"` and `slot.thinking` is non-empty: emit `{ type: "reasoning", delta: slot.thinking }`.
   - On `content_block_delta` when `slot.type === "thinking"` and `d.type === "thinking_delta"` and `typeof d.thinking === "string" && d.thinking`: emit `{ type: "reasoning", delta: d.thinking }`.
   - `signature_delta` and `redacted_thinking` blocks are **never** emitted.

3. **`responses` (`src/adapters/responses.ts`)**
   - Track which reasoning items already streamed deltas (e.g. a `Set<string>` keyed by `item_id` when non-empty string, else `String(output_index)` when integer `output_index` is present, plus a fallback boolean when neither is present).
   - On `response.reasoning_summary_text.delta` when `typeof chunk?.delta === "string" && chunk.delta`: mark item as having streamed deltas and emit `{ type: "reasoning", delta: chunk.delta }`.
   - On `response.reasoning_text.delta` when `typeof chunk?.delta === "string" && chunk.delta`: mark item as having streamed deltas and emit `{ type: "reasoning", delta: chunk.delta }`.
   - On `response.output_item.done` when `item.type === "reasoning"`: if NO delta was emitted for that item, inspect `item.summary` (if array): collect `p.text` for each item where `isObj(p) && p.type === "summary_text" && typeof p.text === "string" && p.text`, join with `"\n"`, and if non-empty emit `{ type: "reasoning", delta }`.
   - `encrypted_content` is **never** emitted.

4. **`gemini` (`src/adapters/gemini.ts`)**
   - When `part.thought === true`: keep pushing `{ ...part }` into `nativeBlocks` as before; additionally, if `typeof part.text === "string" && part.text`, emit `{ type: "reasoning", delta: part.text }`.
   - `thoughtSignature` is **never** emitted.

### 3.3 Config & Parsing (`src/ui.ts`, `src/index.ts`, `.env.example`)

- Export `parseShowReasoning(raw: string | undefined): boolean` from `src/ui.ts`:
  - `const v = raw?.trim().toLowerCase() ?? "";`
  - If `v === "" || v === "0" || v === "false" || v === "off" || v === "no"` → `false`.
  - If `v === "1" || v === "true" || v === "on" || v === "yes"` → `true`.
  - Otherwise throw `new Error(\`SHOW_REASONING must be on/off (or true/false/1/0) (got "${raw!.trim()}")\`)`.
- In `src/index.ts` (`parseSessionSettings`):
  - Parse `showReasoning = parseShowReasoning(env.SHOW_REASONING)`.
  - Pass `showReasoning` into the session state (live mutable boolean, initially from `SHOW_REASONING`, defaulting to `false`).
- Document `SHOW_REASONING` in `.env.example` (commented out, default `off`).

### 3.4 Slash Command (`/reasoning`) (`src/ui.ts`, `src/index.ts`)

- In `src/ui.ts` (`Input` union & `routeInput`):
  - Add `"reasoning"` to command names.
  - Grammar: `/^\/reasoning(?:\s+(\S+))?$/` — matches bare `/reasoning` or `/reasoning <single-token>` (no spaces inside the argument). Multi-word prose such as `/reasoning about this bug` is **not** a command and routes as prompt/steer text.
  - Multi-line paste starting with `/reasoning` routes as prompt/steer text (existing `routeBlock` rule).
- In `src/index.ts`:
  - `/reasoning` works both when idle and while a turn is running (same as `/thinking`).
  - Argument handling (case-insensitive):
    - `""` (bare `/reasoning`): toggle `showReasoning = !showReasoning`; print `reasoning: shown\n` or `reasoning: hidden\n`.
    - `"on"` or `"show"`: set `showReasoning = true`; print `reasoning: shown\n`.
    - `"off"` or `"hide"`: set `showReasoning = false`; flush any open reasoning stream cleanly; print `reasoning: hidden\n`.
    - Any other token: print `reasoning: unknown option "${clean(m.args)}" (use on|off|show|hide)\n`; leave `showReasoning` unchanged.

### 3.5 Streaming Reasoning Renderer (`src/ui.ts`, `src/index.ts`)

- Export `createReasoningStream(opts: { color: boolean })` from `src/ui.ts`:
  ```ts
  export type ReasoningStream = {
    push(delta: string): string;
    flush(): string;
    active(): boolean;
  };
  ```
- **Sanitization (security):**
  - Every incoming delta is sanitized before formatting: strip ANSI escape sequences (CSI `\x1b\[[0-?]*[ -/]*[@-~]`, OSC `\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)`, and other ESC sequences `\x1b[@-Z\\-_]`), normalize `\r\n` and lone `\r` to `\n`, and strip C0/C1 control characters (`\x00-\x08`, `\x0b`, `\x0c`, `\x0e-\x1f`, `\x7f-\x9f`), preserving `\n` and `\t`.
  - If sanitization reduces `delta` to `""`, `push` returns `""` and does NOT open a reasoning block.
- **Formatting:**
  - When opening (on the first non-empty sanitized chunk): emit header line `theme.dim(theme.italic("thinking:", color), color)` (or `theme.dim("thinking:", color)` — plain `"thinking:"` when `color === false` or `NO_COLOR` is set) followed by `"\n"`.
  - Buffer partial lines until `\n` (just like `createMarkdownStream`), emitting each completed line as `  ${theme.dim(line, color)}\n` (or `  \n` for blank lines, and plain `  ${line}\n` when `color === false` or `NO_COLOR` is set).
  - On `flush()`: if not active, return `""`. If a buffered partial line remains, emit `  ${theme.dim(buf, color)}\n`. Reset internal state (`active()` becomes `false`).
  - When `color === false` or `process.env.NO_COLOR` is non-empty: **zero ANSI escape bytes** may appear in output.
- **UI lifecycle (`src/index.ts`):**
  - `flushReasoning()`: if `reasoningStream?.active()`, write `reasoningStream.flush()` and clear `reasoningStream`.
  - Call `flushReasoning()` inside `print()` (alongside `flushText()`), `startText()`, `flushTools()`, `approve()`, `tool_start`, `tool_end`, `user` (steer/follow-up), `context`, `subagent_*`, `error`, and `end`.
  - In `onEvent` for `case "reasoning"`:
    - If `retryShown`: `term?.setActivity("Thinking"); retryShown = false;`.
    - If `!showReasoning || !e.delta`: break (emit nothing, open nothing).
    - `flushTools(); flushText();`
    - Lazily create `reasoningStream ??= createReasoningStream({ color })`; if `!reasoningStream.active()`, emit `lead()` first only when `push(e.delta)` actually produces output (so a control-char-only delta never prints a stray blank line!).
    - Write the formatted output via `out(...)` (or `term.write(...)` when `term && !crashed` — matching how `md` writes to `out`, wait: let's check whether `out` or `term.write` is used for `md`!).
    - Note on `term.write` vs `out`: in `src/index.ts`, `out` is already redirected to `term.write` or `process.stdout.write` — use the exact same output sink as `case "text"` so both TTY and line-mode tests capture it identically.

## 4. Files & Slices

1. `src/provider.ts`: add `{ type: "reasoning"; delta: string }` to `ProviderEvent`; emit deduplicated reasoning deltas in `chat-completions`.
2. `src/adapters/anthropic.ts`: emit reasoning deltas on `thinking` block start/delta; skip `signature_delta` and `redacted_thinking`.
3. `src/adapters/responses.ts`: emit reasoning deltas on `response.reasoning_summary_text.delta`, `response.reasoning_text.delta`, and `response.output_item.done` fallback; skip `encrypted_content`.
4. `src/adapters/gemini.ts`: emit reasoning deltas on `part.thought === true` with non-empty `part.text`; skip `thoughtSignature`.
5. `src/agent.ts`: add `{ type: "reasoning"; delta: string }` to `AgentEvent` and forward provider reasoning events.
6. `src/ui.ts`: add `parseShowReasoning`, `createReasoningStream`, and `/reasoning` routing in `routeInput`.
7. `src/index.ts`: parse `SHOW_REASONING`, wire `/reasoning` command, wire `case "reasoning"` and `flushReasoning()` in `onEvent`.
8. `.env.example`: document `SHOW_REASONING`.
9. `test/show-reasoning.test.ts`: coordinator public `L1`–`L4` tests (offline, fake SSE servers, temp `HOME`).

## 5. Test Plan

- **L1 (contract basics):**
  - All 4 protocols (`chat-completions`, `anthropic`, `responses`, `gemini`) emit `{ type: "reasoning", delta }` and keep `message.content` free of reasoning text while preserving replay fields.
  - `agent.ts` forwards `reasoning` events via `onEvent`.
  - `parseShowReasoning` accepts `on/off/true/false/1/0/yes/no/""/undefined`.
  - `routeInput` routes `/reasoning`, `/reasoning on`, `/reasoning off`, `/reasoning show`, `/reasoning hide`.
  - `createReasoningStream` formats `thinking:` header + 2-space indented lines and flushes cleanly.
- **L2 (format & framing):**
  - Multi-byte UTF-8 and split SSE chunks across `reasoning_content`, `thinking_delta`, `reasoning_summary_text.delta`, and Gemini thought parts.
  - Chat-completions priority deduplication: `reasoning_content` + `reasoning` in same chunk emits once; `reasoning` + `reasoning_details` emits once; `reasoning_details` alone emits `reasoning.text` and `reasoning.summary` but skips `reasoning.encrypted`.
  - Responses `output_item.done` summary fallback emits when no deltas arrived, and does NOT duplicate when deltas already arrived; multiple reasoning items tracked independently.
  - `createReasoningStream` line buffering across partial chunks, `\r\n` / `\r` normalization, `NO_COLOR` / `color: false` produces zero ANSI bytes.
- **L3 (errors & security):**
  - `parseShowReasoning` rejects invalid values (`"maybe"`, `"2"`) with exact error message.
  - `/reasoning invalid` prints usage error and does not flip state; `/reasoning about it` and multi-line paste route as prompt/steer text.
  - ANSI/OSC/control-character injection inside reasoning deltas is stripped by `createReasoningStream`; control-only deltas do not open a `thinking:` block.
  - Encrypted/redacted/signature blobs (`redacted_thinking`, `signature_delta`, `encrypted_content`, `reasoning.encrypted`, `thoughtSignature`) are never emitted as `reasoning` events.
- **L4 (real-world E2E edges):**
  - Default (`SHOW_REASONING` unset): reasoning is hidden in REPL output; answer text still renders normally.
  - `SHOW_REASONING=1`: reasoning renders in `thinking:` block before the answer text, cleanly separated from answer text and tool calls.
  - Live `/reasoning on` → shows reasoning on next turn; `/reasoning off` → hides reasoning on next turn; bare `/reasoning` toggles.
  - Reasoning followed by tool calls then reasoning then final answer renders cleanly with zero line collisions.
  - Mid-turn abort during reasoning flushes cleanly and leaves REPL responsive.
