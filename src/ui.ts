// Helpers for the REPL (input routing, formatting). See docs/architecture.md §7.
// Everything here returns PLAIN text (no colour): styling is index.ts's job, so lengths and tests do not depend on a TTY.
// All of it is pure except the write and edit approvals (formatApproval): they ask the file system where the change would
// really land (realTargetIn, which follows links), because that is what the user is agreeing to.
import { realpathSync } from "node:fs";
import { relative } from "node:path";
import type { Approval } from "./agent.ts";
import type { ToolCall } from "./provider.ts";
import { cutAt, realTargetIn } from "./tools/guard.ts";

const W = 160; // max width of one displayed line
type Input =
  | { kind: "prompt"; text: string }
  | { kind: "steer"; text: string }
  | { kind: "followUp"; text: string }
  | { kind: "command"; name: "exit" | "model"; args: string };

const short = (s: string, n: number) => (s.length > n ? s.slice(0, cutAt(s, n - 1)) + "…" : s);

export function parseApproval(s: string): Approval | null {
  const a = s.trim().toLowerCase();
  if (a === "y" || a === "yes") return "yes";
  if (a === "n" || a === "no" || a === "") return "no"; // an empty answer must never run a tool
  if (a === "a" || a === "always") return "always";
  return null;
}

// A command is the WHOLE line and nothing else: "/exit", "/model" or "/model <one token>" (a model name like `org/m:tag`). Anything
// else that starts with a slash ("/tmp is full", "/model is returning 404, why?", "/exit now please") is text for the model:
// a sentence must never rename the model or quit the session.
export function routeInput(line: string, running: boolean): Input | null {
  const t = line.trim();
  if (!t) return null;
  if (t === "/exit") return { kind: "command", name: "exit", args: "" };
  const model = t.match(/^\/model(?:\s+(\S+))?$/);
  if (model) return { kind: "command", name: "model", args: model[1] ?? "" };
  if (!running) return { kind: "prompt", text: t };
  if (t.startsWith(">>")) {
    const text = t.slice(2).trim();
    return text ? { kind: "followUp", text } : null;
  }
  return { kind: "steer", text: t };
}

// A pasted block is one message: its lines are joined, and a block of several lines is never a command (only the whole
// line is, see routeInput), so a paste that happens to start with /exit is sent to the model.
export function routeBlock(lines: string[], running: boolean): Input | null {
  const text = lines.join("\n");
  const m = routeInput(text, running);
  return lines.length === 1 || m?.kind !== "command" ? m : { kind: running ? "steer" : "prompt", text: text.trim() };
}

const KEY_ARG: Record<string, string> = { shell: "command", read: "path", write: "path", edit: "path", search: "pattern" };

const argsOf = (call: ToolCall): any => {
  try {
    return JSON.parse(call.function.arguments);
  } catch {
    return undefined; // the model sent broken JSON: the agent reports it, the UI must not throw
  }
};

// Model and tool output reaches the terminal: a raw ESC or CR in it can rewrite what the user is asked to approve
// (`rm -rf ~ #<ESC>[2K<CR>bun test`), and invisible characters can hide or reorder it. Everything printed that came from
// the model or a tool goes through this. The rule is by Unicode property, not a list: every control (Cc), format (Cf),
// line/paragraph separator (Zl/Zp) and default-ignorable character is shown as a visible escape (`\x1b`, `\u{202e}`), CR as ␍,
// plus U+2800 (braille blank, drawn as nothing but not default-ignorable). Kept as they are: tab, newline, ZWJ/ZWNJ
// (U+200D/U+200C), which join letters and emoji, and VS16 (U+FE0F), which only selects emoji presentation (❤); none of
// them can reorder or hide text. The other variation selectors (U+FE00-FE0E, U+E0100-E01EF) are escaped. Ordinary
// unicode (🚀 日本) is untouched.
const BS = String.fromCharCode(92);
export const clean = (s: string) =>
  s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}]/gu, (c) => {
    const n = c.codePointAt(0)!;
    if (n === 9 || n === 10 || n === 0x200c || n === 0x200d || n === 0xfe0f) return c;
    if (n === 13) return "␍";
    return n < 0x100 ? `${BS}x${n.toString(16).padStart(2, "0")}` : `${BS}u{${n.toString(16)}}`;
  });

