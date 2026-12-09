// End-to-end live editable transcript (plan-editable-transcript §7): the real entry point against a fake SSE router, an
// isolated HOME, and no real network. Proves the .live/ read path, the auto-approved transcript edit, the in-context meter,
// the automatic rollback with its one-turn note, and that a trim below the compaction line prevents compaction.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildSessionContext, encodeProjectPath, loadSession } from "../src/session.ts";

type Body = { messages: { role: string; content: string | null; tool_calls?: unknown[] }[]; tools?: unknown[] };
type Answer = { text?: string; tool?: { name: string; args: object }; usage?: { prompt_tokens: number; completion_tokens: number } };

let root: string;
let cwd: string;
let home: string;
const procs: { kill(): void }[] = [];
const servers: { stop(force?: boolean): void }[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "mte-etrans-")));
  cwd = join(root, "project");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
  Bun.spawnSync(["git", "init", "-q"], { cwd });
});
afterEach(() => {
  for (const p of procs.splice(0)) try { p.kill(); } catch {}
  for (const s of servers.splice(0)) try { s.stop(true); } catch {}
  try { rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch {}
});

const sse = (a: Answer) => {
  const chunks: string[] = [];
  const d = (x: object) => chunks.push(`data: ${JSON.stringify(x)}\n\n`);
  if (a.text) d({ choices: [{ index: 0, delta: { content: a.text } }] });
  if (a.tool) d({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${a.tool.name}`, type: "function", function: { name: a.tool.name, arguments: JSON.stringify(a.tool.args) } }] } }] });
  d({ choices: [{ index: 0, delta: {}, finish_reason: a.tool ? "tool_calls" : "stop" }] });
  if (a.usage) d({ choices: [], usage: a.usage });
  chunks.push("data: [DONE]\n\n");
  return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
};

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
  const cfg = join(root, "mte.env");
  writeFileSync(cfg, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\n${Object.entries(extra).map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
  const env: Record<string, string> = { NO_COLOR: "1", HOME: home, USERPROFILE: home, TERM: "dumb" };
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "index.ts"), "--config", cfg], {
    cwd, env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  procs.push(proc);
  let out = "";
  let err = "";
  const dec = new TextDecoder();
  (async () => { for await (const c of proc.stdout) out += dec.decode(c, { stream: true }); })();
  (async () => { for await (const c of proc.stderr) err += dec.decode(c, { stream: true }); })();
  const both = () => `${out}${err}`;
  for (const t0 = Date.now(); !/\n› /.test(out); await Bun.sleep(20)) {
    if (Date.now() - t0 > 15_000) throw new Error(`timed out waiting for the startup prompt; stdout:\n${out}\nstderr:\n${err}`);
  }
  const prompts = () => (out.match(/› /g) ?? []).length;
  let want = 0;
  const send = (line: string) => { want = prompts() + 1; proc.stdin.write(`${line}\n`); proc.stdin.flush(); };
  const idle = async (ms = 30_000) => {
    for (const t0 = Date.now(); prompts() < want; await Bun.sleep(20)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for the next prompt; stdout:\n${out}\nstderr:\n${err}`);
    }
  };
  const sendAnd = async (line: string, re: RegExp, ms = 30_000) => {
    const mark = both().length;
    send(line);
    for (const t0 = Date.now(); !re.test(both().slice(mark)); await Bun.sleep(20)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output:\n${both().slice(mark)}`);
    }
  };
  return {
    send, sendAnd, idle,
    get out() { return both(); },
    exit: async () => {
      send("/exit");
      return Promise.race([proc.exited, Bun.sleep(5_000).then(() => `hung; tail:\n${both().slice(-800)}`)]);
    },
  };
}

const sessionDir = () => join(home, ".mte", "sessions", encodeProjectPath(cwd));
const sessionLive = (): string => {
  const live = readdirSync(sessionDir()).filter((n) => n.endsWith(".live"));
  if (live.length !== 1) throw new Error(`expected one .live dir, got ${JSON.stringify(live)}`);
  return join(sessionDir(), live[0]!);
};

describe("L1 contract basics", () => {
  test("spilled output is readable, transcript.json edits sync and roll back with a one-turn note", async () => {
    writeFileSync(join(cwd, "big.txt"), Array.from({ length: 3000 }, (_, i) => `needle line ${i} ${"y".repeat(20)}`).join("\n"));
    let live = "";
    const { url, bodies } = serve((body, n) => {
      if (n === 1) return sse({ tool: { name: "search", args: { pattern: "needle" } } });
      const last = body.messages.at(-1);
      const content = typeof last?.content === "string" ? last.content : "";
      if (n === 2) {
        const marker = /full output: ([^\]\n]+)/.exec(content);
        if (!marker) throw new Error(`no spilled-output marker in the tool result: ${content.slice(0, 500)}`);
        live = dirname(dirname(marker[1]!)); // <live>/outputs/<file> -> <live>
        return sse({ tool: { name: "read", args: { path: marker[1]!, limit: 3 } } });
      }
      if (n === 3) {
        return sse({ tool: { name: "edit", args: { path: join(live, "transcript.json"), old_string: "hello-e2e", new_string: "edited prompt" } } });
      }
      if (n === 4) return sse({ tool: { name: "write", args: { path: join(live, "transcript.json"), content: "{ this is not json" } } });
      return sse({ text: "e2e-complete" });
    });
    const s = await repl(url);
    await s.sendAnd("hello-e2e", /e2e-complete/);
    await s.idle();
    // The spilled output was read through the .live/ allowlist, without approval.
    const readRequest = bodies[2]!;
    expect(JSON.stringify(readRequest.messages)).toContain("needle line 0");
    expect(JSON.stringify(readRequest.messages)).not.toContain("path is outside the working directory");
    // The transcript edit was auto-approved and adopted: the next request carries the edited history.
    expect(s.out).not.toContain("Allow edit:");
    expect(s.out).not.toContain("Allow write:");
    expect(s.out).toContain("synced transcript.json");
    expect(JSON.stringify(bodies[3]!.messages)).toContain("edited prompt");
    // The broken write rolled back and the next request (the last one) carries the intact history plus the note.
    expect(s.out).toContain("rolled back to last good state");
    const afterRollback = bodies[4]!;
    expect(JSON.stringify(afterRollback.messages)).toContain("edited prompt");
    const tail = afterRollback.messages.at(-1)!.content ?? "";
    expect(tail).toContain("last transcript.json edit rolled back");
    expect(tail).toContain("invalid JSON");
    // The on-disk transcript is valid again and keeps the edited turn.
    const onDisk = JSON.parse(readFileSync(join(live, "transcript.json"), "utf8")) as { role: string; content: string | null }[];
    expect(onDisk[0]).toMatchObject({ role: "user", content: "edited prompt" });
    expect(await s.exit()).toBe(0);
  }, 60_000);

  test("trimming transcript.json below the compaction line prevents an otherwise certain auto-compaction", async () => {
    const huge = "x".repeat(200_000); // ~50k estimated tokens: over the 50k window's 33.6k compaction line
    const { url, bodies } = serve((_body, n) => {
      if (n === 1) return sse({ text: huge });
      return sse({ text: `second-${n}` });
    });
    const s = await repl(url, { CONTEXT_WINDOW: "50000" });
    await s.sendAnd("one", /x{1000}/);
    await s.idle();
    const live = sessionLive();
    const file = join(live, "transcript.json");
    const msgs = JSON.parse(readFileSync(file, "utf8")) as { role: string; content: string | null }[];
    expect(msgs[1]).toMatchObject({ role: "assistant" });
    msgs[1]!.content = "TRIMMED";
    writeFileSync(file, JSON.stringify(msgs, null, 2) + "\n");
    await s.sendAnd("two", /second-\d+/, 40_000);
    await s.idle();
    expect(bodies).toHaveLength(2); // no summary request: the edit brought the turn under the line
    expect(JSON.stringify(bodies[1]!.messages)).toContain("TRIMMED");
    expect(JSON.stringify(bodies[1]!.messages)).not.toContain("x".repeat(1000));
    expect(s.out).toContain("synced transcript.json");
    expect(await s.exit()).toBe(0);
    // The idle trim was persisted as one snapshot: /resume must see "two" once, never a duplicate user turn.
    const sessionFile = readdirSync(sessionDir()).find((n) => n.endsWith(".jsonl"));
    if (!sessionFile) throw new Error("no session file");
    const ctx = buildSessionContext((await loadSession(join(sessionDir(), sessionFile))).entries());
    const users = ctx.messages.filter((m) => m.role === "user").map((m) => m.content);
    expect(users).toEqual(["one", "two"]);
    expect(JSON.stringify(ctx.messages)).toContain("TRIMMED");
  }, 60_000);
});
