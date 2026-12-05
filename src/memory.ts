// Sharded project memory, kept outside the project: ~/.mte/memory/<encoded-cwd>/. See docs/plan-memory-context.md §5.3.
// index.md is the only shard injected into the system prompt; topic shards are read on demand through the memory tool.
import { chmod, mkdir, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { homedir } from "node:os";
import { cutAt, isInside, replaceFile } from "./tools/guard.ts";
import { encodeProjectPath } from "./session.ts";

export const MAX_INDEX_CHARS = 2_000;
export const MAX_SHARD_CHARS = 16_000;
export const DEFAULT_TOPICS = ["decisions", "gotchas", "architecture", "preferences"] as const;

export type ShardInfo = {
  topic: string;
  lines: number;
  chars: number;
  summary: string;
};

export function memoryDir(cwd: string, home?: string): string {
  return join(home ?? homedir(), ".mte", "memory", encodeProjectPath(cwd));
}

export function isValidTopic(topic: string): boolean {
  return topic !== "index" && /^[a-z0-9][a-z0-9-]{0,47}$/.test(topic);
}

// The real path a target lands on, even when it does not exist yet: the nearest existing ancestor is resolved (links
// followed) and the missing tail is appended. A link that points outside is caught before any read or write.
function realPathOf(abs: string): string {
  for (let q = abs; ; q = dirname(q)) {
    try {
      return join(realpathSync.native(q), relative(q, abs));
    } catch {
      try {
        lstatSync(q);
      } catch {}
      if (q === dirname(q)) return abs;
    }
  }
}

function shardPath(cwd: string, topic: string, home?: string): string {
  if (!isValidTopic(topic)) throw new Error(`invalid memory topic "${topic}" (lowercase letters, digits, dashes; not "index")`);
  const dir = memoryDir(cwd, home);
  const realDir = realPathOf(dir);
  const real = realPathOf(join(dir, `${topic}.md`));
  if (!isInside(realDir, real)) throw new Error(`memory path escapes the memory directory: ${topic}`);
  return real;
}

function indexPath(cwd: string, home?: string): string {
  const dir = memoryDir(cwd, home);
  const real = realPathOf(join(dir, "index.md"));
  if (!isInside(realPathOf(dir), real)) throw new Error("memory path escapes the memory directory: index");
  return real;
}

const errCode = (e: unknown): unknown => (typeof e === "object" && e !== null && "code" in e ? e.code : undefined);

// Session/memory files are private: 0o600 on POSIX. The target is created (or tightened) BEFORE replaceFile, so the
// atomic write never leaves the content briefly world-readable; replaceFile then keeps the existing mode.
async function writePrivate(real: string, data: string): Promise<number> {
  await mkdir(dirname(real), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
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

function summaryOf(text: string): string {
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const body = line.replace(/^[-*]\s+/, "").replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, "");
    return body.slice(0, cutAt(body, 100));
  }
  return "";
}

export async function listShards(cwd: string, opts: { home?: string } = {}): Promise<ShardInfo[]> {
  const dir = memoryDir(cwd, opts.home);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (e) {
    if (isEnoent(e)) return [];
    throw e;
  }
  const out: ShardInfo[] = [];
  for (const name of names) {
    if (!name.endsWith(".md")) continue;
    const topic = name.slice(0, -3);
    if (!isValidTopic(topic)) continue;
    let real: string;
    try {
      real = shardPath(cwd, topic, opts.home); // a symlink escaping the memory directory is not listed (or indexed)
    } catch {
      continue;
    }
    let text: string;
    try {
      text = await Bun.file(real).text();
    } catch {
      continue; // a directory or an unreadable file is not a shard
    }
    out.push({ topic, lines: linesOf(text), chars: text.length, summary: summaryOf(text) });
  }
  out.sort((a, b) => (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0));
  return out;
}

export async function readShard(cwd: string, topic: string, opts: { home?: string } = {}): Promise<string | undefined> {
  try {
    return await Bun.file(shardPath(cwd, topic, opts.home)).text();
  } catch (e) {
    if (isEnoent(e)) return undefined;
    throw e;
  }
}

export async function readMemoryIndex(cwd: string, opts: { home?: string } = {}): Promise<string | undefined> {
  let text: string;
  try {
    text = await Bun.file(indexPath(cwd, opts.home)).text();
  } catch (e) {
    if (isEnoent(e)) return undefined;
    throw e;
  }
  return text.trim() || undefined;
}

const localDate = (d: Date) =>
  `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

export async function appendMemoryNote(
  cwd: string,
  topic: string,
  note: string,
  opts: { home?: string; now?: Date } = {},
): Promise<{ topic: string; added: boolean; reason?: string }> {
  const real = shardPath(cwd, topic, opts.home);
  const body = note.replace(/\r\n?/g, "\n").trim();
  if (!body) throw new Error("memory note is empty");
  const existing = await Bun.file(real).text().catch((e) => {
    if (isEnoent(e)) return "";
    throw e;
  });
  const key = body.toLowerCase();
  const bullets = existing
    .split("\n")
    .filter((l) => /^[-*]\s+/.test(l))
    .map((l) => l.replace(/^[-*]\s+/, "").replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, "").trim().toLowerCase());
  if (bullets.includes(key)) return { topic, added: false, reason: "duplicate" };

  const sep = existing === "" ? `# ${topic}\n\n` : existing.endsWith("\n") ? "" : "\n";
  const next = `${existing}${sep}- [${localDate(opts.now ?? new Date())}] ${body}\n`;
  if (next.length > MAX_SHARD_CHARS) {
    throw new Error(`memory shard "${topic}" is full (max ${MAX_SHARD_CHARS} chars); consolidate or use another topic`);
  }
  await writePrivate(real, next);
  await rebuildMemoryIndex(cwd, { home: opts.home });
  return { topic, added: true };
}

