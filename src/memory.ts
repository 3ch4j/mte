// Sharded memory v2, kept outside the project: ~/.xlr/memory/<encoded-cwd>/ (project) and ~/.xlr/memory/_global/.
// See docs/architecture.md §5 and docs/plan-memory-v2.md §3.1. index.md is the only shard injected into the system prompt;
// topic shards are read, searched, recalled and curated through the memory tool or the REPL commands.
import { chmod, mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { encodeProjectPath } from "./session.ts";
import { cutAt, isInside, realTarget, replaceFile } from "./tools/guard.ts";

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

export function memoryDir(cwd: string, home?: string): string {
  return join(home ?? homedir(), ".xlr", "memory", encodeProjectPath(cwd));
}

export function globalMemoryDir(home?: string): string {
  return join(home ?? homedir(), ".xlr", "memory", GLOBAL_DIR_NAME);
}

export function isValidTopic(topic: string): boolean {
  return topic !== "index" && /^[a-z0-9][a-z0-9-]{0,47}$/.test(topic);
}

export function isValidScope(scope: string): scope is MemoryScope {
  return scope === "project" || scope === "global";
}

// Scope directories are fixed strings; a topic never reaches the path unchecked (isValidTopic + the real-target check below).
function dirFor(cwd: string, scope: MemoryScope, home?: string): string {
  if (!isValidScope(scope)) throw new Error(`invalid memory scope "${String(scope)}" (use "project" or "global")`);
  return scope === "global" ? globalMemoryDir(home) : memoryDir(cwd, home);
}

// Every memory path is judged as the real target it lands on (guard.ts realTarget: links followed, a dangling link
// refused), so a link inside the memory directory can never move a read or write outside it, in either scope.
function shardPath(cwd: string, topic: string, scope: MemoryScope, home?: string): string {
  if (!isValidTopic(topic))
    throw new Error(`invalid memory topic "${topic}" (lowercase letters, digits, dashes; not "index")`);
  const dir = dirFor(cwd, scope, home);
  const realDir = realTarget(dir);
  const real = realTarget(join(dir, `${topic}.md`));
  if (!isInside(realDir, real)) throw new Error(`memory path escapes the memory directory: ${topic}`);
  return real;
}

function indexPath(cwd: string, scope: MemoryScope, home?: string): string {
  const dir = dirFor(cwd, scope, home);
  const real = realTarget(join(dir, "index.md"));
  if (!isInside(realTarget(dir), real)) throw new Error("memory path escapes the memory directory: index");
  return real;
}

const errCode = (e: unknown): unknown => (typeof e === "object" && e !== null && "code" in e ? e.code : undefined);

// Session/memory files are private: 0o600 on POSIX. The target is created (or tightened) BEFORE replaceFile, so the
// atomic write never leaves the content briefly world-readable; replaceFile then keeps the existing mode.
async function writePrivate(real: string, data: string): Promise<number> {
  await mkdir(dirname(real), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    await chmod(dirname(real), 0o700).catch(() => {});
    const st = await stat(real).catch((e: unknown) => {
      if (errCode(e) === "ENOENT") return undefined;
      throw e;
    });
    if (st) await chmod(real, 0o600);
    else {
      try {
        await writeFile(real, "", { mode: 0o600, flag: "wx" });
      } catch (e) {
        if (errCode(e) !== "EEXIST") throw e;
      }
    }
  }
  return replaceFile(real, data);
}

const linesOf = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));
const isEnoent = (e: unknown) => errCode(e) === "ENOENT";
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const norm = (text: string) => text.replace(/\r\n?/g, "\n");

function summaryOf(text: string): string {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.replace(/^[-*]\s+/, "").replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, "");
    return body.slice(0, cutAt(body, 100));
  }
  return "";
}

// One logical note = a bullet line plus every continuation line until the next bullet, heading or blank line. This is the
// unit update/delete match against, so a multi-line note is replaced or removed as a whole (plan-memory-v2 §3.1.3).
type LogicalEntry = { start: number; lines: string[] };

function logicalEntries(lines: readonly string[]): LogicalEntry[] {
  const out: LogicalEntry[] = [];
  let current: LogicalEntry | undefined;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^[-*]\s+/.test(line)) {
      if (current) out.push(current);
      current = { start: i, lines: [line] };
      continue;
    }
    if (/^#/.test(line) || line.trim() === "") {
      if (current) out.push(current);
      current = undefined;
      continue;
    }
    if (current) current.lines.push(line);
  }
  if (current) out.push(current);
  return out;
}

