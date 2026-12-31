// Append-only session tree JSONL + shadow-index git snapshots. See docs/plan-memory-context.md §5.2.
// Sessions live outside the project (`~/.xlr/sessions/<encoded-cwd>/`), never inside cwd: git status stays clean.

import { realpathSync } from "node:fs";
import { appendFile, chmod, lstat, mkdir, mkdtemp, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { Message, Usage } from "./provider.ts";
import { type TaskItem, validateTaskList } from "./tasks.ts";
import { cutAt, gitEnv, isInside, realTarget, safeGitArgs, spawnTool } from "./tools/guard.ts";

export type SessionPrivacyMetadata = {
  restricted: boolean;
  destinationId?: string;
  destinationHash?: string;
};

export type GitSnapshot = {
  head: string; // 40-char commit SHA, or "" for an unborn HEAD
  branch?: string; // current branch name when attached; missing on a detached HEAD
  tree: string; // 40-char git tree SHA of the working tree (tracked + untracked non-ignored)
};

export type SessionEntry =
  | {
      id: string;
      parentId: null;
      ts: string;
      type: "session";
      version: 1;
      cwd: string;
      model: string;
      git?: { head: string; branch?: string };
      privacy?: SessionPrivacyMetadata;
    }
  | { id: string; parentId: string; ts: string; type: "message"; message: Message; usage?: Usage }
  | { id: string; parentId: string; ts: string; type: "checkpoint"; turn: number; git?: GitSnapshot }
  | {
      id: string;
      parentId: string;
      ts: string;
      type: "compaction";
      summary: string;
      firstKeptEntryId: string | null;
      tokensBefore: number;
      tokensAfter: number;
      chunks?: number;
    }
  | {
      id: string;
      parentId: string;
      ts: string;
      type: "transcript";
      messages: Message[];
      tokensBefore: number;
      tokensAfter: number;
      summary?: string;
    }
  | { id: string; parentId: string; ts: string; type: "tasks"; tasks: TaskItem[] }
  | { id: string; parentId: string; ts: string; type: "privacy"; privacy: SessionPrivacyMetadata }
  | { id: string; parentId: string; ts: string; type: "head"; targetId: string; reason: "undo" | "resume" | "tree" };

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

export type SessionStore = {
  readonly id: string;
  readonly path: string;
  readonly cwd: string;
  leafId(): string;
  entries(): readonly SessionEntry[];
  appendMessage(message: Message, usage?: Usage): Promise<SessionEntry>;
  appendCheckpoint(turn: number, git?: GitSnapshot): Promise<SessionEntry>;
  appendCompaction(data: {
    summary: string;
    firstKeptEntryId: string | null;
    tokensBefore: number;
    tokensAfter: number;
    chunks?: number;
  }): Promise<SessionEntry>;
  appendTranscript(data: {
    messages: Message[];
    tokensBefore: number;
    tokensAfter: number;
    summary?: string;
  }): Promise<SessionEntry>;
  appendTasks(tasks: TaskItem[]): Promise<SessionEntry>;
  appendPrivacy(meta: SessionPrivacyMetadata): Promise<SessionEntry>;
  moveHead(targetId: string, reason: "undo" | "resume" | "tree"): Promise<SessionEntry>;
  setCanWrite?(canWrite: () => boolean): void;
  activeLineage(): SessionEntry[];
  activeTasks(): TaskItem[];
  lastTurnCheckpoint():
    | { checkpoint: Extract<SessionEntry, { type: "checkpoint" }>; parentBeforeTurn: string }
    | undefined;
};

export type SessionSummary = {
  id: string;
  path: string;
  cwd: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  preview: string;
  git?: { head: string; branch?: string };
};

export const SUMMARY_HEADER = "[Context summary from earlier turns]";
export const formatCompactionMessage = (summary: string) => `${SUMMARY_HEADER}\n\n${summary.trim()}`;

const newId = () => crypto.randomUUID().replaceAll("-", "").slice(0, 16);

// The hash keeps two projects with the same basename apart; the slug keeps the directory readable by hand.
export function encodeProjectPath(cwd: string): string {
  let normalized: string;
  try {
    normalized = realpathSync.native(cwd);
  } catch {
    normalized = resolve(cwd);
  }
  const slug =
    (normalized.split(/[\\/]/).filter(Boolean).at(-1) ?? "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32)
      .replace(/-+$/, "") || "project";
  const hash = new Bun.CryptoHasher("sha256").update(normalized).digest("hex").slice(0, 12);
  return `${slug}-${hash}`;
}

export const sessionDir = (cwd: string, home: string) => join(home, ".xlr", "sessions", encodeProjectPath(cwd));

const stamp = (d: Date) =>
  `${String(d.getFullYear()).padStart(4, "0")}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}` +
  `-${String(d.getHours()).padStart(2, "0")}${String(d.getMinutes()).padStart(2, "0")}${String(d.getSeconds()).padStart(2, "0")}`;

const isEnoent = (e: unknown) => typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT";

const leafOf = (entries: readonly SessionEntry[]): string => {
  const last = entries.at(-1);
  if (!last) return "";
  return last.type === "head" ? last.targetId : last.id;
};

// Privacy metadata may only carry the safe fields from docs/plan-data-privacy.md §3.1 — never raw markers or grants.
const sanitizePrivacyMetadata = (raw: unknown): SessionPrivacyMetadata | undefined => {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.restricted !== "boolean") return undefined;
  if (o.destinationId !== undefined && typeof o.destinationId !== "string") return undefined;
  if (o.destinationHash !== undefined && typeof o.destinationHash !== "string") return undefined;
  return {
    restricted: o.restricted,
    ...(o.destinationId !== undefined && { destinationId: o.destinationId }),
    ...(o.destinationHash !== undefined && { destinationHash: o.destinationHash }),
  };
};

function makeStore(path: string, cwd: string, initial: SessionEntry[], initialCanWrite?: () => boolean): SessionStore {
  const list = [...initial];
  const header = initial[0] as Extract<SessionEntry, { type: "session" }>;
  const byId = new Map(list.map((e) => [e.id, e]));
  let queue: Promise<void> = Promise.resolve();
  let canWrite = initialCanWrite ?? (() => true);

  // Every append computes its id/parentId INSIDE the queue: two concurrent appends then form a chain, never a fork,
  // and the file can never contain an interleaved line. Once persistence is frozen, appends no-op without writing.
  const appendOf = (make: (parentId: string, id: string, ts: string) => SessionEntry): Promise<SessionEntry> => {
    const p = queue.then(async () => {
      const entry = make(leafOf(list), newId(), new Date().toISOString());
      if (!canWrite()) return entry; // persistence frozen: never write restricted data to disk
      try {
        await appendFile(path, JSON.stringify(entry) + "\n", { mode: 0o600 });
      } catch (e) {
        if (canWrite()) throw e;
        return entry;
      }
      list.push(entry);
      byId.set(entry.id, entry);
      return entry;
    });
    queue = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  };

  const lineage = (): SessionEntry[] => {
    const out: SessionEntry[] = [];
    const visited = new Set<string>();
    for (let cur = leafOf(list); cur !== ""; ) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const e = byId.get(cur);
      if (!e) break;
      out.push(e);
      cur = e.parentId ?? "";
    }
    return out.reverse();
  };

  return {
    id: header.id,
    path,
    cwd,
    leafId: () => leafOf(list),
    entries: () => list,
    appendMessage: (message, usage) =>
      appendOf((parentId, id, ts) => ({ id, parentId, ts, type: "message", message, ...(usage && { usage }) })),
    appendCheckpoint: (turn, git) =>
      appendOf((parentId, id, ts) => ({ id, parentId, ts, type: "checkpoint", turn, ...(git && { git }) })),
    appendCompaction: (data) => appendOf((parentId, id, ts) => ({ id, parentId, ts, type: "compaction", ...data })),
    appendTranscript: (data) => appendOf((parentId, id, ts) => ({ id, parentId, ts, type: "transcript", ...data })),
    appendTasks: (tasks) => appendOf((parentId, id, ts) => ({ id, parentId, ts, type: "tasks", tasks })),
    appendPrivacy: (meta) => {
      const safe = sanitizePrivacyMetadata(meta) ?? { restricted: true };
      return appendOf((parentId, id, ts) => ({ id, parentId, ts, type: "privacy", privacy: safe }));
    },
    moveHead: (targetId, reason) => {
      const target = byId.get(targetId);
      if (!target) throw new Error(`cannot move head: no entry "${targetId}" in this session`);
      if (target.type === "head") throw new Error(`cannot move head: entry "${targetId}" is a head marker`);
      return appendOf((parentId, id, ts) => ({ id, parentId, ts, type: "head", targetId, reason }));
    },
    setCanWrite: (fn) => {
      canWrite = fn;
    },
    activeLineage: lineage,
    activeTasks() {
      const line = lineage();
      for (let i = line.length - 1; i >= 0; i--) {
        const e = line[i]!;
        if (e.type !== "tasks") continue;
        const valid = validateTaskList(e.tasks);
        if (valid !== undefined) return valid; // a corrupt tasks entry is skipped like an unknown entry
      }
      return [];
    },
    lastTurnCheckpoint() {
      const line = lineage();
      for (let i = line.length - 1; i >= 0; i--) {
        const e = line[i]!;
        if (e.type === "checkpoint" && e.parentId) return { checkpoint: e, parentBeforeTurn: e.parentId };
      }
      return undefined;
    },
  };
}

