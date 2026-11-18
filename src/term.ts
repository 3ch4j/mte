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
const OPEN = "\x1b[200~"; // bracketed paste: its start...
const CLOSE = "\x1b[201~"; // ...and its end
// A paste whose end never arrives is text after this much: a broken terminal must not lock the bar (and hold memory) forever.
// Real pastes are unaffected, because only an UNTERMINATED one ever grows past it.
const PASTE_MAX = 1 << 20;
const pasteText = (body: string) => body.replace(/\r\n?/g, "\n"); // CRLF and CR become LF
const flat = (s: string) => s.replace(/[\t\n]/g, " "); // nothing in the bar may break its own layout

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
const TILDE: Record<string, Key["kind"]> = { "1": "home", "3": "delete", "4": "end", "7": "home", "8": "end" }; // 7/8: rxvt

function escape(text: string, i: number): { key?: Key; len: number; rest?: true } {
  const c1 = text[i + 1];
  if (c1 === undefined) return { len: 0, rest: true };
  if (c1 === "\x1b") return { len: 1 }; // ESC ESC: the first is a lone Escape, the second starts a new sequence
  if (c1 === "[") {
    if (text.startsWith(OPEN, i)) { // bracketed paste: one block, CRLF and CR become LF, control bytes are text
      const body = text.slice(i + OPEN.length);
      const end = body.indexOf(CLOSE);
      if (end < 0) {
        if (body.length <= PASTE_MAX) return { len: 0, rest: true }; // an unfinished paste waits whole...
        return { key: { kind: "paste", text: pasteText(body) }, len: text.length }; // ...up to the cap: then it is text
      }
      return { key: { kind: "paste", text: pasteText(body.slice(0, end)) }, len: OPEN.length + end + CLOSE.length };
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
  // ESC then a control byte: a terminal batches keys into one chunk, so this is Esc pressed on its own and then that key.
  // The byte must stay a key of its own (Ctrl+C right after Esc must never be lost); only the ESC is dropped.
  if (c1 < " " || c1 === "\x7f") return { len: 1 };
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
    if (ch < " " && ch !== "\t") { i++; continue; } // an unmapped control byte is not text (a typed Tab is, as in a paste)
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
// Inserting next to a grapheme can merge two of them (a base and its accent, a ZWJ pair): the cursor snaps forward to the end of
// what it just made, because a cursor in the middle of a grapheme has no step left and no key would do anything. Only a window
// around the cursor is segmented, so a huge draft costs nothing here.
const snap = (text: string, cursor: number) => {
  const from = Math.max(0, cursor - 32);
  const off = cursor - from;
  for (const b of bounds(text.slice(from, Math.min(text.length, cursor + 32)))) if (b.start < off && off < b.end) return from + b.end;
  return cursor;
};

export function edit(s: Editor, k: Key): { state: Editor; submit?: string } {
  const keep = navOf(s);
  switch (k.kind) {
    case "text":
    case "paste": {
      const text = s.text.slice(0, s.cursor) + k.text + s.text.slice(s.cursor);
      return { state: state(text, snap(text, s.cursor + k.text.length), s.history, keep) };
    }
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

// The status row: spinner (or "rảnh"), model, cwd. Its own function because the spinner only redraws this row.
function statusLine(o: { cols: number; busy: boolean; frame: number; model: string; cwd: string }) {
  const cols = Math.max(4, o.cols);
  const head = `${o.busy ? `${FRAMES[((o.frame % 10) + 10) % 10]} đang chạy` : "rảnh"} · ${flat(clean(o.model))} · `;
  const cwd = flat(clean(o.cwd));
  const room = cols - width(head);
  return width(head) >= cols ? clip(head, cols) : width(cwd) <= room ? head + cwd : room >= 2 ? head + "…" + tail(cwd, room - 1) : clip(head, cols);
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
    if (g.segment === "\n") {
      if (g.index === s.cursor) cur = { row, col: used }; // a cursor before a newline stays at the end of the line above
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
    if (g.index === s.cursor) cur = { row, col: used }; // after the break: a cursor at a wrap belongs to the row below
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
  lines.push(statusLine({ cols, busy: o.busy, frame: o.frame, model: o.model, cwd: o.cwd }));
  return { lines, cursor: { row: (rules ? 1 : 0) + cur.row - first, col: Math.min(cur.col, cols - 1) } };
}

export type Term = {
  write(s: string): void;
  writeLine(s: string): void; // command output: on a line of its own, even when a streamed answer ended mid-line
  send(text: string): void; // a line typed before the bar existed: taken in as if it had been submitted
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
  let escTimer: ReturnType<typeof setTimeout> | undefined; // a lone ESC is the Escape key once nothing follows it
  let keys = ""; // an incomplete key sequence carried to the next chunk
  let paste: { body: string; at: number } | undefined; // an open bracketed paste: its body, and how much of it was searched
  let held = ""; // the tail grapheme of the last delta, which the next one may still join (a ZWJ family, a flag)
  let stash: Editor | undefined; // the draft set aside while the bar answers an approval question
  let barTop = 0; // first row of the bar; 0 before the first draw and right after a resize
  let barRows = 0; // how many rows the bar took last time: the exit wipe needs them
  let started = false; // the screen was scrolled once to make room for the bar
  let col = 0; // output cursor column on the bar's row above (col == cols: the row is full, break first)
  let cur = { row: 0, col: 0 }; // the bar cursor position from the last draw
  let memo: { text: string; cursor: number; ask: string | undefined; cols: number; rows: number; lines: string[]; at: { row: number; col: number } } | undefined;
  let closed = false;
  let eof = false;
  const queued: string[] = [];
  const waiting: ((v: string | undefined) => void)[] = [];
  const decoder = new TextDecoder();
  const raw = (s: string) => { if (s) process.stdout.write(s); };
  const size = () => ({ cols: Math.max(4, process.stdout.columns ?? 80), rows: Math.max(3, process.stdout.rows ?? 24) });
  const barPos = () => `${ESC}${barTop + cur.row};${cur.col + 1}H`;

  function draw() {
    if (closed) return;
    const { cols, rows } = size();
    // A spinner frame changes only the status row: the input rows are re-rendered only when the editor, the size or the
    // question changed (a 1 MB draft costs more than a spinner cycle).
    if (!(memo && memo.text === ed.text && memo.cursor === ed.cursor && memo.ask === askText && memo.cols === cols && memo.rows === rows)) {
      const { lines, cursor } = renderBar(ed, { cols, rows, busy, frame, model, cwd: o.cwd, ask: askText });
      memo = { text: ed.text, cursor: ed.cursor, ask: askText, cols, rows, lines, at: cursor };
    }
    const m = memo;
    const lines = [...m.lines.slice(0, -1), statusLine({ cols, busy, frame, model, cwd: o.cwd })];
    const top = rows - lines.length + 1;
    let s = "";
    if (!barTop) {
      // The first draw must not eat what the shell left on screen: a bar's worth of lines pushes it up, still in scrollback.
      // After a resize the old bar was already wiped, so nothing moves.
      if (!started) { s += `${ESC}${rows};1H` + "\n".repeat(lines.length); started = true; }
    } else if (top !== barTop) {
      if (top < barTop) s += `${ESC}${barTop - 1};1H` + "\n".repeat(barTop - top); // taller bar: the last output line stays above it
      col = 0; // the bar changed height: never resume an output line mid-column
    }
    s += `${ESC}1;${top - 1}r`; // the scroll region
    // A shorter bar hands rows back to the scroll area: its content scrolls down to sit on the bar again, never leaving a gap.
    // (This one runs on the NEW region, so what falls off is the blank rows the bar just left, not the newest output.)
    if (barTop && top > barTop) s += `${ESC}${top - barTop}T`;
    lines.forEach((line, i) => { s += `${ESC}${top + i};1H${ESC}2K${line}`; });
    cur = m.at;
    barTop = top;
    barRows = lines.length;
    raw(s + barPos());
  }

  // A spinner frame redraws the status row alone: the input rows are the same, and rewriting the whole bar ten times a
  // second flickers on a big draft and repaints every row over SSH. Everything else goes through draw().
  function drawStatus() {
    if (closed || !barTop) return;
    const { cols } = size();
    raw(`${ESC}${barTop + barRows - 1};1H${ESC}2K` + statusLine({ cols, busy, frame, model, cwd: o.cwd }) + barPos());
  }

  // Everything written here is already clean text: the caller holds a trailing CR for its LF and clean() shows a bare CR as ␍,
  // so no CR reaches this loop. A CR here would move the real cursor to column 0 while col keeps counting: if a caller ever
  // sends one, it must reset col (raw mode has no ONLCR and no CR handling below).
  const write = (s: string) => {
    if (closed || (!s && !held)) return;
    const h = held;
    held = "";
    s = h + s;
    // A grapheme can be cut between two deltas (an emoji family, a base and its VS16): its tail waits for the rest, so col
    // counts the joined grapheme once. It is shown as soon as the next write does not extend it (see write("")).
    const tail = graphemes(s.length > 32 ? s.slice(-32) : s).at(-1)?.segment ?? "";
    if (tail !== h && /[\u200d\ufe0f]$/u.test(tail)) {
      held = tail;
      s = s.slice(0, s.length - tail.length);
    }
    if (!s) return;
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
    let text = keys + decoder.decode(chunk, { stream: true });
    keys = "";
    if (escTimer) { clearTimeout(escTimer); escTimer = undefined; }
    const events: Key[] = [];
    if (paste) { // an open paste is searched where it stopped last time, never from its start again
      const body = paste.body + text;
      const end = body.indexOf(CLOSE, Math.max(0, paste.at - (CLOSE.length - 1))); // its end marker can be split too
      if (end < 0 && body.length <= PASTE_MAX) { paste = { body, at: body.length }; return; }
      events.push({ kind: "paste", text: pasteText(end < 0 ? body : body.slice(0, end)) });
      text = end < 0 ? "" : body.slice(end + CLOSE.length);
      paste = undefined;
    }
    const r = parseKeys(text);
    events.push(...r.events);
    keys = r.rest;
    if (keys.startsWith(OPEN)) { // a long paste is held here: leaving it in `keys` would re-scan it on every chunk
      paste = { body: keys.slice(OPEN.length), at: keys.length - OPEN.length };
      keys = "";
    } else if (keys === "\x1b") escTimer = setTimeout(() => { escTimer = undefined; keys = ""; }, 50); // a lone Esc waits briefly, never forever
    let changed = false;
    for (const k of events) {
      if (k.kind === "ctrlC") { o.onCtrlC(); continue; }
      if (k.kind === "ctrlD") { // only on an empty bar; while a turn runs it does nothing (Ctrl+C stops the turn)
        if (!ed.text && !busy) o.onExit();
        continue;
      }
      const was = ed;
      const r = edit(ed, k);
      // an answer to an approval question is not a command: ↑ must not offer it again
      ed = askText !== undefined && r.submit !== undefined ? state("", 0, was.history) : r.state;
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
    if (escTimer) clearTimeout(escTimer);
    escTimer = undefined;
    process.stdin.off("data", onData);
    process.stdin.off("end", onEnd);
    process.stdout.off("resize", onResize);
    try { process.stdin.setRawMode?.(false); } catch { /* the tty is already gone */ }
    // the dead bar's rows are wiped, so the shell prompt never lands under a stale copy of it
    let wipe = "";
    for (let r = barTop; r > 0 && r < barTop + barRows; r++) wipe += `${ESC}${r};1H${ESC}2K`;
    raw(`${wipe}${ESC}r${ESC}?2004l${ESC}?25h${ESC}${size().rows};1H\n`);
  };

  const spin = () => { frame++; drawStatus(); };
  const setBusy = (b: boolean) => {
    busy = b;
    if (b && !timer) timer = setInterval(spin, 100); // at most 10 frames a second; nothing runs while idle
    else if (!b && timer) { clearInterval(timer); timer = undefined; }
    if (!b) write(""); // a grapheme held for a delta that never came is shown at the end of the turn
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
    writeLine: (s: string) => { if (col > 0) write("\n"); write(s); }, // command output starts on a fresh line
    send: submit,
    read: () => (eof ? Promise.resolve(undefined) : queued.length ? Promise.resolve(queued.shift()) : new Promise((res) => waiting.push(res))),
    setBusy,
    setModel: (m: string) => { model = m; draw(); },
    // A question takes over the input row, and the draft being typed is set aside (never answered as if it were `y`).
    ask: (q: string | undefined) => {
      if (q !== undefined && askText === undefined) { stash = ed; ed = state("", 0, ed.history); }
      else if (q === undefined && stash) { ed = stash; stash = undefined; }
      askText = q;
      draw();
    },
    close: restore,
  };
}
