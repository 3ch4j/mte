# CI platform test coverage — issue #76

Coordinator sign-off: approved for implementation on `fix/ci-platform-test-coverage` from `origin/main` at `7fa7c4c`. This plan preserves the merge gates. It does not approve a skip exception or authorize merging [PR #85](https://github.com/bachlongvi/xlr/pull/85).

## Goal and baseline

Run every shared contract on Linux, macOS and Windows. Give each platform-specific contract an explicit owner in the matrix, and fail verification if a required case is missing, skipped or fails. Preserve the existing assertions and keep platform differences visible in the published report.

The [PR #85 run](https://github.com/bachlongvi/xlr/actions/runs/52406525743) at `1d78b3c` reported 2,067 cases per OS. The table counts distinct skipped tests from job logs, excluding the repeated skip summaries. Recompute the inventory on the implementation base and each new head; the figures below are diagnostic only.

| Runner | Skips L1/L2/L3/L4 | Test files and counts |
|---|---|---|
| Ubuntu | 0/0/0/2 | `security` 1, `tools` 1 |
| macOS | 0/0/0/2 | `security` 1, `context-flex` 1 |
| Windows | 1/10/22/29 | `edit` 15, `pr10-e2e` 14, `security` 8, `term` 6, `shell-contract` 3, `simple-ui-e2e`, `memory-v2`, `pr39-impl`, `repl` 2 each; `step6-e2e`, `editable-transcript`, `memory`, `model-flex`, `pr10-ui`, `prompt`, `context-flex`, `print-mode` 1 each |

Local Linux also skipped `test/ui-commands.test.ts` with `NO_COLOR` set. The meter case passed with that variable unset. Exercise color and no-color behavior using isolated fixtures with explicit environment settings. Check root-only permission differences and missing Bash separately from OS differences.

## Implementation slices

1. **Inventory and independent tests first.** Before implementation, record each existing test by normalized repository path, level and full title. For every conditional case, document the behavior, required OS set, reason, and equivalent test IDs where applicable. Review this mapping against the old suite. Keep shared coverage as the default. Changes that drop an ID, narrow OS coverage or replace an assertion require coordinator approval. Keep independent holdouts outside the implementation branch.
2. **Reuse [PR #78](https://github.com/bachlongvi/xlr/pull/78).** Review `23d7559` against the current base before integrating. Coordinate its two affected suites (`test/edit.test.ts`, `test/shell-contract.test.ts`) to avoid duplicate work. Recheck directory junctions and the supported Bun Shell subset on real Windows CI. Retain existing POSIX checks. Junctions cover directory links only. Preserve file-link cases separately; do not claim Windows ACL coverage from mode-bit tests.
3. **Port remaining shared assertions.** Prioritize edit/config/memory/transcript operations and child cleanup. Use temporary homes and files, local Bun subprocesses and observable completion signals. For UI suites, test visible state and submitted events across ConPTY and POSIX; retain byte-level guarantees on compatible terminals. Capture fresh PTY output offsets before each action. Check context timing, search case matching, Git state, print cancellation and MCP shutdown on each applicable runner.
4. **Assign native-only cases.** Preserve POSIX mode, FIFO, signal and Bash behavior on supporting hosts, Linux-only timing fixtures on Linux and Windows path matching on Windows. Use a reviewed manifest and a test registration helper for native suites. Log every out-of-platform ID with its reason and required jobs. Require proof of execution in the matrix. A missing prerequisite on a required runner fails the job. Keep ordinary `bun test` usable on a single host. Never replace a test with an early return, hide a skip in reporter settings or remove a fixture just to lower counts.
5. **CI and reporting.** In `.github/workflows/ci.yml`, verify `actions/checkout@v7.0.1` (Node 24) on all three hosted runners before adopting it. Preserve Bun 1.4.4, frozen install, typecheck, L1–L4, `fail-fast: false`, timeout and the negative unlevelled-test check. Collect a separate JUnit report per OS and level alongside the raw logs; verify Bun's reporter fields with fixtures before wiring the collector. Upload reports even on failure, preserve exit codes, and require a final coverage check for every matrix job. No new runtime dependencies or changes to `src/`, Flex Providers, architecture, roadmap or merge rules.

## Coverage check contract

- Proposed `scripts/check-platform-coverage.ts`: accept the reviewed manifest, expected commit SHA and report directory. Use the same checked-out SHA in every job, including GitHub's PR merge-ref case. Record OS, level, SHA, test ID and result. Normalize path separators and CRLF; preserve titles and disambiguate duplicate titles by stable IDs. Do not infer success from aggregate counts or a previous run's artifacts.
- Print counts and durations by OS and level plus all native allocations. Exit 0 only when all twelve reports are present and every required ID passed exactly once per required OS. Exit 1 with `coverage: <reason> [<os>/<level>] <id-or-file>` for missing, stale, malformed or duplicate reports; unknown, missing, duplicate, failed, skipped or unlevelled cases; or a contract assigned to zero runners. Exit 2 with `coverage: invalid arguments` for invalid invocation. Never include raw environment values or test payloads in diagnostics.
- Keep the complete expected inventory independent of runtime registration so a deleted test or a condition excluding all runners fails verification. Use a single reviewed mapping for split/renamed tests. Keep raw CI output available for manual inspection. Cancellation, incomplete uploads and missing jobs block merge.

## Verification and release

| Level | Checks |
|---|---|
| L1 | Shared and native cases with a complete three-OS report set; compare expected IDs and durations. |
| L2 | Windows paths, Unicode, CRLF, escaped titles, repeated suite names and multiple levels. |
| L3 | Missing or corrupt reports, stale SHA, skipped/failed cases, duplicate IDs, deleted tests and empty platform assignments. |
| L4 | Real three-OS jobs, case-sensitive and insensitive filesystems, terminal redraws, delayed processes, absent prerequisites and cancellation. |

Mutation targets: remove a required test, omit one runner, misroute a native case, double-count a retry, swap the SHA, turn a skip into a pass, and drop a subprocess assertion. Require detection of every non-equivalent mutant. Collect independent holdouts, three consecutive `bun test` runs, `bun run typecheck`, full CI and local log review, screenshots, metrics, mutation table and process audit per [review workflow](review-workflow.md). Any unresolved skip, warning, flake, missing evidence or unverified platform blocks release.

Keep #85 unchanged during this work. Once the CI change passes and lands, update #85 from `main`, repeat verification on its new head and publish fresh evidence. Address the earlier holdout provenance gap explicitly; a later test cannot establish that it was designed before the original implementation.
