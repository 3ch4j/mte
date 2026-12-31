// Coordinator-owned black-box tests for provider profiles (`docs/plan-providers.md`, docs/architecture.md §1/§7c/§8).
// Implementers: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format/framing → L3 errors → L4 real-world edges.
// Every network test uses a local `Bun.serve` fake router; no real router is called.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import type { Approval } from "../src/agent.ts";
import { checkGit } from "../src/index.ts";
import { completionsUrl, createProvider, type Message, modelsUrl } from "../src/provider.ts";
import {
  buildAuthHeaders,
  effectiveScheme,
  emptyStore,
  getActiveProvider,
  hostOf,
  isValidProviderName,
  loadProviders,
  maskApiKey,
  mergeEditedProfile,
  PROVIDER_PRESETS,
  type ProviderProfile,
  type ProvidersStore,
  presetByName,
  providersPath,
  removeProvider,
  saveProviders,
  setActiveProvider,
  setProviderModel,
  upsertProvider,
  validateProfile,
} from "../src/providers.ts";
import { initEditor, type PromptState, promptEdit, promptRows, renderBar } from "../src/term.ts";
import { tools } from "../src/tools/index.ts";
import { clean, formatPresetList, formatProviderDetail, formatProviderList, routeInput } from "../src/ui.ts";

const ENTRY = `${process.env.HARNESS_ROOT ?? `${import.meta.dir}/..`}/src/index.ts`;
const POSIX = process.platform !== "win32";
const isRoot = POSIX && typeof process.getuid === "function" && process.getuid() === 0;
const plain = (s: string) => Bun.stripANSI(s);
const SECRET = "sk-BLOCKING-SECRET-0123456789"; // a key that must never be printed whole

const procs: { kill(): void }[] = [];
const servers: { stop(force?: boolean): void }[] = [];
const installs: string[] = [];
// Registered FIRST: bun runs afterEach hooks in registration order, so every spawned xlr is killed before a temp dir goes.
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
});

let dir: string; // the cwd of every spawned xlr (a git repo)
let isoHome: string; // HOME for every spawned xlr: providers.json lands in <isoHome>/.xlr/
let cfgDir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "prov-")));
  isoHome = realpathSync(mkdtempSync(join(tmpdir(), "prov-home-")));
  cfgDir = realpathSync(mkdtempSync(join(tmpdir(), "prov-cfg-")));
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
});
afterEach(() => {
  for (const d of [dir, isoHome, cfgDir]) {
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
const storeFile = () => providersPath(isoHome);
const writeStore = (store: ProvidersStore, mode?: number) => {
  const file = storeFile();
  mkdirSync(join(isoHome, ".xlr"), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
  if (mode !== undefined && POSIX) chmodSync(file, mode);
  return file;
};
const profile = (o: Partial<ProviderProfile> & { name: string; baseUrl: string }): ProviderProfile => ({
  apiKey: "",
  reasoningFormat: "openai",
  ...o,
});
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
// A private copy of the install: its own `src/` and, when asked, its own default `.env`. A profile session must work with no
// `.env` at all, and the repo's own file (the real default path) must stay out of the test.
function privateInstall(withEnv?: Record<string, string>) {
  const install = realpathSync(mkdtempSync(join(tmpdir(), "prov-install-")));
  installs.push(install);
  cpSync(`${import.meta.dir}/../src`, join(install, "src"), { recursive: true });
  if (withEnv) writeCfg(withEnv, join(install, ".env"));
  return join(install, "src", "index.ts");
}

function serve(handler: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, fetch: handler });
  servers.push(server);
  return `http://localhost:${server.port}/v1`;
}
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
  if (o.usage) d({ choices: [], usage: o.usage });
  chunks.push("data: [DONE]\n\n");
  return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
};

// ---------- a fake router that answers /models and /chat/completions, and records every chat request ----------
type Chat = { headers: Headers; body: any; path: string };
function router(models: { id: string; context_length?: number }[], o: { text?: string; chats?: Chat[] } = {}) {
  const chats = o.chats ?? [];
  const url = serve(async (req) => {
    const u = new URL(req.url);
    if (req.method === "GET" && u.pathname.endsWith("/models")) return Response.json({ data: models });
    chats.push({ headers: req.headers, body: await req.json(), path: u.pathname });
    return sse({ text: o.text ?? "ok" });
  });
  return { url, chats };
}

// ---------- the `xlr providers …` CLI: stdin/stdout pipes, the real entry point ----------
function cli(args: string[]) {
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
  return {
    proc,
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    done: async () => {
      const code = await Promise.race([proc.exited, Bun.sleep(15_000).then(() => "hung" as const)]);
      if (code === "hung") throw new Error(`xlr providers ${args.join(" ")} hung; stdout:\n${out}\nstderr:\n${err}`);
      return code;
    },
  };
}
const cliRun = async (args: string[], input = "") => {
  const c = cli(args);
  if (input) {
    c.proc.stdin.write(input);
    c.proc.stdin.flush();
  }
  c.proc.stdin.end();
  const code = await c.done();
  return { code, out: c.out, err: c.err };
};

// ---------- line mode: the REPL over pipes ----------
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
    for await (const c of proc.stdout as any) out += dec.decode(c, { stream: true });
  })();
  (async () => {
    for await (const c of proc.stderr as any) err += dec.decode(c, { stream: true });
  })();
  const waitFor = async (re: RegExp, ms = 15_000) => {
    for (const t0 = Date.now(); !re.test(out); await Bun.sleep(25)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output so far:\n${out}\nstderr:\n${err}`);
    }
  };
  const send = (s: string) => {
    proc.stdin.write(`${s}\n`);
    proc.stdin.flush();
  };
  // One line, matched only against output that arrives after it: a stale match would let the next send race the previous command.
  const sendFor = async (l: string, re: RegExp, ms = 15_000) => {
    const from = out.length;
    send(l);
    for (const t0 = Date.now(); !re.test(out.slice(from)); await Bun.sleep(25)) {
      if (Date.now() - t0 > ms)
        throw new Error(
          `timed out waiting for ${re} after "${l.slice(0, 40)}"; output so far:\n${out}\nstderr:\n${err}`,
        );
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
    // /context prints a snapshot: ask again until the background lookup has landed. The gap between two asks matters — line
    // mode gathers lines that arrive together into ONE block, and a block is never a command.
    pollContext: async (re: RegExp, ms = 15_000) => {
      for (const t0 = Date.now(); ; ) {
        try {
          return await sendFor("/context", re, Math.max(100, ms - (Date.now() - t0)));
        } catch (e) {
          if (Date.now() - t0 > ms) throw e;
          await Bun.sleep(150);
        }
      }
    },
    exit: async () => {
      send("/exit");
      const r = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung" as const)]);
      if (r === "hung") throw new Error(`no exit; output so far:\n${out}\nstderr:\n${err}`);
      return r;
    },
  };
}

// ---------- a real PTY: the TUI paths (term.prompt, term.pick) under a terminal ----------
function tty(cfgFile: string | undefined, o: { cols?: number; rows?: number; entry?: string; flags?: string[] } = {}) {
  const cols = o.cols ?? 120,
    rows = o.rows ?? 24;
  let raw = "";
  const dec = new TextDecoder();
  const args = [
    process.execPath,
    "--no-env-file",
    o.entry ?? ENTRY,
    ...(cfgFile ? ["--config", cfgFile] : []),
    ...(o.flags ?? []),
  ];
  const proc = Bun.spawn(args, {
    cwd: dir,
    env: { ...osEnv(), NO_COLOR: "1" },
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
    await Bun.sleep(60);
  };
  const mark = () => raw.length;
  // Match only terminal output emitted after `from` so earlier pickers or prompts cannot satisfy a later wait.
  const waitAfter = async (from: number, re: RegExp, ms = 20_000, after?: string) => {
    for (const t0 = Date.now(); !re.test(plain(raw.slice(from))); await Bun.sleep(25)) {
      if (Date.now() - t0 > ms) {
        const ctx = after ? ` after ${JSON.stringify(after)}` : "";
        throw new Error(
          `timed out waiting for ${re}${ctx} (from offset ${from}, +${raw.length - from} bytes);\n` +
            `delta:\n${plain(raw.slice(from))}\nraw:\n${plain(raw)}`,
        );
      }
    }
  };
  const sendFor = async (s: string, re: RegExp, ms = 20_000) => {
    const from = mark();
    await type(s);
    await waitAfter(from, re, ms, s.slice(0, 40));
  };
  return {
    proc,
    type,
    mark,
    waitAfter,
    sendFor,
    raw: () => raw,
    wait: async (re: RegExp, ms = 20_000) => {
      for (const t0 = Date.now(); !re.test(raw); await Bun.sleep(25)) {
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; raw:\n${plain(raw)}`);
      }
    },
    exit: async () => {
      await type("/exit\r");
      const r = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung" as const)]);
      if (r === "hung") throw new Error(`no exit; raw:\n${plain(raw)}`);
      return r;
    },
  };
}

