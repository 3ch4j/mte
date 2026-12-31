// Implementer regression suite for the Round 1 blocking findings on feat/memory-context (PR #39). One test per root
// cause, graded L1–L4 like the coordinator suites. Provider calls are scripted fakes except in the two REPL tests,
// which spawn the real entry point against a fake SSE router.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, createAgent } from "../src/agent.ts";
import { listShards, memoryDir, readMemoryIndex, readShard } from "../src/memory.ts";
import type { AssistantMessage, Message, Provider, ToolCall, Usage } from "../src/provider.ts";
import { buildSessionContext, encodeProjectPath, restoreGitSnapshot, type SessionEntry } from "../src/session.ts";
import type { Tool } from "../src/tools/index.ts";
import { testOn } from "./platform.ts";

const POSIX = process.platform !== "win32";
let root: string;
let cwd: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-pr39-")));
  cwd = join(root, "project");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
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

const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });

// ---------- agent harness (no subprocess) ----------
type Reply = { content?: string | null; calls?: ToolCall[]; usage?: Usage };
function scripted(replies: Reply[]): Provider {
  return async function* () {
    const r = replies.shift();
    if (!r) throw new Error("unexpected provider call");
    if (r.content) yield { type: "text", delta: r.content };
    yield {
      type: "done",
      message: {
        role: "assistant",
        content: r.content ?? (r.calls?.length ? null : ""),
        ...(r.calls?.length && { tool_calls: r.calls }),
      } as AssistantMessage,
      finishReason: r.calls?.length ? "tool_calls" : "stop",
      ...(r.usage && { usage: r.usage }),
    };
  };
}
const echo: Tool = {
  name: "echo",
  description: "echo text",
  parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  async run(args) {
    return `echo:${String(args.text)}`;
  },
};
const echoCall = (id: string, text: string): ToolCall => ({
  id,
  type: "function",
  function: { name: "echo", arguments: JSON.stringify({ text }) },
});

function makeAgent(provider: Provider, onMessage?: (m: Message) => void) {
  const events: AgentEvent[] = [];
  const agent = createAgent({
    provider,
    tools: [echo],
    cwd,
    approve: async () => "yes",
    onEvent: (e) => events.push(e),
    ...(onMessage && { onMessage }),
  });
  return { agent, events };
}

// ---------- REPL harness (real entry point, fake SSE router) ----------
const procs: { kill(): void }[] = [];
const routers: { stop(): void }[] = [];
type Answer = { status?: number; text?: string; usage?: Usage; calls?: ToolCall[] };
function fakeRouter(answers: Answer[]) {
  const bodies: unknown[] = [];
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      // flex-context: xlr asks for the router's model list in the background; this fake is a chat-only router.
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      bodies.push(await req.json());
      const a = answers[n++] ?? { status: 500 };
      if (a.status && a.status !== 200) return new Response("boom", { status: a.status });
      const chunks: string[] = [];
      if (a.text) chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: a.text } }] })}\n\n`);
      if (a.calls) {
        const calls = a.calls.map((c, index) => ({ index, id: c.id, type: "function", function: c.function }));
        chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: calls } }] })}\n\n`);
      }
      const reason = a.calls ? "tool_calls" : "stop";
      chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`);
      if (a.usage) chunks.push(`data: ${JSON.stringify({ choices: [], usage: a.usage })}\n\n`);
      chunks.push("data: [DONE]\n\n");
      return new Response(
        new ReadableStream({
          start(c) {
            const enc = new TextEncoder();
            for (const ch of chunks) c.enqueue(enc.encode(ch));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  routers.push(server);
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
  // Two buffers: an error line goes to stderr while the prompt and sections go to stdout, and the streams interleave in no
  // fixed order, so a regex naming both is matched against them joined; `idle()` waits on stdout alone, because that is
  // where the end handler prints the prompt again after the run's pending session writes are flushed.
  const waitFor = async (re: RegExp, ms = 15_000) => {
    const both = () => `${out}${err}`;
    for (const t0 = Date.now(); !re.test(both()); await Bun.sleep(20)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; output:\n${both()}`);
    }
  };
  const prompts = () => (out.match(/› /g) ?? []).length;
  let want = 0; // prompts `out` must hold before the run started by the last send() is over
  const idle = async (ms = 15_000) => {
    for (const t0 = Date.now(); prompts() < want; await Bun.sleep(20)) {
      if (Date.now() - t0 > ms)
        throw new Error(`timed out waiting for the next prompt; stdout:\n${out}\nstderr:\n${err}`);
    }
  };
  // The header, the git warning and the startup prompt are three separate writes, and the git check races a 2s timeout,
  // so a header on stdout does NOT mean the REPL reads stdin yet. Resolve only once the startup prompt is on stdout:
  // send()/idle() count prompts, and an early send() would let idle() catch the startup prompt and return before the
  // turn's own answer. The gate is the same counter idle() reads, so it cannot pass on a prompt idle() would still wait for.
  for (const t0 = Date.now(); prompts() === 0; await Bun.sleep(20)) {
    if (Date.now() - t0 > 15_000)
      throw new Error(`timed out waiting for the startup prompt; stdout:\n${out}\nstderr:\n${err}`);
  }
  return {
    send: (line: string) => {
      want = prompts() + 1;
      proc.stdin.write(line + "\n");
      proc.stdin.flush();
    },
    waitFor,
    idle,
    exit: async () => {
      proc.stdin.write("/exit\n");
      proc.stdin.flush();
      return Promise.race([proc.exited, Bun.sleep(5_000).then(() => `hung; tail:\n${out.slice(-800)}`)]);
    },
    get out() {
      return `${out}${err}`;
    },
  };
}

