# Plan: `feat/ui-fx` — Compact Terminal UI (Based on Vercel's `fx` Harness)

## 1. Goal

Replace `xlr`'s §7c terminal UI (shaded grey tool blocks, `◆` assistant prefix, `hello guys !` header, top-border spinner, text-only approval prompt, raw unformatted assistant text) with a compact, monochrome, inline-scrollback UI based on Vercel's [`fx`](https://fx.sh) coding agent harness, while keeping:
- Zero external dependencies (Bun + git only).
- `src/agent.ts` untouched (UI and agent loop meet only via `onEvent` / `approve`).
- Inline terminal scrollback (no alternate screen).
- All safety & terminal invariants (`clean()` on untrusted text, fail-closed approval, `NO_COLOR`, `NO_TUI=1`, non-TTY line mode, 1 MB draft performance, 50 ms resize debounce).

## 2. Out of Scope

- Alternate screen / full-screen TUI or external UI frameworks (Ink, OpenTUI).
- Multi-theme config files, `/theme` command, or terminal background OSC probing.
- Syntax highlighting inside fenced code blocks (monochrome accent styling only).
- Changes to `agent.ts`, `provider.ts`, `reasoning.ts`, `prompt.ts`, or `tools/*`.

## 3. Contract

### 3.1 Theme (`src/theme.ts`)
- Monochrome `fx-dark` 256-color palette:
  - `divider`: `\x1b[38;5;240m`
  - `dim` / `status`: `\x1b[38;5;245m`
  - `accent`: `\x1b[38;5;252m`
  - `bright`: `\x1b[38;5;255m`
  - `diffAdd`: `\x1b[38;5;71m`
  - `diffDel` / `error`: `\x1b[38;5;167m`
  - `warn`: `\x1b[38;5;220m`
  - `bold`: `\x1b[1m`, `italic`: `\x1b[3m`, `reset`: `\x1b[0m`
- When `NO_COLOR` is set (non-empty) or `color === false`, every style wrapper returns plain text with zero ANSI escapes.
- `shimmer(label, frame, color)`: renders `⏺ <label>` with a 3-cell brightness wave (`245` → `252` → `255` → `252` → `245`) across `label` and a pulsing bullet; static `⏺ <label>` when `color === false`.

### 3.2 Streaming Markdown (`src/md.ts`)
- `createMarkdownStream({ color, cols }) → { push(delta): string; flush(): string }`.
- Line-buffered until `\n` (CRLF normalized to LF; lone trailing CR or high surrogate held cleanly); `flush()` emits any incomplete buffered line and closes an unclosed code fence.
- Every untrusted line goes through `clean()` **before** SGR escapes are applied.
- Supported constructs: fenced code blocks (`` ``` `` / `~~~`), headings (`#`..`######`), unordered lists (`-`/`*`/`+` → `•`), ordered lists (`1.`), blockquotes (`>` → `│`), horizontal rules (`---`/`***`/`___`), inline `` `code` ``, `**bold**`, `*italic*`.

### 3.3 Pure UI Formatters (`src/ui.ts`)
- `formatHeader(model, cwd, opts?)`: `xlr · <model> · <cwd> [(<branch>)]` (with `~` home substitution, cleaned, no `hello guys !`).
- `formatUserCard(text, width, color?)`: wraps cleaned text to `max(1, width - 2)` and prefixes every row with `┃ `.
- `formatToolActivity(call, cwd?)`: present-participle label for the live activity row (`Reading ...`, `Editing ...`, `Writing ...`, `Running ...`, `Searching ...`, `Fetching ...`).
- `formatToolSummary(call, result, error, cwd?)`: compact single-line summary (`Read ...`, `Edited ... +A/-R`, `Wrote ... +N`, `Ran ...`, `Searched ...`, `Fetched ...`, `Searched web "..."`) plus concise error/shell detail when applicable.
- `formatToolGroup(records, cwd, color)`:
  - 1 tool: `● <summary>` (or `✗ <summary>` on error) + optional indented `  └ <detail>`.
  - 2+ tools: `● <N> tools` header + `├` / `└` child rows (with `✗` for errored children).
- `formatApprovalDetails(call, cwd, color)`: 2-space indented details (no grey box), with `+` green / `-` red diff lines for `write`/`edit`, `$ <cmd>` wrapped up to 20 lines for `shell`.

### 3.4 TTY Footer, Activity Row & Interactive Approval (`src/term.ts`)
- **Activity row**: when `busy && activity` and `rows >= 6`, `lines[0]` is the transient shimmer row `⏺ <activity>` above the top divider `─`. On `busy = false`, the row vanishes cleanly via DECSTBM scroll-down (`ESC[1T`). When `rows < 6`, activity moves to the status row.
- **Dividers**: both borders are `─`.repeat(`cols`) in `divider` (`38;5;240m`), with no spinner text embedded in the border.
- **Status line**: left-aligned, dim (`38;5;245m`), ` · `-separated: `model [· effort] [· ~/cwd [(branch)]]`. Narrow fallbacks: `<40` cols drops cwd/branch, `<30` cols drops effort, `<20` cols drops model (or keeps activity only when `rows < 6`). Late-paste notice overrides when active.
- **Interactive approval selector** (`askChoice(req, signal)`):
  - Stashes current draft; hides cursor (`ESC[?25l`); restores draft & cursor on resolve/abort/close.
  - Standard (`rows >= 10`): title row, selectable choice rows (`▸ 1. Yes`, `  2. No`, and `  3. Always (every <tool> call this session)` only when `alwaysable`), compact key hint row.
  - Compact (`rows < 10`): single-row inline selector so `lines.length <= rows - 2` always holds.
  - Keys: `↑`/`↓`/`Tab` move selection, `Enter` confirms, `Esc` denies (`"no"`), `1`/`y`/`Y` → `"yes"`, `2`/`n`/`N` → `"no"`, `3`/`a`/`A` → `"always"` (only when `alwaysable`; ignored otherwise), `Ctrl+C` aborts turn (`"no"`), all other keys ignored.
- Line mode / `NO_TUI=1`: keeps `[y]es [n]o [a]lways` text approval and plain output without ANSI when `NO_COLOR` is set.

## 4. Security & Edge Cases

- `clean()` runs on all untrusted model text, tool arguments, tool output, model names, cwd, and git branch before styling.
- Fail-closed approval preserved: `Esc`, `Ctrl+C`, abort signal, EOF, or `always` on `alwaysable: false` never approves.
- Resize bursts (50 ms debounce) keep a single clean bottom bar during activity shimmer and interactive approval.
- 1 MB draft performance budget in `renderBar` and `edit` remains unchanged.

## 5. Files & Slices

1. `docs/plan-ui-fx.md`, `docs/architecture.md`, `src/theme.ts`
2. `src/md.ts`, `src/ui.ts`
3. `src/term.ts`
4. `src/index.ts`
5. `test/ui-fx.test.ts`, `test/ui-fx-e2e.test.ts`, update retired §7c test assertions.

## 6. Test Plan

- `L1`–`L4` unit/integration tests in `test/ui-fx.test.ts`.
- Real PTY E2E tests in `test/ui-fx-e2e.test.ts` (including `NO_COLOR=1` and `NO_TUI=1`).
- `bun run typecheck` and 3 consecutive `bun test` runs with zero failures or flakes.
