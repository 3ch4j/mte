# Plan: Step 6 — Agent Capabilities Suite (`feat/step-6-capabilities`)

> Unified single-PR specification combining **6a Tasks & Plan Mode**, **6b Skills & Custom Slash Commands**, **6c Local Plugin Tools & Zero-Dep MCP Client**, and **6d Subagents** on branch `feat/step-6-capabilities`.

---

## 1. Goal & Acceptance Criteria (Definition of Done)

Expand `mte` with four cohesive, zero-dependency agent capabilities delivered in one clean, modular PR:

1. **6a — Task Tracking & Read-Only Plan Mode**: structured `task` tool (`set` | `update` | `clear`), `/tasks [clear]` view, session JSONL persistence (`type: "tasks"`) + `.live/tasks.json` mirror (surviving `/resume` & compaction, rolling back on `/undo`), and `/plan [on|off]` read-only mode blocking all dangerous tools fail-closed.
2. **6b — Skills & Custom Slash Commands**: dual-scope `SKILL.md` + single-file `<name>.md` discovery (`~/.mte/skills/`, `<cwd>/.mte/skills/`), compact `# Available Skills` system-prompt catalog (KV-cache frozen until `/clear`/`/resume`), auto-approved `skill` tool (`list` | `read` | `save` | `delete`), `/<skill-name> [args]` + `/skill <name> [args]` + `/skills [list|reload|read <name>]`.
3. **6c — Local Plugin Tools & Zero-Dep MCP Client**: dynamic Bun TS/JS plugin loading (`~/.mte/tools/`, `<cwd>/.mte/tools/`) + built-in JSON-RPC 2.0 MCP client (`stdio` + Streamable HTTP, MCP Tools only, `mcp__<server>__<tool>` naming), SHA-256 content-hash project trust gate (`~/.mte/trusted.json`), dynamic tool registry, and `/mcp` + `/plugins` commands.
4. **6d — Subagents**: synchronous, sequential `subagent` tool with built-in `research` (read-only, auto-approved, allowed in `/plan`) and `worker` (full tools including `task` + MCP/plugins, excluding `subagent` for max depth 1, blocked in `/plan`, delegating mutating approvals to user) profiles, optional `model` / `SUBAGENT_MODEL` override, compact TUI progress events, and child transcripts under `<session>.live/subagents/`.

**Definition of Done:**
- Zero external runtime dependencies added (Bun APIs + `git` only; no classes; one file, one job).
- All 4 modules (`tasks.ts`, `skills.ts`, `mcp.ts` + `plugins.ts`, `subagent.ts`) and their tools (`tools/task.ts`, `tools/skill.ts`, `tools/subagent.ts`) follow the exact contracts in §3.
- `bun run typecheck` passes with 0 errors.
- `bun test` passes 3 consecutive runs (0 failures, 0 flakes), all offline under a temp `HOME` and temp `cwd` using fake providers / fake SSE / fake stdio & HTTP MCP servers (never calling a real router).
- Coordinator `L1`–`L4` + hidden holdout tests pass with 100% of non-equivalent mutants caught.

---

## 2. Out of Scope

- Automatic parallel subagent fan-out (kept strictly sequential for real-time responsiveness, rate-limit safety, and clean `/undo` / approval UX).
- Git worktree isolation for `worker` subagents (`worker` runs sequentially in `cwd` so `/undo` shadow snapshots capture edits cleanly).
- MCP Resources and Prompts (6c implements MCP Tools only).
- Auto-discovering third-party skill directories (`.claude/skills/`, `.agents/skills/`).
- Positional `$1`/`$2` shell-style argument splitting in skills (only `$ARGUMENTS` is expanded).
- Editing `docs/roadmap.md`, `docs/architecture.md`, or `CLAUDE.md` before explicit owner sign-off.

---

## 3. Exact Module Contracts

### 3.1 Step 6a — Tasks & Read-Only Plan Mode

