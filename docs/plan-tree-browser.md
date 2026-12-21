# Plan: Interactive `/tree` Branch Browser (`feat/tree-browser`)

**Status:** Signed off by Coordinator (standing mandate in `CLAUDE.md`)  
**Branch:** `feat/tree-browser`

## 1. Goal

Add an interactive `/tree [id]` branch browser so users can inspect the current append-only session tree (including forks created by `/undo` or earlier `/tree` jumps) and switch `head` to any non-head entry:
- **In TTY mode (`/tree`)**: opens `term.pick` with `searchable: true`, pre-selected on the current head node.
- **In plain/non-TTY mode (`/tree`)**: prints the formatted tree lines followed by `switch branch with /tree <id>`.
- **With an argument (`/tree <id>`)**: jumps directly by exact entry ID or unique prefix in both TTY and non-TTY modes.

## 2. Out of Scope

- **No git working-tree restoration on `/tree` jump.** Working-tree file restoration remains `/undo`'s responsibility.
- **No branch deletion, pruning, renaming, or mutation of existing entries.** The session JSONL remains strictly append-only.
- **No cross-session browsing.** Switching between separate sessions remains `/resume`.
- **No new dependencies or custom modal UI.** Reuses existing `term.pick({ searchable: true })`.
- **No edits to `CLAUDE.md`, `docs/architecture.md`, or `docs/roadmap.md` in this PR.**

## 3. Exact Contract

### 3.1 Session Tree API & `moveHead` Guard (`src/session.ts`)

- Extend the `head` entry `reason` union in `SessionEntry` and `SessionStore.moveHead` from `"undo" | "resume"` to `"undo" | "resume" | "tree"`.
- In `moveHead(targetId, reason)`:
  - If `targetId` does not exist in the session, keep throwing:
    `cannot move head: no entry "${targetId}" in this session`
  - If the entry with `targetId` has `type === "head"`, throw:
    `cannot move head: entry "${targetId}" is a head marker`
- Export `TreeNode`:
  ```ts
  export type TreeNode = {
    id: string;
    parentId: string | null;
    type: Exclude<SessionEntry["type"], "head">;
    ts: string;
    depth: number;
    prefix: string;
    label: string;
    isActive: boolean;
    isHead: boolean;
    children: number;
  };
  ```
- Export `buildSessionTree(entries: readonly SessionEntry[], activeLeafId?: string): TreeNode[]`:
  - Excludes `type === "head"` entries from the returned nodes.
  - Builds a `parentId -> children[]` map preserving chronological append order.
  - Treats any non-head entry whose `parentId` is `null` or does not match a non-head entry as a root (in append order).
  - Guards traversal with a `visited` set so corrupt JSONL with cycles never hangs.
  - Resolves `headId`: starts at `activeLeafId ?? leafOf(entries)`; if that ID points to a `type === "head"` entry, follows `targetId` (with a cycle guard) until reaching a non-head entry or stopping.
  - Computes `activeSet` by walking `parentId` upward from `headId` through non-head entries (with a cycle guard).
  - Traverses roots in depth-first pre-order, producing one `TreeNode` per visited non-head entry:
    - `depth`: `0` for roots, `parent.depth + 1` for children.
    - `prefix`:
      - Depth `0`: `""`.
      - Depth `>= 1`: ancestor continuation segments (`"│  "` when that ancestor still has following siblings, `"   "` otherwise) + branch connector (`"├─ "` for a non-last sibling, `"└─ "` for the last sibling).
    - `children`: count of direct non-head children.
    - `isHead`: `entry.id === headId`.
    - `isActive`: `activeSet.has(entry.id)`.
    - `label`: single-line summary where whitespace is collapsed (`/\s+/g` → `" "`), trimmed, and preview text is capped to `<= 60` code units via `cutAt` (`s.length > 60 ? s.slice(0, cutAt(s, 59)) + "…" : s`):
      - `session`: `session (${entry.model || "no model"})`
      - `message`:
        - `role === "user"`: `user: <preview>` (or `user: (empty)`)
        - `role === "assistant"`:
          - if `(entry.message.content ?? "")` has non-empty collapsed text: `assistant: <preview>`
          - else if `entry.message.tool_calls?.length`: `assistant: [${n} tool call${n === 1 ? "" : "s"}: ${names}]` where `names` is comma-space joined `c.function.name` (truncated to `<= 60` chars inside the brackets or full preview capped at `<= 60`)
          - else: `assistant: (empty)`
        - `role === "tool"`: `tool (${entry.message.tool_call_id}): <preview>` (or `tool (${entry.message.tool_call_id}): (empty)`)
        - `role === "system"`: `system: <preview>` (or `system: (empty)`)
      - `checkpoint`: `checkpoint #${entry.turn}${entry.git ? " (git)" : ""}`
      - `compaction`: `compaction (${entry.tokensBefore}→${entry.tokensAfter} tok)`
      - `transcript`: `transcript edit (${entry.messages.length} msgs)`
      - `tasks`: `tasks (${done}/${total})` where `done` counts items with `status === "done"` (using `[]` if a corrupt `tasks` entry is not an array).

