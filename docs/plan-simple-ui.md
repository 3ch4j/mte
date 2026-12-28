# Plan: `feat/simple-ui` — Simple Categorized Terminal UI

## 1. Goal

Replace the monochrome `fx-dark` palette (while keeping the inline-scrollback terminal UI layout based on Vercel's [`fx`](https://fx.sh) coding agent harness) with a minimal, visually categorized terminal UI so users can immediately distinguish:
- **User prompts** (`YOU` badge, cyan `│ ` rail, cyan `> ` input prompt)
- **Bash/Shell commands & output** (`SHELL` badge, amber `$` prefix, amber `│ ` output rail — never hidden inside `TOOLS (N)`)
- **Other tool calls** (`TOOL` / `TOOLS (N)` badge, steel blue)
- **LLM responses** (`LLM` badge, green, with indented `  │ ` rail for fenced code blocks)
- **Approvals** (`APPROVE SHELL`, `APPROVE WRITE`, `APPROVE EDIT`, `APPROVE TOOL` badges)

All distinctions work clearly both with 256-color ANSI enabled and under `NO_COLOR=1` plain text.

## 2. Out of Scope

- Alternate screen / full-screen TUI or external UI frameworks (Ink, OpenTUI).
- Changes to `src/agent.ts`, `src/provider.ts`, `src/print.ts`, `src/reasoning.ts`, `src/prompt.ts`, or `src/tools/*`.
- Multi-theme config files or `/theme` command.

## 3. Contract

### 3.1 Theme (`src/theme.ts`)
- Semantic 256-color category palette:
  - `user`: `\x1b[38;5;81m` (cyan — `YOU`, user rail `│ `, input prompt `> `)
  - `assistant`: `\x1b[38;5;114m` (green — `LLM`)
  - `shell`: `\x1b[38;5;214m` (amber — `SHELL`, `$`, shell output rail `│ `)
  - `tool`: `\x1b[38;5;110m` (steel blue — `TOOL` / `TOOLS`)
  - `divider`: `\x1b[38;5;240m`, `dim`/`status`: `\x1b[38;5;245m`, `accent`: `\x1b[38;5;252m`, `bright`: `\x1b[38;5;255m`
  - `diffAdd`: `\x1b[38;5;71m`, `diffDel`/`error`: `\x1b[38;5;203m`, `warn`: `\x1b[38;5;220m`
  - `bold`: `\x1b[1m`, `italic`: `\x1b[3m`, `reset`: `\x1b[0m`
- Wrappers: `user`, `assistant`, `shell`, `tool`, `badge(code, text, color)` (bold + color), plus all existing wrappers (`paint`, `divider`, `dim`, `status`, `accent`, `bright`, `diffAdd`, `diffDel`, `error`, `warn`, `bold`, `italic`, `noColor`).
- Zero ANSI bytes when `NO_COLOR` is set (non-empty) or `color === false`.
- `activityRow(label, frame, color = true)` (and `shimmer` alias):
  - `ACTIVITY_MARK = "• "` (2 columns wide).
  - 10-frame Braille spinner: `["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]`.
  - When `noColor(color)`: returns `• ${label}` (zero ANSI bytes).
  - When color is on: spinner colored by category (`shell` if `label.startsWith("Running ")`, `assistant` if `label === "Thinking"`, `tool` otherwise), followed by a space and `dim(label, color)`.

### 3.2 Streaming Markdown (`src/md.ts`)
- Inside fenced code blocks (`o.inCode`), prefix each code row with `  ${dim("│", color)} ${bright(text, color)}` (plain: `  │ ${text}`).
- Keep line buffering, CRLF/surrogate framing, fence matching, and `clean()`-first security unchanged.

### 3.3 Pure UI Formatters (`src/ui.ts`)
- `formatHeader(model, cwd, o?)`:
  - Parts: `["mte", clean(model) || "(no model)", displayPath(clean(cwd), o.home) + (o.branch ? \` (${clean(o.branch)})\` : "")]` joined with ` · `.
  - Truncated to `o.width` display columns with `…` if needed.
  - Color on: `mte` in `bold + bright`, rest in `dim`.
- `formatUserCard(text, width, color = true)`:
  - Line 0: `theme.badge(theme.palette.user, "YOU", color)`.
  - Body rows: `clean(text)` wrapped to `max(1, floor(width) - 2)` via `blockRows`, each prefixed with `${theme.user("│ ", color)}`.
- `formatAssistantHeader(color = true)`:
  - Returns `theme.badge(theme.palette.assistant, "LLM", color)`.
- `formatShellBlock(command, result, error, color = true)`:
  - Header: `oneLine("$ ", command)` + `SHELL` badge.
    - Error: `${badge} ${theme.error("✗", color)} ${theme.shell(cmdLine, color)}` (plain: `SHELL ✗ $ ...`).
    - Ok: `${badge}  ${theme.shell(cmdLine, color)}` (plain: `SHELL  $ ...`).
  - Output preview: split on `/\r\n?/`, trim leading/trailing blank lines; empty output adds no lines.
    - `lines.length > 5`: first 3 lines (`shortLine`), `… (+${lines.length - 4} hidden lines)`, last line (`shortLine`).
    - Otherwise: all lines (`shortLine`).
    - Each row prefixed with `  ${error ? theme.error("│", color) : theme.shell("│", color)} ${error ? theme.error(line, color) : theme.dim(line, color)}`.
- `formatToolGroup(records, cwd = process.cwd(), color = true)`:
  - Preserves execution order; never groups `shell` inside `TOOLS (N)`.
  - Each `shell` record emits its own `formatShellBlock(...)`.
  - Consecutive non-shell records flush together:
    - Single: `${TOOL}   ${summary}` (or `${TOOL} ✗ ${summary}` + `\n  └ ${errPreview}` on error).
    - 2+: `${TOOLS (N)}\n` + `  ├ ` / `  └ ` rows (`✗ ` before failed child summary).
  - Segments joined with `\n\n`.
- `formatApprovalDetails(call, cwd = process.cwd(), color = true)`:
  - `shell`: `${APPROVE SHELL}\n` + wrapped command (`  $ <line0>`, `  <lineN>`).
  - `write` / `edit`: `${APPROVE WRITE|EDIT}  ${target0}` + remaining target lines + colored `+`/`-` `changeRows`.
  - Other tools: `${APPROVE TOOL}  ${short(clean(...), 500)}`.

### 3.4 TTY Prompt Bar (`src/term.ts`)
- Replace `┃ ` input prompt prefix with `> ` on row 0 and `  ` on continuation rows (2-column width unchanged).
- Style `> ` with `theme.user(prefix, color)` when `o.ask === undefined`.
- Activity row uses `theme.shimmer(...)` (delegating to `activityRow`).

### 3.5 REPL Wiring (`src/index.ts`)
- Import `formatAssistantHeader` from `./ui.ts`.
- In `startText()`, emit `${lead()}${formatAssistantHeader(color)}\n` before creating the Markdown stream.

## 4. Security & Edge Cases

- `clean()` runs on all untrusted strings before any ANSI styling is added.
- `NO_COLOR=1` or `color=false` emits zero ANSI escape bytes across all formatters and streams.
- Fail-closed approvals preserved (`Esc`, `Ctrl+C`, abort, EOF, `always` when `alwaysable: false`).
- Bounded shell output preview and bounded argument lengths (huge inputs stay fast).
- 1 MB draft performance and `lines.length <= rows - 2` bar invariants preserved.

## 5. Files & Slices

1. `docs/plan-simple-ui.md`
2. `src/theme.ts`, `src/md.ts`, `src/ui.ts`, `src/term.ts`, `src/index.ts`
3. `test/simple-ui.test.ts`, `test/simple-ui-e2e.test.ts`
4. Remove retired `test/ui-fx.test.ts` and `test/ui-fx-e2e.test.ts`
5. Update retired `┃`/`⏺`/`fx`-header assertions in `test/term.test.ts`, `test/pr10-ui.test.ts`, `test/pr10-impl.test.ts`, `test/pr10-e2e.test.ts`, `test/step6-e2e.test.ts`

## 6. Test Plan

- `L1`–`L4` unit & framing tests in `test/simple-ui.test.ts`.
- Real PTY E2E tests (including `NO_COLOR=1` and `NO_TUI=1`) in `test/simple-ui-e2e.test.ts`.
- Hidden holdout tests run against the PR head commit in an isolated reviewer worktree.
- Mutation check across `theme.ts`, `ui.ts`, `md.ts`, `term.ts`, `index.ts` (100% non-equivalent mutants caught).
- `bun run typecheck` + 3 consecutive `bun test` runs + green CI on the exact PR head commit.
