// PR 10 coordinator suite (end to end in a real PTY), written black-box from docs/architecture.md §7c only. It graded the
// implementation from outside the repo while PR 10 was built and lands here with the PR's evidence.
// Implementers: don't edit or delete these on your own; raise disagreements with the coordinator.
// The VT emulator tracks the background colour per cell (BCE for ESC[K, as xterm.js/VTE do) and can reflow on narrowing,
// like VS Code's terminal, so a padded or stale bar row shows up as a visible defect.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
setDefaultTimeout(30_000);
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENTRY = `${process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`}/src/index.ts`;
// ConPTY re-renders the screen with its own sequences (no DECSTBM, its own SGR and erase), so the tests that read raw bytes,
// per-cell background or a reflowing resize run on POSIX only.
const POSIX = process.platform !== "win32";
const BS = POSIX ? "\x7f" : "\b";
const SPIN = "[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]";
const VN = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const GREY = 236;

type Cell = { ch: string; bg: number };
function vt(cols: number, rows: number, o: { reflow?: boolean } = {}) {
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
      else if (p >= 100 && p <= 107) bg = p - 92;
      else if (p === 48 && ps[i + 1] === 5) { bg = ps[i + 2]!; i += 2; }
      else if (p === 48 && ps[i + 1] === 2) { bg = 1000; i += 4; }
      else if ((p === 38) && ps[i + 1] === 5) i += 2;
      else if ((p === 38) && ps[i + 1] === 2) i += 4;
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
      case "P": { const n = p(0, 1); g[r]!.splice(c, n); while (g[r]!.length < cols) g[r]!.push({ ch: " ", bg: -1 }); break; }
      case "@": { const n = p(0, 1); g[r]!.splice(c, 0, ...Array.from({ length: n }, () => ({ ch: " ", bg: -1 }))); g[r]!.length = cols; break; }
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
  // Narrowing with reflow: every row longer than the new width becomes several rows (its visible content, trailing default
  // blanks dropped), and the screen keeps the bottom rows, as a reflowing terminal does around a cursor near the bottom.
  const resize = (nc: number, nr: number) => {
    let src: Cell[][] = g;
    if (o.reflow && nc < cols) {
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
  return {
    feed, resize,
    lines: () => g.map((row) => row.map((x) => x.ch).join("").trimEnd()),
    bgAt: (y: number, x: number) => g[y]![x]!.bg,
    size: () => ({ cols, rows }),
  };
}

type Reply = { texts?: string[]; tool?: { name: string; args?: object; raw?: string }; gate?: Promise<unknown>; error?: { status: number; body?: string } };
function fakeRouter(replies: Reply[]) {
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      await req.json();
      const rep = replies[n++] ?? { texts: ["no more scripted replies"] };
      if (rep.error) return new Response(rep.error.body ?? "boom", { status: rep.error.status }); // a router that fails the request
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
const gate = () => { let open!: () => void; const p = new Promise<void>((r) => (open = r)); return { p, open }; };

const procs: { kill(): void }[] = [];
const routers: { stop(): void }[] = [];
let dir: string, cfgDir: string;
const extraDirs: string[] = [];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pr10-")));
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "pr10-cfg-")));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
});
afterEach(() => {
  for (const p of procs.splice(0)) try { p.kill(); } catch {}
  for (const r of routers.splice(0)) try { r.stop(); } catch {}
  for (const d of [dir, cfgDir, ...extraDirs.splice(0)]) try { rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
});
const router = (replies: Reply[]) => { const r = fakeRouter(replies); routers.push(r); return r; };
const baseEnv = () => {
  const os: Record<string, string> = { TERM: "xterm-256color" };
  for (const key of ["PATH", "HOME", "TMPDIR"]) if (process.env[key]) os[key] = process.env[key]!;
  return os;
};
const writeCfg = (url: string) => {
  const f = join(cfgDir, ".env");
  writeFileSync(f, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\nTAVILY_API_KEY=tvly-test\n`, { mode: 0o600 });
  if (process.platform !== "win32") chmodSync(f, 0o600);
  return f;
};

