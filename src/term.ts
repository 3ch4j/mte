// The TTY screen: a scroll region on top, a prompt bar pinned to the bottom, and raw-mode line editing.
// See docs/architecture.md §7b. The key parser, the editor and the bar renderer are pure; createTerm owns the real screen.
// Everything the harness prints in this mode goes through one write path (Term.write), never straight to stdout.
import { clean } from "./ui.ts";

const ESC = "\x1b[";
const SGR = /(\x1b\[[0-9;:?]*[@-~])/; // a colour/mode sequence (styleText): no columns, goes through untouched
const FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (s: string) => [...SEG.segment(s)];
const width = (s: string) => Bun.stringWidth(s);

export type Key =
  | { kind: "text" | "paste"; text: string }
  | { kind: "enter" | "backspace" | "delete" | "left" | "right" | "up" | "down" | "home" | "end" | "ctrlC" | "ctrlD" };

export type Editor = { text: string; cursor: number; history: string[] };

// Where an unfinished history walk parked the draft is kept on a symbol, so the state's shape stays { text, cursor, history }.
const NAV = Symbol("nav");
type Nav = { i: number; draft: string };
const navOf = (s: Editor): Nav | undefined => (s as unknown as Record<symbol, Nav | undefined>)[NAV];
const state = (text: string, cursor: number, history: string[], nav?: Nav): Editor => {
  const e = { text, cursor, history } as Editor & Record<symbol, Nav | undefined>;
  if (nav) e[NAV] = nav;
  return e;
};

export function initEditor(): Editor {
  return { text: "", cursor: 0, history: [] };
}

// The caller decodes bytes with TextDecoder({ stream: true }), so a multi-byte character is never cut here. A key sequence
// (or a paste) that is still incomplete is returned in `rest` and prepended to the next chunk.
const SIMPLE: Record<string, Key["kind"]> = {
  "\r": "enter", "\n": "enter", "\x7f": "backspace", "\b": "backspace",
  "\x01": "home", "\x05": "end", "\x03": "ctrlC", "\x04": "ctrlD",
};
const CSI: Record<string, Key["kind"]> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };
const TILDE: Record<string, Key["kind"]> = { "1": "home", "3": "delete", "4": "end" };

function escape(text: string, i: number): { key?: Key; len: number; rest?: true } {
  const c1 = text[i + 1];
  if (c1 === undefined) return { len: 0, rest: true };
  if (c1 === "[") {
    if (text.startsWith("\x1b[200~", i)) { // bracketed paste: one block, CRLF and CR become LF, control bytes are text
      const body = text.slice(i + 6);
      const end = body.indexOf("\x1b[201~");
      if (end < 0) return { len: 0, rest: true }; // an unfinished paste waits whole
      return { key: { kind: "paste", text: body.slice(0, end).replace(/\r\n?/g, "\n") }, len: 6 + end + 6 };
    }
    let j = i + 2; // the sequence ends at a final byte 0x40-0x7e; anything else is a parameter or intermediate
    while (j < text.length && !(text[j]! >= "@" && text[j]! <= "~")) j++;
    if (j >= text.length) return { len: 0, rest: true };
    const params = text.slice(i + 2, j);
    const fin = text[j]!;
    const kind = fin === "~" ? TILDE[params] : params === "" ? CSI[fin] : undefined; // arrows with modifiers are not ours
    return { key: kind ? ({ kind } as Key) : undefined, len: j - i + 1 };
  }
  if (c1 === "O") {
    const c2 = text[i + 2];
    if (c2 === undefined) return { len: 0, rest: true };
    const kind = CSI[c2];
    return { key: kind ? ({ kind } as Key) : undefined, len: 3 };
  }
  return { len: 2 }; // ESC x we do not know: dropped, never typed
}

export function parseKeys(text: string): { events: Key[]; rest: string } {
  const events: Key[] = [];
  let run = "";
  const flush = () => { if (run) { events.push({ kind: "text", text: run }); run = ""; } };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\x1b") {
      const e = escape(text, i);
      if (e.rest) { flush(); return { events, rest: text.slice(i) }; }
      flush();
      if (e.key) events.push(e.key);
      i += e.len;
      continue;
    }
    const kind = SIMPLE[ch];
    if (kind) { flush(); events.push({ kind } as Key); i++; continue; }
    if (ch < " ") { i++; continue; } // an unmapped control byte is not text
    run += ch;
    i++;
  }
  flush();
  return { events, rest: "" };
}