export async function createSession(opts: {
  cwd: string;
  model: string;
  home?: string;
  git?: { head: string; branch?: string };
  now?: Date;
  privacy?: SessionPrivacyMetadata;
  canWrite?: () => boolean;
}): Promise<SessionStore> {
  const home = opts.home ?? homedir();
  const now = opts.now ?? new Date();
  const dir = sessionDir(opts.cwd, home);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await chmod(dir, 0o700).catch(() => {});
  const id = newId();
  const path = join(dir, `${stamp(now)}_${id}.jsonl`);
  const header: SessionEntry = {
    id,
    parentId: null,
    ts: now.toISOString(),
    type: "session",
    version: 1,
    cwd: opts.cwd,
    model: opts.model,
    ...(opts.git && { git: opts.git }),
    ...(opts.privacy && { privacy: sanitizePrivacyMetadata(opts.privacy) ?? { restricted: true } }),
  };
  await writeFile(path, JSON.stringify(header) + "\n", { mode: 0o600, flag: "wx" });
  return makeStore(path, opts.cwd, [header], opts.canWrite);
}

const invalid = (why: string) => new Error(`invalid session file: ${why}`);
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GIT_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

const isValidSessionId = (id: string): boolean => id !== "." && id !== ".." && SAFE_SESSION_ID_RE.test(id);
const isValidGitTreeSha = (sha: unknown): sha is string => typeof sha === "string" && GIT_SHA_RE.test(sha);
const isValidGitHeadSha = (sha: unknown): sha is string =>
  sha === "" || (typeof sha === "string" && GIT_SHA_RE.test(sha));

