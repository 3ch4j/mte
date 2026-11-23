# Review round 1: reasoning PR (`/thinking`)

> Scope: commit `ad7a87c` (`feat(reasoning): /thinking levels + reasoning round-trip in history`; after the rebase onto `main` it is `d297547`), against `feat/append-tool-web-access`; the spec compared against is `docs/plan-reasoning.md` (commit `53266c3`).
> Files reviewed: `src/reasoning.ts`, `src/provider.ts`, `src/index.ts`, `src/ui.ts`, `test/reasoning.test.ts`, docs (`.env.example`, `README.md`, `docs/architecture.md`, `docs/roadmap.md`, `docs/plan-reasoning.md`).
> State at review time: `bun test test/reasoning.test.ts` 49 pass, `bun run typecheck` clean.
> This is round 1/3 (CLAUDE.md, Feature workflow, item 3). Round 2 reviews only the new diff after this round and does not re-report the items here.

## Summary

| # | Group | Severity | Location | One line |
|---|---|---|---|---|
| A1 | OpenRouter replay sanitize | important | `src/reasoning.ts:90` | Deduping `reasoning.text` by `text` drops different signed blocks that share text (especially `text: ""`) |
| A2 | OpenRouter replay sanitize | important | `src/reasoning.ts:119-122` | A `reasoning_details: []` sent by the router still drags along the deletion of `reasoning`/`reasoning_content` |
| A3 | OpenRouter replay sanitize | nit | `src/reasoning.ts:89-90` | Prefixed string keys collide (`text:sig:X` = text `"sig:X"`) |
| B1 | Stream merge | important | `src/reasoning.ts:57-61`, `52-56` | An encrypted fragment with the same `id` but no `data` is pushed as a second detail; summary/encrypted do not fill `id`/`format` |
| B2 | Stream merge | important | `src/provider.ts:180` | `extra_content` is overwritten by a later fragment (even `{}`/an array), contrary to the comment and §7.2 |
| C1 | DeepSeek placeholder | important | `src/provider.ts:87` | The `default` level does not insert the placeholder, but the spec says "any level other than `none`" |
| D1-D4 | Code cleanup | nit | `provider.ts`, `index.ts`, `reasoning.ts` | Wrong cast, duplicated level logic, 3 identical print branches, copy-paste merge |
| E1 | Tests | nit | `test/reasoning.test.ts` | Missing tests for the `/thinking` handler in `index.ts`, the fake router never returns 400, and one test only checks itself |
| F1 | Outdated docs/comments | nit | `ui.ts:28`, `architecture.md:61,63,474`, `reasoning.ts:117` | Comments/docs not updated or saying the opposite |
| G1-G4 | CLAUDE.md conventions | nit | branch, `provider.ts:97`, `roadmap.md`, `plan-reasoning.md:3` | Branch not cut from `main`; the "shared subset" rule; roadmap order; sign-off |

Items A2, C1 (and the key order in A1) are places where the code does **one reading of the spec correctly** but there are real failing cases: the owner needs to settle the wording in the plan before fixing (CLAUDE.md: no patching while the spec has not agreed).

---

## Group A: OpenRouter replay sanitize (`sanitizeReasoningForReplay` / `canonicalKey`)

### A1. Deduping by `text` drops thinking blocks that are signed but are different blocks — important

- **Location**: `src/reasoning.ts:90`
  ```ts
  if (d.type === "reasoning.text") return typeof d.text === "string" ? `text:${d.text}` : typeof d.signature === "string" ? `text:sig:${d.signature}` : undefined;
  ```
- **Bug**: the key prioritizes `text`, even when `text` is `""`. Two different blocks (different signatures) with the same text get the same key, so the later block is dropped from replay. Claude in hidden thinking mode returns `text: ""` + `signature` for every turn, so every turn after the first loses its block. `reasoning.summary` with `summary: ""` (line 88) gets merged the same way.
- **Scenario** (tried out): history has `[{text:"",signature:"S1"}]` then `[{text:"",signature:"S2"}]`, sanitize yields `[[S1], []]`. The in-flight tool turn is missing its signed thinking block, and Anthropic through OpenRouter returns 400 on the next request.
- **Fix direction**: take `signature` as the key first when present (each block has its own signature, and a genuine repeat has the same signature), then `text` **non-empty**. An empty string must never be a key. Plan §7.5 currently says "`text` if present, otherwise `signature`", so the owner needs to agree to change that sentence (or at least define "present" as non-empty). Add a fixture: two turns with the same `text: ""` and different signatures, after sanitize both must remain.

