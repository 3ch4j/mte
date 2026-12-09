# Plan: Memory v2 — Full CRUD, `_global` Scope, `index.md` v2 & Durable Compaction Flush (`feat/memory-v2`)

> **Status:** **Approved** (owner sign-off 2026-12-09 via `/grill-me`). This plan authorizes the corresponding updates to `docs/architecture.md` (§4, §5, §6, §7) and `docs/roadmap.md` (Step 5c) described in §5.
> **Primary readers:** Owner, Coordinator, Implementer.
> **Target branch:** `feat/memory-v2` off `main` (clean branch containing only Memory v2 diff; `feat/editable-transcript` stays on its own branch).
> **Prerequisites to read first:** `CLAUDE.md`, `docs/architecture.md` §4–§7, `docs/plan-memory-context.md` §5.3, `docs/plan-editable-transcript.md`, `src/memory.ts`, `src/tools/memory.ts`, `src/prompt.ts`, `src/context.ts`, `src/ui.ts`, `src/index.ts`, `test/memory.test.ts`.

---

## 1. Goal & Acceptance Criteria (Definition of Done)

**Goal:** Upgrade mte's sharded memory from append-only project notes into a full lifecycle memory system (`project` + `_global` scopes) with exact-match `update`/`delete`, whole-shard `consolidate`, exact `search` + token-scored `recall`, a combined-budget `index.md` v2 in the system prompt, and structured `ADD` / `SUPERSEDE` durable memory flushing during compaction.

**Done when all boxes are checked:**
- [ ] **Dual-scope storage & CRUD (`src/memory.ts`)**:
  - Supports `scope: "project" | "global"` (`"project"` default). Project shards live in `~/.mte/memory/<encoded-cwd>/`; global shards live in `~/.mte/memory/_global/` (`globalMemoryDir(home)`).
  - Full CRUD + retrieval helpers: `listShards`, `readShard`, `appendMemoryNote`, `writeShard`, `updateMemoryNote`, `deleteMemoryNote`, `consolidateShard`, `deleteShard`, `searchMemory`, `recallMemory`.
  - `updateMemoryNote(cwd, topic, match, replacement, opts)`: unique case-sensitive substring match on whole logical bullet entries (the bullet line plus any continuation lines immediately following it until the next bullet, heading, or blank line); refuses `0` matches or `> 1` matches with actionable errors; replaces the matched entry with `- [YYYY-MM-DD] <replacement>` (refreshed to `now`), enforces `MAX_SHARD_CHARS`, writes atomically (`0o600`), and rebuilds `index.md`.
  - `deleteMemoryNote(cwd, topic, match, opts)`: unique case-sensitive substring match on whole logical bullet entries; removes the matched entry (or deletes the shard file if no non-heading content remains), writes atomically (`0o600`), and rebuilds `index.md`.
  - `consolidateShard(cwd, topic, content, opts)`: upserts the full shard with cleaned/deduped markdown (rejects empty/whitespace-only content, auto-prepends `# <topic>\n\n` if missing a top-level `# ` heading, enforces `<= MAX_SHARD_CHARS` on the final content), writes atomically (`0o600`), and rebuilds `index.md`.
  - `searchMemory(cwd, query, opts)`: case-insensitive substring search across `project`, `global`, or `all` scopes (optional `topic` filter), returning exact shard, scope, 1-based line number, and matched line (bounded by `limit`, default `20`).
  - `recallMemory(cwd, query, opts)`: zero-dependency token-scored top-K retrieval (TF-IDF / BM25-like normalized token overlap + recency tie-breaker) across bullet entries in `project` + `global` (optional `scope` / `topic` / `limit`, default `limit: 8`).
- [ ] **`index.md` v2 & combined-budget prompt injection (`src/memory.ts`, `src/prompt.ts`)**:
  - `rebuildMemoryIndex(cwd, opts)` builds `index.md` v2 for the target scope (`project` or `global`), preserving the `- \`<topic>\` (<N> lines): <summary>` prefix for backward compatibility and appending compact metadata (` · <E> note(s) · <YYYY-MM-DD>` when entries/dates exist).
  - `readCombinedMemoryIndex(cwd, opts)` combines project `index.md` and `_global/index.md` under a **single shared budget of `MAX_INDEX_CHARS` (`2_000` chars)**: project entries are prioritized first; `_global` entries fill only the remaining budget (under a `## Global` subheading), clipped cleanly at line boundaries.
  - `buildSystem()` injects `# Project Memory Index` whenever either project or `_global` has at least one shard, using `readCombinedMemoryIndex`.
