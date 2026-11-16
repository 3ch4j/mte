# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Status

Being built in roadmap order. Design docs: `docs/architecture.md`, `docs/roadmap.md` (both in Vietnamese). The roadmap checkboxes are the source of truth for which modules exist; tick a box in the PR that builds it. Root `index.ts` is the Bun init placeholder; the real entry point is planned at `src/index.ts`. Build in roadmap order: each step must run and be hand-testable before the next. Read the matching section of `docs/architecture.md` before building a module.

## What this is

A minimal terminal coding agent harness in TypeScript on Bun, talking to any OpenAI-compatible `/v1/chat/completions` endpoint. Config via `.env` (see `.env.example`).

## Conventions

- Bun APIs (`Bun.file`, `Bun.write`, `Bun.spawn`, `$`) over `fs`/`child_process`.
- No dependencies beyond Bun and git; no provider SDKs; no classes or extra abstraction. One file, one job.
- Provider speaks only `/v1/chat/completions` with `stream: true`, and only the subset every router understands: roles `system`/`user`/`assistant`/`tool`, `tools` as `{ type: "function", function }`, `max_tokens` (not `max_completion_tokens`), no `response_format` or `parallel_tool_calls`.
- The loop (`agent.ts`) never prints; all output goes through `onEvent` (`AgentEvent`). UI and loop meet only via `onEvent` / `approve`.
- Every `tool_call` gets exactly one tool result, including skipped, aborted, invalid-JSON and thrown-error cases. Missing results make the API reject the next request.
- Tests (`bun test`) use a fake provider and a fake SSE server; never call a real router.

## Feature workflow (owner's standing rules)

**Roles.** The owner and two Claude sessions work together:
- **Owner**: runs `/simplify` and `/code-review` personally. Claude sessions never run them.
- **Coordinator**: plans each PR, hands the plan to the implementer, writes the unit tests, triages the owner's review findings (valid vs. conflicting with a design decision, grouped by type), and gives feedback as a senior dev. It listens to the implementer's pushback and solves problems together with them, rather than only issuing orders.
- **Implementer** (a session in herdr): writes the code on the feature branch, opens the PR, and fixes review findings. If a plan, a test or a finding looks wrong, it says so to the coordinator instead of following it silently.
- **Independent tests**: the coordinator writes each PR's unit tests black-box, from the plan's contract, without reading the implementation. The implementer makes them pass and never edits or deletes a coordinator test on their own. A test either side thinks is wrong gets discussed and changed by agreement.
- Disagreements neither side can settle go to the owner.

1. **Branch**: every new feature starts on its own branch off `main`.
2. **After implementing**: the implementer tells the coordinator the PR is ready; the owner runs `/simplify`, then `/code-review` under the review rules below.
3. **Review rounds**: at most 3 review rounds per PR; round 1 is the PR's first review. If bugs remain after round 3, stop and report to the owner to discuss a fix together. Do not start a round 4.
4. **Review scope**: review only the new diff since the previous round, not the whole branch again.
5. **No repeats**: never re-report a bug already reported in an earlier round.
6. **Fixing**: group bugs by type and pin down the affected area before changing code. Fix from that small area outward, keeping the logic consistent with the surrounding module and then the whole repo. No one-off patches.
7. **Merge**: once there are no bugs left, `bun test` passes and CI is green, merge into `main` without asking. This is standing permission. If CI is missing or red, or any test fails, do not merge.
