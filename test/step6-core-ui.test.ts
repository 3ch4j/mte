// Offline unit tests for Step 6 REPL routing and status-bar badges.
import { describe, expect, test } from "bun:test";
import { initEditor, renderBar } from "../src/term.ts";
import { clean, routeBlock, routeInput } from "../src/ui.ts";

const status = (cols: number, o: { plan?: boolean; tasks?: { done: number; total: number } } = {}) =>
  clean(renderBar(initEditor(), {
    cols, rows: 20, busy: false, frame: 0, model: "m", cwd: "/work/proj", context: { used: 0, limit: 128_000 },
    color: false, ...o,
  }).lines.at(-1)!);

describe("L1 contract basics", () => {
  test("parses all Step 6 commands in their documented forms", () => {
    expect(routeInput("/tasks", false)).toEqual({ kind: "command", name: "tasks", args: "" });
    expect(routeInput("/tasks clear", false)).toEqual({ kind: "command", name: "tasks", args: "clear" });
    expect(routeInput("/plan", false)).toEqual({ kind: "command", name: "plan", args: "" });
    expect(routeInput("/plan on", false)).toEqual({ kind: "command", name: "plan", args: "on" });
    expect(routeInput("/plan off", false)).toEqual({ kind: "command", name: "plan", args: "off" });
    expect(routeInput("/plan maybe", false)).toEqual({ kind: "command", name: "plan", args: "maybe" });
    expect(routeInput("/skills", false)).toEqual({ kind: "command", name: "skills", args: "" });
    expect(routeInput("/skills list", false)).toEqual({ kind: "command", name: "skills", args: "list" });
    expect(routeInput("/skills reload", false)).toEqual({ kind: "command", name: "skills", args: "reload" });
    expect(routeInput("/skills read review", false)).toEqual({ kind: "command", name: "skills", args: "read review" });
    expect(routeInput("/skill review carefully", false)).toEqual({ kind: "command", name: "skill", args: "review carefully" });
    expect(routeInput("/mcp", false)).toEqual({ kind: "command", name: "mcp", args: "" });
    expect(routeInput("/mcp list", false)).toEqual({ kind: "command", name: "mcp", args: "list" });
    expect(routeInput("/mcp reconnect", false)).toEqual({ kind: "command", name: "mcp", args: "reconnect" });
    expect(routeInput("/mcp reconnect alpha", false)).toEqual({ kind: "command", name: "mcp", args: "reconnect alpha" });
    expect(routeInput("/plugins", false)).toEqual({ kind: "command", name: "plugins", args: "" });
    expect(routeInput("/plugins list", false)).toEqual({ kind: "command", name: "plugins", args: "list" });
    expect(routeInput("/plugins reload", false)).toEqual({ kind: "command", name: "plugins", args: "reload" });
  });
});

describe("L2 format and framing", () => {
  test("built-in commands win over arbitrary /<skill-name> text; unknown slash lines stay prompts", () => {
    expect(routeInput("/model x", false)).toMatchObject({ kind: "command", name: "model" });
    expect(routeInput("/plan on", false)).toMatchObject({ kind: "command", name: "plan" });
    expect(routeInput("/my-skill with args", false)).toEqual({ kind: "prompt", text: "/my-skill with args" });
    expect(routeInput("/skill my-skill with args", false)).toEqual({ kind: "command", name: "skill", args: "my-skill with args" });
  });

  test("status bar shows [PLAN] and tasks D/T when active", () => {
    const line = status(100, { plan: true, tasks: { done: 1, total: 3 } });
    expect(line).toContain("[PLAN]");
    expect(line).toContain("tasks 1/3");
  });

  test("multi-line block containing /skill is never a command", () => {
    expect(routeBlock(["/skill foo", "more"], false)).toEqual({ kind: "prompt", text: "/skill foo\nmore" });
  });
});

describe("L3 errors and recovery", () => {
  test("malformed new commands stay prose or reach usage handling", () => {
    expect(routeInput("/tasks nope", false)).toEqual({ kind: "prompt", text: "/tasks nope" });
    expect(routeInput("/skills read", false)).toEqual({ kind: "prompt", text: "/skills read" });
    expect(routeInput("/skills read a b", false)).toEqual({ kind: "prompt", text: "/skills read a b" });
    expect(routeInput("/mcp reconnect a b", false)).toEqual({ kind: "prompt", text: "/mcp reconnect a b" });
    expect(routeInput("/plugins stop", false)).toEqual({ kind: "prompt", text: "/plugins stop" });
  });
});

describe("L4 real-world edges", () => {
  test("status badges do not break narrow layouts", () => {
    for (const cols of [20, 29, 39, 54, 60, 80]) {
      const line = status(cols, { plan: true, tasks: { done: 2, total: 9 } });
      expect(Bun.stringWidth(line)).toBeLessThanOrEqual(cols);
    }
  });
});
