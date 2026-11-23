# Round 3 follow-up: results and pass evidence

> Date: 2026-11-23. Branch: `feat/reasoning-effort`.
> Source: `docs/fix-reasoning-r3-followup.md` (owner-decided follow-ups; not review round 4).
> Base head: `f475479`. Code/test head: `862776c6268ccc818796bc7614055e5af538c7ad`
> (`test(reasoning): pin the __proto__ own-key read and rename the summary test`), on top of the fix
> `242dda2df242dc18c5776f0224020d35a846de14`. This report and the tracking of the instruction file are the only later
> changes; the code and tests it measures are byte-identical to `862776c`.
> The instruction file `docs/fix-reasoning-r3-followup.md` was written by the coordinator session at the owner's request
> and is tracked by this change (content unchanged).

## 1. Problem statement

Round 3 left one test gap and three nits:

1. `closesOpenText` has three conjuncts and the suite pinned only two. Dropping
   `frag.type === "reasoning.text"` kept all reasoning tests green.
2. The accepted D2 consequence (a signature-only text fragment folds into the open unsigned block even when its `id`
   differs, so a standalone signed-hidden block loses its own `id`/`format`) was not recorded in the docs.
3. A JSON-parsed `__proto__` key in `extra_content` was not echoed: the read saw `Object.prototype` and the write hit
   the prototype setter, so the key never became an own property.
4. The DeepSeek placeholder comment sat on the `REASONING_EFFORT` parse line while describing `outboundMessages`.

The two reasoning test files are grouped by level; the fix is measured against the same four levels:

| Level | What it checks | Why it matters |
|---|---|---|
| L1 contract basics | The happy-path merge, replay filter and body shape. | Proves the promised behavior before framing details. |
| L2 format and framing | Fragment framing: split chunks, ids, signatures, formats, empty strings. | Routers deliver an array in pieces; the rebuilt sequence must equal the non-streaming one. |
| L3 errors and recovery | Invalid or untrusted router input (non-array details, unknown types). | Bad input must be ignored, not echoed back into a 500. |
| L4 real-world edges | Router quirks: object ids, `extra_content` depth, `__proto__`, extra SSE shapes. | What real routers and JSON parsers actually send. |

## 2. Changes

| Item | Change | Evidence |
|---|---|---|
| 1 | Added the L2 test "a summary fragment carrying a signature and a different id starts a new block" to `test/reasoning.coordinator.test.ts` (D2 group; named at the time "a signature-only summary with a different id does not close the open text block", renamed in `862776c`). No `src` change. | Mutant M1 is now caught (1 fail); it survived before. |
| 2 | `docs/architecture.md` Known risks: one bullet for the D2 fold (signature-only fragment closes whatever the `id`; a standalone signed-hidden block loses its `id`/`format`; accepted because real Claude streams close a block with its signature first). `docs/plan-reasoning.md` §7.3: the same consequence next to the D2 rule. | Both docs state the consequence and the acceptance reason. |
| 3 | `src/reasoning.ts` `mergeExtraContent`: own-key read (`Object.hasOwn`), writes through a new `setOwn` helper (`Object.defineProperty`, enumerable/writable/configurable). Added the L4 test "a JSON `__proto__` key in `extra_content` is echoed as an own key and never pollutes the prototype" (`242dda2`), then the two L4 tests "a JSON `__proto__` key with a non-object value is echoed as an own key too" and "a `__proto__` key already set in the first fragment is kept, and its object value is merged with a later one" (`862776c`). | The first test checks `Object.hasOwn`, key order, `JSON.stringify` = `{"k":2,"__proto__":{"x":1}}`, and that `({}).x` stays undefined. The non-object test makes the read and write paths visible: it kills M7 (plain read) and M8 (`k in out`). The first-fragment test is the only new catcher for M6. M11 fails the original and non-object tests; M9 fails all three, and M5 gains both new tests. |
| 4 | Deleted the two misplaced DeepSeek placeholder comment lines at `src/index.ts:54-55`; the rule remains in `src/reasoning.ts` (`outboundMessages`) and `.env.example`. | No behavior change; comment-only diff. |

## 3. Logs

### Typecheck

```
$ bun run typecheck
$ bun check
✓ No type errors in 22 files [47.28ms]
```

### Targeted reasoning suite

```
$ bun test test/reasoning.coordinator.test.ts test/reasoning.test.ts
94 pass
0 fail
200 expect() calls
Ran 94 tests across 2 files. [540.00ms]
```

### Full suite, 3 runs

Command: `bun test` in the repository root, run sequentially on the worktree whose code and tests are byte-identical to
`862776c`.

| Run | Pass | Skip | Fail | Files | Time | Exit |
|---|---|---|---|---|---|---|
| 1 | 654 | 1 | 0 | 10 | 135.62 s | 0 |
| 2 | 654 | 1 | 0 | 10 | 135.68 s | 0 |
| 3 | 654 | 1 | 0 | 10 | 135.74 s | 0 |

Total: 655 tests (654 pass + 1 pre-existing skip); 4 more passing tests than the 650 of the base head (two from the
follow-up fix, two from `862776c`).

### By level (filtered `^L1 ` … `^L4 ` over the two reasoning files)

| Level | Pass | Fail | Time |
|---|---|---|---|
| L1 contract basics | 8 | 0 | 85 ms |
| L2 format and framing | 50 | 0 | 343 ms |
| L3 errors and recovery | 8 | 0 | 23 ms |
| L4 real-world edges | 28 | 0 | 118 ms |

L2 is 49 → 50 (item 1) and L4 is 25 → 28 (item 3, three `__proto__` tests: one in `242dda2`, two in `862776c`); the
counts sum to 94.