// The session file for the isolated HOME; the only project in it.
function sessionFiles(): string[] {
  const dir = join(home, ".xlr", "sessions", encodeProjectPath(cwd));
  try {
    return readdirSync(dir)
      .filter((n) => n.endsWith(".jsonl"))
      .map((n) => join(dir, n));
  } catch {
    return [];
  }
}
function entries(type: SessionEntry["type"]): SessionEntry[] {
  const file = sessionFiles()[0];
  if (!file) return [];
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  return lines.map((l) => JSON.parse(l) as SessionEntry).filter((e) => e.type === type);
}

describe("L1 contract basics", () => {
  test("B1: a compaction appended after the kept message still replays that message on resume", () => {
    const ts = new Date(2026, 11, 5, 12, 0, 0).toISOString();
    const entries: SessionEntry[] = [
      { id: "h", parentId: null, ts, type: "session", version: 1, cwd, model: "m" },
      { id: "u1", parentId: "h", ts, type: "message", message: user("old question") },
      { id: "a1", parentId: "u1", ts, type: "message", message: assistant("old answer") },
      { id: "u2", parentId: "a1", ts, type: "message", message: user("kept question") },
      // The writer appends the compaction node AFTER the messages it keeps: firstKeptEntryId points backwards.
      {
        id: "c1",
        parentId: "u2",
        ts,
        type: "compaction",
        summary: "S",
        firstKeptEntryId: "u2",
        tokensBefore: 100,
        tokensAfter: 20,
      },
    ];
    const ctx = buildSessionContext(entries);
    expect(ctx.messages).toHaveLength(1);
    expect(ctx.messages[0]!.role).toBe("user");
    expect(ctx.messages[0]!.content).toContain("[Context summary from earlier turns]");
    expect(ctx.messages[0]!.content).toContain("kept question");
    expect(ctx.latestSummary).toBe("S");
  });
});