- [ ] **Model-facing `memory` tool v2 (`src/tools/memory.ts`)**:
  - Actions: `"list" | "read" | "save" | "update" | "delete" | "consolidate" | "search" | "recall"`.
  - Optional `scope`: `"project" | "global" | "all"` (`"project"` default for single-shard ops `read`/`save`/`update`/`delete`/`consolidate`; `"all"` default for `list`/`search`/`recall` — with clean backward-compatible formatting when only project shards exist).
  - Auto-approved (no `[y/n]` prompt) since all paths are strictly sandboxed under `~/.mte/memory/` outside `cwd`.
- [ ] **Compaction flush v2 (`src/context.ts`, `src/memory.ts`, `src/index.ts`)**:
  - Compaction distillation prompt adds a 6th section: `## Durable Memory Updates`, instructing the model to emit only high-signal durable changes using `- ADD [topic] <note>`, `- ADD [global:topic] <note>`, `- SUPERSEDE [topic] <old> => <new>`, or `- SUPERSEDE [global:topic] <old> => <new>` (or `- none` when nothing durable changed).
  - `distillMemoryFromSummary(cwd, summary, opts)` parses `## Durable Memory Updates` first:
    - `ADD` → `appendMemoryNote` in the specified scope/topic (skips duplicates/placeholders/invalid topics safely).
    - `SUPERSEDE` → attempts `updateMemoryNote` matching `<old>`; if `<old>` matches `0` notes (or the shard does not exist), falls back to `appendMemoryNote` with `<new>` so durable facts are never lost; if `<old>` is ambiguous (`> 1` matches), skips to avoid creating duplicates.
    - `## Durable Memory Updates` stays intact in `res.summary` (keeping `context.ts` pure); when compaction flush adds or updates ≥ 1 note, the UI prints a concise one-line status (silent when 0 changes).
    - If `## Durable Memory Updates` is absent or empty (e.g. legacy summary or model omitted section 6), falls back to the existing `## Decisions & Rationale` → `decisions` and `## Verified Facts & Dead Ends` → `gotchas` extraction.
    - If `## Durable Memory Updates` is explicitly `- none` / `- n/a`, treats it as an intentional no-op (does **not** run legacy fallback).
- [ ] **REPL commands & system prompt (`src/ui.ts`, `src/index.ts`, `src/system.md`)**:
  - `/remember [global:] [topic:] <note>` supports optional `global:` scope prefix (e.g. `/remember global:preferences Always use bun test`, `/remember global: Always use bun test` → `global:decisions`, and existing `/remember [topic:] <note>` unchanged).
  - `/memory` extends to `/memory [list | read <topic> | search <query> | recall <query> | delete <topic> <match>]` (supporting `global:<topic>` for `read`/`delete` and showing both project & global shards in `list`).
  - `src/system.md` documents the v2 `memory` tool capabilities (`_global` scope, `search`/`recall`, `update`/`delete`/`consolidate`) in concise, static, cacheable prose.
- [ ] **Docs & Tests**: Update `docs/architecture.md` and `docs/roadmap.md` (requires owner sign-off). Existing `test/memory.test.ts` stays green without tampering; new `test/memory-v2.test.ts` (`L1`–`L4`), `test/memory-v2-e2e.test.ts`, hidden holdout tests, 3 consecutive `bun test` runs, `bun run typecheck`, CI, and 100% mutation check pass with clean logs.

---

## 2. Out of Scope

Do **not** implement any of the following in this PR:
- External vector databases, embeddings APIs, SQLite, or any npm dependencies beyond Bun and git.
- Automatic background/periodic consolidation jobs or LLM-driven consolidation calls inside `memory.ts` (the model drives `consolidate` explicitly via the `memory` tool).
- Upgraded `scripts/eval-context.ts` benchmark modes (deferred to PR 4: `feat/context-eval-v2`).
- Changes to `AGENTS.md` loading or `src/transcript.ts`.

---

## 3. Exact Module Contracts

### 3.1 `src/memory.ts`

