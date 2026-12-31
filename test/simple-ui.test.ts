// feat/simple-ui unit suite: semantic palette, activity spinner, streaming Markdown, pure categorized formatters,
// and prompt bar contract. Written from docs/plan-simple-ui.md; no PTY here (see test/simple-ui-e2e.test.ts).
import { describe, expect, test } from "bun:test";
import { createMarkdownStream, renderMarkdownLine } from "../src/md.ts";
import { initEditor, parseKeys, renderBar } from "../src/term.ts";
import * as theme from "../src/theme.ts";
import {
  clean,
  formatApprovalDetails,
  formatAsk,
  formatAssistantHeader,
  formatHeader,
  formatShellBlock,
  formatToolActivity,
  formatToolGroup,
  formatToolSummary,
  formatUserCard,
  type ToolRecord,
} from "../src/ui.ts";

const call = (name: string, args: object | string) => ({
  id: "c1",
  type: "function" as const,
  function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
});
const rec = (name: string, args: object | string, result: string, error = false): ToolRecord => ({
  call: call(name, args),
  result,
  error,
});
const plain = (s: string) => Bun.stripANSI(s);
const W = (s: string) => Bun.stringWidth(plain(s));
const withNoColor = (value: string | undefined, f: () => void) => {
  const saved = process.env.NO_COLOR;
  if (value === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = value;
  try {
    f();
  } finally {
    if (saved === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = saved;
  }
};

describe("L1 theme and semantic palette", () => {
  test("semantic category colours are exact and distinct", () => {
    expect(theme.palette.user).toBe("\x1b[38;5;81m");
    expect(theme.palette.assistant).toBe("\x1b[38;5;114m");
    expect(theme.palette.shell).toBe("\x1b[38;5;214m");
    expect(theme.palette.tool).toBe("\x1b[38;5;110m");
    expect(theme.palette.divider).toBe("\x1b[38;5;240m");
    expect(theme.palette.dim).toBe("\x1b[38;5;245m");
    expect(theme.palette.status).toBe("\x1b[38;5;245m");
    expect(theme.palette.accent).toBe("\x1b[38;5;252m");
    expect(theme.palette.bright).toBe("\x1b[38;5;255m");
    expect(theme.palette.diffAdd).toBe("\x1b[38;5;71m");
    expect(theme.palette.diffDel).toBe("\x1b[38;5;203m");
    expect(theme.palette.error).toBe("\x1b[38;5;203m");
    expect(theme.palette.warn).toBe("\x1b[38;5;220m");
    expect(new Set([theme.palette.user, theme.palette.assistant, theme.palette.shell, theme.palette.tool]).size).toBe(
      4,
    );
  });

  test("NO_COLOR=1 (or color=false) yields zero ANSI bytes from every wrapper", () => {
    withNoColor("1", () => {
      for (const f of [
        theme.user,
        theme.assistant,
        theme.shell,
        theme.tool,
        theme.divider,
        theme.dim,
        theme.status,
        theme.accent,
        theme.bright,
        theme.diffAdd,
        theme.diffDel,
        theme.error,
        theme.warn,
        theme.bold,
        theme.italic,
      ]) {
        expect(f("x")).toBe("x");
      }
      expect(theme.badge(theme.palette.user, "YOU")).toBe("YOU");
      expect(theme.paint(theme.palette.accent, "x")).toBe("x");
      expect(theme.activityRow("Thinking", 3)).toBe("• Thinking");
      expect(theme.shimmer("Running ls", 2)).toBe("• Running ls");
    });
    withNoColor(undefined, () => {
      expect(theme.user("x", false)).toBe("x");
      expect(theme.badge(theme.palette.assistant, "LLM", false)).toBe("LLM");
      expect(theme.activityRow("Thinking", 3, false)).toBe("• Thinking");
      expect(theme.badge(theme.palette.user, "YOU", true)).toBe("\x1b[1m\x1b[38;5;81mYOU\x1b[0m");
    });
  });

  test("activityRow / shimmer spins with Braille frames and colours by category", () => {
    expect(theme.ACTIVITY_MARK).toBe("• ");
    withNoColor(undefined, () => {
      const a = theme.activityRow("Thinking", 0);
      const b = theme.activityRow("Thinking", 1);
      const sh = theme.shimmer("Running ls", 0);
      const tl = theme.activityRow("Reading a.ts", 0);
      expect(a).not.toBe(b);
      expect(a).toContain(theme.palette.assistant);
      expect(sh).toContain(theme.palette.shell);
      expect(tl).toContain(theme.palette.tool);
      expect(plain(a)).toBe("⠋ Thinking");
      expect(plain(b)).toBe("⠙ Thinking");
      expect(a.endsWith("\x1b[0m")).toBe(true);
      expect(theme.activityRow("Thinking", -1)).toBe(theme.activityRow("Thinking", 9));
    });
  });
});

describe("L1 header, user card, assistant header and activity", () => {
  test("header shows mte, model, cwd and branch cleanly", () => {
    expect(
      formatHeader("deepseek-flash", "/home/a/mte", { home: "/home/a", branch: "feat/simple-ui", color: false }),
    ).toBe("mte · deepseek-flash · ~/mte (feat/simple-ui)");
    expect(formatHeader("", "/work", { color: false })).toBe("mte · (no model) · /work");
    withNoColor(undefined, () => {
      const styled = formatHeader("gpt-5", "/home/a/p", { home: "/home/a", color: true });
      expect(plain(styled)).toBe("mte · gpt-5 · ~/p");
      expect(styled).toContain("\x1b[1m\x1b[38;5;255mmte\x1b[0m");
      expect(styled).toContain(theme.palette.dim);
    });
  });

  test("header is cut to width with … instead of wrapping", () => {
    const h = formatHeader("model", "/very/long/path/to/a/project", { home: "/very", color: false, width: 20 });
    expect(Bun.stringWidth(h)).toBe(20);
    expect(h.endsWith("…")).toBe(true);
  });

  test("user card has YOU badge and wraps body rows with │ rail at width - 2", () => {
    const c = formatUserCard("hello world this is a prompt", 20, false);
    const rows = c.split("\n");
    expect(rows[0]).toBe("YOU");
    expect(rows.length).toBeGreaterThan(2);
    for (const row of rows.slice(1)) {
      expect(row.startsWith("│ ")).toBe(true);
      expect(Bun.stringWidth(row)).toBeLessThanOrEqual(20);
    }
    expect(rows.slice(1).join("").replaceAll("│ ", "").replaceAll(" ", "")).toBe("helloworldthisisaprompt");
    expect(formatUserCard("a\nb", 10, false)).toBe("YOU\n│ a\n│ b");
    expect(Bun.stringWidth(formatUserCard("日".repeat(10), 10, false).split("\n")[1]!)).toBeLessThanOrEqual(10);
    withNoColor(undefined, () => {
      const styled = formatUserCard("hi", 20, true);
      expect(styled.split("\n")[0]).toBe("\x1b[1m\x1b[38;5;81mYOU\x1b[0m");
      expect(styled.split("\n")[1]).toContain(theme.palette.user);
    });
  });

  test("assistant header is the green LLM badge", () => {
    expect(formatAssistantHeader(false)).toBe("LLM");
    withNoColor(undefined, () => {
      expect(formatAssistantHeader(true)).toBe("\x1b[1m\x1b[38;5;114mLLM\x1b[0m");
    });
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

describe("L1 shell blocks, tool summaries and groups", () => {
  test("formatShellBlock shows SHELL badge, $ command, output rail, >5 hidden count, error ✗, empty output", () => {
    expect(formatShellBlock("true", "", false, false)).toBe("SHELL  $ true");
    expect(formatShellBlock("true", "   \n  \n", false, false)).toBe("SHELL  $ true");
    expect(formatShellBlock("echo hi", "one\ntwo\nthree\nfour\nfive", false, false)).toBe(
      "SHELL  $ echo hi\n  │ one\n  │ two\n  │ three\n  │ four\n  │ five",
    );
    expect(formatShellBlock("seq 7", "1\n2\n3\n4\n5\n6\n7", false, false)).toBe(
      "SHELL  $ seq 7\n  │ 1\n  │ 2\n  │ 3\n  │ … (+3 hidden lines)\n  │ 7",
    );
    expect(formatShellBlock("false", "boom\ndetail", true, false)).toBe("SHELL ✗ $ false\n  │ boom\n  │ detail");
    withNoColor(undefined, () => {
      const ok = formatShellBlock("echo hi", "hi", false, true);
      expect(ok).toContain(theme.palette.shell);
      expect(ok).toContain(theme.palette.dim);
      expect(ok).not.toContain("48;5;236");
      const bad = formatShellBlock("false", "err", true, true);
      expect(bad).toContain(theme.palette.error);
    });
  });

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
    expect(
      formatToolSummary(call("edit", { path: "a.ts", old_string: "a\nb", new_string: "a\nb\nc" }), "x", false),
    ).toBe("Edited a.ts +1/-0");
  });

  test("formatToolGroup: single TOOL, multi TOOLS (N), and mixed batches keep shell ungrouped in order", () => {
    expect(formatToolGroup([], process.cwd(), false)).toBe("");
    expect(formatToolGroup([rec("read", { path: "a.ts" }, "ok")], process.cwd(), false)).toBe("TOOL   Read a.ts");
    const badRead = formatToolGroup([rec("read", { path: "missing" }, "ENOENT\nline2", true)], process.cwd(), false);
    expect(badRead).toBe("TOOL ✗ Read missing\n  └ ENOENT … line2");

    const multi = formatToolGroup(
      [
        rec("read", { path: "a.ts" }, ""),
        rec("search", { pattern: "beta" }, ""),
        rec("read", { path: "bad" }, "no such file", true),
      ],
      process.cwd(),
      false,
    );
    expect(multi).toBe("TOOLS (3)\n  ├ Read a.ts\n  ├ Searched beta\n  └ ✗ Read bad");

    const mixed = formatToolGroup(
      [
        rec("read", { path: "a.ts" }, ""),
        rec("shell", { command: "echo hi" }, "hi"),
        rec("read", { path: "b.ts" }, ""),
        rec("search", { pattern: "foo" }, ""),
      ],
      process.cwd(),
      false,
    );
    expect(mixed).toBe("TOOL   Read a.ts\n\nSHELL  $ echo hi\n  │ hi\n\nTOOLS (2)\n  ├ Read b.ts\n  └ Searched foo");

    const twoShells = formatToolGroup(
      [rec("shell", { command: "echo 1" }, "1"), rec("shell", { command: "echo 2" }, "2")],
      process.cwd(),
      false,
    );
    expect(twoShells).toBe("SHELL  $ echo 1\n  │ 1\n\nSHELL  $ echo 2\n  │ 2");
    expect(twoShells).not.toContain("TOOLS");
  });
});

describe("L1 approval details", () => {
  test("APPROVE SHELL, APPROVE WRITE, APPROVE EDIT, APPROVE TOOL badges", () => {
    expect(formatApprovalDetails(call("shell", { command: "echo hi" }), process.cwd(), false)).toBe(
      "APPROVE SHELL\n  $ echo hi",
    );
    const twenty = Array.from({ length: 21 }, (_, i) => `line ${i}`).join("\n");
    const long = formatApprovalDetails(call("shell", { command: twenty }), process.cwd(), false);
    expect(long.split("\n")[0]).toBe("APPROVE SHELL");
    expect(long).toContain("… (+1 hidden lines: command too long, deny if unsure)");
    expect(
      long
        .split("\n")
        .slice(1)
        .every((l) => l.startsWith("  ")),
    ).toBe(true);

    const w = formatApprovalDetails(call("write", { path: "out.txt", content: "a\nb" }), process.cwd(), false);
    expect(w.split("\n")[0]).toBe("APPROVE WRITE  out.txt");
    expect(w).toContain("  + a");

    const e = formatApprovalDetails(
      call("edit", { path: "a.txt", old_string: "a\nb", new_string: "a\nX" }),
      process.cwd(),
      false,
    );
    expect(e.split("\n")[0]).toBe("APPROVE EDIT  a.txt");
    expect(e).toContain("  (1 same line above)");
    expect(e).toContain("  - b");
    expect(e).toContain("  + X");

    const other = formatApprovalDetails(call("web", { url: "https://example.com" }), process.cwd(), false);
    expect(other).toBe("APPROVE TOOL  web https://example.com");
  });

  test("approval badges and diff signs carry semantic palette colours with no fill", () => {
    withNoColor(undefined, () => {
      const sh = formatApprovalDetails(call("shell", { command: "echo hi" }), process.cwd(), true);
      expect(sh).toContain(theme.palette.shell);
      const w = formatApprovalDetails(call("write", { path: "out.txt", content: "a" }), process.cwd(), true);
      expect(w).toContain(theme.palette.warn);
      expect(w).toContain(`${theme.palette.diffAdd}+ a`);
      const e = formatApprovalDetails(
        call("edit", { path: "a.txt", old_string: "b", new_string: "X" }),
        process.cwd(),
        true,
      );
      expect(e).toContain(`${theme.palette.diffDel}- b`);
      const other = formatApprovalDetails(call("web", { url: "https://example.com" }), process.cwd(), true);
      expect(other).toContain(theme.palette.tool);
      for (const s of [sh, w, e, other]) expect(s).not.toContain("48;5;236");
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

  test("fenced code blocks keep their rows indented with │ rail and hide delimiters", () => {
    const s = createMarkdownStream({ color: false });
    expect(s.push("```ts\n")).toBe("");
    expect(s.push("const x = 1;\n")).toBe("  │ const x = 1;\n");
    expect(s.push("```\n")).toBe("");
    expect(s.push("after\n")).toBe("after\n");
    withNoColor(undefined, () => {
      const r = renderMarkdownLine("const x = 1;", { color: true, inCode: true });
      expect(plain(r.text)).toBe("  │ const x = 1;");
      expect(r.text).toContain(theme.palette.dim);
      expect(r.text).toContain(theme.palette.bright);
    });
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
    expect(s.push("~~~\necho ok\n")).toBe("  │ ~~~\n  │ echo ok\n");
    expect(s.push("``` js\n")).toBe("  │ ``` js\n");
    expect(s.push("```\n")).toBe("");
    expect(s.push("after\n")).toBe("after\n");

    const t = createMarkdownStream({ color: false });
    expect(t.push("~~~~\n")).toBe("");
    expect(t.push("~~~\n")).toBe("  │ ~~~\n");
    expect(t.push("~~~~  \n")).toBe("");
    expect(t.push("after\n")).toBe("after\n");

    const u = createMarkdownStream({ color: false });
    expect(u.push("~~~\n")).toBe("");
    expect(u.push("```\n")).toBe("  │ ```\n");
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
    expect(s.push("a" + emoji.slice(0, 1))).toBe("");
    expect(s.push(emoji.slice(1) + "b\n")).toBe(`a${emoji}b\n`);
  });

  test("flush emits the incomplete line and closes an unclosed fence without leaking a style", () => {
    withNoColor(undefined, () => {
      const s = createMarkdownStream({ color: true });
      s.push("```\n");
      const out = s.push("last") + s.flush();
      expect(out).toContain("last");
      expect(out).toContain("│");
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
      for (const extra of [
        {},
        { busy: true, activity: "Thinking" },
        {
          busy: true,
          activity: "Thinking",
          approval: { question: "Allow shell: x?", tool: "shell", alwaysable: true, selected: 0 },
        },
      ]) {
        const r = bar({ rows, ...extra });
        expect({ rows, extra, n: r.lines.length <= rows - 2 }).toEqual({ rows, extra, n: true });
      }
    }
  });

  test("simple bar: activity spinner above > prompt, 2-space continuation, blank gap, status", () => {
    const r = bar({ busy: true, activity: "Reading a.ts" });
    expect(plain(r.lines[0]!)).toBe("• Reading a.ts");
    expect(plain(r.lines[1]!)).toBe("> ");
    expect(plain(r.lines[2]!)).toBe("");
    expect(r.lines.some((l) => /^─+$/.test(plain(l)))).toBe(false);
    expect(r.lines.join("")).not.toContain("48;5;236");

    const multi = renderBar(
      { ...initEditor(), text: "abcd", cursor: 4 },
      { cols: 4, rows: 24, busy: false, frame: 0, model: "m", cwd: "/w", color: false },
    );
    expect(plain(multi.lines[0]!)).toBe("> ab");
    expect(plain(multi.lines[1]!)).toBe("  cd");
    withNoColor(undefined, () => {
      const styled = renderBar(initEditor(), {
        cols: 80,
        rows: 24,
        busy: false,
        frame: 0,
        model: "m",
        cwd: "/w",
        color: true,
      });
      expect(styled.lines[0]).toContain(`${theme.palette.user}> ${theme.palette.reset}`);
    });
  });

  test("the cursor row counts the activity row: it sits on the > input row", () => {
    const s = { ...initEditor(), text: "hi", cursor: 2 };
    const busy = renderBar(s, {
      cols: 80,
      rows: 24,
      busy: true,
      frame: 0,
      model: "m",
      cwd: "/w",
      color: false,
      activity: "Reading a.ts",
    });
    expect(plain(busy.lines[1]!).startsWith("> hi")).toBe(true);
    expect(busy.cursor).toEqual({ row: 1, col: 4 });
    expect(
      renderBar(s, { cols: 80, rows: 24, busy: false, frame: 0, model: "m", cwd: "/w", color: false }).cursor,
    ).toEqual({ row: 0, col: 4 });
  });

  test("status: model [· effort] [· cwd (branch)]; narrow fallbacks", () => {
    expect(plain(bar({ effort: "high", branch: "main", cwd: "/w", home: "/w" }).lines.at(-1)!)).toBe(
      "m · high · ~ (main)",
    );
    expect(plain(bar({ cols: 39, effort: "high" }).lines.at(-1)!)).toBe("m · high");
    expect(plain(bar({ cols: 29 }).lines.at(-1)!)).toBe("m");
    expect(plain(bar({ cols: 19 }).lines.at(-1)!)).toBe("");
    withNoColor(undefined, () => {
      const colored = bar({ effort: "high", branch: "main", cwd: "/w", home: "/w", color: true }).lines.at(-1)!;
      expect(colored).toContain(`${theme.palette.accent}high${theme.palette.reset}`);
      expect(colored).toContain(`${theme.palette.dim}m${theme.palette.reset}`);
    });
  });

  test("approval selector: title, choices, hint; Always only when alwaysable; compact under 10 rows", () => {
    const std = bar({
      approval: { question: "Allow shell: x?", tool: "shell", alwaysable: true, selected: 1 },
    }).lines.map(plain);
    expect(std).toContain("Allow shell: x?");
    expect(std).toContain("  1. Yes");
    expect(std).toContain("▸ 2. No");
    expect(std).toContain("  3. Always (every shell call this session)");
    expect(std.join("\n")).toContain("Enter confirm");
    const noAlways = bar({
      approval: { question: "Allow write: x?", tool: "write", alwaysable: false, selected: 0 },
    }).lines.map(plain);
    expect(noAlways).toContain("▸ 1. Yes");
    expect(noAlways).not.toContain("  3. Always (every write call this session)");
    const tiny = bar({
      rows: 9,
      approval: { question: "Allow write: x?", tool: "write", alwaysable: false, selected: 0 },
    }).lines.map(plain);
    expect(tiny.some((l) => l.includes("1. Yes"))).toBe(true);
    expect(tiny.length).toBeLessThanOrEqual(7);
  });

  test("under 6 rows activity moves into the status row; at 4 rows the blank gap drops", () => {
    const r5 = bar({ rows: 5, busy: true, activity: "Thinking" });
    expect(r5.lines.length).toBe(3);
    expect(plain(r5.lines[2]!)).toBe("• Thinking · m");
    const r4 = bar({ rows: 4, busy: true, activity: "Thinking" });
    expect(r4.lines.length).toBe(2);
    expect(plain(r4.lines[1]!)).toBe("• Thinking · m");
  });

  test("activity in the status row never passes cols, from 4 columns to 80", () => {
    const activity = "Reading a very long activity label that keeps going past the edge of any screen";
    for (const rows of [4, 5])
      for (const cols of [4, 10, 19, 20, 25, 40, 80])
        for (const color of [false, true]) {
          const status = bar({ rows, cols, busy: true, activity, color }).lines.at(-1)!;
          expect({ rows, cols, color, fits: W(status) <= cols }).toEqual({ rows, cols, color, fits: true });
          if (!color) expect(plain(status).startsWith("• ")).toBe(true);
          else expect(plain(status)).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /);
        }
  });

  test("Ctrl+T parses cleanly and inline picker always fits rows - 2", () => {
    expect(parseKeys("\x14").events).toEqual([{ kind: "ctrlT" }]);
    const items = ["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"].map((v) => ({
      value: v,
      label: v,
    }));
    for (const rows of [4, 5, 6, 8, 12, 24]) {
      const r = bar({ rows, picker: { title: "Thinking effort (openai)", items, selected: 5 } });
      expect({ rows, fits: r.lines.length <= rows - 2 }).toEqual({ rows, fits: true });
      expect(r.lines.map(plain).some((l) => l === "▸ high")).toBe(true);
    }
  });
});

describe("L3 cleaning and errors", () => {
  test("every formatter neutralises control characters from tool arguments and output", () => {
    const evil = "x\x1b[2J\r\x07\u202e";
    const BAD = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/;
    withNoColor(undefined, () => {
      const outs = [
        formatToolActivity(call("shell", { command: evil })),
        formatToolSummary(call("shell", { command: evil }), evil, false),
        formatShellBlock(evil, evil, false, true),
        formatToolGroup([rec("shell", { command: evil }, evil)], process.cwd(), true),
        formatApprovalDetails(call("shell", { command: evil }), process.cwd(), true),
        formatHeader("m" + evil, "/a" + evil, { color: true }),
        formatUserCard(evil, 40, true),
        formatAssistantHeader(true),
      ];
      for (const s of outs) {
        expect(s).not.toContain("\x1b[2J");
        expect(plain(s)).not.toMatch(BAD);
      }
    });
    const plainOuts = [
      formatToolActivity(call("shell", { command: evil })),
      formatToolSummary(call("shell", { command: evil }), evil, false),
      formatShellBlock(evil, evil, false, false),
      formatToolGroup([rec("shell", { command: evil }, evil)], process.cwd(), false),
      formatApprovalDetails(call("shell", { command: evil }), process.cwd(), false),
      formatHeader("m" + evil, "/a" + evil, { color: false }),
      formatUserCard(evil, 40, false),
      formatAssistantHeader(false),
    ];
    for (const s of plainOuts) {
      expect(s).not.toContain("\x1b");
      expect(s).not.toMatch(BAD);
    }
  });

  test("broken tool arguments never throw", () => {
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
    expect(performance.now() - t0).toBeLessThan(1500);
    const rows = c.split("\n");
    expect(rows[0]).toBe("YOU");
    for (const row of rows.slice(1, 21)) expect(Bun.stringWidth(row)).toBeLessThanOrEqual(120);
  });

  test("30 KB shell output is bounded to 5 preview lines", () => {
    const huge = Array.from({ length: 1000 }, (_, i) => `line ${i} ${"x".repeat(25)}`).join("\n");
    const out = formatShellBlock("cat huge.log", huge, false, false);
    const rows = out.split("\n");
    expect(rows.length).toBe(6); // header + 3 head + hidden marker + 1 tail
    expect(rows[4]).toContain("+996 hidden lines");
  });

  test("markdown with CRLF, empty lines and fences renders every row cleanly", () => {
    const s = createMarkdownStream({ color: true, cols: 40 });
    const out = s.push("# T\r\n\r\n- **a**\r\n```\r\nx\x1b[2Jy\r\n```\r\n") + s.flush();
    expect(out).not.toContain("\x1b[2J");
    expect(plain(out)).toContain("T");
    expect(plain(out)).toContain("• a");
    expect(plain(out)).toContain("  │ x\\x1b[2Jy");
    for (const l of out.split("\n")) if (l.includes("\x1b[")) expect(l.endsWith("\x1b[0m")).toBe(true);
  });

  test("every bar row fits cols for CJK and emoji at many sizes", () => {
    for (const cols of [10, 19, 20, 39, 40, 80, 200])
      for (const rows of [4, 6, 9, 10, 24]) {
        const r = renderBar(
          { text: "项目🚀".repeat(40), cursor: 10, history: [] },
          {
            cols,
            rows,
            busy: true,
            frame: 3,
            model: "模型-🚀",
            cwd: "/项目/目录",
            home: "/项目",
            color: true,
            activity: "Reading 项目.ts",
            approval: { question: "Allow 项目?", tool: "write", alwaysable: true, selected: 2 },
          },
        );
        for (const line of r.lines) expect(W(line)).toBeLessThanOrEqual(cols);
        expect(r.lines.length).toBeLessThanOrEqual(rows - 2);
      }
  });

  test("clean() leaves ordinary scripts and emoji untouched", () => {
    expect(clean("việt 🚀 café 👨‍👩‍👧 فارسی می\u200cخواهم")).toBe("việt 🚀 café 👨‍👩‍👧 فارسی می\u200cخواهم");
  });
});
