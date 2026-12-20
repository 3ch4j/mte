# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Status

Being built in roadmap order. Design docs: `docs/architecture.md`, `docs/roadmap.md` (both in English). The roadmap checkboxes are the source of truth for which modules exist; tick a box in the PR that builds it. The entry point is `src/index.ts` (the `mte` bin; run `bun link` once, then `mte` from any project). Build in roadmap order: each step must run and be hand-testable before the next. Read the matching section of `docs/architecture.md` before building a module.

## What this is

A minimal terminal coding agent harness in TypeScript on Bun, talking to any OpenAI-compatible `/v1/chat/completions` endpoint. Config belongs to mte, not the project: it is read from mte's own `.env` (created by the first-run setup; `--config <file>` overrides; see `.env.example`), never from the cwd `.env` or `process.env`.

## Conventions

- Bun APIs (`Bun.file`, `Bun.write`, `Bun.spawn`, `$`) over `fs`/`child_process`.
- No dependencies beyond Bun and git; no provider SDKs; no classes or extra abstraction. One file, one job.
- Provider speaks four fixed protocols, selected per profile (`ProviderProfile.protocol`, default `chat-completions`; no per-model auto-routing and no model-name inspection): OpenAI-compatible `POST /chat/completions`, OpenAI `POST /responses` (strictly stateless), Anthropic `POST /messages`, and Gemini native `:streamGenerateContent`. All stream, share one `lines()`/timeout/abort transport in `provider.ts`, and use `GET /models` for the model list (`listModels`, which returns every model the router lists: no item or page cap, plus the optional `contextWindow` that `extractContextWindow` reads from the same response; Gemini's `{ models: [...] }` catalog and `nextPageToken` are supported). `chat-completions` uses only the subset every router understands: roles `system`/`user`/`assistant`/`tool`, `tools` as `{ type: "function", function }`, `max_tokens` (not `max_completion_tokens`), no `response_format` or `parallel_tool_calls`; native adapters own their own wire shapes under `src/adapters/`. Reasoning fields (`reasoning`, `reasoning_content`, `reasoning_details`, `tool_calls[].extra_content`) are a deliberate exception: opaque vendor data, echoed back when a router sends them, with `reasoning_details` passed through the replay sanitize in `reasoning.ts` first (plan §7.5). Native protocols store their opaque blocks on `AssistantMessage.native_reasoning` and replay them only to the same protocol. The opt-in thinking request keys are the other exception: sent only when a level other than `default` is set — `reasoning_effort`/`thinking`/`reasoning: { effort }` for chat formats, `adaptive`+`output_config.effort` (Anthropic), `reasoning.effort`+encrypted reasoning (Responses), `thinkingLevel` (Gemini) (architecture §1). `MODEL` is optional: `/model` (or the startup picker) selects one, `saveModelToEnv` writes the `MODEL=` line in mte's own `.env`, and an empty model is refused before any request (architecture §1, §8). `CONTEXT_WINDOW` in `.env` is an optional hard override; unset, the context budget follows the selected model's `/models` metadata (`router`) and falls back to `128_000` (`default`), and `/context` inspects, overrides or resets it for the session (architecture §6, §8).
- Router extras are the deliberate exception to the common-subset rule: `.env` `EXTRA_HEADERS`/`EXTRA_BODY` (env/`--config` mode only) and `providers.json` `headers`/`extraBody` (profile mode only) may add HTTP headers or top-level request-body keys across all four protocols. Each adapter merges `defaults → extraBody → thinking/reasoning`, where `null` deletes a default key; `model`, `messages`, `tools` and `stream` (plus `system` on `anthropic`, `input`/`store`/`instructions` on `responses`, and `contents`/`systemInstruction` on `gemini`) stay owned by mte and are refused at validation/parse time as well as skipped defensively. Profile mode ignores the `.env` extras.
- The loop (`agent.ts`) never prints; all output goes through `onEvent` (`AgentEvent`). UI and loop meet only via `onEvent` / `approve`.
- Every `tool_call` gets exactly one tool result, including skipped, aborted, invalid-JSON and thrown-error cases. Missing results make the API reject the next request.
- Tests (`bun test`) use a fake provider and a fake SSE server; never call a real router.

## Feature workflow (owner's standing rules)

**North star & delegated direction.** The goal is to make `mte` the best, most optimal **minimal coding agent harness** possible — lean, zero-dependency beyond Bun and `git`, rock-solid in real-world use, and clean to maintain. The owner grants the **Coordinator** standing decision authority to decide what to build, refactor, or harden next, resolve open spec/design decisions (including defaults, scope, and `omp` invocation flags), and keep `docs/architecture.md`, `docs/roadmap.md`, and this file synchronized when optimal. The Coordinator still writes a complete `docs/plan-<feature>.md` before implementation begins, delegates coding to the default implementer (`omp`), and enforces every review, test, mutation, log-inspection, and merge gate below with zero exceptions.

**Plan and spec first (features).** No feature implementation starts until a written plan is finalized in `docs/plan-<feature>.md`. A chat discussion or idea in a message is **not** a spec. The plan must state: the goal, what is out of scope, the exact contract (inputs, outputs, error messages), config/security/edge cases, the files and slices, the test plan, and any resolved design decisions. Under the owner's standing mandate above, the Coordinator writes and signs off on feature plans (escalating to the owner only when genuinely ambiguous or high-risk), then hands the finalized spec to the implementer. The implementer may push back on the plan before starting, but must not begin coding before the spec is written.

**Roles & isolated workspaces.** The owner, coordinator, implementer, and any reviewers work with strict separation:
- **Owner**: sets the north star and standing rules; delegates autonomous direction and optimal decision-making to the coordinator.
- **Coordinator**: owns product/engineering direction toward the minimal-harness north star, decides optimal designs and defaults, writes and finalizes each PR's `docs/plan-<feature>.md`, delegates implementation to the default implementer (`omp`), writes the independent public and hidden tests, runs strict bug hunting and log inspection, audits the workflow process, triages findings by severity, and merges when all gates pass. Listens to implementer pushback and solves problems together rather than only issuing orders.
- **Implementer (default: `omp` with the owner's configured modes)**: works in its own branch/worktree, writes the code, opens the PR, and fixes all blocking bugs. If a plan, test, or finding looks wrong, it says so to the coordinator instead of following it silently.
- **Isolated reviewer workspaces**: every reviewer (including the coordinator when verifying, and any dedicated review session) **must** operate in its own separate git worktree/workspace checked out to the PR's exact head commit — never sharing the implementer's working tree or local state.
- **Independent & hidden tests**: the coordinator writes tests black-box from `docs/plan-<feature>.md` without reading the implementation:
  - **Public tests (`L1`–`L4`)**: committed to the PR. The implementer makes them pass and never edits or deletes a coordinator test on their own; any disputed test is changed only by agreement.
  - **Hidden tests (holdout)**: kept outside the PR branch in the coordinator's isolated workspace while the implementer codes, and executed against the PR head commit once ready to catch overfitting/hardcoding. If a hidden test fails, report the contract violation and symptom to the implementer without leaking the hidden test code until resolved.
- Disagreements neither side can settle go to the owner.

**Bug severity triage.**
- **Blocking (must-fix)**: spec/contract violations, crashes or unhandled exceptions, data loss/corruption, security issues, protocol/streaming/state bugs, race conditions, flaky tests, CI/typecheck failures, silent error swallowing, or misleading error messages.
- **Non-blocking (ignore)**: trivial or low-impact bugs, cosmetic style, minor naming, and nitpicks. Do not block merge or spend review rounds on these.

1. **Branch**: every new feature starts on its own branch off `main`.
2. **After implementing**: the implementer opens the PR and tells the coordinator it is ready. The coordinator verifies it in an isolated workspace without waiting for the owner.
3. **Strict bug finding**: actively try to break the implementation against the spec and real-world edge cases (adversarial inputs, boundaries, partial/interrupted streams, error paths, state transitions) in an isolated reviewer workspace. Every reported blocking bug must include a concrete reproduction or trace, exact file/line, and root cause.
4. **Review rounds & scope**: at most 3 review rounds per PR; round 1 is the PR's first review. Review only the new diff and regression surface since the previous round. If blocking bugs remain after round 3, stop and escalate to the owner.
5. **No repeats**: never re-report a bug that was already reported in an earlier round — once a bug has been raised and addressed, do not bring it up again in later rounds.
6. **Strict grouped bug fixing**: group blocking bugs by type and root cause, and pin down the affected area before editing. Fix the **root cause** outward so logic stays consistent with the surrounding module and the whole repo — **no band-aid patches** or test-specific special cases. Every blocking bug fix must add a regression test for the root cause and be re-verified in a clean reviewer workspace on the new head commit.
7. **Merge (hard automated gate — zero exceptions)**: the coordinator has standing permission to merge feature PRs (`gh pr merge <n> --squash`) without asking the owner **only if every single condition below passes on the PR's exact current head commit**. Any new push invalidates prior results and requires re-verifying from scratch. **If even one condition is missing, pending, stale, or failed, DO NOT MERGE** (no waivers, no "fix in follow-up"):
   - **Signed-off plan & scope**: `docs/plan-<feature>.md` was signed off before coding and the diff stays within plan; no unapproved edits to `docs/architecture.md`, `docs/roadmap.md`, or this file (those always require explicit owner sign-off before merge).
   - **Zero blocking bugs**: every blocking finding is fixed at the root cause with a regression test and re-verified on the current head commit.
   - **Isolated workspace verification**: every reviewer (including the coordinator) verified the exact head commit in its own separate git worktree/workspace.
   - **All tests green (no tampering)**: `bun test` passes 3 consecutive runs (zero failures, zero flakes, no unauthorized edits/deletions to coordinator tests) **and** all hidden holdout tests pass on the head commit.
   - **100% non-equivalent mutants caught**: zero surviving non-equivalent mutants in the mutation check.
   - **Typecheck & CI green**: `bun run typecheck` passes and CI is present and green on the exact head commit (not pending, missing, skipped, or from an older commit).
   - **Logs clean on deep inspection**: full logs of 3x `bun test`, hidden tests, `bun run typecheck`, and CI are inspected with zero unresolved anomalies (no skipped tests, unexpected warnings, stderr errors, swallowed exceptions, or flakiness).
   - **Complete Pass evidence & process audit**: the Pass evidence artifact is published for the current head commit with every required section complete and the coordinator's process audit marked PASS.

## Test and evidence standard (owner's standing rules)

**Tests come in levels.** Each PR's coordinator tests are grouped `describe("L1 …")`, `L2`, `L3`, `L4` (plus hidden holdout tests), and each level is harder and checks more logic than the one before:
- **L1 contract basics**: the happy path the plan promises.
- **L2 format and framing**: how input really arrives (split chunks, CRLF, multi-byte UTF-8 cut across chunks, optional fields).
- **L3 errors and recovery**: every failure the plan names, and that its message is useful.
- **L4 real-world edges**: what real routers and users actually send (usage-only chunks, missing ids, abort mid-stream, repeated calls).
- **Hidden holdout tests**: extra black-box edge/contract cases kept outside the PR branch during implementation to verify generality.

**Grading the tests.** Before claiming a pass, the coordinator grades its own tests, not only the code:
- Read each test's logic and expected values against the spec.
- Run a mutation check with bugs drawn from the spec and from real router behavior, not from reading the implementation.
- Every non-equivalent mutant must be caught. A miss means the suite has a gap: add a test, then rerun.

**Deep log inspection.** Exit code `0` is not enough. The coordinator must read the full logs of all 3 `bun test` runs, hidden tests, `bun run typecheck`, and the CI run on the head commit — checking for skipped tests, unexpected warnings, stderr noise, swallowed errors, or timing/flakiness anomalies.

**Pass evidence.** Publish it as an artifact before merging. It must contain:
- **Process audit (coordinator)**: explicit check that `docs/plan-<feature>.md` was signed off before coding, implementation stayed in scope, coordinator tests were not tampered with, every reviewer ran in an isolated workspace, hidden tests passed, and zero blocking bugs remain (noting any non-blocking nits skipped).
- **Problem statement**: what each level (`L1`–`L4` + hidden) checks and why.
- **Logs & log inspection**: `bun test` run 3 times, hidden tests, `bun run typecheck`, the CI run log for the head commit, and the coordinator's log-inspection findings.
- **Screenshots**: images of the test and CI runs.
- **Metrics**: pass/fail and duration per level (including hidden tests), plus the mutation score.
- **Detailed measurement table**: one row per mutant, with which test caught it.