```ts
export const MAX_INDEX_CHARS = 2_000;
export const MAX_SHARD_CHARS = 16_000;
export const DEFAULT_TOPICS = ["decisions", "gotchas", "architecture", "preferences"] as const;
export const GLOBAL_DIR_NAME = "_global";

export type MemoryScope = "project" | "global";
export type MemoryQueryScope = MemoryScope | "all";

export type ShardInfo = {
  topic: string;
  lines: number;
  chars: number;
  summary: string;
};

export type MemorySearchHit = {
  scope: MemoryScope;
  topic: string;
  line: number; // 1-based line number in the shard file
  text: string;
};

export type MemoryRecallHit = {
  scope: MemoryScope;
  topic: string;
  date?: string; // YYYY-MM-DD if present on the bullet
  note: string;
  score: number;
};

export type MemoryDistillResult = {
  updatedTopics: string[]; // "decisions" for project, "global:preferences" for global
  notesAdded: number;
  notesUpdated: number;
};

export function memoryDir(cwd: string, home?: string): string;
export function globalMemoryDir(home?: string): string;
export function isValidTopic(topic: string): boolean;
export function isValidScope(scope: string): scope is MemoryScope;

export async function listShards(
  cwd: string,
  opts?: { home?: string; scope?: MemoryScope },
): Promise<ShardInfo[]>;

export async function readShard(
  cwd: string,
  topic: string,
  opts?: { home?: string; scope?: MemoryScope },
): Promise<string | undefined>;

export async function readMemoryIndex(
  cwd: string,
  opts?: { home?: string; scope?: MemoryScope },
): Promise<string | undefined>;

export async function readCombinedMemoryIndex(
  cwd: string,
  opts?: { home?: string; maxChars?: number },
): Promise<string | undefined>;

export async function appendMemoryNote(
  cwd: string,
  topic: string,
  note: string,
  opts?: { home?: string; now?: Date; scope?: MemoryScope },
): Promise<{ topic: string; scope?: MemoryScope; added: boolean; reason?: string }>;

export async function writeShard(
  cwd: string,
  topic: string,
  content: string,
  opts?: { home?: string; scope?: MemoryScope },
): Promise<{ topic: string; chars: number }>;

export async function updateMemoryNote(
  cwd: string,
  topic: string,
  match: string,
  replacement: string,
  opts?: { home?: string; now?: Date; scope?: MemoryScope },
): Promise<{ topic: string; scope: MemoryScope; updated: boolean }>;

export async function deleteMemoryNote(
  cwd: string,
  topic: string,
  match: string,
  opts?: { home?: string; scope?: MemoryScope },
): Promise<{ topic: string; scope: MemoryScope; deleted: boolean; shardRemoved?: boolean }>;

export async function consolidateShard(
  cwd: string,
  topic: string,
  content: string,
  opts?: { home?: string; scope?: MemoryScope },
): Promise<{ topic: string; scope: MemoryScope; chars: number; lines: number }>;

export async function searchMemory(
  cwd: string,
  query: string,
  opts?: { home?: string; scope?: MemoryQueryScope; topic?: string; limit?: number },
): Promise<MemorySearchHit[]>;

export async function recallMemory(
  cwd: string,
  query: string,
  opts?: { home?: string; scope?: MemoryQueryScope; topic?: string; limit?: number },
): Promise<MemoryRecallHit[]>;

export async function rebuildMemoryIndex(
  cwd: string,
  opts?: { home?: string; scope?: MemoryScope },
): Promise<string>;

export async function distillMemoryFromSummary(
  cwd: string,
  summary: string,
  opts?: { home?: string; now?: Date },
): Promise<MemoryDistillResult>;
```

**Exact behavioral rules (`src/memory.ts`):**
1. **Path resolution & symlink defense**:
   - `scope = opts.scope ?? "project"`.
   - `dirFor(cwd, scope, home)` returns `scope === "global" ? globalMemoryDir(home) : memoryDir(cwd, home)`.
   - `globalMemoryDir(home)` returns `join(home ?? homedir(), ".mte", "memory", "_global")`.
   - Note: `encodeProjectPath(cwd)` encodes real filesystem paths (always starting with `-` on POSIX or drive prefix on Windows), so `_global` never collides with any encoded project directory.
   - `shardPath` and `indexPath` still run `realTarget` + `isInside(realDir, real)` for both `project` and `global` scopes. Symlinks escaping the scope directory are refused on read/write and ignored during `listShards`/`searchMemory`/`recallMemory`.
2. **Backward compatibility of `listShards` & `appendMemoryNote`**:
   - When `opts.scope` is omitted (`"project"`), `listShards` returns exact `{ topic, lines, chars, summary }` objects (preserving `test/memory.test.ts` deep equality).
   - `appendMemoryNote` returns `{ topic, added, ...(reason ? { reason } : {}) }` when `opts.scope` is omitted (or includes `scope` only when `opts.scope` is explicitly passed) so existing `{ topic: "decisions", added: true }` assertions pass untouched.
