// feat/ui-fx end-to-end suite in a real PTY: header, user card, activity row, streaming Markdown, tool groups, the
// interactive approval selector, NO_COLOR, NO_TUI and narrow/resized screens. Black-box from docs/plan-ui-fx.md.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(30_000);
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENTRY = `${process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`}/src/index.ts`;
const POSIX = process.platform !== "win32";

type Cell = { ch: string; bg: number };
// Minimal VT: margins (DECSTBM), scrolling, erase, cursor addressing and reflow on narrowing. Enough to show what the
// user sees around the pinned bar.
function vt(cols: number, rows: number, reflow = false) {
  const blank = (): Cell[] => Array.from({ length: cols }, () => ({ ch: " ", bg: -1 }));
  let g = Array.from({ length: rows }, blank);
  let r = 0, c = 0, top = 0, bot = rows - 1, saved = { r: 0, c: 0 }, wrap = false, esc = "", bg = -1;
  const clamp = () => { r = Math.max(0, Math.min(rows - 1, r)); c = Math.max(0, Math.min(cols - 1, c)); };
  const up = (t: number, b: number, n = 1) => { for (let i = 0; i < n; i++) { g.splice(t, 1); g.splice(b, 0, blank()); } };
  const down = (t: number, b: number, n = 1) => { for (let i = 0; i < n; i++) { g.splice(b, 1); g.splice(t, 0, blank()); } };
  const lf = () => { if (r === bot) up(top, bot); else if (r < rows - 1) r++; };
  let last: { r: number; c: number } | undefined;
  const put = (ch: string) => {
    const w = Bun.stringWidth(ch);
    if (w === 0) { if (last) g[last.r]![last.c]!.ch += ch; return; }
    if (wrap || c + w > cols) { c = 0; lf(); wrap = false; }
    g[r]![c] = { ch, bg };
    last = { r, c };
    if (w === 2 && c + 1 < cols) g[r]![c + 1] = { ch: "", bg };
    c += w;
    if (c >= cols) { c = cols - 1; wrap = true; }
  };
  const sgr = (ps: number[]) => {
    if (!ps.length) ps = [0];
    for (let i = 0; i < ps.length; i++) {
      const p = Number.isNaN(ps[i]!) ? 0 : ps[i]!;
      if (p === 0 || p === 49) bg = -1;
      else if (p >= 40 && p <= 47) bg = p - 40;
      else if (p === 48 && ps[i + 1] === 5) { bg = ps[i + 2]!; i += 2; }
    }
  };
  const csi = (body: string) => {
    const final = body.at(-1)!;
    const priv = body.startsWith("?");
    const ps = body.slice(priv ? 1 : 0, -1).split(/[;:]/).map((x) => (x === "" ? NaN : Number(x)));
    const p = (i: number, d: number) => (Number.isNaN(ps[i]!) || ps[i] === undefined ? d : ps[i]!);
    if (priv) return;
    if (final === "m") return sgr(body.length === 1 ? [] : ps);
    wrap = false;
    switch (final) {
      case "H": case "f": r = p(0, 1) - 1; c = p(1, 1) - 1; clamp(); break;
      case "A": r -= p(0, 1); clamp(); break;
      case "B": r += p(0, 1); clamp(); break;
      case "C": c += p(0, 1); clamp(); break;
      case "D": c -= p(0, 1); clamp(); break;
      case "G": c = p(0, 1) - 1; clamp(); break;
      case "d": r = p(0, 1) - 1; clamp(); break;
      case "K": { const m = p(0, 0); for (let i = 0; i < cols; i++) if ((m === 0 && i >= c) || (m === 1 && i <= c) || m === 2) g[r]![i] = { ch: " ", bg }; break; }
      case "J": { const m = p(0, 0);
        if (m === 2 || m === 3) g = Array.from({ length: rows }, blank);
        else for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) if ((m === 0 && (y > r || (y === r && x >= c))) || (m === 1 && (y < r || (y === r && x <= c)))) g[y]![x] = { ch: " ", bg };
        break; }
      case "r": top = p(0, 1) - 1; bot = p(1, rows) - 1; r = 0; c = 0; break;
      case "s": saved = { r, c }; break;
      case "u": ({ r, c } = saved); break;
      case "S": up(top, bot, p(0, 1)); break;
      case "T": down(top, bot, p(0, 1)); break;
      case "L": if (r >= top && r <= bot) down(r, bot, p(0, 1)); break;
      case "M": if (r >= top && r <= bot) up(r, bot, p(0, 1)); break;
      case "X": for (let i = 0; i < p(0, 1) && c + i < cols; i++) g[r]![c + i] = { ch: " ", bg }; break;
      default: break;
    }
  };
  const feed = (s: string) => {
    for (const ch of s) {
      if (esc) {
        esc += ch;
        if (esc === "\x1b[" || esc === "\x1b]" || esc === "\x1bP" || (esc.length === 2 && esc[1] === "(")) continue;
        if (esc.startsWith("\x1b[")) { if (/[\x40-\x7e]/.test(ch)) { csi(esc.slice(2)); esc = ""; } continue; }
        if (esc.startsWith("\x1b]") || esc.startsWith("\x1bP")) { if (ch === "\x07" || esc.endsWith("\x1b\\")) esc = ""; continue; }
        if (esc.startsWith("\x1b(")) { esc = ""; continue; }
        if (esc === "\x1b7") saved = { r, c };
        else if (esc === "\x1b8") ({ r, c } = saved);
        else if (esc === "\x1bD") lf();
        else if (esc === "\x1bM") { if (r === top) down(top, bot); else if (r > 0) r--; }
        esc = "";
        continue;
      }
      if (ch === "\x1b" || ch < " " || ch === "\x7f") last = undefined;
      if (ch === "\x1b") { esc = ch; continue; }
      if (ch === "\r") { c = 0; wrap = false; continue; }
      if (ch === "\n") { lf(); wrap = false; continue; }
      if (ch === "\b") { c = Math.max(0, c - 1); wrap = false; continue; }
      if (ch === "\t") { c = Math.min(cols - 1, (Math.floor(c / 8) + 1) * 8); continue; }
      if (ch < " " || ch === "\x7f") continue;
      put(ch);
    }
  };
  const resize = (nc: number, nr: number) => {
    let src: Cell[][] = g;
    if (reflow && nc < cols) {
      src = [];
      for (const row of g) {
        let n = row.length;
        while (n > 0 && row[n - 1]!.ch === " " && row[n - 1]!.bg === -1) n--;
        if (n === 0) { src.push([]); continue; }
        for (let i = 0; i < n; i += nc) src.push(row.slice(i, i + nc));
      }
      src = src.slice(-Math.max(nr, rows));
    }
    const ng = Array.from({ length: nr }, () => Array.from({ length: nc }, () => ({ ch: " ", bg: -1 })));
    const off = Math.max(0, src.length - nr);
    for (let y = 0; y < Math.min(nr, src.length); y++) for (let x = 0; x < Math.min(nc, src[y + off]!.length); x++) ng[y]![x] = src[y + off]![x]!;
    g = ng; cols = nc; rows = nr; top = 0; bot = nr - 1; clamp();
  };
  return { feed, resize, lines: () => g.map((row) => row.map((x) => x.ch).join("").trimEnd()), size: () => ({ cols, rows }) };
}

type Reply = { texts?: string[]; tool?: { name: string; args?: object; raw?: string }; rawTool?: string; gate?: Promise<unknown> };
function fakeRouter(replies: Reply[]) {
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // flex-context: mte asks for the router's model list in the background; this fake is a chat-only router.
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      await req.json();
      const rep = replies[n++] ?? { texts: ["no more scripted replies"] };
      const chunks: string[] = [];
      const d = (o: object) => chunks.push(`data: ${JSON.stringify(o)}\n\n`);
      for (const t of rep.texts ?? []) d({ choices: [{ index: 0, delta: { content: t } }] });
      if (rep.tool) d({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${n}`, type: "function", function: { name: rep.tool.name, arguments: rep.tool.raw ?? JSON.stringify(rep.tool.args) } }] } }] });
      d({ choices: [{ index: 0, delta: {}, finish_reason: rep.tool ? "tool_calls" : "stop" }] });
      chunks.push("data: [DONE]\n\n");
      return new Response(new ReadableStream({
        async start(ctl) { await rep.gate; for (const ch of chunks) ctl.enqueue(new TextEncoder().encode(ch)); ctl.close(); },
      }), { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { url: `http://localhost:${server.port}/v1`, stop: () => server.stop(true) };
}

const procs: { kill(): void }[] = [];
const routers: { stop(): void }[] = [];
let dir: string, cfgDir: string, isoHome: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "uifx-")));
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "uifx-cfg-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "uifx-home-")));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
});
afterEach(() => {
  for (const p of procs.splice(0)) try { p.kill(); } catch {}
  for (const r of routers.splice(0)) try { r.stop(); } catch {}
  for (const d of [dir, cfgDir, isoHome]) try { rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
});
const router = (replies: Reply[]) => { const r = fakeRouter(replies); routers.push(r); return r; };
const baseEnv = () => {
  const os: Record<string, string> = { TERM: "xterm-256color", HOME: isoHome, USERPROFILE: isoHome };
  for (const key of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[key]) os[key] = process.env[key]!;
  return os;
};
const writeCfg = (url: string, model = "fake-model") => {
  const f = join(cfgDir, ".env");
  writeFileSync(f, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=${model}\nTAVILY_API_KEY=tvly-test\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(f, 0o600);
  return f;
};
function tty(url: string, o: { cols?: number; rows?: number; env?: Record<string, string>; reflow?: boolean } = {}) {
  const cols = o.cols ?? 80, rows = o.rows ?? 24;
  const screen = vt(cols, rows, o.reflow);
  const dec = new TextDecoder();
  let raw = "";
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", writeCfg(url)], {
    cwd: dir,
    env: { ...baseEnv(), ...o.env },
    terminal: { cols, rows, data(_t: unknown, d: Uint8Array) { const s = dec.decode(d, { stream: true }); raw += s; screen.feed(s); } },
  } as any);
  procs.push(proc);
  const t = (proc as any).terminal as { write(s: string): void; resize(c: number, r: number): void };
  const text = () => screen.lines().join("\n");
  const waitFor = async (pred: () => boolean, what: string, ms = 10_000) => {
    for (const t0 = Date.now(); !pred(); await Bun.sleep(25)) if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; screen:\n${text()}`);
  };
  return {
    proc, raw: () => raw, lines: screen.lines, text,
    type: async (s: string) => { t.write(s); await Bun.sleep(40); },
    waitFor,
    waitScreen: (re: RegExp, ms?: number) => waitFor(() => re.test(text()), String(re), ms),
    resize: (c: number, r: number) => { t.resize(c, r); screen.resize(c, r); },
    exit: () => Promise.race([proc.exited, Bun.sleep(6_000).then(() => "hung" as const)]),
  };
}
const ready = (s: ReturnType<typeof tty>) => s.waitScreen(/mte · /);

describe("L1 header, user card and tool group", () => {
  test("header: fx-style mte with command hints, inline ┃ prompt and status below; user prompt echoes as a ┃ card", async () => {
    const r = router([]);
    const parent = join(dir, "..");
    const s = tty(r.url, { env: { HOME: parent, USERPROFILE: parent } });
    await ready(s);
    await s.waitScreen(/^fake-model · ~.+ \(.+\)$/m);
    const L = s.lines();
    expect(L[0]).toBe("mte · /model · /thinking · /exit");
    expect(L[1]).toBe("");
    expect(L[2]).toBe("┃");
    expect(L[3]).toBe("");
    expect(L[4]).toMatch(/^fake-model · ~.+ \(.+\)$/);
    await s.type("hello card\r");
    await s.waitScreen(/^┃ hello card$/m);
  });

  test("a completed tool prints once, above the reply, with no grey fill", async () => {
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const r = router([{ tool: { name: "read", args: { path: "a.txt" } } }, { texts: ["done\n"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("read it\r");
    await s.waitScreen(/done$/m);
    const L = s.lines();
    const h = L.indexOf("● Read a.txt");
    const d = L.indexOf("done");
    expect(h).toBeGreaterThan(0);
    expect(d).toBeGreaterThan(h);
    expect(L[h - 1]).toBe("");
    expect(s.raw()).not.toContain("48;5;236");
  });
});

describe("L1 streaming Markdown and activity", () => {
  test("headings, lists, inline code and fences stream cleanly; injected ESC stays visible text", async () => {
    const r = router([{ texts: ["# Title\n", "\n", "- **bold** item\n", "`code` and *it*\n", "```\n", "raw\x1b[2Jline\n", "```\n"] }]);
    const s = tty(r.url);
    await ready(s);
    const before = s.raw().length; // Windows ConPTY emits ESC[2J during PTY startup; ignore it
    await s.type("markdown\r");
    // Wait for the LAST streamed visible line: the screen may show earlier lines while later PTY chunks are still arriving.
    await s.waitScreen(/^raw\\x1b\[2Jline$/m);
    expect(s.text()).toContain("Title");
    expect(s.text()).toContain("code and it");
    expect(s.text()).toContain("raw\\x1b[2Jline");
    expect(s.raw().slice(before)).not.toContain("\x1b[2J");
    expect(s.text()).not.toContain("```"); // fence delimiters are not printed
  });

  test("while busy the ⏺ activity row appears above the ┃ input row and vanishes when idle", async () => {
    let open!: () => void;
    const gate = new Promise<void>((res) => { open = res; });
    const r = router([{ texts: ["slow\n"], gate }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/^⏺ Thinking$/m);
    const L = s.lines();
    const act = L.indexOf("⏺ Thinking");
    expect(act).toBeGreaterThan(0);
    expect(L[act + 1]).toBe("┃"); // activity row directly above the borderless ┃ input row
    expect(L.some((l) => /^─+$/.test(l))).toBe(false);
    open();
    await s.waitScreen(/^slow$/m);
    await s.waitFor(() => !s.lines().some((l) => /^⏺ /.test(l)), "activity gone");
  });
});

