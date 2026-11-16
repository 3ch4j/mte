# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Status

Design stage. The repo holds design docs (`docs/architecture.md`, `docs/roadmap.md`, both in Vietnamese) and the agent's system prompt (`src/system.md`). Root `index.ts` is the Bun init placeholder; the real entry point is planned at `src/index.ts`. Build in roadmap order: each step must run and be hand-testable before the next. Read the matching section of `docs/architecture.md` before building a module.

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

1. **Branch**: every new feature starts on its own branch off `main`.
2. **After implementing**: run `/simplify`, then `/code-review` under the review rules below.
3. **Review rounds**: at most 3 review rounds per PR; round 1 is the PR's first review. If bugs remain after round 3, stop and report to the owner to discuss a fix together. Do not start a round 4.
4. **Review scope**: review only the new diff since the previous round, not the whole branch again.
5. **No repeats**: never re-report a bug already reported in an earlier round.
6. **Fixing**: group bugs by type and pin down the affected area before changing code. Fix from that small area outward, keeping the logic consistent with the surrounding module and then the whole repo. No one-off patches.
7. **Merge**: once there are no bugs left, `bun test` passes and CI is green, merge into `main` without asking. This is standing permission. If CI is missing or red, or any test fails, do not merge.