const isEntry = (v: unknown): v is SessionEntry => {
  if (v === null || typeof v !== "object" || !("id" in v) || !("ts" in v) || !("type" in v)) return false;
  return typeof v.id === "string" && typeof v.ts === "string" && typeof v.type === "string";
};

export async function loadSession(filePath: string, opts: { canWrite?: () => boolean } = {}): Promise<SessionStore> {
  const text = await Bun.file(filePath).text();
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const entries: SessionEntry[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) {
      if (i === lines.length - 1) continue; // a trailing blank line is not corruption
      throw invalid(`line ${i + 1} is empty`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A killed process can cut the last write short. Only the LAST line may be dropped; anything earlier is corruption.
      if (i === lines.length - 1) continue;
      throw invalid(`line ${i + 1} is not valid JSON`);
    }
    if (!isEntry(parsed)) throw invalid(`line ${i + 1} is not a session entry`);
    if (i === 0) {
      if (
        parsed.type !== "session" ||
        parsed.parentId !== null ||
        typeof parsed.cwd !== "string" ||
        typeof parsed.model !== "string" ||
        parsed.version !== 1
      ) {
        throw invalid("line 1 is not a valid session header");
      }
      if (!isValidSessionId(parsed.id)) {
        throw invalid(`line 1 has invalid session id ${JSON.stringify(parsed.id)}`);
      }
      if (parsed.privacy !== undefined) {
        const safe = sanitizePrivacyMetadata(parsed.privacy);
        if (!safe) throw invalid(`line 1 has invalid privacy metadata`);
        (parsed as Extract<SessionEntry, { type: "session" }>).privacy = safe;
      }
    } else if (parsed.type === "privacy") {
      const safe = sanitizePrivacyMetadata(parsed.privacy);
      if (!safe) throw invalid(`line ${i + 1} has invalid privacy metadata`);
      (parsed as Extract<SessionEntry, { type: "privacy" }>).privacy = safe;
    } else if (parsed.type === "message" && (typeof parsed.message !== "object" || parsed.message === null)) {
      throw invalid(`line ${i + 1} has no message`);
    } else if (parsed.type === "transcript" && !Array.isArray(parsed.messages)) {
      throw invalid(`line ${i + 1} has invalid transcript`);
    } else if (parsed.type === "checkpoint" && parsed.git !== undefined) {
      if (
        parsed.git === null ||
        typeof parsed.git !== "object" ||
        !isValidGitTreeSha(parsed.git.tree) ||
        !isValidGitHeadSha(parsed.git.head)
      ) {
        throw invalid(`line ${i + 1} has invalid git checkpoint SHA`);
      }
    }
    entries.push(parsed);
  }
  if (!entries.length || entries[0]!.type !== "session") throw invalid("missing header");
  const header = entries[0] as Extract<SessionEntry, { type: "session" }>;
  return makeStore(filePath, header.cwd, entries, opts.canWrite);
}

