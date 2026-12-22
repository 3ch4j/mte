// Implementer-owned tests for PR 10 (docs/architecture.md §7c). The coordinator's suite is separate; this file only pins
// the strings this PR owns that are already final (the English table) so a later edit cannot silently drift from §7c.
import { describe, expect, test } from "bun:test";
import { blockRows, formatApproval, formatApprovalBlock, formatAsk, formatToolEnd, formatToolHead } from "../src/ui.ts";
import { initEditor, renderBar } from "../src/term.ts";

const call = (name: string, args: object) => ({ id: "c1", type: "function" as const, function: { name, arguments: JSON.stringify(args) } });
const cwd = process.cwd();

describe("L1 §7c English strings", () => {
  test("a tool result hides middle lines with the English marker", () => {
    const out = formatToolEnd("l1\nl2\nl3\nl4\nl5\nexit code: 1", false);
    expect(out).toContain("… (+2 hidden lines)");
    expect(out).not.toMatch(/dòng ẩn/);
  });

  test("a command too long to show uses the English marker with the deny hint", () => {
    const out = formatApproval(call("shell", { command: Array.from({ length: 21 }, (_, i) => `line ${i}`).join("\n") }), cwd);
    expect(out).toContain("… (+1 hidden lines: command too long, deny if unsure)");
  });

  test("a write preview counts the lines it does not show in English", () => {
    const out = formatApproval(call("write", { path: "out.txt", content: Array.from({ length: 7 }, (_, i) => `+${i}`).join("\n") }), cwd);
    expect(out).toContain("(+2 more lines)");
  });

  test("a write outside the working directory carries the English refusal note", () => {
    const out = formatApproval(call("write", { path: "../outside.txt", content: "x" }), cwd);
    expect(out).toContain("(outside the working directory or invalid: the tool will refuse)");
    expect(out).not.toMatch(/thư mục làm việc/);
  });
});

const plain = (s: string) => Bun.stripANSI(s);
const bar = (o: Partial<Parameters<typeof renderBar>[1]> = {}) =>
  renderBar(initEditor(), { cols: 80, rows: 24, busy: false, frame: 0, model: "deepseek-flash", cwd: "/home/a/proj", home: "/home/a", ...o });

describe("L1 §7c bar", () => {
  test("idle: borderless > prompt, blank gap, left-aligned status (model · cwd), no state word", () => {
    const { lines } = bar();
    expect(lines.length).toBe(3);
    expect(plain(lines[0]!)).toBe("> ");
    expect(plain(lines[1]!)).toBe("");
    const st = plain(lines[2]!);
    expect(st.startsWith("deepseek-flash · ~/proj")).toBe(true);
    expect(Bun.stringWidth(st)).toBeLessThanOrEqual(80);
    expect(st).not.toMatch(/idle|rảnh|running/);
  });

  test("busy with an activity: one spinner row above the > input row; the bar gains exactly one row", () => {
    const idle = bar({ busy: false });
    const busy = bar({ busy: true, activity: "Thinking", frame: 3 });
    expect(busy.lines.length).toBe(idle.lines.length + 1);
    expect(plain(busy.lines[0]!)).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/);
    expect(plain(busy.lines[1]!)).toBe("> ");
    expect(plain(busy.lines[2]!)).toBe("");
    expect(plain(busy.lines[3]!)).not.toContain("running");
  });

  test("busy without an activity word: no extra row and no running text", () => {
    const { lines } = bar({ busy: true, frame: 3 });
    expect(lines.length).toBe(3);
    expect(plain(lines[0]!)).toBe("> ");
    expect(plain(lines.at(-1)!)).not.toMatch(/running|⠋/);
  });

  test("effort and branch join the status row; a narrow screen drops cwd, effort, then model", () => {
    const wide = plain(bar({ effort: "high", branch: "feat/x" }).lines.at(-1)!);
    expect(wide).toContain("deepseek-flash · high · ~/proj (feat/x)");
    expect(plain(bar({ cols: 39, effort: "high" }).lines.at(-1)!)).toBe("deepseek-flash · high");
    expect(plain(bar({ cols: 30 }).lines.at(-1)!)).toBe("deepseek-flash");
    expect(plain(bar({ cols: 19 }).lines.at(-1)!)).toBe("");
  });

  test("a model wider than its room is cut on the right; the row never passes cols", () => {
    const model = "provider/" + "m".repeat(60);
    const { lines } = bar({ cols: 40, model });
    const status = plain(lines.at(-1)!);
    expect(Bun.stringWidth(status)).toBeLessThanOrEqual(40);
    expect(status.startsWith("provider/")).toBe(true);
    expect(status.endsWith("…")).toBe(true);
  });

  test("rows 4-5: activity moves to the status row; at 4 rows the blank gap drops", () => {
    const r5 = bar({ rows: 5, busy: true, frame: 0, activity: "Thinking", cwd: "/home/a/proj" });
    expect(r5.lines.length).toBe(3);
    expect(plain(r5.lines.at(-1)!)).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking · deepseek-flash$/);
    expect(plain(bar({ rows: 5, busy: true, cols: 19, activity: "Thinking" }).lines.at(-1)!)).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/);
    const r4 = bar({ rows: 4, busy: true, frame: 0, activity: "Thinking", cwd: "/home/a/proj" });
    expect(r4.lines.length).toBe(2);
    expect(plain(r4.lines.at(-1)!)).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking · deepseek-flash$/);
  });

  test("home is shortened only at a path boundary", () => {
    expect(plain(bar({ cwd: "/home/a" }).lines.at(-1)!).endsWith(" · ~")).toBe(true);
    expect(plain(bar({ cwd: "/home/ab/x" }).lines.at(-1)!).endsWith("/home/ab/x")).toBe(true);
  });
});

