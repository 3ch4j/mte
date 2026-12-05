# Plan: Sessions, Sharded Memory & Context Distillation Engine (`feat/memory-context`)

> **Status:** **Approved** (owner sign-off 2026-12-05). This plan authorizes the corresponding updates to `docs/architecture.md` and `docs/roadmap.md` described in §7.
> **Primary readers:** Owner, Coordinator, Implementer (`omp`).
> **Target branch:** `feat/memory-context` off `main` (`d04da07`).
> **Prerequisites to read first:** `CLAUDE.md`, `docs/architecture.md` §1–§8, `docs/roadmap.md`, `src/provider.ts`, `src/agent.ts`, `src/prompt.ts`, `src/ui.ts`, `src/term.ts`, `src/index.ts`, `src/tools/guard.ts`.

---

## 1. Goal & Acceptance Criteria (Definition of Done)

**Goal:** Build a production-grade, non-minimalist **Session + Memory + Context** subsystem for `mte` that:
1. Persists sessions as an **append-only tree JSONL** (`pi`-style `id`/`parentId` DAG) outside the project repo (`~/.mte/sessions/<encoded-cwd>/`), integrated with **non-invasive git shadow snapshots** for `/undo` and `/resume`.
2. Upgrades long-term memory into **tiered, sharded project memory** (`~/.mte/memory/<encoded-cwd>/`) with a compact `index.md` in the system prompt (preserving KV/prompt cache) and a sandboxed `memory` tool + `/remember`.
3. Implements a **4-layer Context Engine** (`src/context.ts`) with real SSE `usage` tracking, cache-friendly selective tool pruning, **structured incremental & chunked (map-reduce) distillation** (`/compact [focus]`), and emergency fallback — optimizing token usage without degrading frontier model reasoning.
4. Ships an opt-in **frontier eval harness** (`scripts/eval-context.ts`) to benchmark distillation and chunking quality directly against live frontier models (e.g., Gemini 4 Neon).