// Merge adjacent user turns (strict Mistral/Gemma/vLLM templates reject two) and drop an assistant(tool_calls) whose
// results are missing, together with its orphaned results. Resumed history must be sendable as-is.
function sanitizeMessages(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "system") continue;
    if (m.role === "tool") continue; // only reachable orphan here: a result whose assistant was dropped
    if (m.role === "assistant" && m.tool_calls?.length) {
      let j = i + 1;
      const results: Extract<Message, { role: "tool" }>[] = [];
      while (j < messages.length && messages[j]!.role === "tool")
        results.push(messages[j++] as Extract<Message, { role: "tool" }>);
      const ids = new Set(m.tool_calls.map((c) => c.id));
      const answered = new Set(results.map((r) => r.tool_call_id));
      if (results.every((r) => ids.has(r.tool_call_id)) && m.tool_calls.every((c) => answered.has(c.id))) {
        out.push(m);
        for (const c of m.tool_calls) out.push(results.find((r) => r.tool_call_id === c.id)!);
      }
      i = j - 1;
      continue;
    }
    const last = out.at(-1);
    if (m.role === "user" && last?.role === "user")
      out[out.length - 1] = { role: "user", content: `${last.content}\n\n${m.content}` };
    else out.push(m);
  }
  return out;
}

export function buildSessionContext(
  entries: readonly SessionEntry[],
  leafId?: string,
): {
  messages: Message[];
  latestSummary?: string;
  lastUsage?: Usage;
  privacy?: SessionPrivacyMetadata;
} {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const chain: SessionEntry[] = [];
  const visited = new Set<string>();
  for (let cur = leafId ?? leafOf(entries); cur !== ""; ) {
    if (visited.has(cur)) break; // a corrupt cycle must not hang a resume
    visited.add(cur);
    const e = byId.get(cur);
    if (!e) break;
    chain.push(e);
    cur = e.parentId ?? "";
  }
  chain.reverse();

  // The latest snapshot wins: a transcript edit replaces everything before it, a later compaction behaves exactly as before.
  let snapshotIdx = -1;
  for (let i = chain.length - 1; i >= 0; i--) {
    const type = chain[i]!.type;
    if (type === "compaction" || type === "transcript") {
      snapshotIdx = i;
      break;
    }
  }
  if (snapshotIdx >= 0 && chain[snapshotIdx]!.type === "transcript") {
    const snap = chain[snapshotIdx] as Extract<SessionEntry, { type: "transcript" }>;
    const after = chain
      .slice(snapshotIdx + 1)
      .filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message");
    const first = snap.messages[0];
    const fallbackSummary =
      first?.role === "user" && first.content.startsWith(SUMMARY_HEADER)
        ? first.content.slice(SUMMARY_HEADER.length).trim()
        : "";
    const summaryText = typeof snap.summary === "string" && snap.summary.trim() ? snap.summary.trim() : fallbackSummary;
    let lastUsage: Usage | undefined;
    for (const e of after) if (e.usage) lastUsage = e.usage;
    return {
      messages: sanitizeMessages([...snap.messages, ...after.map((e) => e.message)]),
      ...(summaryText ? { latestSummary: summaryText } : {}),
      ...(lastUsage && { lastUsage }),
      ...privacyOf(chain),
    };
  }
  const compactionIdx = snapshotIdx;
  let selected = compactionIdx < 0 ? chain : chain.slice(compactionIdx + 1);
  let latestSummary: string | undefined;
  if (compactionIdx >= 0) {
    const comp = chain[compactionIdx] as Extract<SessionEntry, { type: "compaction" }>;
    latestSummary = comp.summary.trim() || undefined; // an empty fallback summary adds no message
    // The writer appends the compaction entry AFTER the messages it keeps, so firstKeptEntryId normally names an entry
    // EARLIER in the lineage: search the whole chain, not only the entries that follow the compaction node. From the
    // first kept entry to the leaf; the message filter below skips the compaction node itself. A null or dangling id
    // keeps only what was appended after the compaction entry.
    const at = comp.firstKeptEntryId === null ? -1 : chain.findIndex((e) => e.id === comp.firstKeptEntryId);
    if (at >= 0) selected = chain.slice(at);
  }
  const body = selected.filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message");
  const messages =
    latestSummary === undefined
      ? sanitizeMessages(body.map((e) => e.message))
      : sanitizeMessages([
          { role: "user", content: formatCompactionMessage(latestSummary) },
          ...body.map((e) => e.message),
        ]);
  let lastUsage: Usage | undefined;
  for (const e of body) if (e.usage) lastUsage = e.usage;
  return {
    messages,
    ...(latestSummary === undefined ? {} : { latestSummary }),
    ...(lastUsage && { lastUsage }),
    ...privacyOf(chain),
  };
}