const bulletDate = (text: string): string | undefined => text.match(/^[-*]\s+\[(\d{4}-\d{2}-\d{2})\]/)?.[1];

type ShardScan = ShardInfo & { entries: number; latest?: string };

// Index metadata (note count + latest date) comes from the same read as the summary, so listShards keeps its exact
// backward-compatible shape while rebuildMemoryIndex gets what it needs without a second pass.
async function scanShards(cwd: string, home: string | undefined, scope: MemoryScope): Promise<ShardScan[]> {
  const dir = dirFor(cwd, scope, home);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if (isEnoent(e)) return [];
    throw e;
  }
  const out: ShardScan[] = [];
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const topic = name.slice(0, -3);
    if (!isValidTopic(topic)) continue;
    let real: string;
    try {
      real = shardPath(cwd, topic, scope, home); // a symlink escaping the memory directory is not listed (or indexed)
    } catch {
      continue;
    }
    let text: string;
    try {
      text = await Bun.file(real).text();
    } catch {
      continue; // a directory or an unreadable file is not a shard
    }
    const entries = logicalEntries(norm(text).split("\n"));
    const dates = entries.map((e) => bulletDate(e.lines[0]!)).filter((d): d is string => Boolean(d));
    out.push({
      topic,
      lines: linesOf(text),
      chars: text.length,
      summary: summaryOf(text),
      entries: entries.length,
      ...(dates.length ? { latest: dates.sort().at(-1) } : {}),
    });
  }
  out.sort((a, b) => (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0));
  return out;
}

export async function listShards(cwd: string, opts: { home?: string; scope?: MemoryScope } = {}): Promise<ShardInfo[]> {
  const scans = await scanShards(cwd, opts.home, opts.scope ?? "project");
  // Exact legacy shape: an extra `scope`/`entries` key would break existing deep-equality assertions.
  return scans.map((s) => ({ topic: s.topic, lines: s.lines, chars: s.chars, summary: s.summary }));
}

export async function readShard(
  cwd: string,
  topic: string,
  opts: { home?: string; scope?: MemoryScope } = {},
): Promise<string | undefined> {
  try {
    return await Bun.file(shardPath(cwd, topic, opts.scope ?? "project", opts.home)).text();
  } catch (e) {
    if (isEnoent(e)) return undefined;
    throw e;
  }
}

export async function readMemoryIndex(
  cwd: string,
  opts: { home?: string; scope?: MemoryScope } = {},
): Promise<string | undefined> {
  let text: string;
  try {
    text = await Bun.file(indexPath(cwd, opts.scope ?? "project", opts.home)).text();
  } catch (e) {
    if (isEnoent(e)) return undefined;
    throw e;
  }
  return text.trim() || undefined;
}

// Clip text at a line boundary so a single row is never cut mid-line (or mid-surrogate).
function clipLines(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const line of text.split("\n")) {
    const next = out === "" ? line : `${out}\n${line}`;
    if (next.length > max) break;
    out = next;
  }
  return out;
}

// One shared budget for both scopes: project rows win, `_global` fills only the remainder under `## Global`.
export async function readCombinedMemoryIndex(
  cwd: string,
  opts: { home?: string; maxChars?: number } = {},
): Promise<string | undefined> {
  const max = opts.maxChars ?? MAX_INDEX_CHARS;
  const project = await readMemoryIndex(cwd, { home: opts.home, scope: "project" });
  const global = await readMemoryIndex(cwd, { home: opts.home, scope: "global" });
  // A project index that clips to nothing is the same as no project rows: the global-only branch owns the header, so the
  // combined text never opens with a stray blank line nor returns "" in place of `undefined`.
  const projectText = project !== undefined ? clipLines(project, max) : "";
  if (!projectText) {
    // The header shares the budget with the rows: a budget that cannot fit the header AND one row yields nothing, never
    // an orphan "## Global" with no shard under it.
    if (global === undefined) return undefined;
    const header = "## Global\n";
    const room = max - header.length;
    const globalText = room > 0 ? clipLines(global, room) : "";
    return globalText ? `${header}${globalText}` : undefined;
  }
  if (global === undefined) return projectText;
  const sep = "\n\n## Global\n";
  const room = max - projectText.length - sep.length;
  if (room <= 0) return projectText;
  const globalText = clipLines(global, room);
  if (!globalText) return projectText; // the header alone would exceed the budget: project wins
  return `${projectText}${sep}${globalText}`;
}

