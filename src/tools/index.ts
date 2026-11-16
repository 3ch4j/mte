// Tool registry + path guard + output clip. See docs/architecture.md §3.
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
// Tool files import this module back: always import the tools through index.ts (a tool file first hits a TDZ error).
import { read } from "./read.ts";
import { search } from "./search.ts";
import { shell } from "./shell.ts";
import { write } from "./write.ts";

export type Tool = {
  name: string;
  description: string;
  parameters: object; // JSON Schema
  dangerous?: boolean; // needs approve() before it runs
  run(args: any, ctx: { cwd: string; signal: AbortSignal }): Promise<string>;
};

// Errors THROW; turning them into a tool result is agent.ts's job.
export const tools: Tool[] = [read, write, shell, search];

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

export const clip = (s: string, max = 30_000) =>
  s.length <= max ? s : s.slice(0, max) + `\n… [clipped ${s.length - max} chars]`;
