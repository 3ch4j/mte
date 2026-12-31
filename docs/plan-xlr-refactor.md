# XLR — staged rebrand, cleanup, and measured refactoring

Finalized staged plan for owner sign-off. Base `47cac43` (MTE). Follow
[review workflow](review-workflow.md) and [architecture](architecture.md)
§§1–7, 8, 10. No git tag or npm release is made during this work.

## Contract

Optimize time and billed quota per independently verified coding task for the
owner. Preserve all 11 built-ins, including help for less capable models.
Fewer tools, files or lines are not success metrics. Keep protocol selection
explicit, with no guessed model tiers or extra classifier calls. Preserve TUI
and print event ordering, exactly one result per tool call (including skipped,
malformed, thrown, or aborted calls), approvals, privacy, trust, project
isolation, persisted data, and recovery. No new runtime dependency. No live
requests without owner consent and a spending cap.

The rename and data migration stay isolated from measured behavior changes:
PR 1–3 are cleanup, baseline, and archival; PR 4 is the breaking `mte` → `xlr`
rename plus the one-time migration script; PR 5 is documentation. Refactoring
and performance work begins only after PR 5, against the frozen baseline.

## Staged PR sequence

| PR | Branch | Head / reference | Scope and status |
| --- | --- | --- | --- |
| 1 | `chore/xlr-cleanup` | `4fd0f86` | Small cleanup only (C1–C3); no behavior changes. |
| 2 | `refactor/xlr-baseline` | `b725056` | Offline deterministic baseline harness and 30-run parity baseline for `47cac43` vs `4fd0f86`. |
| 3 | `docs/archive-cleanup` | `917496b` | Archive six unreferenced planning and incident documents. |
| 4a | `feat/xlr-rebrand` (migration script) | `a027ae1` | Standalone one-time `scripts/migrate-mte-to-xlr.ts` + temp-`HOME` tests (verified on local branch, pending merge). |
| 4b | `feat/xlr-rebrand` (CLI/paths/tests) | `79f8802` | Breaking `mte` → `xlr`, `~/.xlr`, `<cwd>/.xlr`, `XLR_*` rename + post-rebrand 30-run baseline (`-35 B` static prompt delta only; verified on local branch, pending merge). |
| 5 | `docs/xlr-readme` | this PR | Rewritten README, `CHANGELOG.md` `[Unreleased]`, active living docs sync, and this plan (pending owner approval & merge). |

### PR 1 — small cleanup (`chore/xlr-cleanup`, `4fd0f86`)

Freeze `47cac43` as the pre-cleanup reference. Run the same offline fixtures
against that revision and the cleanup head before accepting performance
claims. Limit cleanup to one small PR, not a repository-wide purge; do not
block baseline work on disputed exports.

| Candidate | Decision |
| --- | --- |
| `DEFAULT_TOPICS` (`memory.ts`), `discoverPluginFiles` (`plugins.ts`) | No internal callers reported; deferred because external compatibility is unclear. |
| `formatMcpCatalogIndex` vs `mcpSection` | Keep for now; separate contract review with `test/mcp-lifecycle.test.ts` and verify privacy, URL, and description filtering before any consolidation. |
| `formatToolStart`, `formatToolEnd`, `formatApprovalBlock`, `formatApproval` | Preserve legacy tests and architecture contracts; no deletion in this PR. |
| `pruneToolResults`, `PRUNE_THRESHOLD` | Retain for eval scenarios even if unused by production. |

- [x] C1: Removed only unused import bindings `getActiveProvider` and
  `setProviderModel` in `src/commands.ts` and type `StructuredToolResult` in
  `src/mcp.ts`. Kept `ctx.getActiveProvider()` and imported module
  initialization; verified provider switch/list and MCP tool results.
- [x] C2: Removed write-only `changed` bookkeeping in `src/provider.ts` without
  changing URL query masking or rewriting.
- [x] C3: Replaced the unused catch binding in `src/tools/web.ts` with a bare
  `catch`; retained callback contracts and exports. Deferred `src/term.ts`
  formatting debt.
- [x] Reran the scan, explained retained warnings, and ran `bun run verify:fast`,
  `bun run smoke`, affected tests, and the repository merge gates. No changed
  tool definitions, requests, terminal bytes, error strings, config, or
  weakened tests. Cleanup is not a speed claim.

### PR 2 — offline deterministic baseline (`refactor/xlr-baseline`, `b725056`)

`scripts/bench-baseline.ts` measures frozen revisions on every supported OS
using a local loopback fake HTTP/SSE server, temporary `HOME`/`USERPROFILE`,
an explicit temporary config file, and `--no-env-file`. It never reads
`~/.mte`, a project `.env`, or a real provider endpoint. Default `--runs` is
30; `--entry` targets another checkout; `--json` and `--out` expose the
structured report.