const localDate = (d: Date) =>
  `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const fullShardError = (topic: string) =>
  new Error(`memory shard "${topic}" is full (max ${MAX_SHARD_CHARS} chars); consolidate or use another topic`);

const writeQueues = new Map<string, Promise<unknown>>();
async function withDirLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(dir);
  const prev = writeQueues.get(key);
  const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(fn);
  writeQueues.set(key, run);
  try {
    return await run;
  } finally {
    if (writeQueues.get(key) === run) writeQueues.delete(key);
  }
}

async function readScopeShards(
  cwd: string,
  scope: MemoryScope,
  home: string | undefined,
  topicFilter?: string,
): Promise<{ topic: string; text: string }[]> {
  const dir = dirFor(cwd, scope, home);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if (isEnoent(e)) return [];
    throw e;
  }
  names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const out: { topic: string; text: string }[] = [];
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const topic = name.slice(0, -3);
    if (!isValidTopic(topic)) continue;
    if (topicFilter !== undefined && topic !== topicFilter) continue;
    let real: string;
    try {
      real = shardPath(cwd, topic, scope, home);
    } catch {
      continue;
    }
    let text: string;
    try {
      text = await Bun.file(real).text();
    } catch {
      continue;
    }
    out.push({ topic, text });
  }
  return out;
}

export async function appendMemoryNote(
  cwd: string,
  topic: string,
  note: string,
  opts: { home?: string; now?: Date; scope?: MemoryScope } = {},
): Promise<{ topic: string; scope?: MemoryScope; added: boolean; reason?: string }> {
  const scope = opts.scope ?? "project";
  const real = shardPath(cwd, topic, scope, opts.home);
  const body = norm(note).trim();
  if (!body) throw new Error("memory note is empty");
  return withDirLock(dirFor(cwd, scope, opts.home), async () => {
    const existing = await Bun.file(real)
      .text()
      .catch((e) => {
        if (isEnoent(e)) return "";
        throw e;
      });
    const normExisting = norm(existing);
    const key = body.toLowerCase();
    const entryBodies = logicalEntries(normExisting.split("\n")).map((e) =>
      e.lines
        .join("\n")
        .replace(/^[-*]\s+/, "")
        .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, "")
        .trim()
        .toLowerCase(),
    );
    if (entryBodies.includes(key)) {
      // The scope is echoed only when the caller asked for one explicitly: existing assertions expect the legacy shape.
      return { topic, ...(opts.scope !== undefined ? { scope } : {}), added: false, reason: "duplicate" };
    }

    const sep = existing === "" ? `# ${topic}\n\n` : existing.endsWith("\n") ? "" : "\n";
    const next = `${existing}${sep}- [${localDate(opts.now ?? new Date())}] ${body}\n`;
    if (next.length > MAX_SHARD_CHARS) throw fullShardError(topic);
    await writePrivate(real, next);
    await rebuildMemoryIndexLocked(cwd, opts.home, scope);
    return { topic, ...(opts.scope !== undefined ? { scope } : {}), added: true };
  });
}

export async function writeShard(
  cwd: string,
  topic: string,
  content: string,
  opts: { home?: string; scope?: MemoryScope } = {},
): Promise<{ topic: string; chars: number }> {
  const scope = opts.scope ?? "project";
  const real = shardPath(cwd, topic, scope, opts.home);
  if (content.length > MAX_SHARD_CHARS) throw fullShardError(topic);
  return withDirLock(dirFor(cwd, scope, opts.home), async () => {
    await writePrivate(real, content);
    await rebuildMemoryIndexLocked(cwd, opts.home, scope);
    return { topic, chars: content.length };
  });
}

async function readShardForEdit(cwd: string, topic: string, scope: MemoryScope, home?: string): Promise<string> {
  return Bun.file(shardPath(cwd, topic, scope, home))
    .text()
    .catch((e) => {
      if (isEnoent(e)) throw new Error(`no memory shard "${topic}"`);
      throw e;
    });
}

// Whole-entry, case-sensitive substring match. 0 or > 1 matches throw before anything is written, so a typo can never
// silently modify or delete the wrong note.
function matchingEntries(entries: readonly LogicalEntry[], match: string): LogicalEntry[] {
  return entries.filter((e) => e.lines.join("\n").includes(match));
}

