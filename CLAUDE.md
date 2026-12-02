# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Status

Being built in roadmap order. Design docs: `docs/architecture.md`, `docs/roadmap.md` (both in Vietnamese). The roadmap checkboxes are the source of truth for which modules exist; tick a box in the PR that builds it. The entry point is `src/index.ts` (the `mte` bin; run `bun link` once, then `mte` from any project). Build in roadmap order: each step must run and be hand-testable before the next. Read the matching section of `docs/architecture.md` before building a module.

## What this is

A minimal terminal coding agent harness in TypeScript on Bun, talking to any OpenAI-compatible `/v1/chat/completions` endpoint. Config belongs to mte, not the project: it is read from mte's own `.env` (created by the first-run setup; `--config <file>` overrides; see `.env.example`), never from the cwd `.env` or `process.env`.

## Conventions

- Bun APIs (`Bun.file`, `Bun.write`, `Bun.spawn`, `$`) over `fs`/`child_process`.
- No dependencies beyond Bun and git; no provider SDKs; no classes or extra abstraction. One file, one job.
- Provider speaks only `/v1/chat/completions` with `stream: true`, and only the subset every router understands: roles `system`/`user`/`assistant`/`tool`, `tools` as `{ type: "function", function }`, `max_tokens` (not `max_completion_tokens`), no `response_format` or `parallel_tool_calls`.
- The loop (`agent.ts`) never prints; all output goes through `onEvent` (`AgentEvent`). UI and loop meet only via `onEvent` / `approve`.
- Every `tool_call` gets exactly one tool result, including skipped, aborted, invalid-JSON and thrown-error cases. Missing results make the API reject the next request.
- Tests (`bun test`) use a fake provider and a fake SSE server; never call a real router.

## Feature workflow (owner's standing rules)

**Reviews.** The owner runs `/simplify` and `/code-review` personally, when and how they choose. Claude sessions never run them, and they are not a merge gate. Work is done directly in the session; there is no fixed coordinator/implementer split.

1. **Branch**: every new feature starts on its own branch off `main`.
2. **After implementing**: open the PR and say it is ready; the owner reviews it if they want to, under the review rules below.
3. **Review rounds**: at most 3 review rounds per PR; round 1 is the PR's first review. If bugs remain after round 3, stop and report to the owner to discuss a fix together. Do not start a round 4.
4. **Review scope**: review only the new diff since the previous round, not the whole branch again.
5. **No repeats**: never re-report a bug already reported in an earlier round.
6. **Fixing**: group bugs by type and pin down the affected area before changing code. Fix from that small area outward, keeping the logic consistent with the surrounding module and then the whole repo. No one-off patches.
7. **Merge**: the only gate is complete pass evidence (below): logs, screenshots, metrics and the mutant table for the PR's head commit, with CI green and every test passing. Once it is published, Claude merges into `main` itself (`gh pr merge <n> --squash`) without asking the owner. This is standing permission. If CI is missing or red on the head commit, any test fails, or any evidence item is missing, do not merge.

## Test and evidence standard (owner's standing rules)

**Tests come in levels.** Each PR's tests are grouped `describe("L1 …")`, `L2`, `L3`, `L4`, and each level is harder and checks more logic than the one before:
- **L1 contract basics**: the happy path the plan promises.
- **L2 format and framing**: how input really arrives (split chunks, CRLF, multi-byte UTF-8 cut across chunks, optional fields).
- **L3 errors and recovery**: every failure the plan names, and that its message is useful.
- **L4 real-world edges**: what real routers and users actually send (usage-only chunks, missing ids, abort mid-stream, repeated calls).

**Grading the tests.** Before claiming a pass, grade the tests, not only the code:
- Read each test's logic and expected values against the spec.
- Run a mutation check with bugs drawn from the spec and from real router behavior, not from reading the implementation.
- Every non-equivalent mutant must be caught. A miss means the suite has a gap: add a test, then rerun.

**Pass evidence.** Publish it as an artifact before merging. It must contain:
- **Problem statement**: what each level checks and why.
- **Logs**: `bun test` run 3 times, `bun run typecheck`, and the CI run log for the head commit.
- **Screenshots**: images of the test and CI runs.
- **Metrics**: pass/fail and duration per level, plus the mutation score.
- **Detailed measurement table**: one row per mutant, with which test caught it.