- [x] Replays deterministic chunks covering long no-newline prose, UTF-8 emoji
  split across bytes, fenced code, reasoning, tool calls/results, EOF, and
  cancellation. Records cold vs warm startup, request-sent time, provider wait,
  first visible text delta, first stdout byte, and last flush on a monotonic
  clock; reports p50/p95 separately and keeps provider wait distinct from UI
  lag. Reports output throughput only with real usage.
- [x] Measures serialized bytes separately for static system instructions,
  dynamic context/indexes, tool schemas, and tool results at each protocol
  boundary. Tracks turns, retries, approvals, and repeated reads. Unknown usage
  stays null, never zero; failed attempts are counted in cost per success
  (zero successes means no viable candidate).
- [x] Splits startup and lag boundaries and hardens the report (`b725056`);
  established the 30-run offline parity baseline comparing frozen `47cac43`
  with cleanup head `4fd0f86` (fixture SHA-256, Bun version, OS, git SHA, and
  harness SHA recorded in the report). Later experiments compare against the
  same fixture/methodology and check for drift from the original base.

### PR 3 — archive unreferenced docs (`docs/archive-cleanup`, `917496b`)

- [x] Archived six documents with zero code, test, or documentation references
  under `docs/archive/` with an index README:
  `incident-2026-12-07-main-ci-startup-failure.md`,
  `plan-architecture-sync.md`, `plan-first-release.md`,
  `plan-mte-system-prompt.md`, `plan-stable-ci-timing.md`, and
  `plan-system-prompt-rework.md`.
- [x] Left all other historical `docs/plan-*.md`, `docs/evidence/`, and
  `docs/roadmap.md` completed checkboxes untouched.

### PR 4 — rebrand and one-time migration (`feat/xlr-rebrand`, script head `a027ae1`)

- [x] Breaking rename: CLI and brand `mte` → `xlr`, home data `~/.mte` →
  `~/.xlr`, project-local data `<cwd>/.mte` → `<cwd>/.xlr`, and shell
  environment variables `MTE_*` → `XLR_*`. `xlr` does not read `~/.mte`
  automatically.
- [x] Added standalone one-time migration script
  `scripts/migrate-mte-to-xlr.ts` (head `a027ae1`, including review hardening
  for backup and publish races):
  - [x] Read-only `--dry-run` by default; explicit, separate `--apply`
    (conflicting flags rejected). Dry-run writes nothing and never prints
    provider secret values.
  - [x] Default allowlist: `sessions/`, `memory/`, `privacy.json`.
  - [x] Independent opt-ins: `--include-providers` (`providers.json`, secrets)
    and `--include-agents-md` (`AGENTS.md`, instructions); neither enables the
    other.
  - [x] Hard exclusions requiring manual review, never copied: `trusted.json`,
    `mcp.json`, `mcp-state.json`, `tools/`, `skills/`; unknown top-level items
    are reported excluded.
  - [x] Private backup of selected items only (directories `0700`, files
    `0600` on POSIX; default `~/.mte-backup-<timestamp>` or `--backup-dir`);
    `~/.mte` is only read and kept intact.
  - [x] Rejects symlinks in source, target, backup target/ancestors, and
    entries; validates `privacy.json` before publish; verifies copied files by
    SHA-256 and re-checks the source for changes during copy; refuses to
    overwrite an existing `~/.xlr` (including publish races); staging/partial
    backup cleanup on failure; `--home` and `--help`.
  - [x] Verified with L1–L4 tests covering dry-run/apply, opt-in isolation,
    hard exclusions, SHA-256/modes, corrupt privacy policy, symlink refusal,
    existing/racing target refusal, backup locations, nested trees, and
    one-time apply.

### PR 5 — documentation (`docs/xlr-readme`, this PR)

- [x] Rewrite `README.md` in English for `# xlr` and CLI `xlr`: personal-first,
  general-purpose description; running as `xlr` via `bun install`/`bun start`
  or the `~/.local/bin/xlr -> /path/to/repo/src/index.ts` symlink preserving
  `#!/usr/bin/env -S bun --no-env-file`; migration section; xlr paths; honest
  safety/privacy/device safeguard limits; accurate highlights, router extras,
  custom providers/live catalog, MCP, in-session commands, documentation,
  credits (`fx`), and MIT license. No unmeasured superiority claims.
- [x] Add `CHANGELOG.md` `[Unreleased]` (planned `0.2.0` once rebrand and
  migration guide are finalized; no tag/npm publish) covering the breaking
  rename, migration script, baseline harness, cleanup C1–C3, and docs archival;
  preserve the entire `[0.1.0] - 2026-12-30` section verbatim as history.
- [x] Sync active living docs: `docs/architecture.md` and
  `docs/threat-model-safeguards.md` use `xlr`, `~/.xlr`, `<cwd>/.xlr`, and
  `.xlr-<8 random hex>.tmp`, while preserving historical plan links;
  `docs/plan-*.md`, `docs/evidence/`, and `docs/roadmap.md` are untouched.
