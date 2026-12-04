// feat/ui-fx unit suite: theme, streaming Markdown, the pure formatters and the bar contract. Written from
// docs/plan-ui-fx.md and docs/architecture.md §7c; black-box at the module boundary, no PTY here (that is the e2e file).
import { describe, expect, test } from "bun:test";
import { createMarkdownStream, renderMarkdownLine } from "../src/md.ts";
import * as theme from "../src/theme.ts";
import {
  clean, formatApprovalDetails, formatAsk, formatHeader, formatToolActivity, formatToolGroup, formatToolSummary,
  formatUserCard, type ToolRecord,
} from "../src/ui.ts";
import { initEditor, parseKeys, renderBar } from "../src/term.ts";

const call = (name: string, args: object | string) => ({
  id: "c1", type: "function" as const,
  function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
});
const rec = (name: string, args: object | string, result: string, error = false): ToolRecord => ({ call: call(name, args), result, error });
const plain = (s: string) => Bun.stripANSI(s);
const W = (s: string) => Bun.stringWidth(plain(s));
const withNoColor = (value: string | undefined, f: () => void) => {
  const saved = process.env.NO_COLOR;
  if (value === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = value;
  try { f(); } finally { if (saved === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = saved; }
};

describe("L1 theme and palette", () => {
  test("the fx-dark 256-colour palette is exact", () => {
    expect(theme.palette.divider).toBe("\x1b[38;5;240m");
    expect(theme.palette.dim).toBe("\x1b[38;5;245m");
    expect(theme.palette.status).toBe("\x1b[38;5;245m");
    expect(theme.palette.accent).toBe("\x1b[38;5;252m");
    expect(theme.palette.bright).toBe("\x1b[38;5;255m");
    expect(theme.palette.diffAdd).toBe("\x1b[38;5;71m");
    expect(theme.palette.diffDel).toBe("\x1b[38;5;167m");
    expect(theme.palette.error).toBe("\x1b[38;5;167m");
    expect(theme.palette.warn).toBe("\x1b[38;5;220m");
  });

  test("NO_COLOR=1 (or color=false) yields zero ANSI bytes from every wrapper", () => {
    withNoColor("1", () => {
      for (const f of [theme.divider, theme.dim, theme.status, theme.accent, theme.bright, theme.diffAdd, theme.diffDel, theme.error, theme.warn, theme.bold, theme.italic]) {
        expect(f("x")).toBe("x");
      }
      expect(theme.paint(theme.palette.accent, "x")).toBe("x");
      expect(theme.shimmer("Thinking", 3)).toBe("⏺ Thinking");
    });
    withNoColor(undefined, () => {
      expect(theme.accent("x", false)).toBe("x");
      expect(theme.shimmer("Thinking", 3, false)).toBe("⏺ Thinking");
      expect(theme.accent("x")).toBe("\x1b[38;5;252mx\x1b[0m");
    });
  });

  test("shimmer draws ⏺ + label, and the wave moves with the frame", () => {
    withNoColor(undefined, () => {
      const a = theme.shimmer("Thinking", 2);
      const b = theme.shimmer("Thinking", 3);
      expect(plain(a)).toBe("⏺ Thinking");
      expect(a).not.toBe(b);
      expect(a).toContain("\x1b[38;5;255m"); // the wave's centre is a bright cell
      expect(a.endsWith("\x1b[0m")).toBe(true);
    });
  });
});

describe("L1 header, user card and activity", () => {
  test("header: fx-style bold+italic mte with command hints, no hello guys", () => {
    expect(formatHeader("deepseek-flash", "/home/a/mte", { home: "/home/a", branch: "feat/ui-fx", color: false }))
      .toBe("mte · /model · /thinking · /exit");
    expect(formatHeader("m", "/a", { color: false })).not.toContain("hello guys");
    withNoColor(undefined, () => {
      const styled = formatHeader("m", "/a", { color: true });
      expect(plain(styled)).toBe("mte · /model · /thinking · /exit");
      expect(styled).toContain("\x1b[1m\x1b[3m\x1b[38;5;255mmte\x1b[0m");
    });
  });

  test("header is cut to width with … instead of wrapping", () => {
    const h = formatHeader("model", "/very/long/path/to/a/project", { home: "/very", color: false, width: 20 });
    expect(Bun.stringWidth(h)).toBe(20);
    expect(h.endsWith("…")).toBe(true);
  });

  test("user card: every row has the ┃ rail and wraps at width - 2", () => {
    const c = formatUserCard("hello world this is a prompt", 20, false);
    const rows = c.split("\n");
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(row.startsWith("┃ ")).toBe(true);
      expect(Bun.stringWidth(row)).toBeLessThanOrEqual(20);
    }
    expect(rows.join("").replaceAll("┃ ", "").replaceAll(" ", "")).toBe("helloworldthisisaprompt");
    expect(formatUserCard("a\nb", 10, false)).toBe("┃ a\n┃ b");
    expect(Bun.stringWidth(formatUserCard("日".repeat(10), 10, false).split("\n")[0]!)).toBeLessThanOrEqual(10);
  });

  test("activity labels use present participles and the real write/edit target", () => {
    expect(formatToolActivity(call("read", { path: "a.ts" }))).toBe("Reading a.ts");
    expect(formatToolActivity(call("shell", { command: "bun test" }))).toBe("Running bun test");
    expect(formatToolActivity(call("write", { path: "a.ts", content: "x" }))).toBe("Writing a.ts");
    expect(formatToolActivity(call("edit", { path: "a.ts", old_string: "a", new_string: "b" }))).toBe("Editing a.ts");
    expect(formatToolActivity(call("search", { pattern: "x" }))).toBe("Searching x");
    expect(formatToolActivity(call("web", { query: "bun docs" }))).toBe('Searching web "bun docs"');
    expect(formatToolActivity(call("web", { url: "http://x" }))).toBe("Fetching http://x");
    expect(formatToolActivity(call("read", { path: "a\x1b[2Jb" }))).not.toContain("\x1b");
  });
});

describe("L1 tool summaries and groups", () => {
  test("one summary line per tool", () => {
    expect(formatToolSummary(call("read", { path: "a.ts" }), "x", false)).toBe("Read a.ts");
    expect(formatToolSummary(call("search", { pattern: "beta" }), "x", false)).toBe("Searched beta");
    expect(formatToolSummary(call("shell", { command: "git status" }), "x", false)).toBe("Ran git status");
    expect(formatToolSummary(call("web", { query: "bun docs" }), "x", false)).toBe('Searched web "bun docs"');
    expect(formatToolSummary(call("web", { url: "http://x" }), "x", false)).toBe("Fetched http://x");
    expect(formatToolSummary(call("write", { path: "a.ts", content: "1\n2\n3" }), "x", false)).toBe("Wrote a.ts +3");
    expect(formatToolSummary(call("write", { path: "a.ts", content: "" }), "x", false)).toBe("Wrote a.ts +0");
  });

  test("edit reports the lines that really change (shared context is excluded)", () => {
    const a = { path: "a.ts", old_string: "ctx\nold\nctx2", new_string: "ctx\nnew\nctx2" };
    expect(formatToolSummary(call("edit", a), "x", false)).toBe("Edited a.ts +1/-1");
    expect(formatToolSummary(call("edit", { path: "a.ts", old_string: "a\nb", new_string: "a\nb\nc" }), "x", false)).toBe("Edited a.ts +1/-0");
  });

  test("single group: ● summary, shell head/tail preview, ✗ plus error detail", () => {
    expect(formatToolGroup([rec("read", { path: "a.ts" }, "ok")], process.cwd(), false)).toBe("● Read a.ts");
    const shell = formatToolGroup([rec("shell", { command: "echo hi" }, "one\ntwo\nthree")], process.cwd(), false);
    expect(shell.split("\n")[0]).toBe("● Ran echo hi");
    expect(shell).toContain("└ one … three");
    const bad = formatToolGroup([rec("shell", { command: "bun test" }, "Error: boom\nmore", true)], process.cwd(), false);
    expect(bad.split("\n")[0]).toBe("✗ Ran bun test");
    expect(bad).toContain("└ Error: boom … more");
    expect(formatToolGroup([], process.cwd(), false)).toBe("");
  });

  test("multi group: ● N tools with ├/└ rows and ✗ for a failed child", () => {
    const g = formatToolGroup([
      rec("read", { path: "a.ts" }, ""),
      rec("search", { pattern: "beta" }, ""),
      rec("shell", { command: "false" }, "Error: no", true),
    ], process.cwd(), false);
    expect(g).toBe("● 3 tools\n├ Read a.ts\n├ Searched beta\n└ ✗ Ran false");
  });

  test("no grey background bytes anywhere", () => {
    const g = formatToolGroup([rec("shell", { command: "x" }, "y")], process.cwd(), true);
    expect(g).not.toContain("48;5;236");
  });
});

describe("L1 approval details", () => {
  test("2-space rows; shell `$` + wrapped command; write + green; edit -/+", () => {
    expect(formatApprovalDetails(call("shell", { command: "echo hi" }), process.cwd(), false)).toBe("  $ echo hi");
    const twenty = Array.from({ length: 21 }, (_, i) => `line ${i}`).join("\n");
    const long = formatApprovalDetails(call("shell", { command: twenty }), process.cwd(), false);
    expect(long).toContain("… (+1 hidden lines: command too long, deny if unsure)");
    expect(long.split("\n").every((l) => l.startsWith("  "))).toBe(true);
    const w = formatApprovalDetails(call("write", { path: "out.txt", content: "a\nb" }), process.cwd(), false);
    expect(w.split("\n")[0]).toBe("  write out.txt");
    expect(w).toContain("  + a");
    const e = formatApprovalDetails(call("edit", { path: "a.txt", old_string: "a\nb", new_string: "a\nX" }), process.cwd(), false);
    expect(e.split("\n")[0]).toBe("  edit a.txt");
    expect(e).toContain("  (1 same line above)");
    expect(e).toContain("  - b");
    expect(e).toContain("  + X");
  });

  test("the diff signs carry the soft green/red palette, and no fill is used", () => {
    withNoColor(undefined, () => {
      const w = formatApprovalDetails(call("write", { path: "out.txt", content: "a" }), process.cwd(), true);
      expect(w).toContain(`${theme.palette.diffAdd}+ a`);
      const e = formatApprovalDetails(call("edit", { path: "a.txt", old_string: "b", new_string: "X" }), process.cwd(), true);
      expect(e).toContain(`${theme.palette.diffDel}- b`);
      for (const s of [w, e]) expect(s).not.toContain("48;5;236");
    });
  });
});

describe("L1 streaming Markdown", () => {
  const line = (s: string, o: object = { color: false }) => renderMarkdownLine(s, o);

  test("headings, lists, quotes, rules and inline markup", () => {
    expect(plain(line("## Title").text)).toBe("Title");
    expect(plain(line("- item").text)).toBe("• item");
    expect(plain(line("1. first").text)).toBe("1. first");
    expect(plain(line("> quote").text)).toBe("│ quote");
    expect(line("---", { color: false, cols: 10 }).text).toBe("─".repeat(10));
    expect(line("**bold** and *it* and `code`", { color: false }).text).toBe("bold and it and code");
    withNoColor(undefined, () => {
      expect(line("**b**", { color: true }).text).toContain(theme.palette.bold);
      expect(line("*i*", { color: true }).text).toContain(theme.palette.italic);
      expect(line("`c`", { color: true }).text).toContain(theme.palette.bright);
      expect(line("# h", { color: true }).text).toContain(theme.palette.bright);
    });
  });

  test("fenced code blocks keep their rows and hide the fence delimiters", () => {
    const s = createMarkdownStream({ color: false });
    expect(s.push("```ts\n")).toBe("");
    expect(s.push("const x = 1;\n")).toBe("const x = 1;\n");
    expect(s.push("```\n")).toBe("");
    expect(s.push("after\n")).toBe("after\n");
  });

  test("italic requires non-space on both sides, so prose and math asterisks stay literal", () => {
    expect(plain(line("result is 2 * 3 * 4 here").text)).toBe("result is 2 * 3 * 4 here");
    expect(plain(line("a *b* c").text)).toBe("a b c");
    expect(plain(line("a * b").text)).toBe("a * b");
    expect(plain(line("*unclosed").text)).toBe("*unclosed");
    expect(plain(line("trailing *").text)).toBe("trailing *");
    expect(plain(line("**bold**").text)).toBe("bold");
  });

  test("a fence closes only on the same character and at least the opening length", () => {
    const s = createMarkdownStream({ color: false });
    expect(s.push("```sh\n")).toBe("");
    expect(s.push("~~~\necho ok\n")).toBe("~~~\necho ok\n"); // another fence kind is content
    expect(s.push("``` js\n")).toBe("``` js\n"); // info text: not a closing fence
    expect(s.push("```\n")).toBe("");
    expect(s.push("after\n")).toBe("after\n");

    const t = createMarkdownStream({ color: false });
    expect(t.push("~~~~\n")).toBe("");
    expect(t.push("~~~\n")).toBe("~~~\n"); // shorter than the opener: still code
    expect(t.push("~~~~  \n")).toBe(""); // same character, long enough, trailing space only
    expect(t.push("after\n")).toBe("after\n");

    const u = createMarkdownStream({ color: false });
    expect(u.push("~~~\n")).toBe("");
    expect(u.push("```\n")).toBe("```\n"); // other character: still code
    expect(u.push("~~~\n")).toBe("");
    expect(u.push("after\n")).toBe("after\n");
  });

  test("clean() runs before any SGR: model text cannot inject a control sequence", () => {
    withNoColor(undefined, () => {
      const r = renderMarkdownLine("x\x1b[2J**y**\x1b[31m", { color: true });
      expect(r.text).not.toMatch(/\x1b\[2J|\x1b\[31m/);
      expect(r.text).toContain("\\x1b[2J");
      expect(r.text).toContain("\\x1b[31m");
    });
    const s = createMarkdownStream({ color: false });
    expect(s.push("a\x1b[2Jb\n")).toContain("\\x1b[2J");
  });
});

describe("L2 stream framing", () => {
  test("CRLF split across deltas stays one line break; a lone CR becomes ␍", () => {
    const s = createMarkdownStream({ color: false });
    expect(s.push("one\r")).toBe("");
    expect(s.push("\ntwo\r\n")).toBe("one\ntwo\n");
    expect(s.flush()).toBe("");
    const t = createMarkdownStream({ color: false });
    expect(t.push("bare\r")).toBe("");
    expect(t.flush()).toBe("bare␍\n");
  });

  test("a high surrogate split across deltas stays whole", () => {
    const s = createMarkdownStream({ color: false });
    const emoji = "👨‍👩‍👧";
    expect(s.push("a" + emoji.slice(0, 1))).toBe(""); // the line waits for its newline; the emoji waits whole
    expect(s.push(emoji.slice(1) + "b\n")).toBe(`a${emoji}b\n`);
  });

  test("flush emits the incomplete line and closes an unclosed fence without leaking a style", () => {
    withNoColor(undefined, () => {
      const s = createMarkdownStream({ color: true });
      s.push("```\n");
      const out = s.push("last") + s.flush();
      expect(out).toContain("last");
      expect(out.endsWith("\n")).toBe(true);
      // every styled line closes its own escape, so nothing can bleed into the next output
      const lastEsc = out.lastIndexOf("\x1b[");
      expect(out.slice(lastEsc)).toMatch(/^\x1b\[[0-9;]*m/);
      expect(out.endsWith("\x1b[0m\n")).toBe(true);
    });
    const t = createMarkdownStream({ color: false });
    t.push("no newline");
    expect(t.flush()).toBe("no newline\n");
    expect(t.flush()).toBe("");
  });

  test("split at every byte gives the same rendered output", () => {
    const src = "# t\r\n- a **b** `c`\r\n```\r\ncode\r\n";
    const whole = createMarkdownStream({ color: false });
    const want = whole.push(src) + whole.flush();
    for (let i = 0; i <= src.length; i++) {
      const s = createMarkdownStream({ color: false });
      const got = s.push(src.slice(0, i)) + s.push(src.slice(i)) + s.flush();
      expect({ i, got }).toEqual({ i, got: want });
    }
  });
});

describe("L2 bar layout", () => {
  const bar = (o: Partial<Parameters<typeof renderBar>[1]> = {}) =>
    renderBar(initEditor(), { cols: 80, rows: 24, busy: false, frame: 0, model: "m", cwd: "/w", color: false, ...o });

  test("lines.length <= rows - 2 at every size, including the activity row and the selector", () => {
    for (const rows of [4, 5, 6, 7, 8, 9, 10, 12, 24, 50]) {
      for (const extra of [{}, { busy: true, activity: "Thinking" }, { busy: true, activity: "Thinking", approval: { question: "Allow shell: x?", tool: "shell", alwaysable: true, selected: 0 } }]) {
        const r = bar({ rows, ...extra });
        expect({ rows, extra, n: r.lines.length <= rows - 2 }).toEqual({ rows, extra, n: true });
      }
    }
  });

  test("borderless fx bar: activity above ┃ input, blank gap, then status (no ─ rules or grey fill)", () => {
    const r = bar({ busy: true, activity: "Reading a.ts" });
    expect(plain(r.lines[0]!)).toBe("⏺ Reading a.ts");
    expect(plain(r.lines[1]!)).toBe("┃ ");
    expect(plain(r.lines[2]!)).toBe("");
    expect(r.lines.some((l) => /^─+$/.test(plain(l)))).toBe(false);
    expect(r.lines.join("")).not.toContain("48;5;236");
  });

  test("the cursor row counts the activity row: it sits on the ┃ input row", () => {
    const s = { ...initEditor(), text: "hi", cursor: 2 };
    const busy = renderBar(s, { cols: 80, rows: 24, busy: true, frame: 0, model: "m", cwd: "/w", color: false, activity: "Reading a.ts" });
    expect(plain(busy.lines[1]!).startsWith("┃ hi")).toBe(true);
    expect(busy.cursor).toEqual({ row: 1, col: 4 });
    expect(renderBar(s, { cols: 80, rows: 24, busy: false, frame: 0, model: "m", cwd: "/w", color: false }).cursor)
      .toEqual({ row: 0, col: 4 });
  });

  test("status: model [· effort] [· cwd (branch)]; effort is accented when color is on; narrow fallbacks", () => {
    expect(plain(bar({ effort: "high", branch: "main", cwd: "/w", home: "/w" }).lines.at(-1)!)).toBe("m · high · ~ (main)");
    expect(plain(bar({ cols: 39, effort: "high" }).lines.at(-1)!)).toBe("m · high");
    expect(plain(bar({ cols: 29 }).lines.at(-1)!)).toBe("m");
    expect(plain(bar({ cols: 19 }).lines.at(-1)!)).toBe("");
    withNoColor(undefined, () => {
      const colored = bar({ effort: "high", branch: "main", cwd: "/w", home: "/w", color: true }).lines.at(-1)!;
      expect(colored).toContain(`${theme.palette.accent}high${theme.palette.reset}`);
      expect(colored).toContain(`${theme.palette.dim}m${theme.palette.reset}`);
    });
  });

  test("[#2] newlines/tabs in the approval question, tool and ask prefix are flattened: every bar line stays one row", () => {
    const std = bar({ approval: { question: "Allow\nshell?\tx", tool: "a\tb", alwaysable: true, selected: 1 } });
    const rows = std.lines.map(plain);
    expect(rows.some((l) => /[\t\n]/.test(l))).toBe(false);
    expect(rows[0]).toBe("Allow shell? x");
    expect(rows).toContain("  3. Always (every a b call this session)");
    const tiny = bar({ rows: 9, approval: { question: "q\nx", tool: "a\tb", alwaysable: true, selected: 0 } });
    expect(tiny.lines.map(plain).some((l) => /[\t\n]/.test(l))).toBe(false);
    const asked = bar({ ask: "Q\nA\tB" });
    expect(plain(asked.lines[0]!)).toBe("Q A B");
    expect(asked.lines.map(plain).some((l) => /[\t\n]/.test(l))).toBe(false);
  });

  test("approval selector: title, choices, hint; Always only when alwaysable; compact under 10 rows", () => {
    const std = bar({ approval: { question: "Allow shell: x?", tool: "shell", alwaysable: true, selected: 1 } }).lines.map(plain);
    expect(std).toContain("Allow shell: x?");
    expect(std).toContain("  1. Yes");
    expect(std).toContain("▸ 2. No");
    expect(std).toContain("  3. Always (every shell call this session)");
    expect(std.join("\n")).toContain("Enter confirm");
    const noAlways = bar({ approval: { question: "Allow write: x?", tool: "write", alwaysable: false, selected: 0 } }).lines.map(plain);
    expect(noAlways).toContain("▸ 1. Yes");
    expect(noAlways).not.toContain("  3. Always (every write call this session)");
    const tiny = bar({ rows: 9, approval: { question: "Allow write: x?", tool: "write", alwaysable: false, selected: 0 } }).lines.map(plain);
    expect(tiny.some((l) => l.includes("1. Yes"))).toBe(true);
    expect(tiny.length).toBeLessThanOrEqual(7);
  });

  test("under 6 rows activity moves into the status row; at 4 rows the blank gap drops", () => {
    const r5 = bar({ rows: 5, busy: true, activity: "Thinking" });
    expect(r5.lines.length).toBe(3); // input + blank gap + status
    expect(plain(r5.lines[2]!)).toBe("⏺ Thinking · m");
    const r4 = bar({ rows: 4, busy: true, activity: "Thinking" });
    expect(r4.lines.length).toBe(2); // input + status
    expect(plain(r4.lines[1]!)).toBe("⏺ Thinking · m");
  });

  test("activity in the status row never passes cols, from 4 columns to 80", () => {
    const activity = "Reading a very long activity label that keeps going past the edge of any screen";
    for (const rows of [4, 5]) for (const cols of [4, 10, 19, 20, 25, 40, 80]) for (const color of [false, true]) {
      const status = bar({ rows, cols, busy: true, activity, color }).lines.at(-1)!;
      expect({ rows, cols, color, fits: W(status) <= cols }).toEqual({ rows, cols, color, fits: true });
      expect(plain(status).startsWith("⏺ ")).toBe(true);
    }
  });

  test("Ctrl+T parses cleanly and inline picker always fits rows - 2", () => {
    expect(parseKeys("\x14").events).toEqual([{ kind: "ctrlT" }]);
    const items = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"].map((v) => ({ value: v, label: v }));
    for (const rows of [4, 5, 6, 8, 12, 24]) {
      const r = bar({ rows, picker: { title: "Thinking effort (openai)", items, selected: 5 } });
      expect({ rows, fits: r.lines.length <= rows - 2 }).toEqual({ rows, fits: true });
      expect(r.lines.map(plain).some((l) => l === "▸ high")).toBe(true);
    }
  });

  test("picker title, labels and hint are flattened: no newline or tab can break the one-row-per-entry layout", () => {
    const items = [
      { value: "a", label: "one\nTWO\tthree" },
      { value: "b", label: "four" },
    ];
    const r = bar({ picker: { title: "A\nB\tC", items, selected: 0, hint: "up/down\nmove\tEnter" } });
    for (const line of r.lines) expect(line.includes("\n") || line.includes("\t")).toBe(false);
    const text = plain(r.lines.join("\n"));
    expect(text).toContain("A B C");
    expect(text).toContain("one TWO three");
    expect(text).toContain("up/down move Enter");
    expect(r.lines.length).toBeLessThanOrEqual(24 - 2);
  });
});

describe("L3 cleaning and errors", () => {
  test("every formatter neutralises control characters from tool arguments and output", () => {
    const evil = "x\x1b[2J\r\x07\u202e";
    const BAD = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/;
    // color: true legitimately emits SGR: the injected erase sequence must never survive, and stripping trusted SGR must
    // leave no control or bidi character behind. Deleting NO_COLOR exercises this path even in a NO_COLOR shell.
    withNoColor(undefined, () => {
      const outs = [
        formatToolActivity(call("shell", { command: evil })),
        formatToolSummary(call("shell", { command: evil }), evil, false),
        formatToolGroup([rec("shell", { command: evil }, evil)], process.cwd(), true),
        formatApprovalDetails(call("shell", { command: evil }), process.cwd(), true),
        formatHeader("m" + evil, "/a" + evil, { color: true }),
        formatUserCard(evil, 40, true),
      ];
      for (const s of outs) {
        expect(s).not.toContain("\x1b[2J");
        expect(plain(s)).not.toMatch(BAD);
      }
    });
    const plainOuts = [
      formatToolActivity(call("shell", { command: evil })),
      formatToolSummary(call("shell", { command: evil }), evil, false),
      formatToolGroup([rec("shell", { command: evil }, evil)], process.cwd(), false),
      formatApprovalDetails(call("shell", { command: evil }), process.cwd(), false),
      formatHeader("m" + evil, "/a" + evil, { color: false }),
      formatUserCard(evil, 40, false),
    ];
    for (const s of plainOuts) {
      expect(s).not.toContain("\x1b");
      expect(s).not.toMatch(BAD);
    }
  });

  test("broken tool arguments never throw and never leave raw JSON markers styled", () => {
    const bad = call("shell", "{not json");
    expect(() => formatToolActivity(bad)).not.toThrow();
    expect(() => formatToolSummary(bad, "x", false)).not.toThrow();
    expect(() => formatToolGroup([{ call: bad, result: "x", error: true }], process.cwd(), true)).not.toThrow();
    expect(() => formatApprovalDetails(bad, process.cwd(), true)).not.toThrow();
  });

  test("a huge argument is bounded", () => {
    const t0 = performance.now();
    const s = formatToolSummary(call("shell", { command: "x ".repeat(2_000_000) }), "x", false);
    expect(performance.now() - t0).toBeLessThan(200);
    expect(Bun.stringWidth(s)).toBeLessThanOrEqual(160);
    expect(s).not.toContain("\n");
  });

  test("the compact question keeps its 40-column arg and optional [a]lways", () => {
    expect(formatAsk(call("shell", { command: "y".repeat(100) }), true)).toContain("…?  [y]es [n]o [a]lways");
    expect(formatAsk(call("write", { path: "a.txt" }), false)).toBe("Allow write: a.txt?  [y]es [n]o");
  });
});

describe("L4 real-world edges", () => {
  test("a 1 MB user card stays inside the width budget", () => {
    const t0 = performance.now();
    const c = formatUserCard("lorem ipsum ".repeat(80_000), 120, false);
    expect(performance.now() - t0).toBeLessThan(500);
    for (const row of c.split("\n").slice(0, 20)) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(120);
  });

  test("markdown with CRLF, empty lines and fences renders every row cleanly", () => {
    const s = createMarkdownStream({ color: true, cols: 40 });
    const out = s.push("# T\r\n\r\n- **a**\r\n```\r\nx\x1b[2Jy\r\n```\r\n") + s.flush();
    expect(out).not.toContain("\x1b[2J");
    expect(plain(out)).toContain("T");
    expect(plain(out)).toContain("• a");
    expect(plain(out)).toContain("x\\x1b[2Jy");
    for (const l of out.split("\n")) if (l.includes("\x1b[")) expect(l.endsWith("\x1b[0m")).toBe(true);
  });

  test("every bar row fits cols for CJK and emoji at many sizes", () => {
    for (const cols of [10, 19, 20, 39, 40, 80, 200]) for (const rows of [4, 6, 9, 10, 24]) {
      const r = renderBar({ text: "项目🚀".repeat(40), cursor: 10, history: [] }, {
        cols, rows, busy: true, frame: 3, model: "模型-🚀", cwd: "/项目/目录", home: "/项目", color: true,
        activity: "Reading 项目.ts", approval: { question: "Allow 项目?", tool: "write", alwaysable: true, selected: 2 },
      });
      for (const line of r.lines) expect(W(line)).toBeLessThanOrEqual(cols);
      expect(r.lines.length).toBeLessThanOrEqual(rows - 2);
    }
  });

  test("clean() leaves ordinary scripts and emoji untouched", () => {
    expect(clean("việt 🚀 café 👨‍👩‍👧 فارسی می\u200cخواهم")).toBe("việt 🚀 café 👨‍👩‍👧 فارسی می\u200cخواهم");
  });
});
