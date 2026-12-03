import { realpathSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { cutAt, foldPath, isProtectedReal, resolveIn, spawnTool, str, type Tool } from "./guard.ts";

const MAX_OUT = 1_000_000; // chars of hit lines returned before the rest is cut

// Real path (so the pathspec carries the filesystem's own case); a missing path is left as given.
const real = (p: string) => { try { return realpathSync.native(p); } catch { return p; } };

type Hit = "ok" | "link" | "protected"; // protected: the mte config, never shown (not even a count, which would probe its contents)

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
  async run(args, { cwd, signal, protectedPaths }) {
    const pattern = str(args, "pattern");
    if (signal.aborted) throw new Error("search aborted"); // same message as an abort mid-flight
    // --no-index rejects absolute pathspecs, so pass the path relative to cwd; literal, so `[id].txt` is not a glob.
    const root = realpathSync.native(cwd);
    const where = args.path == null ? "." : relative(root, real(resolveIn(cwd, str(args, "path"), protectedPaths))).replaceAll(sep, "/") || "."; // refuses the config as the requested path
    // -z: NUL after the file name, so odd names are never quoted/escaped. --no-color: a user's color=always must not break parsing.
    const proc = spawnTool(["git", "grep", "--no-index", "--no-color", "--exclude-standard", "-z", "-n", "-I", "-E", "-e", pattern, "--", where === "." ? "." : `:(literal)${where}`], {
      cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", signal,
    });
    // git grep walks into links (Windows junctions, loops): keep only hits whose real path is their plain path, so no link was crossed.
    // That drops escapes outside cwd and duplicate aliases alike. Case-insensitive where the filesystem is. The config is dropped
    // even when reached directly: search must never return it, or its contents, as a hit.
    const checked = new Map<string, Hit>(); // a file repeats on every hit line
    const direct = (f: string): Hit => {
      let v = checked.get(f);
      if (v === undefined) {
        const plain = resolve(root, f);
        try {
          const realPath = realpathSync.native(plain);
          v = isProtectedReal(realPath, protectedPaths) ? "protected" : foldPath(realPath) === foldPath(plain) ? "ok" : "link";
        } catch { v = "link"; }
        checked.set(f, v);
      }
      return v;
    };
    const hits: string[] = [];
    let skipped = 0;
    let size = 0; // chars kept, counting the newline each hit adds
    let cut = false; // stopped at the cap: git was killed by us, so its exit code says nothing
    const add = (rec: string) => {
      const i = rec.indexOf("\0"); // end of the file name
      if (i < 0) return;
      const hit = direct(rec.slice(0, i));
      if (hit === "protected") return; // no note: a count would let the model probe the config's contents
      if (hit === "link") { skipped++; return; }
      const line = rec.replace(/\r$/, "").replaceAll("\0", ":");
      if (size + line.length + 1 > MAX_OUT) cut = true; // one broad pattern can match hundreds of MB; never buffer it all
      else {
        hits.push(line);
        size += line.length + 1;
      }
    };
    // Streamed like shell's collect(): records arrive split across chunks, so keep the tail until its newline.
    const errP = new Response(proc.stderr).text().catch(() => ""); // drained while we read, or a full pipe would block git
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let tail = ""; // a record still waiting for its newline
    let eof = false; // the pipe closed on its own; anything else means git may still be running
    try {
      chunks: for (let r = await reader.read(); !r.done; r = await reader.read()) {
        const parts = (tail + decoder.decode(r.value, { stream: true })).split("\n"); // one copy per chunk, not per record
        tail = parts.pop()!;
        for (const rec of parts) {
          add(rec);
          if (cut) break chunks;
        }
        // One record can be a whole 40 MB minified line: keep a prefix (it starts with the path) instead of buffering it all.
        if (tail.length > MAX_OUT) {
          const room = MAX_OUT - size - 1;
          if (room > 0) add(tail.slice(0, cutAt(tail, room)));
          cut = true;
          break chunks;
        }
      }
      if (!cut) {
        eof = true; // the loop ran to r.done: the pipe really closed
        add(tail + decoder.decode()); // git ends every record with a newline; be safe if it did not
      }
    } catch (e) {
      if (!signal.aborted) throw e; // an abort kills git and can end the pipe with an error; that is not a search failure
    } finally {
      if (!eof && proc.exitCode === null) proc.kill(); // kill first: cancelling the reader can end git and hide the stop
      if (cut) await reader.cancel().catch(() => {}); // stop the flood now
    }
    const [err, code] = await Promise.all([errP, proc.exited]);
    if (signal.aborted) throw new Error("search aborted");
    if (!cut && code > 1) throw new Error(`search failed: ${err.trim() || `git grep exit ${code}`}`);
    // Say that hits were dropped (never which paths), so a link-only result is not read as "nothing there".
    const note = skipped ? `(${skipped} hits skipped: reached through a link)` : "";
    const cutNote = cut ? `… [truncated: output cut at the ${MAX_OUT}-char limit; narrow the path or pattern]` : "";
    return [...hits, note, cutNote].filter(Boolean).join("\n") || "No matches";
  },
};