// Cursor moves and deletes go by grapheme cluster: a combining accent, a ZWJ emoji family or a Vietnamese letter is one step.
const bounds = (text: string) => graphemes(text).map((g) => ({ start: g.index, end: g.index + g.segment.length }));
const at = (text: string, cursor: number, end: boolean) => {
  for (const b of bounds(text)) if ((end ? b.end : b.start) === cursor) return b;
  return undefined;
};

export function edit(s: Editor, k: Key): { state: Editor; submit?: string } {
  const keep = navOf(s);
  switch (k.kind) {
    case "text":
    case "paste":
      return { state: state(s.text.slice(0, s.cursor) + k.text + s.text.slice(s.cursor), s.cursor + k.text.length, s.history, keep) };
    case "enter": { // the caller decides what an empty line means; an empty line is never history
      const history = s.text && s.text !== s.history.at(-1) ? [...s.history, s.text] : s.history;
      return { state: state("", 0, history), submit: s.text };
    }
    case "backspace": {
      const b = at(s.text, s.cursor, true);
      return b ? { state: state(s.text.slice(0, b.start) + s.text.slice(s.cursor), b.start, s.history, keep) } : { state: s };
    }
    case "delete": {
      const b = at(s.text, s.cursor, false);
      return b ? { state: state(s.text.slice(0, s.cursor) + s.text.slice(b.end), s.cursor, s.history, keep) } : { state: s };
    }
    case "left": {
      const b = at(s.text, s.cursor, true);
      return b ? { state: state(s.text, b.start, s.history, keep) } : { state: s };
    }
    case "right": {
      const b = at(s.text, s.cursor, false);
      return b ? { state: state(s.text, b.end, s.history, keep) } : { state: s };
    }
    case "home":
      return s.cursor ? { state: state(s.text, 0, s.history, keep) } : { state: s };
    case "end":
      return s.cursor < s.text.length ? { state: state(s.text, s.text.length, s.history, keep) } : { state: s };
    case "up": { // ↑ walks back; from a fresh line it first parks what was being typed
      if (!s.history.length) return { state: s };
      const i = keep ? Math.max(0, keep.i - 1) : s.history.length - 1;
      const text = s.history[i]!;
      return { state: state(text, text.length, s.history, { i, draft: keep?.draft ?? s.text }) };
    }
    case "down": { // ↓ past the newest entry gives the draft back
      if (!keep || keep.i >= s.history.length) return { state: s };
      const i = keep.i + 1;
      const text = i < s.history.length ? s.history[i]! : keep.draft;
      return { state: state(text, text.length, s.history, { i, draft: keep.draft }) };
    }
    case "ctrlC":
    case "ctrlD":
      return { state: s }; // the caller acts on these; the editor does not change
  }
}

// The first n display columns of a string, and its last n (used to cut a long cwd and a wide prefix).
function clip(s: string, n: number) {
  let out = "";
  let w = 0;
  for (const g of SEG.segment(s)) {
    const gw = width(g.segment);
    if (w + gw > n) break;
    out += g.segment;
    w += gw;
  }
  return out;
}
function tail(s: string, n: number) {
  const parts = graphemes(s);
  let out = "";
  let w = 0;
  for (let i = parts.length - 1; i >= 0 && w < n; i--) {
    const gw = width(parts[i]!.segment);
    if (w + gw > n) break;
    out = parts[i]!.segment + out;
    w += gw;
  }
  return out;
}

