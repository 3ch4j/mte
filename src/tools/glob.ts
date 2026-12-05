import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { int, isInside, isProtectedReal, resolveIn, str, type Tool } from "./guard.ts";

const DEFAULT_LIMIT = 200;
const INSIDE_GIT = /(^|\/)\.git(\/|$)/; // a match inside a .git directory is repository plumbing, never a user file

export const glob: Tool = {
  name: "glob",
  description: "List files matching a glob pattern in the working directory (read-only). Use instead of shell ls/find to discover files.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern relative to path (e.g. '**/*', 'src/**/*.ts', '*.urdf')" },
      path: { type: "string", description: "Subdirectory to search in, relative to working directory (default '.')" },
      limit: { type: "integer", minimum: 1, description: "Maximum number of file paths to return (default 200)" },
    },
    required: ["pattern"],
  },
  async run(args, { cwd, signal, protectedPaths }) {
    const pattern = str(args, "pattern");
    if (!pattern.trim()) throw new Error("pattern is empty");
    // A pattern cannot climb out of the tree: the scan root is inside cwd, and an absolute pattern would be read
    // relative to a different root than the guard judged.
    if (pattern.startsWith("/") || pattern.startsWith("\\") || /^[A-Za-z]:/.test(pattern) || /(^|[\\/])\.\.([\\/]|$)/.test(pattern)) {
      throw new Error(`pattern must stay inside the working directory: ${pattern}`);
    }
    const limit = int(args, "limit", DEFAULT_LIMIT);
    const where = args.path == null ? "." : str(args, "path");
    const target = resolveIn(cwd, where, protectedPaths); // refuses a directory outside cwd or the protected config
    const st = await stat(target).catch((e: unknown) => {
      if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") {
        throw new Error(`directory not found: ${where}`);
      }
      throw e;
    });
    if (!st.isDirectory()) throw new Error(`not a directory: ${where}`);
    signal.throwIfAborted();

    const root = realpathSync.native(cwd);
    const targetReal = realpathSync.native(target); // match root's canonical form (Windows 8.3 short paths, macOS /var -> /private/var)
    const results: string[] = [];
    for await (const entry of new Bun.Glob(pattern).scan({ cwd: targetReal, dot: false, onlyFiles: true, followSymlinks: false })) {
      signal.throwIfAborted();
      if (INSIDE_GIT.test(entry.replaceAll("\\", "/"))) continue;
      const full = resolve(targetReal, entry);
      let real: string;
      try { real = realpathSync.native(full); } catch { continue; } // a broken link is not a file to list
      // A link that escapes cwd, or the mte config, is dropped silently: the list must not show or count protected paths.
      if (!isInside(root, real) || isProtectedReal(real, protectedPaths)) continue;
      results.push(relative(root, full).replaceAll(sep, "/"));
    }
    results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (!results.length) return "No files matched";
    if (results.length > limit) {
      return results.slice(0, limit).join("\n") + `\n[showing first ${limit} of ${results.length} files; narrow pattern or path to see more]`;
    }
    return results.join("\n");
  },
};
