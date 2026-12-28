# Feature and review workflow

## Plan and test ownership

- Start features on a branch off `main`. Before coding, sign off on `docs/plan-<feature>.md`: goal, scope, exact contract and errors, security and edge cases, affected files, and test plan. Consult the relevant section of [architecture.md](architecture.md); changes to the architecture or roadmap require owner sign-off.
- The coordinator designs black-box tests from the plan independently of the implementation. Commit public tests under `L1 ` (contract), `L2 ` (format/framing), `L3 ` (errors/recovery), and `L4 ` (real-world edges); keep holdouts outside the implementation branch. Changes to coordinator-owned tests require agreement. Report holdout failures by contract and symptom without sharing the holdout code until resolved.

## Review

- Verify the exact PR head in a separate worktree. Review the diff and affected regression surface. For every blocker, record a concrete reproduction or trace, file/line, and root cause. Contract violations, security or data loss, state/protocol bugs, crashes, races, flakes, misleading failures, and failing checks block merge. Cosmetic nits do not.
- Fix each blocker at its root, add a regression test, and verify the new head in a clean review worktree. In follow-up rounds, review the new diff and affected regressions; do not re-report resolved findings. Escalate remaining blockers to the owner after three review rounds.

## Merge gate

All checks must pass on the exact current PR head; a new push invalidates prior evidence. Do not merge if any gate is missing, stale, or failing:

- Signed-off plan, in-scope diff, no unresolved blockers, and isolated review.
- Three consecutive clean `bun test` runs, passing independent holdouts, and no unauthorized changes to coordinator tests.
- Mutation checks catch every non-equivalent mutant. Add a test and rerun if one survives.
- `bun run typecheck` and CI are green. Inspect the full test, holdout, typecheck, and CI logs for unresolved skips, warnings, stderr errors, and flakes.
- Publish Pass evidence for that head: process audit, what each test level and holdout checks, logs and inspection notes, test/CI screenshots, counts and durations by level, and a mutation table naming the test that caught each mutant.