// lines: top rule, the input rows (1..5, cursor always visible), bottom rule, status row. `rows` is the whole screen, and the
// bar never takes the last scroll row: lines.length <= rows - 1.
export function renderBar(s: Editor, o: { cols: number; rows: number; busy: boolean; frame: number; model: string; cwd: string; ask?: string }) {
  const cols = Math.max(4, o.cols);
  const rows = Math.max(3, o.rows);
  const prefix = clip(o.ask !== undefined ? clean(o.ask) : "› ", cols);
  const pad = " ".repeat(Math.min(2, cols - 1));
  const padW = width(pad);
  const text: string[] = [prefix];
  let row = 0;
  let used = width(prefix);
  let cur: { row: number; col: number } | undefined;
  for (const g of SEG.segment(s.text)) {
    if (g.index === s.cursor) cur = { row, col: used };
    if (g.segment === "\n") {
      text.push(pad);
      row++;
      used = padW;
      continue;
    }
    const piece = clean(g.segment).replace(/\t/g, " ");
    const w = width(piece);
    if (used + w > cols) {
      if (used > padW) { text.push(pad); row++; used = padW; }
      if (used + w > cols) continue; // wider than a whole row (a few columns wide): not shown, and never wider than cols
    }
    text[row] = text[row]! + piece;
    used += w;
  }
  cur ??= { row, col: used };
  const rules = rows - 1 >= 4;
  const maxIn = Math.min(5, Math.max(1, rows - 1 - (rules ? 3 : 1)));
  const first = Math.max(0, Math.min(cur.row, text.length - maxIn));
  const lines = rules ? ["─".repeat(cols)] : [];
  for (let i = 0; i < maxIn && first + i < text.length; i++) lines.push(text[first + i]!);
  if (rules) lines.push("─".repeat(cols));
  const head = `${o.busy ? `${FRAMES[((o.frame % 10) + 10) % 10]} đang chạy` : "rảnh"} · ${clean(o.model)} · `;
  const cwd = clean(o.cwd);
  const room = cols - width(head);
  lines.push(width(head) >= cols ? clip(head, cols) : width(cwd) <= room ? head + cwd : room >= 2 ? head + "…" + tail(cwd, room - 1) : clip(head, cols));
  return { lines, cursor: { row: (rules ? 1 : 0) + cur.row - first, col: Math.min(cur.col, cols - 1) } };
}

export type Term = {
  write(s: string): void;
  read(): Promise<string | undefined>;
  setBusy(busy: boolean): void;
  setModel(model: string): void;
  ask(q: string | undefined): void;
  close(): void;
};

// A TTY with a usable screen; NO_TUI=1 is the way out when a terminal draws the bar wrong.
export const isTui = () => Boolean(process.stdin.isTTY && process.stdout.isTTY) && process.env.NO_TUI !== "1";