## 4. Mutation check

Method: two scratch copies outside the repository. `/tmp/mut-r3f-before` has the `src/` of `862776c` plus the tests of
`aa4d3f6` (before the two new tests and the rename); `/tmp/mut-r3f-r1` has the `src/` and tests of `862776c`. Each
mutant replaces exactly one string in the copy's `src/reasoning.ts` (the script asserts one occurrence), then runs
`bun test test/reasoning.coordinator.test.ts test/reasoning.test.ts`. Unmutated baselines: 92/92 before, 94/94 after.
The repository worktree is never mutated.

| Code | Mutant on `src/reasoning.ts` | Before (`aa4d3f6` tests) | After (`862776c` tests) | Caught by (failing tests after) |
|---|---|---|---|---|
| M1 | Drop `frag.type === "reasoning.text"` from `closesOpenText` | caught (1) | caught (1) | L2 D2 "a summary fragment carrying a signature and a different id starts a new block" |
| M2 | Drop `absent(frag.text)` from `closesOpenText` | caught (1) | caught (1) | L2 D2 "a text fragment with a signature and a different id starts a new block, not a signature-only close" |
| M3 | Drop `!absent(frag.signature)` from `closesOpenText` | caught (1) | caught (1) | L2 D2 "a text-less, signature-less fragment with a different id does not close the open block" |
| M4 | `sameId` compares with `a === b` | caught (1) | caught (1) | L4 finding 9 "two encrypted fragments with structurally equal object ids are one blob" |
| M5 | `mergeExtraContent`: later value wins (`else if (!absent(v))`) | caught (7) | caught (9) | L4 H2 first-wins; L4 D3 "a nested value already set is never replaced", "arrays are leaves", both non-object controls, "inputs are not mutated…"; all three L4 `__proto__` tests |
| M6 | `mergeExtraContent`: no recursion (object branch is a no-op) | caught (3) | caught (4) | L4 D3 "an empty nested object is filled by a later nested signature, and replayed", "a nested missing key is filled", "inputs are not mutated…"; L4 "a `__proto__` key already set in the first fragment is kept…" |
| M7 | `const cur = out[k];` (no own-key read) | survived (0) | caught (1) | L4 "a JSON `__proto__` key with a non-object value is echoed as an own key too" |
| M8 | `Object.hasOwn(out, k) ?` → `(k in out) ?` | survived (0) | caught (1) | L4 "a JSON `__proto__` key with a non-object value is echoed as an own key too" |
| M9 | `setOwn` uses `enumerable: false` | caught (8) | caught (10) | L4 H2 "{} first, thought signature later…", "an unrelated key first does not block a later signature…", "a key already set is never replaced…"; L4 D3 "an empty nested object is filled…", "a nested missing key is filled", "a nested value already set is never replaced", "inputs are not mutated…"; all three L4 `__proto__` tests |
| M10 | Object branch assigns `out[k] = mergeExtraContent(cur, v)` instead of `setOwn(...)` | survived (equivalent) | survived (equivalent) | — |
| M11 | Fill branch assigns `out[k] = v` instead of `setOwn(out, k, v)` | caught (1) | caught (2) | L4 "a JSON `__proto__` key in `extra_content` is echoed as an own key and never pollutes the prototype"; "a JSON `__proto__` key with a non-object value is echoed as an own key too" |

**Mutation score: 10/10 = 100%** over the 11 mutants: 10 non-equivalent mutants are caught, and M10 is equivalent.
M10's object branch only runs when `Object.hasOwn(out, k)` was true, so `out` already has an own writable data property
named `__proto__`; a plain assignment updates that property with the same value and attributes as `setOwn`, instead of
reaching the prototype setter.

M1's catcher is the item-1 test, added in `242dda2` and renamed in `862776c`; at the round-3 base `f475479` M1 survived
(0 fail), which is the gap the follow-up closed. M7 and M8 had no catcher at `aa4d3f6`; the non-object-value test kills
both. M5 gains the two new `__proto__` tests (7 → 9 fails); M6 gains only the first-fragment test (3 → 4). The
`242dda2` `__proto__` test already caught M5 and never caught M6.

## 5. Metrics

| Metric | Value |
|---|---|
| Targeted reasoning tests | 94 pass / 0 fail in 540 ms |
| Full suite | 654 pass / 1 skip / 0 fail, 135.7 s per run, 3/3 green |
| Typecheck | clean, 22 files |
| Mutation score | 10/10 non-equivalent (100%); M10 equivalent |
| L1 / L2 / L3 / L4 | 8 / 50 / 8 / 28 pass, 0 fail |

## 6. Evidence status and remaining owner steps

- **CI is not available on this head.** The branch has no pull request
  (`gh pr list --head feat/reasoning-effort --state all` returns `[]`), and `.github/workflows/ci.yml` runs only on
  `pull_request` or a push to `main`. No run exists for `862776c6` (nor for the fix commit `242dda2d` in its
  history); this is the same gap the round 3 report recorded.
  Opening the PR (or approving directly) remains the owner's call.
- **Screenshots cannot be produced from this terminal session.** The logs and tables above are the text substitute.
- **No merge and no approval.** The owner approval is still required and must name the current head; any new push
  voids it.

## 7. Done-when checklist

- [x] Item 1: L2 test merged; M1 red; mutation score 10/10 non-equivalent (M10 equivalent).
- [x] Item 2 applied; item 3 fixed, with the two extra L4 tests catching M7/M8; item 4 applied.
- [x] `bun test` ×3 and `bun run typecheck` green on `862776c`.
- [ ] Pass evidence artifact refreshed (this file) and a fresh owner approval before any merge.
