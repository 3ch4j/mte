// Streaming Markdown for assistant replies. See docs/architecture.md §7c.
// Line-buffered: text is emitted one finished line at a time (code fences included), and every line is cleaned with
// clean() BEFORE any trusted SGR byte is added, so model text can never inject a control sequence.
import { clean } from "./ui.ts";
import { accent, bold, bright, dim, divider, italic } from "./theme.ts";

// Per-line output. `code` is the fence/code-line state that must carry to the next line; `skip` means the row is a
// fence delimiter and is not printed at all (the code block itself is the visible content). `fence` carries the opening
// delimiter (character and length), so only that kind can close it.
export type MdFence = { ch: "`" | "~"; len: number };
export type MdLine = { text: string; code: boolean; skip?: boolean; fence?: MdFence };

const FENCE = /^\s*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})\s*$/;
const fenceOf = (m: RegExpExecArray): MdFence => ({ ch: m[1]![0] as "`" | "~", len: m[1]!.length });
const opensFence = (text: string) => {
  const m = FENCE.exec(text);
  return m ? fenceOf(m) : undefined;
};
const closesFence = (text: string, f: MdFence) => {
  const m = FENCE_CLOSE.exec(text);
  return Boolean(m && m[1]![0] === f.ch && m[1]!.length >= f.len);
};
const RULE = /^\s{0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const UL = /^(\s*)[-*+]\s+(.*)$/;
const OL = /^(\s*)(\d+[.)])\s+(.*)$/;

// Inline markup on an already cleaned line: `code`, **bold**, *italic*. A delimiter with no partner stays literal, so
// ordinary prose is never eaten. The escapes added here are the only SGR bytes the caller will see.
function inline(text: string, color: boolean): string {
  let out = "";
  for (let i = 0; i < text.length; ) {
    const ch = text[i]!;
    if (ch === "`") {
      let n = 0;
      while (text[i + n] === "`") n++;
      const mark = "`".repeat(n);
      const end = text.indexOf(mark, i + n);
      if (end > i) {
        out += bright(text.slice(i + n, end), color);
        i = end + n;
        continue;
      }
    }
    if (text.startsWith("**", i)) {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        out += bold(text.slice(i + 2, end), color);
        i = end + 2;
        continue;
      }
    }
    if (ch === "*" && text[i - 1] !== "*" && text[i + 1] !== "*" && text[i + 1] !== undefined && !/\s/.test(text[i + 1]!)) {
      // An opener needs non-space after it; a closer needs non-space before it and may not be one half of a ** pair.
      let end = text.indexOf("*", i + 2);
      while (end > i + 1 && (text[end - 1] === "*" || text[end + 1] === "*" || /\s/.test(text[end - 1]!))) end = text.indexOf("*", end + 1);
      if (end > i + 1) {
        out += italic(text.slice(i + 1, end), color);
        i = end + 1;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

// One source line (no trailing newline) rendered for the terminal. `inCode` says the previous line opened a fence.
// clean() runs first; every branch then adds only palette escapes.
export function renderMarkdownLine(
  line: string,
  o: { color?: boolean; inCode?: boolean; fence?: MdFence; cols?: number } = {},
): MdLine {
  const color = o.color ?? true;
  const text = clean(line);
  if (o.inCode) {
    if (o.fence ? closesFence(text, o.fence) : opensFence(text)) return { text: "", code: false, skip: true }; // closing fence
    return { text: `  ${dim("│", color)} ${bright(text, color)}`, code: true, fence: o.fence };
  }
  const fence = opensFence(text);
  if (fence) return { text: "", code: true, skip: true, fence }; // opening fence
  if (!text.trim()) return { text: "", code: false };
  if (RULE.test(text)) return { text: divider("─".repeat(Math.max(3, o.cols ?? 80)), color), code: false };
  const h = HEADING.exec(text);
  if (h) return { text: bold(bright(h[2]!, color), color), code: false };
  const q = QUOTE.exec(text);
  if (q) return { text: `${dim("│", color)} ${inline(q[1]!, color)}`, code: false };
  const ul = UL.exec(text);
  if (ul) return { text: `${ul[1]}${accent("•", color)} ${inline(ul[2]!, color)}`, code: false };
  const ol = OL.exec(text);
  if (ol) return { text: `${ol[1]}${accent(ol[2]!, color)} ${inline(ol[3]!, color)}`, code: false };
  return { text: inline(text, color), code: false };
}

// Line-buffered stream: hold bytes until a line is complete. A trailing CR waits for the LF that may arrive in the next
// delta (CRLF split across deltas stays one line break), and a trailing high surrogate waits for its pair (a split
// emoji stays whole). flush() writes the incomplete line and closes an unclosed fence; every row it emits is
// self-contained (line-local reset), so no SGR can leak past the end of the block.
export function createMarkdownStream(o: { color?: boolean; cols?: number } = {}) {
  const color = o.color ?? true;
  const cols = o.cols ?? 80;
  let buf = ""; // the current, unfinished line (no newline)
  let held = ""; // a trailing CR or high surrogate that the next delta may complete
  let fence: MdFence | undefined;

  // `complete` is a line that ended with LF: only there is a trailing CR the other half of CRLF. A CR that ends the
  // whole stream is real text and clean() shows it as ␍.
  const render = (line: string, complete: boolean) => {
    const src = complete && line.endsWith("\r") ? line.slice(0, -1) : line;
    const r = renderMarkdownLine(src, { color, inCode: fence !== undefined, fence, cols });
    fence = r.code ? r.fence : undefined;
    return r.skip ? "" : r.text + "\n";
  };

  const push = (delta: string) => {
    if (!delta) return "";
    let s = held + delta;
    held = "";
    // A lone CR at the end may be the first half of CRLF: hold it. A high surrogate may be half an emoji: hold it too.
    if (s.endsWith("\r")) {
      held = "\r";
      s = s.slice(0, -1);
    } else if (s.length && /[\uD800-\uDBFF]$/.test(s)) {
      held = s.slice(-1);
      s = s.slice(0, -1);
    }
    buf += s;
    let out = "";
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      out += render(line, true);
    }
    return out;
  };

  const flush = () => {
    let out = "";
    if (held) {
      buf += held;
      held = "";
    }
    if (buf) {
      out += render(buf, false);
      buf = "";
    }
    fence = undefined; // an unclosed fence ends with the turn; every emitted row already ends with its own reset
    return out;
  };

  return { push, flush };
}
