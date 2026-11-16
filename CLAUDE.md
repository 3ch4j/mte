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

Note: `AGENTS.md` in the architecture is the harness's *runtime* memory file for its users, not instructions for this repo.