describe("L2 format and framing", () => {
  test("B2: a steer merged into an unanswered user turn is persisted once, as the text the router received", async () => {
    // Turn 1 replies EMPTY, so the user turn stays unanswered and the queued steer joins it ("A" -> "A\n\nB"). The next
    // reply commits both texts; the session must hold the merged object once, never the transient "A" as well.
    let call = 0;
    const gate = Promise.withResolvers<void>();
    const provider: Provider = async function* () {
      call++;
      if (call === 1) {
        yield { type: "text", delta: "" };
        yield { type: "done", message: { role: "assistant", content: "" }, finishReason: "stop" };
        await gate.promise; // the steer lands while this turn is still running
        return;
      }
      yield { type: "text", delta: "answer" };
      yield { type: "done", message: { role: "assistant", content: "answer" }, finishReason: "stop" };
    };
    const persisted: Message[] = [];
    const { agent } = makeAgent(provider, (m) => {
      persisted.push(m);
    });
    const run = agent.prompt("A");
    while (call === 0) await Bun.sleep(0);
    agent.steer("B");
    gate.resolve();
    await run;
    expect(persisted.filter((m) => m.role === "user")).toHaveLength(1);
    expect(persisted[0]!.content).toBe("A\n\nB");
    // The empty reply is not stored (history never keeps an empty assistant), the answered turn is.
    expect(persisted.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(agent.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(agent.messages[0]!.content).toBe("A\n\nB");
  });
});

describe("L3 errors and recovery", () => {
  test("B2: a prompt that fails before any reply persists nothing", async () => {
    const persisted: Message[] = [];
    const provider: Provider = async function* () {
      throw new Error("connect ECONNREFUSED");
    };
    const { agent, events } = makeAgent(provider, (m) => {
      persisted.push(m);
    });
    await agent.prompt("hi");
    expect(persisted).toEqual([]);
    expect(events.filter((e) => e.type === "error")).toHaveLength(1);
    expect(agent.messages).toEqual([]);
  });

  test("B2: a result the backfill creates is persisted with the assistant call", async () => {
    // A tool_call without a `function` object makes execute() throw (a broken router reply). The assistant call is already
    // in the history, so the backfill must add its error result AND send it to the session: an assistant(tool_calls) with
    // no stored result is unsendable after a resume.
    const broken = { id: "c1", type: "function" } as unknown as ToolCall;
    const provider: Provider = async function* () {
      yield {
        type: "done",
        message: { role: "assistant", content: null, tool_calls: [broken] } as AssistantMessage,
        finishReason: "tool_calls",
      };
    };
    const persisted: Message[] = [];
    const { agent, events } = makeAgent(provider, (m) => {
      persisted.push(m);
    });
    await agent.prompt("go");
    expect(events.some((e) => e.type === "error")).toBe(true);
    expect(persisted.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(persisted[2]).toMatchObject({
      role: "tool",
      tool_call_id: "c1",
      content: expect.stringContaining("the run failed"),
    });
    expect(agent.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  });

  test('B5: an unborn HEAD captured as "" refuses to restore after an outside commit', async () => {
    Bun.spawnSync(["git", "init", "-q"], { cwd });
    Bun.spawnSync(["git", "config", "core.autocrlf", "false"], { cwd });
    writeFileSync(join(cwd, "a.txt"), "before\n");
    const snapshot = { head: "", tree: "" }; // captureGitSnapshot on an unborn HEAD
    Bun.spawnSync(["git", "add", "-A"], { cwd });
    Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "outside"], { cwd });
    const r = await restoreGitSnapshot(cwd, snapshot);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain("git HEAD changed since checkpoint");
    expect(await Bun.file(join(cwd, "a.txt")).text()).toBe("before\n");
  });

  testOn(
    ["linux", "darwin"],
    "B6: a dangling symlink in the memory directory is refused for reads and writes",
    async () => {
      const dir = memoryDir(cwd, home);
      mkdirSync(dir, { recursive: true });
      symlinkSync(join(root, "missing-target.md"), join(dir, "decisions.md"));
      await expect(readShard(cwd, "decisions", { home })).rejects.toThrow(/unresolvable link/);
      await expect(readMemoryIndex(cwd, { home })).resolves.toBeUndefined(); // index.md itself is not a link
      // listShards skips a shard that cannot be resolved instead of failing the whole listing
      expect(await listShards(cwd, { home })).toEqual([]);
    },
    { reason: "dangling file symlink shard; Windows file symlinks may need privilege" },
  );
});

describe("L4 real-world edges", () => {
  test("B2: a failed turn leaves no checkpoint, so /undo says nothing to undo and keeps an older turn intact", async () => {
    const r = fakeRouter([{ text: "first answer" }, { status: 500 }, { text: "second answer" }]);
    const s = await repl(r.url); // ready: the startup prompt is on stdout
    s.send("hello");
    await s.idle(); // the run is over: every append of the turn (checkpoint, user, assistant) is on disk
    expect(s.out).toContain("first answer");
    expect(entries("checkpoint")).toHaveLength(1);

    s.send("will fail");
    await s.idle(); // the run is over: `end` flushed the session writes before it printed the prompt again
    expect(s.out).toContain("Error: HTTP 500");
    expect(entries("checkpoint")).toHaveLength(1); // the failed turn persisted no checkpoint of its own
    expect(entries("message").map((e) => (e as Extract<SessionEntry, { type: "message" }>).message.role)).toEqual([
      "user",
      "assistant",
    ]);

    s.send("/undo");
    await s.idle();
    expect(s.out).toContain("nothing to undo");
    expect(entries("checkpoint")).toHaveLength(1); // the first turn's checkpoint is untouched

    s.send("/undo"); // the flag is gone: this one undoes the successful first turn
    await s.idle();
    expect(s.out).toContain("undid last turn");
    expect(entries("checkpoint")).toHaveLength(1); // a head entry, not a new checkpoint
    expect(await s.exit()).toBe(0);
  }, 40_000);

  test("B4: the router's own usage drives compaction at the effective limit, and nothing is pruned below it", async () => {
    // Contract update (plan-context-resilience §1): the 60% in-place prune is gone, so the prefix stays identical for the
    // router's cache. At 64% of a 10k window nothing is rewritten at all; a later turn that pushes the ROUTER's own count over
    // 80% (8000, the effective compact limit) compacts exactly once.
    writeFileSync(join(cwd, "big.txt"), "y".repeat(16_000));
    const read: ToolCall = {
      id: "c1",
      type: "function",
      function: { name: "read", arguments: JSON.stringify({ path: "big.txt" }) },
    };
    const r = fakeRouter([
      { calls: [read], usage: { prompt_tokens: 3000, completion_tokens: 10 } },
      { text: "two", usage: { prompt_tokens: 6400, completion_tokens: 10 } }, // 64%: below the 80% line
      { text: "## Goal & Invariants\n- read big.txt" }, // the compaction call
      { text: "three" },
      { text: "four" },
    ]);
    const s = await repl(r.url, { CONTEXT_WINDOW: "10000" }); // ready: the startup prompt is on stdout
    s.send("go");
    await s.idle();
    expect(s.out).toContain("two");
    expect(s.out).not.toContain("pruned context"); // below the compaction line the history is never rewritten
    s.send("X".repeat(9000));
    await s.idle(20_000);
    expect(s.out).toMatch(/compacted context: \d+ → \d+ tokens/);
    expect(s.out).not.toContain("pruned context");
    expect(s.out).toContain("three");
    s.send("next");
    await s.idle();
    expect(s.out).toContain("four");
    expect(s.out).not.toMatch(/context fallback/); // the summary really shrank the prompt
    expect(JSON.stringify(r.bodies.at(-1))).toContain("[Context summary from earlier turns]");
    expect(await s.exit()).toBe(0);
  }, 40_000);

  test("B3: an emergency fallback is applied, not swallowed", async () => {
    // >80% usage reported while the local estimate is smaller (the router's own count triggers compaction), and the
    // distillation request 500s. The second user turn alone is over keepRecent, so there IS something to compact and only
    // the fallback path can bring the prompt back under the window.
    const hot: Usage = { prompt_tokens: 9000, completion_tokens: 10 };
    const r = fakeRouter([{ text: "ok one", usage: hot }, { status: 500 }, { text: "ok two" }]);
    const s = await repl(r.url, { CONTEXT_WINDOW: "10000" }); // ready: the startup prompt is on stdout
    s.send("one");
    await s.idle();
    expect(s.out).toContain("ok one");
    s.send("X".repeat(9000));
    await s.idle(20_000);
    expect(s.out).toMatch(/context fallback: \d+ → \d+ tokens — compaction failed \(HTTP 500: boom\)/);
    expect(s.out).toContain("ok two");
    expect(await s.exit()).toBe(0);
  }, 40_000);
});
