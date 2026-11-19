// Implementer-owned tests for PR 10 (docs/architecture.md §7c). The coordinator's suite is separate; this file only pins
// the strings this PR owns that are already final (the English table) so a later edit cannot silently drift from §7c.
import { describe, expect, test } from "bun:test";
import { formatApproval, formatToolEnd } from "../src/ui.ts";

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
