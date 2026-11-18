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
// The one rule for a paste whose end marker has not arrived: it waits whole (the marker can still come), but past the cap it is
// text — a broken terminal must not hold the bar, or memory, forever. createTerm then drops the bytes that follow it.
const heldWhole = (body: string) => body.length <= PASTE_MAX;
const pasted = (body: string): Key => ({ kind: "paste", text: pasteText(body) });
const NL: Key = { kind: "text", text: "\n" }; // a line break in the box (an Enter that was part of a paste)
const flat = (s: string) => s.replace(/[\t\n]/g, " "); // nothing in the bar may break its own layout
// A run of plain single-column characters, laid out in one step, never grapheme by grapheme: ASCII and the Latin letters
// (precomposed Vietnamese included; every one is one column and one UTF-16 unit, and clean() leaves it as is). A letter that a
// combining mark, ZWJ or VS16 follows is left out, so its cluster goes the grapheme way. The soft hyphen (U+00AD, 0 columns) is not
// in it.
const PLAIN = /[\x20-\x7e -¬®-ɏḀ-ỿ]+(?![̀-ͯ‍️])/y;
const RI = /^[\u{1F1E6}-\u{1F1FF}]$/u; // one half of a flag, which the next delta may complete
const PICTO = /\p{Extended_Pictographic}/u; // an emoji a leading ZWJ in the next delta can still join
// A tail the next delta may still join: it ends in a ZWJ or a VS16, it is one half of a flag, or it is an emoji a leading ZWJ
// could attach to. Anything else is final and is written as it comes.
const joinable = (g: string) => /[\u200d\ufe0f]$/u.test(g) || RI.test(g) || PICTO.test(g);
const ENTER_WAIT = 15; // an Enter with nothing behind it for this long is a send; more input inside that window is a line break
const PASTE_QUIET = 100; // leftovers of a broken paste: this much silence ends it, so keys work again
const KEY_WAIT = 50; // an escape sequence nobody ever completes is dropped after this long
const PASTE_OVER = "paste quá 1 MiB: phần sau bị bỏ"; // said once, on the first byte of a broken paste that is dropped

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
      if (end < 0) return heldWhole(body) ? { len: 0, rest: true } : { key: pasted(body), len: text.length - i };
      return { key: pasted(body.slice(0, end)), len: OPEN.length + end + CLOSE.length };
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
// One cluster, read from a window instead of segmenting the whole draft (on a 1 MB draft that cost 170 ms per key press).
function cluster(text: string, i: number) {
  for (let n = 32; ; n *= 2) {
    const w = text.slice(i, Math.min(text.length, i + n));
    const g = SEG.segment(w)[Symbol.iterator]().next().value?.segment ?? "";
    if (g.length < w.length || i + n >= text.length) return g; // the window held the whole cluster
  }
}
// The clusters from 32 code units before the cursor up to `to`: only the window around the cursor is ever segmented.
function* near(text: string, cursor: number, to: number) {
  for (let i = Math.max(0, cursor - 32); i < to; ) {
    const end = i + cluster(text, i).length;
    yield { start: i, end };
    i = end;
  }
}
// The cluster that ends (end) or starts (!end) at the cursor.
const at = (text: string, cursor: number, end: boolean) => {
  for (const b of near(text, cursor, Math.min(text.length, cursor + 32))) if ((end ? b.end : b.start) === cursor) return b;
  return undefined;
};
// Inserting or deleting can merge two graphemes (a base and its accent, the two halves of a flag): the cursor snaps forward to the
// end of what it just made, because a cursor in the middle of a grapheme has no step left and no key would do anything.
const snap = (text: string, cursor: number) => {
  for (const b of near(text, cursor, cursor)) if (cursor < b.end) return b.end;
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
    case "enter": { // the caller decides what an empty line means; a blank line is never history
      const history = /\S/.test(s.text) && s.text !== s.history.at(-1) ? [...s.history, s.text] : s.history;
      return { state: state("", 0, history), submit: s.text };
    }
    case "backspace": {
      const b = at(s.text, s.cursor, true);
      if (!b) return { state: s };
      const text = s.text.slice(0, b.start) + s.text.slice(s.cursor);
      return { state: state(text, snap(text, b.start), s.history, keep) };
    }
    case "delete": {
      const b = at(s.text, s.cursor, false);
      if (!b) return { state: s };
      const text = s.text.slice(0, s.cursor) + s.text.slice(b.end);
      return { state: state(text, snap(text, s.cursor), s.history, keep) };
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

// The input area, row by row: wrapped at `cols`, row 0 opening with `prefix` and the rest indented by `pad`. Only rows
// [first, last) are built. A run of plain single-column letters is laid out by arithmetic, because a 1 MB draft must not cost a
// grapheme at a time (that was 270 ms per frame).
function layout(text: string, o: { cols: number; prefix: string; pad: string; cursor: number; first: number; last: number }) {
  const { cols, prefix, pad, cursor } = o;
  const padW = width(pad);
  const rows: string[] = [];
  let row = 0;
  let used = width(prefix);
  let cur: { row: number; col: number } | undefined;
  const full = () => row >= o.last; // the rows asked for are built: stop walking
  const open = () => { if (row >= o.first && row < o.last) rows[row - o.first] = row === 0 ? prefix : pad; };
  const put = (s: string) => { const r = rows[row - o.first]; if (r !== undefined) rows[row - o.first] = r + s; };
  const fresh = () => { row++; used = padW; open(); };
  open();
  let i = 0;
  while (i < text.length && !full()) {
    if (text[i] === "\n") {
      if (i === cursor) cur = { row, col: used }; // a cursor before a newline stays at the end of the row above
      i++;
      fresh();
      continue;
    }
    PLAIN.lastIndex = i;
    const run = PLAIN.exec(text);
    if (run) { // single-column characters: a row holds (cols - used) of them, so each row is one slice
      let from = i;
      let n = run[0].length;
      while (n > 0 && !full()) {
        if (used >= cols) { fresh(); continue; }
        const take = Math.min(n, cols - used);
        if (cursor >= from && cursor < from + take) cur = { row, col: used + (cursor - from) };
        put(text.slice(from, from + take));
        used += take;
        from += take;
        n -= take;
        if (n > 0) fresh();
      }
      i = from;
      continue;
    }
    // anything else: segment a window of it once, and leave a cluster the window may have cut for the next round
    const end = Math.min(text.length, i + 256);
    let parts = graphemes(text.slice(i, end));
    let whole = end === text.length ? parts.length : Math.max(0, parts.length - 1);
    if (whole === 0) { parts = [{ index: 0, segment: cluster(text, i) } as Intl.SegmentData]; whole = 1; }
    for (let p = 0; p < whole && !full(); p++) {
      const g = parts[p]!;
      const piece = flat(clean(g.segment)); // a tab is one column here
      const w = width(piece);
      if (used + w > cols) {
        if (used > padW) fresh();
        if (used + w > cols) continue; // wider than a whole row (a few columns of emoji): not shown, and never wider than cols
      }
      if (i + g.index === cursor) cur = { row, col: used }; // after the break: a cursor at a wrap belongs to the row below
      put(piece);
      used += w;
    }
    i += parts[whole - 1]!.index + parts[whole - 1]!.segment.length;
  }
  return { rows, total: row + 1, cur: cur ?? { row, col: used } };
}

// lines: top rule, the input rows (1..5, cursor always visible), bottom rule, status row. `rows` is the whole screen, and the
// bar always leaves two rows of scroll region above it (a one-row DECSTBM is ignored by xterm, VTE and tmux).
export function renderBar(s: Editor, o: { cols: number; rows: number; busy: boolean; frame: number; model: string; cwd: string; ask?: string }) {
  const cols = Math.max(4, o.cols);
  const rows = Math.max(4, o.rows); // below four rows a bar and a scroll region cannot both fit: not supported
  const prefix = clip(o.ask !== undefined ? clean(o.ask) : "› ", cols);
  const pad = " ".repeat(Math.min(2, cols - 1));
  const h = rows - 2; // the bar's rows at most
  const rules = h >= 4; // too low for both rules and an input row: drop the rules
  const maxIn = Math.min(5, Math.max(1, h - (rules ? 3 : 1)));
  // one pass: every row, where the cursor lands and how many rows the draft takes; then the window that shows the cursor
  const g = layout(s.text, { cols, prefix, pad, cursor: s.cursor, first: 0, last: Infinity });
  const first = Math.max(0, Math.min(g.cur.row, g.total - maxIn));
  const lines = rules ? ["─".repeat(cols)] : [];
  lines.push(...g.rows.slice(first, first + maxIn));
  if (rules) lines.push("─".repeat(cols));
  lines.push(statusLine({ cols, busy: o.busy, frame: o.frame, model: o.model, cwd: o.cwd }));
  return { lines, cursor: { row: (rules ? 1 : 0) + g.cur.row - first, col: Math.min(g.cur.col, cols - 1) } };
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

// A TTY with a usable screen; NO_TUI=1 is the way out when a terminal draws the bar wrong. A terminal that reports no size yet
// (a PTY from `docker exec -t`, `script`, some CI) would get a 4x3 bar: it waits in line mode instead.
export const isTui = () =>
  Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stdout.columns > 0 && process.stdout.rows > 0) &&
  process.env.NO_TUI !== "1";

// The screen itself. Everything written here is one string per call: positioning, the bar and the cursor are moved with
// absolute escape sequences, and output always starts at the bottom row of the scroll region (bar top - 1).
export function createTerm(o: { model: string; cwd: string; onCtrlC: () => void; onExit: () => void }): Term {
  let ed = initEditor();
  let askText: string | undefined;
  let busy = false;
  let model = o.model;
  let frame = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let escTimer: ReturnType<typeof setTimeout> | undefined; // an unfinished escape sequence is dropped once nothing follows it
  let enterTimer: ReturnType<typeof setTimeout> | undefined; // an Enter waits this long to see whether more input follows it
  let quietTimer: ReturnType<typeof setTimeout> | undefined; // silence that ends a broken paste's leftovers
  let keys = ""; // an incomplete key sequence carried to the next chunk
  let paste: { body: string; at: number } | undefined; // an open bracketed paste: its body, and how much of it was searched
  let discard: { tail: string; said: boolean } | undefined; // bytes of a broken paste past the cap: dropped, never keys
  let crLF = false; // the last byte was a CR: an LF right after it is the same line break, not a second one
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
  const stop = (t: ReturnType<typeof setTimeout> | undefined) => { clearTimeout(t); return undefined; }; // usage: t = stop(t)
  const size = () => ({ cols: Math.max(4, process.stdout.columns || 80), rows: Math.max(4, process.stdout.rows || 24) }); // || : a 0 is no size either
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
      // Taller bar: its new rows push the last output line up, and that line keeps its column (only a resize starts a new one).
      if (top < barTop) s += `${ESC}${barTop - 1};1H` + "\n".repeat(barTop - top);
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
    // A grapheme can be cut between two deltas (an emoji family, a flag, a base and its VS16): its tail waits for the rest, so
    // col counts the joined grapheme once. It is shown as soon as the next write does not extend it (see write("")).
    const tail = graphemes(s.length > 32 ? s.slice(-32) : s).at(-1)?.segment ?? "";
    if (tail !== h && joinable(tail)) {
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

  // Command output starts on a line of its own: a streamed answer may have ended mid-line ("Hello from the modelmodel: x").
  const writeLine = (s: string) => { if (col > 0) write("\n"); write(s); };

  // One key, applied to the editor. Ctrl+C and Ctrl+D are the caller's: they never change the bar.
  const press = (k: Key) => {
    if (k.kind === "ctrlC") { o.onCtrlC(); return; }
    if (k.kind === "ctrlD") { // only on an empty bar; while a turn runs it does nothing (Ctrl+C stops the turn)
      if (!ed.text && !busy) o.onExit();
      return;
    }
    const was = ed;
    const r = edit(ed, k);
    // an answer to an approval question is not a command: ↑ must not offer it again
    ed = askText !== undefined && r.submit !== undefined ? state("", 0, was.history) : r.state;
    if (r.submit !== undefined) submit(r.submit);
  };

  function onData(chunk: Uint8Array) {
    let text = keys + decoder.decode(chunk, { stream: true });
    keys = "";
    escTimer = stop(escTimer);
    // A terminal without bracketed paste sends a pasted block as text with CR/CRLF between its lines: one line break, whichever
    // of the two bytes it is, even when the pair is cut across two chunks.
    if (crLF) { if (text.startsWith("\n")) text = text.slice(1); crLF = false; }
    if (text.endsWith("\r")) crLF = true;
    text = pasteText(text);
    const events: Key[] = [];
    if (discard) { // what follows a broken paste: dropped, never keys, so a `/exit` line inside it cannot run
      const s = discard.tail + text;
      const end = s.indexOf(CLOSE); // its end marker can be split across two chunks too
      if (end !== 0 && !discard.said) { discard.said = true; writeLine(`${PASTE_OVER}\n`); }
      quietTimer = stop(quietTimer);
      if (end < 0) {
        discard.tail = s.slice(1 - CLOSE.length);
        quietTimer = setTimeout(() => { quietTimer = undefined; discard = undefined; crLF = false; }, PASTE_QUIET); // quiet: keys again
        return;
      }
      discard = undefined;
      text = s.slice(end + CLOSE.length);
    }
    // An open paste is followed here, not in parseKeys: a long one is never re-scanned from its start, and past the cap the bytes
    // that follow belong to the broken paste rather than to the bar.
    let body: string | undefined;
    let from = 0;
    if (paste) {
      body = paste.body + text;
      from = Math.max(0, paste.at - (CLOSE.length - 1)); // where it stopped last time, less a marker that was cut in two
      text = "";
      paste = undefined;
    } else {
      const op = text.indexOf(OPEN);
      if (op >= 0 && text.indexOf(CLOSE, op + OPEN.length) < 0) { body = text.slice(op + OPEN.length); text = text.slice(0, op); }
    }
    if (body !== undefined) {
      const end = body.indexOf(CLOSE, from);
      if (end < 0 && heldWhole(body)) paste = { body, at: body.length };
      else {
        events.push(pasted(end < 0 ? body : body.slice(0, end)));
        if (end < 0) { discard = { tail: "", said: false }; text = ""; } // over the cap: the rest belongs to the broken paste
        else text = body.slice(end + CLOSE.length);
      }
    }
    // Input inside the Enter's 15 ms window: that Enter was a line break in the box, not a send
    if (enterTimer) {
      enterTimer = stop(enterTimer);
      events.push(NL);
    }
    const r = parseKeys(text);
    events.push(...r.events);
    keys = r.rest;
    if (keys.startsWith(OPEN)) { // a long paste is held here: leaving it in `keys` would re-scan it on every chunk
      paste = { body: keys.slice(OPEN.length), at: keys.length - OPEN.length };
      keys = "";
    } else if (keys) { // an unfinished escape sequence (ESC, ESC [, ESC O): dropped once nothing comes to complete it
      escTimer = setTimeout(() => { escTimer = undefined; keys = ""; }, KEY_WAIT);
    }
    events.forEach((k, n) => {
      // Enter with more input behind it in this chunk is a pasted line break; with nothing behind it, 15 ms of quiet makes it a
      // send. Either way the bar is asked for a whole block, never one line at a time.
      if (k.kind === "enter") {
        if (n < events.length - 1) { press(NL); return; }
        enterTimer = setTimeout(() => { enterTimer = undefined; press({ kind: "enter" }); draw(); }, ENTER_WAIT);
        return;
      }
      press(k);
    });
    if (events.length) draw();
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
    escTimer = stop(escTimer);
    enterTimer = stop(enterTimer);
    quietTimer = stop(quietTimer);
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
    writeLine,
    send: submit,
    // a submission already queued when stdin ended still runs: only an empty queue means there is nothing left to read
    read: () => queued.length ? Promise.resolve(queued.shift()) : eof ? Promise.resolve(undefined) : new Promise((res) => waiting.push(res)),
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
