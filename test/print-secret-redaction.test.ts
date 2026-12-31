import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, loadProfileConfig } from "../src/config.ts";
import { type CliFlags, createAnsiDecoder, formatNdjsonEvent, redactSecrets, runPrintMode } from "../src/print.ts";
import { redactSecret } from "../src/provider.ts";
import { loadProviders, validateProfile } from "../src/providers.ts";

const marker = "[REDACTED]";
const entry = join(import.meta.dir, "..", "src", "index.ts");

async function runPrint(opts: {
  key: string;
  chunks?: string[];
  reasoning?: string[];
  headers?: Record<string, string>;
  urlQuery?: string;
  json?: boolean;
}) {
  const cwd = mkdtempSync(join(tmpdir(), "xlr-print-redaction-"));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [{ id: "local" }] });
      const pieces = [
        ...(opts.reasoning ?? []).map((reasoning_content) => ({ reasoning_content })),
        ...(opts.chunks ?? []).map((content) => ({ content })),
      ];
      const sse =
        pieces.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  try {
    const config = join(cwd, "settings.env");
    writeFileSync(
      config,
      [
        `OPENAI_BASE_URL=http://127.0.0.1:${server.port}/v1${opts.urlQuery ?? ""}`,
        `OPENAI_API_KEY=${opts.key}`,
        "MODEL=local",
        "SHOW_REASONING=on",
        `EXTRA_HEADERS=${JSON.stringify(opts.headers ?? {})}`,
      ].join("\n"),
      { mode: 0o600 },
    );
    const proc = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        entry,
        "--config",
        config,
        "-p",
        "--no-session",
        ...(opts.json ? ["--json"] : []),
        "prompt",
      ],
      {
        cwd,
        env: { ...process.env, HOME: cwd, USERPROFILE: cwd, NO_COLOR: "1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
    return stdout;
  } finally {
    server.stop(true);
    rmSync(cwd, { recursive: true, force: true });
  }
}

function events(stdout: string) {
  return stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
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
    expect(
      result
        .filter(({ type }) => type === "text")
        .map(({ delta }) => delta)
        .join(""),
    ).toBe(expected);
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
    const out = events(
      await runPrint({
        key: "stub",
        json: true,
        headers: { "X-Custom": `Bearer ${header}` },
        urlQuery: `?api_key=${urlEncoded}`,
        chunks: ["text: ", urlEncoded.slice(0, 9), urlEncoded.slice(9), " end"],
        reasoning: ["reason: ", jsonEscaped.slice(0, 8), jsonEscaped.slice(8), " end"],
      }),
    );
    expect(
      out
        .filter(({ type }) => type === "text")
        .map(({ delta }) => delta)
        .join(""),
    ).toBe(`text: ${marker} end`);
    expect(
      out
        .filter(({ type }) => type === "reasoning")
        .map(({ delta }) => delta)
        .join(""),
    ).toBe(`reason: ${marker} end`);
    expect(out.at(-1)?.text).toBe(`text: ${marker} end`);
  });
});

type ScriptTurn = {
  deltas?: Array<Record<string, unknown>>;
  status?: number;
  errorBody?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens?: number };
};

function printCfg(
  baseUrl: string,
  opts: {
    key?: string;
    tavily?: string;
    headers?: Record<string, string>;
    showReasoning?: boolean;
  } = {},
) {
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

function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), Math.max(1, ms));
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

type ByteReader = { read(): Promise<{ value?: Uint8Array; done: boolean }>; cancel(): Promise<void> };

async function readWithDeadline(reader: ByteReader, ms: number, message: string) {
  return withDeadline(reader.read(), ms, message);
}

async function reapChild(child: ReturnType<typeof Bun.spawn> | undefined, exited: () => boolean, ms = 2_000) {
  if (!child) return;
  if (!exited()) {
    try {
      child.kill("SIGKILL");
    } catch {}
  }
  await withDeadline(
    child.exited.catch(() => -1),
    ms,
    "child did not exit",
  ).catch(() => {});
}

