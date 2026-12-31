// Coordinator-owned black-box tests for the pinned prompt bar (term.ts + its wiring in index.ts), PR 7, docs/architecture.md §7b.
// Written from the contract only, before any implementation existed.
// Implementers: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
//
// End-to-end tests run the real entry point inside a real pseudo-terminal (Bun.spawn `terminal`, ConPTY on Windows).
// ConPTY re-renders the screen with its own escape sequences (it never forwards DECSTBM), so the tests never match
// raw bytes for layout: a small VT emulator below rebuilds the screen the user would see, and the tests assert on that.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTerm, edit, initEditor, isTui, parseKeys, renderBar, type Term } from "../src/term.ts";
import { clean } from "../src/ui.ts";
import { lastSent, withoutMeter } from "./meter.ts";
import { testOn } from "./platform.ts";

type Key = ReturnType<typeof parseKeys>["events"][number];
type Editor = ReturnType<typeof initEditor>;
const k = (kind: string, text?: string) => (text === undefined ? { kind } : { kind, text }) as Key;

// Feed keys through edit(), collecting every submit.
function run(keys: Key[], s: Editor = initEditor()) {
  const submits: string[] = [];
  for (const key of keys) {
    const r = edit(s, key);
    s = r.state;
    if (r.submit !== undefined) submits.push(r.submit);
  }
  return { s, submits };
}
const typeText = (text: string) => k("text", text);
const opts = { cols: 60, rows: 20, busy: false, frame: 0, model: "fake-model", cwd: "C:\\proj" };
const width = (s: string) => Bun.stringWidth(s);
// §7c: both rules are plain `─`; while busy a ⏺ activity row sits above the top rule
const isRule = (s: string) => /^(─+( [⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] running)?|─+)$/.test(Bun.stripANSI(s).trim());
const plain = (s: string) => Bun.stripANSI(s);
const SPINNER = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/;

// ---------- a minimal VT screen: what a terminal would show after these bytes ----------
function vt(cols: number, rows: number) {
  const blank = () => Array.from({ length: cols }, () => " ");
  let g = Array.from({ length: rows }, blank);
  let r = 0,
    c = 0,
    top = 0,
    bot = rows - 1,
    saved = { r: 0, c: 0 },
    wrap = false,
    esc = "";
  const clamp = () => {
    r = Math.max(0, Math.min(rows - 1, r));
    c = Math.max(0, Math.min(cols - 1, c));
  };
  const up = (t: number, b: number, n = 1) => {
    for (let i = 0; i < n; i++) {
      g.splice(t, 1);
      g.splice(b, 0, blank());
    }
  };
  const down = (t: number, b: number, n = 1) => {
    for (let i = 0; i < n; i++) {
      g.splice(b, 1);
      g.splice(t, 0, blank());
    }
  };
  const lf = () => {
    if (r === bot) up(top, bot);
    else if (r < rows - 1) r++;
  };
  // A ZWJ joins the next glyph into the cell before it (one 👨‍👩 cluster is one 2-column cell), the width model §7b uses
  // (Bun.stringWidth per grapheme). Without this the emulator drew a family as 4 columns and wrapped a line xlr
  // correctly sent as one row.
  let last: { r: number; c: number } | undefined,
    joinNext = false;
  const put = (ch: string) => {
    // only emoji join across a ZWJ (GB11); "a‍b" stays two cells, as in a real terminal
    if (
      joinNext &&
      last &&
      /\p{Extended_Pictographic}/u.test(g[last.r]![last.c]!) &&
      /\p{Extended_Pictographic}/u.test(ch)
    ) {
      g[last.r]![last.c] += ch;
      joinNext = false;
      return;
    }
    joinNext = false;
    const w = Bun.stringWidth(ch);
    if (w === 0) {
      if (last) g[last.r]![last.c] += ch;
      else if (c > 0) g[r]![c - 1] += ch;
      if (ch === "‍") joinNext = true;
      return;
    }
    if (wrap || c + w > cols) {
      c = 0;
      lf();
      wrap = false;
    }
    g[r]![c] = ch;
    last = { r, c };
    if (w === 2 && c + 1 < cols) g[r]![c + 1] = "";
    c += w;
    if (c >= cols) {
      c = cols - 1;
      wrap = true;
    }
  };
  const csi = (body: string) => {
    const final = body.at(-1)!;
    const priv = body.startsWith("?");
    const ps = body
      .slice(priv ? 1 : 0, -1)
      .split(";")
      .map((x) => (x === "" ? NaN : Number(x)));
    const p = (i: number, d: number) => (Number.isNaN(ps[i]!) || ps[i] === undefined ? d : ps[i]!);
    if (priv) return;
    // SGR changes attributes only: like xterm and conhost, it keeps a pending wrap. ConPTY re-renders a full-width row as
    // text, an SGR, then the next row's text with no cursor move, relying on that wrap; cancelling it here drew the next
    // row's first character over the last cell (the PR 10 Windows off-by-one was this emulator, not xlr).
    if (final === "m") return;
    wrap = false;
    switch (final) {
      case "H":
      case "f":
        r = p(0, 1) - 1;
        c = p(1, 1) - 1;
        clamp();
        break;
      case "A":
        r -= p(0, 1);
        clamp();
        break;
      case "B":
        r += p(0, 1);
        clamp();
        break;
      case "C":
        c += p(0, 1);
        clamp();
        break;
      case "D":
        c -= p(0, 1);
        clamp();
        break;
      case "G":
        c = p(0, 1) - 1;
        clamp();
        break;
      case "d":
        r = p(0, 1) - 1;
        clamp();
        break;
      case "K": {
        const m = p(0, 0);
        for (let i = 0; i < cols; i++) if ((m === 0 && i >= c) || (m === 1 && i <= c) || m === 2) g[r]![i] = " ";
        break;
      }
      case "J": {
        const m = p(0, 0);
        if (m === 2 || m === 3) g = Array.from({ length: rows }, blank);
        else
          for (let y = 0; y < rows; y++)
            for (let x = 0; x < cols; x++)
              if ((m === 0 && (y > r || (y === r && x >= c))) || (m === 1 && (y < r || (y === r && x <= c))))
                g[y]![x] = " ";
        break;
      }
      case "r":
        top = p(0, 1) - 1;
        bot = p(1, rows) - 1;
        r = 0;
        c = 0;
        break;
      case "s":
        saved = { r, c };
        break;
      case "u":
        ({ r, c } = saved);
        break;
      case "S":
        up(top, bot, p(0, 1));
        break;
      case "T":
        down(top, bot, p(0, 1));
        break;
      case "L":
        if (r >= top && r <= bot) down(r, bot, p(0, 1));
        break;
      case "M":
        if (r >= top && r <= bot) up(r, bot, p(0, 1));
        break;
      case "X":
        for (let i = 0; i < p(0, 1) && c + i < cols; i++) g[r]![c + i] = " ";
        break;
      case "P": {
        const n = p(0, 1);
        g[r]!.splice(c, n);
        while (g[r]!.length < cols) g[r]!.push(" ");
        break;
      }
      case "@": {
        const n = p(0, 1);
        g[r]!.splice(c, 0, ...Array.from({ length: n }, () => " "));
        g[r]!.length = cols;
        break;
      }
      default:
        break; // m (colors) and anything else: no effect on text
    }
  };
  const feed = (s: string) => {
    for (const ch of s) {
      if (esc) {
        esc += ch;
        if (esc === "\x1b[" || esc === "\x1b]" || esc === "\x1bP" || (esc.length === 2 && esc[1] === "(")) continue;
        if (esc.startsWith("\x1b[")) {
          if (/[\x40-\x7e]/.test(ch)) {
            csi(esc.slice(2));
            esc = "";
          }
          continue;
        }
        if (esc.startsWith("\x1b]") || esc.startsWith("\x1bP")) {
          if (ch === "\x07" || esc.endsWith("\x1b\\")) esc = "";
          continue;
        }
        if (esc.startsWith("\x1b(")) {
          esc = "";
          continue;
        }
        if (esc === "\x1b7") saved = { r, c };
        else if (esc === "\x1b8") ({ r, c } = saved);
        else if (esc === "\x1bD") lf();
        else if (esc === "\x1bM") {
          if (r === top) down(top, bot);
          else if (r > 0) r--;
        }
        esc = "";
        continue;
      }
      if (ch === "\x1b" || ch < " " || ch === "\x7f") {
        last = undefined;
        joinNext = false;
      } // a cursor move ends a cluster
      if (ch === "\x1b") {
        esc = ch;
        continue;
      }
      if (ch === "\r") {
        c = 0;
        wrap = false;
        continue;
      }
      if (ch === "\n") {
        lf();
        wrap = false;
        continue;
      }
      if (ch === "\b") {
        c = Math.max(0, c - 1);
        wrap = false;
        continue;
      }
      if (ch === "\t") {
        c = Math.min(cols - 1, (Math.floor(c / 8) + 1) * 8);
        continue;
      }
      if (ch < " " || ch === "\x7f") continue;
      put(ch);
    }
  };
  const resize = (nc: number, nr: number) => {
    const ng = Array.from({ length: nr }, () => Array.from({ length: nc }, () => " "));
    for (let y = 0; y < Math.min(nr, rows); y++) for (let x = 0; x < Math.min(nc, cols); x++) ng[y]![x] = g[y]![x]!;
    g = ng;
    cols = nc;
    rows = nr;
    top = 0;
    bot = nr - 1;
    clamp();
  };
  return { feed, resize, lines: () => g.map((row) => row.join("").trimEnd()), size: () => ({ cols, rows }) };
}

// ---------- fake router (streams with an optional delay between chunks) ----------
type Reply = { texts?: string[]; delay?: number; tool?: { name: string; args: object }; gate?: Promise<unknown> }; // gate: the reply waits for it
function fakeRouter(replies: Reply[]) {
  const bodies: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // flex-context: xlr asks for the router's model list in the background; this fake is a chat-only router.
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      bodies.push(await req.json());
      const rep = replies[bodies.length - 1] ?? { texts: ["no more scripted replies"] };
      const chunks: string[] = [];
      const d = (o: object) => chunks.push(`data: ${JSON.stringify(o)}\n\n`);
      for (const t of rep.texts ?? []) d({ choices: [{ index: 0, delta: { content: t } }] });
      if (rep.tool)
        d({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: `call_${bodies.length}`,
                    type: "function",
                    function: { name: rep.tool.name, arguments: JSON.stringify(rep.tool.args) },
                  },
                ],
              },
            },
          ],
        });
      d({ choices: [{ index: 0, delta: {}, finish_reason: rep.tool ? "tool_calls" : "stop" }] });
      chunks.push("data: [DONE]\n\n");
      const stream = new ReadableStream({
        async start(ctl) {
          await rep.gate;
          for (const ch of chunks) {
            ctl.enqueue(new TextEncoder().encode(ch));
            if (rep.delay) await Bun.sleep(rep.delay);
          }
          ctl.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://localhost:${server.port}/v1`, bodies, stop: () => server.stop(true) };
}

// ---------- xlr inside a pseudo-terminal ----------
const procs: { kill(): void }[] = [];
afterEach(() => {
  for (const p of procs.splice(0))
    try {
      p.kill();
    } catch {}
});
let dir: string, cfgDir: string, isoHome: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "term-")));
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "term-cfg-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "term-home-")));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
});
afterEach(() => {
  for (const d of [dir, cfgDir, isoHome])
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {}
});

const BS = process.platform === "win32" ? "\b" : "\x7f"; // ConPTY drops a raw 0x7f written to its input; 0x08 reaches the app
const ENTER = "\r";
function tty(url: string, o: { cols?: number; rows?: number; env?: Record<string, string>; bunArgs?: string[] } = {}) {
  const cols = o.cols ?? 80,
    rows = o.rows ?? 20;
  const envFile = join(cfgDir, ".env");
  writeFileSync(envFile, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\n`);
  const os: Record<string, string> = {};
  for (const key of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "TMPDIR"])
    if (process.env[key]) os[key] = process.env[key]!;
  const screen = vt(Math.max(1, cols), Math.max(1, rows)); // a 0x0 PTY (R7) still needs a screen to draw into
  const dec = new TextDecoder();
  let raw = "";
  const proc = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      ...(o.bunArgs ?? []),
      join(import.meta.dir, "..", "src", "index.ts"),
      "--config",
      envFile,
    ],
    {
      cwd: dir,
      env: { ...os, HOME: isoHome, USERPROFILE: isoHome, NO_COLOR: "1", ...o.env },
      terminal: {
        cols,
        rows,
        data(_t: unknown, d: Uint8Array) {
          const s = dec.decode(d, { stream: true });
          raw += s;
          screen.feed(s);
        },
      },
    } as any,
  );
  procs.push(proc);
  const term = (proc as any).terminal as { write(s: string): void; resize(c: number, r: number): void };
  const waitFor = async (pred: () => boolean, what: string, ms = 10_000) => {
    for (const t0 = Date.now(); !pred(); await Bun.sleep(25))
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; screen:\n${screen.lines().join("\n")}`);
  };
  const screenHas = (re: RegExp) => re.test(screen.lines().join("\n"));
  return {
    proc,
    raw: () => raw,
    lines: screen.lines,
    type: async (s: string) => {
      term.write(s);
      await Bun.sleep(40);
    },
    waitScreen: (re: RegExp, ms?: number) => waitFor(() => screenHas(re), String(re), ms),
    waitFor,
    resize: (c: number, r: number) => {
      term.resize(c, r);
      screen.resize(c, r);
    },
    // the inline borderless bar's rows: locate the status row, blank gap, and input row above it
    bar: () => {
      const L = screen.lines();
      let si = L.length - 1;
      while (si >= 0 && !/fake-model/.test(L[si]!)) si--;
      if (si < 0) return { rule1: "", input: "", rule2: "", status: "" };
      const gap = si >= 1 && L[si - 1] === "" ? 1 : 0;
      const inputIdx = Math.max(0, si - 1 - gap);
      return { rule1: "", input: L[inputIdx] ?? "", rule2: "", status: L[si] ?? "", top: inputIdx };
    },
    exit: () => Promise.race([proc.exited, Bun.sleep(6_000).then(() => "hung" as const)]),
  };
}
// Idle (§7c): a status row names the model, no activity row is showing, and no row says `running`.
const idleRows = (L: string[]) =>
  L.some((l) => /fake-model/.test(l)) && !L.some((l) => /^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(l)) && !/running/.test(L.join("\n"));
const idle = (s: ReturnType<typeof tty>) => idleRows(s.lines());
const ready = async (s: ReturnType<typeof tty>) => s.waitFor(() => idle(s), "the idle bar");
// a status row on screen (§7c: left-aligned model · cwd)
const STATUS = /^fake-model · /;

