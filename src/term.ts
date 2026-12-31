// The TTY screen: a scroll region on top, a prompt bar pinned to the bottom, and raw-mode line editing.
// See docs/architecture.md §7b/§7c. The key parser, the editor and the bar renderer are pure; createTerm owns the real screen.
// Everything xlr prints in this mode goes through one write path (Term.write), never straight to stdout.
import { homedir } from "node:os";
import type { Approval } from "./agent.ts";
import { fmtTokens } from "./context.ts";
import * as theme from "./theme.ts";
import { cutAt, isHigh, isLow } from "./tools/guard.ts";
import { blockRows, clean, displayPath, startsWithNl } from "./ui.ts";

const ESC = "\x1b[";
const SGR = /(\x1b\[[0-9;:?]*[@-~])/; // a colour/mode sequence (styleText): no columns, goes through untouched
const SEG = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const graphemes = (s: string) => [...SEG.segment(s)];
const width = (s: string) => Bun.stringWidth(s);
const OPEN = "\x1b[200~"; // bracketed paste: its start...
const CLOSE = "\x1b[201~"; // ...and its end
// The longest suffix of s that is a proper prefix of the end marker: a marker cut across chunks, never body bytes and never
// dropped bytes. The stale/cap transitions keep it for discard, and discard only reports bytes this leaves out.
const markerTail = (s: string) => {
  for (let n = Math.min(CLOSE.length - 1, s.length); n > 0; n--) if (s.endsWith(CLOSE.slice(0, n))) return n;
  return 0;
};
// A proper prefix of the end marker that is not the lone ESC: it waits for the rest of the marker instead of timing out as Esc.
const markerPrefix = (s: string) => s.length > 1 && markerTail(s) === s.length;
// A paste whose end never arrives is text after this much: a broken terminal must not lock the bar (and hold memory) forever.
// Real pastes are unaffected, because only an UNTERMINATED one ever grows past it.
const PASTE_MAX = 1 << 20;
const heldWhole = (body: string) => body.length <= PASTE_MAX; // an unterminated paste waits whole, but not past the cap
const pasteText = (body: string) => body.replace(/\r\n?/g, "\n"); // CRLF and CR become LF
const pasted = (body: string): Key => ({ kind: "paste", text: pasteText(body) });
const NL: Key = { kind: "text", text: "\n" }; // a line break in the box (an Enter that was part of a paste)
const flat = (s: string) => s.replace(/[\t\n]/g, " "); // nothing in the bar may break its own layout
// A run of plain single-column characters, laid out in one step, never grapheme by grapheme: ASCII and the Latin letters
// (precomposed Vietnamese included; every one is one column and one UTF-16 unit, and clean() leaves it as is). A letter that any
// grapheme extender follows — a combining or spacing mark (all four mark blocks included), Thai or Lao SARA AM, ZWJ, ZWNJ, a
// variation selector, an emoji modifier — is left out, so its cluster goes the grapheme way. The soft hyphen (U+00AD, 0 columns)
// is not in it, and neither are DEL and C1 (U+007F-009F): they are 0 columns, and a C1 byte is a whole control sequence on a
// terminal that reads 8-bit controls. Written with escapes and never as literals: one stray space turns the range around it
// into U+0020- and pulls both of those back in.
const PLAIN =
  /[\x20-\x7e\xa0-\xac\xae-\u024f\u1e00-\u1eff]+(?![\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u200d\u0e33\u0eb3])/uy;
// A window in which clean() changes something: a control/format/blank char other than the few it keeps (tab, LF, ZWNJ, ZWJ,
// VS16). Clean windows skip clean() per grapheme, which is what a big CJK or tab-heavy draft needs to stay in budget.
const DIRTY = /(?![\t\n\u200c\u200d\ufe0f])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}]/u;
// A window in which some character can join its neighbour: a mark, Thai or Lao SARA AM (the two SpacingMarks that are not
// marks), a ZWJ, a flag half, an emoji (a ZWJ can join it), a Hangul jamo or a CR (with its LF, one line break). Without any of
// them every code point is a cluster of its own, so the segmenter can be skipped — that is what keeps a 1 MB CJK or Latin draft
// inside its budget. Prepends (they join the one after them) are the list below, tested with it.
// Every code point past U+FFFF needs the braced form (\uXXXXX is a 4-digit escape plus a literal): written short, "\u110bd"
// read as U+110B and a "d", and the class ended up matching Latin letters and the digits 2-9, which cost the fast path below
// half its windows.
const JOIN =
  /[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\p{Extended_Pictographic}\u200d\u{1F1E6}-\u{1F1FF}\u1100-\u11ff\ua960-\ua97c\ud7b0-\ud7ff\r\u0e33\u0eb3]/u;
// GCB Prepend: a character that joins the one after it. The list is the one the segmenter knows (Unicode 16 adds 113D1,
// 16D63 and 16D67-16D6A); a full sweep over every code point against Intl.Segmenter found nothing else missing.
const PREPEND =
  /[\u0600-\u0605\u06dd\u070f\u0890-\u0891\u08e2\u0d4e\u{110bd}\u{110cd}\u{111c2}-\u{111c3}\u{1193f}\u{11941}\u{11a3a}\u{11a84}-\u{11a89}\u{113d1}\u{11d46}\u{11f02}\u{16d63}\u{16d67}-\u{16d6a}]/u;
const RI = /^[\u{1F1E6}-\u{1F1FF}]$/u; // one half of a flag, which the next delta may complete
const PICTO = /\p{Emoji_Presentation}/u; // an emoji shown as emoji, which a ZWJ in the next delta can still join (©/™/✔ are not)
// A tail the next delta may still join: it ends in a ZWJ or a VS16, it is one half of a flag, or it is an emoji a leading ZWJ
// could attach to. Anything else is final and is written as it comes.
const joinable = (g: string) => /[\u200d\ufe0f]$/u.test(g) || RI.test(g) || PICTO.test(g);
const ENTER_WAIT = 15; // an Enter with nothing behind it for this long is a send; more input inside that window is a line break
const PASTE_QUIET = 100; // an over-cap paste's leftovers: this much silence ends the discard, so keys work again
const PASTE_STALE = 2000; // an open paste with no byte for this long is broken: keep it as text, and what follows too
const KEY_WAIT = 50; // an escape sequence nobody ever completes is dropped after this long
const PASTE_OVER = "paste over 1 MiB: the rest was dropped"; // said once, on the first byte of an over-cap paste that is dropped
const PASTE_LATE = "paste not closed: Enter adds a line · Esc to leave"; // the status row while a stale paste's tail is still text

export type Key =
  | { kind: "text" | "paste"; text: string }
  | {
      kind:
        | "enter"
        | "backspace"
        | "delete"
        | "left"
        | "right"
        | "up"
        | "down"
        | "home"
        | "end"
        | "ctrlC"
        | "ctrlD"
        | "ctrlT"
        | "ctrlS";
    };
// Keys a paste cannot contain: one of them ends a late paste and acts as itself. A printable char or Enter is text (Enter a line).
const ENDS = new Set<Key["kind"]>(["ctrlC", "ctrlD", "ctrlS", "left", "right", "up", "down", "home", "end", "delete"]);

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
  "\r": "enter",
  "\n": "enter",
  "\x7f": "backspace",
  "\b": "backspace",
  "\x01": "home",
  "\x05": "end",
  "\x03": "ctrlC",
  "\x04": "ctrlD",
  "\x14": "ctrlT",
  "\x13": "ctrlS",
};
const CSI: Record<string, Key["kind"]> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };
const TILDE: Record<string, Key["kind"]> = { "1": "home", "3": "delete", "4": "end", "7": "home", "8": "end" }; // 7/8: rxvt
const isParam = (n: number) => n >= 0x20 && n <= 0x3f; // CSI parameter and intermediate bytes
const isFinal = (n: number) => n >= 0x40 && n <= 0x7e; // the one byte that ends a CSI/SS3 sequence

// CSI and SS3 are one read: parameter bytes 0x30-0x3f and intermediate bytes 0x20-0x2f, then one final byte 0x40-0x7e. The
// first byte that is none of those -- a C0 control, DEL, a non-ASCII code unit -- ends the sequence unrecognised at that byte,
// and that byte is parsed again as a key of its own. One rule for CSI, SS3 and ESC x: a sequence never swallows the key behind
// it. `tilde` adds CSI's "~" key table (SS3 keys are only ever a bare letter); nothing else differs between the two.
function sequence(text: string, i: number, tilde: boolean): { key?: Key; len: number; rest?: true } {
  let j = i + 2;
  while (j < text.length && isParam(text.charCodeAt(j))) j++; // parameters and intermediates
  if (j >= text.length) return { len: 0, rest: true }; // cut inside the sequence: wait for its final byte
  const cp = text.codePointAt(j)!;
  if (!isFinal(cp)) return { len: j - i }; // not a final byte: the sequence ends here, unrecognised
  const params = text.slice(i + 2, j);
  const kind = params === "" ? CSI[String.fromCodePoint(cp)] : tilde && cp === 0x7e ? TILDE[params] : undefined; // arrows with modifiers are not ours
  return { key: kind ? ({ kind } as Key) : undefined, len: j - i + 1 };
}

function escape(text: string, i: number): { key?: Key; len: number; rest?: true } {
  const c1 = text[i + 1];
  if (c1 === undefined) return { len: 0, rest: true };
  if (c1 === "\x1b") return { len: 1 }; // ESC ESC: the first is a lone Escape, the second starts a new sequence
  // Alt+Enter: a line break in the box, never a send (owner's call in PR 8: a half-written prompt must not go out by accident).
  // A CRLF after the ESC is one Alt+Enter: its LF is the CR's other half, not an Enter of its own.
  if (c1 === "\r") return { key: { kind: "text", text: "\n" }, len: text[i + 2] === "\n" ? 3 : 2 };
  if (c1 === "\n") return { key: { kind: "text", text: "\n" }, len: 2 };
  if (c1 === "[") {
    if (text.startsWith(OPEN, i)) {
      // bracketed paste: one block, CRLF and CR become LF, control bytes are text
      const body = text.slice(i + OPEN.length);
      const end = body.indexOf(CLOSE);
      if (end < 0) return heldWhole(body) ? { len: 0, rest: true } : { key: pasted(body), len: text.length - i };
      return { key: pasted(body.slice(0, end)), len: OPEN.length + end + CLOSE.length };
    }
    // Linux console F1-F5: ESC [ [ X is one unknown sequence. Read as plain CSI, the second [ would be the final byte and the
    // letter behind it would be typed as text.
    if (text[i + 2] === "[") {
      if (i + 3 >= text.length) return { len: 0, rest: true }; // cut before its final byte: wait for it
      if (!isFinal(text.charCodeAt(i + 3))) return { len: 3 }; // no final byte: ESC [ [ ends here, that byte is its own key
      return { len: 4 }; // an unknown key: dropped whole
    }
    return sequence(text, i, true);
  }
  // SS3 reads parameter bytes like CSI, then one final byte: Shift+F1 sends ESC O 2 P on Konsole and old VTE/xterm, and a
  // modified arrow ESC O 1;5A. A parameterised SS3 is no key we know, so it is dropped whole and never leaves "2P" as text.
  if (c1 === "O") return sequence(text, i, false);
  // ESC then a control byte: a terminal batches keys into one chunk, so this is Esc pressed on its own and then that key.
  // The byte must stay a key of its own (Ctrl+C right after Esc must never be lost); only the ESC is dropped.
  if (c1 < " " || c1 === "\x7f") return { len: 1 };
  // ESC x we do not know: dropped whole, as one grapheme cluster, never one code point: an emoji with its skin tone, a flag,
  // a ZWJ family or a letter with a combining mark must not leave its tail behind as typed text. A cluster the terminal cuts
  // across two chunks is a known limit (§7b): its second half arrives alone and is then text.
  return { len: 1 + cluster(text, i + 1).length };
}

// One pass over a chunk. `first` says whether the sequence at the very start became a key (a paste counts): an Enter waiting on
// an unfinished escape is input behind the Enter only then, and it has to be read from this same pass (a split paste marker can
// carry a 1 MiB body, which a second scan would copy again).
function scanKeys(text: string): { events: Key[]; rest: string; first: boolean } {
  const events: Key[] = [];
  let run = "";
  let first = false;
  const flush = () => {
    if (run) {
      events.push({ kind: "text", text: run });
      run = "";
    }
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\x1b") {
      const e = escape(text, i);
      if (e.rest) {
        flush();
        return { events, rest: text.slice(i), first };
      }
      flush();
      if (e.key) {
        events.push(e.key);
        if (i === 0) first = true;
      }
      i += e.len;
      continue;
    }
    // CRLF is one Enter: a terminal may map Enter to CRLF, and one key must not become a line break plus a send.
    if (ch === "\r" && text[i + 1] === "\n") {
      flush();
      events.push({ kind: "enter" });
      i += 2;
      continue;
    }
    const kind = SIMPLE[ch];
    if (kind) {
      flush();
      events.push({ kind } as Key);
      i++;
      continue;
    }
    if (ch < " " && ch !== "\t") {
      i++;
      continue;
    } // an unmapped control byte is not text (a typed Tab is, as in a paste)
    run += ch;
    i++;
  }
  flush();
  return { events, rest: "", first };
}

