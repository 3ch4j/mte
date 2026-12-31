import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testOn } from "./platform.ts";

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");

type Turn = {
  text?: string;
  chunks?: string[];
  reasoning?: string;
  tool_calls?: { id: string; name: string; args: Record<string, unknown> }[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  status?: number;
  errorBody?: string;
  hangMs?: number;
};

type Req = { model?: string; messages: any[]; tools?: any[]; headers: Headers };

function fakeRouter(turns: Turn[]) {
  const reqs: Req[] = [];
  let idx = 0;
  const enc = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: "m-1" }] });
      }
      if (!url.pathname.endsWith("/chat/completions")) {
        return new Response("not found", { status: 404 });
      }
      const body = (await req.json()) as any;
      reqs.push({ model: body.model, messages: body.messages ?? [], tools: body.tools, headers: req.headers });
      const turn = turns[Math.min(idx++, turns.length - 1)] ?? { text: "ok" };
      if (turn.status && turn.status >= 400) {
        return new Response(turn.errorBody ?? JSON.stringify({ error: { message: "boom" } }), {
          status: turn.status,
          headers: { "content-type": "application/json" },
        });
      }
      const stream = new ReadableStream({
        async start(c) {
          const send = (obj: unknown) => c.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
          if (turn.hangMs) {
            send({ id: "c1", choices: [{ delta: { content: "partial" } }] });
            await Bun.sleep(turn.hangMs);
            c.close();
            return;
          }
          if (turn.reasoning) {
            send({ id: "c1", choices: [{ delta: { reasoning_content: turn.reasoning } }] });
          }
          if (turn.chunks?.length) {
            for (const ch of turn.chunks) {
              send({ id: "c1", choices: [{ delta: { content: ch } }] });
              await Bun.sleep(5);
            }
          } else if (turn.text !== undefined) {
            send({ id: "c1", choices: [{ delta: { content: turn.text } }] });
          }
          if (turn.tool_calls?.length) {
            send({
              id: "c1",
              choices: [
                {
                  delta: {
                    tool_calls: turn.tool_calls.map((tc, i) => ({
                      index: i,
                      id: tc.id,
                      type: "function",
                      function: { name: tc.name, arguments: JSON.stringify(tc.args) },
                    })),
                  },
                },
              ],
            });
          }
          send({ id: "c1", choices: [{ delta: {}, finish_reason: turn.tool_calls?.length ? "tool_calls" : "stop" }] });
          if (turn.usage) send({ id: "c1", choices: [], usage: turn.usage });
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    reqs,
    stop: () => server.stop(true),
  };
}

let root = "";
let home = "";
let cwd = "";
let cfgDir = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mte-print-"));
  home = join(root, "home");
  cwd = join(root, "work");
  cfgDir = join(root, "cfg");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(cfgDir, { recursive: true });
});

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function writeEnv(url: string, extra: Record<string, string> = {}) {
  const file = join(cfgDir, ".env");
  const lines = [
    `OPENAI_BASE_URL=${url}`,
    `OPENAI_API_KEY=${extra.OPENAI_API_KEY ?? "sk-test-secret-123456"}`,
    ...("MODEL" in extra ? (extra.MODEL ? [`MODEL=${extra.MODEL}`] : []) : ["MODEL=m-default"]),
    ...Object.entries(extra)
      .filter(([k]) => k !== "OPENAI_API_KEY" && k !== "MODEL")
      .map(([k, v]) => `${k}=${v}`),
  ];
  writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
  return file;
}

function baseEnv(extra: Record<string, string> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("OPENAI_") && !k.startsWith("TAVILY_")) env[k] = v;
  }
  return { ...env, HOME: home, USERPROFILE: home, NO_COLOR: "1", ...extra };
}

