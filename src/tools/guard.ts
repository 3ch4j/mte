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

// Long output keeps its head (about 2/3) and its tail (1/3): the end holds the exit code, the error, where it hung.
// Neither cut may land inside a surrogate pair, so no router ever sees a lone half.
export function clip(s: string, max = 30_000) {
  if (s.length <= max) return s;
  const head = Math.floor((max * 2) / 3);
  let end = head;
  if (isHigh(s.charCodeAt(end - 1))) end--;
  let start = s.length - (max - head);
  if (isLow(s.charCodeAt(start))) start++;
  return s.slice(0, end) + `\n… [clipped ${start - end} chars] …\n` + s.slice(start);
}
const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
