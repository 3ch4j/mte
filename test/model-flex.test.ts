// Flex-model tests: load every model from the router and choose/change one inside the CLI.
// Levels (CLAUDE.md): L1 contract → L2 format/framing → L3 errors → L4 real-world edges.
// Every network test uses a local `Bun.serve` fake; no real router is called.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { loadConfig, saveModelToEnv } from "../src/index.ts";
import { createProvider, listModels, type Message, modelsUrl } from "../src/provider.ts";
import { initEditor, parseKeys, renderBar } from "../src/term.ts";
import { testOn } from "./platform.ts";

const ENTRY = `${process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`}/src/index.ts`;
const POSIX = process.platform !== "win32";
const isRoot = POSIX && typeof process.getuid === "function" && process.getuid() === 0;
const plain = (s: string) => Bun.stripANSI(s);

let dir: string;
let cfgDir: string;
let isoHome: string;
const procs: { kill(): void; exited: Promise<number> }[] = [];
const servers: { stop(force?: boolean): void }[] = [];

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "flex-")));
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "flex-cfg-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "flex-home-")));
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
});

const osEnv = () => {
  const env: Record<string, string> = { TERM: "xterm-256color", HOME: isoHome, USERPROFILE: isoHome };
  for (const k of ["PATH", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  return env;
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

// A fake router that answers /models and /chat/completions; `calls` counts chat requests only.
function router(models: { id: string; owned_by?: string }[], o: { text?: string; chatStatus?: number } = {}) {
  const calls: any[] = [];
  const url = serve(async (req) => {
    const u = new URL(req.url);
    if (req.method === "GET" && u.pathname.endsWith("/models")) return Response.json({ data: models });
    calls.push(await req.json());
    if (o.chatStatus) return new Response("boom", { status: o.chatStatus });
    const body = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: o.text ?? "ok" } }] })}\n\ndata: [DONE]\n\n`;
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  return { url, calls };
}

// ---------- line mode: stdin/stdout pipes, the real entry point ----------
function line(cfgFile: string, extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", cfgFile], {
    cwd: dir,
    env: { ...osEnv(), NO_COLOR: "1", ...extraEnv },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  let out = "";
  const dec = new TextDecoder();
  (async () => {
    for await (const c of proc.stdout as any) out += dec.decode(c);
  })();
  (async () => {
    for await (const c of proc.stderr as any) out += dec.decode(c);
  })();
  const waitFor = async (re: RegExp, ms = 10_000) => {
    for (const t0 = Date.now(); !re.test(out); await Bun.sleep(25))
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output so far:\n${out}`);
  };
  return {
    proc,
    waitFor,
    get out() {
      return out;
    },
    send: (s: string) => {
      proc.stdin.write(`${s}\n`);
      proc.stdin.flush();
    },
    exit: async () => {
      proc.stdin.write("/exit\n");
      proc.stdin.flush();
      return Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung")]);
    },
  };
}

// ---------- a real PTY: the real entry point under a terminal ----------
function tty(cfgFile: string, o: { cols?: number; rows?: number } = {}) {
  const cols = o.cols ?? 100,
    rows = o.rows ?? 24;
  let raw = "";
  const dec = new TextDecoder();
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", cfgFile], {
    cwd: dir,
    env: { ...osEnv(), NO_COLOR: "1", ...{} },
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
  const waitFor = async (pred: () => boolean, what: string, ms = 12_000) => {
    for (const t0 = Date.now(); !pred(); await Bun.sleep(25))
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}; raw:\n${plain(raw)}`);
  };
  return {
    proc,
    type,
    raw: () => raw,
    wait: (re: RegExp, ms?: number) => waitFor(() => re.test(raw), String(re), ms),
    exit: async () => {
      await type("/exit\r");
      return Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung")]);
    },
  };
}

