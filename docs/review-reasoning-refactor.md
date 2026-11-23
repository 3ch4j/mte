# Review of the uncommitted refactor on `feat/reasoning-effort` (head `05de247`)

Scope: the working-tree diff in `src/index.ts`, `src/provider.ts`, `src/reasoning.ts`, `src/ui.ts` (28 insertions, 39 deletions).
It is a behaviour-neutral simplification: `as const` tuples with derived types, `DEFAULT_FORMAT`, a shared `Replayable` type,
one merged `/model|/thinking` regex, and `isLevel` removed (no remaining users).
Review level: high. No finding is `important`. Findings are grouped by type below, with the fix for each.

## Verification run on the working tree

| Check | Result |
|---|---|
| `bun run typecheck` | clean, 22 files |
| Per-file `bun test` | all pass (agent 66, pr10-e2e 27, pr10-impl 26, pr10-ui 35, provider 42, reasoning.coordinator 30, reasoning 64, repl 94, term 176, tools 94 + 1 skip) |
| Full `bun test` (reviewer run) | 654 pass, 1 skip, 0 fail, about 136 s |
| `test/term.test.ts` alone | 176 pass, 0 fail, 78 s. It is slow, not hung (an earlier 30 s timeout misreported it as a hang). |
| GitHub CI | NOT run: nothing is committed or pushed. CI for the new head exists only after the commit below. |

## Group A: process (blocks merge)

### A1. The refactor is not covered by the pass evidence
- Where: whole diff; evidence is `docs/results-reasoning-r3-followup.md` for `05de247`.
- Problem: CLAUDE.md says a new push voids the owner's approval and needs fresh evidence. The diff changes shipped source after the evidence was produced.
- Fix (pick one):
  1. Revert the working tree (`git checkout -- src/`), or
  2. Commit it as one commit (`refactor(reasoning): simplify ...`), push, then regenerate evidence for the new head: `bun test` x3, `bun run typecheck`, CI run log and screenshots, per-level metrics and the mutation table. Ask the owner for a fresh approval that names the new head commit.
- Do not describe it as a "round 4": the 3-round cap is spent, and this is a refactor commit, not a review round.

## Group B: robustness bugs (pre-existing, not introduced by the diff)

### B1. Parallel tool calls without `index` are merged (`src/provider.ts:166`)
- The code does `calls[t.index ?? 0]`. Two calls with different ids and no `index` become one call with concatenated name and glued `arguments`. That is invalid JSON, so the model sees one result for two calls. Gemini's OpenAI-compatible route is a known sender. The existing `// shortcut:` comment already flags it.
- Fix: when `t.index` is undefined and `t.id` is non-empty and differs from the id already stored in the current slot, open a new slot (`calls.push`). Keep the `?? 0` path for chunks with no id (continuation chunks of the same call).
- Tests (already added by the coordinator, black-box, in `test/provider.test.ts` under `L4 real-world edges`; do not edit them without agreement):
  - `splits parallel tool calls by id when the router sends no index`: currently RED. This is the bug.
  - `without an index, a chunk with no id keeps extending the latest call`: currently green. Guards the continuation path.
  - `without an index, the same id repeated on every chunk stays one call`: currently green. Guards against over-fixing: a router may repeat the id on every delta, so open a new slot only when the id DIFFERS from the current call's id, not whenever an id is present.
- Contract note: `docs/architecture.md` line 46 only said calls are grouped by `index`. The owner approved the extension for a missing `index` (a new, different non-empty id starts a new call), and the coordinator added it to that line. The implementer does not need to edit the doc for B1.

## Group C: behaviour risks (design decisions, nit)

### C1. Level allowlist is the same for every format (`src/index.ts:492`, `bodyFor` in `src/reasoning.ts:25`)
- `max` or `xhigh` under `openai`/`openrouter`, and `minimal` under `deepseek`, are sent as typed. If the route rejects it, every later request answers HTTP 400 with no hint that the level is the cause.
- Fix (smallest): `/thinking` confirmation and the 400 error path name the active format and its accepted levels. Alternative: map per format in `bodyFor`. Needs a coordinator decision; do not change `bodyFor` without a test.

### C2. DeepSeek placeholder at `default`/unset level (`src/reasoning.ts:155`)
- `outboundMessages` injects `reasoning_content: " "` on every assistant tool-call message when the level is unset. A non-thinking DeepSeek model whose route rejects the field would fail from the second tool turn.
- Fix: verify against the target routes that the field is ignored when thinking is off. If one rejects it, inject only when the level is explicit and not `none`, or when the session has already received reasoning. Plan §7.4 chose the current rule, so a change needs the coordinator's agreement.

## Group D: maintainability (nit)

### D1. Rationale comments were deleted
- `src/index.ts:494`: restore "The rejected value came from the user's own line: it is cleaned like every other echoed input." It records why `clean()` is there (control or ANSI characters from the user's line).
- `src/provider.ts:83`: restore the note that `bodyFor` output stays out of the body when the level is unset.
- `src/reasoning.ts` (`bodyFor`): restore "and lets a future EXTRA_BODY own those keys instead", or drop it only if EXTRA_BODY is no longer planned.
- The dropped `&& delta.reasoning*` guards are safe to leave out (appending `""` changes nothing).

### D2. Full suite is slow (`test/reasoning.test.ts:575` and others)
- About 136 s for 655 tests (192k `expect()` calls); `term.test.ts` alone takes 78 s. The evidence workflow runs `bun test` three times and CI may time out.
- Fix: cap the combinatorial loops (for example the `for (const level of LEVELS)` block and the property-style merge tests) by sampling, or move them behind a separate script. Check the CI step timeout first. Do not edit coordinator tests without agreement.

## Order of work for the implementer
1. Decide A1 with the owner (revert or commit).
2. D1 (comments restored): trivial, same commit as the refactor.
3. B1 fix: make the red L4 test pass while the two guard tests stay green. The tests are already in `test/provider.test.ts`; do not change them. Then the coordinator runs the mutation check on them.
4. C1 and C2: raise with the coordinator before changing code.
5. D2 only if CI timing is a problem.
6. Regenerate the evidence for the final head and ask for approval.
