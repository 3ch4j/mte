// End-to-end live editable transcript (plan-editable-transcript §7): the real entry point against a fake SSE router, an
// isolated HOME, and no real network. Proves the .live/ read path, the auto-approved transcript edit, the in-context meter,
// the automatic rollback with its one-turn note, and that a trim below the compaction line prevents compaction.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildSessionContext, encodeProjectPath, loadSession } from "../src/session.ts";

type Body = { messages: { role: string; content: string | null; tool_calls?: unknown[] }[]; tools?: unknown[] };
type Answer = {
  text?: string;
  tool?: { name: string; args: object };
  usage?: { prompt_tokens: number; completion_tokens: number };
};

let root: string;
let cwd: string;
let home: string;
const procs: { kill(): void }[] = [];
const servers: { stop(force?: boolean): void }[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-etrans-")));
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

const sse = (a: Answer) => {
  const chunks: string[] = [];
  const d = (x: object) => chunks.push(`data: ${JSON.stringify(x)}\n\n`);
  if (a.text) d({ choices: [{ index: 0, delta: { content: a.text } }] });
  if (a.tool)
    d({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: `call_${a.tool.name}`,
                type: "function",
                function: { name: a.tool.name, arguments: JSON.stringify(a.tool.args) },
              },
            ],
          },
        },
      ],
    });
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
  for (const t0 = Date.now(); !/\n› /.test(out); await Bun.sleep(20)) {
    if (Date.now() - t0 > 15_000)
      throw new Error(`timed out waiting for the startup prompt; stdout:\n${out}\nstderr:\n${err}`);
  }
  const prompts = () => (out.match(/› /g) ?? []).length;
  let want = 0;
  const send = (line: string) => {
    want = prompts() + 1;
    proc.stdin.write(`${line}\n`);
    proc.stdin.flush();
  };
  const idle = async (ms = 30_000) => {
    for (const t0 = Date.now(); prompts() < want; await Bun.sleep(20)) {
      if (Date.now() - t0 > ms)
        throw new Error(`timed out waiting for the next prompt; stdout:\n${out}\nstderr:\n${err}`);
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
    send,
    sendAnd,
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

const sessionDir = () => join(home, ".xlr", "sessions", encodeProjectPath(cwd));
const sessionLive = (): string => {
  const live = readdirSync(sessionDir()).filter((n) => n.endsWith(".live"));
  if (live.length !== 1) throw new Error(`expected one .live dir, got ${JSON.stringify(live)}`);
  return join(sessionDir(), live[0]!);
};

describe("L1 contract basics", () => {
  test("spilled output is readable, transcript.json edits sync and roll back with a one-turn note", async () => {
    writeFileSync(
      join(cwd, "big.txt"),
      Array.from({ length: 3000 }, (_, i) => `needle line ${i} ${"y".repeat(20)}`).join("\n"),
    );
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
        return sse({
          tool: {
            name: "edit",
            args: { path: join(live, "transcript.json"), old_string: "hello-e2e", new_string: "edited prompt" },
          },
        });
      }
      if (n === 4)
        return sse({
          tool: { name: "write", args: { path: join(live, "transcript.json"), content: "{ this is not json" } },
        });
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
    const onDisk = JSON.parse(readFileSync(join(live, "transcript.json"), "utf8")) as {
      role: string;
      content: string | null;
    }[];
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

describe("L4 real-world edges", () => {
  // Several tool calls in one reply (the edit that changes transcript.json, then a slow shell that opens a steer window).
  const sseCalls = (calls: { name: string; args: object }[]) => {
    const chunks: string[] = [];
    const d = (x: object) => chunks.push(`data: ${JSON.stringify(x)}\n\n`);
    d({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: calls.map((c, i) => ({
              index: i,
              id: `call_${i}_${c.name}`,
              type: "function",
              function: { name: c.name, arguments: JSON.stringify(c.args) },
            })),
          },
        },
      ],
    });
    d({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
    chunks.push("data: [DONE]\n\n");
    return new Response(chunks.join(""), { headers: { "content-type": "text/event-stream" } });
  };
  const oneSessionFile = () => {
    const file = readdirSync(sessionDir()).find((n) => n.endsWith(".jsonl"));
    if (!file) throw new Error("no session file");
    return join(sessionDir(), file);
  };
  const sessionId = (file: string) => {
    const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0] ?? "") as { id?: unknown };
    if (typeof header.id !== "string") throw new Error("no session id");
    return header.id;
  };

  test("/undo after an idle transcript.json edit drops the new prompt with the turn", async () => {
    const { url } = serve((_body, n) => sse({ text: n === 1 ? "answer-one" : "answer-two" }));
    const s = await repl(url);
    await s.sendAnd("one", /answer-one/);
    await s.idle();
    const file = join(sessionLive(), "transcript.json");
    const msgs = JSON.parse(readFileSync(file, "utf8")) as { role: string; content: string | null }[];
    msgs[0] = { role: "user", content: "edited-one" }; // a hand edit while idle
    writeFileSync(file, JSON.stringify(msgs, null, 2) + "\n");
    await s.sendAnd("turn-2", /answer-two/);
    await s.idle();
    expect(s.out).toContain("synced transcript.json");
    await s.sendAnd("/undo", /undid last turn/);
    await s.idle();
    // The snapshot the edit adopted must not hold the unanswered prompt, or /undo would restore it with the turn.
    const ctx = buildSessionContext((await loadSession(oneSessionFile())).entries());
    expect(ctx.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["edited-one"]);
    expect(JSON.stringify(ctx.messages)).not.toContain("turn-2");
    expect(await s.exit()).toBe(0);
  }, 60_000);

  test("auto-compaction after an idle transcript.json edit is not overwritten by a stale snapshot on /resume", async () => {
    // A valid hand edit that by itself pushes the next turn over the compaction line: the edit is adopted before the
    // compaction decision, so a snapshot taken before the compaction must not land after it in session.jsonl.
    const fabricated: { role: string; content: string }[] = [];
    for (let i = 0; i < 30; i++) {
      fabricated.push({ role: "user", content: `u${i}` });
      fabricated.push({ role: "assistant", content: `FABRIC-${i} ${"y".repeat(2000)}` }); // ~500 tokens each: ~15k total
    }
    let normal = 0;
    const { url } = serve((body) => {
      const sys = body.messages[0];
      if (sys?.role === "system" && typeof sys.content === "string" && sys.content.startsWith("Compress"))
        return sse({ text: "SUMMARY-MARKER" });
      normal++;
      return sse({ text: normal === 1 ? "answer-one" : normal === 2 ? "answer-two" : `post-${normal}` });
    });
    const s = await repl(url, { CONTEXT_WINDOW: "30000" });
    await s.sendAnd("one", /answer-one/);
    await s.idle();
    writeFileSync(join(sessionLive(), "transcript.json"), JSON.stringify(fabricated, null, 2) + "\n");
    await s.sendAnd("two", /answer-two/, 60_000);
    await s.idle();
    expect(s.out).toContain("compacted context");
    expect(s.out).not.toContain("kept original history");
    const file = oneSessionFile();
    const id = sessionId(file);
    await s.sendAnd(`/resume ${id}`, /resumed session/, 40_000);
    await s.idle();
    // The compaction is the active base: the stale pre-compaction snapshot must not be resurrected after it.
    const ctx = buildSessionContext((await loadSession(file)).entries());
    expect(ctx.latestSummary).toContain("SUMMARY-MARKER");
    expect(JSON.stringify(ctx.messages)).not.toContain("FABRIC-0");
    const live = readFileSync(join(sessionLive(), "transcript.json"), "utf8");
    expect(live).toContain("Context summary from earlier turns");
    expect(live).not.toContain("FABRIC-0");
    expect(await s.exit()).toBe(0);
  }, 120_000);

  test("a steer retracted before the model answers is not resurrected from a mid-turn transcript.json edit", async () => {
    let live = "";
    const { url } = serve((_body, n) => {
      if (n === 1) {
        return sseCalls([
          { name: "edit", args: { path: join(live, "transcript.json"), old_string: "one", new_string: "one-edited" } },
          { name: "shell", args: { command: 'bun -e "await Bun.sleep(3000)"' } },
        ]);
      }
      return new Response("boom", { status: 500 });
    });
    const s = await repl(url);
    live = sessionLive();
    await s.sendAnd("one", /Allow shell:/, 30_000);
    s.send("y");
    s.send("STRANDED-STEER"); // read as a steer while the approved shell sleeps
    await s.idle(60_000); // the shell ends, the steer enters the history, the next request fails, the run ends
    expect(s.out).toContain("↳ steer: STRANDED-STEER");
    expect(s.out).toContain("HTTP 500");
    const file = oneSessionFile();
    const id = sessionId(file);
    s.send(`/resume ${id}`);
    await s.idle(40_000);
    expect(s.out).toContain("resumed session");
    // The mid-turn edit was adopted, but the not-yet-answered steer it swallowed must not be in the snapshot.
    const ctx = buildSessionContext((await loadSession(file)).entries());
    expect(JSON.stringify(ctx.messages)).toContain("one-edited");
    expect(JSON.stringify(ctx.messages)).not.toContain("STRANDED-STEER");
    expect(readFileSync(join(sessionLive(), "transcript.json"), "utf8")).not.toContain("STRANDED-STEER");
    expect(await s.exit()).toBe(0);
  }, 120_000);
});