#### `src/tasks.ts`
```ts
export type TaskStatus = "pending" | "in_progress" | "done" | "blocked";

export type TaskItem = {
  id: string;        // validated /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/ (auto-assigned t1..tN)
  title: string;     // trimmed, single-line, non-empty, <= 200 chars
  status: TaskStatus;
  note?: string;     // optional trimmed single-line note, <= 300 chars
};

export type TaskInput = { id?: string; title: string; status?: TaskStatus; note?: string };
export type TaskCounts = { total: number; pending: number; in_progress: number; done: number; blocked: number };
export type TaskBridge = { get(): readonly TaskItem[]; set(next: TaskItem[]): Promise<void> | void };
```

- **Constants**: `MAX_TASKS = 30`, `MAX_TITLE_CHARS = 200`, `MAX_NOTE_CHARS = 300`, `TASK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/`, `TASK_STATUSES = ["pending", "in_progress", "done", "blocked"] as const`.
- **`setTasks(items: readonly TaskInput[]): TaskItem[]`**:
  - Rejects non-array or `> 30` items (`too many tasks (max 30)`). Empty `[]` clears.
  - Normalizes `\r`/`\n` to spaces and trims. Rejects empty title (`task at index N: title must be a non-empty string`), `> 200` chars (`task at index N: title exceeds 200 chars`), `> 300` char note (`task at index N: note exceeds 300 chars`), invalid status (`invalid task status "<val>" (must be pending, in_progress, done, or blocked)`), invalid or duplicate `id` (`duplicate task id "<id>"`).
  - Defaults omitted/null `status` to `"pending"`; assigns `"t1"`, `"t2"`, ... skipping caller-supplied IDs already present.
- **`updateTask(current, patch: { id: string; status?: TaskStatus; title?: string; note?: string | null }): TaskItem[]`**:
  - Rejects unknown `id` (`unknown task id "<id>"`) or empty patch (`update requires at least one of: status, title, note`).
  - `note: null` or `""` clears the note; preserves task order.
- **`clearTasks(): TaskItem[]`** returns `[]`; **`countTasks(tasks)`** returns `TaskCounts`.
- **`formatTaskList(tasks)`**: `"no active tasks"` when empty, else `- [ ] | [~] | [x] | [!] <id>: <title>` (+ ` — <note>` if set).
- **`formatTasksForContext(tasks)`**: `undefined` when empty, else `[tasks: D/T done]\n` + `formatTaskList(tasks)`.
- **`writeTasksMirror(liveDir, tasks)`**: atomic `0o600` write to `<liveDir>/tasks.json` (`{ version: 1, updatedAt, tasks }`). Best-effort on disk failure.
- **`validateTaskList(raw)`**: returns `TaskItem[] | undefined` (tolerates corrupt JSONL entries on `/resume`).

#### `src/tools/task.ts`
- Auto-approved (`dangerous` omitted/false), registered in `src/tools/index.ts`.
- Parameters: `action` (`"set" | "update" | "clear"`, required), `tasks` (array for `set`), `id` / `title` / `status` / `note` (for `update`).
- Uses `ctx.tasks` (`TaskBridge` on `ToolCtx`); throws `task store is not available in this context` if absent.
- Returns:
  - `set`: `tasks updated (N total, D done)\n` + `formatTaskList(next)`
  - `update`: `task <id> updated\n` + `formatTaskList(next)`
  - `clear`: `tasks cleared`
- Errors: `argument "action" must be one of: set, update, clear`, `argument "tasks" is required and must be an array`, `argument "id" is required and must be a string`.

#### `src/session.ts` & `src/agent.ts` (6a seams)
- `session.ts`: add `SessionEntry` variant `{ id, parentId, ts, type: "tasks", tasks: TaskItem[] }`, `appendTasks(tasks)`, and `activeTasks()` walking `activeLineage()` (returns last valid `tasks` entry or `[]`). `buildSessionContext()` ignores `type: "tasks"`.
- `agent.ts`:
  - `readOnlyMode?: () => boolean` checked in `execute()` **before** `approve()` and **before** `always` / `autoApproveWritePaths` bypass. If `readOnlyMode()` is true and `isDangerous(tool, args)` is true, return `[\`Error: tool "${tool.name}" is blocked in plan (read-only) mode. Tell the user when ready to exit /plan mode.\`, true]` without invoking `approve()` or `tool.run()`. Every `tool_call` still gets its matching `role: "tool"` result.
  - `AgentEvent` adds `{ type: "tasks"; tasks: TaskItem[] }`.
