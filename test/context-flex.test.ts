// Flex-context tests: the context window follows the model the router reports; /context inspects and overrides it.
// Levels (CLAUDE.md): L1 contract → L2 format/framing → L3 errors → L4 real-world edges.
// Every network test uses a local `Bun.serve` fake; no real router is called.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  constants,
  cpSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { createContextTracker, DEFAULT_CONTEXT_WINDOW, fmtTokens, parseContextWindow } from "../src/context.ts";
import { findCachedModel, loadConfig } from "../src/index.ts";
import { extractContextWindow, listModels, type ModelInfo } from "../src/provider.ts";
import { initEditor, renderBar } from "../src/term.ts";
import { routeInput } from "../src/ui.ts";
import { testOn } from "./platform.ts";

const ENTRY = `${process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`}/src/index.ts`;
const POSIX = process.platform !== "win32";
const plain = (s: string) => Bun.stripANSI(s);

let dir: string;
let cfgDir: string;
let isoHome: string;
const procs: { kill(): void; exited: Promise<number> }[] = [];
const servers: { stop(force?: boolean): void }[] = [];
const installs: string[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "flexctx-")));
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "flexctx-cfg-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "flexctx-home-")));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
});
afterEach(() => {
  for (const p of procs.splice(0)) {
    try {
      p.kill();
    } catch {}
  }
  for (const s of servers.splice(0)) {
    try {
      s.stop(true);
    } catch {}
  }
  for (const d of [dir, cfgDir, isoHome]) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {}
  }
  for (const d of installs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {}
  }
});

const osEnv = () => {
  const env: Record<string, string> = { TERM: "xterm-256color", HOME: isoHome, USERPROFILE: isoHome };
  for (const k of ["PATH", "TMPDIR", "TEMP", "TMP", "SystemRoot"]) if (process.env[k]) env[k] = process.env[k]!;
  return env;
};
// A private copy of the install: a profile session needs no `.env`, and the repo's own default file stays out of the test.
function privateInstall(withEnv?: Record<string, string>) {
  const install = realpathSync(mkdtempSync(join(tmpdir(), "flexctx-install-")));
  installs.push(install);
  cpSync(`${import.meta.dir}/../src`, join(install, "src"), { recursive: true });
  if (withEnv) writeCfg(withEnv, join(install, ".env"));
  return join(install, "src", "index.ts");
}
// The provider store of the isolated HOME (`~/.xlr/providers.json`), the same file the CLI and the session read.
const writeStore = (
  providers: { name: string; baseUrl: string; apiKey: string; model?: string }[],
  active = providers[0]?.name ?? null,
) => {
  mkdirSync(join(isoHome, ".xlr"), { recursive: true, mode: 0o700 });
  const file = join(isoHome, ".xlr", "providers.json");
  writeFileSync(
    file,
    `${JSON.stringify({ version: 1, active, providers: providers.map((p) => ({ reasoningFormat: "openai", ...p })) }, null, 2)}\n`,
    { mode: 0o600 },
  );
  return file;
};
const writeCfg = (vars: Record<string, string>, file = join(cfgDir, ".env")) => {
  writeFileSync(
    file,
    Object.entries(vars)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n") + "\n",
    { mode: 0o600 },
  );
  if (POSIX) chmodSync(file, 0o600);
  return file;
};
function serve(handler: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, fetch: handler });
  servers.push(server);
  return `http://localhost:${server.port}/v1`;
}

// One SSE reply: optional text, optional tool call, optional usage-only chunk (the router reports the prompt size).
const sse = (o: { text?: string; tool?: { name: string; args: object }; usage?: object } = {}) => {
  const chunks: string[] = [];
  const d = (x: object) => chunks.push(`data: ${JSON.stringify(x)}\n\n`);
  if (o.text) d({ choices: [{ index: 0, delta: { content: o.text } }] });
  if (o.tool)
    d({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: o.tool.name, arguments: JSON.stringify(o.tool.args) },
              },
            ],
          },
        },
      ],
    });
  d({ choices: [{ index: 0, delta: {}, finish_reason: o.tool ? "tool_calls" : "stop" }] });
  if (o.usage) d({ choices: [], usage: o.usage }); // a usage-only chunk has no choices
  chunks.push("data: [DONE]\n\n");
  return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
};

