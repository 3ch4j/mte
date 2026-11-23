# Results of the review round 1 fixes: reasoning PR (`/thinking`)

> Date: 2026-11-23. Branch `feat/reasoning-effort`, base before the fix `6a9c064`. G1 is settled: reasoning-only
> rebase onto `main`, the branch no longer has a web diff.
> Target review: `ad7a87c`. After the rebase, the black-box fixture baseline is `d297547` (the rebased version of `ad7a87c`).
> Sources: `docs/fix-reasoning-r1.md` (owner settled A1/A2/C1), cross-checked against `docs/plan-reasoning.md`.
> Status: the implementer has finished the code, the docs and the regression tests. There is no coordinator black-box
> suite yet, no mutation score, no hand-test §10, no pass evidence and no review round 2.

## 1. Summary of fixed bugs

| Bug | Severity | Fix | Caught by test |
|---|---|---|---|
| A1 | important | `canonicalKey` uses `text` when it is a **non-empty** string, otherwise `signature`; an empty string is never a key, for every type | `keeps each empty-text signed block in its own turn`; `dedupes two turns by text first…`; `drops a summary whose summary is the empty string` |
| A2 | important | Drops `reasoning` only when the **original** `reasoning_details` array is non-empty and sanitize filters everything out. `reasoning_content` is never dropped. An original `[]` array keeps every string | `keeps both strings when the original reasoning_details was []`; `drops reasoning but never reasoning_content when all details were filtered` |
| A3 | nit | The key is `JSON.stringify([type, id])` instead of a prefixed string | `never confuses a text prefix with a signature` |
| B1 | important | Table-driven merge (`BODY` + `continues`): an encrypted fragment with the same `id` but no `data` still continues; `signature`/`format`/`id` are filled for every type | `an encrypted fragment with the same id but no data continues the blob…`; `a later summary fragment fills the id…` |
| B2 | important | `isObj(extra_content)` then `??=`; the first value wins, arrays are dropped | `a split tool call keeps the first extra_content…`; `extra_content: [] is not an object…` |
| C1 | important | `outboundMessages`: DeepSeek placeholder when `format === "deepseek" && hasTools && level !== "none"`, including `default`/unset | `DeepSeek placeholder covers default and unset effort…` |
| D1-D4 | nit | Removed `thinkingOn`, `sawDetails`, `as unknown as AssistantMessage[]`, `as Format`; added `outboundMessages`, `EFFORTS`, `isEffort`; the `/thinking` handler prints the state in one go | `isEffort accepts every allowlisted level…`; typecheck |
| F | nit | Comments in `ui.ts`, `architecture.md` (`Three commands`, invariant moved to §6, reasoning exception), `CLAUDE.md`, `README.md`, the A2 comment in `reasoning.ts` | — |

No expected value of any old test was changed.

## 2. Changed files

- `src/reasoning.ts`: exported `isObj`; `EFFORTS`/`isEffort`; table-driven `mergeReasoningDetails`; new `canonicalKey`; `sanitizeReasoningForReplay` per A2; `outboundMessages`.
- `src/provider.ts`: uses `outboundMessages`; `extra_content` first-wins; `details: Detail[] | undefined` instead of `sawDetails`; emits `reasoning_details` via `details &&`.
- `src/index.ts`: `loadConfig` narrowed with a type guard, drops `as Format`; the `/thinking` handler uses `isEffort`/`EFFORTS`.
- `src/ui.ts`: `routeInput` comment adds `/thinking`.
- `README.md`: DeepSeek placeholder rule "every level except `none`".
- `docs/architecture.md`: `Three commands`; new outbound rules; the pruning invariant moved to §6; reasoning exception to the "common part" rule.
- `CLAUDE.md`: reasoning exception to the provider-subset rule.
- `test/reasoning.test.ts`: 12 implementer-owned regression tests for A1/A2/A3/B1/B2/C1 and `isEffort`.

## 3. New tests

1. `isEffort accepts every allowlisted level plus default, and EFFORTS lists them all`
2. `an encrypted fragment with the same id but no data continues the blob and only fills its format`
3. `a later summary fragment fills the id the earlier one did not carry`
4. `DeepSeek placeholder covers default and unset effort, but never none and never a run without tools`
5. `OpenRouter replay sanitize keeps each empty-text signed block in its own turn`
6. `OpenRouter replay sanitize dedupes two turns by text first, as the SDK does, even with different signatures`
7. `OpenRouter replay sanitize drops a summary whose summary is the empty string`
8. `OpenRouter replay sanitize keeps both strings when the original reasoning_details was []`
9. `OpenRouter replay sanitize drops reasoning but never reasoning_content when all details were filtered`
10. `OpenRouter replay sanitize never confuses a text prefix with a signature`
11. `a split tool call keeps the first extra_content when a later fragment sends {}`
12. `extra_content: [] is not an object and is never attached to a tool call`

## 4. Run evidence

`bun run typecheck`:

```text
$ bun check
✓ No type errors in 21 files [60.82ms]
```

`bun test` (full suite), 3 runs in a row:

| Run | Pass | Skip | Fail | `expect()` | Time |
|---|---|---|---|---|---|
| 1 | 621 | 1 | 0 | 192307 | 136.69s |
| 2 | 621 | 1 | 0 | 192307 | 136.47s |
| 3 | 621 | 1 | 0 | 192307 | 136.54s |

622 tests across 9 files each time.

Hand-test of `/thinking` in line mode (config `REASONING_FORMAT=deepseek`, `REASONING_EFFORT=low`, stdin is a pipe,
lines 0.5s apart so they are not merged into one block):

```text
thinking: deepseek · low
thinking: deepseek · high
thinking: unknown level "hgih" (use default|none|minimal|low|medium|high|xhigh|max)
thinking: deepseek · none
thinking: deepseek · none
exit=0
```

The value `hgih` is rejected and the previous level is kept; no model request is made.

## 5. Static checks

- `sawDetails`, `thinkingOn`, `as Format` are no longer in `src`.
- `as unknown as AssistantMessage[]` is no longer in `provider.ts` (`src/term.ts` has an old `as unknown as`, out of scope).
- No second effort allowlist remains in `index.ts`: only `EFFORTS`/`isEffort` from `reasoning.ts`.
- The pruning invariant is only in `docs/architecture.md` §6.
- `README.md` states the placeholder at "every level except `none` (including `default`/unset)".

## 6. Not done / hand-off

- **Coordinator:** black-box suite `test/reasoning.coordinator.test.ts`; confirm that each §2 fixture fails on `d297547`
  (the rebased version of `ad7a87c`) and passes after the fix; a 100% mutation score on the mutants from the fix doc and plan §9.
- **Merge gate:** G1 is settled (reasoning-only rebase onto `main`; the branch no longer has a web diff). G3 is recorded at `6a9c064`:
  step 2b is ticked; the PR merges only after hand-test §10.
- **Hand-test §10** with a real router: OpenRouter + Claude (A1), DeepSeek direct `/thinking none` → tool →
  `/thinking default` → tool (C1), DeepSeek via OpenRouter + tool round (A2). No request is answered with 400.
- **Review round 2** on the new diff only; if anything important remains after round 3, stop and report to the owner.
- **Pass-evidence artifact** per CLAUDE.md, then owner approval on the head commit.