// Latest privacy metadata along the active lineage: a later `privacy` entry overrides the header's metadata.
function privacyOf(chain: readonly SessionEntry[]): { privacy?: SessionPrivacyMetadata } {
  let privacy: SessionPrivacyMetadata | undefined;
  for (const e of chain) {
    if (e.type === "session" && e.privacy) privacy = sanitizePrivacyMetadata(e.privacy);
    else if (e.type === "privacy") privacy = sanitizePrivacyMetadata(e.privacy);
  }
  return privacy ? { privacy } : {};
}

type NonHeadEntry = Exclude<SessionEntry, { type: "head" }>;

const clipTreePreview = (raw: unknown): string => {
  if (typeof raw !== "string") return "";
  const s = raw.replace(/\s+/g, " ").trim();
  return s.length > 60 ? s.slice(0, cutAt(s, 59)) + "…" : s;
};

const treeEntryLabel = (entry: NonHeadEntry): string => {
  switch (entry.type) {
    case "session":
      return `session (${entry.model || "no model"})`;
    case "message": {
      const msg = entry.message;
      if (msg.role === "user") return `user: ${clipTreePreview(msg.content) || "(empty)"}`;
      if (msg.role === "assistant") {
        const text = clipTreePreview(msg.content);
        if (text) return `assistant: ${text}`;
        if (msg.tool_calls?.length) {
          const n = msg.tool_calls.length;
          const names = clipTreePreview(msg.tool_calls.map((c) => c.function.name).join(", "));
          return `assistant: [${n} tool call${n === 1 ? "" : "s"}: ${names}]`;
        }
        return "assistant: (empty)";
      }
      if (msg.role === "tool") return `tool (${msg.tool_call_id}): ${clipTreePreview(msg.content) || "(empty)"}`;
      return `system: ${clipTreePreview(msg.content) || "(empty)"}`;
    }
    case "checkpoint":
      return `checkpoint #${entry.turn}${entry.git ? " (git)" : ""}`;
    case "compaction":
      return `compaction (${entry.tokensBefore}→${entry.tokensAfter} tok)`;
    case "transcript":
      return `transcript edit (${entry.messages.length} msgs)`;
    case "tasks": {
      const list = Array.isArray(entry.tasks) ? entry.tasks : [];
      const done = list.filter((t) => t?.status === "done").length;
      return `tasks (${done}/${list.length})`;
    }
    case "privacy":
      return `privacy (${entry.privacy.restricted ? "restricted" : "standard"})`;
  }
};

export function buildSessionTree(entries: readonly SessionEntry[], activeLeafId?: string): TreeNode[] {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const nonHead: NonHeadEntry[] = [];
  const nonHeadById = new Map<string, NonHeadEntry>();
  for (const e of entries) {
    if (e.type === "head") continue;
    nonHead.push(e);
    nonHeadById.set(e.id, e);
  }
  const childrenByParent = new Map<string, NonHeadEntry[]>();
  const roots: NonHeadEntry[] = [];
  for (const e of nonHead) {
    if (e.parentId !== null && nonHeadById.has(e.parentId)) {
      let kids = childrenByParent.get(e.parentId);
      if (!kids) {
        kids = [];
        childrenByParent.set(e.parentId, kids);
      }
      kids.push(e);
    } else {
      roots.push(e);
    }
  }

  let headId = activeLeafId ?? leafOf(entries);
  const seenHead = new Set<string>();
  while (headId !== "" && !seenHead.has(headId)) {
    seenHead.add(headId);
    const cur = byId.get(headId);
    if (!cur || cur.type !== "head") break;
    headId = cur.targetId;
  }

  const activeSet = new Set<string>();
  for (let cur = headId; cur !== "" && !activeSet.has(cur); ) {
    const e = nonHeadById.get(cur);
    if (!e) break;
    activeSet.add(cur);
    cur = e.parentId ?? "";
  }

  const out: TreeNode[] = [];
  const visited = new Set<string>();
  const visit = (entry: NonHeadEntry, depth: number, ancestorPrefix: string, isLast: boolean) => {
    if (visited.has(entry.id)) return;
    visited.add(entry.id);
    const kids = childrenByParent.get(entry.id) ?? [];
    const prefix = depth === 0 ? "" : `${ancestorPrefix}${isLast ? "└─ " : "├─ "}`;
    out.push({
      id: entry.id,
      parentId: entry.parentId,
      type: entry.type,
      ts: entry.ts,
      depth,
      prefix,
      label: treeEntryLabel(entry),
      isActive: activeSet.has(entry.id),
      isHead: entry.id === headId,
      children: kids.length,
    });
    const nextAncestor = depth === 0 ? "" : `${ancestorPrefix}${isLast ? "   " : "│  "}`;
    for (let i = 0; i < kids.length; i++) {
      visit(kids[i]!, depth + 1, nextAncestor, i === kids.length - 1);
    }
  };
  for (let i = 0; i < roots.length; i++) {
    visit(roots[i]!, 0, "", i === roots.length - 1);
  }
  return out;
}

