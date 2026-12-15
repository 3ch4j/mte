// Structured task tracking (Step 6a): pure validation/formatting plus the atomic `.live/tasks.json` mirror.
// See docs/plan-step-6-capabilities.md §3.1. Imports only the path guard helpers, never session or tool modules.
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isInside, realTarget } from "./tools/guard.ts";

export type TaskStatus = "pending" | "in_progress" | "done" | "blocked";

export type TaskItem = {
  id: string;
  title: string;
  status: TaskStatus;
  note?: string;
};

export type TaskInput = { id?: string; title: string; status?: TaskStatus; note?: string };
export type TaskCounts = { total: number; pending: number; in_progress: number; done: number; blocked: number };
export type TaskBridge = { get(): readonly TaskItem[]; set(next: TaskItem[]): Promise<void> | void };

export const MAX_TASKS = 30;
export const MAX_TITLE_CHARS = 200;
export const MAX_NOTE_CHARS = 300;
export const TASK_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;
export const TASK_STATUSES = ["pending", "in_progress", "done", "blocked"] as const;

const isStatus = (v: unknown): v is TaskStatus => typeof v === "string" && (TASK_STATUSES as readonly string[]).includes(v);
const oneLine = (v: string) => v.replace(/[\r\n]+/g, " ").trim();

function normalizeTitle(raw: unknown, index: number): string {
  if (typeof raw !== "string") throw new Error(`task at index ${index}: title must be a non-empty string`);
  const title = oneLine(raw);
  if (!title) throw new Error(`task at index ${index}: title must be a non-empty string`);
  if (title.length > MAX_TITLE_CHARS) throw new Error(`task at index ${index}: title exceeds ${MAX_TITLE_CHARS} chars`);
  return title;
}

function normalizeNote(raw: unknown, index: number): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw new Error(`task at index ${index}: note must be a string`);
  const note = oneLine(raw);
  if (!note) return undefined;
  if (note.length > MAX_NOTE_CHARS) throw new Error(`task at index ${index}: note exceeds ${MAX_NOTE_CHARS} chars`);
  return note;
}

function normalizeStatus(raw: unknown): TaskStatus {
  if (raw === undefined || raw === null) return "pending";
  if (!isStatus(raw)) throw new Error(`invalid task status "${String(raw)}" (must be pending, in_progress, done, or blocked)`);
  return raw;
}

export function setTasks(items: readonly TaskInput[]): TaskItem[] {
  if (!Array.isArray(items)) throw new Error("tasks must be an array");
  if (items.length > MAX_TASKS) throw new Error(`too many tasks (max ${MAX_TASKS})`);
  // Reserve caller-supplied ids first so an auto id never collides with a later explicit one.
  const used = new Set<string>();
  const explicit: (string | undefined)[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item === null || typeof item !== "object") throw new Error(`task at index ${i}: title must be a non-empty string`);
    const rawId = item.id;
    if (rawId === undefined || rawId === null) {
      explicit.push(undefined);
      continue;
    }
    if (typeof rawId !== "string" || !TASK_ID_RE.test(rawId)) throw new Error(`invalid task id "${String(rawId)}"`);
    if (used.has(rawId)) throw new Error(`duplicate task id "${rawId}"`);
    used.add(rawId);
    explicit.push(rawId);
  }
  let seq = 1;
  const nextId = () => {
    while (used.has(`t${seq}`)) seq++;
    const id = `t${seq++}`;
    used.add(id);
    return id;
  };
  const out: TaskItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const title = normalizeTitle(item.title, i);
    const status = normalizeStatus(item.status);
    const note = normalizeNote(item.note, i);
    const id = explicit[i] ?? nextId();
    out.push({ id, title, status, ...(note !== undefined && { note }) });
  }
  return out;
}

export type TaskPatch = { id: string; status?: TaskStatus | null; title?: string; note?: string | null };