- `index.ts` / `ui.ts`:
  - `/tasks` prints `formatTaskList(currentTasks)`; `/tasks clear` clears tasks and persists.
  - `/plan [on|off]` toggles/sets `planMode` (resets to `false` on `/clear`; invalid arg prints `usage: /plan [on|off]`).
  - Status bar displays `[PLAN]` when active and `tasks D/T` when non-empty.
  - Ephemeral `formatContextMeter` appends ` · mode: plan (read-only)` (when active) and `\n` + `formatTasksForContext(currentTasks)` (when non-empty), keeping system prompt KV-cache stable and surviving compaction.

---

### 3.2 Step 6b — Skills & Custom Slash Commands

#### `src/skills.ts`
```ts
export type SkillScope = "project" | "global";

export type SkillEntry = {
  name: string;           // /^[a-z0-9][a-z0-9_-]{0,63}$/
  description: string;    // single-line, trimmed, <= 200 chars in index
  argumentHint?: string;  // optional single-line, <= 100 chars
  scope: SkillScope;
  kind: "dir" | "file";
  entryPath: string;      // realpath to SKILL.md or <name>.md
  dirPath: string;        // realpath to skill dir (dir) or skills root (file)
  files: string[];        // sorted relative POSIX companion paths (dir skills only, max 50)
};

export type SkillWarning = { path: string; reason: string };
export type DiscoverResult = { skills: SkillEntry[]; warnings: SkillWarning[] };
```

- **Constants**: `SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/`, `MAX_SKILLS_INDEX_CHARS = 2_000`, `MAX_DESC_CHARS = 200`, `MAX_ARG_HINT_CHARS = 100`, `MAX_COMPANION_FILES = 50`.
- **Frontmatter (`parseFrontmatter`)**: zero-dep `---\r?\n...\r?\n---(?:\r?\n|$)` parser supporting `key: value`, matching quotes, `#` comments, CRLF/LF. Unterminated `---` returns `{ error: "unterminated YAML frontmatter" }`.
- **Discovery (`discoverSkills(cwd, { home })`)**:
  - Scans `<home>/.mte/skills/` then `<cwd>/.mte/skills/` (deduplicated if `cwd === ~/.mte`). Project overrides global on identical `name`.
  - Supports `<name>/SKILL.md` (`description` required in frontmatter; `name` defaults to dir name) and `<name>.md` (`name` defaults to stem; `description` falls back to first non-empty line of body).
  - Within the same scope, `<name>/SKILL.md` beats `<name>.md` (with warning). Invalid/empty/unreadable/symlink-escaping files record a `SkillWarning` and are skipped (never crashing startup).
- **`formatSkillsIndex(skills)`**: returns `undefined` if empty; formats `- <name>[ <hint>] [<scope>]: <desc>`, clipping on line boundaries at `MAX_SKILLS_INDEX_CHARS` with `\n... (<N> more skill(s); use the skill tool with action "list")`.
- **`readSkill(entry)`** & **`readSkillFile(entry, relPath, protectedPaths)`**:
  - Companion reading only for `dir` skills (`skill "<name>" is a single-file skill and has no companion files` for single-file).
  - Enforces relative path, realpath containment inside `entry.dirPath`, `protectedPaths` check, binary-file rejection (`cannot read binary file: <relPath>`), and `clip()`.
- **`expandSkillPrompt(entry, body, args)`**:
  - Trims `args`. If `body.includes("$ARGUMENTS")`, uses `body.replaceAll("$ARGUMENTS", () => trimmed)` (safe against `$&`/`$$`). Else appends `\n\nUser request:\n${trimmed}` when `trimmed !== ""`. Wraps as `[Skill: ${entry.name}]\n\n${expanded}`.
- **`saveSkill` & `deleteSkill`**:
  - Strictly sandboxed to `~/.mte/skills/` (`global`) or `<cwd>/.mte/skills/` (`project`, default). Refuses invalid names and symlink escapes; atomic write (`0o600` for global).