function tty(url: string, o: { cols?: number; rows?: number; env?: Record<string, string>; reflow?: boolean; cwd?: string } = {}) {
  const cols = o.cols ?? 80, rows = o.rows ?? 20;
  const screen = vt(cols, rows, { reflow: o.reflow });
  const dec = new TextDecoder();
  let raw = "";
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", writeCfg(url)], {
    cwd: o.cwd ?? dir,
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
    raw: () => raw, lines: screen.lines, bgAt: screen.bgAt, text,
    type: async (s: string) => { t.write(s); await Bun.sleep(40); },
    waitScreen: (re: RegExp, ms?: number) => waitFor(() => re.test(text()), String(re), ms),
    waitFor,
    resize: (c: number, r: number) => { t.resize(c, r); screen.resize(c, r); },
  };
}
const ready = (s: ReturnType<typeof tty>) => s.waitScreen(/fake-model$/m);
const count = (hay: string, re: RegExp) => (hay.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) ?? []).length;
// the bar's rows at the bottom: index of the top rule (searching upward from the bottom)
// both rules are ─ (§7c): the top rule is the second rule row from the bottom
const RULE = /^─{3,}( \S running| \S)?$/;
const topRule = (L: string[]) => { let seen = 0; for (let i = L.length - 1; i >= 0; i--) if (RULE.test(L[i]!) && ++seen === 2) return i; return -1; };

