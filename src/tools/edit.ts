import { resolveIn, str, type Tool } from "./guard.ts";

export const edit: Tool = {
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
    },
    required: ["path", "old_string", "new_string"],
  },
  async run(args, { cwd, signal }) {
    const path = str(args, "path");
    const oldS = str(args, "old_string");
    const newS = str(args, "new_string");
    // JSON allows a lone surrogate ("\udE00"). As old_string it would match half of a real emoji's pair, and the write would
    // save the other half as U+FFFD while still reporting "edited"; refuse both strings before any match is attempted.
    if (!oldS.isWellFormed()) throw new Error(`argument "old_string" is not valid UTF-16 text`);
    if (!newS.isWellFormed()) throw new Error(`argument "new_string" is not valid UTF-16 text`);
    // Argument errors come before any file-system work, so a bad call cannot even look at the file.
    if (oldS === "") throw new Error(`argument "old_string" must not be empty`);
    if (oldS === newS) throw new Error(`old_string and new_string are identical; nothing to change`);
    const abs = resolveIn(cwd, path); // throws when the path or where a link sends it leaves the working directory

    // exists() is false for a directory too: stat tells "missing" from "not a regular file" (and never opens a FIFO).
    let st;
    try {
      st = await Bun.file(abs).stat();
    } catch (e) {
      const code = e && typeof e === "object" && "code" in e ? e.code : undefined;
      if (code === "ENOENT" || code === "ENOTDIR") throw new Error(`file not found: ${path}`);
      throw e; // EACCES and the rest keep the system message
    }
    if (!st.isFile()) throw new Error(`not a file: ${path}`);

    // Bytes + a strict decoder: .text() drops the BOM and turns a bad byte into U+FFFD, which the write would then save.
    const bytes = await Bun.file(abs).bytes();
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Error(`not a UTF-8 text file: ${path}`);
    }

    // Every check has passed: only now may the file change. A second hit is searched from i + 1 so overlaps count ("aa" in "aaa").
    const i = text.indexOf(oldS);
    if (i < 0) throw new Error(`old_string not found in ${path} (read the file and match its exact text, line endings included)`);
    if (text.indexOf(oldS, i + 1) >= 0) throw new Error(`old_string matches more than once in ${path}; include more surrounding text to make it unique`);
    signal.throwIfAborted(); // the stat/bytes calls above can outlive an abort; a pre-write check stops the write
    await Bun.write(abs, text.slice(0, i) + newS + text.slice(i + oldS.length)); // slice, not replace: `$&` in new_string is text
    return `edited ${path}`;
  },
};
