// PR 10 coordinator suite (end to end in a real PTY), written black-box from docs/architecture.md §7c only. It graded the
// implementation from outside the repo while PR 10 was built and lands here with the PR's evidence.
// Implementers: don't edit or delete these on your own; raise disagreements with the coordinator.
// The VT emulator tracks the background colour per cell (BCE for ESC[K, as xterm.js/VTE do) and can reflow on narrowing,
// like VS Code's terminal, so a padded or stale bar row shows up as a visible defect.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(30_000);

import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testOn } from "./platform.ts";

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
  let r = 0,
    c = 0,
    top = 0,
    bot = rows - 1,
    saved = { r: 0, c: 0 },
    wrap = false,
    esc = "",
    bg = -1;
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
  let last: { r: number; c: number } | undefined;
  const put = (ch: string) => {
    const w = Bun.stringWidth(ch);
    if (w === 0) {
      if (last) g[last.r]![last.c]!.ch += ch;
      return;
    }
    if (wrap || c + w > cols) {
      c = 0;
      lf();
      wrap = false;
    }
    g[r]![c] = { ch, bg };
    last = { r, c };
    if (w === 2 && c + 1 < cols) g[r]![c + 1] = { ch: "", bg };
    c += w;
    if (c >= cols) {
      c = cols - 1;
      wrap = true;
    }
  };
  const sgr = (ps: number[]) => {
    if (!ps.length) ps = [0];
    for (let i = 0; i < ps.length; i++) {
      const p = Number.isNaN(ps[i]!) ? 0 : ps[i]!;
      if (p === 0 || p === 49) bg = -1;
      else if (p >= 40 && p <= 47) bg = p - 40;
      else if (p >= 100 && p <= 107) bg = p - 92;
      else if (p === 48 && ps[i + 1] === 5) {
        bg = ps[i + 2]!;
        i += 2;
      } else if (p === 48 && ps[i + 1] === 2) {
        bg = 1000;
        i += 4;
      } else if (p === 38 && ps[i + 1] === 5) i += 2;
      else if (p === 38 && ps[i + 1] === 2) i += 4;
    }
  };
  const csi = (body: string) => {
    const final = body.at(-1)!;
    const priv = body.startsWith("?");
    const ps = body
      .slice(priv ? 1 : 0, -1)
      .split(/[;:]/)
      .map((x) => (x === "" ? NaN : Number(x)));
    const p = (i: number, d: number) => (Number.isNaN(ps[i]!) || ps[i] === undefined ? d : ps[i]!);
    if (priv) return;
    if (final === "m") return sgr(body.length === 1 ? [] : ps);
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
        for (let i = 0; i < cols; i++)
          if ((m === 0 && i >= c) || (m === 1 && i <= c) || m === 2) g[r]![i] = { ch: " ", bg };
        break;
      }
      case "J": {
        const m = p(0, 0);
        if (m === 2 || m === 3) g = Array.from({ length: rows }, blank);
        else
          for (let y = 0; y < rows; y++)
            for (let x = 0; x < cols; x++)
              if ((m === 0 && (y > r || (y === r && x >= c))) || (m === 1 && (y < r || (y === r && x <= c))))
                g[y]![x] = { ch: " ", bg };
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
        for (let i = 0; i < p(0, 1) && c + i < cols; i++) g[r]![c + i] = { ch: " ", bg };
        break;
      case "P": {
        const n = p(0, 1);
        g[r]!.splice(c, n);
        while (g[r]!.length < cols) g[r]!.push({ ch: " ", bg: -1 });
        break;
      }
      case "@": {
        const n = p(0, 1);
        g[r]!.splice(c, 0, ...Array.from({ length: n }, () => ({ ch: " ", bg: -1 })));
        g[r]!.length = cols;
        break;
      }
      default:
        break;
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
      if (ch === "\x1b" || ch < " " || ch === "\x7f") last = undefined;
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
  // Narrowing with reflow: every row longer than the new width becomes several rows (its visible content, trailing default
  // blanks dropped), and the screen keeps the bottom rows, as a reflowing terminal does around a cursor near the bottom.
  const resize = (nc: number, nr: number) => {
    let src: Cell[][] = g;
    if (o.reflow && nc < cols) {
      src = [];
      for (const row of g) {
        let n = row.length;
        while (n > 0 && row[n - 1]!.ch === " " && row[n - 1]!.bg === -1) n--;
        if (n === 0) {
          src.push([]);
          continue;
        }
        for (let i = 0; i < n; i += nc) src.push(row.slice(i, i + nc));
      }
      src = src.slice(-Math.max(nr, rows));
    }
    const ng = Array.from({ length: nr }, () => Array.from({ length: nc }, () => ({ ch: " ", bg: -1 })));
    const off = Math.max(0, src.length - nr);
    for (let y = 0; y < Math.min(nr, src.length); y++)
      for (let x = 0; x < Math.min(nc, src[y + off]!.length); x++) ng[y]![x] = src[y + off]![x]!;
    g = ng;
    cols = nc;
    rows = nr;
    top = 0;
    bot = nr - 1;
    clamp();
  };
  return {
    feed,
    resize,
    lines: () =>
      g.map((row) =>
        row
          .map((x) => x.ch)
          .join("")
          .trimEnd(),
      ),
    bgAt: (y: number, x: number) => g[y]![x]!.bg,
    size: () => ({ cols, rows }),
  };
}