// ---------- line mode: stdin/stdout pipes, the real entry point ----------
function line(cfgFile: string | undefined, extraEnv: Record<string, string> = {}, entry = ENTRY) {
  const args = [process.execPath, "--no-env-file", entry, ...(cfgFile ? ["--config", cfgFile] : [])];
  const proc = Bun.spawn(args, {
    cwd: dir,
    env: { ...osEnv(), NO_COLOR: "1", ...extraEnv },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  let out = "";
  let err = "";
  const dec = new TextDecoder();
  (async () => {
    for await (const c of proc.stdout as any) out += dec.decode(c);
  })();
  (async () => {
    for await (const c of proc.stderr as any) err += dec.decode(c);
  })();
  const waitFor = async (re: RegExp, ms = 10_000) => {
    for (const t0 = Date.now(); !re.test(out); await Bun.sleep(25))
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output so far:\n${out}\nstderr:\n${err}`);
  };
  const send = (s: string) => {
    proc.stdin.write(`${s}\n`);
    proc.stdin.flush();
  };
  // Send one line and wait for output that arrives AFTER it: line mode gathers two lines that arrive together into one
  // block, and a stale match would let the next send race the previous command.
  const sendFor = async (line: string, re: RegExp, ms = 10_000) => {
    const from = out.length;
    send(line);
    for (const t0 = Date.now(); !re.test(out.slice(from)); await Bun.sleep(25)) {
      if (Date.now() - t0 > ms)
        throw new Error(`timed out waiting for ${re} after "${line.slice(0, 40)}"; output so far:\n${out}`);
    }
  };
  return {
    proc,
    waitFor,
    send,
    sendFor,
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    // /context prints a snapshot: ask again until the background lookup has landed.
    pollContext: async (re: RegExp, ms = 10_000) => {
      for (const t0 = Date.now(); ; ) {
        try {
          return await sendFor("/context", re, Math.max(100, ms - (Date.now() - t0)));
        } catch (e) {
          if (Date.now() - t0 > ms) throw e;
        }
      }
    },
    exit: async () => {
      send("/exit");
      const r = await Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung" as const)]);
      if (r === "hung") throw new Error(`no exit; output so far:\n${out}\nstderr:\n${err}`);
      return r;
    },
  };
}

// ---------- a real PTY: the status row redraws on its own ----------
function tty(
  cfgFile: string | undefined,
  o: { cols?: number; rows?: number; env?: Record<string, string>; entry?: string } = {},
) {
  // Wide enough for the cwd on every platform (macOS tmpdir paths are long): a clipped status row would cut the meter.
  const cols = o.cols ?? 160,
    rows = o.rows ?? 24;
  let raw = "";
  const dec = new TextDecoder();
  const args = [process.execPath, "--no-env-file", o.entry ?? ENTRY, ...(cfgFile ? ["--config", cfgFile] : [])];
  const proc = Bun.spawn(args, {
    cwd: dir,
    env: { ...osEnv(), NO_COLOR: "1", ...(o.env ?? {}) },
    terminal: {
      cols,
      rows,
      data(_t: unknown, d: Uint8Array) {
        raw += dec.decode(d, { stream: true });
      },
    },
  } as any);
  procs.push(proc);
  const t = (proc as any).terminal as { write(s: string): void };
  const type = async (s: string) => {
    t.write(s);
    await Bun.sleep(45);
  };
  const wait = async (re: RegExp, ms = 12_000) => {
    for (const t0 = Date.now(); !re.test(raw); await Bun.sleep(25))
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; raw:\n${plain(raw)}`);
  };
  return {
    proc,
    type,
    wait,
    raw: () => raw,
    exit: async () => {
      await type("/exit\r");
      return Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung")]);
    },
  };
}

// ---------- `xlr providers add/edit` under a real terminal: the masked key prompt runs in raw mode ----------
function ttyCli(args: string[] = ["add"]) {
  let raw = "";
  const dec = new TextDecoder();
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "providers", ...args], {
    cwd: dir,
    env: { ...osEnv(), NO_COLOR: "1" },
    terminal: {
      cols: 120,
      rows: 30,
      data(_t: unknown, d: Uint8Array) {
        raw += dec.decode(d, { stream: true });
      },
    },
  } as any);
  procs.push(proc);
  const t = (proc as any).terminal as { write(s: string): void };
  return {
    raw: () => raw,
    type: async (s: string) => {
      t.write(s);
      await Bun.sleep(90);
    },
    wait: async (re: RegExp, ms = 15_000) => {
      for (const t0 = Date.now(); !re.test(raw); await Bun.sleep(40)) {
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; raw:\n${plain(raw)}`);
      }
    },
    done: async () => Promise.race([proc.exited, Bun.sleep(15_000).then(() => "hung" as const)]),
  };
}

// =====================================================================================================================
describe("L1 contract basics", () => {
  test("extractContextWindow reads each field name the router families use", () => {
    const table: [object, number][] = [
      [{ context_length: 1_000_000 }, 1_000_000],
      [{ context_window: 200_000 }, 200_000],
      [{ max_model_len: 32_768 }, 32_768],
      [{ max_context_length: 65_536 }, 65_536],
      [{ max_input_tokens: 100_000 }, 100_000],
      [{ input_token_limit: 1_048_576 }, 1_048_576],
      [{ top_provider: { context_length: 128_000 } }, 128_000],
      [{ limits: { context: 64_000 } }, 64_000],
      [{ meta: { n_ctx_train: 8_192 } }, 8_192],
    ];
    for (const [item, expected] of table) expect(extractContextWindow(item)).toBe(expected);
    expect(extractContextWindow({})).toBeUndefined();
    expect(extractContextWindow(undefined)).toBeUndefined();
  });

  test("the priority order is fixed, and the output-token fields never take part", () => {
    // Every field at once: the first in the documented order wins.
    expect(
      extractContextWindow({
        context_length: 1_000_000,
        context_window: 200_000,
        max_model_len: 32_768,
        max_context_length: 65_536,
        max_input_tokens: 100_000,
        input_token_limit: 1_048_576,
        top_provider: { context_length: 7 },
        limits: { context: 8 },
        meta: { n_ctx_train: 9 },
      }),
    ).toBe(1_000_000);
    expect(
      extractContextWindow({ context_window: 200_000, max_model_len: 32_768, top_provider: { context_length: 7 } }),
    ).toBe(200_000);
    expect(
      extractContextWindow({
        top_provider: { context_length: 111 },
        limits: { context: 222 },
        meta: { n_ctx_train: 333 },
      }),
    ).toBe(111);
    expect(extractContextWindow({ limits: { context: 222 }, meta: { n_ctx_train: 333 } })).toBe(222);
    expect(extractContextWindow({ meta: { n_ctx_train: 333 } })).toBe(333);
    // An output limit is not a context window, and it never shadows a real context field either.
    for (const field of ["max_tokens", "max_output_tokens", "max_completion_tokens", "output_token_limit"]) {
      expect(extractContextWindow({ [field]: 4_096 })).toBeUndefined();
      expect(extractContextWindow({ [field]: 4_096, context_length: 1_000_000 })).toBe(1_000_000);
    }
  });

  test("listModels attaches contextWindow when the router reports one and omits it otherwise", async () => {
    const url = serve(() =>
      Response.json({
        data: [
          { id: "a", owned_by: "acme", context_length: 1_000_000 },
          { id: "b" },
          { id: "c", max_tokens: 4_096 },
          { id: "a", context_length: 32_000 }, // first occurrence wins, context window included
        ],
      }),
    );
    expect(await listModels({ baseUrl: url })).toEqual([
      { id: "a", ownedBy: "acme", contextWindow: 1_000_000 },
      { id: "b" },
      { id: "c" },
    ]);
    // A page cursor does not change the metadata path.
    const paged = serve((req) =>
      new URL(req.url).searchParams.get("page") === "2"
        ? Response.json({ data: [{ id: "second", context_window: 32_000 }], has_more: false })
        : Response.json({ data: [{ id: "first", context_length: 1_000_000 }], has_more: true, next_page: 2 }),
    );
    expect((await listModels({ baseUrl: paged })).map((m) => m.contextWindow)).toEqual([1_000_000, 32_000]);
  });

  test("parseContextWindow takes a plain integer or a k/m shorthand", () => {
    expect(parseContextWindow("128000")).toBe(128_000);
    expect(parseContextWindow("1048576")).toBe(1_048_576);
    expect(parseContextWindow("128k")).toBe(128_000);
    expect(parseContextWindow("1m")).toBe(1_000_000);
    expect(parseContextWindow("1.5m")).toBe(1_500_000);
    expect(parseContextWindow("  200K  ")).toBe(200_000); // trimmed and lowercased
    expect(parseContextWindow("0.5k")).toBe(500);
  });

  test("fmtTokens renders sub-k, k and M, and never prints 1000k for a million", () => {
    expect(fmtTokens(0)).toBe("0");
    expect(fmtTokens(512)).toBe("512");
    expect(fmtTokens(999)).toBe("999");
    expect(fmtTokens(1_000)).toBe("1k");
    expect(fmtTokens(12_400)).toBe("12.4k");
    expect(fmtTokens(128_000)).toBe("128k");
    expect(fmtTokens(131_072)).toBe("131.1k");
    expect(fmtTokens(999_999)).toBe("1000k"); // the documented k formula, unchanged
    expect(fmtTokens(1_000_000)).toBe("1M");
    expect(fmtTokens(1_050_000)).toBe("1.05M");
    expect(fmtTokens(1_500_000)).toBe("1.5M");
    expect(fmtTokens(2_000_000)).toBe("2M");
    expect(fmtTokens(10_000_000)).toBe("10M");
    expect(DEFAULT_CONTEXT_WINDOW).toBe(128_000);
  });

  test("ContextTracker.setLimit moves the ceiling and keeps the router's recorded usage", () => {
    const tracker = createContextTracker({ contextWindow: 128_000 });
    const messages = [{ role: "user" as const, content: "hello" }];
    expect(tracker.status(messages)).toMatchObject({ limit: 128_000, source: "estimate" });
    tracker.recordUsage({ prompt_tokens: 50_000, completion_tokens: 1_000 }, messages.length);
    const before = tracker.status(messages);
    expect(before).toMatchObject({ limit: 128_000, source: "usage", percent: 40 });
    tracker.setLimit(1_000_000);
    // The compaction line follows the ceiling: 80% of it, or the default 200k cap above a 250k window (plan-context-resilience).
    expect(tracker.status(messages)).toEqual({ ...before, limit: 1_000_000, percent: 5, compactLimit: 200_000 }); // same used, same source
    tracker.setLimit(32_000);
    expect(tracker.status(messages)).toMatchObject({ used: before.used, limit: 32_000, percent: 159, source: "usage" });
    // An invalid ceiling is ignored: the previous one stays.
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      tracker.setLimit(bad);
      expect(tracker.status(messages).limit).toBe(32_000);
    }
  });

  test("loadConfig: CONTEXT_WINDOW is an optional override, and the default is 128k", () => {
    const base = { OPENAI_BASE_URL: "http://localhost:1/v1", OPENAI_API_KEY: "" };
    const auto = loadConfig(base);
    expect(auto.contextWindowOverride).toBeUndefined();
    expect(auto.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
    const pinned = loadConfig({ ...base, CONTEXT_WINDOW: "64000" });
    expect(pinned.contextWindowOverride).toBe(64_000);
    expect(pinned.contextWindow).toBe(64_000);
    expect(loadConfig({ ...base, CONTEXT_WINDOW: "   " }).contextWindowOverride).toBeUndefined(); // blank = unset
  });

  test("findCachedModel: exact id, then case-insensitive id, then a UNIQUE `/` suffix", () => {
    const cache = new Map<string, ModelInfo>([
      ["deepseek/deepseek-v4.1-flash", { id: "deepseek/deepseek-v4.1-flash", contextWindow: 1_000_000 }],
      ["Qwen/Qwen3-Coder", { id: "Qwen/Qwen3-Coder", contextWindow: 262_144 }],
      ["plain", { id: "plain", contextWindow: 32_000 }],
      ["a/one", { id: "a/one", contextWindow: 64_000 }],
      ["b/one", { id: "b/one", contextWindow: 8_000 }],
      ["a/one-extra", { id: "a/one-extra", contextWindow: 4_000 }],
    ]);
    // 1. Exact key.
    expect(findCachedModel(cache, "plain")?.contextWindow).toBe(32_000);
    // 2. Case-insensitive id (any casing on either side).
    expect(findCachedModel(cache, "qwen/qwen3-coder")?.contextWindow).toBe(262_144);
    expect(findCachedModel(cache, "QWEN/QWEN3-CODER")?.contextWindow).toBe(262_144);
    // 3. A unique suffix after `/` matches: a profile that saved the short id resolves the router's prefixed entry.
    expect(findCachedModel(cache, "deepseek-v4.1-flash")?.contextWindow).toBe(1_000_000);
    expect(findCachedModel(cache, "DeepSeek-V4.1-Flash")?.contextWindow).toBe(1_000_000);
    // Ambiguous (two ids end with `/one`): a guess would pick the wrong window, so it is unknown.
    expect(findCachedModel(cache, "one")).toBeUndefined();
    // No false suffix: `one-extra` is not a path suffix of `one`, and a bare tail must not match across the separator.
    expect(findCachedModel(cache, "extra")).toBeUndefined();
    expect(findCachedModel(cache, "")).toBeUndefined();
    expect(findCachedModel(new Map(), "plain")).toBeUndefined();
    // The exact key still wins over any suffix candidate.
    const shadowed = new Map<string, ModelInfo>([
      ["one", { id: "one", contextWindow: 16_000 }],
      ["x/one", { id: "x/one", contextWindow: 64_000 }],
    ]);
    expect(findCachedModel(shadowed, "one")?.contextWindow).toBe(16_000);
    // A saved or pasted id may carry stray blanks: the query is trimmed before all three steps, so it still resolves and
    // never silently falls back to the 128k default. A blank-only query stays "unknown".
    expect(findCachedModel(cache, " deepseek-v4.1-flash ")?.contextWindow).toBe(1_000_000);
    expect(findCachedModel(cache, "\tDeepSeek-V4.1-Flash\n")?.contextWindow).toBe(1_000_000);
    expect(findCachedModel(cache, "  plain  ")?.contextWindow).toBe(32_000);
    expect(findCachedModel(cache, " QWEN/QWEN3-CODER ")?.contextWindow).toBe(262_144);
    expect(findCachedModel(cache, "  ")).toBeUndefined();
  });
});

// =====================================================================================================================
describe("L2 format and framing", () => {
  test("routeInput takes /context, its one token, and nothing longer", () => {
    expect(routeInput("/context", false)).toEqual({ kind: "command", name: "context", args: "" });
    expect(routeInput("/context 1m", false)).toEqual({ kind: "command", name: "context", args: "1m" });
    expect(routeInput("/context auto", false)).toEqual({ kind: "command", name: "context", args: "auto" });
    expect(routeInput("/context 128k", true)).toEqual({ kind: "command", name: "context", args: "128k" }); // commands parse while busy
    expect(routeInput("/context is big", false)).toEqual({ kind: "prompt", text: "/context is big" });
    expect(routeInput("/context is big", true)).toEqual({ kind: "steer", text: "/context is big" });
    expect(routeInput("/contextx", false)).toEqual({ kind: "prompt", text: "/contextx" });
  });

  test("the status meter renders k and M and keeps the 75/90 tone thresholds", () => {
    const status = (used: number, limit: number, color = false) =>
      initEditor() &&
      renderBar(initEditor(), {
        cols: 80,
        rows: 20,
        busy: false,
        frame: 0,
        model: "m",
        cwd: "/p",
        context: { used, limit },
        color,
      }).lines.at(-1)!;
    expect(plain(status(12_000, 1_000_000))).toBe("m · /p · 12k/1M (1%)");
    expect(plain(status(900_000, 1_000_000))).toBe("m · /p · 900k/1M (90%)");
    const saved = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      expect(status(900_000, 1_000_000, true)).toContain("\x1b[38;5;203m900k/1M (90%)"); // error at 90%
      expect(status(750_000, 1_000_000, true)).toContain("\x1b[38;5;220m750k/1M (75%)"); // warn at 75%
    } finally {
      if (saved !== undefined) process.env.NO_COLOR = saved;
    }
  });

  test("a router that sends several context fields gets the first in priority order", async () => {
    const url = serve(() =>
      Response.json({
        data: [
          { id: "both", max_model_len: 32_768, context_length: 1_000_000, top_provider: { context_length: 7 } },
          { id: "nested", top_provider: { context_length: 128_000 }, limits: { context: 64_000 } },
        ],
      }),
    );
    expect((await listModels({ baseUrl: url })).map((m) => m.contextWindow)).toEqual([1_000_000, 128_000]);
  });

  test("line mode lists every model with its context badge, and models without one stay plain", async () => {
    const url = serve((req) => {
      if (req.method === "GET")
        return Response.json({
          data: [{ id: "small", context_length: 32_000 }, { id: "big", context_length: 1_000_000 }, { id: "plain" }],
        });
      return sse({ text: "ok" });
    });
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "small" }));
    await s.waitFor(/xlr · /);
    await s.sendFor("/model", /use \/model <name> to select/);
    expect(s.out).toContain("1. small (32k)");
    expect(s.out).toContain("2. big (1M)");
    expect(s.out).toContain("3. plain\n");
    expect(s.out).not.toContain("plain (");
    expect(await s.exit()).toBe(0);
  }, 25_000);

  test("TUI picker labels carry the context badge, and the selection resolves the router's limit", async () => {
    const url = serve((req) => {
      if (req.method === "GET")
        return Response.json({
          data: [{ id: "small", context_length: 32_000 }, { id: "big", context_length: 1_000_000 }, { id: "plain" }],
        });
      return sse({ text: "ok" });
    });
    const s = tty(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "small" }));
    await s.wait(/small · /);
    await s.type("/model\r");
    await s.wait(/Select model \(3\)/);
    expect(s.raw()).toContain("small (32k)");
    expect(s.raw()).toContain("big (1M)");
    expect(s.raw()).toContain("plain");
    expect(s.raw()).not.toContain("plain (");
    await s.type("BIG");
    await s.wait(/Select model \(1\/3\) · filter: BIG/);
    await s.type("\r");
    await s.wait(/model: big \(context: 1M router\)/);
    await s.wait(/big · /); // the status row carries the new model
    expect(parseEnv(readFileSync(join(cfgDir, ".env"), "utf8")).MODEL).toBe("big");
    expect(await s.exit()).toBe(0);
  }, 30_000);
});

// =====================================================================================================================
describe("L2 provider switch keeps the live context", () => {
  test("a switch in auto mode prints the NEW router's window at once, not the 128k default", async () => {
    const entry = privateInstall();
    const a = serve((req) => {
      if (req.method === "GET") return new Response("nope", { status: 500 }); // router A cannot list: the session starts on the default
      return sse({ text: "alpha" });
    });
    const b = serve((req) => {
      if (req.method === "GET")
        return Response.json({ data: [{ id: "deepseek/deepseek-v4.1-flash", context_length: 1_000_000 }] });
      return sse({ text: "beta" });
    });
    writeStore([
      { name: "alpha", baseUrl: a, apiKey: "k-alpha", model: "model-a" },
      // The profile saved the SHORT id the user pasted; the router lists it with its vendor prefix. The suffix match makes
      // the switch line carry the router's 1M without a hardcoded model table.
      { name: "beta", baseUrl: b, apiKey: "k-beta", model: "deepseek-v4.1-flash" },
    ]);
    const s = line(undefined, {}, entry);
    await s.waitFor(/provider: alpha/);
    await s.sendFor(
      "/providers use beta",
      /provider: beta \(localhost:\d+\) · model: deepseek-v4\.1-flash \(context: 1M router\)/,
    );
    // The line and the status snapshot agree, and the switch never printed the placeholder ceiling.
    await s.sendFor("/context", /limit: 1000000 \(router\)/);
    expect(s.out).not.toMatch(/provider: beta[^\n]*128k/);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("a pinned limit still asks no /models on a switch: env and manual both survive", async () => {
    let modelsBeta = 0;
    const a = serve((req) => {
      if (req.method === "GET") return Response.json({ data: [{ id: "model-a", context_length: 200_000 }] });
      return sse({ text: "alpha" });
    });
    const b = serve((req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        modelsBeta++;
        return Response.json({ data: [{ id: "model-b", context_length: 64_000 }] });
      }
      return sse({ text: "beta" });
    });
    writeStore([
      { name: "alpha", baseUrl: a, apiKey: "k-alpha", model: "model-a" },
      { name: "beta", baseUrl: b, apiKey: "k-beta", model: "model-b" },
    ]);
    const s = line(undefined, {}, privateInstall({ CONTEXT_WINDOW: "32000" }));
    await s.waitFor(/provider: alpha/);
    await s.sendFor("/context", /limit: 32000 \(env\)/);
    await s.sendFor("/providers use beta", /provider: beta[^\n]*\(context: 32k env\)/);
    await Bun.sleep(400); // a wrong implementation would fire the lookup here
    expect(modelsBeta).toBe(0);
    await s.sendFor("/context", /limit: 32000 \(env\)/);
    // A manual pin behaves the same: no list for the new router, and the ceiling does not move.
    await s.sendFor("/context 24k", /context: 24k \(manual\)/);
    await s.sendFor("/providers use alpha", /provider: alpha[^\n]*\(context: 24k manual\)/);
    await Bun.sleep(400);
    await s.sendFor("/context", /limit: 24000 \(manual\)/);
    expect(await s.exit()).toBe(0);
  }, 30_000);
});

// =====================================================================================================================
describe("L3 errors and recovery", () => {
  test("extractContextWindow skips every invalid value and falls through to the next field", () => {
    const invalid: unknown[] = [
      0,
      -1,
      128.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "128000",
      true,
      null,
      {},
      [],
      Number.MAX_SAFE_INTEGER + 1,
    ];
    for (const v of invalid) {
      expect(extractContextWindow({ context_length: v })).toBeUndefined();
      expect(extractContextWindow({ context_length: v, max_model_len: 32_000 })).toBe(32_000);
      expect(extractContextWindow({ limits: { context: v }, meta: { n_ctx_train: 8_192 } })).toBe(8_192); // nested fields too
    }
    expect(extractContextWindow({ top_provider: "x", limits: 7, meta: [] })).toBeUndefined();
    expect(extractContextWindow("git-model-v1")).toBeUndefined();
  });

  test("parseContextWindow rejects everything that is not a positive limit", () => {
    for (const bad of [
      "",
      " ",
      "0",
      "0k",
      "0m",
      "-100",
      "-1k",
      "abc",
      "1e6",
      "128gb",
      "1.2.3m",
      "128.5",
      "k",
      "m",
      ".5m",
      "1 m",
      "12,000",
      "128k5",
    ]) {
      expect(parseContextWindow(bad)).toBeNull();
    }
  });

  test("/context with an invalid limit keeps the previous limit and source, and never echoes a raw control byte", async () => {
    const url = serve((req) => (req.method === "GET" ? Response.json({ data: [] }) : sse({ text: "ok" })));
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "m" }));
    await s.waitFor(/xlr · /);
    await s.sendFor("/context 64k", /context: 64k \(manual\)/);
    // A bidi override in the rejected value: it reaches the line as typed (no ESC framing to lose) and is echoed escaped.
    await s.sendFor(
      "/context 12x\u202e",
      /context: invalid limit "12x\\u\{202e\}" \(use a positive integer, e\.g\. 128000, 128k, 1m, or "auto"\)/,
    );
    expect(s.out).not.toContain("\u202e");
    await s.sendFor("/context 0", /context: invalid limit "0"/);
    await s.sendFor("/context", /limit: 64000 \(manual\)/);
    expect(await s.exit()).toBe(0);
  }, 25_000);

  for (const [label, handler] of [
    ["HTTP 500", () => new Response("nope", { status: 500 })],
    ["invalid JSON", () => new Response("{ nope", { headers: { "content-type": "application/json" } })],
    ["a missing model list", () => Response.json({ models: [] })],
  ] as const) {
    test(`a background /models that fails (${label}) is silent and leaves 128k (default)`, async () => {
      const url = serve((req) => (req.method === "GET" ? handler() : sse({ text: "ok" })));
      const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "m" }));
      await s.waitFor(/xlr · /);
      await s.sendFor("/context", /limit: 128000 \(default\)/);
      await Bun.sleep(250); // let a late failure print if it ever would
      expect(s.out).not.toContain("model list failed");
      expect(s.err).not.toContain("Error");
      expect(await s.exit()).toBe(0);
    }, 25_000);
  }

  test("a background /models that times out is silent too", async () => {
    const url = serve(async (req) => {
      if (req.method === "GET") {
        await Bun.sleep(600);
        return Response.json({ data: [{ id: "slow", context_length: 1_000_000 }] });
      }
      return sse({ text: "ok" });
    });
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "slow", CONNECT_TIMEOUT_MS: "80" }));
    await s.waitFor(/xlr · /);
    await s.sendFor("/context", /limit: 128000 \(default\)/);
    await Bun.sleep(700); // past the point where the slow answer arrives
    expect(s.out).not.toContain("model list failed");
    expect(s.out).not.toContain("(router)");
    expect(await s.exit()).toBe(0);
  }, 25_000);

  test("/context auto after a failed /models prints one warning and falls back to 128k (default)", async () => {
    const url = serve((req) => (req.method === "GET" ? new Response("nope", { status: 500 }) : sse({ text: "ok" })));
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "m" }));
    await s.waitFor(/xlr · /);
    const from = s.out.length; // both lines belong to this one command: the warning, then the fallback
    await s.sendFor("/context auto", /model list failed: HTTP 500: nope \(current: m\)/);
    await s.waitFor(/context: 128k \(default\)/);
    expect(s.out.slice(from)).toContain("context: 128k (default)");
    expect(await s.exit()).toBe(0);
  }, 25_000);

  for (const status of [401, 403] as const) {
    test(`a switch whose /models is refused with HTTP ${status} warns once, keeps 128k, and never leaks the key`, async () => {
      const key = "sk-SECRET-SWITCH-0123456789";
      const entry = privateInstall();
      const a = serve((req) =>
        req.method === "GET"
          ? Response.json({ data: [{ id: "model-a", context_length: 200_000 }] })
          : sse({ text: "alpha" }),
      );
      const b = serve((req) =>
        req.method === "GET"
          ? new Response("bad key", { status }) // the body must not reach the warning either
          : sse({ text: "beta" }),
      );
      writeStore([
        { name: "alpha", baseUrl: a, apiKey: "k-alpha", model: "model-a" },
        { name: "beta", baseUrl: b, apiKey: key, model: "model-b" },
      ]);
      const s = line(undefined, {}, entry);
      await s.waitFor(/provider: alpha/);
      const from = s.out.length;
      const warning = new RegExp(
        `⚠ model list refused \\(HTTP ${status}\\): check this provider's key and auth header`,
      );
      await s.sendFor("/providers use beta", warning);
      // One line, then the switch line on the honest default (the router's window is unknown).
      await s.waitFor(/provider: beta[^\n]*\(context: 128k default\)/);
      expect(s.out.slice(from).match(/model list refused/g)).toHaveLength(1);
      expect(s.out).not.toContain(key);
      expect(s.out).not.toContain("bad key"); // the HTTP body is never echoed
      expect(s.err).not.toContain(key);
      await s.sendFor("/context", /limit: 128000 \(default\)/);
      expect(await s.exit()).toBe(0);
    }, 30_000);
  }
  // Startup goes through loadContextInBackground, not the switch path: a refused key must still be named there (the same
  // shared helper), while every OTHER failure of the startup lookup keeps its silence — a router that answers 500 or invalid
  // JSON says nothing on the header's row.
  for (const status of [401, 403, 500] as const) {
    test(`a startup /models answered HTTP ${status} warns only for a refusal, keeps 128k, and never leaks the key`, async () => {
      const key = "sk-SECRET-STARTUP-0123456789";
      const url = serve((req) =>
        req.method === "GET" ? new Response("bad key: secret body", { status }) : sse({ text: "ok" }),
      );
      const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: key, MODEL: "m" }));
      await s.waitFor(/xlr · /);
      const refused = status === 401 || status === 403;
      if (refused)
        await s.waitFor(
          new RegExp(`⚠ model list refused \\(HTTP ${status}\\): check this provider's key and auth header`),
        );
      else await Bun.sleep(400); // give a wrong implementation the time to print
      expect(s.out.match(/model list refused/g) ?? []).toHaveLength(refused ? 1 : 0);
      expect(s.out).not.toContain(key); // only the status code travels, never the key or the response body
      expect(s.out).not.toContain("bad key: secret body");
      expect(s.err).not.toContain(key);
      await s.sendFor("/context", /limit: 128000 \(default\)/); // the session lives, on the honest default
      expect(await s.exit()).toBe(0);
    }, 30_000);
  }
});

