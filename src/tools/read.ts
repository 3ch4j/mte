import { cutAt, int, MAX_RESULT, resolveIn, str, type Tool } from "./guard.ts";

const MAX_LINES = 2000;
const TRAILER = 120; // room for "\n[showing lines A-B of N. Use offset=B+1 to read more.]"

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
  async run(args, { cwd, protectedPaths, allowedReadDirs }) {
    const offset = int(args, "offset", 1);
    const limit = int(args, "limit", MAX_LINES);
    const path = str(args, "path");
    const real = resolveIn(cwd, path, protectedPaths, { allowedDirs: allowedReadDirs }); // refuses the mte config before reading it
    const bytes = await Bun.file(real).bytes();
    const probe = Math.min(bytes.length, 8192);
    for (let i = 0; i < probe; i++) {
      if (bytes[i] === 0) throw new Error(`binary file cannot be read as text: ${path} (${bytes.length} bytes)`);
    }
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
    const all = splitLines(text);
    if (offset === 1 && !all.length) return ""; // before the offset check: 1 > 0 would otherwise read as past the end
    if (offset > all.length) throw new Error(`offset ${offset} is past the end: the file has ${all.length} lines`);
    // The requested range is the whole rest of the file and it fits: return it exactly, with nothing appended.
    // Measured before joining, so a huge rest is never copied just to find out it is too big.
    if (limit >= all.length - offset + 1) {
      let whole = 0;
      for (let i = offset - 1; i < all.length && whole <= MAX_RESULT; i++) whole += all[i]!.length;
      if (whole <= MAX_RESULT) return offset === 1 ? text : all.slice(offset - 1).join("");
    }
    const shown: string[] = [];
    let size = 0;
    for (let i = offset - 1; i < all.length && shown.length < limit; i++) {
      const line = all[i]!;
      if (size + line.length > MAX_RESULT - TRAILER) {
        if (shown.length) break; // the body is full
        // A first line longer than the body budget: keep its start with a note, never an error.
        const pre = `\n… [line ${i + 1} truncated at `;
        const post = ` of ${line.length} chars]${i + 1 < all.length ? ` Use offset=${i + 2} to read on.` : ""}`;
        const trailer = i + 1 < all.length ? `\n[showing lines ${offset}-${i + 1} of ${all.length}. Use offset=${i + 2} to read more.]` : "";
        const room = MAX_RESULT - Math.max(pre.length + post.length + String(MAX_RESULT).length, trailer.length);
        const cut = cutAt(line, room);
        if (cut < line.length) return line.slice(0, cut) + pre + cut + post;
        // It fits once only its note (not the trailer) shares the cap: fall through and keep it whole.
      }
      shown.push(line);
      size += line.length;
    }
    const end = offset - 1 + shown.length;
    const body = shown.join("");
    return end < all.length ? body + `\n[showing lines ${offset}-${end} of ${all.length}. Use offset=${end + 1} to read more.]` : body;
  },
};
