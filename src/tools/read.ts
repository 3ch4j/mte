import { int, resolveIn, str, type Tool } from "./guard.ts";

const MAX_LINES = 2000;
const MAX_CHARS = 30_000;

// Split keeping each line's own "\n" (and "\r\n"): joining a prefix reproduces the stored text exactly.
const splitLines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];

export const read: Tool = {
  name: "read",
  description: "Read a text file inside the working directory. Returns it exactly when small, otherwise the requested line range cut at line boundaries with a trailer saying how to continue.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working directory" },
      offset: { type: "integer", minimum: 1, description: "First line to read (1-based, default 1)" },
      limit: { type: "integer", minimum: 1, description: "Maximum number of lines to read (default 2000)" },
    },
    required: ["path"],
  },
  async run(args, { cwd }) {
    const offset = int(args, "offset", 1);
    const limit = int(args, "limit", MAX_LINES);
    const all = splitLines(await Bun.file(resolveIn(cwd, str(args, "path"))).text());
    if (offset === 1 && !all.length) return "";
    if (offset > all.length) throw new Error(`offset ${offset} is past the end: the file has ${all.length} lines`);
    const shown: string[] = [];
    let size = 0;
    for (let i = offset - 1; i < all.length && shown.length < limit; i++) {
      const line = all[i]!;
      if (size + line.length > MAX_CHARS) {
        // A single line above the cap: return its start with a note, never an error.
        if (!shown.length) {
          const c = line.charCodeAt(MAX_CHARS - 1);
          const cut = c >= 0xd800 && c <= 0xdbff ? MAX_CHARS - 1 : MAX_CHARS; // not a lone surrogate half
          return line.slice(0, cut) + `\n… [line ${i + 1} truncated at ${cut} of ${line.length} chars]`;
        }
        break;
      }
      shown.push(line);
      size += line.length;
    }
    const end = offset - 1 + shown.length;
    const body = shown.join("");
    return end < all.length ? body + `\n[showing lines ${offset}-${end} of ${all.length}. Use offset=${end + 1} to read more.]` : body;
  },
};
