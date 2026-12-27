import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatNdjsonEvent, redactSecrets, runPrintMode, type CliFlags } from "../src/print.ts";
import { redactSecret } from "../src/provider.ts";
import { validateProfile } from "../src/providers.ts";

const marker = "[REDACTED]";
const entry = join(import.meta.dir, "..", "src", "index.ts");

async function runPrint(opts: {
  key: string; chunks?: string[]; reasoning?: string[]; headers?: Record<string, string>;
  urlQuery?: string; json?: boolean;
}) {
  const cwd = mkdtempSync(join(tmpdir(), "mte-print-redaction-"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "local" }] });
    const pieces = [
      ...(opts.reasoning ?? []).map((reasoning_content) => ({ reasoning_content })),
      ...(opts.chunks ?? []).map((content) => ({ content })),
    ];
    const sse = pieces.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join("") + "data: [DONE]\n\n";
    return new Response(sse, { headers: { "content-type": "text/event-stream" } });
  } });
  try {
    const config = join(cwd, "settings.env");
    writeFileSync(config, [
      `OPENAI_BASE_URL=http://127.0.0.1:${server.port}/v1${opts.urlQuery ?? ""}`,
      `OPENAI_API_KEY=${opts.key}`, "MODEL=local", "SHOW_REASONING=on",
      `EXTRA_HEADERS=${JSON.stringify(opts.headers ?? {})}`,
    ].join("\n"), { mode: 0o600 });
    const proc = Bun.spawn([process.execPath, "--no-env-file", entry, "--config", config, "-p",
      "--no-session", ...(opts.json ? ["--json"] : []), "prompt"], {
      cwd, env: { ...process.env, HOME: cwd, USERPROFILE: cwd, NO_COLOR: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return stdout;
  } finally {
    server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
}

function events(stdout: string) {
  return stdout.trimEnd().split("\n").map((line) => JSON.parse(line));
}

describe("L1 print redaction basics", () => {
  test("keeps text and masks only standalone short tokens in a complete record", () => {
    const raw = "left pin spinning pin2 (pin)";
    const out = formatNdjsonEvent({ type: "error", message: raw }, ["pin"]);
    expect(JSON.parse(out)).toEqual({ type: "error", message: `left ${marker} spinning pin2 (${marker})` });
  });
});

describe("L2 print redaction framing", () => {
  test("plain and NDJSON produce the same answer for split short tokens and leave words intact", async () => {
    const opts = { key: "pin", chunks: ["spin", "ning ", "p", "in2 then: ", "p", "in", "!"] };
    const expected = `spinning pin2 then: ${marker}!`;
    expect(await runPrint(opts)).toBe(`${expected}\n`);
    const result = events(await runPrint({ ...opts, json: true }));
    expect(result.filter(({ type }) => type === "text").map(({ delta }) => delta).join("")).toBe(expected);
    expect(result.at(-1)).toMatchObject({ type: "result", ok: true, text: expected, exitCode: 0 });
  });
});

describe("L3 print redaction errors", () => {
  test("complete error records mask URI and JSON escaped credentials", () => {
    const key = 'synthetic/key"demo';
    const message = `router detail: ${encodeURIComponent(key)} / ${JSON.stringify(key).slice(1, -1)}`;
    const out = formatNdjsonEvent({ type: "error", message }, [key]);
    expect(JSON.parse(out)).toEqual({ type: "error", message: `router detail: ${marker} / ${marker}` });
  });
});

describe("L4 print redaction credential sources", () => {
  test("masks split URL and extra header credential parts in text and shown reasoning", async () => {
    const urlSecret = "example/credential+tail";
    const header = 'header"token/secret';
    const urlEncoded = encodeURIComponent(urlSecret);
    const jsonEscaped = JSON.stringify(header).slice(1, -1);
    const out = events(await runPrint({
      key: "stub", json: true, headers: { "X-Custom": `Bearer ${header}` }, urlQuery: `?api_key=${urlEncoded}`,
      chunks: ["text: ", urlEncoded.slice(0, 9), urlEncoded.slice(9), " end"],
      reasoning: ["reason: ", jsonEscaped.slice(0, 8), jsonEscaped.slice(8), " end"],
    }));
    expect(out.filter(({ type }) => type === "text").map(({ delta }) => delta).join("")).toBe(`text: ${marker} end`);
    expect(out.filter(({ type }) => type === "reasoning").map(({ delta }) => delta).join("")).toBe(`reason: ${marker} end`);
    expect(out.at(-1)?.text).toBe(`text: ${marker} end`);
  });
});

type ScriptTurn = {
  deltas?: Array<Record<string, unknown>>;
  status?: number;
  errorBody?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens?: number };
};

function printCfg(baseUrl: string, opts: {
  key?: string; tavily?: string; headers?: Record<string, string>; showReasoning?: boolean;
} = {}) {
  return {
    baseUrl,
    apiKey: opts.key ?? "sk-test-key-12345678",
    model: "local",
    protocol: "chat-completions",
    reasoningFormat: "openai",
    contextWindow: 32_000,
    contextWindowOverride: undefined,
    idleTimeoutMs: 5_000,
    connectTimeoutMs: 5_000,
    maxRetries: 0,
    retryBaseDelayMs: 0,
    retryMaxDelayMs: 0,
    reasoningEffort: "default",
    showReasoning: opts.showReasoning ?? false,
    tavilyApiKey: opts.tavily ?? "",
    subagentModel: undefined,
    ...(opts.headers && { extraHeaders: opts.headers }),
  };
}

function sseScriptServer(turns: ScriptTurn[]) {
  let idx = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "local" }] });
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      await req.json().catch(() => undefined);
      const turn = turns[Math.min(idx++, turns.length - 1)] ?? {};
      if (turn.status && turn.status >= 400) {
        return new Response(turn.errorBody ?? "boom", { status: turn.status, headers: { "content-type": "application/json" } });
      }
      const enc = new TextEncoder();
      const deltas = turn.deltas ?? [];
      const hasTools = deltas.some((d) => Array.isArray(d.tool_calls));
      const stream = new ReadableStream({
        start(c) {
          for (const delta of deltas) c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`));
          c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: hasTools ? "tool_calls" : "stop" }] })}\n\n`));
          if (turn.usage) c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [], usage: turn.usage })}\n\n`));
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { server, url: `http://127.0.0.1:${server.port}/v1` };
}