describe("L2 NO_COLOR and NO_TUI", () => {
  test.skipIf(!POSIX)("NO_COLOR=1: compact text, zero SGR styling bytes", async () => {
    const r = router([{ tool: { name: "read", args: { path: "a.txt" } } }, { texts: ["done\n"] }]);
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const s = tty(r.url, { env: { NO_COLOR: "1" } });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/done$/m);
    expect(s.text()).toContain("● Read a.txt");
    expect(s.text()).toContain("┃ go");
    expect(s.raw()).not.toMatch(/\x1b\[[0-9;]+m/); // no SGR at all; cursor/scroll controls are not SGR
    expect(s.raw()).not.toContain("48;5;236");
  });

  test("NO_TUI=1: line mode prints details, the text question and the compact group", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["ok\n"] }]);
    const s = tty(r.url, { env: { NO_TUI: "1" } });
    await s.waitScreen(/^›/m);
    await s.type("go\r");
    await s.waitScreen(/Allow shell: echo hi\?  \[y\]es \[n\]o \[a\]lways/);
    expect(s.text()).toContain("  $ echo hi");
    expect(s.text()).toContain("[a]lways = every shell call, for the rest of the session");
    await s.type("y\r");
    await s.waitScreen(/ok$/m);
    expect(s.text()).toContain("● Ran echo hi");
    expect(s.text()).toContain("  └ hi");
    expect(s.lines().some((l) => /^─{10,}$/.test(l))).toBe(false); // no pinned bar in line mode
  });
});