// clean THEN cut to the display width: escaping makes text longer, so the width has to be bounded after it. Only a raw prefix
// is cleaned: clean never shortens text, so n + 2 raw characters already give more than n output characters (enough for `short`
// to cut in the same place), and a huge line costs no more than a short one.
const shorten = (s: string, n: number) => short(clean(s.length > n + 2 ? s.slice(0, cutAt(s, n + 2)) : s), n);
const shortLine = (s: string) => shorten(s, W);

// Does this text already start with a newline, under any SGR the caller wrapped it in? The one blank row a block or a paragraph
// owes is then already in the text, so the writer must not add a second (index.ts line mode, term.ts's block gate).
export const startsWithNl = (s: string) => /^(?:\x1b\[[0-9;:?]*[@-~])*\n/.test(s);

// One line: clean, collapse whitespace, cut to W. Only a head of the argument is processed, because a huge command or path must
// cost no more than a short one. Collapsing can shrink the head, so it is widened until it is long enough on its own (more than
// W characters, so `short` cuts at the same place as on the whole text) or the whole argument has been used: same result as
// processing everything.
// `cwd` is the agent's own working directory (index.ts passes it). The default is the process cwd, which the harness never
// changes, so a caller that omits it still shows the real target instead of the path the model typed.
// The one argument a head shows: the key argument for the five tools; write and edit show the real target, not the string
// the model typed (`innocent/x` where `innocent` links to `.git/hooks` is a hook write); anything else shows its raw arguments.
function argText(call: ToolCall, cwd: string): string {
  const v = argsOf(call)?.[KEY_ARG[call.function.name] ?? ""];
  const target = call.function.name === "write" || call.function.name === "edit";
  return target && typeof v === "string" ? writeTarget(v, cwd) : typeof v === "string" ? v : call.function.arguments;
}
function oneLine(label: string, text: string): string {
  for (let n = W + 2; ; n *= 4) {
    const head = text.length > n ? text.slice(0, cutAt(text, n)) : text;
    const line = clean(`${label}${head}`).replace(/\s+/g, " ").trim();
    if (head === text || line.length > W) return short(line, W);
  }
}
// Old line-mode marker (§7 retired it for the block head); kept because the tool tests pin its shape.
export function formatToolStart(call: ToolCall, cwd = process.cwd()): string {
  return oneLine(`● ${call.function.name} `, argText(call, cwd));
}
// §7c block head: `$ command`, `read path`, `write real-target`, `edit real-target`, `search pattern`, else `name arguments`.
export function formatToolHead(call: ToolCall, cwd = process.cwd()): string {
  const name = call.function.name;
  const label = name === "shell" ? "$ " : name === "write" ? "write " : name === "edit" ? "edit " : name === "read" ? "read " : name === "search" ? "search " : `${name} `;
  return oneLine(label, argText(call, cwd));
}

// First 3 lines and the LAST one (clip() keeps the tail because the exit code / failure is there), with the hidden count between.
// An error starts with ✗ instead of └ so it differs even without colour (NO_COLOR, pipes, CI).
export function formatToolEnd(result: string, error: boolean): string {
  const lines = result.trimEnd().split(/\r?\n/);
  const hidden = lines.length - 4;
  // only the lines that are shown get cleaned (the result may be 30 KB); one hidden line costs as much room as its own marker,
  // so the marker appears from two hidden lines on
  const shown = hidden >= 2 ? [...lines.slice(0, 3).map(shortLine), `… (+${hidden} hidden lines)`, shortLine(lines.at(-1)!)] : lines.map(shortLine);
  // No block indent here: Term.block (and the line-mode block writer) adds the 2 columns to every row. Continuation lines
  // sit two columns in from the └/✗ so a multi-line result reads as one block.
  return `${error ? "✗" : "└"} ${shown.join("\n  ")}`;
}

// A command is shown whole, wrapped to W columns (cutting it would hide a tail the model chose), up to MAX_CMD_LINES lines;
// past that a marker says how many source lines are not shown (a partly shown one counts as hidden). Only a prefix is cleaned
// and wrapped: whenever s is longer than it, the prefix alone fills more than MAX_CMD_LINES lines, so the marker always fires
// and the rest of s is only scanned for newlines. A line is cut where cutAt allows, so never inside a surrogate pair.
const MAX_CMD_LINES = 20;
const CMD_PREFIX = MAX_CMD_LINES * (W + 1) + 40;
function wrap(s: string): string {
  // A trailing newline ENDS the last line, it does not start an empty one: counting that empty line hid a real line at
  // the cap (a 20-line command ending in \n reported "+1 hidden line" and showed 20 of 20).
  const end = s.endsWith("\n") ? s.length - 1 : s.length;
  const cut = end > CMD_PREFIX ? cutAt(s, CMD_PREFIX) : end;
  const src = clean(s.slice(0, cut)).split("\n");
  let total = src.length; // source lines of the whole text: the prefix may end mid-line, and its remainder only adds newlines
  for (let i = s.indexOf("\n", cut); i >= 0 && i < end; i = s.indexOf("\n", i + 1)) total++;
  const out: string[] = [];
  for (let i = 0; i < src.length; i++) {
    let line = src[i]!;
    do {
      if (out.length >= MAX_CMD_LINES) return `${out.join("\n")}\n… (+${total - i} hidden lines: command too long, deny if unsure)`;
      const n = line.length > W ? cutAt(line, W) : line.length;
      out.push(line.slice(0, n));
      line = line.slice(n);
    } while (line);
  }
  return out.join("\n");
}

// Where a write really lands, relative to the real cwd. Neither the path the model sent nor its lexical resolution is what the
// user must judge: a long prefix before `/../../.git/hooks/x` would be cut, and a link `innocent -> .git/hooks` makes
// `innocent/x` land in `.git/hooks/x`. realTargetIn is the safety check the tool itself runs, so display and check agree.
// Outside the cwd the tool refuses, so the raw path is shown with a note.
function writeTarget(p: string, cwd: string): string {
  try {
    return relative(realpathSync.native(cwd), realTargetIn(cwd, p)) || ".";
  } catch {
    return `${p}\n(outside the working directory or invalid: the tool will refuse)`;
  }
}

// The first `max` lines of a text and how many lines it has in all (a trailing newline does not start a line), found by
// scanning for newlines: nothing is split or cleaned beyond what is shown.
function firstLines(text: string, max: number) {
  const head: string[] = [];
  let total = 0;
  let from = 0;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) {
    if (head.length < max) head.push(text.slice(from, i).replace(/\r$/, ""));
    total++;
    from = i + 1;
  }
  if (from < text.length || total === 0) { // a last line without a newline, or the only line
    total++;
    if (head.length < max) head.push(text.slice(from));
  }
  return { head, total };
}

