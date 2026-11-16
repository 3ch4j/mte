import { realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isInside, resolveIn, str, type Tool } from "./guard.ts";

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
  async run(args, { cwd, signal }) {
    const pattern = str(args, "pattern");
    // --no-index rejects absolute pathspecs, so pass the path relative to cwd; literal, so `[id].txt` is not a glob.
    const where = args.path == null ? "." : relative(cwd, resolveIn(cwd, str(args, "path"))).replaceAll(sep, "/") || ".";
    // -z: NUL after the file name, so odd names are never quoted/escaped. --no-color: a user's color=always must not break parsing.
    const proc = Bun.spawn(["git", "grep", "--no-index", "--no-color", "--exclude-standard", "-z", "-n", "-I", "-E", "-e", pattern, "--", where === "." ? "." : `:(literal)${where}`], {
      cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", signal,
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (signal.aborted) throw new Error("search aborted");
    if (code > 1) throw new Error(`search failed: ${err.trim() || `git grep exit ${code}`}`);
    // On Windows git grep walks into junctions, so drop hits whose real path leaves cwd.
    const root = realpathSync.native(cwd);
    const ok = new Map<string, boolean>(); // a file repeats on every hit line
    const inside = (f: string) => {
      let v = ok.get(f);
      if (v === undefined) {
        try { v = isInside(root, realpathSync.native(join(cwd, f))); } catch { v = false; }
        ok.set(f, v);
      }
      return v;
    };
    const hits: string[] = [];
    for (const rec of out.split("\n")) {
      const i = rec.indexOf("\0"); // end of the file name
      if (i >= 0 && inside(rec.slice(0, i))) hits.push(rec.replace(/\r$/, "").replaceAll("\0", ":"));
    }
    return hits.length ? hits.join("\n") : "No matches";
  },
};
