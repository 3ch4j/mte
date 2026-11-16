import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { resolveIn, str, type Tool } from "./guard.ts";

// Real path (so the pathspec carries the filesystem's own case); a missing path is left as given.
const real = (p: string) => { try { return realpathSync.native(p); } catch { return p; } };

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
    const root = realpathSync.native(cwd);
    const where = args.path == null ? "." : relative(root, real(resolveIn(cwd, str(args, "path")))).replaceAll(sep, "/") || ".";
    // -z: NUL after the file name, so odd names are never quoted/escaped. --no-color: a user's color=always must not break parsing.
    const proc = Bun.spawn(["git", "grep", "--no-index", "--no-color", "--exclude-standard", "-z", "-n", "-I", "-E", "-e", pattern, "--", where === "." ? "." : `:(literal)${where}`], {
      cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", signal,
    });
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (signal.aborted) throw new Error("search aborted");
    if (code > 1) throw new Error(`search failed: ${err.trim() || `git grep exit ${code}`}`);
    // git grep walks into links (Windows junctions, loops): keep only hits whose real path is their plain path, so no link was crossed.
    // That drops escapes outside cwd and duplicate aliases alike. Case-insensitive where the filesystem is.
    const fold = (p: string) => (process.platform === "linux" ? p : p.toLowerCase());
    const ok = new Map<string, boolean>(); // a file repeats on every hit line
    const direct = (f: string) => {
      let v = ok.get(f);
      if (v === undefined) {
        const plain = resolve(root, f);
        try { v = fold(realpathSync.native(plain)) === fold(plain); } catch { v = false; }
        ok.set(f, v);
      }
      return v;
    };
    const hits: string[] = [];
    for (const rec of out.split("\n")) {
      const i = rec.indexOf("\0"); // end of the file name
      if (i >= 0 && direct(rec.slice(0, i))) hits.push(rec.replace(/\r$/, "").replaceAll("\0", ":"));
    }
    return hits.length ? hits.join("\n") : "No matches";
  },
};
