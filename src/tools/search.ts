import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { isInside, resolveIn, type Tool } from "./index.ts";

export const search: Tool = {
  name: "search",
  description: "Search file contents with an extended regex (git grep). Respects .gitignore and skips binary files. Returns file:line:text.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Extended regular expression" },
      path: { type: "string", description: "Limit the search to this file or directory (relative to the working directory)" },
    },
    required: ["pattern"],
  },
  async run({ pattern, path }, { cwd, signal }) {
    // --no-index rejects absolute pathspecs, so pass the path relative to cwd.
    const where = path ? relative(cwd, resolveIn(cwd, path)).replaceAll("\\", "/") || "." : ".";
    // -z: NUL after the file name, so odd names are never quoted/escaped.
    const proc = Bun.spawn(["git", "grep", "--no-index", "--exclude-standard", "-z", "-n", "-I", "-E", "-e", pattern, "--", where], {
      cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", signal,
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (signal.aborted) throw new Error("search aborted");
    if (code > 1) throw new Error(`search failed: ${err.trim() || `git grep exit ${code}`}`);
    // On Windows git grep walks into junctions, so drop hits whose real path leaves cwd.
    const root = realpathSync.native(cwd);
    const ok = new Map<string, boolean>();
    const inside = (f: string) => {
      if (!ok.has(f)) ok.set(f, (() => { try { return isInside(root, realpathSync.native(join(cwd, f))); } catch { return false; } })());
      return ok.get(f)!;
    };
    const hits = out.split("\n").filter(Boolean).map((l) => l.replace(/\r$/, "").split("\0") as [string, string, string]).filter(([f]) => inside(f)).map((p) => p.join(":"));
    return hits.length ? hits.join("\n") : "No matches";
  },
};
