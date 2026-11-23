# Fixes after review round 2: reasoning PR (`/thinking`)

> Source: `docs/review-reasoning-r2.md` (diff `dcacd40..63f79ec`, round 2/3).
> Spec: `docs/plan-reasoning.md`, with §7.3 and §7.5 amended per the owner's decisions in §0.
> Fixer: implementer on `feat/reasoning-effort`. Coordinator fixtures: `test/reasoning.coordinator.test.ts` (already written, currently red).
> Round 3 is the last round and reviews only the diff of this fix. If important bugs remain after round 3, stop and report to the owner.

## 0. Coordinator triage and owner decisions (2026-11-23)

| # | Level | Triage | Reason |
|---|---|---|---|
| H1 | important | **Valid, must fix** | Violates the sentence the owner finalized in r1 ("an empty string never becomes a key, for any type"). Reproduced. |
| H2 | important | **Valid, must fix** | Regression caused by the `??=` from B2. Goes against §7.3 ("keep the first value, fill in from a later chunk when missing"). |
| H3 | pre_existing | **Valid, fix in this round** | The owner chose a shared `id` rule, applied to every type. §7.3 has been rewritten accordingly (see plan). |
| H4 | nit | Valid, docs only | The `/thinking` output strings stay unchanged because the plan and the tests lock them. Only add half a sentence to the docs. |
| H5 | nit | Valid, comment only | No behavior change. |

No finding conflicts with a previous design decision. No finding repeats round 1.

All three code bugs (H1, H2, H3) share one root: **the "missing field" rule and the "append block" rule are not applied uniformly**. So fix from one place (`absent` and `continues`) outwards, instead of patching individual branches.

## 1. Implementer work

### Group 1: Missing fields and identity (`src/reasoning.ts`): H1 + H3

1. Define "missing" in a single place:
   ```ts
   // A missing field is absent, null or "": none is an identity or a signature, and none blocks a later real value.
   const absent = (v: unknown) => v == null || v === "";
   ```
   This line also fixes `continues` (text, encrypted) and `fill`. After the change, `withDeepSeekPlaceholders` can simplify the condition to `!absent(m.reasoning_content)`. Behavior stays the same, since the existing placeholder tests must still pass.
2. A shared `id` rule in `continues`, placed before the per-type branches:
   ```ts
   if (!absent(last.id) && !absent(frag.id) && last.id !== frag.id) return false; // a new id is a new block, for every type
   ```
3. `canonicalKey`: drop `String(d.id)` and keep the original type (`: d.id`), declaring `const id: unknown`. `JSON.stringify([d.type, id])` will then distinguish `0` from `"0"`.
4. Update the `mergeReasoningDetails` comment (the "a summary keeps appending…" part) to also cover the `id` rule.

### Group 2: `extra_content` (`src/provider.ts:171`): H2

```ts
// Same rule as the details' fill(): a key already set is never replaced, a missing key is taken from a later fragment.
if (isObj(t.extra_content)) call.extra_content = { ...t.extra_content, ...call.extra_content };
```
Known limitation: merging is only at the first key level. If the hand-test hits `{google:{}}` followed by `{google:{thought_signature}}`, report back to the coordinator; do not switch to recursive merge on your own.

### Group 3: Docs and comments: H4 + H5

- `.env.example:11` and `docs/architecture.md:465`: add "(with `REASONING_FORMAT=deepseek` and tools, tool-call turns still get the `reasoning_content: \" \"` placeholder)". Do not change `src/index.ts:498`.
- `test/reasoning.test.ts:448`: change the comment to `// an unsigned string would replay as an unsigned thinking block (Claude 400)`. This is the implementer's own test, so it may be edited freely.
- `src/ui.ts:28`: move the `org/m:tag` example to right after `"/model <one token>"`.

## 2. Bug closure conditions

| Bug | Fixture in `test/reasoning.coordinator.test.ts` | Mutant that must be caught |
|---|---|---|
| H1 | L2 "an empty string counts as missing" (3 tests); L4 "replay dedupe keys" (2 failing tests, plus 1 control test) | `absent` checks only `== null`; `canonicalKey` uses `String(d.id)`; `fill` does not treat `""` as missing |
| H2 | L4 "split tool call extra_content" (2 failing tests, plus 1 test "an existing key is not replaced") | `??=` (first-wins); `=` (last-wins); spread with reversed order `{...call, ...t}` |
| H3 | L2 "a new id is a new block" (2 failing tests, plus 2 control tests: no split when `id` is missing, encrypted with the same `id` still appends) | `id` rule applied only to summary; split even when the fragment has no `id`; remove the `id` rule |

Status on `63f79ec`: **9 fail / 4 pass**. The passing tests are control tests, pinning behavior that must not change.

The PR is clean of round-2 bugs when:
- [ ] All 13 tests in `test/reasoning.coordinator.test.ts` pass. Do not modify and do not delete any coordinator test; if a test looks wrong, report it to the coordinator.
- [ ] `bun test` fully passes, with no expected value of an old test changed. In particular the test `a split tool call keeps the first extra_content…` must still pass.
- [ ] `bun run typecheck` is clean.
- [ ] One commit `fix(reasoning): address review round 2` for Groups 1-3, pushed to `feat/reasoning-effort`, then report to the coordinator. The owner runs `/simplify` and `/code-review` round 3 on the new diff.

Coordinator note: the full black-box suite from r1 E1 (tests for the `/thinking` handler, a fake router returning 400, the abort test after a reasoning chunk) **is still owed** and will be added to this same file before pass evidence. The r2 fixtures were written after the coordinator had read `src/reasoning.ts` in order to triage, so they are not fully black-box. The expected values come from the amended plan §7.3/§7.5, not from the code.