### 3.2 Routing & Formatting (`src/ui.ts`)

- Add `"tree"` to the `Input` command name union.
- Update `routeInput`: accept `/tree` and `/tree <id>` (single whitespace-free token, matching `/model|thinking|resume|context`). Multi-word lines such as `/tree is cool` remain `{ kind: "prompt" }` (or `{ kind: "steer" }` when running).
- Export `formatTreeLine(node: TreeNode): string`:
  ```ts
  `${node.prefix}${node.isHead ? "● " : node.isActive ? "• " : "○ "}${node.id.slice(0, 8)} ${clean(node.label)}${node.isHead ? " (current)" : ""}`
  ```
  All label text passes through `clean()` so untrusted session content can never inject ANSI/control sequences or bidi overrides.

### 3.3 REPL Handler (`src/index.ts`)

Handle `case "tree":`:
1. If `busy`: `refuseBusy("tree"); break;`
2. If `!session`: `print("no active session\n"); break;`
3. `const nodes = buildSessionTree(session.entries(), session.leafId());`
4. If `!nodes.length`: `print("session tree is empty\n"); break;`
5. Resolve `target`:
   - If `m.args`:
     - Exact match `nodes.find((n) => n.id === m.args)` takes priority over prefix matches `nodes.filter((n) => n.id.startsWith(m.args))`.
     - 0 matches → `print(\`tree: no entry matches "${clean(m.args)}"\n\`); break;`
     - `> 1` matches → `print(\`tree: entry id "${clean(m.args)}" is ambiguous (${matches.length} matches)\n\`); break;`
     - Otherwise `target = matches[0]!`.
   - Else if `term`:
     - `const selected = Math.max(0, nodes.findIndex((n) => n.isHead));`
     - Call `term.pick({ title: "Session tree", items: nodes.map((n) => ({ value: n.id, label: formatTreeLine(n) })), selected, searchable: true, hint: "↑/↓ move · type to filter · Enter switch · Esc cancel" })`.
     - If `!picked`: `break;` (cancel is a no-op).
     - `target = nodes.find((n) => n.id === picked);`
   - Else (non-TTY / plain mode):
     - `print(nodes.map(formatTreeLine).join("\n") + "\nswitch branch with /tree <id>\n"); break;`
