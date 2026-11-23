# Round 3 follow-up: results and pass evidence

> Date: 2026-11-23. Branch: `feat/reasoning-effort`.
> Source: `docs/fix-reasoning-r3-followup.md` (owner-decided follow-ups; not review round 4).
> Base head: `f475479`. Code/test/docs head: `242dda2df242dc18c5776f0224020d35a846de14`
> (`fix(reasoning): close the round 3 follow-ups`). This report is the only later change; the files it measures are
> byte-identical to that commit.
> The instruction file `docs/fix-reasoning-r3-followup.md` is left untracked exactly as the owner wrote it.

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
| 1 | Added the L2 test "a signature-only summary with a different id does not close the open text block" to `test/reasoning.coordinator.test.ts` (D2 group). No `src` change. | Mutant M1 is now caught (1 fail); it survived before. |
| 2 | `docs/architecture.md` Known risks: one bullet for the D2 fold (signature-only fragment closes whatever the `id`; a standalone signed-hidden block loses its `id`/`format`; accepted because real Claude streams close a block with its signature first). `docs/plan-reasoning.md` §7.3: the same consequence next to the D2 rule. | Both docs state the consequence and the acceptance reason. |
| 3 | `src/reasoning.ts` `mergeExtraContent`: own-key read (`Object.hasOwn`), writes through a new `setOwn` helper (`Object.defineProperty`, enumerable/writable/configurable). Added the L4 test "a JSON `__proto__` key in `extra_content` is echoed as an own key and never pollutes the prototype". | Test checks `Object.hasOwn`, key order, `JSON.stringify` = `{"k":2,"__proto__":{"x":1}}`, and that `({}).x` stays undefined. |
| 4 | Deleted the two misplaced DeepSeek placeholder comment lines at `src/index.ts:54-55`; the rule remains in `src/reasoning.ts` (`outboundMessages`) and `.env.example`. | No behavior change; comment-only diff. |

## 3. Logs

### Typecheck

```
$ bun run typecheck
$ bun check
✓ No type errors in 22 files [56.28ms]
```

### Targeted reasoning suite

```
$ bun test test/reasoning.coordinator.test.ts test/reasoning.test.ts
92 pass
0 fail
185 expect() calls
Ran 92 tests across 2 files. [570.00ms]
```

### Full suite, 3 runs

Command: `bun test` in the repository root, run sequentially on the committed content.

| Run | Pass | Skip | Fail | Files | Time | Exit |
|---|---|---|---|---|---|---|
| 1 | 652 | 1 | 0 | 10 | 136.03 s | 0 |
| 2 | 652 | 1 | 0 | 10 | 135.94 s | 0 |
| 3 | 652 | 1 | 0 | 10 | 135.99 s | 0 |

Total: 653 tests (652 pass + 1 pre-existing skip); 2 more passing tests than the 650 of the base head.

### By level (filtered `^L1 ` … `^L4 ` over the two reasoning files)

| Level | Pass | Fail | Time |
|---|---|---|---|
| L1 contract basics | 8 | 0 | 85 ms |
| L2 format and framing | 50 | 0 | 344 ms |
| L3 errors and recovery | 8 | 0 | 23 ms |
| L4 real-world edges | 26 | 0 | 119 ms |

L2 is 49 → 50 (item 1) and L4 is 25 → 26 (item 3); the counts sum to 92.

## 4. Mutation check

Method: `/tmp/mut-r3f`, a copy of `src/` + `test/` + `package.json`. Each mutant replaces exactly one string in the
copy's `src/reasoning.ts` (one occurrence asserted), then runs
`bun test test/reasoning.coordinator.test.ts test/reasoning.test.ts`. The unmutated copy passes 92/92. The repository
worktree is never mutated.

| Code | Mutant on `src/reasoning.ts` | Before | After | Caught by (fails) |
|---|---|---|---|---|
| M1 | Drop `frag.type === "reasoning.text"` from `closesOpenText` | survived (0 fail) | caught (1 fail) | L2 D2 "a signature-only summary with a different id does not close the open text block" |
| M2 | Drop `absent(frag.text)` from `closesOpenText` | caught (1) | caught (1) | L2 D2 "a text fragment with a signature and a different id starts a new block…" |
| M3 | Drop `!absent(frag.signature)` from `closesOpenText` | caught (1) | caught (1) | L2 D2 "a text-less, signature-less fragment with a different id does not close the open block" |
| M4 | `sameId` compares with `a === b` | caught (1) | caught (1) | L4 finding 9 "two encrypted fragments with structurally equal object ids are one blob" |
| M5 | `mergeExtraContent`: later value wins (`else if (!absent(v))`) | caught (6) | caught (7) | L4 H2 first-wins; L4 D3 nested first-wins, arrays, non-object controls, non-mutation; **new** L4 `__proto__` |
| M6 | `mergeExtraContent`: no recursion (object branch is a no-op) | caught (3) | caught (3) | L4 D3 "an empty nested object is filled…", "a nested missing key is filled", "inputs are not mutated…" |

**Mutation score: 6/6 = 100%.** M1 is the gap the follow-up closed; M5 gains one more catcher because the new
`__proto__` test also depends on first-wins.

## 5. Metrics

| Metric | Value |
|---|---|
| Targeted reasoning tests | 92 pass / 0 fail in 570 ms |
| Full suite | 652 pass / 1 skip / 0 fail, 136 s per run, 3/3 green |
| Typecheck | clean, 22 files |
| Mutation score | 6/6 (100%) |
| L1 / L2 / L3 / L4 | 8 / 50 / 8 / 26 pass, 0 fail |

## 6. Evidence status and remaining owner steps

- **CI is not available on this head.** The branch has no pull request
  (`gh pr list --head feat/reasoning-effort --state all` returns `[]`), and `.github/workflows/ci.yml` runs only on
  `pull_request` or a push to `main`. No run exists for `242dda2d`; this is the same gap the round 3 report recorded.
  Opening the PR (or approving directly) remains the owner's call.
- **Screenshots cannot be produced from this terminal session.** The logs and tables above are the text substitute.
- **No merge and no approval.** The owner approval is still required and must name the current head; any new push
  voids it.

## 7. Done-when checklist

- [x] Item 1: L2 test merged; M1 red; mutation score 6/6.
- [x] Item 2 applied; item 3 fixed; item 4 applied.
- [x] `bun test` ×3 and `bun run typecheck` green on the new head.
- [ ] Pass evidence artifact refreshed (this file) and a fresh owner approval before any merge.