// The screen itself. Everything written here is one string per call: positioning, the bar and the cursor are moved with
// absolute escape sequences, and output always starts at the bottom row of the scroll region (bar top - 1).
export function createTerm(o: { model: string; cwd: string; onCtrlC: () => void; onExit: () => void }): Term {
  let ed = initEditor();
  let askText: string | undefined;
  let busy = false;
  let model = o.model;
  let frame = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let keys = ""; // an incomplete key sequence carried to the next chunk
  let barTop = 0; // first row of the bar; 0 before the first draw
  let col = 0; // output cursor column on the bar's row above (col == cols: the row is full, break first)
  let cur = { row: 0, col: 0 }; // the bar cursor position from the last draw
  let closed = false;
  let eof = false;
  const queued: string[] = [];
  const waiting: ((v: string | undefined) => void)[] = [];
  const decoder = new TextDecoder();
  const raw = (s: string) => { if (s) process.stdout.write(s); };
  const size = () => ({ cols: Math.max(4, process.stdout.columns ?? 80), rows: Math.max(3, process.stdout.rows ?? 24) });
  const barPos = () => `${ESC}${barTop + cur.row};${cur.col + 1}H`;

  function draw() {
    const { cols, rows } = size();
    const { lines, cursor } = renderBar(ed, { cols, rows, busy, frame, model, cwd: o.cwd, ask: askText });
    const top = rows - lines.length + 1;
    let s = "";
    if (barTop > 0 && top !== barTop) {
      if (top > barTop) for (let r = barTop; r < top; r++) s += `${ESC}${r};1H${ESC}2K`; // shorter bar: wipe the vacated rows
      else s += `${ESC}${barTop - 1};1H` + "\n".repeat(barTop - top); // taller bar: the last output line stays above it
      col = 0; // the bar changed height: never resume an output line mid-column
    }
    s += `${ESC}1;${top - 1}r`; // the scroll region
    lines.forEach((line, i) => { s += `${ESC}${top + i};1H${ESC}2K${line}`; });
    cur = cursor;
    barTop = top;
    raw(s + barPos());
  }

  const write = (s: string) => {
    if (closed || !s) return;
    const { cols } = size();
    const bottom = barTop - 1;
    let out = "";
    if (bottom > 0) out += `${ESC}${bottom};${Math.min(col, cols - 1) + 1}H`;
    if (col >= cols) { // the previous line filled the row: break now, never leave a pending wrap
      out += "\r\n";
      col = 0;
      if (s.startsWith("\n")) s = s.slice(1); // the break this newline would have made is already done
    }
    for (const part of s.split(SGR)) {
      if (!part) continue;
      if (SGR.test(part)) { out += part; continue; } // colour takes no columns: counting it would wrap coloured lines early
      for (const g of SEG.segment(part)) {
        if (g.segment === "\n") { out += "\r\n"; col = 0; continue; } // raw mode has no ONLCR: a line break needs its CR
        if (g.segment === "\t") { // a tab jumps to the next stop, clamped at the last column; the count must follow
          out += "\t";
          col = Math.min(cols - 1, (Math.floor(col / 8) + 1) * 8);
          continue;
        }
        const w = width(g.segment);
        if (w > 0 && col + w > cols) { out += "\r\n"; col = 0; }
        out += g.segment;
        col += w;
      }
    }
    raw(bottom > 0 ? out + barPos() : out);
  };

  function submit(text: string) {
    const w = waiting.shift();
    if (w) w(text); else queued.push(text);
  }

  function onData(chunk: Uint8Array) {
    const { events, rest } = parseKeys(keys + decoder.decode(chunk, { stream: true }));
    keys = rest;
    let changed = false;
    for (const k of events) {
      if (k.kind === "ctrlC") { o.onCtrlC(); continue; }
      if (k.kind === "ctrlD") { // only on an empty bar; while a turn runs it does nothing (Ctrl+C stops the turn)
        if (!ed.text && !busy) o.onExit();
        continue;
      }
      const r = edit(ed, k);
      ed = r.state;
      changed = true;
      if (r.submit !== undefined) submit(r.submit);
    }
    if (changed) draw();
  }

  const onEnd = () => {
    eof = true;
    for (const w of waiting.splice(0)) w(undefined);
  };
  const onResize = () => {
    let wipe = "";
    if (barTop > 0) { // a taller window would leave the old bar in the middle of the screen: wipe it from its top down
      for (let r = barTop; r <= size().rows; r++) wipe += `${ESC}${r};1H${ESC}2K`;
      raw(wipe);
    }
    barTop = 0;
    col = 0;
    draw();
  };
  // Every way out (a normal exit, Ctrl+C, Ctrl+D, EOF, SIGTERM, a crash) lands here: the terminal goes back as it was.
  const restore = () => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    process.stdin.off("data", onData);
    process.stdin.off("end", onEnd);
    process.stdout.off("resize", onResize);
    try { process.stdin.setRawMode?.(false); } catch { /* the tty is already gone */ }
    raw(`${ESC}r${ESC}?2004l${ESC}?25h${ESC}${size().rows};1H\n`);
  };

  const spin = () => { frame++; draw(); };
  const setBusy = (b: boolean) => {
    busy = b;
    if (b && !timer) timer = setInterval(spin, 100); // at most 10 frames a second; nothing runs while idle
    else if (!b && timer) { clearInterval(timer); timer = undefined; }
    draw();
  };

  process.stdin.setRawMode?.(true);
  process.stdin.on("data", onData);
  process.stdin.on("end", onEnd);
  process.stdout.on("resize", onResize);
  process.on("exit", restore);
  raw(`${ESC}?2004h`); // bracketed paste: a paste reaches the bar as one block
  draw();

  return {
    write,
    read: () => (eof ? Promise.resolve(undefined) : queued.length ? Promise.resolve(queued.shift()) : new Promise((res) => waiting.push(res))),
    setBusy,
    setModel: (m: string) => { model = m; draw(); },
    ask: (q: string | undefined) => { askText = q; draw(); },
    close: restore,
  };
}