describe("L3 approval selector", () => {
  test("Enter confirms Yes; 1/y answer yes; 2/n and ↓+Enter deny; all fail closed", async () => {
    const r = router([
      { tool: { name: "shell", args: { command: "echo one" } } },
      { tool: { name: "shell", args: { command: "echo two" } } },
      { tool: { name: "shell", args: { command: "echo three" } } },
      { texts: ["all done\n"] },
    ]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/▸ 1\. Yes/);
    await s.type("\r"); // Yes
    await s.waitScreen(/▸ 1\. Yes/); // the second shell asks again
    await s.type("y"); // yes
    await s.waitScreen(/▸ 1\. Yes/); // the third asks again
    await s.type("\x1b[B"); // select No
    await s.waitFor(() => s.lines().some((l) => l === "▸ 2. No"), "selection moved to No");
    await s.type("\r");
    await s.waitScreen(/all done$/m);
    const L = s.lines();
    expect(L.some((l) => l.includes("● Ran echo one"))).toBe(true);
    expect(L.some((l) => l.includes("● Ran echo two"))).toBe(true);
    expect(L.some((l) => l.includes("● Ran echo three"))).toBe(false); // denied
    expect(s.text()).toContain("denied");
  });

  test("Esc denies, Ctrl+C aborts the turn; 3/a do nothing on a write", async () => {
    const r = router([{ tool: { name: "write", args: { path: "a.txt", content: "x" } } }, { texts: ["after\n"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("write\r");
    await s.waitScreen(/▸ 1\. Yes/);
    expect(s.text()).not.toContain("3. Always");
    await s.type("3"); // ignored: the tool cannot be remembered
    await Bun.sleep(150);
    expect(s.text()).toMatch(/▸ 1\. Yes/);
    await s.type("a"); // ignored too
    await Bun.sleep(150);
    expect(s.text()).toMatch(/▸ 1\. Yes/);
    await s.type("\x1b"); // Esc denies
    await s.waitScreen(/after$/m);
    expect(existsSync(join(dir, "a.txt"))).toBe(false);
    expect(s.proc.exitCode).toBeNull(); // mte stays up
    await s.type("/exit\r");
    expect(await s.exit()).toBe(0);
  });

  test("Ctrl+C while the selector is up resolves no and stops the turn, not the session", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo never" } } }, { texts: ["unused\n"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/▸ 1\. Yes/);
    await s.type("\x03");
    await s.waitFor(() => {
      const L = s.lines();
      const i = L.lastIndexOf("┃");
      return i > 0 && L[i + 1] === "" && Boolean(L[i + 2]?.startsWith("fake-model"));
    }, "idle bar after Ctrl+C");
    expect(s.proc.exitCode).toBeNull();
    await s.type("/exit\r");
    expect(await s.exit()).toBe(0);
  });

  test("a: Always approves every later call of that tool without asking again", async () => {
    const r = router([
      { tool: { name: "shell", args: { command: "echo one" } } },
      { tool: { name: "shell", args: { command: "echo two" } } },
      { texts: ["done\n"] },
    ]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/▸ 1\. Yes/);
    await s.type("a"); // every shell call this session
    await s.waitScreen(/done$/m);
    expect(s.text()).toContain("● 2 tools");
    expect(s.text()).toContain("├ Ran echo one");
    expect(s.text()).toContain("└ Ran echo two");
  });

  test.skipIf(!POSIX)("the selector survives narrow, tiny and resized screens", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["ok\n"] }]);
    const s = tty(r.url, { cols: 30, rows: 6, reflow: true });
    await ready(s);
    await s.type("go\r");
    await s.waitFor(() => s.lines().slice(-4).some((l) => l.includes("1. Yes")), "compact selector at 30x6");
    for (const [c, rr] of [[20, 5], [40, 10], [24, 8]] as const) {
      s.resize(c, rr);
      await Bun.sleep(400);
      expect(s.lines().some((l) => l.includes("1. Yes"))).toBe(true);
      expect(s.lines().length).toBe(rr);
    }
    await s.type("y");
    await s.waitScreen(/ok$/m);
  });
});