type Reply = {
  texts?: string[];
  tool?: { name: string; args?: object; raw?: string };
  gate?: Promise<unknown>;
  error?: { status: number; body?: string };
};
function fakeRouter(replies: Reply[]) {
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // flex-context: xlr asks for the router's model list in the background; this fake is a chat-only router.
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      await req.json();
      const rep = replies[n++] ?? { texts: ["no more scripted replies"] };
      if (rep.error) return new Response(rep.error.body ?? "boom", { status: rep.error.status }); // a router that fails the request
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
                    id: `call_${n}`,
                    type: "function",
                    function: { name: rep.tool.name, arguments: rep.tool.raw ?? JSON.stringify(rep.tool.args) },
                  },
                ],
              },
            },
          ],
        });
      d({ choices: [{ index: 0, delta: {}, finish_reason: rep.tool ? "tool_calls" : "stop" }] });
      chunks.push("data: [DONE]\n\n");
      return new Response(
        new ReadableStream({
          async start(ctl) {
            await rep.gate;
            for (const ch of chunks) ctl.enqueue(new TextEncoder().encode(ch));
            ctl.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { url: `http://localhost:${server.port}/v1`, stop: () => server.stop(true) };
}
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

const procs: { kill(): void }[] = [];
const routers: { stop(): void }[] = [];
let dir: string, cfgDir: string, isoHome: string;
const extraDirs: string[] = [];
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "pr10-")));
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "pr10-cfg-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "pr10-home-")));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
});
afterEach(() => {
  for (const p of procs.splice(0))
    try {
      p.kill();
    } catch {}
  for (const r of routers.splice(0))
    try {
      r.stop();
    } catch {}
  for (const d of [dir, cfgDir, isoHome, ...extraDirs.splice(0)])
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {}
});
const router = (replies: Reply[]) => {
  const r = fakeRouter(replies);
  routers.push(r);
  return r;
};
const baseEnv = () => {
  const os: Record<string, string> = { TERM: "xterm-256color", HOME: isoHome, USERPROFILE: isoHome };
  for (const key of ["PATH", "TMPDIR"]) if (process.env[key]) os[key] = process.env[key]!;
  return os;
};
const writeCfg = (url: string) => {
  const f = join(cfgDir, ".env");
  writeFileSync(f, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\nTAVILY_API_KEY=tvly-test\n`, {
    mode: 0o600,
  });
  if (process.platform !== "win32") chmodSync(f, 0o600);
  return f;
};

function tty(
  url: string,
  o: { cols?: number; rows?: number; env?: Record<string, string>; reflow?: boolean; cwd?: string } = {},
) {
  const cols = o.cols ?? 80,
    rows = o.rows ?? 20;
  const screen = vt(cols, rows, { reflow: o.reflow });
  const dec = new TextDecoder();
  let raw = "";
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", writeCfg(url)], {
    cwd: o.cwd ?? dir,
    env: { ...baseEnv(), ...o.env },
    terminal: {
      cols,
      rows,
      data(_t: unknown, d: Uint8Array) {
        const s = dec.decode(d, { stream: true });
        raw += s;
        screen.feed(s);
      },
    },
  } as any);
  procs.push(proc);
  const t = (proc as any).terminal as { write(s: string): void; resize(c: number, r: number): void };
  const text = () => screen.lines().join("\n");
  const waitFor = async (pred: () => boolean, what: string, ms = 10_000) => {
    for (const t0 = Date.now(); !pred(); await Bun.sleep(25))
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; screen:\n${text()}`);
  };
  return {
    raw: () => raw,
    lines: screen.lines,
    bgAt: screen.bgAt,
    text,
    type: async (s: string) => {
      t.write(s);
      await Bun.sleep(40);
    },
    waitScreen: (re: RegExp, ms?: number) => waitFor(() => re.test(text()), String(re), ms),
    waitFor,
    resize: (c: number, r: number) => {
      t.resize(c, r);
      screen.resize(c, r);
    },
  };
}
const ready = (s: ReturnType<typeof tty>) => s.waitScreen(/^xlr · /m);
const count = (hay: string, re: RegExp) =>
  (hay.match(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")) ?? []).length;

describe("L1 contract basics", () => {
  test("header shows 'xlr · fake-model · <cwd>'; inline borderless bar: > prompt, blank gap, status", async () => {
    const r = router([]);
    const s = tty(r.url);
    await ready(s);
    await s.waitScreen(/^fake-model · /m);
    const L = s.lines();
    expect(L[0]).toMatch(/^xlr · fake-model · /);
    expect(s.text()).not.toMatch(/hello guys|localhost:/);
    expect(L[1]).toBe("");
    expect(L[2]).toBe(">");
    expect(L[3]).toBe("");
    expect(L[4]).toMatch(/^fake-model · /);
    expect(Bun.stringWidth(L[4]!)).toBeLessThanOrEqual(80);
    expect(L.some((l) => /^─+$/.test(l))).toBe(false);
    expect(s.text()).not.toMatch(/rảnh|idle|running/);
  });

  test("model answers stream as Markdown, with no ◆ prefix", async () => {
    const r = router([{ texts: ["Hello ", "there"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("hi\r");
    await s.waitScreen(/^Hello there$/m);
    expect(s.text()).not.toContain("◆");
  });

  test("busy: a transient spinner activity row above the > input row; gone when idle again", async () => {
    const g = gate();
    const r = router([{ texts: ["done"], gate: g.p }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/m);
    const L = s.lines();
    const act = L.findIndex((l) => /^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/.test(l));
    expect(act).toBeGreaterThan(0);
    expect(L[act + 1]).toBe(">");
    expect(L.find((l) => l.startsWith("fake-model · "))).not.toContain("running");
    g.open();
    await s.waitScreen(/done$/m);
    await s.waitFor(() => !s.lines().some((l) => /^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(l)), "activity row gone after the turn");
  });

  test("a completed tool is one compact TOOL row, with no background fill", async () => {
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const r = router([{ tool: { name: "read", args: { path: "a.txt" } } }, { texts: ["done"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("read it\r");
    await s.waitScreen(/done$/m);
    const L = s.lines();
    const h = L.findIndex((l) => l === "TOOL   Read a.txt");
    expect(h).toBeGreaterThan(0);
    expect(L[h - 1]).toBe("");
    expect(L[h + 1]).toBe("");
    // ConPTY re-renders bytes and colours, so the raw/background guarantee is asserted on POSIX; the visible
    // compact TOOL row and blank spacing are asserted on every OS.
    if (POSIX) {
      expect(s.raw()).not.toContain("48;5;236");
      expect(s.raw()).not.toMatch(/TOOL {3}Read a\.txt {20,}/);
      for (let y = 0; y < L.length; y++) expect(s.bgAt(y, 0)).toBe(-1);
    }
  });
});

describe("L2 format and framing", () => {
  test("three tools in a row are one TOOLS (3) group with ├/└ rows", async () => {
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
    const head = L.indexOf("TOOLS (3)");
    expect(head).toBeGreaterThan(0);
    expect(L[head - 1]).toBe("");
    expect(L[head + 1]).toBe("  ├ Read a.txt");
    expect(L[head + 2]).toBe("  ├ Searched beta");
    expect(L[head + 3]).toBe("  └ Read b.txt");
    expect(L[head + 4]).toBe("");
    if (POSIX) {
      for (let y = head; y <= head + 3; y++) expect(s.bgAt(y, 5)).toBe(-1);
      expect(s.raw()).not.toContain("48;5;236");
    }
  });

  test("NO_COLOR: same compact text, zero styling bytes", async () => {
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const r = router([{ tool: { name: "read", args: { path: "a.txt" } } }, { texts: ["done"] }]);
    const s = tty(r.url, { env: { NO_COLOR: "1" } });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/done$/m);
    expect(s.lines()).toContain("TOOL   Read a.txt");
    if (POSIX) {
      expect(s.raw()).not.toContain("48;5;236");
      expect(s.raw()).not.toMatch(/\x1b\[38;5;\d+m/);
    } else {
      expect(s.raw()).not.toContain("48;5;236");
      expect(s.raw()).not.toContain("38;5;81");
    }
  });

  test("a long shell result is a short head/tail preview, never a wall of output", async () => {
    const command = `bun -e "console.log('w'.repeat(150))"`;
    const r = router([{ tool: { name: "shell", args: { command } } }, { texts: ["done"] }]);
    const s = tty(r.url, { cols: 60, rows: 30 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/Allow shell: bun -e/);
    await s.type("y"); // shell is dangerous: approve once
    await s.waitScreen(/done$/m);
    await s.waitFor(() => s.text().includes("SHELL  $ bun -e"), "the compact shell row");
    const rows = s.lines().filter((l) => l.includes("www"));
    expect(rows.length).toBeLessThanOrEqual(4); // the summary line is separate; the preview wraps at the terminal width
    for (const l of rows) expect(Bun.stringWidth(l)).toBeLessThanOrEqual(60);
    if (POSIX) expect(s.raw()).not.toContain("48;5;236");
  });

  test("a completed read row keeps its last character at the screen edge", async () => {
    // "TOOL   Read " + 72 letters ending in Z = 85 columns: the terminal must keep the final Z
    const name = "q".repeat(71) + "Z.txt";
    writeFileSync(join(dir, name), "ok\n");
    const r = router([{ tool: { name: "read", args: { path: name } } }, { texts: ["done"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/done$/m);
    const L = s.lines();
    expect(L.some((l) => l.startsWith("TOOL   Read q"))).toBe(true);
    // the terminal wraps the wide row; the last character survives the wrap
    expect((s.text().match(/q/g) ?? []).length).toBeGreaterThanOrEqual(71);
    expect(s.text()).toContain("Z.");
    expect(s.text()).toContain("txt");
  });

  test("the status row abbreviates HOME to ~", async () => {
    const r = router([]);
    const parent = join(dir, "..");
    const s = tty(r.url, { env: { HOME: parent, USERPROFILE: parent } });
    await ready(s);
    await s.waitScreen(/^fake-model · ~[\\/]/m);
    expect(s.lines().some((l) => /^fake-model · ~[\\/]/.test(l))).toBe(true);
  });
});

describe("L3 errors and recovery", () => {
  test("approval: details once above, an interactive selector in the bar, Enter confirms Yes", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["ok"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("run it\r");
    const Q = /^Allow shell: echo hi\? {2}\[y\]es \[n\]o \[a\]lways/;
    await s.waitFor(() => s.lines().some((l) => Q.test(l)), "the selector title row");
    let L = s.lines();
    const qRow = L.findIndex((l) => Q.test(l));
    expect(L[qRow + 1]).toBe("▸ 1. Yes");
    expect(L[qRow + 2]).toBe("  2. No");
    expect(L[qRow + 5]).toBe("");
    expect(L[qRow + 6]).toMatch(/^fake-model · /);
    const head = L.indexOf("  $ echo hi");
    expect(head).toBeGreaterThan(0);
    expect(head).toBeLessThan(qRow);
    expect(s.text()).toContain("3. Always (every shell call this session)");
    expect(L.filter((l) => l.includes("echo hi") && !l.startsWith("Allow")).length).toBe(1); // details once
    expect(s.text()).not.toMatch(/┌|cho phép|muốn chạy/);
    await s.type("x"); // not a selector key: ignored, the question stays up
    await Bun.sleep(150);
    expect(s.lines().some((l) => Q.test(l))).toBe(true);
    await s.type("\r"); // Enter confirms the highlighted Yes
    await s.waitScreen(/ok$/m);
    L = s.lines();
    expect(L.filter((l) => l === "  $ echo hi").length).toBe(1);
    const h2 = L.indexOf("  $ echo hi");
    expect(L.slice(h2 + 1).some((l) => l === "SHELL  $ echo hi")).toBe(true);
    expect(L.slice(h2 + 1).some((l) => l.startsWith("  │ hi"))).toBe(true);
    expect(VN.test(s.text())).toBe(false);
  });

  test("deny: the denial is a SHELL ✗ row, details still shown once", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "rm -rf build" } } }, { texts: ["fine"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("clean\r");
    await s.waitScreen(/Allow shell: rm -rf build\?/);
    await s.type("n");
    await s.waitScreen(/fine$/m);
    const L = s.lines();
    expect(L.filter((l) => l === "  $ rm -rf build").length).toBe(1);
    expect(L.some((l) => /^SHELL ✗ \$ rm -rf build$/.test(l))).toBe(true);
    expect(L.some((l) => /^ {2}│ .*denied/.test(l))).toBe(true);
  });

  test("a write path with control bytes is shown escaped, never run as a terminal sequence", async () => {
    const r = router([{ tool: { name: "write", args: { path: "a\x1b[2Jb.txt", content: "x" } } }, { texts: ["done"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitFor(() => s.text().includes("Allow write: "), "the approval question");
    expect(s.text()).toContain("\\x1b[2Jb.txt"); // visible text, not a control sequence
    expect(s.text()).toContain("xlr · fake-model"); // an executed ED 2 would have wiped the header
    if (POSIX) expect(s.raw()).not.toContain("\x1b[2J"); // ED 2 never reached the terminal
    await s.type("n");
  });

  test("write never offers Always", async () => {
    const r = router([{ tool: { name: "write", args: { path: "n.txt", content: "a\nb\n" } } }, { texts: ["k"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("write\r");
    await s.waitScreen(/Allow write: n\.txt\? {2}\[y\]es \[n\]o/);
    expect(s.text()).not.toContain("[a]lways");
    expect(s.text()).not.toContain("3. Always");
    expect(s.text()).toContain("APPROVE WRITE  n.txt");
    await s.type("n");
    await s.waitScreen(/k$/m);
  });

  test("broken JSON arguments: a SHELL ✗ row, no question", async () => {
    const r = router([{ tool: { name: "shell", raw: "{bad json" } }, { texts: ["k"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/k$/m);
    const L = s.lines();
    const x = L.findIndex((l) => /^SHELL ✗ /.test(l));
    expect(x).toBeGreaterThan(0);
    expect(s.text()).toContain("not valid JSON");
    expect(s.text()).not.toContain("Allow shell");
  });

  test("a narrow, short pane keeps the selector on screen, also across a resize", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["ok"] }]);
    const s = tty(r.url, { cols: 30, rows: 6 });
    await ready(s);
    await s.type("go\r");
    await s.waitFor(() => s.lines().some((l) => l.includes("1. Yes")), "selector in a 30x6 bar");
    s.resize(20, 5);
    await Bun.sleep(400);
    expect(s.lines().some((l) => l.includes("1. Yes"))).toBe(true);
    await s.type("y");
    await s.waitScreen(/ok$/m);
  });

  test("line mode: compact details, question on its own line, English", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["ok"] }]);
    const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", writeCfg(r.url)], {
      cwd: dir,
      env: baseEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    let out = "";
    const dec = new TextDecoder();
    (async () => {
      for await (const c of proc.stdout) out += dec.decode(c, { stream: true });
    })();
    const wait = async (s: string) => {
      for (const t0 = Date.now(); !out.includes(s); await Bun.sleep(25))
        if (Date.now() - t0 > 10_000) throw new Error(`no ${s} in:\n${out}`);
    };
    proc.stdin.write("go\n");
    await wait("Allow shell: echo hi?  [y]es [n]o [a]lways ");
    proc.stdin.write("y\n");
    await wait("ok\n");
    proc.stdin.end();
    await proc.exited;
    expect(out).toMatch(/^xlr · fake-model · /);
    expect(out).toContain("\nAPPROVE SHELL\n  $ echo hi\n");
    expect(out).toContain("SHELL  $ echo hi");
    expect(out).toContain("  │ hi");
    expect(out).not.toContain("\x1b[48;5;236m");
    expect(out).not.toMatch(/┌|cho phép/);
    expect(VN.test(out)).toBe(false);
  });

  test("line mode: an SGR-wrapped error after a tool row keeps exactly one blank row", async () => {
    writeFileSync(join(dir, "f.txt"), "alpha\n");
    const r = router([{ tool: { name: "read", args: { path: "f.txt" } } }, { error: { status: 500, body: "boom" } }]);
    const s = tty(r.url, { rows: 24, env: { NO_TUI: "1" } });
    await s.waitScreen(/^›/m);
    await s.type("go\r");
    await s.waitFor(() => s.text().includes("Error: HTTP 500"), "the error line");
    const L = s.lines();
    const res = L.findIndex((l) => l === "TOOL   Read f.txt");
    const err = L.findIndex((l) => l.includes("Error: HTTP 500"));
    expect(res).toBeGreaterThan(-1);
    expect(err).toBe(res + 2); // one blank row between the group and the error, never two (§7c)
  });

  test("stdin a terminal with stdout piped: the printed paragraph keeps its blank row", async () => {
    const outFile = join(dir, "out.txt");
    const r = router([{ texts: ["Answer one."] }]);
    const cfg = writeCfg(r.url);
    // stdout is a file while stdin stays the PTY: the terminal echoes the typed line to the PTY, not into the printed stream.
    // A tiny wrapper redirects stdout via a file descriptor without assuming bash (absent on some Windows runners).
    const wrapper = join(cfgDir, "piped-stdout.ts");
    writeFileSync(
      wrapper,
      [
        `import { spawn } from "node:child_process";`,
        `import { createWriteStream } from "node:fs";`,
        `const out = createWriteStream(${JSON.stringify(outFile)});`,
        `const child = spawn(process.execPath, ["--no-env-file", ${JSON.stringify(ENTRY)}, "--config", ${JSON.stringify(cfg)}], { stdio: ["inherit", "pipe", "inherit"] });`,
        `child.stdout.pipe(out);`,
        `child.on("close", (code) => out.end(() => process.exit(code ?? 1)));`,
        `child.on("error", () => process.exit(1));`,
        `process.on("SIGTERM", () => { try { child.kill(); } catch {} process.exit(1); });`,
      ].join("\n") + "\n",
    );
    const proc = Bun.spawn([process.execPath, "--no-orphans", "--no-env-file", wrapper], {
      cwd: dir,
      env: baseEnv(),
      terminal: { cols: 80, rows: 24, data() {} },
    } as any);
    procs.push(proc);
    const t = (proc as any).terminal as { write(s: string): void };
    const seen = () => (existsSync(outFile) ? readFileSync(outFile, "utf8") : "");
    const wait = async (pred: () => boolean, what: string) => {
      for (const t0 = Date.now(); !pred(); await Bun.sleep(25))
        if (Date.now() - t0 > 10_000) throw new Error(`timed out waiting for ${what}; file:\n${seen()}`);
    };
    await wait(() => seen().includes("›"), "the prompt");
    t.write("go\r");
    await wait(() => seen().includes("Answer one."), "the answer");
    expect(seen()).toContain("› \n\nLLM\nAnswer one."); // the prompt line, one blank row, then LLM + paragraph
  });
});

describe("L4 real-world edges", () => {
  const sizes: [number, number][] = [
    [40, 24],
    [120, 10],
    [30, 6],
    [80, 24],
  ];
  const oneBar = (s: ReturnType<typeof tty>, input: RegExp) => {
    const L = s.lines();
    expect(L.filter((l) => input.test(l)).length).toBe(1); // exactly one inline bar, no orphan duplicates
    const i = L.findIndex((l) => input.test(l));
    expect(L[i + 1]).toBe("");
    expect(L[i + 2]).toMatch(/^fake-model/);
  };

  const waitResizeBar = async (
    s: ReturnType<typeof tty>,
    c: number,
    rr: number,
    input: RegExp,
    extra?: () => boolean,
  ) => {
    const before = s.raw().length;
    s.resize(c, rr);
    await s.waitFor(() => {
      if (s.raw().length === before) return false;
      const L = s.lines();
      const i = L.findIndex((l) => input.test(l));
      if (i < 0 || L[i + 1] !== "" || !/^fake-model/.test(L[i + 2] ?? "")) return false;
      return extra ? extra() : true;
    }, `resize redraw to ${c}x${rr}`);
    await Bun.sleep(80); // let any trailing frame bytes settle before asserting no duplicate bar
    oneBar(s, input);
  };

  testOn(
    ["linux", "darwin"],
    "reflowing resize sequence while idle: one inline bar, draft intact",
    async () => {
      const r = router([]);
      const s = tty(r.url, { cols: 80, rows: 24, reflow: true });
      await ready(s);
      await s.type("draft text");
      for (const [c, rr] of sizes) await waitResizeBar(s, c, rr, /^> draft text$/);
    },
    {
      reason: "reflowing resize emulation matches POSIX terminals; ConPTY re-renders the screen with its own sequences",
    },
  );

  testOn(
    ["linux", "darwin"],
    "reflowing resize sequence while busy and while asking",
    async () => {
      const g = gate();
      const r = router([{ tool: { name: "shell", args: { command: "echo hi" } }, gate: g.p }, { texts: ["ok"] }]);
      const s = tty(r.url, { cols: 80, rows: 24, reflow: true });
      await ready(s);
      await s.type("go\r");
      await s.type("steer draft");
      for (const [c, rr] of sizes) {
        await waitResizeBar(s, c, rr, /^> steer draft$/, () => s.lines().some((l) => /^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(l)));
        expect(s.lines().some((l) => /^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /.test(l))).toBe(true); // the activity row survives the resize
      }
      await s.type(BS.repeat(11));
      g.open();
      await s.waitFor(() => s.text().includes("▸ 1. Yes"), "the selector");
      for (const [c, rr] of sizes) {
        const before = s.raw().length;
        s.resize(c, rr);
        await s.waitFor(
          () => s.raw().length > before && s.lines().some((l) => /^fake-model/.test(l)) && s.text().includes("1. Yes"),
          `selector redraw at ${c}x${rr}`,
        );
        await Bun.sleep(80);
        const L = s.lines();
        expect(L.some((l) => /^fake-model/.test(l))).toBe(true);
        expect(s.text()).toContain("1. Yes"); // selector intact after the resize
      }
      await s.type("y");
      await s.waitScreen(/ok$/m);
    },
    {
      reason: "reflowing resize emulation matches POSIX terminals; ConPTY re-renders the screen with its own sequences",
    },
  );

  test("a burst of resize events redraws the bar once", async () => {
    const r = router([]);
    const s = tty(r.url, { cols: 80, rows: 24 });
    await ready(s);
    await Bun.sleep(200);
    const from = s.raw().length;
    for (let i = 0; i < 15; i++) {
      s.resize(i % 2 ? 70 : 78, 24);
      await Bun.sleep(5);
    }
    s.resize(75, 24);
    await Bun.sleep(500);
    if (POSIX) expect(count(s.raw().slice(from), /fake-model/g)).toBe(1); // one draw = status row painted once
    expect(s.lines().filter((l) => /^fake-model/.test(l)).length).toBe(1);
    oneBar(s, /^>$/);
  });

  test("not a git repo: the English warning", async () => {
    const r = router([]);
    const bare = realpathSync(mkdtempSync(join(tmpdir(), "pr10-nogit-")));
    extraDirs.push(bare); // removed in afterEach, AFTER xlr is killed (Windows keeps a running process's cwd busy)
    const s = tty(r.url, { cwd: bare });
    await ready(s);
    await s.waitFor(
      () =>
        s
          .text()
          .replace(/\n/g, "")
          .includes("⚠ This folder is not a git repo (git is used for undo). Run `git init` to enable it."),
      "the git warning",
    );
  });

  test("--config to a missing file: English error", async () => {
    const p = Bun.spawnSync([process.execPath, "--no-env-file", ENTRY, "--config", join(cfgDir, "nope.env")], {
      cwd: dir,
      env: baseEnv(),
      stdin: "ignore",
    });
    expect(p.exitCode).toBe(1);
    expect(p.stdout.toString() + p.stderr.toString()).toContain("config file not found; use --setup to create it");
  });

  test("setup wizard speaks English", async () => {
    const f = join(cfgDir, "new.env");
    const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--setup", "--config", f], {
      cwd: dir,
      env: baseEnv(),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    let out = "";
    const dec = new TextDecoder();
    (async () => {
      for await (const c of proc.stdout) out += dec.decode(c, { stream: true });
    })();
    const wait = async (s: string) => {
      for (const t0 = Date.now(); !out.includes(s); await Bun.sleep(25))
        if (Date.now() - t0 > 10_000) throw new Error(`no ${s} in:\n${out}`);
    };
    await wait(`Config will be written to ${f}`);
    await wait("OPENAI_BASE_URL (e.g. http://localhost:20128/v1): ");
    proc.stdin.write("not a url\n");
    await wait("invalid value, try again");
    proc.stdin.write("http://localhost:9/v1\n");
    await wait("OPENAI_API_KEY (leave empty for a local router): ");
    proc.stdin.write("\n");
    await wait("TAVILY_API_KEY (Tavily Search key");
    proc.stdin.write("\n");
    proc.stdin.end();
    await proc.exited;
    expect(VN.test(out)).toBe(false);
  });

  test("the shimmer tick never repaints the input rows", async () => {
    const g = gate();
    const r = router([{ texts: ["x"], gate: g.p }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/m);
    await s.type("abc");
    await Bun.sleep(150);
    const from = s.raw().length;
    await Bun.sleep(600); // ~6 shimmer frames
    if (POSIX) {
      const ticks = s.raw().slice(from);
      expect(ticks).toMatch(/[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/);
      expect(ticks).not.toContain("abc");
      expect(ticks).not.toContain("fake-model"); // the status row is not redrawn either
    } else {
      // ConPTY sends only changed cells, so assert the visible state instead of raw redraw bytes.
      expect(s.lines().some((l) => /^> abc$/.test(l))).toBe(true);
      expect(s.lines().some((l) => /^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/.test(l))).toBe(true);
    }
    g.open();
  });

  test("a model tail held at a bare CR is written before the approval details, not after them", async () => {
    const r = router([
      { texts: ["Checking\r"], tool: { name: "shell", args: { command: "echo hi" } } },
      { texts: ["done"] },
    ]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitFor(() => s.text().includes("Allow shell: echo hi?"), "the approval question");
    const L = s.lines();
    const said = L.findIndex((l) => l.includes("Checking"));
    expect(L[said]).toBe("Checking␍"); // the held CR stays on the model's own line
    expect(L.indexOf("  $ echo hi")).toBeGreaterThan(said); // and is written before the details, not between rows
    await s.type("y");
    await s.waitScreen(/done$/m);
    const L2 = s.lines();
    const h2 = L2.indexOf("SHELL  $ echo hi");
    expect(h2).toBeGreaterThan(-1);
    expect(L2[h2 + 1]).toBe("  │ hi");
  });

  test("line mode on a terminal: the echo leaves exactly one blank row before a tool row", async () => {
    writeFileSync(join(dir, "f.txt"), "hello\n");
    const r = router([{ tool: { name: "read", args: { path: "f.txt" } } }, { texts: ["ok"] }]);
    const s = tty(r.url, { rows: 24, env: { NO_TUI: "1" } });
    await s.waitScreen(/^›/m); // the prompt (the vt trims the trailing space)
    await s.type("go\r");
    await s.waitScreen(/TOOL {3}Read f\.txt/m);
    const L = s.lines();
    const block = L.findIndex((l) => l === "TOOL   Read f.txt");
    expect(block).toBeGreaterThan(1);
    expect(L[block - 1]).toBe(""); // one blank row before the row (§7c)
    expect(L[block - 2]).toBe("› go"); // the terminal's own echo of the line, with no second blank row
  });
});