export async function listSessions(
  cwd: string,
  opts: { home?: string; limit?: number } = {},
): Promise<SessionSummary[]> {
  const dir = sessionDir(cwd, opts.home ?? homedir());
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if (isEnoent(e)) return [];
    throw e;
  }
  const files = names.filter((name) => name.endsWith(".jsonl"));
  const out: SessionSummary[] = [];
  const loadOne = async (name: string): Promise<SessionSummary | undefined> => {
    const path = join(dir, name);
    try {
      const store = await loadSession(path);
      const header = store.entries()[0] as Extract<SessionEntry, { type: "session" }>;
      const line = store.activeLineage();
      const messages = line.filter((e): e is Extract<SessionEntry, { type: "message" }> => e.type === "message");
      const firstUser = messages.find((e) => e.message.role === "user");
      const preview = firstUser?.message.role === "user" ? firstUser.message.content.replace(/\s+/g, " ").trim() : "";
      return {
        id: store.id,
        path,
        cwd: store.cwd,
        model: header.model,
        createdAt: header.ts,
        updatedAt: store.entries().at(-1)?.ts ?? header.ts,
        messageCount: messages.length,
        preview: preview.slice(0, cutAt(preview, 80)),
        ...(header.git && { git: header.git }),
      };
    } catch {
      // A session with no readable header cannot be resumed; one bad file must not hide the others.
      return undefined;
    }
  };
  let next = 0;
  const concurrency = Math.min(8, files.length);
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= files.length) return;
      const summary = await loadOne(files[i]!);
      if (summary) out.push(summary);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  out.sort((a, b) => (a.updatedAt === b.updatedAt ? (a.id < b.id ? 1 : -1) : a.updatedAt < b.updatedAt ? 1 : -1));
  return opts.limit === undefined ? out : out.slice(0, opts.limit);
}

export async function resolveSessionTarget(
  cwd: string,
  target: { continue?: boolean; resume?: string },
  opts: { home?: string } = {},
): Promise<SessionSummary> {
  const sessions = await listSessions(cwd, opts);
  if (target.continue) {
    if (!sessions.length) throw new Error("no saved sessions for this project");
    return sessions[0]!;
  }
  const id = (target.resume ?? "").trim();
  if (!id) throw new Error("Option '--resume' needs a session id");
  const exact = sessions.find((s) => s.id === id);
  const matches = exact ? [exact] : sessions.filter((s) => s.id.startsWith(id));
  if (!matches.length) throw new Error(`no session matches "${id}"`);
  if (matches.length > 1) throw new Error(`session id "${id}" is ambiguous (${matches.length} matches)`);
  return matches[0]!;
}

async function git(cwd: string, args: string[], env?: Record<string, string | undefined>, opts?: { stdin?: string }) {
  const stdinOpt = opts?.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore";
  const p = spawnTool(["git", ...safeGitArgs(args)], {
    cwd,
    stdin: stdinOpt,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...gitEnv(), ...env },
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  return { code, stdout, stderr };
}

// Query filter.<driver>.(clean|smudge|process|required) keys across local + worktree + included/global config
// (never executes filters) and disable them via GIT_CONFIG_COUNT / GIT_CONFIG_KEY_i / GIT_CONFIG_VALUE_i so names
// containing `=` work safely and required=true filters (e.g. Git LFS) do not abort snapshot/restore.
async function filterDisableEnv(cwd: string): Promise<Record<string, string>> {
  const r = await git(cwd, [
    "config",
    "--includes",
    "-z",
    "--name-only",
    "--get-regexp",
    "^filter\\..*\\.(clean|smudge|process|required)$",
  ]);
  const keys = r.code === 0 && r.stdout ? [...new Set(r.stdout.split("\0").filter(Boolean))] : [];
  const env: Record<string, string> = {
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: String(keys.length),
  };
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = key.toLowerCase().endsWith(".required") ? "false" : "";
  }
  return env;
}

const firstLine = (s: string) => s.trim().split("\n")[0] ?? "";

