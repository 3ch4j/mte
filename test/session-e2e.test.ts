// Black-box REPL tests for the sessions/memory/context commands (plan-memory-context.md §5.5).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Reply = { text: string; gate?: Promise<void> };
function fakeRouter(replies: Reply[]) {
  const bodies: unknown[] = [];
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      bodies.push(await req.json());
      const rep = replies[n++] ?? { text: "unexpected" };
      const chunks: string[] = [];
      if (rep.text) chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: rep.text } }] })}\n\n`);
      chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      chunks.push("data: [DONE]\n\n");
      return new Response(new ReadableStream({
        start(c) {
          const enc = new TextEncoder();
          const send = () => {
            for (const ch of chunks) c.enqueue(enc.encode(ch));
            c.close();
          };
          if (rep.gate) void rep.gate.then(send);
          else send();
        },
      }), { headers: { "content-type": "text/event-stream" } });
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
  root = realpathSync(mkdtempSync(join(tmpdir(), "mte-session-e2e-")));
  dir = join(root, "project");
  home = join(root, "home");
  mkdirSync(dir, { recursive: true });
  mkdirSync(home, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir });
  Bun.spawnSync(["git", "config", "core.autocrlf", "false"], { cwd: dir });
});
afterEach(() => {
  for (const p of procs.splice(0)) try { p.kill(); } catch {}
  for (const r of routers.splice(0)) try { r.stop(); } catch {}
  try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
});

function repl(url: string, extra: Record<string, string> = {}) {
  const cfg = join(root, "mte.env");
  writeFileSync(cfg, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\n${Object.entries(extra).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
  const env: Record<string, string> = { NO_COLOR: "1", HOME: home, USERPROFILE: home, TERM: "dumb" };
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), "--config", cfg], {
    cwd: dir, env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  procs.push(proc);
  let out = "";
  const dec = new TextDecoder();
  (async () => { for await (const c of proc.stdout) out += dec.decode(c, { stream: true }); })();
  (async () => { for await (const c of proc.stderr) out += dec.decode(c, { stream: true }); })();
  const waitFor = async (re: RegExp, ms = 10_000) => {
    for (const t0 = Date.now(); !re.test(out); await Bun.sleep(20)) if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output:\n${out}`);
  };
  return {
    send: (line: string) => { proc.stdin.write(line + "\n"); proc.stdin.flush(); },
    waitFor,
    exit: async () => {
      proc.stdin.write("/exit\n"); proc.stdin.flush();
      return Promise.race([proc.exited, Bun.sleep(5_000).then(() => `hung; tail:\n${out.slice(-800)}`)]);
    },
    get out() { return out; },
  };
}

const userTexts = (body: unknown): (string | null)[] => {
  if (typeof body !== "object" || body === null || !("messages" in body) || !Array.isArray(body.messages)) return [];
  return body.messages
    .filter((m): m is { role: string; content: string | null } => typeof m === "object" && m !== null && "role" in m && m.role === "user")
    .map((m) => m.content);
};

describe("L1 contract basics", () => {
  test("/remember writes to the isolated HOME and /memory lists and reads it back", async () => {
    const r = fakeRouter([{ text: "ok" }]);
    routers.push(r);
    const s = repl(r.url);
    await s.waitFor(/mte · /);
    s.send("/remember gotchas: Bun sleeps are slow");
    await s.waitFor(/remembered in memory\/gotchas\.md/);
    s.send("/memory");
    await s.waitFor(/memory\/gotchas\.md · 3 lines/);
    s.send("/memory read gotchas");
    await s.waitFor(/Bun sleeps are slow/);
    expect(statSync(join(home, ".mte", "memory")).isDirectory()).toBe(true);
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
    const s = repl(r.url);
    await s.waitFor(/mte · /);
    s.send("hello");
    await s.waitFor(/hi there/);
    writeFileSync(join(dir, "a.txt"), "after\n");
    s.send("/undo");
    await s.waitFor(/undid last turn \(restored 1 files, removed 0 files\)/);
    expect(await Bun.file(join(dir, "a.txt")).text()).toBe("before\n");
    s.send("second");
    await s.waitFor(/again/);
    expect(userTexts(r.bodies.at(-1)!)).toEqual(["second"]);
    expect(await s.exit()).toBe(0);
  }, 30_000);
});

describe("L3 errors and recovery", () => {
  test("/clear starts a new session and /resume reloads the old one", async () => {
    const r = fakeRouter([{ text: "first answer" }, { text: "second answer" }]);
    routers.push(r);
    const s = repl(r.url);
    await s.waitFor(/mte · /);
    s.send("hello old session");
    await s.waitFor(/first answer/);
    s.send("/clear");
    await s.waitFor(/cleared: started new session [0-9a-f]{8}/);
    s.send("/resume");
    await s.waitFor(/sessions:/);
    const id = s.out.match(/sessions:\n[\s\S]*?([0-9a-f]{8}) · 2 messages/)![1]!;
    s.send(`/resume ${id}`);
    await s.waitFor(new RegExp(`resumed session ${id}`));
    s.send("next");
    await s.waitFor(/second answer/);
    expect(userTexts(r.bodies.at(-1)!)).toContain("hello old session");
    expect(await s.exit()).toBe(0);
  }, 30_000);

  test("history-breaking commands are refused while a turn is in progress", async () => {
    const gate = Promise.withResolvers<void>();
    const r = fakeRouter([{ text: "working", gate: gate.promise }]);
    routers.push(r);
    const s = repl(r.url);
    await s.waitFor(/mte · /);
    s.send("start");
    for (const t0 = Date.now(); r.bodies.length === 0; await Bun.sleep(10)) {
      if (Date.now() - t0 > 8_000) throw new Error(`provider was never called:\n${s.out}`);
    }
    s.send("/clear");
    await s.waitFor(/cannot run \/clear while a turn is in progress \(press Ctrl\+C to stop first\)/);
    gate.resolve();
    await s.waitFor(/working/);
    expect(await s.exit()).toBe(0);
  }, 30_000);
});

describe("L4 real-world edges", () => {
  test("/compact summarises the older turn and keeps the recent tail", async () => {
    const huge = "A".repeat(12_000);
    const r = fakeRouter([{ text: "ok one" }, { text: huge }, { text: "SUMMARY: kept the important bits" }]);
    routers.push(r);
    const s = repl(r.url, { CONTEXT_WINDOW: "10000" });
    await s.waitFor(/mte · /);
    s.send("one");
    await s.waitFor(/ok one/);
    s.send("two");
    await s.waitFor(/A{1000}[\s\S]*›/, 15_000);
    s.send("/compact");
    await s.waitFor(/compacted: \d+ → \d+ tokens \(1 chunk\(s\)\)/, 15_000);
    expect(s.out).toContain("compacted:");
    const body = r.bodies.at(-1);
    const tools = typeof body === "object" && body !== null && "tools" in body && Array.isArray(body.tools) ? body.tools : [];
    expect(tools).toHaveLength(0); // the distillation request never carries tools
    expect(await s.exit()).toBe(0);
  }, 40_000);
});
