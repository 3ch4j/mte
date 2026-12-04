# Roadmap

Build in order, each step must run and be hand-testable before moving on to the next.

## Step 1: A working core

- [x] `provider.ts`: streaming `/v1/chat/completions`, accumulating tool_calls from fragments
- [x] `agent.ts`: loop, tool execution, steering, follow-up, abort
- [x] `tools/`: `read`, `write`, `shell`, `search`, `web`
- [x] `tools/web.ts`: fetch a URL + Tavily search (SSRF guard, HTML → text, offset; key only in mte's own config file)
- [x] `tools/edit.ts`: replace exactly one place (exact, unique match)
- [x] `index.ts` + `ui.ts`: minimal REPL, git check at startup, `[y/n]` confirmation (`[a]lways` for tools that can be remembered)
- [x] Test: scripted fake provider (loop, steering, follow-up, abort); fake SSE server (tool_calls split into fragments)
- [x] `term.ts`: prompt bar pinned to the bottom (scroll region, line editing, history, paste, status line); line mode kept as-is when not a TTY (PR 7)
- [x] Readable formatting: compact header, `◆` for the model's answer, tool block with the same margin (PR 10)

## Step 2: System prompt and long-term memory

- [x] `system.md` + `prompt.ts`: `buildSystem()` sends the static system prompt first in every request
- [x] `buildSystem()` dynamic part: cwd, OS, date, whether it is a git repo
- [x] Load `~/.mte/AGENTS.md` and `<cwd>/AGENTS.md`

## Step 2b: Reasoning level (`/thinking`)

> Ordering exception: inserted before Step 2 is done because it is independent of Step 2 (does not depend on the system prompt or `AGENTS.md`); owner approved 2026-11-23. The box was ticked in the PR but the PR only merges after the hand-test (plan-reasoning §10). Do not start Step 3 while Step 2 is not fully ticked.

- [x] `reasoning.ts`: `bodyFor()` + `reasoning_details` merge + replay sanitize + DeepSeek placeholder
- [x] `provider.ts`: fragment per request, accumulate reasoning + `extra_content`, echo back in history
- [x] `/thinking` + `REASONING_FORMAT`/`REASONING_EFFORT`

## Step 3: Sessions

- [ ] `session.ts`: write JSONL per message
- [ ] `/resume`, `/clear`, `/undo`

## Step 4: Context

- [ ] Count tokens (`usage` or estimate)
- [ ] Prune old tool results
- [ ] Compact with an LLM + `/compact`

## Later (only when really needed)

- Responses API / Anthropic's, Gemini's own API
- Retry/backoff
- Show reasoning
- Ink or OpenTUI
- Plugin tools loaded from a directory