3. **`updateMemoryNote(cwd, topic, match, replacement, opts)`**:
   - Validates `topic` (`isValidTopic`), normalizes CRLF → LF, trims `match` and `replacement`.
   - Empty `match` → throws `Error("memory match is empty")`.
   - Empty `replacement` → throws `Error("memory replacement is empty")`.
   - Missing shard (`ENOENT`) → throws `Error(\`no memory shard "${topic}"\`)`.
   - Parses logical bullet entries: each entry starts at a line matching `/^[-*]\s+/` and includes any immediately following continuation lines up to (but not including) the next bullet line (`/^[-*]\s+/`), heading (`/^#/`), or blank line.
   - Finds all logical entries whose full block text contains `match` (case-sensitive substring match).
   - `0` matches → throws `Error(\`no matching memory note in "${topic}"\`)`.
   - `> 1` matches → throws `Error(\`ambiguous memory match in "${topic}" (${count} notes match); provide a more specific substring\`)`.
   - Replaces the entire matched logical entry block with `- [${localDate(now)}] ${replacement}` (single or multi-line normalized).
   - Checks `next.length > MAX_SHARD_CHARS` → throws the standard shard-full error.
   - Writes atomically (`writePrivate`, `0o600`) and calls `rebuildMemoryIndex(cwd, { home, scope })`.
4. **`deleteMemoryNote(cwd, topic, match, opts)`**:
   - Validates `topic`; empty `match` → throws `Error("memory match is empty")`.
   - Missing shard (`ENOENT`) → throws `Error(\`no memory shard "${topic}"\`)`.
   - Uses the exact same case-sensitive unique-match rule on logical bullet entries (`0` → `no matching memory note in "${topic}"`, `> 1` → `ambiguous memory match in "${topic}" (${count} notes match); provide a more specific substring`).
   - Removes the entire matched logical entry block. If the remaining shard has **zero** non-empty, non-heading lines (i.e. only `# <topic>` and blank lines), unlinks the shard file (`shardRemoved: true`); otherwise writes the updated shard atomically (`0o600`, `shardRemoved: false`).
   - Always calls `rebuildMemoryIndex(cwd, { home, scope })`.
5. **`consolidateShard(cwd, topic, content, opts)`**:
   - Validates `topic`. Normalizes CRLF → LF and trims leading/trailing blank lines.
   - Empty trimmed content → throws `Error("consolidated shard content is empty")`.
   - Upserts: works whether the shard already exists or not. If the trimmed content does not start with `# `, auto-prepends `# ${topic}\n\n`. Ensures a single trailing `\n`.
   - Checks `finalContent.length > MAX_SHARD_CHARS` → throws `Error(\`memory shard "${topic}" is full (max ${MAX_SHARD_CHARS} chars); consolidate or use another topic\`)`.
   - Writes atomically (`0o600`), calls `rebuildMemoryIndex(cwd, { home, scope })`, returns `{ topic, scope, chars, lines }`.
