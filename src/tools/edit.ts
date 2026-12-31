import { PrivacySafeError } from "../privacy.ts";
import {
  assertNotDeviceNode,
  exactRealPath,
  foldPath,
  isInside,
  realTarget,
  realTargetIn,
  replaceFile,
  str,
  type Tool,
} from "./guard.ts";

export const edit: Tool<string> = {
  name: "edit",
  description:
    "Replace exactly one occurrence of old_string with new_string in an existing file inside the working directory. " +
    "old_string must match the file's text exactly (whitespace and line endings included) and appear exactly once; " +
    "include surrounding lines to make it unique. An empty new_string deletes the match. To create a file, use write.",
  dangerous: true,
  alwaysable: false, // like write: a link can make two edits with the same path land in different files
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working directory" },
      old_string: { type: "string", description: "Exact text to replace; must appear exactly once in the file" },
      new_string: { type: "string", description: "Replacement text; empty deletes old_string" },
      replace_all: {
        type: "boolean",
        description:
          "Replace every non-overlapping occurrence of old_string instead of requiring a unique match (default false)",
      },
    },
    required: ["path", "old_string", "new_string"],
  },
  async run(args, { cwd, signal, protectedPaths, allowedWritePaths, privacy }) {
    const rawPath = str(args, "path");
    const oldS = str(args, "old_string");
    const newS = str(args, "new_string");
    if (args.replace_all !== undefined && args.replace_all !== null && typeof args.replace_all !== "boolean") {
      throw new Error(`argument "replace_all" must be a boolean`);
    }
    const replaceAll = args.replace_all === true;
    // JSON allows a lone surrogate ("\udE00"): it would match half of a real emoji's pair and be saved as U+FFFD.
    if (!oldS.isWellFormed()) throw new Error(`argument "old_string" is not valid UTF-16 text`);
    if (!newS.isWellFormed()) throw new Error(`argument "new_string" is not valid UTF-16 text`);
    if (oldS === "") throw new Error(`argument "old_string" must not be empty`);
    if (oldS === newS) throw new Error(`old_string and new_string are identical; nothing to change`);

    let path = rawPath;
    if (privacy) {
      const aliasInput = privacy.isAlias(rawPath);
      const classification = aliasInput ? "restricted" : privacy.classifyPath(rawPath, cwd);
      if (classification === "unknown") {
        throw new PrivacySafeError(
          "PRIVACY_CLASSIFICATION_UNKNOWN",
          "path classification is unknown; refusing to edit",
        );
      }
      if (classification === "restricted" || aliasInput) {
        privacy.freezePersistenceBeforeRestricted();
        const res = privacy.resolveLocalAlias(rawPath, { cwd, requireProcessingGrant: true });
        if (!res.ok) throw new PrivacySafeError(res.code, res.message);
        if (!privacy.grants().processing || !privacy.canPersist("workspace_write")) {
          throw new PrivacySafeError(
            "PRIVACY_PERSISTENCE_DENIED",
            "restricted workspace writes require local processing and persistence grants",
          );
        }
        path = res.realPath;
      } else if (privacy.isTainted() && !privacy.canPersist("workspace_write")) {
        throw new PrivacySafeError(
          "PRIVACY_PERSISTENCE_DENIED",
          "workspace writes are blocked while restricted persistence is not granted",
        );
      }
    }

    // Read and write the one real target that was judged (links already followed, config refused); not the lexical path,
    // which the OS would resolve through links again.
    const real = realTargetIn(cwd, path, protectedPaths, { allowedPaths: allowedWritePaths });
    await assertNotDeviceNode(real, path, { includeIpc: false });
    const isPrivate =
      !isInside(realTarget(cwd), real) ||
      (allowedWritePaths ?? []).some((a) => foldPath(exactRealPath(a)) === foldPath(real));
    const file = Bun.file(real);

    // exists() is false for a directory too: stat tells "missing" from "not a regular file" (and never opens a FIFO).
    const st = await file.stat().catch((e: any) => {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw new Error(`file not found: ${path}`);
      throw e; // EACCES and the rest keep the system message
    });
    if (!st.isFile()) throw new Error(`not a file: ${path}`);

    // Strict decode: .text() drops the BOM and turns a bad byte into U+FFFD, which the write would then save.
    const bytes = await file.bytes();
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Error(`not a UTF-8 text file: ${path}`);
    }

    // Every check has passed: only now may the file change. A second hit is searched from i + 1 so overlaps count ("aa" in "aaa").
    if (replaceAll) {
      const parts = text.split(oldS);
      if (parts.length === 1)
        throw new Error(
          `old_string not found in ${path} (read the file and match its exact text, line endings included)`,
        );
      signal.throwIfAborted();
      // join, not replaceAll: `$&` in new_string is literal text. replaceFile: temp file + rename.
      await replaceFile(real, parts.join(newS), isPrivate ? { private: true } : undefined);
      const count = parts.length - 1;
      return count === 1 ? `edited ${path}` : `edited ${path} (${count} replacements)`;
    }
    const i = text.indexOf(oldS);
    if (i < 0)
      throw new Error(
        `old_string not found in ${path} (read the file and match its exact text, line endings included)`,
      );
    if (text.indexOf(oldS, i + 1) >= 0)
      throw new Error(`old_string matches more than once in ${path}; include more surrounding text to make it unique`);
    signal.throwIfAborted(); // the stat/bytes calls above can outlive an abort; a pre-write check stops the write
    // slice, not replace: `$&` in new_string is text. replaceFile: temp file + rename, so a failed write leaves the file whole.
    await replaceFile(
      real,
      text.slice(0, i) + newS + text.slice(i + oldS.length),
      isPrivate ? { private: true } : undefined,
    );
    return `edited ${path}`;
  },
};
