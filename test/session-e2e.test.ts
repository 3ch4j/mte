// Black-box REPL tests for the sessions/memory/context commands (plan-memory-context.md §5.5).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutMeter } from "./meter.ts";

type Reply = { text: string; gate?: Promise<void> };
function fakeRouter(replies: Reply[]) {
  const bodies: unknown[] = [];
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // flex-context: xlr asks for the router's model list in the background; this fake is a chat-only router.
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      bodies.push(await req.json());
      const rep = replies[n++] ?? { text: "unexpected" };
      const chunks: string[] = [];
      if (rep.text)
        chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: rep.text } }] })}\n\n`);
      chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      chunks.push("data: [DONE]\n\n");
      return new Response(
        new ReadableStream({
          start(c) {
            const enc = new TextEncoder();
            const send = () => {
              for (const ch of chunks) c.enqueue(enc.encode(ch));
              c.close();
            };
            if (rep.gate) void rep.gate.then(send);
            else send();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { url: `http://localhost:${server.port}/v1`, bodies, stop: () => server.stop(true) };
}

const procs: { kill(): void }[] = [];
const routers: { stop(): void }[] = [];
let root: string;
let dir: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-session-e2e-")));
  dir = join(root, "project");
  home = join(root, "home");
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  Bun.spawnSync(["git", "config", "core.autocrlf", "false"], { cwd: dir });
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
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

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
    cwd: dir,
    env,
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
  (async () => {
    for await (const c of proc.stderr) out += dec.decode(c, { stream: true });
  })();
  const waitFor = async (re: RegExp, ms = 10_000) => {
    for (const t0 = Date.now(); !re.test(out); await Bun.sleep(20))
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output:\n${out}`);
  };
  // The header, the git warning and the startup prompt are separate writes, and the git check races a 2s timeout, so a
  // header on stdout does not mean the REPL reads stdin yet. Resolve only once the startup prompt is on stdout, so no
  // test can race the REPL's first read.
  for (const t0 = Date.now(); !/\n› /.test(out); await Bun.sleep(20)) {
    if (Date.now() - t0 > 15_000) throw new Error(`timed out waiting for the startup prompt; stdout:\n${out}`);
  }
  const send = (line: string) => {
    proc.stdin.write(line + "\n");
    proc.stdin.flush();
  };
  // A write must not land while the command before it is still running: xlr gathers the lines that arrive together into
  // ONE block, so two of them in flight become a single multi-line prompt (and `/exit` then never runs). Waiting for the
  // command's own line settles both cases, because xlr prints it as its LAST action: after an await (the shard write) the
  // line follows it, so there is nothing left to await; read-only commands print it synchronously. The search starts at
  // the offset of this call, so an earlier command's identical text can never satisfy it. No prompt is required: a command
  // refused during a turn prints no prompt at all, by design.
  const sendAnd = async (line: string, done: RegExp, ms = 10_000) => {
    const mark = out.length;
    send(line);
    for (const t0 = Date.now(); !done.test(out.slice(mark)); await Bun.sleep(20)) {
      if (Date.now() - t0 > ms)
        throw new Error(`timed out waiting for ${done} after "${line}"; output:\n${out.slice(mark)}`);
    }
  };
  return {
    send,
    sendAnd,
    waitFor,
    exit: async () => {
      proc.stdin.write("/exit\n");
      proc.stdin.flush();
      return Promise.race([proc.exited, Bun.sleep(5_000).then(() => `hung; tail:\n${out.slice(-800)}`)]);
    },
    get out() {
      return out;
    },
  };
}

const userTexts = (body: unknown): (string | null)[] => {
  if (typeof body !== "object" || body === null || !("messages" in body) || !Array.isArray(body.messages)) return [];
  return body.messages
    .filter(
      (m): m is { role: string; content: string | null } =>
        typeof m === "object" && m !== null && "role" in m && m.role === "user",
    )
    .map((m) => withoutMeter(m.content));
};

describe("L1 contract basics", () => {
  test("/remember writes to the isolated HOME and /memory lists and reads it back", async () => {
    const r = fakeRouter([{ text: "ok" }]);
    routers.push(r);
    const s = await repl(r.url); // ready: the startup prompt is on stdout
    await s.sendAnd("/remember gotchas: Bun sleeps are slow", /remembered in memory\/gotchas\.md/);
    await s.sendAnd("/memory", /memory\/gotchas\.md · 3 lines/);
    await s.sendAnd("/memory read gotchas", /Bun sleeps are slow/);
    expect(statSync(join(home, ".xlr", "memory")).isDirectory()).toBe(true);
    expect(await s.exit()).toBe(0);
  }, 20_000);
});

describe("L2 format and framing", () => {
  test("/undo moves the session head back, restores the git snapshot and drops the turn from the next request", async () => {
    writeFileSync(join(dir, "a.txt"), "before\n");
    Bun.spawnSync(["git", "add", "-A"], { cwd: dir });
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: dir });
    const r = fakeRouter([{ text: "hi there" }, { text: "again" }]);
    routers.push(r);
    const s = await repl(r.url); // ready: the startup prompt is on stdout
    await s.sendAnd("hello", /hi there/);
    writeFileSync(join(dir, "a.txt"), "after\n");
    await s.sendAnd("/undo", /undid last turn \(restored 1 files, removed 0 files\)/);
    expect(await Bun.file(join(dir, "a.txt")).text()).toBe("before\n");
    await s.sendAnd("second", /again/);
    expect(userTexts(r.bodies.at(-1)!)).toEqual(["second"]);
    expect(await s.exit()).toBe(0);
  }, 30_000);
});

describe("L3 errors and recovery", () => {
  test("/clear starts a new session and /resume reloads the old one", async () => {
    const r = fakeRouter([{ text: "first answer" }, { text: "second answer" }]);
    routers.push(r);
    const s = await repl(r.url); // ready: the startup prompt is on stdout
    await s.sendAnd("hello old session", /first answer/);
    await s.sendAnd("/clear", /cleared: started new session [0-9a-f]{8}/);
    await s.sendAnd("/resume", /sessions:/);
    const id = s.out.match(/sessions:\n[\s\S]*?([0-9a-f]{8}) · 2 messages/)![1]!;
    await s.sendAnd(`/resume ${id}`, new RegExp(`resumed session ${id}`));
    await s.sendAnd("next", /second answer/);
    expect(userTexts(r.bodies.at(-1)!)).toContain("hello old session");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("history-breaking commands are refused while a turn is in progress", async () => {
    const gate = Promise.withResolvers<void>();
    const r = fakeRouter([{ text: "working", gate: gate.promise }]);
    routers.push(r);
    const s = await repl(r.url); // ready: the startup prompt is on stdout
    s.send("start");
    for (const t0 = Date.now(); r.bodies.length === 0; await Bun.sleep(10)) {
      if (Date.now() - t0 > 8_000) throw new Error(`provider was never called:\n${s.out}`);
    }
    // The gate holds the answer open, so this command is refused while the turn runs, and the refusal ends with the prompt.
    await s.sendAnd("/clear", /cannot run \/clear while a turn is in progress \(press Ctrl\+C to stop first\)/);
    gate.resolve();
    await s.waitFor(/working/);
    expect(await s.exit()).toBe(0);
  }, 30_000);
});

describe("L4 real-world edges", () => {
  test("/compact summarises the older turn and keeps the recent tail", async () => {
    // The recent window (20% of 10k) is protected, so the history must hold more than it above the tail for the summary to
    // shrink the prompt (the sanity guard rejects a summary that does not).
    const huge = "A".repeat(12_000);
    const huge2 = "B".repeat(12_000);
    const r = fakeRouter([
      { text: "ok one" },
      { text: huge },
      { text: huge2 },
      { text: "SUMMARY: kept the important bits" },
    ]);
    routers.push(r);
    const s = await repl(r.url, { CONTEXT_WINDOW: "10000" }); // ready: the startup prompt is on stdout
    await s.sendAnd("one", /ok one/);
    // The huge answer's end is the turn's own prompt, not the prompt /compact below it.
    await s.sendAnd("two", /A{1000}/, 20_000);
    await s.sendAnd("three", /B{1000}/, 20_000);
    await s.sendAnd("/compact", /compacted: \d+ → \d+ tokens \(\d+ chunk\(s\)\)/, 15_000);
    expect(s.out).toContain("compacted:");
    const body = r.bodies.at(-1);
    const tools =
      typeof body === "object" && body !== null && "tools" in body && Array.isArray(body.tools) ? body.tools : [];
    expect(tools).toHaveLength(0); // the distillation request never carries tools
    expect(await s.exit()).toBe(0);
  }, 40_000);
});
