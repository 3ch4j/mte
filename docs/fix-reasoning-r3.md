# Fixes after review round 3: reasoning PR (`/thinking`)

> Source: the `/code-review xhigh` result on head `d2c7fed` (diff `63f79ec..ad02464` plus the coordinator fixtures at `d0c8d51`), 9 findings.
> Spec: `docs/plan-reasoning.md`. Fixer: implementer on `feat/reasoning-effort`.
> **This is the last review round (3/3).** Per CLAUDE.md there is no round 4. How to close the PR is in §3.

## 0. Owner decisions (2026-11-23)

The owner agreed to all three coordinator proposals:

| # | Question | Decision |
|---|---|---|
| D1 | Keep fixing on this PR, and how to verify when there is no round 4? | Keep fixing. Verify with the coordinator evidence (§3) and a manual owner approval, without another `/code-review` pass. |
| D2 | The rule that splits a block when `id` differs (`reasoning.ts:41`) | **Keep the rule**, but a fragment with only `signature` (no `text`) **is exempt**: it always closes the open text block, even when `id` differs. |
| D3 | `extra_content` merges only one level (`provider.ts:171`) | **Recursive merge**, with a leaf "missing" per the same `absent()` rule. Remove the "known limitation" sentence from the plan and the code. |
| D4 | The `/thinking` status line prints "no field sent" | **No change** to `src/index.ts`. Record it as a known gap (§1, group 4). |

Triage of the 9 findings:

| # | Level | File | Handled by | Work |
|---|---|---|---|---|
| 1 | important | `test/reasoning.coordinator.test.ts:39` | **Coordinator** | `typecheck` red (TS2322) |
| 2 | nit | `src/reasoning.ts:41` | Implementer | Exempt signature-only from the `id` split rule (D2) |
| 3 | nit | `src/provider.ts:171` | Implementer | Recursive `extra_content` merge (D3) |
| 4 | nit | `src/reasoning.ts:81` | **Coordinator** | Missing test for `format: ""` |
| 5 | nit | `test/reasoning.coordinator.test.ts:139` | **Coordinator** | `serve()` leaks the server |
| 6 | nit | `docs/plan-reasoning.md:159` | **Coordinator** (plan) | §7.3 conflicts with the encrypted branch |
| 7 | nit | `.env.example:13`, README, architecture | Implementer | Docs missing the `none` exception |
| 8 | pre_existing | `src/index.ts:498` | No code change | Record the gap (D4) |
| 9 | nit | `src/reasoning.ts:41` | Implementer | Compare `id` in the same canonical form as `canonicalKey` |

Findings 2, 3 and 9 share the same root as r2: **the "identity of a block" rule must be applied uniformly in merge and in replay dedupe**. Fix from `continues` and `canonicalKey` outwards, not by patching each spot.

## 0.1 Current state: what the implementer needs to know before starting

- **`bun run typecheck` is red on head `d2c7fed`, and this error is not the implementer's.** It is in the coordinator fixture (`test/reasoning.coordinator.test.ts:39`, TS2322). Do not edit that file. Do Groups 1 to 4 as usual, then report to the coordinator; do not treat the red typecheck as caused by your own code. After the coordinator fixes it, typecheck must be clean.
- **The coordinator part (§2) is not done at the time this file was written.** The fixtures for D2, D3 and finding 9 are missing too. So the implementer's tests cannot yet catch the new behaviors. Stick to the behavior descriptions in §1 and the hand-test in §4; do not wait for red tests to lead the way.
- **The existing L2 "a new id is a new block" tests (lines 81 to 104 of the coordinator file) do not conflict with D2.** All four tests use fragments that have `text` or `summary`, so the signature-only exception does not touch them. They must stay green after the fix. If one of them goes red, that is a sign the exception was widened too far (see Group 1 item 2); narrow it instead of reporting the test as wrong.
- **There is no commit for this file yet.** The coordinator will commit it together with the new fixtures.

## 1. Implementer work

**Do not modify and do not delete the file `test/reasoning.coordinator.test.ts`.** If a coordinator test looks wrong or conflicts with an item below, report to the coordinator; do not make the test pass by deviating from the plan.

### Group 1: Block identity (`src/reasoning.ts`): findings 2 + 9

1. Add a function that compares `id` using exactly the canonical form `canonicalKey` already uses (`JSON.stringify`), then use it in **both places** in `continues`: the shared `id` rule and the `reasoning.encrypted` branch. Two `id`s that are objects/arrays with the same content must count as the same `id`.
   ```ts
   // Two ids are the same when their JSON is the same, which is also how canonicalKey identifies them.
   const sameId = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
   ```
2. Exempt signature-only fragments from the `id` split rule (D2). Such a fragment closes the open text block even when `id` differs; the block's `id` keeps the first value (already correct thanks to `fill`):
   ```ts
   // A signature-only fragment closes the open text block; it never starts a new one, whatever id it carries.
   const closesOpenText = frag.type === "reasoning.text" && absent(frag.text) && !absent(frag.signature);
   if (!closesOpenText && !absent(last.id) && !absent(frag.id) && !sameId(last.id, frag.id)) return false;
   ```
   Exempt exactly this case. `reasoning.summary` and text fragments that **do** have `text` still split by `id`. Do not extend this to other types.
3. Update the `mergeReasoningDetails` comment (the "A fragment with a different `id`…" part) to state the signature-only exception.

### Group 2: Recursive `extra_content` (`src/provider.ts`, `src/reasoning.ts`): finding 3