async function withGatedPrint(
  opts: {
    key: string;
    tavily?: string;
    before: Array<Record<string, unknown>>;
    after?: Array<Record<string, unknown>>;
    json?: boolean;
    showReasoning?: boolean;
  },
  fn: (ctx: {
    stdout: () => string;
    stderr: () => string;
    waitFor: (pred: (stdout: string, stderr: string) => boolean, ms: number, message: string) => Promise<void>;
    release: () => void;
    finish: () => Promise<{ code: 0 | 1; stdout: string; stderr: string }>;
  }) => Promise<void>,
) {
  const root = mkdtempSync(join(tmpdir(), "xlr-print-gated-"));
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  const enc = new TextEncoder();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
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
          const send = (delta: Record<string, unknown>) =>
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`));
          for (const delta of opts.before) send(delta);
          await gate;
          for (const delta of opts.after ?? []) send(delta);
          c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`));
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  let stdout = "";
  let stderr = "";
  let wake: Array<() => void> = [];
  const notify = () => {
    const w = wake;
    wake = [];
    for (const fn of w) fn();
  };
  let run: Promise<0 | 1> | undefined;
  const finish = async () => {
    release();
    if (!run) throw new Error("run was not started");
    const code = await withDeadline(run, 3_000, "gated print run did not finish");
    return { code, stdout, stderr };
  };
  try {
    run = runPrintMode({
      flags: { print: true, noSession: true, ...(opts.json ? { json: true } : {}), positionals: ["hi"] } as CliFlags,
      prompt: "hi",
      cwd,
      home,
      resolveConfig: async () => ({
        cfg: printCfg(`http://127.0.0.1:${server.port}/v1`, opts) as any,
        envFile: join(home, ".env"),
      }),
      stdout: (s) => {
        stdout += s;
        notify();
      },
      stderr: (s) => {
        stderr += s;
        notify();
      },
    });
    const waitFor = async (pred: (out: string, err: string) => boolean, ms: number, message: string) => {
      const deadline = Date.now() + ms;
      while (!pred(stdout, stderr)) {
        const left = deadline - Date.now();
        if (left <= 0) throw new Error(message);
        await new Promise<void>((resolve) => {
          let done = false;
          let timer: ReturnType<typeof setTimeout> | undefined;
          const wakeUp = () => {
            if (done) return;
            done = true;
            if (timer !== undefined) clearTimeout(timer);
            resolve();
          };
          timer = setTimeout(wakeUp, left);
          wake.push(wakeUp);
        });
      }
    };
    await fn({
      stdout: () => stdout,
      stderr: () => stderr,
      waitFor,
      release,
      finish,
    });
    expect(requestSeen).toBe(true);
  } finally {
    release();
    if (run)
      await withDeadline(
        run.catch(() => 0),
        3_000,
        "gated print run did not stop",
      ).catch(() => {});
    server.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

async function runConfigCli(cfgName: string, cfgText: string, args: string[]) {
  const root = mkdtempSync(join(tmpdir(), "xlr-print-config-"));
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, cfgName), cfgText, { mode: 0o600 });
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let exited = false;
  try {
    child = Bun.spawn([process.execPath, "--no-env-file", entry, ...args], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.exited.then(
      () => {
        exited = true;
      },
      () => {
        exited = true;
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      withDeadline(
        new Response(child.stdout as ReadableStream<Uint8Array>).text(),
        4_000,
        "config CLI stdout timed out",
      ),
      withDeadline(
        new Response(child.stderr as ReadableStream<Uint8Array>).text(),
        4_000,
        "config CLI stderr timed out",
      ),
      withDeadline(child.exited, 4_000, "config CLI exit timed out"),
    ]);
    return { code, stdout, stderr };
  } finally {
    await reapChild(child, () => exited, 2_000);
    rmSync(root, { recursive: true, force: true });
  }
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
        return new Response(turn.errorBody ?? "boom", {
          status: turn.status,
          headers: { "content-type": "application/json" },
        });
      }
      const enc = new TextEncoder();
      const deltas = turn.deltas ?? [];
      const hasTools = deltas.some((d) => Array.isArray(d.tool_calls));
      const stream = new ReadableStream({
        start(c) {
          for (const delta of deltas) c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`));
          c.enqueue(
            enc.encode(
              `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: hasTools ? "tool_calls" : "stop" }] })}\n\n`,
            ),
          );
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
  return stdout
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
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
  const root = mkdtempSync(join(tmpdir(), "xlr-print-redact-"));
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  opts.prepare?.({ root, home, cwd });
  const { server, url } = sseScriptServer(opts.turns);
  let stdout = "";
  let stderr = "";
  const flags = {
    print: true,
    noSession: true,
    ...(opts.json && { json: true }),
    ...(opts.yes && { yes: true }),
    positionals: ["hi"],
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
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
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
    const key = 'synthetic/key"demo';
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
    const tool = JSON.parse(
      formatNdjsonEvent(
        {
          type: "tool_start",
          call: {
            id: "result",
            type: "function",
            function: { name: "text", arguments: JSON.stringify({ text: "result", other: "function" }) },
          },
        },
        secrets,
      ),
    );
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
  test("marker-prefixed credentials always win over marker idempotence", () => {
    const upper = "[REDACTED]-synthetic";
    const lower = "[redacted]-tok-999";
    expect(redactSecrets(upper, [upper])).toBe(marker);
    expect(redactSecrets(lower, [lower])).toBe(marker);
    expect(redactSecret(upper, upper)).toBe("[redacted]");
    expect(redactSecret(lower, lower)).toBe("[redacted]");
    expect(redactSecrets("[redacted]", ["[redacted]"])).toBe(marker);
    expect(redactSecret("[REDACTED]", "[REDACTED]")).toBe("[redacted]");
    expect(redactSecret("[redacted]", "[redacted]")).toBe("[redacted]");
    // A credential starting inside a marker and extending past it is never skipped.
    expect(redactSecrets("[REDACTED]-synthetic", ["REDACTED]-synthetic"])).toBe(`[${marker}`);
    expect(redactSecret("[REDACTED]-synthetic", "REDACTED]-synthetic")).toBe("[[redacted]");
    // Credentials wholly inside a real marker keep it unchanged on a second pass.
    expect(redactSecrets("[REDACTED]", ["REDACTED"])).toBe("[REDACTED]");
    expect(redactSecrets("provider [redacted] redacted", ["redacted"])).toBe("provider [redacted] [REDACTED]");
    expect(redactSecret("provider [redacted] redacted", "redacted")).toBe("provider [redacted] [redacted]");
    const once = redactSecrets("x REDACTED", ["REDACTED"]);
    expect(redactSecrets(once, ["REDACTED"])).toBe("x [REDACTED]");
  });

  test("incomplete longer credentials never preempt a marker at EOF", () => {
    expect(redactSecret("[REDACTED]", ["REDACTED]-synthetic", "REDACTED"], marker)).toBe(marker);
    expect(redactSecret("[REDACTED] hello", ["REDACTED]-synthetic", "REDACTED"], marker)).toBe(`${marker} hello`);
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
        code: 0,
        stdout: `${expected}\n`,
        stderr: "",
      });

      const json = await runInProcess({ key, turns: [{ deltas }], json: true });
      expect({ code: json.code, stderr: json.stderr }).toEqual({ code: 0, stderr: "" });
      const events = parseNdjsonLines(json.stdout);
      expect(
        events
          .filter((e) => e.type === "text")
          .map((e) => e.delta)
          .join(""),
      ).toBe(expected);
      expect(events.at(-1)).toEqual({ type: "result", ok: true, text: expected, exitCode: 0 });
      expect(events.filter((e) => e.type === "result")).toHaveLength(1);
    }
  });

  test("plain mode strips ANSI sequences split across deltas while masking secrets", async () => {
    const key = "pin";
    const raw = "\x1b[31mred pin\x1b[0m";
    const expected = "red [REDACTED]";
    const whole = await runInProcess({ key, turns: [{ deltas: [{ content: raw }] }] });
    expect({ code: whole.code, stdout: whole.stdout, stderr: whole.stderr }).toEqual({
      code: 0,
      stdout: `${expected}\n`,
      stderr: "",
    });
    const chars = await runInProcess({ key, turns: [{ deltas: [...raw].map((content) => ({ content })) }] });
    expect({ code: chars.code, stdout: chars.stdout, stderr: chars.stderr }).toEqual({
      code: 0,
      stdout: `${expected}\n`,
      stderr: "",
    });
    for (let i = 1; i < raw.length; i++) {
      const split = await runInProcess({
        key,
        turns: [{ deltas: [{ content: raw.slice(0, i) }, { content: raw.slice(i) }] }],
      });
      expect(split.stdout).toBe(`${expected}\n`);
    }
  });

  test("safe prefixes stream before EOF on a controlled stream", async () => {
    const root = mkdtempSync(join(tmpdir(), "xlr-print-prefix-"));
    const home = join(root, "home");
    const cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const enc = new TextEncoder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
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
            for (const delta of [
              { content: "safe prefix " },
              { content: "synthetic-" },
              { content: "secret-123 done" },
            ]) {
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
    const sawPrefix = new Promise<void>((resolve) => {
      prefixSeen = resolve;
    });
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
        stdout: (s) => {
          stdout += s;
          if (stdout.includes("safe prefix ")) prefixSeen();
        },
        stderr: () => {},
      });
      await Promise.race([
        sawPrefix,
        Bun.sleep(3_000).then(() => {
          throw new Error("safe prefix was not delivered before EOF");
        }),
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
  test("marker-prefixed credentials stream split-invariantly in plain and NDJSON", async () => {
    const cases = [
      { key: "[REDACTED]-synthetic", raw: "a [REDACTED]-synthetic b", expected: `a ${marker} b` },
      { key: "[redacted]-tok-999", raw: "a [redacted]-tok-999 b", expected: `a ${marker} b` },
      { key: "redacted", raw: "provider [redacted] redacted", expected: "provider [redacted] [REDACTED]" },
    ];
    for (const { key, raw, expected } of cases) {
      const splits: Array<Array<{ content: string }>> = [[{ content: raw }]];
      for (let i = 1; i < raw.length; i++) splits.push([{ content: raw.slice(0, i) }, { content: raw.slice(i) }]);
      splits.push([...raw].map((content) => ({ content })));
      for (const deltas of splits) {
        const plain = await runInProcess({ key, turns: [{ deltas }], json: false });
        expect({ code: plain.code, stdout: plain.stdout, stderr: plain.stderr }).toEqual({
          code: 0,
          stdout: `${expected}\n`,
          stderr: "",
        });
        const json = await runInProcess({ key, turns: [{ deltas }], json: true });
        expect({ code: json.code, stderr: json.stderr }).toEqual({ code: 0, stderr: "" });
        expect(
          json.events
            .filter((e) => e.type === "text")
            .map((e) => e.delta)
            .join(""),
        ).toBe(expected);
        expect(json.events.at(-1)).toEqual({ type: "result", ok: true, text: expected, exitCode: 0 });
        expect(json.events.filter((e) => e.type === "result")).toHaveLength(1);
      }
    }
  });

  test("plain mode redacts the post-ANSI visible stream for split long and SGR-wrapped short secrets", async () => {
    const cases = [
      { key: "abcdefgh", raw: "abcd\x1b[31mefgh", expected: marker },
      { key: "pin", raw: "\x1b[31mpin\x1b[0m", expected: marker },
    ];
    for (const { key, raw, expected } of cases) {
      const splits: string[][] = [[raw]];
      for (let i = 1; i < raw.length; i++) splits.push([raw.slice(0, i), raw.slice(i)]);
      splits.push([...raw]);
      for (const parts of splits) {
        const res = await runInProcess({
          key,
          turns: [{ deltas: parts.map((content) => ({ content })) }],
          json: false,
        });
        expect({ code: res.code, stdout: res.stdout, stderr: res.stderr }).toEqual({
          code: 0,
          stdout: `${expected}\n`,
          stderr: "",
        });
      }
    }
    // --json never applies ANSI stripping; a key hidden across escapes stays raw text there.
    const json = await runInProcess({
      key: "abcdefgh",
      json: true,
      turns: [{ deltas: [{ content: "abcd\x1b[31mefgh" }] }],
    });
    expect(json.code).toBe(0);
    expect(
      json.events
        .filter((e) => e.type === "text")
        .map((e) => e.delta)
        .join(""),
    ).toBe("abcd\\x1b[31mefgh");
    expect(json.events.at(-1)).toEqual({ type: "result", ok: true, text: "abcd\\x1b[31mefgh", exitCode: 0 });
  });

  test("safe incomplete marker prefixes stream immediately for text and visible reasoning", async () => {
    await withGatedPrint(
      {
        key: "x",
        before: [{ content: "safe [REDACTE" }],
        after: [{ content: "D] done" }],
      },
      async (ctx) => {
        await ctx.waitFor(
          (out) => out.includes("safe [REDACTE"),
          2_500,
          "safe text prefix was not delivered before EOF",
        );
        expect(ctx.stdout()).toBe("safe [REDACTE");
        const done = await ctx.finish();
        expect({ code: done.code, stdout: done.stdout, stderr: done.stderr }).toEqual({
          code: 0,
          stdout: "safe [REDACTED] done\n",
          stderr: "",
        });
      },
    );

    await withGatedPrint(
      {
        key: "x",
        json: true,
        showReasoning: true,
        before: [{ reasoning_content: "safe [REDACTE" }],
        after: [{ reasoning_content: "D] done" }, { content: "ok" }],
      },
      async (ctx) => {
        await ctx.waitFor(
          (out) => out.includes('"delta":"safe [REDACTE"'),
          2_500,
          "safe reasoning prefix was not delivered before EOF",
        );
        const before = parseNdjsonLines(ctx.stdout());
        expect(
          before
            .filter((e) => e.type === "reasoning")
            .map((e) => e.delta)
            .join(""),
        ).toBe("safe [REDACTE");
        const done = await ctx.finish();
        expect({ code: done.code, stderr: done.stderr }).toEqual({ code: 0, stderr: "" });
        const events = parseNdjsonLines(done.stdout);
        expect(
          events
            .filter((e) => e.type === "reasoning")
            .map((e) => e.delta)
            .join(""),
        ).toBe("safe [REDACTED] done");
        expect(
          events
            .filter((e) => e.type === "text")
            .map((e) => e.delta)
            .join(""),
        ).toBe("ok");
        expect(events.at(-1)).toEqual({ type: "result", ok: true, text: "ok", exitCode: 0 });
      },
    );
  });

  test("ANSI decoder recovers from malformed CSI and keeps unclosed string state bounded", async () => {
    const out: string[] = [];
    const dec = createAnsiDecoder((s) => out.push(s));
    dec.feed("\x1b[31\nhello");
    expect(out.join("")).toBe("\nhello");
    dec.end();

    const calls: string[] = [];
    const osc = createAnsiDecoder((s) => calls.push(s));
    osc.feed("before\x1b]");
    for (let i = 0; i < 5000; i++) osc.feed(String.fromCharCode(65 + (i % 26)));
    expect(calls).toEqual(["before"]);
    osc.feed("\x07after");
    expect(calls.join("")).toBe("beforeafter");
    osc.end();

    for (const intro of ["]", "P", "X", "^", "_"]) {
      const seen: string[] = [];
      const d = createAnsiDecoder((s) => seen.push(s));
      d.feed(`pre\x1b${intro}payload\x1b\\post`);
      expect(seen.join("")).toBe("prepost");
      d.end();
    }
    const tail: string[] = [];
    const open = createAnsiDecoder((s) => tail.push(s));
    open.feed("pre\x1b]unclosed");
    open.end();
    expect(tail.join("")).toBe("pre");

    await withGatedPrint(
      {
        key: "x",
        before: [{ content: "\x1b[31\nhello" }],
        after: [{ content: " tail" }],
      },
      async (ctx) => {
        await ctx.waitFor((o) => o.includes("hello"), 2_500, "malformed CSI stalled output until EOF");
        expect(ctx.stdout()).toBe("\nhello");
        const done = await ctx.finish();
        expect(done.stdout).toBe("\nhello tail\n");
      },
    );
    await withGatedPrint(
      {
        key: "x",
        before: [{ content: "before\x1b]" }],
        after: [{ content: "ignored\x07after" }],
      },
      async (ctx) => {
        await ctx.waitFor((o) => o.includes("before"), 2_500, "prefix before unclosed OSC was not delivered");
        expect(ctx.stdout()).toBe("before");
        const done = await ctx.finish();
        expect(done.stdout).toBe("beforeafter\n");
      },
    );
  });

  test("marker overlap stays split-invariant and EOF ignores incomplete longer credentials", async () => {
    const key = "REDACTED]-synthetic";
    const tavily = "REDACTED";
    const raw = "[REDACTED] hello";
    const expected = `${marker} hello`;
    const splits: string[][] = [[raw]];
    for (let i = 1; i < raw.length; i++) splits.push([raw.slice(0, i), raw.slice(i)]);
    splits.push([...raw]);
    for (const parts of splits) {
      const deltas = parts.map((content) => ({ content }));
      const plain = await runInProcess({ key, tavily, turns: [{ deltas }], json: false });
      expect({ code: plain.code, stdout: plain.stdout, stderr: plain.stderr }).toEqual({
        code: 0,
        stdout: `${expected}\n`,
        stderr: "",
      });
      const json = await runInProcess({ key, tavily, turns: [{ deltas }], json: true });
      expect({ code: json.code, stderr: json.stderr }).toEqual({ code: 0, stderr: "" });
      expect(
        json.events
          .filter((e) => e.type === "text")
          .map((e) => e.delta)
          .join(""),
      ).toBe(expected);
      expect(json.events.at(-1)).toEqual({ type: "result", ok: true, text: expected, exitCode: 0 });
    }
  });

  test("plain and NDJSON agree on raw token boundaries adjacent to replacements", async () => {
    const key = "secret123";
    const tavily = "abc";
    const cases = [
      { raw: "abcsecret123", expected: `abc${marker}` },
      { raw: "secret123abc", expected: `${marker}abc` },
      { raw: "abc secret123 abc", expected: `${marker} ${marker} ${marker}` },
    ];
    for (const { raw, expected } of cases) {
      const splits: string[][] = [[raw]];
      for (let i = 1; i < raw.length; i++) splits.push([raw.slice(0, i), raw.slice(i)]);
      splits.push([...raw]);
      for (const parts of splits) {
        const deltas = parts.map((content) => ({ content }));
        const plain = await runInProcess({ key, tavily, turns: [{ deltas }], json: false });
        expect({ code: plain.code, stdout: plain.stdout, stderr: plain.stderr }).toEqual({
          code: 0,
          stdout: `${expected}\n`,
          stderr: "",
        });
        const json = await runInProcess({ key, tavily, turns: [{ deltas }], json: true });
        expect({ code: json.code, stderr: json.stderr }).toEqual({ code: 0, stderr: "" });
        expect(
          json.events
            .filter((e) => e.type === "text")
            .map((e) => e.delta)
            .join(""),
        ).toBe(expected);
        expect(json.events.at(-1)).toEqual({ type: "result", ok: true, text: expected, exitCode: 0 });
      }
    }
  });

  test("plain mode keeps ANSI framing intact when secrets overlap control sequences", async () => {
    const cases = [
      { tavily: "12345678m", raw: "\x1b[12345678mhello", expected: "hello" },
      { tavily: "secret12\x07", raw: "\x1b]0;secret12\x07hello world", expected: "hello world" },
      { tavily: "secret123", raw: "\x1b]0;secret123\x07hello", expected: "hello" },
      { tavily: "abcdefgh", raw: "before\x1b]0;abcdefgh\x07after", expected: "beforeafter" },
      { tavily: "abcdefgh", raw: "\x1b]8;;https://abcdefgh.example\x07label\x1b]8;;\x07", expected: "label" },
    ];
    for (const { tavily, raw, expected } of cases) {
      const splits: string[][] = [[raw]];
      for (let i = 1; i < raw.length; i++) splits.push([raw.slice(0, i), raw.slice(i)]);
      splits.push([...raw]);
      for (const parts of splits) {
        const res = await runInProcess({
          key: "stub",
          tavily,
          turns: [{ deltas: parts.map((content) => ({ content })) }],
          json: false,
        });
        expect({ code: res.code, stdout: res.stdout, stderr: res.stderr }).toEqual({
          code: 0,
          stdout: `${expected}\n`,
          stderr: "",
        });
      }
    }
  });

  test("raw control-character credentials stay masked across plain and NDJSON splits", async () => {
    const secret = "ctrl\x1b[31m-tail";
    const raw = `a ${secret} b`;
    const expected = `a ${marker} b`;
    const splits: string[][] = [[raw]];
    for (let i = 1; i < raw.length; i++) splits.push([raw.slice(0, i), raw.slice(i)]);
    splits.push([...raw]);
    for (const parts of splits) {
      const deltas = parts.map((content) => ({ content }));
      const plain = await runInProcess({ key: "stub", tavily: secret, turns: [{ deltas }], json: false });
      expect({ code: plain.code, stdout: plain.stdout, stderr: plain.stderr }).toEqual({
        code: 0,
        stdout: `${expected}\n`,
        stderr: "",
      });
      const json = await runInProcess({ key: "stub", tavily: secret, turns: [{ deltas }], json: true });
      expect({ code: json.code, stderr: json.stderr }).toEqual({ code: 0, stderr: "" });
      expect(
        json.events
          .filter((e) => e.type === "text")
          .map((e) => e.delta)
          .join(""),
      ).toBe(expected);
      expect(json.events.at(-1)).toEqual({ type: "result", ok: true, text: expected, exitCode: 0 });
    }
  });

  test("ANSI decoder handles 8-bit C1 introducers and terminators across split input", () => {
    const fixtures: Array<[string, string]> = [
      ["\x9b31mhello\x9b0m", "hello"],
      ["a\x9dtitle\x9cb", "ab"],
      ["a\x90dcs\x9cb", "ab"],
      ["a\x98sos\x9cb", "ab"],
      ["a\x9epm\x9cb", "ab"],
      ["a\x9fapc\x9cb", "ab"],
      ["a\x9dtitle\x07b", "ab"],
      ["a\x1b]0;t\x9cb", "ab"],
      ["a\x1b[31\x9b32mok", "aok"],
      ["a\x9b31\x9dtitle\x9cok", "aok"],
    ];
    for (const [input, expected] of fixtures) {
      const whole: string[] = [];
      const wholeDec = createAnsiDecoder((s) => whole.push(s));
      wholeDec.feed(input);
      wholeDec.end();
      expect(whole.join("")).toBe(expected);
      const chars: string[] = [];
      const charDec = createAnsiDecoder((s) => chars.push(s));
      for (const ch of input) charDec.feed(ch);
      charDec.end();
      expect(chars.join("")).toBe(expected);
      for (let i = 1; i < input.length; i++) {
        const split: string[] = [];
        const d = createAnsiDecoder((s) => split.push(s));
        d.feed(input.slice(0, i));
        d.feed(input.slice(i));
        d.end();
        expect(split.join("")).toBe(expected);
      }
    }
  });

  test("plain mode strips 8-bit C1 sequences split across deltas and masks secrets they split", async () => {
    const cases = [
      { key: "abcdefgh", raw: "abcd\x9b31mefgh", expected: marker },
      { key: "abcdefgh", raw: "a\x9d0;abcdefgh\x9cb", expected: "ab" },
    ];
    for (const { key, raw, expected } of cases) {
      const splits: string[][] = [[raw]];
      for (let i = 1; i < raw.length; i++) splits.push([raw.slice(0, i), raw.slice(i)]);
      splits.push([...raw]);
      for (const parts of splits) {
        const res = await runInProcess({
          key,
          turns: [{ deltas: parts.map((content) => ({ content })) }],
          json: false,
        });
        expect({ code: res.code, stdout: res.stdout, stderr: res.stderr }).toEqual({
          code: 0,
          stdout: `${expected}\n`,
          stderr: "",
        });
      }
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
    const root = mkdtempSync(join(tmpdir(), "xlr-print-multiline-"));
    const home = join(root, `home ${key}`);
    const cwd = join(root, "work");
    mkdirSync(join(home, ".xlr", "AGENTS.md"), { recursive: true });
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
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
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
          deltas: [
            {
              tool_calls: [
                {
                  index: 0,
                  id: "tc_w",
                  type: "function",
                  function: { name: "write", arguments: JSON.stringify({ path: "out.txt", content: key }) },
                },
              ],
            },
          ],
        },
        { deltas: [{ content: `answer ${key}` }] },
      ],
    });
    expect(denied.code).toBe(0);
    expect(denied.stderr).not.toContain(key);
    expect(denied.stdout).not.toContain(key);
    const joined = denied.events
      .filter((e) => e.type === "text")
      .map((e) => e.delta)
      .join("");
    expect(joined).toBe("answer [REDACTED]");
    expect(denied.events.at(-1)).toEqual({ type: "result", ok: true, text: "answer [REDACTED]", exitCode: 0 });
    expect(denied.events.some((e) => e.type === "tool_end" && e.error === true)).toBe(true);
  });

  test("mid-stream abort preserves the benign incomplete prefix and one final result", async () => {
    const key = "synthetic-secret-123";
    const enc = new TextEncoder();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "local" }] });
        const stream = new ReadableStream({
          async start(c) {
            c.enqueue(
              enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "prefix synthetic-sec" } }] })}\n\n`),
            );
            await gate;
            c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`));
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const root = mkdtempSync(join(tmpdir(), "xlr-print-abort-"));
    const home = join(root, "home");
    const cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const envFile = join(home, ".env");
    writeFileSync(
      envFile,
      [
        `OPENAI_BASE_URL=http://127.0.0.1:${server.port}/v1`,
        `OPENAI_API_KEY=${key}`,
        "MODEL=local",
        `EXTRA_HEADERS={}`,
      ].join("\n"),
      { mode: 0o600 },
    );
    let child: ReturnType<typeof Bun.spawn> | undefined;
    let reader: ByteReader | undefined;
    let stderrDrain: Promise<string> | undefined;
    let childExited = false;
    let stdout = "";
    try {
      const preloadPath = process.platform === "win32" ? join(root, "abort-preload.ts") : undefined;
      const flagFile = join(root, "abort.flag");
      if (preloadPath) {
        writeFileSync(
          preloadPath,
          `
import { existsSync, watch } from "node:fs";
const file = ${JSON.stringify(flagFile)};
let fired = false;
const check = () => {
  if (fired || !existsSync(file)) return;
  fired = true;
  process.emit("SIGTERM" as any);
};
watch(${JSON.stringify(root)}, check);
const timer = setInterval(check, 20);
if (typeof (timer as any).unref === "function") (timer as any).unref();
check();
`,
          { mode: 0o600 },
        );
      }
      const args = [
        process.execPath,
        "--no-env-file",
        ...(preloadPath ? ["--preload", preloadPath] : []),
        entry,
        "--config",
        envFile,
        "-p",
        "--json",
        "--no-session",
        "hi",
      ];
      child = Bun.spawn(args, {
        cwd,
        env: { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      const spawned = child;
      spawned.exited.then(
        () => {
          childExited = true;
        },
        () => {
          childExited = true;
        },
      );
      stderrDrain = new Response(spawned.stderr as ReadableStream<Uint8Array>).text();
      const stdoutReader = (spawned.stdout as ReadableStream<Uint8Array>).getReader();
      reader = stdoutReader;
      const decoder = new TextDecoder();
      const overallDeadline = Date.now() + 4_000;
      const remainingMs = () => Math.max(1, overallDeadline - Date.now());
      while (!stdout.includes('"delta":"prefix "') && Date.now() < overallDeadline) {
        const remaining = overallDeadline - Date.now();
        if (remaining <= 0) break;
        const { value, done } = await readWithDeadline(stdoutReader, remaining, "timed out waiting for child stdout");
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
      }
      expect(stdout).toContain('"delta":"prefix "');
      if (preloadPath) writeFileSync(flagFile, "abort\n");
      else spawned.kill("SIGTERM");
      for (;;) {
        const remaining = overallDeadline - Date.now();
        if (remaining <= 0) throw new Error("timed out draining child stdout after abort");
        const { value, done } = await readWithDeadline(
          stdoutReader,
          remaining,
          "timed out draining child stdout after abort",
        );
        if (done) break;
        stdout += decoder.decode(value, { stream: true });
      }
      stdout += decoder.decode();
      const code = await withDeadline(spawned.exited, remainingMs(), "timed out waiting for child exit");
      const stderr = await withDeadline(stderrDrain, remainingMs(), "timed out draining child stderr");
      expect(code).toBe(1);
      expect(stderr).not.toContain(key);
      expect(stdout).not.toContain(key);
      const events = parseNdjsonLines(stdout);
      const joined = events
        .filter((e) => e.type === "text")
        .map((e) => e.delta)
        .join("");
      expect(joined).toBe("prefix synthetic-sec");
      expect(events.at(-1)).toEqual({ type: "result", ok: false, text: "prefix synthetic-sec", exitCode: 1 });
      expect(events.filter((e) => e.type === "result")).toHaveLength(1);
    } finally {
      release();
      if (reader) await reader.cancel().catch(() => {});
      await reapChild(child, () => childExited, 2_000);
      if (stderrDrain)
        await withDeadline(
          stderrDrain.catch(() => ""),
          2_000,
          "stderr drain timed out",
        ).catch(() => {});
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("bounded read deadline and child reaping clean up a silent child on failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "xlr-print-silent-"));
    let child: ReturnType<typeof Bun.spawn> | undefined;
    let reader: ByteReader | undefined;
    let childExited = false;
    try {
      writeFileSync(join(root, "fixture"), "x");
      child = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
        cwd: root,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      child.exited.then(
        () => {
          childExited = true;
        },
        () => {
          childExited = true;
        },
      );
      const silentReader = (child.stdout as ReadableStream<Uint8Array>).getReader();
      reader = silentReader;
      await expect(readWithDeadline(silentReader, 120, "silent child read deadline")).rejects.toThrow(
        "silent child read deadline",
      );
      expect(existsSync(root)).toBe(true);
    } finally {
      if (reader) await reader.cancel().catch(() => {});
      await reapChild(child, () => childExited, 2_000);
      rmSync(root, { recursive: true, force: true });
    }
    expect(childExited).toBe(true);
    expect(existsSync(root)).toBe(false);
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
      turns: [
        {
          deltas: [
            {
              content: `k=${key} t=${tavily} h=${header} full=Bearer ${header} u=${urlSecret} enc=${encodeURIComponent(urlSecret)}`,
            },
          ],
        },
      ],
    });
    expect(res.code).toBe(0);
    const expected = `k=${marker} t=${marker} h=${marker} full=${marker} u=${marker} enc=${marker}`;
    const joined = res.events
      .filter((e) => e.type === "text")
      .map((e) => e.delta)
      .join("");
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
        turns: [
          {
            deltas: [{ reasoning_content: `think ${key}` }, { content: `answer ${key}` }],
          },
        ],
        showReasoning: true,
      });
      expect(
        masked.events
          .filter((e) => e.type === "reasoning")
          .map((e) => e.delta)
          .join(""),
      ).toBe("think [REDACTED]");
      expect(
        masked.events
          .filter((e) => e.type === "text")
          .map((e) => e.delta)
          .join(""),
      ).toBe("answer [REDACTED]");
      expect(masked.events.at(-1)?.text).toBe("answer [REDACTED]");

      const hidden = await runInProcess({
        key,
        json: true,
        showReasoning: false,
        turns: [
          {
            deltas: [{ reasoning_content: `think ${key}` }, { content: `answer ${key}` }],
          },
        ],
      });
      expect(hidden.events.some((e) => e.type === "reasoning")).toBe(false);
      expect(hidden.stdout).not.toContain(key);
      expect(hidden.events.at(-1)?.text).toBe("answer [REDACTED]");

      const tool = JSON.parse(
        formatNdjsonEvent(
          {
            type: "tool_end",
            call: {
              id: "tc_1",
              type: "function",
              function: { name: "read", arguments: JSON.stringify({ path: `file-${key}` }) },
            },
            result: `content ${key}`,
            error: false,
          },
          [key],
        ),
      );
      expect(tool.call.type).toBe("function");
      expect(tool.call.function.arguments).toBe(JSON.stringify({ path: "file-[REDACTED]" }));
      expect(tool.result).toBe("content [REDACTED]");

      // URL password collection: configuration resolution keeps it in baseUrl secrets.
      const root = mkdtempSync(join(tmpdir(), "xlr-print-url-"));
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
          stdout: (s) => {
            stdout += s;
          },
          stderr: () => {},
        });
        expect(code).toBe(0);
        expect(stdout).not.toContain(password);
        const events = parseNdjsonLines(stdout);
        expect(
          events
            .filter((e) => e.type === "text")
            .map((e) => e.delta)
            .join(""),
        ).toBe("url [REDACTED] done");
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
    const root = mkdtempSync(join(tmpdir(), "xlr-print-interleave-"));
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
            tool_calls: [
              {
                index: 0,
                id: "tc_r",
                type: "function",
                function: { name: "read", arguments: JSON.stringify({ path: "note.txt" }) },
              },
            ],
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      },
      {
        deltas: [{ content: "ret-123 B" }, { reasoning_content: "ret-123 end" }],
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
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      });
      expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
      expect(stdout).not.toContain(key);
      expect(stdout).not.toContain("synthetic-sec");
      const events = parseNdjsonLines(stdout);
      const textChannel = events
        .filter((e) => e.type === "text")
        .map((e) => e.delta)
        .join("");
      const reasoningChannel = events
        .filter((e) => e.type === "reasoning")
        .map((e) => e.delta)
        .join("");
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
    expect(
      res.events
        .filter((e) => e.type === "text")
        .map((e) => e.delta)
        .join(""),
    ).toBe("a [REDACTED] b");
    expect(res.events.at(-1)).toEqual({ type: "result", ok: true, text: "a [REDACTED] b", exitCode: 0 });
  });

  test("overlapping prefixes pick the longest valid match and leave adjacent text intact", () => {
    expect(redactSecrets("abcdefghij!", ["abcdefgh", "abcdefghij"])).toBe("[REDACTED]!");
    expect(redactSecrets("xabcdefghij!", ["abcdefgh", "abcdefghij"])).toBe("x[REDACTED]!");
    expect(redactSecrets("abcdefghijkl", ["abcdefgh", "abcdefghij"])).toBe("[REDACTED]kl");
  });

  test("generated replacement markers are not fed back through the matcher", async () => {
    const key = "abcdefgh";
    const markerLikeSecret = `x${marker}y`;
    for (const json of [false, true]) {
      const res = await runInProcess({
        key,
        tavily: markerLikeSecret,
        json,
        turns: [{ deltas: [{ content: "xabcdefghy" }] }],
      });
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      if (json) {
        expect(
          res.events
            .filter((e) => e.type === "text")
            .map((e) => e.delta)
            .join(""),
        ).toBe(`x${marker}y`);
        expect(res.events.at(-1)).toEqual({ type: "result", ok: true, text: `x${marker}y`, exitCode: 0 });
      } else {
        expect(res.stdout).toBe(`x${marker}y\n`);
      }
    }
  });
});