// =====================================================================================================================
describe("L1 contract basics", () => {
  test("parseKeys turns plain keys into events", () => {
    expect(parseKeys("abc").events).toEqual([k("text", "abc")]);
    expect(parseKeys("\r").events).toEqual([k("enter")]);
    expect(parseKeys("\x7f").events).toEqual([k("backspace")]);
    expect(parseKeys("\b").events).toEqual([k("backspace")]);
    expect(parseKeys("\x1b[A\x1b[B\x1b[C\x1b[D").events).toEqual([k("up"), k("down"), k("right"), k("left")]);
    expect(parseKeys("\x03").events).toEqual([k("ctrlC")]);
    expect(parseKeys("\x04").events).toEqual([k("ctrlD")]);
    expect(parseKeys("\x1b[3~").events).toEqual([k("delete")]);
    expect(parseKeys("abc").rest).toBe("");
  });

  test("edit: typing, then Enter submits the whole text, clears the input and records history", () => {
    const { s, submits } = run([typeText("hello"), k("enter")]);
    expect(submits).toEqual(["hello"]);
    expect(s.text).toBe("");
    expect(s.cursor).toBe(0);
    expect(s.history).toEqual(["hello"]);
    expect(initEditor()).toEqual({ text: "", cursor: 0, history: [] });
  });

  test("renderBar (idle): borderless '> ' input row, blank gap, status; cursor after the text", () => {
    const s = run([typeText("hi")]).s;
    const { lines, cursor } = renderBar(s, opts);
    expect(lines.length).toBe(3);
    expect(plain(lines[0]!).startsWith("> hi")).toBe(true);
    expect(plain(lines[1]!)).toBe("");
    const status = plain(lines[2]!);
    expect(status.startsWith("fake-model · C:\\proj")).toBe(true);
    expect(status).not.toMatch(SPINNER);
    expect(cursor).toEqual({ row: 0, col: 4 }); // "> " is 2 columns, "hi" is 2
  });

  test("renderBar (busy): a spinner activity row above the > input row, changing with the frame", () => {
    const a = plain(renderBar(initEditor(), { ...opts, busy: true, frame: 0, activity: "Thinking" }).lines[0]!);
    expect(a).toMatch(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/);
    expect(plain(renderBar(initEditor(), { ...opts, busy: true, frame: 0, activity: "Thinking" }).lines[1]!)).toBe(
      "> ",
    );
    expect(a).not.toMatch(/running/);
    const saved = process.env.NO_COLOR;
    delete process.env.NO_COLOR; // the wave is a palette effect
    try {
      expect(renderBar(initEditor(), { ...opts, busy: true, frame: 0, activity: "Thinking" }).lines[0]).not.toBe(
        renderBar(initEditor(), { ...opts, busy: true, frame: 1, activity: "Thinking" }).lines[0],
      );
    } finally {
      if (saved !== undefined) process.env.NO_COLOR = saved;
    }
  });

  test("in a real terminal the inline bar sits below output, a prompt is answered above it, and /exit exits 0", async () => {
    const r = fakeRouter([{ texts: ["Hello from the model"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.waitScreen(/^xlr · /m); // the header is its own write after the first draw: wait for it, not just the idle bar
      let b = s.bar();
      expect(b.input.startsWith(">")).toBe(true);
      expect(b.status).toMatch(STATUS);
      expect(s.lines().slice(0, b.top).join("\n")).toMatch(/^xlr · /m); // the header is above the bar
      await s.type("hi" + ENTER);
      await s.waitScreen(/Hello from the model/);
      await ready(s);
      b = s.bar();
      expect(b.status).toMatch(STATUS);
      expect(s.lines().slice(0, b.top).join("\n")).toContain("Hello from the model");
      expect(s.lines().slice(0, b.top).join("\n")).toMatch(/YOU\n│ hi/); // the sent prompt is echoed as a card above the bar
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "hi" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);
});

// =====================================================================================================================
describe("L2 format", () => {
  test("parseKeys: a key sequence cut at ANY point across two chunks gives the same events as one chunk", () => {
    const whole = "a\x1b[A\x1b[3~é\x1b[200~x\r\ny\x1b[201~\x1bOH\r";
    const expected = parseKeys(whole);
    expect(expected.rest).toBe("");
    for (let i = 1; i < whole.length; i++) {
      const first = parseKeys(whole.slice(0, i));
      const second = parseKeys(first.rest + whole.slice(i));
      // adjacent text events may merge differently; compare the typed text and the non-text keys in order
      const flat = (ev: Key[]) =>
        ev.flatMap((e) =>
          e.kind === "text" ? [...(e as any).text].map((ch: string) => `t:${ch}`) : [JSON.stringify(e)],
        );
      expect({ i, ev: flat([...first.events, ...second.events]) }).toEqual({ i, ev: flat(expected.events) });
      expect(second.rest).toBe("");
    }
  });

  test("parseKeys: a paste is ONE event, CRLF and CR become LF, and control bytes inside it are text, not keys", () => {
    expect(parseKeys("\x1b[200~line1\r\nline2\rline3\nend\x1b[201~").events).toEqual([
      k("paste", "line1\nline2\nline3\nend"),
    ]);
    expect(parseKeys("\x1b[200~a\x03b\x04c\x7f\x1b[A\x1b[201~").events).toEqual([k("paste", "a\x03b\x04c\x7f\x1b[A")]);
    const open = parseKeys("x\x1b[200~half a paste");
    expect(open.events).toEqual([k("text", "x")]);
    expect(open.rest).toBe("\x1b[200~half a paste"); // an unfinished paste waits whole
  });

  test("parseKeys: Home/End in all their spellings, SS3 arrows, and unknown sequences produce no stray text", () => {
    for (const h of ["\x1b[H", "\x1b[1~", "\x1bOH", "\x01"])
      expect({ h, ev: parseKeys(h).events }).toEqual({ h, ev: [k("home")] });
    for (const e of ["\x1b[F", "\x1b[4~", "\x1bOF", "\x05"])
      expect({ e, ev: parseKeys(e).events }).toEqual({ e, ev: [k("end")] });
    expect(parseKeys("\x1bOA\x1bOB\x1bOC\x1bOD").events).toEqual([k("up"), k("down"), k("right"), k("left")]);
    expect(
      parseKeys("a\x1b[99~b\x1b[1;5Cc")
        .events.flatMap((e: any) => (e.kind === "text" ? [e.text] : [e.kind]))
        .join(""),
    ).toBe("abc");
    expect(parseKeys("a\x1b[Db\r").events).toEqual([k("text", "a"), k("left"), k("text", "b"), k("enter")]);
  });

  test("edit moves and deletes by grapheme: an emoji family, a combining accent and Vietnamese are one step each", () => {
    const family = "👨‍👩‍👧";
    let { s } = run([typeText(`a${family}b`), k("left"), k("backspace")]);
    expect(s.text).toBe("ab");
    expect(s.cursor).toBe(1);
    ({ s } = run([typeText("e\u0301x"), k("left"), k("left"), k("delete")]));
    expect(s.text).toBe("x");
    ({ s } = run([typeText("việt"), k("home"), k("right"), k("right"), k("right"), k("backspace")]));
    expect(s.text).toBe("vit");
    ({ s } = run([typeText("ab"), k("home"), k("paste", "1\n2"), k("end")]));
    expect(s.text).toBe("1\n2ab");
    expect(s.cursor).toBe(s.text.length);
  });

  test("renderBar measures display width: wide characters place the cursor by columns, and no line is wider than cols", () => {
    const s = run([typeText("中文")]).s;
    expect(renderBar(s, opts).cursor).toEqual({ row: 0, col: 6 }); // "┃ " 2 + two wide chars 4
    const long = run([typeText("中".repeat(50))]).s;
    const out = renderBar(long, { ...opts, cols: 40 });
    for (const l of out.lines) expect(width(l)).toBeLessThanOrEqual(40);
    expect(out.cursor.col).toBeLessThan(40);
    expect(out.cursor.row).toBeGreaterThanOrEqual(1);
    expect(out.cursor.row).toBeLessThan(out.lines.length - 2); // on an input row, not a rule or the status
  });

  test("renderBar cleans what it shows: escape sequences and bidi overrides in the input never reach the screen raw", () => {
    const s = run([k("paste", "a\x1b[2Jb\u202ec\x07")]).s;
    const joined = renderBar(s, opts).lines.join("\n");
    expect(joined).not.toContain("\x1b[2J");
    expect(joined).not.toContain("\u202e");
    expect(joined).not.toContain("\x07");
  });

  test("a multi-line bracketed paste at the idle bar is ONE prompt with its newlines", async () => {
    const r = fakeRouter([{ texts: ["got the block"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("\x1b[200~first\r\nsecond\r\nthird\x1b[201~");
      await s.type(ENTER);
      await s.waitScreen(/got the block/);
      expect(r.bodies.length).toBe(1);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "first\nsecond\nthird" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("text typed while the model streams stays in the bar, never in the output, and Enter sends it as a steer", async () => {
    const lines = Array.from({ length: 30 }, (_, i) => `streamed line ${i + 1}\n`);
    const r = fakeRouter([{ texts: lines, delay: 60 }, { texts: ["steer seen"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("go" + ENTER);
      await s.waitScreen(/streamed line 3\b/);
      await s.type("zqx typed mid stream");
      await s.waitScreen(/streamed line 12\b/);
      const L = s.lines();
      expect(L.slice(0, -4).join("\n")).not.toContain("zqx"); // not mixed into the output
      expect(s.bar().input).toContain("zqx typed mid stream");
      expect(
        s
          .lines()
          .slice(-5)
          .some((l) => /^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(l)),
      ).toBe(true); // the activity row, above the top rule
      await s.type(ENTER);
      await s.waitScreen(/↳ steer: zqx typed mid stream/, 15_000);
      await s.waitScreen(/steer seen/, 15_000);
      expect(lastSent(r.bodies[1].messages)).toEqual({ role: "user", content: "zqx typed mid stream" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 40_000);
});

// =====================================================================================================================
describe("L3 errors", () => {
  test("edit at the edges is a no-op: backspace at 0, delete at the end, arrows past the ends, up with no history", () => {
    const empty = initEditor();
    for (const key of ["backspace", "delete", "left", "right", "up", "down", "home", "end"]) {
      expect({ key, s: edit(empty, k(key)).state }).toEqual({ key, s: empty });
    }
    const { s } = run([typeText("ab"), k("delete"), k("right")]);
    expect(s).toEqual({ ...s, text: "ab", cursor: 2 });
    const enterEmpty = edit(initEditor(), k("enter"));
    expect(enterEmpty.submit).toBe(""); // the caller decides what an empty line means
    expect(enterEmpty.state.history).toEqual([]); // but it is never history
  });

  test("history: up/down walk it, the draft comes back, a recalled entry edited does not change history, repeats are kept once", () => {
    let { s } = run([typeText("one"), k("enter"), typeText("two"), k("enter"), typeText("two"), k("enter")]);
    expect(s.history).toEqual(["one", "two"]);
    ({ s } = run([typeText("draft"), k("up")], s));
    expect(s.text).toBe("two");
    ({ s } = run([k("up")], s));
    expect(s.text).toBe("one");
    ({ s } = run([k("up")], s));
    expect(s.text).toBe("one"); // stays at the oldest
    ({ s } = run([typeText("!"), k("down"), k("down")], s));
    expect(s.text).toBe("draft");
    expect(s.history).toEqual(["one", "two"]); // "one!" was never written back
  });

  test("edit never mutates the state it was given", () => {
    const a = run([typeText("abc"), k("enter"), typeText("xy")]).s;
    const snap = structuredClone(a);
    for (const key of [k("text", "z"), k("backspace"), k("left"), k("home"), k("up"), k("enter"), k("paste", "p\nq")])
      edit(a, key);
    expect(a).toEqual(snap);
  });

  test("renderBar on a tiny screen: never more than rows-2 lines, borderless, and never wider than cols", () => {
    const s = run([typeText("x".repeat(500))]).s;
    for (const [cols, rows] of [
      [20, 4],
      [20, 5],
      [20, 6],
      [12, 10],
      [80, 6],
      [80, 9],
      [80, 40],
    ] as const) {
      const out = renderBar(s, { ...opts, cols, rows, cwd: "C:\\a\\very\\long\\path\\to\\the\\project\\folder" });
      expect({ cols, rows, n: out.lines.length <= rows - 2 }).toEqual({ cols, rows, n: true });
      for (const l of out.lines) expect({ cols, rows, w: width(l) <= cols }).toEqual({ cols, rows, w: true });
      expect(out.cursor.row).toBeLessThan(out.lines.length);
      expect(out.cursor.col).toBeLessThan(cols);
      expect(out.lines.some(isRule)).toBe(false);
      const inputRows = out.lines.length - (rows >= 5 ? 2 : 1);
      expect(inputRows).toBeLessThanOrEqual(5);
      expect(inputRows).toBeGreaterThanOrEqual(1);
    }
  });

  test("renderBar: a status longer than cols is cut on the right with '…', keeping the model first", () => {
    const status = plain(
      renderBar(initEditor(), {
        ...opts,
        cols: 40,
        cwd: "C:\\Users\\someone\\work\\clients\\acme\\my-project",
      }).lines.at(-1)!,
    );
    expect(width(status)).toBeLessThanOrEqual(40);
    expect(status.startsWith("fake-model · ")).toBe(true);
    expect(status.endsWith("…")).toBe(true);
  });

  test("renderBar with ask: the first input row starts with the approval question instead of '> '", () => {
    const s = run([typeText("y")]).s;
    const out = renderBar(s, { ...opts, ask: "Allow shell: ls?  [y]es [n]o" });
    const first = plain(out.lines[0]!);
    expect(first.startsWith("Allow shell: ls?  [y]es [n]o")).toBe(true);
    expect(first).toContain("y");
    expect(first.startsWith(">")).toBe(false);
  });

  test("NO_TUI=1 in a real terminal runs the line mode: no bar, no status row", async () => {
    const r = fakeRouter([{ texts: ["line mode answer"] }]);
    try {
      const s = tty(r.url, { env: { NO_TUI: "1" } });
      await s.waitScreen(/^xlr · /m);
      await s.type("hi" + ENTER);
      await s.waitScreen(/line mode answer/);
      expect(s.lines().some((l) => STATUS.test(l))).toBe(false);
      expect(s.lines().some(isRule)).toBe(false);
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("Ctrl+C while idle exits 0 and gives the terminal back (paste mode off, cursor visible)", async () => {
    const r = fakeRouter([]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("\x03");
      expect(await s.exit()).toBe(0);
      expect(s.raw().lastIndexOf("\x1b[?2004l")).toBeGreaterThan(s.raw().lastIndexOf("\x1b[?2004h"));
      if (process.platform !== "win32") expect(s.raw()).toContain("\x1b[?25h");
    } finally {
      r.stop();
    }
  }, 20_000);

  testOn(
    ["linux", "darwin"],
    "SIGTERM while idle exits 0 and gives the terminal back",
    async () => {
      // no SIGTERM delivery to a ConPTY child on Windows
      const r = fakeRouter([]);
      try {
        const s = tty(r.url);
        await ready(s);
        s.proc.kill("SIGTERM");
        expect(await s.exit()).toBe(0);
        expect(s.raw()).toContain("\x1b[?2004l");
      } finally {
        r.stop();
      }
    },
    { timeout: 20_000, reason: "POSIX SIGTERM delivery to the terminal child; ConPTY has no SIGTERM delivery" },
  );

  test("Ctrl+D exits 0 only on an EMPTY idle bar; with text in the bar it does nothing", async () => {
    const r = fakeRouter([]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("keep me");
      await s.type("\x04");
      await Bun.sleep(400);
      expect(s.proc.exitCode).toBeNull();
      expect(s.bar().input).toContain("keep me");
      for (let i = 0; i < "keep me".length; i++) await s.type(BS);
      await s.waitFor(() => !s.bar().input.includes("k"), "the bar to empty");
      await s.type("\x04");
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 20_000);
});

// =====================================================================================================================
describe("L4 real-world edges", () => {
  test("a tool approval asks in the bar, the box is in the output, and 'y' typed in the bar runs the tool", async () => {
    const r = fakeRouter([
      { tool: { name: "write", args: { path: "out.txt", content: "from the bar" } } },
      { texts: ["written"] },
    ]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("write it" + ENTER);
      await s.waitScreen(/\[y\]es \[n\]o/);
      const screen = s.lines().join("\n");
      expect(screen).toMatch(/^▸ 1\. Yes$/m);
      expect(screen).toMatch(/^Allow write: out\.txt\? {2}\[y\]es \[n\]o$/m);
      expect(screen).toMatch(/^APPROVE WRITE {2}out\.txt$/m); // the approval details are above the bar
      await s.type("y");
      await s.waitScreen(/written/);
      expect(await Bun.file(join(dir, "out.txt")).text()).toBe("from the bar");
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("Ctrl+C mid-turn stops the turn and the bar goes back to idle; xlr keeps running", async () => {
    const slow = Array.from({ length: 200 }, (_, i) => `chunk ${i}\n`);
    const r = fakeRouter([{ texts: slow, delay: 50 }, { texts: ["after the stop"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("long" + ENTER);
      await s.waitScreen(/chunk 5\b/);
      await s.type("\x03");
      await s.waitFor(() => idle(s), "idle after Ctrl+C");
      expect(s.proc.exitCode).toBeNull();
      await s.type("again" + ENTER);
      await s.waitScreen(/after the stop/);
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 40_000);

  test("Ctrl+D while the model runs is ignored: the turn finishes and xlr stays up", async () => {
    const r = fakeRouter([{ texts: Array.from({ length: 30 }, (_, i) => `part ${i}\n`), delay: 40 }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("go" + ENTER);
      await s.waitScreen(/part 3\b/);
      await s.type("\x04");
      await s.waitScreen(/part 29\b/, 15_000);
      await s.waitFor(() => idle(s), "idle after the turn");
      expect(s.proc.exitCode).toBeNull();
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("resizing the terminal redraws the bar on the new bottom rows", async () => {
    const r = fakeRouter([{ texts: ["after resize"] }]);
    try {
      const s = tty(r.url, { cols: 80, rows: 20 });
      await ready(s);
      s.resize(60, 30);
      await s.waitFor(() => idle(s) && s.bar().input.startsWith(">"), "the bar at 60x30");
      for (const l of s.lines()) expect(width(l)).toBeLessThanOrEqual(60);
      await s.type("ok" + ENTER);
      await s.waitScreen(/after resize/);
      await s.waitFor(() => idle(s), "idle");
      expect(s.lines().length).toBe(30);
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("after the window grows, the old bar does not stay behind in the middle of the screen", async () => {
    const r = fakeRouter([]);
    try {
      const s = tty(r.url, { cols: 80, rows: 15 });
      await ready(s);
      s.resize(80, 30);
      await s.waitFor(() => idle(s) && s.bar().input.startsWith(">"), "the bar at 80x30");
      await Bun.sleep(300);
      expect(s.lines().filter((l) => STATUS.test(l)).length).toBe(1);
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("colored output (no NO_COLOR) wraps by what is visible: color codes take no columns", async () => {
    // a tool result exactly as wide as the screen with its 4-column "  └ " lead: it fits on one row only if the
    // color codes around it (styleText "dim") are not counted as columns
    const cols = 60;
    const line = "x".repeat(cols - 4);
    const r = fakeRouter([{ tool: { name: "shell", args: { command: "cat w.txt" } } }, { texts: ["read done"] }]);
    try {
      writeFileSync(join(dir, "w.txt"), line + "\n");
      const s = tty(r.url, { cols, env: { NO_COLOR: "", FORCE_COLOR: "1" } });
      await ready(s);
      await s.type("read it" + ENTER);
      await s.waitScreen(/Allow shell: cat w\.txt\?/);
      await s.type("y"); // shell is dangerous: approve once
      await s.waitScreen(/read done/);
      const shown = s.lines().find((l) => l.includes("xxxx")) ?? "";
      expect(shown).toContain(line); // the whole preview on one row, not broken early by miscounted color codes
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("a long streamed answer scrolls above the bar and never overwrites it", async () => {
    const r = fakeRouter([{ texts: Array.from({ length: 60 }, (_, i) => `answer row ${i + 1}\n`), delay: 5 }]);
    try {
      const s = tty(r.url, { rows: 15 });
      await ready(s);
      await s.type("many" + ENTER);
      await s.waitScreen(/answer row 60\b/);
      await s.waitFor(() => idle(s), "idle");
      const b = s.bar();
      expect(b.input.startsWith(">")).toBe(true);
      expect(s.lines().slice(0, b.top).join("\n")).toContain("answer row 60");
      expect([b.input, b.status].join("\n")).not.toContain("answer row");
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("a Vietnamese IME that replaces letters with backspaces ends up with the right word", async () => {
    const r = fakeRouter([{ texts: ["nhận rồi"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("viet");
      await s.type(BS + BS); // the IME takes back "et"
      await s.type("ệt" + ENTER);
      await s.waitScreen(/nhận rồi/);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "việt" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("arrow-key editing and history work end to end", async () => {
    const r = fakeRouter([{ texts: ["first ok"] }, { texts: ["second ok"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("helo");
      await s.type("\x1b[D"); // before "o"
      await s.type("l" + ENTER);
      await s.waitScreen(/first ok/);
      expect(withoutMeter(r.bodies[0].messages.at(-1).content)).toBe("hello");
      await s.waitFor(() => idle(s), "idle");
      await s.type("\x1b[A"); // recall
      await s.waitFor(() => s.bar().input.includes("hello"), "history recall in the bar");
      await s.type(ENTER);
      await s.waitScreen(/second ok/);
      expect(lastSent(r.bodies[1].messages)).toEqual({ role: "user", content: "hello" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("an idle bar does not keep redrawing: no output at all while nothing happens, before AND after a turn", async () => {
    const r = fakeRouter([{ texts: ["turn over"], delay: 150 }]);
    try {
      const s = tty(r.url);
      await ready(s);
      const quiet = async (when: string) => {
        await Bun.sleep(400);
        const before = s.raw().length;
        await Bun.sleep(800);
        expect({ when, grew: s.raw().length - before }).toEqual({ when, grew: 0 });
      };
      await quiet("before any turn");
      await s.type("go" + ENTER); // the spinner runs during the turn...
      await s.waitScreen(/turn over/);
      await s.waitFor(() => idle(s), "idle after the turn");
      await quiet("after a turn"); // ...and must stop when it ends
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("xlr turns bracketed paste on, so a real terminal wraps a paste in markers", async () => {
    const r = fakeRouter([]);
    try {
      const s = tty(r.url);
      await ready(s);
      expect(s.raw()).toContain("\x1b[?2004h"); // ConPTY forwards this switch, so it is checked on every OS
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 20_000);
});

// =====================================================================================================================
// Review round 1 regressions (owner's /code-review xhigh of PR 7, 14 findings). Same black-box rule: written from §7b,
// which was updated with each fix. Finding numbers in [#n].
// =====================================================================================================================
const paste = (t: string) => `\x1b[200~${t}\x1b[201~`;
const allText = (ev: Key[]) => ev.map((e) => ("text" in e ? e.text : "")).join("");

describe("L1 contract basics (review fixes)", () => {
  test("[#1] ESC ESC: the first is a lone Esc, the second starts a sequence, so ESC ESC[D is just 'left' with no stray text", () => {
    const { events, rest } = parseKeys("\x1b\x1b[D");
    expect(events.some((e) => e.kind === "left")).toBe(true);
    expect(allText(events)).toBe("");
    expect(rest).toBe("");
  });

  test("[#1] a lone ESC at the end waits in rest (createTerm drops it after 50 ms), it does not become text", () => {
    const { events, rest } = parseKeys("ab\x1b");
    expect(allText(events)).toBe("ab");
    expect(rest).toBe("\x1b");
  });

  test("[Thêm] a typed Tab is text, as in a paste; rxvt ESC[7~ / ESC[8~ are Home / End", () => {
    expect(allText(parseKeys("a\tb").events)).toBe("a\tb");
    expect(parseKeys("\x1b[7~").events).toEqual([{ kind: "home" }]);
    expect(parseKeys("\x1b[8~").events).toEqual([{ kind: "end" }]);
  });

  test("[#1] in a real terminal, Esc then 'hello' sends 'hello' (the Esc does not eat the 'h')", async () => {
    const r = fakeRouter([{ texts: ["got it"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("\x1b");
      await Bun.sleep(200); // longer than the 50 ms lone-Esc wait
      await s.type("hello" + ENTER);
      await s.waitScreen(/got it/);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "hello" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);
});

describe("L2 format (review fixes)", () => {
  test("[#10] typing a base letter before an orphan combining mark leaves the cursor on a grapheme boundary, so editing still works", () => {
    let { s } = run([k("paste", "\u0301"), k("home"), typeText("e")]);
    expect(s.text).toBe("e\u0301");
    expect(s.cursor).toBe(2); // the nearest boundary FORWARD, not inside the cluster
    s = run([k("backspace")], s).s;
    expect(s.text).toBe(""); // backspace is not a no-op: it takes the whole grapheme
  });

  test("[#10] a regional indicator typed before another one makes a flag; the cursor jumps past the whole flag", () => {
    let { s } = run([typeText("🇳"), k("home"), typeText("🇻")]);
    expect(s.text).toBe("🇻🇳");
    expect(s.cursor).toBe(4);
    s = run([k("left")], s).s;
    expect(s.cursor).toBe(0); // one step over the flag
    s = run([k("delete")], s).s;
    expect(s.text).toBe("");
  });

  test("[#11] a cursor standing exactly at a wrap seam is drawn at the start of the next row, not on the last column above", () => {
    const cols = 20; // first row: "┃ " + 18 columns; continuation rows also carry "┃ "
    const s = { ...initEditor(), text: "a".repeat(30), cursor: 18 };
    const out = renderBar(s, { ...opts, cols });
    expect(out.cursor).toEqual({ row: 1, col: 2 }); // lines[0] is the first input row, lines[1] the second
  });

  test("[#11] a wide character that does not fit wraps whole, and the cursor before it is on the next row", () => {
    const cols = 20;
    const s = { ...initEditor(), text: "a".repeat(17) + "中b", cursor: 17 };
    const out = renderBar(s, { ...opts, cols });
    expect(out.cursor).toEqual({ row: 1, col: 2 });
    for (const l of out.lines) expect(width(l)).toBeLessThanOrEqual(cols);
  });

  test("[#9] tabs and newlines in model or cwd become spaces: the status row is one line and never wider than cols", () => {
    const out = renderBar(initEditor(), { ...opts, cols: 60, model: "m\tx", cwd: "C:\\a\tb\nc" });
    const status = plain(out.lines.at(-1)!);
    expect(status).toContain("m x");
    expect(status).toContain("C:\\a b c");
    for (const l of out.lines) {
      expect(width(l)).toBeLessThanOrEqual(60);
      expect(l).not.toMatch(/[\t\n\r]/);
    }
    const tiny = renderBar(initEditor(), { ...opts, cols: 24, model: "m\t\t\t\t", cwd: "C:\\x\ty\tz\tw\tv\tq" });
    for (const l of tiny.lines) {
      expect(width(l)).toBeLessThanOrEqual(24);
      expect(l).not.toMatch(/[\t\n\r]/);
    }
  });
});

describe("L3 errors (review fixes)", () => {
  test("[#13] a paste whose end marker never comes stays in rest only up to 1 MiB; past that it is flushed and nothing is lost", () => {
    const body = "a".repeat(1024 * 1024 + 4096);
    const { events, rest } = parseKeys("\x1b[200~" + body);
    expect(events.some((e) => e.kind === "paste")).toBe(true);
    expect(allText(events) + rest).toBe(body); // every byte reaches the bar, as paste or text
    expect(rest.length).toBeLessThan(1024 * 1024);
  });

  test("[#13] after a broken paste is flushed, Ctrl+C and Ctrl+D are keys again (the bar is not dead)", () => {
    // the caller prepends rest to the next chunk (§7b); the keys pressed after the flush arrive in that next chunk
    const first = parseKeys("\x1b[200~" + "b".repeat(1024 * 1024 + 10));
    const { events } = parseKeys(first.rest + "\x03\x04");
    expect(events.some((e) => e.kind === "ctrlC")).toBe(true);
    expect(events.some((e) => e.kind === "ctrlD")).toBe(true);
  });

  test("[#13] a paste under 1 MiB without its end marker still waits whole in rest (no early flush)", () => {
    const { events, rest } = parseKeys("\x1b[200~" + "c".repeat(1000));
    expect(events).toEqual([]);
    expect(rest).toContain("c".repeat(1000));
  });

  // ConPTY parses bracketed paste in its own input layer and holds an unterminated one itself: xlr never sees it
  testOn(
    ["linux", "darwin"],
    "[#13] in a real terminal, a paste whose end marker never comes stops holding the bar past 1 MiB: Ctrl+C works again",
    async () => {
      const r = fakeRouter([]);
      try {
        const s = tty(r.url);
        await ready(s);
        await s.type("\x1b[200~"); // then the body in many chunks, as a terminal sends it
        const chunk = "a".repeat(32 * 1024);
        for (let sent = 0; sent < 1024 * 1024 + 64 * 1024; sent += chunk.length) await s.type(chunk);
        await Bun.sleep(500);
        await s.type("\x03"); // idle Ctrl+C exits 0, unless it was swallowed into a paste that never ends
        expect(await Promise.race([s.proc.exited, Bun.sleep(15_000).then(() => "hung" as const)])).toBe(0);
      } finally {
        r.stop();
      }
    },
    {
      timeout: 60_000,
      reason:
        "ConPTY holds an unterminated bracketed paste itself, so xlr never sees the over-cap input; parseKeys unit tests cover the cap on all OSes",
    },
  );

  test("[#3] a command right after an answer that ended mid-line starts on its own line", async () => {
    const r = fakeRouter([{ texts: ["Hello from the model"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("hi" + ENTER);
      await s.waitScreen(/Hello from the model/);
      await s.waitFor(() => idle(s), "idle");
      await s.type("/model foo" + ENTER);
      await s.waitScreen(/model: foo/);
      for (const l of s.lines()) if (l.includes("Hello from the model")) expect(l).not.toContain("model: foo");
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("[#6] a prompt typed the instant xlr starts (before the bar is up) still reaches the model", async () => {
    const r = fakeRouter([{ texts: ["early ok"] }]);
    try {
      const s = tty(r.url);
      // no ready(): written right after spawn, and the Enter comes a moment later, as a person types it. A half line held by a
      // startup reader that is then closed is exactly what got lost.
      await s.type("early");
      await Bun.sleep(300);
      await s.type(ENTER);
      await s.waitScreen(/early ok/, 15_000);
      expect(r.bodies.length).toBe(1);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "early" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);
});

describe("L4 real-world edges (review fixes)", () => {
  test("[#8][#7] a draft typed while streaming never answers the approval; it comes back afterwards, and the answer is not in history", async () => {
    const lead = Array.from({ length: 20 }, (_, i) => `think ${i}\n`);
    const r = fakeRouter([
      { texts: lead, delay: 60, tool: { name: "write", args: { path: "out.txt", content: "x" } } },
      { texts: ["after deny"] },
    ]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("write it" + ENTER);
      await s.waitScreen(/think 2\b/);
      await s.type("y"); // a draft, no Enter: must not become the answer
      await s.waitScreen(/\[y\]es \[n\]o/, 15_000);
      expect(s.bar().input).not.toMatch(/\by\s*$/); // the question row starts empty
      await s.type("n" + ENTER); // a real typed answer (an empty one would never reach history anyway)
      await s.waitScreen(/after deny/);
      expect(await Bun.file(join(dir, "out.txt")).exists()).toBe(false);
      await s.waitFor(() => idle(s), "idle");
      expect(s.bar().input).toMatch(/^>\s*y\s*$/); // the draft came back
      await s.type(BS);
      await s.waitFor(() => /^>\s*$/.test(s.bar().input), "the bar to empty");
      await s.type("\x1b[A"); // history: the last REAL prompt, not an approval answer
      await s.waitFor(() => s.bar().input.includes("write it"), "history recall of the prompt");
      await s.type("\x1b[A");
      await Bun.sleep(200);
      expect(s.bar().input).toContain("write it"); // nothing older, and no approval entry in between
      await s.type("\x1b[B\x1b[B");
      await Bun.sleep(100);
      await s.type("\x03");
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 40_000);

  test("[#8] a draft typed before the question is not glued to the answer: 'n' typed at the question denies", async () => {
    const lead = Array.from({ length: 15 }, (_, i) => `step ${i}\n`);
    const r = fakeRouter([
      { texts: lead, delay: 60, tool: { name: "write", args: { path: "o2.txt", content: "x" } } },
      { texts: ["denied ok"] },
    ]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("go" + ENTER);
      await s.waitScreen(/step 2\b/);
      await s.type("a");
      await s.waitScreen(/\[y\]es \[n\]o/, 15_000);
      await s.type("n" + ENTER); // with the draft kept, the answer would read "an": unclear, asked again
      await s.waitScreen(/denied ok/);
      expect(await Bun.file(join(dir, "o2.txt")).exists()).toBe(false);
      await s.waitFor(() => idle(s), "idle");
      await s.type("\x03");
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 40_000);

  test("[#4] after a 5-line paste the bar shrinks back and leaves no gap of blank rows above it", async () => {
    const r = fakeRouter([{ texts: ["first answer\n"] }, { texts: ["second answer\n"] }]);
    try {
      const s = tty(r.url, { rows: 24 });
      await ready(s);
      await s.type("one" + ENTER);
      await s.waitScreen(/first answer/);
      await s.waitFor(() => idle(s), "idle");
      await s.type(paste("pasted-row-1\npasted-row-2\npasted-row-3\npasted-row-4\npasted-row-5"));
      await s.type(ENTER);
      await s.waitScreen(/second answer/);
      await s.waitFor(() => idle(s) && s.bar().input.startsWith(">"), "idle with a 1-row bar");
      await Bun.sleep(200);
      const L = s.lines();
      const a = L.findIndex((l) => l.includes("first answer")),
        b = L.findIndex((l) => l.includes("second answer"));
      expect(a).toBeGreaterThanOrEqual(0);
      expect(b).toBeGreaterThan(a);
      let blank = 0,
        worst = 0;
      for (const l of L.slice(a, b)) {
        blank = l.trim() === "" ? blank + 1 : 0;
        worst = Math.max(worst, blank);
      }
      expect(worst).toBeLessThan(2); // at most one spacer row, never the 4 rows the bar gave back
      // ...and nothing left of the tall bar in between: no rule, no second copy of the pasted rows
      expect(L.slice(a, b).filter(isRule)).toEqual([]);
      expect(L.filter((l) => l.includes("pasted-row-1")).length).toBe(1);
      expect(b - a).toBeLessThanOrEqual(10); // answer, spacer, YOU, 5 echoed rows, spacer, LLM, next answer
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("[#5] the first draw keeps what the shell printed (pushed up, not painted over), and exit leaves no dead bar", async () => {
    const r = fakeRouter([]);
    try {
      const envFile = join(cfgDir, ".env");
      writeFileSync(envFile, `OPENAI_BASE_URL=${r.url}\nOPENAI_API_KEY=\nMODEL=fake-model\n`);
      const wrapper = join(cfgDir, "wrap.ts");
      // a "shell" that prints a screenful, then hands the same terminal to xlr
      writeFileSync(
        wrapper,
        [
          `for (let i = 1; i <= 30; i++) console.log("old-line-" + i);`,
          `const p = Bun.spawn([process.execPath, "--no-env-file", ${JSON.stringify(join(import.meta.dir, "..", "src", "index.ts"))}, "--config", ${JSON.stringify(envFile)}], { stdio: ["inherit", "inherit", "inherit"] });`,
          `process.exit(await p.exited);`,
        ].join("\n"),
      );
      const cols = 80,
        rows = 20,
        screen = vt(cols, rows),
        dec = new TextDecoder();
      const os: Record<string, string> = {};
      for (const key of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE", "TMPDIR"])
        if (process.env[key]) os[key] = process.env[key]!;
      const proc = Bun.spawn([process.execPath, "--no-env-file", wrapper], {
        cwd: dir,
        env: { ...os, HOME: isoHome, USERPROFILE: isoHome, NO_COLOR: "1" },
        terminal: {
          cols,
          rows,
          data(_t: unknown, d: Uint8Array) {
            screen.feed(dec.decode(d, { stream: true }));
          },
        },
      } as any);
      procs.push(proc);
      const t = (proc as any).terminal as { write(s: string): void };
      for (const t0 = Date.now(); !idleRows(screen.lines()); await Bun.sleep(25))
        if (Date.now() - t0 > 10_000) throw new Error("bar never came up:\n" + screen.lines().join("\n"));
      await Bun.sleep(200);
      expect(screen.lines().join("\n")).toContain("old-line-30"); // the shell's last lines are still on screen
      expect(screen.lines().join("\n")).toContain("old-line-29");
      t.write("/exit" + ENTER);
      expect(await Promise.race([proc.exited, Bun.sleep(6_000).then(() => "hung")])).toBe(0);
      await Bun.sleep(100);
      const after = screen.lines();
      expect(after.filter(isRule).length).toBe(0); // the bar's rows are wiped on exit
      expect(after.some((l) => STATUS.test(l))).toBe(false);
      expect(after.join("\n")).toContain("old-line-30");
    } finally {
      r.stop();
    }
  }, 30_000);

  test("[#2] a crash gives the terminal back BEFORE printing the stack: the stack stays readable, the bar is gone, exit 1", async () => {
    const r = fakeRouter([]);
    try {
      // an uncaught exception from inside the running xlr, injected with a preload (xlr has no bug to trigger)
      const boom = join(cfgDir, "boom.ts");
      writeFileSync(boom, `setTimeout(() => { throw new Error("boom-crash-marker"); }, 1500);\n`);
      const s = tty(r.url, { bunArgs: ["--preload", boom] });
      await ready(s);
      expect(await s.exit()).toBe(1);
      await Bun.sleep(150);
      const L = s.lines();
      expect(L.join("\n")).toContain("boom-crash-marker"); // not painted over or wiped with the bar's rows
      expect(L.filter(isRule).length).toBe(0);
      expect(L.some((l) => STATUS.test(l))).toBe(false);
    } finally {
      r.stop();
    }
  }, 20_000);

  testOn(
    ["linux", "darwin"],
    "[#14] a grapheme cut across two deltas is counted once: a line that fits is not broken early (POSIX raw bytes)",
    async () => {
      // ConPTY re-renders cells by its own width rules, xlr's breaks are not visible
      const cols = 40;
      // 34 x + a 2-person ZWJ family (2 columns) + "y" = 37 columns: one row. Counted per delta it would be
      // 2 + 34 + 2 + 2 = 40, and xlr would break the line before "y".
      const r = fakeRouter([{ texts: ["x".repeat(34) + "👨‍", "👩", "y"] }]);
      try {
        const s = tty(r.url, { cols });
        await ready(s);
        await s.type("go" + ENTER);
        await s.waitFor(() => idle(s) && s.raw().includes("👩"), "the answer and idle");
        await Bun.sleep(100);
        const row = s.lines().find((l) => l.includes("xxxx")) ?? "";
        expect(row).toContain("y");
        expect(s.raw()).not.toMatch(/👩(\x1b\[[0-9;]*H)?\r\ny/);
        await s.type("/exit" + ENTER);
        expect(await s.exit()).toBe(0);
      } finally {
        r.stop();
      }
    },
    {
      timeout: 30_000,
      reason:
        "byte-level grapheme wrap assertion on POSIX raw PTY output; ConPTY re-renders cells by its own width rules",
    },
  );

  test("[#5] a plain exit (Ctrl+C) also wipes the bar's rows", async () => {
    const r = fakeRouter([]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("\x03");
      expect(await s.exit()).toBe(0);
      await Bun.sleep(100);
      expect(s.lines().filter(isRule).length).toBe(0);
      expect(s.lines().some((l) => STATUS.test(l))).toBe(false);
    } finally {
      r.stop();
    }
  }, 20_000);

  testOn(
    ["linux", "darwin"],
    "[#12] while busy, a spinner frame redraws only the status row, not a big draft's input rows (POSIX: ConPTY re-diffs)",
    async () => {
      // ConPTY sends only changed cells, so the bytes cannot show a full redraw
      const r = fakeRouter([{ texts: ["start\n"], delay: 2500 }]);
      try {
        const s = tty(r.url);
        await ready(s);
        await s.type("go" + ENTER);
        await s.waitScreen(/start/);
        await s.type(paste(Array.from({ length: 5 }, (_, i) => `draft ${i} ` + "z".repeat(60)).join("\n"))); // 5 full input rows
        await Bun.sleep(300);
        const before = s.raw().length;
        await Bun.sleep(1000); // ~10 spinner frames, nothing else happening
        const grew = s.raw().length - before;
        expect(grew).toBeGreaterThan(0); // the spinner does run
        expect(grew).toBeLessThan(2500); // redrawing 5 rows x 80 cols every frame would be > 4000
        s.proc.kill();
      } finally {
        r.stop();
      }
    },
    {
      timeout: 30_000,
      reason:
        "raw redraw byte budget on POSIX PTY output; ConPTY sends only changed cells, so bytes cannot show a full redraw",
    },
  );
});

// =====================================================================================================================
// Esc followed by a control key in the same chunk (found by pi after PR 7's simplify pass). §7b: ESC then a byte below
// 0x20 or 0x7f is a lone Escape, and that byte is still its own key.
// =====================================================================================================================
const kinds = (s: string) => parseKeys(s).events.map((e) => ("text" in e ? `${e.kind}:${e.text}` : e.kind));

describe("L1 contract basics (Esc + control key)", () => {
  test("Esc then Ctrl+C in one chunk is still Ctrl+C; Esc then CR (Alt+Enter) is a line break in the box, never a send", () => {
    expect(kinds("\x1b\x03")).toEqual(["ctrlC"]);
    expect(parseKeys("\x1b\x03").rest).toBe("");
    // owner's decision in PR 8 review round 1: Alt+Enter must not send a half-written prompt
    expect(allText(parseKeys("\x1b\r").events)).toBe("\n");
    expect(parseKeys("\x1b\r").events.some((e) => e.kind === "enter")).toBe(false);
  });
});

describe("L2 format (Esc + control key)", () => {
  test("every mapped control key survives a preceding Esc: Backspace (both bytes), Ctrl+D, Ctrl+A/E, LF", () => {
    expect(kinds("\x1b\x7f")).toEqual(["backspace"]);
    expect(kinds("\x1b\b")).toEqual(["backspace"]);
    expect(kinds("\x1b\x04")).toEqual(["ctrlD"]);
    expect(kinds("\x1b\x01")).toEqual(["home"]);
    expect(kinds("\x1b\x05")).toEqual(["end"]);
    expect(allText(parseKeys("\x1b\n").events)).toBe("\n"); // ESC LF is Alt+Enter too
    expect(parseKeys("\x1b\n").events.some((e) => e.kind === "enter")).toBe(false);
  });

  test("a Tab after Esc is text, as a typed Tab is", () => {
    expect(kinds("\x1b\t")).toEqual(["text:\t"]);
  });

  test("the same holds when Esc ends one chunk and the key starts the next (the caller prepends rest)", () => {
    const first = parseKeys("ab\x1b");
    expect(first.rest).toBe("\x1b");
    expect(kinds(first.rest + "\x03")).toEqual(["ctrlC"]);
  });

  test("keys around it are untouched: text, Esc+Ctrl+C, more text, Alt+Enter, more text, Enter", () => {
    const ev = parseKeys("hi\x1b\x03yo\x1b\rzz\r").events;
    expect(ev.map((e) => e.kind).filter((k) => k !== "text")).toEqual(["ctrlC", "enter"]);
    expect(allText(ev)).toBe("hiyo\nzz");
    expect(ev.at(-1)).toEqual({ kind: "enter" });
  });
});

describe("L3 errors (Esc + control key)", () => {
  test("Esc then an unmapped control byte gives no event and no stray text, and does not eat what follows", () => {
    expect(kinds("\x1b\x02")).toEqual([]);
    expect(kinds("\x1b\x02z")).toEqual(["text:z"]);
  });

  test("the escape sequences that do start with ESC still parse: arrows, ESC ESC, Delete, a paste", () => {
    expect(kinds("\x1b[D")).toEqual(["left"]);
    expect(kinds("\x1b\x1b[C")).toEqual(["right"]);
    expect(kinds("\x1b[3~")).toEqual(["delete"]);
    expect(kinds("\x1b[200~a\rb\x1b[201~")).toEqual(["paste:a\nb"]);
  });
});

describe("L4 real-world edges (Esc + control key)", () => {
  test("a terminal that batches Esc and Ctrl+C into one write: idle xlr still exits 0", async () => {
    const r = fakeRouter([]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("\x1b\x03");
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 20_000);

  test("Esc and Ctrl+C batched mid-turn stop the turn; Alt+Enter breaks the line and a plain Enter sends both lines", async () => {
    const slow = Array.from({ length: 200 }, (_, i) => `tick ${i}\n`);
    const r = fakeRouter([{ texts: slow, delay: 50 }, { texts: ["sent after esc"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("long" + ENTER);
      await s.waitScreen(/tick 5\b/);
      await s.type("\x1b\x03");
      await s.waitFor(() => idle(s), "idle after Esc+Ctrl+C");
      expect(s.proc.exitCode).toBeNull();
      await s.type("again\x1b\r");
      await Bun.sleep(300);
      expect(r.bodies.length).toBe(1); // Alt+Enter sent nothing
      await s.type("more" + ENTER);
      await s.waitScreen(/sent after esc/);
      expect(lastSent(r.bodies[1].messages)).toEqual({ role: "user", content: "again\nmore" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 40_000);
});

// =====================================================================================================================
// PR 7 review round 2 (owner's second /code-review, folded into PR 8). Black-box from §7b as updated in 323c0ad.
// Finding numbers in [R#n].
// =====================================================================================================================
// each timed run is a COLD layout: no memo is passed, so every run builds the whole layout again (the caller varies cols)
const fastest = (f: (i: number) => void, n = 3) => {
  let best = Infinity;
  for (let i = 0; i < n; i++) {
    const t0 = performance.now();
    f(i);
    best = Math.min(best, performance.now() - t0);
  }
  return best;
};

describe("L1 contract basics (review round 2)", () => {
  test("[R11] a whitespace-only line is submitted but never becomes history", () => {
    const { s, submits } = run([typeText("  "), k("enter"), typeText("\t "), k("enter")]);
    expect(submits).toEqual(["  ", "\t "]);
    expect(s.history).toEqual([]);
    expect(run([typeText(" x "), k("enter")]).s.history).toEqual([" x "]); // real text keeps its spaces
  });

  test("[R5] the bar never exceeds rows - 2; borderless; at least 1 input row", () => {
    const s = run([k("paste", "a\nb\nc\nd\ne\nf")]).s;
    for (const rows of [4, 5, 6, 7, 9, 12]) {
      const out = renderBar(s, { ...opts, rows });
      expect({ rows, n: out.lines.length <= rows - 2 }).toEqual({ rows, n: true });
      expect(out.lines.some(isRule)).toBe(false);
      expect(out.lines.length - (rows >= 5 ? 2 : 1)).toBeGreaterThanOrEqual(1);
    }
    expect(renderBar(s, { ...opts, rows: 9 }).lines.length).toBe(4); // §7c ladder: floor(9/4) = 2 input rows + blank gap + status
  });
});

describe("L2 format (review round 2)", () => {
  test("[R2] backspace that merges two halves of a flag leaves the cursor past the whole flag, and editing still works", () => {
    // "🇻a🇳": deleting the "a" between the two regional indicators joins them into one flag
    let s: Editor = { ...initEditor(), text: "🇻a🇳", cursor: 3 };
    s = edit(s, k("backspace")).state;
    expect(s.text).toBe("🇻🇳");
    expect(s.cursor).toBe(4);
    s = edit(s, k("left")).state;
    expect(s.cursor).toBe(0); // one step over the flag: the cursor is on a boundary again
  });

  test("[R2] delete that merges graphemes snaps forward too", () => {
    let s: Editor = { ...initEditor(), text: "🇻a🇳", cursor: 2 }; // before the "a"
    s = edit(s, k("delete")).state;
    expect(s.text).toBe("🇻🇳");
    expect(s.cursor).toBe(4);
    s = edit(s, k("backspace")).state;
    expect(s.text).toBe("");
    // a base letter and an orphan combining mark joined by deleting the newline between them
    let t: Editor = { ...initEditor(), text: "e\ńx", cursor: 2 };
    t = edit(t, k("backspace")).state;
    expect(t.text).toBe("éx");
    expect(t.cursor).toBe(2);
  });

  test("[R14] a broken paste after some typed text: the text and the whole paste body both arrive, nothing doubled or cut", () => {
    const body = "p".repeat(1024 * 1024 + 100);
    const { events, rest } = parseKeys("ab\x1b[200~" + body);
    expect(events[0]).toEqual({ kind: "text", text: "ab" });
    expect(events.some((e) => e.kind === "paste")).toBe(true);
    expect(allText(events) + rest).toBe("ab" + body);
  });

  test("[R9] an unfinished CSI or SS3 stays in rest (the caller waits 50 ms before dropping it)", () => {
    expect(parseKeys("x\x1b[").rest).toBe("\x1b[");
    expect(parseKeys("x\x1b[1;").rest).toBe("\x1b[1;");
    expect(parseKeys("x\x1bO").rest).toBe("\x1bO");
  });
});

describe("L3 errors (review round 2)", () => {
  test("[R12] a 1 MB draft: an arrow or a delete takes under 20 ms, and drawing the bar under 50 ms", () => {
    const text = "lorem ipsum dolor sit amet, ".repeat(37450); // ~1 MB of one long line that wraps a lot
    const mid = { ...initEditor(), text, cursor: 524_288 };
    expect(fastest(() => edit(mid, k("left")))).toBeLessThan(20);
    expect(fastest(() => edit(mid, k("backspace")))).toBeLessThan(20);
    expect(fastest(() => edit(mid, k("delete")))).toBeLessThan(20);
    expect(fastest((i) => renderBar(mid, { ...opts, cols: opts.cols + i }))).toBeLessThan(50);
    expect(fastest((i) => renderBar({ ...mid, cursor: text.length }, { ...opts, cols: opts.cols + i }))).toBeLessThan(
      50,
    );
  });

  test("[R12] the windowed renderBar still puts the cursor where the full layout would", () => {
    // rows of 58 columns after "› "/indent: cursor at the start of the 3rd wrapped row of a long line
    const cols = 60,
      text = "a".repeat(58) + "b".repeat(58) + "c".repeat(58) + "d".repeat(5000);
    const out = renderBar({ ...initEditor(), text, cursor: 116 }, { ...opts, cols });
    const row = plain(out.lines[out.cursor.row]!);
    expect(out.cursor.col).toBe(2);
    expect(row.replace(/^(?:>| )\s*/, "").startsWith("c")).toBe(true);
    const end = renderBar({ ...initEditor(), text, cursor: text.length }, { ...opts, cols });
    expect(plain(end.lines[end.cursor.row]!)).toContain("d");
  });

  test("[R9] an unfinished CSI times out: ESC [ then 'hello' a moment later sends 'hello'", async () => {
    const r = fakeRouter([{ texts: ["got hello"] }, { texts: ["got world"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("\x1b[");
      await Bun.sleep(200);
      await s.type("hello" + ENTER);
      await s.waitScreen(/got hello/);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "hello" });
      await s.waitFor(() => idle(s), "idle");
      await s.type("\x1bO");
      await Bun.sleep(200);
      await s.type("world" + ENTER);
      await s.waitScreen(/got world/);
      expect(lastSent(r.bodies[1].messages)).toEqual({ role: "user", content: "world" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  testOn(
    ["linux", "darwin"],
    "[R4] past the 1 MiB cap a broken paste never turns into keys: no submission, no /exit, then Ctrl+C works (POSIX)",
    async () => {
      // ConPTY holds an unterminated bracketed paste itself
      const r = fakeRouter([{ texts: ["must not be asked"] }]);
      try {
        const s = tty(r.url);
        await ready(s);
        await s.type("\x1b[200~");
        const chunk = "a".repeat(32 * 1024);
        for (let sent = 0; sent < 1024 * 1024 + 32 * 1024; sent += chunk.length) await s.type(chunk);
        for (let i = 0; i < 20; i++) await s.type(`\r/exit\rline ${i}\r`); // the broken paste goes on: CRs and /exit lines
        await Bun.sleep(400); // input goes quiet: back to keys
        expect(s.proc.exitCode).toBeNull();
        expect(r.bodies.length).toBe(0);
        expect(s.lines().join("\n")).toContain("paste over 1 MiB: the rest was dropped");
        await s.type("\x03");
        expect(await Promise.race([s.proc.exited, Bun.sleep(15_000).then(() => "hung" as const)])).toBe(0);
      } finally {
        r.stop();
      }
    },
    {
      timeout: 60_000,
      reason:
        "ConPTY holds an unterminated bracketed paste itself, so xlr never sees the over-cap input; parseKeys unit tests cover the cap on all OSes",
    },
  );

  test("[R15] a crash MID-TURN prints nothing below the stack (no stray line-mode '›' when the turn ends)", async () => {
    const r = fakeRouter([{ texts: Array.from({ length: 200 }, (_, i) => `tick ${i}\n`), delay: 50 }]);
    try {
      // the crash fires when the test says so (a flag file), so it lands while the turn is running
      const boom = join(cfgDir, "boom.ts"),
        flag = join(cfgDir, "crash-now");
      await Bun.write(
        boom,
        `const t = setInterval(() => { if (Bun.file(${JSON.stringify(flag)}).size > 0) { clearInterval(t); throw new Error("boom-crash-marker"); } }, 20);\n`,
      );
      const s = tty(r.url, { bunArgs: ["--preload", boom] });
      await ready(s);
      await s.type("go" + ENTER);
      await s.waitScreen(/tick 3\b/);
      await Bun.write(flag, "1");
      expect(await s.exit()).toBe(1);
      await Bun.sleep(150);
      expect(s.raw().slice(s.raw().lastIndexOf("boom-crash-marker"))).not.toContain("›");
    } finally {
      r.stop();
    }
  }, 20_000);
});

describe("L4 real-world edges (review round 2)", () => {
  test("[R6] a paste from a terminal without bracketed paste (text and CRs in one write) fills the bar; one Enter sends it all", async () => {
    const r = fakeRouter([{ texts: ["one block"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("line1\rline2\r\nline3");
      await Bun.sleep(300);
      expect(r.bodies.length).toBe(0); // nothing sent yet: the CRs were followed by more input
      await s.type(ENTER);
      await s.waitScreen(/one block/);
      expect(r.bodies.length).toBe(1);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "line1\nline2\nline3" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("[R6] a pasted block ending in a newline is sent once, as one prompt", async () => {
    const r = fakeRouter([{ texts: ["block sent"] }]);
    try {
      const s = tty(r.url);
      await ready(s);
      await s.type("alpha\rbeta\r");
      await s.waitScreen(/block sent/);
      expect(r.bodies.length).toBe(1);
      expect(lastSent(r.bodies[0].messages)).toEqual({ role: "user", content: "alpha\nbeta" });
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 30_000);

  test("[R1] a streamed line keeps its column when the bar grows and shrinks between deltas", async () => {
    const r = fakeRouter([{ texts: ["part one\n", "part two\n", "part three\n"], delay: 1200 }]);
    try {
      const s = tty(r.url, { rows: 24 });
      await ready(s);
      await s.type("go" + ENTER);
      await s.waitScreen(/part one/);
      await s.type(paste("d1\nd2\nd3\nd4")); // the bar grows by 3 rows before "part two"
      await s.waitScreen(/part two/, 5_000);
      for (let i = 0; i < 11; i++) await s.type(BS); // the draft goes away: the bar shrinks before "part three"
      await s.waitScreen(/part three/, 5_000);
      await s.waitFor(() => idle(s), "idle");
      expect(s.lines().some((l) => l === "part one")).toBe(true);
      expect(s.lines().some((l) => l === "part three")).toBe(true);
      await s.type("/exit" + ENTER);
      expect(await s.exit()).toBe(0);
    } finally {
      r.stop();
    }
  }, 40_000);

  testOn(
    ["linux", "darwin"],
    "[R3] a cut just BEFORE a ZWJ is still one grapheme for the line width (POSIX raw bytes)",
    async () => {
      // ConPTY re-renders cells by its own width rules
      const cols = 40;
      const r = fakeRouter([{ texts: ["x".repeat(34) + "👨", "‍👩", "y"] }]); // 34 + 2 + 1 = 37 columns
      try {
        const s = tty(r.url, { cols });
        await ready(s);
        await s.type("go" + ENTER);
        await s.waitFor(() => idle(s) && s.raw().includes("👩"), "the answer and idle");
        await Bun.sleep(100);
        expect(s.raw()).not.toMatch(/👩(\x1b\[[0-9;]*H)?\r\ny/); // counted twice, xlr would break before "y"
        expect(s.lines().find((l) => l.includes("xxxx")) ?? "").toContain("y");
        await s.type("/exit" + ENTER);
        expect(await s.exit()).toBe(0);
      } finally {
        r.stop();
      }
    },
    {
      timeout: 30_000,
      reason:
        "byte-level grapheme wrap assertion on POSIX raw PTY output; ConPTY re-renders cells by its own width rules",
    },
  );

  // A PTY cannot be made to report 0x0 (ConPTY and Bun's POSIX PTY both give the child 80x24), so this checks isTui() itself
  // against a stubbed TTY, as §7b names it.
  test("[R7] isTui() is false for a TTY that reports 0 columns or 0 rows (or none), true for a real size", () => {
    const keep = (o: object, k: string) => Object.getOwnPropertyDescriptor(o, k);
    const saved = {
      inTTY: keep(process.stdin, "isTTY"),
      outTTY: keep(process.stdout, "isTTY"),
      cols: keep(process.stdout, "columns"),
      rows: keep(process.stdout, "rows"),
      noTui: process.env.NO_TUI,
    };
    const set = (o: object, k: string, value: unknown) =>
      Object.defineProperty(o, k, { value, configurable: true, writable: true });
    try {
      delete process.env.NO_TUI;
      set(process.stdin, "isTTY", true);
      set(process.stdout, "isTTY", true);
      const at = (cols: unknown, rows: unknown) => {
        set(process.stdout, "columns", cols);
        set(process.stdout, "rows", rows);
        return isTui();
      };
      expect(at(80, 24)).toBe(true);
      expect(at(0, 0)).toBe(false);
      expect(at(0, 24)).toBe(false);
      expect(at(80, 0)).toBe(false);
      expect(at(undefined, undefined)).toBe(false);
      expect(at(80, 3)).toBe(false); // [PR8 #10] under 4 rows the bar cannot fit: line mode
      expect(at(80, 4)).toBe(true);
    } finally {
      for (const [o, k, d] of [
        [process.stdin, "isTTY", saved.inTTY],
        [process.stdout, "isTTY", saved.outTTY],
        [process.stdout, "columns", saved.cols],
        [process.stdout, "rows", saved.rows],
      ] as const) {
        if (d) Object.defineProperty(o, k, d);
        else delete (o as any)[k];
      }
      if (saved.noTui === undefined) delete process.env.NO_TUI;
      else process.env.NO_TUI = saved.noTui;
    }
  });
});

// The bar through its own Term API (createTerm: send / read), in this process with a fake stdin and a captured stdout. Used for
// what a PTY cannot show: chunk timing below ConPTY's coalescing, and stdin ending.
async function inProcessTerm(
  body: (t: Term, feed: (s: string) => void, end: () => void, out: () => string) => Promise<void>,
  o: { onCtrlC?: () => void } = {},
) {
  let written = "";
  const fake = Object.assign(new EventEmitter(), {
    isTTY: true,
    setRawMode() {
      return fake;
    },
    resume() {
      return fake;
    },
    pause() {
      return fake;
    },
  });
  const stdinDesc = Object.getOwnPropertyDescriptor(process, "stdin")!;
  const write = process.stdout.write;
  Object.defineProperty(process, "stdin", { value: fake, configurable: true });
  (process.stdout as any).write = (s: string) => {
    written += String(s);
    return true;
  };
  const exitListeners = process.listeners("exit");
  let t: Term | undefined;
  try {
    t = createTerm({ model: "m", cwd: "C:\\p", onCtrlC: o.onCtrlC ?? (() => {}), onExit() {} });
    await body(
      t,
      (s) => fake.emit("data", Buffer.from(s)),
      () => fake.emit("end"),
      () => written,
    );
  } finally {
    t?.close();
    (process.stdout as any).write = write;
    Object.defineProperty(process, "stdin", stdinDesc);
    // createTerm registers its restore on process exit: drop it, or every in-process test leaks one for the rest of the run
    for (const l of process.listeners("exit")) if (!exitListeners.includes(l)) process.off("exit", l);
  }
}
const readOr = (t: Term, ms = 300) =>
  Promise.race([t.read().then((s) => s?.text), Bun.sleep(ms).then(() => "(nothing)")]);

describe("L3 errors (review round 2, in-process)", () => {
  test("[R8] when stdin ends, submissions already queued are still read, then read() reports the end", async () => {
    await inProcessTerm(async (t, _feed, end) => {
      t.send("first");
      t.send("second");
      end();
      expect(await readOr(t)).toBe("first");
      expect(await readOr(t)).toBe("second");
      expect(await readOr(t)).toBeUndefined();
    });
  });
});

describe("L4 real-world edges (review round 2, in-process)", () => {
  test("[R6] an Enter at the END of one chunk with more text arriving inside 15 ms is a line break, not a send", async () => {
    await inProcessTerm(async (t, feed) => {
      const next = t.read().then((s) => s?.text); // one reader for the whole test: a timed-out read() would still be waiting and take the line
      let got: string | undefined | null = null;
      void next.then((v) => {
        got = v;
      });
      feed("line1\r"); // a paste cut by the terminal right after a CR...
      feed("line2"); // ...and the rest a moment later (well inside 15 ms)
      await Bun.sleep(100);
      expect(got).toBeNull(); // nothing sent: that CR was a line break
      feed("\r");
      expect(await Promise.race([next, Bun.sleep(300).then(() => "(nothing)")])).toBe("line1\nline2");
    });
  });

  test("[R6] a lone Enter with nothing after it still sends, after the short wait", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("solo\r");
      expect(await readOr(t)).toBe("solo");
    });
  });
});

// =====================================================================================================================
// PR #37 review round 1: the inline picker, its bar memo, and the resize wipe. Finding numbers [#n].
// =====================================================================================================================
const pickItems = (n: number) => Array.from({ length: n }, (_, i) => ({ value: `v${i}`, label: `item ${i}` }));

describe("L3 errors (PR #37 round 1, in-process)", () => {
  test("[#1] stdin EOF while the inline picker is open settles pick() with undefined", async () => {
    await inProcessTerm(async (t, _feed, end) => {
      const picked = t.pick({ title: "Thinking effort", items: pickItems(3), selected: 1 });
      end();
      expect(await Promise.race([picked, Bun.sleep(300).then(() => "(hung)")])).toBeUndefined();
    });
  });

  test("[#1] pick() after stdin EOF returns undefined instead of opening a bar that can never settle", async () => {
    await inProcessTerm(async (t, _feed, end) => {
      end();
      const picked = t.pick({ title: "Thinking effort", items: pickItems(3), selected: 0 });
      expect(await Promise.race([picked, Bun.sleep(300).then(() => "(hung)")])).toBeUndefined();
    });
  });

  test("[#1] pick() while a legacy ask() question is showing leaves the question and its draft alone", async () => {
    await inProcessTerm(async (t, feed) => {
      t.ask("Approve? ");
      const picked = t.pick({ title: "Thinking effort", items: pickItems(3), selected: 0 });
      expect(await Promise.race([picked, Bun.sleep(300).then(() => "(hung)")])).toBeUndefined();
      // the ask still owns the bar: a typed line is its answer, not a picker selection or a command
      feed("yes\r");
      expect(await t.read()).toEqual({ text: "yes", answer: true });
    });
  });
});

describe("L4 real-world edges (PR #37 round 1, in-process)", () => {
  test("[#2] narrowing moves up by the reflowed cursor row plus the 1-row gap, never k gap rows", async () => {
    const saved = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true });
    try {
      await inProcessTerm(async (t, _feed, _end, out) => {
        t.write("committed output\n");
        const base = out().length;
        Object.defineProperty(process.stdout, "columns", { value: 20, configurable: true });
        process.stdout.emit("resize");
        await Bun.sleep(120); // the 50 ms resize debounce, then the one redraw
        const delta = out().slice(base);
        // cursor row 0 reflows to 4 rows at 80 -> 20 columns; the blank gap above the bar stays 1: up = 0*4 + 1.
        expect(delta.startsWith("\x1b[1A\r\x1b[J")).toBe(true);
      });
    } finally {
      if (saved) Object.defineProperty(process.stdout, "columns", saved);
      else delete (process.stdout as any).columns;
    }
  });

  test("[#4] a second picker with the same title/selection/length redraws its own labels and hint", async () => {
    await inProcessTerm(async (t, _feed, _end, out) => {
      void t.pick({ title: "Pick one", items: [{ value: "a", label: "alpha" }], selected: 0, hint: "first hint" });
      // hold draw() in the resize window, so picker #2 starts before the memo has been visibly refreshed
      process.stdout.emit("resize");
      void t.pick({ title: "Pick one", items: [{ value: "b", label: "beta" }], selected: 0, hint: "second hint" });
      await Bun.sleep(120);
      const log = out();
      expect(log.lastIndexOf("beta")).toBeGreaterThan(log.lastIndexOf("alpha"));
      expect(log.lastIndexOf("second hint")).toBeGreaterThan(log.lastIndexOf("first hint"));
    });
  });

  test("[#5] one text run of tabs redraws the picker once for the run, not once per tab", async () => {
    await inProcessTerm(async (t, feed, _end, out) => {
      void t.pick({ title: "Tab picker", items: pickItems(8), selected: 0 });
      const base = out().length;
      feed("\t".repeat(5));
      await Bun.sleep(50);
      const draws = out().slice(base).split("Tab picker").length - 1;
      expect(draws).toBeGreaterThan(0);
      expect(draws).toBeLessThanOrEqual(2); // one in press(), one after events.forEach (was six: one per tab plus the final)
    });
  });
});

// =====================================================================================================================
// PR #37 review round 2: the resize wipe and the approval selector's fail-closed paths. Finding numbers [#n].
// =====================================================================================================================
describe("L4 real-world edges (PR #37 round 2, in-process)", () => {
  test("[#1] narrowing with the cursor past the new width moves up by its reflow row, not just the gap", async () => {
    const saved = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true });
    try {
      await inProcessTerm(async (t, feed, _end, out) => {
        t.write("committed output\n");
        feed("x".repeat(60)); // cursor at column 62: bar row 0 at 80 cols, 4 physical rows once the width is 20
        await Bun.sleep(20);
        const base = out().length;
        Object.defineProperty(process.stdout, "columns", { value: 20, configurable: true });
        process.stdout.emit("resize");
        await Bun.sleep(120); // the 50 ms resize debounce, then the one redraw
        // prefix (2) + 60 chars = 62 columns: floor(62 / 20) = 3 reflowed rows below bar row 0, plus the blank gap = 4.
        // The old `cur.row * k + drawnGap` moved up 1 row and left 3 stale bar rows in scrollback.
        expect(out().slice(base).startsWith("\x1b[4A\r\x1b[J")).toBe(true);
      });
    } finally {
      if (saved) Object.defineProperty(process.stdout, "columns", saved);
      else Reflect.deleteProperty(process.stdout, "columns");
    }
  });
});

describe("L3 errors (PR #37 round 2, in-process)", () => {
  const choice = { question: "Allow?", tool: "shell", alwaysable: true };

  test("[#3] askChoice() after stdin EOF resolves 'no' and never hides the cursor", async () => {
    await inProcessTerm(async (t, _feed, end, out) => {
      end();
      const base = out().length;
      const answer = t.askChoice(choice, new AbortController().signal);
      expect(await Promise.race([answer, Bun.sleep(300).then(() => "(hung)")])).toBe("no");
      expect(out().slice(base)).not.toContain("\x1b[?25l");
    });
  });

  test("[#3] askChoice() on a closed terminal resolves 'no' and writes nothing", async () => {
    await inProcessTerm(async (t, _feed, _end, out) => {
      t.close();
      const base = out().length;
      const answer = t.askChoice(choice, new AbortController().signal);
      expect(await Promise.race([answer, Bun.sleep(300).then(() => "(hung)")])).toBe("no");
      expect(out().slice(base)).toBe("");
    });
  });

  test("[#3] stdin EOF while the approval selector is open answers 'no' and shows the cursor again", async () => {
    await inProcessTerm(async (t, _feed, end, out) => {
      const answer = t.askChoice(choice, new AbortController().signal);
      const base = out().length;
      end();
      expect(await Promise.race([answer, Bun.sleep(300).then(() => "(hung)")])).toBe("no");
      expect(out().slice(base)).toContain("\x1b[?25h");
    });
  });
});

// =====================================================================================================================
// PR 8 review round 1 (owner's /code-review of PR 8). Black-box from §7b as amended for this round. Finding numbers [P8 #n].
// =====================================================================================================================
const visible = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
// every grapheme boundary of a text, 0 and text.length included
const bounds = (text: string) => [
  0,
  ...[...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map(
    (g) => g.index + g.segment.length,
  ),
];

describe("L2 format (PR 8 round 1)", () => {
  test("[P8 #1] a newline is a new row in any draft: next to a tab, an emoji, CJK or a combining accent", () => {
    for (const text of ["\tfoo\nbar\nbaz", "😀a\nb\nc", "中文\n字\n符", "é\nx\ny"]) {
      const out = renderBar({ ...initEditor(), text, cursor: text.length }, opts);
      const input = out.lines.slice(0, -2).map(plain);
      expect({ text, rows: input.length }).toEqual({ text, rows: 3 });
      expect(out.cursor.row).toBe(2); // the cursor at the end is on the last of the 3 input rows
    }
  });

  test("[P8 #13] left over a long run of flags agrees with segmenting the whole text, from every boundary", () => {
    const text = "🇻" + "🇻🇳".repeat(30); // an odd regional indicator first: a window that starts mid-run pairs them wrongly
    const bs = bounds(text);
    for (let b = 1; b < bs.length; b++) {
      const s = edit({ ...initEditor(), text, cursor: bs[b]! }, k("left")).state;
      expect({ from: bs[b]!, to: s.cursor }).toEqual({ from: bs[b]!, to: bs[b - 1]! });
    }
  });
});

describe("L3 errors (PR 8 round 1)", () => {
  test("[P8 #4] a 1 MB draft of emoji, CJK or tabs draws in under 250 ms (the relaxed budget)", () => {
    for (const unit of ["chào 👨‍👩‍👧 bạn ", "中文字符测试 ", "\tindented line\n"]) {
      const text = unit.repeat(Math.ceil(1048576 / unit.length));
      expect({
        unit,
        ms:
          fastest((i) =>
            renderBar({ ...initEditor(), text, cursor: text.length >> 1 }, { ...opts, cols: opts.cols + i }),
          ) < 250,
      }).toEqual({ unit, ms: true });
    }
  });
});

describe("L4 real-world edges (PR 8 round 1, in-process)", () => {
  test("[P8 #2] a cut anywhere gives the same paste: an ESC left over before the paste never lands inside it", async () => {
    for (const [a, b] of [
      ["\x1b\x1b[200~abc", "def\x1b[201~"],
      ["\x1b\x1b[200~abc\x1b[2", "01~def"],
    ]) {
      await inProcessTerm(async (t, feed) => {
        feed(a!);
        feed(b!);
        await Bun.sleep(30);
        feed("\r");
        expect({ a, got: await readOr(t) }).toEqual({ a, got: "abcdef" });
      });
    }
  });

  test("[P8 #3] Enter then a paste that opens in the same chunk: a line break before the paste, in order, and nothing sent early", async () => {
    await inProcessTerm(async (t, feed) => {
      const next = t.read().then((s) => s?.text);
      let got: string | undefined | null = null;
      void next.then((v) => {
        got = v;
      });
      feed("one\r\x1b[200~two");
      await Bun.sleep(60); // well past the 15 ms Enter window: the open paste still counts as input behind the Enter
      expect(got).toBeNull();
      feed("three\x1b[201~");
      await Bun.sleep(30);
      feed("\r");
      expect(await Promise.race([next, Bun.sleep(300).then(() => "(nothing)")])).toBe("one\ntwothree");
    });
  });

  test("[P8 #5] an Enter typed just before stdin ends is still sent", async () => {
    await inProcessTerm(async (t, feed, end) => {
      feed("abc\r");
      end();
      expect(await readOr(t)).toBe("abc");
      expect(await readOr(t)).toBeUndefined();
    });
  });

  test("[P8 #6] an Enter pending when an approval question comes up sends the steer; it never answers the question", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("y\r");
      t.ask("allow? ");
      expect(await readOr(t)).toBe("y");
      t.ask(undefined);
    });
  });

  test("[P8 #7] CR and LF of one Enter cut across two chunks: one send, not a line break", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("abc\r");
      feed("\n");
      expect(await readOr(t)).toBe("abc");
    });
  });

  test("[P8 #7] a Ctrl+J (LF) pressed well after an Enter is its own Enter, not the dropped half of a CRLF", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("x\r");
      expect(await readOr(t)).toBe("x");
      await Bun.sleep(100); // long after that Enter: a lone LF now is a key of its own (an Enter on the empty bar)
      feed("\n");
      expect(await readOr(t)).toBe("");
    });
  });

  test("[P8 #9] text typed before a paste that goes over the cap, in the same chunk, is kept", async () => {
    await inProcessTerm(async (t, feed) => {
      const body = "p".repeat(1024 * 1024 + 100);
      feed("ab\x1b[200~" + body);
      await Bun.sleep(200); // quiet: the broken paste is over, keys again
      feed("\r");
      const got = await readOr(t, 1000);
      expect(typeof got === "string" && got.startsWith("abp")).toBe(true);
      expect((got as string).length).toBe(2 + body.length);
    });
  });

  test("[P8 #8] a command line after a delta that ended in an emoji starts on its own line", async () => {
    await inProcessTerm(async (t, _feed, _end, out) => {
      const screen = vt(80, 24);
      t.write("answer\n😀"); // the line is empty apart from the emoji the bar may hold back
      t.writeLine("model: x\n");
      t.setBusy(false);
      screen.feed(out());
      const text = screen.lines().join("\n");
      expect(text).not.toMatch(/😀model/);
      expect(text).toMatch(/😀\nmodel: x/);
    });
  });

  test("[P8 #11] text symbols that are not emoji (©, ™, ✔, ▶) are written at once, never held for the next delta", async () => {
    await inProcessTerm(async (t, _feed, _end, out) => {
      t.setBusy(true);
      for (const sym of ["©", "™", "✔", "▶"]) {
        t.write(`ok ${sym}`);
        expect({ sym, shown: visible(out()).includes(`ok ${sym}`) }).toEqual({ sym, shown: true });
      }
      t.setBusy(false);
    });
  });
});

// =====================================================================================================================
// PR 8 review round 2 (owner's second /code-review of PR 8, bugs B1-B7 in plan/2026-11-18_pr8-review1-simplify.md).
// B2 (a flushed steer read as the approval answer) needs the main loop: its test follows pi's chosen fix.
// =====================================================================================================================
// Where the cursor lands after the whole draft when every grapheme is laid out in one piece: the reference renderBar must match.
const refEnd = (text: string, cols: number) => {
  let row = 0,
    used = 2;
  for (const g of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) {
    if (g.segment === "\n") {
      row++;
      used = 2;
      continue;
    }
    const w = Bun.stringWidth(clean(g.segment));
    if (used + w > cols) {
      row++;
      used = 2;
    }
    used += w;
  }
  return { row, col: used };
};
// the column renderBar puts the cursor at, with the cursor at the end of the draft
const endOf = (text: string, cols: number) =>
  renderBar({ ...initEditor(), text, cursor: text.length }, { ...opts, cols, rows: 200 }).cursor.col;

describe("L2 format (PR 8 round 2)", () => {
  test("[B4] DEL and C1 controls in a draft are shown escaped, never raw, and the cursor column matches the row's width", () => {
    const text = "a\x9bb\x7fc\x9dd";
    const out = renderBar({ ...initEditor(), text, cursor: text.length }, opts);
    const row = plain(out.lines[0]!);
    expect(row).not.toMatch(/[\x7f-\x9f]/);
    expect(out.cursor.col).toBe(width(row));
  });

  test("[B5] a draft longer than one layout window with emoji at the cut: the cursor lands where whole graphemes put it", () => {
    for (const text of ["漢" + "👨‍👩‍👧".repeat(40), "漢" + "👍🏽".repeat(80), "漢" + "🇻🇳".repeat(90)]) {
      expect({ text: text.slice(0, 4), at: endOf(text, 200) }).toEqual({
        text: text.slice(0, 4),
        at: refEnd(text, 200).col,
      });
    }
  });

  test("[B6] prepend characters and Hangul jamo cluster with what follows them, as the segmenter says", () => {
    for (const text of ["\u{110BD}漢字".repeat(30), "\u{11A84}\u{11A85}漢".repeat(30), "ᄀힰ漢".repeat(30)]) {
      expect({ text: text.slice(0, 4), at: endOf(text, 40) }).toEqual({
        text: text.slice(0, 4),
        at: refEnd(text, 40).col,
      });
    }
  });
});

describe("L4 real-world edges (PR 8 round 2, in-process)", () => {
  test("[B1] a second paste right after a broken one is whole: its start is not lost and its body never becomes keys", async () => {
    await inProcessTerm(async (t, feed) => {
      const next = t.read().then((s) => s?.text);
      let got: string | undefined | null = null;
      void next.then((v) => {
        got = v;
      });
      feed("\x1b[200~" + "a".repeat(1024 * 1024 + 10)); // over the cap: the rest is dropped
      feed("\x1b[201~"); // the broken paste does end, with its marker
      feed("\x1b[200~rm -rf /tmp/x\r"); // a second paste opens within 100 ms...
      await Bun.sleep(200); // ...and takes longer than the old quiet timer
      feed("echo hi\r\x1b[201~");
      await Bun.sleep(50);
      expect(got).toBeNull(); // nothing sent: both pastes only fill the bar
      feed("\r");
      const v = await Promise.race([next, Bun.sleep(500).then(() => "(nothing)")]);
      expect(typeof v === "string" && v.endsWith("rm -rf /tmp/x\necho hi\n")).toBe(true);
    });
  });

  test("[B3] the same bytes cut in two give the same result: an Enter then an unknown ESC x still sends", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("\n");
      feed("\x1ba"); // yields no key at all: it is not input behind the Enter
      expect(await readOr(t)).toBe("");
    });
  });

  test("[B3] Alt+Enter whose CR and LF arrive in two chunks is one line break and sends nothing", async () => {
    await inProcessTerm(async (t, feed) => {
      const next = t.read().then((s) => s?.text);
      let got: string | undefined | null = null;
      void next.then((v) => {
        got = v;
      });
      feed("\x1b\r");
      feed("\n");
      await Bun.sleep(100);
      expect(got).toBeNull();
      feed("z\r");
      expect(await Promise.race([next, Bun.sleep(300).then(() => "(nothing)")])).toBe("\nz");
    });
  });
});

describe("L4 real-world edges (PR 8 round 2)", () => {
  test("[B7] a crash while a tool waits for approval: the stack is readable and the turn's own 'aborted' line still shows under it", async () => {
    const r = fakeRouter([{ tool: { name: "write", args: { path: "c.txt", content: "x" } } }]);
    try {
      const boom = join(cfgDir, "boom.ts"),
        flag = join(cfgDir, "crash-now");
      await Bun.write(
        boom,
        `const t = setInterval(() => { if (Bun.file(${JSON.stringify(flag)}).size > 0) { clearInterval(t); throw new Error("boom-crash-marker"); } }, 20);\n`,
      );
      const s = tty(r.url, { bunArgs: ["--preload", boom] });
      await ready(s);
      await s.type("write it" + ENTER);
      await s.waitScreen(/\[y\]es \[n\]o/);
      await Bun.write(flag, "1");
      expect(await s.exit()).toBe(1);
      const after = s.raw().slice(s.raw().lastIndexOf("boom-crash-marker"));
      expect(after).toContain("aborted"); // the turn's last word is printed, not dropped by a closed bar
      expect(after).not.toContain("›");
      expect(await Bun.file(join(dir, "c.txt")).exists()).toBe(false);
    } finally {
      r.stop();
    }
  }, 30_000);
});

// =====================================================================================================================
// PR 8 review round 3 (owner's third /code-review of PR 8, findings A1-A5, B, C1-C3, D1-D2, E). Black-box from §7b as amended
// for this round and from the repros in the round-3 handoff; no implementation read.
// =====================================================================================================================
const graphemes = (s: string) => [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)].length;
// the input rows of a one-off borderless bar (all rows before the blank gap + status)
const inputRows = (text: string, cols: number) =>
  renderBar({ ...initEditor(), text, cursor: text.length }, { ...opts, cols, rows: 50 })
    .lines.slice(0, -2)
    .map(plain);

describe("L1 contract basics (PR 8 round 3)", () => {
  test("[B] every submission says whether it answered a question: a steer flushed by ask() is not an answer, a reply typed under it is", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("steer\r");
      t.ask("allow? ");
      expect(await Promise.race([t.read(), Bun.sleep(300).then(() => "(nothing)")])).toEqual({
        text: "steer",
        answer: false,
      });
      feed("y\r");
      expect(await Promise.race([t.read(), Bun.sleep(300).then(() => "(nothing)")])).toEqual({
        text: "y",
        answer: true,
      });
      t.ask(undefined);
      feed("after\r");
      expect(await Promise.race([t.read(), Bun.sleep(300).then(() => "(nothing)")])).toEqual({
        text: "after",
        answer: false,
      });
      t.ask("again? ");
      t.send("typed before the bar"); // a line the wizard read before the bar existed is text for the agent, question or not
      expect(await Promise.race([t.read(), Bun.sleep(300).then(() => "(nothing)")])).toEqual({
        text: "typed before the bar",
        answer: false,
      });
      t.ask(undefined);
    });
  });
});

describe("L2 format (PR 8 round 3)", () => {
  test("[A2] Enter then an ESC x that yields no key: every cut of the same bytes sends", async () => {
    for (const cuts of [["\r\x1bx"], ["\r\x1b", "x"], ["\r", "\x1bx"], ["\r", "\x1b", "x"]]) {
      await inProcessTerm(async (t, feed) => {
        feed("hi");
        for (const c of cuts) feed(c);
        expect({ cuts, got: await readOr(t) }).toEqual({ cuts, got: "hi" });
      });
    }
  });

  test("[A2] Enter then an escape that completes to a key: every cut is a line break first, then the key, in order", async () => {
    // a draft makes the key's order visible: the line break goes at the end, then Left puts the cursor before it, so Z lands
    // before the newline; if the key were dropped or applied before the line break, the submitted text would differ
    for (const cuts of [["\r\x1b[D"], ["\r\x1b", "[D"], ["\r", "\x1b[D"], ["\r", "\x1b", "[D"], ["\r\x1b[", "D"]]) {
      await inProcessTerm(async (t, feed) => {
        feed("hi");
        for (const c of cuts) feed(c);
        await Bun.sleep(40);
        feed("Z\r");
        expect({ cuts, got: await readOr(t) }).toEqual({ cuts, got: "hiZ\n" });
      });
    }
  });

  test("[D1] Thai and Lao SARA AM stay with their consonant: a cluster is never split across rows", () => {
    for (const word of ["กำ", "ทำ", "นำ", "ຄຳ"]) {
      for (const cols of [4, 5, 6]) {
        const text = "x" + word;
        const rows = inputRows(text, cols);
        expect({ word, cols, whole: rows.some((r) => r.includes(word)) }).toEqual({ word, cols, whole: true });
      }
    }
  });

  test("[D2] a jamo + syllable cluster is one step left and right (behaviour test; D2's opens() change is not observable)", () => {
    // Not a regression test for D2: the opens() change (JAMO for the syllable-after-L check) cannot be observed through
    // edit()/renderBar - near() only asks opens() at positions <= cursor-32, and a wrong boundary there only starts a leading
    // fragment whose end is a real boundary. Mutant M19 (hard-coded L range) is therefore equivalent.
    const text = "x".repeat(31) + "ꥠ가";
    expect(graphemes("ꥠ가")).toBe(1); // the segmenter's view: one cluster
    expect(edit({ ...initEditor(), text, cursor: 33 }, k("left")).state.cursor).toBe(31);
    expect(edit({ ...initEditor(), text, cursor: 31 }, k("right")).state.cursor).toBe(33);
  });
});

describe("L3 errors (PR 8 round 3)", () => {
  test("[A3] a CRLF cut around ask(): the LF half is not a second (empty) submission that would answer the question", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("steer text\r");
      t.ask("ok? ");
      feed("\n"); // the other half of that Enter, inside 15 ms
      expect(await Promise.race([t.read(), Bun.sleep(300).then(() => "(nothing)")])).toEqual({
        text: "steer text",
        answer: false,
      });
      expect(await readOr(t, 150)).toBe("(nothing)"); // nothing else, least of all an empty answer
      t.ask(undefined);
    });
  });

  test("[C3] a grapheme the bar was still holding is written out when the bar closes", async () => {
    let before = "",
      after = "";
    await inProcessTerm(async (t, _feed, _end, out) => {
      t.setBusy(true);
      t.write("Done 👍"); // the emoji may be held, waiting to see if the next delta joins it
      before = visible(out());
      const cut = out().length;
      t.close();
      after = visible(out().slice(cut)); // only what close() itself wrote
    });
    expect(before).not.toContain("👍"); // it really was held...
    expect(after).toContain("👍"); // ...and close() wrote it out
  });
});

describe("L4 real-world edges (PR 8 round 3, in-process)", () => {
  test("[A1] a Ctrl+J long after an Alt+Enter is an Enter of its own, not the second half of a CRLF", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("abc");
      feed("\x1b\r"); // Alt+Enter: a line break
      await Bun.sleep(200);
      feed("\n"); // well past 15 ms: this LF is a key, an Enter
      expect(await readOr(t)).toBe("abc\n");
    });
  });

  test("[A2] Enter then an escape cut across a pause longer than the Enter's window: the Enter waits for it, a line break before the key", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("\r\x1b");
      await Bun.sleep(30); // past 15 ms, inside the escape's own wait: the escape is still open, so nothing is decided yet
      feed("[C");
      await Bun.sleep(40);
      feed("Z\r");
      expect(await readOr(t)).toBe("\nZ");
    });
  });

  test("[A2] Esc alone pressed right after Enter does not turn the send into a line break", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("hi\r");
      feed("\x1b"); // a lone ESC, dropped after its own wait
      expect(await readOr(t, 400)).toBe("hi");
    });
  });

  test("[A4] chunks that yield no key keep arriving after Enter: the send still happens on time, not when they stop", async () => {
    await inProcessTerm(async (t, feed) => {
      const tick = setInterval(() => feed("\x1b[I"), 10); // focus-in reports, dropped
      try {
        feed("hi\r");
        expect(await readOr(t, 200)).toBe("hi"); // the read timeout is the "on time" bound: the chunks never stop
      } finally {
        clearInterval(tick);
      }
    });
  });

  test("[A1] a CRLF Enter whose LF comes inside the window is still one send, after an Alt+Enter too", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("a\x1b\r"); // Alt+Enter
      await Bun.sleep(100);
      feed("b\r");
      feed("\n"); // the LF of this CRLF Enter
      expect(await readOr(t)).toBe("a\nb");
      expect(await readOr(t, 100)).toBe("(nothing)");
    });
  });
});

describe("L4 real-world edges (PR 8 round 3)", () => {
  // A probe of the runtime's segmenter: every code point that joins a Latin base (Extend, SpacingMark, ZWJ) or prepends one.
  // The editor and the layout must agree with the segmenter on each of them, so a Bun/ICU upgrade that adds such a joiner fails
  // here instead of splitting clusters on screen. Gap: a code point that only joins jamo/RI/EP contexts is never probed (this
  // runtime's U+16D63 joins a V/T jamo but not a base letter); the jamo blocks are covered by the round-2 Hangul test (B6).
  test("[D1] every joiner that pairs with a base letter or prepends one: left/right step over the whole cluster and the layout never splits it", () => {
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    const one = (s: string) => {
      const it = seg.segment(s)[Symbol.iterator]();
      const a = it.next();
      return !a.done && a.value.segment === s;
    };
    const bad: string[] = [];
    let n = 0;
    for (let cp = 0x80; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      // Private Use has no standard clustering: Apple's ICU (macOS CI) joins its own U+F870-F8FF marks, other runtimes do not
      if (/\p{Co}/u.test(c)) continue;
      const cluster = one("a" + c) ? "a" + c : one(c + "a") ? c + "a" : undefined;
      if (!cluster) continue;
      n++;
      const text = "漢漢" + cluster + "漢";
      const end = 4 + cluster.length - 2; // 漢 is one UTF-16 unit each
      const l = edit({ ...initEditor(), text, cursor: end }, k("left")).state.cursor;
      const r = edit({ ...initEditor(), text, cursor: 2 }, k("right")).state.cursor;
      const wrapAt = "x".repeat(37) + cluster; // one column left on the row: a split cluster would leave its first half there
      const whole = inputRows(wrapAt, 40).some((row) => row.includes(clean(cluster)));
      if (l !== 2 || r !== end || !whole) bad.push(cp.toString(16));
    }
    expect(n).toBeGreaterThan(1000); // the probe found the joiners (marks alone are thousands)
    expect(bad).toEqual([]);
  }, 60_000);

  test("[C2] a crash while text streams (no tool pending) still says the running turn was aborted, under the stack", async () => {
    const r = fakeRouter([{ texts: Array.from({ length: 80 }, (_, i) => `part${i}\n`), delay: 100 }]);
    try {
      const boom = join(cfgDir, "boom.ts"),
        flag = join(cfgDir, "crash-now");
      await Bun.write(
        boom,
        `const t = setInterval(() => { if (Bun.file(${JSON.stringify(flag)}).size > 0) { clearInterval(t); throw new Error("boom-crash-marker"); } }, 20);\n`,
      );
      const s = tty(r.url, { bunArgs: ["--preload", boom] });
      await ready(s);
      await s.type("stream please" + ENTER);
      await s.waitScreen(/part3/);
      await Bun.write(flag, "1");
      expect(await s.exit()).toBe(1);
      const after = s.raw().slice(s.raw().lastIndexOf("boom-crash-marker"));
      expect(after).toContain("crash: the running turn was aborted");
      expect(after).not.toContain("›");
    } finally {
      r.stop();
    }
  }, 30_000);

  test("[B] a steer typed just before an approval question comes up reaches the model as a steer, never as the answer", async () => {
    // the tool call is held until the steer's Enter has been received by the app, so the question comes up while that Enter
    // may still be waiting out its window: the steer is then flushed by the question, and must stay a steer
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const r = fakeRouter([
      { tool: { name: "write", args: { path: "s.txt", content: "x" } }, gate },
      { texts: ["after the tool"] },
    ]);
    try {
      const enterHook = join(cfgDir, "enter-seen.ts"),
        arm = join(cfgDir, "enter-arm"),
        seen = join(cfgDir, "enter-seen");
      await Bun.write(
        enterHook,
        [
          `import { existsSync, writeFileSync } from "node:fs";`,
          `process.stdin.on("data", (d) => {`,
          `  if (existsSync(${JSON.stringify(arm)}) && String(d).includes("\\r")) queueMicrotask(() => writeFileSync(${JSON.stringify(seen)}, "1"));`,
          `});`,
        ].join("\n"),
      );
      const s = tty(r.url, { bunArgs: ["--preload", enterHook] });
      await ready(s);
      await s.type("write it" + ENTER);
      await s.waitFor(() => r.bodies.length === 1, "the first request");
      await s.type("steer marker");
      await s.waitScreen(/> steer marker/); // the draft is in the bar before the question can exist: it is not typed into it
      await Bun.write(arm, "1");
      (s as any).proc.terminal.write(ENTER);
      for (const t0 = Date.now(); !existsSync(seen); await Bun.sleep(2)) {
        if (Date.now() - t0 > 5_000) throw new Error("timed out waiting for app to receive steer Enter");
      }
      release();
      await s.waitScreen(/\[y\]es \[n\]o/);
      await s.type("y" + ENTER);
      await s.waitScreen(/after the tool/, 15_000);
      const msgs = r.bodies[1].messages as any[];
      expect(msgs.some((m) => m.role === "user" && String(m.content).includes("steer marker"))).toBe(true);
      expect(await Bun.file(join(dir, "s.txt")).exists()).toBe(true); // "y" was the answer, not "steer marker"
    } finally {
      r.stop();
    }
  }, 30_000);

  test("[C1] a crash right after a submission resolved: no new turn starts and nothing is prompted under the stack", async () => {
    const r = fakeRouter([{ texts: ["first answer"] }, { texts: ["must never be asked"] }]);
    try {
      const boom = join(cfgDir, "boom.ts"),
        flag = join(cfgDir, "crash-now");
      // once the flag is set, the next Enter arms a throw in the first screen write after the Enter's own wait: the bar's
      // redraw right after it queued the submission
      await Bun.write(
        boom,
        [
          `const FLAG = ${JSON.stringify(flag)}; let armed = false;`,
          `process.stdin.on("data", (d) => { if (Bun.file(FLAG).size > 0 && String(d).includes("\\r")) setTimeout(() => { armed = true; }, 5); });`,
          `const w = process.stdout.write.bind(process.stdout);`,
          `process.stdout.write = (...a) => { if (armed) { armed = false; throw new Error("boom-crash-marker"); } return w(...a); };`,
        ].join("\n"),
      );
      const s = tty(r.url, { bunArgs: ["--preload", boom] });
      await ready(s);
      await s.type("one" + ENTER);
      await s.waitScreen(/first answer/);
      await ready(s);
      await Bun.write(flag, "1");
      await s.type("two" + ENTER);
      expect(await s.exit()).toBe(1);
      await Bun.sleep(300);
      expect(r.bodies.length).toBe(1); // "two" never became a turn after the crash
      const after = s.raw().slice(s.raw().lastIndexOf("boom-crash-marker"));
      expect(after).toContain("boom-crash-marker");
      expect(after).not.toContain("›");
    } finally {
      r.stop();
    }
  }, 30_000);
});

// =====================================================================================================================
// PR 9 (PR 8 follow-up) review round 1: findings A1-A3, B1, C1-C2, D1, E1, F1, G1 in pr9-review-r1.md. Black-box from §7b
// and the implementer's repros; no implementation read.
// =====================================================================================================================
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const isLow = (n: number) => n >= 0xdc00 && n <= 0xdfff; // the second half of a surrogate pair
// the keys a stream gives when the terminal cuts it into these chunks: each chunk is parsed after what the last one left over
const chained = (parts: string[]) => {
  const events: Key[] = [];
  let rest = "";
  for (const p of parts) {
    const r = parseKeys(rest + p);
    events.push(...r.events);
    rest = r.rest;
  }
  return { events, rest };
};
const cuts = (s: string) => {
  // every cut into two and into three pieces, never inside a surrogate pair
  const ok = (i: number) => !isLow(s.charCodeAt(i));
  const out: string[][] = [];
  for (let i = 1; i < s.length; i++)
    if (ok(i)) {
      out.push([s.slice(0, i), s.slice(i)]);
      for (let j = i + 1; j < s.length; j++) if (ok(j)) out.push([s.slice(0, i), s.slice(i, j), s.slice(j)]);
    }
  return out;
};
const subOr = (t: Term, ms = 300) => Promise.race([t.read(), Bun.sleep(ms).then(() => "(nothing)" as const)]);

describe("L1 contract basics (PR 9 round 1)", () => {
  test("[A1] Esc then an emoji drops the whole emoji: no half of a surrogate pair is ever typed", () => {
    for (const s of ["\x1b😀", "\x1bO😀", "\x1b👍🏽", "\x1b🇻🇳", "\x1b\u{20000}"]) {
      const { events } = parseKeys(s);
      const typed = allText(events);
      expect({ s, lone: LONE.test(typed) }).toEqual({ s, lone: false });
    }
    expect(parseKeys("\x1b😀").events).toEqual([]);
  });

  test("[A2/A3] a control byte after ESC [ or ESC O is its own key: Ctrl+C and Enter are never swallowed", () => {
    expect(kinds("\x1b[\x03")).toContain("ctrlC");
    expect(kinds("\x1bO\x03")).toContain("ctrlC");
    expect(kinds("\x1bO\r")).toContain("enter");
    expect(kinds("\x1b[\x04")).toContain("ctrlD");
  });

  test("[F1] a cursor at the end of a row that is exactly full sits on the next row, after the indent", () => {
    const at = (text: string, cursor: number) => renderBar({ ...initEditor(), text, cursor }, { ...opts, cols: 6 });
    const a = at("abcd", 4);
    expect(a.cursor).toEqual({ row: 1, col: 2 });
    expect(plain(a.lines[1]!).trimEnd()).toBe("");
    // §7c: before a \n at a full row the cursor takes the pending row (shown because the cursor is on it), so it shares a cell
    // neither with the cursor before the last letter (row 0, col 5) nor with the cursor after the \n (on the row below)
    expect(at("abcd\n", 4).cursor).toEqual({ row: 1, col: 2 });
    expect(at("abcd\n", 3).cursor).toEqual({ row: 0, col: 5 });
    expect(at("abcd\n", 5).cursor.row).toBeGreaterThan(1);
    expect(at("abc", 3).cursor).toEqual({ row: 0, col: 5 }); // one column left: the cursor stays on the row
  });
});

describe("L2 format (PR 9 round 1)", () => {
  test("[A2/A3] escape sequences followed by controls, ESC or a paste: every cut of the bytes gives the same keys", () => {
    for (const s of [
      "\x1b[\x1b[200~\x04b~b",
      "\x1bO\x1b[200~x\x1b[201~",
      "\x1b[\x03a",
      "\x1bO\ra",
      "\x1b[1;\x1b[Cz",
      "\x1bO\x1b[D",
    ]) {
      const whole = parseKeys(s);
      for (const parts of cuts(s)) {
        expect({ parts, got: chained(parts) }).toEqual({ parts, got: { events: whole.events, rest: whole.rest } });
      }
    }
  });

  test("[C1] a paste with CR CR LF endings is the same text in one chunk or cut anywhere", async () => {
    const bytes = "\x1b[200~a\r\r\nb\x1b[201~";
    expect(parseKeys(bytes).events).toEqual([{ kind: "paste", text: "a\n\nb" }]);
    for (const parts of [
      [bytes],
      ["\x1b[200~a", "\r\r\nb\x1b[201~"],
      ["\x1b[200~a\r", "\r\nb\x1b[201~"],
      ["\x1b[200~a\r\r", "\nb\x1b[201~"],
    ]) {
      await inProcessTerm(async (t, feed) => {
        for (const p of parts) feed(p);
        await Bun.sleep(30);
        feed("\r");
        expect({ parts, got: await readOr(t) }).toEqual({ parts, got: "a\n\nb" });
      });
    }
  });

  test("[C1] keys around a paste in the same chunk keep their own CRLF rule: CRLF is one Enter, Alt+Enter + LF one line break", () => {
    expect(parseKeys("a\r\nb").events).toEqual([k("text", "a"), k("enter"), k("text", "b")]);
    const alt = parseKeys("\x1b\r\n").events;
    expect(alt.filter((e) => e.kind === "enter")).toEqual([]);
    expect(allText(alt)).toBe("\n");
  });

  test("[E1] an Indic conjunct (consonant + virama + consonant) is one cluster for Backspace, Left and the layout", () => {
    const text = "क" + "्ष".repeat(20);
    expect(graphemes(text)).toBe(1); // the segmenter's view
    expect(edit({ ...initEditor(), text, cursor: text.length }, k("backspace")).state.text).toBe("");
    expect(edit({ ...initEditor(), text, cursor: text.length }, k("left")).state.cursor).toBe(0);
    expect(edit({ ...initEditor(), text, cursor: 0 }, k("right")).state.cursor).toBe(text.length);
    const marked = "x" + "क\u094d\u0301क"; // a mark between the virama and the next consonant still links them
    expect(graphemes(marked.slice(1))).toBe(1);
    expect(edit({ ...initEditor(), text: marked, cursor: marked.length }, k("backspace")).state.text).toBe("x");
  });
});

describe("L3 errors (PR 9 round 1)", () => {
  test("[B1] a draft that starts with a lone low surrogate never throws, at every cursor and for every key", () => {
    const text = "\udE00" + "a".repeat(40);
    for (let cursor = 0; cursor <= text.length; cursor++) {
      for (const kind of ["left", "right", "backspace", "delete", "home", "end"]) {
        expect(() => edit({ ...initEditor(), text, cursor }, k(kind))).not.toThrow();
      }
      expect(() => renderBar({ ...initEditor(), text, cursor }, opts)).not.toThrow();
    }
  });

  test("[B1] Esc + emoji then a long line typed into the bar: no crash while moving the cursor, and nothing broken is sent", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("\x1b😀" + "a".repeat(40));
      for (const key of ["\x1b[H", "\x1b[F", "\x1b[D", "\x1b[C", "\x1b[H", "\x1b[C".repeat(35)]) feed(key);
      feed("\r");
      const got = await readOr(t);
      expect(got).toBe("a".repeat(40));
      expect(LONE.test(String(got))).toBe(false);
    });
  });

  test("[A2/A3] in the bar: Ctrl+C right after Alt+[ or Alt+O still stops, and Enter after Alt+O still sends", async () => {
    for (const seq of ["\x1b[\x03", "\x1bO\x03"]) {
      let n = 0;
      await inProcessTerm(
        async (_t, feed) => {
          feed(seq);
          await Bun.sleep(80);
        },
        {
          onCtrlC: () => {
            n++;
          },
        },
      );
      expect({ seq, n }).toEqual({ seq, n: 1 });
    }
    await inProcessTerm(async (t, feed) => {
      feed("hi\x1bO\r");
      expect(await readOr(t)).toBe("hi");
    });
  });

  test("[D1] a paste whose end marker never comes: after 2 s of silence the text is kept and Ctrl+C works again", async () => {
    let n = 0;
    await inProcessTerm(
      async (t, feed, _end, out) => {
        feed("\x1b[200~abc");
        await Bun.sleep(100);
        feed("\x03"); // inside the open paste: data, not a key
        expect(n).toBe(0);
        await Bun.sleep(2300);
        feed("\x03");
        expect(n).toBe(1);
        expect(visible(out())).not.toMatch(/paste over/);
        feed("\r"); // Ctrl+C ended the late state; it did not touch the kept text
        expect(await readOr(t)).toBe("abc\x03"); // the first Ctrl+C was paste data, so the kept body carries it
      },
      {
        onCtrlC: () => {
          n++;
        },
      },
    );
  }, 10_000);
});

describe("L4 real-world edges (PR 9 round 1)", () => {
  test("[D1] a slow paste with gaps under 2 s is still one paste, with no notice", async () => {
    await inProcessTerm(async (t, feed, _end, out) => {
      feed("\x1b[200~a");
      await Bun.sleep(1500);
      feed("b\r");
      await Bun.sleep(1500);
      feed("c\x1b[201~");
      await Bun.sleep(30);
      feed("\r");
      expect(await readOr(t)).toBe("ab\nc");
      expect(visible(out())).not.toMatch(/paste over/);
    });
  }, 10_000);

  test("[D1] each chunk of a slow paste pushes the 2 s deadline out: 2.5 s after the paste opened it is still open", async () => {
    let n = 0;
    await inProcessTerm(
      async (t, feed) => {
        feed("\x1b[200~a");
        await Bun.sleep(1500);
        feed("b");
        await Bun.sleep(1000); // 2.5 s after the paste opened, 1 s after its last byte: still a paste
        feed("\x03"); // pasted data, not a key
        expect(n).toBe(0);
        feed("c\x1b[201~");
        await Bun.sleep(30);
        feed("\r");
        const got = await readOr(t);
        expect(typeof got === "string" && got.startsWith("ab")).toBe(true);
      },
      {
        onCtrlC: () => {
          n++;
        },
      },
    );
  }, 10_000);

  test("[D1] the end marker arriving just after the timeout drops nothing and prints nothing", async () => {
    await inProcessTerm(async (t, feed, _end, out) => {
      feed("\x1b[200~abc");
      await Bun.sleep(2050);
      feed("\x1b[201~");
      await Bun.sleep(30);
      feed("\r");
      expect(await readOr(t)).toBe("abc");
      expect(visible(out())).not.toMatch(/paste over/);
    });
  }, 10_000);

  test("[C2] a busy event loop past the Enter's deadline: the Enter still sends, and the next key starts a new draft", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("x\r");
      const t0 = performance.now();
      while (performance.now() - t0 < 120) {
        /* the loop is busy (a big redraw): the 15 ms timer cannot run */
      }
      feed("a\r");
      expect(await subOr(t)).toEqual({ text: "x", answer: false });
      expect(await subOr(t)).toEqual({ text: "a", answer: false });
    });
  });

  test("[G1] a cursor moved on a draft already laid out lands where a fresh layout puts it, at every position", () => {
    for (const [text, cols] of [
      ["abcd\nefghij klmnop\n\nqr 中文字 st 👍🏽 uv", 8],
      ["x".repeat(30), 6],
      ["ab\ncd\nef", 10],
    ] as const) {
      const cold = (cursor: number) => renderBar({ ...initEditor(), text, cursor }, { ...opts, cols }).cursor;
      // the editor only ever puts the cursor on a grapheme boundary
      const bs = bounds(text);
      const want = new Map(bs.map((c) => [c, cold(c)]));
      let memo = renderBar({ ...initEditor(), text, cursor: 0 }, { ...opts, cols }).memo; // lay it out once; every move below reuses that memo
      for (const c of bs) {
        const out = renderBar({ ...initEditor(), text, cursor: c }, { ...opts, cols }, memo);
        memo = out.memo;
        expect({ text, c, at: out.cursor }).toEqual({ text, c, at: want.get(c)! });
      }
    }
  });

  test("[G1] on a 1 MB draft a cursor move costs no full layout: 50 moves each draw in well under the edit budget", () => {
    for (const unit of ["中文字符测试 ", "chào 👨‍👩‍👧 bạn ", "lorem ipsum dolor sit amet, "]) {
      const text = unit.repeat(Math.ceil(1048576 / unit.length));
      let memo = renderBar({ ...initEditor(), text, cursor: 1000 }, opts).memo; // the one cold full layout for this text
      const times: number[] = [];
      for (let i = 0; i < 50; i++) {
        const cursor = 1000 + ((i * 7919) % 500000);
        const at = cursor - (isLow(text.charCodeAt(cursor)) ? 1 : 0);
        const t0 = performance.now();
        memo = renderBar({ ...initEditor(), text, cursor: at }, opts, memo).memo;
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      // Use median/p90 rather than single-sample max so a lone GC pause or VM stall on CI does not flake,
      // while any O(N) layout regression (every move slow) still fails decisively.
      const median = times[Math.floor(times.length / 2)]!;
      const p90 = times[Math.floor(times.length * 0.9)]!;
      expect({ unit, fast: median < 20 && p90 < 35 }).toEqual({ unit, fast: true });
    }
  });
});

// =====================================================================================================================
// PR 9 review round 2: findings P1, P2, L1, R1, C1 in pr9-review-r2.md. Black-box from the brief and the coordinator's
// repros; no implementation read.
// =====================================================================================================================
describe("L1 contract basics (PR 9 round 2)", () => {
  test("[L1] a piece wider than a row: a cold layout and a memo'd one put the cursor in the same place, at every boundary", () => {
    for (const [text, at] of [
      ["abcd\u200bef", 4],
      ["ab\u200bcd", 2],
    ] as const) {
      const cold = (cursor: number) => renderBar({ ...initEditor(), text, cursor }, { ...opts, cols: 6 }).cursor;
      const memo0 = renderBar({ ...initEditor(), text, cursor: 0 }, { ...opts, cols: 6 }).memo;
      const warm = (cursor: number) => renderBar({ ...initEditor(), text, cursor }, { ...opts, cols: 6 }, memo0).cursor;
      expect({ text, at, got: cold(at) }).toEqual({ text, at, got: { row: 1, col: 2 } }); // the cursor starts where the wide piece starts
      for (const c of bounds(text)) expect({ text, c, warm: warm(c) }).toEqual({ text, c, warm: cold(c) });
    }
  });
});

describe("L2 format (PR 9 round 2)", () => {
  test("[C1] the ASCII fast path is behaviour-preserving: ASCII after ASCII or a newline is a boundary, after a Prepend it still joins", () => {
    for (const text of [
      "\u0600abc",
      "👨‍👩a",
      "क्a",
      "🇻🇳x",
      "a\nb",
      "ab",
      "क्" + "ष".repeat(3) + "a",
      "e\u0301x",
      "a\u200bb",
    ]) {
      const bs = bounds(text);
      for (let b = 1; b < bs.length; b++) {
        const s = edit({ ...initEditor(), text, cursor: bs[b]! }, k("left")).state;
        expect({ text, from: bs[b]!, to: s.cursor }).toEqual({ text, from: bs[b]!, to: bs[b - 1]! });
      }
    }
    expect(bounds("\u0600ab")).toEqual([0, 2, 3]); // one cluster: the letter joins the Prepend before it
    expect(bounds("a\nb")).toEqual([0, 1, 2, 3]); // what the fast path must keep: ASCII after ASCII or \n is a boundary
  });
});

describe("L3 errors (PR 9 round 2)", () => {
  test("[P1] a stale paste that ends in half the end marker: the other half completes it, so only the text is kept and nothing is reported", async () => {
    await inProcessTerm(async (t, feed, _end, out) => {
      feed("\x1b[200~abc\x1b[20");
      await Bun.sleep(2050); // the paste is stale: its text is kept
      feed("1~"); // the marker's other half
      await Bun.sleep(30);
      feed("\r");
      expect(await readOr(t)).toBe("abc"); // no ESC and no half marker in the draft or the submission
      expect(visible(out())).not.toMatch(/paste over/);
    });
  }, 10_000);

  test("[P2] an over-cap paste whose end marker is cut across chunks: its first half is not a dropped byte, so no notice", async () => {
    const body = "a".repeat(1024 * 1024 + 10);
    await inProcessTerm(async (t, feed, _end, out) => {
      feed("\x1b[200~" + body);
      await Bun.sleep(20);
      feed("\x1b[2");
      await Bun.sleep(20);
      feed("01~"); // the marker completes in the discard window
      await Bun.sleep(30);
      feed("\r");
      expect(await readOr(t, 1000)).toBe(body); // nothing lost, and the marker itself never becomes text
      expect(visible(out())).not.toMatch(/paste over/);
    });
  }, 20_000);

  test("[P3] the over-cap notice is not silenced: bytes that really are dropped print it exactly once", async () => {
    await inProcessTerm(async (_t, feed, _end, out) => {
      feed("\x1b[200~" + "a".repeat(1024 * 1024 + 10));
      await Bun.sleep(20);
      feed("TAIL"); // cannot be the start of the end marker: dropped
      await Bun.sleep(30);
      expect(visible(out()).match(/paste over 1 MiB/g)?.length).toBe(1);
    });
  }, 20_000);
});

describe("L4 real-world edges (PR 9 round 2)", () => {
  test("[R1] a late Enter followed by a chunk that opens a paste: the bar is redrawn empty, the sent text does not stay in the box", async () => {
    await inProcessTerm(async (t, feed, _end, out) => {
      feed("x\r");
      const t0 = performance.now();
      while (performance.now() - t0 < 120) {
        /* the loop is busy (a big redraw): the 15 ms timer cannot run */
      }
      const cut = out().length;
      feed("\x1b[200~ab"); // no key event, and the pending Enter is now past its deadline
      const after = visible(out().slice(cut));
      expect(await subOr(t)).toEqual({ text: "x", answer: false });
      expect(after).toContain("> "); // a fresh draw in this chunk, its input row empty
      expect(after).toContain("C:\\p"); // the bar's status row (cwd at its left), not just an echo of the sent prompt
    });
  });
});

// =====================================================================================================================
// PR 9 review round 4: the escape parser (R4 SS3 parameters, R5 ESC + a whole cluster, R6 Linux-console F1-F5).
// Black-box from §7b and t6's handoff repros (pr9-r4-t6-handoff.md); no implementation read.
// =====================================================================================================================
// Cuts only at grapheme boundaries: an ESC + cluster cut inside the cluster is the documented §7b limit, not a rule here.
const gcuts = (s: string) => {
  const bs = bounds(s).slice(1, -1);
  const out: string[][] = [];
  for (let i = 0; i < bs.length; i++) {
    out.push([s.slice(0, bs[i]!), s.slice(bs[i]!)]);
    for (let j = i + 1; j < bs.length; j++) out.push([s.slice(0, bs[i]!), s.slice(bs[i]!, bs[j]!), s.slice(bs[j]!)]);
  }
  return out;
};
// An emoji with its skin tone, a flag, a ZWJ family, a letter with its mark, an Indic conjunct, a rainbow flag, a bare mark.
const clusterCases = ["👍🏽", "🇻🇳", "👨‍👩‍👧", "e\u0301", "क\u094d\u0937", "🏳️‍🌈", "\u0301"];

describe("L1 contract basics (PR 9 round 4: parser)", () => {
  test("[R4] a parameterised SS3 is one unknown sequence, not the text behind it; a bare SS3 still maps", () => {
    expect(parseKeys("\x1bO2P").events).toEqual([]); // Shift+F1 on Konsole / old VTE / xterm
    expect(parseKeys("\x1bO1;5A").events).toEqual([]); // a modified arrow (not one of ours)
    expect(parseKeys("\x1bO2Px").events).toEqual([k("text", "x")]);
    expect(parseKeys("\x1bO1;5Ax").events).toEqual([k("text", "x")]);
    expect(parseKeys("\x1bOA").events).toEqual([k("up")]);
    expect(parseKeys("\x1bOH").events).toEqual([k("home")]);
    expect(parseKeys("\x1bOF").events).toEqual([k("end")]);
  });

  test("[R5] ESC + a multi-code-point cluster drops the whole cluster, never its tail", () => {
    for (const c of clusterCases) {
      expect({ c, got: parseKeys("\x1b" + c).events }).toEqual({ c, got: [] });
      expect({ c, got: parseKeys("\x1b" + c + "x").events }).toEqual({ c, got: [k("text", "x")] });
    }
    expect(LONE.test(allText(parseKeys("\x1b👍🏽").events))).toBe(false); // and no half of a surrogate pair is typed
  });

  test("[R6] Linux-console F1-F5 (ESC [ [ A-E) is one unknown sequence, never the letter as text", () => {
    for (const f of ["A", "B", "C", "D", "E"]) {
      expect({ f, got: parseKeys("\x1b[[" + f).events }).toEqual({ f, got: [] });
      expect({ f, got: parseKeys("\x1b[[" + f + "x").events }).toEqual({ f, got: [k("text", "x")] });
    }
  });
});

describe("L2 format (PR 9 round 4: parser)", () => {
  test("[R4] every cut of a parameterised SS3 gives the same keys, alone or with a key, a control or a paste behind it", () => {
    for (const s of [
      "\x1bO2P",
      "\x1bO1;5A",
      "\x1bO2Px",
      "\x1bOA",
      "\x1bO1;5Ax",
      "\x1bO2P\x1b[200~x\x1b[201~",
      "\x1bO1;\x03",
    ]) {
      const whole = parseKeys(s);
      for (const parts of cuts(s)) expect({ s, parts, got: chained(parts) }).toEqual({ s, parts, got: whole });
    }
  });

  test("[R5] every cut at a cluster boundary of ESC + cluster + text or a key gives the same keys", () => {
    for (const c of clusterCases) {
      for (const s of ["\x1b" + c + "x", "\x1b" + c + "\x03"]) {
        const whole = parseKeys(s);
        for (const parts of gcuts(s)) expect({ c, parts, got: chained(parts) }).toEqual({ c, parts, got: whole });
      }
    }
  });

  test("[R6] every cut of ESC [ [ X gives the same keys, alone or with a key, a control or a paste behind it", () => {
    for (const s of ["\x1b[[A", "\x1b[[E", "\x1b[[Ax", "\x1b[[\x1b[D", "\x1b[[A\x1b[200~x\x1b[201~"]) {
      const whole = parseKeys(s);
      for (const parts of cuts(s)) expect({ s, parts, got: chained(parts) }).toEqual({ s, parts, got: whole });
    }
  });
});

describe("L3 errors (PR 9 round 4: parser)", () => {
  test("[R4] an SS3 cut before its final byte waits; a control or the next key behind it is never swallowed", () => {
    expect(parseKeys("\x1bO2").rest).toBe("\x1bO2");
    expect(chained(["\x1bO2", "P"]).events).toEqual([]);
    expect(chained(["\x1bO1;", "5A"]).events).toEqual([]);
    expect(chained(["\x1bO1;", "x"]).events).toEqual([]); // x is a final byte: the sequence is unknown, dropped whole
    expect(kinds("\x1bO1;\x03")).toEqual(["ctrlC"]);
    expect(kinds("\x1bO1;\r")).toEqual(["enter"]);
    expect(kinds("\x1bO1;\x7f")).toEqual(["backspace"]);
    expect(kinds("\x1bO1;\x1b[D")).toEqual(["left"]);
  });

  test("[R5] a dropped cluster never leaves a lone surrogate or a bare mark, and the key behind it works", () => {
    for (const c of clusterCases) {
      expect(allText(parseKeys("\x1b" + c + "\x03").events)).toBe("");
      expect(parseKeys("\x1b" + c + "\x03").events).toEqual([k("ctrlC")]);
      expect(LONE.test(allText(parseKeys("\x1b" + c + "abc").events))).toBe(false);
    }
    expect(parseKeys("\x1b😀\x1b[D").events).toEqual([k("left")]);
  });

  test("[R6] an ESC [ [ cut before its final byte waits; a control or the next key behind it is never swallowed", () => {
    expect(parseKeys("\x1b[[").rest).toBe("\x1b[[");
    expect(chained(["\x1b[[", "A"]).events).toEqual([]);
    expect(chained(["\x1b[[", "x"]).events).toEqual([]);
    expect(kinds("\x1b[[\x03")).toEqual(["ctrlC"]);
    expect(kinds("\x1b[[\r")).toEqual(["enter"]);
    expect(kinds("\x1b[[\x7f")).toEqual(["backspace"]);
    expect(kinds("\x1b[[\x1b[D")).toEqual(["left"]);
  });
});

describe("L4 real-world edges (PR 9 round 4: parser, in-process)", () => {
  test("[R4] Shift+F1 and a modified arrow on the bar leave no '2P'/'1;5A' text, and a real key behind them works", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("abc");
      feed("\x1bO2P"); // Shift+F1
      feed("\x1bO1;5A"); // Ctrl+Up style, not ours
      feed("\x1bO");
      feed("5P"); // the same sequence cut in two
      feed("\x1b[D"); // Left after the dropped sequences
      feed("X\r");
      expect(await readOr(t)).toBe("abXc");
    });
  });

  test("[R5] ESC + a cluster typed into the bar leaves no tail; every cluster is dropped whole", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("a");
      for (const c of clusterCases) {
        feed("\x1b");
        feed(c);
      }
      feed("b\r");
      const got = await readOr(t);
      expect(got).toBe("ab");
      expect(LONE.test(String(got))).toBe(false);
    });
  });

  test("[R6] Linux-console F1-F5 one byte at a time in the bar type no A-E, and an arrow after them moves", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("ab");
      for (const f of ["A", "B", "C", "D", "E"]) for (const ch of "\x1b[[" + f) feed(ch);
      feed("\x1b[D");
      feed("X\r");
      expect(await readOr(t)).toBe("aXb");
    });
  });

  test("[R6] ESC [ [ split across chunks then Ctrl+C still stops", async () => {
    let n = 0;
    await inProcessTerm(
      async (_t, feed) => {
        feed("\x1b[");
        feed("[");
        feed("\x03"); // a control byte ends the unknown sequence and is its own key
        await Bun.sleep(30);
      },
      {
        onCtrlC: () => {
          n++;
        },
      },
    );
    expect(n).toBe(1);
  });

  test("[R4/R6] a non-ASCII key right after an unknown SS3 or F1-F5 prefix is typed as itself", async () => {
    await inProcessTerm(async (t, feed) => {
      feed("a\x1bO😀b\x1b[[中c\r");
      expect(await readOr(t)).toBe("a😀b中c");
    });
  });
});

// =====================================================================================================================
// PR 9 review round 4: t4's black-box tests for t3's work (R1, R8, A, B, C) from pr9-review-r4.md and pr9-final-split.md.
// From §7b as amended for the owner's option (b) on a stale paste, and the implementer's repros; no implementation read.
// The old "[D1] … dropped … says so exactly once" test was replaced here: a stale paste's tail is no longer dropped.
// =====================================================================================================================
const LATE = "paste not closed: Enter adds a line · Esc to leave"; // the status row while a broken paste's tail is still text

describe("L1 contract basics (PR 9 round 4: paste)", () => {
  test("[R1] a stale paste's tail is pasted text: the reviewer's /exit line never runs and nothing sends until the user's Enter", async () => {
    await inProcessTerm(async (t, feed, _end, out) => {
      const next = t.read().then((s) => s?.text);
      let got: string | undefined | null = null;
      void next.then((v) => {
        got = v;
      });
      feed("\x1b[200~line0");
      await Bun.sleep(2400); // 2 s of silence: the paste is broken, its text stays as text
      feed("line1\r"); // a CR in the tail is a line break, not a send
      await Bun.sleep(40);
      feed("/exit\r"); // and a command line in the tail is text too
      await Bun.sleep(60);
      expect(got).toBeNull(); // nothing of the tail or the /exit line was sent
      expect(visible(out())).toContain(LATE); // the bar says why Enter is a line break
      expect(visible(out())).not.toMatch(/paste over/); // nothing was dropped, so no drop notice
      feed("\x1b[201~"); // the real end marker: swallowed, never typed
      await Bun.sleep(30);
      expect(got).toBeNull();
      feed("\r"); // the user's own Enter, now that the state is over
      expect(await Promise.race([next, Bun.sleep(300).then(() => "(nothing)")])).toBe("line0line1\n/exit\n");
    });
  }, 10_000);

  test("[R1] the end marker ends the state, whole or cut in two, types nothing, and the hint goes away", async () => {
    await inProcessTerm(async (t, feed, _end, out) => {
      feed("\x1b[200~abc");
      await Bun.sleep(2050);
      const cut = out().length; // everything up to and including the stale draw
      feed("\x1b[20"); // half the end marker
      await Bun.sleep(30);
      feed("1~"); // its other half: the marker completes
      await Bun.sleep(30);
      const after = visible(out().slice(cut));
      expect(after).not.toContain(LATE); // the state is over: the status row lost its hint
      expect(after).toContain("C:\\p"); // and an idle status row was drawn (cwd at its left)
      expect(after).not.toMatch(/\[20|1~/); // no half of the marker was ever typed
      feed("\r");
      expect(await readOr(t)).toBe("abc");
    });
  }, 10_000);
});

describe("L2 format (PR 9 round 4: paste)", () => {
  test("[R1] a late CR or CRLF is one line break, even when a held CR is split from its LF by 80 ms", async () => {
    const tail = async (steps: [string, number][]) => {
      let sent: string | undefined | "(nothing)";
      await inProcessTerm(async (t, feed) => {
        feed("\x1b[200~x");
        await Bun.sleep(2050);
        for (const [s, ms] of steps) {
          feed(s);
          if (ms) await Bun.sleep(ms);
        }
        feed("\x1b[201~");
        await Bun.sleep(20);
        feed("\r");
        sent = await readOr(t);
      });
      return sent;
    };
    expect(
      await tail([
        ["a\r", 80],
        ["\nb", 0],
      ]),
    ).toBe("xa\nb"); // CRLF split by 80 ms: still one line break
    expect(
      await tail([
        ["a\r", 80],
        ["b", 0],
      ]),
    ).toBe("xa\nb"); // a CR with no LF behind it is a line break too
  }, 20_000);

  test("[R8] a nested bracketed paste inside a late tail is text: its body is kept and its markers never end the state", async () => {
    await inProcessTerm(async (t, feed, _end, out) => {
      feed("\x1b[200~abc");
      await Bun.sleep(2050);
      feed("\x1b[200~xyz\x1b[201~"); // a complete paste inside the tail
      await Bun.sleep(30);
      expect(visible(out())).toContain(LATE); // a nested paste is not a key a paste cannot contain: the state goes on
      feed("\x1b[201~"); // only the outer marker ends it
      await Bun.sleep(20);
      feed("\r");
      expect(await readOr(t)).toBe("abcxyz");
    });
  }, 10_000);
});

describe("L3 errors (PR 9 round 4: paste)", () => {
  test("[A] stdin ends while a paste is open: no stale press and no draw after EOF", async () => {
    await inProcessTerm(async (t, feed, end, out) => {
      feed("\x1b[200~" + "a".repeat(1000)); // an open paste: its 2 s stale timer is armed
      await Bun.sleep(100);
      end();
      const after = out(); // whatever EOF wrote, if anything
      await Bun.sleep(2200); // the old PASTE_STALE would fire here: press the body and draw onto a closed bar
      expect(out()).toBe(after);
      expect(await Promise.race([t.read(), Bun.sleep(100).then(() => "(nothing)")])).toBeUndefined();
    });
  }, 10_000);

  test("[R1] the keys a paste cannot contain end the late state and act as themselves", async () => {
    const at = async (key: string, ms: number, typed: string) => {
      let n = 0;
      let sent: string | undefined | "(nothing)";
      await inProcessTerm(
        async (t, feed) => {
          feed("\x1b[200~abc");
          await Bun.sleep(2050);
          feed(key);
          await Bun.sleep(ms);
          if (typed) feed(typed);
          await Bun.sleep(20);
          feed("\r");
          sent = await readOr(t);
        },
        {
          onCtrlC: () => {
            n++;
          },
        },
      );
      return { sent, n };
    };
    expect(await at("\x03", 30, "")).toEqual({ sent: "abc", n: 1 }); // Ctrl+C works; the kept text is still the draft
    expect(await at("\x04", 30, "")).toEqual({ sent: "abc", n: 0 }); // Ctrl+D on a non-empty bar just ends the state
    expect(await at("\x1b", 120, "")).toEqual({ sent: "abc", n: 0 }); // Esc on its own, after its 50 ms wait
    expect(await at("\x1b[D", 30, "X")).toEqual({ sent: "abXc", n: 0 }); // the arrow moved the cursor before the X
  }, 25_000);

  test("[C] a cursor past the end of the draft never throws or hangs, and no key loses text", () => {
    // The contract only defines a cursor that is a grapheme boundary of the draft. A caller that hands in a stale one must still
    // get an answer in bounded time, and editing from it must not drop the draft.
    const nav = ["left", "right", "backspace", "delete", "home", "end"] as const;
    for (const text of ["", "abc", "e\u0301x", "👨‍👩‍👧ab", "क्x"]) {
      for (const cursor of [text.length + 1, text.length + 2, text.length * 2 + 1, text.length + 64]) {
        // the last is past the 32-unit window
        for (const kind of nav) {
          const s = edit({ ...initEditor(), text, cursor }, k(kind)).state;
          expect({ text, cursor, kind, same: s.text === text }).toEqual({ text, cursor, kind, same: true });
          expect({ kind, valid: Number.isInteger(s.cursor) && s.cursor >= 0 }).toEqual({ kind, valid: true });
        }
        expect(edit({ ...initEditor(), text, cursor }, k("home")).state.cursor).toBe(0);
        for (const kind of ["text", "paste"] as const) {
          // an insert at a stale cursor: slice clamps it, snap must not hunt for it
          const s = edit({ ...initEditor(), text, cursor }, k(kind, "Z")).state;
          expect({ text, cursor, kind, kept: s.text.startsWith(text) && s.text.endsWith("Z") }).toEqual({
            text,
            cursor,
            kind,
            kept: true,
          });
        }
        expect(() => renderBar({ ...initEditor(), text, cursor }, opts)).not.toThrow();
      }
    }
  });
});

describe("L4 real-world edges (PR 9 round 4: paste)", () => {
  test("[B] the strided walk back to a boundary matches segmenting the whole draft, at every boundary (fuzz)", () => {
    const atoms = ["a", "é", "e\u0301", "👨‍👩‍👧", "🇻🇳", "👍🏽", "क्", "ष", "\n", "中", "\u0600", "x"];
    let seed = 20240611;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const fuzz = Array.from({ length: 160 }, () => atoms[Math.floor(rnd() * atoms.length)]).join("");
    const texts = [
      "e\u0301".repeat(40) + "x",
      "🇻" + "🇻🇳".repeat(30), // an odd indicator first: a window that starts mid-run pairs them wrongly
      "👨‍👩‍👧".repeat(20) + "a",
      "क्" + "ष".repeat(30) + "a",
      "e\u0301\nx\n" + "中".repeat(10),
      "\u0600ab".repeat(12), // a Prepend: segmenting from before it differs from after it
      fuzz,
    ];
    const bad: string[] = [];
    for (const [n, text] of texts.entries()) {
      const bs = bounds(text);
      for (let j = 1; j < bs.length; j++) {
        const a = bs[j - 1]!,
          b = bs[j]!,
          cut = text.slice(0, a) + text.slice(b);
        const after = bounds(cut); // deleting can merge the neighbours: the cursor then snaps forward, as §7b says
        const snap = after.find((x) => x >= a)!;
        const left = edit({ ...initEditor(), text, cursor: b }, k("left")).state;
        if (left.text !== text || left.cursor !== a) bad.push(`${n}: left from ${b} -> ${left.cursor}, want ${a}`);
        const right = edit({ ...initEditor(), text, cursor: a }, k("right")).state;
        if (right.text !== text || right.cursor !== b) bad.push(`${n}: right from ${a} -> ${right.cursor}, want ${b}`);
        const back = edit({ ...initEditor(), text, cursor: b }, k("backspace")).state;
        if (back.text !== cut || back.cursor !== snap)
          bad.push(`${n}: backspace at ${b} -> ${back.cursor}, want ${snap}`);
        const del = edit({ ...initEditor(), text, cursor: a }, k("delete")).state;
        if (del.text !== cut || del.cursor !== snap) bad.push(`${n}: delete at ${a} -> ${del.cursor}, want ${snap}`);
      }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  test("[B] a 1 MB draft that is a single cluster: an arrow or a delete is under 50 ms", () => {
    const text = "क्".repeat(524288); // one 1 MB Indic conjunct: the walk back must stride, not step
    const end = { ...initEditor(), text, cursor: text.length };
    const start = { ...initEditor(), text, cursor: 0 };
    expect(fastest(() => edit(end, k("left")))).toBeLessThan(50);
    expect(fastest(() => edit(end, k("backspace")))).toBeLessThan(50);
    expect(fastest(() => edit(start, k("right")))).toBeLessThan(50);
    expect(fastest(() => edit(start, k("delete")))).toBeLessThan(50);
  });

  test("[R8] at the 1 MiB cap the end-marker tail belongs to the marker in both over-cap paths: not typed, not a drop", async () => {
    const cap = 1024 * 1024;
    const body = (n: number) => "a".repeat(n);
    // the keys path: the chunk already holds OPEN + a body over the cap, its last 4 bytes half the end marker
    await inProcessTerm(async (t, feed, _end, out) => {
      feed("\x1b[200~" + body(cap) + "\x1b[20");
      await Bun.sleep(50);
      feed("1~"); // the other half: the marker is whole, so no byte is dropped and no notice is printed
      await Bun.sleep(30);
      feed("\r");
      expect(await readOr(t, 1000)).toBe(body(cap));
      expect(visible(out())).not.toMatch(/paste over 1 MiB/);
    });
    // the paste path: the body grows past the cap with half the marker at the boundary; what arrived is kept whole
    await inProcessTerm(async (t, feed, _end, out) => {
      feed("\x1b[200~" + body(cap - 10));
      await Bun.sleep(30);
      feed(body(20) + "\x1b[20");
      await Bun.sleep(30);
      feed("1~");
      await Bun.sleep(30);
      feed("\r");
      expect(await readOr(t, 1000)).toBe(body(cap + 10));
      expect(visible(out())).not.toMatch(/paste over 1 MiB/);
    });
  }, 30_000);
});

describe("L4 real-world edges (CSI/SS3 fold)", () => {
  // The fold must not move a byte. `ref` is the pre-fold scanner, CSI and SS3 written out twice exactly as they were
  // (one reading text.charCodeAt at the final byte, the other codePointAt): the fuzz below feeds both the same random
  // ESC [ / ESC O sequences and compares events and rest. Generated bodies never start with "[" or "200~", so the Linux
  // console and bracketed-paste branches are not in play -- only the scanner that was folded.
  const P = (n: number) => n >= 0x20 && n <= 0x3f;
  const F = (n: number) => n >= 0x40 && n <= 0x7e;
  const CSI: Record<string, Key["kind"]> = { A: "up", B: "down", C: "right", D: "left", H: "home", F: "end" };
  const TILDE: Record<string, Key["kind"]> = { "1": "home", "3": "delete", "4": "end", "7": "home", "8": "end" };
  function ref(text: string, i: number): { key?: Key; len: number; rest?: true } {
    const c1 = text[i + 1];
    if (c1 === "[") {
      let j = i + 2;
      while (j < text.length && P(text.charCodeAt(j))) j++;
      if (j >= text.length) return { len: 0, rest: true };
      const f = text[j]!;
      if (!F(f.charCodeAt(0))) return { len: j - i };
      const params = text.slice(i + 2, j);
      const kind = f === "~" ? TILDE[params] : params === "" ? CSI[f] : undefined;
      return { key: kind ? ({ kind } as Key) : undefined, len: j - i + 1 };
    }
    if (c1 === "O") {
      let j = i + 2;
      while (j < text.length && P(text.charCodeAt(j))) j++;
      if (j >= text.length) return { len: 0, rest: true };
      const cp = text.codePointAt(j)!;
      if (!F(cp)) return { len: j - i };
      const params = text.slice(i + 2, j);
      const kind = params === "" ? CSI[String.fromCodePoint(cp)] : undefined;
      return { key: kind ? ({ kind } as Key) : undefined, len: j - i + 1 };
    }
    throw new Error(`ref: the fuzz only generates ESC [ and ESC O, got ${JSON.stringify(text.slice(i))}`);
  }
  // Reference parse for one generated sequence: the scanner's verdict, then the tail (which holds no ESC) through parseKeys.
  function refParse(s: string) {
    const e = ref(s, 0);
    if (e.rest) return { events: [] as Key[], rest: s };
    const rest = s.slice(e.len);
    const tail = rest ? parseKeys(rest) : { events: [] as Key[], rest: "" };
    return { events: [...(e.key ? [e.key] : []), ...tail.events], rest: tail.rest };
  }
  const merge = (evs: Key[]) =>
    evs.reduce<Key[]>((out, ev) => {
      const last = out[out.length - 1];
      if (ev.kind === "text" && last?.kind === "text")
        out[out.length - 1] = { kind: "text", text: last.text + ev.text };
      else out.push(ev);
      return out;
    }, []);
  const prng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  test("[N1] 5000 random ESC [ / ESC O sequences: the folded scanner gives the reference's events and rest", () => {
    const rnd = prng(0x8badf00d);
    const pool = [..."0123456789;:<=>?!~ABCDHFPQRZabcxyz\\]^_`{|}\"'é😀\t\x01\x7f"];
    const pick = () => pool[Math.floor(rnd() * pool.length)]!;
    for (let n = 0; n < 5000; n++) {
      const intro = rnd() < 0.5 ? "[" : "O";
      let body = "";
      for (let len = Math.floor(rnd() * 13); body.length < len; ) body += pick();
      const s = "\x1b" + intro + body;
      if (body.startsWith("[") || body.startsWith("200~")) continue; // the other two branches, out of scope here
      expect({ s, got: parseKeys(s) }).toEqual({ s, got: refParse(s) });
    }
  });

  test("[N2] every cut of those sequences: the chunked parse joins the whole one, same events and rest", () => {
    const rnd = prng(0x5eed1234);
    const pool = [..."0123456789;<=>?~ABCDHabc\\é😀\x01\x7f"];
    const pick = () => pool[Math.floor(rnd() * pool.length)]!;
    for (let n = 0; n < 2000; n++) {
      const intro = rnd() < 0.5 ? "[" : "O";
      let body = "";
      for (let len = Math.floor(rnd() * 10); body.length < len; ) body += pick();
      const s = "\x1b" + intro + body;
      if (body.startsWith("[") || body.startsWith("200~")) continue;
      const whole = parseKeys(s);
      for (let c = 0; c <= s.length; c++) {
        const left = parseKeys(s.slice(0, c));
        const right = parseKeys(left.rest + s.slice(c));
        expect({ s, c, got: { events: merge([...left.events, ...right.events]), rest: right.rest } }).toEqual({
          s,
          c,
          got: { events: merge(whole.events), rest: whole.rest },
        });
      }
    }
  });
});

// =====================================================================================================================
// PR 9 review round 4, the Enter timing (R2, R3, R7, the CRLF stamp after the draw) and D. Black-box from §7b and the
// coordinator's repros; t4 owns the fixes, so these are written without reading them.
// =====================================================================================================================
const cjk = (n: number) => "中".repeat(n);

describe("L1 contract basics (PR 9 round 4: Enter timing)", () => {
  test("[R2] a chunk right after the Enter's own draw is still inside the 15 ms window: it is one submission", async () => {
    await inProcessTerm(async (t, feed) => {
      const draft = "中文".repeat(100_000); // a ~70 ms draw: the window must start after it, not before
      feed(draft + "\r");
      feed("second line\r"); // arrives immediately, so the first CR is a line break
      const got = (await readOr(t, 1000))!;
      expect({ len: got.length, tail: got.slice(-12) }).toEqual({ len: 200_012, tail: "\nsecond line" });
      expect(await readOr(t, 150)).toBe("(nothing)");
    });
  }, 20_000);
});

describe("L2 format (PR 9 round 4: Enter timing)", () => {
  test("[CRLF] the LF half right after a big draw is the CR's other half, not a second Enter", async () => {
    await inProcessTerm(async (t, feed) => {
      feed(cjk(340_000)); // in the bar already: every draw below costs ~25-30 ms
      feed("x\r");
      feed("\n"); // CRLF cut across the CR's chunk: one line break, and the Enter still sends
      const got = (await readOr(t, 1000))!;
      expect({ len: got.length, tail: got.slice(-1) }).toEqual({ len: 340_001, tail: "x" }); // no LF at the end
      expect(await readOr(t, 150)).toBe("(nothing)");
    });
  }, 20_000);

  test("[CRLF] an Alt+Enter's LF half right after a big draw is not a send", async () => {
    await inProcessTerm(async (t, feed) => {
      feed(cjk(340_000));
      feed("\x1b\r"); // Alt+Enter: a line break in the box
      feed("\n"); // its LF half, after a ~25-30 ms draw: must be swallowed, not a Ctrl+J
      const next = t.read().then((s) => s?.text); // one reader for the whole test: an abandoned read() would take the line
      let early: string | undefined | null = null;
      void next.then((v) => {
        early = v;
      });
      await Bun.sleep(200);
      expect(early).toBeNull(); // nothing sent
      feed("Z\r");
      const got = (await Promise.race([next, Bun.sleep(1000).then(() => "(nothing)")]))!;
      expect({ len: got.length, tail: got.slice(-2) }).toEqual({ len: 340_002, tail: "\nZ" });
      expect(await readOr(t, 150)).toBe("(nothing)");
    });
  }, 20_000);
});

describe("L3 errors (PR 9 round 4: Enter timing)", () => {
  test("[R3] an escape that completes to no key falls back to the Enter's deadline, at every cut", async () => {
    for (const cuts of [
      ["x\r\x1b", "[Zabc"],
      ["x\r\x1b", "[Z", "abc"],
    ]) {
      await inProcessTerm(async (t, feed) => {
        feed(cuts[0]!);
        await Bun.sleep(30); // past the 15 ms window, inside the 50 ms the open escape is held
        for (const c of cuts.slice(1)) feed(c);
        expect({ cuts, first: await readOr(t) }).toEqual({ cuts, first: "x" }); // sent at its deadline
        feed("\r");
        expect({ cuts, second: await readOr(t) }).toEqual({ cuts, second: "abc" }); // the escape left no text
      });
    }
  }, 20_000);
});

describe("L4 real-world edges (PR 9 round 4: Enter timing)", () => {
  test("[R3] an escape that completes to a key is still input behind the Enter: a line break before that key", async () => {
    for (const cuts of [
      ["x\r\x1b", "[Dabc"],
      ["x\r\x1b", "[D", "abc"],
    ]) {
      await inProcessTerm(async (t, feed) => {
        feed(cuts[0]!);
        await Bun.sleep(30);
        for (const c of cuts.slice(1)) feed(c);
        const next = t.read().then((s) => s?.text); // one reader for the whole test: an abandoned read() would take the line
        let early: string | undefined | null = null;
        void next.then((v) => {
          early = v;
        });
        await Bun.sleep(150);
        expect({ cuts, early }).toEqual({ cuts, early: null }); // a line break, no send
        feed("\r");
        // the line break is applied first, then Left puts the cursor before it, so "abc" lands before the newline
        expect({ cuts, got: await Promise.race([next, Bun.sleep(300).then(() => "(nothing)")]) }).toEqual({
          cuts,
          got: "xabc\n",
        });
      });
    }
  }, 20_000);

  test("[R7] a busy loop past the window does not flip the decision, either way", async () => {
    // the chunk that decides is already handled: blocking the timer must not turn its line break into a send
    await inProcessTerm(async (t, feed) => {
      feed("one\r");
      feed("two\r"); // inside the window: a line break
      const t0 = performance.now();
      while (performance.now() - t0 < 60) {
        /* the 15 ms timer cannot run */
      }
      expect(await readOr(t, 1000)).toBe("one\ntwo");
      expect(await readOr(t, 150)).toBe("(nothing)");
    });
    // and 60 ms of real time between the chunks is past the window: two submissions, the first not lost to the loop
    await inProcessTerm(async (t, feed) => {
      feed("one\r");
      const t0 = performance.now();
      while (performance.now() - t0 < 60) {
        /* past the window, timer still blocked */
      }
      feed("two\r");
      expect(await readOr(t, 1000)).toBe("one");
      expect(await readOr(t, 1000)).toBe("two");
    });
  }, 20_000);

  test("[D] every cut of the resumed paste gives the same single draft, never a split send", async () => {
    const tail = "[200~bar\x1b[201~"; // the ESC of "foo\r\x1b" resumes here; the paste is input behind the Enter
    for (let c = 1; c <= tail.length; c++) {
      await inProcessTerm(async (t, feed) => {
        feed("foo\r\x1b");
        await Bun.sleep(30); // inside the 50 ms the open escape is held
        feed(tail.slice(0, c));
        if (c < tail.length) feed(tail.slice(c));
        const next = t.read().then((s) => s?.text); // one reader for the whole test: an abandoned read() would take the line
        let early: string | undefined | null = null;
        void next.then((v) => {
          early = v;
        });
        await Bun.sleep(150);
        expect({ c, early }).toEqual({ c, early: null }); // nothing sent: the Enter is a line break
        feed("\r");
        expect({ c, got: await Promise.race([next, Bun.sleep(300).then(() => "(nothing)")]) }).toEqual({
          c,
          got: "foo\nbar",
        });
        expect({ c, more: await readOr(t, 150) }).toEqual({ c, more: "(nothing)" });
      });
    }
  }, 30_000);

  test("picker live refresh keeps selection by ID, clears disappeared selection, and renders details/notice", async () => {
    let pushUpdate!: (patch: import("../src/term.ts").PickUpdate) => void;
    let unsubscribed = false;
    await inProcessTerm(async (t, feed) => {
      const p = t.pick({
        title: "Select model",
        items: [
          { value: "alpha", label: "Alpha (alpha)", detail: "Alpha (alpha) | context 128000 | output unknown" },
          { value: "beta", label: "Beta (beta)", detail: "Beta (beta) | context 64000 | output 4096" },
        ],
        selected: 1, // beta
        searchable: true,
        notice: "current model is no longer listed for this key",
        subscribe: (update) => {
          pushUpdate = update;
          return () => {
            unsubscribed = true;
          };
        },
      });
      await Bun.sleep(20);
      // Reorder items: beta moves to index 0, must remain selected by ID.
      pushUpdate({
        items: [
          { value: "beta", label: "Beta (beta)", detail: "Beta (beta) | context 64000 | output 4096" },
          { value: "gamma", label: "Gamma (gamma)", detail: "Gamma (gamma) | context 32000 | output 2048" },
        ],
      });
      await Bun.sleep(20);
      // Remove beta while highlighted: selection clears, Enter must NOT close the picker!
      pushUpdate({
        items: [{ value: "gamma", label: "Gamma (gamma)", detail: "Gamma (gamma) | context 32000 | output 2048" }],
      });
      await Bun.sleep(20);
      feed("\r");
      await Bun.sleep(20);
      let settled = false;
      void p.then(() => {
        settled = true;
      });
      await Bun.sleep(20);
      expect(settled).toBe(false);
      // Move down to reselect gamma, then Enter closes cleanly with gamma and runs unsubscribe.
      feed("\x1b[B\r");
      expect(await p).toBe("gamma");
      expect(unsubscribed).toBe(true);
    });
  }, 20_000);

  test("F03/R05: removed ID reappearing stays unselected; Ctrl+S honors canConfirm and refuses stale save", async () => {
    let pushUpdate!: (patch: import("../src/term.ts").PickUpdate) => void;
    let validIds = new Set(["demo-a", "demo-b"]);
    const savedCalls: string[] = [];
    await inProcessTerm(async (t, feed) => {
      const p = t.pick({
        title: "Select model",
        items: [
          { value: "demo-a", label: "demo-a" },
          { value: "demo-b", label: "demo-b" },
        ],
        selected: 0,
        searchable: true,
        canConfirm: (v) => validIds.has(v),
        onSave: async (v) => {
          savedCalls.push(v);
          return "saved as default";
        },
        subscribe: (update) => {
          pushUpdate = update;
        },
      });
      await Bun.sleep(20);
      // Type filter keeping demo-a visible
      feed("demo");
      await Bun.sleep(20);
      // Remove all items
      validIds = new Set();
      pushUpdate({ items: [] });
      await Bun.sleep(20);
      // Same ID reappears: MUST stay cleared (not auto-selected!)
      validIds = new Set(["demo-a"]);
      pushUpdate({ items: [{ value: "demo-a", label: "demo-a" }] });
      await Bun.sleep(20);
      // Both Ctrl+S and Enter must refuse until user explicitly moves to select again
      feed("\x13");
      await Bun.sleep(20);
      feed("\r");
      await Bun.sleep(20);
      expect(savedCalls).toEqual([]);
      let settled = false;
      void p.then(() => {
        settled = true;
      });
      await Bun.sleep(20);
      expect(settled).toBe(false);

      // Move down to explicitly select demo-a, Ctrl+S succeeds, Enter confirms
      feed("\x1b[B");
      await Bun.sleep(20);
      feed("\x13");
      await Bun.sleep(40);
      expect(savedCalls).toEqual(["demo-a"]);
      feed("\r");
      expect(await p).toBe("demo-a");
    });
  }, 20_000);

  test("R05/E04: slow Ctrl+S after picker replacement never mutates new picker; narrow terminal clips CJK/emoji details within rows - 2", async () => {
    let finishSlowSave!: (msg: string) => void;
    await inProcessTerm(async (t, feed) => {
      const p1 = t.pick({
        title: "Select model",
        items: [{ value: "old-m", label: "old-m" }],
        selected: 0,
        onSave: () =>
          new Promise<string>((res) => {
            finishSlowSave = res;
          }),
      });
      await Bun.sleep(20);
      feed("\x13"); // start slow Ctrl+S on p1
      await Bun.sleep(20);
      feed("\x1b"); // close p1 before save finishes
      expect(await p1).toBeUndefined();

      let p2Saved = "";
      const p2 = t.pick({
        title: "Select model",
        items: [{ value: "new-m", label: "new-m" }],
        selected: 0,
        saved: "initial-default",
        onSave: () => {
          p2Saved = "new-m";
          return "ok";
        },
      });
      await Bun.sleep(20);
      // Resolve p1's stale save while p2 is open
      finishSlowSave("saved old-m");
      await Bun.sleep(30);
      feed("\r");
      expect(await p2).toBe("new-m");
      expect(p2Saved).toBe("");
    });

    const bar = renderBar(initEditor(), {
      cols: 30,
      rows: 10,
      busy: false,
      frame: 0,
      model: "demo-a",
      cwd: "/p",
      picker: {
        title: "Select model",
        searchable: true,
        selected: 0,
        notice: "current model is no longer listed for this key",
        items: [
          {
            value: "very-long-model-id-1234567890",
            label: "Mô hình rất dài 日本語 🚀🚀🚀 (very-long-model-id-1234567890)",
            detail: "Mô hình rất dài 日本語 🚀 | context 128000 | output 8192 | thinking yes | effort low, high",
          },
        ],
      },
    });
    expect(bar.lines.length).toBeLessThanOrEqual(8);
    for (const line of bar.lines) {
      expect(Bun.stringWidth(Bun.stripANSI(line))).toBeLessThanOrEqual(30);
    }
  }, 20_000);
});