### A2. `reasoning_details: []` from the router still deletes the reasoning string — important (the spec contradicts itself)

- **Location**: `src/reasoning.ts:119-122`
  ```ts
  if (!cleaned.length) {
    delete out.reasoning;
    delete out.reasoning_content;
  }
  ```
- **Bug**: this rule deletes the string even when the array **was already empty from the stream**, i.e. no detail was filtered out, so nothing is "shadowing" the string. Plan §7.2 says DeepSeek V4 thinking returns `[]` and it needs echoing back. If the turn goes through OpenRouter (`REASONING_FORMAT=openrouter`), that turn loses `reasoning`, while DeepSeek thinking + `tools` needs the previous turn's reasoning. Also §7.5 ends with "DeepSeek `reasoning_content` follows policy §7.4, this rule does not apply", but the code still deletes `reasoning_content`.
- **Scenario** (tried out): `{reasoning_content:"rc", reasoning_details:[]}` after sanitize is only `{reasoning_details:[]}`.
- **Fix direction**: only delete the string when the original array was **non-empty** and sanitize filtered everything out: `if (m.reasoning_details.length && !cleaned.length)`. Keep `reasoning_content` per the last sentence of §7.5. Since §7.5 says "(including `[]`)", the owner must settle which sentence wins; hand-test DeepSeek through OpenRouter + a tool round to decide.
- **Related comment** (`reasoning.ts:117-118`): "or the route sees the reasoning twice" says the opposite. Once the details are gone nothing is sent twice; the real reason is that an unsigned string becomes an unsigned thinking block, and Claude returns 400. Fix the comment at the same time.

### A3. Prefixed string keys collide — nit

- **Location**: `src/reasoning.ts:89-90`: `` `text:${text}` `` and `` `text:sig:${signature}` `` share one key space.
- **Scenario** (tried out): one detail with text `"sig:X"` and another detail with only signature `"X"` produce the same key, so the latter is deduped away.
- **Fix direction**: `JSON.stringify([d.type, value])` as the key. Merge with A1 into one short function (see D4).

---

## Group B: Stream merge (`mergeReasoningDetails`, `extra_content`)

### B1. Encrypted with the same `id` but no `data` is pushed as a new detail; summary/encrypted do not fill `id`/`format` — important

- **Location**: `src/reasoning.ts:59-61`
  ```ts
  const sameBlob = last?.type === "reasoning.encrypted" && !absent(frag.id) && last.id === frag.id;
  if (sameBlob && typeof frag.data === "string") last.data = ... + frag.data;
  else acc.push(frag);
  ```
  and `src/reasoning.ts:52-56` (summary only `fill`s `format`, never `id`).
- **Bug**: the "same blob" condition is mixed with "has `data`". A fragment with the same `id` carrying only `format`/`index` falls into the `else` and is pushed as a second detail with no `data`. Plan §7.3 requires "id/format: keep the first value; if missing, fill from a later chunk" for every type, but encrypted fills nothing and summary does not fill `id`.
- **Scenario** (tried out): `[{encrypted,id:e1,data:AAA}]` then `[{encrypted,id:e1,format:"anthropic-claude-v1"}]` produces 2 details (`index` 0 and 1). That does not match the non-streaming message (exactly 1 blob with `format`). With format `openai`/`deepseek` this array is echoed raw, without dedupe.
- **Fix direction**: separate "does this fragment continue the last block" (`continues(last, frag)`) from "which field continues". When it continues, append the body field (`text`/`summary`/`data`) if it is a string, then `fill` `signature`/`format`/`id` for every type. The table-driven version in D4 fixes this bug too. Add a fixture "encrypted with the same id, the later fragment carries only format".

### B2. `extra_content` is overwritten by a later fragment — important

- **Location**: `src/provider.ts:179-180`
  ```ts
  // Kept verbatim (Gemini 3+ thought signature): an existing value is never cleared by a later fragment.
  if (typeof t.extra_content === "object" && t.extra_content !== null) call.extra_content = t.extra_content;
  ```