describe("L1 §7c approval question", () => {
  test("the compact question names the tool and its main arg, with [a]lways only when offered", () => {
    expect(formatAsk(call("shell", { command: "bun test" }), true, cwd)).toBe("Allow shell: bun test?  [y]es [n]o [a]lways");
    expect(formatAsk(call("write", { path: "out.txt", content: "x" }), false, cwd)).toBe("Allow write: out.txt?  [y]es [n]o");
    expect(formatAsk(call("write", { path: "one.txt" }), false, cwd)).toBe("Allow write: one.txt?  [y]es [n]o");
  });

  test("a huge arg is cut to 40 columns with …; the question stays one line and cleaned", () => {
    const q = formatAsk(call("shell", { command: "x".repeat(200) }), true, cwd);
    expect(q.startsWith("Allow shell: ")).toBe(true);
    expect(q).toContain("…?  [y]es [n]o [a]lways");
    expect(q).not.toContain("\x1b");
    const wide = formatAsk(call("shell", { command: "日".repeat(50) }), true, cwd);
    const arg = wide.slice("Allow shell: ".length, wide.indexOf("?  [y]es"));
    expect(Bun.stringWidth(arg)).toBeLessThanOrEqual(40);
    expect(arg.endsWith("…")).toBe(true);
  });

  test("the bar clips the question to cols - 4, leaving room for the answer on its row", () => {
    const { lines, cursor } = renderBar(initEditor(), { cols: 20, rows: 10, busy: false, frame: 0, model: "m", cwd: "/x", ask: "Allow write: one.txt?  [y]es [n]o" });
    expect(Bun.stringWidth(plain(lines[0]!))).toBe(16);
    expect(cursor.col).toBe(16);
  });
});

describe("L1 §7c approval block", () => {
  test("shell: one '$ ' head over the whole command, no repeated short copy", () => {
    expect(formatApprovalBlock(call("shell", { command: "echo x" }), cwd)).toBe("$ echo x");
    const long = formatApprovalBlock(call("shell", { command: "x".repeat(5_000) }), cwd);
    expect(long.startsWith("$ ")).toBe(true);
    expect(long).toContain("hidden lines: command too long, deny if unsure");
    expect((long.match(/\$ /g) ?? []).length).toBe(1);
  });

  test("write: 'write <real target>' wrapped, then the + lines and the count", () => {
    const b = formatApprovalBlock(call("write", { path: "out.txt", content: "a\nb\nc\nd\ne\nf\ng" }), cwd);
    expect(b.startsWith("write out.txt")).toBe(true);
    expect(b).toContain("  + a");
    expect(b).toContain("(+2 more lines)");
  });

  test("other tools: the head alone, arg cut at 500", () => {
    expect(formatApprovalBlock(call("other", { x: 1 }), cwd)).toBe('other {"x":1}');
    const b = formatApprovalBlock(call("other", { x: "y".repeat(1_000) }), cwd);
    expect(b.length).toBeLessThanOrEqual(500 + "other ".length);
  });

  test("write: exactly 5 + lines, and the count is the lines it does not show", () => {
    const b = formatApprovalBlock(call("write", { path: "out.txt", content: "a\nb\nc\nd\ne\nf\ng" }), cwd);
    expect(b.split("\n").filter((l) => l.startsWith("  + ")).length).toBe(5); // §7c: 5 dòng `+`
    expect(b).toContain("(+2 more lines)"); // 7 content lines, 5 shown
  });

  test("the write target is cleaned: a path cannot inject control sequences", () => {
    const inside = formatApprovalBlock(call("write", { path: "a\x1b[2Jb.txt", content: "x" }), cwd);
    expect(inside).not.toContain("\x1b");
    expect(inside).toContain("\\x1b[2J");
    const outside = formatApprovalBlock(call("write", { path: "../\x1b[31mx", content: "x" }), cwd);
    expect(outside).not.toContain("\x1b"); // the outside-cwd note prints the raw path too
  });
});