describe("L1 print config diagnostics", () => {
  test("direct loader diagnostics keep rejected values while safe print diagnostics omit them", () => {
    expect(() => loadConfig({ OPENAI_BASE_URL: "http://h/v1", API_PROTOCOL: "auto" })).toThrow(
      'API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini (got "auto")',
    );
    expect(() => loadConfig({ OPENAI_BASE_URL: "http://h/v1", REASONING_FORMAT: "bogus" })).toThrow(
      'REASONING_FORMAT must be one of openai, deepseek, openrouter (got "bogus")',
    );
    expect(() => loadConfig({ OPENAI_BASE_URL: "http://h/v1", REASONING_EFFORT: "hgih" })).toThrow(
      /REASONING_EFFORT must be one of .* \(got "hgih"\)/,
    );
    expect(() => loadConfig({ OPENAI_BASE_URL: "http://h/v1", MAX_RETRIES: "-1" })).toThrow(
      /MAX_RETRIES must be an integer >= 0 \(got "-1"\)/,
    );
    expect(() => loadConfig({ OPENAI_BASE_URL: "http://h/v1", API_PROTOCOL: "auto" }, { safeErrors: true })).toThrow(
      /^API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini$/,
    );
    expect(() =>
      loadConfig({ OPENAI_BASE_URL: "http://h/v1", REASONING_FORMAT: "bogus" }, { safeErrors: true }),
    ).toThrow(/^REASONING_FORMAT must be one of openai, deepseek, openrouter$/);
    expect(() =>
      loadConfig({ OPENAI_BASE_URL: "http://h/v1", REASONING_EFFORT: "hgih" }, { safeErrors: true }),
    ).toThrow(/^REASONING_EFFORT must be one of default, none, minimal, low, medium, high, xhigh, max$/);
    expect(() => loadConfig({ OPENAI_BASE_URL: "http://h/v1", MAX_RETRIES: "-1" }, { safeErrors: true })).toThrow(
      /^MAX_RETRIES must be an integer >= 0$/,
    );
    expect(() => loadConfig({ OPENAI_BASE_URL: "http://h/v1", SHOW_REASONING: "maybe" }, { safeErrors: true })).toThrow(
      /^SHOW_REASONING must be on\/off \(or true\/false\/1\/0\)$/,
    );
    expect(
      validateProfile({ name: "bad name", baseUrl: "http://h/v1", apiKey: "", reasoningFormat: "openai" }),
    ).toContain('invalid provider name "bad name"');
    expect(
      validateProfile(
        { name: "bad name", baseUrl: "http://h/v1", apiKey: "", reasoningFormat: "openai" },
        { safeErrors: true },
      ),
    ).toBe("invalid provider name (lowercase letters, digits, dot, dash, underscore; max 48)");
  });
});