function exactlyOne(entries: readonly LogicalEntry[], match: string, topic: string): LogicalEntry {
  const hits = matchingEntries(entries, match);
  if (hits.length === 0) throw new Error(`no matching memory note in "${topic}"`);
  if (hits.length > 1) {
    throw new Error(
      `ambiguous memory match in "${topic}" (${hits.length} notes match); provide a more specific substring`,
    );
  }
  return hits[0]!;
}

export async function updateMemoryNote(
  cwd: string,
  topic: string,
  match: string,
  replacement: string,
  opts: { home?: string; now?: Date; scope?: MemoryScope } = {},
): Promise<{ topic: string; scope: MemoryScope; updated: boolean }> {
  if (!isValidTopic(topic))
    throw new Error(`invalid memory topic "${topic}" (lowercase letters, digits, dashes; not "index")`);
  const scope = opts.scope ?? "project";
  // The shard text is normalized to LF before matching, so a CRLF `match` must be normalized too or it never hits.
  const needle = norm(match).trim();
  const body = norm(replacement).trim();
  if (!needle) throw new Error("memory match is empty");
  if (!body) throw new Error("memory replacement is empty");
  return withDirLock(dirFor(cwd, scope, opts.home), async () => {
    const text = await readShardForEdit(cwd, topic, scope, opts.home);
    const lines = norm(text).split("\n");
    const entries = logicalEntries(lines);
    const hit = exactlyOne(entries, needle, topic);
    const replacementLine = `- [${localDate(opts.now ?? new Date())}] ${body}`;
    const nextLines = [...lines];
    nextLines.splice(hit.start, hit.lines.length, ...replacementLine.split("\n"));
    const next = nextLines.join("\n");
    if (next.length > MAX_SHARD_CHARS) throw fullShardError(topic);
    await writePrivate(shardPath(cwd, topic, scope, opts.home), next);
    await rebuildMemoryIndexLocked(cwd, opts.home, scope);
    return { topic, scope, updated: true };
  });
}

export async function deleteMemoryNote(
  cwd: string,
  topic: string,
  match: string,
  opts: { home?: string; scope?: MemoryScope } = {},
): Promise<{ topic: string; scope: MemoryScope; deleted: boolean; shardRemoved?: boolean }> {
  if (!isValidTopic(topic))
    throw new Error(`invalid memory topic "${topic}" (lowercase letters, digits, dashes; not "index")`);
  const scope = opts.scope ?? "project";
  // Same normalization as updateMemoryNote: the shard is matched as LF text, so a CRLF `match` is normalized first.
  const needle = norm(match).trim();
  if (!needle) throw new Error("memory match is empty");
  return withDirLock(dirFor(cwd, scope, opts.home), async () => {
    const text = await readShardForEdit(cwd, topic, scope, opts.home);
    const lines = norm(text).split("\n");
    const entries = logicalEntries(lines);
    const hit = exactlyOne(entries, needle, topic);
    const nextLines = [...lines];
    nextLines.splice(hit.start, hit.lines.length);
    const real = shardPath(cwd, topic, scope, opts.home);
    // Only a heading and blank lines left: the shard has no content, so the empty file goes away (and leaves the index).
    if (!nextLines.some((l) => l.trim() !== "" && !l.startsWith("#"))) {
      await unlink(real).catch((e) => {
        if (!isEnoent(e)) throw e;
      });
      await rebuildMemoryIndexLocked(cwd, opts.home, scope);
      return { topic, scope, deleted: true, shardRemoved: true };
    }
    await writePrivate(real, nextLines.join("\n"));
    await rebuildMemoryIndexLocked(cwd, opts.home, scope);
    return { topic, scope, deleted: true, shardRemoved: false };
  });
}