export function parseKeys(text: string): { events: Key[]; rest: string } {
  const { events, rest } = scanKeys(text);
  return { events, rest };
}

// Cursor moves and deletes go by grapheme cluster: a combining accent, a ZWJ emoji family or a Vietnamese letter is one step.
// One cluster, read from a window instead of segmenting the whole draft (on a 1 MB draft that cost 170 ms per key press).
function cluster(text: string, i: number) {
  let end = winEnd(text, i, 32);
  for (let n = 32; end < text.length && !opens(text, end); n *= 2) end = winEnd(text, i, n * 2);
  const w = text.slice(i, end);
  return SEG.segment(w)[Symbol.iterator]().next().value?.segment ?? "";
}
// The end of a window that starts at i and wants n code units: never inside a surrogate pair, or its second half is a cluster of
// its own and the cluster before it is cut in two (flags pair shifted, a ZWJ family or an emoji with its skin tone measured as
// two glyphs).
const winEnd = (text: string, i: number, n: number) => {
  const end = Math.min(text.length, i + n);
  return end < text.length ? cutAt(text, end) : end;
};
// The code point before code unit i (a low surrogate is only half of one; an unpaired low surrogate is a code point of its own).
function prevCp(s: string, i: number) {
  const lo = s.charCodeAt(i - 1);
  return isLow(lo) && i >= 2 && isHigh(s.charCodeAt(i - 2)) ? s.codePointAt(i - 2)! : lo;
}
// Whether a cluster may start at code unit p: the character there cannot continue the cluster before it, and the character
// before it cannot join it forward. A mark, Thai or Lao SARA AM, a ZWJ, a Hangul jamo, an emoji right after a ZWJ, a Prepend or
// an odd-numbered regional indicator all continue it. A window that starts mid-cluster pairs flags and joins marks wrongly, so
// `near` walks back to a proven boundary: printable ASCII after printable ASCII or \n is the fast, always-safe one.
const EXTEND = /[\p{M}\p{Grapheme_Extend}\p{Emoji_Modifier}\u0e33\u0eb3]/u; // continues the cluster before it
const JAMO = /[\u1100-\u11ff\ua960-\ua97c\ud7b0-\ud7ff]/u; // the L/V/T jamo blocks, the same ones JOIN names: a neighbour jamo joins them
// GCB Linker: a virama, which joins the consonant after it through the Extend marks in between (GB9c). The list is every code
// point Bun's segmenter joins this way (a full sweep, as with PREPEND); sweep again when Bun's Unicode tables change.
const LINKER =
  /[\u094d\u09cd\u0acd\u0b4d\u0c4d\u0d4d\u1039\u17d2\u1a60\u1b44\u1bab\ua9c0\uaaf6\u{10a3f}\u{11133}\u{113d0}\u{1193e}\u{11a47}\u{11a99}\u{11f42}]/u;