async function isWorkTree(cwd: string): Promise<boolean> {
  try {
    const r = await git(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return r.code === 0 && r.stdout.trim() === "true";
  } catch {
    return false; // git is not installed
  }
}

async function repoRootAndRel(cwd: string): Promise<{ root: string; relCwd: string } | undefined> {
  try {
    const r = await git(cwd, ["rev-parse", "--show-toplevel"]);
    if (r.code !== 0) return undefined;
    const rawTop = r.stdout.trim();
    if (!rawTop) return undefined;
    const root = (() => {
      try {
        return realpathSync.native(rawTop);
      } catch {
        return resolve(rawTop);
      }
    })();
    const realCwd = (() => {
      try {
        return realpathSync.native(cwd);
      } catch {
        return resolve(cwd);
      }
    })();
    const relCwd = relative(root, realCwd).replaceAll(sep, "/").replace(/\/+$/, "");
    if (relCwd === ".." || relCwd.startsWith("../")) return undefined;
    return { root, relCwd };
  } catch {
    return undefined;
  }
}

async function headInfo(cwd: string): Promise<{ head: string; branch?: string }> {
  const h = await git(cwd, ["rev-parse", "HEAD"]);
  const head = h.code === 0 ? h.stdout.trim() : "";
  let branch: string | undefined;
  const b = await git(cwd, ["branch", "--show-current"]);
  if (b.code === 0) branch = b.stdout.trim() || undefined;
  if (!branch) {
    const s = await git(cwd, ["symbolic-ref", "--short", "HEAD"]); // an unborn branch has no commit but does have a name
    if (s.code === 0) branch = s.stdout.trim() || undefined;
  }
  return { head, ...(branch && { branch }) };
}

// Create a private 0o700 temp directory for GIT_INDEX_FILE so the index is never world-readable in shared /tmp.
async function withShadowIndex<T>(fn: (idx: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "xlr-idx-"));
  if (process.platform !== "win32") await chmod(dir, 0o700).catch(() => {});
  const idx = join(dir, "index"); // never pre-created: git rejects a 0-byte index
  try {
    return await fn(idx);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export async function captureGitSnapshot(
  cwd: string,
  opts: { shouldSkip?: () => Promise<{ allowed: boolean; message?: string }>; onWarning?: (msg: string) => void } = {},
): Promise<GitSnapshot | undefined> {
  // Privacy check runs BEFORE any staging/index work (including untracked files): a denied snapshot must never hash
  // restricted contents into .git/objects. The warning explains the /undo restore limitation.
  if (opts.shouldSkip) {
    let gate: { allowed: boolean; message?: string };
    try {
      gate = await opts.shouldSkip();
    } catch (e) {
      gate = { allowed: false, message: e instanceof Error ? e.message : String(e) };
    }
    if (!gate.allowed) {
      opts.onWarning?.(gate.message ?? "Git snapshot skipped for privacy; /undo restore is limited in this session.");
      return undefined;
    }
  }
  if (!(await isWorkTree(cwd))) return undefined;
  const scope = await repoRootAndRel(cwd);
  const { head, branch } = await headInfo(cwd);
  const filterEnv = await filterDisableEnv(cwd);
  return withShadowIndex(async (idx) => {
    // GIT_INDEX_FILE makes `add -A` read the working tree into a THROWAWAY index: the user's real .git/index is untouched.
    // Scope to `.` when running inside a subdirectory so sibling repo directories are never captured or restored.
    const env = { ...filterEnv, GIT_INDEX_FILE: idx };
    const addArgs = scope && scope.relCwd ? ["add", "-A", "--", "."] : ["add", "-A"];
    const added = await git(cwd, addArgs, env);
    if (added.code !== 0) throw new Error(`git add -A failed: ${firstLine(added.stderr)}`);
    const tree = await git(cwd, ["write-tree"], env);
    if (tree.code !== 0) throw new Error(`git write-tree failed: ${firstLine(tree.stderr)}`);
    return { head, ...(branch && { branch }), tree: tree.stdout.trim() };
  });
}

async function treeFiles(cwd: string, tree: string, pathPrefix?: string): Promise<string[] | undefined> {
  if (!isValidGitTreeSha(tree)) return undefined;
  const args = pathPrefix
    ? ["ls-tree", "-r", "-z", "--name-only", tree, "--", `:(literal)${pathPrefix}`]
    : ["ls-tree", "-r", "-z", "--name-only", tree];
  const r = await git(cwd, args);
  if (r.code !== 0) return undefined;
  return r.stdout.split("\0").filter(Boolean);
}

const inScopePrefix = (file: string, relCwd: string): boolean => {
  if (!relCwd) return true;
  return file === relCwd || file.startsWith(`${relCwd}/`);
};

export async function restoreGitSnapshot(
  cwd: string,
  snapshot: GitSnapshot,
  opts: { force?: boolean } = {},
): Promise<{ ok: boolean; restored: number; removed: number; warning?: string; reason?: string }> {
  if (!isValidGitHeadSha(snapshot.head)) {
    return { ok: false, restored: 0, removed: 0, reason: "invalid git checkpoint SHA" };
  }
  if (!(await isWorkTree(cwd))) return { ok: false, restored: 0, removed: 0, reason: "not a git repository" };
  const scope = await repoRootAndRel(cwd);
  if (!scope) return { ok: false, restored: 0, removed: 0, reason: "could not determine git repository root" };
  const { root, relCwd } = scope;
  const realCwd = (() => {
    try {
      return realpathSync.native(cwd);
    } catch {
      return resolve(cwd);
    }
  })();
  const now = await headInfo(cwd);
  // Compared on the value, empty included: an unborn HEAD captured as "" must still refuse when a commit appeared since.
  if (now.head !== snapshot.head && !opts.force) {
    return {
      ok: false,
      restored: 0,
      removed: 0,
      reason:
        "git HEAD changed since checkpoint (external commits or branch switch); chat turn undone, files left untouched",
    };
  }
  if (!isValidGitTreeSha(snapshot.tree)) {
    return { ok: false, restored: 0, removed: 0, reason: "invalid git checkpoint SHA" };
  }
  const current = await captureGitSnapshot(cwd);
  if (!current) return { ok: false, restored: 0, removed: 0, reason: "not a git repository" };
  if (current.tree === snapshot.tree) return { ok: true, restored: 0, removed: 0 };

  const curFilesRaw = await treeFiles(root, current.tree, relCwd || undefined);
  const targetFilesRaw = await treeFiles(root, snapshot.tree, relCwd || undefined);
  if (!curFilesRaw || !targetFilesRaw)
    return { ok: false, restored: 0, removed: 0, reason: "could not read a git tree" };
  const curFiles = curFilesRaw.filter((f) => inScopePrefix(f, relCwd));
  const targetFiles = targetFilesRaw.filter((f) => inScopePrefix(f, relCwd));
  const target = new Set(targetFiles);

  let removed = 0;
  for (const file of curFiles) {
    if (target.has(file)) continue;
    const abs = resolve(root, file);
    if (!isInside(realCwd, abs)) continue; // never escape cwd
    try {
      // Ensure parent directories do not traverse a symlink outside cwd; unlinking a symlink leaf itself is safe.
      const parentReal = realTarget(dirname(abs));
      if (!isInside(realCwd, parentReal)) continue;
      await lstat(abs);
      await unlink(abs);
      removed++;
    } catch (e) {
      if (!isEnoent(e))
        return { ok: false, restored: 0, removed, reason: `could not remove ${file}: ${firstLine(String(e))}` };
    }
  }

  // Files the target tree adds or changes (diff-tree, so a restored count is not just "all files in the tree").
  let restored = targetFiles.length;
  const diffArgs = relCwd
    ? ["diff-tree", "-r", "-z", "--name-only", current.tree, snapshot.tree, "--", `:(literal)${relCwd}`]
    : ["diff-tree", "-r", "-z", "--name-only", current.tree, snapshot.tree];
  const changed = await git(root, diffArgs);
  if (changed.code === 0)
    restored = changed.stdout.split("\0").filter((f) => f && inScopePrefix(f, relCwd) && target.has(f)).length;

  const filterEnv = await filterDisableEnv(root);
  return withShadowIndex(async (idx) => {
    // read-tree + checkout-index under a shadow index writes the working tree without touching the real .git/index,
    // HEAD, the stash, or any .gitignore'd file (those are in neither tree).
    const env = { ...filterEnv, GIT_INDEX_FILE: idx };
    const read = await git(root, ["read-tree", snapshot.tree], env);
    if (read.code !== 0)
      return { ok: false, restored: 0, removed, reason: `git read-tree failed: ${firstLine(read.stderr)}` };
    if (relCwd) {
      const co = targetFiles.length
        ? await git(root, ["checkout-index", "-f", "-z", "--stdin"], env, { stdin: targetFiles.join("\0") })
        : { code: 0, stdout: "", stderr: "" };
      if (co.code !== 0)
        return { ok: false, restored: 0, removed, reason: `git checkout-index failed: ${firstLine(co.stderr)}` };
    } else {
      const co = await git(root, ["checkout-index", "-a", "-f"], env);
      if (co.code !== 0)
        return { ok: false, restored: 0, removed, reason: `git checkout-index failed: ${firstLine(co.stderr)}` };
    }
    return { ok: true, restored, removed };
  });
}