- **Bug**: the comment says an existing value is never cleared, but the code overwrites it every time it sees an object. A later fragment with `extra_content: {}` (or one carrying only a different field) replaces `{ google: { thought_signature } }`. Arrays slip through too because `typeof [] === "object"`. Plan §7.2: "keep it as is… do not clear an existing value".
- **Scenario**: the router splits one tool call into several chunks and attaches `extra_content` to the first chunk, while a later chunk sends `extra_content: {}`. The next request loses the thought signature, and Gemini 3+ returns 400.
- **Fix direction**: `call.extra_content ??= t.extra_content`, and exclude arrays (`!Array.isArray(...)`, or export `isObj` from `reasoning.ts` and use it). Add a fixture with two chunks for the same call.

---

## Group C: Condition for inserting the DeepSeek placeholder

### C1. The `default` (unset) level does not insert `reasoning_content: " "` — important (needs spec sign-off)

- **Location**: `src/provider.ts:87`
  ```ts
  const thinkingOn = format === "deepseek" && !!level && level !== "none" && level !== "default";
  ```
- **Bug**: plan §7.4 states the condition as "`format=deepseek`, level other than `none`", and L3 only requires "`/thinking none` → no insertion". The code excludes `default` as well. But `default` means "send no field, the model decides", and `deepseek-reasoner` always thinks.
- **Scenario**: `REASONING_FORMAT=deepseek`, `MODEL=deepseek-reasoner`, `/thinking none`, run a few tool turns (those turns have no `reasoning_content`), then `/thinking default`. The model still thinks, the assistant messages with `tool_calls` lack `reasoning_content`, no placeholder is inserted, and DeepSeek returns 400. The zero-reasoning case with an unset level fails the same way.
- **Fix direction**: insert when `format === "deepseek" && hasTools && level !== "none"` (exactly the spec wording). If the owner wants to keep the current reading, then §7.4 and the README must be changed to say clearly "default = no insertion". Hand-test `deepseek-chat` + `default` to be sure `" "` does not cause an error when thinking is off.

---

## Group D: Code cleanup (behavior unchanged unless stated)

The version below was applied to a copy of `src/`: `bun run typecheck` clean, `bun test test/reasoning.test.ts test/provider.test.ts test/agent.test.ts` 157 pass. That version also contains the fixes for B1, B2, A1/A3 (key) and C1 (marked in each item). A2 is not applied yet because we are still waiting for the owner to settle the spec.

### D1. `provider.ts:85-90`: wrong cast + duplicated level logic