describe("L1 §7c block text", () => {
  test("the head names each tool the §7c way, on one line, cleaned", () => {
    expect(formatToolHead(call("shell", { command: "bun test" }), cwd)).toBe("$ bun test");
    expect(formatToolHead(call("read", { path: "src/a.ts" }), cwd)).toBe("read src/a.ts");
    expect(formatToolHead(call("write", { path: "out.txt", content: "x" }), cwd)).toBe("write out.txt");
    expect(formatToolHead(call("search", { pattern: "function chat" }), cwd)).toBe("search function chat");
    expect(formatToolHead(call("web", { query: "bun docs" }), cwd)).toBe('web search "bun docs"');
    expect(formatToolHead(call("other", { x: 1 }), cwd)).toBe('other {"x":1}');
    expect(formatToolHead(call("shell", { command: "echo a\necho b" }), cwd)).toBe("$ echo a echo b");
    expect(formatToolHead(call("shell", { command: "x\x1b[2K" }), cwd)).not.toContain("\x1b");
  });

  test("blockRows wraps by display width and a trailing newline starts no row", () => {
    expect(blockRows("a".repeat(10), 4)).toEqual(["aaaa", "aaaa", "aa"]);
    expect(blockRows("a\nb\n", 10)).toEqual(["a", "b"]);
    expect(blockRows("", 10)).toEqual([""]);
    expect(blockRows("日本", 2)).toEqual(["日", "本"]); // each 2-column glyph fills one row
  });

  test("a tool result row carries no block indent; the block writer adds the 2 columns", () => {
    expect(formatToolEnd("ok", false).startsWith("└ ok")).toBe(true);
    expect(formatToolEnd("bad", true).startsWith("✗ bad")).toBe(true);
  });
});

describe("L2 §7c block rows", () => {
  test("a tab never pushes a block row past the width or out of its indent", () => {
    const rows = blockRows("aaaaaaaaaaaa\tbc", 18);
    expect(rows.length).toBe(1); // a raw tab would measure 0 columns and jump past the row on screen
    expect(Bun.stringWidth(rows[0]!)).toBeLessThanOrEqual(18);
    expect(rows[0]).not.toContain("\t");
    const long = blockRows(`${"x".repeat(40)}\t${"y".repeat(40)}`, 18);
    expect(long.length).toBeGreaterThan(1);
    for (const r of long) {
      expect(Bun.stringWidth(r)).toBeLessThanOrEqual(18);
      expect(r).not.toContain("\t");
    }
  });
});

describe("L2 §7c input rows", () => {
  test("the empty wrap row after a full row is not shown when the cursor is elsewhere", () => {
    // cols 4, draft `abcd`: row 0 `> ab`, row 1 `  cd` (full), plus a pending row 2. Cursor 2 is on row 1, not on the pending row.
    const out = renderBar({ text: "abcd", cursor: 2, history: [] }, { cols: 4, rows: 10, busy: false, frame: 0, model: "m", cwd: "/x" });
    expect(plain(out.lines[0]!)).toBe("> ab");
    expect(plain(out.lines[1]!)).toBe("  cd");
    expect(out.lines.slice(0, -2).some((l) => plain(l).trim() === "")).toBe(false); // input rows only
  });

  test("the cursor at the end of a full row takes the pending row", () => {
    const out = renderBar({ text: "abcd", cursor: 4, history: [] }, { cols: 4, rows: 10, busy: false, frame: 0, model: "m", cwd: "/x" });
    expect(out.cursor).toEqual({ row: 1, col: 2 });
  });

  test("a cursor before a newline on a full row gets its own wrap row; no two positions share a cell", () => {
    const at4 = (cursor: number) => renderBar({ text: "abcd\nef", cursor, history: [] }, { cols: 4, rows: 10, busy: false, frame: 0, model: "m", cwd: "/x" }).cursor;
    expect(at4(4)).toEqual({ row: 0, col: 2 }); // the wrap row before the newline
    expect(at4(5)).toEqual({ row: 1, col: 2 }); // the next line, one row below
    const at6 = (cursor: number) => renderBar({ text: "abcd\nef", cursor, history: [] }, { cols: 6, rows: 20, busy: false, frame: 0, model: "m", cwd: "/x" }).cursor;
    expect(at6(3)).toEqual({ row: 0, col: 5 }); // before 'd'
    expect(at6(4)).toEqual({ row: 1, col: 2 }); // before the newline: its own row
    expect(at6(5)).toEqual({ row: 2, col: 2 }); // after it: one row lower
  });
});
