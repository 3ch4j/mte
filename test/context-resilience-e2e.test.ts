// End-to-end context resilience (plan-context-resilience §7): the real entry point against a fake SSE router, an isolated
// HOME, and no real network. Each test proves one recovery path, `/context cap`, the KV-cache-friendly prefix, and the
// private `.live/` artifacts.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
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
import { join } from "node:path";
import { encodeProjectPath } from "../src/session.ts";
import { routeInput } from "../src/ui.ts";
import { lastSent, withoutMeter } from "./meter.ts";

type Body = {
  messages: {
    role: string;
    content: string | null;
    tool_calls?: unknown[];
    reasoning?: string;
    reasoning_content?: string;
  }[];
  tools?: unknown[];
};
type Answer = {
  status?: number;
  body?: string;
  text?: string;
  tool?: { name: string; args: object };
  huge?: number;
  reasoning?: string;
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens: number } };
};

const POSIX = process.platform !== "win32";
let root: string;
let cwd: string;
let home: string;
const procs: { kill(): void }[] = [];
const servers: { stop(force?: boolean): void }[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-ctxres-")));
  cwd = join(root, "project");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd });
});
afterEach(() => {
  for (const p of procs.splice(0))
    try {
      p.kill();
    } catch {}
  for (const s of servers.splice(0))
    try {
      s.stop(true);
    } catch {}
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

// One SSE reply: text (or `huge` repeated text), an optional tool call, and optional echoed reasoning fields.
const sse = (a: Answer) => {
  const chunks: string[] = [];
  const d = (x: object) => chunks.push(`data: ${JSON.stringify(x)}\n\n`);
  const text = a.text ?? (a.huge ? "x".repeat(a.huge) : "");
  if (text) d({ choices: [{ index: 0, delta: { content: text } }] });
  if (a.reasoning) d({ choices: [{ index: 0, delta: { reasoning_content: a.reasoning } }] });
  if (a.tool)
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
                function: { name: a.tool.name, arguments: JSON.stringify(a.tool.args) },
              },
            ],
          },
        },
      ],
    });
  d({ choices: [{ index: 0, delta: {}, finish_reason: a.tool ? "tool_calls" : "stop" }] });
  if (a.usage) d({ choices: [], usage: a.usage }); // a usage-only chunk carries the router's own count
  chunks.push("data: [DONE]\n\n");
  return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
};

// A fake router with a scripted handler: `handler(body, n)` decides each answer, `bodies` keeps every request.
function serve(handler: (body: Body, n: number) => Response) {
  const bodies: Body[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      const body = (await req.json()) as Body;
      bodies.push(body);
      return handler(body, bodies.length);
    },
  });
  servers.push(server);
  return { url: `http://localhost:${server.port}/v1`, bodies };
}