#### `src/tools/skill.ts`, `src/prompt.ts`, `src/index.ts`
- Auto-approved `skill` tool (`action: "list" | "read" | "save" | "delete"`, `name?`, `file?`, `scope?`, `description?`, `argument_hint?`, `content?`), triggers `ctx.onSkillsChanged?.()` after `save`/`delete`.
- `prompt.ts`: appends `# Available Skills` after `# Project Memory Index` when non-empty. Startup system prompt stays **frozen** until `/clear` or `/resume` (preserving KV-cache), while the live skill registry updates immediately on `save`/`delete`/`/skills reload`.
- `index.ts`:
  - Built-in slash commands always take precedence over `/<skill-name>`.
  - `/<skill-name> [args]` (when not a built-in) and `/skill <name> [args]` (unambiguous fallback) expand the skill, print a 1-line TUI notice (`running skill <name>`), and send `[Skill: <name>]\n\n<body>` as a normal user turn persisted in `session.jsonl`.
  - `/skills [list | reload | read <name>]` lists (flagging `(use /skill <name>)` on built-in collisions), reloads live registry, or prints skill body.

---

### 3.3 Step 6c — Local Plugin Tools & Zero-Dep MCP Client

#### Dynamic Tool Registry (`src/agent.ts` & `src/tools/guard.ts`)
- `createAgent` accepts `tools: Tool[] | (() => Tool[])` so `/mcp reconnect` and `/plugins reload` update active tools mid-session without recreating the agent.
- `Tool.dangerous` supports `boolean | ((args: any) => boolean)` (helper `isToolDangerous(tool, args)`) so tools like `subagent` can require/bypass approval or `/plan` gating per-profile (`research` vs `worker`).
- Built-in tool names (`read`, `edit`, `write`, `shell`, `search`, `glob`, `web`, `memory`, `task`, `skill`, `subagent`) are reserved and can **never** be shadowed by any plugin or MCP tool.

#### Project Trust Store (`src/trust.ts` or inside `src/plugins.ts`)
- Global `~/.mte/mcp.json` and `~/.mte/tools/` auto-load.
- Project `<cwd>/.mte/mcp.json` and `<cwd>/.mte/tools/*.{ts,js}` require explicit one-time user trust approval before any code is imported or any MCP server is spawned/contacted.
- Trust is stored in `~/.mte/trusted.json` (`0o600`, atomic write, added to `protectedPaths` along with `~/.mte/mcp.json`), keyed by `realpath(cwd)` with a **SHA-256 content hash** of `<cwd>/.mte/mcp.json` + all `<cwd>/.mte/tools/*` files (sorted by relative path).
- Any modification (e.g., edit or `git pull`) changes the hash and forces re-approval. In non-TTY mode, untrusted project configs/plugins are skipped with a warning (never blocking or auto-trusting).

#### Local Plugin Tools (`src/plugins.ts`)
- Loads `*.ts` and `*.js` files (1-level non-recursive) from `~/.mte/tools/` and (when trusted) `<cwd>/.mte/tools/` via Bun `import()` (cache-busted via `?t=<mtime>` on `/plugins reload`).
- Accepts `export default tool`, `export default [tool1, ...]`, or `export const tools = [...]`.
- Validates each tool (`name` matches `/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/`, non-empty `description`, object `parameters`, `typeof run === "function"`).
- Rejects built-in name collisions and duplicate plugin tool names (recording a warning, skipping the colliding tool).
- Defaults `dangerous: true` when `dangerous` is omitted on a plugin tool.
- Wraps `run()` so thrown errors become tool error results and outputs are clipped via `clip()`.

#### Zero-Dep MCP Client (`src/mcp.ts`)
- **Config (`~/.mte/mcp.json`, plus `<cwd>/.mte/mcp.json` when trusted)**:
  ```json
  {
    "mcpServers": {
      "server-name": {
        "command": "npx",
        "args": ["-y", "some-mcp-server"],
        "env": { "API_KEY": "${MY_API_KEY}" },
        "cwd": ".",
        "timeoutMs": 10000,
        "autoApprove": ["read_something"],
        "disabled": false
      },
      "remote-server": {
        "url": "http://127.0.0.1:8787/mcp",
        "headers": { "Authorization": "Bearer ${REMOTE_TOKEN}" },
        "timeoutMs": 10000,
        "autoApprove": [],
        "disabled": false
      }
    }
  }
  ```