describe("L1 contract basics", () => {
  test("header is exactly 'hello guys !'; idle bar: ─ rule, prompt, ─ rule, status with the model at the right", async () => {
    const r = router([]);
    const s = tty(r.url);
    await ready(s);
    await s.waitScreen(/hello guys !/); // the header is its own write after the bar's first draw: wait for it, not just the bar
    const L = s.lines();
    expect(L.find((l) => l.trim() !== "")).toBe("hello guys !");
    expect(s.text()).not.toMatch(/(harness|mte) ·|\/model · \/exit|localhost:/);
    const n = L.length;
    expect(L[n - 4]).toMatch(/^─+$/);
    expect(L[n - 4]!.length).toBe(80);
    expect(L[n - 3]).toBe("›");
    expect(L[n - 2]).toMatch(/^─+$/);
    expect(L[n - 1]).toMatch(/^\S.*\s+fake-model$/);
    expect(s.text()).not.toMatch(/rảnh|idle|running/);
  });

  test("model answers open with ◆", async () => {
    const r = router([{ texts: ["Hello ", "there"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("hi\r");
    await s.waitScreen(/^◆ Hello there/m);
  });

  test("busy: '<spinner> running' at the right end of the top rule; gone when idle again", async () => {
    const g = gate();
    const r = router([{ texts: ["done"], gate: g.p }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitFor(() => new RegExp(`^─+ ${SPIN} running$`).test(s.lines()[s.lines().length - 4]!), "running on the top rule");
    expect(s.lines().at(-1)).not.toContain("running");
    g.open();
    await s.waitScreen(/done$/m);
    await s.waitFor(() => /^─+$/.test(s.lines()[s.lines().length - 4]!), "bare top rule after the turn");
  });

  test.skipIf(!POSIX)("a tool run is one grey block: head + result, grey to the right edge, blank row around it", async () => {
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const r = router([{ tool: { name: "read", args: { path: "a.txt" } } }, { texts: ["done"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("read it\r");
    await s.waitScreen(/done$/m);
    const L = s.lines();
    const h = L.findIndex((l) => l === "  read a.txt");
    expect(h).toBeGreaterThan(0);
    expect(L[h + 1]).toMatch(/^  [└✗] /);
    for (const y of [h, h + 1]) { expect(s.bgAt(y, 0)).toBe(GREY); expect(s.bgAt(y, 79)).toBe(GREY); }
    expect(L[h - 1]).toBe("");
    expect(s.bgAt(h - 1, 0)).toBe(-1);
    // filled with ESC[K under the grey background, not with padding spaces
    expect(s.raw()).toMatch(/\x1b\[48;5;236m[^\n]*?\x1b\[K[^\n]*?read a\.txt/); // bg, erase, then text (§7c)
    expect(s.raw()).not.toMatch(/read a\.txt {20,}/);
    // a row exactly cols wide keeps its last character (erase before text, never after)
  });
});

describe("L2 format and framing", () => {
  test.skipIf(!POSIX)("three tools in a row are three separate blocks", async () => {
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    writeFileSync(join(dir, "b.txt"), "beta\n");
    const r = router([
      { tool: { name: "read", args: { path: "a.txt" } } },
      { tool: { name: "search", args: { pattern: "beta" } } },
      { tool: { name: "read", args: { path: "b.txt" } } },
      { texts: ["done"] },
    ]);
    const s = tty(r.url, { rows: 30 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/done$/m);
    const L = s.lines();
    const heads = ["  read a.txt", "  search beta", "  read b.txt"].map((h) => L.indexOf(h));
    for (const h of heads) { expect(h).toBeGreaterThan(0); expect(L[h - 1]).toBe(""); expect(s.bgAt(h - 1, 5)).toBe(-1); expect(s.bgAt(h, 5)).toBe(GREY); }
    expect(heads[0]! < heads[1]! && heads[1]! < heads[2]!).toBe(true);
  });

  test.skipIf(!POSIX)("NO_COLOR: same block text and indents, no background", async () => {
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const r = router([{ tool: { name: "read", args: { path: "a.txt" } } }, { texts: ["done"] }]);
    const s = tty(r.url, { env: { NO_COLOR: "1" } });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/done$/m);
    expect(s.lines()).toContain("  read a.txt");
    expect(s.raw()).not.toContain("48;5;236");
  });

  test.skipIf(!POSIX)("a long result line wraps inside the block: every wrapped row is grey and indented", async () => {
    writeFileSync(join(dir, "long.txt"), "w".repeat(150) + "\n");
    const r = router([{ tool: { name: "read", args: { path: "long.txt" } } }, { texts: ["done"] }]);
    const s = tty(r.url, { cols: 60, rows: 30 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/done$/m);
    const L = s.lines();
    const rows = L.map((l, i) => [l, i] as const).filter(([l]) => l.includes("www"));
    expect(rows.length).toBeGreaterThanOrEqual(3);
    for (const [l, i] of rows) { expect(l.startsWith("  ")).toBe(true); expect(s.bgAt(i, 59)).toBe(GREY); expect(Bun.stringWidth(l)).toBeLessThanOrEqual(60); }
  });

  test("a block row exactly cols wide keeps its last character", async () => {
    // "└ " + 76 letters ending in Z = 78 = cols - 2: with the 2-column indent the row is exactly 80 wide
    writeFileSync(join(dir, "full.txt"), "q".repeat(75) + "Z\n");
    const r = router([{ tool: { name: "read", args: { path: "full.txt" } } }, { texts: ["done"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/done$/m);
    const row = s.lines().find((l) => l.includes("qqqq"));
    expect(row).toBe("  └ " + "q".repeat(75) + "Z");
  });

  test.skipIf(!POSIX)("the status row abbreviates HOME to ~", async () => {
    const r = router([]);
    const s = tty(r.url, { env: { HOME: join(dir, "..") } });
    await ready(s);
    expect(s.lines().at(-1)!.startsWith("~/")).toBe(true);
  });
});

describe("L3 errors and recovery", () => {
  test("approval: details once in a block above, compact question in the bar, unclear answer re-asks, yes runs", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["ok"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("run it\r");
    const Q = /^Allow shell: echo hi\?  \[y\]es \[n\]o \[a\]lways/;
    await s.waitFor(() => Q.test(s.lines()[s.lines().length - 3]!), "question on the input row");
    let L = s.lines();
    const t = topRule(L);
    expect(t).toBe(L.length - 4);
    const head = L.indexOf("  $ echo hi");
    expect(head).toBeGreaterThan(0);
    expect(head).toBeLessThan(t);
    expect(s.text()).toContain("[a]lways = every shell call, for the rest of the session");
    expect(L.filter((l) => l.includes("echo hi") && !l.startsWith("Allow")).length).toBe(1); // the command is shown once, in the head
    expect(s.text()).not.toMatch(/┌|cho phép|muốn chạy/);
    await s.type("x\r");
    await Bun.sleep(200);
    expect(s.lines()[s.lines().length - 3]).toMatch(Q);
    await s.type("y\r");
    await s.waitScreen(/ok$/m);
    L = s.lines();
    expect(L.filter((l) => l === "  $ echo hi").length).toBe(1);
    const h2 = L.indexOf("  $ echo hi");
    expect(L.slice(h2 + 1).some((l) => /^  └ hi/.test(l))).toBe(true);
    expect(VN.test(s.text())).toBe(false);
  });

  test("deny: the denial result joins the same block, head still shown once", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "rm -rf build" } } }, { texts: ["fine"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("clean\r");
    await s.waitScreen(/Allow shell: rm -rf build\?/);
    await s.type("n\r");
    await s.waitScreen(/fine$/m);
    const L = s.lines();
    const h = L.indexOf("  $ rm -rf build");
    expect(L.filter((l) => l === "  $ rm -rf build").length).toBe(1);
    expect(L.slice(h + 1, h + 6).some((l) => /^  ✗ .*denied/.test(l))).toBe(true);
  });

  test.skipIf(!POSIX)("a write path with control bytes is shown escaped, never run as a terminal sequence", async () => {
    const r = router([{ tool: { name: "write", args: { path: "a\x1b[2Jb.txt", content: "x" } } }, { texts: ["done"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitFor(() => s.text().includes("Allow write: "), "the approval question");
    expect(s.text()).toContain("\\x1b[2Jb.txt"); // visible text, not a control sequence
    expect(s.raw()).not.toContain("\x1b[2J"); // ED 2 never reached the terminal
    expect(s.text()).toContain("hello guys !"); // an executed ED 2 would have wiped the header
    await s.type("n\r");
  });

  test("write never offers [a]lways", async () => {
    const r = router([{ tool: { name: "write", args: { path: "n.txt", content: "a\nb\n" } } }, { texts: ["k"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("write\r");
    await s.waitScreen(/Allow write: n\.txt\?  \[y\]es \[n\]o/);
    expect(s.text()).not.toContain("[a]lways");
    expect(s.text()).toContain("  write n.txt");
    await s.type("n\r");
    await s.waitScreen(/k$/m);
  });

  test("broken JSON arguments: head then ✗ result, no question", async () => {
    const r = router([{ tool: { name: "shell", raw: "{bad json" } }, { texts: ["k"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/k$/m);
    const L = s.lines();
    const x = L.findIndex((l) => /^  ✗ .*not valid JSON/.test(l));
    expect(x).toBeGreaterThan(0);
    expect(L[x - 1]!.startsWith("  $")).toBe(true);
    expect(s.text()).not.toContain("Allow shell");
  });

  test("a narrow, short pane keeps the question on screen, also across a resize", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["ok"] }]);
    const s = tty(r.url, { cols: 30, rows: 6 });
    await ready(s);
    await s.type("go\r");
    await s.waitFor(() => s.lines().slice(-4).some((l) => l.startsWith("Allow")), "question in a 30x6 bar");
    s.resize(20, 5);
    await Bun.sleep(400);
    expect(s.lines().slice(-2).some((l) => l.startsWith("Allow"))).toBe(true);
    await s.type("y\r");
    await s.waitScreen(/ok$/m);
  });

  test("line mode: block text, question on its own line, English", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["ok"] }]);
    const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", writeCfg(r.url)], { cwd: dir, env: baseEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    procs.push(proc);
    let out = "";
    const dec = new TextDecoder();
    (async () => { for await (const c of proc.stdout) out += dec.decode(c, { stream: true }); })();
    const wait = async (s: string) => { for (const t0 = Date.now(); !out.includes(s); await Bun.sleep(25)) if (Date.now() - t0 > 10_000) throw new Error(`no ${s} in:\n${out}`); };
    proc.stdin.write("go\n");
    await wait("Allow shell: echo hi?  [y]es [n]o [a]lways ");
    proc.stdin.write("y\n");
    await wait("ok\n");
    proc.stdin.end();
    await proc.exited;
    expect(out.startsWith("hello guys !\n")).toBe(true);
    expect(out).toContain("\n  $ echo hi\n");
    expect(out).toMatch(/\n  └ hi/);
    expect(out).not.toContain("\x1b[48;5;236m");
    expect(out).not.toMatch(/┌|cho phép/);
    expect(VN.test(out)).toBe(false);
  });

  test.skipIf(!POSIX)("line mode: an SGR-wrapped error after a tool block keeps exactly one blank row", async () => {
    writeFileSync(join(dir, "f.txt"), "alpha\n");
    const r = router([{ tool: { name: "read", args: { path: "f.txt" } } }, { error: { status: 500, body: "boom" } }]);
    const s = tty(r.url, { rows: 24, env: { NO_TUI: "1" } });
    await s.waitScreen(/^›/m);
    await s.type("go\r");
    await s.waitFor(() => s.text().includes("Error: HTTP 500"), "the error line");
    const L = s.lines();
    const res = L.findIndex((l) => l === "  └ alpha");
    const err = L.findIndex((l) => l.includes("Error: HTTP 500"));
    expect(res).toBeGreaterThan(-1);
    expect(err).toBe(res + 2); // one blank row between the block and the error, never two (§7c)
  });

  test.skipIf(!POSIX)("stdin a terminal with stdout piped: the printed paragraph keeps its blank row", async () => {
    const outFile = join(dir, "out.txt");
    const r = router([{ texts: ["Answer one."] }]);
    // stdout is a file while stdin stays the PTY: the terminal echoes the typed line to the PTY, not into the printed stream.
    const cmd = `exec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(ENTRY)} --config ${JSON.stringify(writeCfg(r.url))} > ${JSON.stringify(outFile)}`;
    const proc = Bun.spawn(["bash", "-c", cmd], { cwd: dir, env: baseEnv(), terminal: { cols: 80, rows: 24, data() {} } } as any);
    procs.push(proc);
    const t = (proc as any).terminal as { write(s: string): void };
    const seen = () => (existsSync(outFile) ? readFileSync(outFile, "utf8") : "");
    const wait = async (pred: () => boolean, what: string) => { for (const t0 = Date.now(); !pred(); await Bun.sleep(25)) if (Date.now() - t0 > 10_000) throw new Error(`timed out waiting for ${what}; file:\n${seen()}`); };
    await wait(() => seen().includes("›"), "the prompt");
    t.write("go\r");
    await wait(() => seen().includes("Answer one."), "the answer");
    expect(seen()).toContain("› \n\n◆ Answer one."); // the prompt line, one blank row, then the paragraph (§7c)
  });
});

describe("L4 real-world edges", () => {
  const sizes: [number, number][] = [[40, 24], [120, 10], [30, 6], [80, 24]];
  const oneBar = (s: ReturnType<typeof tty>, input: RegExp) => {
    const L = s.lines();
    expect(L.filter((l) => RULE.test(l)).length).toBe(2); // exactly one bar: its two rules, no orphan rule rows
    expect(L.at(-2)).toMatch(/^─+$/);
    expect(L.at(-3)).toMatch(input);
    expect(L.at(-4)).toMatch(/^─+/);
  };

  test.skipIf(!POSIX)("reflowing resize sequence while idle: one bar at the bottom, draft intact", async () => {
    const r = router([]);
    const s = tty(r.url, { cols: 80, rows: 24, reflow: true });
    await ready(s);
    await s.type("draft text");
    for (const [c, rr] of sizes) { s.resize(c, rr); await Bun.sleep(400); oneBar(s, /^› draft text$/); }
  });

  test.skipIf(!POSIX)("reflowing resize sequence while busy and while asking", async () => {
    const g = gate();
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } }, gate: g.p }, { texts: ["ok"] }]);
    const s = tty(r.url, { cols: 80, rows: 24, reflow: true });
    await ready(s);
    await s.type("go\r");
    await s.type("steer draft");
    for (const [c, rr] of sizes) { s.resize(c, rr); await Bun.sleep(400); oneBar(s, /^› steer draft$/); expect(s.lines().at(-4)).toMatch(/running$/); }
    await s.type(BS.repeat(11));
    g.open();
    await s.waitFor(() => /^Allow shell/.test(s.lines().at(-3)!), "question");
    for (const [c, rr] of sizes) { s.resize(c, rr); await Bun.sleep(400); oneBar(s, /^Allow/); }
    await s.type("y\r");
    await s.waitScreen(/ok$/m);
  });

  test.skipIf(!POSIX)("a burst of resize events redraws the bar once", async () => {
    const r = router([]);
    const s = tty(r.url, { cols: 80, rows: 24 });
    await ready(s);
    await Bun.sleep(200);
    const from = s.raw().length;
    for (let i = 0; i < 15; i++) { s.resize(i % 2 ? 70 : 78, 24); await Bun.sleep(5); }
    s.resize(75, 24);
    await Bun.sleep(500);
    expect(count(s.raw().slice(from), /─{60,}/g)).toBe(2); // one draw = its two rules
    oneBar(s, /^›$/);
  });

  test("not a git repo: the English warning", async () => {
    const r = router([]);
    const bare = realpathSync(mkdtempSync(join(tmpdir(), "pr10-nogit-")));
    extraDirs.push(bare); // removed in afterEach, AFTER mte is killed (Windows keeps a running process's cwd busy)
    const s = tty(r.url, { cwd: bare });
    await ready(s);
    await s.waitFor(() => s.text().replace(/\n/g, "").includes("⚠ This folder is not a git repo (git is used for undo). Run `git init` to enable it."), "the git warning");
  });

  test("--config to a missing file: English error", async () => {
    const p = Bun.spawnSync([process.execPath, "--no-env-file", ENTRY, "--config", join(cfgDir, "nope.env")], { cwd: dir, env: baseEnv(), stdin: "ignore" });
    expect(p.exitCode).toBe(1);
    expect(p.stdout.toString() + p.stderr.toString()).toContain("config file not found; use --setup to create it");
  });

  test("setup wizard speaks English", async () => {
    const f = join(cfgDir, "new.env");
    const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--setup", "--config", f], { cwd: dir, env: baseEnv(), stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    procs.push(proc);
    let out = "";
    const dec = new TextDecoder();
    (async () => { for await (const c of proc.stdout) out += dec.decode(c, { stream: true }); })();
    const wait = async (s: string) => { for (const t0 = Date.now(); !out.includes(s); await Bun.sleep(25)) if (Date.now() - t0 > 10_000) throw new Error(`no ${s} in:\n${out}`); };
    await wait(`Config will be written to ${f}`);
    await wait("OPENAI_BASE_URL (e.g. http://localhost:20128/v1): ");
    proc.stdin.write("not a url\n");
    await wait("invalid value, try again");
    proc.stdin.write("http://localhost:9/v1\n");
    await wait("OPENAI_API_KEY (leave empty for a local router): ");
    proc.stdin.write("\n");
    await wait("MODEL (model name on the router): ");
    proc.stdin.write("fake-model\n");
    await wait("TAVILY_API_KEY (Tavily Search key");
    proc.stdin.write("\n");
    proc.stdin.end();
    await proc.exited;
    expect(VN.test(out)).toBe(false);
  });

  test.skipIf(!POSIX)("the spinner never repaints the input rows", async () => {
    const g = gate();
    const r = router([{ texts: ["x"], gate: g.p }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(new RegExp(`${SPIN} running`));
    await s.type("abc");
    await Bun.sleep(150);
    const from = s.raw().length;
    await Bun.sleep(600); // ~6 spinner frames
    const ticks = s.raw().slice(from);
    expect(ticks).toMatch(/running/);
    expect(ticks).not.toContain("abc");
    expect(ticks).not.toContain("fake-model"); // the status row is not redrawn either
    g.open();
  });

  test.skipIf(!POSIX)("a model tail held at a bare CR is written before the approval block, not after it", async () => {
    const r = router([{ texts: ["Checking\r"], tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["done"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitFor(() => s.text().includes("Allow shell: echo hi?"), "the approval question");
    const L = s.lines();
    const said = L.findIndex((l) => l.includes("Checking"));
    expect(L[said]).toBe("◆ Checking␍"); // the held CR stays on the model's own line
    expect(L.indexOf("  $ echo hi")).toBeGreaterThan(said); // and is written before the block, not between block rows
    await s.type("y\r");
    await s.waitScreen(/done$/m);
    const L2 = s.lines();
    const h2 = L2.indexOf("  $ echo hi");
    expect(L2[h2 + 1]).toMatch(/^  \[a\]lways = every shell call/);
    expect(L2[h2 + 2]).toBe("  └ hi"); // the result stays in the head's block: no blank row between them
  });

  test.skipIf(!POSIX)("line mode on a terminal: the echo leaves exactly one blank row before a block", async () => {
    writeFileSync(join(dir, "f.txt"), "hello\n");
    const r = router([{ tool: { name: "read", args: { path: "f.txt" } } }, { texts: ["ok"] }]);
    const s = tty(r.url, { rows: 24, env: { NO_TUI: "1" } });
    await s.waitScreen(/^›/m); // the prompt (the vt trims the trailing space)
    await s.type("go\r");
    await s.waitScreen(/  └ hello/m);
    const L = s.lines();
    const block = L.findIndex((l) => l === "  read f.txt");
    expect(block).toBeGreaterThan(1);
    expect(L[block - 1]).toBe(""); // one blank row before the block (§7c)
    expect(L[block - 2]).toBe("› go"); // the terminal's own echo of the line, with no second blank row
  });
});
