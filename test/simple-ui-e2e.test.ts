// feat/simple-ui end-to-end suite in a real PTY: header, YOU card, SHELL blocks, TOOL/TOOLS groups, LLM header,
// activity spinner, streaming Markdown, interactive approval selector, NO_COLOR and NO_TUI.
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

setDefaultTimeout(30_000);

import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENTRY = `${process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`}/src/index.ts`;
const POSIX = process.platform !== "win32";
const ACT_RE = /^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] /;

type Cell = { ch: string; bg: number };
function vt(cols: number, rows: number, reflow = false) {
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
      else if (p === 48 && ps[i + 1] === 5) {
        bg = ps[i + 2]!;
        i += 2;
      }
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
  const resize = (nc: number, nr: number) => {
    let src: Cell[][] = g;
    if (reflow && nc < cols) {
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
    size: () => ({ cols, rows }),
  };
}

type Reply = { texts?: string[]; tool?: { name: string; args?: object; raw?: string }; gate?: Promise<unknown> };
function fakeRouter(replies: Reply[]) {
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      await req.json();
      const rep = replies[n++] ?? { texts: ["no more scripted replies"] };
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

const procs: { kill(): void }[] = [];
const routers: { stop(): void }[] = [];
let dir: string, cfgDir: string, isoHome: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "sui-")));
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "sui-cfg-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "sui-home-")));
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
  for (const d of [dir, cfgDir, isoHome])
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
  for (const key of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"])
    if (process.env[key]) os[key] = process.env[key]!;
  return os;
};
const writeCfg = (url: string, model = "fake-model") => {
  const f = join(cfgDir, ".env");
  writeFileSync(f, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=${model}\nTAVILY_API_KEY=tvly-test\n`, {
    mode: 0o600,
  });
  if (process.platform !== "win32") chmodSync(f, 0o600);
  return f;
};
function tty(url: string, o: { cols?: number; rows?: number; env?: Record<string, string>; reflow?: boolean } = {}) {
  const cols = o.cols ?? 80,
    rows = o.rows ?? 24;
  const screen = vt(cols, rows, o.reflow);
  const dec = new TextDecoder();
  let raw = "";
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", writeCfg(url)], {
    cwd: dir,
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
    proc,
    raw: () => raw,
    lines: screen.lines,
    text,
    type: async (s: string) => {
      t.write(s);
      await Bun.sleep(40);
    },
    waitFor,
    waitScreen: (re: RegExp, ms?: number) => waitFor(() => re.test(text()), String(re), ms),
    resize: (c: number, r: number) => {
      t.resize(c, r);
      screen.resize(c, r);
    },
    exit: () => Promise.race([proc.exited, Bun.sleep(6_000).then(() => "hung" as const)]),
  };
}
const ready = (s: ReturnType<typeof tty>) => s.waitScreen(/xlr · fake-model · /);