describe("L2 print config diagnostics framing", () => {
  test("plain and NDJSON config failure output shapes match the contract", async () => {
    const cfg = "OPENAI_BASE_URL=http://127.0.0.1:1/v1\nAPI_PROTOCOL=auto\nMODEL=test-model\n";
    const diagnostic = "API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini (bad.env)";
    const plain = await runConfigCli("bad.env", cfg, ["--config", "bad.env", "-p", "hello"]);
    expect(plain).toEqual({ code: 1, stdout: "", stderr: `Error: ${diagnostic}\n` });
    const json = await runConfigCli("bad.env", cfg, ["--config", "bad.env", "-p", "--json", "hello"]);
    expect(json).toEqual({
      code: 1,
      stderr: "",
      stdout: `${JSON.stringify({ type: "error", message: diagnostic })}\n${JSON.stringify({ type: "result", ok: false, text: "", exitCode: 1 })}\n`,
    });
    const lines = json.stdout.trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({ type: "error", message: diagnostic });
    expect(JSON.parse(lines[1]!)).toEqual({ type: "result", ok: false, text: "", exitCode: 1 });
  });
});

describe("L3 print config diagnostics failures", () => {
  test("invalid protocol, format, effort and numeric settings fail before any network request", async () => {
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        return new Response("unexpected", { status: 500 });
      },
    });
    try {
      const base = `OPENAI_BASE_URL=http://127.0.0.1:${server.port}/v1\nMODEL=test-model\n`;
      const cases: Array<[string, string]> = [
        ["API_PROTOCOL=auto", "API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini"],
        ["REASONING_FORMAT=bogus", "REASONING_FORMAT must be one of openai, deepseek, openrouter"],
        [
          "REASONING_EFFORT=hgih",
          "REASONING_EFFORT must be one of default, none, minimal, low, medium, high, xhigh, max",
        ],
        ["MAX_RETRIES=-1", "MAX_RETRIES must be an integer >= 0"],
        ["CONTEXT_WINDOW=0", "CONTEXT_WINDOW must be an integer >= 1"],
        ["SHOW_REASONING=maybe", "SHOW_REASONING must be on/off (or true/false/1/0)"],
      ];
      for (const [line, rule] of cases) {
        const res = await runConfigCli("bad.env", `${base}${line}\n`, ["--config", "bad.env", "-p", "hello"]);
        expect(res.code).toBe(1);
        expect(res.stdout).toBe("");
        expect(res.stderr).toBe(`Error: ${rule} (bad.env)\n`);
        expect(res.stderr).not.toContain("(got ");
      }
      expect(requests).toBe(0);
      const missing = await runConfigCli("bad.env", base, ["--config", "missing.env", "-p", "hello"]);
      expect(missing.code).toBe(1);
      expect(missing.stderr).toContain("config file not found; use --setup to create it");
      expect(missing.stderr).toContain("missing.env");
    } finally {
      server.stop(true);
    }
  });
});