6. Switch to `target`:
   - If `!target`: `break;`
   - If `target.id === session.leafId()`: `print(\`already at ${target.id.slice(0, 8)}\n\`); break;`
   - `try { await session.moveHead(target.id, "tree"); } catch (e) { print(\`tree failed: ${clean(errText(e))}\n\`); break; }`
   - `const ctx = buildSessionContext(session.entries());`
   - `retracted = false; pendingCheckpoint = undefined;`
   - `agent.replaceMessages(ctx.messages);`
   - `seat(ctx);`
   - Sync tasks: `currentTasks = session.activeTasks(); term?.setTasks(currentTasks.length ? { done: currentTasks.filter((t) => t.status === "done").length, total: currentTasks.length } : undefined); agent.emit({ type: "tasks", tasks: currentTasks }); { const root = liveRoot(); if (root) await writeTasksMirror(root, currentTasks); }`
   - Sync live transcript: `await transcriptOut(agent.messages);`
   - `print(\`switched to ${target.id.slice(0, 8)} (${ctx.messages.length} messages)\n\`);`

## 4. Security, Config, & Edge Cases

- Untrusted model/user/tool/model-name text in `TreeNode.label` and user-supplied `m.args` in error messages are sanitized with `clean()` before printing.
- `moveHead` refuses targeting a `type: "head"` marker so head pointers always target real tree entries.
- Cycles or dangling `parentId` values in hand-edited/corrupt JSONL files never hang `buildSessionTree`.
- Switching to the current head is a no-op (prints `already at <id8>` and appends no redundant `head` entry).
- Switching to an assistant entry with unanswered `tool_calls` stays valid because `buildSessionContext` strips orphaned tool calls.
- Forking after `/tree <earlier-id>` preserves both branches in the append-only JSONL and does not modify git working-tree files.
- No new env vars or config keys.

## 5. Files & Slices

1. `src/session.ts` — extend `head` reason union, guard `moveHead` against `head` targets, export `TreeNode` and `buildSessionTree`.
2. `src/ui.ts` — add `"tree"` to `routeInput`, export `formatTreeLine`.
3. `src/index.ts` — import `buildSessionTree` and `formatTreeLine`, add `case "tree":`.
4. `test/tree-browser.test.ts` — coordinator black-box tests (`L1`–`L4`).

## 6. Test Plan

- **L1 contract basics**: `routeInput` for `/tree`, `/tree <id>`, non-command `/tree a b`; `buildSessionTree` on linear + forked sessions; `moveHead(id, "tree")` updates `leafId()` and `activeLineage()`.
- **L2 format and framing**: multi-branch box-drawing prefixes (`├─ `, `└─ `, `│  `, `"   "`), marker glyphs (`●`, `•`, `○`, `(current)`), label formatting for every entry type (`session`, `user`, `assistant` text, `assistant` tool calls, `tool`, `system`, `checkpoint` with/without git, `compaction`, `transcript`, `tasks`), ANSI/control-char sanitization in `formatTreeLine`, truncation at 60 chars.
- **L3 errors and recovery**: `moveHead` rejects missing ID and `type: "head"` marker; `/tree <unknown>` and `/tree <ambiguous-prefix>` errors; corrupt JSONL with dangling `parentId` or cycle terminates cleanly; `/tree` refused while busy.
- **L4 real-world edges**: end-to-end fork and switch back preserving messages, tasks, and `.live/transcript.json`; switching to current head appends no extra `head` entry; switching to mid-tool-call assistant sanitizes orphaned calls; non-TTY `/tree` listing + hint and `/tree <prefix>` jump; TTY `term.pick` pre-selection, cancel no-op, and branch switch (tested via fake/PTY or direct integration check).
- **Hidden holdout tests** (kept outside PR branch): deep 3-way forks, Unicode/surrogate truncation boundary, repeated head jumps + `loadSession` reload, exact-id match beating prefix collision, empty/whitespace content, `activeLeafId` override including pointing at a `head` marker.

## 7. Resolved Design Decisions

- `formatTreeLine` lives in `src/ui.ts` (not `src/session.ts`) so `session.ts` stays free of UI imports and `clean()` is always applied at the presentation boundary.
- `tool` entry labels use `entry.message.tool_call_id` because `Message` in `src/provider.ts` carries `tool_call_id` (not `name`).
- `term.pick` uses `searchable: true` so large session trees can be filtered immediately with existing UI primitives.
