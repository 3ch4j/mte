import { readFileSync, realpathSync, statSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import { PrivacySafeError } from "../privacy.ts";
import {
  cutAt,
  foldPath,
  gitEnv,
  isProtectedReal,
  realTargetIn,
  safeGitArgs,
  spawnTool,
  str,
  type Tool,
} from "./guard.ts";

const MAX_OUT = 1_000_000; // chars of hit lines returned before the rest is cut
const MAX_CONTEXT = 10;

type Hit = "ok" | "link" | "protected"; // protected: the mte config, never shown (not even a count, which would probe its contents)

export const search: Tool<string> = {
  name: "search",
  description:
    "Search file contents with an extended regex (git grep). Respects .gitignore and skips binary files. Returns file:line:text.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Extended regular expression" },
      path: {
        type: "string",
        description: "Limit the search to this file or directory (relative to the working directory)",
      },
      ignore_case: { type: "boolean", description: "Case-insensitive matching (default false)" },
      glob: { type: "string", description: "Filter files by glob pattern (e.g. '*.ts', 'src/**/*.py')" },
      context: {
        type: "integer",
        minimum: 0,
        maximum: MAX_CONTEXT,
        description: `Number of context lines before and after each match (0-${MAX_CONTEXT}, default 0)`,
      },
    },
    required: ["pattern"],
  },
  async run(args, { cwd, signal, protectedPaths, privacy }) {
    const pattern = str(args, "pattern");
    if (args.ignore_case !== undefined && args.ignore_case !== null && typeof args.ignore_case !== "boolean") {
      throw new Error(`argument "ignore_case" must be a boolean`);
    }
    const ignoreCase = args.ignore_case === true;
    let context = 0;
    if (args.context !== undefined && args.context !== null) {
      if (
        typeof args.context !== "number" ||
        !Number.isInteger(args.context) ||
        args.context < 0 ||
        args.context > MAX_CONTEXT
      ) {
        throw new Error(`argument "context" must be an integer between 0 and ${MAX_CONTEXT}`);
      }
      context = args.context;
    }
    let globSpec: string | undefined;
    if (args.glob !== undefined && args.glob !== null) {
      const g = str(args, "glob");
      if (!g.trim()) throw new Error("glob is empty");
      if (g.startsWith("/") || g.startsWith("\\") || /^[A-Za-z]:/.test(g) || /(^|[\\/])\.\.([\\/]|$)/.test(g)) {
        throw new Error(`glob must stay inside the working directory: ${g}`);
      }
      const norm = g.replaceAll("\\", "/");
      globSpec = norm.includes("/") ? norm : `**/${norm}`;
    }
    if (signal.aborted) throw new Error("search aborted"); // same message as an abort mid-flight
    const searchPathArg: string | undefined = args.path == null ? undefined : str(args, "path");
    let resolvedPath: string | undefined;
    let restrictedScope = false;
    if (privacy && searchPathArg !== undefined) {
      const rawPath = searchPathArg;
      const aliasInput = privacy.isAlias(rawPath);
      const classification = aliasInput ? "restricted" : privacy.classifyPath(rawPath, cwd);
      if (classification === "unknown") {
        throw new PrivacySafeError(
          "PRIVACY_CLASSIFICATION_UNKNOWN",
          "path classification is unknown; refusing to search",
        );
      }
      if (classification === "restricted" || aliasInput) {
        privacy.freezePersistenceBeforeRestricted();
        const res = privacy.resolveLocalAlias(rawPath, { cwd, requireProcessingGrant: true });
        if (!res.ok) throw new PrivacySafeError(res.code, res.message);
        restrictedScope = true;
        resolvedPath = res.realPath;
      }
    }
    // --no-index rejects absolute pathspecs, so pass the path relative to cwd; literal, so `[id].txt` is not a glob.
    const root = realpathSync.native(cwd);
    if (searchPathArg !== undefined && resolvedPath === undefined) {
      resolvedPath = realTargetIn(cwd, searchPathArg, protectedPaths); // canonical path, refuses config
    }
    const where = resolvedPath === undefined ? "." : relative(root, resolvedPath).replaceAll(sep, "/") || ".";
    let pathspec: string;
    if (globSpec !== undefined) {
      if (where !== ".") {
        let isDir = false;
        try {
          isDir = statSync(resolvedPath!).isDirectory();
        } catch {}
        if (!isDir) throw new Error("glob can only be used with a directory path");
        pathspec = `:(glob)${where}/${globSpec}`;
      } else {
        pathspec = `:(glob)${globSpec}`;
      }
    } else {
      pathspec = where === "." ? "." : `:(literal)${where}`;
    }
    // -z: NUL after the file name, so odd names are never quoted/escaped. --no-color: a user's color=always must not break parsing.
    const grepArgs = [
      "git",
      ...safeGitArgs(["grep", "--no-index", "--no-color", "--exclude-standard", "-z", "-n", "-I", "-E"]),
    ];
    if (ignoreCase) grepArgs.push("-i");
    if (context > 0) grepArgs.push("-C", String(context));
    grepArgs.push("-e", pattern, "--", pathspec);
    const proc = spawnTool(grepArgs, {
      cwd,
      env: gitEnv(),
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      signal,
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
          const restricted = privacy !== undefined && privacy.classifyPath(realPath, cwd) !== "standard";
          if (restricted) {
            if (!restrictedScope) v = "protected";
            else v = foldPath(realPath) === foldPath(plain) ? "ok" : "link";
          } else {
            v = isProtectedReal(realPath, protectedPaths)
              ? "protected"
              : foldPath(realPath) === foldPath(plain)
                ? "ok"
                : "link";
          }
        } catch {
          v = "link";
        }
        checked.set(f, v);
      }
      return v;
    };
    const restrictedAliasFor = (f: string): string | undefined => {
      if (!privacy || !restrictedScope) return undefined;
      const plain = resolve(root, f);
      try {
        const realPath = realpathSync.native(plain);
        return privacy.classifyPath(realPath, cwd) !== "standard" ? privacy.aliasForPath(realPath) : undefined;
      } catch {
        return undefined;
      }
    };
    const hits: string[] = [];
    let skipped = 0;
    let size = 0; // chars kept, counting the newline each hit adds
    let cut = false; // stopped at the cap: git was killed by us, so its exit code says nothing
    let pendingSep = false;
    const add = (rec: string) => {
      if (context > 0 && rec === "--") {
        if (hits.length > 0) pendingSep = true;
        return;
      }
      const i = rec.indexOf("\0"); // end of the file name
      if (i < 0) return;
      const hit = direct(rec.slice(0, i));
      if (hit === "protected") return; // no note: a count would let the model probe the config's contents
      if (hit === "link") {
        skipped++;
        return;
      }
      let line = rec.replace(/\r$/, "").replaceAll("\0", ":");
      const alias = restrictedAliasFor(rec.slice(0, i));
      if (alias && privacy) {
        const rawFile = rec.slice(0, i);
        const parts = rec.split("\0");
        const lineNo = Number(parts[1] ?? "1");
        let safeLine = "";
        try {
          const rawText = readFileSync(realpathSync.native(resolve(root, rawFile)), "utf8");
          const sanitized = privacy.sanitizeRestrictedOutput(rawText, { alias });
          const safeLines = sanitized.text.split(/\r?\n/);
          safeLine = safeLines[Math.max(0, lineNo - 1)] ?? "";
          if (!safeLine) safeLine = sanitized.text;
        } catch {
          safeLine = privacy.sanitizeRestrictedOutput(parts.slice(2).join("\0"), { alias }).text;
        }
        line = `${alias}:${lineNo}:${safeLine}`;
      }
      const sepCost = pendingSep ? 3 : 0; // "--\n"
      if (size + sepCost + line.length + 1 > MAX_OUT)
        cut = true; // one broad pattern can match hundreds of MB; never buffer it all
      else {
        if (pendingSep) {
          hits.push("--");
          size += 3;
          pendingSep = false;
        }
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
          break;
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