// The `-`/`+` rows of an edit approval (§8.2): at most 3 source lines per side, the hidden count right after them, one row
// per sign when a side is empty (the tool refuses an empty old_string, and an empty new_string deletes the match).
// A trailing newline ends the last line, it does not add an empty one (firstLines counts it that way).
const DIFF_LINES = 3;
function editLines(oldS: unknown, newS: unknown, indent: string): string[] {
  const side = (s: string, sign: string, empty: string) => {
    if (!s) return [`${indent}${sign} ${empty}`];
    const { head, total } = firstLines(s, DIFF_LINES);
    const rows = head.map((l) => `${indent}${sign} ${shortLine(l)}`);
    if (total > DIFF_LINES) rows.push(`${indent}(${sign}${total - DIFF_LINES} more lines)`);
    return rows;
  };
  const str = (v: unknown) => (typeof v === "string" ? v : ""); // a wrong type is shown as empty: the tool refuses it anyway
  return [...side(str(oldS), "-", "(empty: the tool will refuse)"), ...side(str(newS), "+", "(deletes the matched text)")];
}

// Rows for a tool block (§7c): every source line wrapped to `width` display columns, with no indent (the block writer adds the
// 2-column indent). A trailing newline ends the last row; it does not start an empty one.
const BLOCK_SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
export function blockRows(text: string, width: number): string[] {
  const w = Math.max(1, width);
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const rows: string[] = [];
  for (const line of lines) {
    let row = "";
    let used = 0;
    for (const g of BLOCK_SEG.segment(line)) {
      const s = g.segment === "\t" ? " " : g.segment; // a raw tab jumps to the next tab stop past the row; clean() keeps it
      const gw = Bun.stringWidth(s);
      if (used > 0 && used + gw > w) { rows.push(row); row = ""; used = 0; }
      row += s;
      used += gw;
    }
    rows.push(row);
  }
  return rows;
}

