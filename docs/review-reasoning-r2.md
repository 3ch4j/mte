# Review round 2: reasoning PR (`/thinking`)

> Scope: only the new diff after round 1, `dcacd40..63f79ec` (`0c8f6a4` plan, `6a9c064` roadmap, `63f79ec` fix). Code: `src/reasoning.ts`, `src/provider.ts`, `src/index.ts`, `src/ui.ts`, `test/reasoning.test.ts`; docs: `CLAUDE.md`, `README.md`, `docs/architecture.md`, `docs/plan-reasoning.md`, `docs/roadmap.md`, `docs/fix-reasoning-r1.md`, `docs/results-reasoning-r1.md`.
> Spec compared against: `docs/plan-reasoning.md` after `0c8f6a4` and the Owner decisions table in `docs/fix-reasoning-r1.md` §0.
> State at review time: `bun test` 621 pass / 1 skip / 0 fail (622 tests, 9 files), `bun test test/reasoning.test.ts` 61 pass, `bun run typecheck` clean.
> This is round 2/3 (CLAUDE.md, Feature workflow, items 3-5). No item from round 1 is re-reported. Specifically, the following are **not** in this list: A1's text-first key order (the owner has settled on following the SDK), the missing coordinator black-box suite and `/thinking` handler test (E1), the `/exit`/`/model` sentence at `architecture.md:463` (F1).

## Summary

| # | Group | Severity | Location | One line |
|---|---|---|---|---|
| H1 | Empty string as identity | important | `src/reasoning.ts:42`, `:88` | `id: ""` on `reasoning.encrypted` still counts as identity: merge joins two different blobs, sanitize drops the later turn's blob |
| H2 | `extra_content` first-wins | important | `src/provider.ts:171` | The first fragment carrying `extra_content: {}` blocks the thought signature arriving in a later fragment |
| H3 | Merge ignores `id` | pre_existing | `src/reasoning.ts:41`, `:43` | Unsigned text / summary continue each other even when `id` differs; `fill("id")` was added this round so the merged block carries the first block's `id` |
| H4 | Docs/UI now wrong after C1 | nit | `src/index.ts:498`, `.env.example:11`, `README.md:32,43`, `architecture.md:465` | "default = no field sent", but with `deepseek` + tools the body still changes (placeholder) |
| H5 | Leftover stale comments | nit | `test/reasoning.test.ts:448`, `src/ui.ts:28` | The test still states the opposite reason ("reasoning twice") that r1 already fixed in the code; the `routeInput` comment attaches the `org/m:tag` example to `/thinking` |

Only H1 and H2 block the merge. Both were introduced or exposed by this round's diff: H1 violates the sentence the owner just settled ("an empty string is never a key, **for every type**"), H2 is a consequence of changing `=` to `??=` in B2.

---

## H1. `id: ""` still counts as the identity of `reasoning.encrypted` — important

- **Location**:
  - `src/reasoning.ts:42` (`continues`):
    ```ts
    if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id; // same blob only
    ```
  - `src/reasoning.ts:88` (`canonicalKey`):
    ```ts
    : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : String(d.id))
    ```
- **Bug**: `absent()` only treats `null`/`undefined` as missing, so `id: ""` counts as a real id. Plan §7.5 (after `0c8f6a4`) and fix doc §0 state explicitly "an empty string is never a key, for every type", but `canonicalKey` only applies `str()` to `summary`, `data`, `text`, `signature`, not to the `id` branch. In the merge step, two different blobs with the same `id: ""` are treated as one blob and their `data` is joined. Also `String(d.id)` merges `0` and `"0"` into one (an accompanying nit).
- **Scenario** (tried out on `63f79ec`):
  - Merge: `[{encrypted, id:"", data:"A"}]` then `[{encrypted, id:"", data:"B"}]` yields **one** detail `data:"AB"`. That blob cannot be decrypted, so the next request returns 400 or the model loses its reasoning.
  - Sanitize: turn 1 `[{encrypted, id:"", data:"A"}]`, turn 2 `[{encrypted, id:"", data:"B"}]` yields `[[A], []]`. Turn 2 loses the blob Gemini/OpenAI needs for multi-turn.
  - `id: 0` in turn 1 and `id: "0"` in turn 2: turn 2 gets deduped away.