**Done when all boxes are checked:**
- [ ] `src/provider.ts` parses `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`, `cached_tokens`) from SSE chunks and returns optional `usage` on the `done` event without breaking any existing provider tests.
- [ ] `src/session.ts` persists append-only tree JSONL files under `~/.mte/sessions/<encoded-cwd>/`, reconstructs active lineage via `buildSessionContext()`, supports `/resume`, `/clear`, and git-integrated `/undo` using shadow `GIT_INDEX_FILE` snapshots (never touching the user's real `.git/index`, `HEAD`, `git stash`, or `.gitignore`d files).
- [ ] `src/memory.ts` + `src/tools/memory.ts` + `src/prompt.ts` manage sharded project memory under `~/.mte/memory/<encoded-cwd>/` (`index.md` ≤ 2,000 chars injected into system prompt; topic shards read/written atomically via `replaceFile`, strictly scoped inside the memory directory).
- [ ] `src/context.ts` implements token estimation + real `usage` tracking, duplicate-tool & selective tool pruning (~60% with hysteresis), structured 5-section incremental & chunked distillation (~80% or `/compact [focus]`, using the active model with `tools: []`), and emergency fallback — preserving all `reasoning*`/`extra_content` and `tool_calls`/`tool` pairing invariants.
- [ ] `src/agent.ts`, `src/ui.ts`, `src/term.ts`, and `src/index.ts` wire `/resume`, `/clear`, `/undo`, `/compact`, `/remember`, `/memory`, and the TUI status-line context meter (`42.1k/128k · 33%`).
- [ ] `scripts/eval-context.ts` runs via `bun run eval:context` (opt-in, never executed by `bun test`) to compare `full`, `pruned`, `distilled-single`, and `distilled-chunked` modes on planted-needle recall and token reduction.
- [ ] `docs/architecture.md` and `docs/roadmap.md` are updated per §7.
- [ ] All coordinator public tests (`L1`–`L4`), hidden holdout tests, existing tests (3 consecutive `bun test` runs), `bun run typecheck`, CI matrix, and 100% mutation check pass with clean logs.

---

## 2. Out of Scope

Do **not** implement any of the following in this PR:
- A separate `COMPACT_MODEL` config variable or secondary provider (compaction always uses the active `provider` + `model`).
- Embeddings, vector databases, SQLite, or any external npm dependencies (Bun + git only).
- Interactive `/tree` branch-switcher UI (the JSONL format supports tree branching natively so `/undo` preserves old branches, but a full branch-browser UI is deferred).
- Storing session or memory files inside `<cwd>` (must stay under `~/.mte/` so git `/undo` and `git status` remain completely clean; `<cwd>/AGENTS.md` remains the only repo-local memory file).
- Changing `src/system.md` core coding guidelines beyond mentioning the `memory` tool if needed.

---

## 3. Storage Layout (`pi`-Inspired, Clean Outside Repo)

```text
~/.mte/
├── AGENTS.md                           # Tier 0: Global rules (existing)
├── sessions/
│   └── <encoded-cwd>/                  # Isolated per project; never pollutes git status
│       └── <YYYYMMDD-HHMMSS>_<id>.jsonl  # Append-only tree (id / parentId)
└── memory/
    └── <encoded-cwd>/                  # Tier 1: Sharded project memory
        ├── index.md                    # Compact map (<= 2000 chars) loaded in system prompt
        ├── decisions.md                # Architectural decisions & rationale
        ├── gotchas.md                  # Verified bugs, env quirks, dead ends
        └── <topic>.md                  # On-demand topic shards ([a-z0-9-]+)

<cwd>/
└── AGENTS.md                           # Tier 0: Shared repo rules (existing)
```

### Project Path Encoding (`encodeProjectPath(cwd: string): string`)
1. Normalize `cwd`: try `realpathSync.native(cwd)`, fallback to `resolve(cwd)`.
2. Extract a human-readable slug from the basename (lowercase `[a-z0-9-]`, max 32 chars, fallback `"project"`).
3. Compute `sha256(normalizedPath).slice(0, 12)` (via `Bun.CryptoHasher("sha256")`).
4. Return `${slug}-${hash}` (deterministic, cross-platform safe on Windows/POSIX, immune to `ENAMETOOLONG` and path-separator issues).

---

## 4. Design Decisions & Alternatives

| Topic | Chosen Design | Why |
|---|---|---|
| Session format | `pi`-style append-only JSONL tree (`id`, `parentId`, `head` pointer) | Crash-safe, non-destructive compaction and `/undo` (old branches stay inspectable in the same file). |
| Git `/undo` mechanism | Shadow `GIT_INDEX_FILE` temp file + `git write-tree` / `git checkout-index` | Zero side effects on user's `.git/index`, `HEAD`, `git stash`, or `.gitignore`d files (`node_modules`, `.env`). |
| Sharded memory access | `index.md` in system prompt + sandboxed `memory` tool (`list`/`read`/`save`) | Preserves `tools/read.ts`'s strict `cwd` sandbox while keeping baseline system prompt small and KV-cacheable. |
| Compaction model | Active `provider` + `model`, `tools: []` | Owner decision: no `COMPACT_MODEL` in this PR; no tool schemas sent so the model cannot invoke tools mid-compaction. |
| Large-context compaction | Chunked (Map-Reduce) distillation when compacted slice > 45% of `CONTEXT_WINDOW` | Avoids lost-in-the-middle degradation and prevents compaction itself from overflowing the context window. |
| Prompt cache stability | Hysteresis thresholds (prune at 60% → target 50%; compact at 80% → keep recent 20%) | Avoids mutating prefix messages on every turn, keeping provider KV cache hit rates high. |

---

## 5. Exact Module Contracts

### 5.1 `src/provider.ts` — Usage Parsing

```ts
export type Usage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  cached_tokens?: number;
};

export type Provider = (
  messages: Message[],
  tools: ToolSchema[],
  signal: AbortSignal,
) => AsyncGenerator<
  | { type: "text"; delta: string }
  | { type: "done"; message: AssistantMessage; finishReason: string | null; usage?: Usage }
>;
```

**Rules:**
- On every parsed JSON SSE chunk, inspect `chunk?.usage` **before** skipping chunks without `choices[0]` (OpenAI/OpenRouter send `usage` on a final usage-only chunk with `choices: []`).
- Extract `prompt_tokens` and `completion_tokens` only when both are finite non-negative numbers (`typeof n === "number" && Number.isFinite(n) && n >= 0`).
- Optional `total_tokens`: finite non-negative number if present.
- Optional `cached_tokens`: check `chunk.usage.prompt_tokens_details?.cached_tokens` first, then `chunk.usage.cache_read_input_tokens`; include only if finite non-negative number.
- If multiple chunks contain `usage`, keep the latest valid one.
- Omit `usage` from `done` when the router sent no valid `usage` object.

---

### 5.2 `src/session.ts` — Append-Only Tree JSONL & Git Snapshots

#### JSONL Schema (`version: 1`)

Every line is a single JSON object (UTF-8, `\n`-terminated):

```ts
export type GitSnapshot = {
  head: string;      // 40-char commit SHA, or "" for unborn HEAD
  branch?: string;   // current branch name if attached
  tree: string;      // 40-char git tree SHA of working tree (tracked + untracked non-ignored)
};

export type SessionEntry =
  | { id: string; parentId: null; ts: string; type: "session"; version: 1; cwd: string; model: string; git?: { head: string; branch?: string } }
  | { id: string; parentId: string; ts: string; type: "message"; message: Message; usage?: Usage }
  | { id: string; parentId: string; ts: string; type: "checkpoint"; turn: number; git?: GitSnapshot }
  | { id: string; parentId: string; ts: string; type: "compaction"; summary: string; firstKeptEntryId: string | null; tokensBefore: number; tokensAfter: number; chunks?: number }
  | { id: string; parentId: string; ts: string; type: "head"; targetId: string; reason: "undo" | "resume" };
```

#### Core Exports & Signatures

```ts
export function encodeProjectPath(cwd: string): string;

export type SessionStore = {
  readonly id: string;
  readonly path: string;
  readonly cwd: string;
  leafId(): string;
  entries(): readonly SessionEntry[];
  appendMessage(message: Message, usage?: Usage): Promise<SessionEntry>;
  appendCheckpoint(turn: number, git?: GitSnapshot): Promise<SessionEntry>;
  appendCompaction(data: { summary: string; firstKeptEntryId: string | null; tokensBefore: number; tokensAfter: number; chunks?: number }): Promise<SessionEntry>;
  moveHead(targetId: string, reason: "undo" | "resume"): Promise<SessionEntry>;
  activeLineage(): SessionEntry[];
  lastTurnCheckpoint(): { checkpoint: Extract<SessionEntry, { type: "checkpoint" }>; parentBeforeTurn: string } | undefined;
};

export async function createSession(opts: {
  cwd: string;
  model: string;
  home?: string;
  git?: { head: string; branch?: string };
  now?: Date;
}): Promise<SessionStore>;

export async function loadSession(filePath: string): Promise<SessionStore>;

export type SessionSummary = {
  id: string;
  path: string;
  cwd: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  preview: string; // first user message, clipped to 80 chars
  git?: { head: string; branch?: string };
};

export async function listSessions(cwd: string, opts?: { home?: string; limit?: number }): Promise<SessionSummary[]>;

export function buildSessionContext(entries: readonly SessionEntry[], leafId?: string): {
  messages: Message[];
  latestSummary?: string;
  lastUsage?: Usage;
};

export async function captureGitSnapshot(cwd: string): Promise<GitSnapshot | undefined>;

export async function restoreGitSnapshot(
  cwd: string,
  snapshot: GitSnapshot,
  opts?: { force?: boolean },
): Promise<{
  ok: boolean;
  restored: number;
  removed: number;
  warning?: string;
  reason?: string;
}>;
```

#### Behavioral Contracts
1. **Append-only writes**:
   - Create parent directory (`mkdir(..., { recursive: true })`) with mode `0o700` on POSIX.
   - Each append serializes `JSON.stringify(entry) + "\n"` and appends cleanly (serialized via an internal promise queue so concurrent calls never interleave lines).
   - File permissions on creation: `0o600` on POSIX (sessions may contain sensitive project snippets).
2. **Corrupt tail tolerance (`loadSession`)**:
   - Parse line-by-line. If the **very last line** is truncated/invalid JSON (e.g., process killed mid-write), ignore only that trailing partial line.
   - If the header (line 1) is missing/invalid or `type !== "session"`, throw `Error("invalid session file: ...")`.
   - Active `leafId` is determined by the last entry in the file: if it is `{ type: "head", targetId }`, active leaf is `targetId`; otherwise it is that entry's `id`.
3. **`buildSessionContext(entries, leafId?)`**:
   - Walk backward from active `leafId` via `parentId` to root (guard against cycles with a `visited` set).
   - Reverse to chronological order.
   - Find the **last** `compaction` entry in this lineage:
     - If present: emit a single summary user message (`formatCompactionMessage(entry.summary)`) followed by all `message` entries from `firstKeptEntryId` (inclusive) to `leafId` (if `firstKeptEntryId` is `null` or not found in lineage, only messages strictly after the `compaction` entry are kept).
     - Ensure strict chat-template compliance: if the summary message is immediately followed by a `user` message, merge them with `"\n\n"` (never two consecutive `user` turns).
   - Also validate/repair tool-call integrity: never return an assistant `tool_calls` message without its matching `tool` results.
4. **Git Shadow Snapshots (`captureGitSnapshot` / `restoreGitSnapshot`)**:
   - All git commands MUST run via `spawnTool` from `src/tools/guard.ts` with cleared `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `LC_ALL=C`, `GIT_DISCOVERY_ACROSS_FILESYSTEM=1`.
   - `captureGitSnapshot(cwd)`:
     - Check `git rev-parse --is-inside-work-tree` === `"true"`. If not a git repo, return `undefined`.
     - Read `head` (`git rev-parse HEAD`, or `""` if unborn HEAD) and `branch` (`git branch --show-current` / `git symbolic-ref --short HEAD`).
     - Create a unique temp index path in `os.tmpdir()` (e.g. `mte-idx-<uuid>`). Note: do **not** pre-create an empty file (git rejects a 0-byte index file).
     - Run `git add -A` with `GIT_INDEX_FILE=<tmpIdx>`, then `git write-tree` with `GIT_INDEX_FILE=<tmpIdx>` → captures exact working tree state (tracked + untracked non-ignored files) into a git tree object.
     - Always remove `<tmpIdx>` in `finally`.
   - `restoreGitSnapshot(cwd, snapshot, opts?)`:
     - Verify `cwd` is still a git work tree. If not, return `{ ok: false, restored: 0, removed: 0, reason: "not a git repository" }`.
     - Check current `head` and `branch`: if `snapshot.head` is non-empty and current `head !== snapshot.head` (repo moved/committed externally) and `!opts?.force`, return `{ ok: false, restored: 0, removed: 0, reason: "git HEAD changed since checkpoint (external commits or branch switch); chat turn undone, files left untouched" }`.
     - Capture current working tree (`currentSnap`) via shadow index. If `currentSnap?.tree === snapshot.tree`, return `{ ok: true, restored: 0, removed: 0 }`.
     - List files in `currentSnap.tree` and `snapshot.tree` via `git ls-tree -r -z --name-only <tree>`.
     - Files in `current \ target`: unlink each file (resolved strictly inside `cwd`), count as `removed`.
     - Files in `target`: using a temp `GIT_INDEX_FILE`, run `git read-tree <snapshot.tree>` then `git checkout-index -a -f` (writes files to working tree without touching the user's real `.git/index` or `.gitignore`d files). Count restored/modified files.
     - Always remove temp index in `finally`.
5. **Resume git-drift check**:
   - When `/resume` loads a session that recorded `git.head` / `git.branch`, compare with current repo `head`/`branch`. If either differs, print a non-blocking warning:
     `⚠ Repo state changed since session was saved (saved: <branch>@<shortHead>, now: <curBranch>@<curShortHead>). /undo will not overwrite newer commits.`

---

### 5.3 `src/memory.ts`, `src/tools/memory.ts`, `src/prompt.ts` — Sharded Project Memory

#### Directory & Slug Rules
- Root: `join(home, ".mte", "memory", encodeProjectPath(cwd))`.
- Valid topic slug: `/^[a-z0-9][a-z0-9-]{0,47}$/` (rejects `index`, `..`, slashes, uppercase, spaces).
- Default standard topics: `decisions`, `gotchas`, `architecture`, `preferences`.
- Shard size cap: `MAX_SHARD_CHARS = 16_000` (16 KB per shard).
- Index size cap: `MAX_INDEX_CHARS = 2_000` (~500 tokens) — injected into system prompt once at session startup.

#### Core Exports (`src/memory.ts`)

```ts
export const MAX_INDEX_CHARS = 2_000;
export const MAX_SHARD_CHARS = 16_000;

export function memoryDir(cwd: string, home?: string): string;
export function isValidTopic(topic: string): boolean;

export type ShardInfo = {
  topic: string;
  lines: number;
  chars: number;
  summary: string; // first non-heading non-empty line, clipped to 100 chars
};

export async function listShards(cwd: string, opts?: { home?: string }): Promise<ShardInfo[]>;
export async function readShard(cwd: string, topic: string, opts?: { home?: string }): Promise<string | undefined>;
export async function readMemoryIndex(cwd: string, opts?: { home?: string }): Promise<string | undefined>;

export async function appendMemoryNote(
  cwd: string,
  topic: string,
  note: string,
  opts?: { home?: string; now?: Date },
): Promise<{ topic: string; added: boolean; reason?: string }>;

export async function writeShard(
  cwd: string,
  topic: string,
  content: string,
  opts?: { home?: string },
): Promise<{ topic: string; chars: number }>;

export async function rebuildMemoryIndex(cwd: string, opts?: { home?: string }): Promise<string>;

export async function distillMemoryFromSummary(
  cwd: string,
  summary: string,
  opts?: { home?: string; now?: Date },
): Promise<{ updatedTopics: string[]; notesAdded: number }>;
```

**Rules:**
- All file writes go through `replaceFile` from `src/tools/guard.ts` (atomic temp-file + rename, `0o600` on POSIX) after validating target stays strictly inside `memoryDir(cwd, home)`.
- `appendMemoryNote`:
  - Normalizes note (`trim()`, collapses internal `\r\n` → `\n`). Rejects empty note.
  - Deduplicates against existing bullets in that shard (case-insensitive trimmed match): if already present, returns `{ topic, added: false, reason: "duplicate" }`.
  - Formats entry as `- [YYYY-MM-DD] <note>`.
  - Enforces `MAX_SHARD_CHARS`: if appending would exceed `MAX_SHARD_CHARS`, throws `Error("memory shard \"<topic>\" is full (max 16000 chars); consolidate or use another topic")`.
  - Automatically calls `rebuildMemoryIndex()` so `index.md` is always in sync.
- `rebuildMemoryIndex`:
  - Scans all `<topic>.md` shards (excluding `index.md`), sorts alphabetically, formats a compact markdown table/list:
    ```markdown
    - `decisions` (12 lines): Use shadow GIT_INDEX_FILE for /undo snapshots...
    - `gotchas` (5 lines): Bun.spawn inherits startup env unless childEnv() is passed...
    ```
  - Clips cleanly at line boundary to `<= MAX_INDEX_CHARS`. If zero shards exist, removes `index.md` if present and returns `""`.
- `distillMemoryFromSummary`:
  - Parses bullet items under `## Decisions & Rationale` → `decisions` shard and `## Verified Facts & Dead Ends` → `gotchas` shard (only durable bullets, skipping ephemeral ones like "currently editing line X" or empty/placeholder `"None"`).
  - Deduplicates and ignores shard-full errors silently (best-effort; never breaks compaction).

#### `src/tools/memory.ts` (Model Tool)
- Tool name: `"memory"`, `dangerous: false` (strictly sandboxed inside `~/.mte/memory/<encoded-cwd>/`, cannot read/write anything outside it).
- Parameters:
  - `action`: `"list" | "read" | "save"` (required)
  - `topic`: `string` (required for `read` and `save`; must match `isValidTopic`)
  - `note`: `string` (required for `save`; appended with dedup via `appendMemoryNote`)
- Returns formatted shard list, shard content, or `"saved to memory/<topic>.md"` / `"already recorded in memory/<topic>.md"`.

#### `src/prompt.ts` Update
- After `# AGENTS.md (global)` and `# AGENTS.md (project)`, call `readMemoryIndex(cwd, { home })`.
- If non-empty, append:
  ```markdown
  # Project Memory Index

  Use the `memory` tool (`action: "read"`, `topic: "<name>"`) to load a shard on demand, or `action: "save"` to record durable project decisions/gotchas.

  <index.md contents>
  ```
- Still built **once** at startup so the system prompt prefix stays 100% cacheable.

---

### 5.4 `src/context.ts` — Token Accounting, Pruning, Structured & Chunked Distillation

#### Constants & Thresholds
- `PRUNE_THRESHOLD = 0.60` (trigger selective tool pruning at 60% of `contextWindow`)
- `PRUNE_TARGET = 0.50` (hysteresis target: stop pruning once estimated usage ≤ 50%)
- `COMPACT_THRESHOLD = 0.80` (trigger structured distillation at 80% of `contextWindow`)
- `KEEP_RECENT_RATIO = 0.20`, `KEEP_RECENT_MAX = 20_000` (`keepRecentTokens = Math.min(20_000, Math.floor(contextWindow * 0.20))`)
- `CHUNK_BUDGET_RATIO = 0.45` (`chunkBudget = Math.max(4_000, Math.floor(contextWindow * 0.45))`)
- `MIN_TOOL_PRUNE_CHARS = 400` (do not bother pruning tiny tool results)

#### Core Exports & Signatures

```ts
export type ContextStatus = {
  used: number;
  limit: number;
  percent: number; // 0..100+ integer
  source: "usage" | "estimate";
  cachedTokens?: number;
};

export function estimateTextTokens(text: string): number;
export function estimateMessageTokens(msg: Message): number;
export function estimateMessagesTokens(messages: readonly Message[], system?: string): number;

export function createContextTracker(opts: { contextWindow: number; system?: string }): {
  status(messages: readonly Message[]): ContextStatus;
  recordUsage(usage: Usage, messageCountAtCall: number): void;
  reset(): void;
};

export type PruneResult = {
  messages: Message[];
  prunedCount: number;
  tokensBefore: number;
  tokensAfter: number;
};

export function pruneToolResults(
  messages: readonly Message[],
  opts: { contextWindow: number; system?: string; targetTokens?: number; keepRecentTokens?: number },
): PruneResult;

export type CompactResult = {
  messages: Message[];
  summary: string;
  firstKeptIndex: number; // index in original messages where verbatim tail begins
  tokensBefore: number;
  tokensAfter: number;
  chunks: number;         // 1 for single-shot, >1 for chunked map-reduce
  fallback?: boolean;     // true if emergency fallback was used
  warning?: string;
};

export async function compactMessages(
  messages: readonly Message[],
  opts: {
    provider: Provider;
    contextWindow: number;
    system?: string;
    previousSummary?: string;
    focus?: string;
    keepRecentTokens?: number;
    signal: AbortSignal;
  },
): Promise<CompactResult>;

export function findCutIndex(
  messages: readonly Message[],
  keepRecentTokens: number,
): number; // always 0 or the index of a `user` message; never inside an assistant+tool group
```

#### Behavioral Contracts
1. **Token Estimation (`estimateTextTokens`)**:
   - Pure, deterministic, zero deps.
   - Splits heuristic between ASCII prose (~4 chars/token), code/JSON punctuation density (~3.2 chars/token when symbol ratio > 12%), and non-ASCII UTF-8 characters (Vietnamese/CJK ~1.8 chars/token).
   - `estimateMessageTokens` includes role overhead (+4 tokens), `content`, `tool_calls` (name + arguments), and reasoning fields (`reasoning`, `reasoning_content`, `reasoning_details` serialized length) — because routers count reasoning tokens when echoed.
2. **Context Tracker (`createContextTracker`)**:
   - Before any `usage` arrives: `source = "estimate"`, `used = estimateMessagesTokens(messages, system)`.
   - After `recordUsage(usage, countAtCall)`: base is `usage.prompt_tokens + usage.completion_tokens`, plus `estimateMessagesTokens(messages.slice(countAtCall))` for any tool results or user turns appended since that call. `source = "usage"`.
   - `reset()` clears recorded `usage` (called on `/clear`, `/compact`, `/undo`, `/resume`).
3. **Cut Boundary Invariant (`findCutIndex`)**:
   - Walks backward from `messages.length - 1`, grouping atomic blocks:
     - A `user` message starts a turn.
     - An `assistant` message with `tool_calls` + all its immediately following `tool` messages form an **indivisible atomic group**.
   - Accumulates tokens until reaching `keepRecentTokens`, then snaps to the nearest **`user` message boundary** such that:
     - Index is either `0` (nothing to cut) or `messages[cut].role === "user"`.
     - Never splits an `assistant(tool_calls)` from its `tool` results.
     - Never leaves `0` messages in the kept tail if there is at least 1 `user` message (always keeps at least the latest user turn).
4. **Layer 2 — Selective Tool Pruning (`pruneToolResults`)**:
   - Never mutates input messages (returns cloned array with replaced `tool` objects only where pruned).
   - Protects the recent tail (`index >= findCutIndex(messages, keepRecentTokens)`).
   - **Pass 1 (Duplicate/Superseded Tool Outputs)**: scan older tool results for duplicate `read`/`glob`/`search` calls (same tool + same normalized arguments) or `read` calls for a file later modified by `write`/`edit`. Prune older superseded results first.
   - **Pass 2 (Oldest-first Large Tool Outputs)**: if still above `targetTokens`, prune oldest remaining tool results with `content.length >= MIN_TOOL_PRUNE_CHARS` (skipping already-pruned stubs starting with `[pruned: `).
   - Stub format:
     `[pruned: <toolName> <shortArg> (<chars> chars, <lines> lines) — re-run if needed]`
     (derived by matching `tool_call_id` back to its `assistant.tool_calls` entry; fallback `[pruned: tool output (<chars> chars, <lines> lines)]`).
   - **Hard Invariant**: NEVER touches any `assistant` message or its `reasoning`, `reasoning_content`, `reasoning_details`, or `tool_calls[].extra_content`.
5. **Layer 3 — Structured Incremental & Chunked Distillation (`compactMessages`)**:
   - Computes `cut = findCutIndex(messages, keepRecentTokens)`.
   - If `cut === 0` (cannot cut without losing the only/latest turn), returns unchanged with `warning: "nothing old enough to compact"`.
   - Older slice = `messages.slice(0, cut)`; kept tail = `messages.slice(cut)`.
   - **Single-shot vs. Chunked (Map-Reduce)**:
     - If `estimateMessagesTokens(older) <= chunkBudget`: run 1 distillation call (`chunks = 1`).
     - Else: partition `older` along `user`-message boundaries into `K >= 2` chunks, each ≤ `chunkBudget` (if a single turn exceeds `chunkBudget`, prune its tool outputs inside that chunk before sending). Distill each chunk into the 5-section format, then run 1 final merge call combining `[previousSummary?, ...chunkSummaries]` into a single clean 5-section summary (`chunks = K`).
   - **Distillation Prompt Contract**:
     - Sent to `opts.provider(distillMessages, [], opts.signal)` (`tools: []` — **never** pass tools!).
     - Instructs the model to output **exactly** these 5 markdown sections, concise and factual (no fluff, preserve exact file paths, symbols, commands, error messages, and user constraints):
       ```markdown
       ## Goal & Invariants
       ## Decisions & Rationale
       ## Files & Symbols
       ## Verified Facts & Dead Ends
       ## Active Work & Next Step
       ```
     - If `opts.previousSummary` is provided, passes it explicitly and instructs incremental merge (preserve still-valid invariants/decisions, drop obsolete items).
     - If `opts.focus` is provided (from `/compact <focus>`), adds a `## Focus` directive prioritizing that topic.
   - **Assembling the Compacted History**:
     - Summary wrapper:
       ```markdown
       [Context summary from earlier turns]

       <summary>
       ```
     - Since `kept[0]` is a `user` message (guaranteed by `findCutIndex`), merge the summary prefix into `kept[0]` (`{ role: "user", content: `${summaryBlock}\n\n${kept[0].content}` }`) — **guaranteeing no two consecutive `user` messages** (strict Mistral/Gemma/vLLM template rule in `architecture.md` §2).
6. **Layer 4 — Emergency Fallback**:
   - Triggered ONLY during automatic compaction (not explicit `/compact`, which should report the error clearly to the user unless `allowFallback` is set) if `opts.provider` throws, returns empty text, or fails with HTTP 400/overflow:
     - Runs aggressive pruning (all older tool results pruned, even `< 400` chars) and drops oldest turns up to `cut`, retaining `previousSummary` if any + kept tail.
     - Sets `fallback: true` and `warning: "compaction failed (<reason>); fell back to truncation"`.
   - If `opts.signal.aborted`, rethrows/aborts cleanly without mutating history.

---

### 5.5 `src/agent.ts`, `src/ui.ts`, `src/term.ts`, `src/index.ts` Integration

#### `src/agent.ts`
- Add two new `AgentEvent` variants (loop still never prints):
  ```ts
  | { type: "usage"; usage: Usage; context?: ContextStatus }
  | { type: "context"; action: "prune" | "compact" | "fallback"; before: number; after: number; chunks?: number; warning?: string }
  ```
- Optional `createAgent` options (all optional so every existing test keeps passing unchanged):
  - `beforeModelCall?: (messages: Message[], signal: AbortSignal) => Promise<Message[] | void>` — called at the top of each `loop` turn before `o.provider(...)`. If it returns a new `Message[]`, `messages.splice(0, messages.length, ...next)`.
  - `onUsage?: (usage: Usage, messageCount: number) => ContextStatus | undefined`
  - `onMessage?: (message: Message, usage?: Usage) => void | Promise<void>` — called whenever a finalized message (`user`, `assistant`, `tool`) is committed (and after rollback is settled).
- Add `replaceMessages(next: readonly Message[]): void` on the returned agent handle: throws `Error("agent is busy: cannot modify history while running")` if `running`, otherwise replaces `messages` cleanly.

#### `src/ui.ts` (`routeInput`)
- Extend `Input` command union:
  `"exit" | "model" | "thinking" | "resume" | "clear" | "undo" | "compact" | "remember" | "memory"`
- Strict parsing rules:
  - `/exit`, `/clear`, `/undo`: exact whole line, **no arguments** (`/undo that` → normal prompt).
  - `/model`, `/thinking`, `/resume`: 0 or 1 whitespace-free token (`/resume abc123` → command; `/resume the work` → prompt).
  - `/compact`: bare `/compact` or `/compact <focus text...>` (single line).
  - `/remember`: bare `/remember` (shows usage) or `/remember <note...>` (single line; optional `<topic>: <note>` prefix, defaults to `decisions`).
  - `/memory`: bare `/memory` (lists shards), `/memory list`, or `/memory read <topic>`.
  - Multi-line blocks (`routeBlock`) are STILL never commands.

#### `src/term.ts` (Status Line Context Meter)
- Add optional `context?: { used: number; limit: number }` to `renderBar` options and `Term.setContext(ctx?: { used: number; limit: number })`.
- Format: compact `42.1k/128k (33%)` (or `850/128k (1%)` below 1k), styled `dim` normally, `warn` (`220`) when ≥ 75%, `error` (`167`) when ≥ 90%.
- Narrow-terminal fallback order: drop `context` at `< 55` cols, then `cwd/branch` at `< 40`, `effort` at `< 30`, `model` at `< 20`.

#### `src/index.ts` (Command Behavior & Lifecycle)
- At startup:
  1. Create a new session via `createSession({ cwd, model: cfg.model, git: ... })` (lazy or eager — eager after config/gitCheck so `/resume` can replace it cleanly).
  2. Create `ContextTracker({ contextWindow: cfg.contextWindow, system })`.
  3. Wire `beforeModelCall` → if `tracker.status(messages).used / cfg.contextWindow >= 0.60`, run `pruneToolResults`; if still `>= 0.80`, run `compactMessages` (with `allowFallback: true`), persist `compaction` entry to session, run `distillMemoryFromSummary`, reset tracker, emit `context` event.
  4. Before each `agent.prompt(text)`: capture `gitSnapshot = await captureGitSnapshot(cwd)` and record `session.appendCheckpoint(turn, gitSnapshot)`.
- Commands while busy:
  - `/clear`, `/undo`, `/resume`, `/compact` refuse while a turn is running: print `cannot run /<cmd> while a turn is in progress (press Ctrl+C to stop first)\n` (no corruption!).
  - `/remember`, `/memory` are safe anytime.
- **`/clear`**: resets `agent.replaceMessages([])`, starts a fresh `SessionStore`, resets `tracker`, clears TUI context meter, prints `cleared: started new session <shortId>\n`.
- **`/undo`**:
  - Looks up `session.lastTurnCheckpoint()`. If none, prints `nothing to undo\n`.
  - Calls `session.moveHead(parentBeforeTurn, "undo")`, rebuilds active context with `buildSessionContext`, updates `agent.replaceMessages(...)`, resets `tracker`.
  - If checkpoint has `git`, calls `restoreGitSnapshot(cwd, checkpoint.git)` and reports exact outcome (`undid last turn (restored N files, removed M files)` or warning if HEAD drifted / not a git repo).
- **`/resume [id]`**:
  - Without `id`: lists recent sessions via `listSessions(cwd)`. In TUI mode uses `term.pick(...)`; in line mode prints a compact numbered table with IDs and usage hint `/resume <id>`.
  - With `id` (exact or unique prefix match): loads session via `loadSession`, calls `buildSessionContext`, updates `agent.replaceMessages(...)`, resets `tracker`, updates TUI context meter, checks git drift warning, prints `resumed session <id> (<N> messages)\n`.
- **`/compact [focus]`**:
  - Runs `compactMessages` immediately (no fallback masking errors — reports error cleanly if provider fails), persists `compaction` entry in session, runs `distillMemoryFromSummary`, replaces `agent` messages, resets `tracker`, prints `compacted: <before> → <after> tokens (<chunks> chunk(s))\n`.
- **`/remember [topic:] <note>`**:
  - Parses optional `<topic>:` prefix if `isValidTopic(prefix)` (else defaults to `decisions`).
  - Calls `appendMemoryNote(cwd, topic, note)`, prints confirmation (`remembered in memory/<topic>.md` or `already in memory/<topic>.md`).
- **`/memory [list | read <topic>]`**:
  - Lists shards with line counts and summaries, or prints the requested shard content (cleaned via `clean()`).

---

### 5.6 `scripts/eval-context.ts` — Frontier Distillation & Chunking Eval Harness

- Invoked manually via `bun run eval:context` (package.json script `"eval:context": "bun --no-env-file scripts/eval-context.ts"`).
- **Never** invoked by `bun test` or CI.
- Uses `loadConfig` + `createProvider` from `src/` so it tests the user's real configured frontier model (e.g. Gemini 4 Neon).
- **Benchmark Suite**:
  - Builds a realistic synthetic long-horizon coding transcript (~40–80 turns, noisy `read`/`shell`/`search` outputs) with **planted needles** across early, middle, and late turns:
    1. Early hard invariant (e.g. "never add external dependencies; target port is 9443")
    2. Mid-session dead end (e.g. "tried approach X on `src/auth.ts:42`, failed with `E_SIG_MISMATCH`")
    3. Exact modified file + symbol + line range
    4. Late user pivot / priority change
  - Evaluates 4 pipelines: `full`, `pruned`, `distilled-single`, `distilled-chunked`.
  - Runs 4 verification probes against each pipeline's resulting context and scores:
    - **Token reduction %** (`1 - after/before`)
    - **Needle recall** (`k / N` exact factual checks)
    - **Continuity pass** (whether model proposes the right next step without repeating the dead end)
  - Prints a clean Markdown summary table to stdout and optionally writes JSON with `--out <file>`.

---

## 6. Security & Edge Cases

- **No path traversal in memory/session**: `encodeProjectPath` hashes `cwd`; `isValidTopic` strictly allows `/^[a-z0-9][a-z0-9-]{0,47}$/`; `memory.ts` verifies resolved paths stay inside `memoryDir` via `realTargetIn`.
- **No secret leakage**:
  - Session JSONL and memory shards are written `0o600` on POSIX (and directories `0o700`).
  - `TAVILY_API_KEY` and `OPENAI_API_KEY` are never written into session metadata or memory.
  - All git subprocesses go through `spawnTool()` (`childEnv()` + cleared `GIT_*` vars).
- **No repo pollution**: `~/.mte/sessions/` and `~/.mte/memory/` live strictly outside `<cwd>`.
- **Terminal safety**: all session previews, shard names, shard contents, and git warnings printed to stdout/TUI pass through `clean()`.
- **Reasoning replay invariant**: pruning and compaction NEVER strip `reasoning*` or `extra_content` from retained assistant messages, and NEVER orphan a `tool_call` from its `tool` result.
- **Unborn git repo / detached HEAD / non-git folder**: `captureGitSnapshot` and `restoreGitSnapshot` handle all three cleanly without crashing.
- **Busy-state guards**: `/clear`, `/undo`, `/resume`, `/compact` cannot race with an active `agent.prompt()` run.
- **Test isolation**: all existing tests (`test/repl.test.ts`, `test/prompt.test.ts`, etc.) must pass an isolated `HOME`/`USERPROFILE` so host `~/.mte/sessions` and `~/.mte/memory` are never touched or read during `bun test`.

---

## 7. Planned Documentation Updates (Requires Owner Sign-Off)

Upon owner sign-off of this plan, update:
1. **`docs/architecture.md`**:
   - Directory structure: add `src/memory.ts`, `src/tools/memory.ts`, `scripts/eval-context.ts`, update `src/session.ts` and `src/context.ts` descriptions.
   - §1 Provider: document `usage` parsing (`Usage` type on `done`).
   - §2 Agent loop: document `usage` & `context` events, `beforeModelCall`/`onMessage`/`onUsage`, `replaceMessages`.
   - §3 Tools: add `memory` tool (7 tools total, or 8 including `glob`).
   - §4–§5 Memory & Sessions: replace minimalist §5 with the `pi`-style append-only tree JSONL + git shadow snapshot design and sharded `~/.mte/memory/<encoded-cwd>/` + `index.md` design.
   - §6 Context: replace minimalist §6 with the 4-layer pipeline (clip+dedup, hysteresis selective pruning, structured incremental & chunked distillation, emergency fallback).
   - §7c & §8: document status-line context meter and `/resume`, `/clear`, `/undo`, `/compact`, `/remember`, `/memory` commands.
2. **`docs/roadmap.md`**:
   - Update Step 3 (Sessions: tree JSONL, git-integrated `/undo` & `/resume`, `/clear`) and Step 4 (Context & Sharded Memory: `usage` tracking, sharded memory + `/remember` + `memory` tool, selective pruning, structured & chunked distillation + `/compact`, frontier eval harness) and tick checkboxes in the PR.

---

## 8. Implementation Slices

Implement in this exact order; verify `bun run typecheck` and tests after each slice:

1. **Slice 0 (Docs)**: Update `docs/architecture.md` and `docs/roadmap.md` per §7.
2. **Slice 1 (`src/provider.ts`)**: Parse `usage` (including `cached_tokens`) on SSE chunks and attach optional `usage` to `done`.
3. **Slice 2 (`src/session.ts`)**: `encodeProjectPath`, append-only tree JSONL (`createSession`, `loadSession`, `listSessions`, `buildSessionContext`), and shadow-index git snapshots (`captureGitSnapshot`, `restoreGitSnapshot`).
4. **Slice 3 (`src/memory.ts` + `src/tools/memory.ts` + `src/tools/index.ts` + `src/prompt.ts`)**: Sharded project memory, atomic `replaceFile`, `index.md` auto-rebuild, `memory` tool, and `buildSystem()` index injection.
5. **Slice 4 (`src/context.ts`)**: `estimateTextTokens`, `createContextTracker`, `findCutIndex`, `pruneToolResults` (dedup + selective), `compactMessages` (structured 5-section incremental + chunked map-reduce + emergency fallback).
6. **Slice 5 (`src/agent.ts` + `src/ui.ts` + `src/term.ts` + `src/index.ts`)**: Loop hooks & events, `routeInput` commands, status-line context meter, full REPL wiring for `/resume`, `/clear`, `/undo`, `/compact`, `/remember`, `/memory`, and test isolation in `test/repl.test.ts`.
7. **Slice 6 (`scripts/eval-context.ts` + `package.json`)**: Frontier model distillation & chunking eval harness (`bun run eval:context`).

---

## 9. Test Plan (`L1`–`L4` + Hidden Holdout + Mutation Check + Eval)

All test files follow `CLAUDE.md`'s mandatory level structure (`describe("L1 ...")`, `L2`, `L3`, `L4`), run 100% offline with fake providers/temp dirs/temp git repos, and never touch the user's real `~/.mte/`:

- **`test/provider.test.ts`** (extend):
  - `L1`: usage-only final chunk populates `done.usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`, `cached_tokens`).
  - `L2`/`L4`: Anthropic-style `cache_read_input_tokens`, negative/NaN usage fields ignored, missing usage omits field.