async function repl(url: string, extra: Record<string, string> = {}) {
  const cfg = join(root, "xlr.env");
  writeFileSync(
    cfg,
    `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\n${Object.entries(extra)
      .map(([k, v]) => `${k}=${v}`)
      .join("\n")}\n`,
  );
  const env: Record<string, string> = { NO_COLOR: "1", HOME: home, USERPROFILE: home, TERM: "dumb" };
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), "--config", cfg], {
    cwd,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  procs.push(proc);
  let out = "";
  let err = "";
  const dec = new TextDecoder();
  (async () => {
    for await (const c of proc.stdout) out += dec.decode(c, { stream: true });
  })();
  (async () => {
    for await (const c of proc.stderr) err += dec.decode(c, { stream: true });
  })();
  const both = () => `${out}${err}`;
  const waitFor = async (re: RegExp, ms = 15_000) => {
    for (const t0 = Date.now(); !re.test(both()); await Bun.sleep(20)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output:\n${both()}`);
    }
  };
  for (const t0 = Date.now(); !/\n› /.test(out); await Bun.sleep(20)) {
    if (Date.now() - t0 > 15_000) throw new Error(`timed out waiting for the startup prompt; stdout:\n${out}`);
  }
  const prompts = () => (out.match(/› /g) ?? []).length;
  let want = 0;
  const send = (line: string) => {
    want = prompts() + 1;
    proc.stdin.write(`${line}\n`);
    proc.stdin.flush();
  };
  const idle = async (ms = 20_000) => {
    for (const t0 = Date.now(); prompts() < want; await Bun.sleep(20)) {
      if (Date.now() - t0 > ms)
        throw new Error(`timed out waiting for the next prompt; stdout:\n${out}\nstderr:\n${err}`);
    }
  };
  const sendAnd = async (line: string, re: RegExp, ms = 15_000) => {
    const mark = both().length;
    send(line);
    for (const t0 = Date.now(); !re.test(both().slice(mark)); await Bun.sleep(20)) {
      if (Date.now() - t0 > ms)
        throw new Error(`timed out waiting for ${re} after "${line.slice(0, 30)}"; output:\n${both().slice(mark)}`);
    }
  };
  return {
    send,
    sendAnd,
    waitFor,
    idle,
    get out() {
      return both();
    },
    exit: async () => {
      send("/exit");
      return Promise.race([proc.exited, Bun.sleep(5_000).then(() => `hung; tail:\n${both().slice(-800)}`)]);
    },
  };
}

const liveDir = () => join(home, ".xlr", "sessions", encodeProjectPath(cwd));
const sessionLive = (): string => {
  const live = readdirSync(liveDir()).filter((n) => n.endsWith(".live"));
  if (live.length !== 1) throw new Error(`expected one .live dir, got ${JSON.stringify(live)}`);
  return join(liveDir(), live[0]!);
};
const liveArtifacts = (rel: string): string[] => {
  try {
    return readdirSync(join(sessionLive(), rel));
  } catch {
    return [];
  }
};

describe("L3 context-resilience e2e: reactive recovery", () => {
  test("HTTP 413 force-compacts, archives the old history and retries once", async () => {
    // 80k chars of answer is ~20k tokens: keepRecent (min(20k, 20% of 100k)) lands on the second answer, so the first one
    // is what the forced compaction summarizes, and the summary really shrinks the prompt.
    const huge = 80_000;
    const { url, bodies } = serve((_body, n) => {
      if (n === 1) return sse({ huge }); // turn 1: the older, summarizable answer
      if (n === 2) return sse({ huge }); // turn 2: the recent tail
      if (n === 3) return new Response("request too large", { status: 413 }); // turn 3: the router's own overflow
      if (n === 4 || n === 5) return sse({ text: `## Summary ${n}` }); // the two distillation calls
      return sse({ text: "after-overflow" });
    });
    const s = await repl(url, { CONTEXT_WINDOW: "100000" });
    await s.sendAnd("one", /x{1000}/);
    await s.sendAnd("two", /x{1000}/);
    await s.sendAnd("three", /after-overflow/, 25_000);
    expect(s.out).toContain("context overflow: compacted and retried");
    // The compaction happened before the retry, and the retried request carries the summary instead of the old turns.
    expect(bodies).toHaveLength(6);
    expect(JSON.stringify(bodies[5]!.messages)).toContain("[Context summary from earlier turns]");
    expect(lastSent(bodies[5]!.messages)).toMatchObject({ role: "user", content: "three" });
    expect(bodies[3]!.tools ?? []).toEqual([]); // the distillation request never carries tools
    expect(bodies[4]!.tools ?? []).toEqual([]);
    // The pre-compaction history is archived privately, outside the project, in the session's own `.live/archives/`.
    const archives = liveArtifacts("archives");
    expect(archives).toEqual(["compact-001.json"]);
    const file = join(sessionLive(), "archives", "compact-001.json");
    expect(JSON.parse(readFileSync(file, "utf8"))).toBeInstanceOf(Array);
    expect(readFileSync(file, "utf8")).toContain('"one"');
    if (POSIX) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(sessionLive(), "archives")).mode & 0o777).toBe(0o700);
    }
    expect(await s.exit()).toBe(0);
  }, 40_000);

  test("a second overflow in the same turn does not loop: the turn fails", async () => {
    const { url, bodies } = serve((_body, n) => {
      if (n === 1 || n === 2) return sse({ huge: 80_000 });
      if (n === 3) return new Response("request too large", { status: 413 });
      if (n === 4 || n === 5) return sse({ text: `## Summary ${n}` }); // the one allowed recovery
      if (n === 6) return new Response("request too large", { status: 413 }); // the retry fails again
      return sse({ text: "should-not-arrive" });
    });
    const s = await repl(url, { CONTEXT_WINDOW: "100000" });
    await s.sendAnd("one", /x{1000}/);
    await s.sendAnd("two", /x{1000}/);
    await s.sendAnd("three", /Error: HTTP 413/, 25_000);
    // One compaction, one retry, then the turn fails: no second compaction, no second retry.
    expect(bodies).toHaveLength(6);
    expect(s.out.match(/context overflow: compacted and retried/g) ?? []).toHaveLength(1);
    expect(s.out).not.toContain("should-not-arrive");
    expect(await s.exit()).toBe(0);
  }, 40_000);

  test("a rate-limit answer with an overflow wording never compacts", async () => {
    const { url, bodies } = serve((_body, n) => {
      if (n === 1)
        return new Response("rate limit exceeded; please reduce the length of the messages", { status: 429 });
      return sse({ text: "never" });
    });
    const s = await repl(url, { MAX_RETRIES: "0" });
    await s.sendAnd("go", /Error: HTTP 429/, 20_000);
    expect(bodies).toHaveLength(1); // no distillation request, no retry
    expect(s.out).not.toContain("compacted");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("a 400 reasoning rejection strips the echoed reasoning and retries once", async () => {
    const { url, bodies } = serve((body, n) => {
      if (n === 1) return sse({ text: "one", reasoning: "because" }); // a reasoning model's answer, echoed into history
      const clean = !JSON.stringify(body.messages).includes("reasoning_content");
      if (!clean) return new Response("thinking signature is invalid", { status: 400 });
      return sse({ text: "stripped-and-retried" });
    });
    const s = await repl(url, {});
    await s.sendAnd("one", /one\b/);
    await s.sendAnd("two", /stripped-and-retried/, 20_000);
    expect(s.out).toContain("reasoning data rejected: stripped and retried");
    expect(bodies).toHaveLength(3);
    expect(JSON.stringify(bodies[1]!.messages)).toContain("reasoning_content");
    expect(JSON.stringify(bodies[2]!.messages)).not.toContain("reasoning_content");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("an effort-validation 400 is never treated as a reasoning rejection", async () => {
    const { url, bodies } = serve((_body, n) => {
      if (n === 1) return sse({ text: "one", reasoning: "because" });
      return new Response("reasoning_effort must be one of low|medium|high", { status: 400 });
    });
    const s = await repl(url, {});
    await s.sendAnd("one", /one\b/);
    await s.sendAnd("two", /Error: HTTP 400/, 20_000);
    expect(s.out).not.toContain("reasoning data rejected");
    expect(bodies).toHaveLength(2); // no retry
    expect(await s.exit()).toBe(0);
  }, 30_000);
});

describe("L2 context-resilience e2e: spillover files and the cacheable prefix", () => {
  test("a tool result over MAX_RESULT spills to .live/outputs and the clip marker names the file", async () => {
    // `search` needs no approval and no external command, so this runs the same on every CI OS.
    writeFileSync(join(cwd, "big.log"), Array.from({ length: 40_000 }, (_, i) => `hit ${i}`).join("\n"));
    const { url, bodies } = serve((_body, n) => {
      if (n === 1) return sse({ tool: { name: "search", args: { pattern: "hit" } } });
      return sse({ text: "spilled-reply" });
    });
    const s = await repl(url, {});
    await s.sendAnd("run", /spilled-reply/, 25_000);
    const files = liveArtifacts("outputs");
    expect(files).toEqual(["t000_c0.txt"]);
    const file = join(sessionLive(), "outputs", "t000_c0.txt");
    if (POSIX) {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(sessionLive(), "outputs")).mode & 0o777).toBe(0o700);
    }
    const full = readFileSync(file, "utf8");
    expect(full.startsWith("big.log:1:hit 0\n")).toBe(true); // the whole hit list, path and line included
    expect(full.length).toBeGreaterThan(30_000);
    // The model got a clipped result that names exactly that file, never the whole list.
    const toolMessage = bodies[1]!.messages.find((m) => m.role === "tool") as { content: string };
    expect(withoutMeter(toolMessage.content).length).toBeLessThanOrEqual(30_000); // the clip cap is the result; the meter is ephemeral
    expect(toolMessage.content).toContain(`full output: ${file}`);
    expect(toolMessage.content.startsWith("big.log:1:hit 0\n")).toBe(true);
    expect(await s.exit()).toBe(0);
  }, 40_000);

  test("/context shows the active cap and cache rate, and cap <value|off|auto> changes it", async () => {
    const { url } = serve((_body, n) => {
      if (n === 1)
        return sse({
          text: "ok",
          usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 78 } },
        });
      return sse({ text: "ok" });
    });
    const s = await repl(url, { CONTEXT_WINDOW: "1000000" });
    await s.sendAnd("hi", /ok/);
    await s.sendAnd("/context", /limit: 1000000 \(env\) · cap: 200k \(default\) · cache: 78%/); // the router's cache hit rate
    await s.sendAnd("/context", /limit: 1000000 \(env\) · cap: 200k \(default\)/);
    await s.sendAnd("/context cap 300k", /context cap: 300k \(manual\)/);
    await s.sendAnd("/context", /cap: 300k \(manual\)/);
    await s.sendAnd("/context cap off", /context cap: off/);
    await s.sendAnd("/context", /cap: off/);
    await s.sendAnd("/context cap auto", /context cap: 200k \(default\)/);
    await s.sendAnd(
      "/context cap 0",
      /context: invalid cap "0" \(use a positive integer, e\.g\. 200k, or "off"\/"auto"\)/,
    );
    await s.sendAnd("/context", /cap: 200k \(default\)/); // the bad value changed nothing
    await s.sendAnd("/context cap", /context cap: 200k \(default\)/);
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("below the compaction line nothing in the history is rewritten (KV-cache-friendly prefix)", async () => {
    writeFileSync(join(cwd, "big.txt"), "y".repeat(5_000));
    const { url, bodies } = serve((_body, n) => {
      if (n === 1) return sse({ tool: { name: "read", args: { path: "big.txt" } } });
      return sse({ text: `answer-${n}` });
    });
    const s = await repl(url, { CONTEXT_WINDOW: "100000" });
    await s.sendAnd("read big", /answer-2/);
    await s.sendAnd("again", /answer-3/);
    // The second request repeats the first one byte for byte, plus the new user turn: no pruned tool result in between.
    expect(bodies).toHaveLength(3);
    // The meter rides on the last message of each request and is not part of the history; strip it before comparing.
    const history = (body: Body) =>
      JSON.stringify(
        body.messages.map((m) => ({
          ...m,
          ...(typeof m.content === "string" ? { content: withoutMeter(m.content) } : {}),
        })),
      );
    const first = history(bodies[1]!);
    const second = history(bodies[2]!);
    expect(first).not.toContain("[pruned:");
    expect(second.startsWith(first.slice(0, -1))).toBe(true); // same messages, then one more
    expect(s.out).not.toContain("pruned context");
    expect(s.out).not.toContain("compacted");
    expect(await s.exit()).toBe(0);
  }, 30_000);
});

describe("L1 context-resilience e2e: /context cap and the command grammar", () => {
  test("`/context cap <token>` is a command; anything longer stays text for the model", () => {
    expect(routeInput("/context cap", false)).toEqual({ kind: "command", name: "context", args: "cap" });
    expect(routeInput("/context cap 200k", false)).toEqual({ kind: "command", name: "context", args: "cap 200k" });
    expect(routeInput("/context cap off", false)).toEqual({ kind: "command", name: "context", args: "cap off" });
    expect(routeInput("/context cap 200k now", false)).toMatchObject({ kind: "prompt" });
    expect(routeInput("/context is full", false)).toMatchObject({ kind: "prompt" });
    expect(routeInput("/context 1m", false)).toEqual({ kind: "command", name: "context", args: "1m" });
  });
});
