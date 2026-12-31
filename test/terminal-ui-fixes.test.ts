import { describe, expect, test } from "bun:test";
import { createTerm } from "../src/term.ts";
import { blockRows, formatApprovalBlock } from "../src/ui.ts";

describe("L1 contract basics (terminal UI #16/#22)", () => {
  test("blockRows breaks at word boundaries for Vietnamese text", () => {
    expect(blockRows("Giao diện này rất đẹp và gọn gàng", 20)).toEqual(["Giao diện này rất", "đẹp và gọn gàng"]);
  });

  test("blockRows breaks at word boundaries for plain ASCII prose", () => {
    expect(blockRows("alpha beta gamma delta", 12)).toEqual(["alpha beta", "gamma delta"]);
  });
});

describe("L2 format (terminal UI #16/#22)", () => {
  test("blockRows hard-wraps words wider than the column width", () => {
    expect(blockRows("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(blockRows("hi abcdefghij ok", 5)).toEqual(["hi", "abcde", "fghij", "ok"]);
  });

  test("blockRows handles CJK width, tabs, trailing newlines, and exact-width spaces", () => {
    expect(blockRows("日本", 2)).toEqual(["日", "本"]);
    expect(blockRows("abcd efgh", 4)).toEqual(["abcd", "efgh"]);
    expect(blockRows("one\ttwo\n", 10)).toEqual(["one two"]);
    expect(blockRows("", 10)).toEqual([""]);
  });

  test("blockRows preserves spaces when a line starts with spaces", () => {
    expect(blockRows("   abcdef", 5)).toEqual(["   ab", "cdef"]);
  });

  test("formatApprovalBlock wraps long shell commands on spaces when possible", () => {
    const cmd = Array.from({ length: 40 }, (_, i) => `arg${i}`).join(" ");
    const out = formatApprovalBlock({
      id: "1",
      type: "function",
      function: { name: "shell", arguments: JSON.stringify({ command: cmd }) },
    });
    const lines = out.split("\n");
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]!.endsWith(" ")).toBe(false);
    // Ensure rejoining lines with spaces restores the exact command (no split tokens)
    const rejoined = lines.join(" ").replace(/^\$ /, "");
    expect(rejoined).toBe(cmd);
  });
});

describe("L3 errors (terminal UI #16/#22)", () => {
  test("blockRows clamps non-positive widths to 1", () => {
    expect(blockRows("ab", 0)).toEqual(["a", "b"]);
    expect(blockRows("ab", -5)).toEqual(["a", "b"]);
  });
});

describe("L4 real-world edges (terminal UI #16/#22)", () => {
  test("narrowing a multi-line draft with short lines above the cursor never over-erases committed output", async () => {
    const stdout = process.stdout as unknown as {
      isTTY: boolean;
      columns: number;
      rows: number;
      write: (s: string) => boolean;
      emit: (e: string) => boolean;
    };
    const origIsTTY = stdout.isTTY;
    const origCols = stdout.columns;
    const origRows = stdout.rows;
    const origWrite = stdout.write;
    const origSetRaw = process.stdin.setRawMode;
    let out = "";
    stdout.isTTY = true;
    stdout.columns = 80;
    stdout.rows = 24;
    stdout.write = (s: string) => {
      out += s;
      return true;
    };
    process.stdin.setRawMode = (() => process.stdin) as typeof process.stdin.setRawMode;
    const term = createTerm({ cwd: "/tmp/xlr-ui-test", model: "test-model", onCtrlC: () => {}, onExit: () => {} });
    try {
      term.write("committed output line\n");
      // Type a 3-line draft with short rows 0 and 1, cursor on row 2 (col 4)
      process.stdin.emit("data", Buffer.from("a\x1b\rb\x1b\rcccc"));
      await Bun.sleep(40);
      out = "";
      stdout.columns = 20;
      stdout.emit("resize");
      await Bun.sleep(100);
      // Cursor is on row 2 (rows 0 and 1 are each < 20 cols -> 1 row each, NOT ceil(80/20)=4 each!).
      // With gap=1, exact move-up must be 2 + 1 = 3, never 2*4 + 1 = 9.
      const match = out.match(/\x1b\[(\d+)A\r\x1b\[J/);
      expect(match).not.toBeNull();
      expect(Number(match![1])).toBe(3);
    } finally {
      term.close();
      stdout.isTTY = origIsTTY;
      stdout.columns = origCols;
      stdout.rows = origRows;
      stdout.write = origWrite;
      process.stdin.setRawMode = origSetRaw;
    }
  });
});
