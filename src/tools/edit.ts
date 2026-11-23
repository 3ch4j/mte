import { resolveIn, str, type Tool } from "./guard.ts";

export const edit: Tool = {
  name: "edit",
  description:
    "Replace exactly one occurrence of old_string with new_string in an existing file inside the working directory. " +
    "old_string must match the file's text exactly (whitespace and line endings included) and appear exactly once; " +
    "include surrounding lines to make it unique. An empty new_string deletes the match. To create a file, use write.",
  dangerous: true,
  alwaysable: false, // like write: a link can make two edits with the same path land in two different files
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working directory" },
      old_string: { type: "string", description: "Exact text to replace; must appear exactly once in the file" },
      new_string: { type: "string", description: "Replacement text; empty deletes old_string" },
    },
    required: ["path", "old_string", "new_string"],
  },
  async run(args, { cwd }) {
    // Argument checks come first, so a wrong call touches no file system. Order is part of the contract (§6.2).
    const path = str(args, "path");
    const oldS = str(args, "old_string");
    const newS = str(args, "new_string");
    if (oldS === "") throw new Error(`argument "old_string" must not be empty`);
    if (oldS === newS) throw new Error(`old_string and new_string are identical; nothing to change`);

    const abs = resolveIn(cwd, path); // refuses anything (or any link) outside the working directory

    // Bun.file().exists() is false for a directory too, and reading a FIFO would hang: stat tells the cases apart.
    let st;
    try {
      st = await Bun.file(abs).stat();
    } catch (e: any) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw new Error(`file not found: ${path}`);
      throw e; // EACCES and friends: the system message is the useful one
    }
    if (!st.isFile()) throw new Error(`not a file: ${path}`);

    // Bytes + a strict decoder keep every byte outside the match: .text() drops a BOM and turns bad bytes into U+FFFD,
    // which Bun.write would then write back as different bytes. ignoreBOM keeps it as U+FEFF, re-encoded on write.
    const bytes = await Bun.file(abs).bytes();
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw new Error(`not a UTF-8 text file: ${path}`);
    }

    const i = text.indexOf(oldS);
    if (i < 0) throw new Error(`old_string not found in ${path} (read the file and match its exact text, line endings included)`);
    // The second search starts at i + 1, not i + oldS.length: "aa" in "aaa" occurs at 0 and 1, so it is not unique.
    if (text.indexOf(oldS, i + 1) >= 0) throw new Error(`old_string matches more than once in ${path}; include more surrounding text to make it unique`);

    // Slice and join, never String.replace: $& $1 $$ in new_string are literal text.
    await Bun.write(abs, text.slice(0, i) + newS + text.slice(i + oldS.length));
    return `edited ${path}`;
  },
};