// Whether the character at p is joined to the run before it by a Linker, through the Extend marks and ZWJ GB9c allows after it.
function linked(s: string, p: number, prev: number) {
  for (let q = p, c = prev; ; ) {
    const ch = String.fromCodePoint(c);
    if (LINKER.test(ch)) return true;
    if (c !== 0x200d && !EXTEND.test(ch)) return false;
    q -= c > 0xffff ? 2 : 1;
    if (q <= 0) return false;
    c = prevCp(s, q);
  }
}
function opens(s: string, p: number) {
  if (p <= 0) return true;
  const cp = s.codePointAt(p)!;
  if (cp === 10) return s.charCodeAt(p - 1) !== 13; // LF after CR is the second half of one line break
  if (isLow(cp)) return false; // the middle of a surrogate pair
  const prev = prevCp(s, p);
  // Printable ASCII after printable ASCII or \n is always a boundary: ASCII cannot extend the cluster before it, and no class
  // that joins forward (Prepend, ZWJ, jamo, Linker) is ASCII. This is the common case near() runs on.
  if (cp >= 0x20 && cp <= 0x7e && (prev === 10 || (prev >= 0x20 && prev <= 0x7e))) return true;
  const c = String.fromCodePoint(cp);
  if (EXTEND.test(c) || cp === 0x200d || JAMO.test(c)) return false; // c continues the cluster before it
  const pc = String.fromCodePoint(prev);
  // Conservative: false whenever the character before p can still join it forward, so a join rule this file does not spell out
  // (GB9c, or one a future Unicode adds) cannot cut a cluster. A false "no" only widens the window near() starts at; a false
  // "yes" would split a grapheme.
  if (PREPEND.test(pc) || prev === 0x200d || JAMO.test(pc)) return false; // GB9b, GB11, GB6/7/8
  if (linked(s, p, prev)) return false; // GB9c: consonant + virama + consonant is one cluster
  if (RI.test(c)) {
    // GB12/13: RI pairs, so the run before it has to be even
    let n = 0;
    for (let q = p; q > 0; ) {
      const before = prevCp(s, q);
      if (before < 0x1f1e6 || before > 0x1f1ff) break;
      n++;
      q -= before > 0xffff ? 2 : 1;
    }
    return n % 2 === 0;
  }
  return true;
}
// The clusters from 32 code units before the cursor up to `to`: only the window around the cursor is ever segmented. One
// segmenter pass over that window, with a one-cluster lookahead, replaces one segmenter call per cluster (#8); only a last
// cluster the window may have cut costs one more cluster() call.
function* near(text: string, cursor: number, to: number) {
  cursor = Math.min(cursor, text.length); // a cursor past the end is the end: opens() would read past the text
  to = Math.min(to, text.length); // the window never runs past it either (snap passes the same cursor as `to`)
  let from = Math.max(0, cursor - 32);
  // Any proven boundary is as good as the nearest one: segmenting from it yields the same clusters from there on, so a long
  // cluster costs O(log n) opens() calls in growing strides instead of one per code unit.
  for (let step = 32; from > 0 && !opens(text, from); step *= 2) from = Math.max(0, from - step);
  const end = winEnd(text, from, Math.max(64, to - from + 32));
  const win = text.slice(from, end);
  let prev: { at: number; len: number } | undefined;
  for (const g of SEG.segment(win)) {
    if (prev) {
      if (from + prev.at >= to) return;
      yield { start: from + prev.at, end: from + prev.at + prev.len };
    }
    prev = { at: g.index, len: g.segment.length };
  }
  if (!prev || from + prev.at >= to) return;
  // The last cluster may be cut by the window: one cluster() call finds its true end, never one per cluster.
  const start = from + prev.at;
  const cut = prev.at + prev.len === win.length && end < text.length;
  yield { start, end: cut ? start + cluster(text, start).length : start + prev.len };
}
// The cluster that ends (end) or starts (!end) at the cursor.
const at = (text: string, cursor: number, end: boolean) => {
  for (const b of near(text, cursor, Math.min(text.length, cursor + 32)))
    if ((end ? b.end : b.start) === cursor) return b;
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
    case "enter": {
      // the caller decides what an empty line means; a blank line is never history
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
    case "up": {
      // ↑ walks back; from a fresh line it first parks what was being typed
      if (!s.history.length) return { state: s };
      const i = keep ? Math.max(0, keep.i - 1) : s.history.length - 1;
      const text = s.history[i]!;
      return { state: state(text, text.length, s.history, { i, draft: keep?.draft ?? s.text }) };
    }
    case "down": {
      // ↓ past the newest entry gives the draft back
      if (!keep || keep.i >= s.history.length) return { state: s };
      const i = keep.i + 1;
      const text = i < s.history.length ? s.history[i]! : keep.draft;
      return { state: state(text, text.length, s.history, { i, draft: keep.draft }) };
    }
    case "ctrlC":
    case "ctrlD":
    case "ctrlT":
    case "ctrlS":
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

const colorOn = () => !process.env.NO_COLOR;

// The status row (§7c): left-aligned, ` · `-separated: model [· effort] [· ~/cwd [(branch)]] [· 42.1k/128k (33%)], dim
// with `effort` accented like `fx`. Narrow fallbacks: < 55 cols drops the context meter, < 40 drops cwd/branch, < 30 drops
// effort, < 20 drops model. A late paste's notice overrides the whole row, and on tiny screens (rows < 6) the activity
// indicator lives here. `fmtTokens` is shared with the model picker and `/context`, so 1M renders as `1M`, not `1000k`.
function statusLine(o: {
  cols: number;
  frame: number;
  model: string;
  cwd: string;
  home?: string;
  effort?: string;
  branch?: string;
  late?: boolean;
  activity?: string;
  activityInStatus?: boolean;
  color: boolean;
  context?: { used: number; limit: number };
  plan?: boolean;
  tasks?: { done: number; total: number };
}) {
  const cols = Math.max(1, o.cols);
  if (o.late) {
    const t = clip(PASTE_LATE, Math.max(0, cols - 1));
    return theme.dim(width(PASTE_LATE) > cols - 1 ? t + "…" : t, o.color);
  }
  const model = flat(clean(o.model));
  if (o.activityInStatus && o.activity) {
    const label = flat(clean(o.activity));
    const mark = width(theme.ACTIVITY_MARK); // shimmer prefixes "⏺ ": the row's budget must include it
    if (cols < mark) return clip(label, cols); // no room for the mark: the plain label still fits
    if (cols < 20 || !model) return theme.shimmer(clip(label, cols - mark), o.frame, o.color);
    const sep = " · ";
    const m = clip(model, Math.max(1, cols - mark - width(sep) - 1)); // keep one column for the label
    const room = cols - mark - width(sep) - width(m);
    if (room < 1) return theme.shimmer(clip(label, cols - mark), o.frame, o.color);
    return theme.shimmer(clip(label, room), o.frame, o.color) + theme.dim(sep + m, o.color);
  }
  const segs: { text: string; accent?: boolean; tone?: "warn" | "error" }[] = [];
  if (cols >= 20) segs.push(model ? { text: model } : { text: "(no model)", tone: "warn" });
  if (cols >= 20 && o.plan) segs.push({ text: "[PLAN]", accent: true });
  if (cols >= 30 && o.effort && o.effort !== "default") {
    const e = flat(clean(o.effort));
    if (e) segs.push({ text: e, accent: true });
  }
  if (cols >= 40) {
    let p = flat(clean(displayPath(o.cwd, o.home)));
    if (o.branch) p += ` (${flat(clean(o.branch))})`;
    if (p) segs.push({ text: p });
  }
  if (cols >= 30 && o.tasks && o.tasks.total > 0) {
    segs.push({ text: `tasks ${o.tasks.done}/${o.tasks.total}` });
  }
  if (cols >= 55 && o.context) {
    const used = Math.max(0, Math.round(o.context.used));
    const limit = Math.max(0, Math.round(o.context.limit));
    const percent = limit > 0 ? Math.round((used / limit) * 100) : 0;
    segs.push({
      text: `${fmtTokens(used)}/${fmtTokens(limit)} (${percent}%)`,
      tone: percent >= 90 ? "error" : percent >= 75 ? "warn" : undefined,
    });
  }
  if (!segs.length) return "";
  const plain = segs.map((s) => s.text).join(" · ");
  if (width(plain) > cols) return theme.dim(clip(plain, Math.max(0, cols - 1)) + "…", o.color);
  if (theme.noColor(o.color)) return plain;
  return segs
    .map((s) =>
      s.tone === "error"
        ? theme.error(s.text, o.color)
        : s.tone === "warn"
          ? theme.warn(s.text, o.color)
          : s.accent
            ? theme.accent(s.text, o.color)
            : theme.dim(s.text, o.color),
    )
    .join(theme.dim(" · ", o.color));
}

// The interactive approval selector rows (§7c). Standard screens get a title, the selectable choices and one key-hint
// row; a tiny screen (rows < 10) collapses to a single inline row. `selected` indexes `values`.
export type ChoiceRequest = { question: string; tool: string; alwaysable: boolean };
function selectorRows(
  a: { question: string; tool: string; alwaysable: boolean; selected: number },
  cols: number,
  color: boolean,
  compact: boolean,
): string[] {
  const w = Math.max(1, cols);
  const labels = a.alwaysable
    ? ["Yes", "No", `Always (every ${flat(clean(a.tool))} call this session)`]
    : ["Yes", "No"];
  // Measure and cut the PLAIN row first: the palette escapes take no columns, and clipping after them would count every
  // byte and cut the visible text far too early.
  if (compact) {
    const row = labels.map((l, i) => `${i === a.selected ? "▸" : " "} ${i + 1}. ${l}`).join("  ");
    return [theme.accent(clip(row, w), color)];
  }
  const choices = labels.map((l, i) => {
    const row = clip(`${i === a.selected ? "▸" : " "} ${i + 1}. ${l}`, w);
    return i === a.selected ? theme.accent(row, color) : row;
  });
  return [
    theme.bright(clip(flat(clean(a.question)), w), color),
    ...choices,
    theme.dim(clip("↑/↓ move · Enter confirm · Esc deny", w), color),
  ];
}

// The input area, row by row: wrapped at `cols`, row 0 opening with `prefix` and the rest indented by `pad`. A run of plain
// single-column letters is laid out by arithmetic, because a 1 MB draft must not cost a grapheme at a time (that was 270 ms per
// frame). The pass records, per row, the draft spans it shows and where it starts; only the rows in the window are built (§7c),
// so a 1 MB draft costs numbers, not 18k strings. `pending` is the trailing wrap row a full last row leaves: it exists so the
// cursor can land after the last character, but it takes a visible row only when the cursor is on it.
type Span = [number, number];
type Layout = { spans: Span[][]; starts: number[]; total: number; cur: { row: number; col: number }; pending: boolean };
function layout(text: string, o: { cols: number; prefix: string; pad: string; cursor: number }): Layout {
  const { cols, prefix, pad, cursor } = o;
  const padW = width(pad);
  const spans: Span[][] = [];
  const starts: number[] = [];
  let row = 0;
  let used = width(prefix);
  let cur: { row: number; col: number } | undefined;
  const open = (at: number) => {
    spans[row] = [];
    starts[row] = at;
  };
  const put = (from: number, n: number) => {
    const r = spans[row]!;
    const last = r[r.length - 1];
    if (last && last[1] === from) last[1] = from + n;
    else r.push([from, from + n]);
  };
  const codeWidths = new Map<number, number>();
  const clusterWidths = new Map<string, number>();
  const chunkCache = new Map<string, { totalW: number; parts: number[] }>(); // clean, non-PREPEND non-plain chunk -> width + [len0, w0, ...]
  const codeWidth = (code: number, ch: string): number => {
    if (code >= 0x20 && code <= 0x7e) return 1;
    const cached = codeWidths.get(code);
    if (cached !== undefined) return cached;
    const w = width(ch);
    if (codeWidths.size < 4096) codeWidths.set(code, w);
    return w;
  };
  const clusterWidth = (piece: string): number => {
    if (piece.length === 1) return codeWidth(piece.charCodeAt(0), piece);
    const cached = clusterWidths.get(piece);
    if (cached !== undefined) return cached;
    const w = width(piece);
    if (clusterWidths.size < 4096) clusterWidths.set(piece, w);
    return w;
  };
  const fresh = (at: number) => {
    row++;
    used = padW;
    open(at);
  };
  // One newline rule for the outer loop and for a cluster that is a newline (#13). A cursor before it stays at the end of the
  // row above; after an exactly full row it gets a wrap row of its own and the next line starts below it (§7c: two cursor
  // positions never draw in the same cell, so the cursor before the newline cannot share the last cell with the character
  // before it). Unlike the trailing wrap row at the end of the text, this one is part of the text's rows: it is always shown,
  // or every cursor position below it would move by one.
  const nl = (at: number) => {
    if (used >= cols) {
      fresh(at);
      if (at === cursor) cur = { row, col: padW };
      fresh(at + 1);
    } else {
      if (at === cursor) cur = { row, col: used };
      fresh(at + 1);
    }
  };
  // A cluster, in one place: on every paragraph except the last the window may have cut it, so it waits for the next round.
  const emitWidth = (at: number, len: number, w: number) => {
    if (used + w > cols) {
      if (used > padW) fresh(at);
      if (used + w > cols) {
        if (at === cursor) cur = { row, col: used };
        return;
      } // wider than a row: not shown, but the cursor starts here
    }
    if (at === cursor) cur = { row, col: used }; // after the break: a cursor at a wrap belongs to the row below
    put(at, len);
    used += w;
  };
  const emit = (s: string, at: number, dirty: boolean) => {
    if (s === "\n") {
      nl(at);
      return;
    } // a newline is a row, whatever follows it
    const piece = s === "\t" ? " " : dirty ? clean(s) : s;
    emitWidth(at, s.length, clusterWidth(piece));
  };
  open(0);
  let i = 0;
  while (i < text.length) {
    if (text[i] === "\n") {
      nl(i);
      i++;
      continue;
    }
    if (text[i] === "\t") {
      emitWidth(i, 1, 1);
      i++;
      continue;
    } // UAX #29 GB4: Control always breaks before next char
    const c0 = text.charCodeAt(i);
    if ((c0 >= 0x20 && c0 <= 0x7e) || (c0 >= 0xa0 && c0 <= 0x024f && c0 !== 0xad) || (c0 >= 0x1e00 && c0 <= 0x1eff)) {
      PLAIN.lastIndex = i;
      const run = PLAIN.exec(text);
      if (run) {
        // single-column characters: a row holds (cols - used) of them, so each row is one slice
        let from = i;
        let n = run[0].length;
        while (n > 0) {
          if (used >= cols) {
            fresh(from);
            continue;
          }
          const take = Math.min(n, cols - used);
          if (cursor >= from && cursor < from + take) cur = { row, col: used + (cursor - from) };
          put(from, take);
          used += take;
          from += take;
          n -= take;
          if (n > 0) fresh(from);
        }
        i = from;
        continue;
      }
    }
    // Fast path for short non-plain runs (e.g. ZWJ emoji between ASCII spaces): under UAX #29 printable ASCII (0x20-0x7e)
    // always starts a new grapheme cluster unless preceded by PREPEND, so the bounded chunk can be segmented and cached once.
    let bound = i + 1;
    const boundLim = Math.min(text.length, i + 64);
    let hitAscii = false;
    while (bound < boundLim) {
      const c = text.charCodeAt(bound);
      if (c >= 0x20 && c <= 0x7e) {
        hitAscii = true;
        break;
      }
      if (c === 0x0a || c === 0x0d || c === 0x09) break;
      bound++;
    }
    if (hitAscii || bound === text.length) {
      const chunk = text.slice(i, bound);
      let entry = chunkCache.get(chunk);
      if (!entry && !PREPEND.test(chunk) && !DIRTY.test(chunk) && !/[\n\r\t]/.test(chunk)) {
        const parts: number[] = [];
        let totalW = 0;
        for (const g of SEG.segment(chunk)) {
          const w = clusterWidth(g.segment);
          parts.push(g.segment.length, w);
          totalW += w;
        }
        entry = { totalW, parts };
        if (chunkCache.size < 4096) chunkCache.set(chunk, entry);
      }
      if (entry) {
        if (used + entry.totalW <= cols && (cursor < i || cursor >= bound)) {
          put(i, bound - i);
          used += entry.totalW;
        } else {
          let pos = i;
          for (let k = 0; k < entry.parts.length; k += 2) {
            const len = entry.parts[k]!;
            emitWidth(pos, len, entry.parts[k + 1]!);
            pos += len;
          }
        }
        i = bound;
        continue;
      }
    }
    // anything else: segment a window of it once, and leave a cluster the window may have cut for the next round
    const end = winEnd(text, i, 2048);
    const win = text.slice(i, end);
    const dirty = DIRTY.test(win);
    if (!JOIN.test(win) && !PREPEND.test(win)) {
      // every code point here is a cluster of its own: no segmenter (a 1 MB CJK draft's cost)
      let stop = win.length;
      if (end < text.length && stop > 0) {
        const lastCode = win.charCodeAt(stop - 1);
        stop -= lastCode >= 0xdc00 && lastCode <= 0xdfff && stop >= 2 ? 2 : 1;
      }
      if (stop === 0) {
        const s = cluster(text, i);
        emit(s, i, dirty);
        i += s.length;
        continue;
      }
      for (let j = 0; j < stop; ) {
        const code = win.charCodeAt(j);
        if (code === 0x0a) {
          nl(i + j);
          j++;
          continue;
        }
        if (!dirty && (code < 0xd800 || code > 0xdbff)) {
          const w = code === 0x09 ? 1 : codeWidth(code, win[j]!);
          emitWidth(i + j, 1, w);
          j++;
        } else {
          const len = code >= 0xd800 && code <= 0xdbff && j + 1 < stop ? 2 : 1;
          emit(win.slice(j, j + len), i + j, dirty);
          j += len;
        }
      }
      i += stop;
      continue;
    }
    // One segmenter pass with a one-cluster lookahead, never an array of every part (#7): the last part may be cut by the
    // window, so it waits for the next round; a window that is a single cut cluster grows it instead.
    let heldS = "";
    let heldAt = -1;
    let wholeEnd = i;
    for (const g of SEG.segment(win)) {
      if (heldAt >= 0) {
        emit(heldS, heldAt, dirty);
        wholeEnd = heldAt + heldS.length;
      }
      heldS = g.segment;
      heldAt = i + g.index;
    }
    if (end === text.length && heldAt >= 0) {
      emit(heldS, heldAt, dirty);
      wholeEnd = heldAt + heldS.length;
    } else if (wholeEnd === i) {
      const s = cluster(text, i);
      emit(s, i, dirty);
      wholeEnd = i + s.length;
    }
    i = wholeEnd;
  }
  if (!cur) cur = { row, col: used };
  // A full last row leaves a trailing wrap row: the next character takes it, and the cursor at the end lands there. It is not
  // part of the visible text otherwise (there is no text below it, so hiding it moves no cursor), and renderBar leaves it out
  // unless the cursor is on it.
  const pending = used >= cols;
  if (pending) {
    fresh(text.length);
    if (cursor >= text.length) cur = { row, col: padW };
  }
  return { spans, starts, total: row + 1, cur, pending };
}

// The previous layout of one draft: renderBar is pure, so the memo goes in and comes back out, and the screen owns it; nothing is
// kept at module scope, and a closed Term drops a 1 MB draft's rows.
export type BarMemo = { text: string; cols: number; prefix: string; pad: string; g: Layout };

// layout() for this draft, with the cursor found in a memo of the same text/cols/prefix/pad: its row from the row starts, its
// column by laying out just that row's text before the cursor (one row's worth, never the whole draft).
function place(
  text: string,
  o: { cols: number; prefix: string; pad: string; cursor: number },
  memo: BarMemo | undefined,
): { g: Layout; memo: BarMemo } {
  if (!memo || memo.text !== text || memo.cols !== o.cols || memo.prefix !== o.prefix || memo.pad !== o.pad) {
    const g = layout(text, o);
    return { g, memo: { text, cols: o.cols, prefix: o.prefix, pad: o.pad, g } };
  }
  // starts is non-decreasing (a wrap row can repeat an offset): upper bound for the last row at or before the cursor.
  const g = memo.g;
  let row = 0;
  for (let hi = g.starts.length; row + 1 < hi; ) {
    const mid = (row + hi) >> 1;
    if (g.starts[mid]! <= o.cursor) row = mid;
    else hi = mid;
  }
  const from = g.starts[row]!;
  const at = layout(text.slice(from, o.cursor), {
    cols: o.cols,
    prefix: row === 0 ? o.prefix : o.pad,
    pad: o.pad,
    cursor: o.cursor - from,
  });
  return { g: { ...g, cur: { row: row + at.cur.row, col: at.cur.col } }, memo };
}

// Build one visible row from its recorded spans: only tabs and clusters clean() would change are rewritten. By construction
// every span already fits cols, so no wrapping happens here (a cluster wider than a row was left out of the layout).
function buildRow(text: string, g: Layout, i: number, head: string) {
  let out = head;
  for (const [from, to] of g.spans[i] ?? []) {
    for (const part of SEG.segment(text.slice(from, to))) {
      const s = part.segment;
      out += s === "\t" ? " " : DIRTY.test(s) ? clean(s) : s;
    }
  }
  return out;
}

// Generic inline picker (e.g. /thinking effort selector): windowed around `selected` so it always fits `room` rows.
// `searchable` adds a case-insensitive filter: every space-separated word must occur in the label or the value. The
// controller owns the typed query; the renderer only mirrors it. `onSave` (Ctrl+S) is handled by createTerm.
export type PickUpdate = {
  items?: PickRequest["items"];
  status?: string;
  notice?: string;
  hint?: string;
  title?: string;
};
export type PickRequest = {
  title: string;
  items: { value: string; label: string; detail?: string }[];
  selected: number;
  hint?: string;
  searchable?: boolean;
  onSave?: (value: string) => Promise<string | void> | string | void;
  filter?: string; // searchable: the current query, shown in the title
  saved?: string; // searchable: the value that carries the (default) label
  status?: string; // one short line under the list, e.g. "saved as default"
  notice?: string; // optional status/banner line above items (e.g. stale or delisted active model)
  subscribe?: (update: (patch: PickUpdate) => void) => (() => void) | void; // live refresh hook
  canConfirm?: (value: string) => boolean | string; // recheck selection on Enter before closing
};
const pickMatches = (p: { items: PickRequest["items"]; searchable?: boolean; filter?: string }) => {
  if (!p.searchable) return p.items;
  const terms = (p.filter ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return p.items;
  return p.items.filter((i) => {
    const hay = `${i.label}\n${i.value}`.toLowerCase();
    return terms.every((t) => hay.includes(t));
  });
};
const pickLabel = (p: PickRequest, item: PickRequest["items"][number]) => {
  if (p.saved === undefined) return item.label; // an old caller may mark its own default; leave it as written
  if (item.value !== p.saved) return item.label;
  return `${item.label.replace(/ \(default\)$/, "")} (default)`;
};

// ---------------------------------------------------------------------------------------------------------------------
// Inline single-line prompt (a provider name, a URL, an API key). It replaces the input rows between the dividers, like the
// picker, and its value is NEVER put in the editor history and never written to the scroll region: term.prompt resolves it
// to the caller only, and a masked value is drawn as one `•` per grapheme. createTerm owns the screen; promptEdit and
// promptRows are pure, so the editing and the mask are testable without a PTY.
export type PromptRequest = {
  title: string;
  initial?: string;
  placeholder?: string;
  mask?: boolean; // renders `•` per grapheme; the value is never echoed as text
  hint?: string;
};
export const PROMPT_HINT = "Enter confirm · Esc cancel";

export type PromptState = { text: string; cursor: number };

// One key on a single-line value. Enter submits the text, Esc and Ctrl+C/Ctrl+D cancel, and every kind of paste loses its line
// breaks (the field is one line). Cursor moves and deletes go by grapheme, exactly like the bar. ↑/↓, Ctrl+T and Ctrl+S are not
// an edit: this field has no history and nothing to save.
export function promptEdit(s: PromptState, k: Key): { state: PromptState; submit?: string; cancel?: boolean } {
  if (k.kind === "enter") return { state: s, submit: s.text };
  if (k.kind === "ctrlC" || k.kind === "ctrlD") return { state: s, cancel: true };
  if (k.kind === "text" || k.kind === "paste") {
    const text = k.text.replace(/[\r\n]+/g, "");
    if (!text) return { state: s };
    const e = edit({ text: s.text, cursor: s.cursor, history: [] }, { kind: "text", text }).state;
    return { state: { text: e.text, cursor: e.cursor } };
  }
  if (k.kind === "up" || k.kind === "down" || k.kind === "ctrlT" || k.kind === "ctrlS") return { state: s };
  const e = edit({ text: s.text, cursor: s.cursor, history: [] }, k).state;
  return { state: { text: e.text, cursor: e.cursor } };
}

// The three rows of the prompt and where the cursor sits. `cursor.row` is 0-2 inside this block (the caller adds its offset) and
// `cursor.col` is a display column. A value wider than the row scrolls with the cursor, so the cursor is always visible and always
// at the position after the graphemes before it; a masked value counts one column per grapheme.
export function promptRows(
  req: PromptRequest,
  s: PromptState,
  cols: number,
  color = true,
): { lines: string[]; cursor: { row: number; col: number } } {
  const w = Math.max(4, cols);
  const room = Math.max(1, w - 2); // `› ` takes two columns
  const prefix = "› ";
  const value = req.mask ? "•".repeat(graphemes(s.text).length) : s.text;
  // One entry per grapheme of the drawn value: its RAW text offset (the cursor maps through it), what is really drawn, and its
  // width. A value this field shows may come from somewhere else (a saved profile's model id, or a paste), so every grapheme goes
  // through clean(): an ESC in it must be shown as \x1b, never sent to the terminal. The field is one line, so a tab is a space.
  const cells: { s: string; w: number; at: number }[] = [];
  let at = 0;
  for (const g of graphemes(value)) {
    const drawn = req.mask || !(DIRTY.test(g.segment) || /[\t\n]/.test(g.segment)) ? g.segment : flat(clean(g.segment));
    cells.push({ s: drawn, w: width(drawn), at });
    at += g.segment.length;
  }
  // How many drawn graphemes the cursor follows: one bullet per grapheme before it when masked, else its own cell boundary.
  const curCell = req.mask ? graphemes(s.text.slice(0, s.cursor)).length : cells.filter((c) => c.at < s.cursor).length;
  // The window starts as far left as the cursor still needs: the cursor keeps at least one column of room at the right edge.
  let curWidth = cells.slice(0, curCell).reduce((n, c) => n + c.w, 0);
  let first = 0;
  while (first < curCell && curWidth > room - 1) {
    curWidth -= cells[first]!.w;
    first++;
  }
  let body = "";
  let used = 0;
  for (let i = first; i < cells.length; i++) {
    if (used + cells[i]!.w > room) break;
    body += cells[i]!.s;
    used += cells[i]!.w;
  }
  const empty = !body;
  if (empty) body = clip(flat(clean(req.placeholder ?? "")), room);
  const lines = [
    theme.bright(clip(flat(clean(req.title)), w), color),
    `${theme.bright(prefix, color)}${body}`,
    theme.dim(clip(flat(clean(req.hint ?? PROMPT_HINT)), w), color),
  ];
  // An empty field puts the cursor right after `› `; a scrolled value puts it at its real column, which is inside the row.
  const cursor = { row: 1, col: Math.min(w - 1, 2 + (empty ? 0 : curWidth)) };
  return { lines, cursor };
}
function pickerRows(p: PickRequest, cols: number, room: number, color: boolean): string[] {
  const w = Math.max(1, cols);
  const shown = pickMatches(p);
  const q = p.filter ?? "";
  const titleText = p.searchable
    ? `${p.title} (${q ? `${shown.length}/${p.items.length}` : `${p.items.length}`})${q ? ` · filter: ${q}` : " · type to filter"}`
    : p.title;
  const title = clip(flat(clean(titleText)), w); // one row per entry: clean keeps \n and \t, flat makes them spaces
  if (!p.items.length) {
    if (p.notice && room >= 2) return [theme.bright(title, color), theme.warn(clip(flat(clean(p.notice)), w), color)];
    return [theme.bright(title, color)];
  }
  const hint = clip(
    flat(clean([p.status, p.hint ?? "↑/↓ move · Enter select · Esc cancel"].filter(Boolean).join(" · "))),
    w,
  );
  if (!shown.length) {
    const none = theme.dim(clip("no matches", w), color);
    if (room <= 1) return [none];
    if (room === 2) return [theme.bright(title, color), none];
    return [theme.bright(title, color), none, theme.dim(hint, color)];
  }
  const cleared = p.selected < 0;
  const sel = cleared ? -1 : Math.max(0, Math.min(shown.length - 1, p.selected));
  const anchor = cleared ? 0 : sel;
  const rowOf = (i: number) => {
    const raw = clip(`${i === sel ? "▸" : " "} ${flat(clean(pickLabel(p, shown[i]!)))}`, w);
    return i === sel ? theme.accent(raw, color) : raw;
  };
  if (room <= 1) return [rowOf(anchor)];
  if (room === 2) return [theme.bright(title, color), rowOf(anchor)];
  const noticeRow = p.notice && room >= 4 ? theme.dim(clip(flat(clean(p.notice)), w), color) : undefined;
  const highlighted = sel >= 0 ? shown[sel] : undefined;
  const detailText = highlighted?.detail ? flat(clean(highlighted.detail)) : undefined;
  const detailRow = detailText && room >= (noticeRow ? 5 : 4) ? theme.dim(clip(detailText, w), color) : undefined;
  const overhead = 2 + (noticeRow ? 1 : 0) + (detailRow ? 1 : 0);
  const maxItems = Math.max(1, Math.min(shown.length, room - overhead));
  const start = Math.max(0, Math.min(anchor - Math.floor(maxItems / 2), shown.length - maxItems));
  const rows: string[] = [theme.bright(title, color)];
  if (noticeRow) rows.push(noticeRow);
  for (let i = start; i < start + maxItems; i++) rows.push(rowOf(i));
  if (detailRow) rows.push(detailRow);
  rows.push(theme.dim(hint, color));
  return rows;
}

// Simple categorized prompt bar: [activity], input rows (`> ` / `  `) or approval/picker selector, [blank gap], status row.
// `rows` is the whole screen; lines.length never exceeds rows - 2, so the bar and its gap above always fit on screen.
export function renderBar(
  s: Editor,
  o: {
    cols: number;
    rows: number;
    busy: boolean;
    frame: number;
    model: string;
    cwd: string;
    ask?: string;
    home?: string;
    activity?: string;
    effort?: string;
    branch?: string;
    color?: boolean;
    context?: { used: number; limit: number };
    plan?: boolean;
    tasks?: { done: number; total: number };
    approval?: { question: string; tool: string; alwaysable: boolean; selected: number };
    picker?: PickRequest;
    prompt?: { req: PromptRequest; state: PromptState };
  },
  memo?: BarMemo,
) {
  const cols = Math.max(4, o.cols);
  const rows = Math.max(4, o.rows); // below four rows a bar and output cannot both fit: not supported
  const color = o.color ?? colorOn();
  const modal = Boolean(o.approval || o.picker || o.prompt);
  const gap = rows >= 5; // one blank row between input and status (dropped at rows === 4 to stay within rows - 2)
  const activityRow = Boolean(o.busy && o.activity && !modal && rows >= 6);
  const activityInStatus = Boolean(o.busy && o.activity && !activityRow && !modal);
  const maxInBase = Math.min(5, Math.max(1, Math.floor(rows / 4))); // §7c ladder: 24→5, 10→2, 6–7→1, 4–5→1
  const room = Math.max(1, rows - 2 - (activityRow ? 1 : 0) - (gap ? 1 : 0) - 1);
  const maxIn = Math.min(maxInBase, room);
  // The question is cut to cols - 4 so the answer still fits on its row (legacy inline question; the selector below
  // is the TUI path). Normal input uses cyan `> ` on row 0 and `  ` on continuation rows (2 columns each).
  const prefix = clip(
    o.ask !== undefined ? flat(clean(o.ask)) : "> ",
    o.ask !== undefined ? Math.max(1, cols - 4) : cols,
  );
  const pad = " ".repeat(Math.min(2, cols - 1));
  const lines: string[] = [];
  if (activityRow)
    lines.push(
      theme.shimmer(clip(flat(clean(o.activity!)), Math.max(1, cols - width(theme.ACTIVITY_MARK))), o.frame, color),
    );
  let cursor: { row: number; col: number };
  if (o.approval) {
    const rowsSel = selectorRows(o.approval, cols, color, rows < 10);
    lines.push(...rowsSel.slice(0, room));
    cursor = { row: 0, col: 0 };
  } else if (o.picker) {
    lines.push(...pickerRows(o.picker, cols, room, color));
    cursor = { row: 0, col: 0 };
  } else if (o.prompt) {
    // Between the dividers: title, the single input row, the hint row (the room clamp keeps a tiny screen sane). No row is pushed
    // above the block: a modal suppresses the activity row, so the block starts at row 0 and `promptRows`' cursor row is the bar's
    // cursor row as it is. The clamp keeps it inside the rows that really fit (a tiny screen drops the hint row).
    const pr = promptRows(o.prompt.req, o.prompt.state, cols, color);
    lines.push(...pr.lines.slice(0, room));
    cursor = { row: Math.min(pr.cursor.row, lines.length - 1), col: pr.cursor.col };
  } else {
    // one pass: every row, where the cursor lands and how many rows the draft takes; then the window that shows the cursor
    const p = place(s.text, { cols, prefix, pad, cursor: s.cursor }, memo);
    const g = p.g;
    const total = g.pending && g.cur.row !== g.total - 1 ? g.total - 1 : g.total; // the pending row is not a visible row unless the cursor is on it
    const first = Math.max(0, Math.min(g.cur.row, total - maxIn));
    const head = (i: number) =>
      o.ask === undefined ? (i === 0 ? theme.user(prefix, color) : pad) : i === 0 ? prefix : pad;
    for (let i = first; i < Math.min(first + maxIn, total); i++) lines.push(buildRow(s.text, g, i, head(i)));
    cursor = { row: (activityRow ? 1 : 0) + g.cur.row - first, col: Math.min(g.cur.col, cols - 1) };
    memo = p.memo;
  }
  if (gap) lines.push("");
  lines.push(
    statusLine({
      cols,
      frame: o.frame,
      model: o.model,
      cwd: o.cwd,
      home: o.home,
      effort: o.effort,
      branch: o.branch,
      activity: o.activity,
      activityInStatus,
      color,
      context: o.context,
      plan: o.plan,
      tasks: o.tasks,
    }),
  );
  return { lines, cursor, memo };
}

export type Submission = { text: string; answer: boolean }; // typed while an approval question showed (an answer) or not (text for the agent)

export type Term = {
  write(s: string): void;
  writeLine(s: string): void; // command output: on a line of its own, even when a streamed answer ended mid-line
  block(text: string, cont?: boolean): void; // plain scrollback rows, 2-col indent, one blank row around them (no fill)
  send(text: string): void; // a line typed before the bar existed: taken in as if it had been submitted
  read(): Promise<Submission | undefined>; // the next submission, and whether it was typed as an answer to the question showing
  setBusy(busy: boolean): void;
  setModel(model: string): void;
  setActivity(activity?: string): void;
  setEffort(level: string): void;
  setBranch(branch?: string): void;
  setContext(ctx?: { used: number; limit: number }): void;
  setPlan(active: boolean): void;
  setTasks(tasks?: { done: number; total: number }): void;
  ask(q: string | undefined): void;
  askChoice(req: ChoiceRequest, signal: AbortSignal): Promise<Approval>;
  pick(req: PickRequest): Promise<string | undefined>;
  prompt(req: PromptRequest): Promise<string | undefined>; // Enter resolves the text; Esc, Ctrl+C, EOF and close() resolve undefined
  close(): void;
};

// A TTY with a usable screen; NO_TUI=1 is the way out when a terminal draws the bar wrong. A terminal that reports no size yet
// (a PTY from `docker exec -t`, `script`, some CI) would get a 4x3 bar, and under four rows the bar and a scroll region cannot
// both fit: it waits in line mode instead.
export const isTui = () =>
  Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stdout.columns > 0 && process.stdout.rows >= 4) &&
  process.env.NO_TUI !== "1";

// The screen itself. Everything written here is one string per call: inline flow below committed output.
export function createTerm(o: {
  model: string;
  cwd: string;
  onCtrlC: () => void;
  onExit: () => void;
  onCtrlT?: () => void;
  complete?: (text: string, cursor: number) => { text: string; cursor: number } | undefined;
}): Term {
  let ed = initEditor();
  let askText: string | undefined;
  let busy = false;
  let model = o.model;
  let effort = "";
  let branch: string | undefined;
  let context: { used: number; limit: number } | undefined; // the status row's context meter
  let plan = false; // /plan mode badge
  let tasks: { done: number; total: number } | undefined; // task progress badge
  let activity: string | undefined; // the transient activity row's label (undefined: no row while busy)
  let frame = 0;
  // The active approval selector: its draft is stashed, the cursor hidden, and every key below is consumed here.
  let choice:
    | {
        question: string;
        tool: string;
        alwaysable: boolean;
        selected: number;
        values: Approval[];
        resolve: (a: Approval) => void;
        signal: AbortSignal;
        onAbort: () => void;
      }
    | undefined;
  // Active inline picker (e.g. /thinking effort selector): stashes draft, hides cursor, resolves to chosen value or undefined.
  // The controller owns the typed filter and the saved-default value; the renderer gets only a view of them.
  let picker:
    | (PickRequest & {
        id: number;
        resolve: (v: string | undefined) => void;
        filter: string;
        saving?: boolean;
        selectedValue?: string;
        selectionCleared?: boolean;
        updateVersion: number;
        unsubscribe?: () => void;
      })
    | undefined;
  // Active inline prompt (a provider name, a URL, an API key): its value is kept here only, never in ed.history and never in
  // the scroll region. `stash` holds the draft, exactly as the picker and the selector do.
  let prompt: { req: PromptRequest; state: PromptState; resolve: (v: string | undefined) => void } | undefined;
  let promptId = 0; // distinguishes two prompts with the same title in the bar memo
  let pickerId = 0; // distinguishes two pickers that otherwise show the same title/selection/length in the bar memo
  const home = homedir(); // §7c: the status row shows the user's home as ~
  let timer: ReturnType<typeof setInterval> | undefined;
  let escTimer: ReturnType<typeof setTimeout> | undefined; // an unfinished escape sequence is dropped once nothing follows it
  let enterTimer: ReturnType<typeof setTimeout> | undefined; // an Enter waits this long to see whether more input follows it
  // Every short window here (the Enter's 15 ms, the CRLF pairing) uses performance.now(), not Date.now(): a wall-clock step
  // (NTP) must not flip a decision.
  let enterAt = 0; // when the Enter's chunk was fully handled (after its draw): the deadline never moves after that, not even when a later chunk turns out to be nothing
  let quietTimer: ReturnType<typeof setTimeout> | undefined; // silence that ends a broken paste's leftovers
  let pasteTimer: ReturnType<typeof setTimeout> | undefined; // an open paste with nothing behind it for PASTE_STALE: broken
  let resizeTimer: ReturnType<typeof setTimeout> | undefined; // a burst of resize events: one redraw after the noise stops
  let resizePending: (() => void)[] = []; // calls that arrived inside that window: replayed in order once the bar is redrawn
  let mode: "keys" | "paste" | "late" | "discard" = "keys"; // the input scanner: keys, an open paste, a late paste's text, or an over-cap paste's leftovers
  let buf = ""; // keys: an unfinished escape; paste: the body so far; late: an unfinished escape or a CR; discard: the tail searched for the marker
  let scan = 0; // paste: how much of buf was already searched for the end marker (never scan it twice)
  let notice: string | undefined; // discard: the one line to print on the first dropped byte (none if no byte is dropped)
  let crLFAt = 0; // when the last byte was a CR: an LF within ENTER_WAIT of it is that Enter's other half, not a key
  let held = ""; // the tail grapheme of the last delta, which the next one may still join (a ZWJ family, a flag)
  let stash: Editor | undefined; // the draft set aside while the bar answers an approval question
  let drawnRows = 0; // how many bar rows are currently on screen (0 before the first draw or while erased)
  let drawnGap: 0 | 1 = 0; // whether a 1-row blank gap was drawn above the bar
  let drawnPartial: 0 | 1 = 0; // whether the bar dropped below a partial output line (col > 0)
  let drawnCol = 0; // the output column before the bar dropped below a partial output line
  let hasOutput = false; // whether any committed output has been written above the inline bar
  let lastCols = 0; // the size the bar on screen was drawn at
  let lastWidths: number[] = []; // display width of each bar row currently on screen, for exact reflow-up on resize
  let blockOpen = false; // a block row was written and its one blank row after it is not yet: the next output adds it
  let inBlock = false; // Term.block's own rows must not close (or gap) the block they are part of
  let col = 0; // output cursor column on the last committed output row (col == cols: the row is full, break first)
  let cur = { row: 0, col: 0 }; // the bar cursor position from the last draw (0-based relative to row 0 of the bar)
  // The one memo: the last bar lines and the layout they came from. Closing drops it, so a 1 MB draft is not kept (§7c).
  let memo:
    | {
        text: string;
        cursor: number;
        ask: string | undefined;
        cols: number;
        rows: number;
        busy: boolean;
        frame: number;
        activity: string | undefined;
        effort: string;
        branch: string | undefined;
        context: string;
        plan: string;
        tasks: string;
        approval: string;
        lines: string[];
        at: { row: number; col: number };
        bar: BarMemo | undefined;
      }
    | undefined;
  let closed = false;
  let eof = false;
  const queued: Submission[] = [];
  const waiting: ((v: Submission | undefined) => void)[] = [];
  const decoder = new TextDecoder();
  const raw = (s: string) => {
    if (s) process.stdout.write(s);
  };
  const stop = (t: ReturnType<typeof setTimeout> | undefined) => {
    clearTimeout(t);
    return undefined;
  }; // usage: t = stop(t)
  const size = () => ({
    cols: Math.max(4, process.stdout.columns || 80),
    rows: Math.max(4, process.stdout.rows || 24),
  }); // || : a 0 is no size either

  function computeBar() {
    const { cols, rows } = size();
    const color = colorOn();
    const approval = choice
      ? { question: choice.question, tool: choice.tool, alwaysable: choice.alwaysable, selected: choice.selected }
      : undefined;
    const pickView =
      !approval && picker
        ? {
            title: picker.title,
            items: picker.items,
            selected: picker.selected,
            hint: picker.hint,
            searchable: picker.searchable,
            filter: picker.filter,
            saved: picker.saved,
            status: picker.status,
            notice: picker.notice,
          }
        : undefined;
    const promptView = !approval && !pickView && prompt ? { req: prompt.req, state: prompt.state } : undefined;
    const approvalKey = approval
      ? `a\u0000${approval.question}\u0000${approval.tool}\u0000${approval.alwaysable}\u0000${approval.selected}`
      : pickView
        ? `p\u0000${picker!.id}\u0000${picker!.updateVersion}\u0000${pickView.selected}\u0000${picker!.filter}\u0000${picker!.saved ?? ""}\u0000${picker!.status ?? ""}\u0000${picker!.notice ?? ""}` // the id owns title/hint; updateVersion tracks live item refreshes
        : promptView
          ? `t\u0000${promptId}\u0000${promptView.state.text}\u0000${promptView.state.cursor}`
          : "";
    // The bar is rendered only when something it shows changed: a shimmer frame alone rewrites its one row (drawStatus), so a
    // 1 MB draft is not re-laid out ten times a second. The layout memo inside is still reused.
    const contextKey = context ? `${context.used}/${context.limit}` : "";
    const tasksKey = tasks ? `${tasks.done}/${tasks.total}` : "";
    const planKey = plan ? "1" : "0";
    if (
      !(
        memo &&
        memo.text === ed.text &&
        memo.cursor === ed.cursor &&
        memo.ask === askText &&
        memo.cols === cols &&
        memo.rows === rows &&
        memo.busy === busy &&
        memo.frame === frame &&
        memo.activity === activity &&
        memo.effort === effort &&
        memo.branch === branch &&
        memo.context === contextKey &&
        memo.plan === planKey &&
        memo.tasks === tasksKey &&
        memo.approval === approvalKey
      )
    ) {
      const out = renderBar(
        ed,
        {
          cols,
          rows,
          busy,
          frame,
          model,
          cwd: o.cwd,
          ask: askText,
          home,
          activity,
          effort,
          branch,
          context,
          plan,
          tasks,
          approval,
          picker: pickView,
          prompt: promptView,
        },
        memo?.bar,
      );
      memo = {
        text: ed.text,
        cursor: ed.cursor,
        ask: askText,
        cols,
        rows,
        busy,
        frame,
        activity,
        effort,
        branch,
        context: contextKey,
        plan: planKey,
        tasks: tasksKey,
        approval: approvalKey,
        lines: out.lines,
        at: out.cursor,
        bar: out.memo,
      };
    }
    const m = memo!;
    const activityInStatus = Boolean(busy && activity && !approval && !pickView && !promptView && rows < 6);
    const lines = [
      ...m.lines.slice(0, -1),
      statusLine({
        cols,
        frame,
        model,
        cwd: o.cwd,
        home,
        effort,
        branch,
        late: mode === "late",
        activity,
        activityInStatus,
        color,
        context,
        plan,
        tasks,
      }),
    ];
    return { lines, at: m.at, cols, rows };
  }

  // Erase the inline bar and restore the cursor to the exact end of committed output above it.
  function eraseSeq(): string {
    if (!drawnRows) return "";
    let s = "";
    const up = cur.row + drawnGap;
    if (up > 0) s += `${ESC}${up}A`;
    s += `\r${ESC}J`;
    if (drawnPartial) s += `${ESC}1A${ESC}${Math.min(drawnCol, size().cols - 1) + 1}G`;
    drawnRows = 0;
    drawnGap = 0;
    drawnPartial = 0;
    return s;
  }

  // Draw the inline bar directly below committed output (no DECSTBM, no bottom pinning).
  function drawSeq(lines: string[], at: { row: number; col: number }, cols: number, rows: number): string {
    let s = "";
    const partial: 0 | 1 = col > 0 ? 1 : 0;
    const gap: 0 | 1 = hasOutput && rows >= 5 ? 1 : 0;
    if (partial) s += "\r\n";
    if (gap) s += "\r\n";
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) s += "\r\n";
      s += `${ESC}2K${lines[i]}`;
    }
    const up = lines.length - 1 - at.row;
    if (up > 0) s += `${ESC}${up}A`;
    s += `${ESC}${Math.min(at.col, cols - 1) + 1}G`;
    drawnRows = lines.length;
    drawnGap = gap;
    drawnPartial = partial;
    drawnCol = col;
    cur = at;
    lastCols = cols;
    lastWidths = lines.map((l) => width(l));
    return s;
  }

  function draw() {
    // A resize burst owns the screen until its one redraw: a half-drawn bar at a size that is already gone is worse than a
    // bar that is 50 ms late, and the debounced draw renders the latest editor/question/busy state.
    if (closed || resizeTimer) return;
    const { lines, at, cols, rows } = computeBar();
    raw(eraseSeq() + drawSeq(lines, at, cols, rows));
  }

  // A shimmer frame rewrites ONLY the activity row (or the status row when the activity lives there): the input rows are the
  // same, and rewriting the whole bar ten times a second flickers on a big draft and repaints every row over SSH.
  function drawStatus() {
    if (closed || !drawnRows || resizeTimer || choice || picker || prompt || !busy || !activity) return;
    const { cols, rows } = size();
    const color = colorOn();
    const target = rows >= 6 ? 0 : drawnRows - 1;
    const text =
      rows >= 6
        ? theme.shimmer(clip(flat(clean(activity)), Math.max(1, cols - width(theme.ACTIVITY_MARK))), frame, color)
        : statusLine({
            cols,
            frame,
            model,
            cwd: o.cwd,
            home,
            effort,
            branch,
            late: mode === "late",
            activity,
            activityInStatus: true,
            color,
            context,
            plan,
            tasks,
          });
    let s = "";
    const delta = target - cur.row;
    if (delta < 0) s += `${ESC}${-delta}A`;
    else if (delta > 0) s += `${ESC}${delta}B`;
    s += `\r${ESC}2K${text}`;
    if (delta < 0) s += `${ESC}${-delta}B`;
    else if (delta > 0) s += `${ESC}${delta}A`;
    s += `${ESC}${Math.min(cur.col, cols - 1) + 1}G`;
    raw(s);
  }

  // Everything written here is already clean text: the caller holds a trailing CR for its LF and clean() shows a bare CR as ␍,
  // so no CR reaches this loop. A CR here would move the real cursor to column 0 while col keeps counting: if a caller ever
  // sends one, it must reset col (raw mode has no ONLCR and no CR handling below).
  const write = (s: string) => {
    if (closed) return;
    // The resize window owns the screen: the bar has already moved with the window and the wipe is still to come, so a row
    // written now lands where a row is about to be erased. Hold the whole call and replay it after the one redraw (§7c): a
    // queued string would arrive with the block/column state already changed by the calls that queued it.
    if (resizeTimer) {
      resizePending.push(() => write(s));
      return;
    }
    if (!s && !held) return;
    const h = held;
    held = "";
    s = h + s;
    // A block is followed by exactly one blank row. The next output adds it, unless it already starts with a newline: that
    // newline is the blank (a prompt's own leading newline, or the ◆ opener after a turn boundary), so it is never doubled.
    if (!inBlock && blockOpen) {
      blockOpen = false;
      if (!startsWithNl(s)) s = "\n" + s;
    }
    // A grapheme can be cut between two deltas (an emoji family, a flag, a base and its VS16): its tail waits for the rest, so
    // col counts the joined grapheme once. It is shown as soon as the next write does not extend it (see write("")).
    const tail = graphemes(s.length > 32 ? s.slice(-32) : s).at(-1)?.segment ?? "";
    if (s.length > h.length && joinable(tail)) {
      // a held tail alone is a flush, not a hold (a second 👨 must still be held)
      held = tail;
      s = s.slice(0, s.length - tail.length);
    }
    if (!s) return;
    const { cols } = size();
    let out = eraseSeq();
    if (col >= cols) {
      // the previous line filled the row: break now, never leave a pending wrap
      out += "\r\n";
      col = 0;
      if (s.startsWith("\n")) s = s.slice(1); // the break this newline would have made is already done
    }
    for (const part of s.split(SGR)) {
      if (!part) continue;
      if (SGR.test(part)) {
        out += part;
        continue;
      } // colour takes no columns: counting it would wrap coloured lines early
      for (const g of SEG.segment(part)) {
        if (g.segment === "\n") {
          out += "\r\n";
          col = 0;
          continue;
        } // raw mode has no ONLCR: a line break needs its CR
        if (g.segment === "\t") {
          // a tab jumps to the next stop, clamped at the last column; the count must follow
          out += "\t";
          col = Math.min(cols - 1, (Math.floor(col / 8) + 1) * 8);
          continue;
        }
        const w = width(g.segment);
        if (w > 0 && col + w > cols) {
          out += "\r\n";
          col = 0;
        }
        out += g.segment;
        col += w;
      }
    }
    hasOutput = true;
    const bar = computeBar();
    out += drawSeq(bar.lines, bar.at, bar.cols, bar.rows);
    raw(out);
  };

  // Term knows at submit time whether a question was showing: an answer is read as one wherever the main loop is, never as a
  // steer, and a steer typed before the question came up never answers it.
  function submit(text: string, answer: boolean) {
    const s = { text, answer };
    const w = waiting.shift();
    if (w) w(s);
    else queued.push(s);
  }
  // A submission already queued when stdin ended still runs: only an empty queue means there is nothing left to read.
  const next = (): Promise<Submission | undefined> =>
    queued.length
      ? Promise.resolve(queued.shift())
      : eof
        ? Promise.resolve(undefined)
        : new Promise((res) => waiting.push(res));

  // Command output starts on a line of its own: a streamed answer may have ended mid-line ("Hello from the modelmodel: x"),
  // and a grapheme held back from the last delta is still part of that line.
  const writeLine = (s: string) => {
    if (resizeTimer) {
      resizePending.push(() => writeLine(s));
      return;
    } // the column it tests is settled at replay
    if (col > 0 || held) write("\n");
    write(s);
  };

  // Plain scrollback rows: 2-space indent, no fill (§7c retired the grey block). `cont` appends to the rows already on
  // screen. The blank row around a block is written on demand, so three rows in a row have one blank row between them.
  const block = (text: string, cont = false) => {
    if (closed) return;
    if (resizeTimer) {
      resizePending.push(() => block(text, cont));
      return;
    } // blockOpen and the width settle at replay
    inBlock = true;
    if (cont && !blockOpen) cont = false;
    if (!cont) {
      if (blockOpen) {
        blockOpen = false;
        write("\n");
      } // one blank row between blocks
      else {
        writeLine("");
        write("\n");
      } // end a partial line, then the blank row before the block
    }
    const width = Math.max(1, size().cols - 2);
    for (const row of blockRows(text, width)) write(`  ${row}\n`);
    blockOpen = true;
    inBlock = false;
  };

  // Close the approval selector: show the cursor, restore the stashed draft, answer the waiting promise. Fail-closed callers
  // pass "no" (Esc, Ctrl+C, abort, a closed bar).
  const resolveChoice = (a: Approval) => {
    const c = choice;
    if (!c) return;
    choice = undefined;
    c.signal.removeEventListener("abort", c.onAbort);
    raw(`${ESC}?25h`);
    if (stash) {
      ed = stash;
      stash = undefined;
    }
    c.resolve(a);
    draw();
  };

  const resolvePicker = (v: string | undefined) => {
    const p = picker;
    if (!p) return;
    picker = undefined;
    const unsub = p.unsubscribe;
    p.unsubscribe = undefined;
    if (unsub) {
      try {
        unsub();
      } catch {}
    }
    raw(`${ESC}?25h`);
    if (stash) {
      ed = stash;
      stash = undefined;
    }
    p.resolve(v);
    draw();
  };

  // Close the inline prompt: the cursor comes back, the draft returns, and the caller gets the value (or undefined). The value is
  // handed to the caller only; it is never queued as a submission and never entered into any history.
  const resolvePrompt = (v: string | undefined) => {
    const p = prompt;
    if (!p) return;
    prompt = undefined;
    raw(`${ESC}?25h`);
    if (stash) {
      ed = stash;
      stash = undefined;
    }
    p.resolve(v);
    draw();
  };

  // Ctrl+S: save the highlighted item as the default through the caller's hook, and show its answer in place. The
  // picker stays open and the highlighted item stays where it was; a failed save keeps the old (default) label.
  const savePicked = async () => {
    const p = picker;
    if (!p || !p.onSave || p.saving || p.selectionCleared || p.selected < 0) return;
    const item = pickMatches(p)[p.selected];
    if (!item) return;
    if (p.canConfirm) {
      const check = p.canConfirm(item.value);
      if (check === false) {
        p.selectionCleared = true;
        p.selected = -1;
        p.selectedValue = undefined;
        p.status = "model list changed; select again";
        p.updateVersion++;
        draw();
        return;
      }
      if (typeof check === "string") {
        p.status = check;
        p.updateVersion++;
        draw();
        return;
      }
    }
    const targetValue = item.value;
    p.saving = true;
    p.status = "saving...";
    draw();
    let status: string;
    let ok = false;
    try {
      const r = await p.onSave(targetValue);
      status = typeof r === "string" && r ? r : "saved as default";
      ok = true;
    } catch (e) {
      status = `save failed: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (picker !== p) return; // the picker closed or was replaced while the save ran
    p.saving = false;
    if (ok) p.saved = targetValue;
    p.status = clean(status);
    p.updateVersion++;
    draw();
  };

  // One key, applied to the editor. Ctrl+C and Ctrl+D are the caller's: they never change the bar. While the approval
  // selector is up every key belongs to it; unknown keys are ignored, so a stray paste or a draft key can never approve.
  const press = (k: Key) => {
    if (choice) {
      const c = choice;
      if (k.kind === "ctrlC") {
        resolveChoice("no");
        o.onCtrlC();
        return;
      } // abort the turn, deny the call
      if (k.kind === "up") {
        c.selected = Math.max(0, c.selected - 1);
        draw();
        return;
      }
      if (k.kind === "down") {
        c.selected = Math.min(c.values.length - 1, c.selected + 1);
        draw();
        return;
      }
      if (k.kind === "enter") {
        resolveChoice(c.values[c.selected]!);
        return;
      }
      if (k.kind === "text") {
        for (const ch of k.text) {
          if (ch === "\t") {
            c.selected = (c.selected + 1) % c.values.length;
            draw();
            continue;
          }
          if (ch === "1" || ch === "y" || ch === "Y") {
            resolveChoice("yes");
            return;
          }
          if (ch === "2" || ch === "n" || ch === "N") {
            resolveChoice("no");
            return;
          }
          if ((ch === "3" || ch === "a" || ch === "A") && c.alwaysable) {
            resolveChoice("always");
            return;
          }
        }
      }
      return; // ctrlD, ctrlT, paste, delete, arrows left/right...: ignored, never an answer
    }
    if (picker) {
      const p = picker;
      const shown = pickMatches(p);
      const n = shown.length;
      if (k.kind === "ctrlC") {
        resolvePicker(undefined);
        return;
      }
      if (k.kind === "ctrlS") {
        void savePicked();
        return;
      }
      if (k.kind === "up" && n) {
        p.selected = p.selectionCleared || p.selected < 0 ? n - 1 : (p.selected - 1 + n) % n;
        p.selectionCleared = false;
        p.selectedValue = shown[p.selected]?.value;
        draw();
        return;
      }
      if ((k.kind === "down" || k.kind === "ctrlT") && n) {
        p.selected = p.selectionCleared || p.selected < 0 ? 0 : (p.selected + 1) % n;
        p.selectionCleared = false;
        p.selectedValue = shown[p.selected]?.value;
        draw();
        return;
      }
      if (k.kind === "enter") {
        // A searchable picker with no matches has nothing to select: Enter must not close it and cancel the command.
        // Backspace edits the query, and only Esc/Ctrl+C leave the picker.
        if (p.searchable && n === 0) return;
        if (p.selectionCleared || p.selected < 0 || !shown[p.selected]) {
          p.status = "model list changed; select again";
          p.updateVersion++;
          draw();
          return;
        }
        const value = shown[p.selected]!.value;
        if (p.canConfirm) {
          const check = p.canConfirm(value);
          if (check === false) {
            p.selectionCleared = true;
            p.selected = -1;
            p.selectedValue = undefined;
            p.status = "model list changed; select again";
            p.updateVersion++;
            draw();
            return;
          }
          if (typeof check === "string") {
            p.status = check;
            p.updateVersion++;
            draw();
            return;
          }
        }
        resolvePicker(value);
        return;
      }
      if (k.kind === "backspace" && p.searchable) {
        if (p.filter) {
          const b = at(p.filter, p.filter.length, true); // one grapheme, not one UTF-16 unit
          p.filter = b ? p.filter.slice(0, b.start) : "";
          p.selected = 0;
          p.selectionCleared = false;
          p.selectedValue = pickMatches(p)[0]?.value;
          p.status = undefined;
          draw();
        }
        return;
      }
      if (k.kind === "text") {
        if (p.searchable) {
          let typed = "";
          let moved = false;
          for (const ch of k.text) {
            if (ch === "\t") {
              if (n) {
                p.selected = p.selectionCleared || p.selected < 0 ? 0 : (p.selected + 1) % n;
                p.selectionCleared = false;
                p.selectedValue = shown[p.selected]?.value;
                moved = true;
              }
            } else typed += ch;
          }
          if (typed) {
            p.filter += typed;
            p.selected = 0;
            p.selectionCleared = false;
            p.selectedValue = pickMatches(p)[0]?.value;
            p.status = undefined;
          }
          if (typed || moved) draw();
          return;
        }
        if (n) {
          const was = p.selected;
          const wasCleared = p.selectionCleared;
          for (const ch of k.text) {
            if (ch === "\t") {
              p.selected = p.selectionCleared || p.selected < 0 ? 0 : (p.selected + 1) % n;
              p.selectionCleared = false;
              p.selectedValue = shown[p.selected]?.value;
            }
          }
          if (p.selected !== was || p.selectionCleared !== wasCleared) draw();
        }
      }
      return;
    }
    if (prompt) {
      const r = promptEdit(prompt.state, k);
      prompt.state = r.state;
      if (r.cancel) {
        resolvePrompt(undefined);
        return;
      }
      if (r.submit !== undefined) {
        resolvePrompt(r.submit);
        return;
      }
      draw();
      return;
    }
    if (k.kind === "ctrlC") {
      o.onCtrlC();
      return;
    }
    if (k.kind === "ctrlT") {
      o.onCtrlT?.();
      return;
    }
    if (k.kind === "ctrlD") {
      // only on an empty bar; while a turn runs it does nothing (Ctrl+C stops the turn)
      if (!ed.text && !busy) o.onExit();
      return;
    }
    if (k.kind === "text" && k.text === "\t" && askText === undefined && o.complete) {
      const done = o.complete(ed.text, ed.cursor);
      if (done) {
        ed = state(done.text, done.cursor, ed.history);
        return;
      }
    }
    const was = ed;
    const r = edit(ed, k);
    // an answer to an approval question is not a command: ↑ must not offer it again
    ed = askText !== undefined && r.submit !== undefined ? state("", 0, was.history) : r.state;
    if (r.submit !== undefined) submit(r.submit, askText !== undefined);
  };

  // The pending Enter, applied now: stdin ended, or a question came up before its window ran out. It is the user's own send.
  const flushEnter = () => {
    if (!enterAt) return;
    enterTimer = stop(enterTimer);
    enterAt = 0;
    press({ kind: "enter" });
  };
  const fireEnter = () => {
    flushEnter();
    draw();
  };
  // An unfinished escape sequence is open: keys mode only, where buf is the sequence, never a paste body.
  const escOpen = () => mode === "keys" && buf !== "";
  // An Enter with nothing behind it for ENTER_WAIT is a send; anything that arrives first turns it into a line break. Its
  // deadline is fixed once its chunk has finished being handled, so the draw of that chunk (a large draft) is not mistaken
  // for time with no input. While an escape is unfinished the decision waits: the next chunk may still complete a key behind
  // the Enter (and if it completes to nothing, the Enter is still a send, at its original deadline).
  const waitEnter = () => {
    enterTimer = stop(enterTimer);
    if (!enterAt || escOpen()) return;
    const left = enterAt + ENTER_WAIT - performance.now();
    if (left <= 0) fireEnter();
    else enterTimer = setTimeout(fireEnter, left);
  };
  const armEnter = () => {
    enterAt = performance.now();
    waitEnter();
  };
  // Silence ends a broken paste: keys again, so a terminal that never sends ESC[201~ cannot lock the bar. It only acts while the
  // scanner is still in discard, and every way out of discard clears the timer first.
  const quietEnd = () => {
    quietTimer = undefined;
    notice = undefined;
    if (mode !== "discard") return;
    mode = "keys";
    buf = "";
  };
  // A broken paste's body is text; up to 5 trailing bytes that could start ESC[201~ are not: they stay in buf for the marker.
  const cutPaste = (s: string) => {
    const n = markerTail(s);
    buf = s.slice(s.length - n);
    return pasted(s.slice(0, s.length - n));
  };
  // An over-cap paste's bytes are dropped (never keys) until its end marker or a quiet gap, so a `/exit` line inside it cannot
  // run. The marker tail cutPaste kept is already in buf; nothing of it is dropped or reported.
  const toDiscard = (line: string) => {
    pasteTimer = stop(pasteTimer);
    mode = "discard";
    notice = line;
    quietTimer = stop(quietTimer);
    quietTimer = setTimeout(quietEnd, PASTE_QUIET);
  };
  const armPaste = () => {
    pasteTimer = stop(pasteTimer);
    pasteTimer = setTimeout(staleEnd, PASTE_STALE);
  };
  // An unfinished escape nobody completed: keys mode drops it; a late paste does too, except a lone ESC, which is the user's Esc and
  // ends the state. A held CR waits for its LF; a prefix that could still be the end marker waits for the marker.
  const escTimeout = () => {
    escTimer = undefined;
    if (mode !== "late") {
      buf = "";
      if (choice)
        resolveChoice("no"); // a lone Esc while the selector is up denies the call
      else if (picker)
        resolvePicker(undefined); // a lone Esc cancels the picker
      else if (prompt) resolvePrompt(undefined); // ...and a lone Esc cancels the inline prompt
      waitEnter();
      return;
    }
    if (!buf.startsWith("\x1b") || markerPrefix(buf)) return;
    const esc = buf === "\x1b";
    buf = "";
    if (esc) {
      mode = "keys";
      draw();
    }
  };
  // The escape timer in a late paste: a lone ESC is the Esc key, a held CR waits for its LF, a prefix that could still be the end
  // marker waits for it, and any other unfinished escape is dropped after KEY_WAIT, as in keys mode.
  const armLate = () => {
    escTimer = stop(escTimer);
    if (!buf.startsWith("\x1b") || markerPrefix(buf)) return;
    escTimer = setTimeout(escTimeout, KEY_WAIT);
  };
  // A paste that stalls for PASTE_STALE is broken, not slow: the bytes that came are kept as typed text, and the bytes that
  // follow are pasted as text too (a late paste) until its end marker or a key a paste cannot contain. Nothing is dropped, so
  // there is no notice.
  const staleEnd = () => {
    if (mode !== "paste" || eof) return; // only an open paste may go stale, and not after stdin ended
    pasteTimer = stop(pasteTimer);
    mode = "late";
    press(cutPaste(buf)); // the body becomes text; a marker cut across the transition stays in buf
    armLate();
    draw();
  };

  // One scanner for the whole input stream, with an explicit mode: keys, an open paste, a late paste's text, or an over-cap
  // paste's leftovers. Chunk
  // boundaries are the terminal's choice, so every rule (CRLF, an Enter pending across chunks, an escape cut in two) is state
  // here, never a guess from one chunk. parseKeys stays pure; this only strips whole keys and pastes off the stream.
  function onData(chunk: Uint8Array) {
    let input = decoder.decode(chunk, { stream: true });
    if (!input) return; // half a UTF-8 character: nothing has arrived yet, so timers keep their meaning
    const events: Key[] = [];
    // An unfinished escape from the previous chunk defers a pending Enter's decision (§7b): not its deadline decides, but the
    // escape's own outcome (a key behind the Enter, or nothing).
    const deferred = escOpen();
    let escKey = false; // an escape open at this chunk's start that completed to a key or a paste: that is input behind the Enter
    // The answer comes from the key parse below, not from a second scan of the resumed escape: a held paste marker must not copy
    // its body twice. Completing to no key is not input, so the Enter's own deadline decides.
    let crAtEnd = false; // the keys text ended with a CR: its LF half may arrive in the next chunk, after this chunk's draw
    let redraw = false; // the late paste ended: the status row loses its hint even when no key was pressed
    // The LF half of a CRLF cut across chunks is not input: the pending Enter is still a send. Only within its 15 ms window.
    if (crLFAt) {
      if (input.startsWith("\n") && performance.now() - crLFAt <= ENTER_WAIT) input = input.slice(1);
      crLFAt = 0;
      if (!input) return;
    }
    escTimer = stop(escTimer);
    // Whether the stream really holds more input after this chunk: an open paste or a broken paste's leftovers. An unfinished
    // escape is not that yet: it may complete to a key (input behind the Enter) or to nothing (not input at all).
    const moreInput = () => mode !== "keys";
    while (input) {
      if (mode === "discard") {
        // what follows a broken paste: dropped, never keys, so a `/exit` line inside it cannot run
        buf += input;
        const end = buf.indexOf(CLOSE); // its end marker can be split across two chunks too
        if (end >= 0) {
          if (end > 0 && notice !== undefined) writeLine(`${notice}\n`); // only real bytes get the one line
          notice = undefined;
          quietTimer = stop(quietTimer); // its real end marker came: the quiet rule must not fire into the next paste
          mode = "keys";
          input = buf.slice(end + CLOSE.length);
          buf = "";
          continue;
        }
        const keep = markerTail(buf); // bytes that could still become the end marker are not dropped yet
        if (buf.length > keep && notice !== undefined) {
          writeLine(`${notice}\n`);
          notice = undefined;
        }
        buf = buf.slice(buf.length - keep);
        quietTimer = stop(quietTimer);
        quietTimer = setTimeout(quietEnd, PASTE_QUIET); // quiet: keys again
        input = "";
        break;
      }
      if (mode === "paste") {
        // an open paste is followed here, not re-scanned from its start, so a long one stays cheap
        buf += input;
        const from = Math.max(0, scan - (CLOSE.length - 1)); // where it stopped last time, less a marker cut in two
        const end = buf.indexOf(CLOSE, from);
        if (end < 0) {
          scan = buf.length;
          if (buf.length > PASTE_MAX) {
            // over the cap: the bytes so far are text, the rest belongs to the broken paste
            events.push(cutPaste(buf));
            toDiscard(PASTE_OVER);
          } else armPaste(); // every chunk pushes the deadline out: a real slow paste is never cut
          input = "";
          break;
        }
        events.push(pasted(buf.slice(0, end)));
        pasteTimer = stop(pasteTimer);
        input = buf.slice(end + CLOSE.length);
        mode = "keys";
        buf = "";
        continue;
      }
      if (mode === "late") {
        // a stale paste: what follows is pasted text until the end marker or a key a paste cannot contain
        const text = buf + input;
        buf = "";
        input = "";
        let run = ""; // the text before the marker/key: one paste block, so CRLF and CR become LF in pasted()
        let stop: { kind: "marker" | "key" | "hold"; at: number; key?: Key; len?: number; hold?: string } | undefined;
        for (let i = 0; i < text.length; ) {
          const ch = text[i]!;
          if (ch === "\x03" || ch === "\x04" || ch === "\x13") {
            const kind = ch === "\x03" ? "ctrlC" : ch === "\x04" ? "ctrlD" : "ctrlS";
            stop = { kind: "key", at: i, key: { kind }, len: 1 };
            break;
          }
          if (ch !== "\x1b") {
            run += ch;
            i++;
            continue;
          }
          if (text.startsWith(CLOSE, i)) {
            stop = { kind: "marker", at: i, len: CLOSE.length };
            break;
          }
          const e = escape(text, i);
          if (e.rest) {
            stop = { kind: "hold", at: i, hold: text.slice(i) };
            break;
          }
          if (e.key && ENDS.has(e.key.kind)) {
            stop = { kind: "key", at: i, key: e.key, len: e.len };
            break;
          }
          if (e.key?.kind === "paste") {
            run += e.key.text;
            i += e.len;
            continue;
          } // a nested paste's body is text too
          if (e.key?.kind === "text") run += e.key.text; // Alt+Enter: a line break in the box, never a send
          i += e.len; // an escape that is not a key (an unknown one, SGR, ESC x): dropped, exactly as in keys mode
        }
        // A CR at the very end may get its LF in the next chunk: hold it, so CRLF stays one line break.
        if (!stop && text.endsWith("\r") && run.endsWith("\r")) {
          run = run.slice(0, -1);
          stop = { kind: "hold", at: text.length - 1, hold: "\r" };
        }
        if (run) events.push(pasted(run));
        if (stop?.kind === "hold") {
          buf = stop.hold!;
          armLate();
          break;
        } // the next chunk (or the escape timer) decides
        if (stop) {
          // the marker or a key ends the state; the rest of this chunk is read as keys again
          mode = "keys";
          input = text.slice(stop.at + stop.len!);
          redraw = true;
          if (stop.kind === "key") events.push(stop.key!);
          if (input) continue;
        }
        break;
      }
      // keys: a bracketed paste that opens here owns everything after the marker (CRLF inside it only becomes LF at the end)
      const text = buf + input;
      buf = "";
      input = "";
      // The first OPEN after the last CLOSE can have no CLOSE after it: a paste the terminal cut short (a body or an earlier
      // complete paste may contain markers of its own, so searching from the last CLOSE is what keeps two pastes apart).
      const lastClose = text.lastIndexOf(CLOSE);
      const op = text.indexOf(OPEN, lastClose < 0 ? 0 : lastClose + CLOSE.length);
      if (op >= 0) {
        const body = text.slice(op + OPEN.length);
        const before = scanKeys(text.slice(0, op));
        // keys typed before the marker still land, in order; an unfinished escape right before it is dropped, never pasted
        events.push(...before.events);
        // A paste that starts where the held escape left off is that escape's outcome, so it is input behind the Enter too.
        if (deferred && enterAt) escKey = before.first || op === 0;
        if (body.length > PASTE_MAX) {
          events.push(cutPaste(body));
          toDiscard(PASTE_OVER);
        } else {
          mode = "paste";
          buf = body;
          scan = body.length;
          armPaste();
        }
        break;
      }
      // CRLF is one line break (CR alone is an Enter too) and parseKeys owns that rule, so a complete paste in this chunk keeps
      // its own body intact: pasteText normalises it once, never twice (a CR CR LF lost a line when both ran).
      const r = scanKeys(text);
      events.push(...r.events);
      if (deferred && enterAt) escKey = r.first;
      // A CR at the very end of the keys stream may get its LF in the next chunk (a terminal can map Enter to CRLF, Alt+Enter's
      // CR included): within the window that LF is its other half, not a key. After it, a lone LF is an Enter of its own. The
      // window is stamped after the draw, like the Enter's: drawing is not time with no input.
      crAtEnd = text.endsWith("\r");
      if (r.rest) {
        // an unfinished escape sequence (ESC, ESC [, ESC O): dropped once nothing comes to complete it
        buf = r.rest;
        escTimer = setTimeout(escTimeout, KEY_WAIT);
      }
      break;
    }
    // An Enter pending from the previous chunk is a line break when this one brought anything behind it, and it stays first in
    // line. A chunk that yielded nothing (an unknown ESC x is dropped) is not input: the Enter keeps waiting out its deadline.
    // The deadline is fixed: input that arrives after it is a send already, even when a busy loop made the timer run late.
    // An escape that was already open is the one exception: a key behind it is real input (a line break); completing to no
    // key is not input, so the decision falls back to the Enter's own deadline.
    let flushed = false;
    if (enterAt && (events.length || mode !== "keys")) {
      if (escKey || performance.now() - enterAt < ENTER_WAIT) {
        events.unshift(NL);
        enterTimer = stop(enterTimer);
        enterAt = 0;
      } else {
        flushEnter();
        flushed = true;
      } // a send changes the box even when this chunk produced no key
    }
    let armed = false;
    let answered = false; // the selector resolved earlier in this chunk: keys behind the answer are not a draft submission
    events.forEach((k, n) => {
      if (answered) return;
      // Enter is a line break when another key or an open paste follows it in this chunk, and a send only when it is the last
      // thing the stream has held for 15 ms (an unfinished escape waits for its own resolution first). Either way the bar is
      // asked for a whole block, and the line break comes before whatever followed it.
      if (k.kind === "enter") {
        if (choice || picker || prompt) {
          // the selector's/prompt's Enter confirms now; it is never a line break in a hidden draft
          press(k);
          answered = true;
          return;
        }
        if (n < events.length - 1 || moreInput()) press(NL);
        else armed = true; // stamped after this chunk's draw: drawing is not input
        return;
      }
      const wasChoice = choice;
      const wasPicker = picker;
      press(k);
      // "n" resolves the selector and restores the stashed draft; the CRLF of the same keystroke must not then submit that
      // draft as a steer. Every key after the answer in the same chunk belongs to the answer, not to the bar.
      if ((wasChoice && !choice) || (wasPicker && !picker)) answered = true;
    });
    if (enterAt) waitEnter(); // nothing came behind it: still a send, on the deadline it arrived with
    if (events.length || flushed || redraw) draw();
    if (crAtEnd) crLFAt = performance.now(); // the CRLF pairing window starts after the draw too
    if (armed) armEnter(); // the window starts after this chunk is fully handled, draw included
  }

  const onEnd = () => {
    eof = true;
    // An Enter typed just before stdin ended is a send: the draft it was written on is submitted, not lost.
    flushEnter();
    if (picker) resolvePicker(undefined); // EOF must settle an open picker, or the caller waits forever
    if (prompt) resolvePrompt(undefined); // ...and an open prompt: nothing more can be typed into it
    if (choice) resolveChoice("no"); // ...and an open approval selector: fail closed, never leave the caller waiting
    pasteTimer = stop(pasteTimer);
    quietTimer = stop(quietTimer);
    for (const w of waiting.splice(0)) w(undefined);
  };
  // A burst of resize events (an IDE panel dragged) redraws once, after the noise stops (§7c: 50 ms). The old inline bar may
  // have reflowed into k rows per row when the window got narrower, so we move up by the worst-case reflow height, clear to
  // the bottom, and redraw once at the new width.
  const onResize = () => {
    if (closed) return;
    resizeTimer = stop(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = undefined;
      const { cols, rows } = size();
      if (drawnRows > 0) {
        // Compute exact reflowed physical rows above the cursor using each bar row's actual width rather than assuming
        // every row filled lastCols (which over-erases committed output above short rows in a multi-line draft).
        let barUp = 0;
        if (cols < lastCols) {
          for (let i = 0; i < cur.row; i++) barUp += Math.max(1, Math.ceil((lastWidths[i] ?? 0) / cols));
          barUp += Math.floor(cur.col / cols);
        } else {
          barUp = cur.row;
        }
        const up = Math.min(rows - 1, barUp + drawnGap);
        raw(`${up > 0 ? `${ESC}${up}A` : ""}\r${ESC}J`);
        drawnRows = 0;
        drawnGap = 0;
        drawnPartial = 0;
        lastWidths = [];
      }
      col = 0;
      draw();
      const queued = resizePending; // calls the window held back: replayed now, at the new bar, so the wipe cannot eat them
      resizePending = [];
      for (const f of queued) f();
    }, 50);
  };
  // Every way out (a normal exit, Ctrl+C, Ctrl+D, EOF, SIGTERM, a crash) lands here: the terminal goes back as it was.
  const restore = () => {
    if (closed) return;
    resizeTimer = stop(resizeTimer); // a pending redraw never runs after the bar is gone
    if (resizePending.length) {
      const q = resizePending;
      resizePending = [];
      for (const f of q) f();
    } // the drag held them back: replay above the bar
    if (held) write(""); // a grapheme still waiting for its pair is the last piece of the line it was streamed on
    if (choice) {
      // a bar closing while its selector waits must answer, or the approval promise never settles
      const c = choice;
      choice = undefined;
      c.signal.removeEventListener("abort", c.onAbort);
      raw(`${ESC}?25h`);
      c.resolve("no");
    }
    if (picker) {
      const p = picker;
      picker = undefined;
      const unsub = p.unsubscribe;
      p.unsubscribe = undefined;
      if (unsub) {
        try {
          unsub();
        } catch {}
      }
      raw(`${ESC}?25h`);
      p.resolve(undefined);
    }
    if (prompt) {
      const p = prompt;
      prompt = undefined;
      raw(`${ESC}?25h`);
      p.resolve(undefined);
    }
    closed = true;
    if (timer) clearInterval(timer);
    timer = undefined;
    escTimer = stop(escTimer);
    enterTimer = stop(enterTimer);
    enterAt = 0;
    quietTimer = stop(quietTimer);
    pasteTimer = stop(pasteTimer);
    memo = undefined;
    process.stdin.off("data", onData);
    process.stdin.off("end", onEnd);
    process.stdout.off("resize", onResize);
    process.off("exit", restore);
    try {
      process.stdin.setRawMode?.(false);
    } catch {
      /* the tty is already gone */
    }
    // Wipe the transient inline bar so the shell prompt lands cleanly right below the last committed output.
    const wipe = eraseSeq();
    raw(`${wipe}${ESC}?2004l${ESC}?25h${col > 0 ? "\r\n" : ""}`);
  };

  const spin = () => {
    frame++;
    drawStatus();
  };

  // §7c interactive approval: stash the draft, hide the cursor, and consume every key until one of the contract's answers
  // resolves. Enter takes the highlighted choice; Esc, Ctrl+C and an abort all deny. `always` exists only when the tool may
  // be remembered (alwaysable); on any other tool the key is ignored, so it can never approve.
  const askChoice = (req: ChoiceRequest, signal: AbortSignal): Promise<Approval> =>
    new Promise((resolve) => {
      // A closed terminal or stdin EOF owns no input: the selector could never be answered, so fail closed before hiding
      // the cursor or stashing the draft. The second guard covers the flush re-entering a close.
      if (closed || eof) {
        resolve("no");
        return;
      }
      flushEnter(); // a pending Enter is the user's own send: a steer, never an answer
      if (closed || eof) {
        resolve("no");
        return;
      }
      if (prompt) resolvePrompt(undefined); // approval takes precedence over a prompt
      if (picker) resolvePicker(undefined); // approval takes precedence over a picker
      if (choice) resolveChoice("no"); // never two selectors at once
      stash = ed;
      ed = state("", 0, ed.history);
      const values: Approval[] = req.alwaysable ? ["yes", "no", "always"] : ["yes", "no"];
      const onAbort = () => resolveChoice("no");
      choice = {
        question: req.question,
        tool: req.tool,
        alwaysable: req.alwaysable,
        selected: 0,
        values,
        resolve,
        signal,
        onAbort,
      };
      signal.addEventListener("abort", onAbort, { once: true });
      raw(`${ESC}?25l`);
      if (signal.aborted) onAbort();
      else draw();
    });
  const pick = (req: PickRequest): Promise<string | undefined> =>
    new Promise((resolve) => {
      // EOF or a legacy ask() owns the input: there is nothing to open, and stashing the draft then would clobber it.
      if (closed || choice || eof || askText !== undefined || prompt) {
        resolve(undefined);
        return;
      }
      flushEnter();
      if (closed || choice || eof || askText !== undefined || prompt) {
        resolve(undefined);
        return;
      }
      if (picker) resolvePicker(undefined);
      stash = ed;
      ed = state("", 0, ed.history);
      const filter = req.filter ?? "";
      const shown = pickMatches({ items: req.items, searchable: req.searchable, filter });
      const selected = Math.max(0, Math.min(Math.max(0, shown.length - 1), req.selected));
      // An old caller may already mark its default in the label; a new one passes `saved` explicitly.
      const saved = req.saved ?? req.items.find((i) => / \(default\)$/.test(i.label))?.value;
      const p: NonNullable<typeof picker> = {
        ...req,
        id: ++pickerId,
        selected,
        filter,
        saved,
        selectedValue: shown[selected]?.value,
        selectionCleared: false,
        updateVersion: 0,
        resolve,
      };
      picker = p;
      if (req.subscribe) {
        try {
          const unsub = req.subscribe((patch) => {
            if (picker !== p || closed) return;
            if (patch.title !== undefined) p.title = patch.title;
            if (patch.hint !== undefined) p.hint = patch.hint;
            if (patch.notice !== undefined) p.notice = patch.notice;
            if (patch.status !== undefined) p.status = patch.status;
            if (patch.items !== undefined) {
              p.items = patch.items;
              const nextShown = pickMatches(p);
              if (p.selectionCleared) {
                // F03: once cleared, never auto-select even if the same ID reappears; user must pick again.
                p.selected = -1;
                p.selectedValue = undefined;
              } else if (p.selectedValue !== undefined) {
                const idx = nextShown.findIndex((item) => item.value === p.selectedValue);
                if (idx >= 0) {
                  p.selected = idx;
                  p.selectionCleared = false;
                } else if (!p.items.some((item) => item.value === p.selectedValue)) {
                  p.selected = -1;
                  p.selectedValue = undefined;
                  p.selectionCleared = true;
                  p.status = "model list changed; select again";
                } else {
                  p.selected = nextShown.length ? 0 : -1;
                  p.selectionCleared = false;
                }
              } else {
                p.selected = nextShown.length ? Math.max(0, Math.min(nextShown.length - 1, p.selected)) : -1;
                p.selectedValue = p.selected >= 0 ? nextShown[p.selected]?.value : undefined;
              }
            }
            p.updateVersion++;
            draw();
          });
          if (typeof unsub === "function") p.unsubscribe = unsub;
        } catch {
          /* ignore subscriber setup failure */
        }
      }
      raw(`${ESC}?25l`);
      draw();
    });
  // Inline single-line prompt. It takes precedence over a picker, and never over an approval question (a closed bar or
  // EOF settles it at once, so a caller is never left waiting). `ed` is stashed for its whole life: the entered value is the
  // caller's answer, not a draft, so it never enters ed.history. The cursor STAYS VISIBLE: this is a text field the user types
  // into, and a hidden cursor gives no idea where the next character lands (a masked value shows nothing else either).
  const promptLine = (req: PromptRequest): Promise<string | undefined> =>
    new Promise((resolve) => {
      if (closed || eof || choice || askText !== undefined) {
        resolve(undefined);
        return;
      }
      flushEnter();
      if (closed || eof || choice || askText !== undefined) {
        resolve(undefined);
        return;
      }
      if (prompt) resolvePrompt(undefined);
      if (picker) resolvePicker(undefined);
      stash = ed;
      ed = state("", 0, ed.history);
      const initial = req.initial ?? "";
      prompt = { req, state: { text: initial, cursor: initial.length }, resolve };
      promptId++;
      raw(`${ESC}?25h`);
      draw();
    });
  const setBusy = (b: boolean) => {
    busy = b;
    if (b && !timer)
      timer = setInterval(spin, 100); // at most 10 frames a second; nothing runs while idle
    else if (!b && timer) {
      clearInterval(timer);
      timer = undefined;
    }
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
    block,
    send: (text: string) => submit(text, false),
    // a submission already queued when stdin ended still runs: only an empty queue means there is nothing left to read
    read: next,
    setBusy,
    setModel: (m: string) => {
      model = m;
      draw();
    },
    setActivity: (a?: string) => {
      activity = a || undefined;
      draw();
    },
    setEffort: (level: string) => {
      effort = level;
      draw();
    },
    setBranch: (b?: string) => {
      branch = b || undefined;
      draw();
    },
    setContext: (c?: { used: number; limit: number }) => {
      context = c;
      draw();
    },
    setPlan: (active: boolean) => {
      plan = active;
      draw();
    },
    setTasks: (t?: { done: number; total: number }) => {
      tasks = t;
      draw();
    },
    askChoice,
    pick,
    prompt: promptLine,
    // A question takes over the input row, and the draft being typed is set aside (never answered as if it were `y`). A pending
    // Enter is the user's own send: it is applied first, so a steer never turns into an empty "no" for the question.
    ask: (q: string | undefined) => {
      if (q !== undefined) flushEnter(); // the user's own Enter, applied before the question: a steer, never an answer
      if (q !== undefined && askText === undefined) {
        stash = ed;
        ed = state("", 0, ed.history);
      } else if (q === undefined && stash) {
        ed = stash;
        stash = undefined;
      }
      askText = q;
      draw();
    },
    close: restore,
  };
}
