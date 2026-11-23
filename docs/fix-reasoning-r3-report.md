# Review round 3 fix report: reasoning PR (`/thinking`)

> Date: 2026-11-23. Branch: `feat/reasoning-effort`.
> Source: `docs/fix-reasoning-r3.md` (review round 3/3, no round 4).
> Code/docs fix commit: `897841f8554ddb6c1ddb9a2b90f8b664923f9b41`.
> Fixture addition commit: `b6c94e52607c5b9601dd0331ee0cb39b0d596710` (after the advisory about the mutation gap; already pushed).
> Both have been pushed to `origin/feat/reasoning-effort`.
> Scope: both the implementer part (§1 Groups 1–4) and the coordinator part (§2), per the owner's request in this session.

## 1. Results by the 9 findings

| # | Level | Item | Status | Evidence |
|---|---|---|---|---|
| 1 | important | `typecheck` red due to the coordinator fixture (TS2322) | Fixed | added `as const`; `bun run typecheck` clean |
| 2 | nit | Exempt signature-only from the `id` split rule (D2) | Fixed | L2 D2: one detail when signature-only differs by `id`, plus two control tests pinning both sides of `closesOpenText` |
| 3 | nit | Recursive `extra_content` merge (D3) | Fixed | L4 D3: `{google:{}}` + `{google:{thought_signature}}` |
| 4 | nit | Missing `format: ""` fixture | Fixed | 3 L2 tests: no signature dropped, with signature kept, `"unknown"` kept |
| 5 | nit | `serve()` leaks the server | Fixed | `servers` array, `afterEach` stops all |
| 6 | nit | Plan §7.3 conflicts with the encrypted branch | Fixed | §7.3 states the encrypted + signature-only exceptions |
| 7 | nit | Docs missing the `none` exception | Fixed | `.env.example`, `README.md`, `src/index.ts`, `docs/architecture.md` |
| 8 | pre_existing | `/thinking` status line says `no field sent` | No code change (D4) | known gap recorded in plan §7.6 |
| 9 | nit | Compare `id` in the same canonical form as `canonicalKey` | Fixed | `sameId` uses `JSON.stringify`; fixture with object `id` |

## 2. Main changes

### Code

- `src/reasoning.ts`
  - `sameId(a, b)` compares `JSON.stringify`; used in the shared `id` rule and the `reasoning.encrypted` branch.
  - `continues`: added `closesOpenText`; a signature-only fragment closes the open text block regardless of `id`, and the block keeps the first `id`.
  - `mergeExtraContent(first, later)`: recursive merge at every depth, first-wins, arrays are leaves, no input mutation.
- `src/provider.ts`
  - Uses `mergeExtraContent` for `tool_calls[].extra_content`; the one-level merge is gone.
- `test/reasoning.coordinator.test.ts`
  - Changed to `type: "function" as const`.
  - `serve()` pushes the server onto an array; `afterEach` stops all of them.
  - Added 16 fixtures (the 13 old tests unchanged → 29 tests): D2 (including two control tests for each side of `closesOpenText`), D3, finding 9, `format: ""`.
- Docs
  - `docs/plan-reasoning.md`: §7.3 (D2, encrypted, object `id`, recursive merge) and §7.6 known gap.
  - `.env.example`, `README.md`, `src/index.ts:53`, `docs/architecture.md`: DeepSeek placeholder at every level except `none`.
  - No change to the `/thinking` output string at `src/index.ts` (D4).

### Pinned behavior

- Text + signature-only fragment carrying a different `id` → **one** detail with the signature, `id` of the first block.
- A `reasoning.encrypted` fragment without `id` arriving after a blob with `id` → a new block.
- Nested `extra_content` is filled at every depth; a value already present is never replaced; arrays are not merged element-wise.
- A `reasoning.text` with `format: ""` counts as Claude default: without a signature it is filtered out, with a signature it is kept.
- Two object/array `id`s with the same JSON content count as the same `id` in both merge and dedupe.

## 3. Evidence

### Typecheck

```
$ bun run typecheck
$ bun check
✓ No type errors in 22 files [57.92ms]
```

### Full suite, 3 runs

| Run | Pass | Skip | Fail | Expect calls | Files | Time |
|---|---|---|---|---|---|---|
| 1 | 650 | 1 | 0 | 192349 | 10 | 136.11s |
| 2 | 650 | 1 | 0 | 192349 | 10 | 136.27s |
| 3 | 650 | 1 | 0 | 192349 | 10 | 136.01s |

Command: `bun test` (exit 0 on all three runs). Total: 651 tests, 10 files.

### By level (filtering `^L1 `…`^L4 ` over the two reasoning files)