describe("L4 print config diagnostics edges", () => {
  test("rejected punctuation values and invalid profile settings stay value-free", async () => {
    const punct = "auto!;$(x)";
    const cfg = `OPENAI_BASE_URL=http://127.0.0.1:1/v1\nAPI_PROTOCOL=${punct}\nMODEL=test-model\n`;
    const res = await runConfigCli("bad.env", cfg, ["--config", "bad.env", "-p", "--json", "hello"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toBe("");
    const events = parseNdjsonLines(res.stdout);
    expect(events[0]?.message).toBe(
      "API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini (bad.env)",
    );
    expect(res.stdout).not.toContain(punct);
    expect(res.stdout).not.toContain("got ");
    expect(events.at(-1)).toEqual({ type: "result", ok: false, text: "", exitCode: 1 });

    const profile = {
      name: "p",
      baseUrl: "http://127.0.0.1:1/v1",
      apiKey: "",
      protocol: "chat-completions" as const,
      reasoningFormat: "openai" as const,
    };
    expect(() => loadProfileConfig({ REASONING_EFFORT: "hi!gh?" }, profile, { safeErrors: true })).toThrow(
      /^REASONING_EFFORT must be one of default, none, minimal, low, medium, high, xhigh, max$/,
    );
    expect(() => loadProfileConfig({ REASONING_EFFORT: "hi!gh?" }, profile)).toThrow(/\(got "hi!gh\?"\)/);

    const root = mkdtempSync(join(tmpdir(), "xlr-print-profile-"));
    try {
      const file = join(root, "providers.json");
      writeFileSync(
        file,
        JSON.stringify({
          version: 1,
          active: null,
          providers: [
            { name: "p", baseUrl: "http://127.0.0.1:1/v1", apiKey: "", protocol: "auto!;", reasoningFormat: "openai" },
          ],
        }),
        { mode: 0o600 },
      );
      const detailed = (await loadProviders(file).catch((e) => e)) as Error;
      expect(detailed.message).toContain('invalid protocol "auto!;"');
      const safe = (await loadProviders(file, { safeErrors: true }).catch((e) => e)) as Error;
      expect(safe.message).toContain("invalid protocol (use chat-completions, responses, anthropic or gemini)");
      expect(safe.message).not.toContain("auto!;");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    for (const json of [false, true]) {
      const root2 = mkdtempSync(join(tmpdir(), "xlr-print-warnfail-"));
      const home = join(root2, "home");
      const cwd = join(root2, "work");
      mkdirSync(home, { recursive: true });
      mkdirSync(cwd, { recursive: true });
      let stdout = "";
      let stderr = "";
      try {
        const code = await runPrintMode({
          flags: { print: true, noSession: true, ...(json ? { json: true } : {}), positionals: ["hi"] } as CliFlags,
          prompt: "hi",
          cwd,
          home,
          resolveConfig: async (_flags, _ask, cfgOpts) => {
            cfgOpts?.onWarning?.("warning: API_PROTOCOL=auto!bad");
            throw new Error("API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini (bad.env)");
          },
          stdout: (s) => {
            stdout += s;
          },
          stderr: (s) => {
            stderr += s;
          },
        });
        expect(code).toBe(1);
        expect(stdout).not.toContain("auto!bad");
        expect(stderr).not.toContain("auto!bad");
        if (json) {
          expect(stderr).toBe("");
          const evs = parseNdjsonLines(stdout);
          expect(evs).toHaveLength(2);
          expect(evs[0]).toEqual({
            type: "error",
            message: "API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini (bad.env)",
          });
          expect(evs[1]).toEqual({ type: "result", ok: false, text: "", exitCode: 1 });
        } else {
          expect(stdout).toBe("");
          expect(stderr).toBe(
            "Error: API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini (bad.env)\n",
          );
        }
      } finally {
        rmSync(root2, { recursive: true, force: true });
      }
    }
  });

  test("plain and JSON keep raw credentials with control characters masked", async () => {
    const key = "ctrl\x1b[31m-tail";
    const raw = `a ${key} b`;
    for (const json of [false, true]) {
      const res = await runInProcess({ key: "stub", tavily: key, json, turns: [{ deltas: [{ content: raw }] }] });
      expect(res.code).toBe(0);
      expect(res.stderr).toBe("");
      if (json) {
        expect(
          res.events
            .filter((e) => e.type === "text")
            .map((e) => e.delta)
            .join(""),
        ).toBe("a [REDACTED] b");
        expect(res.events.at(-1)).toEqual({ type: "result", ok: true, text: "a [REDACTED] b", exitCode: 0 });
      } else {
        expect(res.stdout).toBe("a [REDACTED] b\n");
      }
    }
  });
});

async function expectPlainStreamInvariant(c: { key?: string; tavily?: string; raw: string; expected: string }) {
  const splits: string[][] = [[c.raw]];
  for (let i = 1; i < c.raw.length; i++) splits.push([c.raw.slice(0, i), c.raw.slice(i)]);
  splits.push([...c.raw]);
  for (const parts of splits) {
    const res = await runInProcess({
      ...(c.key !== undefined ? { key: c.key } : {}),
      ...(c.tavily !== undefined ? { tavily: c.tavily } : {}),
      turns: [{ deltas: parts.map((content) => ({ content })) }],
      json: false,
    });
    expect({ code: res.code, stdout: res.stdout, stderr: res.stderr }).toEqual({
      code: 0,
      stdout: `${c.expected}\n`,
      stderr: "",
    });
  }
}

async function runPrintCliIsolated(opts: { home: string; cwd: string; args: string[] }) {
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let exited = false;
  try {
    // The default .env lives beside the installation, not in HOME or cwd. Use a private install for case H.
    const install = join(opts.home, "install");
    const isolatedEntry = join(install, "src", "index.ts");
    if (!existsSync(isolatedEntry))
      cpSync(join(import.meta.dir, "..", "src"), join(install, "src"), { recursive: true });
    child = Bun.spawn([process.execPath, "--no-env-file", isolatedEntry, ...opts.args], {
      cwd: opts.cwd,
      env: { ...process.env, HOME: opts.home, USERPROFILE: opts.home, NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    child.exited.then(
      () => {
        exited = true;
      },
      () => {
        exited = true;
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      withDeadline(new Response(child.stdout as ReadableStream<Uint8Array>).text(), 4_000, "isolated stdout timed out"),
      withDeadline(new Response(child.stderr as ReadableStream<Uint8Array>).text(), 4_000, "isolated stderr timed out"),
      withDeadline(child.exited, 4_000, "isolated exit timed out"),
    ]);
    return { code, stdout, stderr };
  } finally {
    await reapChild(child, () => exited, 2_000);
  }
}

describe("L2 ANSI and redaction boundary regressions A-F", () => {
  test("A visible boundary after a masked color reset uses visible neighbor characters", async () => {
    const tavily = "dummy123!\x1b[0m";
    await expectPlainStreamInvariant({
      key: "pin",
      tavily,
      raw: "dummy123!\x1b[0m\x1b]x\x07pin",
      expected: `${marker}${marker}`,
    });
    await expectPlainStreamInvariant({
      key: "pin",
      tavily,
      raw: `!dummy123!\x1b[0m\x1b]x\x07pin.`,
      expected: `!${marker}${marker}.`,
    });
    await expectPlainStreamInvariant({
      key: "pin",
      tavily,
      raw: `xdummy123!\x1b[0m\x1b]x\x07pin`,
      expected: `x${marker}${marker}`,
    });
    await expectPlainStreamInvariant({
      key: "pin",
      tavily,
      raw: `dummy123!\x1b[0m\x1b]x\x07pin2`,
      expected: `${marker}pin2`,
    });
    // Raw syntax after the span ('m') differs from the last visible original character ('!'); the visible pass
    // must use the visible neighbor so pin is still standalone and redacted.
    await expectPlainStreamInvariant({
      key: "pin",
      tavily,
      raw: `dummy123!\x1b[0mpin`,
      expected: `${marker}${marker}`,
    });
    // The span starts with a control sequence whose raw first byte is punctuation, but its first visible character
    // is alphanumeric: pending visible text next to it must not be split into a standalone short match.
    await expectPlainStreamInvariant({
      key: "pin",
      tavily: "\x1b[0maaaaaaaa",
      raw: `p\x1b]0;title\x07in\x1b[0maaaaaaaa`,
      expected: `pin${marker}`,
    });
  });

  test("B earliest-start match beats a later overlapping control-bearing match", async () => {
    await expectPlainStreamInvariant({
      key: "abcdefghij",
      tavily: "efghij\tZ",
      raw: "abcdefghij\tZ",
      expected: `${marker}\tZ`,
    });
  });

  test("C hidden-then-visible adjacent matches keep distinct spans, including split right after the first BEL", async () => {
    const tavily = "secret12\x07";
    const raw = "a\x1b]0;secret12\x07secret12\x07end";
    await expectPlainStreamInvariant({ key: "stub", tavily, raw, expected: `a${marker}end` });
    const cut = raw.indexOf("\x07") + 1;
    const named = await runInProcess({
      key: "stub",
      tavily,
      turns: [{ deltas: [raw.slice(0, cut), raw.slice(cut)].map((content) => ({ content })) }],
      json: false,
    });
    expect({ code: named.code, stdout: named.stdout, stderr: named.stderr }).toEqual({
      code: 0,
      stdout: `a${marker}end\n`,
      stderr: "",
    });
  });

  test("D canceled or interrupted control strings recover without losing following text", async () => {
    const fixtures: Array<[string, string]> = [
      ["a\x1b]0;abc\x18OK", "aOK"],
      ["a\x1b]0;abc\x1aOK", "aOK"],
      ["a\x1b]0;abc\x1b[0mOK", "aOK"],
      ["a\x1b]0;abc\x1b\\OK", "aOK"],
      ["a\x1b[31\x18OK", "aOK"],
      ["a\x1b[31\x1aOK", "aOK"],
      ["a\x1b\x18OK", "aOK"],
      ["a\x1b\x1aOK", "aOK"],
      ["a\x9d0;abc\x9cOK", "aOK"],
      ["a\x1b]0;abc\x07OK", "aOK"],
    ];
    for (const [input, expected] of fixtures) {
      const whole: string[] = [];
      const wholeDec = createAnsiDecoder((s) => whole.push(s));
      wholeDec.feed(input);
      wholeDec.end();
      expect(whole.join("")).toBe(expected);
      const chars: string[] = [];
      const charDec = createAnsiDecoder((s) => chars.push(s));
      for (const ch of input) charDec.feed(ch);
      charDec.end();
      expect(chars.join("")).toBe(expected);
      for (let i = 1; i < input.length; i++) {
        const split: string[] = [];
        const d = createAnsiDecoder((s) => split.push(s));
        d.feed(input.slice(0, i));
        d.feed(input.slice(i));
        d.end();
        expect(split.join("")).toBe(expected);
      }
    }
    await expectPlainStreamInvariant({ key: "stub", raw: "a\x1b]0;abc\x18OK", expected: "aOK" });
    await expectPlainStreamInvariant({ key: "stub", raw: "a\x1b]0;abc\x1b[0mOK", expected: "aOK" });
  });

  test("E raw standalone short token stays masked when ANSI removal joins neighbors", async () => {
    const key = "abc";
    await expectPlainStreamInvariant({ key, raw: "x\x1b]0;title\x07abc", expected: `x${marker}` });
    await expectPlainStreamInvariant({ key, raw: "!\x1b]0;title\x07abc.", expected: `!${marker}.` });
    await expectPlainStreamInvariant({ key, raw: "1\x1b]0;title\x07abc!", expected: `1${marker}!` });
    await expectPlainStreamInvariant({ key, raw: "px\x1b]0;title\x07abc", expected: `px${marker}` });
    await expectPlainStreamInvariant({ key, raw: "x\x1b]0;title\x07abcdef", expected: "xabcdef" });
    // A control-only span starting from ground emits no marker and does not split a pending visible match.
    await expectPlainStreamInvariant({
      key: "pin",
      tavily: "\x1b[0m\x1b[0m",
      raw: "pi\x1b[0m\x1b[0mn",
      expected: marker,
    });
  });

  test("F a match crossing hidden-to-visible boundary emits one marker with visible neighbors", async () => {
    const tavily = "\x07TAILtext";
    await expectPlainStreamInvariant({
      key: "stub",
      tavily,
      raw: "before\x1b]0;x\x07TAILtext after",
      expected: `before${marker} after`,
    });
    await expectPlainStreamInvariant({
      key: "stub",
      tavily,
      raw: "before,\x1b]0;x\x07TAILtext/after",
      expected: `before,${marker}/after`,
    });
    await expectPlainStreamInvariant({
      key: "stub",
      tavily,
      raw: "b\x1b]0;x\x07TAILtext2",
      expected: `b${marker}2`,
    });
    await expectPlainStreamInvariant({
      key: "stub",
      tavily,
      raw: "b\x1b]0;x\x07TAILtext!",
      expected: `b${marker}!`,
    });
  });
});

describe("L3 provider marker provenance G", () => {
  test("provider-generated marker survives print redaction while raw markers and print secrets keep their rules", async () => {
    const key = "redacted]tail";
    for (const json of [false, true]) {
      const res = await runInProcess({
        key,
        turns: [{ status: 401, errorBody: "redacted]tailtail" }],
        json,
      });
      expect(res.code).toBe(1);
      if (json) {
        expect(res.stderr).toBe("");
        expect(parseNdjsonLines(res.stdout)).toEqual([
          { type: "error", message: "HTTP 401: [redacted]tail" },
          { type: "result", ok: false, text: "", exitCode: 1 },
        ]);
      } else {
        expect(res.stdout).toBe("");
        expect(res.stderr).toBe("Error: HTTP 401: [redacted]tail\n");
      }
    }

    for (const json of [false, true]) {
      const res = await runInProcess({
        key,
        turns: [{ deltas: [{ content: "[redacted]tail" }] }],
        json,
      });
      expect(res.code).toBe(0);
      if (json) {
        const evs = parseNdjsonLines(res.stdout);
        expect(
          evs
            .filter((e) => e.type === "text")
            .map((e) => e.delta)
            .join(""),
        ).toBe("[[REDACTED]");
        expect(evs.at(-1)).toEqual({ type: "result", ok: true, text: "[[REDACTED]", exitCode: 0 });
      } else {
        expect(res.stdout).toBe("[[REDACTED]\n");
      }
    }

    const providerKey = "sk-provider-secret-123";
    const printOnly = "tavily-print-only-999";
    for (const json of [false, true]) {
      const res = await runInProcess({
        key: providerKey,
        tavily: printOnly,
        turns: [{ status: 401, errorBody: `bad ${printOnly} and ${providerKey}` }],
        json,
      });
      expect(res.code).toBe(1);
      if (json) {
        expect(res.stderr).toBe("");
        expect(parseNdjsonLines(res.stdout)).toEqual([
          { type: "error", message: "HTTP 401: bad [REDACTED] and [redacted]" },
          { type: "result", ok: false, text: "", exitCode: 1 },
        ]);
      } else {
        expect(res.stdout).toBe("");
        expect(res.stderr).toBe("Error: HTTP 401: bad [REDACTED] and [redacted]\n");
      }
    }

    const printOnlyMarkerLike = "redacted]tail";
    for (const json of [false, true]) {
      const res = await runInProcess({
        key: providerKey,
        tavily: printOnlyMarkerLike,
        turns: [{ status: 401, errorBody: `redacted]tailtail ${providerKey}` }],
        json,
      });
      expect(res.code).toBe(1);
      if (json) {
        expect(res.stderr).toBe("");
        expect(parseNdjsonLines(res.stdout)).toEqual([
          { type: "error", message: "HTTP 401: [REDACTED]tail [redacted]" },
          { type: "result", ok: false, text: "", exitCode: 1 },
        ]);
      } else {
        expect(res.stdout).toBe("");
        expect(res.stderr).toBe("Error: HTTP 401: [REDACTED]tail [redacted]\n");
      }
    }
  });
});

describe("L2 plain output at ANSI and pending credential boundaries", () => {
  test("non-OSC strings ignore embedded BEL until ST", async () => {
    for (const intro of ["\x1bP", "\x1bX", "\x1b^", "\x1b_", "\x90", "\x98", "\x9e", "\x9f"]) {
      await expectPlainStreamInvariant({ key: "stub", raw: `a${intro}qz\x07hidden\x1b\\b`, expected: "ab" });
    }
  });
  test("DEL padding inside CSI does not end the sequence", async () => {
    await expectPlainStreamInvariant({ key: "stub", raw: "a\x1b[31\x7fmb", expected: "ab" });
  });
  test("C1 ST interrupting ESC or CSI does not become visible", async () => {
    for (const intro of ["\x1b", "\x1b[31", "\x9b31"]) {
      await expectPlainStreamInvariant({ key: "stub", raw: `a${intro}\x9cmb`, expected: "amb" });
    }
  });
  test("a pending credential does not delay already safe plain text", async () => {
    await withGatedPrint(
      { key: "abcdefgh", tavily: "Xylophone", before: [{ content: "abcdX" }], after: [{ content: "ylophone" }] },
      async (ctx) => {
        await ctx.waitFor((out) => out.includes("abcd"), 2_500, "safe answer prefix withheld");
        expect(ctx.stdout()).toBe("abcd");
        expect(await ctx.finish()).toEqual({ code: 0, stdout: `abcd${marker}\n`, stderr: "" });
      },
    );
  });
});

describe("L3 provider clipping boundaries", () => {
  test("a clipping ellipsis cannot complete a print-only secret in the output", async () => {
    const tavily = "secretX…";
    const pad = "x".repeat(493);
    const message = `HTTP 401: ${pad}${marker}`;
    for (const json of [false, true]) {
      const res = await runInProcess({ tavily, json, turns: [{ status: 401, errorBody: `${pad}${tavily}more` }] });
      expect(res.code).toBe(1);
      expect(res.stderr).toBe(json ? "" : `Error: ${message}\n`);
      if (json)
        expect(res.events).toEqual([
          { type: "error", message },
          { type: "result", text: "", ok: false, exitCode: 1 },
        ]);
      else expect(res.stdout).toBe("");
    }
  });

  test("clipping keeps generated-segment token boundaries for adjacent print-only tokens", async () => {
    const key = "sk-provider-secret-123";
    const tavily = "bad";
    const leftBody = `${"x".repeat(469)} bad${key}${"y".repeat(40)}`;
    const rightBody = `${"x".repeat(470)}${key}bad!${"y".repeat(40)}`;
    const cases = [
      { name: "left-adjacent", body: leftBody, expected: `${"x".repeat(469)} bad[redacted]${"y".repeat(17)}…` },
      { name: "right-adjacent", body: rightBody, expected: `${"x".repeat(470)}[redacted]bad!${"y".repeat(16)}…` },
    ];
    for (const c of cases) {
      for (const json of [false, true]) {
        const res = await runInProcess({ key, tavily, json, turns: [{ status: 401, errorBody: c.body }] });
        const message = `HTTP 401: ${c.expected}`;
        expect({ name: c.name, json, code: res.code }).toEqual({ name: c.name, json, code: 1 });
        if (json) {
          expect(res.stderr).toBe("");
          expect(res.events).toEqual([
            { type: "error", message },
            { type: "result", text: "", ok: false, exitCode: 1 },
          ]);
        } else {
          expect(res.stdout).toBe("");
          expect(res.stderr).toBe(`Error: ${message}\n`);
        }
      }
    }
  });
});

describe("L3 generated error segment token boundaries", () => {
  test("print-only standalone tokens keep their raw neighbors across provider markers", async () => {
    const key = "sk-provider-secret-123";
    const tavily = "bad";
    const cases = [
      { name: "left-adjacent", body: "badsk-provider-secret-123", expected: "bad[redacted]" },
      { name: "right-adjacent", body: "sk-provider-secret-123bad", expected: "[redacted]bad" },
      { name: "space-separated", body: "bad sk-provider-secret-123 bad", expected: `[REDACTED] [redacted] [REDACTED]` },
    ];
    for (const c of cases) {
      for (const json of [false, true]) {
        const res = await runInProcess({ key, tavily, json, turns: [{ status: 401, errorBody: c.body }] });
        const message = `HTTP 401: ${c.expected}`;
        expect({ name: c.name, json, code: res.code }).toEqual({ name: c.name, json, code: 1 });
        if (json) {
          expect(res.stderr).toBe("");
          expect(res.events).toEqual([
            { type: "error", message },
            { type: "result", text: "", ok: false, exitCode: 1 },
          ]);
        } else {
          expect(res.stdout).toBe("");
          expect(res.stderr).toBe(`Error: ${message}\n`);
        }
      }
    }
  });
});

describe("L3 profile validation primary error H", () => {
  test("invalid providers profile surfaces the safe diagnostic when no .env fallback exists", async () => {
    let requests = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        requests++;
        return new Response("unexpected", { status: 500 });
      },
    });
    const root = mkdtempSync(join(tmpdir(), "xlr-print-h-"));
    const home = join(root, "home");
    const cwd = join(root, "work");
    mkdirSync(join(home, ".xlr"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const providersFile = join(home, ".xlr", "providers.json");
    writeFileSync(
      providersFile,
      JSON.stringify({
        version: 1,
        active: "p",
        providers: [
          {
            name: "p",
            baseUrl: `http://127.0.0.1:${server.port}/v1`,
            apiKey: "sk-provider-secret-123",
            protocol: "bogus",
            reasoningFormat: "openai",
          },
        ],
      }),
      { mode: 0o600 },
    );
    const diagnostic = `${providersFile}: invalid schema: invalid protocol (use chat-completions, responses, anthropic or gemini)`;
    try {
      const plain = await runPrintCliIsolated({ home, cwd, args: ["-p", "hello"] });
      expect(plain).toEqual({ code: 1, stdout: "", stderr: `Error: ${diagnostic}\n` });
      expect(plain.stderr).not.toContain("bogus");
      expect(plain.stderr).not.toContain("config file not found");
      const json = await runPrintCliIsolated({ home, cwd, args: ["-p", "--json", "hello"] });
      expect(json).toEqual({
        code: 1,
        stderr: "",
        stdout: `${JSON.stringify({ type: "error", message: diagnostic })}\n${JSON.stringify({ type: "result", ok: false, text: "", exitCode: 1 })}\n`,
      });
      expect(json.stdout).not.toContain("bogus");
      expect(requests).toBe(0);
    } finally {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  });
});