- `messages as unknown as AssistantMessage[]` (line 88) is the wrong type: the array also contains `system`/`user`/`tool` messages. Two generic functions already accept `Message[]` without a cast.
- `thinkingOn` (line 87) repeats `bodyFor`'s "effective level" logic, and is named like a general flag while it is DeepSeek-only.
- Direction: move all the history preparation into one pure function in `reasoning.ts`, leaving the provider with a single line:
  ```ts
  // reasoning.ts
  export function outboundMessages<M extends { role: string; tool_calls?: object[]; reasoning?: string; reasoning_content?: string; reasoning_details?: object[] }>(
    messages: M[], format: Format, level: Effort | undefined, hasTools: boolean,
  ): M[] {
    let out = format === "openrouter" ? sanitizeReasoningForReplay(messages) : messages;
    if (format === "deepseek" && hasTools && level !== "none") out = withDeepSeekPlaceholders(out); // C1: pending sign-off
    return out;
  }
  // provider.ts
  messages: outboundMessages(messages, format, level, tools.length > 0),
  ```
  (If keeping C1's current reading, add `&& !!level && level !== "default"` to the condition.)

### D2. `provider.ts:125-126, 169-172, 199, 208`: the redundant `sawDetails` flag

- `let details` is never reassigned; `sawDetails` only distinguishes "array not seen yet" from "empty array". `undefined` already says that:
  ```ts
  let details: Detail[] | undefined; // set once the stream SENDS the array, so [] is echoed
  if (Array.isArray(delta.reasoning_details)) mergeReasoningDetails((details ??= []), delta.reasoning_details);
  ...(details && { reasoning_details: renumberDetails(details) }),
  ```
  Removes line 199 `if (sawDetails) renumberDetails(details);`.

### D3. `index.ts:51-60, 69, 511-528`: the effort allowlist written twice, the `as Format` cast, three identical print branches

- Add to `reasoning.ts`: `export const EFFORTS: readonly Effort[] = ["default", ...LEVELS]` and `isEffort`. Then:
  ```ts
  const reasoningFormat = env.REASONING_FORMAT?.trim().toLowerCase() || "openai";
  if (!isFormat(reasoningFormat)) throw new Error(`REASONING_FORMAT must be one of ${FORMATS.join(", ")} (got "${reasoningFormat}")`);
  const reasoningEffort = env.REASONING_EFFORT?.trim().toLowerCase() || "default";
  if (!isEffort(reasoningEffort)) throw new Error(`REASONING_EFFORT must be one of ${EFFORTS.join(", ")} (got "${reasoningEffort}")`);
  // return { ..., reasoningFormat, reasoningEffort }  — the type guard has narrowed it, so `as Format` can go
  ```
  Error messages keep exactly the same wording as now.
- `/thinking` handler: `m.args` is already exactly one token `\S+` (`routeInput`), so `.trim()` is redundant. Three branches print the same status string:
  ```ts
  case "thinking": { // session-only, like /model: the file is never rewritten and a bad argument keeps the old level
    const level = m.args.toLowerCase();
    if (isEffort(level)) cfg.reasoningEffort = level;
    else if (level) {
      print(`thinking: unknown level "${clean(m.args)}" (use ${EFFORTS.join("|")})\n`);
      break;
    }
    print(`thinking: ${cfg.reasoningFormat} · ${cfg.reasoningEffort === "default" ? "default (no field sent)" : cfg.reasoningEffort}\n`);
    break;
  }
  ```
  (Writing `if (level && !isEffort(level)) …; if (level) cfg.reasoningEffort = level` will not typecheck, because TS does not narrow across `break`.)

### D4. `reasoning.ts:38-64, 87-92`: three copy-pasted merge branches, string-shaped dedupe keys

- The three branches repeat the same pattern `(typeof last.x === "string" ? last.x : "") + frag.x` and each branch `fill`s a different set of fields, which is what produced B1. Table-driven direction (also fixes B1):
  ```ts
  const BODY: Record<string, string> = { "reasoning.text": "text", "reasoning.summary": "summary", "reasoning.encrypted": "data" };
  function continues(last: Detail | undefined, frag: Detail): last is Detail {
    if (!last || last.type !== frag.type) return false;
    if (frag.type === "reasoning.text") return absent(last.signature); // open until a signature closes it
    if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id; // same blob only
    return frag.type === "reasoning.summary";
  }
  // inside the loop:
  const key = BODY[String(frag.type)];
  if (!key || !continues(last, frag)) { acc.push(frag); continue; } // new block, or unknown type untouched
  if (typeof frag[key] === "string") last[key] = (typeof last[key] === "string" ? last[key] : "") + frag[key];
  for (const k of ["signature", "format", "id"]) fill(last, frag, k);
  ```
- `canonicalKey` (fixes A1 + A3):
  ```ts
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const id =
    d.type === "reasoning.summary" ? str(d.summary)
    : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : String(d.id))
    : d.type === "reasoning.text" ? (str(d.signature) ?? str(d.text))
    : undefined;
  return id === undefined ? undefined : JSON.stringify([d.type, id]);
  ```

---

## Group E: Tests

### E1. Missing tests per test plan §9 — nit

- The `/thinking` handler at `src/index.ts:511-528` has no test at all: the printed string, keeping the old level on `hgih`, `clean()` for a rejected value, working while busy, multi-line blocks not being commands. `test/reasoning.test.ts:136-141` only tests `routeInput`, and only with `running=false`.
- §9 requires "the fake router must enforce the real rules" (return 400 when the echo is missing or a signature is altered). The current e2e tests only read `captured.body`; no agent tool loop checks that the reasoning of **every** turn is echoed, or that DeepSeek gets all 4 requests.
- `test/reasoning.test.ts:409-413` ("survives the agent's content:null branch shape") does not call `agent.ts`; it just spreads an object and then checks that same object, so it cannot catch any mutant.
- `test/reasoning.test.ts:486-502` aborts after 1ms, so it usually aborts before the connection completes. That test checks abort at fetch time, not "abort in the middle of reasoning".
- The file header says this is the implementer's test, while the coordinator's black-box suite does not exist yet (CLAUDE.md, "Independent tests" item). That suite is needed before doing evidence. New fixtures from A1, A2, B1, B2, C1 should go into that suite.

---

## Group F: Docs / comments not updated

### F1. — nit

- `src/ui.ts:28-30`: the comment still lists `"/exit", "/model" or "/model <one token>"`, with no `/thinking`.
- `docs/architecture.md:474`: "These two commands run even while a turn is in progress" is now three commands. The `/thinking` bullet on line 476 does say so, but the sentence on 474 is wrong.
- `docs/architecture.md:61`: plan §7.4 says "Write this invariant into architecture **§6**", but the invariant sits in §1. §6 (`Context`, lines 219-233) is where the person doing pruning will read, and the invariant is not there.
- `docs/architecture.md:63`: the sentence "**Only the shared subset** that every router understands" sits directly under the reasoning bullets, so it contradicts them (see G2).
- `src/reasoning.ts:117-118`: the comment states the opposite reason (see A2).

---

## Group G: CLAUDE.md conventions

### G1. Branch not cut from `main` — nit

- Rule (`CLAUDE.md:33`): "**Branch**: every new feature starts on its own branch off `main`."
- `feat/reasoning-effort` sits on 6 unmerged (and unpushed) commits of `feat/append-tool-web-access`/system prompt (`e8f92c9..53266c3`). `git diff origin/main...HEAD` yields 29 files, including `src/tools/web.ts` and `test/web.test.ts`. A PR opened against `main` will drag in the web diff too, so review and evidence get mixed.
- Direction: merge the web PR first and then rebase `feat/reasoning-effort` onto `main`; or open this PR with `feat/append-tool-web-access` as base and say so clearly in the PR.

### G2. The "only the shared subset every router understands" rule — nit

- Rule (`CLAUDE.md:17`): "Provider speaks only `/v1/chat/completions` with `stream: true`, and only the subset every router understands: …"
- `src/provider.ts:97` (`...bodyFor(format, level)`) adds `reasoning_effort`/`thinking`/`reasoning`. `src/provider.ts:206-208` echoes vendor fields into every assistant message, **for every format, even when `REASONING_*` is unset**. A router that streams `reasoning`/`reasoning_content` but rejects that field on input will start returning 400 from the second turn, while the user has enabled nothing.
- The plan has settled on "Layer 2 is independent of `/thinking`", so this deviation is intentional. But CLAUDE.md and `architecture.md:63` have not been changed. Direction: update the rule in CLAUDE.md and architecture §1 (record the reasoning exception and the reason). Or, if the owner wants, only echo the fields the selected format needs.

### G3. Roadmap order — nit

- Rule (`CLAUDE.md:7`): "Build in roadmap order: each step must run and be hand-testable before the next."
- `docs/roadmap.md` adds "Step 2b" and ticks all three boxes, while Step 2 still has two unticked boxes (`buildSystem()` dynamic part, loading `AGENTS.md`). Hand-test §10 is also missing ("Evidence: none yet"). Direction: the owner confirms that inserting 2b is acceptable; only tick a box after the hand-test is done.

### G4. The plan's sign-off is not recorded — nit (needs confirmation)

- Rule (`CLAUDE.md:24`): "No implementation starts until a written plan/spec is agreed… The owner signs off on it; only then does the implementer start coding."
- `docs/plan-reasoning.md:3` at `53266c3` says "waiting for the final sign-off before implementing. No code changed yet." The implementation commit `ad7a87c` changed that line to "implemented" on its own without recording the sign-off anywhere. If the owner approved in chat, record the date/approval commit on the status line.

---

## Suggested fix order

1. Owner settles the spec wording for A1 (key order), A2 (original `[]`), C1 (`default`), then the coordinator adds fixtures to the black-box suite.
2. Fix group B + A3 + D4 at the same time in `reasoning.ts`: one table-driven merge function and one `canonicalKey`.
3. D1/D2 (`provider.ts`) and D3 (`index.ts`, `EFFORTS`/`isEffort`): cleanup only, the existing tests must still pass unchanged.
4. F1 docs, then G1 (rebase/PR base) before doing evidence.
