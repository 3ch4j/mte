import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import {
  gitEnv,
  int,
  isInside,
  isProtectedReal,
  realTargetIn,
  safeGitArgs,
  spawnTool,
  str,
  type Tool,
} from "./guard.ts";

const DEFAULT_LIMIT = 200;
const INSIDE_GIT = /(^|\/)\.git(\/|$)/; // a match inside a .git directory is repository plumbing, never a user file
const HAS_DOT_SEGMENT = /(^|\/)\.[^/]+/;

async function listGitFiles(targetReal: string, signal: AbortSignal): Promise<string[] | undefined> {
  try {
    const inside = spawnTool(["git", ...safeGitArgs(["rev-parse", "--is-inside-work-tree"])], {
      cwd: targetReal,
      env: gitEnv(),
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      signal,
    });
    const [out, code] = await Promise.all([new Response(inside.stdout).text(), inside.exited]);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    if (code !== 0 || out.trim() !== "true") return undefined;

    const ls = spawnTool(["git", ...safeGitArgs(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])], {
      cwd: targetReal,
      env: gitEnv(),
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      signal,
    });
    const [filesOut, lsCode] = await Promise.all([new Response(ls.stdout).text(), ls.exited]);
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    if (lsCode !== 0) return undefined;
    return filesOut.split("\0").filter(Boolean);
  } catch (e) {
    if (signal.aborted) throw e;
    return undefined;
  }
}

export const glob: Tool<string> = {
  name: "glob",
  description:
    "List files matching a glob pattern in the working directory (read-only). Respects .gitignore inside git repos unless include_ignored is true. Use instead of shell ls/find to discover files.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern relative to path (e.g. '**/*', 'src/**/*.ts', '*.urdf')" },
      path: { type: "string", description: "Subdirectory to search in, relative to working directory (default '.')" },
      limit: { type: "integer", minimum: 1, description: "Maximum number of file paths to return (default 200)" },
      include_ignored: { type: "boolean", description: "Include git-ignored files (default false)" },
    },
    required: ["pattern"],
  },
  async run(args, { cwd, signal, protectedPaths }) {
    const pattern = str(args, "pattern");
    if (!pattern.trim()) throw new Error("pattern is empty");
    // A pattern cannot climb out of the tree: the scan root is inside cwd, and an absolute pattern would be read
    // relative to a different root than the guard judged.
    if (
      pattern.startsWith("/") ||
      pattern.startsWith("\\") ||
      /^[A-Za-z]:/.test(pattern) ||
      /(^|[\\/])\.\.([\\/]|$)/.test(pattern)
    ) {
      throw new Error(`pattern must stay inside the working directory: ${pattern}`);
    }
    const limit = int(args, "limit", DEFAULT_LIMIT);
    if (
      args.include_ignored !== undefined &&
      args.include_ignored !== null &&
      typeof args.include_ignored !== "boolean"
    ) {
      throw new Error(`argument "include_ignored" must be a boolean`);
    }
    const includeIgnored = args.include_ignored === true;
    const where = args.path == null ? "." : str(args, "path");
    const targetReal = realTargetIn(cwd, where, protectedPaths); // canonical path, refuses outside cwd or protected config
    const st = await stat(targetReal).catch((e: unknown) => {
      if (typeof e === "object" && e !== null && "code" in e && e.code === "ENOENT") {
        throw new Error(`directory not found: ${where}`);
      }
      throw e;
    });
    if (!st.isDirectory()) throw new Error(`not a directory: ${where}`);
    signal.throwIfAborted();

    const root = realpathSync.native(cwd);
    const results: string[] = [];
    const seen = new Set<string>();
    const addEntry = (entry: string) => {
      const normalized = entry.replaceAll("\\", "/");
      if (INSIDE_GIT.test(normalized)) return;
      const full = resolve(targetReal, entry);
      let real: string;
      try {
        real = realpathSync.native(full);
      } catch {
        return;
      } // a broken link is not a file to list
      // A link that escapes cwd, or the mte config, is dropped silently: the list must not show or count protected paths.
      if (!isInside(root, real) || isProtectedReal(real, protectedPaths)) return;
      const rel = relative(root, full).replaceAll(sep, "/");
      if (seen.has(rel)) return;
      seen.add(rel);
      results.push(rel);
    };

    const gitFiles = includeIgnored ? undefined : await listGitFiles(targetReal, signal);
    if (gitFiles) {
      const matcher = new Bun.Glob(pattern.replaceAll("\\", "/"));
      const patternAllowsDot = HAS_DOT_SEGMENT.test(pattern.replaceAll("\\", "/"));
      for (const entry of gitFiles) {
        signal.throwIfAborted();
        const normalized = entry.replaceAll("\\", "/");
        if (!patternAllowsDot && HAS_DOT_SEGMENT.test(normalized)) continue;
        if (!matcher.match(normalized)) continue;
        addEntry(entry);
      }
    } else {
      for await (const entry of new Bun.Glob(pattern).scan({
        cwd: targetReal,
        dot: false,
        onlyFiles: true,
        followSymlinks: false,
      })) {
        signal.throwIfAborted();
        addEntry(entry);
      }
    }
    results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (!results.length) return "No files matched";
    if (results.length > limit) {
      return (
        results.slice(0, limit).join("\n") +
        `\n[showing first ${limit} of ${results.length} files; narrow pattern or path to see more]`
      );
    }
    return results.join("\n");
  },
};