// §7c compact approval question: the tool and its main argument (write: the real target), one row, arg cut to 40 columns.
// `[a]lways` is offered only for a tool that may be remembered.
// Cut to n display columns (not code units: a CJK argument is two columns a glyph), with … as the last column.
const shortWidth = (s: string, n: number) => {
  const c = clean(s);
  if (Bun.stringWidth(c) <= n) return c;
  let out = "";
  let w = 0;
  for (const g of BLOCK_SEG.segment(c)) {
    const gw = Bun.stringWidth(g.segment);
    if (w + gw > n - 1) break;
    out += g.segment;
    w += gw;
  }
  return `${out}…`;
};
export function formatAsk(call: ToolCall, alwaysable: boolean, cwd = process.cwd()): string {
  const arg = shortWidth(argText(call, cwd).replace(/\s+/g, " ").trim(), 40);
  return `Allow ${call.function.name}: ${arg}?  [y]es [n]o${alwaysable ? " [a]lways" : ""}`;
}

// §7c approval block text: the argument appears ONCE. shell: `$ ` + the whole wrapped command (no short repeat); write:
// `write <real target>` (wrapped by the block writer, never cut) then the `+` lines; edit: `edit <real target>` then the
// `-` and `+` lines; other tools: the head alone, args cut 500.
// `cwd` must be the agent's own working directory: the approval and the write tool resolve the path against the same one.
export function formatApprovalBlock(call: ToolCall, cwd = process.cwd()): string {
  const a = argsOf(call);
  if (call.function.name === "shell" && typeof a?.command === "string") return `$ ${wrap(a.command)}`;
  if (call.function.name === "write" && typeof a?.path === "string") {
    const { head, total } = firstLines(String(a.content ?? ""), 5);
    return `write ${clean(writeTarget(a.path, cwd))}` + head.map((l) => `\n  + ${shortLine(l)}`).join("") + (total > 5 ? `\n  (+${total - 5} more lines)` : "");
  }
  if (call.function.name === "edit" && typeof a?.path === "string")
    return `edit ${clean(writeTarget(a.path, cwd))}\n${editLines(a.old_string, a.new_string, "  ").join("\n")}`;
  return short(clean(`${call.function.name} ${argText(call, cwd)}`).replace(/\s+/g, " ").trim(), 500);
}

// What the user is agreeing to, shown in the approval prompt: the whole command, or the real target and first lines of a
// write / the `-`/`+` lines of an edit. `cwd` must be the agent's own working directory: the approval and the write tool
// resolve the path against the same one.
export function formatApproval(call: ToolCall, cwd: string): string {
  const a = argsOf(call);
  if (call.function.name === "shell" && typeof a?.command === "string") return wrap(a.command);
  if (call.function.name === "write" && typeof a?.path === "string") {
    const { head, total } = firstLines(String(a.content ?? ""), 5);
    return wrap(writeTarget(a.path, cwd)) + head.map((l) => `\n    + ${shortLine(l)}`).join("") + (total > 5 ? `\n    (+${total - 5} more lines)` : "");
  }
  if (call.function.name === "edit" && typeof a?.path === "string")
    return wrap(writeTarget(a.path, cwd)) + "\n" + editLines(a.old_string, a.new_string, "    ").join("\n");
  return shorten(call.function.arguments, 500);
}
