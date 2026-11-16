// Leaf module (imports no tool): the Tool type, path guard, arg check and output clip. See docs/architecture.md §3.
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export type Tool = {
  name: string;
  description: string;
  parameters: object; // JSON Schema
  dangerous?: boolean; // needs approve() before it runs
  run(args: any, ctx: { cwd: string; signal: AbortSignal }): Promise<string>;
};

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

// Realpath of the nearest existing ancestor: write targets may not exist yet.
// A dangling link counts as existing (lstat) and is refused, since writing would follow it.
const realOfNearest = (p: string): string => {
  for (let q = p; ; q = dirname(q)) {
    try {
      return realpathSync.native(q);
    } catch {
      try { lstatSync(q); } catch { if (dirname(q) !== q) continue; throw new Error(`cannot resolve ${p}`); }
      throw new Error(`${p}: unresolvable link (outside working directory?)`);
    }
  }
};

export function resolveIn(cwd: string, p: string): string {
  const abs = resolve(cwd, p);
  if (!isInside(cwd, abs) || !isInside(realpathSync.native(cwd), realOfNearest(abs)))
    throw new Error(`path is outside the working directory: ${p}`);
  return abs;
}

// One cap for every tool result: read cuts to it and clip() trims whatever is longer (a trailer must fit inside it).
export const MAX_RESULT = 30_000;

// Where to cut s so it keeps at most max chars without splitting a surrogate pair (half an emoji).
export const cutAt = (s: string, max: number) => {
  const c = s.charCodeAt(max - 1);
  return c >= 0xd800 && c <= 0xdbff ? max - 1 : max;
};

export function clip(s: string, max = MAX_RESULT) {
  if (s.length <= max) return s;
  const end = cutAt(s, max);
  return s.slice(0, end) + `\n… [clipped ${s.length - end} chars]`;
}