- [x] Verify 0 broken relative Markdown links across `README.md` and
  `docs/**/*.md`; run `bun run verify:fast` and
  `./node_modules/.bin/biome format --changed --no-errors-on-unmatched --since=47cac43`;
  commit cleanly on a local branch with no `--no-verify`, push, or merge.

## Post-PR5 — Pi/FreeHand research and refactoring phases

### Research before changing behavior

Pin source revisions of [Pi](https://github.com/earendil-works/pi) and
[FreeHand](https://github.com/microsoft/FreeHand). Trace prompt construction
through provider, tools, context recovery, and first visible text. Record
source paths, what each choice costs, and one hypothesis per experiment. Do not
copy their permissions defaults or assume published scores transfer.

Reuse the PR 2 offline measurement design for every experiment: local fake SSE,
temporary `HOME`/`USERPROFILE`, no project dotenv or real provider, identical
replayed chunks including long prose, split UTF-8, fences, reasoning, tools,
EOF, and cancellation; monotonic timestamps; cold vs warm startup; p50/p95 over
30 runs; provider wait separated from UI lag; throughput only with real usage.
Never log raw project text or credentials.

Measure serialized bytes of instructions, schemas, dynamic indexes, and tool
results separately at each protocol boundary. Track turns, retries, approvals,
and repeated reads. Bytes are not tokens. Keep cache reads/writes, uncached
input, and output separate; unknown usage stays unknown, never zero. Include
failed attempts in cost divided by successes; zero successes means no viable
candidate.

- [ ] Audit all 11 tool definitions with offline malformed-argument and failed
  edit-match fixtures; compare error clarity, retry instructions, and bytes
  without confusing fixture behavior with live model tool selection.
- [ ] Before any paid evaluation, agree 10 representative tasks (navigation,
  compiler fix, multi-file change, regression, long log, recovery) with
  independent expected answers or executable checks. Use the same clean
  fixture, settings, budget, and cache conditions per pair; include one small
  open-weight model and one strong model; alternate A/B order; pilot before
  repeats; report each tier separately. If quality drops, or quota savings
  merely shift cost to extra calls, reject or revise. Small samples are
  directional, not proof. No live requests without owner consent and a
  spending cap.

### Refactor one bottleneck per branch

Start each branch from the last accepted main. Each item needs its own approved
contract and tests before implementation; compare against the same baseline and
the previous accepted slice. No permanent minimal-mode setting. Packaging/release
remains separate until daily use validates results.

1. `refactor/xlr-stream`: inspect `src/provider.ts`, adapters, `index.ts`,
   `md.ts`, and `term.ts`. If line buffering causes latency, prototype
   incremental display of stable text without duplication or broken Markdown,
   preserving final flush and print JSON. No provider throughput claim.
2. `refactor/xlr-context`: `prompt.ts`, `system.md`, `tools/`, `context.ts`.
   First remove only duplicate instruction text; then separately trial compact
   schemas retaining names, validation, examples needed by smaller models, and
   actionable errors. Test exact cache-prefix stability. Only then evaluate
   bounded log excerpts with clear truncation, protected retrieval, and
   invalidation after edits. Never silently suppress errors or facts.
3. `refactor/xlr-runtime`: trace `index.ts`, `runtime.ts`, `commands.ts`, and
   `mcp.ts` for startup work proven unnecessary. Delay only optional work
   without moving checks after use; handle shutdown and stale generations.
   Preserve sequential execution by default. Parallel read-only execution needs
   a separate dependency/order/abort design before experimentation.
4. Extract modules only at tested boundaries with repeated logic or
   independently testable lifecycles. Separate file movement from behavior and
   performance changes.

### Language decisions

Keep TypeScript/Bun for agent, adapters, streams, terminal, policy, config,
tools, and tests. I/O wait and model generation are not reasons to port. Prefer
existing system tools and Bun primitives. Consider Rust only for a measured
CPU-bound operation such as repeated symbol indexing or large-buffer parsing
after a TS comparison. No Python, Go, Rust, or native build toolchain required
for the default CLI. Python only for a separately requested optional integration
needing its ecosystem.

Proposed native gate: profile shows the target consumes at least 20% of
representative local wall time; prototype including startup, IPC, and
serialization improves end-to-end p95 by at least 15% over optimized TS on
repeated fixtures. Require equivalent results, memory data, cancellation, and
cross-platform packaging tests, same privacy limits, and a tested TS fallback.
Otherwise discard the prototype. Thresholds are proposals, not measurements.

## Independent checks and decision record

L1: command, provider, and tool contracts. L2: wire framing, JSON, and terminal
render parity. L3: malformed deltas, timeout, permission denial, missing config,
and abort. L4: PTY long lines, Unicode, large builds, stale file reads, and
multi-turn sessions. The coordinator owns test changes and holdouts. Use
repository merge gates for every implementation PR. For each experiment, record
revision, hypothesis, sample count, pass/fail by model, p50/p95, quota,
limitations, and keep/revert decision. Do not merge an inconclusive optimization
solely for fewer bytes.
