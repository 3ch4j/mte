// PR 10 coordinator suite (pure layer), written black-box from docs/architecture.md §7c only. It graded the implementation
// from outside the repo while PR 10 was built (the implementers never saw it) and lands here with the PR's evidence.
// Implementers: don't edit or delete these on your own; raise disagreements with the coordinator.
import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
const ROOT = process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`;
const term = await import(`${ROOT}/src/term.ts`);
const ui = await import(`${ROOT}/src/ui.ts`);

const plain = (s: string) => Bun.stripANSI(s);
const W = (s: string) => Bun.stringWidth(plain(s));
const SPIN = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const ed = (text: string, cursor = text.length) => ({ text, cursor, history: [] as string[] });
const base = { cols: 80, rows: 24, busy: false, frame: 0, model: "fake-model", cwd: "/work/proj" };
const bar = (text: string, o: Partial<typeof base & { ask: string; home: string; activity: string; effort: string; branch: string; approval: unknown }> = {}, cursor?: number) =>
  (term as any).renderBar(ed(text, cursor ?? text.length), { ...base, ...o }) as { lines: string[]; cursor: { row: number; col: number } };
const P = (r: { lines: string[] }) => r.lines.map(plain);
const isTop = (s: string) => /^─+/.test(plain(s));
const isBottom = (s: string) => /^─+$/.test(plain(s));
const call = (name: string, args: object | string) => ({ id: "c1", type: "function" as const, function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) } });

// The bar through its own Term API: a fake TTY stdin and a captured stdout, so the 50 ms resize window and an SGR-wrapped
// error line can be driven to the byte (a PTY cannot time either). Same rig as the term suite's inProcessTerm.
async function withTerm(body: (t: any, out: () => string, resize: (cols: number, rows: number) => void) => Promise<void>) {
  let written = "";
  const fake = Object.assign(new EventEmitter(), { isTTY: true, setRawMode() { return fake; }, resume() { return fake; }, pause() { return fake; } });
  const stdinDesc = Object.getOwnPropertyDescriptor(process, "stdin")!;
  const write = process.stdout.write;
  const colsDesc = Object.getOwnPropertyDescriptor(process.stdout, "columns");
  const rowsDesc = Object.getOwnPropertyDescriptor(process.stdout, "rows");
  Object.defineProperty(process, "stdin", { value: fake, configurable: true });
  Object.defineProperties(process.stdout, {
    columns: { value: 80, configurable: true, writable: true },
    rows: { value: 24, configurable: true, writable: true },
  });
  (process.stdout as any).write = (s: string) => { written += String(s); return true; };
  const exitListeners = process.listeners("exit");
  let t: any;
  try {
    t = term.createTerm({ model: "m", cwd: "/work/proj", onCtrlC() {}, onExit() {} });
    await body(t, () => written, (cols, rows) => {
      (process.stdout as any).columns = cols;
      (process.stdout as any).rows = rows;
      process.stdout.emit("resize");
    });
  } finally {
    t?.close();
    (process.stdout as any).write = write;
    Object.defineProperty(process, "stdin", stdinDesc);
    if (colsDesc) Object.defineProperty(process.stdout, "columns", colsDesc); else delete (process.stdout as any).columns;
    if (rowsDesc) Object.defineProperty(process.stdout, "rows", rowsDesc); else delete (process.stdout as any).rows;
    // createTerm registers its restore on process exit: drop it, or every in-process test leaks one for the rest of the run
    for (const l of process.listeners("exit")) if (!exitListeners.includes(l)) process.off("exit", l);
  }
}

// the input rows of a borderless fx bar (all rows before the optional blank gap and status row)
const inputs = (r: { lines: string[] }) => {
  const L = P(r);
  const start = /^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(L[0] ?? "") ? 1 : 0;
  const end = L.length >= 3 && L.at(-2) === "" ? L.length - 2 : L.length - 1;
  return L.slice(start, end);
};

describe("L1 contract basics", () => {
  test("idle 80x24: borderless > prompt, blank gap, status row; no ─ rules or state word", () => {
    const L = P(bar("hi"));
    expect(L.length).toBe(3);
    expect(L[0]).toBe("> hi");
    expect(L[1]).toBe("");
    expect(L.join("\n")).not.toMatch(/rảnh|idle|running/);
  });

  test("busy: a transient spinner activity row above the > prompt, and the frame changes", () => {
    for (const frame of [0, 3, 9, 13]) {
      const r = bar("hi", { busy: true, frame, activity: "Thinking" });
      expect(plain(r.lines[0]!)).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/);
      expect(plain(r.lines[1]!)).toBe("> hi");
    }
    const saved = process.env.NO_COLOR;
    delete process.env.NO_COLOR; // the wave is a palette effect; this shell may run with NO_COLOR=1
    try {
      expect(bar("hi", { busy: true, frame: 0, activity: "Thinking" }).lines[0]).not.toBe(bar("hi", { busy: true, frame: 1, activity: "Thinking" }).lines[0]);
    } finally {
      if (saved !== undefined) process.env.NO_COLOR = saved;
    }
  });

  test("busy toggling never changes the number of bar rows", () => {
    for (const rows of [4, 5, 6, 7, 8, 10, 24, 50]) for (const text of ["", "x".repeat(300)])
      expect(bar(text, { rows, busy: true }).lines.length).toBe(bar(text, { rows }).lines.length);
  });

  test("status row: left-aligned model · cwd, never wider than cols", () => {
    const s = plain(bar("").lines.at(-1)!);
    expect(s.startsWith("fake-model · /work/proj")).toBe(true);
    expect(W(s)).toBeLessThanOrEqual(80);
  });

  test("home becomes ~", () => {
    expect(plain(bar("", { cwd: "/home/a/proj", home: "/home/a" }).lines.at(-1)!)).toBe("fake-model · ~/proj");
    expect(plain(bar("", { cwd: "/home/a", home: "/home/a" }).lines.at(-1)!)).toBe("fake-model · ~");
  });

  test("size ladder: maxIn = clamp(floor(rows/4), 1, 5); blank gap iff rows >= 5", () => {
    const long = Array.from({ length: 12 }, (_, i) => `line${i}`).join("\n");
    const want: [number, number, boolean][] = [[4, 1, false], [5, 1, true], [6, 1, true], [7, 1, true], [8, 2, true], [10, 2, true], [12, 3, true], [16, 4, true], [20, 5, true], [24, 5, true], [60, 5, true]];
    for (const [rows, n, gap] of want) {
      const r = bar(long, { rows });
      expect(inputs(r).length).toBe(n);
      expect(r.lines.length).toBe(n + (gap ? 2 : 1));
    }
  });

  test("formatToolHead: one head line per tool", () => {
    const h = (ui as any).formatToolHead;
    expect(typeof h).toBe("function");
    expect(h(call("shell", { command: "git status" }), process.cwd())).toBe("$ git status");
    expect(h(call("read", { path: "src/a.ts" }), process.cwd())).toBe("read src/a.ts");
    expect(h(call("search", { pattern: "function chat" }), process.cwd())).toBe("search function chat");
    expect(h(call("write", { path: "notes.txt", content: "x" }), process.cwd())).toBe("write notes.txt");
    expect(h(call("custom", { x: 1 }), process.cwd()).startsWith("custom ")).toBe(true);
  });

  test("formatAsk: the compact question, [a]lways only for a rememberable tool", () => {
    const a = (ui as any).formatAsk;
    expect(typeof a).toBe("function");
    expect(a(call("shell", { command: "git status" }), true, process.cwd())).toBe("Allow shell: git status?  [y]es [n]o [a]lways");
    expect(a(call("write", { path: "notes.txt", content: "x" }), false, process.cwd())).toBe("Allow write: notes.txt?  [y]es [n]o");
  });

  test("English markers in result and approval text", () => {
    const end = ui.formatToolEnd(Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n"), false);
    expect(end).toContain("… (+6 hidden lines)");
    const longCmd = Array.from({ length: 30 }, (_, i) => `echo ${i}`).join("\n");
    expect(ui.formatApproval(call("shell", { command: longCmd }), process.cwd())).toContain("hidden lines: command too long, deny if unsure)");
    const content = Array.from({ length: 8 }, (_, i) => `w${i}`).join("\n");
    expect(ui.formatApproval(call("write", { path: "n.txt", content }), process.cwd())).toContain("(+3 more lines)");
    expect(ui.formatApproval(call("write", { path: "/../../../../etc/x", content: "a" }), process.cwd()))
      .toContain("(outside the working directory or invalid: the tool will refuse)");
  });

  test("home '/' is shown as ~: a root home is not stripped to nothing", () => {
    const row = P(bar("", { cols: 60, cwd: "/", home: "/" })).at(-1)!;
    expect(row).toBe("fake-model · ~"); // §7c: cwd equal to home is ~
  });
});

describe("L2 format and framing", () => {
  const sizes = [10, 19, 20, 39, 40, 41, 80, 200];
  const texts = ["", "hello", "x".repeat(500), "việt nam ".repeat(30), "项目🚀".repeat(40), "a\nb\nc\nd\ne\nf\ng"];
  test("every row fits cols; rules exactly cols; status never wraps (CJK/emoji model and cwd)", () => {
    for (const cols of sizes) for (const rows of [4, 5, 6, 9, 24]) for (const text of texts) for (const busy of [false, true]) {
      const r = bar(text, { cols, rows, busy, model: "模型-🚀-flash", cwd: "/项目/目录/很长的路径名/" + "深".repeat(30) });
      for (const l of r.lines) expect(W(l)).toBeLessThanOrEqual(cols);
      if (isTop(r.lines[0]!)) { expect(W(r.lines[0]!)).toBe(cols); expect(isBottom(r.lines.at(-2)!)).toBe(true); expect(W(r.lines.at(-2)!)).toBe(cols); }
      expect(r.cursor.col).toBeLessThan(cols);
      expect(r.cursor.row).toBeLessThan(r.lines.length - 1);
    }
  });

  test("narrow status: cols < 40 drops cwd; cols < 20 drops the model too", () => {
    const s39 = plain(bar("", { cols: 39 }).lines.at(-1)!);
    expect(s39).not.toContain("/work");
    expect(s39.trim()).toBe("fake-model");
    expect(s39.endsWith("fake-model")).toBe(true);
    const s19 = plain(bar("", { cols: 19 }).lines.at(-1)!);
    expect(s19.trim()).toBe("");
    const s40 = plain(bar("", { cols: 40 }).lines.at(-1)!);
    expect(s40).toContain("/work/proj");
  });

  test("no rules + busy: the activity moves into the status row, with the model when it fits", () => {
    expect(plain(bar("", { rows: 5, busy: true, frame: 1, activity: "Thinking" }).lines.at(-1)!)).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking · fake-model$/);
    const s = plain(bar("", { rows: 4, cols: 15, busy: true, frame: 2, activity: "Thinking" }).lines.at(-1)!);
    expect(s.trim()).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/);
    // with rules, the activity row is above the top rule, never in the status row
    expect(plain(bar("", { busy: true, activity: "Thinking" }).lines.at(-1)!)).not.toContain("Thinking");
  });

  test("~ only on a path boundary; Windows separators too", () => {
    expect(plain(bar("", { cwd: "/home/ab/x", home: "/home/a" }).lines.at(-1)!).endsWith("/home/ab/x")).toBe(true);
    expect(plain(bar("", { cwd: "/home/a/x" }).lines.at(-1)!).endsWith("/home/a/x")).toBe(true); // no home given: no ~
    const w = plain(bar("", { cwd: "C:\\Users\\a\\proj", home: "C:\\Users\\a" }).lines.at(-1)!);
    expect(w).toContain("~\\proj");
    expect(w).not.toContain("Users");
  });

  test("a status longer than cols is cut on the right with … and never wraps", () => {
    const cwd = "/very/long/" + "segment/".repeat(15) + "target-dir";
    const s = plain(bar("", { cols: 50, cwd }).lines.at(-1)!);
    expect(s.startsWith("fake-model · /very/long/")).toBe(true);
    expect(s.endsWith("…")).toBe(true);
    expect(W(s)).toBe(50);
  });

  test("tab and newline in model/cwd become spaces; control characters are cleaned", () => {
    const s = plain(bar("", { model: "m\tx\ny", cwd: "/a\tb" }).lines.at(-1)!);
    expect(s).not.toMatch(/[\t\n]/);
    expect(s.startsWith("m x y · /a b")).toBe(true);
    const e = plain(bar("", { model: "evil\x1b[2Jm" }).lines.at(-1)!);
    expect(e).not.toContain("\x1b");
    expect(e).toContain("\\x1b");
  });

  test("the question is cut to cols - 4 so the answer fits on its row", () => {
    const ask = "Allow shell: " + "x".repeat(300) + "?  [y]es [n]o [a]lways";
    for (const cols of [10, 20, 40, 80]) {
      const r = bar("yes", { cols, ask });
      const row = inputs(r)[0]!;
      expect(row.startsWith("Allow")).toBe(true);
      expect(row.endsWith("yes")).toBe(true);
      expect(W(row)).toBeLessThanOrEqual(cols);
      expect(r.cursor.row).toBe(isTop(r.lines[0]!) ? 1 : 0);
    }
  });

  test("pending-wrap row only when the cursor is on it", () => {
    // cols 10: "› " + 8 letters fills row 0 exactly
    const t = "abcdefgh";
    expect(inputs(bar(t, { cols: 10 }, 0)).length).toBe(1);
    expect(inputs(bar(t, { cols: 10 }, 4)).length).toBe(1);
    const atEnd = bar(t, { cols: 10 });
    expect(inputs(atEnd).join("")).toContain("abcdefgh"); // the text stays visible
    // one input row available (rows 6): the full row is shown, not an empty pending row, unless the cursor is past it
    const short = bar(t, { cols: 10, rows: 6 }, 3);
    expect(inputs(short)[0]).toBe("> abcdefgh");
  });

  test("cursor before \\n at an exactly full row: different positions never share a cell", () => {
    const text = "abcd\nef"; // cols 6: "› abcd" is a full row
    const seen = new Set<string>();
    for (let c = 0; c <= text.length; c++) {
      const r = bar(text, { cols: 6 }, c);
      seen.add(`${r.cursor.row},${r.cursor.col}`);
    }
    expect(seen.size).toBe(text.length + 1);
  });
});

describe("L3 errors and recovery", () => {
  test("the question stays visible at every size with a short answer", () => {
    const ask = "Allow shell: rm -rf build?  [y]es [n]o [a]lways";
    for (const cols of [10, 11, 15, 30, 80]) for (const rows of [4, 5, 6, 7, 8, 24]) for (const ans of ["", "y", "ye", "yes"]) {
      const r = bar(ans, { cols, rows, ask });
      expect(inputs(r)[0]!.startsWith(ask.slice(0, Math.min(5, cols - 4)))).toBe(true);
    }
  });

  test("a huge question does not break the layout", () => {
    const r = bar("", { ask: "Q".repeat(100_000), cols: 30, rows: 5 });
    for (const l of r.lines) expect(W(l)).toBeLessThanOrEqual(30);
  });

  test("formatAsk cuts a long argument to 40 columns with …, collapses whitespace, cleans controls", () => {
    const a = (ui as any).formatAsk;
    const q: string = a(call("shell", { command: "echo   " + "z".repeat(200) + "\n\tnext" }), true, process.cwd());
    const arg = q.slice("Allow shell: ".length, q.indexOf("?  [y]es"));
    expect(Bun.stringWidth(arg)).toBeLessThanOrEqual(40);
    expect(arg.endsWith("…")).toBe(true);
    expect(arg.startsWith("echo z")).toBe(true);
    const evil: string = a(call("shell", { command: "ls\x1b[2K\rrm -rf ~" }), true, process.cwd());
    expect(evil).not.toContain("\x1b");
    expect(evil).not.toContain("\r");
  });

  test("formatAsk on broken JSON args does not throw", () => {
    const a = (ui as any).formatAsk;
    expect(() => a(call("shell", "{not json"), true, process.cwd())).not.toThrow();
    expect(a(call("shell", "{not json"), true, process.cwd()).startsWith("Allow shell")).toBe(true);
  });

  test("formatAsk for write shows the real target (a link is followed; POSIX: symlinks need no privilege)", () => {
    const { mkdtempSync, mkdirSync, symlinkSync, realpathSync } = require("node:fs");
    const { join } = require("node:path");
    const d = realpathSync(mkdtempSync(join(require("node:os").tmpdir(), "ask-")));
    mkdirSync(join(d, ".git", "hooks"), { recursive: true });
    symlinkSync(join(d, ".git", "hooks"), join(d, "innocent"), process.platform === "win32" ? "junction" : "dir");
    const q: string = (ui as any).formatAsk(call("write", { path: "innocent/pre-commit", content: "x" }), false, d);
    expect(q).toContain(join(".git", "hooks", "pre-commit"));
    expect(q.endsWith("[y]es [n]o")).toBe(true);
  });

  test("formatToolHead: errors in the arguments never throw, huge args cost no more than short ones", () => {
    const h = (ui as any).formatToolHead;
    expect(() => h(call("shell", "{bad"), process.cwd())).not.toThrow();
    const t0 = performance.now();
    const line: string = h(call("shell", { command: "x ".repeat(2_000_000) }), process.cwd());
    expect(performance.now() - t0).toBeLessThan(200);
    expect(Bun.stringWidth(line)).toBeLessThanOrEqual(160);
    expect(line.includes("\n")).toBe(false);
  });

  test("a red error line after a tool block keeps exactly one blank row: the SGR is not a second newline", async () => {
    await withTerm(async (t, out) => {
      t.block("  $ echo hi");
      t.writeLine("\x1b[31m\nError: HTTP 500: boom\x1b[39m"); // what index.ts prints for a failed turn
      const s = out();
      const at = s.indexOf("\x1b[31m");
      expect(at).toBeGreaterThan(-1);
      // After erasing the inline bar, the error starts with a single \n (not \n\n): no doubled blank row.
      const before = s.slice(Math.max(0, at - 64), at);
      expect(before.endsWith("\x1b[J")).toBe(true);
      expect(s.slice(at, at + 25)).toBe("\x1b[31m\r\nError: HTTP 500: b");
    });
  });
});

describe("L4 real-world edges", () => {
  test("1 MB draft still renders inside the old budget", () => {
    const big = "lorem ipsum dolor sit amet ".repeat(40_000);
    const t0 = performance.now();
    const r = bar(big, { busy: true });
    expect(performance.now() - t0).toBeLessThan(250);
    expect(r.lines.length).toBe(7); // 5 input rows + blank gap + status
  });

  test("a tiny 10x4 screen: one input row and a status row, nothing wider than 10", () => {
    const r = bar("hello world", { cols: 10, rows: 4, busy: true, activity: "Thinking" });
    expect(r.lines.length).toBe(2);
    for (const l of r.lines) expect(W(l)).toBeLessThanOrEqual(10);
    expect(plain(r.lines[1]!)).toMatch(/[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking/);
  });

  test("IDE panel 60x10: two input rows max, scroll area keeps at least half the screen", () => {
    const r = bar("a\nb\nc\nd", { cols: 60, rows: 10 });
    expect(r.lines.length).toBe(4); // 2 input rows + blank gap + status
    expect(10 - r.lines.length).toBeGreaterThanOrEqual(5);
  });

  test("busy at 6+ rows but under 12 cols: activity is clipped above the > input row", () => {
    for (const cols of [6, 10, 11]) {
      const r = bar("", { cols, rows: 8, busy: true, frame: 2, activity: "Thinking" });
      expect(plain(r.lines[1]!)).toBe("> ");
      expect(plain(r.lines[0]!)).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /);
      expect(W(r.lines[0]!)).toBeLessThanOrEqual(cols);
    }
  });

  test("a status wider than its room is cut on the right with …", () => {
    const s = plain(bar("", { cols: 30, model: "org/" + "x".repeat(60) + "-tail:v2" }).lines.at(-1)!);
    expect(s.startsWith("org/")).toBe(true);
    expect(s.endsWith("…")).toBe(true);
    expect(W(s)).toBeLessThanOrEqual(30);
  });

  test("a model name wider than the screen is clipped, never wraps", () => {
    const s = plain(bar("", { cols: 30, model: "m".repeat(100) }).lines.at(-1)!);
    expect(W(s)).toBeLessThanOrEqual(30);
  });

  test("repeated renders are stable (same input, same output)", () => {
    const a = bar("some text", { busy: true, frame: 4 }), b = bar("some text", { busy: true, frame: 4 });
    expect(b.lines).toEqual(a.lines);
    expect(b.cursor).toEqual(a.cursor);
  });

  test("output written inside the 50 ms resize window is written after the redraw, so the wipe cannot erase it", async () => {
    await withTerm(async (t, out, resize) => {
      resize(80, 12); // the drag: the bar has already moved, its one redraw is 50 ms away
      t.write("DELTA"); // a model delta arriving inside the window
      await Bun.sleep(120); // the real 50 ms debounce has to fire; fake timers would not drive the bar's screen work
      const s = out();
      expect(s).toContain("DELTA"); // never dropped
      expect(s.indexOf("DELTA")).toBeGreaterThan(s.indexOf("\x1b[J")); // and written after the wipe
    });
  });

  test("a tool block written inside the resize window keeps its blank row before the next output", async () => {
    await withTerm(async (t, out, resize) => {
      resize(80, 12);
      t.block("  $ echo hi"); // a tool line arriving inside the window
      t.write("AFTER"); // the next output: §7c gives every block exactly one blank row after it
      await Bun.sleep(120);
      const s = out();
      expect(s.indexOf("$ echo hi")).toBeGreaterThan(s.indexOf("\x1b[J")); // the block is after the wipe too
      expect(s).toContain("\x1b[J\r\nAFTER"); // one blank row before AFTER once the inline bar is erased
    });
  });
});