- **`test/session.test.ts`** (new):
  - `L1`: create/append/load tree JSONL, `buildSessionContext` linear & post-compaction lineage, `listSessions` ordering & preview.
  - `L2`: `encodeProjectPath` cross-platform determinism, corrupt trailing partial line recovery, tree branching after `/undo` preserves old branch.
  - `L3`: invalid header throws, git snapshot & restore in real temp git repo (modified tracked file, deleted tracked file, newly created untracked file removed, `.gitignore`d file untouched, user's staged `.git/index` untouched), external HEAD drift refuses destructive file overwrite.
  - `L4`: unborn HEAD repo, non-git directory fallback, concurrent appends stay valid JSONL, `compaction` + adjacent `user` merge invariant, cycle guard in `buildSessionContext`.
- **`test/memory.test.ts`** (new):
  - `L1`: `appendMemoryNote`, `readShard`, `listShards`, `rebuildMemoryIndex`, `buildSystem` includes `# Project Memory Index`, `memory` tool `list`/`read`/`save`.
  - `L2`: dedup (case/whitespace insensitive), `index.md` clipped cleanly at `<= 2000` chars on line boundary, `distillMemoryFromSummary` routes Decisions → `decisions` and Verified Facts → `gotchas`.
  - `L3`: invalid topic slugs (`../x`, `index`, `UPPER`, empty) rejected, `MAX_SHARD_CHARS` overflow error, symlink escape rejected.
  - `L4`: empty shard cleanup removes stale `index.md`, `distillMemoryFromSummary` ignores placeholder `"None"` and never throws when a shard is full.
- **`test/context.test.ts`** (new):
  - `L1`: `estimateTextTokens` (prose vs code vs Vietnamese), `ContextTracker` (`estimate` → `usage` → delta → `reset`), `pruneToolResults` stub format, `compactMessages` single-shot 5-section summary.
  - `L2`: `findCutIndex` never splits `assistant(tool_calls)` + `tool` results and always lands on a `user` message; compacted summary merges cleanly with `kept[0]` (no consecutive `user` turns); duplicate tool-read dedup runs before oldest-first pruning.
  - `L3`: chunked (map-reduce) distillation triggers when older slice exceeds `chunkBudget` (`chunks > 1`), incremental distillation passes `previousSummary`, emergency fallback on provider error/400/empty reply, abort signal propagates without mutating history.
  - `L4`: `reasoning`, `reasoning_content`, `reasoning_details`, and `tool_calls[].extra_content` remain byte-identical after pruning; hysteresis prevents re-pruning when below target; single huge turn exceeding `chunkBudget` still compacts without crashing.
- **`test/ui-fx.test.ts` & `test/repl.test.ts`** (extend):
  - `routeInput` strict parsing for `/resume`, `/clear`, `/undo`, `/compact`, `/remember`, `/memory` (and non-commands like `/undo that`, `/resume the task`).
  - `renderBar` context meter formatting, warning/error thresholds, and narrow-width graceful degradation.
  - E2E REPL flows with fake provider: `/compact`, `/undo`, `/clear`, `/resume`, `/remember`, busy-state rejection.
- **Hidden holdout tests** (kept in coordinator's isolated workspace during implementation): adversarial git states, symlinked cwd, multi-round compaction with DeepSeek/OpenRouter reasoning replay, race conditions on rapid undo/resume.
- **Mutation check**: 100% non-equivalent mutants caught across `session.ts`, `memory.ts`, `context.ts`, `provider.ts` usage, and `ui.ts` routing.
- **Live frontier eval**: run `bun run eval:context` against Gemini 4 Neon after implementation and include metrics in the PR review notes.

---

## 10. Open Decisions

All major decisions were resolved with the owner on 2026-12-05:
- Scope: Sessions + Sharded Memory + Context Engine + Frontier Eval in one PR on `feat/memory-context`.
- No `COMPACT_MODEL` in this PR (always use active model).
- Git-integrated `/undo` and `/resume` via shadow `GIT_INDEX_FILE` snapshots.
- `pi`-style `~/.mte/{sessions,memory}/<encoded-cwd>/` storage outside `<cwd>`.
- `docs/architecture.md` and `docs/roadmap.md` updated to reflect the upgraded design.