export async function consolidateShard(
  cwd: string,
  topic: string,
  content: string,
  opts: { home?: string; scope?: MemoryScope } = {},
): Promise<{ topic: string; scope: MemoryScope; chars: number; lines: number }> {
  if (!isValidTopic(topic))
    throw new Error(`invalid memory topic "${topic}" (lowercase letters, digits, dashes; not "index")`);
  const scope = opts.scope ?? "project";
  let body = norm(content).trim();
  if (!body) throw new Error("consolidated shard content is empty");
  if (!body.startsWith("# ")) body = `# ${topic}\n\n${body}`;
  const finalContent = body.endsWith("\n") ? body : `${body}\n`;
  if (finalContent.length > MAX_SHARD_CHARS) throw fullShardError(topic);
  return withDirLock(dirFor(cwd, scope, opts.home), async () => {
    await writePrivate(shardPath(cwd, topic, scope, opts.home), finalContent);
    await rebuildMemoryIndexLocked(cwd, opts.home, scope);
    return { topic, scope, chars: finalContent.length, lines: linesOf(finalContent) };
  });
}

async function rebuildMemoryIndexLocked(cwd: string, home: string | undefined, scope: MemoryScope): Promise<string> {
  const shards = await scanShards(cwd, home, scope);
  const real = indexPath(cwd, scope, home);
  if (!shards.length) {
    await unlink(real).catch((e) => {
      if (!isEnoent(e)) throw e;
    });
    return "";
  }
  let out = "";
  for (const s of shards) {
    const base = `- \`${s.topic}\` (${s.lines} line${s.lines === 1 ? "" : "s"}): ${s.summary || "(no summary)"}`;
    const meta =
      s.entries > 0 ? ` · ${s.entries} note${s.entries === 1 ? "" : "s"}${s.latest ? ` · ${s.latest}` : ""}` : "";
    // A single row may not grow past the cap just because its metadata is long: the prefix alone still fits.
    const row = meta && (base + meta).length <= MAX_INDEX_CHARS ? `${base}${meta}` : base;
    const next = out === "" ? row : `${out}\n${row}`;
    if (next.length > MAX_INDEX_CHARS) break; // clip at a line boundary, never mid-line
    out = next;
  }
  if (!out) return "";
  await writePrivate(real, out + "\n");
  return out;
}

export async function rebuildMemoryIndex(
  cwd: string,
  opts: { home?: string; scope?: MemoryScope } = {},
): Promise<string> {
  const scope = opts.scope ?? "project";
  return withDirLock(dirFor(cwd, scope, opts.home), () => rebuildMemoryIndexLocked(cwd, opts.home, scope));
}

// ---------------------------------------------------------------------------------------------------------------
// Retrieval

function scopesOf(scope: MemoryQueryScope | undefined): MemoryScope[] {
  if (scope === undefined || scope === "all") return ["project", "global"];
  if (scope === "project" || scope === "global") return [scope];
  throw new Error(`invalid memory scope "${String(scope)}" (use "project", "global" or "all")`);
}

const clampInt = (n: number | undefined, def: number, min: number, max: number) =>
  Math.min(max, Math.max(min, Number.isFinite(n) ? Math.trunc(n!) : def));

export async function searchMemory(
  cwd: string,
  query: string,
  opts: { home?: string; scope?: MemoryQueryScope; topic?: string; limit?: number } = {},
): Promise<MemorySearchHit[]> {
  const needle = query.trim().toLowerCase();
  if (!needle) throw new Error("memory search query is empty");
  if (opts.topic !== undefined && !isValidTopic(opts.topic)) {
    throw new Error(`invalid memory topic "${opts.topic}" (lowercase letters, digits, dashes; not "index")`);
  }
  const limit = clampInt(opts.limit, 20, 1, 100);
  const hits: MemorySearchHit[] = [];
  for (const scope of scopesOf(opts.scope)) {
    for (const shard of await readScopeShards(cwd, scope, opts.home, opts.topic)) {
      const lines = norm(shard.text).split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (!line.trim() || line.startsWith("#")) continue;
        if (line.toLowerCase().includes(needle)) {
          hits.push({ scope, topic: shard.topic, line: i + 1, text: line });
          if (hits.length >= limit) return hits;
        }
      }
    }
  }
  return hits;
}

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "are",
  "was",
  "were",
  "not",
  "but",
  "use",
  "using",
]);

const rawTokens = (text: string): string[] =>
  text
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.filter((t) => t.length >= 2) ?? [];

// Stop words are noise in a ranking, but a query made only of stop words must still work: fall back to the raw tokens.
function contentTokens(text: string): string[] {
  const all = rawTokens(text);
  const kept = all.filter((t) => !STOP_WORDS.has(t));
  return kept.length ? kept : all;
}

const isStopWordOnly = (text: string) => rawTokens(text).every((t) => STOP_WORDS.has(t));

