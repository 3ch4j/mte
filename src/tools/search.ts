import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { resolveIn, str, type Tool } from "./guard.ts";

const MAX_OUT = 1_000_000; // chars of hit lines returned before the rest is cut

// Real path (so the pathspec carries the filesystem's own case); a missing path is left as given.
const real = (p: string) => { try { return realpathSync.native(p); } catch { return p; } };

// NFC too: macOS git reports precomposed names while realpath returns decomposed ones.
const fold = (p: string) => (process.platform === "linux" ? p : p.normalize("NFC").toLowerCase());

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
    if (signal.aborted) throw new Error("search aborted"); // same message as an abort mid-flight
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
    let skipped = 0;
    for (const rec of out.split("\n")) {
      const i = rec.indexOf("\0"); // end of the file name
      if (i < 0) continue;
      if (direct(rec.slice(0, i))) hits.push(rec.replace(/\r$/, "").replaceAll("\0", ":"));
      else skipped++;
    }
    // Say that hits were dropped (never which paths), so a link-only result is not read as "nothing there".
    const note = skipped ? `(${skipped} hits skipped: reached through a link)` : "";
    // A broad pattern can match a whole tree; stop adding hits at the cap, on a whole line.
    let size = 0;
    let kept = 0;
    for (; kept < hits.length; kept++) {
      const hit = hits[kept]!;
      if (size + hit.length + 1 > MAX_OUT) break;
      size += hit.length + 1;
    }
    const lines = [...hits.slice(0, kept), note];
    if (kept < hits.length) lines.push(`… [truncated: showing ${kept} of ${hits.length} hits; narrow the path or pattern]`);
    return lines.filter(Boolean).join("\n") || "No matches";
  },
};