describe("L1 header, YOU card, TOOL/SHELL and LLM reply", () => {
  test("header shows model/cwd/branch, prompt is >, user card has YOU + │ rail", async () => {
    const r = router([]);
    const parent = join(dir, "..");
    const s = tty(r.url, { env: { HOME: parent, USERPROFILE: parent } });
    await ready(s);
    await s.waitScreen(/^fake-model · ~.+ \(.+\)$/m);
    const L = s.lines();
    expect(L[0]).toMatch(/^xlr · fake-model · ~.+ \(.+\)$/);
    expect(L[1]).toBe("");
    expect(L[2]).toBe(">");
    expect(L[3]).toBe("");
    expect(L[4]).toMatch(/^fake-model · ~.+ \(.+\)$/);
    await s.type("hello card\r");
    await s.waitScreen(/^YOU\n│ hello card$/m);
  });

  test("completed tool prints as TOOL and LLM reply prints under LLM badge", async () => {
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const r = router([{ tool: { name: "read", args: { path: "a.txt" } } }, { texts: ["done\n"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("read it\r");
    await s.waitScreen(/done$/m);
    const L = s.lines();
    const t = L.indexOf("TOOL   Read a.txt");
    const h = L.indexOf("LLM");
    const d = L.indexOf("done");
    expect(t).toBeGreaterThan(0);
    expect(h).toBeGreaterThan(t);
    expect(d).toBe(h + 1);
    expect(s.raw()).not.toContain("48;5;236");
  });
});

describe("L1 streaming Markdown and activity", () => {
  test("fenced code renders with indented │ rail and injected ESC stays visible text", async () => {
    const r = router([{ texts: ["# Title\n", "\n", "- **bold** item\n", "```\n", "raw\x1b[2Jline\n", "```\n"] }]);
    const s = tty(r.url);
    await ready(s);
    const before = s.raw().length;
    await s.type("markdown\r");
    await s.waitScreen(/^ {2}│ raw\\x1b\[2Jline$/m);
    expect(s.text()).toContain("LLM");
    expect(s.text()).toContain("Title");
    expect(s.raw().slice(before)).not.toContain("\x1b[2J");
    expect(s.text()).not.toContain("```");
  });

  test("while busy the spinner activity row appears above > and vanishes when idle", async () => {
    let open!: () => void;
    const gate = new Promise<void>((res) => {
      open = res;
    });
    const r = router([{ texts: ["slow\n"], gate }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/^[•⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Thinking$/m);
    const L = s.lines();
    const act = L.findIndex((l) => ACT_RE.test(l) && l.endsWith("Thinking"));
    expect(act).toBeGreaterThan(0);
    expect(L[act + 1]).toBe(">");
    open();
    await s.waitScreen(/^slow$/m);
    await s.waitFor(() => !s.lines().some((l) => ACT_RE.test(l)), "activity gone");
  });
});

describe("L2 NO_COLOR and NO_TUI", () => {
  test("NO_COLOR=1: categorized plain text with zero SGR styling bytes", async () => {
    const r = router([{ tool: { name: "read", args: { path: "a.txt" } } }, { texts: ["done\n"] }]);
    writeFileSync(join(dir, "a.txt"), "alpha\n");
    const s = tty(r.url, { env: { NO_COLOR: "1" } });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/done$/m);
    expect(s.text()).toContain("YOU\n│ go");
    expect(s.text()).toContain("TOOL   Read a.txt");
    expect(s.text()).toContain("LLM\ndone");
    // ConPTY re-renders screen output with its own sequences, so the byte-level "zero SGR" guarantee is asserted on POSIX.
    // On Windows the visible categorized text is asserted above and no XLR palette/background code form appears in raw output.
    if (POSIX) {
      expect(s.raw()).not.toMatch(/\x1b\[[0-9;]+m/);
      expect(s.raw()).not.toContain("48;5;236");
    } else {
      expect(s.raw()).not.toContain("38;5;81");
      expect(s.raw()).not.toContain("48;5;236");
    }
  });

  test("NO_TUI=1: line mode prints APPROVE SHELL, SHELL block and LLM reply", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo hi" } } }, { texts: ["ok\n"] }]);
    const s = tty(r.url, { env: { NO_TUI: "1" } });
    await s.waitScreen(/^›/m);
    await s.type("go\r");
    await s.waitScreen(/Allow shell: echo hi\? {2}\[y\]es \[n\]o \[a\]lways/);
    expect(s.text()).toContain("APPROVE SHELL");
    expect(s.text()).toContain("  $ echo hi");
    await s.type("y\r");
    await s.waitScreen(/ok$/m);
    expect(s.text()).toContain("SHELL  $ echo hi");
    expect(s.text()).toContain("  │ hi");
    expect(s.text()).toContain("LLM");
  });
});

describe("L3 approval selector and SHELL separation", () => {
  test("a: Always approves two shell calls and prints two separate SHELL blocks (never TOOLS)", async () => {
    const r = router([
      { tool: { name: "shell", args: { command: "echo one" } } },
      { tool: { name: "shell", args: { command: "echo two" } } },
      { texts: ["done\n"] },
    ]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/APPROVE SHELL/);
    await s.waitScreen(/▸ 1\. Yes/);
    await s.type("a");
    await s.waitScreen(/done$/m);
    expect(s.text()).toContain("SHELL  $ echo one");
    expect(s.text()).toContain("  │ one");
    expect(s.text()).toContain("SHELL  $ echo two");
    expect(s.text()).toContain("  │ two");
    expect(s.text()).not.toContain("TOOLS");
  });

  test("write approval shows APPROVE WRITE and Esc denies without creating file", async () => {
    const r = router([{ tool: { name: "write", args: { path: "a.txt", content: "x" } } }, { texts: ["after\n"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("write\r");
    await s.waitScreen(/APPROVE WRITE {2}a\.txt/);
    await s.waitScreen(/▸ 1\. Yes/);
    expect(s.text()).not.toContain("3. Always");
    await s.type("\x1b");
    await s.waitScreen(/after$/m);
    expect(existsSync(join(dir, "a.txt"))).toBe(false);
    await s.type("/exit\r");
    expect(await s.exit()).toBe(0);
  });

  test("Ctrl+C while the selector is up cancels the turn, not the session", async () => {
    const r = router([{ tool: { name: "shell", args: { command: "echo never" } } }, { texts: ["unused\n"] }]);
    const s = tty(r.url, { rows: 24 });
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/▸ 1\. Yes/);
    await s.type("\x03");
    await s.waitFor(() => {
      const L = s.lines();
      const i = L.lastIndexOf(">");
      return i > 0 && L[i + 1] === "" && Boolean(L[i + 2]?.startsWith("fake-model"));
    }, "idle bar after Ctrl+C");
    await s.type("/exit\r");
    expect(await s.exit()).toBe(0);
  });
});

describe("L4 real-world edges", () => {
  test("long shell output truncates with hidden line count in SHELL block", async () => {
    const command = `bun -e "for (let i = 1; i <= 7; i++) console.log(i)"`;
    const r = router([{ tool: { name: "shell", args: { command } } }, { texts: ["end\n"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/Allow shell: bun -e/);
    await s.type("y");
    await s.waitScreen(/end$/m);
    expect(s.text()).toContain("SHELL  $ bun -e");
    expect(s.text()).toContain("  │ 1");
    expect(s.text()).toContain("  │ … (+3 hidden lines)");
    expect(s.text()).toContain("  │ 7");
  });

  test("failed tool prints TOOL ✗ with error detail", async () => {
    const r = router([{ tool: { name: "read", args: { path: "missing-file" } } }, { texts: ["end\n"] }]);
    const s = tty(r.url);
    await ready(s);
    await s.type("go\r");
    await s.waitScreen(/end$/m);
    expect(s.text()).toContain("TOOL ✗ Read missing-file");
    expect(s.text()).toMatch(/└ .*no such file|└ .*ENOENT|└ .*not found/i);
  });
});