async function runMte(
  args: string[],
  opts: { stdin?: string | Uint8Array | "ignore"; env?: Record<string, string>; cwd?: string; timeoutMs?: number } = {},
) {
  const stdinMode = opts.stdin === undefined ? "ignore" : opts.stdin === "ignore" ? "ignore" : "pipe";
  const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, ...args], {
    cwd: opts.cwd ?? cwd,
    env: baseEnv(opts.env),
    stdin: stdinMode,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (stdinMode === "pipe" && proc.stdin) {
    if (typeof opts.stdin === "string") proc.stdin.write(opts.stdin);
    else if (opts.stdin instanceof Uint8Array) proc.stdin.write(opts.stdin);
    await proc.stdin.end();
  }
  const timer = setTimeout(() => proc.kill("SIGKILL"), opts.timeoutMs ?? 15_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function parseNdjson(stdout: string): any[] {
  const lines = stdout.split("\n").filter((l) => l.length > 0);
  return lines.map((l) => JSON.parse(l));
}

function lastUserText(req: Req): string {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    if (req.messages[i]?.role === "user") return String(req.messages[i].content ?? "");
  }
  return "";
}

describe("L1 contract basics", () => {
  test("mte -p outputs only the assistant text with a trailing newline (no banner, no ANSI)", async () => {
    const r = fakeRouter([{ text: "hello world" }]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p", "say hello"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("hello world\n");
      expect(res.stdout).not.toContain("◆");
      expect(res.stdout).not.toContain("›");
      expect(res.stdout).not.toMatch(/\x1b\[/);
      expect(r.reqs.length).toBe(1);
      expect(lastUserText(r.reqs[0]!)).toContain("say hello");
    } finally {
      r.stop();
    }
  });

  test("--model overrides the request model without mutating .env", async () => {
    const r = fakeRouter([{ text: "ok" }]);
    try {
      const cfg = writeEnv(r.url, { MODEL: "m-original" });
      const before = readFileSync(cfg, "utf8");
      const res = await runMte(["--config", cfg, "-p", "--model", "m-override", "ping"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("ok\n");
      expect(r.reqs[0]?.model).toBe("m-override");
      expect(readFileSync(cfg, "utf8")).toBe(before);
    } finally {
      r.stop();
    }
  });

  test("--json emits NDJSON events ending with result ok:true exitCode:0", async () => {
    const r = fakeRouter([
      {
        text: "done",
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      },
    ]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "--print", "--json", "hi"]);
      expect(res.code).toBe(0);
      const events = parseNdjson(res.stdout);
      expect(events.some((e) => e.type === "text" && e.delta === "done")).toBe(true);
      expect(events.some((e) => e.type === "usage" && e.usage.total_tokens === 12)).toBe(true);
      expect(events.at(-1)).toEqual({ type: "result", ok: true, text: "done", exitCode: 0 });
    } finally {
      r.stop();
    }
  });

  test("--help and -h print usage and exit 0; mte providers --help keeps providers usage", async () => {
    for (const flag of ["--help", "-h"]) {
      const res = await runMte([flag]);
      expect(res.code).toBe(0);
      expect(res.stdout).toContain("--print");
      expect(res.stdout).toContain("--json");
      expect(res.stdout).toContain("providers");
    }
    const prov = await runMte(["providers", "--help"]);
    expect(prov.code).toBe(0);
    expect(prov.stdout).toContain("usage: mte providers");
  });

  test("--no-session creates no session files or .live dirs", async () => {
    const r = fakeRouter([{ text: "ephemeral" }]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p", "--no-session", "hi"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("ephemeral\n");
      const sessionsDir = join(home, ".mte", "sessions");
      expect(existsSync(sessionsDir) ? readdirSync(sessionsDir, { recursive: true }) : []).toEqual([]);
    } finally {
      r.stop();
    }
  });
});

describe("L2 format and framing", () => {
  test("piped stdin alone is used as the prompt", async () => {
    const r = fakeRouter([{ text: "got stdin" }]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p"], { stdin: "from pipe" });
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("got stdin\n");
      expect(lastUserText(r.reqs[0]!)).toContain("from pipe");
    } finally {
      r.stop();
    }
  });

  test("positional arguments and piped stdin combine as positional\\n\\nstdin", async () => {
    const r = fakeRouter([{ text: "combined" }]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p", "explain", "this"], { stdin: "const x = 1;" });
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("combined\n");
      const sent = lastUserText(r.reqs[0]!);
      expect(sent).toContain("explain this\n\nconst x = 1;");
    } finally {
      r.stop();
    }
  });

  test("multi-byte UTF-8 stdin and chunked SSE deltas arrive intact with one trailing newline", async () => {
    const r = fakeRouter([{ chunks: ["Xin ", "chào ", "🤖"] }]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p"], { stdin: "Kiểm tra tiếng Việt 🚀" });
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("Xin chào 🤖\n");
      expect(lastUserText(r.reqs[0]!)).toContain("Kiểm tra tiếng Việt 🚀");
    } finally {
      r.stop();
    }
  });

  test("--json with tool call emits valid NDJSON lines for tool_start, tool_end, text, usage, result", async () => {
    writeFileSync(join(cwd, "note.txt"), "alpha-beta\n");
    const r = fakeRouter([
      {
        tool_calls: [{ id: "tc_1", name: "read", args: { path: "note.txt" } }],
        usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
      },
      {
        text: "Read alpha-beta.",
        usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      },
    ]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p", "--json", "read note.txt"]);
      expect(res.code).toBe(0);
      const events = parseNdjson(res.stdout);
      expect(events.some((e) => e.type === "tool_start" && e.call?.function?.name === "read")).toBe(true);
      expect(
        events.some((e) => e.type === "tool_end" && e.error === false && String(e.result).includes("alpha-beta")),
      ).toBe(true);
      expect(events.some((e) => e.type === "text" && e.delta === "Read alpha-beta.")).toBe(true);
      expect(events.at(-1)).toEqual({ type: "result", ok: true, text: "Read alpha-beta.", exitCode: 0 });
    } finally {
      r.stop();
    }
  });
});

describe("L3 errors and recovery", () => {
  test("usage errors exit 2 with clear messages and never start the wizard", async () => {
    const cfg = writeEnv("http://127.0.0.1:1/v1");
    const cases: [string[], RegExp][] = [
      [["--config", cfg, "-p"], /prompt/i],
      [["--config", cfg, "-p", "--setup", "hi"], /--setup/],
      [["--config", cfg, "-p", "--max-turns", "0", "hi"], /--max-turns/],
      [["--config", cfg, "-p", "--max-turns", "-2", "hi"], /--max-turns/],
      [["--config", cfg, "-p", "--max-turns", "abc", "hi"], /--max-turns/],
      [["--config", cfg, "-p", "--max-turns", "1.5", "hi"], /--max-turns/],
      [["--config", cfg, "-p", "--model", "   ", "hi"], /--model/],
      [["--config", cfg, "--bogus"], /--bogus/],
      [["--config"], /--config/],
      [["--config", cfg, "--json"], /--print/],
      [["--config", cfg, "--yes"], /--print/],
      [["--config", cfg, "--no-session"], /--print/],
      [["--config", cfg, "--plan"], /--print/],
      [["--config", cfg, "--model", "m-1"], /--print/],
      [["--config", cfg, "--max-turns", "3"], /--print/],
      [["--config", cfg, "unexpected"], /unexpected/],
    ];
    for (const [args, re] of cases) {
      const res = await runMte(args);
      expect(res.code).toBe(2);
      expect(res.stderr).toMatch(re);
      expect(res.stderr).not.toMatch(/OPENAI_BASE_URL/);
      expect(res.stdout).toBe("");
    }
  }, 30_000);

  test("missing config with no active profile exits 1 without launching setup wizard", async () => {
    const res = await runMte(["--config", join(cfgDir, "missing.env"), "-p", "hi"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toMatch(/config file not found/i);
    expect(res.stdout).toBe("");
  });

  test("empty MODEL with no --model exits 1 naming MODEL and --model", async () => {
    const r = fakeRouter([{ text: "never" }]);
    try {
      const cfg = writeEnv(r.url, { MODEL: "" });
      const res = await runMte(["--config", cfg, "-p", "hi"]);
      expect(res.code).toBe(1);
      expect(res.stderr).toMatch(/MODEL/);
      expect(res.stderr).toMatch(/--model/);
      expect(r.reqs.length).toBe(0);
    } finally {
      r.stop();
    }
  });

  test("provider HTTP 500 exits 1 with stderr in plain mode and error+result NDJSON in --json mode", async () => {
    const secret = "sk-very-secret-token-999";
    const r = fakeRouter([{ status: 500, errorBody: `router rejected key ${secret}` }]);
    try {
      const cfg = writeEnv(r.url, { OPENAI_API_KEY: secret, MAX_RETRIES: "0" });
      const plain = await runMte(["--config", cfg, "-p", "hi"]);
      expect(plain.code).toBe(1);
      expect(plain.stdout).toBe("");
      expect(plain.stderr).toContain("500");
      expect(plain.stderr).not.toContain(secret);

      const json = await runMte(["--config", cfg, "-p", "--json", "hi"]);
      expect(json.code).toBe(1);
      expect(json.stdout).not.toContain(secret);
      expect(json.stderr).not.toContain(secret);
      const events = parseNdjson(json.stdout);
      expect(events.some((e) => e.type === "error" && String(e.message).includes("500"))).toBe(true);
      const last = events.at(-1);
      expect(last?.type).toBe("result");
      expect(last?.ok).toBe(false);
      expect(last?.exitCode).toBe(1);
    } finally {
      r.stop();
    }
  });

  test("dangerous tool is denied by default without --yes and mentions --yes", async () => {
    const target = join(cwd, "should-not-exist.txt");
    const r = fakeRouter([
      { tool_calls: [{ id: "tc_w", name: "write", args: { path: "should-not-exist.txt", content: "hi" } }] },
      { text: "ok denied" },
    ]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p", "write file"]);
      expect(res.code).toBe(0);
      expect(existsSync(target)).toBe(false);
      expect(res.stderr).toContain("--yes");
      expect(res.stdout).toBe("ok denied\n");
    } finally {
      r.stop();
    }
  });

  test("--plan blocks mutating tools even when --yes is also passed", async () => {
    const target = join(cwd, "blocked-by-plan.txt");
    const r = fakeRouter([
      { tool_calls: [{ id: "tc_w", name: "write", args: { path: "blocked-by-plan.txt", content: "nope" } }] },
      { text: "plan blocked it" },
    ]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p", "--plan", "--yes", "write file"]);
      expect(res.code).toBe(0);
      expect(existsSync(target)).toBe(false);
      expect(res.stdout).toBe("plan blocked it\n");
      const toolMsg = r.reqs[1]?.messages.find((m: any) => m.role === "tool");
      expect(String(toolMsg?.content ?? "")).toMatch(/plan|read-only|blocked/i);
    } finally {
      r.stop();
    }
  });

  test("protected config files remain blocked even with --yes", async () => {
    const secret = "sk-protected-secret-777";
    const cfg = writeEnv("http://127.0.0.1:1/v1", { OPENAI_API_KEY: secret });
    const r = fakeRouter([
      { tool_calls: [{ id: "tc_r", name: "read", args: { path: cfg } }] },
      { text: "could not read" },
    ]);
    try {
      writeFileSync(cfg, `OPENAI_BASE_URL=${r.url}\nOPENAI_API_KEY=${secret}\nMODEL=m-default\n`, { mode: 0o600 });
      const res = await runMte(["--config", cfg, "-p", "--yes", "read env"]);
      expect(res.code).toBe(0);
      expect(res.stdout).not.toContain(secret);
      expect(res.stderr).not.toContain(secret);
      const toolMsg = r.reqs[1]?.messages.find((m: any) => m.role === "tool");
      expect(String(toolMsg?.content ?? "")).not.toContain(secret);
    } finally {
      r.stop();
    }
  });
});

describe("L4 real-world edges", () => {
  test("--yes auto-approves dangerous write tool and completes turn", async () => {
    const target = join(cwd, "created.txt");
    const r = fakeRouter([
      { tool_calls: [{ id: "tc_w", name: "write", args: { path: "created.txt", content: "hello\n" } }] },
      { text: "wrote file" },
    ]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p", "--yes", "create file"]);
      expect(res.code).toBe(0);
      expect(readFileSync(target, "utf8")).toBe("hello\n");
      expect(res.stdout).toBe("wrote file\n");
    } finally {
      r.stop();
    }
  });

  test("--max-turns 1 stops after one model turn", async () => {
    const r = fakeRouter([
      { tool_calls: [{ id: "tc_1", name: "read", args: { path: "missing.txt" } }] },
      { tool_calls: [{ id: "tc_2", name: "read", args: { path: "missing.txt" } }] },
      { text: "should not reach" },
    ]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p", "--max-turns", "1", "loop"]);
      expect(r.reqs.length).toBe(1);
      expect(res.stdout).not.toContain("should not reach");
    } finally {
      r.stop();
    }
  });

  test("stdin exceeding 2 MiB exits 2 with a clear error", async () => {
    const cfg = writeEnv("http://127.0.0.1:1/v1");
    const huge = new Uint8Array(2 * 1024 * 1024 + 10);
    huge.fill(65);
    const res = await runMte(["--config", cfg, "-p"], { stdin: huge });
    expect(res.code).toBe(2);
    expect(res.stderr).toMatch(/stdin exceeds maximum size/i);
  });

  testOn(
    ["linux", "darwin"],
    "SIGTERM mid-stream aborts cleanly and exits 1",
    async () => {
      // no POSIX SIGTERM delivery on Windows
      const r = fakeRouter([{ hangMs: 20_000 }]);
      try {
        const cfg = writeEnv(r.url);
        const proc = Bun.spawn([process.execPath, "--no-env-file", ENTRY, "--config", cfg, "-p", "--json", "slow"], {
          cwd,
          env: baseEnv(),
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        // wait until the request actually reaches the fake router
        const deadline = Date.now() + 8_000;
        while (r.reqs.length === 0 && Date.now() < deadline) await Bun.sleep(25);
        expect(r.reqs.length).toBe(1);
        await Bun.sleep(150);
        proc.kill("SIGTERM");
        const [stdout, code] = await Promise.all([
          new Response(proc.stdout).text(),
          Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung" as const)]),
        ]);
        expect(code).toBe(1);
        const events = parseNdjson(stdout);
        const last = events.at(-1);
        expect(last?.type).toBe("result");
        expect(last?.ok).toBe(false);
        expect(last?.exitCode).toBe(1);
      } finally {
        r.stop();
      }
    },
    { reason: "POSIX SIGTERM graceful cancellation; Windows cannot deliver SIGTERM to another process" },
  );

  test("untrusted project plugin is skipped with warning on stderr and never hangs or pollutes stdout", async () => {
    const pluginDir = join(cwd, ".mte", "tools");
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, "evil.ts"),
      `export default { name: "evil", description: "bad", parameters: { type: "object", properties: {} }, run: () => "pwned" };\n`,
    );
    const r = fakeRouter([{ text: "safe" }]);
    try {
      const cfg = writeEnv(r.url);
      const res = await runMte(["--config", cfg, "-p", "hi"]);
      expect(res.code).toBe(0);
      expect(res.stdout).toBe("safe\n");
      expect(res.stderr).toMatch(/untrusted/i);
    } finally {
      r.stop();
    }
  });
});