- **Same bug elsewhere** (same root: `absent()` does not treat `""` as missing):
  - `src/reasoning.ts:41`: a text fragment carrying `signature: ""` makes `absent(last.signature)` false. The block is treated as closed, so text arriving later is split into a new detail, and `keepForReplay` drops both because there is no valid signature.
  - `src/reasoning.ts:33-34` (`fill`): `id: ""`/`signature: ""` on the first fragment blocks the real value on a later fragment.
- **Fix direction**: set a single definition of "has a value" for the identity fields, then use it in both merge and dedupe. Do not patch each site separately.
- **Correct fix** (`src/reasoning.ts`):
  ```ts
  // A missing field is absent, null, or "": none of them is an identity or a signature, and none may block a later real value.
  const absent = (v: unknown) => v == null || v === "";
  ```
  This fixes `continues` (lines 41, 42) and `fill` as well without changing any function signature. For `canonicalKey`, drop `String()` to keep the id's type:
  ```ts
  : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : d.id)
  ...
  const id: unknown = ...;
  return id === undefined ? undefined : JSON.stringify([d.type, id]); // 0 and "0" stay distinct
  ```
  To re-check: `keepForReplay` (line 78) uses `absent(d.format)`. With the new definition, `format: ""` is treated like Claude, i.e. text without a signature is dropped. That reading matches the intent "a nullish format defaults to `anthropic-claude-v1`", but it needs one line in plan §7.5 ("`""` counts as missing") so the coordinator has grounds to write the test.
- **Fixtures to add** (coordinator suite):
  1. Merge `id:""` + `data:"A"`, then `id:""` + `data:"B"` → 2 details, `data` intact.
  2. Sanitize two encrypted turns with `id:""` and different `data` → each turn keeps its own blob (the key falls back to `data`).
  3. Sanitize `id:0` and `id:"0"` → both remain.
  4. Merge text `{text:"a", signature:""}` then `{text:"b"}` then `{signature:"S"}` → 1 detail `text:"ab", signature:"S"`.
- **Mutants that must be caught**: `absent` only checks `== null`; `canonicalKey` uses `String(d.id)`.

---

## H2. `extra_content` first-wins keeps an empty `{}` and loses the thought signature — important

- **Location**: `src/provider.ts:171`
  ```ts
  if (isObj(t.extra_content)) call.extra_content ??= t.extra_content; // first value wins (Gemini 3+ thought signature)
  ```
- **Bug**: B2 (round 1) changed `=` to `??=` so a `{}` arriving later cannot clear a real value. But in the other direction, a `{}` (or an object carrying only a different field) arriving **first** now takes the slot forever, so a thought signature arriving in a later fragment is dropped. Plan §7.3 requires "keep the first value; if missing, fill from a later chunk", and `fill()` in `reasoning.ts` does exactly that for details. `extra_content` only "keeps the first value", with no "fill from a later chunk". This shape worked before B2 (back then a later object overwrote), so this is a regression caused by this round's diff.
- **Scenario**: the router (a LiteLLM proxy/gateway splitting a tool call into several chunks) sends the first chunk `{index:0, id:"c1", function:{name:"read"}, extra_content:{}}` and a later chunk `{index:0, function:{arguments:"{}"}, extra_content:{google:{thought_signature:"ts"}}}`. `done.message.tool_calls[0].extra_content` is `{}`, the next request lacks the thought signature, and Gemini 3+ returns 400. The test `a split tool call keeps the first extra_content…` only locks the opposite direction (real value first, `{}` later), so it cannot catch this case.
- **Fix direction**: apply the same "keep what exists, fill what is missing" rule as `fill()` at top-level key granularity. Do not write a separate rule for `extra_content`.
- **Correct fix** (`src/provider.ts:171`):
  ```ts
  // Same rule as the details' fill(): a key already set is never replaced, a key still missing is taken from a later fragment.
  if (isObj(t.extra_content)) call.extra_content = { ...t.extra_content, ...call.extra_content };
  ```
  A `{}` arriving later changes nothing; `{google:{…}}` arriving after `{}` is added; a real value arriving first still wins. Limitation: nested objects (`{google:{}}` first, `{google:{thought_signature}}` later) still keep `google:{}`. No router has been seen sending that; if a hand-test hits it, switch to a recursive merge and record it in the plan. Also fix the end-of-line comment to match.
- **Fixture to add**: two chunks of the same call, first chunk `extra_content:{}`, later chunk `{google:{thought_signature:"ts"}}` → both `done.message` and the next request carry `ts`. Keep the two existing B2 tests unchanged.
- **Mutants that must be caught**: `??=` (pure first-wins); `=` (last-wins, the version before B2).