- `${VAR}` interpolation resolves **only** from `mte`'s own config env (never `cwd/.env`, never `process.env`); missing vars warn and leave unset/skip server cleanly. Secrets in `env`/`headers` are never printed in `/mcp` or error logs.
- **Transports (JSON-RPC 2.0, zero deps)**:
  - **stdio**: spawns child via `spawnTool` (inheriting clean `childEnv()` + explicit `env`), speaks newline-delimited JSON-RPC 2.0 over stdin/stdout, captures stderr (capped ring buffer for diagnostics), kills process tree cleanly on `close()` / `SIGINT` / `SIGTERM`.
  - **Streamable HTTP**: `POST` JSON-RPC 2.0 with `Accept: application/json, text/event-stream`, tracks `Mcp-Session-Id` header, parses both direct JSON responses and `text/event-stream` SSE responses. Explicitly allows `localhost`/`127.0.0.1` for local MCP servers.
- **Handshake & Tools**:
  - Connects configured servers **in parallel** at startup with per-server timeout (default `10_000` ms); failed servers record status `"error"` + warning and never block startup.
  - Handshake: `initialize` (`protocolVersion: "2025-03-26"` or `"2024-11-05"` fallback) → `notifications/initialized` → `tools/list` (paginating `nextCursor` if present).
  - Tool naming: `mcp__<sanitizedServer>__<sanitizedTool>` (never shadows built-ins; deduplicated with suffix if sanitization collides).
  - Approval: `dangerous: true` by default; `dangerous: false` only when tool's raw MCP name is explicitly listed in the server's `autoApprove` array.
  - `tools/call`: honors `ctx.signal` abort and per-call timeout (default `60_000` ms), flattens `content[]` (`text`, `resource`, `image` placeholder) to string, sets tool error when `isError: true`, clips via `clip()`.
- **Commands (`src/index.ts`)**:
  - `/mcp` or `/mcp list` — shows servers (status, transport, tool count, masked error if any).
  - `/mcp reconnect [server]` — closes and reconnects one or all servers, refreshing active tools.
  - `/plugins` or `/plugins list` — lists loaded plugin files/tools and warnings.
  - `/plugins reload` — re-validates trust and reloads plugin tools.

---

### 3.4 Step 6d — Subagents

#### `src/subagent.ts` & `src/tools/subagent.ts`
- **Synchronous, strictly sequential** execution (no automatic parallel fan-out, protecting real-time responsiveness, rate limits, and clean approval / `/undo` semantics).
- **Profiles**:
  - `research` (default when `profile` omitted? Require explicit `profile: "research" | "worker"` or default `"research"` — explicit enum `["research", "worker"]`, default `"research"`):
    - Tools: read-only built-ins (`read`, `search`, `glob`, `web`, `memory`, `skill` — with `memory` and `skill` restricted or read-only? Actually `read`, `search`, `glob`, `web`, plus read-only `memory` (`list`/`read`/`search`/`recall`) and read-only `skill` (`list`/`read`) — or simply filter to `read`, `search`, `glob`, `web`, `memory`, `skill` and set `readOnlyMode: () => true` on the child agent, with `research` auto-approved and allowed in `/plan` mode!).
    - System prompt: compact focused researcher instructions ("Investigate the assigned task thoroughly using read-only tools and return a concise, factual report with file paths and line numbers.").
  - `worker`:
    - Tools: **full active toolset** (all built-ins including `edit`, `write`, `shell`, `task`, `memory`, `skill`, plus all loaded MCP/plugin tools) **excluding `subagent`** (strict max depth 1, preventing infinite recursion).
    - Approval: delegates `approve()` directly to the parent's `approve()` so the user approves mutating/dangerous tool calls.
    - Plan mode: `subagent` uses conditional `dangerous: (args) => args?.profile === "worker"` — wait: for `worker`, we don't want an extra upfront approval prompt *before* spawning if the user already approves each mutating tool inside `worker`, EXCEPT in `/plan` mode where `worker` MUST be blocked! So in `agent.ts`:
      - Check `readOnlyMode`: `tool.readOnlyAllowed === false` OR `isToolDangerous(tool, args)` is blocked in `/plan` mode! That way `worker` is blocked in `/plan` mode while individual mutating calls inside `worker` ask `[y/n]` normally (zero double-prompting).
    - Runs sequentially in parent's `cwd` so parent turn's shadow-index git checkpoint (`/undo`) cleanly captures any edits made by `worker`.