6. **`searchMemory(cwd, query, opts)`**:
   - Trims `query`. Empty `query` → throws `Error("memory search query is empty")`.
   - If `opts.topic` is provided, validates `isValidTopic(opts.topic)`.
   - `scope = opts.scope ?? "all"`. Scans `project` first, then `global` (deterministic order; shards sorted alphabetically).
   - Case-insensitive substring match line-by-line (skipping `# <topic>` title heading lines only if desired, or matching all non-empty lines — match all non-empty non-heading lines so heading names don't pollute hits).
   - Caps results at `limit` (default `20`, clamped to `1..100`).
7. **`recallMemory(cwd, query, opts)`**:
   - Trims `query`. Empty `query` → throws `Error("memory recall query is empty")`.
   - Tokenizes `query` and each bullet entry (lowercased alphanumeric tokens length ≥ 2, stripping common English stop words like `the`, `and`, `for`, `with`, `that`, `this`, `from`, `are`, `was`, `were`, `not`, `but`, `use`, `using`). If all query tokens were stop words, falls back to raw length ≥ 2 tokens.
   - Scores each bullet entry across scanned scopes (`project` + `global` by default; optional `scope` / `topic` filter) using IDF-weighted token overlap:
     - `idf(t) = Math.log(1 + (N + 1) / (df(t) + 1))` where `N` is total bullets scanned and `df(t)` is how many bullets contain token `t` (plus a small bonus `+0.5 * idf(t)` if the shard `topic` name itself contains `t`).
     - Normalizes by `Math.sqrt(entryTokens.size + 1)` so short dense notes aren't drowned by long paragraphs.
     - Drops entries with `score === 0`.
     - Sorts by `score` descending, then date descending (newer `[YYYY-MM-DD]` first), then `project` before `global`, then `topic` ascending.
   - Returns top `limit` (default `8`, clamped to `1..50`).
8. **`index.md` v2 & `readCombinedMemoryIndex`**:
   - Per-scope `rebuildMemoryIndex(cwd, { home, scope })` generates rows:
     - `- \`${s.topic}\` (${s.lines} line${s.lines === 1 ? "" : "s"}): ${s.summary || "(no summary)"}${meta}`
     - Where `meta` is ` · ${entryCount} note${entryCount === 1 ? "" : "s"}${latestDate ? ` · ${latestDate}` : ""}` when `entryCount > 0` (omitted when `entryCount === 0` or if adding `meta` would push a single row over `MAX_INDEX_CHARS`).
     - **Compatibility note**: preserves `- \`<topic>\` (<N> lines): <summary>` prefix verbatim, so all existing `test/memory.test.ts` regex/substring checks stay green!
   - `readCombinedMemoryIndex(cwd, { home, maxChars = MAX_INDEX_CHARS })`:
     - Reads project `index.md` and global `index.md`.
     - If neither exists → returns `undefined`.
     - If only project exists → returns project index clipped at line boundary to `maxChars`.
     - If only global exists → returns `## Global\n${globalLines}` clipped at line boundary to `maxChars`.
     - If both exist → includes project lines first (up to `maxChars`), then if remaining budget allows `\n\n## Global\n` + at least one global line, appends global lines clipped at line boundary so total length `<= maxChars`.
9. **`distillMemoryFromSummary(cwd, summary, opts)`**:
   - Parses markdown `## <heading>` sections (case-insensitive heading match).
   - Checks `## durable memory updates` first:
     - If the section exists:
       - If every bullet is a placeholder (`none`, `n/a`, `nothing`, `-`, `—`) or the section has only placeholder text → returns `{ updatedTopics: [], notesAdded: 0, notesUpdated: 0 }` (explicit no-op; does **not** fall back to legacy sections).
       - Otherwise processes each bullet matching:
         - `^ADD\s+\[(?:(global|project):)?([a-z0-9][a-z0-9-]{0,47})\]\s+(.+)$` (case-insensitive `ADD`) → `appendMemoryNote` in `(scope ?? "project", topic)`.
         - `^SUPERSEDE\s+\[(?:(global|project):)?([a-z0-9][a-z0-9-]{0,47})\]\s+(.+?)\s*=>\s*(.+)$` (case-insensitive `SUPERSEDE`) → tries `updateMemoryNote(cwd, topic, oldText, newText, { home, now, scope })`:
           - If `updateMemoryNote` fails because the shard does not exist or `0` notes match (`no memory shard` / `no matching memory note`), falls back to `appendMemoryNote(cwd, topic, newText, { home, now, scope })`.
           - If `updateMemoryNote` fails because `> 1` notes match (`ambiguous memory match`), **skips** without appending (avoids creating duplicate notes).
         - Malformed directives, invalid topics, placeholders, or shard-full errors are skipped safely (best effort — compaction must never fail because of memory flush).
       - Tracks `updatedTopics` (`"decisions"` for project, `"global:preferences"` for global), `notesAdded`, and `notesUpdated`.
     - If `## durable memory updates` section is **absent** (e.g. legacy summary or model omitted section 6):
       - Runs existing legacy extraction (`## decisions & rationale` → project `decisions`, `## verified facts & dead ends` → project `gotchas`), returning `{ updatedTopics, notesAdded, notesUpdated: 0 }`.

---

### 3.2 `src/tools/memory.ts`

```ts
parameters: {
  type: "object",
  properties: {
    action: {
      type: "string",
      enum: ["list", "read", "save", "update", "delete", "consolidate", "search", "recall"],
      description: "list | read | save | update | delete | consolidate | search | recall",
    },
    scope: {
      type: "string",
      enum: ["project", "global", "all"],
      description: "Memory scope: project (default for single-shard ops), global (~/.mte/memory/_global), or all (default for list/search/recall)",
    },
    topic: {
      type: "string",
      description: "Shard name: lowercase letters, digits, dashes (e.g. decisions, gotchas, preferences)",
    },
    note: { type: "string", description: "Durable note to append (save)" },
    match: { type: "string", description: "Unique substring identifying the note to update or delete" },
    replacement: { type: "string", description: "New note text (update)" },
    content: { type: "string", description: "Full replacement markdown for the shard (consolidate)" },
    query: { type: "string", description: "Search substring (search) or natural-language query (recall)" },
    limit: { type: "number", description: "Max results for search (default 20) or recall (default 8)" },
  },
  required: ["action"],
}
```

**Exact outputs & error messages:**
- Invalid `action` → throws `Error('argument "action" must be one of: list, read, save, update, delete, consolidate, search, recall')`.
- Invalid `scope` → throws `Error('argument "scope" must be "project", "global" or "all"')`; using `scope: "all"` on single-shard ops (`read`/`save`/`update`/`delete`/`consolidate`) → throws `Error(\`action "${action}" requires scope "project" or "global", not "all"\`)`.
- `list`:
  - Default `scope = "all"`.
  - If no shards in requested scope(s) → `"no memory shards yet"`.
  - If only project shards exist (or `scope === "project"`) → same concise format `- ${s.topic} (${s.lines} line(s), ${s.chars} chars): ${s.summary}`.
  - If global shards exist alongside project (or `scope === "global"`), clearly labels `[global]` vs `[project]` (or `global/` prefix) so the model knows which `scope` to pass to `read`.
- `read`:
  - Missing shard → `scope === "global" ? 'no global memory shard "<topic>" yet (action "save" creates it)' : 'no memory shard "<topic>" yet (action "save" creates it)'`.
- `save`:
  - Project → `saved to memory/<topic>.md` / `already recorded in memory/<topic>.md`.
  - Global → `saved to memory/_global/<topic>.md` / `already recorded in memory/_global/<topic>.md`.
- `update`:
  - Returns `updated memory/<topic>.md` (or `updated memory/_global/<topic>.md`).
- `delete`:
  - Returns `deleted note from memory/<topic>.md` (or `deleted note and removed empty shard memory/<topic>.md`; with `_global/` for global).
- `consolidate`:
  - Returns `consolidated memory/<topic>.md (${res.lines} lines, ${res.chars} chars)` (with `_global/` for global).
- `search`:
  - No hits → `no memory matches for "${query}"`.
  - Hits → one line per hit: `[${h.scope}:${h.topic}:${h.line}] ${h.text}`.
- `recall`:
  - No hits → `no relevant memory found for "${query}"`.
  - Hits → one line per hit: `[${h.scope}:${h.topic}${h.date ? ` ${h.date}` : ""}] ${h.note}`.

---

### 3.3 `src/prompt.ts` & `src/context.ts`

- **`src/prompt.ts`**:
  - Calls `readCombinedMemoryIndex(cwd, { home })` instead of `readMemoryIndex(cwd, { home })`.
  - Keeps `# Project Memory Index` heading and updates the one-line usage hint to mention `read`/`search`/`recall`/`save` (still containing `Use the \`memory\` tool` for backward compatibility).
- **`src/context.ts`**:
  - Extends `SECTIONS` in `distillSystem()` with a 6th section:
    `## Durable Memory Updates`
  - Updates `distillSystem()` prompt text from `"Output EXACTLY these five markdown sections..."` to `"Output EXACTLY these six markdown sections..."` and adds a concise 2-line format rule for `## Durable Memory Updates`:
    - Only durable cross-session facts (decisions, gotchas, architecture, preferences); emit `- ADD [topic] <note>`, `- ADD [global:topic] <note>`, `- SUPERSEDE [topic] <old> => <new>`, or `- none` if nothing durable changed.
  - Note: check existing `test/context*.test.ts` for any assertion on the string `"five markdown sections"` or `SECTIONS` — update only if strictly necessary, or document in the plan if an existing test asserts the exact prompt wording.

---

### 3.4 `src/ui.ts`, `src/index.ts`, `src/system.md`

- **`src/ui.ts` (`routeInput`)**:
  - `/remember` already passes everything after `/remember ` as `args` (no grammar change needed!).
  - `/memory`: extend accepted subcommands:
    - `/memory` or `/memory list`
    - `/memory read <topic>` (where `<topic>` may be `global:<topic>` or `<topic>`)
    - `/memory search <query…>`
    - `/memory recall <query…>`
    - `/memory delete <topic> <match…>` (where `<topic>` may be `global:<topic>` or `<topic>`)
    - Non-matching sentences like `/memory is full` stay user text for the model!
- **`src/index.ts`**:
  - `/remember`: parse optional leading `global:` scope prefix before `[topic:] <note>` (`global:preferences: ...` or `global: ...` → `scope: "global"`, default topic `"decisions"`).
  - `/memory`: dispatch `list` (shows project + global shards), `read`, `search`, `recall`, `delete`, with clean usage line `usage: /memory [list | read [global:]<topic> | search <query> | recall <query> | delete [global:]<topic> <match>]`.
  - Compaction calls (`beforeModelCall` and `/compact`): `distillMemoryFromSummary(cwd, res.summary)` continues to run best-effort `.catch(() => {})` (handling `ADD`/`SUPERSEDE` + `_global` + legacy fallback). `## Durable Memory Updates` stays intact in `res.summary` (`context.ts` stays pure). Whenever `notesAdded > 0 || notesUpdated > 0`, prints one concise line (e.g. `memory: +2 added, ~1 updated (decisions, global:preferences)` — omitting whichever count is 0); stays silent when 0 notes changed.
- **`src/system.md`**:
  - Add a brief static bullet under `# Agent Loop & Tool Coordination` explaining `memory` tool v2: project vs `global` scope, `search`/`recall` before re-investigating solved problems, `update`/`delete` to keep facts accurate, and `consolidate` when a shard approaches its cap.

---

## 4. Security, Compatibility & Edge Cases

- **Strict sandbox**: Both `project` (`~/.mte/memory/<encoded-cwd>/`) and `global` (`~/.mte/memory/_global/`) resolve every file via `realTarget` + `isInside(realDir, real)`. Symlinks escaping the scope directory are always rejected; `..`, `/`, `\`, null bytes, and `"index"` are rejected by `isValidTopic`.
- **File permissions**: All directories `0o700`, all shard & `index.md` files `0o600`, written atomically via temp+rename (`writePrivate` / `replaceFile`).
- **No accidental data loss**:
  - `update` and `delete` require a **unique** match (`0` or `> 1` matches throw and never modify disk).
  - `consolidate` rejects empty content before touching disk.
  - `SUPERSEDE` in compaction flush never drops a new fact when `<old>` has 0 matches (falls back to `ADD`), and skips when `<old>` is ambiguous (`> 1` matches) to avoid creating duplicate notes.
  - Malformed or full-shard updates during compaction flush never abort compaction.
- **Unicode & CRLF**: UTF-8 / CJK / emoji notes and queries work cleanly; CRLF input is normalized to LF; `cutAt` prevents splitting UTF-16 surrogate pairs in index summaries.
- **Backward compatibility**: All existing `test/memory.test.ts` assertions (`listShards`, `appendMemoryNote`, `readMemoryIndex`, `buildSystem`, `memoryTool` `list`/`read`/`save`, legacy `distillMemoryFromSummary`) remain green.

---

## 5. Planned Documentation Updates (Requires Owner Sign-Off)

Upon owner sign-off of this plan, update:
1. **`docs/architecture.md`**:
   - §4 System prompt: document combined-budget `readCombinedMemoryIndex` (`project` + `_global` ≤ `2_000` chars).
   - §5 Memory and sessions: document `memory.ts` v2 (`_global` scope, `update`/`delete`/`consolidate`/`search`/`recall`, `index.md` v2 metadata, `ADD`/`SUPERSEDE` compaction flush).
   - §6 Context: document 6th compaction section `## Durable Memory Updates`.
   - §7 Terminal UI: document extended `/memory` and `/remember global:` grammar.
2. **`docs/roadmap.md`**:
   - Add Step 5c (`feat/memory-v2`) checkboxes and tick them in the PR.

---

## 6. Implementation Slices

1. **Slice 0 (Docs)**: Update `docs/architecture.md` and `docs/roadmap.md` per §5 after owner sign-off.
2. **Slice 1 (`src/memory.ts`)**: Add `globalMemoryDir` + `scope` parameter across storage functions, `updateMemoryNote`, `deleteMemoryNote`, `consolidateShard`, `searchMemory`, `recallMemory`, `index.md` v2 metadata + `readCombinedMemoryIndex`, and `distillMemoryFromSummary` v2 (`## Durable Memory Updates` `ADD`/`SUPERSEDE` + legacy fallback).
3. **Slice 2 (`src/tools/memory.ts` + `src/prompt.ts` + `src/context.ts`)**: Extend `memory` tool with full CRUD + `search`/`recall` + `scope`, wire `readCombinedMemoryIndex` into `buildSystem()`, and add `## Durable Memory Updates` to `distillSystem()`.
4. **Slice 3 (`src/ui.ts` + `src/index.ts` + `src/system.md`)**: Extend `/memory` and `/remember` commands, update `src/system.md` with concise static guidance.

---

## 7. Test Plan (`L1`–`L4` + E2E + Hidden Holdout + Mutation Check)

- **`test/memory-v2.test.ts`** (new public coordinator suite, `L1`–`L4`):
  - `L1` (contract basics): `_global` + `project` CRUD (`save`, `read`, `list`, `update`, `delete`, `consolidate`); `search` exact substring with scope/line numbers; `recall` token-scored ranking across both scopes; `readCombinedMemoryIndex` prioritizing project then `_global` under `2_000` chars; `distillMemoryFromSummary` parsing `ADD` and `SUPERSEDE` (project & `global:`).
  - `L2` (format & framing): `index.md` v2 preserves `- \`topic\` (N lines): summary` prefix + appends note count & latest date; multi-line logical bullet entries (with continuation lines) are updated/deleted atomically as a block; `consolidate` auto-prepends `# <topic>\n\n` when heading is absent; CRLF normalization; UTF-8/CJK/emoji in notes, queries, and `SUPERSEDE` arrows (`=>`); `SUPERSEDE` with multiple `=>` splits on the first `=>`; `routeInput` accepts `/memory search ...`, `/memory recall ...`, `/memory delete global:decisions ...` while rejecting prose like `/memory is broken`.
  - `L3` (errors & recovery): `update`/`delete` reject `0` matches and `> 1` ambiguous matches without modifying the file (and match case-sensitively); `consolidate` rejects empty content and `> MAX_SHARD_CHARS`; `scope: "all"` rejected on `read`/`save`/`update`/`delete`/`consolidate`; symlinks escaping `_global/` refused; `SUPERSEDE` missing old note falls back to `ADD`, while ambiguous `SUPERSEDE` (`> 1` matches) skips without appending; explicit `## Durable Memory Updates` with `- none` does NOT run legacy fallback; missing section 6 DOES run legacy fallback.
  - `L4` (real-world edges): Deleting the last note removes the empty shard file and drops it from `index.md`; project index filling `MAX_INDEX_CHARS` cleanly omits `_global` without exceeding budget or cutting mid-line; `recall` stop-word-only query falls back gracefully; `0o600` permissions on `_global` files and `0o700` on `_global` dir; shard-full error during compaction flush does not abort other updates.
- **`test/memory-v2-e2e.test.ts`** (real entry point, fake SSE router, temp `HOME`):
  - Full E2E: `/remember global:preferences ...` + project `memory` tool `save`/`update`/`recall`/`consolidate` → system prompt includes combined `# Project Memory Index` with `## Global` → `/compact` returning `## Durable Memory Updates` (`ADD` + `SUPERSEDE`) updates both project and `_global` shards on disk.
- **Hidden holdout tests** (kept outside PR branch in coordinator's isolated workspace):
  - Symlink swap inside `_global`, case-collision & duplicate-note edge cases during `SUPERSEDE`, large multi-shard `recall` tie-breaking stability, `readCombinedMemoryIndex` exact boundary (`maxChars` exact fit vs 1 char short for `## Global` header), and malformed `ADD`/`SUPERSEDE` directives mixed with valid ones.

---

## 8. Resolved Decisions (Owner Sign-Off 2026-12-09 via `/grill-me`)

1. **Branch hygiene**: Keep `feat/editable-transcript` on its own branch; `feat/memory-v2` branches cleanly off `main` and contains only the Memory v2 diff.
2. **`search` vs `recall`**: Keep both — `search` is exact/substring match with shard + 1-based line context; `recall` is zero-dep token-scored top-K retrieval across `project` + `_global`.
3. **CRUD, matching & approval**: `update`/`delete` use case-sensitive unique substring match on whole logical bullet entries (bullet line + any continuation lines); `consolidate` upserts the full shard (auto-prepending `# <topic>\n\n` if missing a heading, rejecting empty or `> MAX_SHARD_CHARS`); all `memory` tool actions stay auto-approved (sandboxed outside `cwd`).
4. **`index.md` v2 & `_global` budget**: Single combined `MAX_INDEX_CHARS` (`2_000` chars) budget in `# Project Memory Index` — project prioritized first, `_global` fills remaining budget under `## Global`. `buildSystem()` stays startup-only (KV-cache friendly).
5. **Compaction flush & UI feedback**: Add 6th section `## Durable Memory Updates` (`ADD` / `SUPERSEDE`, supporting `global:topic`), kept intact in `res.summary` (`context.ts` stays pure). `SUPERSEDE` with 0 matches (or missing shard) falls back to `ADD`; ambiguous `SUPERSEDE` (`> 1` matches) skips to avoid duplicates; omitted section 6 falls back to legacy extraction while explicit `- none` is a no-op. UI prints one concise line (`memory: +N added, ~M updated (...)`) only when changes occurred.
6. **Docs sign-off**: Owner approved updates to `docs/architecture.md` (§4, §5, §6, §7) and `docs/roadmap.md` (Step 5c).
