// Leaf module (imports no tool): the Tool type, the path guard (resolveIn / realTargetIn), arg checks, output clip (clip / cutAt)
// and childEnv, the env every spawned tool process gets. See docs/architecture.md §3.
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export type Tool = {
  name: string;
  description: string;
  parameters: object; // JSON Schema
  dangerous?: boolean; // needs approve() before it runs
  alwaysable?: boolean; // false: every call is asked; "always" is neither offered nor remembered (a link can hide where a write lands)
  run(args: any, ctx: { cwd: string; signal: AbortSignal }): Promise<string>;
};

// Every child process gets its env from here. Bun.spawn's default env is a startup snapshot that ignores
// `delete process.env.X`, and index.ts deletes the API key there; a copy of the live env keeps it out of children.
export const childEnv = () => ({ ...process.env });

// The one spawn: nothing in this repo starts a child process without the live env (a caller's own variables are added on top).
export function spawnTool<
  const In extends Bun.SpawnOptions.Writable = "ignore",
  const Out extends Bun.SpawnOptions.Readable = "pipe",
  const Err extends Bun.SpawnOptions.Readable = "inherit",
>(cmd: string[], opts: Bun.SpawnOptions.SpawnOptions<In, Out, Err>) {
  return Bun.spawn<In, Out, Err>(cmd, { ...opts, env: { ...childEnv(), ...opts.env } });
}

// Model-supplied arguments are untrusted: `content: 123` must not become a silent overwrite.
export const str = (args: any, key: string): string => {
  const v = args?.[key];
  if (typeof v !== "string") throw new Error(`argument "${key}" is required and must be a string`);
  return v;
};

// Optional positive integer (1-based lines, caps): 0, -1, 1.5 and "2" are all rejected.
export const int = (args: any, key: string, def: number): number => {
  const v = args?.[key];
  if (v == null) return def; // models send null for an optional they mean to omit
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`argument "${key}" must be a positive integer`);
  return v;
};

// Per path segment, so "..foo" is fine but ".." and "../x" are not.
export const isInside = (base: string, target: string) => {
  const rel = relative(base, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
};

// Where a write to `abs` really lands: the real path of the nearest existing ancestor (symlinks and junctions followed),
// plus the segments below it that do not exist yet (write targets may not exist).
// A dangling link counts as existing (lstat) and is refused, since writing would follow it.
const realTarget = (abs: string): string => {
  for (let q = abs; ; q = dirname(q)) {
    try {
      return join(realpathSync.native(q), relative(q, abs));
    } catch {
      try { lstatSync(q); } catch { if (dirname(q) !== q) continue; throw new Error(`cannot resolve ${abs}`); }
      throw new Error(`${abs}: unresolvable link (outside working directory?)`);
    }
  }
};

// The safety check of every path tool, and the real target it judged. The write approval shows THIS path, so what the user
// reads is what was checked: `innocent/x` where `innocent` is a link to `.git/hooks` is shown (and checked) as `.git/hooks/x`.
export function realTargetIn(cwd: string, p: string): string {
  const abs = resolve(cwd, p);
  const real = isInside(cwd, abs) ? realTarget(abs) : undefined; // the real path is only looked up for a lexically inside path
  if (!real || !isInside(realpathSync.native(cwd), real)) throw new Error(`path is outside the working directory: ${p}`);
  return real;
}

export function resolveIn(cwd: string, p: string): string {
  realTargetIn(cwd, p); // throws when the path (or where a link sends it) leaves the working directory
  return resolve(cwd, p);
}

// One cap for every tool result: read cuts to it and clip() trims whatever is longer (a trailer must fit inside it).
export const MAX_RESULT = 30_000;

export const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff; // a head that may have its tail next
export const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff; // a tail that may not start a string

// Where to cut s so it keeps at most max chars without splitting a surrogate pair (half an emoji).
export const cutAt = (s: string, max: number) => (isHigh(s.charCodeAt(max - 1)) ? max - 1 : max);

// Long output keeps its head (about 2/3) and its tail (1/3): the end holds the exit code, the error, where it hung.
// The result is at most `max` chars, marker included. Both cuts prefer a line boundary (no fragment after the marker
// passes for a real line, e.g. a search hit with its path cut off) and never split a surrogate pair.
const MARKER_ROOM = 40; // the "[clipped N chars]" marker counts toward max
export function clip(s: string, max = MAX_RESULT) {
  if (s.length <= max) return s;
  if (max < 2 * MARKER_ROOM) return s.slice(0, cutAt(s, max)); // no room for a marker plus both ends
  const room = max - MARKER_ROOM;
  const head = Math.floor((room * 2) / 3);
  const from = s.length - (room - head); // start of the tail window
  // a line cut is used only if it keeps at least half of its window; otherwise cut on characters
  let end = s.lastIndexOf("\n", head - 1);
  if (end < head / 2) end = cutAt(s, head);
  let start = s.indexOf("\n", from - 1) + 1; // from - 1: a line that starts exactly at the window is kept whole
  if (start === 0 || start - from > (s.length - from) / 2) start = from + (isLow(s.charCodeAt(from)) ? 1 : 0);
  return s.slice(0, end) + `\n… [clipped ${start - end} chars] …\n` + s.slice(start);
}
