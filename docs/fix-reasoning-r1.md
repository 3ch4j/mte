# Fixes after review round 1: reasoning PR (`/thinking`)

> Source: `docs/review-reasoning-r1.md` (review commit `ad7a87c`, round 1/3).
> Spec: `docs/plan-reasoning.md`, updated per the owner's decisions on 2026-11-23 (§7.4, §7.5, §9, §11).
> Fixer: implementer on `feat/reasoning-effort`. The coordinator writes black-box fixtures for every **important** item before the implementer fixes.
> Round 2 reviews only the diff of this fix (CLAUDE.md, Feature workflow, item 4).

## 0. Owner decisions (2026-11-23)

| Item | Old wording | Finalized wording |
|---|---|---|
| A1 (§7.5) | `reasoning.text` → `text` if present, otherwise `signature` | `text` if it is a **non-empty** string, otherwise `signature`. Follows the OpenRouter SDK. An empty string never becomes a key, for any type. |
| A2 (§7.5) | Drop the string once `reasoning_details` already exists (including `[]`) but sanitize removes everything | Only drop `reasoning` when the original array is **non-empty** and sanitize filters everything out. With an original `[]`, keep every string. `reasoning_content` is never dropped. |
| C1 (§7.4) | Placeholder when `format=deepseek`, level other than `none` | Keep that sentence and state explicitly that it **includes `default`/unset**. |

Consequence of A1: two blocks with different signatures but the same **non-empty** text are still merged, exactly as the SDK does. This is accepted behavior, not a bug.

---

## 1. Bug list and fix approach

### Group A: OpenRouter replay sanitize (`src/reasoning.ts`)

**A1. Dedupe on `text: ""` loses signed blocks** (important)
- Location: `src/reasoning.ts:88-90` (`canonicalKey`).
- Bug: `text: ""` (Claude hidden thinking) and `summary: ""` are still used as keys. As a result, blocks from later turns get merged into the first turn's block.
- Fix: use a helper `str(v)` that returns the string only when that string is non-empty:
  ```ts
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const id =
    d.type === "reasoning.summary" ? str(d.summary)
    : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : String(d.id))
    : d.type === "reasoning.text" ? (str(d.text) ?? str(d.signature))   // follows the SDK: text first
    : undefined;
  return id === undefined ? undefined : JSON.stringify([d.type, id]);    // also fixes A3 here
  ```
  Note: the code snippet in review r1 (D4) puts `signature` first. That snippet **has been replaced** by the order above.

**A2. An original `reasoning_details: []` still triggers string deletion** (important)
- Location: `src/reasoning.ts:117-122`.
- Bug: the code deletes `reasoning` and `reasoning_content` whenever `cleaned` is empty, even when the original array was already `[]`.
- Fix:
  ```ts
  // An unsigned string would replay as an unsigned thinking block (Claude 400) once
  // its signed details were all filtered out. A router-sent [] filtered nothing.
  if (m.reasoning_details.length && !cleaned.length) delete out.reasoning;
  ```
  There is no longer a `delete out.reasoning_content` line. The old comment at lines 117-118 gives a reason opposite to reality, so replace it with the comment above.

**A3. Prefixed string keys collide** (nit)
- Location: `src/reasoning.ts:89-90`.
- Fix: the key is `JSON.stringify([d.type, id])`. Already folded into the A1 fix.

### Group B: Stream merge

**B1. Encrypted with the same `id` but no `data` is pushed as a new detail; summary and encrypted do not fill `id`/`format`** (important)
- Location: `src/reasoning.ts:44-64` (`mergeReasoningDetails`).
- Fix: split "does the fragment continue the last block" from "which field to append", then use one shared table for every type:
  ```ts
  const BODY: Record<string, string> = { "reasoning.text": "text", "reasoning.summary": "summary", "reasoning.encrypted": "data" };
  function continues(last: Detail | undefined, frag: Detail): last is Detail {
    if (!last || last.type !== frag.type) return false;
    if (frag.type === "reasoning.text") return absent(last.signature);
    if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id;
    return frag.type === "reasoning.summary";
  }
  // loop
  const key = BODY[String(frag.type)];
  if (!key || !continues(last, frag)) { acc.push(frag); continue; }
  if (typeof frag[key] === "string") last[key] = (typeof last[key] === "string" ? last[key] : "") + frag[key];
  for (const k of ["signature", "format", "id"]) fill(last, frag, k);
  ```
  This version replaces all three copy-pasted branches (D4).