// ---------- `xlr providers add/edit` under a real terminal: the masked prompt runs in raw mode ----------
function ttyCli(args: string[]) {
  let raw = "";
  const dec = new TextDecoder();
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "providers", ...args], {
    cwd: dir,
    env: { ...osEnv(), NO_COLOR: "1" },
    terminal: {
      cols: 100,
      rows: 30,
      data(_t: unknown, d: Uint8Array) {
        raw += dec.decode(d, { stream: true });
      },
    },
  } as any);
  procs.push(proc);
  const t = (proc as any).terminal as { write(s: string): void };
  return {
    proc,
    raw: () => raw,
    type: async (s: string) => {
      t.write(s);
      await Bun.sleep(80);
    },
    wait: async (re: RegExp, ms = 15_000) => {
      for (const t0 = Date.now(); !re.test(raw); await Bun.sleep(40)) {
        if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; raw:\n${plain(raw)}`);
      }
    },
    done: async () => Promise.race([proc.exited, Bun.sleep(15_000).then(() => "hung" as const)]),
  };
}

const chat = async (cfg: any, messages: Message[] = [{ role: "user", content: "hi" }]) => {
  const p = createProvider(cfg);
  const texts: string[] = [];
  let done: any;
  for await (const e of p(messages, [], new AbortController().signal)) {
    if (e.type === "text") texts.push(e.delta);
    else if (e.type === "done") done = e.message;
  }
  return { texts, done };
};

// =====================================================================================================================
describe("L1 contract basics", () => {
  test("loadProviders/saveProviders round-trip, 0600 on the store and 0700 on its directory, no temp file left", async () => {
    const file = storeFile();
    const store: ProvidersStore = {
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: "https://api.example.com/v1", apiKey: SECRET, model: "a-1" }),
        profile({ name: "beta", baseUrl: "http://localhost:11434/v1", reasoningFormat: "deepseek" }),
      ],
    };
    await saveProviders(file, store);
    expect(await Bun.file(file).exists()).toBe(true);
    if (POSIX) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(isoHome, ".xlr")).mode & 0o777).toBe(0o700);
    }
    expect(readdirSync(join(isoHome, ".xlr")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    const loaded = await loadProviders(file);
    expect(loaded.exists).toBe(true);
    expect(loaded.warning).toBeUndefined();
    expect(loaded.store).toEqual(store);
    // A missing file is an empty store, never an error (first run).
    expect(await loadProviders(join(isoHome, ".xlr", "absent.json"))).toEqual({ store: emptyStore(), exists: false });
  });

  test("mutations are pure: add, replace, activate, model, remove", () => {
    const a = profile({ name: "alpha", baseUrl: "http://h/v1" });
    const b = profile({ name: "beta", baseUrl: "http://h2/v1" });
    const s0 = emptyStore();
    const s1 = upsertProvider(s0, a, true);
    expect(s0).toEqual(emptyStore()); // the input store is untouched
    expect(s1.providers).toEqual([a]);
    expect(s1.active).toBe("alpha");
    const changed = profile({ name: "alpha", baseUrl: "http://h3/v1", apiKey: SECRET });
    const s2 = upsertProvider(s1, changed);
    expect(s2.providers).toEqual([changed]);
    expect(s2.active).toBe("alpha"); // setActive=false leaves the active row alone
    const s3 = upsertProvider(s2, b);
    expect(getActiveProvider(s3)?.name).toBe("alpha");
    expect(getActiveProvider(setActiveProvider(s3, "beta"))?.name).toBe("beta");
    expect(setProviderModel(s3, "beta", "m-2").providers[1]!.model).toBe("m-2");
    expect(setProviderModel(setProviderModel(s3, "beta", "m-2"), "beta", "").providers[1]!.model).toBeUndefined(); // "" clears it
    const s4 = removeProvider(setActiveProvider(s3, "beta"), "beta");
    expect(s4.providers.map((p) => p.name)).toEqual(["alpha"]);
    expect(s4.active).toBeNull(); // removing the active profile clears the active row
    expect(() => removeProvider(s4, "nope")).toThrow(/no such provider: nope/);
    expect(() => setActiveProvider(s4, "nope")).toThrow(/no such provider: nope/);
    expect(() => setProviderModel(s4, "nope", "m")).toThrow(/no such provider: nope/);
    expect(getActiveProvider(emptyStore())).toBeUndefined();
  });

  test("PROVIDER_PRESETS names the routers xlr knows, commandcode first, and the local ones need no key", () => {
    expect(PROVIDER_PRESETS[0]).toEqual({
      name: "commandcode",
      baseUrl: "https://api.commandcode.ai/provider/v1/chat/completions",
      reasoningFormat: "openai",
      requiresKey: true,
    });
    const byName = Object.fromEntries(PROVIDER_PRESETS.map((p) => [p.name, p]));
    expect(Object.keys(byName)).toEqual([
      "commandcode",
      "openai",
      "openrouter",
      "deepseek",
      "gemini",
      "groq",
      "ollama",
      "lmstudio",
      "anthropic",
      "openai-responses",
      "gemini-native",
    ]);
    expect(byName.openrouter!.reasoningFormat).toBe("openrouter");
    expect(byName.deepseek!.reasoningFormat).toBe("deepseek");
    expect(byName.ollama).toMatchObject({ requiresKey: false });
    expect(byName.lmstudio).toMatchObject({ requiresKey: false });
    expect(presetByName("commandcode")).toEqual(PROVIDER_PRESETS[0]!);
    expect(presetByName("nope")).toBeUndefined();
    for (const p of PROVIDER_PRESETS) {
      expect(isValidProviderName(p.name)).toBe(true);
      expect(
        validateProfile(profile({ name: p.name, baseUrl: p.baseUrl, reasoningFormat: p.reasoningFormat })),
      ).toBeUndefined();
    }
    expect(providersPath(isoHome)).toBe(join(isoHome, ".xlr", "providers.json"));
    expect(hostOf("https://api.example.com/v1?key=secret")).toBe("api.example.com"); // a host, never the path or query
    expect(hostOf("not a url")).toBe("not a url");
  });

  test("routeInput: /providers and its subcommands are commands; a sentence that starts with it is text for the model", () => {
    for (const [line, args] of [
      ["/providers", ""],
      ["/providers list", "list"],
      ["/providers presets", "presets"],
      ["/providers show", "show"],
      ["/providers show alpha", "show alpha"],
      ["/providers use alpha", "use alpha"],
      ["/providers add", "add"],
      ["/providers add openrouter", "add openrouter"],
      ["/providers edit alpha", "edit alpha"],
      ["/providers remove", "remove"], // bare: line mode prints the usage, the TUI opens its picker
      ["/providers use", "use"],
      ["/providers remove alpha", "remove alpha"],
      ["/providers rm alpha", "remove alpha"], // `rm` is the alias
      ["  /providers use beta  ", "use beta"],
    ] as const) {
      expect(routeInput(line, false)).toEqual({ kind: "command", name: "providers", args });
    }
    for (const sentence of [
      "/providers are broken today",
      "/providers use a b",
      "/providers nonsense",
      "/providersx",
    ]) {
      expect(routeInput(sentence, false)).toEqual({ kind: "prompt", text: sentence.trim() });
    }
    expect(routeInput("/providers use alpha", true)).toEqual({ kind: "command", name: "providers", args: "use alpha" }); // parses while busy
  });

  test("xlr providers add/list/show/use/remove through the real CLI", async () => {
    const added = await cliRun(["add", "ollama"]);
    expect(added.code).toBe(0);
    expect(added.out).toContain(`saved provider "ollama" (localhost:11434 · key (none))`);
    expect(added.out).toContain(`provider "ollama" is active: xlr now uses localhost:11434`); // the first profile is activated
    const store = (await loadProviders(storeFile())).store;
    expect(store.active).toBe("ollama");
    expect(store.providers).toEqual([
      { name: "ollama", baseUrl: "http://localhost:11434/v1", apiKey: "", reasoningFormat: "openai" },
    ]);

    const second = await cliRun([
      "add",
      "custom1",
      "--url",
      "https://api.example.com/v1",
      "--key",
      SECRET,
      "--auth-header",
      "x-api-key",
      "--auth-scheme",
      "none",
      "--format",
      "deepseek",
      "--header",
      "X-Org: acme",
      "--header",
      "X-Trace: on",
      "--model",
      "m-1",
    ]);
    expect(second.code).toBe(0);
    expect(second.out).not.toContain(SECRET); // only the mask is printed
    expect(second.out).toContain(maskApiKey(SECRET));
    let stored = (await loadProviders(storeFile())).store;
    expect(stored.active).toBe("ollama"); // not the first profile: stays inactive without --use
    const custom = stored.providers.find((p) => p.name === "custom1")!;
    expect(custom).toMatchObject({
      baseUrl: "https://api.example.com/v1",
      apiKey: SECRET,
      authHeader: "x-api-key",
      authScheme: "none",
      reasoningFormat: "deepseek",
      model: "m-1",
    });
    expect(custom.authScheme).toBe("none"); // stored verbatim: the wizard's sentinel is replaced by "" for "none" only
    expect(custom.headers).toEqual({ "X-Org": "acme", "X-Trace": "on" });

    const list = await cliRun(["list"]);
    expect(list.code).toBe(0);
    expect(list.out).toContain("▸ ollama");
    expect(list.out).toContain("  custom1");
    expect(list.out).not.toContain(SECRET);

    const shown = await cliRun(["show", "custom1"]);
    expect(shown.code).toBe(0);
    for (const part of [
      "name: custom1",
      "baseUrl: https://api.example.com/v1",
      `apiKey: ${maskApiKey(SECRET)}`,
      "authHeader: x-api-key",
      "reasoningFormat: deepseek",
      "model: m-1",
      "headers: X-Org: ••••, X-Trace: ••••",
    ]) {
      expect(shown.out).toContain(part);
    }
    expect(shown.out).not.toContain(SECRET);

    const used = await cliRun(["use", "custom1"]);
    expect(used.code).toBe(0);
    expect(used.out).toBe("active provider: custom1\n");
    stored = (await loadProviders(storeFile())).store;
    expect(stored.active).toBe("custom1");

    const presets = await cliRun(["presets"]);
    expect(presets.code).toBe(0);
    expect(presets.out).toContain("commandcode · https://api.commandcode.ai/provider/v1/chat/completions · openai");
    expect(presets.out).toContain("ollama · http://localhost:11434/v1 · openai · no key needed");

    // An edit keeps the name and every field that was not given.
    const edited = await cliRun(["edit", "custom1", "--format", "openai", "--model", "m-2"]);
    expect(edited.code).toBe(0);
    stored = (await loadProviders(storeFile())).store;
    const after = stored.providers.find((p) => p.name === "custom1")!;
    expect(after).toMatchObject({ reasoningFormat: "openai", model: "m-2", apiKey: SECRET, authHeader: "x-api-key" });

    const removed = await cliRun(["remove", "custom1", "--yes"]);
    expect(removed.code).toBe(0);
    expect(removed.out).toBe(`removed provider "custom1"\n`);
    stored = (await loadProviders(storeFile())).store;
    expect(stored.providers.map((p) => p.name)).toEqual(["ollama"]);
    expect(stored.active).toBeNull();

    const empty = await cliRun(["list"]);
    expect(empty.out).toContain("ollama · localhost:11434"); // the one profile left: `remove` takes one name, not the store
    expect((await cliRun(["remove", "ollama", "--yes"])).code).toBe(0);
    expect((await cliRun(["list"])).out).toContain("no saved providers");
  }, 40_000);

  test("the wizard asks every field and saves the answers (piped stdin)", async () => {
    // Custom wizard: preset -> URL -> name -> key -> advanced(y) -> header -> scheme -> headers -> protocol -> format -> extraBody -> manual(2) -> model ID -> confirm(y)
    const r = await cliRun(
      ["add"],
      "custom\nhttps://api.example.com/v1\ncustom-router\ntop-secret-key-123\ny\nx-api-key\nToken\n\n\ndeepseek\n\n2\nm-9\n\ny\n",
    );
    expect(r.code).toBe(0);
    const stored = (await loadProviders(storeFile())).store;
    expect(stored.active).toBe("custom-router");
    expect(stored.providers[0]).toEqual({
      name: "custom-router",
      baseUrl: "https://api.example.com/v1",
      apiKey: "top-secret-key-123",
      authHeader: "x-api-key",
      authScheme: "Token",
      reasoningFormat: "deepseek",
      model: "m-9",
    });
    expect(r.out).not.toContain("top-secret-key-123");
    expect(r.out).toContain("destination: api.example.com/v1/models");
  }, 30_000);

  test("the add wizard resets a native preset's raw-key authScheme only when the auth header changes", async () => {
    // Starting from anthropic (x-api-key + authScheme "") and switching the header to Authorization must accept the
    // header's default Bearer scheme on Enter, not silently keep the preset's raw-key "". Keeping x-goog-api-key must
    // still keep the preset's "" raw-key scheme.
    const changed = await cliRun(["add"], `anthropic\n\n${SECRET}\nAuthorization\n\n\n\n`);
    expect(changed.code).toBe(0);
    expect(changed.out).not.toContain(SECRET);
    let stored = (await loadProviders(storeFile())).store;
    const anthropic = stored.providers.find((p) => p.name === "anthropic")!;
    expect(anthropic).toMatchObject({
      protocol: "anthropic",
      reasoningFormat: "openai",
      headers: { "anthropic-version": "2023-06-01" },
    });
    expect(anthropic.authHeader).toBeUndefined(); // Authorization is the default header
    expect(anthropic.authScheme).toBeUndefined(); // ...and Enter accepted its Bearer default

    const kept = await cliRun(["add"], `gemini-native\n\n${SECRET}\n\n\n\n\n`);
    expect(kept.code).toBe(0);
    stored = (await loadProviders(storeFile())).store;
    const gemini = stored.providers.find((p) => p.name === "gemini-native")!;
    expect(gemini).toMatchObject({ protocol: "gemini", authHeader: "x-goog-api-key", authScheme: "" });
  }, 40_000);

  test("on a terminal the key is typed in raw mode: never echoed, one bullet per grapheme, and the next line still reads (B2)", async () => {
    const c = ttyCli(["add"]);
    await c.wait(/preset or name/);
    await c.type("custom\r");
    await c.wait(/base URL:/);
    await c.type("https://api.example.com/v1\r");
    await c.wait(/name \[/);
    await c.type("tty-router\r");
    await c.wait(/API key \(hidden/);
    await c.type(SECRET);
    await c.wait(/•/);
    // The terminal never echoes a byte of the key: the only text after the prompt is the mask.
    expect(plain(c.raw())).not.toContain(SECRET);
    expect(plain(c.raw())).toContain("•".repeat(SECRET.length));
    await c.type("\r");
    // The prompts after the masked one still read their lines: readline was detached and re-created cleanly.
    await c.wait(/advanced options/);
    await c.type("y\r");
    await c.wait(/auth header \[Authorization\]/);
    await c.type("x-api-key\r");
    await c.wait(/auth scheme/);
    await c.type("Token\r");
    await c.wait(/extra headers JSON/);
    await c.type("\r");
    await c.wait(/protocol \[chat-completions\]/);
    await c.type("\r");
    await c.wait(/format \[openai\]/);
    await c.type("deepseek\r");
    await c.wait(/extra body JSON/);
    await c.type("\r");
    await c.wait(/choice \[1\]/);
    await c.type("2\r");
    await c.wait(/model ID:/);
    await c.type("m-tty\r");
    await c.wait(/Auto-refresh model list/);
    await c.type("\r");
    await c.wait(/save provider "tty-router"/);
    await c.type("y\r");
    expect(await c.done()).toBe(0);
    const saved = (await loadProviders(storeFile())).store.providers[0]!;
    expect(saved).toMatchObject({
      name: "tty-router",
      baseUrl: "https://api.example.com/v1",
      apiKey: SECRET,
      authHeader: "x-api-key",
      authScheme: "Token",
      reasoningFormat: "deepseek",
      model: "m-tty",
    });
    expect(plain(c.raw())).not.toContain(SECRET); // not even in the confirmation line
  }, 60_000);
});

// =====================================================================================================================
describe("L2 format and framing", () => {
  test("maskApiKey never prints a whole key, and keeps 4+4 characters of a real one", () => {
    expect(maskApiKey("")).toBe("(none)");
    expect(maskApiKey("abc")).toBe("••••");
    expect(maskApiKey("abcdefgh")).toBe("••••"); // exactly 8: still short
    expect(maskApiKey("abcdefghi")).toBe("abcd…fghi");
    expect(maskApiKey(SECRET)).toBe("sk-B…6789");
    for (const key of [
      "cmd_abcdefghijklmnopqrstuvwxyz", // Command Code
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", // a JWT
      "dG9rZW4=+/abcdefghijklmnop==", // base64 with + / =
      "sk-proj-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ]) {
      const m = maskApiKey(key);
      expect(m).toContain("…");
      expect(m).not.toBe(key);
      expect(m).not.toContain(key);
      expect(m.length).toBe(9);
    }
  });

  test("completionsUrl keeps subpaths and query strings and drops a doubled /chat/completions", () => {
    const cases: [string, string][] = [
      ["http://h/v1", "http://h/v1/chat/completions"],
      ["http://h/v1/", "http://h/v1/chat/completions"],
      ["http://h/v1///", "http://h/v1/chat/completions"],
      ["http://h/v1/chat/completions", "http://h/v1/chat/completions"],
      ["http://h/v1/chat/completions/", "http://h/v1/chat/completions"],
      ["http://h/provider/v1", "http://h/provider/v1/chat/completions"], // Command Code's path is kept
      ["http://h/openai/v1?api-version=2024-10-21", "http://h/openai/v1/chat/completions?api-version=2024-10-21"],
      ["http://h/v1?x=1", "http://h/v1/chat/completions?x=1"],
      ["http://h", "http://h/chat/completions"],
      ["http://h/", "http://h/chat/completions"],
    ];
    for (const [input, expected] of cases) expect(completionsUrl(input)).toBe(expected);
  });

  test("the commandcode preset names the chat endpoint itself, and completionsUrl/modelsUrl keep it single", () => {
    // Command Code serves chat at `/provider/v1/chat/completions`; the preset stores that endpoint, so neither builder may
    // double it (`…/chat/completions/chat/completions`) or hide the `/models` list under it.
    expect(presetByName("commandcode")!.baseUrl).toBe("https://api.commandcode.ai/provider/v1/chat/completions");
    expect(completionsUrl(presetByName("commandcode")!.baseUrl)).toBe(
      "https://api.commandcode.ai/provider/v1/chat/completions",
    );
    expect(modelsUrl(presetByName("commandcode")!.baseUrl)).toBe("https://api.commandcode.ai/provider/v1/models");
    // A trailing slash on the stored endpoint changes nothing either.
    expect(completionsUrl("https://api.commandcode.ai/provider/v1/chat/completions/")).toBe(
      "https://api.commandcode.ai/provider/v1/chat/completions",
    );
    expect(modelsUrl("https://api.commandcode.ai/provider/v1/chat/completions/")).toBe(
      "https://api.commandcode.ai/provider/v1/models",
    );
  });

  test("the request goes to completionsUrl on the wire (a base URL with a subpath and a query string)", async () => {
    const chats: Chat[] = [];
    let query = "";
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const u = new URL(req.url);
        query = u.search;
        chats.push({ headers: req.headers, body: await req.json(), path: u.pathname });
        return sse({ text: "ok" });
      },
    });
    servers.push(server);
    // The base URL already names an endpoint under a subpath, with a query string: neither may be doubled or dropped.
    await chat({
      baseUrl: `http://localhost:${server.port}/provider/v1/chat/completions/?api-version=2024-10-21`,
      model: "m",
      apiKey: "k",
    });
    expect(chats[0]!.path).toBe("/provider/v1/chat/completions");
    expect(query).toBe("?api-version=2024-10-21");
  });

  test("the request goes to completionsUrl with the auth fields the profile says", async () => {
    const chats: Chat[] = [];
    const r = router([{ id: "m" }], { chats });
    for (const [cfg, header, value] of [
      [{ apiKey: "k-1" }, "authorization", "Bearer k-1"], // Authorization defaults to Bearer
      [{ apiKey: "k-1", authScheme: "" }, "authorization", "k-1"], // an explicit "" is a raw key
      [{ apiKey: "k-1", authHeader: "x-api-key" }, "x-api-key", "k-1"], // any other header is raw by default
      [{ apiKey: "k-1", authHeader: "Api-Key", authScheme: "Token" }, "api-key", "Token k-1"],
      [{ apiKey: "" }, null, null], // a local router: no auth header at all
    ] as const) {
      await chat({ baseUrl: `${r.url}/`, model: "m", ...cfg });
      const c = chats.at(-1)!;
      expect(c.path).toBe("/v1/chat/completions");
      expect(c.headers.get("content-type")).toBe("application/json");
      expect(c.headers.get("authorization")).toBe(header === "authorization" ? value : null);
      if (header && header !== "authorization") expect(c.headers.get(header)).toBe(value);
      if (!header) expect([...c.headers.keys()].filter((k) => /auth|key/i.test(k))).toEqual([]);
    }
  });

  test('authScheme "" round-trips through save/load and through the CLI edit (never reverted to Bearer)', async () => {
    expect(effectiveScheme("Authorization", "")).toBe("");
    expect(effectiveScheme("Authorization", undefined)).toBe("Bearer");
    expect(effectiveScheme("x-api-key", undefined)).toBe("");
    expect(effectiveScheme("x-api-key", "Token")).toBe("Token");
    const store: ProvidersStore = {
      version: 1,
      active: null,
      providers: [profile({ name: "raw", baseUrl: "http://h/v1", apiKey: SECRET, authScheme: "" })],
    };
    await saveProviders(storeFile(), store);
    expect((await loadProviders(storeFile())).store.providers[0]!.authScheme).toBe(""); // the "" survives the write and the read
    const again = await cliRun(["edit", "raw", "--url", "http://h2/v1"]); // an unrelated edit must not drop it
    expect(again.code).toBe(0);
    expect((await loadProviders(storeFile())).store.providers[0]!.authScheme).toBe("");
    const bearer = await cliRun(["edit", "raw", "--auth-scheme", "Bearer"]);
    expect(bearer.code).toBe(0);
    expect((await loadProviders(storeFile())).store.providers[0]!.authScheme).toBe("Bearer");
    const cleared = await cliRun(["edit", "raw", "--auth-scheme", ""]); // --auth-scheme "" means "raw key", not "default"
    expect(cleared.code).toBe(0);
    expect((await loadProviders(storeFile())).store.providers[0]!.authScheme).toBe("");
    // On the wire: `""` sends the key alone, never `Bearer <key>`.
    const chats: Chat[] = [];
    const r = router([{ id: "m" }], { chats });
    await chat({ baseUrl: r.url, model: "m", apiKey: SECRET, authScheme: "" });
    expect(chats[0]!.headers.get("authorization")).toBe(SECRET);
  });

  test("Content-Type and Accept are overridden case-insensitively by profile headers, with no duplicate key", async () => {
    // The header object itself is case-insensitive: a lower-case override must replace the default, not sit beside it.
    expect(
      buildAuthHeaders(
        { headers: { "content-type": "text/x-json" } },
        { "Content-Type": "application/json", Accept: "application/json" },
      ),
    ).toEqual({ Accept: "application/json", "content-type": "text/x-json" });
    expect(
      buildAuthHeaders(
        { extraHeaders: { ACCEPT: "text/event-stream" } },
        { "Content-Type": "application/json", Accept: "application/json" },
      ),
    ).toEqual({ "Content-Type": "application/json", ACCEPT: "text/event-stream" });
    expect(buildAuthHeaders({}, { "Content-Type": "application/json" })).toEqual({
      "Content-Type": "application/json",
    });

    const chats: Chat[] = [];
    const r = router([{ id: "m" }], { chats });
    await chat({
      baseUrl: r.url,
      model: "m",
      apiKey: "k",
      extraHeaders: { "content-type": "text/plain", accept: "text/plain" },
    });
    const h = chats.at(-1)!.headers;
    expect(h.get("content-type")).toBe("text/plain");
    expect(h.get("accept")).toBe("text/plain");
    expect(h.get("content-type")).not.toContain(","); // one value, not two joined by the Headers list
    expect(h.get("authorization")).toBe("Bearer k");
  });

  test("promptEdit is a one-line field: Enter submits, Esc/Ctrl+C cancel, paste loses its line breaks", () => {
    const start: PromptState = { text: "", cursor: 0 };
    const typed = promptEdit(start, { kind: "text", text: "sk-ab" });
    expect(typed.state).toEqual({ text: "sk-ab", cursor: 5 });
    expect(promptEdit(typed.state, { kind: "enter" }).submit).toBe("sk-ab");
    expect(promptEdit(typed.state, { kind: "ctrlC" }).cancel).toBe(true);
    expect(promptEdit(typed.state, { kind: "ctrlD" }).cancel).toBe(true);
    const pasted = promptEdit(start, { kind: "paste", text: "a\r\nb\nc\rd" });
    expect(pasted.state.text).toBe("abcd");
    // Cursor moves and deletes go by grapheme: deleting once removes the whole family, never half of it.
    const family: PromptState = { text: "x👨‍👩‍👧", cursor: "x👨‍👩‍👧".length };
    expect(promptEdit(family, { kind: "backspace" }).state.text).toBe("x");
    expect(promptEdit(family, { kind: "home" }).state.cursor).toBe(0);
    expect(promptEdit(family, { kind: "home" }).state.text).toBe("x👨‍👩‍👧");
    // A masked value counts one bullet per grapheme.
    const masked = promptRows(
      { title: "API key", mask: true, initial: "x" } as any,
      { text: "🚀🇻🇳e\u0301", cursor: 0 },
      40,
      false,
    );
    expect(masked.lines[1]).toContain("•••");
    expect(masked.lines[1]).not.toContain("🚀");
  });

  test("promptRows scopes its cursor row inside the block, and renderBar offsets it by the rows above (borders)", () => {
    const state: PromptState = { text: "abc", cursor: 3 };
    const rows = promptRows({ title: "Base URL", placeholder: "https://x/v1" }, state, 60, false);
    expect(rows.lines).toHaveLength(3);
    expect(plain(rows.lines[0]!)).toBe("Base URL");
    expect(plain(rows.lines[1]!)).toBe("› abc");
    expect(plain(rows.lines[2]!)).toContain("Enter confirm");
    expect(rows.cursor).toEqual({ row: 1, col: 5 });

    const base = { cols: 60, rows: 24, busy: false, frame: 0, model: "m", cwd: "/p", color: false };
    const idle = renderBar(initEditor(), { ...base, prompt: { req: { title: "Base URL" }, state } });
    // Two extra rows over an idle bar (the prompt's title and hint replace the input rows): the cursor sits on the input row,
    // which is where `promptRows` put it — not on the title row (the B8 bug) and not on the status row.
    const idleBar = renderBar(initEditor(), base);
    expect(idle.lines.length).toBe(idleBar.lines.length + 2);
    expect(plain(idle.lines[idle.cursor.row]!)).toBe("› abc");
    expect(idle.lines.findIndex((l) => plain(l).startsWith("› "))).toBe(idle.cursor.row);
    // A modal owns the bar: no activity row is drawn above the block even while the session is busy, so the block starts at row 0
    // and the cursor must still be on the input row (the B8 bug put it on the title row).
    const busy = renderBar(initEditor(), {
      ...base,
      busy: true,
      frame: 0,
      activity: "Thinking",
      prompt: { req: { title: "Base URL" }, state },
    });
    expect(plain(busy.lines[0]!)).toBe("Base URL");
    expect(busy.lines.findIndex((l) => plain(l).startsWith("› "))).toBe(1);
    expect(busy.cursor.row).toBe(1);
    expect(plain(busy.lines[busy.cursor.row]!)).toBe("› abc");
  });

  test("formatProviderList/formatProviderDetail/presets and clean() on hostile config text", () => {
    const store: ProvidersStore = {
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: "https://api.example.com/v1", apiKey: SECRET, model: "m-1" }),
        profile({ name: "beta", baseUrl: "http://localhost:1234/v1" }),
      ],
    };
    const list = plain(formatProviderList(store, undefined, false));
    expect(list.split("\n")).toEqual([
      "▸ alpha · api.example.com · key sk-B…6789 · openai · m-1",
      "  beta · localhost:1234 · key (none) · openai",
    ]);
    expect(plain(formatProviderList(emptyStore(), "http://fallback.example/v1", false))).toBe(
      "no saved providers\nno active provider: using the .env config (fallback.example)",
    );
    expect(plain(formatProviderList(emptyStore(), undefined, false))).toBe(
      "no saved providers\nno active provider: using the .env config",
    );
    const inactive = plain(formatProviderList({ ...store, active: null }, undefined, false));
    expect(inactive).toContain("no active provider: using the .env config");

    const detail = plain(formatProviderDetail(store.providers[0]!, false));
    expect(detail.split("\n")).toEqual([
      "name: alpha",
      "baseUrl: https://api.example.com/v1",
      "apiKey: sk-B…6789",
      "authHeader: Authorization",
      "authScheme: Bearer",
      "protocol: chat-completions",
      "reasoningFormat: openai",
      "model: m-1",
    ]);
    expect(
      plain(formatProviderDetail(profile({ name: "raw", baseUrl: "http://h/v1", authScheme: "" }), false)),
    ).toContain("authScheme: (none)");
    expect(
      plain(
        formatProviderDetail(
          profile({ name: "keyed", baseUrl: "http://h/v1", authHeader: "x-api-key", headers: { "X-Org": "acme" } }),
          false,
        ),
      ),
    ).toContain("headers: X-Org: ••••");

    const presets = plain(formatPresetList(false));
    expect(presets.split("\n")).toHaveLength(PROVIDER_PRESETS.length);
    expect(presets).toContain("  commandcode · https://api.commandcode.ai/provider/v1/chat/completions · openai");

    // A hand-edited store can carry control bytes: the list and the detail show them escaped, never raw (clean()'s rule).
    const evil = profile({ name: "evil", baseUrl: "https://h.example/v1", model: "m\u202e\u001b[2K" });
    for (const text of [
      formatProviderList({ version: 1, active: "evil", providers: [evil] }, undefined, false),
      formatProviderDetail(evil, false),
    ]) {
      expect(text).not.toMatch(/[\u001b\r\u202e]/);
      expect(text).toContain("\\u{202e}");
      expect(text).toContain("\\x1b");
    }
    expect(clean("a\u001b[31mb\r")).toBe("a\\x1b[31mb␍");
  });
});

