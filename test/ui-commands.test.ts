// Black-box tests for the new REPL commands and the status-line context meter (plan-memory-context.md §5.5).
import { describe, expect, test } from "bun:test";
import { initEditor, renderBar } from "../src/term.ts";
import { clean, routeBlock, routeInput } from "../src/ui.ts";

const plain = (s: string) => clean(s);
const rawStatus = (cols: number, context?: { used: number; limit: number }, o: { color?: boolean; effort?: string; cwd?: string } = {}) =>
  renderBar(initEditor(), {
    cols, rows: 20, busy: false, frame: 0, model: "m", cwd: o.cwd ?? "/work/proj", effort: o.effort, context, color: o.color ?? false,
  }).lines.at(-1)!;
const status = (cols: number, context?: { used: number; limit: number }, o: { color?: boolean; effort?: string; cwd?: string } = {}) =>
  plain(rawStatus(cols, context, o));

describe("L1 contract basics", () => {
  test("every new command parses in its documented form", () => {
    expect(routeInput("/clear", false)).toEqual({ kind: "command", name: "clear", args: "" });
    expect(routeInput("/undo", false)).toEqual({ kind: "command", name: "undo", args: "" });
    expect(routeInput("/resume", false)).toEqual({ kind: "command", name: "resume", args: "" });
    expect(routeInput("/resume abc123", false)).toEqual({ kind: "command", name: "resume", args: "abc123" });
    expect(routeInput("/compact", false)).toEqual({ kind: "command", name: "compact", args: "" });
    expect(routeInput("/compact focus on auth", false)).toEqual({ kind: "command", name: "compact", args: "focus on auth" });
    expect(routeInput("/remember", false)).toEqual({ kind: "command", name: "remember", args: "" });
    expect(routeInput("/remember gotchas: bun sleeps are slow", false)).toEqual({ kind: "command", name: "remember", args: "gotchas: bun sleeps are slow" });
    expect(routeInput("/memory", false)).toEqual({ kind: "command", name: "memory", args: "" });
    expect(routeInput("/memory list", false)).toEqual({ kind: "command", name: "memory", args: "list" });
    expect(routeInput("/memory read decisions", false)).toEqual({ kind: "command", name: "memory", args: "read decisions" });
  });

  test("the context meter formats used/limit and percent", () => {
    expect(status(80, { used: 42_100, limit: 128_000 })).toBe("m · /work/proj · 42.1k/128k (33%)");
    expect(status(80, { used: 850, limit: 128_000 })).toBe("m · /work/proj · 850/128k (1%)");
    expect(status(80, { used: 0, limit: 128_000 })).toBe("m · /work/proj · 0/128k (0%)");
  });
});

describe("L2 format and framing", () => {
  test("an argument on a no-argument command is a prompt, never a command", () => {
    expect(routeInput("/undo that", false)).toEqual({ kind: "prompt", text: "/undo that" });
    expect(routeInput("/clear everything", false)).toEqual({ kind: "prompt", text: "/clear everything" });
    expect(routeInput("/exit now", false)).toEqual({ kind: "prompt", text: "/exit now" });
    expect(routeInput("/resume the work", false)).toEqual({ kind: "prompt", text: "/resume the work" });
    expect(routeInput("/memory read a b", false)).toEqual({ kind: "prompt", text: "/memory read a b" });
    expect(routeInput("/memory READ x", false)).toEqual({ kind: "prompt", text: "/memory READ x" });
  });

  test("a multi-line block is never a command, even when its first line is one", () => {
    expect(routeBlock(["/clear", "please"], false)).toEqual({ kind: "prompt", text: "/clear\nplease" });
    expect(routeBlock(["/exit"], false)).toEqual({ kind: "command", name: "exit", args: "" });
  });

  test("the meter is dropped below 55 columns, then cwd, then effort", () => {
    expect(status(55, { used: 42_100, limit: 128_000 })).toContain("42.1k/128k (33%)");
    expect(status(54, { used: 42_100, limit: 128_000 })).toBe("m · /work/proj");
    expect(status(39, { used: 42_100, limit: 128_000 }, { effort: "high" })).toBe("m · high");
    expect(status(29, { used: 42_100, limit: 128_000 }, { effort: "high" })).toBe("m");
  });
});

describe("L3 errors and recovery", () => {
  test("while running, a bare command is still parsed (so index can refuse it), but text is a steer", () => {
    expect(routeInput("/clear", true)).toEqual({ kind: "command", name: "clear", args: "" });
    expect(routeInput("/compact focus", true)).toEqual({ kind: "command", name: "compact", args: "focus" });
    expect(routeInput("/undo that", true)).toEqual({ kind: "steer", text: "/undo that" });
    expect(routeInput("/nonexistent", true)).toEqual({ kind: "steer", text: "/nonexistent" });
  });

  test("an unknown or malformed memory form is text, and a bare remember is a usage request", () => {
    expect(routeInput("/memory read", false)).toEqual({ kind: "prompt", text: "/memory read" });
    expect(routeInput("/memory delete decisions", false)).toEqual({ kind: "prompt", text: "/memory delete decisions" });
    expect(routeInput("/remember   ", false)).toEqual({ kind: "command", name: "remember", args: "" });
  });
});

describe("L4 real-world edges", () => {
  test("focus text keeps its inner spacing; the outer edges are trimmed", () => {
    expect(routeInput("  /compact   split   by spaces  ", false)).toEqual({ kind: "command", name: "compact", args: "split   by spaces" });
    expect(routeInput("/remember note: with a colon", false)).toEqual({ kind: "command", name: "remember", args: "note: with a colon" });
    expect(routeInput("/resume ", false)).toEqual({ kind: "command", name: "resume", args: "" });
  });

  test("percent can exceed 100 and the line still fits the terminal", () => {
    expect(status(80, { used: 200_000, limit: 128_000 })).toContain("200k/128k (156%)");
    const narrow = status(60, { used: 42_100, limit: 128_000 }, { cwd: "/a/very/long/path/to/a/project/folder" });
    expect(Bun.stringWidth(narrow)).toBeLessThanOrEqual(60);
  });

  test("the meter warns at 75% and errors at 90%", () => {
    // Isolate the color fixture from an ambient NO_COLOR (some developer shells and CI images set it).
    const saved = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      const warn = rawStatus(80, { used: 96_000, limit: 128_000 }, { color: true });
      expect(warn).toContain("\x1b[38;5;220m96k/128k (75%)");
      const error = rawStatus(80, { used: 115_200, limit: 128_000 }, { color: true });
      expect(error).toContain("\x1b[38;5;203m115.2k/128k (90%)");
      const dim = rawStatus(80, { used: 64_000, limit: 128_000 }, { color: true });
      expect(dim).toContain("\x1b[38;5;245m64k/128k (50%)");
    } finally {
      if (saved !== undefined) process.env.NO_COLOR = saved;
    }
  });
});