// =====================================================================================================================
describe("L1 contract basics", () => {
  test("modelsUrl and listModels: GET /models, Accept JSON, Bearer key, OpenAI shape and a plain array", async () => {
    expect(modelsUrl("http://h/v1")).toBe("http://h/v1/models");
    let seen: Headers | undefined;
    let method = "";
    const url = serve((req) => {
      seen = req.headers;
      method = req.method;
      return Response.json({
        data: [{ id: "alpha", owned_by: "acme" }, { id: "beta" }, { owned_by: "no-id" }, { id: "" }],
      });
    });
    const models = await listModels({ baseUrl: url, apiKey: "sk-list" });
    expect(method).toBe("GET");
    expect(seen?.get("accept")).toBe("application/json");
    expect(seen?.get("authorization")).toBe("Bearer sk-list");
    expect(models).toEqual([{ id: "alpha", ownedBy: "acme" }, { id: "beta" }]);

    let noKeyAuth: string | null = "unset";
    const plainArray = serve((req) => {
      noKeyAuth = req.headers.get("authorization");
      return Response.json([{ id: "one" }, { id: "two", owned_by: "x" }]);
    });
    expect(await listModels({ baseUrl: plainArray })).toEqual([{ id: "one" }, { id: "two", ownedBy: "x" }]);
    expect(noKeyAuth).toBeNull(); // no key: no Authorization header at all
  });

  test("loadConfig: MODEL is optional; a blank model is kept as an empty string, not an error", () => {
    const base = { OPENAI_BASE_URL: "http://localhost:1/v1", OPENAI_API_KEY: "" };
    expect(loadConfig(base).model).toBe("");
    expect(loadConfig({ ...base, MODEL: "   " }).model).toBe("");
    expect(loadConfig({ ...base, MODEL: " m " }).model).toBe("m");
  });

  test("--setup asks only three questions (URL, key, Tavily) and leaves no MODEL line behind", async () => {
    const file = join(cfgDir, "new.env");
    const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--setup", "--config", file], {
      cwd: dir,
      env: { ...osEnv(), NO_COLOR: "1" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);
    let out = "";
    const dec = new TextDecoder();
    (async () => {
      for await (const c of proc.stdout as any) out += dec.decode(c);
    })();
    const wait = async (s: string) => {
      for (const t0 = Date.now(); !out.includes(s); await Bun.sleep(25))
        if (Date.now() - t0 > 10_000) throw new Error(`no ${s} in:\n${out}`);
    };
    await wait("OPENAI_BASE_URL");
    proc.stdin.write("http://localhost:1/v1\n");
    proc.stdin.flush();
    await wait("OPENAI_API_KEY");
    proc.stdin.write("\n");
    proc.stdin.flush();
    await wait("TAVILY_API_KEY");
    proc.stdin.write("\n");
    proc.stdin.flush();
    proc.stdin.end();
    expect(await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung")])).toBe(0);
    expect(out).not.toContain("MODEL (");
    const text = await Bun.file(file).text();
    expect(text).not.toMatch(/^MODEL=/m);
    expect(parseEnv(text).OPENAI_BASE_URL).toBe("http://localhost:1/v1");
  }, 20_000);

  test("saveModelToEnv updates or appends MODEL, keeps every other line and writes 0600 with no .tmp", async () => {
    const file = join(cfgDir, "save.env");
    writeFileSync(file, "# keep me\nA=1\nMODEL=old\nB=2\n");
    expect(await saveModelToEnv(file, "new model #1")).toBeUndefined();
    const text = readFileSync(file, "utf8");
    expect(text).toStartWith("# keep me\nA=1\n");
    expect(text).toEndWith("\nB=2\n");
    expect(parseEnv(text).MODEL).toBe("new model #1");
    expect(parseEnv(text).A).toBe("1");
    expect(parseEnv(text).B).toBe("2");
    if (POSIX) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await Bun.file(`${file}.tmp`).exists()).toBe(false);

    const noModel = join(cfgDir, "append.env");
    writeFileSync(noModel, "A=1");
    expect(await saveModelToEnv(noModel, "m2")).toBeUndefined();
    expect(parseEnv(readFileSync(noModel, "utf8"))).toEqual({ A: "1", MODEL: "m2" });

    // CRLF stays CRLF, and a duplicate MODEL line collapses to the first position.
    const crlf = join(cfgDir, "crlf.env");
    writeFileSync(crlf, "A=1\r\nMODEL=old\r\nB=2\r\n");
    expect(await saveModelToEnv(crlf, "x")).toBeUndefined();
    expect(readFileSync(crlf, "utf8")).toBe("A=1\r\nMODEL=x\r\nB=2\r\n");
    const dup = join(cfgDir, "dup.env");
    writeFileSync(dup, "MODEL=a\nC=3\nMODEL=b\nD=4\n");
    expect(await saveModelToEnv(dup, "c")).toBeUndefined();
    expect(readFileSync(dup, "utf8")).toBe("MODEL=c\nC=3\nD=4\n");
  });

  test("/model <name> changes the session model and writes it to the config", async () => {
    const r = router([{ id: "fake-model" }]);
    const file = writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "", MODEL: "old-model" });
    const s = line(file);
    await s.waitFor(/xlr · /);
    s.send("/model new-model");
    await s.waitFor(/model: new-model/);
    expect(parseEnv(readFileSync(file, "utf8")).MODEL).toBe("new-model");
    expect(await s.exit()).toBe(0);
  }, 20_000);
});