- **Tool schema (`name: "subagent"`)**:
  ```json
  {
    "type": "object",
    "properties": {
      "profile": { "type": "string", "enum": ["research", "worker"], "description": "research (read-only) or worker (full tools)" },
      "task": { "type": "string", "description": "Clear, self-contained task description and expected output" },
      "context": { "type": "string", "description": "Optional background context or file paths for the subagent" },
      "model": { "type": "string", "description": "Optional model override (defaults to SUBAGENT_MODEL or active model)" },
      "max_turns": { "type": "number", "description": "Max turns for the subagent (default 20, max 50)" }
    },
    "required": ["task"]
  }
  ```
- **Model resolution**: `args.model` → `cfg.subagentModel` (`SUBAGENT_MODEL` in `mte`'s `.env`) → active session model.
- **Abort & turn caps**:
  - Child agent shares a linked `AbortController` that aborts immediately when parent `ctx.signal` aborts (Ctrl+C cleanly terminates running child tools & streams).
  - `max_turns` defaults to `20`, clamped/validated `1..50`.
- **Observability & Transcripts**:
  - `AgentEvent` adds:
    - `{ type: "subagent_start"; id: string; profile: "research" | "worker"; model: string; task: string }`
    - `{ type: "subagent_tool"; id: string; call: ToolCall; phase: "start" | "end"; error?: boolean }`
    - `{ type: "subagent_end"; id: string; profile: "research" | "worker"; turns: number; error?: string }`
  - TUI renders compact indented progress lines (never dumping raw child token streams into the main chat).
  - Full child `messages[]` + metadata (`id`, `profile`, `model`, `task`, `turns`, `usage`, `status`) saved atomically (`0o600`) to `<session>.live/subagents/<id>.json` (best-effort).
  - Tool result returned to parent: final assistant text from child (clipped via `clip()`, prefixed with `[subagent:<profile> · <turns> turn(s)]\n`), or clear error if aborted / maxTurns reached with no final answer.

---

## 4. Security, Compatibility & Edge Cases

- **Fail-closed `/plan` mode**: blocks `edit`, `write`, `shell`, all `dangerous: true` plugin/MCP tools, and `subagent({ profile: "worker" })` even if `"always"` was previously approved, always returning a paired `role: "tool"` error result.
- **No untrusted repo RCE**: `<cwd>/.mte/mcp.json` and `<cwd>/.mte/tools/*` never execute without explicit user trust keyed by SHA-256 content hash in `~/.mte/trusted.json`.
- **Protected files**: `~/.mte/mcp.json` and `~/.mte/trusted.json` are added to `protectedPaths` alongside `.env` and `providers.json`.
- **Symlink & path traversal**: `skill` companion reads/writes/deletes and `tasks.json` / `subagents/*.json` mirrors enforce `realpath` containment and `0o600` permissions.
- **No orphaned child processes**: `shutdown()` in `src/index.ts` closes all stdio MCP clients (killing child process trees) and aborts any running subagent on `SIGINT`/`SIGTERM`/EOF.
- **Backward compatibility**: existing `session.jsonl` files without `type: "tasks"` resume cleanly; existing `.env` files without `SUBAGENT_MODEL` work unchanged; missing `~/.mte/skills`, `~/.mte/tools`, `~/.mte/mcp.json` produce zero errors.
- **KV-cache stability**: system prompt prefix (`system.md` + `AGENTS.md` + Memory Index + Available Skills) is built once at startup and stays frozen until `/clear`/`/resume`; live task state and plan mode are injected ephemerally via `formatContextMeter`.

---

## 5. Planned Documentation Updates (Requires Owner Sign-Off)

Do **not** edit these in the PR unless the owner explicitly signs off:
- `docs/roadmap.md` (add Step 6a–6d checklist)
- `docs/architecture.md` (document `tasks.ts`, `skills.ts`, `plugins.ts`, `mcp.ts`, `subagent.ts`)
- `README.md` (document new tools and slash commands)
- `.env.example` (document optional `SUBAGENT_MODEL`)

---

## 6. Implementation Slices (Single PR: `feat/step-6-capabilities`)

1. **Slice 1 — Core Seams (`src/tools/guard.ts`, `src/agent.ts`, `src/session.ts`)**: dynamic `tools: Tool[] | (() => Tool[])`, conditional `isToolDangerous`, `readOnlyMode` gate, `TaskBridge` / `onSkillsChanged` / `subagent` runner hooks on `ToolCtx`, `type: "tasks"` in `session.ts`, new `AgentEvent` variants.
2. **Slice 2 — Step 6a (`src/tasks.ts`, `src/tools/task.ts`)**: task validation/formatting/mirroring, auto-approved `task` tool.
3. **Slice 3 — Step 6b (`src/skills.ts`, `src/tools/skill.ts`, `src/prompt.ts`)**: zero-dep frontmatter parser, dual-scope discovery, `# Available Skills` injection, sandboxed `skill` tool, `$ARGUMENTS` expansion.
4. **Slice 4 — Step 6c (`src/plugins.ts`, `src/mcp.ts`)**: SHA-256 project trust store (`~/.mte/trusted.json`), local Bun plugin loader, zero-dep JSON-RPC 2.0 MCP client (stdio + Streamable HTTP), clean shutdown.
5. **Slice 5 — Step 6d (`src/subagent.ts`, `src/tools/subagent.ts`)**: sequential `research`/`worker` subagent runner, max depth 1, abort propagation, model override, `.live/subagents/` transcript persistence.
6. **Slice 6 — Wiring & UI (`src/tools/index.ts`, `src/index.ts`, `src/ui.ts`, `src/system.md`)**: register `task`/`skill`/`subagent`, wire `/tasks`, `/plan`, `/skills`, `/skill`, `/<skill-name>`, `/mcp`, `/plugins`, status bar badges, ephemeral meter, shutdown cleanup, concise `system.md` updates.

---

## 7. Test Plan (`L1`–`L4` + E2E + Hidden Holdout + Mutation Check)

All tests run offline under temp `HOME` and temp `cwd` (fake provider, fake SSE server, fake stdio MCP script, local `Bun.serve` HTTP MCP server — never a real router).

- **L1 — Contract basics**:
  - 6a: `setTasks`/`updateTask`/`clearTasks`, `task` tool, `readOnlyMode` blocking dangerous tools.
  - 6b: dir + single-file skill discovery, project-over-global override, `skill` tool `list`/`read`/`save`/`delete`, `$ARGUMENTS` expansion.
  - 6c: local plugin loading (`default` single + array + `tools`), stdio & Streamable HTTP MCP `initialize` + `tools/list` + `tools/call` (`mcp__server__tool`), `autoApprove` vs default approval.
  - 6d: `subagent` `research` (read-only) and `worker` (full tools incl. `task`, excluding `subagent`), model override, transcript saved under `.live/subagents/`.
- **L2 — Format, framing & bounds**:
  - 6a: `session.jsonl` `type: "tasks"` replay, atomic `0o600` `.live/tasks.json`, UTF-8/newline normalization, ephemeral meter without mutating `messages[]`.
  - 6b: CRLF frontmatter, `MAX_SKILLS_INDEX_CHARS = 2000` line-boundary clip, verbatim `$&`/`$$` in `$ARGUMENTS`, `cwd === ~/.mte` dedup.
  - 6c: chunked/multi-line stdio JSON-RPC framing, Streamable HTTP SSE + `Mcp-Session-Id` responses, `${VAR}` interpolation from `mte` env only, SHA-256 trust hash invalidation on file edit.
  - 6d: compact TUI progress events, `clip()` on large subagent reports, `max_turns` clamping.
- **L3 — Errors, security & recovery**:
  - 6a: every `task` validation error, corrupt `type: "tasks"` line tolerance, unwritable `.live/` resilience.
  - 6b: malformed/unterminated frontmatter skipped with warning, symlink escape & `..` traversal blocked in `readSkillFile`/`saveSkill`/`deleteSkill`, binary file rejection.
  - 6c: untrusted project `.mte/mcp.json` / `.mte/tools/` blocked without approval (and skipped in non-TTY), built-in name shadowing rejected, dead/timing-out MCP server degrades cleanly with warning, `protectedPaths` blocks reading `mcp.json`/`trusted.json`.
  - 6d: `worker` blocked in `/plan` mode while `research` succeeds, parent abort cancels child mid-stream/mid-tool, child max-turns / provider error returns clean error result.
- **L4 — Real-world edges & E2E**:
  - 6a: `/plan on` blocks `shell` even after `"always"` approval while preserving `tool_call_id` pairing; tasks survive compaction and roll back on `/undo`.
  - 6b: built-in slash-command precedence (`/model` wins over skill `model`, `/skill model` works); mid-session `skill` `save` updates live registry while keeping startup system prompt frozen until `/clear`.
  - 6c: `/mcp reconnect` & `/plugins reload` update active tools mid-session; `shutdown()` kills stdio MCP child processes cleanly; secrets masked in `/mcp` output.
  - 6d: `worker` edits file in `cwd` and updates `task` list; parent `/undo` reverts both the file edit and the task update cleanly; `worker` calls an MCP tool with user approval.
- **Hidden holdout & mutation check**:
  - Coordinator writes black-box holdout tests from §3–§4 and runs mutation checks targeting plan-mode `always` bypass, symlink escapes, `$&` corruption, trust-hash invalidation, built-in tool shadowing, max-depth-1 recursion guard, and stdio child cleanup.

---

## 8. Resolved Decisions (Owner Sign-Off via `/grill-me`, 2026-12-15)

1. **Single unified PR**: All 4 capabilities (6a + 6b + 6c + 6d) built together in one PR on branch `feat/step-6-capabilities` from this single spec.
2. **Zero external runtime dependencies**: Strictly Bun APIs + `git` only across all 4 modules.
3. **6a Tasks & Plan Mode**: Auto-approved `task` tool (`set`/`update`/`clear`), persisted in session JSONL (`type: "tasks"`) + `.live/tasks.json` mirror (survives `/resume` & compaction, rolls back on `/undo`), `/tasks [clear]`, `/plan [on|off]` fail-closed read-only gate.
4. **6b Skills**: Minimal frontmatter (`SKILL.md` + `<name>.md`) in `~/.mte/skills/` and `<cwd>/.mte/skills/`, `$ARGUMENTS` verbatim expansion, built-in command precedence + `/skill <name>`, auto-approved `skill` tool (`list`/`read`/`save`/`delete` across both scopes), live registry refresh with KV-cache-frozen startup system prompt.
5. **6c Plugins & MCP**: Local Bun TS/JS plugins (`default Tool | Tool[]` or `tools`, default `dangerous: true`) + zero-dep JSON-RPC 2.0 MCP client (`stdio` + Streamable HTTP, Tools only, `mcp__<server>__<tool>`), `{ "mcpServers": { ... } }` with `${VAR}` from `mte` env only + `autoApprove`, SHA-256 content-hash project trust in `~/.mte/trusted.json`, `mcp.json` & `trusted.json` in `protectedPaths`, parallel startup connect with timeout + `/mcp` & `/plugins` commands.
6. **6d Subagents**: Strictly sequential synchronous `subagent` tool (no automatic parallel fan-out), `research` (read-only, auto-approved, allowed in `/plan`) and `worker` (full tools including `task` & MCP/plugins, excluding `subagent` for max depth 1, blocked in `/plan`, delegates mutating approvals to user, runs in `cwd` for clean `/undo`), active model with optional `model`/`SUBAGENT_MODEL` override, compact TUI progress + `.live/subagents/` transcripts.
