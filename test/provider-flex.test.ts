// Tests for provider extras (`docs/plan-provider-flex.md`, docs/architecture.md §1/§8).
// Every network test uses a local `Bun.serve` fake router; no real router is called.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format/framing → L3 errors → L4 real-world edges.
import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { loadConfig, loadProfileConfig } from "../src/index.ts";
import {
  completionsUrl,
  createProvider,
  listModels,
  type Message,
  OWNED_BODY,
  parseExtraBody,
  parseExtraHeaders,
  validateExtraBody,
} from "../src/provider.ts";
import {
  loadProviders,
  type ProviderProfile,
  type ProvidersStore,
  providersPath,
  saveProviders,
  validateProfile,
} from "../src/providers.ts";
import { childEnv } from "../src/tools/guard.ts";
import { formatProviderDetail } from "../src/ui.ts";

type Captured = { method: string; url: string; headers: Headers; body: any };
const servers: { stop(force?: boolean): void }[] = [];
const dirs: string[] = [];
const procs: { kill(): void }[] = [];
// Registered FIRST, so every spawned xlr is killed before its temp dir is removed.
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
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {}
  }
});

const tempDir = (prefix: string) => {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
};

const sse = (text = "ok") => {
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
};

type RouterOpts = { status?: number; errorBody?: string; text?: string; models?: { id: string }[] };
function router(o: RouterOpts = {}) {
  const chats: Captured[] = [];
  const modelRequests: Captured[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      const headers = req.headers;
      if (req.method === "GET" && u.pathname.endsWith("/models")) {
        modelRequests.push({ method: "GET", url: req.url, headers, body: undefined });
        return Response.json({ data: o.models ?? [{ id: "m" }] });
      }
      const body = await req.json().catch(() => undefined);
      chats.push({ method: req.method, url: req.url, headers, body });
      if (o.status && o.status >= 400) return new Response(o.errorBody ?? '{"error":"bad"}', { status: o.status });
      return sse(o.text);
    },
  });
  servers.push(server);
  return { url: `http://localhost:${server.port}/v1`, origin: `http://localhost:${server.port}`, chats, modelRequests };
}

const user: Message[] = [{ role: "user", content: "hi" }];
async function run(baseUrl: string, extra: Partial<Parameters<typeof createProvider>[0]> = {}) {
  const p = createProvider({ baseUrl, apiKey: "", model: "m", ...extra });
  const texts: string[] = [];
  for await (const e of p(user, [], new AbortController().signal)) if (e.type === "text") texts.push(e.delta);
  return texts;
}

const envOf = (over: Record<string, string | undefined> = {}) => ({
  OPENAI_BASE_URL: "http://localhost:9/v1",
  MODEL: "m",
  ...over,
});
const profileOf = (o: Partial<ProviderProfile> & { name: string; baseUrl: string }): ProviderProfile => ({
  apiKey: "",
  reasoningFormat: "openai",
  ...o,
});

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const plain = (s: string) => Bun.stripANSI(s);
const minimalEnv = (home: string) => {
  const env: Record<string, string> = { HOME: home, USERPROFILE: home, NO_COLOR: "1", TERM: "xterm-256color" };
  for (const k of ["PATH", "TMPDIR", "TEMP", "TMP", "SystemRoot"]) if (process.env[k]) env[k] = process.env[k]!;
  return env;
};
const writeStore = (home: string, store: ProvidersStore) => {
  mkdirSync(join(home, ".xlr"), { recursive: true, mode: 0o700 });
  writeFileSync(providersPath(home), `${JSON.stringify(store, null, 2)}\n`, { mode: 0o600 });
};
const waitChats = async (r: { chats: Captured[] }, n: number, ms = 10_000) => {
  for (const t0 = Date.now(); r.chats.length < n; await Bun.sleep(25)) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${n} chat request(s), got ${r.chats.length}`);
  }
};

// A private copy of the install with its own `.env`: the default config path is `<install>/.env`, so a spawned xlr can start
// in env mode without `--config` (which keeps the .env authoritative and refuses a live `/providers use`).
function privateInstall(withEnv?: Record<string, string>) {
  const install = tempDir("flex-install-");
  cpSync(join(import.meta.dir, "..", "src"), join(install, "src"), { recursive: true });
  if (withEnv) {
    writeFileSync(
      join(install, ".env"),
      Object.entries(withEnv)
        .map(([k, v]) => `${k}=${v}`)
        .join("\n") + "\n",
      { mode: 0o600 },
    );
  }
  return { entry: join(install, "src", "index.ts"), envFile: join(install, ".env") };
}

// ---------- line mode over pipes: the REPL with no terminal ----------
function lineSession(entry: string, home: string, cwd: string, flags: string[] = []) {
  const proc = Bun.spawn([process.execPath, "--no-env-file", entry, ...flags], {
    cwd,
    env: minimalEnv(home),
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
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output:\n${out}\nstderr:\n${err}`);
    }
  };
  const waitFrom = async (from: number, re: RegExp, ms = 15_000) => {
    for (const t0 = Date.now(); !re.test(out.slice(from)); await Bun.sleep(25)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output:\n${out}\nstderr:\n${err}`);
    }
  };
  return {
    proc,
    waitFor,
    waitFrom,
    get out() {
      return out;
    },
    get err() {
      return err;
    },
    send: (s: string) => {
      proc.stdin.write(`${s}\n`);
      proc.stdin.flush();
    },
    exit: async () => {
      proc.stdin.write("/exit\n");
      proc.stdin.flush();
      const r = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung" as const)]);
      if (r === "hung") throw new Error(`no exit; output:\n${out}\nstderr:\n${err}`);
      return r;
    },
  };
}

// ---------- a real PTY: the TUI forms (`term.prompt`/`term.pick`) ----------
function ttySession(entry: string, home: string, cwd: string) {
  let raw = "";
  const dec = new TextDecoder();
  const proc = Bun.spawn([process.execPath, "--no-env-file", entry], {
    cwd,
    env: minimalEnv(home),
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
  // `from` is a mark in `raw`: a title left over from an earlier form must not satisfy the wait for the next one.
  const waitFrom = async (from: number, re: RegExp, ms = 20_000) => {
    for (const t0 = Date.now(); !re.test(raw.slice(from)); await Bun.sleep(25)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; raw:\n${plain(raw.slice(from))}`);
    }
  };
  return {
    proc,
    raw: () => raw,
    mark: () => raw.length,
    type: async (s: string) => {
      t.write(s);
      await Bun.sleep(60);
    },
    wait: (re: RegExp, ms = 20_000) => waitFrom(0, re, ms),
    waitFrom,
    exit: async () => {
      t.write("/exit\r");
      const r = await Promise.race([proc.exited, Bun.sleep(8_000).then(() => "hung" as const)]);
      if (r === "hung") throw new Error(`no exit; raw:\n${plain(raw)}`);
      return r;
    },
  };
}