// =====================================================================================================================
describe("L2 format and framing", () => {
  test("modelsUrl handles every base URL shape and keeps the query string", () => {
    const cases: [string, string][] = [
      ["http://h/v1", "http://h/v1/models"],
      ["http://h/v1/", "http://h/v1/models"],
      ["http://h/v1///", "http://h/v1/models"],
      ["http://h/v1/chat/completions", "http://h/v1/models"],
      ["http://h/v1/chat/completions/", "http://h/v1/models"],
      ["http://h/v1/models", "http://h/v1/models"],
      ["http://h/v1/models/", "http://h/v1/models"],
      ["http://h/openai/v1?api-version=2024-10-21", "http://h/openai/v1/models?api-version=2024-10-21"],
      ["http://h/chat/completions?x=1", "http://h/models?x=1"],
      ["http://h", "http://h/models"],
      ["http://h/", "http://h/models"],
    ];
    for (const [input, expected] of cases) expect(modelsUrl(input)).toBe(expected);
  });

  test("scale: 500 models are all returned, and a 500-item picker still fits rows - 2 and filters the last one", async () => {
    const all = Array.from({ length: 500 }, (_, i) => ({ id: `model-${i}` }));
    const url = serve(() => Response.json({ data: all }));
    const models = await listModels({ baseUrl: url });
    expect(models).toHaveLength(500);
    expect(models.at(-1)!.id).toBe("model-499");

    const items = all.map((m) => ({ value: m.id, label: m.id }));
    const opts = { cols: 70, rows: 20, busy: false, frame: 0, model: "model-0", cwd: "/p" };
    const unfiltered = renderBar(initEditor(), {
      ...opts,
      picker: { title: "Select model", items, selected: 499, searchable: true },
    });
    expect(unfiltered.lines.length).toBeLessThanOrEqual(18);
    const text = plain(unfiltered.lines.join("\n"));
    expect(text).toContain("Select model (500) · type to filter");
    expect(text).toContain("model-499");

    const filtered = renderBar(initEditor(), {
      ...opts,
      picker: { title: "Select model", items, selected: 0, searchable: true, filter: "MODEL-499" },
    });
    expect(plain(filtered.lines.join("\n"))).toContain("Select model (1/500) · filter: MODEL-499");
    expect(plain(filtered.lines.join("\n"))).toContain("▸ model-499");
  });

  test("pagination: 3 pages, 350+ models, deduplicated, in order, and the query string survives every page", async () => {
    const all = Array.from({ length: 360 }, (_, i) => ({ id: `m${i}` }));
    const seen: string[] = [];
    const url = serve((req) => {
      const u = new URL(req.url);
      expect(u.searchParams.get("api-version")).toBe("2024-10-21");
      seen.push(u.search);
      if (u.searchParams.get("next_cursor") === "c2") {
        return Response.json({ data: [all[0], ...all.slice(120, 240)], has_more: true, last_id: "m239" });
      }
      if (u.searchParams.get("after") === "m239") {
        // the alias an Anthropic-shaped router reads
        return Response.json({ data: all.slice(240), has_more: false });
      }
      return Response.json({ data: all.slice(0, 120), has_more: true, next_cursor: "c2" });
    });
    const models = await listModels({ baseUrl: `${url}?api-version=2024-10-21` });
    expect(models.map((m) => m.id)).toEqual(all.map((m) => m.id));
    expect(models).toHaveLength(360);
    expect(seen).toHaveLength(3);
  });

  test("pagination follows next_page as a numeric cursor, under page and its own name", async () => {
    const url = serve((req) => {
      const page = new URL(req.url).searchParams.get("page");
      if (page === "2") return Response.json({ data: [{ id: "second" }], has_more: false });
      return Response.json({ data: [{ id: "first" }], has_more: true, next_page: 2 });
    });
    expect((await listModels({ baseUrl: url })).map((m) => m.id)).toEqual(["first", "second"]);
  });

  test("search is case-insensitive, every space-separated word must match, and the window follows the filter", () => {
    const items = [
      { value: "big-alpha", label: "Alpha Large" },
      { value: "big-beta", label: "Beta Large" },
      { value: "small-gamma", label: "Gamma Small" },
    ];
    const base = { cols: 60, rows: 12, busy: false, frame: 0, model: "m", cwd: "/p" };
    const two = renderBar(initEditor(), {
      ...base,
      picker: { title: "Select model", items, selected: 0, searchable: true, filter: "LARGE beta" },
    });
    const text = plain(two.lines.join("\n"));
    expect(text).toContain("Select model (1/3) · filter: LARGE beta");
    expect(text).toContain("▸ Beta Large");
    expect(text).not.toContain("Gamma Small");
  });

  test("the status line shows (no model) in warn when cols >= 20", () => {
    const r = renderBar(initEditor(), { cols: 40, rows: 12, busy: false, frame: 0, model: "", cwd: "/p" });
    expect(plain(r.lines.at(-1)!)).toContain("(no model)");
    const narrow = renderBar(initEditor(), { cols: 19, rows: 12, busy: false, frame: 0, model: "", cwd: "/p" });
    expect(plain(narrow.lines.at(-1)!)).not.toContain("(no model)");
    const saved = process.env.NO_COLOR;
    delete process.env.NO_COLOR;
    try {
      const color = renderBar(initEditor(), {
        cols: 40,
        rows: 12,
        busy: false,
        frame: 0,
        model: "",
        cwd: "/p",
        color: true,
      });
      expect(color.lines.at(-1)).toContain("\x1b[38;5;220m(no model)"); // warn, not dim
    } finally {
      if (saved !== undefined) process.env.NO_COLOR = saved;
    }
  });

  test("Ctrl+S parses to its own key, in any chunk", () => {
    expect(parseKeys("\x13").events).toEqual([{ kind: "ctrlS" }]);
  });
});