**B2. `extra_content` overwritten by a later fragment** (important)
- Location: `src/provider.ts:179-180`.
- Fix: export `isObj` from `reasoning.ts`, then write:
  ```ts
  if (isObj(t.extra_content)) call.extra_content ??= t.extra_content; // first value wins (Gemini 3+ thought signature)
  ```
  `isObj` must reject arrays.

### Group C: DeepSeek placeholder

**C1. Level `default`/unset does not insert `reasoning_content: " "`** (important)
- Location: `src/provider.ts:87`.
- Fix: the new condition is `format === "deepseek" && hasTools && level !== "none"`, written inside `outboundMessages` (see D1). Update the README: the placeholder is inserted at every level except `none`.

### Group D: Code cleanup (no behavior change, beyond the bugs above)

| # | Location | Work |
|---|---|---|
| D1 | `src/provider.ts:85-90` | Remove the `as unknown as AssistantMessage[]` cast and remove `thinkingOn`. Add `outboundMessages(messages, format, level, hasTools)` to `reasoning.ts`; the provider calls this function in one line. |
| D2 | `src/provider.ts:125-126, 169-172, 199, 208` | Remove `sawDetails`. Declare `let details: Detail[] \| undefined`, merge into `(details ??= [])` and emit `...(details && { reasoning_details: renumberDetails(details) })`. |
| D3 | `src/index.ts:51-60, 69, 511-528` | Export `EFFORTS` and `isEffort` from `reasoning.ts`. In `loadConfig`, let the type guard narrow and drop `as Format`. The `/thinking` handler merges three status `print` calls into one. Keep every word of the error messages unchanged. |
| D4 | `src/reasoning.ts:38-64, 87-92` | Merge uses the table as in B1 and `canonicalKey` as in A1. |

The full code for D1-D3 is in `docs/review-reasoning-r1.md`, group D.

### Group E: Tests (coordinator)