// =====================================================================================================================
describe("L1 contract basics", () => {
  test(".env mode sends EXTRA_HEADERS and EXTRA_BODY, keeps nested JSON unchanged", async () => {
    const r = router();
    const cfg = loadConfig(
      envOf({
        OPENAI_BASE_URL: r.url,
        EXTRA_HEADERS: JSON.stringify({ "X-Org": "acme", "api-key": "k-123" }),
        EXTRA_BODY: JSON.stringify({
          top_p: 0.9,
          provider: { order: ["p-1"], allow_fallbacks: false },
          tags: ["a", "b"],
        }),
      }),
    );
    await run(cfg.baseUrl, cfg);
    expect(r.chats).toHaveLength(1);
    const chat = r.chats[0]!;
    expect(chat.headers.get("x-org")).toBe("acme");
    expect(chat.headers.get("api-key")).toBe("k-123");
    expect(chat.body.top_p).toBe(0.9);
    expect(chat.body.provider).toEqual({ order: ["p-1"], allow_fallbacks: false });
    expect(chat.body.tags).toEqual(["a", "b"]);
    expect(chat.body.model).toBe("m");
  });

  test("no extras leaves the request body and headers as before", async () => {
    const r = router();
    const cfg = loadConfig(envOf({ OPENAI_BASE_URL: r.url }));
    expect(cfg.extraHeaders).toBeUndefined();
    expect(cfg.extraBody).toBeUndefined();
    await run(cfg.baseUrl, cfg);
    const chat = r.chats[0]!;
    expect(chat.body).toEqual({
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 64_000,
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(chat.headers.get("x-org")).toBeNull();
  });

  test("profile mode uses profile.extraBody and ignores .env extras", async () => {
    const r = router();
    const p = profileOf({
      name: "alpha",
      baseUrl: r.url,
      model: "m",
      headers: { "X-Profile": "yes" },
      extraBody: { top_p: 0.8, stream_options: null },
    });
    const cfg = loadProfileConfig(
      {
        OPENAI_BASE_URL: "http://elsewhere/v1",
        EXTRA_HEADERS: '{"X-Env":"leak"}',
        EXTRA_BODY: '{"envBody":true}',
      },
      p,
    );
    expect(cfg.extraHeaders).toEqual({ "X-Profile": "yes" });
    expect(cfg.extraBody).toEqual({ top_p: 0.8, stream_options: null });
    await run(cfg.baseUrl, cfg);
    const chat = r.chats[0]!;
    expect(chat.headers.get("x-profile")).toBe("yes");
    expect(chat.headers.get("x-env")).toBeNull();
    expect(chat.body.top_p).toBe(0.8);
    expect(chat.body.envBody).toBeUndefined();
    expect("stream_options" in chat.body).toBe(false);
  });

  test("blank and {} extras are no-ops", () => {
    const cfg = loadConfig(envOf({ EXTRA_HEADERS: "   ", EXTRA_BODY: "{}" }));
    expect(cfg.extraHeaders).toBeUndefined();
    expect(cfg.extraBody).toBeUndefined();
    expect(parseExtraHeaders(undefined)).toEqual({});
    expect(parseExtraBody("")).toEqual({});
  });
});

// =====================================================================================================================
describe("L2 format and framing", () => {
  test("single quotes keep JSON verbatim: #, Vietnamese text, emoji and \\u0027", () => {
    const raw = `EXTRA_BODY='{"note":"# not a comment","vi":"Tiếng Việt 🚀","quote":"it\\u0027s"}'`;
    const parsed = parseEnv(raw) as Record<string, string>;
    const cfg = loadConfig(envOf({ EXTRA_BODY: parsed.EXTRA_BODY }));
    expect(cfg.extraBody).toEqual({ note: "# not a comment", vi: "Tiếng Việt 🚀", quote: "it's" });
  });

  test("backticks quote JSON just as well", () => {
    const parsed = parseEnv('EXTRA_BODY=`{"top_p":0.5}`') as Record<string, string>;
    expect(loadConfig(envOf({ EXTRA_BODY: parsed.EXTRA_BODY })).extraBody).toEqual({ top_p: 0.5 });
  });

  test("unquoted # truncates the value and the startup error names EXTRA_BODY", () => {
    const parsed = parseEnv('EXTRA_BODY={"text":"# lost"}') as Record<string, string>;
    expect(parsed.EXTRA_BODY).toBe('{"text":"');
    expect(() => loadConfig(envOf({ EXTRA_BODY: parsed.EXTRA_BODY }))).toThrow("EXTRA_BODY is not valid JSON");
  });

  test("completionsUrl wire cases keep the subpath and never double the endpoint", async () => {
    const r = router();
    const cases: [string, string][] = [
      [`${r.origin}/v1/`, "/v1/chat/completions"],
      [`${r.origin}/v1/chat/completions`, "/v1/chat/completions"],
      [`${r.origin}/openai/v1?api-version=2024-01-01`, "/openai/v1/chat/completions"],
      [r.origin, "/chat/completions"],
    ];
    for (const [base, path] of cases) {
      await run(base);
      const chat = r.chats.at(-1)!;
      const u = new URL(chat.url);
      expect(u.pathname).toBe(path);
    }
    const q = new URL(r.chats[2]!.url);
    expect(q.search).toBe("?api-version=2024-01-01");
    // pure form agrees with the wire
    expect(completionsUrl(`${r.origin}/openai/v1?api-version=2024-01-01`)).toBe(
      `${r.origin}/openai/v1/chat/completions?api-version=2024-01-01`,
    );
  });

  test("providers.json round-trips extraBody including null-valued keys", async () => {
    const dir = tempDir("flex-store-");
    const file = join(dir, "providers.json");
    const store: ProvidersStore = {
      version: 1,
      active: "alpha",
      providers: [
        profileOf({
          name: "alpha",
          baseUrl: "http://localhost:9/v1",
          extraBody: { max_tokens: null, stream_options: null, provider: { order: ["p"], allow_fallbacks: false } },
        }),
      ],
    };
    await saveProviders(file, store);
    const loaded = await loadProviders(file);
    expect(loaded.store.providers[0]!.extraBody).toEqual({
      max_tokens: null,
      stream_options: null,
      provider: { order: ["p"], allow_fallbacks: false },
    });
    const text = readFileSync(file, "utf8");
    expect(text).toContain('"max_tokens": null');
    expect(text).toContain('"stream_options": null');
    // An empty object is not persisted at all.
    const emptyFile = join(dir, "empty.json");
    await saveProviders(emptyFile, {
      version: 1,
      active: null,
      providers: [profileOf({ name: "beta", baseUrl: "http://h/v1", extraBody: {} })],
    });
    expect(readFileSync(emptyFile, "utf8")).not.toContain("extraBody");
  });
});

// =====================================================================================================================
describe("L3 errors and security", () => {
  const headerErrors: [string, string][] = [
    ["{", "EXTRA_HEADERS is not valid JSON (quote the value with single quotes, see .env.example)"],
    ["[]", "EXTRA_HEADERS must be a JSON object of header names and string values"],
    ['"x"', "EXTRA_HEADERS must be a JSON object of header names and string values"],
    ["1", "EXTRA_HEADERS must be a JSON object of header names and string values"],
    ["null", "EXTRA_HEADERS must be a JSON object of header names and string values"],
    ['{"X":1}', 'EXTRA_HEADERS value for "X" must be a string'],
    ['{"Bad Name":"x"}', 'EXTRA_HEADERS name "Bad Name" is not a valid HTTP header name'],
    ['{"Bad:Name":"x"}', 'EXTRA_HEADERS name "Bad:Name" is not a valid HTTP header name'],
    ['{"":"x"}', 'EXTRA_HEADERS name "" is not a valid HTTP header name'],
    ['{"Ünïcode":"x"}', 'EXTRA_HEADERS name "Ünïcode" is not a valid HTTP header name'],
    ['{"Content-Length":"1"}', 'EXTRA_HEADERS cannot set "Content-Length": the HTTP client sets it'],
    ['{"transfer-encoding":"chunked"}', 'EXTRA_HEADERS cannot set "transfer-encoding": the HTTP client sets it'],
    ['{"X-A":"1","x-a":"2"}', 'EXTRA_HEADERS sets "x-a" more than once'],
    ['{"X":"café"}', 'EXTRA_HEADERS value for "X" must be plain ASCII text'],
    ['{"X":"a\\nb"}', 'EXTRA_HEADERS value for "X" must be plain ASCII text'],
  ];
  for (const [raw, message] of headerErrors) {
    test(`EXTRA_HEADERS rejects ${raw}`, () => {
      expect(() => parseExtraHeaders(raw)).toThrow(message);
      expect(() => loadConfig(envOf({ EXTRA_HEADERS: raw }))).toThrow(message);
    });
  }

  test("header errors never echo a secret value", () => {
    const secret = "sk-SECRET-VALUE-42";
    for (const raw of [`{"Bad Name":"${secret}"}`, `{"X":"café-${secret}"}`, `{"X":"${secret}"`]) {
      try {
        parseExtraHeaders(raw);
        throw new Error("expected a throw");
      } catch (e: any) {
        expect(e.message).not.toContain(secret);
        expect(e.message.split("\n")).toHaveLength(1);
      }
    }
  });

  test("a control character in a header name is escaped, so the error stays one line", () => {
    try {
      parseExtraHeaders('{"X\\nY":"v"}');
      throw new Error("expected a throw");
    } catch (e: any) {
      expect(e.message).toBe('EXTRA_HEADERS name "X\\nY" is not a valid HTTP header name');
      expect(e.message.split("\n")).toHaveLength(1);
    }
  });

  const bodyErrors: [string, string][] = [
    ["{", "EXTRA_BODY is not valid JSON (quote the value with single quotes, see .env.example)"],
    ["[]", "EXTRA_BODY must be a JSON object"],
    ['"x"', "EXTRA_BODY must be a JSON object"],
    ["1", "EXTRA_BODY must be a JSON object"],
    ["null", "EXTRA_BODY must be a JSON object"],
    ["true", "EXTRA_BODY must be a JSON object"],
    ['{"model":1}', 'EXTRA_BODY cannot set "model": xlr sets it on every request'],
    ['{"messages":[]}', 'EXTRA_BODY cannot set "messages": xlr sets it on every request'],
    ['{"tools":[]}', 'EXTRA_BODY cannot set "tools": xlr sets it on every request'],
    ['{"stream":false}', 'EXTRA_BODY cannot set "stream": xlr sets it on every request'],
    ['{"":1}', 'EXTRA_BODY key "" is not allowed'],
    ['{"__proto__":{"polluted":true}}', 'EXTRA_BODY key "__proto__" is not allowed'],
  ];
  for (const [raw, message] of bodyErrors) {
    test(`EXTRA_BODY rejects ${raw}`, () => {
      expect(() => parseExtraBody(raw)).toThrow(message);
      expect(() => loadConfig(envOf({ EXTRA_BODY: raw }))).toThrow(message);
    });
  }

  test("EXTRA_BODY errors name at most the key, never the value", () => {
    const secret = "sk-BODY-SECRET-99";
    for (const raw of [`{"model":"${secret}"}`, `{"nope":"${secret}"`, `{"":"${secret}"}`]) {
      try {
        parseExtraBody(raw);
        throw new Error("expected a throw");
      } catch (e: any) {
        expect(e.message).not.toContain(secret);
        expect(e.message.split("\n")).toHaveLength(1);
      }
    }
  });

  test("validateProfile validates extraBody with the same rules, one line, no values", () => {
    const secret = "sk-PROFILE-SECRET";
    expect(
      validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", extraBody: { top_p: 0.5 } })),
    ).toBeUndefined();
    expect(validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", extraBody: [] as any }))).toBe(
      "extraBody must be a JSON object",
    );
    expect(validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", extraBody: null as any }))).toBe(
      "extraBody must be a JSON object",
    );
    for (const key of OWNED_BODY) {
      const msg = validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", extraBody: { [key]: secret } }));
      expect(msg).toBe(`extraBody cannot set "${key}": xlr sets it on every request`);
      expect(msg).not.toContain(secret);
    }
    expect(
      validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", extraBody: JSON.parse('{"__proto__":{"x":1}}') })),
    ).toBe('extraBody key "__proto__" is not allowed');
    expect(validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", extraBody: { "": secret } }))).toBe(
      'extraBody key "" is not allowed',
    );
    // A literal `{ __proto__: ... }` changes the prototype instead of creating a key: it is not a plain object.
    const literal = Object.create({ inherited: secret });
    expect(validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", extraBody: literal }))).toBe(
      "extraBody must be a JSON object",
    );
    expect(validateExtraBody(undefined)).toBeUndefined();
  });

  test("createProvider defensively skips owned keys, __proto__ and an empty key", async () => {
    const r = router();
    const extraBody = JSON.parse(
      '{"model":"evil","messages":[],"tools":[],"stream":false,"__proto__":{"polluted":true},"":1,"top_p":0.7}',
    );
    const tools = [{ type: "function" as const, function: { name: "read", description: "r", parameters: {} } }];
    const p = createProvider({ baseUrl: r.url, apiKey: "", model: "m", extraBody });
    for await (const _ of p(user, tools, new AbortController().signal)) {
      /* consume */
    }
    const body = r.chats[0]!.body;
    expect(body.model).toBe("m");
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(body.tools).toEqual(tools);
    expect(body.stream).toBe(true);
    expect(body.top_p).toBe(0.7);
    expect(Object.keys(body)).not.toContain("");
    expect(({} as any).polluted).toBeUndefined();
  });

  test("loadConfig never reads or mutates process.env", () => {
    const key = "EXTRA_BODY";
    const prev = process.env[key];
    process.env[key] = '{"fromProcessEnv":true}';
    try {
      const cfg = loadConfig(envOf());
      expect(cfg.extraBody).toBeUndefined();
      expect(process.env[key]).toBe('{"fromProcessEnv":true}');
    } finally {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
  });

  test("childEnv never hands the provider extras to a shell child", () => {
    const prevBody = process.env.EXTRA_BODY;
    const prevHeaders = process.env.EXTRA_HEADERS;
    process.env.EXTRA_BODY = "sk-body-secret";
    process.env.EXTRA_HEADERS = '{"api-key":"sk-header-secret"}';
    try {
      const env = childEnv();
      expect(Object.hasOwn(env, "EXTRA_BODY")).toBe(false);
      expect(Object.hasOwn(env, "EXTRA_HEADERS")).toBe(false);
    } finally {
      if (prevBody === undefined) delete process.env.EXTRA_BODY;
      else process.env.EXTRA_BODY = prevBody;
      if (prevHeaders === undefined) delete process.env.EXTRA_HEADERS;
      else process.env.EXTRA_HEADERS = prevHeaders;
    }
  });

  test("formatProviderDetail prints extraBody key names only", () => {
    const p = profileOf({
      name: "alpha",
      baseUrl: "http://h/v1",
      extraBody: { provider: { order: ["secret-order"] }, max_tokens: 8192, apiKey: "sk-VALUE" },
    });
    const text = formatProviderDetail(p, false);
    expect(text).toContain("extraBody: provider, max_tokens, apiKey");
    expect(text).not.toContain("secret-order");
    expect(text).not.toContain("8192");
    expect(text).not.toContain("sk-VALUE");
  });
});

// =====================================================================================================================
describe("L4 real-world edges", () => {
  test("null drops a default, a value overrides it, and null for an unknown key sends nothing", async () => {
    const r = router();
    await run(r.url, { extraBody: { stream_options: null, max_tokens: 8192, unknown: null } });
    const body = r.chats[0]!.body;
    expect("stream_options" in body).toBe(false);
    expect(body.max_tokens).toBe(8192);
    expect("unknown" in body).toBe(false);
  });

  test("Authorization precedence: an empty key allows EXTRA_HEADERS auth, a key still wins", async () => {
    const headers1 = router();
    const cfg1 = loadConfig(
      envOf({
        OPENAI_BASE_URL: headers1.url,
        OPENAI_API_KEY: "",
        EXTRA_HEADERS: '{"authorization":"Token abc"}',
      }),
    );
    await run(cfg1.baseUrl, cfg1);
    expect(headers1.chats[0]!.headers.get("authorization")).toBe("Token abc");

    const headers2 = router();
    const cfg2 = loadConfig(
      envOf({
        OPENAI_BASE_URL: headers2.url,
        OPENAI_API_KEY: "sk-real-key",
        EXTRA_HEADERS: '{"Authorization":"Token abc"}',
      }),
    );
    await run(cfg2.baseUrl, cfg2);
    expect(headers2.chats[0]!.headers.get("authorization")).toBe("Bearer sk-real-key");
  });

  test("extras apply on every request, and extraHeaders also go to GET /models", async () => {
    const r = router();
    const cfg = loadConfig(
      envOf({
        OPENAI_BASE_URL: r.url,
        EXTRA_HEADERS: '{"X-Org":"acme"}',
        EXTRA_BODY: '{"top_p":0.4}',
      }),
    );
    await run(cfg.baseUrl, cfg);
    await run(cfg.baseUrl, cfg);
    expect(r.chats).toHaveLength(2);
    for (const chat of r.chats) {
      expect(chat.headers.get("x-org")).toBe("acme");
      expect(chat.body.top_p).toBe(0.4);
    }
    await listModels(cfg);
    expect(r.modelRequests).toHaveLength(1);
    expect(r.modelRequests[0]!.headers.get("x-org")).toBe("acme");
  });

  test("the reasoning level wins over extraBody; at default extraBody owns the key", async () => {
    const high = router();
    await run(high.url, { reasoningFormat: "openai", reasoningEffort: "high", extraBody: { reasoning_effort: "low" } });
    expect(high.chats[0]!.body.reasoning_effort).toBe("high");

    const dflt = router();
    await run(dflt.url, {
      reasoningFormat: "openai",
      reasoningEffort: "default",
      extraBody: { reasoning_effort: "low" },
    });
    expect(dflt.chats[0]!.body.reasoning_effort).toBe("low");
  });

  test("the merge is shallow: a nested object replaces the whole default value", async () => {
    const r = router();
    await run(r.url, { extraBody: { stream_options: { include_usage: false } } });
    expect(r.chats[0]!.body.stream_options).toEqual({ include_usage: false });
  });

  test("HTTP 400 with extras adds a names-only hint to err.message, never to err.body", async () => {
    const secretBody = "sk-BODY-SECRET";
    const secretHeader = "sk-HEADER-SECRET";
    const raw = JSON.stringify({ error: "bad request" });
    const r = router({ status: 400, errorBody: raw });
    const p = createProvider({
      baseUrl: r.url,
      apiKey: "",
      model: "m",
      extraBody: { top_p: secretBody, provider: { order: ["x"] } },
      extraHeaders: { "X-Org": secretHeader },
    });
    let err: any;
    try {
      for await (const _ of p(user, [], new AbortController().signal)) {
        /* consume */
      }
    } catch (e) {
      err = e;
    }
    expect(err).toBeDefined();
    expect(err.message).toContain(
      "(extra settings may be the cause: extraBody keys top_p, provider; extraHeaders names X-Org)",
    );
    expect(err.message).not.toContain(secretBody);
    expect(err.message).not.toContain(secretHeader);
    expect(err.body).toBe(raw);
    expect(err.body).not.toContain("extra settings");

    // Both the existing reasoning hint and the new hint can appear.
    const both = router({ status: 400, errorBody: raw });
    const p2 = createProvider({
      baseUrl: both.url,
      apiKey: "",
      model: "m",
      reasoningFormat: "openai",
      reasoningEffort: "high",
      extraBody: { top_p: 1 },
    });
    let err2: any;
    try {
      for await (const _ of p2(user, [], new AbortController().signal)) {
        /* consume */
      }
    } catch (e) {
      err2 = e;
    }
    expect(err2.message).toContain("reasoning level may be the cause");
    expect(err2.message).toContain("extra settings may be the cause");
    expect(err2.body).toBe(raw);
  });

  test("no hint without extras or on a non-400", async () => {
    const plain = router({ status: 400, errorBody: "nope" });
    const p = createProvider({ baseUrl: plain.url, apiKey: "", model: "m" });
    let err: any;
    try {
      for await (const _ of p(user, [], new AbortController().signal)) {
        /* consume */
      }
    } catch (e) {
      err = e;
    }
    expect(err.message).not.toContain("extra settings");

    for (const status of [401, 500]) {
      const r = router({ status, errorBody: "nope" });
      const q = createProvider({
        baseUrl: r.url,
        apiKey: "",
        model: "m",
        extraBody: { top_p: 1 },
        extraHeaders: { "X-A": "b" },
      });
      let e2: any;
      try {
        for await (const _ of q(user, [], new AbortController().signal)) {
          /* consume */
        }
      } catch (e) {
        e2 = e;
      }
      expect(e2.message).not.toContain("extra settings");
      expect(e2.body).toBe("nope");
    }
  });
});

// =====================================================================================================================
describe("L4 provider extras edge cases", () => {
  test("profile mode ignores malformed .env EXTRA_HEADERS/EXTRA_BODY instead of throwing", () => {
    const p = profileOf({
      name: "alpha",
      baseUrl: "http://h/v1",
      headers: { "X-Prof": "1" },
      extraBody: { profBody: true },
    });
    const cfg = loadProfileConfig(
      {
        OPENAI_BASE_URL: "not a url",
        EXTRA_HEADERS: "{",
        EXTRA_BODY: "sk-NOT-JSON",
        MODEL: "env-model",
        REASONING_EFFORT: "high",
      },
      p,
    );
    expect(cfg.extraHeaders).toEqual({ "X-Prof": "1" }); // the profile's own extras, never the .env ones
    expect(cfg.extraBody).toEqual({ profBody: true });
    expect(cfg.model).toBe(""); // the profile has no default: the .env MODEL is not adopted
    expect(cfg.reasoningEffort).toBe("high"); // session-wide settings still come from .env
    // A profile with neither field gets neither: the malformed values are ignored, not parsed.
    const bare = loadProfileConfig(
      { EXTRA_HEADERS: "[]", EXTRA_BODY: "nope" },
      profileOf({ name: "b", baseUrl: "http://h/v1" }),
    );
    expect(bare.extraHeaders).toBeUndefined();
    expect(bare.extraBody).toBeUndefined();
  });

  test("a null reasoning_effort cannot silence /thinking: bodyFor wins its own keys", async () => {
    const openai = router();
    await run(openai.url, {
      reasoningFormat: "openai",
      reasoningEffort: "high",
      extraBody: { reasoning_effort: null },
    });
    expect(openai.chats[0]!.body.reasoning_effort).toBe("high");
    // The deepseek shape too: both of its keys are restored after the null deletes them.
    const deepseek = router();
    await run(deepseek.url, {
      reasoningFormat: "deepseek",
      reasoningEffort: "high",
      extraBody: { reasoning_effort: null, thinking: null },
    });
    expect(deepseek.chats[0]!.body.reasoning_effort).toBe("high");
    expect(deepseek.chats[0]!.body.thinking).toEqual({ type: "enabled" });
  });

  test("a null-valued owned key never deletes a protocol key", async () => {
    const r = router();
    const tools = [{ type: "function" as const, function: { name: "read", description: "r", parameters: {} } }];
    const p = createProvider({
      baseUrl: r.url,
      apiKey: "",
      model: "m",
      extraBody: { model: null, messages: null, tools: null, stream: null },
    });
    for await (const _ of p(user, tools, new AbortController().signal)) {
      /* consume */
    }
    const body = r.chats[0]!.body;
    expect(body.model).toBe("m");
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
    expect(body.tools).toEqual(tools);
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBe(64_000);
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  test("an empty header value travels, and an escaped __proto__ is refused everywhere", async () => {
    expect(parseExtraHeaders('{"X-Empty":""}')).toEqual({ "X-Empty": "" });
    const r = router();
    const cfg = loadConfig(envOf({ OPENAI_BASE_URL: r.url, EXTRA_HEADERS: '{"X-Empty":""}' }));
    expect(cfg.extraHeaders).toEqual({ "X-Empty": "" });
    await run(cfg.baseUrl, cfg);
    expect(r.chats[0]!.headers.get("x-empty")).toBe("");

    // JSON.parse turns the escapes into the real name: both parsers must reject it, not just the literal spelling.
    expect(() => parseExtraHeaders('{"\\u005f\\u005fproto\\u005f\\u005f":"x"}')).toThrow(
      'EXTRA_HEADERS name "__proto__" is not a valid HTTP header name',
    );
    expect(() => parseExtraBody('{"\\u005f\\u005fproto\\u005f\\u005f":1}')).toThrow(
      'EXTRA_BODY key "__proto__" is not allowed',
    );

    // The profile's headers/authHeader follow the same rule as parseExtraHeaders; an empty value is still a valid header.
    const headers = JSON.parse('{"__proto__":"x"}');
    expect(Object.keys(headers)).toEqual(["__proto__"]);
    expect(validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", headers }))).toBe(
      'invalid header name "__proto__" (not Content-Length, Transfer-Encoding or "__proto__")',
    );
    expect(validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", authHeader: "__proto__" }))).toContain(
      'invalid authHeader "__proto__"',
    );
    expect(validateProfile(profileOf({ name: "a", baseUrl: "http://h/v1", headers: { "X-Ok": "" } }))).toBeUndefined();
  });

  test("the 400 hint handles headers only, null values, owned keys and control characters", async () => {
    const raw = '{"error":"bad request"}';
    const fail = async (extra: { extraBody?: Record<string, unknown>; extraHeaders?: Record<string, string> }) => {
      const r = router({ status: 400, errorBody: raw });
      const p = createProvider({ baseUrl: r.url, apiKey: "", model: "m", ...extra });
      let err: any;
      try {
        for await (const _ of p(user, [], new AbortController().signal)) {
          /* consume */
        }
      } catch (e) {
        err = e;
      }
      return err as Error & { body: string };
    };

    const headersOnly = await fail({ extraHeaders: { "X-Only": "v" } });
    expect(headersOnly.message).toContain("(extra settings may be the cause: extraHeaders names X-Only)");
    expect(headersOnly.message).not.toContain("extraBody keys");
    expect(headersOnly.body).toBe(raw);

    // A null value still deletes a default key, so the key did reach the request and belongs in the hint.
    const nullValue = await fail({ extraBody: { stream_options: null } });
    expect(nullValue.message).toContain("extraBody keys stream_options");

    // An owned-only extraBody adds nothing to the request, so it adds no hint either.
    const ownedOnly = await fail({ extraBody: { model: null, stream: null } });
    expect(ownedOnly.message).not.toContain("extra settings");

    // A control character or ANSI sequence in a key name is escaped, never a raw newline/escape in the one-line hint.
    const evil = await fail({ extraBody: { "a\nb\x1b[31m": 1 } });
    expect(evil.message).not.toContain("\x1b");
    expect(evil.message).toContain("a\\nb\\u001b[31m");
    expect(evil.message.split("\n")).toHaveLength(1);
    expect(evil.body).toBe(raw);

    // formatProviderDetail shows the same key as one escaped row (`shownName` + `clean`), keys only, never a value.
    const detail = formatProviderDetail(
      profileOf({ name: "a", baseUrl: "http://h/v1", extraBody: { "a\nb\x1b[31m": 1 } }),
      false,
    );
    expect(detail).not.toContain("\x1b");
    expect(detail.split("\n").find((l) => l.startsWith("extraBody: "))).toBe("extraBody: a\\nb\\u001b[31m");
  });
});

// =====================================================================================================================
describe("L1 CLI and /providers live switch", () => {
  function cli(home: string, args: string[]) {
    const r = Bun.spawnSync([process.execPath, "--no-env-file", ENTRY, "providers", ...args], {
      cwd: home,
      env: minimalEnv(home),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  }

  test("xlr providers add/edit --extra-body stores, clears and refuses with names only", async () => {
    const home = tempDir("flex-cli-");
    const add = cli(home, [
      "add",
      "custom",
      "--url",
      "http://h/v1",
      "--key",
      "k",
      "--extra-body",
      '{"top_p":0.9,"max_tokens":null}',
    ]);
    expect(add.code).toBe(0);
    let saved = (await loadProviders(providersPath(home))).store.providers[0]!;
    expect(saved.extraBody).toEqual({ top_p: 0.9, max_tokens: null });

    expect(cli(home, ["edit", "custom", "--extra-body", ""]).code).toBe(0);
    saved = (await loadProviders(providersPath(home))).store.providers[0]!;
    expect(saved.extraBody).toBeUndefined();

    expect(cli(home, ["edit", "custom", "--extra-body", '{"x":1}']).code).toBe(0);
    expect(cli(home, ["edit", "custom", "--extra-body", "{}"]).code).toBe(0);
    saved = (await loadProviders(providersPath(home))).store.providers[0]!;
    expect(saved.extraBody).toBeUndefined();

    const bad = cli(home, ["edit", "custom", "--extra-body", "sk-SECRET-NOT-JSON"]);
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('extraBody is not valid JSON (expected a JSON object like {"top_p":0.9})');
    expect(bad.err).not.toContain("EXTRA_BODY");
    expect(bad.err).not.toContain("sk-SECRET-NOT-JSON");
    expect(bad.err.trim().split("\n")).toHaveLength(1);

    const owned = cli(home, ["edit", "custom", "--extra-body", '{"model":"sk-SECRET"}']);
    expect(owned.code).toBe(1);
    expect(owned.err).toContain('extraBody cannot set "model"');
    expect(owned.err).not.toContain("sk-SECRET");
  }, 30_000);

  test("/providers switch updates and clears both cfg.extraHeaders and cfg.extraBody", async () => {
    const home = tempDir("flex-switch-");
    const cwd = tempDir("flex-switch-cwd-");
    mkdirSync(join(cwd, ".git"), { recursive: true }); // a quiet git check; no commands are needed
    const a = router({ models: [{ id: "m" }] });
    const b = router({ models: [{ id: "m" }] });
    writeStore(home, {
      version: 1,
      active: "alpha",
      providers: [
        profileOf({
          name: "alpha",
          baseUrl: a.url,
          model: "m",
          headers: { "X-Alpha": "yes" },
          extraBody: { alphaOnly: true },
        }),
        profileOf({ name: "beta", baseUrl: b.url, model: "m" }),
      ],
    });
    const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY], {
      cwd,
      env: minimalEnv(home),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    let out = "";
    const dec = new TextDecoder();
    const pump = (async () => {
      for await (const c of proc.stdout as any) out += dec.decode(c, { stream: true });
    })();
    const waitFor = async (re: RegExp, from = 0, ms = 10_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (re.test(out.slice(from))) return;
        await Bun.sleep(25);
      }
      throw new Error(`timed out waiting for ${re}; output:\n${out}`);
    };
    const waitChats = async (chats: Captured[], n: number, ms = 10_000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (chats.length >= n) return;
        await Bun.sleep(25);
      }
      throw new Error(`timed out waiting for ${n} chat request(s); output:\n${out}`);
    };
    try {
      await waitFor(/provider: alpha/);
      await waitFor(/› /);
      const send = (s: string) => {
        proc.stdin.write(s);
        proc.stdin.flush();
      };
      let mark = out.length;
      send("/providers use beta\r");
      await waitFor(/provider: beta/, mark);
      mark = out.length;
      send("hello\r");
      await waitChats(b.chats, 1);
      await waitFor(/› /, mark);
      expect(b.chats[0]!.headers.get("x-alpha")).toBeNull();
      expect(b.chats[0]!.body.alphaOnly).toBeUndefined();
      expect(b.chats[0]!.body.stream_options).toEqual({ include_usage: true });

      mark = out.length;
      send("/providers use alpha\r");
      await waitFor(/provider: alpha/, mark);
      await waitFor(/› /, mark);
      mark = out.length;
      send("again\r");
      await waitChats(a.chats, 1);
      await waitFor(/› /, mark);
      const last = a.chats.at(-1)!;
      expect(last.headers.get("x-alpha")).toBe("yes");
      expect(last.body.alphaOnly).toBe(true);
      expect("stream_options" in last.body).toBe(true);
    } finally {
      try {
        proc.kill();
      } catch {}
      await Promise.race([proc.exited, Bun.sleep(2_000)]);
      void pump;
    }
  }, 45_000);

  test("xlr providers edit without --extra-body keeps the saved extraBody", async () => {
    const home = tempDir("flex-edit-keep-");
    expect(
      cli(home, [
        "add",
        "custom",
        "--url",
        "http://h/v1",
        "--key",
        "k",
        "--extra-body",
        '{"top_p":0.9,"stream_options":null}',
      ]).code,
    ).toBe(0);
    // Editing another field must not drop the keys (a null-valued key included: it deletes a default body key).
    expect(cli(home, ["edit", "custom", "--model", "m-2"]).code).toBe(0);
    let saved = (await loadProviders(providersPath(home))).store.providers[0]!;
    expect(saved.model).toBe("m-2");
    expect(saved.extraBody).toEqual({ top_p: 0.9, stream_options: null });
    expect(cli(home, ["edit", "custom", "--url", "http://h2/v1"]).code).toBe(0);
    saved = (await loadProviders(providersPath(home))).store.providers[0]!;
    expect(saved.baseUrl).toBe("http://h2/v1");
    expect(saved.extraBody).toEqual({ top_p: 0.9, stream_options: null });
  }, 30_000);

  test("--setup keeps the EXTRA_HEADERS and EXTRA_BODY lines byte-for-byte", async () => {
    const home = tempDir("flex-setup-home-");
    const cwd = tempDir("flex-setup-cwd-");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    const { entry, envFile } = privateInstall();
    const headerLine = `EXTRA_HEADERS='{"X-Org":"acme"}'`;
    const bodyLine = `EXTRA_BODY='{"top_p":0.9,"provider":{"order":["p"]}}'`;
    const before = [
      "OPENAI_BASE_URL=http://localhost:9/v1",
      "OPENAI_API_KEY=",
      "MODEL=old-model",
      "# extras kept by --setup",
      headerLine,
      bodyLine,
      "",
    ].join("\n");
    writeFileSync(envFile, before, { mode: 0o600 });
    const s = lineSession(entry, home, cwd, ["--setup"]);
    await s.waitFor(/overwrite/);
    s.send("y");
    await s.waitFor(/OPENAI_BASE_URL/);
    s.send("http://localhost:9/v1");
    await s.waitFor(/OPENAI_API_KEY/);
    s.send("sk-wizard");
    await s.waitFor(/TAVILY_API_KEY/);
    s.send("");
    await s.waitFor(/xlr · /);
    expect(await s.exit()).toBe(0);
    const text = readFileSync(envFile, "utf8");
    expect(text).toContain(`${headerLine}\n`);
    expect(text).toContain(`${bodyLine}\n`);
    expect(text).toContain("# extras kept by --setup\n");
    expect(text).toContain("MODEL=old-model\n");
    const parsed = parseEnv(text);
    expect(parsed.EXTRA_HEADERS).toBe('{"X-Org":"acme"}');
    expect(parsed.EXTRA_BODY).toBe('{"top_p":0.9,"provider":{"order":["p"]}}');
    expect(parsed.OPENAI_API_KEY).toBe("sk-wizard");
  }, 30_000);

  test("env mode: /providers use switches live and clears the .env extras", async () => {
    const home = tempDir("flex-use-home-");
    const cwd = tempDir("flex-use-cwd-");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    const a = router();
    const b = router();
    writeStore(home, {
      version: 1,
      active: null,
      providers: [profileOf({ name: "beta", baseUrl: b.url, model: "m" })],
    });
    const { entry } = privateInstall({
      OPENAI_BASE_URL: a.url,
      OPENAI_API_KEY: "",
      MODEL: "m",
      EXTRA_HEADERS: '{"X-Env":"yes"}',
      EXTRA_BODY: '{"envOnly":true}',
    });
    const s = lineSession(entry, home, cwd);
    await s.waitFor(/› /);
    let mark = s.out.length;
    s.send("hello");
    await waitChats(a, 1);
    await s.waitFrom(mark, /› /);
    expect(a.chats[0]!.headers.get("x-env")).toBe("yes");
    expect(a.chats[0]!.body.envOnly).toBe(true);
    mark = s.out.length;
    s.send("/providers use beta");
    await s.waitFrom(mark, /provider: beta/);
    await s.waitFrom(mark, /› /);
    mark = s.out.length;
    s.send("hello");
    await waitChats(b, 1);
    await s.waitFrom(mark, /› /);
    expect(b.chats[0]!.headers.get("x-env")).toBeNull();
    expect(b.chats[0]!.body.envOnly).toBeUndefined();
    expect(b.chats[0]!.body.stream_options).toEqual({ include_usage: true }); // the deleted default is back
    expect(await s.exit()).toBe(0);
  }, 45_000);

  test("TUI /providers edit and add: Extra body JSON validates, re-asks and cancels without the .env hint", async () => {
    const home = tempDir("flex-tui-home-");
    const cwd = tempDir("flex-tui-cwd-");
    mkdirSync(join(cwd, ".git"), { recursive: true });
    const r = router();
    writeStore(home, {
      version: 1,
      active: "alpha",
      providers: [
        profileOf({ name: "alpha", baseUrl: r.url, apiKey: "", model: "m", extraBody: { max_tokens: 4096 } }),
      ],
    });
    const s = ttySession(ENTRY, home, cwd);
    await s.wait(/provider: alpha/);
    const savedAlpha = async () =>
      (await loadProviders(providersPath(home))).store.providers.find((p) => p.name === "alpha")!;

    const fill = async (mark: number, first: RegExp) => {
      await s.waitFrom(mark, first);
      for (const next of [
        /API key/,
        /Auth header/,
        /Auth scheme/,
        /Protocol/,
        /Reasoning format/,
        /Default model/,
        /Extra body JSON/,
      ]) {
        await s.type("\r");
        await s.waitFrom(mark, next);
      }
      return mark;
    };
    const editToExtraBody = async () => {
      const mark = s.mark();
      await s.type("/providers edit alpha\r");
      return fill(mark, /Base URL \(alpha\)/);
    };

    // 1. Invalid JSON (a single-quoted value, exactly what the .env hint would suggest) re-asks with the TUI message.
    let mark = await editToExtraBody();
    await s.type(`'{"token":"sk-TUI-SECRET"}'\r`);
    await s.waitFrom(mark, /extraBody is not valid JSON/);
    await s.waitFrom(mark, /Extra body JSON/); // the step was asked again
    const shown = plain(s.raw().slice(mark));
    const at = shown.indexOf("extraBody is not valid JSON");
    expect(at).toBeGreaterThanOrEqual(0);
    const errorText = shown.slice(at, at + 120);
    expect(errorText).toContain('extraBody is not valid JSON (expected a JSON object like {"top_p":0.9})');
    expect(errorText).not.toContain("single quotes");
    expect(errorText).not.toContain(".env.example");
    expect(errorText).not.toContain("sk-TUI-SECRET");
    // 2. A valid object replaces the saved keys.
    await s.type('{"top_p":0.9}\r');
    await s.waitFrom(mark, /saved provider "alpha"/);
    expect((await savedAlpha()).extraBody).toEqual({ top_p: 0.9 });

    // 3. Enter keeps the saved keys on edit.
    mark = await editToExtraBody();
    await s.type("\r");
    await s.waitFrom(mark, /saved provider "alpha"/);
    expect((await savedAlpha()).extraBody).toEqual({ top_p: 0.9 });

    // 4. {} clears them.
    mark = await editToExtraBody();
    await s.type("{}\r");
    await s.waitFrom(mark, /saved provider "alpha"/);
    expect((await savedAlpha()).extraBody).toBeUndefined();

    // 5. The add form takes the same JSON step, and a bad value is re-asked there too.
    mark = s.mark();
    await s.type("/providers add ollama\r");
    await fill(mark, /Base URL \(ollama\)/);
    await s.type("not json\r");
    await s.waitFrom(mark, /extraBody is not valid JSON/);
    await s.waitFrom(mark, /Extra body JSON/);
    const addShown = plain(s.raw().slice(mark));
    expect(addShown).not.toContain("single quotes");
    expect(addShown).not.toContain(".env.example");
    await s.type('{"top_p":0.5}\r');
    await s.waitFrom(mark, /saved provider "ollama"/);
    expect(
      (await loadProviders(providersPath(home))).store.providers.find((p) => p.name === "ollama")!.extraBody,
    ).toEqual({ top_p: 0.5 });

    // 6. Esc at the step cancels the whole form: nothing is saved and the session stays usable.
    mark = await editToExtraBody();
    await s.type("\x1b");
    await Bun.sleep(300); // a lone Esc resolves after the terminal's 50 ms escape window
    expect(plain(s.raw().slice(mark))).not.toContain("saved provider");
    expect((await savedAlpha()).extraBody).toBeUndefined();
    expect(await s.exit()).toBe(0);
    expect(s.proc.exitCode).toBe(0);
  }, 90_000);
});

describe("L4 native protocols: extraHeaders, extraBody, owned keys, thinking precedence, 400 hints", () => {
  const nativeRouter = (sseBody: string, o: { status?: number; errorBody?: string } = {}) => {
    const reqs: Captured[] = [];
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = await req.json().catch(() => undefined);
        reqs.push({ method: req.method, url: req.url, headers: req.headers, body });
        if (o.status && o.status >= 400) return new Response(o.errorBody ?? '{"error":"bad"}', { status: o.status });
        return new Response(sseBody, { headers: { "content-type": "text/event-stream" } });
      },
    });
    servers.push(server);
    return { url: `http://localhost:${server.port}/v1`, reqs };
  };

  const anthropicSse = [
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("");

  const responsesSse = [
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"ok"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
  ].join("");

  const geminiSse = [
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
  ].join("");

  test("anthropic: extraHeaders, extraBody merge, null drop, owned keys, thinking precedence, 400 hint", async () => {
    const r = nativeRouter(anthropicSse);
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ];
    const runWith = async (over: Partial<Parameters<typeof createProvider>[0]>) => {
      const p = createProvider({
        baseUrl: r.url,
        apiKey: "k-anth",
        authHeader: "x-api-key",
        authScheme: "",
        model: "claude",
        protocol: "anthropic",
        ...over,
      });
      for await (const _ of p(msgs, [], new AbortController().signal)) {
      }
    };

    await runWith({
      extraHeaders: { "Anthropic-Version": "2025-01-01", "anthropic-beta": "prompt-caching-2024-07-31" },
      extraBody: {
        temperature: 0.3,
        max_tokens: 4096,
        system: null,
        thinking: { type: "enabled", budget_tokens: 2048 },
        model: "hijack",
        messages: [],
        stream: false,
      },
      reasoningEffort: "default",
    });
    expect(r.reqs[0]!.headers.get("anthropic-version")).toBe("2025-01-01");
    expect(r.reqs[0]!.headers.get("anthropic-beta")).toBe("prompt-caching-2024-07-31");
    expect(r.reqs[0]!.headers.get("x-api-key")).toBe("k-anth");
    expect(r.reqs[0]!.body.temperature).toBe(0.3);
    expect(r.reqs[0]!.body.max_tokens).toBe(4096);
    expect(r.reqs[0]!.body.system).toEqual([{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }]);
    expect(r.reqs[0]!.body.thinking).toEqual({ type: "enabled", budget_tokens: 2048 });
    expect(r.reqs[0]!.body.model).toBe("claude");
    expect(r.reqs[0]!.body.stream).toBe(true);
    expect(r.reqs[0]!.body.messages).toHaveLength(1);

    // null drops non-owned defaults like max_tokens.
    await runWith({ extraBody: { max_tokens: null }, reasoningEffort: "default" });
    expect("max_tokens" in r.reqs[1]!.body).toBe(false);

    // Active /thinking wins over extraBody.thinking and output_config.
    await runWith({
      extraBody: { thinking: { type: "disabled" }, output_config: { effort: "low" } },
      reasoningEffort: "high",
    });
    expect(r.reqs[2]!.body.thinking).toEqual({ type: "adaptive" });
    expect(r.reqs[2]!.body.output_config).toEqual({ effort: "high" });

    // HTTP 400 names-only hint, omits owned key `system`, no leaked values, err.body stays raw.
    const bad = nativeRouter(anthropicSse, { status: 400, errorBody: '{"error":"invalid_param"}' });
    let err: any;
    try {
      const p = createProvider({
        baseUrl: bad.url,
        apiKey: "",
        model: "claude",
        protocol: "anthropic",
        extraHeaders: { "X-Tag": "SECRET-HDR-VAL" },
        extraBody: { system: "ignored", service_tier: "SECRET-BODY-VAL" },
      });
      for await (const _ of p(msgs, [], new AbortController().signal)) {
      }
    } catch (e) {
      err = e;
    }
    expect(err.status).toBe(400);
    expect(err.body).toBe('{"error":"invalid_param"}');
    expect(err.message).toContain("extraBody keys service_tier");
    expect(err.message).toContain("extraHeaders names X-Tag");
    expect(err.message).not.toContain("system");
    expect(err.message).not.toContain("SECRET-HDR-VAL");
    expect(err.message).not.toContain("SECRET-BODY-VAL");
  });

  test("responses: extraHeaders, extraBody merge, null drop, input/store/instructions owned, thinking precedence, 400 hint", async () => {
    const r = nativeRouter(responsesSse);
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ];
    const runWith = async (over: Partial<Parameters<typeof createProvider>[0]>) => {
      const p = createProvider({ baseUrl: r.url, apiKey: "k-resp", model: "o3", protocol: "responses", ...over });
      for await (const _ of p(msgs, [], new AbortController().signal)) {
      }
    };

    await runWith({
      extraHeaders: { "OpenAI-Organization": "org-123" },
      extraBody: {
        service_tier: "priority",
        max_output_tokens: 2048,
        instructions: null,
        reasoning: { effort: "low" },
        model: "hijack",
        input: "hijack",
        store: true,
        stream: false,
      },
      reasoningEffort: "default",
    });
    expect(r.reqs[0]!.headers.get("openai-organization")).toBe("org-123");
    expect(r.reqs[0]!.body.service_tier).toBe("priority");
    expect(r.reqs[0]!.body.max_output_tokens).toBe(2048);
    expect(r.reqs[0]!.body.instructions).toBe("sys");
    expect(r.reqs[0]!.body.reasoning).toEqual({ effort: "low" });
    expect(r.reqs[0]!.body.model).toBe("o3");
    expect(r.reqs[0]!.body.store).toBe(false);
    expect(r.reqs[0]!.body.stream).toBe(true);
    expect(Array.isArray(r.reqs[0]!.body.input)).toBe(true);

    // null drops non-owned defaults like max_output_tokens.
    await runWith({ extraBody: { max_output_tokens: null }, reasoningEffort: "default" });
    expect("max_output_tokens" in r.reqs[1]!.body).toBe(false);

    // Active /thinking wins over extraBody.reasoning.
    await runWith({
      extraBody: { reasoning: { effort: "low" } },
      reasoningEffort: "high",
    });
    expect(r.reqs[2]!.body.reasoning).toEqual({ effort: "high" });
    expect(r.reqs[2]!.body.include).toEqual(["reasoning.encrypted_content"]);

    // HTTP 400 hint omits owned keys (input, store, instructions) and never leaks values.
    const bad = nativeRouter(responsesSse, { status: 400, errorBody: '{"error":"bad_resp"}' });
    let err: any;
    try {
      const p = createProvider({
        baseUrl: bad.url,
        apiKey: "",
        model: "o3",
        protocol: "responses",
        extraBody: { input: "ignored", store: true, instructions: "ignored", truncation: "SECRET-TRUNC" },
      });
      for await (const _ of p(msgs, [], new AbortController().signal)) {
      }
    } catch (e) {
      err = e;
    }
    expect(err.status).toBe(400);
    expect(err.body).toBe('{"error":"bad_resp"}');
    expect(err.message).toContain("extraBody keys truncation");
    expect(err.message).not.toContain("input");
    expect(err.message).not.toContain("store");
    expect(err.message).not.toContain("instructions");
    expect(err.message).not.toContain("SECRET-TRUNC");
  });

  test("gemini: extraHeaders, extraBody merge, null drop, contents/systemInstruction owned, thinking precedence, 400 hint", async () => {
    const r = nativeRouter(geminiSse);
    const msgs: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "hi" },
    ];
    const runWith = async (over: Partial<Parameters<typeof createProvider>[0]>) => {
      const p = createProvider({
        baseUrl: r.url,
        apiKey: "k-gem",
        authHeader: "x-goog-api-key",
        authScheme: "",
        model: "gemini-2.5-pro",
        protocol: "gemini",
        ...over,
      });
      for await (const _ of p(msgs, [], new AbortController().signal)) {
      }
    };

    await runWith({
      extraHeaders: { "X-Goog-User-Project": "proj-1" },
      extraBody: {
        safetySettings: [{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" }],
        generationConfig: { temperature: 0.2, thinkingConfig: { thinkingBudget: 512 } },
        systemInstruction: null,
        contents: [],
      },
      reasoningEffort: "default",
    });
    expect(r.reqs[0]!.headers.get("x-goog-user-project")).toBe("proj-1");
    expect(r.reqs[0]!.headers.get("x-goog-api-key")).toBe("k-gem");
    expect(r.reqs[0]!.body.safetySettings).toEqual([
      { category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_NONE" },
    ]);
    expect(r.reqs[0]!.body.generationConfig).toEqual({ temperature: 0.2, thinkingConfig: { thinkingBudget: 512 } });
    expect(r.reqs[0]!.body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
    expect(r.reqs[0]!.body.contents).toHaveLength(1);

    // Active /thinking wins thinkingConfig even when extraBody overrides or nulls generationConfig.
    await runWith({
      extraBody: { generationConfig: { temperature: 0.1, thinkingConfig: { thinkingBudget: 0 } } },
      reasoningEffort: "high",
    });
    expect(r.reqs[1]!.body.generationConfig).toEqual({
      temperature: 0.1,
      thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
    });

    await runWith({
      extraBody: { generationConfig: null },
      reasoningEffort: "none",
    });
    expect(r.reqs[2]!.body.generationConfig).toEqual({ thinkingConfig: { thinkingBudget: 0 } });

    // HTTP 400 hint omits owned keys `contents` and `systemInstruction` and never leaks values.
    const bad = nativeRouter(geminiSse, { status: 400, errorBody: '{"error":"bad_gem"}' });
    let err: any;
    try {
      const p = createProvider({
        baseUrl: bad.url,
        apiKey: "",
        model: "gemini-2.5-pro",
        protocol: "gemini",
        extraHeaders: { "X-Custom": "SECRET-GEM-HDR" },
        extraBody: { contents: [], systemInstruction: "ignored", cachedContent: "SECRET-CACHE-ID" },
      });
      for await (const _ of p(msgs, [], new AbortController().signal)) {
      }
    } catch (e) {
      err = e;
    }
    expect(err.status).toBe(400);
    expect(err.body).toBe('{"error":"bad_gem"}');
    expect(err.message).toContain("extraBody keys cachedContent");
    expect(err.message).toContain("extraHeaders names X-Custom");
    expect(err.message).not.toContain("contents");
    expect(err.message).not.toContain("systemInstruction");
    expect(err.message).not.toContain("SECRET-GEM-HDR");
    expect(err.message).not.toContain("SECRET-CACHE-ID");
  });

  test("upfront per-protocol owned-key rejection in loadConfig and validateProfile", () => {
    // Anthropic rejects `system`; Responses rejects `input`, `store`, `instructions`; Gemini rejects `contents`, `systemInstruction`.
    expect(() => loadConfig(envOf({ API_PROTOCOL: "anthropic", EXTRA_BODY: '{"system":"hijack"}' }))).toThrow(
      'EXTRA_BODY cannot set "system": xlr sets it on every request',
    );
    for (const k of ["input", "store", "instructions"]) {
      expect(() => loadConfig(envOf({ API_PROTOCOL: "responses", EXTRA_BODY: JSON.stringify({ [k]: "x" }) }))).toThrow(
        `EXTRA_BODY cannot set "${k}": xlr sets it on every request`,
      );
    }
    for (const k of ["contents", "systemInstruction"]) {
      expect(() => loadConfig(envOf({ API_PROTOCOL: "gemini", EXTRA_BODY: JSON.stringify({ [k]: "x" }) }))).toThrow(
        `EXTRA_BODY cannot set "${k}": xlr sets it on every request`,
      );
    }
    // Same rules in validateProfile(p), and values are never echoed.
    expect(
      validateProfile(
        profileOf({
          name: "a",
          baseUrl: "http://localhost:9/v1",
          protocol: "anthropic",
          extraBody: { system: "SECRET" },
        }),
      ),
    ).toBe('extraBody cannot set "system": xlr sets it on every request');
    expect(
      validateProfile(
        profileOf({ name: "r", baseUrl: "http://localhost:9/v1", protocol: "responses", extraBody: { store: true } }),
      ),
    ).toBe('extraBody cannot set "store": xlr sets it on every request');
    expect(
      validateProfile(
        profileOf({
          name: "g",
          baseUrl: "http://localhost:9/v1",
          protocol: "gemini",
          extraBody: { systemInstruction: "SECRET" },
        }),
      ),
    ).toBe('extraBody cannot set "systemInstruction": xlr sets it on every request');
    // On chat-completions, those keys are not owned and remain allowed.
    expect(loadConfig(envOf({ EXTRA_BODY: '{"store":false,"system":"ok"}' })).extraBody).toEqual({
      store: false,
      system: "ok",
    });
    expect(
      validateProfile(profileOf({ name: "c", baseUrl: "http://localhost:9/v1", extraBody: { store: false } })),
    ).toBeUndefined();
  });
});
