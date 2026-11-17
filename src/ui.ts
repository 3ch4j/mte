// Pure text helpers for the REPL. See docs/architecture.md §7.
// Everything here returns PLAIN text (no colour): styling is index.ts's job, so lengths and tests do not depend on a TTY.
import type { ToolCall } from "./provider.ts";
import { cutAt } from "./tools/guard.ts";

const W = 160; // max width of one displayed line
type Input =
  | { kind: "prompt"; text: string }
  | { kind: "steer"; text: string }
  | { kind: "followUp"; text: string }
  | { kind: "command"; name: string; args: string };

const short = (s: string, n: number) => (s.length > n ? s.slice(0, cutAt(s, n - 1)) + "…" : s);

export function parseApproval(s: string): "yes" | "no" | "always" | null {
  const a = s.trim().toLowerCase();
  if (a === "y" || a === "yes") return "yes";
  if (a === "n" || a === "no" || a === "") return "no"; // an empty answer must never run a tool
  if (a === "a" || a === "always") return "always";
  return null;
}

// "/model x" is a command at any time; "/usr/bin/x is broken" is not (the name must be a word followed by space or end).
export function routeInput(line: string, running: boolean): Input | null {
  const t = line.trim();
  if (!t) return null;
  const cmd = t.match(/^\/(\w+)(?:\s+(.*))?$/);
  if (cmd) return { kind: "command", name: cmd[1]!, args: cmd[2] ?? "" };
  if (!running) return { kind: "prompt", text: t };
  if (t.startsWith(">>")) {
    const text = t.slice(2).trim();
    return text ? { kind: "followUp", text } : null;
  }
  return { kind: "steer", text: t };
}

const KEY_ARG: Record<string, string> = { shell: "command", read: "path", write: "path", search: "pattern" };

const parseArgs = (call: ToolCall): any => {
  try {
    return JSON.parse(call.function.arguments);
  } catch {
    return undefined; // the model sent broken JSON: the agent reports it, the UI must not throw
  }
};

export function formatToolStart(call: ToolCall): string {
  const v = parseArgs(call)?.[KEY_ARG[call.function.name] ?? ""];
  return short(`● ${call.function.name} ${typeof v === "string" ? v : ""}`.replace(/\s+/g, " ").trim(), W);
}

// First 3 lines; an error starts with ✗ instead of └ so it differs even without colour (NO_COLOR, pipes, CI).
export function formatToolEnd(result: string, error: boolean): string {
  const lines = result.trimEnd().split(/\r?\n/);
  const hidden = lines.length - 3;
  const shown = lines.slice(0, 3).map((l) => short(l, W)).join("\n    ");
  return `  ${error ? "✗" : "└"} ${shown}${hidden > 0 ? ` (+${hidden} dòng ẩn)` : ""}`;
}

// What the user is agreeing to, shown in the approval prompt: the whole command, or the path and first lines of a write.
export function formatApproval(call: ToolCall): string {
  const a = parseArgs(call);
  if (call.function.name === "shell" && typeof a?.command === "string") return a.command;
  if (call.function.name === "write" && typeof a?.path === "string") {
    const head = String(a.content ?? "").split(/\r?\n/, 5).map((l) => `\n    + ${short(l, W)}`).join("");
    return a.path + head;
  }
  return short(call.function.arguments, 500);
}