// =====================================================================================================================
describe("L3 errors and recovery", () => {
  for (const status of [401, 404, 500]) {
    test(`HTTP ${status}: one clear line, the key is never shown`, async () => {
      const secret = "sk-SECRET-VALUE-42";
      const url = serve(() => new Response(`bad key ${secret}`, { status }));
      const err = await listModels({ baseUrl: url, apiKey: secret }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toContain(`HTTP ${status}`);
      expect((err as Error).message).not.toContain(secret);
      expect((err as Error).message).toContain("[redacted]");
    });
  }

  test("invalid JSON and a missing data array are reported, not swallowed", async () => {
    const badJson = serve(() => new Response("{ nope", { headers: { "content-type": "application/json" } }));
    await expect(listModels({ baseUrl: badJson })).rejects.toThrow(/invalid JSON/);
    const noData = serve(() => Response.json({ models: [] }));
    await expect(listModels({ baseUrl: noData })).rejects.toThrow(/response has no model list/);
  });

  test("the timeout uses connectTimeoutMs and clears", async () => {
    const slow = serve(async () => {
      await Bun.sleep(300);
      return Response.json({ data: [] });
    });
    await expect(listModels({ baseUrl: slow, connectTimeoutMs: 40 })).rejects.toThrow(/timed out after 40ms/);
  });

  test("an AbortSignal cancels the list", async () => {
    const slow = serve(async () => {
      await Bun.sleep(1_000);
      return Response.json({ data: [] });
    });
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 30);
    await expect(listModels({ baseUrl: slow }, ctl.signal)).rejects.toThrow(/aborted/);
  });

  test("an endless has_more loop stops with a clear error instead of hanging", async () => {
    const url = serve(() => Response.json({ data: [{ id: "x" }], has_more: true, next_cursor: "same" }));
    await expect(listModels({ baseUrl: url })).rejects.toThrow(/pagination looped/);
  });

  test("has_more without any cursor is an error, not a silent partial list", async () => {
    const url = serve(() => Response.json({ data: [{ id: "x" }], has_more: true }));
    await expect(listModels({ baseUrl: url })).rejects.toThrow(/no cursor/);
  });

  for (const [label, cursor] of [
    ["an absolute URL on another origin", "https://evil.example/models"],
    ["a scheme-relative URL on another origin", "//evil.example/models"],
  ] as const) {
    test(`pagination to ${label} is refused before a second request`, async () => {
      let hits = 0;
      const url = serve(() => {
        hits++;
        return Response.json({ data: [{ id: "first" }], has_more: true, next_page: cursor });
      });
      const err = await listModels({ baseUrl: url, apiKey: "sk-pagination-secret" }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/pagination URL points to a different origin/);
      expect(hits).toBe(1);
      expect((err as Error).message).not.toContain("sk-pagination-secret");
    });
  }

  test("pagination to another local origin never sends Authorization there", async () => {
    let evilHits = 0;
    let evilAuth: string | null = "unset";
    const evil = serve((req) => {
      evilHits++;
      evilAuth = req.headers.get("authorization");
      return Response.json({ data: [{ id: "stolen" }] });
    });
    let baseHits = 0;
    const base = serve(() => {
      baseHits++;
      return Response.json({ data: [{ id: "first" }], has_more: true, next_page: evil });
    });
    const err = await listModels({ baseUrl: base, apiKey: "sk-must-not-leak" }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/pagination URL points to a different origin/);
    expect(baseHits).toBe(1);
    expect(evilHits).toBe(0);
    expect(evilAuth).toBe("unset");
  });

  test("pagination to a same-origin URL still follows every page", async () => {
    const url = serve((req) => {
      if (new URL(req.url).searchParams.get("page") === "2")
        return Response.json({ data: [{ id: "second" }], has_more: false });
      return Response.json({ data: [{ id: "first" }], has_more: true, next_page: "/v1/models?page=2" });
    });
    expect((await listModels({ baseUrl: url })).map((m) => m.id)).toEqual(["first", "second"]);
  });

  testOn(
    ["linux", "darwin"],
    "a read-only config: /model warns and leaves the file alone, the session keeps running",
    async () => {
      const r = router([{ id: "fake-model" }]);
      const file = writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "", MODEL: "old-model" });
      const before = readFileSync(file, "utf8");
      chmodSync(file, 0o444);
      const s = line(file);
      await s.waitFor(/xlr · /);
      s.send("/model new-model");
      await s.waitFor(/could not save MODEL|read-only/);
      expect(readFileSync(file, "utf8")).toBe(before);
      s.send("hi"); // the session still works with the new model
      await s.waitFor(/ok/);
      s.send("/exit");
      expect(await Promise.race([s.proc.exited, Bun.sleep(5_000).then(() => "hung")])).toBe(0);
    },
    {
      timeout: 25_000,
      skip: isRoot,
      reason: "POSIX read-only mode bits; root bypasses them and Windows readonly attributes differ",
    },
  );

  test("a prompt without a model is refused before any chat request", async () => {
    const r = router([{ id: "fake-model" }]);
    const s = line(writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "" }));
    await s.waitFor(/No model selected\. Run \/model to choose one, or \/model <name> to set manually\./);
    s.send("hello");
    await Bun.sleep(300);
    expect(r.calls).toHaveLength(0);
    expect(s.out).not.toMatch(/Error: No model selected/); // the prompt was refused before the agent, not failed inside it
    expect(await s.exit()).toBe(0);
  }, 20_000);

  test("createProvider refuses an empty model before it sends anything", async () => {
    let calls = 0;
    const url = serve(() => {
      calls++;
      return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
    });
    const p = createProvider({ baseUrl: url, apiKey: "", model: "" });
    const run = async () => {
      for await (const _ of p([{ role: "user", content: "hi" }] as Message[], [], new AbortController().signal)) {
      }
    };
    await expect(run()).rejects.toThrow("No model selected. Run /model to choose one.");
    expect(calls).toBe(0); // no request reached the router
  });
});