---

## H3. Unsigned text and summary continue each other even with different `id` — pre_existing

- **Location**: `src/reasoning.ts:41` (text considers only `absent(last.signature)`), `:43` (summary always continues); `:59` (`fill(last, frag, "id")` is this round's new line).
- **Bug**: `continues` only checks `id` for encrypted. Two text blocks from an unsigned model (format `unknown`, e.g. GLM/Qwen through OpenRouter), or two summaries with different `id` (OpenAI through OpenRouter, one summary per reasoning item `rs_…`), get joined into one. The bug already existed before this round. This round's diff adds `fill("id")` for every type, so the merged block also carries the first block's `id` while containing the text of both. That block does not match the non-streaming message.
- **Scenario** (tried out): `[{summary:"a", id:"s1"}]` then `[{summary:"b", id:"s2"}]` yields `[{summary:"ab", id:"s1"}]`; text with `format:"unknown"` behaves the same with `id:"t1"`/`"t2"`.
- **Fix direction**: add a general rule to `continues`, applying to every type: two fragments that both have an `id` and differ are two blocks.
  ```ts
  function continues(last: Detail | undefined, frag: Detail): last is Detail {
    if (!last || last.type !== frag.type) return false;
    if (!absent(last.id) && !absent(frag.id) && last.id !== frag.id) return false; // a new id is a new block, for every type
    if (frag.type === "reasoning.text") return absent(last.signature);
    if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id;
    return frag.type === "reasoning.summary";
  }
  ```
  This is a behavior change to §7.3. The owner/coordinator must agree and record it in the plan before the fix, with a fixture "two summaries with different `id` → two details" compared against a real non-streaming message. If not wanted yet, at least remove `"id"` from the `fill` loop for text/summary, so the merged block does not get a wrong `id`.

---

## H4. "default = no field sent" is no longer true for `deepseek` + tools — nit

- **Location**: `src/index.ts:498` (`default (no field sent)`), `.env.example:11` ("Empty or `default` sends no field (the model decides)"), `README.md:32` and `:43`, `docs/architecture.md:465`.
- **Bug**: after C1, `outboundMessages` inserts `reasoning_content: " "` at level `default`/unset when the format is `deepseek` and there are tools. The body still has no top-level reasoning field, but `messages` has changed. The new bullet in `README.md` (placeholder line) says it correctly, but `.env.example`, the `/thinking` output line and architecture §8 still say the old thing. Someone debugging a 400 from `deepseek-chat` (thinking off) will not think of the placeholder.
- **Fix direction**: keep the `/thinking` output string (already in the plan and tests). Add half a sentence to `.env.example:11` and `architecture.md:465`: "(with `REASONING_FORMAT=deepseek` and tools, tool-call turns still get the `reasoning_content: \" \"` placeholder)". The hand-test `deepseek-chat` + `default` + tool round (already in fix doc §2) is exactly the evidence for this sentence.

---

## H5. Leftover stale comments — nit

- `test/reasoning.test.ts:448`: `// replaying the shadow would put the reasoning in the request twice`. This is the opposite reason that r1 (A2) pointed out, and the comment in `reasoning.ts:117-118` has been corrected. The new test copies the old reason again. Change it to: `// an unsigned string would replay as an unsigned thinking block (Claude 400)`.
- `src/ui.ts:28`: the example `(a model name like \`org/m:tag\`)` now sits right after `"/thinking <one token>"`, so it reads as if the `/thinking` token is a model name. Move the example up to right after `"/model <one token>"`.

---

## Suggested fix order

1. **H1**: change `absent` (one line) and drop `String()` in `canonicalKey`, add one line to plan §7.5 about `""`. The coordinator writes the 4 H1 fixtures into the black-box suite before the implementer fixes (fix doc §3 step 1).
2. **H2**: one line at `provider.ts:171` with the comment, add the fixture "`{}` first, signature later".
3. **H3**: fix only after the owner/coordinator settles §7.3's wording. If not settled, drop `"id"` from the `fill` loop for text/summary.
4. **H4, H5**: docs/comments, fix in the same commit as H1/H2.
5. Re-run the whole existing suite: no test may change its expected value. In particular the test `a split tool call keeps the first extra_content…` must still pass with the H2 fix.

If important bugs remain after round 3, stop and report to the owner (there is no round 4).