export function updateTask(current: readonly TaskItem[], patch: TaskPatch): TaskItem[] {
  if (!patch || typeof patch !== "object" || typeof patch.id !== "string" || !patch.id) {
    throw new Error('argument "id" is required and must be a string');
  }
  const at = current.findIndex((t) => t.id === patch.id);
  if (at < 0) throw new Error(`unknown task id "${patch.id}"`);
  const hasStatus = patch.status !== undefined;
  const hasTitle = patch.title !== undefined;
  const hasNote = "note" in patch && patch.note !== undefined;
  if (!hasStatus && !hasTitle && !hasNote) throw new Error("update requires at least one of: status, title, note");
  const old = current[at]!;
  const next: TaskItem = { ...old };
  if (hasTitle) next.title = normalizeTitle(patch.title, at);
  if (hasStatus) {
    if (patch.status === null) throw new Error('invalid task status "null" (must be pending, in_progress, done, or blocked)');
    next.status = normalizeStatus(patch.status);
  }
  if (hasNote) {
    if (patch.note === null || patch.note === "") delete next.note;
    else {
      const note = normalizeNote(patch.note, at);
      if (note === undefined) delete next.note;
      else next.note = note;
    }
  }
  const out = [...current];
  out[at] = next;
  return out;
}

export function clearTasks(): TaskItem[] {
  return [];
}

export function countTasks(tasks: readonly TaskItem[]): TaskCounts {
  const counts: TaskCounts = { total: tasks.length, pending: 0, in_progress: 0, done: 0, blocked: 0 };
  for (const t of tasks) counts[t.status]++;
  return counts;
}

const MARK: Record<TaskStatus, string> = { pending: "[ ]", in_progress: "[~]", done: "[x]", blocked: "[!]" };

export function formatTaskList(tasks: readonly TaskItem[]): string {
  if (!tasks.length) return "no active tasks";
  return tasks.map((t) => `- ${MARK[t.status]} ${t.id}: ${t.title}${t.note ? ` — ${t.note}` : ""}`).join("\n");
}

export function formatTasksForContext(tasks: readonly TaskItem[]): string | undefined {
  if (!tasks.length) return undefined;
  return `[tasks: ${countTasks(tasks).done}/${tasks.length} done]\n${formatTaskList(tasks)}`;
}

// Validate a raw JSON value (a session entry's tasks array). Returns undefined for a corrupt list so /resume skips it.
export function validateTaskList(raw: unknown): TaskItem[] | undefined {
  if (!Array.isArray(raw) || raw.length > MAX_TASKS) return undefined;
  const out: TaskItem[] = [];
  const ids = new Set<string>();
  for (const item of raw) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return undefined;
    const o = item as Record<string, unknown>;
    if (typeof o.id !== "string" || !TASK_ID_RE.test(o.id) || ids.has(o.id)) return undefined;
    if (typeof o.title !== "string") return undefined;
    const title = oneLine(o.title);
    if (!title || title.length > MAX_TITLE_CHARS) return undefined;
    if (!isStatus(o.status)) return undefined;
    let note: string | undefined;
    if (o.note !== undefined) {
      if (typeof o.note !== "string") return undefined;
      note = oneLine(o.note);
      if (note.length > MAX_NOTE_CHARS) return undefined;
    }
    ids.add(o.id);
    out.push({ id: o.id, title, status: o.status, ...(note && { note }) });
  }
  return out;
}

// Atomic 0o600 mirror under <liveDir>/tasks.json. Best-effort: a read-only HOME never breaks a tool call.
export async function writeTasksMirror(liveDir: string, tasks: readonly TaskItem[], now: Date = new Date()): Promise<void> {
  try {
    const liveStat = await lstat(liveDir).catch(() => undefined);
    if (liveStat?.isSymbolicLink()) throw new Error("tasks mirror escapes the live directory");
    const realDir = realTarget(liveDir);
    const target = realTarget(join(liveDir, "tasks.json"));
    if (!isInside(realDir, target)) throw new Error("tasks mirror escapes the live directory");
    await mkdir(realDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(realDir, 0o700).catch(() => {});
    // Re-check after mkdir: a directory created or swapped during the call must still be the judged real path.
    const checkedDir = realTarget(liveDir);
    const path = realTarget(join(liveDir, "tasks.json"));
    if (!isInside(checkedDir, path)) throw new Error("tasks mirror escapes the live directory");
    await mkdir(checkedDir, { recursive: true, mode: 0o700 });
    const tmp = join(checkedDir, `.tasks-${process.pid}-${crypto.randomUUID().slice(0, 8)}.tmp`);
    const data = JSON.stringify({ version: 1, updatedAt: now.toISOString(), tasks }, null, 2) + "\n";
    try {
      await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
      if (process.platform !== "win32") await chmod(tmp, 0o600).catch(() => {});
      await rename(tmp, path);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  } catch {
    // best-effort mirror
  }
}