function parseNdjsonLines(stdout: string): any[] {
  return stdout.split("\n").filter((line) => line.length > 0).map((line) => JSON.parse(line));
}

async function runInProcess(opts: {
  turns: ScriptTurn[];
  key?: string;
  tavily?: string;
  headers?: Record<string, string>;
  urlQuery?: string;
  showReasoning?: boolean;
  json?: boolean;
  warnings?: string[];
  yes?: boolean;
  prepare?: (ctx: { root: string; home: string; cwd: string }) => void;
}) {
  const root = mkdtempSync(join(tmpdir(), "mte-print-redact-"));
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  opts.prepare?.({ root, home, cwd });
  const { server, url } = sseScriptServer(opts.turns);
  let stdout = "";
  let stderr = "";
  const flags = {
    print: true, noSession: true, ...(opts.json && { json: true }), ...(opts.yes && { yes: true }), positionals: ["hi"],
  } as CliFlags;
  try {
    const code = await runPrintMode({
      flags,
      prompt: "hi",
      cwd,
      home,
      resolveConfig: async (_flags, _ask, cfgOpts) => {
        for (const w of opts.warnings ?? []) cfgOpts?.onWarning?.(w);
        return { cfg: printCfg(`${url}${opts.urlQuery ?? ""}`, opts) as any, envFile: join(home, ".env") };
      },
      stdout: (s) => { stdout += s; },
      stderr: (s) => { stderr += s; },
    });
    return { code, stdout, stderr, events: opts.json ? parseNdjsonLines(stdout) : [] };
  } finally {
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

describe("L1 redaction policy edges", () => {
  test("lengths 1, 7 and 8 follow token boundaries and encoded variants", () => {
    expect(redactSecrets("a ba a1", ["a"])).toBe(`${marker} ba a1`);
    expect(redactSecrets("xabcdefghy abcdefg abcdefg2", ["abcdefg"])).toBe("xabcdefghy [REDACTED] abcdefg2");
    expect(redactSecrets("xabcdefghy abcdefgh", ["abcdefgh"])).toBe("x[REDACTED]y [REDACTED]");
    const key = "synthetic/key\"demo";
    const raw = `lit ${key} enc ${encodeURIComponent(key)} json ${JSON.stringify(key).slice(1, -1)}`;
    expect(redactSecrets(raw, [key])).toBe(`lit ${marker} enc ${marker} json ${marker}`);
  });

  test("empty and duplicate values are ignored and the provider marker is unchanged", () => {
    expect(redactSecrets("keep synthetic", ["", "synthetic", "synthetic", ""])).toBe("keep [REDACTED]");
    expect(redactSecrets("unchanged", [])).toBe("unchanged");
    expect(redactSecret("a secret-bits", "secret-bits")).toBe("a [redacted]");
    expect(redactSecret("test! contest test2", "test", "[REDACTED]")).toBe(`${marker}! contest test2`);
  });

  test("schema keys, event discriminators and call.type survive secrets named text/result/function", () => {
    const secrets = ["text", "result", "function"];
    const text = JSON.parse(formatNdjsonEvent({ type: "text", delta: "text result function" }, secrets));
    expect(text).toEqual({ type: "text", delta: "[REDACTED] [REDACTED] [REDACTED]" });
    const tool = JSON.parse(formatNdjsonEvent({
      type: "tool_start",
      call: {
        id: "result",
        type: "function",
        function: { name: "text", arguments: JSON.stringify({ text: "result", other: "function" }) },
      },
    }, secrets));
    expect(tool).toEqual({
      type: "tool_start",
      call: {
        id: "[REDACTED]",
        type: "function",
        function: {
          name: "[REDACTED]",
          arguments: JSON.stringify({ "[REDACTED]": "[REDACTED]", other: "[REDACTED]" }),
        },
      },
    });
    const result = JSON.parse(formatNdjsonEvent({ type: "result", ok: true, text: "result", exitCode: 0 }, ["result"]));
    expect(result).toEqual({ type: "result", ok: true, text: "[REDACTED]", exitCode: 0 });
    const error = JSON.parse(formatNdjsonEvent({ type: "error", message: "text" }, ["error", "text"]));
    expect(error).toEqual({ type: "error", message: "[REDACTED]" });
  });
});

describe("L2 split-invariant streaming", () => {
  test("plain and NDJSON agree for whole input, every two-way split, and one-character deltas", async () => {
    const key = "pin";
    const raw = "x pin pin2 pin!";
    const expected = "x [REDACTED] pin2 [REDACTED]!";
    const whole = [{ content: raw }];
    const splits = [whole];
    for (let i = 1; i < raw.length; i++) splits.push([{ content: raw.slice(0, i) }, { content: raw.slice(i) }]);
    splits.push([...raw].map((content) => ({ content })));

    for (const deltas of splits) {
      const plain = await runInProcess({ key, turns: [{ deltas }], json: false });
      expect({ code: plain.code, stdout: plain.stdout, stderr: plain.stderr }).toEqual({
        code: 0, stdout: `${expected}\n`, stderr: "",
      });

      const json = await runInProcess({ key, turns: [{ deltas }], json: true });
      expect({ code: json.code, stderr: json.stderr }).toEqual({ code: 0, stderr: "" });
      const events = parseNdjsonLines(json.stdout);
      expect(events.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe(expected);
      expect(events.at(-1)).toEqual({ type: "result", ok: true, text: expected, exitCode: 0 });
      expect(events.filter((e) => e.type === "result")).toHaveLength(1);
    }
  });

  test("plain mode strips ANSI sequences split across deltas while masking secrets", async () => {
    const key = "pin";
    const raw = "\x1b[31mred pin\x1b[0m";
    const expected = "red [REDACTED]";
    const whole = await runInProcess({ key, turns: [{ deltas: [{ content: raw }] }] });
    expect({ code: whole.code, stdout: whole.stdout, stderr: whole.stderr }).toEqual({ code: 0, stdout: `${expected}\n`, stderr: "" });
    const chars = await runInProcess({ key, turns: [{ deltas: [...raw].map((content) => ({ content })) }] });
    expect({ code: chars.code, stdout: chars.stdout, stderr: chars.stderr }).toEqual({ code: 0, stdout: `${expected}\n`, stderr: "" });
    for (let i = 1; i < raw.length; i++) {
      const split = await runInProcess({
        key,
        turns: [{ deltas: [{ content: raw.slice(0, i) }, { content: raw.slice(i) }] }],
      });
      expect(split.stdout).toBe(`${expected}\n`);
    }
  });

  test("safe prefixes stream before EOF on a controlled stream", async () => {
    const root = mkdtempSync(join(tmpdir(), "mte-print-prefix-"));
    const home = join(root, "home");
    const cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const enc = new TextEncoder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let requestSeen = false;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "local" }] });
        requestSeen = true;
        const stream = new ReadableStream({
          async start(c) {
            for (const delta of [{ content: "safe prefix " }, { content: "synthetic-" }, { content: "secret-123 done" }]) {
              c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`));
              if (delta.content === "safe prefix ") await gate;
            }
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`));
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    let stdout = "";
    let prefixSeen!: () => void;
    const sawPrefix = new Promise<void>((resolve) => { prefixSeen = resolve; });
    try {
      const run = runPrintMode({
        flags: { print: true, noSession: true, positionals: ["hi"] } as CliFlags,
        prompt: "hi",
        cwd,
        home,
        resolveConfig: async () => ({
          cfg: printCfg(`http://127.0.0.1:${server.port}/v1`, { key: "synthetic-secret-123" }) as any,
          envFile: join(home, ".env"),
        }),
        stdout: (s) => { stdout += s; if (stdout.includes("safe prefix ")) prefixSeen(); },
        stderr: () => {},
      });
      await Promise.race([
        sawPrefix,
        Bun.sleep(3_000).then(() => { throw new Error("safe prefix was not delivered before EOF"); }),
      ]);
      expect(requestSeen).toBe(true);
      expect(stdout).toBe("safe prefix ");
      release();
      const code = await run;
      expect(code).toBe(0);
      expect(stdout).toBe("safe prefix [REDACTED] done\n");
    } finally {
      release();
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("L3 failure paths", () => {
  test("config warnings replay after collection and config failures stay value-free", async () => {
    const key = "synthetic-key-12345";
    const res = await runInProcess({
      key,
      json: true,
      warnings: [`warning echoed ${key}`],
      turns: [{ deltas: [{ content: "ok" }] }],
    });
    expect(res.code).toBe(0);
    expect(res.stderr).toContain("warning echoed [REDACTED]");
    expect(res.stderr).not.toContain(key);
    expect(res.stdout).not.toContain(key);
    expect(res.events.at(-1)).toEqual({ type: "result", ok: true, text: "ok", exitCode: 0 });

    const err = validateProfile({
      name: "bad",
      baseUrl: "ftp://user:url-secret-pass@example.invalid/v1?api_key=query-secret",
      apiKey: "sk-never-echo-1234",
      reasoningFormat: "openai",
    });
    expect(err).toContain("invalid baseUrl");
    expect(err).not.toContain("url-secret-pass");
    expect(err).not.toContain("query-secret");
    expect(err).not.toContain("sk-never-echo-1234");
  });

  test("raw multiline errors are redacted before whitespace collapse", async () => {
    const key = "sk  double  space-secret";
    const root = mkdtempSync(join(tmpdir(), "mte-print-multiline-"));
    const home = join(root, `home ${key}`);
    const cwd = join(root, "work");
    mkdirSync(join(home, ".mte", "AGENTS.md"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    let stdout = "";
    let stderr = "";
    try {
      const code = await runPrintMode({
        flags: { print: true, noSession: true, json: true, positionals: ["hi"] } as CliFlags,
        prompt: "hi",
        cwd,
        home,
        resolveConfig: async () => ({
          cfg: printCfg("http://127.0.0.1:1/v1", { key }) as any,
          envFile: join(home, ".env"),
        }),
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      expect(code).toBe(1);
      expect(stderr).not.toContain(key);
      expect(stdout).not.toContain(key);
      const events = parseNdjsonLines(stdout);
      expect(events.some((e) => e.type === "error" && String(e.message).includes("[REDACTED]"))).toBe(true);
      expect(events.filter((e) => typeof e.message === "string" && e.message.includes(key))).toEqual([]);
      expect(events.at(-1)).toMatchObject({ type: "result", ok: false, exitCode: 1 });
      expect(events.filter((e) => e.type === "result")).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("provider failure and denial keep channels, exit codes and context", async () => {
    const key = "synthetic-secret-123";
    const failed = await runInProcess({
      key,
      json: true,
      turns: [{ status: 500, errorBody: `router rejected ${key}` }],
    });
    expect(failed.code).toBe(1);
    expect(failed.stderr).not.toContain(key);
    expect(failed.stdout).not.toContain(key);
    expect(failed.events.at(-1)).toMatchObject({ type: "result", ok: false, exitCode: 1 });
    expect(failed.events.filter((e) => e.type === "result")).toHaveLength(1);

    const denied = await runInProcess({
      key,
      json: true,
      turns: [
        {
          deltas: [{
            tool_calls: [{
              index: 0, id: "tc_w", type: "function",
              function: { name: "write", arguments: JSON.stringify({ path: "out.txt", content: key }) },
            }],
          }],
        },
        { deltas: [{ content: `answer ${key}` }] },
      ],
    });
    expect(denied.code).toBe(0);
    expect(denied.stderr).not.toContain(key);
    expect(denied.stdout).not.toContain(key);
    const joined = denied.events.filter((e) => e.type === "text").map((e) => e.delta).join("");
    expect(joined).toBe("answer [REDACTED]");
    expect(denied.events.at(-1)).toEqual({ type: "result", ok: true, text: "answer [REDACTED]", exitCode: 0 });
    expect(denied.events.some((e) => e.type === "tool_end" && e.error === true)).toBe(true);
  });

  test.skipIf(process.platform === "win32")("mid-stream abort preserves the benign incomplete prefix and one final result", async () => {
    const key = "synthetic-secret-123";
    const enc = new TextEncoder();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "local" }] });
        const stream = new ReadableStream({
          async start(c) {
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "prefix synthetic-sec" } }] })}\n\n`));
            await Bun.sleep(20_000);
            c.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const root = mkdtempSync(join(tmpdir(), "mte-print-abort-"));
    const home = join(root, "home");
    const cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const envFile = join(home, ".env");
    writeFileSync(envFile, [
      `OPENAI_BASE_URL=http://127.0.0.1:${server.port}/v1`,
      `OPENAI_API_KEY=${key}`, "MODEL=local", `EXTRA_HEADERS={}`,
    ].join("\n"), { mode: 0o600 });
    try {
      const proc = Bun.spawn([process.execPath, "--no-env-file", entry, "--config", envFile, "-p", "--json", "--no-session", "hi"], {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1" },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const reader = proc.stdout.getReader();
      let stdout = "";
      const decoder = new TextDecoder();
      const deadline = Date.now() + 8_000;
      while (!stdout.includes('"delta":"prefix "') && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
      }
      expect(stdout).toContain('"delta":"prefix "');
      proc.kill("SIGTERM");
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
      }
      const code = await proc.exited;
      const stderr = await new Response(proc.stderr).text();
      expect(code).toBe(1);
      expect(stderr).not.toContain(key);
      expect(stdout).not.toContain(key);
      const events = parseNdjsonLines(stdout);
      const joined = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
      expect(joined).toBe("prefix synthetic-sec");
      expect(events.at(-1)).toEqual({ type: "result", ok: false, text: "prefix synthetic-sec", exitCode: 1 });
      expect(events.filter((e) => e.type === "result")).toHaveLength(1);
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("L4 realistic combinations", () => {
  test("URL password, query secret, Tavily key and isolated header token are masked", async () => {
    const key = "sk-primary-key-12345";
    const tavily = "tavily-key-12345";
    const header = "header/token+secret";
    const urlSecret = "url/query+secret";
    const res = await runInProcess({
      key,
      tavily,
      headers: { "X-Custom": `Bearer ${header}` },
      urlQuery: `?api_key=${encodeURIComponent(urlSecret)}`,
      json: true,
      turns: [{
        deltas: [{
          content: `k=${key} t=${tavily} h=${header} full=Bearer ${header} u=${urlSecret} enc=${encodeURIComponent(urlSecret)}`,
        }],
      }],
    });
    expect(res.code).toBe(0);
    const expected = `k=${marker} t=${marker} h=${marker} full=${marker} u=${marker} enc=${marker}`;
    const joined = res.events.filter((e) => e.type === "text").map((e) => e.delta).join("");
    expect(joined).toBe(expected);
    expect(res.events.at(-1)).toEqual({ type: "result", ok: true, text: expected, exitCode: 0 });
    for (const secret of [key, tavily, header, urlSecret, "url%2Fquery%2Bsecret"]) {
      expect(res.stdout).not.toContain(secret);
    }
  });

  test("URL password, nested tool data and hidden versus shown reasoning", async () => {
    const password = "url-password-12345";
    const key = "synthetic-secret-123";
    const { server, url } = sseScriptServer([{ deltas: [{ content: `url ${password} done` }] }]);
    try {
      const masked = await runInProcess({
        key,
        json: true,
        turns: [{
          deltas: [
            { reasoning_content: `think ${key}` },
            { content: `answer ${key}` },
          ],
        }],
        showReasoning: true,
      });
      expect(masked.events.filter((e) => e.type === "reasoning").map((e) => e.delta).join("")).toBe("think [REDACTED]");
      expect(masked.events.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("answer [REDACTED]");
      expect(masked.events.at(-1)?.text).toBe("answer [REDACTED]");

      const hidden = await runInProcess({
        key,
        json: true,
        showReasoning: false,
        turns: [{
          deltas: [
            { reasoning_content: `think ${key}` },
            { content: `answer ${key}` },
          ],
        }],
      });
      expect(hidden.events.some((e) => e.type === "reasoning")).toBe(false);
      expect(hidden.stdout).not.toContain(key);
      expect(hidden.events.at(-1)?.text).toBe("answer [REDACTED]");

      const tool = JSON.parse(formatNdjsonEvent({
        type: "tool_end",
        call: { id: "tc_1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: `file-${key}` }) } },
        result: `content ${key}`,
        error: false,
      }, [key]));
      expect(tool.call.type).toBe("function");
      expect(tool.call.function.arguments).toBe(JSON.stringify({ path: "file-[REDACTED]" }));
      expect(tool.result).toBe("content [REDACTED]");

      // URL password collection: configuration resolution keeps it in baseUrl secrets.
      const root = mkdtempSync(join(tmpdir(), "mte-print-url-"));
      const home = join(root, "home");
      const cwd = join(root, "work");
      mkdirSync(home, { recursive: true });
      mkdirSync(cwd, { recursive: true });
      const base = new URL(url);
      base.username = "user";
      base.password = password;
      let stdout = "";
      try {
        const code = await runPrintMode({
          flags: { print: true, noSession: true, json: true, positionals: ["hi"] } as CliFlags,
          prompt: "hi",
          cwd,
          home,
          resolveConfig: async () => ({
            cfg: printCfg(base.toString(), { key }) as any,
            envFile: join(home, ".env"),
          }),
          stdout: (s) => { stdout += s; },
          stderr: () => {},
        });
        expect(code).toBe(0);
        expect(stdout).not.toContain(password);
        const events = parseNdjsonLines(stdout);
        expect(events.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("url [REDACTED] done");
        expect(events.at(-1)?.text).toBe("url [REDACTED] done");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      server.stop(true);
    }
  });

  test("credential split across tool events and channel switches is masked per channel", async () => {
    const key = "synthetic-secret-123";
    const root = mkdtempSync(join(tmpdir(), "mte-print-interleave-"));
    const home = join(root, "home");
    const cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "note.txt"), "alpha\n");
    const { server } = sseScriptServer([
      {
        deltas: [
          { content: "A synthetic-sec" },
          { reasoning_content: "re synthetic-sec" },
          {
            tool_calls: [{
              index: 0, id: "tc_r", type: "function",
              function: { name: "read", arguments: JSON.stringify({ path: "note.txt" }) },
            }],
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
      {
        deltas: [
          { content: "ret-123 B" },
          { reasoning_content: "ret-123 end" },
        ],
      },
    ]);
    let stdout = "";
    let stderr = "";
    try {
      const code = await runPrintMode({
        flags: { print: true, noSession: true, json: true, positionals: ["hi"] } as CliFlags,
        prompt: "hi",
        cwd,
        home,
        resolveConfig: async () => ({
          cfg: printCfg(`http://127.0.0.1:${server.port}/v1`, { key, showReasoning: true }) as any,
          envFile: join(home, ".env"),
        }),
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect(stdout).not.toContain(key);
      expect(stdout).not.toContain("synthetic-sec");
      const events = parseNdjsonLines(stdout);
      const textChannel = events.filter((e) => e.type === "text").map((e) => e.delta).join("");
      const reasoningChannel = events.filter((e) => e.type === "reasoning").map((e) => e.delta).join("");
      expect(textChannel).toBe("A [REDACTED] B");
      expect(reasoningChannel).toBe("re [REDACTED] end");
      expect(events.at(-1)).toEqual({ type: "result", ok: true, text: "A [REDACTED] B", exitCode: 0 });
      expect(events.filter((e) => e.type === "result")).toHaveLength(1);
      expect(events.some((e) => e.type === "tool_start" && e.call?.type === "function")).toBe(true);
      expect(events.some((e) => e.type === "usage")).toBe(true);
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("malformed UTF-16 and marker collisions do not throw, leak or double-mark", async () => {
    const bad = "\ud800synthetic-key";
    const escaped = JSON.stringify(bad).slice(1, -1);
    expect(redactSecrets(`lit ${bad} json ${escaped}`, [bad])).toBe("lit [REDACTED] json [REDACTED]");

    expect(redactSecrets("x REDACTED y", ["REDACTED"])).toBe("x [REDACTED] y");
    const once = redactSecrets("x REDACTED", ["REDACTED"]);
    expect(redactSecrets(once, ["REDACTED"])).toBe("x [REDACTED]");
    expect(redactSecrets("provider [redacted] redacted", ["redacted"])).toBe("provider [redacted] [REDACTED]");
    expect(redactSecret("provider [redacted] redacted", "redacted")).toBe("provider [redacted] [redacted]");
    const event = JSON.parse(formatNdjsonEvent({ type: "error", message: "REDACTED" }, ["REDACTED"]));
    expect(event).toEqual({ type: "error", message: "[REDACTED]" });

    const res = await runInProcess({
      key: "REDACTED",
      json: true,
      turns: [{ deltas: [{ content: "a REDACTED b" }] }],
    });
    expect(res.code).toBe(0);
    expect(res.events.filter((e) => e.type === "text").map((e) => e.delta).join("")).toBe("a [REDACTED] b");
    expect(res.events.at(-1)).toEqual({ type: "result", ok: true, text: "a [REDACTED] b", exitCode: 0 });
  });

  test("overlapping prefixes pick the longest valid match and leave adjacent text intact", () => {
    expect(redactSecrets("abcdefghij!", ["abcdefgh", "abcdefghij"])).toBe("[REDACTED]!");
    expect(redactSecrets("xabcdefghij!", ["abcdefgh", "abcdefghij"])).toBe("x[REDACTED]!");
    expect(redactSecrets("abcdefghijkl", ["abcdefgh", "abcdefghij"])).toBe("[REDACTED]kl");
  });
});