// =====================================================================================================================
describe("L4 real-world edges", () => {
  test("saveModelToEnv serializes concurrent saves: the last call wins and leaves no temp file", async () => {
    const file = join(cfgDir, "race.env");
    writeFileSync(file, "# keep\nA=1\nMODEL=old\nB=2\n");
    // Hold the m1 write long enough for the old code's m2/m3 writes to land first. A serialized queue makes m1 finish
    // before m2 starts, so the delay cannot reorder the calls.
    const realWrite = Bun.write;
    let delayed = false;
    (Bun as any).write = async (dest: any, data: any, opts?: any) => {
      if (!delayed && typeof data === "string" && data.includes("MODEL=m1")) {
        delayed = true;
        await Bun.sleep(60);
      }
      return realWrite(dest, data, opts);
    };
    try {
      expect(
        await Promise.all([saveModelToEnv(file, "m1"), saveModelToEnv(file, "m2"), saveModelToEnv(file, "m3")]),
      ).toEqual([undefined, undefined, undefined]);
    } finally {
      (Bun as any).write = realWrite;
    }
    expect(delayed).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toStartWith("# keep\nA=1\n");
    expect(text).toEndWith("\nB=2\n");
    expect(parseEnv(text)).toEqual({ A: "1", MODEL: "m3", B: "2" });
    expect(readdirSync(cfgDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    if (POSIX) expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("TUI with no MODEL: the picker opens at startup, filters, Enter selects and saves, then chat uses it", async () => {
    const r = router([{ id: "alpha-model" }, { id: "beta-model" }, { id: "gamma-model" }], { text: "chat-ok" });
    const file = writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "" });
    const s = tty(file);
    await s.wait(/xlr · /);
    await s.wait(/Select model \(3\) · type to filter/);
    await s.type("gam");
    await s.wait(/Select model \(1\/3\) · filter: gam/);
    await s.type("\r");
    await s.wait(/model: gamma-model/);
    await s.wait(/gamma-model · /); // the status row
    expect(parseEnv(readFileSync(file, "utf8")).MODEL).toBe("gamma-model");
    await s.type("hello\r");
    await s.wait(/chat-ok/);
    expect(r.calls[0].model).toBe("gamma-model");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("TUI: Enter with no matches keeps the searchable picker open; Backspace restores the list", async () => {
    const r = router([{ id: "alpha-model" }, { id: "beta-model" }]);
    const file = writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "" });
    const s = tty(file);
    await s.wait(/Select model \(2\) · type to filter/);
    await s.type("zzz");
    await s.wait(/Select model \(0\/2\) · filter: zzz/);
    await s.wait(/no matches/);
    const before = s.raw().length;
    await s.type("\r");
    await Bun.sleep(200);
    expect(plain(s.raw().slice(before))).not.toContain("No model selected");
    expect(s.proc.exitCode).toBeNull();
    // The picker still owns the keys: the backspaces edit its filter, not a closed bar.
    for (let i = 0; i < 3; i++) await s.type("\x7f");
    await s.type("bet");
    await s.wait(/Select model \(1\/2\) · filter: bet/);
    await s.type("\r");
    await s.wait(/model: beta-model/);
    expect(parseEnv(readFileSync(file, "utf8")).MODEL).toBe("beta-model");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("TUI: Backspace removes one grapheme cluster from the filter, never half an emoji or a combining mark", async () => {
    const r = router([{ id: "alpha-model" }, { id: "beta-model" }, { id: "gamma-model" }]);
    const file = writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "" });
    const s = tty(file);
    await s.wait(/Select model \(3\) · type to filter/);
    // Three clusters: one emoji, one flag, one letter + combining mark.
    await s.type("🚀🇻🇳e\u0301");
    await s.wait(/Select model \(0\/3\)/);
    for (let i = 0; i < 3; i++) await s.type("\x7f");
    await s.type("gam"); // only a fully emptied filter gives the (1/3) title
    await s.wait(/Select model \(1\/3\) · filter: gam/);
    await s.type("\r");
    await s.wait(/model: gamma-model/);
    expect(parseEnv(readFileSync(file, "utf8")).MODEL).toBe("gamma-model");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("TUI with no MODEL: Esc keeps the CLI alive, and /model <name> is the manual way out", async () => {
    const r = router([{ id: "alpha-model" }, { id: "beta-model" }], { text: "manual-ok" });
    const file = writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "" });
    const s = tty(file);
    await s.wait(/Select model \(2\)/);
    await s.type("\x1b");
    await s.wait(/No model selected\. Run \/model to choose one/);
    expect(s.proc.exitCode).toBeNull();
    await s.type("/model manual-model\r");
    await s.wait(/model: manual-model/);
    expect(parseEnv(readFileSync(file, "utf8")).MODEL).toBe("manual-model");
    await s.type("hi\r");
    await s.wait(/manual-ok/);
    expect(r.calls[0].model).toBe("manual-model");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("TUI: Ctrl+S saves the highlighted model as (default) without changing the current model", async () => {
    const r = router([{ id: "alpha-model" }, { id: "beta-model" }, { id: "gamma-model" }]);
    const file = writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "", MODEL: "alpha-model" });
    const s = tty(file);
    await s.wait(/alpha-model · /);
    await s.type("/model\r");
    await s.wait(/Select model \(3\)/);
    expect(s.raw()).toContain("alpha-model (default)");
    await s.type("gam");
    await s.wait(/\(1\/3\)/);
    await s.type("\x13");
    await s.wait(/saved as default/);
    await s.wait(/gamma-model \(default\)/);
    expect(parseEnv(readFileSync(file, "utf8")).MODEL).toBe("gamma-model");
    await s.type("\x1b"); // Esc: keep the session model
    await Bun.sleep(150); // a lone Esc resolves after the 50 ms escape window
    await s.wait(/alpha-model · /);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("a model ID with ANSI is shown escaped in the picker and the line-mode list, never as a real escape", async () => {
    const evil = "evil\x1b[31mred";
    const r = router([{ id: evil }]);
    const s = tty(writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "" }));
    await s.wait(/Select model \(1\)/);
    expect(s.raw()).not.toContain("\x1b[31m");
    expect(s.raw()).toContain("evil\\x1b[31mred");
    await s.type("\x1b");
    await Bun.sleep(150); // let the lone Esc close the picker before /exit is typed
    expect(await s.exit()).toBe(0);

    const file = writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "", MODEL: "fake" });
    const l = line(file);
    await l.waitFor(/xlr · /);
    l.send("/model");
    await l.waitFor(/use \/model <name> to select/);
    expect(l.out).not.toContain("\x1b[31m");
    expect(l.out).toContain("evil\\x1b[31mred");
    expect(await l.exit()).toBe(0);
  }, 30_000);

  test("/model when the list endpoint fails: one line, the manual hint, and the current model is kept", async () => {
    let models = 0;
    const url = serve((req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        models++;
        return new Response("nope", { status: 500 });
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "still-ok" } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "content-type": "text/event-stream" } },
      );
    });
    // CONTEXT_WINDOW is pinned so this test sees exactly the one /models request its own command makes: the flex-context
    // startup lookup (covered by test/context-flex.test.ts) is out of scope here.
    const file = writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "keep-me", CONTEXT_WINDOW: "32000" });
    const s = line(file);
    await s.waitFor(/xlr · /);
    s.send("/model");
    await s.waitFor(/model list failed: HTTP 500/);
    await s.waitFor(/\(current: keep-me\)/);
    await s.waitFor(/use \/model <name> to set one manually/);
    expect(models).toBe(1);
    expect(parseEnv(readFileSync(file, "utf8")).MODEL).toBe("keep-me");
    s.send("hi");
    await s.waitFor(/still-ok/); // the session still uses the current model
    expect(await s.exit()).toBe(0);
  }, 25_000);

  test("TUI: /model <name> works while a turn is running and saves the new default", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const url = serve(async (req) => {
      const u = new URL(req.url);
      if (req.method === "GET" && u.pathname.endsWith("/models"))
        return Response.json({ data: [{ id: "old-model" }, { id: "new-model" }] });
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
    const file = writeCfg({ OPENAI_BASE_URL: url, OPENAI_API_KEY: "", MODEL: "old-model" });
    const s = tty(file);
    await s.wait(/old-model · /);
    await s.type("go\r");
    await s.wait(/Thinking/);
    await s.type("/model new-model\r");
    await s.wait(/model: new-model/);
    expect(parseEnv(readFileSync(file, "utf8")).MODEL).toBe("new-model");
    open();
    await s.wait(/finished/);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("line mode: /model lists every model with a manual-select hint and no truncation", async () => {
    const all = Array.from({ length: 40 }, (_, i) => ({ id: `m-${i}` }));
    const r = router(all);
    const s = line(writeCfg({ OPENAI_BASE_URL: r.url, OPENAI_API_KEY: "", MODEL: "m-0" }));
    await s.waitFor(/xlr · /);
    s.send("/model");
    await s.waitFor(/use \/model <name> to select/);
    expect(s.out).toContain("model: m-0");
    for (let i = 0; i < all.length; i++) expect(s.out).toContain(`${i + 1}. ${all[i]!.id}`);
    expect(await s.exit()).toBe(0);
  }, 25_000);
});