export async function writeShard(
  cwd: string,
  topic: string,
  content: string,
  opts: { home?: string } = {},
): Promise<{ topic: string; chars: number }> {
  const real = shardPath(cwd, topic, opts.home);
  if (content.length > MAX_SHARD_CHARS) {
    throw new Error(`memory shard "${topic}" is full (max ${MAX_SHARD_CHARS} chars); consolidate or use another topic`);
  }
  await writePrivate(real, content);
  await rebuildMemoryIndex(cwd, { home: opts.home });
  return { topic, chars: content.length };
}

export async function rebuildMemoryIndex(cwd: string, opts: { home?: string } = {}): Promise<string> {
  const shards = await listShards(cwd, opts);
  const real = indexPath(cwd, opts.home);
  if (!shards.length) {
    await unlink(real).catch((e) => {
      if (!isEnoent(e)) throw e;
    });
    return "";
  }
  const rows = shards.map((s) => `- \`${s.topic}\` (${s.lines} line${s.lines === 1 ? "" : "s"}): ${s.summary || "(no summary)"}`);
  let out = "";
  for (const row of rows) {
    const next = out === "" ? row : `${out}\n${row}`;
    if (next.length > MAX_INDEX_CHARS) break; // clip at a line boundary, never mid-line
    out = next;
  }
  if (!out) return "";
  await writePrivate(real, out + "\n");
  return out;
}

const placeholder = (note: string) =>
  /^(none|n\/?a|nothing|-|—)$/i.test(note) || /currently (editing|working|on)|in progress|next step/i.test(note);

export async function distillMemoryFromSummary(
  cwd: string,
  summary: string,
  opts: { home?: string; now?: Date } = {},
): Promise<{ updatedTopics: string[]; notesAdded: number }> {
  const sections = new Map<string, string[]>();
  let current: string | undefined;
  for (const raw of summary.split(/\r?\n/)) {
    const heading = raw.match(/^##\s+(.+?)\s*$/);
    if (heading) {
      current = heading[1]!.trim().toLowerCase();
      continue;
    }
    if (!current) continue;
    const bullet = raw.match(/^\s*[-*]\s+(.+?)\s*$/);
    if (bullet) {
      const list = sections.get(current);
      if (list) list.push(bullet[1]!);
      else sections.set(current, [bullet[1]!]);
    }
  }
  const targets: [string, string | undefined][] = [
    ["decisions", sections.get("decisions & rationale")?.join("\n")],
    ["gotchas", sections.get("verified facts & dead ends")?.join("\n")],
  ];
  const updatedTopics = new Set<string>();
  let notesAdded = 0;
  for (const [topic, text] of targets) {
    if (!text) continue;
    for (const raw of text.split("\n")) {
      const note = raw.trim();
      if (!note || placeholder(note)) continue;
      try {
        const res = await appendMemoryNote(cwd, topic, note, opts);
        if (res.added) {
          updatedTopics.add(topic);
          notesAdded++;
        }
      } catch {
        // Best effort: a full shard must never break compaction, and the summary itself is still stored.
      }
    }
  }
  return { updatedTopics: [...updatedTopics], notesAdded };
}
