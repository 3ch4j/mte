# Evidence Index

This directory documents where merge-gate evidence lives for `xlr` and how exact-head Pass evidence should be published and linked for future pull requests.

## Current status

The repository does **not** store historical 3× `bun test` transcripts, hidden-test logs, screenshots, or mutation tables for PRs #66–#70 in git. The only pre-existing in-tree evidence report is [`../results-reasoning-refactor.html`](../results-reasoning-refactor.html) (paired with [`../review-reasoning-refactor.md`](../review-reasoning-refactor.md)) from an earlier refactor.

Historical entries below record **verifiable GitHub PR/CI links** and distinguish them from unverified or missing in-repo artifacts. Do not interpret this index as retroactively certifying historical PRs as `PASS` under every current [`docs/review-workflow.md`](../review-workflow.md) merge gate.

### CI gates from PR #86 and PR #87 onward

Starting with PR #86 and PR #87, CI enforces additional merge gates on Linux, macOS, and Windows: exact-SHA JUnit platform coverage verified by [`scripts/check-platform-coverage.ts`](../../scripts/check-platform-coverage.ts) against [`test/platform-manifest.json`](../../test/platform-manifest.json), Biome lint/format checks, repository policy checks (`bun run check:policy`), security gates (Gitleaks secret scan and `bun audit`), and the out-of-repo CLI smoke test (`bun run smoke`).

## Historical PR index (#66–#70)

| PR | Title | PR head SHA | Merge commit SHA | Merged at (UTC) | GitHub Actions CI | In-repo Pass evidence |
| --- | --- | --- | --- | --- | --- | --- |
| [#66](https://github.com/bachlongvi/xlr/pull/66) | `fix(reasoning): key signed text by signature, collapse piecewise repeats, retry on unsupported fields (#19, #20, #23)` | `7f6aa344d8c02413ed358c1877c4baef93b8eb54` | `61d9f1503501d9e7e86862403ec8b0a761fea546` | 2026-12-24T17:25:41Z | [Run 51631197672](https://github.com/bachlongvi/xlr/actions/runs/51631197672) — ubuntu/windows/macos reported `SUCCESS` | Missing / not committed in repo |
| [#67](https://github.com/bachlongvi/xlr/pull/67) | `fix(shell): use real bash on POSIX and document Bun Shell subset elsewhere (#17)` | `5ad7a0fe6dc49a440136a5938551b4318c94cc71` | `60a58c76b7db31f7474f79788bd15df636b7ecc3` | 2026-12-24T17:14:11Z | [Run 51631204834](https://github.com/bachlongvi/xlr/actions/runs/51631204834) — ubuntu/windows/macos reported `SUCCESS` | Missing / not committed in repo |
| [#68](https://github.com/bachlongvi/xlr/pull/68) | `fix(ui): word-wrap blockRows/wrap, exact resize reflow wipe, faster single-cluster edit (#16, #22)` | `7d436c613018c98125b8a11f7e475f12c86d3811` | `905b454b462057e9ab71b2340219b93cff0b0e2d` | 2026-12-24T17:28:32Z | [Run 51631211733](https://github.com/bachlongvi/xlr/actions/runs/51631211733) — ubuntu/windows/macos reported `SUCCESS` | Missing / not committed in repo |
| [#69](https://github.com/bachlongvi/xlr/pull/69) | `fix(protocol): harden adapters, reasoning recovery, mcp framing, and session compaction` | `b6c07906be249d23d00cc9529bace8728591d510` | `87d6fd8c9a35b7dab54ef9adc5a7cc31166c19a2` | 2026-12-25T17:19:00Z | [Run 51816948125](https://github.com/bachlongvi/xlr/actions/runs/51816948125) — ubuntu/windows/macos reported `SUCCESS` | Missing / not committed in repo |
| [#70](https://github.com/bachlongvi/xlr/pull/70) | `fix(security): harden filesystem, git, transcript, network, trust, mcp, and shell boundaries` | `e437ed947a31e9b4b9b5f19fb55f1caa6a936e8e` | `47690d0c3e94ca79464b45b724ce8d2bb2b76fb8` | 2026-12-26T16:17:02Z | [Run 51960697463](https://github.com/bachlongvi/xlr/actions/runs/51960697463) — ubuntu/windows/macos reported `SUCCESS` | Missing / not committed in repo |

### Notes and gaps

- **PR bodies vs verified logs:** PR #70's body records local typecheck, focused test, mutation, and hidden-holdout summaries, while full 3× `bun test` transcripts, screenshots, and raw hidden-test logs are not committed under `docs/`.
- **Platform skips in CI:** GitHub Actions `SUCCESS` indicates exit code `0`, not zero skipped tests. Baseline CI on `main` (`47690d0`) passed on all three operating systems while reporting platform-conditional skips (see [#76](https://github.com/bachlongvi/xlr/issues/76)). Always inspect the full CI job logs when evaluating the merge gate in [`docs/review-workflow.md`](../review-workflow.md).
- **Uncommitted / unavailable records:** No missing historical logs are reconstructed or fabricated here.

## Publishing exact-head Pass evidence for future PRs

Per [`docs/review-workflow.md`](../review-workflow.md), every mergeable PR requires a Pass evidence artifact for the **exact current head commit** (any new push invalidates previous results). Store or link each artifact cleanly:

1. Create a folder or file keyed by PR and short SHA (for example, `docs/evidence/pr-<n>-<sha>.md` or link an immutable published artifact from the PR body).
2. Include all required sections from [`docs/review-workflow.md`](../review-workflow.md):
   - **Process audit (coordinator):** sign-off date/link for `docs/plan-<feature>.md`, scope check, confirmation that coordinator tests were not tampered with, isolated reviewer worktree path/SHA, hidden-test result, and zero remaining blocking bugs.
   - **Problem statement:** what `L1`–`L4` and hidden holdouts verify and why.
   - **Logs & log inspection:** results of 3 consecutive `bun test` runs, hidden holdout tests, `bun run typecheck`, and the 3-OS GitHub Actions run URL for the exact head SHA — including explicit skip/warning/stderr findings.
   - **Screenshots:** images of the test and CI runs (or explicit link if hosted as an artifact).
   - **Metrics:** pass/fail/skip counts and duration per level (including hidden tests) and mutation score.
   - **Detailed measurement table:** one row per non-equivalent mutant, naming the test that caught it.
3. Link the Pass evidence artifact from the PR description and add a row to the table above once merged.
4. Keep the current merge gates unchanged; this index does not waive [`docs/review-workflow.md`](../review-workflow.md)'s exact-head, clean-run, signed-off plan, or published Pass evidence requirements.