1. Export `absent` from `reasoning.ts`, or (preferred) add an exported function in `reasoning.ts` and call it from `provider.ts`, so the "missing" rule is defined in only one place:
   ```ts
   // Same rule as fill(), applied at every depth: a value already set is never replaced, a missing one is taken from `later`.
   export function mergeExtraContent(first: Record<string, unknown>, later: Record<string, unknown>): Record<string, unknown> {
     const out: Record<string, unknown> = { ...first };
     for (const [k, v] of Object.entries(later)) {
       if (isObj(out[k]) && isObj(v)) out[k] = mergeExtraContent(out[k], v);
       else if (absent(out[k]) && !absent(v)) out[k] = v;
     }
     return out;
   }
   ```
2. In `provider.ts:171`: if `call.extra_content` does not exist yet, assign a copy of `t.extra_content`; if it already exists, `call.extra_content = mergeExtraContent(call.extra_content, t.extra_content)`.
3. Required behavior:
   - Do not mutate the input on either side.
   - Arrays count as leaves (no element-wise merge).
   - `{google:{}}` then `{google:{thought_signature:"ts"}}` must produce `{google:{thought_signature:"ts"}}`.
   - `{google:{thought_signature:"a"}}` then `{google:{thought_signature:"b"}}` keeps `"a"`.
   - A side that is not an object (string, `null`) must not break the merge: the value already present wins, unless it is missing.
4. Fix the comment at `provider.ts:171` to match the new behavior (drop the "first-level" idea).

### Group 3: Docs that were wrong (finding 7)

- `.env.example` (under `REASONING_EFFORT`): change to "tool-call turns get the `reasoning_content: \" \"` placeholder at every level **except `none`**".
- `README.md` lines 32 and 43: to the "default = send no field" sentences add half a sentence with the same content (with `REASONING_FORMAT=deepseek` and tools, tool-call turns still carry the placeholder, except `none`).
- `src/index.ts:53`: any comment/help that still says "default = send no field" gets the same half sentence. **Do not change the printed string at `src/index.ts:498`** (D4).
- `docs/architecture.md` (the sentence in §1 added in r2): remove the English parenthesis stuck onto the unrelated Vietnamese sentence; rewrite it as its own Vietnamese sentence stating the same `none` exception.

### Group 4: Known gap (finding 8, no code change)

Do not change `src/index.ts:498`. Add exactly one line to the "known gaps"/"shortcuts" section of the existing docs (if there is no such section, put it at the end of `docs/plan-reasoning.md` §7.6): "`/thinking` prints `default (no field sent)` even when `REASONING_FORMAT=deepseek` sends the `reasoning_content` placeholder; the string is locked by the plan and the test, so change both at the same time if needed."

## 2. Coordinator work (the implementer does not do this)

Recorded here so the implementer knows it is not their job and does not wait for it.

1. **Finding 1 (merge blocker):** in `test/reasoning.coordinator.test.ts:39` change `const tool = { type: "function", … }` to `type: "function" as const` (or declare `: ToolSchema`). After that `bun run typecheck` must be clean.
2. **Finding 5:** `serve()` pushes the server onto an array, and `afterEach` stops everything in that array (or stop the old `server` before replacing it).
3. **Finding 4:** add an L2 fixture for `format: ""`: text without a signature is dropped, text with a signature is kept, `format: "unknown"` is kept.
4. **Finding 6:** amend `docs/plan-reasoning.md` §7.3 per D2, finding 9 and the encrypted exception: "a fragment without `id` still appends to the open block, **except `reasoning.encrypted`, which appends only when the `id`s really are the same**". Add an L2 control test: encrypted without `id` arriving after encrypted with `id` becomes a new block.
5. Add fixtures for D2 (signature-only with a different `id` still closes the open block; summary and text-with-`text` with a different `id` still split), D3 (the cases in Group 2 item 3), finding 9 (structurally equal object `id`s are appended, and dedupe gives the same result as merge).
6. Update plan §7.3 where it says "at the first key level" to recursive merge, and remove the "known limitation" part.

## 3. PR close conditions (no round 4)

Follow in order; only move to the next step once the previous one is done:

1. The implementer finishes Groups 1 to 4, pushes, and reports to the coordinator.
2. The coordinator does §2, runs: `bun test` 3 times (0 fail), `bun run typecheck` (clean), CI green on the head commit.
3. The coordinator reruns the mutation check with new mutants drawn from the spec, at minimum:
   - remove the signature-only exception (D2);
   - `sameId` uses `===` instead of JSON;
   - `mergeExtraContent` merges only one level / first-wins becomes last-wins / mutates the input;
   - `keepForReplay` reverts to `d.format == null` (finding 4).
   Every non-equivalent mutant must be caught. If one is missed, add a test and rerun.
4. The coordinator publishes the evidence artifact per "Pass evidence" in CLAUDE.md.
5. **The owner manually approves the diff of this fix** (no `/code-review` rerun). Merge only after the owner approval names the current head commit.

If step 2 or 3 surfaces a new bug: stop, report to the owner, do not open round 4.

## 4. Implementer hand-test

- An OpenRouter-style stream with a text `reasoning_details` followed by a signature-only chunk carrying a different `id`: yields **one** detail with the signature, not two.
- Two tool-call chunks: `extra_content:{google:{}}` then `extra_content:{google:{thought_signature:"ts"}}`: the next-turn request carries `thought_signature`.
- `REASONING_FORMAT=deepseek` at `/thinking none` and `/thinking default`: check that the new docs content matches what the real request sends.
