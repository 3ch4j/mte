// Pure helpers for the REPL (input routing, formatting). See docs/architecture.md §7.
// Everything here returns PLAIN text (no colour): styling is index.ts's job, so lengths and tests do not depend on a TTY.
import type { Approval } from "./agent.ts";
import type { ToolCall } from "./provider.ts";
import { cutAt } from "./tools/guard.ts";

const W = 160; // max width of one displayed line
type Input =
  | { kind: "prompt"; text: string }
  | { kind: "steer"; text: string }
  | { kind: "followUp"; text: string }
  | { kind: "command"; name: string; args: string };

const short = (s: string, n: number) => (s.length > n ? s.slice(0, cutAt(s, n - 1)) + "…" : s);

export function parseApproval(s: string): Approval | null {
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

const argsOf = (call: ToolCall): any => {
  try {
    return JSON.parse(call.function.arguments);
  } catch {
    return undefined; // the model sent broken JSON: the agent reports it, the UI must not throw
  }
};

// Model and tool output reaches the terminal: a raw ESC or CR in it can rewrite what the user is asked to approve
// (`rm -rf ~ #<ESC>[2K<CR>bun test`). Everything printed that came from the model or a tool goes through this.
// Tab and newline stay; ESC and the other C0/C1 controls and DEL become visible text, CR becomes ␍. Bidi overrides and
// zero-width / line-separator / BOM characters (they reorder or hide what the user reads) become `\u{…}`; plain unicode is untouched.
export const clean = (s: string) =>
  s.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu, (c) => {
    const n = c.codePointAt(0)!;
    return c === "\r" ? "␍" : n < 0x100 ? `\\x${n.toString(16).padStart(2, "0")}` : `\\u{${n.toString(16)}}`;
  });

export function formatToolStart(call: ToolCall): string {
  const v = argsOf(call)?.[KEY_ARG[call.function.name] ?? ""];
  return short(clean(`● ${call.function.name} ${typeof v === "string" ? v : ""}`).replace(/\s+/g, " ").trim(), W);
}

// First 3 lines and the LAST one (clip() keeps the tail because the exit code / failure is there), with the hidden count between.
// An error starts with ✗ instead of └ so it differs even without colour (NO_COLOR, pipes, CI).
export function formatToolEnd(result: string, error: boolean): string {
  const lines = result.trimEnd().split(/\r?\n/);
  const hidden = lines.length - 4;
  const fmt = (l: string) => short(clean(l), W); // only the lines that are shown get cleaned; the result may be 30 KB
  // one hidden line costs as much room as its own marker, so the marker appears from two hidden lines on
  const shown = hidden >= 2 ? [...lines.slice(0, 3).map(fmt), `… (+${hidden} dòng ẩn)`, fmt(lines.at(-1)!)] : lines.map(fmt);
  return `  ${error ? "✗" : "└"} ${shown.join("\n    ")}`;
}

// A command is shown whole, wrapped to W columns (cutting it would hide a tail the model chose), up to MAX_CMD_LINES lines;
// past that a marker says how much is not shown. A line is cut where cutAt allows, so never inside a surrogate pair.
const MAX_CMD_LINES = 20;
function wrap(s: string): string {
  const out: string[] = [];
  let hidden = 0;
  for (let line of s.split("\n")) {
    do {
      const i = line.length > W ? cutAt(line, W) : line.length;
      if (out.length >= MAX_CMD_LINES) {
        hidden += line.length; // the rest of this line is not shown, so there is no need to walk it
        break;
      }
      out.push(line.slice(0, i));
      line = line.slice(i);
    } while (line);
  }
  return out.join("\n") + (hidden ? `\n… (+${hidden} ký tự ẩn: lệnh quá dài, hãy từ chối nếu không chắc)` : "");
}

// What the user is agreeing to, shown in the approval prompt: the whole command, or the path and first lines of a write.
export function formatApproval(call: ToolCall): string {
  const a = argsOf(call);
  if (call.function.name === "shell" && typeof a?.command === "string") return wrap(clean(a.command));
  if (call.function.name === "write" && typeof a?.path === "string") {
    const lines = String(a.content ?? "").replace(/\r?\n$/, "").split(/\r?\n/);
    const more = lines.length - 5;
    // clean THEN shorten: escaping makes text longer, so the width must be bounded after it
    return short(clean(a.path), W) + lines.slice(0, 5).map((l) => `\n    + ${short(clean(l), W)}`).join("") + (more > 0 ? `\n    (+${more} dòng)` : "");
  }
  return short(clean(call.function.arguments), 500);
}