describe("L4 real-world edges", () => {
  test("text before a tool and after it flushes at the right boundaries", async () => {
    const r = router([{ texts: ["before\n"], tool: { name: "read", args: { path: "a.txt" } } }, { texts: ["after\n"] }]);
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/after$/m);
    const L = s.lines();
    const before = L.indexOf("before");
    const group = L.indexOf("● Read a.txt");
    const after = L.indexOf("after");
    expect(before).toBeGreaterThan(-1);
    expect(group).toBeGreaterThan(before);
    expect(after).toBeGreaterThan(group);
  });

  test("a message with only tool calls still prints the group before the turn ends", async () => {
    const r = router([{ tool: { name: "read", args: { path: "a.txt" } } }]);
    writeFileSync(join(dir, "a.txt"), "x\n");
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/● Read a\.txt/);
    await s.waitFor(() => {
      const L = s.lines();
      const i = L.lastIndexOf("┃");
      return i > 0 && !L.some((l) => /^⏺ /.test(l)) && L[i + 1] === "" && Boolean(L[i + 2]?.startsWith("fake-model"));
    }, "idle bar after the turn");
  });

  test.skipIf(!POSIX)("long shell output is a short head/tail preview", async () => {
    const r = router([
      { tool: { name: "shell", args: { command: "seq 4" } } },
      { texts: ["end\n"] },
    ]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/Allow shell: seq 4/);
    await s.type("a");
    await s.waitScreen(/end$/m);
    expect(s.text()).toContain("● Ran seq 4");
    expect(s.text()).toContain("└ 1 … 4");
  });

  test("a failed tool is ✗ with one error detail row", async () => {
    const r = router([{ tool: { name: "read", args: { path: "missing-file" } } }, { texts: ["end\n"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/end$/m);
    expect(s.text()).toContain("✗ Read missing-file");
    expect(s.text()).toMatch(/└ .*no such file|└ .*ENOENT|└ .*not found/i);
  });

  test("markdown is flushed before an approval, never left half a line under the details", async () => {
    const r = router([{ texts: ["Checking"], tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["done\n"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/Allow shell: echo hi/);
    const L = s.lines();
    const said = L.findIndex((l) => l === "Checking");
    const detail = L.findIndex((l) => l === "  $ echo hi");
    expect(said).toBeGreaterThan(-1);
    expect(detail).toBeGreaterThan(said);
    await s.type("n");
    await s.waitScreen(/done$/m);
  });

  test("Ctrl+T cycles thinking effort on the status row and /thinking opens an inline picker", async () => {
    const r = router([]);
    const s = tty(r.url);
    await ready(s);
    await s.waitScreen(/^fake-model · /m);
    // Ctrl+T cycles default -> none -> minimal -> low on the status row without printing scrollback text
    await s.type("\x14");
    await s.waitScreen(/^fake-model · none · /m);
    await s.type("\x14\x14");
    await s.waitScreen(/^fake-model · low · /m);
    expect(s.text()).not.toContain("thinking:");
    // /thinking (no arg) opens the inline picker; ↓ moves low -> medium, Enter confirms
    await s.type("/thinking\r");
    await s.waitScreen(/Thinking effort \(openai\)/);
    await s.waitScreen(/^▸ low$/m);
    await s.type("\x1b[B");
    await s.waitScreen(/^▸ medium$/m);
    await s.type("\r");
    await s.waitScreen(/^fake-model · medium · /m);
    expect(s.text()).not.toContain("Thinking effort");
    await s.type("/exit\r");
    expect(await s.exit()).toBe(0);
  });

  test("git detection works even when a parent GIT_DIR env var is polluted", async () => {
    const r = router([]);
    // Shorten tmpdir via HOME so macOS /private/var/folders/... never clips "(branch)" past 80 cols.
    const parent = join(dir, "..");
    const s = tty(r.url, { env: { HOME: parent, USERPROFILE: parent, GIT_DIR: "/nonexistent/git/dir" } });
    await ready(s);
    await s.waitScreen(/^fake-model · ~.+ \(.+\)$/m);
    expect(s.text()).not.toContain("not a git repo");
    await s.type("/exit\r");
    expect(await s.exit()).toBe(0);
  });
});