type RecallEntry = {
  scope: MemoryScope;
  topic: string;
  date?: string;
  note: string;
  tokens: Set<string>;
  topicText: string;
};

function recallNoteAndDate(entry: LogicalEntry): { note: string; date?: string } {
  const first = entry.lines[0]!;
  const m = first.match(/^[-*]\s+(?:\[(\d{4}-\d{2}-\d{2})\]\s*)?([\s\S]*)$/);
  const head = (m?.[2] ?? first).trim();
  return { note: [head, ...entry.lines.slice(1)].join("\n").trim(), ...(m?.[1] ? { date: m[1] } : {}) };
}

export async function recallMemory(
  cwd: string,
  query: string,
  opts: { home?: string; scope?: MemoryQueryScope; topic?: string; limit?: number } = {},
): Promise<MemoryRecallHit[]> {
  const q = query.trim();
  if (!q) throw new Error("memory recall query is empty");
  if (opts.topic !== undefined && !isValidTopic(opts.topic)) {
    throw new Error(`invalid memory topic "${opts.topic}" (lowercase letters, digits, dashes; not "index")`);
  }
  const limit = clampInt(opts.limit, 8, 1, 50);
  // The query and the entries must use the SAME tokenizer: when the query falls back to raw tokens, entry tokens
  // stripped of stop words could never match a kept stop word, so every score would be 0 (plan-memory-v2 §3.1.7).
  const tokenize = isStopWordOnly(q) ? rawTokens : contentTokens;
  const qTokens = [...new Set(tokenize(q))];

  const entries: RecallEntry[] = [];
  for (const scope of scopesOf(opts.scope)) {
    for (const shard of await readScopeShards(cwd, scope, opts.home, opts.topic)) {
      const topicText = shard.topic.toLowerCase();
      for (const entry of logicalEntries(norm(shard.text).split("\n"))) {
        const { note, date } = recallNoteAndDate(entry);
        const tokens = new Set(tokenize(note));
        if (!tokens.size) continue;
        entries.push({ scope, topic: shard.topic, topicText, ...(date ? { date } : {}), note, tokens });
      }
    }
  }
  const total = entries.length;
  const df = new Map<string, number>();
  for (const e of entries) {
    for (const t of e.tokens) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const idf = (t: string) => Math.log(1 + (total + 1) / ((df.get(t) ?? 0) + 1));

  const hits: MemoryRecallHit[] = [];
  for (const e of entries) {
    let sum = 0;
    for (const t of qTokens) {
      if (!e.tokens.has(t)) continue;
      sum += idf(t) + (e.topicText.includes(t) ? 0.5 * idf(t) : 0);
    }
    if (sum <= 0) continue; // score === 0 entries are noise
    const score = sum / Math.sqrt(e.tokens.size + 1); // short dense notes are not drowned by long paragraphs
    hits.push({ scope: e.scope, topic: e.topic, ...(e.date ? { date: e.date } : {}), note: e.note, score });
  }
  hits.sort(
    (a, b) =>
      b.score - a.score ||
      (b.date ?? "").localeCompare(a.date ?? "") || // newer first; an undated note sorts last
      (a.scope === b.scope ? 0 : a.scope === "project" ? -1 : 1) ||
      a.topic.localeCompare(b.topic),
  );
  return hits.slice(0, limit);
}

// ---------------------------------------------------------------------------------------------------------------
// Compaction flush

// A directive line that says there is nothing durable ("- none", "n/a", ...). Only these no-op markers are judged at
// the directive level: an ephemeral phrase inside a SUPERSEDE `<old>` must not drop the whole directive.
const noOpDirective = (line: string) => /^(none|n\/?a|nothing|-|—)$/i.test(line.trim());

// Ephemeral wording disqualifies only the note that would be WRITTEN (a current task state is not durable memory).
const ephemeral = (note: string) => /currently (editing|working|on)|in progress|next step/i.test(note);

const skipNote = (note: string) => !note || noOpDirective(note) || ephemeral(note);

type Section = { bullets: string[]; text: string[] };

function parseSections(summary: string): Map<string, Section> {
  const sections = new Map<string, Section>();
  let current: Section | undefined;
  for (const raw of norm(summary).split("\n")) {
    const heading = raw.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      const key = heading[1]!.trim().toLowerCase();
      current = sections.get(key) ?? { bullets: [], text: [] };
      sections.set(key, current);
      continue;
    }
    if (!current) continue;
    const bullet = raw.match(/^\s*[-*]\s+(.+?)\s*$/);
    if (bullet) {
      current.bullets.push(bullet[1]!);
      current.text.push(bullet[1]!);
    } else if (raw.trim()) {
      current.text.push(raw.trim());
    }
  }
  return sections;
}