| Level | Pass | Fail | Time |
|---|---|---|---|
| L1 contract basics | 8 | 0 | 85ms |
| L2 format and framing | 49 | 0 | 344ms |
| L3 errors and recovery | 8 | 0 | 26ms |
| L4 real-world edges | 25 | 0 | 119ms |

This is the time of the filtered run over `test/reasoning.test.ts` + `test/reasoning.coordinator.test.ts`, not the full suite.

### Mutation check

Eight mutants drawn from the spec; run on copies at `/tmp/mut-r3` and `/tmp/mut-r3b` so the worktree is not touched. Two mutants M7/M8 survived in the first suite of 27 tests; after adding two control fixtures, each mutant fails exactly one test.

| Code | Mutant | Caught by test | Result |
|---|---|---|---|
| M1 | Remove the signature-only exemption: `closesOpenText = false` | L2 D2 "a signature-only fragment with a different id signs the open block…" | Caught (1 fail) |
| M2 | `sameId` uses `===` instead of `JSON.stringify` | L4 finding 9 "two encrypted fragments with structurally equal object ids are one blob" | Caught (1 fail) |
| M3 | `mergeExtraContent` merges only one level | L4 D3 "an empty nested object…", "a nested missing key is filled", "inputs are not mutated…" | Caught (3 fail) |
| M4 | first-wins → last-wins | L4 H2 "a key already set…", L4 D3 "a nested value already set…", "arrays are leaves", two non-object tests, "inputs are not mutated…" | Caught (6 fail) |
| M5 | `mergeExtraContent` mutates the input (`out = first`) | L4 D3 "inputs are not mutated and the result is a new object" | Caught (1 fail) |
| M6 | `keepForReplay` reverts to `d.format == null` | L2 finding 4 "a text block with format \"\" and no signature is dropped" | Caught (1 fail) |
| M7 | Remove `!absent(frag.signature)` from `closesOpenText` | L2 D2 "a text-less, signature-less fragment with a different id does not close the open block" | Caught (1 fail; survived before the fixture) |
| M8 | Remove `absent(frag.text)` from `closesOpenText` | L2 D2 "a text fragment with a signature and a different id starts a new block…" | Caught (1 fail; survived before the fixture) |

**Mutation score: 8/8 = 100%.** No equivalent mutant was counted as a miss.

### Hand-test (§4)

1. Text stream then signature-only with a different `id`: pinned at the merge level by the L2 D2 fixture (not rerun over SSE; the merge fixture is the right place for this logic).
2. Two tool-call chunks `{google:{}}` then `{google:{thought_signature:"ts"}}`: a provider test runs a real SSE, checking both `done.message` and the next-turn request body.
3. `REASONING_FORMAT=deepseek` + `/thinking default`/`none`: the placeholder behavior already has a provider test; the docs have been fixed to match. There is no real router/API key in this session, so no live hand-test.

## 4. PR close conditions

- [x] Implementer finished Groups 1–4.
- [x] Coordinator finished §2 (fixtures, typecheck, plan).
- [x] `bun test` 3 runs: 0 fail.
- [x] `bun run typecheck`: clean.
- [x] Mutation check: 8/8.
- [x] Pushed head `b6c94e5` to `origin/feat/reasoning-effort`.
- [ ] **CI green on the head commit: there are no runs.** The repo has `.github/workflows/ci.yml` but it only runs on `pull_request` or a push to `main`; the branch currently has no PR (`gh pr list --head feat/reasoning-effort --state all` returns `[]`). So CI green cannot be claimed; this is the evidence still missing per CLAUDE.md.
- [ ] The owner manually approves the final head (the commit that updates this report is the head following `b6c94e5`). Not merged; no round 4.

## 5. Known gap (D4)

`/thinking` prints `default (no field sent)` even when `REASONING_FORMAT=deepseek` sends the `reasoning_content` placeholder; the string is locked by the plan and the test, so change both at the same time if needed.

Recorded in `docs/plan-reasoning.md` §7.6; no change to `src/index.ts` or the tests.

## 6. Notes

- Screenshots cannot be produced from this terminal session; the test/typecheck logs above are the text substitute. Pass evidence per CLAUDE.md is therefore **not complete** (missing CI log + images).
- The PR does not exist on GitHub yet, so the "CI green" and "GitHub approval on the head commit" steps cannot be done; the owner needs to open the PR or approve directly per the current process.
- No coordinator test was modified beyond adding fixtures/fixing infrastructure bugs; the 13 old tests keep their expected values.
- After the reviewer's advisory, confirmed that two conjunct mutants of `closesOpenText` survived in the old suite (27/27 pass), added two fixtures and reran everything; the old 6/6 table has been replaced by 8/8.