The coordinator writes the black-box suite `test/reasoning.coordinator.test.ts` from the plan, split into levels L1-L4. The suite must have:
- Fixtures for A1, A2, B1, B2, C1. The table in §2 states which fixture is for which bug.
- Tests for the `/thinking` handler, including: the printed strings; the value `hgih` is rejected and the old level is kept; `clean()` for rejected values; the command runs while busy.
- A fake router that returns 400 when the echo is missing or the signature changed. The agent runs a real tool loop (DeepSeek's full 4 requests) and every turn must be echoed.
- Two old tests need replacing: the `content:null` test at `test/reasoning.test.ts:409` (this test does not call `agent.ts`) and the abort test at `:486` (abort at 1ms so it lands during fetch, before reasoning). The new abort test must abort after at least one reasoning chunk has been received.

### Group F: Docs and comments

- `src/ui.ts:28-30`: add `/thinking` to the comment.
- `docs/architecture.md:474`: change "Two commands" to "Three commands".
- `docs/architecture.md:61`: move the pruning invariant to §6 Context.
- `docs/architecture.md:63` and `CLAUDE.md:17`: record the reasoning exception in the "common subset every router understands" rule (G2).
- `src/reasoning.ts:117-118`: new comment as in A2.

### Group G: CLAUDE.md conventions (owner decision, not code)

- **G1 (done 2026-11-23):** the owner chose to rebase reasoning separately onto `main`, without waiting for the web branch. The branch now has only 4 reasoning commits (`9ab2db7`, `d297547`, `dcacd40`, `0c8f6a4`). The web branch (`e8f92c9`, `f8fbfad`) goes as its own PR from `main`; `b02ad5a` (static system prompt) waits for the owner to decide versus PR #11.
- **G2:** update the rule in CLAUDE.md and architecture §1 (together with F).
- **G3 (done 2026-11-23):** the owner accepted 2b as a sequencing exception; it has been recorded under the Step 2b heading in `docs/roadmap.md`. The PR merges only after the §10 hand-test; do not do Step 3 while Step 2 is not fully ticked.
- **G4:** sign-off is recorded on the status line of `plan-reasoning.md` (already recorded in this commit).

---

## 2. Definition of done: when a bug counts as closed

Each **important** bug is closed only when all three conditions hold:
1. The corresponding fixture in the table below **fails on `d297547`** (the rebase of `ad7a87c`) and **passes after the fix**.
2. The corresponding mutant (reintroducing the bug) is caught by that same fixture.
3. All old tests still pass without having to change any expected value. If an expected value must be changed, the coordinator and the implementer must agree and record the reason in the PR.

| Bug | Fixture (input → required result) | Mutant that must be caught |
|---|---|---|
| A1 | OpenRouter: turn 1 `[{type:text, text:"", signature:"S1"}]`, turn 2 `[{type:text, text:"", signature:"S2"}]` → after sanitize **each turn keeps exactly its own block**. Plus: two turns with the same `text:"abc"` and different signatures → only the first turn remains (pins the SDK behavior). Plus: `summary:""` → dropped. | Key uses `text` even when it is `""`; `signature` placed before `text`. |
| A2 | `{reasoning:"r", reasoning_content:"rc", reasoning_details:[]}` → keeps both strings and `[]`. `{reasoning:"r", reasoning_content:"rc", reasoning_details:[unsigned claude text]}` → drops `reasoning`, **keeps** `reasoning_content`, result is `[]`. | Delete the string when the original is `[]`; delete `reasoning_content`; do not delete `reasoning` after everything was filtered out. |
| A3 | Turn 1 `[{text:"sig:X", signature:"Q"}]`, turn 2 `[{signature:"X"}]` (Anthropic) → both remain. | Key shaped `prefix:value`. |
| B1 | Stream `[{encrypted, id:"e1", data:"AAA"}]` then `[{encrypted, id:"e1", format:"anthropic-claude-v1"}]` → **1** detail `{data:"AAA", format:"anthropic-claude-v1", index:0}`. Summary: a later chunk carries `id` → it is filled in. | Push when the fragment has no `data`; do not `fill` `id`/`format` for summary or encrypted. |
| B2 | One tool call spanning two chunks: first chunk `extra_content:{google:{thought_signature:"ts"}}`, later chunk `extra_content:{}` → `done.message` and the next request carry `ts`. A chunk `extra_content:[]` → must not be assigned. | Overwrite (`=`); accept arrays. |
| C1 | `format=deepseek`, level `default` and level unset, with `tools`, history has a `tool_calls` message missing `reasoning_content` → the outgoing body has `reasoning_content:" "`. Level `none` → not inserted. No `tools` → not inserted. | `thinkingOn` excludes `default`; inserts when `none`; inserts when there are no tools. |

**The PR counts as free of round-1 bugs when all of the following hold:**
- [ ] Every fixture in the table above is in the coordinator suite and passes.
- [ ] Mutation score of 100% on the mutants in the table above and the mutants in plan §9. Any surviving mutant means adding a test and rerunning.
- [ ] `bun test` passes 3 times in a row, `bun run typecheck` is clean, CI is green on the head commit.
- [ ] Group D is done: no `as unknown as`, `sawDetails`, `thinkingOn` remain, and no second effort allowlist remains in `index.ts`.
- [ ] Group F is done. (The owner has already decided G1 and G3.)
- [ ] Hand-test §10 with real routers, at least: OpenRouter + Claude, one tool round with hidden thinking (A1); DeepSeek direct, the sequence `/thinking none` → tool → `/thinking default` → tool (C1); DeepSeek through OpenRouter + tool round (A2). No request may return 400.
- [ ] Review round 2, on the new diff only, with no important findings left. If bugs remain after round 3, stop and report to the owner (no round 4).
- [ ] There is a pass-evidence artifact per CLAUDE.md, then the owner approves on the head commit.

## 3. Order of work

1. The coordinator writes the §2 fixtures into the black-box suite and confirms they **fail** on `d297547`.
2. The implementer fixes A1, A3, B1 and D4 in `reasoning.ts` (merge using the table and `canonicalKey`), then fixes A2.
3. The implementer fixes B2, C1, D1 and D2 in `provider.ts`, D3 in `index.ts`.
4. The implementer fixes F (docs and comments).
5. Run the hand-test, then review round 2.