const ADD_DIRECTIVE = /^ADD\s+\[(?:(global|project):)?([a-z0-9][a-z0-9-]{0,47})\]\s+(.+)$/i;
const SUPERSEDE_DIRECTIVE = /^SUPERSEDE\s+\[(?:(global|project):)?([a-z0-9][a-z0-9-]{0,47})\]\s+(.+?)\s*=>\s*(.+)$/i;
const label = (scope: MemoryScope, topic: string) => (scope === "global" ? `global:${topic}` : topic);

export async function distillMemoryFromSummary(
  cwd: string,
  summary: string,
  opts: { home?: string; now?: Date } = {},
): Promise<MemoryDistillResult> {
  const result: MemoryDistillResult = { updatedTopics: [], notesAdded: 0, notesUpdated: 0 };
  const updated = new Set<string>();
  const sections = parseSections(summary);

  const durable = sections.get("durable memory updates");
  if (durable) {
    const directives = durable.bullets.length ? durable.bullets : durable.text;
    // An explicit "- none"/"- n/a" is an intentional no-op: the legacy sections must NOT run then.
    if (directives.length === 0 || directives.every((d) => noOpDirective(d))) {
      return result;
    }
    for (const raw of directives) {
      const line = raw.trim();
      if (!line || noOpDirective(line)) continue;
      const add = line.match(ADD_DIRECTIVE);
      if (add) {
        const scope = (add[1]?.toLowerCase() as MemoryScope | undefined) ?? "project";
        const topic = add[2]!;
        const note = add[3]!.trim();
        if (skipNote(note)) continue;
        try {
          const r = await appendMemoryNote(cwd, topic, note, { home: opts.home, now: opts.now, scope });
          if (r.added) {
            updated.add(label(scope, topic));
            result.notesAdded++;
          }
        } catch {
          // Malformed topic, invalid note, a full shard: the flush is best-effort and must never break compaction.
        }
        continue;
      }
      const sup = line.match(SUPERSEDE_DIRECTIVE);
      if (!sup) continue; // a malformed directive is skipped, never guessed
      const scope = (sup[1]?.toLowerCase() as MemoryScope | undefined) ?? "project";
      const topic = sup[2]!;
      const oldText = sup[3]!.trim();
      const newText = sup[4]!.trim();
      if (!oldText || skipNote(newText)) continue; // `<old>` is an existing note, so it is never judged ephemeral
      try {
        const r = await updateMemoryNote(cwd, topic, oldText, newText, { home: opts.home, now: opts.now, scope });
        if (r.updated) {
          updated.add(label(scope, topic));
          result.notesUpdated++;
        }
      } catch (e) {
        const message = errText(e);
        if (/no memory shard|no matching memory note/.test(message)) {
          // Nothing to supersede: append the new fact so durable knowledge is never lost.
          try {
            const r = await appendMemoryNote(cwd, topic, newText, { home: opts.home, now: opts.now, scope });
            if (r.added) {
              updated.add(label(scope, topic));
              result.notesAdded++;
            }
          } catch {}
        }
        // An ambiguous match is skipped on purpose: appending would create a duplicate note.
      }
    }
    result.updatedTopics = [...updated];
    return result;
  }

  // Legacy fallback: a summary without section 6 (an older session, or a model that ignored the format).
  const targets: [string, string | undefined][] = [
    ["decisions", sections.get("decisions & rationale")?.bullets.join("\n")],
    ["gotchas", sections.get("verified facts & dead ends")?.bullets.join("\n")],
  ];
  for (const [topic, text] of targets) {
    if (!text) continue;
    for (const raw of text.split("\n")) {
      const note = raw.trim();
      if (skipNote(note)) continue;
      try {
        const res = await appendMemoryNote(cwd, topic, note, opts);
        if (res.added) {
          updated.add(topic);
          result.notesAdded++;
        }
      } catch {
        // Best effort: a full shard must never break compaction, and the summary itself is still stored.
      }
    }
  }
  result.updatedTopics = [...updated];
  return result;
}