// =====================================================================================================================
describe("L4 real-world edges", () => {
  test("startup in auto mode never waits for /models: the bar is up first, then the meter becomes 1M (router)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let models = 0;
    const url = serve(async (req) => {
      if (req.method === "GET") {
        models++;
        await gate;
        return Response.json({ data: [{ id: "big-1m", context_length: 1_000_000 }] });
      }
      return sse({ text: "ok" });
    });
    const s = tty(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "big-1m" }));
    await s.wait(/xlr · /); // the header is drawn while the list request is still open
    await s.wait(/\/128k \(\d+%\)/); // the default is the starting point
    release();
    await s.wait(/\/1M \(\d+%\)/); // the background answer moved the ceiling and the meter
    expect(models).toBe(1);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("CONTEXT_WINDOW in .env pins the limit: no background /models at startup, and /model cannot move it", async () => {
    let models = 0;
    const url = serve((req) => {
      if (req.method === "GET") {
        models++;
        return Response.json({
          data: [
            { id: "big-1m", context_length: 1_000_000 },
            { id: "small", context_length: 32_000 },
          ],
        });
      }
      return sse({ text: "ok" });
    });
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "big-1m", CONTEXT_WINDOW: "64000" }));
    await s.waitFor(/xlr · /);
    await s.sendFor("/context", /limit: 64000 \(env\)/);
    await s.sendFor("/model small", /model: small \(context: 64k env\)/);
    await Bun.sleep(250);
    expect(models).toBe(0); // no lookup was made, not even for the new model: env outranks the router
    await s.sendFor("/context", /limit: 64000 \(env\)/);
    expect(await s.exit()).toBe(0);
  }, 25_000);

  test("a slow startup /models that lands after /context 256k fills the cache but never clobbers the override", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let answered!: () => void;
    const served = new Promise<void>((r) => (answered = r));
    let models = 0;
    const url = serve(async (req) => {
      if (req.method === "GET") {
        models++;
        if (models === 1) await gate;
        answered();
        return Response.json({ data: [{ id: "m", context_length: 1_000_000 }] });
      }
      return sse({ text: "ok" });
    });
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "m" }));
    await s.waitFor(/xlr · /);
    await s.sendFor("/context 256k", /context: 256k \(manual\)/);
    release();
    await served; // the late answer is on its way back
    await Bun.sleep(300);
    await s.sendFor("/context", /limit: 256000 \(manual\)/); // the user's override survives the late answer
    await s.sendFor("/context auto", /context: 1M \(router\)/); // ...and the cache it filled is still there
    expect(models).toBe(1); // /context auto read the cache instead of asking again
    expect(await s.exit()).toBe(0);
  }, 25_000);

  // Linux only: Bun's macOS reader never sees EOF after the last FIFO writer closes (oven-sh/bun#30520, #37823), so
  // the blocked-save handshake below hangs there. The race itself is platform-independent; this test proves it where the
  // FIFO timing can be pinned exactly.
  testOn(
    ["linux"],
    "a startup /models answer that lands during /model's save still applies the router limit",
    async () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let models = 0;
      const url = serve(async (req) => {
        if (req.method === "GET") {
          models++;
          await gate;
          return Response.json({
            data: [
              { id: "a", context_length: 1_000_000 },
              { id: "b", context_length: 32_000 },
            ],
          });
        }
        return sse({ text: "ok" });
      });
      const file = writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "a" });
      const cfgText = readFileSync(file, "utf8");
      const s = line(file);
      await s.waitFor(/xlr · /);
      for (const t0 = Date.now(); models === 0; await Bun.sleep(10))
        if (Date.now() - t0 > 10_000) throw new Error("the startup lookup never reached the router");
      // Replace the config with a FIFO: /model's save blocks reading it, and that blocked read is exactly the I/O window in
      // which the startup /models answer arrives. Its contextGen is stale, so it fills modelCache but applies nothing.
      rmSync(file);
      const mk = Bun.spawnSync(["mkfifo", file]);
      expect(mk.exitCode).toBe(0);
      let fd = -1;
      try {
        s.send("/model b");
        // A non-blocking writer opens only after saveModelToEnv has opened the FIFO for reading: the race window is open now.
        for (const t0 = Date.now(); ; await Bun.sleep(10)) {
          try {
            fd = openSync(file, constants.O_WRONLY | constants.O_NONBLOCK);
            break;
          } catch (e: any) {
            if (e?.code !== "ENXIO" && e?.code !== "ENOENT") throw e;
            if (Date.now() - t0 > 10_000) throw new Error("saveModelToEnv never opened the config FIFO");
          }
        }
        release(); // the startup answer lands while the save still awaits its config read
        await Bun.sleep(600); // parsed, modelCache filled; the stale generation means applyContext was skipped
        writeSync(fd, cfgText); // let the save finish: /model resumes with the cache already warm
        closeSync(fd);
        fd = -1;
        await s.waitFor(/model: b \(context: 32k router\)/);
        await s.sendFor("/context", /limit: 32000 \(router\)/);
        expect(parseEnv(readFileSync(file, "utf8")).MODEL).toBe("b");
        expect(await s.exit()).toBe(0);
      } finally {
        if (fd >= 0)
          try {
            closeSync(fd);
          } catch {}
      }
    },
    {
      timeout: 30_000,
      reason:
        "Linux FIFO timing fixture; Bun's macOS FIFO reader never sees EOF (oven-sh/bun#30520, #37823) and Windows has no FIFO",
    },
  );

  test("a slow startup /models that lands after /model b leaves the user's model and limit alone", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let answered!: () => void;
    const served = new Promise<void>((r) => (answered = r));
    let models = 0;
    const url = serve(async (req) => {
      if (req.method === "GET") {
        models++;
        if (models === 1) await gate; // the startup lookup only
        answered();
        return Response.json({
          data: [
            { id: "a", context_length: 1_000_000 },
            { id: "b", context_length: 32_000 },
          ],
        });
      }
      return sse({ text: "ok" });
    });
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "a" }));
    await s.waitFor(/xlr · /);
    // The first model call reads the cache and fires its own lookup: the printed line shows the default for now.
    await s.sendFor("/model b", /model: b \(context: 128k default\)/);
    await s.pollContext(/limit: 32000 \(router\)/); // the /model lookup filled the cache for b
    release(); // now the startup answer for `a` arrives late
    await served;
    await Bun.sleep(300);
    await s.sendFor("/context", /limit: 32000 \(router\)/); // still b's limit, never a's 1M
    expect(parseEnv(readFileSync(join(cfgDir, ".env"), "utf8")).MODEL).toBe("b");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("switching from a 1M model to a 32k one moves the tracker and the bar meter at once", async () => {
    const url = serve((req) => {
      if (req.method === "GET")
        return Response.json({
          data: [
            { id: "big", context_length: 1_000_000 },
            { id: "small", context_length: 32_000 },
          ],
        });
      return sse({ text: "ok" });
    });
    const s = tty(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "big" }));
    await s.wait(/\/1M \(\d+%\)/);
    await s.type("/model small\r");
    await s.wait(/model: small \(context: 32k router\)/);
    await s.wait(/\/32k \(\d+%\)/);
    await s.type("/context\r");
    await s.wait(/limit: 32000 \(router\)/);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("/context 500k stays pinned across /model switches until /context auto restores the router", async () => {
    const url = serve((req) => {
      if (req.method === "GET")
        return Response.json({
          data: [
            { id: "a", context_length: 1_000_000 },
            { id: "b", context_length: 32_000 },
          ],
        });
      return sse({ text: "ok" });
    });
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "a" }));
    await s.waitFor(/xlr · /);
    await s.pollContext(/limit: 1000000 \(router\)/);
    await s.sendFor("/context 500k", /context: 500k \(manual\)/);
    await s.sendFor("/model b", /model: b \(context: 500k manual\)/);
    await s.sendFor("/context", /limit: 500000 \(manual\)/);
    await s.sendFor("/context auto", /context: 32k \(router\)/);
    expect(await s.exit()).toBe(0);
  }, 25_000);

  test("/context auto after an env override is session-only: the .env keeps CONTEXT_WINDOW", async () => {
    const url = serve((req) => {
      if (req.method === "GET")
        return Response.json({
          data: [
            { id: "a", context_length: 1_000_000 },
            { id: "b", context_length: 32_000 },
          ],
        });
      return sse({ text: "ok" });
    });
    const file = writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "a", CONTEXT_WINDOW: "64000" });
    const s = line(file);
    await s.waitFor(/xlr · /);
    await s.sendFor("/context", /limit: 64000 \(env\)/);
    await s.sendFor("/context auto", /context: 1M \(router\)/); // still on model a; the fetch ran and the env pin is gone
    expect(parseEnv(readFileSync(file, "utf8")).CONTEXT_WINDOW).toBe("64000"); // the session override never touches .env
    expect(await s.exit()).toBe(0);
  }, 25_000);

  test("a hanging /models never delays a clean exit", async () => {
    const url = serve(async (req) => {
      if (req.method === "GET") {
        await new Promise(() => {});
      } // never answers
      return sse({ text: "ok" });
    });
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "m" }));
    await s.waitFor(/xlr · /);
    expect(await s.exit()).toBe(0);
  }, 25_000);

  test("the router's window is what beforeModelCall measures: the 8k model compacts at its own line, the 128k default would not", async () => {
    // Contract update (plan-context-resilience §1): nothing is pruned below the compaction line any more, so the prefix stays
    // byte-identical for the router's KV cache; the compaction at 80% of the ROUTER's 8k window (6400) is what proves the
    // active limit is the model's, not the 128k default (which would never reach its own line here).
    writeFileSync(join(dir, "big.txt"), "x".repeat(5_000));
    const bodies: any[] = [];
    let n = 0;
    const url = serve(async (req) => {
      if (req.method === "GET") return Response.json({ data: [{ id: "tiny", context_length: 8_000 }] });
      const body = await req.json();
      bodies.push(body);
      n++;
      if (n === 1) return sse({ tool: { name: "read", args: { path: "big.txt" } } });
      if (n === 2) return sse({ text: "done", usage: { prompt_tokens: 5_000, completion_tokens: 10 } }); // 63% of 8k: below the line
      if (n === 3) return sse({ text: "## Goal & Invariants\n- read the big file" }); // the compaction call
      return sse({ text: "after compaction" });
    });
    const s = line(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "tiny" }));
    await s.waitFor(/xlr · /);
    await s.pollContext(/limit: 8000 \(router\)/); // the background lookup landed
    await s.sendFor("run it", /done/);
    expect(s.out).not.toContain("pruned context"); // 63% of the router's window rewrites nothing
    await s.sendFor("a".repeat(7_000), /compacted context:/); // 5000 + 7000 chars of new text is over 6400
    expect(s.out).not.toContain("pruned context");
    // The request after the compaction carries the summary, and the run continues on the compacted history.
    await s.waitFor(/after compaction/);
    expect(JSON.stringify(bodies.at(-1))).toContain("[Context summary from earlier turns]");
    await s.sendFor("/context", /\/8k \(\d+%\) · limit: 8000 \(router\)/); // no cap: the window is below 250k
    expect(s.out).not.toContain("cap:");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("while a turn runs, /context reports the meter and /context auto never lists models", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let models = 0;
    const url = serve(async (req) => {
      if (req.method === "GET") {
        models++;
        await new Promise(() => {});
      } // the cache never warms
      await req.json();
      const body = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "finished" } }] })}\n\ndata: [DONE]\n\n`;
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(c) {
            await gate;
            c.enqueue(enc.encode(body));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    const s = tty(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "m" }));
    await s.wait(/\/128k \(\d+%\)/);
    for (const t0 = Date.now(); models === 0; await Bun.sleep(25))
      if (Date.now() - t0 > 10_000) throw new Error("the startup lookup never reached the router");
    await s.type("go\r");
    await s.wait(/Thinking/);
    await s.type("/context\r");
    await s.wait(/context: [\d.]+k?\/128k \(\d+%\) · limit: 128000 \(default\)/);
    await s.type("/context auto\r");
    await s.wait(/context: 128k \(default; model metadata unavailable while busy\)/);
    expect(models).toBe(1); // only the startup lookup; the busy /context auto made no request
    open();
    await s.wait(/finished/);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("/clear keeps the context meter on the current limit instead of dropping the badge", async () => {
    const url = serve((req) => {
      if (req.method === "GET") return Response.json({ data: [{ id: "big-1m", context_length: 1_000_000 }] });
      return sse({ text: "ok" });
    });
    const s = tty(writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "big-1m" }));
    await s.wait(/\/1M \(\d+%\)/); // the router's window is live on the bar
    await s.type("hello\r");
    await s.wait(/ok/);
    await s.type("/clear\r");
    await s.wait(/cleared: started new session/);
    // The badge stays on the router's ceiling after the history is gone (the fixed system prompt is still counted, so this is
    // a small used count, never the missing badge the old `setContext(undefined)` left behind).
    const after = plain(s.raw()).slice(plain(s.raw()).lastIndexOf("cleared: started new session"));
    await s.wait(new RegExp(`${after.includes("/1M (") ? "" : "(?!x)x"}`)); // the slice already proves the redraw raced nothing
    expect(after).toMatch(/\/1M \(\d+%\)/);
    await s.type("/context\r");
    await s.wait(/context: [\d.]+k?\/1M \(\d+%\) · limit: 1000000 \(router\)/);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("Ctrl+C while a switch waits on a slow /models cancels that fetch alone: 128k default, and the session lives on", async () => {
    let bModels = 0;
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let bAborted = false;
    const entry = privateInstall();
    const a = serve((req) =>
      req.method === "GET"
        ? Response.json({ data: [{ id: "model-a", context_length: 200_000 }] })
        : sse({ text: "alpha" }),
    );
    const b = serve((req) => {
      if (req.method !== "GET") return sse({ text: "beta" });
      bModels++;
      // The hanging list is what Ctrl+C must cancel: when the fetch is aborted the request's own signal fires.
      req.signal.addEventListener("abort", () => {
        bAborted = true;
        release();
      });
      return gate.then(() => Response.json({ data: [{ id: "model-b", context_length: 64_000 }] }));
    });
    writeStore([
      { name: "alpha", baseUrl: a, apiKey: "k-alpha", model: "model-a" },
      { name: "beta", baseUrl: b, apiKey: "k-beta", model: "model-b" },
    ]);
    const s = tty(undefined, { entry });
    await s.wait(/model-a · /); // the status row: alpha is live
    await s.type("/providers use beta\r");
    for (const t0 = Date.now(); bModels === 0; await Bun.sleep(25))
      if (Date.now() - t0 > 10_000) throw new Error(`beta never asked for its models; raw:\n${plain(s.raw())}`);
    await s.type("\x03"); // Ctrl+C is a raw byte in the bar: it must cancel the /models fetch, never call shutdown
    await s.wait(/provider: beta[^\n]*\(context: 128k default\)/); // the switch line, on the honest default
    const afterSwitch = s.raw().length; // the spinner is expected BEFORE this point (the lookup was in flight)
    for (const t0 = Date.now(); !bAborted; await Bun.sleep(25))
      if (Date.now() - t0 > 10_000) throw new Error(`the /models fetch was never cancelled; raw:\n${plain(s.raw())}`);
    expect(s.proc.exitCode).toBeNull(); // the session is alive: Ctrl+C did not shut it down
    // ...and it still answers commands, still on the default ceiling (the aborted list filled no cache entry).
    await s.type("/context\r");
    await s.wait(/context: [\d.]+k?\/128k \(\d+%\) · limit: 128000 \(default\)/);
    // The bar is idle again: the spinner row and the switch's busy flag were restored in the finally, so a command that
    // refuses while busy (/providers) runs, and no "Loading models" activity row is redrawn after the cancellation.
    await s.type("/providers list\r");
    await s.wait(/▸ beta · /);
    expect(plain(s.raw().slice(afterSwitch))).not.toContain("Loading models");
    await s.type("/exit\r");
    expect(await Promise.race([s.proc.exited, Bun.sleep(10_000).then(() => "hung" as const)])).toBe(0);
    expect(bModels).toBe(1); // one lookup, cancelled: nothing retried behind the user's back
    expect(plain(s.raw())).not.toContain("model list failed");
  }, 45_000);
});

// =====================================================================================================================
describe("L4 key input hygiene", () => {
  // The `xlr providers add` CLI, run against the isolated HOME so the store it writes is the test's own.
  const runCli = async (args: string[], input = "") => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "providers", ...args], {
      cwd: dir,
      env: { ...osEnv(), NO_COLOR: "1" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    let out = "";
    let err = "";
    const dec = new TextDecoder();
    (async () => {
      for await (const c of proc.stdout as any) out += dec.decode(c, { stream: true });
    })();
    (async () => {
      for await (const c of proc.stderr as any) err += dec.decode(c, { stream: true });
    })();
    if (input) {
      proc.stdin.write(input);
      proc.stdin.flush();
    }
    proc.stdin.end();
    const code = await Promise.race([proc.exited, Bun.sleep(15_000).then(() => "hung" as const)]);
    if (code === "hung") throw new Error(`xlr providers ${args.join(" ")} hung; stdout:\n${out}\nstderr:\n${err}`);
    return { code, out, err };
  };

  test("a pasted key loses its stray blanks at the wizard, and the wire carries the trimmed value", async () => {
    // The wizard's masked prompt under a PTY: type the key with a leading and a trailing space, exactly like a paste.
    const c = ttyCli();
    await c.wait(/preset or name/);
    await c.type("custom\r");
    await c.wait(/base URL:/);
    await c.type("https://api.example.com/v1\r");
    await c.wait(/name \[/);
    await c.type("pasted\r");
    await c.wait(/API key \(hidden/);
    await c.type("  sk-PASTED-KEY-123  ");
    await c.type("\r");
    await c.wait(/advanced options/);
    await c.type("\r");
    await c.wait(/choice \[1\]/);
    await c.type("2\r");
    await c.wait(/model ID:/);
    await c.type("demo-a\r");
    await c.wait(/Auto-refresh model list/);
    await c.type("\r");
    await c.wait(/save provider "pasted"/);
    await c.type("y\r");
    expect(await c.done()).toBe(0);
    expect(readFileSync(join(isoHome, ".xlr", "providers.json"), "utf8")).toContain('"apiKey": "sk-PASTED-KEY-123"');
  }, 60_000);

  test("`--key` is trimmed at the boundary too, and a blank one means no key", async () => {
    const added = await runCli([
      "add",
      "flaggy",
      "--url",
      "https://api.example.com/v1",
      "--key",
      "  sk-FLAG-KEY-456  ",
    ]);
    expect(added.code).toBe(0);
    const stored = JSON.parse(readFileSync(join(isoHome, ".xlr", "providers.json"), "utf8"));
    expect(stored.providers[0]).toMatchObject({ name: "flaggy", apiKey: "sk-FLAG-KEY-456" });
    // A key that is nothing but blanks is the "no key" case, not a header of spaces.
    const edited = await runCli(["edit", "flaggy", "--key", "   "]);
    expect(edited.code).toBe(0);
    expect(JSON.parse(readFileSync(join(isoHome, ".xlr", "providers.json"), "utf8")).providers[0].apiKey).toBe("");
  }, 60_000);
});