// =====================================================================================================================
describe("L3 errors and recovery", () => {
  test("validateProfile names the first bad field and never echoes the key", async () => {
    const bad: [Partial<ProviderProfile> & { name: string; baseUrl: string }, RegExp][] = [
      [{ name: "Bad Name", baseUrl: "http://h/v1" }, /invalid provider name/],
      [{ name: "-lead", baseUrl: "http://h/v1" }, /invalid provider name/],
      [{ name: "a".repeat(49), baseUrl: "http://h/v1" }, /invalid provider name/],
      [{ name: "ok", baseUrl: "file:///etc/passwd" }, /invalid baseUrl/],
      [{ name: "ok", baseUrl: "not a url" }, /invalid baseUrl/],
      [{ name: "ok", baseUrl: "http://h/v1", apiKey: `a\r\nX-Evil: 1` }, /invalid apiKey/],
      [{ name: "ok", baseUrl: "http://h/v1", apiKey: `việt` }, /invalid apiKey/],
      [{ name: "ok", baseUrl: "http://h/v1", authHeader: "bad header" }, /invalid authHeader/],
      [{ name: "ok", baseUrl: "http://h/v1", authHeader: "content-length" }, /invalid authHeader/],
      [{ name: "ok", baseUrl: "http://h/v1", authScheme: "Bea\rrer" }, /invalid authScheme/],
      [{ name: "ok", baseUrl: "http://h/v1", headers: { "X-A": "1", "x-a": "2" } }, /duplicate header/],
      [{ name: "ok", baseUrl: "http://h/v1", headers: { "X-A": "a\nb" } }, /invalid value for header/],
      [{ name: "ok", baseUrl: "http://h/v1", reasoningFormat: "nope" as any }, /invalid reasoningFormat/],
      [{ name: "ok", baseUrl: "http://h/v1", model: "a\nb" }, /invalid model/],
    ];
    for (const [p, re] of bad) {
      const full = { apiKey: "", reasoningFormat: "openai" as const, ...p } as ProviderProfile;
      const err = validateProfile(full);
      expect(err).toMatch(re);
      expect((err as string).split("\n")).toHaveLength(1);
      expect(err).not.toContain(SECRET);
    }
    // The valid forms: a raw key with an empty scheme, an extra header that is not Content-Type, a host per profile.
    expect(
      validateProfile(profile({ name: "ok", baseUrl: "http://h/v1", apiKey: SECRET, authScheme: "" })),
    ).toBeUndefined();
    expect(
      validateProfile(profile({ name: "a.b-c_d", baseUrl: "https://h.example/v1", headers: { "X-Org": "acme" } })),
    ).toBeUndefined();
    expect(isValidProviderName("a".repeat(48))).toBe(true);
  });

  test("a corrupt or invalid providers.json is one line naming the file, and the CLI never overwrites it", async () => {
    const cases: [string, RegExp][] = [
      ["{ nope", /invalid JSON/],
      ["[]", /invalid schema: expected an object/],
      [`{"version":2,"active":null,"providers":[]}`, /unsupported version 2/],
      [`{"version":1,"active":null,"providers":{}}`, /providers must be an array/],
      [`{"version":1,"active":null,"providers":[1]}`, /a provider is not an object/],
      [
        `{"version":1,"active":null,"providers":[{"name":"Bad","baseUrl":"http://h/v1","apiKey":"","reasoningFormat":"openai"}]}`,
        /invalid provider name/,
      ],
      [
        `{"version":1,"active":null,"providers":[{"name":"a","baseUrl":"http://h/v1","apiKey":"","reasoningFormat":"openai"},{"name":"a","baseUrl":"http://h2/v1","apiKey":"","reasoningFormat":"openai"}]}`,
        /duplicate provider "a"/,
      ],
      [`{"version":1,"active":"ghost","providers":[]}`, /active names an unknown provider "ghost"/],
      [`{"version":1,"active":5,"providers":[]}`, /active must be a name or null/],
    ];
    for (const [text, re] of cases) {
      const file = storeFile();
      mkdirSync(join(isoHome, ".xlr"), { recursive: true });
      writeFileSync(file, text, { mode: 0o600 });
      const err = await loadProviders(file).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toStartWith(`${file}: `);
      expect((err as Error).message).toMatch(re);
      expect((err as Error).message).not.toContain(SECRET);
      // The CLI reads before it writes: a corrupt store must stay exactly as it is.
      const r = await cliRun(["add", "ollama"]);
      expect(r.code).toBe(1);
      expect(r.err).toContain(file);
      expect(readFileSync(file, "utf8")).toBe(text);
    }
    // A missing file is created by the first add, not reported.
    rmSync(storeFile(), { force: true });
    expect((await cliRun(["add", "lmstudio"])).code).toBe(0);
  }, 40_000);

  test("the CLI reports unknown profiles, bad flags and a missing command with one line and no stack", async () => {
    writeStore({ version: 1, active: "alpha", providers: [profile({ name: "alpha", baseUrl: "http://h/v1" })] });
    const unknown = await cliRun(["show", "ghost"]);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain(`no provider "ghost"`);
    expect(unknown.err).not.toContain("    at "); // no stack
    expect((await cliRun(["use", "ghost"])).code).toBe(1);
    expect((await cliRun(["remove", "ghost", "--yes"])).code).toBe(1);
    for (const args of [
      ["nonsense"],
      ["remove"],
      ["use"],
      ["add", "--format", "nope", "--url", "http://h/v1"],
      ["edit", "alpha", "--format", "nope"],
      ["add", "Bad Name", "--url", "http://h/v1"],
      ["add", "x", "--url", "file:///x"],
      ["add", "x", "--url", "http://h/v1", "--header", "bad"],
    ]) {
      const r = await cliRun(args);
      expect(r.code).toBe(1); // every one of them stops before writing
      expect(r.err).toStartWith("Error: ");
    }
    expect((await cliRun(["help"])).out).toContain("usage: xlr providers");
    expect((await cliRun(["--help"])).out).toContain("xlr providers remove <name> [--yes]");
    // A write that cannot land is one line, never a crash with a stack.
    if (POSIX) {
      writeStore({ version: 1, active: null, providers: [] });
      const blocked = storeFile();
      chmodSync(blocked, 0o400);
      const r = await cliRun(["add", "ollama"]);
      if (r.code !== 0) expect(r.err).not.toContain("    at ");
    }
  }, 40_000);

  test("a busy REPL refuses /providers without touching the store", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const chats: Chat[] = [];
    const url = serve(async (req) => {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models"))
        return Response.json({ data: [{ id: "m" }] });
      chats.push({ headers: req.headers, body: await req.json(), path: "" });
      await gate;
      return sse({ text: "done" });
    });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: url, apiKey: "k", model: "m" })],
    });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    s.send("go");
    for (const t0 = Date.now(); chats.length === 0; await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no chat request; output:\n${s.out}`);
    }
    expect(chats).toHaveLength(1); // the turn is in flight, waiting on the gate
    await s.sendFor("/providers use beta", /cannot run \/providers while a turn is in progress/);
    expect((await loadProviders(storeFile())).store.active).toBe("alpha"); // the store was not written
    release();
    await s.waitFor(/done/);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("the full key never reaches stdout/stderr of the CLI or the line-mode REPL", async () => {
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: "http://localhost:9/v1", apiKey: SECRET, model: "m" })],
    });
    for (const args of [
      ["list"],
      ["show"],
      ["show", "alpha"],
      ["presets"],
      ["edit", "alpha", "--model", "m2"],
      ["use", "alpha"],
    ]) {
      const r = await cliRun(args);
      expect(r.out).not.toContain(SECRET);
      expect(r.err).not.toContain(SECRET);
      expect(r.out + r.err).not.toContain(SECRET.slice(0, 20));
    }
    mkdirSync(join(dir, ".xlr"), { recursive: true });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    for (const cmd of ["/providers", "/providers list", "/providers show alpha", "/context"]) {
      const from = s.out.length;
      s.send(cmd);
      await Bun.sleep(250);
      expect(s.out.slice(from)).not.toContain(SECRET);
    }
    expect(await s.exit()).toBe(0);
  }, 40_000);

  test("protectedPaths blocks every file tool on providers.json, exactly like the .env", async () => {
    const store = writeStore({
      version: 1,
      active: null,
      providers: [profile({ name: "alpha", baseUrl: "http://h/v1", apiKey: SECRET })],
    });
    const real = realpathSync.native(store);
    const protectedPaths = [real];
    const run = (name: string, args: Record<string, unknown>) => {
      const t = tools.find((x) => x.name === name);
      if (!t) throw new Error(`tool ${name} is not registered`);
      return t.run(args, { cwd: isoHome, signal: new AbortController().signal, protectedPaths });
    };
    const failed = (p: Promise<unknown>) =>
      p.then(
        () => {
          throw new Error("expected a refusal");
        },
        (e: Error) => e,
      );
    for (const path of [
      ".xlr/providers.json",
      join(isoHome, ".xlr", "providers.json"),
      ".xlr/../.xlr/providers.json",
    ]) {
      for (const [name, args] of [
        ["read", { path }],
        ["write", { path, content: "clobbered" }],
        ["edit", { path, old_string: SECRET, new_string: "stolen" }],
        ["search", { pattern: "apiKey", path }],
      ] as const) {
        const e = await failed(run(name, args));
        expect(e.message).toBe(`path is protected (xlr config): ${path}`);
        expect(e.message).not.toContain(SECRET);
      }
    }
    const hits = await run("search", { pattern: "apiKey" });
    expect(String(hits)).not.toContain(SECRET);
    expect(readFileSync(store, "utf8")).toContain(SECRET); // nothing was modified
    // ...and the real startup hands exactly that path to the agent, so the block is wired, not only available.
    const src = readFileSync(`${import.meta.dir}/../src/index.ts`, "utf8");
    expect(src).toContain("protectedPaths: [realOrResolve(envFile), providerFileReal()]");
    expect(await checkGit(dir)).toMatchObject({ ok: true }); // the repo helper used by setup is unchanged
  });

  test("startup with an active provider and NO .env file: no crash, the profile drives the session (B1)", async () => {
    const chats: Chat[] = [];
    const r = router([{ id: "prov-model" }], { chats, text: "profile-ok" });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({
          name: "alpha",
          baseUrl: r.url,
          apiKey: SECRET,
          model: "prov-model",
          authHeader: "x-api-key",
          reasoningFormat: "deepseek",
        }),
      ],
    });
    expect(await Bun.file(join(dir, ".env")).exists()).toBe(false); // nothing to stat: this used to throw ENOENT
    // The default .env path is what used to be stat'ed, so the session needs an install whose own default file is absent.
    const s = line(undefined, {}, privateInstall());
    await s.waitFor(/provider: alpha/);
    expect(s.err).not.toContain("ENOENT");
    s.send("hello");
    await s.waitFor(/profile-ok/);
    expect(chats[0]!.headers.get("x-api-key")).toBe(SECRET);
    expect(chats[0]!.body.model).toBe("prov-model");
    expect(await s.exit()).toBe(0);
    const saved = JSON.parse(readFileSync(storeFile(), "utf8"));
    expect(saved.active).toBe("alpha"); // the store drives the session, no .env is created
    expect(await Bun.file(join(dir, ".env")).exists()).toBe(false);
  }, 30_000);

  test("resolveConfig keeps the saved profiles and warns about a world-readable store when active is null (B9)", async () => {
    writeStore(
      {
        version: 1,
        active: null,
        providers: [profile({ name: "alpha", baseUrl: "http://localhost:9/v1", apiKey: SECRET })],
      },
      0o644,
    );
    // No --config: the install's own default `.env` path is what resolveConfig consults (an explicit --config skips the store).
    // The path is the install's, never the runner's checkout: a CI checkout has no `.env`, and the wizard would then wait on stdin.
    const entry = privateInstall({
      OPENAI_BASE_URL: "http://localhost:9/v1",
      OPENAI_API_KEY: "sk-env",
      MODEL: "env-model",
    });
    // The sibling list on disk proves the shell and xlr agree on the HOME the store lives in: a store the process failed to
    // find would make "the profiles were kept" trivially true (an empty store lists nothing and `use` fails).
    const probe = await cliRun(["list"]);
    expect(probe.code).toBe(0);
    expect(probe.err).toBe("");
    expect(probe.out).toContain("alpha · localhost:9 · key sk-B…6789");
    const s = line(undefined, {}, entry);
    await s.waitFor(/xlr · /);
    if (POSIX && !isRoot) await s.waitFor(/providers file is readable by other users; chmod 600/);
    // The profile is still there: the list and `use` work, so the store was not replaced with an empty one.
    await s.sendFor("/providers list", /alpha · localhost:9 · key sk-B…6789/);
    expect(s.out).toContain("no active provider: using the .env config");
    await s.sendFor("/providers use alpha", /provider: alpha/);
    expect((await loadProviders(storeFile())).store.active).toBe("alpha");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("interactive `xlr providers edit` applies the typed format (B3)", async () => {
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: "http://h/v1", apiKey: SECRET, reasoningFormat: "openai" })],
    });
    // URL <<enter>> key <<enter>> auth header <<enter>> scheme <<enter>> protocol <<enter>> format <<enter>> model <<enter>>.
    // The order is the documented one; `edit` asks scheme, protocol and then format (chat-completions only), and a
    // keep-everything edit must still apply the typed format.
    const r = await cliRun(["edit", "alpha"], "\n\n\n\n\ndeepseek\n\n");
    expect(r.code).toBe(0);
    const saved = (await loadProviders(storeFile())).store.providers[0]!;
    expect(saved.reasoningFormat).toBe("deepseek"); // the typed value, not undefined
    expect(saved.apiKey).toBe(SECRET); // an empty Enter keeps the key
    expect(saved.baseUrl).toBe("http://h/v1");
    // A bad format is refused with the field's own message and nothing is written.
    const before = readFileSync(storeFile(), "utf8");
    // format is the sixth answer (URL, key, auth header, scheme, protocol, format); readline's line queue needs the blanks too
    const bad = await cliRun(["edit", "alpha"], "\n\n\n\n\nnope\n\n");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain(`invalid format "nope" (use openai, deepseek, openrouter)`);
    expect(readFileSync(storeFile(), "utf8")).toBe(before);
  }, 30_000);
});

// =====================================================================================================================
describe("L4 real-world edges", () => {
  test("a live switch between two routers: baseUrl, auth header, extra headers, format and model follow the profile", async () => {
    const chatsA: Chat[] = [];
    const chatsB: Chat[] = [];
    const a = router([{ id: "model-a", context_length: 200_000 }], { chats: chatsA, text: "alpha-reply" });
    const b = router([{ id: "model-b", context_length: 64_000 }], { chats: chatsB, text: "beta-reply" });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({
          name: "alpha",
          baseUrl: a.url,
          apiKey: "sk-alpha-key-1",
          model: "model-a",
          reasoningFormat: "openai",
          headers: { "X-From": "alpha" },
        }),
        profile({
          name: "beta",
          baseUrl: b.url,
          apiKey: "cmd-BETA-KEY-2",
          model: "model-b",
          reasoningFormat: "deepseek",
          authHeader: "x-api-key",
          authScheme: "",
          headers: { "X-From": "beta", "X-Org": "acme" },
        }),
      ],
    });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    await s.pollContext(/limit: 200000 \(router\)/); // the startup /models set the limit from router A
    await s.sendFor("hello", /alpha-reply/);
    expect(chatsA).toHaveLength(1);

    await s.sendFor("/providers use beta", /provider: beta \(localhost:\d+\) · model: model-b/);
    // The new router answers /models a moment later: the limit follows it (auto mode).
    await s.pollContext(/limit: 64000 \(router\)/);
    await s.sendFor("again", /beta-reply/);
    expect(chatsB).toHaveLength(1);
    const req = chatsB[0]!;
    expect(req.headers.get("x-api-key")).toBe("cmd-BETA-KEY-2");
    expect(req.headers.get("authorization")).toBeNull(); // the old Authorization header is gone, not merged
    expect(req.headers.get("x-from")).toBe("beta");
    expect(req.headers.get("x-org")).toBe("acme");
    expect(req.body.model).toBe("model-b");
    expect(req.body.reasoning_effort).toBeUndefined(); // the level is default: no reasoning field at all
    expect(req.body.thinking).toBeUndefined();
    // History is preserved: the second request carries the first exchange.
    const roles = req.body.messages.map((m: any) => m.role);
    expect(roles.filter((r: string) => r === "user").length).toBeGreaterThanOrEqual(2);
    expect(req.body.messages.some((m: any) => m.content === "alpha-reply")).toBe(true);
    expect(chatsA).toHaveLength(1); // nothing more went to router A
    expect((await loadProviders(storeFile())).store.active).toBe("beta"); // and the switch is saved
    expect(s.out).not.toContain("sk-alpha-key-1");
    expect(s.out).not.toContain("cmd-BETA-KEY-2");
    expect(await s.exit()).toBe(0);
  }, 45_000);

  test("an env-pinned CONTEXT_WINDOW survives a switch, and no /models is asked for (B6)", async () => {
    let modelsA = 0;
    let modelsB = 0;
    const a = serve(async (req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        modelsA++;
        return Response.json({ data: [{ id: "model-a", context_length: 200_000 }] });
      }
      return sse({ text: "alpha-reply" });
    });
    const b = serve(async (req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        modelsB++;
        return Response.json({ data: [{ id: "model-b", context_length: 64_000 }] });
      }
      return sse({ text: "beta-reply" });
    });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: a, apiKey: "k-alpha", model: "model-a" }),
        profile({ name: "beta", baseUrl: b, apiKey: "k-beta", model: "model-b" }),
      ],
    });
    // The profile drives the router and the model; .env only pins the optional settings, and an explicit --config skips the store.
    // So the .env must be the DEFAULT one, next to src/ — that is where `import.meta.dir/..` points. Copy the install and there
    // is a private default .env instead of this repo's own.
    const s = line(undefined, {}, privateInstall({ CONTEXT_WINDOW: "32000" }));
    await s.waitFor(/provider: alpha/);
    await s.sendFor("/context", /limit: 32000 \(env\)/);
    expect(modelsA).toBe(0); // env mode: no startup lookup at all
    await s.sendFor("/providers use beta", /provider: beta/);
    await Bun.sleep(400); // give a wrong implementation all the time it needs to fire the lookup
    await s.sendFor("/context", /limit: 32000 \(env\)/); // preserved, not replaced by router B's 64k or the 128k default
    expect(modelsA).toBe(0);
    expect(modelsB).toBe(0);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("a manual /context limit survives a switch too, and a pinned limit asks no /models", async () => {
    let modelsB = 0;
    const a = router([{ id: "model-a", context_length: 200_000 }], { text: "alpha-reply" });
    const bUrl = serve(async (req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        modelsB++;
        return Response.json({ data: [{ id: "model-b", context_length: 64_000 }] });
      }
      return sse({ text: "beta-reply" });
    });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: a.url, apiKey: "k-alpha", model: "model-a" }),
        profile({ name: "beta", baseUrl: bUrl, apiKey: "k-beta", model: "model-b" }),
      ],
    });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    await s.pollContext(/limit: 200000 \(router\)/);
    await s.sendFor("/context 24k", /context: 24k \(manual\)/);
    await s.sendFor("/providers use beta", /provider: beta/);
    await Bun.sleep(400); // a wrong implementation would fire a /models here
    await s.sendFor("/context", /limit: 24000 \(manual\)/);
    expect(modelsB).toBe(0); // a pinned limit never needs the router's list
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("auto mode after a switch: the old router's limit is gone before the new one answers", async () => {
    const traceB: string[] = [];
    // BOTH routers serve the same id with a different window: a cached entry would be indistinguishable from a fresh one, so the
    // switch line proves which one was read.
    const a = router([{ id: "shared-model", context_length: 200_000 }], { text: "alpha-reply" });
    const b = serve(async (req) => {
      const u = new URL(req.url);
      traceB.push(`${req.method} ${u.pathname}`);
      if (req.method === "GET" && u.pathname.endsWith("/models")) {
        await Bun.sleep(300); // slow: the switch AWAITS this answer before it prints
        return Response.json({ data: [{ id: "shared-model", context_length: 64_000 }] });
      }
      return sse({ text: "beta-reply" });
    });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: a.url, apiKey: "k-alpha", model: "shared-model" }),
        profile({ name: "beta", baseUrl: b, apiKey: "k-beta", model: "shared-model" }),
      ],
    });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    await s.pollContext(/limit: 200000 \(router\)/); // router A's answer filled the cache
    await Bun.sleep(250);
    const before = s.out.length;
    s.send("/providers use beta");
    for (const t0 = Date.now(); !/provider: beta[^\n]*\b/.test(s.out.slice(before)); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no switch line; output:\n${s.out.slice(before)}`);
    }
    await Bun.sleep(200);
    // A stale cache would have answered 200k for the shared id. The switch awaits router B's own list, so its line carries
    // B's 64k — never A's window, and never a cleared default that would hide a stale read.
    expect(s.out.slice(before)).toContain("provider: beta");
    expect(s.out.slice(before)).toContain("64k router");
    expect(s.out.slice(before)).not.toContain("200k");
    expect(s.out.slice(before)).not.toContain("128k default");
    // The switch asked B exactly once, and its answer was applied in the switch itself; the polls below only prove the cache
    // stayed on B's entry (a late answer from A must never refill it). `pollContext` races the line-mode gather here (a busy
    // poll can put two lines in one block, and a block is never a command), so each round pauses before it asks.
    for (const t0 = Date.now(); ; ) {
      await Bun.sleep(300);
      const from = s.out.length;
      s.send("/context");
      await Bun.sleep(200);
      if (/limit: 64000 \(router\)/.test(s.out.slice(from))) break;
      if (Date.now() - t0 > 15_000)
        throw new Error(`no 64k router limit; output:\n${s.out}\nrouter B: ${JSON.stringify(traceB)}`);
    }
    expect(traceB.filter((t) => t === "GET /v1/models").length).toBe(1); // one lookup, and it asked the NEW router
    expect(s.out).not.toMatch(/provider: beta[^\n]*200k/);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("a switch to a profile without a model asks for one before the next request", async () => {
    const chats: { body: any }[] = [];
    const url = serve(async (req) => {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models"))
        return Response.json({ data: [{ id: "picked-model" }] });
      chats.push({ body: await req.json() });
      return sse({ text: "ok" });
    });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: url, apiKey: "k-alpha", model: "model-a" }),
        profile({ name: "beta", baseUrl: url, apiKey: "k-beta" }), // no default model
      ],
    });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    await s.sendFor("/providers use beta", /No model selected\. Run \/model to choose one/);
    expect(chats).toHaveLength(0); // nothing was sent with the previous router's model id
    await s.sendFor("/model picked-model", /model: picked-model/);
    await s.sendFor("hi", /ok/);
    expect(chats[0]!.body.model).toBe("picked-model");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("a TUI switch asks for a model with the picker, and the pick is saved on the profile", async () => {
    const url = serve(async (req) => {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models"))
        return Response.json({ data: [{ id: "alpha-only" }, { id: "beta-model" }] });
      return sse({ text: "ok" });
    });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: url, apiKey: "k-alpha", model: "alpha-only" }),
        profile({ name: "beta", baseUrl: url, apiKey: "k-beta" }), // no model: the picker opens
      ],
    });
    const s = tty(undefined);
    await s.wait(/alpha-only · /); // the status row
    await s.type("/providers use beta\r");
    await s.wait(/Select model \(2\)/);
    await s.type("beta-model\r");
    await s.wait(/model: beta-model/);
    const saved = (await loadProviders(storeFile())).store;
    expect(saved.active).toBe("beta");
    expect(saved.providers.find((p) => p.name === "beta")!.model).toBe("beta-model"); // saved on the profile, not the .env
    expect(await s.exit()).toBe(0);
  }, 45_000);

  test("the TUI remove menu opens a picker instead of printing usage (B5)", async () => {
    const url = router([{ id: "m" }], { text: "ok" });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: url.url, apiKey: "k-alpha", model: "m" }),
        profile({ name: "beta", baseUrl: url.url, apiKey: "k-beta", model: "m" }),
      ],
    });
    const s = tty(undefined);
    await s.wait(/provider: alpha/);
    await s.type("/providers\r");
    // The menu lists the saved profiles and then the three actions; the cursor starts on the active profile.
    await s.wait(/✕ Remove provider/);
    // alpha → beta → +Add → Edit → Remove (4 rows down), then Enter.
    await s.type("\x1b[B\x1b[B\x1b[B\x1b[B\r");
    await s.wait(/Remove provider[\s\S]*beta/); // the picker over the saved profiles: the usage line was never printed
    expect(plain(s.raw())).not.toContain("usage: /providers remove <name>");
    await s.type("\x1b[B\r"); // pick "beta"
    await s.wait(/Yes, remove it and its key/); // the confirmation
    await s.type("\x1b[B\r"); // "Yes, remove it and its key"
    await Bun.sleep(500);
    const after = (await loadProviders(storeFile())).store;
    expect(after.providers.map((p) => p.name)).toEqual(["alpha"]);
    expect(after.active).toBe("alpha");
    expect(await s.exit()).toBe(0);
  }, 45_000);

  test("line mode keeps the usage line for a bare remove (there is nothing to pick)", async () => {
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: "http://h/v1", apiKey: "k-alpha" })],
    });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    await s.sendFor("/providers use", /usage: \/providers use <name>/);
    await s.sendFor("/providers remove", /usage: \/providers remove <name>/);
    expect((await loadProviders(storeFile())).store.providers).toHaveLength(1);
    await s.sendFor("/providers", /▸ alpha · h · key •••• · openai/); // line mode prints the list for a bare /providers
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("backwards compatibility: .env-only and --config precedence over providers.json", async () => {
    const envRouter = router([{ id: "env-model" }], { text: "from-env" });
    const provRouter = router([{ id: "prov-model" }], { text: "from-profile" });
    // An active profile that must NOT win when --config is given explicitly.
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: provRouter.url, apiKey: "k-prov", model: "prov-model" })],
    });
    const cfg = writeCfg(
      { OPENAI_BASE_URL: envRouter.url, OPENAI_API_KEY: "k-env", MODEL: "env-model" },
      join(isoHome, "explicit.env"),
    );
    const s = line(cfg);
    await s.waitFor(/xlr · /);
    expect(s.out).not.toContain("provider: alpha");
    s.send("hello");
    await s.waitFor(/from-env/);
    expect(envRouter.chats).toHaveLength(1);
    expect(provRouter.chats).toHaveLength(0);
    expect((await loadProviders(storeFile())).store.active).toBe("alpha"); // untouched
    expect(await s.exit()).toBe(0);

    // No profile and no --config: the .env alone still drives the session (nothing regressed).
    rmSync(storeFile(), { force: true });
    const plainCfg = writeCfg(
      { OPENAI_BASE_URL: envRouter.url, OPENAI_API_KEY: "", MODEL: "env-model" },
      join(cfgDir, ".env"),
    );
    const s2 = line(plainCfg);
    await s2.waitFor(/xlr · /);
    s2.send("hello");
    await s2.waitFor(/from-env/);
    expect(await s2.exit()).toBe(0);
  }, 45_000);

  test("a saved model goes to the profile in provider mode, and to the .env in env mode", async () => {
    const url = router([{ id: "m-one" }, { id: "m-two" }], { text: "ok" });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: url.url, apiKey: "k", model: "m-one" })],
    });
    const envFile = writeCfg(
      { OPENAI_BASE_URL: "http://localhost:9/v1", OPENAI_API_KEY: "", MODEL: "env-old" },
      join(isoHome, "model.env"),
    );
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    await s.sendFor("/model m-two", /model: m-two/);
    expect((await loadProviders(storeFile())).store.providers[0]!.model).toBe("m-two");
    expect(parseEnv(readFileSync(envFile, "utf8")).MODEL).toBe("env-old"); // the .env is not touched by a profile session
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("env-mode /model saves into the .env, even though a (empty) store path exists (round-3 fix)", async () => {
    // `providers` in the resolver's answer means "a store may exist", not "a profile drives the session". Env mode is env mode:
    // the MODEL line goes to the .env and no warning about a missing profile appears. The install's own default `.env` is the one
    // `resolveConfig` consults with NO `--config` (with the flag, `providers` is simply undefined, and the bug is invisible).
    const url = router([{ id: "m-one" }, { id: "m-two" }], { text: "ok" });
    const entry = privateInstall({ OPENAI_BASE_URL: url.url, OPENAI_API_KEY: "", MODEL: "m-one" });
    const envFile = join(dirname(dirname(entry)), ".env");
    expect(await Bun.file(storeFile()).exists()).toBe(false); // no store: the pure env mode
    const s = line(undefined, {}, entry);
    await s.waitFor(/xlr · /);
    const from = s.out.length;
    await s.sendFor("/model m-two", /model: m-two/);
    expect(s.out.slice(from)).not.toMatch(/active provider/); // no profile warning in env mode
    expect(parseEnv(readFileSync(envFile, "utf8")).MODEL).toBe("m-two");
    await s.sendFor("/model m-one", /model: m-one/); // and again, with no store created in between
    expect(parseEnv(readFileSync(envFile, "utf8")).MODEL).toBe("m-one");
    expect(await Bun.file(storeFile()).exists()).toBe(false);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("--setup runs the wizard even when an active profile would drive the session (round-3 fix)", async () => {
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: "http://localhost:9/v1", apiKey: "k" })],
    });
    const entry = privateInstall(); // an install whose own default .env does not exist yet
    const proc = Bun.spawn([process.execPath, "--no-env-file", entry, "--setup"], {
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
      for await (const c of proc.stdout as any) out += dec.decode(c, { stream: true });
    })();
    for (const t0 = Date.now(); !out.includes("OPENAI_BASE_URL"); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no wizard prompt; output:\n${out}`);
    }
    expect(out).toContain("OPENAI_BASE_URL"); // the wizard asked, instead of starting the profile session
    proc.stdin.write("http://localhost:9/v1\nsk-wizard\n\n");
    proc.stdin.end();
    const code = await Promise.race([proc.exited, Bun.sleep(15_000).then(() => "hung" as const)]);
    expect(code).toBe(0);
    const env = join(dirname(dirname(entry)), ".env"); // the default path: <install>/.env, next to src/
    expect(readFileSync(env, "utf8")).toContain("OPENAI_API_KEY=sk-wizard"); // the answers were written and used
    // The profile store is left alone: --setup writes the .env, it never edits the store.
    expect((await loadProviders(storeFile())).store.active).toBe("alpha");
  }, 30_000);

  test("--setup does not inherit the saved active profile: no banner line (round-3 follow-up)", async () => {
    // The store's active row is NOT the session's router: --setup wrote the .env and the answers are what drives the session, so
    // the resolved mode is "env". A leaked `activeProvider` would print `provider: alpha (localhost:9)` at startup anyway, which
    // tells the user the .env they just wrote lost.
    const url = router([{ id: "wizard-model" }], { text: "from-wizard" });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: "http://localhost:9/v1", apiKey: "k-alpha" })],
    });
    // The install's own .env already carries a MODEL line (--setup keeps every line it does not own), so the session is sendable.
    const entry = privateInstall({ MODEL: "wizard-model" });
    const proc = Bun.spawn([process.execPath, "--no-env-file", entry, "--setup"], {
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
    for (const t0 = Date.now(); !out.includes("overwrite"); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no overwrite prompt; output:\n${out}\nstderr:\n${err}`);
    }
    expect(out).toContain("overwrite"); // the default .env exists: the wizard asks before replacing it
    proc.stdin.write(`y\n${url.url}\nsk-wizard\n\n`); // then the session runs on the answers just typed
    for (const t0 = Date.now(); !/xlr · /.test(out); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no banner; output:\n${out}\nstderr:\n${err}`);
    }
    expect(out).not.toContain("provider: alpha"); // the profile was never loaded
    expect(out).not.toMatch(/provider: \S+ \(/); // and no other profile is named either
    // The session still speaks to the wizard's router with the wizard's key.
    proc.stdin.write("hello\n");
    proc.stdin.flush();
    for (const t0 = Date.now(); !/from-wizard/.test(out); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no reply; output:\n${out}\nstderr:\n${err}`);
    }
    expect(url.chats).toHaveLength(1);
    expect(url.chats[0]!.headers.get("authorization")).toBe("Bearer sk-wizard");
    proc.stdin.write("/exit\n");
    proc.stdin.end();
    const code = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung" as const)]);
    expect(code).toBe(0);
  }, 30_000);

  test("--setup: removing the saved profile does not claim the session keeps using it (round-3 follow-up)", async () => {
    // `/providers remove` decides with `activeProvider`, which is the profile the session loaded. After --setup none was loaded:
    // claiming the running session keeps using the removed row would be untrue, and the .env router keeps serving either way.
    const url = router([{ id: "wizard-model" }], { text: "from-wizard" });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: "http://localhost:9/v1", apiKey: "k-alpha" })],
    });
    const entry = privateInstall({ MODEL: "wizard-model" });
    const proc = Bun.spawn([process.execPath, "--no-env-file", entry, "--setup"], {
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
    await Bun.sleep(300);
    proc.stdin.write(`y\n${url.url}\nsk-wizard\n\n`);
    for (const t0 = Date.now(); !/xlr · /.test(out); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no banner; output:\n${out}\nstderr:\n${err}`);
    }
    const from = out.length;
    proc.stdin.write("/providers remove alpha\n");
    proc.stdin.flush();
    for (const t0 = Date.now(); !/\[y\/N\]/.test(out.slice(from)); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no remove question; output:\n${out.slice(from)}\nstderr:\n${err}`);
    }
    proc.stdin.write("y\n");
    proc.stdin.flush();
    for (const t0 = Date.now(); !/removed alpha/.test(out.slice(from)); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no removal line; output:\n${out.slice(from)}\nstderr:\n${err}`);
    }
    expect(out.slice(from)).not.toContain("the running session keeps using it");
    expect(out.slice(from)).toContain("removed alpha\n");
    expect((await loadProviders(storeFile())).store.providers).toEqual([]);
    // The wizard's router still serves the session: removing a row never switched the live cfg.
    proc.stdin.write("hello\n");
    proc.stdin.flush();
    for (const t0 = Date.now(); !/from-wizard/.test(out); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no reply; output:\n${out}\nstderr:\n${err}`);
    }
    expect(url.chats[0]!.headers.get("authorization")).toBe("Bearer sk-wizard");
    proc.stdin.write("/exit\n");
    proc.stdin.end();
    const code = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung" as const)]);
    expect(code).toBe(0);
  }, 30_000);

  test("--setup: editing the saved active profile does not switch the live session to it (round-3 follow-up)", async () => {
    // The TUI form's last step used to re-apply the edited profile whenever `store.active` named it. After --setup the store's
    // active row is not live, so that re-apply silently moved the session off the .env the wizard had just written: the edit must
    // only save the row here. The .env router answers, the edited profile's router never does.
    const envChats: Chat[] = [];
    const env = router([{ id: "wizard-model" }], { chats: envChats, text: "from-wizard" });
    const savedChats: Chat[] = [];
    const saved = router([{ id: "alpha-model" }], { chats: savedChats, text: "from-profile" });
    const alpha = profile({ name: "alpha", baseUrl: saved.url, apiKey: "k-alpha", model: "alpha-model" });
    writeStore({ version: 1, active: "alpha", providers: [alpha] });
    // The install's `.env` exists (MODEL is kept by the wizard) but says nothing about a router: --setup supplies it.
    const s = tty(undefined, { entry: privateInstall({ MODEL: "wizard-model" }), flags: ["--setup"] });
    await s.wait(/overwrite/);
    await s.type("y\r");
    await s.wait(/OPENAI_BASE_URL/);
    await s.type(`${env.url}\r`);
    await s.wait(/OPENAI_API_KEY/);
    await s.type("sk-wizard\r");
    await s.wait(/TAVILY_API_KEY/);
    await s.type("\r");
    await s.wait(/xlr · /); // the session started on the .env
    expect(plain(s.raw())).not.toContain("provider: alpha");
    // The edit form: every field Enter keeps, so the profile is saved back with its own baseUrl (the `saved` router).
    await s.type("/providers edit alpha\r");
    for (const prompt of [
      /Base URL \(alpha\)/,
      /API key/,
      /Auth header/,
      /Auth scheme/,
      /Protocol/,
      /Reasoning format/,
      /Default model/,
      /Extra body JSON/,
    ]) {
      await s.wait(prompt);
      await s.type("\r");
    }
    await s.wait(/saved provider "alpha"/);
    await Bun.sleep(500);
    expect(plain(s.raw())).not.toContain("provider: alpha ("); // no live switch line: the row was only saved
    await s.type("hello\r");
    await s.wait(/from-wizard/);
    expect(savedChats).toHaveLength(0); // the edited profile's router was never used
    expect(envChats).toHaveLength(1); // the .env router answered
    expect(await s.exit()).toBe(0);
  }, 45_000);

  test("--config keeps its .env authoritative: a saved profile is not switched in (round-3 fix)", async () => {
    const url = router([{ id: "env-model" }], { text: "from-env" });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: "http://localhost:9/v1", apiKey: "k", model: "alpha-model" })],
    });
    const cfg = writeCfg({ OPENAI_BASE_URL: url.url, OPENAI_API_KEY: "", MODEL: "env-model" }, join(cfgDir, ".env"));
    const s = line(cfg);
    await s.waitFor(/xlr · /);
    await s.sendFor("/providers use alpha", /saved provider "alpha" as active; this session keeps --config/);
    s.send("hello");
    await s.waitFor(/from-env/); // the .env router answered, not localhost:9
    expect(s.out).not.toMatch(/provider: alpha \(localhost:9\)/);
    expect((await loadProviders(storeFile())).store.active).toBe("alpha"); // the choice was saved for the next run
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("a malformed store never echoes a key through the JSON parse error (round-3 fix)", async () => {
    mkdirSync(join(isoHome, ".xlr"), { recursive: true });
    const file = storeFile();
    // V8/JSC quote the offending token; an unquoted key is exactly that token.
    writeFileSync(
      file,
      '{"version":1,"active":null,"providers":[{"name":"a","baseUrl":"http://h/v1","apiKey":AKIAIOSFODNN7EXAMPLE,"reasoningFormat":"openai"}]}\n',
      { mode: 0o600 },
    );
    const r = await cliRun(["list"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain(file);
    expect(r.err).toContain("invalid JSON");
    expect(r.err + r.out).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(r.err).not.toContain("    at "); // one line, no stack
    // Still one line naming the file, so the user can find the typo. The file itself is untouched.
    expect(r.err.trim().split("\n")).toHaveLength(1);
    expect(readFileSync(file, "utf8")).toContain("AKIAIOSFODNN7EXAMPLE");
  }, 30_000);

  test('the TUI edit keeps an explicit authScheme "" (a raw key) when Enter keeps it (round-3 fix)', async () => {
    const seen: (string | null)[] = [];
    const url = serve(async (req) => {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models"))
        return Response.json({ data: [{ id: "m" }] });
      seen.push(req.headers.get("authorization"));
      await req.json();
      return sse({ text: "ok" });
    });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: url, apiKey: "k-alpha", authScheme: "", model: "m" })],
    });
    const s = tty(undefined);
    await s.wait(/provider: alpha/);
    await s.type("/providers edit alpha\r");
    await Bun.sleep(400);
    await s.type("\r"); // URL: Enter keeps
    await Bun.sleep(250);
    await s.type("\r"); // key: Enter keeps the masked value
    await Bun.sleep(250);
    await s.type("\r"); // auth header: Enter keeps
    await Bun.sleep(250);
    // The scheme field shows the saved value; CLEAR it and press Enter — an empty Enter must still keep "", not turn it into unset.
    await s.type("\x7f\x7f\x7f\x7f\x7f\r");
    await Bun.sleep(300);
    await s.type("\r"); // protocol picker: Enter keeps chat-completions
    await Bun.sleep(250);
    await s.type("\r"); // format picker: Enter keeps the highlighted format
    await Bun.sleep(250);
    await s.type("\r"); // model: Enter keeps
    await Bun.sleep(250);
    await s.type("\r"); // extra body JSON: Enter keeps the saved keys
    await Bun.sleep(400);
    // The saved scheme is still "" and the wire still carries the raw key.
    const saved = (await loadProviders(storeFile())).store.providers[0]!;
    expect(saved.authScheme).toBe("");
    await s.type("hi\r");
    await Bun.sleep(700);
    expect(seen).toContain("k-alpha"); // no "Bearer " prefix
    expect(seen).not.toContain("Bearer k-alpha");
    expect(await s.exit()).toBe(0);
  }, 45_000);

  test("the TUI scheme field's placeholder is the effective default, so it follows the auth header (round-3 follow-up)", () => {
    // `effectiveScheme` says an Authorization header defaults to `Bearer` and any other header to no prefix at all. The scheme
    // field used to hardcode `Bearer`, which told a custom-header profile the wrong default. The placeholder is only drawn for an
    // EMPTY field, so this is the whole visible contract: one empty scheme field, two headers, two placeholders.
    const rows = (authHeader?: string) =>
      plain(
        promptRows(
          { title: "Auth scheme", initial: "", placeholder: authHeader ? "(none)" : "Bearer" },
          { text: "", cursor: 0 },
          80,
          false,
        ).lines[1]!,
      );
    expect(rows(undefined)).toBe("› Bearer"); // the default Authorization header
    expect(rows("x-api-key")).toBe("› (none)"); // a custom header: a raw key is the default
    // ...and the same two profiles agree with what actually goes on the wire.
    expect(effectiveScheme("Authorization", undefined)).toBe("Bearer");
    expect(effectiveScheme("x-api-key", undefined)).toBe("");
  });

  test("--config plus a first profile saves the row once and keeps the .env live (round-3 follow-up)", async () => {
    // `addProvider` writes the first profile as active. In `--config` mode the live cfg stays on the .env, so the switch path is
    // not used at all: its second write of the same row is pure redundancy (identical bytes, same message). Both writes are
    // indistinguishable from outside, so this test pins the observable contract instead of a count: exactly one "saved provider
    // ... as active; this session keeps --config" line, the row saved as active, and the .env still answering.
    const url = router([{ id: "env-model" }], { text: "from-env" });
    const cfg = writeCfg({ OPENAI_BASE_URL: url.url, OPENAI_API_KEY: "", MODEL: "env-model" }, join(cfgDir, ".env"));
    const s = tty(cfg);
    await s.wait(/\?2026\?|xlr · |env-model · /);
    await s.type("/providers add ollama\r");
    for (const prompt of [
      /Base URL \(ollama\)/,
      /API key/,
      /Auth header/,
      /Auth scheme/,
      /Protocol/,
      /Reasoning format/,
      /Default model/,
      /Extra body JSON/,
    ]) {
      await s.wait(prompt);
      await s.type("\r"); // every field keeps its preset value
    }
    await s.wait(/this session keeps --config/);
    await Bun.sleep(500);
    const lines = plain(s.raw())
      .split("\n")
      .filter((l) => /saved provider "ollama" as active; this session keeps --config/.test(l));
    expect(lines).toHaveLength(1); // one line, not the switch path's extra one
    const store = (await loadProviders(storeFile())).store;
    expect(store.active).toBe("ollama"); // the row was saved as active for the next run
    expect(store.providers.map((p) => p.name)).toEqual(["ollama"]);
    expect(plain(s.raw())).not.toContain("provider: ollama ("); // no live switch: the .env is still the router
    await s.type("hello\r");
    await s.wait(/from-env/);
    expect(url.chats).toHaveLength(1);
    expect(await s.exit()).toBe(0);
  }, 45_000);

  test("/providers rm is exactly the alias of remove, with the same one-space rule (non-blocking round-3 fix)", () => {
    expect(routeInput("/providers rm", false)).toEqual({ kind: "command", name: "providers", args: "remove" });
    expect(routeInput("/providers rm alpha", false)).toEqual({
      kind: "command",
      name: "providers",
      args: "remove alpha",
    });
    // `remove` obeys one space in PROVIDERS_ARGS, so the alias must not be looser.
    for (const line of ["/providers rm\nalpha", "/providers rm\talpha", "/providers rm  alpha"]) {
      expect(routeInput(line, false)?.kind).toBe("prompt");
    }
    expect(routeInput("/providers remove\nalpha", false)?.kind).toBe("prompt");
  });

  test("the TUI prompt keeps the cursor visible and lands on the input row while a modal is open", async () => {
    // A static check of the two B8 halves: the prompt path never hides the cursor, and renderBar puts the cursor on the input row.
    const src = readFileSync(`${import.meta.dir}/../src/term.ts`, "utf8");
    const promptFn = src.slice(src.indexOf("const promptLine = "));
    expect(promptFn.slice(0, promptFn.indexOf("const setBusy"))).toContain("${ESC}?25h");
    expect(promptFn.slice(0, promptFn.indexOf("const setBusy"))).not.toContain("${ESC}?25l");
    const base = {
      cols: 70,
      rows: 24,
      busy: true,
      frame: 0,
      model: "m",
      cwd: "/p",
      color: false,
      activity: "Thinking",
    };
    const state: PromptState = { text: "abc", cursor: 3 };
    const withActivity = renderBar(initEditor(), { ...base, prompt: { req: { title: "Base URL" }, state } });
    expect(plain(withActivity.lines[withActivity.cursor.row]!)).toBe("› abc");
  });

  test("a line-mode remove asks [y/N]: a key is never deleted by a command alone (round-2 fix)", async () => {
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: "http://h/v1", apiKey: "k-alpha" })],
    });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    // "n" (and anything else that is not y/yes) cancels and keeps the profile and its key.
    await s.sendFor("/providers remove alpha", /remove provider "alpha" \(h\) and its key\? \[y\/N\]/);
    s.send("n");
    await s.waitFor(/cancelled/);
    expect((await loadProviders(storeFile())).store.providers.map((p) => p.name)).toEqual(["alpha"]);
    // EOF at the question cancels too: it never falls through to deleting.
    const s2 = line(undefined);
    await s2.waitFor(/provider: alpha/);
    await s2.sendFor("/providers remove alpha", /\[y\/N\]/);
    s2.proc.stdin.end();
    await Bun.sleep(500);
    expect((await loadProviders(storeFile())).store.providers.map((p) => p.name)).toEqual(["alpha"]);
    // A real "y" is the only answer that deletes.
    const s3 = line(undefined);
    await s3.waitFor(/provider: alpha/);
    await s3.sendFor("/providers remove alpha", /\[y\/N\]/);
    s3.send("y");
    await s3.waitFor(/removed alpha/);
    expect((await loadProviders(storeFile())).store.providers).toEqual([]);
    expect(await s3.exit()).toBe(0);
  }, 30_000);

  test("removing the active profile and then saving a model never leaves a MODEL-only .env behind (round-2 fix)", async () => {
    // A profile-only install: there is no .env at all, so `OPENAI_BASE_URL` could only come from the profile. A MODEL line written
    // into a new .env would then break the NEXT startup (`OPENAI_BASE_URL is not set`), and the model belongs to a router that
    // only the store knows.
    const url = router([{ id: "m-one" }, { id: "m-two" }], { text: "ok" });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [profile({ name: "alpha", baseUrl: url.url, apiKey: "k", model: "m-one" })],
    });
    const entry = privateInstall();
    const s = line(undefined, {}, entry);
    await s.waitFor(/provider: alpha/);
    await s.sendFor("/providers remove alpha", /\[y\/N\]/);
    s.send("y");
    await s.waitFor(/removed alpha/);
    await s.sendFor("/model m-two", /model: m-two/);
    expect(await s.exit()).toBe(0);
    const env = join(dirname(dirname(entry)), ".env"); // the default path: <install>/.env, next to src/
    expect(await Bun.file(env).exists()).toBe(false); // no half-config was created
    // And the same install still starts: the next session is line-driven by whatever is left, without an ENOENT crash.
    const next = line(undefined, {}, entry);
    const text = await Bun.sleep(300).then(() => next.out + next.err);
    expect(text).not.toContain("OPENAI_BASE_URL is not set");
    next.proc.kill();
  }, 30_000);

  test("--setup warns about a corrupt store instead of swallowing it (round-3 follow-up)", async () => {
    // The normal startup path prints one `⚠ <file>: invalid JSON` line and goes on with an empty store; the --setup path used to
    // swallow the same error, so the user was never told the profiles they saved were unreadable. It now warns the same way.
    mkdirSync(join(isoHome, ".xlr"), { recursive: true });
    const file = storeFile();
    writeFileSync(file, "{ nope", { mode: 0o600 });
    const url = router([{ id: "wizard-model" }], { text: "from-wizard" });
    const entry = privateInstall({ MODEL: "wizard-model" }); // the wizard keeps the MODEL line, so the session is sendable
    const proc = Bun.spawn([process.execPath, "--no-env-file", entry, "--setup"], {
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
    await Bun.sleep(300);
    proc.stdin.write(`y\n${url.url}\nsk-wizard\n\n`);
    for (const t0 = Date.now(); !/xlr · /.test(out); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no banner; output:\n${out}\nstderr:\n${err}`);
    }
    expect(out).toMatch(/⚠ .*providers\.json: invalid JSON/); // the warning, exactly like the normal startup
    expect(out).not.toContain("    at "); // one line, no stack
    expect(readFileSync(file, "utf8")).toBe("{ nope"); // the broken file is never rewritten
    proc.stdin.write("hello\n");
    proc.stdin.flush();
    for (const t0 = Date.now(); !/from-wizard/.test(out); await Bun.sleep(25)) {
      if (Date.now() - t0 > 15_000) throw new Error(`no reply; output:\n${out}\nstderr:\n${err}`);
    }
    proc.stdin.write("/exit\n");
    proc.stdin.end();
    expect(await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung" as const)])).toBe(0);
  }, 30_000);

  test("a corrupt store is one printed line and the session survives it (round-2 fix)", async () => {
    mkdirSync(join(isoHome, ".xlr"), { recursive: true });
    const file = storeFile();
    writeFileSync(file, "{ nope", { mode: 0o600 });
    const url = router([{ id: "m" }], { text: "still-works" });
    // The install carries its own .env: the corrupt store alone must not fall back to the first-run wizard (a CI checkout has no .env).
    const entry = privateInstall({ OPENAI_BASE_URL: url.url, OPENAI_API_KEY: "", MODEL: "m" });
    const s = line(undefined, {}, entry);
    await s.waitFor(/⚠ .*providers\.json: invalid JSON/);
    await s.waitFor(/xlr · /); // the session is up, not dead
    s.send("hello");
    await s.waitFor(/still-works/);
    expect(readFileSync(file, "utf8")).toBe("{ nope"); // and the file was never rewritten
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("adding a profile to a store with rows and active:null does not activate it (round-2 fix)", async () => {
    const url = router([{ id: "m" }]);
    writeStore({ version: 1, active: null, providers: [profile({ name: "alpha", baseUrl: url.url })] });
    // The CLI: only the FIRST profile is activated automatically; `--use` is how a later one is.
    const added = await cliRun(["add", "beta", "--url", url.url, "--key", "k-beta"]);
    expect(added.code).toBe(0);
    expect(added.out).not.toContain("is active");
    expect((await loadProviders(storeFile())).store.active).toBeNull();
    const used = await cliRun(["add", "gamma", "--url", url.url, "--key", "k-gamma", "--use"]);
    expect(used.code).toBe(0);
    expect((await loadProviders(storeFile())).store.active).toBe("gamma"); // --use still activates
  }, 30_000);

  test("a control byte in a prompt value is drawn as an escape, never sent to the terminal (round-2 fix)", () => {
    // A model id saved by /model can carry an ESC (a hostile router, or a hand-edited store), and /providers edit renders it as the
    // field's initial value. The field must clean it, exactly like a title or a placeholder.
    for (const text of ["\x1b[2Jevil", "a\x1b]0;title\x07b", "x\u202ey", "tab\there", "nl\nhere"]) {
      const rows = promptRows({ title: "Model" }, { text, cursor: text.length }, 80, false);
      expect(rows.lines[1]).not.toMatch(/[\x1b\u202e\x07\n\t]/);
      expect(rows.lines[1]).toStartWith("› ");
    }
    // A normal value is untouched (no escape creeping into a plain model id or URL).
    expect(promptRows({ title: "Model" }, { text: "gpt-4o-mini", cursor: 11 }, 80, false).lines[1]).toBe(
      "› gpt-4o-mini",
    );
  });

  test("a model-less profile drops the previous router's limit at once (round-2 fix)", async () => {
    const a = router([{ id: "shared", context_length: 200_000 }]);
    const b = router([{ id: "shared", context_length: 64_000 }]);
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: a.url, apiKey: "k", model: "shared" }),
        profile({ name: "beta", baseUrl: b.url, apiKey: "kb" }),
      ],
    });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    await s.pollContext(/limit: 200000 \(router\)/);
    await s.sendFor("/providers use beta", /No model selected/);
    // The old router's limit is gone: the session is in auto mode with no model, so the default is the honest ceiling.
    await s.sendFor("/context", /limit: 128000 \(default\)/);
    expect(s.out.slice(s.out.indexOf("provider: beta"))).not.toContain("200000"); // nothing after the switch reports the old limit
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("/providers rm (bare) is the alias of remove (round-2 fix)", () => {
    expect(routeInput("/providers rm", false)).toEqual({ kind: "command", name: "providers", args: "remove" });
    expect(routeInput("/providers rm alpha", false)).toEqual({
      kind: "command",
      name: "providers",
      args: "remove alpha",
    });
    expect(routeInput("/providers rm the router please", false)).toEqual({
      kind: "prompt",
      text: "/providers rm the router please",
    });
  });

  test("an answer from the previous router is discarded whole, even when both profiles name the same model id", async () => {
    // The same id in two routers is the trap: `cfg.model !== startModel` alone cannot tell the answers apart, so only the
    // router generation (and the context generation) may. The old answer must not apply a limit AND must not enter modelCache:
    // a later /model <same id> would otherwise read the old router's window from the cache.
    let releaseAlpha!: () => void;
    const alphaGate = new Promise<void>((r) => (releaseAlpha = r));
    let alphaModels = 0;
    const a = serve(async (req) => {
      if (req.method === "GET") {
        alphaModels++;
        await alphaGate;
        return Response.json({ data: [{ id: "shared-model", context_length: 200_000 }] });
      }
      return sse({ text: "alpha" });
    });
    let betaModels = 0;
    const b = serve(async (req) => {
      if (req.method === "GET") {
        betaModels++;
        return Response.json({ data: [{ id: "shared-model", context_length: 64_000 }] });
      }
      return sse({ text: "beta" });
    });
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({ name: "alpha", baseUrl: a, apiKey: "k-alpha", model: "shared-model" }),
        profile({ name: "beta", baseUrl: b, apiKey: "k-beta", model: "shared-model" }),
      ],
    });
    const s = line(undefined);
    await s.waitFor(/provider: alpha/);
    for (const t0 = Date.now(); alphaModels === 0; await Bun.sleep(25)) {
      // alpha's lookup is in flight, held at the gate
      if (Date.now() - t0 > 10_000) throw new Error(`alpha never asked for its models; output:\n${s.out}`);
    }
    const before = s.out.length;
    s.send("/providers use beta");
    await s.waitFor(/provider: beta/); // the switch itself; its own lookup is still 2.4k/128k until the answer lands
    for (const t0 = Date.now(); betaModels === 0; await Bun.sleep(25)) {
      if (Date.now() - t0 > 10_000) throw new Error(`beta never asked for its models; output:\n${s.out.slice(before)}`);
    }
    releaseAlpha(); // the old answer arrives while the new one is still in flight
    await s.pollContext(/limit: 64000 \(router\)/); // the new router's answer wins
    await Bun.sleep(300);
    const afterSwitch = s.out.slice(before);
    await s.sendFor("/context", /limit: 64000 \(router\)/); // the old answer changed nothing
    await s.sendFor("/model shared-model", /model: shared-model \(context: 64k router\)/); // and it never entered the cache
    expect(afterSwitch).not.toContain("200k");
    expect(betaModels).toBe(1);
    expect(alphaModels).toBe(1);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("E01/E03: autoDiscover validation, round-trip, flag preservation, and mergeEditedProfile conflict guard", async () => {
    const p = profile({
      name: "disc",
      baseUrl: "https://api.example.com/v1",
      apiKey: "k-1",
      autoDiscover: true,
      model: "demo-a",
    });
    expect(validateProfile(p)).toBeUndefined();
    expect(validateProfile({ ...p, autoDiscover: "yes" as any })).toBe("autoDiscover must be a boolean");

    // Non-boolean autoDiscover in store fails cleanly without rewriting the file
    mkdirSync(join(isoHome, ".xlr"), { recursive: true });
    const badJson =
      '{"version":1,"active":null,"providers":[{"name":"a","baseUrl":"https://h.example/v1","apiKey":"","reasoningFormat":"openai","autoDiscover":"true"}]}\n';
    writeFileSync(storeFile(), badJson, { mode: 0o600 });
    await expect(loadProviders(storeFile())).rejects.toThrow("autoDiscover must be a boolean");
    expect(readFileSync(storeFile(), "utf8")).toBe(badJson);

    // CLI add with --auto-discover, edit unrelated field keeps flag, --no-auto-discover clears it
    writeStore(emptyStore());
    expect(
      (await cliRun(["add", "disc", "--url", "https://api.example.com/v1", "--key", "k-1", "--auto-discover"])).code,
    ).toBe(0);
    expect((await loadProviders(storeFile())).store.providers[0]!.autoDiscover).toBe(true);
    expect((await cliRun(["edit", "disc", "--model", "demo-b"])).code).toBe(0);
    expect((await loadProviders(storeFile())).store.providers[0]!.autoDiscover).toBe(true);
    expect((await cliRun(["edit", "disc", "--no-auto-discover"])).code).toBe(0);
    expect((await loadProviders(storeFile())).store.providers[0]!.autoDiscover).toBe(false);

    // mergeEditedProfile preserves unrelated disk updates, rejects external identity changes
    const original = profile({
      name: "disc",
      baseUrl: "https://a.example/v1",
      apiKey: "k-1",
      model: "m-1",
      autoDiscover: true,
    });
    const latestOk = { ...original, model: "m-from-other-process" };
    const edited = { ...original, reasoningFormat: "deepseek" as const };
    const merged = mergeEditedProfile(original, latestOk, edited);
    expect(merged).toEqual({ ...original, model: "m-from-other-process", reasoningFormat: "deepseek" });

    const latestChangedId = { ...original, apiKey: "k-rotated" };
    expect(mergeEditedProfile(original, latestChangedId, edited)).toBe("provider changed; reopen provider settings");
    expect(mergeEditedProfile(original, undefined, edited)).toBe("provider changed; reopen provider settings");
  });

  test("Custom CLI wizard: rejects remote HTTP, discovers models with details, persists autoDiscover: true (and F02 toggle Off saves false)", async () => {
    const srv = serve((req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        return Response.json({
          data: [
            {
              id: "demo-a",
              display_name: "Demo",
              context_length: 128000,
              max_output_tokens: 8192,
              supports_reasoning: true,
              supported_reasoning_efforts: ["low", "high"],
            },
          ],
        });
      }
      return sse({ text: "ok" });
    });
    const r = await cliRun(
      ["add"],
      `custom\nhttp://remote.example.com/v1\n${srv}/chat/completions\ndemo-gw\n\n\n1\n1\n\ny\n`,
    );
    expect(r.code).toBe(0);
    expect(r.out).toContain("invalid provider URL: use HTTPS or loopback HTTP");
    expect(r.out).toContain(
      "Demo (demo-a) | context 128000 | output 8192 | thinking yes | effort low, high | max high | reasoning tokens unknown",
    );
    expect(r.out).toContain("Auto-refresh model list about once a minute while active: On");
    const saved = (await loadProviders(storeFile())).store.providers[0]!;
    expect(saved).toMatchObject({
      name: "demo-gw",
      baseUrl: srv,
      model: "demo-a",
      autoDiscover: true,
    });

    // F02: user discovers models, toggles refresh Off before saving -> autoDiscover: false
    const rOff = await cliRun(["add"], `custom\n${srv}/v1\ndemo-off\n\n\n1\n1\noff\ny\n`);
    expect(rOff.code).toBe(0);
    const savedOff = (await loadProviders(storeFile())).store.providers.find((p) => p.name === "demo-off")!;
    expect(savedOff.autoDiscover).toBe(false);
  }, 30_000);

  test("A04: interactive edit changing origin clears saved API key and custom headers", async () => {
    writeStore({
      version: 1,
      active: "alpha",
      providers: [
        profile({
          name: "alpha",
          baseUrl: "https://one.example.com/v1",
          apiKey: SECRET,
          headers: { "X-Org": "acme" },
        }),
      ],
    });
    // Change origin with empty key Enter -> key and headers cleared
    const r = await cliRun(["edit", "alpha"], "https://two.example.com/v1\n\n\n\n\n\n\n");
    expect(r.code).toBe(0);
    expect(r.out).toContain("origin changed");
    const saved = (await loadProviders(storeFile())).store.providers[0]!;
    expect(saved.baseUrl).toBe("https://two.example.com/v1");
    expect(saved.apiKey).toBe("");
    expect(saved.headers).toBeUndefined();
  }, 30_000);

  test("F02/E02: opted-in profile polls even when CONTEXT_WINDOW is pinned; autoDiscover: false and --config send zero background GETs", async () => {
    let optedInHits = 0;
    const srvOn = serve((req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        optedInHits++;
        return Response.json({ data: [{ id: "demo-a", context_length: 64000 }] });
      }
      return sse({ text: "ok" });
    });
    const pinnedEntry = privateInstall({ CONTEXT_WINDOW: "32000" });
    writeStore({
      version: 1,
      active: "on",
      providers: [profile({ name: "on", baseUrl: srvOn, apiKey: "", model: "demo-a", autoDiscover: true })],
    });
    const sOn = line(undefined, {}, pinnedEntry);
    await sOn.waitFor(/provider: on/);
    for (const t0 = Date.now(); optedInHits === 0; await Bun.sleep(25)) {
      if (Date.now() - t0 > 10_000) throw new Error(`opted-in profile never polled /models; out:\n${sOn.out}`);
    }
    expect(optedInHits).toBeGreaterThanOrEqual(1);
    await sOn.sendFor("/context", /limit: 32000 \(env\)/);
    expect(await sOn.exit()).toBe(0);

    // autoDiscover: false with CONTEXT_WINDOW pinned sends zero background GETs
    let offHits = 0;
    const srvOff = serve((req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        offHits++;
        return Response.json({ data: [{ id: "demo-a" }] });
      }
      return sse({ text: "ok" });
    });
    writeStore({
      version: 1,
      active: "off",
      providers: [profile({ name: "off", baseUrl: srvOff, apiKey: "", model: "demo-a", autoDiscover: false })],
    });
    const sOff = line(undefined, {}, pinnedEntry);
    await sOff.waitFor(/provider: off/);
    await Bun.sleep(200);
    expect(offHits).toBe(0);
    expect(await sOff.exit()).toBe(0);

    // --config with CONTEXT_WINDOW pinned sends zero background GETs
    let cfgHits = 0;
    const srvCfg = serve((req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        cfgHits++;
        return Response.json({ data: [{ id: "demo-a" }] });
      }
      return sse({ text: "ok" });
    });
    const envOnly = writeCfg({ OPENAI_BASE_URL: srvCfg, OPENAI_API_KEY: "", MODEL: "demo-a", CONTEXT_WINDOW: "32000" });
    const sCfg = line(envOnly);
    await sCfg.waitFor(/xlr · /);
    await Bun.sleep(200);
    expect(cfgHits).toBe(0);
    expect(await sCfg.exit()).toBe(0);
  }, 45_000);

  test("R04: /context auto waiter superseded by model/context change never applies stale context or clears another command's busy state", async () => {
    const { runSlashCommand } = await import("../src/commands.ts");
    const { createContextTracker } = await import("../src/context.ts");
    let releaseRefresh!: (v: any) => void;
    let busy = false;
    let cmdAbort: AbortController | undefined;
    let ctxGen = 0;
    const applied: { limit: number; source: string }[] = [];
    const cfg: any = {
      baseUrl: "https://api.example.com/v1",
      apiKey: "",
      model: "demo-a",
      protocol: "chat-completions",
      reasoningFormat: "openai",
      reasoningEffort: "default",
      contextWindow: 128_000,
    };
    const modelCache = new Map();
    const otherCtl = new AbortController();
    const fakeCtx: any = {
      cwd: dir,
      configHome: isoHome,
      envFile: "",
      storePath: storeFile(),
      configOnly: false,
      color: false,
      cfg,
      provider: (async function* () {})(),
      agent: { messages: [] },
      term: undefined,
      tracker: createContextTracker({ contextWindow: 128_000, system: "" }),
      modelCache,
      mcpManager: undefined,
      mcpConfigEnv: {},
      taskBridge: {},
      protectedPaths: [],
      noModelMessage: "",
      getBusy: () => busy,
      setBusy: (b: boolean) => {
        busy = b;
      },
      getCmdAbort: () => cmdAbort,
      setCmdAbort: (c: AbortController | undefined) => {
        cmdAbort = c;
      },
      getContextSource: () => "default",
      getContextGen: () => ctxGen,
      bumpContextGen: () => ++ctxGen,
      getRouterGen: () => 1,
      getCatalogSnapshot: () => ({
        generation: 1,
        models: [],
        byId: new Map(),
        hasComplete: false,
        stale: false,
        loading: false,
        pausedAuth: false,
        pausedClient: false,
      }),
      isCatalogOptedIn: () => true,
      refreshCatalog: () =>
        new Promise((res) => {
          releaseRefresh = res;
        }),
      applyContext: (limit: number, source: string) => {
        applied.push({ limit, source });
        cfg.contextWindow = limit;
      },
      autoContextFor: () => ({ limit: 64_000, source: "router" }),
      print: () => {},
      flushText: () => {},
      flushTools: () => {},
    };

    const run = runSlashCommand("context", "auto", fakeCtx);
    await Bun.sleep(10);
    // Simulate another command taking ownership of cmdAbort/busy and user changing model/context
    cmdAbort = otherCtl;
    busy = true;
    ctxGen++;
    cfg.model = "demo-b";
    releaseRefresh({
      ok: true,
      generation: 1,
      models: [{ id: "demo-a", contextWindow: 64_000 }],
      snapshot: fakeCtx.getCatalogSnapshot(),
    });
    await run;

    expect(applied).toEqual([]);
    expect(cmdAbort).toBe(otherCtl);
    expect(busy).toBe(true);
  });

  test("TUI custom wizard: Edit connection keeps query on empty Enter and drops query when replacement URL is entered", async () => {
    const { createProviderCommands } = await import("../src/commands.ts");
    const { createContextTracker } = await import("../src/context.ts");

    // Case 1: gateway requires ?api-version=2026-12-01; Enter on empty input keeps it while hiding query in UI.
    const keptQueries: string[] = [];
    const srvKeep = serve((req) => {
      const u = new URL(req.url);
      if (u.pathname.endsWith("/models")) {
        keptQueries.push(u.search);
        if (u.searchParams.get("api-version") !== "2026-12-01") {
          return new Response("missing api-version", { status: 400 });
        }
        if (req.headers.get("authorization") !== "Bearer good-key") {
          return new Response("unauthorized", { status: 401 });
        }
        return Response.json({ data: [{ id: "gw-model", context_length: 64_000 }] });
      }
      return sse({ text: "ok" });
    });
    const fullKeepUrl = `${srvKeep}?api-version=2026-12-01`;
    writeStore(emptyStore());

    const runWizard = async (opts: {
      initialUrl: string;
      profileName: string;
      initialKey: string;
      editedUrl: string;
      editedKey: string;
    }) => {
      const promptReqs: { title: string; initial?: string; placeholder?: string }[] = [];
      let promptStep = 0;
      let pickStep = 0;
      const printed: string[] = [];
      const cfg: any = {
        baseUrl: "",
        apiKey: "",
        model: "",
        protocol: "chat-completions",
        reasoningFormat: "openai",
        reasoningEffort: "default",
        contextWindow: 128_000,
      };
      let storeState = (await loadProviders(storeFile())).store;
      const fakeTerm: any = {
        setBusy: () => {},
        setActivity: () => {},
        setModel: () => {},
        prompt: async (req: { title: string; initial?: string; placeholder?: string }) => {
          promptReqs.push(req);
          promptStep++;
          switch (promptStep) {
            case 1:
              return opts.initialUrl;
            case 2:
              return opts.profileName;
            case 3:
              return opts.initialKey;
            case 4:
              return opts.editedUrl;
            case 5:
              return req.initial ?? "";
            case 6:
              return opts.editedKey;
            default:
              return undefined;
          }
        },
        pick: async () => {
          pickStep++;
          switch (pickStep) {
            case 1:
              return "custom";
            case 2:
              return "defaults";
            case 3:
              return "discover";
            case 4:
              return "edit";
            case 5:
              return "defaults";
            case 6:
              return "discover";
            case 7:
              return "gw-model";
            case 8:
              return "save";
            default:
              return undefined;
          }
        },
      };
      const fakeCtx: any = {
        cwd: dir,
        configHome: isoHome,
        envFile: "",
        storePath: storeFile(),
        configOnly: true,
        color: false,
        cfg,
        provider: (async function* () {})(),
        agent: { messages: [] },
        term: fakeTerm,
        tracker: createContextTracker({ contextWindow: 128_000, system: "" }),
        modelCache: new Map(),
        mcpManager: undefined,
        mcpConfigEnv: {},
        taskBridge: {},
        protectedPaths: [],
        noModelMessage: "",
        getBusy: () => false,
        setBusy: () => {},
        setCmdAbort: () => {},
        getStore: () => storeState,
        setStore: (s: ProvidersStore) => {
          storeState = s;
        },
        getActiveProvider: () => undefined,
        setActiveProvider: () => {},
        getContextSource: () => "default",
        bumpContextGen: () => 1,
        bumpRouterGen: () => 1,
        autoMode: () => true,
        resolveModelContext: () => {},
        loadContextForSwitch: async () => {},
        scrubEnv: () => {},
        print: (s: string) => printed.push(s),
        flushText: () => {},
        flushTools: () => {},
      };
      await createProviderCommands(fakeCtx).providerCommand("add");
      return { promptReqs, printed };
    };

    const keepRes = await runWizard({
      initialUrl: fullKeepUrl,
      profileName: "az-gw",
      initialKey: "bad-key",
      editedUrl: "", // Enter on empty box -> keep current URL including query
      editedKey: "good-key",
    });

    // On Edit connection (promptStep 4), stripped URL is in title/placeholder, input starts empty, query never shown.
    const editPrompt1 = keepRes.promptReqs[3]!;
    expect(editPrompt1.title).toContain(srvKeep);
    expect(editPrompt1.title).not.toContain("api-version");
    expect(editPrompt1.initial).toBe("");
    expect(editPrompt1.placeholder).toBe(srvKeep);
    expect(keptQueries).toEqual(["?api-version=2026-12-01", "?api-version=2026-12-01"]);
    const savedKeep = (await loadProviders(storeFile())).store.providers.find((p) => p.name === "az-gw");
    expect(savedKeep?.baseUrl).toBe(fullKeepUrl);
    expect(savedKeep?.model).toBe("gw-model");
    expect(keepRes.printed.join("")).not.toContain("api-version=2026-12-01");

    // Case 2: gateway rejects ?api-version=old; user pastes same host+path WITHOUT query -> query is removed.
    const dropQueries: string[] = [];
    const srvDrop = serve((req) => {
      const u = new URL(req.url);
      if (u.pathname.endsWith("/models")) {
        dropQueries.push(u.search);
        if (u.search) {
          return new Response("unexpected query", { status: 400 });
        }
        return Response.json({ data: [{ id: "gw-model", context_length: 64_000 }] });
      }
      return sse({ text: "ok" });
    });

    const dropRes = await runWizard({
      initialUrl: `${srvDrop}?api-version=old`,
      profileName: "no-query-gw",
      initialKey: "",
      editedUrl: srvDrop, // explicitly paste replacement URL with same host+path and no query
      editedKey: "",
    });

    const editPrompt2 = dropRes.promptReqs[3]!;
    expect(editPrompt2.title).toContain(srvDrop);
    expect(editPrompt2.title).not.toContain("api-version");
    expect(editPrompt2.initial).toBe("");
    expect(dropQueries).toEqual(["?api-version=old", ""]);
    const savedDrop = (await loadProviders(storeFile())).store.providers.find((p) => p.name === "no-query-gw");
    expect(savedDrop?.baseUrl).toBe(srvDrop);
    expect(savedDrop?.model).toBe("gw-model");
    expect(dropRes.printed.join("")).not.toContain("api-version=old");
  });

  const MODEL_PICKER_RE =
    /Select model \(\d+\) · type to filter[\s\S]*Enter model ID manually\.\.\.[\s\S]*↑\/↓ move · Enter select/;
  const MANUAL_ID_PROMPT_RE = /Model ID\r*\n› e\.g\. demo-a\r*\nEnter confirm · Esc cancel/;

  const runManualModelContextFlow = async (opts: { responseDelayMs: number; verifyStaleOutputBlocked?: boolean }) => {
    let modelHits = 0;
    let chatHits = 0;
    let publishManualB = false;
    let publishManualC = false;
    let holdNextModels = false;
    let onHeldModelsRequested: (() => void) | undefined;
    const heldModelsRequested = new Promise<void>((res) => {
      onHeldModelsRequested = res;
    });
    let releaseHeldModels: (() => void) | undefined;
    const heldModelsGate = new Promise<void>((res) => {
      releaseHeldModels = res;
    });

    const srv = serve(async (req) => {
      if (new URL(req.url).pathname.endsWith("/models")) {
        modelHits++;
        if (holdNextModels) {
          holdNextModels = false;
          onHeldModelsRequested?.();
          await heldModelsGate;
        }
        if (opts.responseDelayMs > 0) await Bun.sleep(opts.responseDelayMs);
        const list = [{ id: "demo-a", context_length: 32_000 }];
        if (publishManualB) list.push({ id: "manual-b", context_length: 64_000 });
        if (publishManualC) list.push({ id: "manual-c", context_length: 96_000 });
        return Response.json({ data: list });
      }
      chatHits++;
      return sse({ text: "ok" });
    });
    writeStore({
      version: 1,
      active: "disc",
      providers: [profile({ name: "disc", baseUrl: srv, apiKey: "", model: "demo-a", autoDiscover: true })],
    });
    const s = tty(undefined);
    await s.wait(/provider: disc/);
    await s.wait(/\/32k \(/);

    // Open /model while only demo-a is in the catalog, then publish manual-b before confirming manual entry.
    await s.sendFor("/model\r", MODEL_PICKER_RE);
    publishManualB = true;
    // Move from demo-a to "Enter model ID manually..." and confirm
    await s.sendFor("\x1b[B\r", MANUAL_ID_PROMPT_RE);
    const beforeManualB = s.mark();
    await s.type("manual-b\r");
    await s.waitAfter(beforeManualB, /model: manual-b \(context: 128k default\)/, 20_000, "manual-b\\r");
    // Background metadata fetch applies manual-b's 64k context automatically in auto mode
    await s.waitAfter(
      beforeManualB,
      /model: manual-b \(context: 128k default\)[\s\S]*manual-b · [^\r\n]*\/64k \(/,
      20_000,
      "manual-b\\r",
    );
    await s.sendFor("/context\r", /limit: 64000 \(router\)/);

    // /model <id> with an uncached ID behaves identically
    publishManualC = true;
    const beforeManualC = s.mark();
    await s.type("/model manual-c\r");
    await s.waitAfter(beforeManualC, /model: manual-c \(context: 128k default\)/, 20_000, "/model manual-c\\r");
    await s.waitAfter(
      beforeManualC,
      /model: manual-c \(context: 128k default\)[\s\S]*manual-c · [^\r\n]*\/96k \(/,
      20_000,
      "/model manual-c\\r",
    );
    await s.sendFor("/context\r", /limit: 96000 \(router\)/);

    // Pin context manually: both manual entry paths must preserve 500k (manual) without background fetch
    await s.sendFor("/context 500k\r", /context: 500k \(manual\)/);
    const hitsBeforeSecondPicker = modelHits;
    const beforeSecondPicker = s.mark();
    if (opts.verifyStaleOutputBlocked) holdNextModels = true;
    try {
      await s.type("/model\r");
      if (opts.verifyStaleOutputBlocked) {
        await Promise.race([
          heldModelsRequested,
          Bun.sleep(10_000).then(() => {
            throw new Error("second /model did not request /models");
          }),
        ]);
        await s.waitAfter(beforeSecondPicker, /Loading models/, 10_000, "/model\\r");
        // Full terminal history already contains the earlier picker and manual prompt, but offset-scoped waits must not match them.
        expect(plain(s.raw())).toMatch(MODEL_PICKER_RE);
        expect(plain(s.raw())).toMatch(MANUAL_ID_PROMPT_RE);
        let staleMatched = true;
        try {
          await s.waitAfter(beforeSecondPicker, MODEL_PICKER_RE, 150, "/model\\r");
        } catch (e) {
          staleMatched = false;
          expect(String(e)).toContain("timed out waiting for");
        }
        expect(staleMatched).toBe(false);
        releaseHeldModels?.();
      }
      await s.waitAfter(beforeSecondPicker, MODEL_PICKER_RE, 20_000, "/model\\r");
    } finally {
      releaseHeldModels?.();
    }
    // Deliberate GET /models from opening /model is expected; no extra metadata fetch may follow once context is pinned.
    expect(modelHits).toBe(hitsBeforeSecondPicker + 1);
    const hitsBeforeManual = modelHits;
    await s.sendFor("Enter model ID\r", MANUAL_ID_PROMPT_RE);
    await s.sendFor("pinned-x\r", /model: pinned-x \(context: 500k manual\)/);
    await s.sendFor("/model pinned-y\r", /model: pinned-y \(context: 500k manual\)/);
    await s.sendFor("/context\r", /limit: 500000 \(manual\)/);
    expect(modelHits).toBe(hitsBeforeManual);
    expect(chatHits).toBe(0);
    const secondPickerOutput = plain(s.raw().slice(beforeSecondPicker));
    expect(secondPickerOutput).not.toContain("> Enter model ID");
    expect(secondPickerOutput).not.toContain("> pinned-x");
    expect(await s.exit()).toBe(0);
  };

  test("Enter model ID manually and /model <id> share context loading in auto mode and respect pinned context", async () => {
    await runManualModelContextFlow({ responseDelayMs: 0 });
  }, 45_000);

  test("Enter model ID manually and /model <id> share context loading with delayed 250ms /models responses", async () => {
    await runManualModelContextFlow({ responseDelayMs: 250, verifyStaleOutputBlocked: true });
  }, 45_000);
});
