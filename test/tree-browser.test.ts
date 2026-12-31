// Coordinator black-box tests for interactive `/tree` branch browser (docs/plan-tree-browser.md).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildSessionContext,
  buildSessionTree,
  createSession,
  encodeProjectPath,
  loadSession,
  type SessionEntry,
} from "../src/session.ts";
import { formatTreeLine, routeBlock, routeInput } from "../src/ui.ts";
import { withoutMeter } from "./meter.ts";

type Reply = {
  text?: string;
  gate?: Promise<void>;
  usage?: Record<string, unknown>;
  status?: number;
  errorMessage?: string;
};
function fakeRouter(replies: Reply[]) {
  const bodies: unknown[] = [];
  let n = 0;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) return Response.json({ data: [] });
      bodies.push(await req.json());
      const rep = replies[n++] ?? { text: "unexpected" };
      if (rep.status) {
        return new Response(JSON.stringify({ error: { message: rep.errorMessage ?? "bad request" } }), {
          status: rep.status,
          headers: { "content-type": "application/json" },
        });
      }
      const chunks: string[] = [];
      if (rep.text)
        chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: rep.text } }] })}\n\n`);
      chunks.push(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      if (rep.usage) chunks.push(`data: ${JSON.stringify({ choices: [], usage: rep.usage })}\n\n`);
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

const plain = (s: string) => Bun.stripANSI(s);

function sessionJsonlPath() {
  const pdir = join(home, ".xlr", "sessions", encodeProjectPath(dir));
  const files = readdirSync(pdir).filter((n) => n.endsWith(".jsonl"));
  if (!files.length) throw new Error(`no session jsonl in ${pdir}`);
  return join(pdir, files[0]!);
}

const sessionJsonlLineCount = () => readFileSync(sessionJsonlPath(), "utf8").split("\n").filter(Boolean).length;

function tty(url: string, o: { cols?: number; rows?: number } = {}) {
  const cfg = join(root, "xlr.env");
  writeFileSync(cfg, `OPENAI_BASE_URL=${url}\nOPENAI_API_KEY=\nMODEL=fake-model\n`);
  const env: Record<string, string> = { NO_COLOR: "1", HOME: home, USERPROFILE: home, TERM: "xterm-256color" };
  for (const k of ["PATH", "Path", "SystemRoot", "TEMP", "TMP", "TMPDIR"]) if (process.env[k]) env[k] = process.env[k]!;
  let raw = "";
  const dec = new TextDecoder();
  const proc = Bun.spawn(
    [process.execPath, "--no-env-file", join(import.meta.dir, "..", "src", "index.ts"), "--config", cfg],
    {
      cwd: dir,
      env,
      terminal: {
        cols: o.cols ?? 160,
        rows: o.rows ?? 24,
        data(_t: unknown, d: Uint8Array) {
          raw += dec.decode(d, { stream: true });
        },
      },
    } as any,
  );
  procs.push(proc);
  const t = (proc as any).terminal as { write(s: string): void };
  const type = async (s: string) => {
    t.write(s);
    await Bun.sleep(45);
  };
  const wait = async (re: RegExp, from = 0, ms = 12_000) => {
    for (const t0 = Date.now(); !re.test(plain(raw.slice(from))); await Bun.sleep(25)) {
      if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${re}; raw:\n${plain(raw.slice(from))}`);
    }
  };
  return {
    type,
    wait,
    raw: () => raw,
    exit: async () => {
      await type("/exit\r");
      return Promise.race([proc.exited, Bun.sleep(5_000).then(() => "hung" as const)]);
    },
  };
}

const procs: { kill(): void }[] = [];
const routers: { stop(): void }[] = [];
let root: string;
let dir: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-tree-browser-")));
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
  for (const t0 = Date.now(); !/\n› /.test(out); await Bun.sleep(20)) {
    if (Date.now() - t0 > 15_000) throw new Error(`timed out waiting for startup prompt; stdout:\n${out}`);
  }
  const send = (line: string) => {
    proc.stdin.write(line + "\n");
    proc.stdin.flush();
  };
  const sendAnd = async (line: string, done: RegExp, ms = 10_000) => {
    const mark = out.length;
    send(line);
    for (const t0 = Date.now(); !done.test(out.slice(mark)); await Bun.sleep(20)) {
      if (Date.now() - t0 > ms)
        throw new Error(`timed out waiting for ${done} after "${line}"; output:\n${out.slice(mark)}`);
    }
    return out.slice(mark);
  };
  return {
    send,
    sendAnd,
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

const mkSessionHeader = (id = "root000000000000", model = "gpt-test"): Extract<SessionEntry, { type: "session" }> => ({
  id,
  parentId: null,
  ts: "2026-01-01T00:00:00.000Z",
  type: "session",
  version: 1,
  cwd: "/work",
  model,
});

describe("L1 contract basics", () => {
  test("routeInput parses /tree and /tree <id>, leaves multi-word prose as prompt/steer", () => {
    expect(routeInput("/tree", false)).toEqual({ kind: "command", name: "tree", args: "" });
    expect(routeInput("/tree abc12345", false)).toEqual({ kind: "command", name: "tree", args: "abc12345" });
    expect(routeInput("  /tree   deadbeef  ", false)).toEqual({ kind: "command", name: "tree", args: "deadbeef" });
    expect(routeInput("/tree", true)).toEqual({ kind: "command", name: "tree", args: "" });
    expect(routeInput("/tree is cool", false)).toEqual({ kind: "prompt", text: "/tree is cool" });
    expect(routeInput("/tree a b", true)).toEqual({ kind: "steer", text: "/tree a b" });
    expect(routeBlock(["/tree", "details"], false)).toEqual({ kind: "prompt", text: "/tree\ndetails" });
  });

  test("buildSessionTree builds linear and forked trees and excludes head markers", async () => {
    const store = await createSession({ cwd: dir, model: "m1", home });
    const u1 = await store.appendMessage({ role: "user", content: "first" });
    const a1 = await store.appendMessage({ role: "assistant", content: "reply one" });
    await store.moveHead(u1.id, "tree");
    const a2 = await store.appendMessage({ role: "assistant", content: "reply two" });

    const nodes = buildSessionTree(store.entries(), store.leafId());
    expect(nodes.map((n) => n.id)).toEqual([store.id, u1.id, a1.id, a2.id]);
    expect(nodes.every((n) => (n.type as string) !== "head")).toBe(true);

    const byId = new Map(nodes.map((n) => [n.id, n]));
    expect(byId.get(store.id)).toMatchObject({ depth: 0, prefix: "", isActive: true, isHead: false, children: 1 });
    expect(byId.get(u1.id)).toMatchObject({ depth: 1, prefix: "└─ ", isActive: true, isHead: false, children: 2 });
    expect(byId.get(a1.id)).toMatchObject({ depth: 2, prefix: "   ├─ ", isActive: false, isHead: false, children: 0 });
    expect(byId.get(a2.id)).toMatchObject({ depth: 2, prefix: "   └─ ", isActive: true, isHead: true, children: 0 });
  });

  test("moveHead(id, 'tree') records reason 'tree' and updates leafId and activeLineage", async () => {
    const store = await createSession({ cwd: dir, model: "m1", home });
    const u1 = await store.appendMessage({ role: "user", content: "branch a" });
    await store.appendMessage({ role: "assistant", content: "done a" });
    const h = await store.moveHead(u1.id, "tree");
    expect(h.type).toBe("head");
    if (h.type === "head") expect(h.reason).toBe("tree");
    expect(store.leafId()).toBe(u1.id);
    expect(store.activeLineage().map((e) => e.id)).toEqual([store.id, u1.id]);

    const reloaded = await loadSession(store.path);
    expect(reloaded.leafId()).toBe(u1.id);
  });

  test("buildSessionTree follows single and chained head markers passed as activeLeafId", () => {
    const entries: SessionEntry[] = [
      mkSessionHeader("s0"),
      { id: "u1", parentId: "s0", ts: "t", type: "message", message: { role: "user", content: "first" } },
      { id: "a1", parentId: "u1", ts: "t", type: "message", message: { role: "assistant", content: "old" } },
      { id: "h1", parentId: "a1", ts: "t", type: "head", targetId: "u1", reason: "tree" },
      { id: "h2", parentId: "h1", ts: "t", type: "head", targetId: "h1", reason: "undo" },
    ];
    const single = buildSessionTree(entries, "h1");
    expect(single.find((n) => n.id === "u1")).toMatchObject({ isHead: true, isActive: true });
    expect(single.find((n) => n.id === "s0")).toMatchObject({ isHead: false, isActive: true });
    expect(single.find((n) => n.id === "a1")).toMatchObject({ isHead: false, isActive: false });

    const chained = buildSessionTree(entries, "h2");
    expect(chained.find((n) => n.id === "u1")).toMatchObject({ isHead: true, isActive: true });
    expect(chained.find((n) => n.id === "s0")).toMatchObject({ isHead: false, isActive: true });
    expect(chained.find((n) => n.id === "a1")).toMatchObject({ isHead: false, isActive: false });
  });
});

describe("L2 format and framing", () => {
  test("multi-branch nesting computes box-drawing continuation bars accurately", () => {
    const entries: SessionEntry[] = [
      mkSessionHeader("s0"),
      { id: "u1", parentId: "s0", ts: "t", type: "message", message: { role: "user", content: "start" } },
      { id: "a1", parentId: "u1", ts: "t", type: "message", message: { role: "assistant", content: "left" } },
      { id: "a1_c", parentId: "a1", ts: "t", type: "message", message: { role: "user", content: "left child" } },
      { id: "a2", parentId: "u1", ts: "t", type: "message", message: { role: "assistant", content: "right" } },
      { id: "a2_c", parentId: "a2", ts: "t", type: "message", message: { role: "user", content: "right child" } },
    ];
    const nodes = buildSessionTree(entries, "a1_c");
    expect(nodes.map((n) => [n.id, n.depth, n.prefix, n.isActive, n.isHead])).toEqual([
      ["s0", 0, "", true, false],
      ["u1", 1, "└─ ", true, false],
      ["a1", 2, "   ├─ ", true, false],
      ["a1_c", 3, "   │  └─ ", true, true],
      ["a2", 2, "   └─ ", false, false],
      ["a2_c", 3, "      └─ ", false, false],
    ]);
  });

  test("labels format every entry type cleanly and truncate long previews to <= 60 chars", () => {
    const longText = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi";
    const entries: SessionEntry[] = [
      mkSessionHeader("s0000000", "claude-test"),
      {
        id: "u1000000",
        parentId: "s0000000",
        ts: "t",
        type: "message",
        message: { role: "user", content: "  hello\n\tworld  " },
      },
      { id: "u_long00", parentId: "u1000000", ts: "t", type: "message", message: { role: "user", content: longText } },
      {
        id: "a_txt000",
        parentId: "u_long00",
        ts: "t",
        type: "message",
        message: { role: "assistant", content: "answer text" },
      },
      {
        id: "a_tc1000",
        parentId: "a_txt000",
        ts: "t",
        type: "message",
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "tc1", type: "function", function: { name: "read", arguments: "{}" } }],
        },
      },
      {
        id: "a_tc2000",
        parentId: "a_tc1000",
        ts: "t",
        type: "message",
        message: {
          role: "assistant",
          content: "   ",
          tool_calls: [
            { id: "tc2", type: "function", function: { name: "read", arguments: "{}" } },
            { id: "tc3", type: "function", function: { name: "edit", arguments: "{}" } },
          ],
        },
      },
      {
        id: "t1000000",
        parentId: "a_tc2000",
        ts: "t",
        type: "message",
        message: { role: "tool", tool_call_id: "tc2", content: "file content" },
      },
      {
        id: "sys00000",
        parentId: "t1000000",
        ts: "t",
        type: "message",
        message: { role: "system", content: "note here" },
      },
      {
        id: "cp100000",
        parentId: "sys00000",
        ts: "t",
        type: "checkpoint",
        turn: 2,
        git: { head: "a".repeat(40), tree: "b".repeat(40) },
      },
      { id: "cp200000", parentId: "cp100000", ts: "t", type: "checkpoint", turn: 3 },
      {
        id: "cmp00000",
        parentId: "cp200000",
        ts: "t",
        type: "compaction",
        summary: "s",
        firstKeptEntryId: null,
        tokensBefore: 9000,
        tokensAfter: 1200,
      },
      {
        id: "tr100000",
        parentId: "cmp00000",
        ts: "t",
        type: "transcript",
        messages: [
          { role: "user", content: "a" },
          { role: "assistant", content: "b" },
        ],
        tokensBefore: 500,
        tokensAfter: 300,
      },
      {
        id: "tsk00000",
        parentId: "tr100000",
        ts: "t",
        type: "tasks",
        tasks: [
          { id: "1", title: "one", status: "done" },
          { id: "2", title: "two", status: "in_progress" },
          { id: "3", title: "three", status: "done" },
        ],
      },
    ];
    const nodes = buildSessionTree(entries, "tsk00000");
    const label = (id: string) => nodes.find((n) => n.id === id)!.label;
    expect(label("s0000000")).toBe("session (claude-test)");
    expect(label("u1000000")).toBe("user: hello world");
    expect(label("u_long00").startsWith("user: ")).toBe(true);
    expect(label("u_long00").slice("user: ".length).length).toBeLessThanOrEqual(60);
    expect(label("u_long00").endsWith("…")).toBe(true);
    expect(label("a_txt000")).toBe("assistant: answer text");
    expect(label("a_tc1000")).toBe("assistant: [1 tool call: read]");
    expect(label("a_tc2000")).toBe("assistant: [2 tool calls: read, edit]");
    expect(label("t1000000")).toBe("tool (tc2): file content");
    expect(label("sys00000")).toBe("system: note here");
    expect(label("cp100000")).toBe("checkpoint #2 (git)");
    expect(label("cp200000")).toBe("checkpoint #3");
    expect(label("cmp00000")).toBe("compaction (9000→1200 tok)");
    expect(label("tr100000")).toBe("transcript edit (2 msgs)");
    expect(label("tsk00000")).toBe("tasks (2/3)");
  });

  test("formatTreeLine renders markers, current tag, 8-char id, and strips ANSI/control chars", () => {
    const entries: SessionEntry[] = [
      mkSessionHeader("root123456789012", "m"),
      {
        id: "actv123456789012",
        parentId: "root123456789012",
        ts: "t",
        type: "message",
        message: { role: "user", content: "hi \x1b[31mred\x1b[0m\u202ebidi" },
      },
      {
        id: "head123456789012",
        parentId: "actv123456789012",
        ts: "t",
        type: "message",
        message: { role: "assistant", content: "ok" },
      },
      {
        id: "dead123456789012",
        parentId: "root123456789012",
        ts: "t",
        type: "message",
        message: { role: "user", content: "other" },
      },
    ];
    const nodes = buildSessionTree(entries, "head123456789012");
    const lines = nodes.map(formatTreeLine);
    expect(lines[0]).toBe("• root1234 session (m)");
    expect(lines[1]).toContain("├─ • actv1234 user: hi ");
    expect(lines[1]).not.toContain("\x1b");
    expect(lines[1]).not.toContain("\u202e");
    expect(lines[2]).toBe("│  └─ ● head1234 assistant: ok (current)");
    expect(lines[3]).toBe("└─ ○ dead1234 user: other");
  });

  test("empty/corrupt labels and UTF-16 surrogate pair truncation boundaries", () => {
    const fits = "a".repeat(58) + "🚀";
    const cuts = "a".repeat(58) + "🚀" + "b";
    const entries: SessionEntry[] = [
      mkSessionHeader("s0", ""),
      { id: "u_empty", parentId: "s0", ts: "t", type: "message", message: { role: "user", content: "   \n\t  " } },
      { id: "a_empty", parentId: "u_empty", ts: "t", type: "message", message: { role: "assistant", content: "  " } },
      {
        id: "t_empty",
        parentId: "a_empty",
        ts: "t",
        type: "message",
        message: { role: "tool", tool_call_id: "tc9", content: "" },
      },
      { id: "sys_empty", parentId: "t_empty", ts: "t", type: "message", message: { role: "system", content: "\t" } },
      { id: "tsk_bad", parentId: "sys_empty", ts: "t", type: "tasks", tasks: "bad" as any },
      { id: "u_fit", parentId: "tsk_bad", ts: "t", type: "message", message: { role: "user", content: fits } },
      { id: "u_cut", parentId: "u_fit", ts: "t", type: "message", message: { role: "user", content: cuts } },
    ];
    const nodes = buildSessionTree(entries, "u_cut");
    const label = (id: string) => nodes.find((n) => n.id === id)!.label;
    expect(label("s0")).toBe("session (no model)");
    expect(label("u_empty")).toBe("user: (empty)");
    expect(label("a_empty")).toBe("assistant: (empty)");
    expect(label("t_empty")).toBe("tool (tc9): (empty)");
    expect(label("sys_empty")).toBe("system: (empty)");
    expect(label("tsk_bad")).toBe("tasks (0/0)");
    expect(label("u_fit")).toBe(`user: ${fits}`);
    expect(label("u_cut")).toBe(`user: ${"a".repeat(58)}…`);
    expect(label("u_cut")).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  test("multi-root tree keeps depth-0 root child prefix free of stray continuation bars", () => {
    const entries: SessionEntry[] = [
      mkSessionHeader("r1"),
      { id: "r1_c", parentId: "r1", ts: "t", type: "message", message: { role: "user", content: "child of root 1" } },
      { id: "r2", parentId: null as any, ts: "t", type: "message", message: { role: "user", content: "root 2" } },
    ];
    const nodes = buildSessionTree(entries, "r2");
    expect(nodes.map((n) => [n.id, n.depth, n.prefix])).toEqual([
      ["r1", 0, ""],
      ["r1_c", 1, "└─ "],
      ["r2", 0, ""],
    ]);
  });
});

describe("L3 errors and recovery", () => {
  test("moveHead rejects unknown IDs and head marker targets", async () => {
    const store = await createSession({ cwd: dir, model: "m", home });
    const u1 = await store.appendMessage({ role: "user", content: "hello" });
    await store.appendMessage({ role: "assistant", content: "world" });
    const h = await store.moveHead(u1.id, "tree");
    expect(() => store.moveHead("nonexistent", "tree")).toThrow(
      'cannot move head: no entry "nonexistent" in this session',
    );
    expect(() => store.moveHead(h.id, "tree")).toThrow(`cannot move head: entry "${h.id}" is a head marker`);
  });

  test("buildSessionTree handles dangling parentId and cycles without hanging", () => {
    const entries: SessionEntry[] = [
      mkSessionHeader("s0"),
      {
        id: "orphan1",
        parentId: "missing_parent",
        ts: "t",
        type: "message",
        message: { role: "user", content: "orphan" },
      },
      { id: "cycA", parentId: "cycB", ts: "t", type: "message", message: { role: "user", content: "a" } },
      { id: "cycB", parentId: "cycA", ts: "t", type: "message", message: { role: "assistant", content: "b" } },
      { id: "h1", parentId: "s0", ts: "t", type: "head", targetId: "cycA", reason: "tree" },
    ];
    const nodes = buildSessionTree(entries);
    const ids = new Set(nodes.map((n) => n.id));
    expect(ids.has("s0")).toBe(true);
    expect(ids.has("orphan1")).toBe(true);
    expect(nodes.find((n) => n.id === "orphan1")?.depth).toBe(0);
    expect(nodes.length).toBeLessThanOrEqual(4);
  });

  test("REPL /tree reports unknown id, ambiguous prefix, and refuses while busy", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const r = fakeRouter([{ text: "reply1" }, { text: "reply2", gate }]);
    routers.push(r);
    const s = await repl(r.url);
    await s.sendAnd("first prompt", /reply1/);

    const unknown = await s.sendAnd("/tree zzzzzzzz", /tree: no entry matches "zzzzzzzz"/);
    expect(unknown).toContain('tree: no entry matches "zzzzzzzz"');

    // Deterministic ambiguous prefix check: create a session with two colliding IDs and resume it.
    const seed = await createSession({ cwd: dir, model: "fake-model", home });
    const seedLines = [
      JSON.stringify({
        id: "deadbeef11111111",
        parentId: null,
        ts: "2026-01-01T00:00:00.000Z",
        type: "session",
        version: 1,
        cwd: dir,
        model: "fake-model",
      }),
      JSON.stringify({
        id: "aaaa111100000000",
        parentId: "deadbeef11111111",
        ts: "2026-01-01T00:00:01.000Z",
        type: "message",
        message: { role: "user", content: "first" },
      }),
      JSON.stringify({
        id: "aaaa222200000000",
        parentId: "aaaa111100000000",
        ts: "2026-01-01T00:00:02.000Z",
        type: "message",
        message: { role: "assistant", content: "second" },
      }),
    ];
    writeFileSync(seed.path, seedLines.join("\n") + "\n");
    await s.sendAnd("/resume deadbeef11111111", /resumed session deadbeef/);
    const amb = await s.sendAnd("/tree aaaa", /tree: entry id "aaaa" is ambiguous \(2 matches\)/);
    expect(amb).toContain('tree: entry id "aaaa" is ambiguous (2 matches)');

    // Also test sanitization in error message
    const dirty = await s.sendAnd("/tree \x1b[31mbad", /tree: no entry matches/);
    expect(dirty).not.toContain("\x1b[31m");

    // Busy refusal
    s.send("second prompt");
    await Bun.sleep(150);
    const busyOut = await s.sendAnd("/tree", /wait for the current turn|busy|cannot/i);
    expect(busyOut).toMatch(/tree/i);
    release();
    await Bun.sleep(150);
    await s.exit();
  });
});

describe("L4 real-world edges", () => {
  test("fork via /tree, send new message, switch back restores original branch and leaves no duplicate head on no-op", async () => {
    const r = fakeRouter([{ text: "alpha-reply" }, { text: "beta-reply" }, { text: "gamma-reply" }]);
    routers.push(r);
    const s = await repl(r.url);
    await s.sendAnd("alpha question", /alpha-reply/);

    const list1 = await s.sendAnd("/tree", /switch branch with \/tree <id>/);
    const userLine = list1.split("\n").find((l) => l.includes("user: alpha question"));
    const replyLine = list1.split("\n").find((l) => l.includes("assistant: alpha-reply"));
    expect(userLine).toBeTruthy();
    expect(replyLine).toBeTruthy();
    const userId = userLine!.match(/[●•○] ([0-9a-f]{8}) /)?.[1]!;
    const replyId = replyLine!.match(/[●•○] ([0-9a-f]{8}) /)?.[1]!;

    // No-op when switching to current head appends no redundant head entry
    const linesBeforeNoop = sessionJsonlLineCount();
    const noop = await s.sendAnd(`/tree ${replyId}`, new RegExp(`already at ${replyId}`));
    expect(noop).toContain(`already at ${replyId}`);
    expect(sessionJsonlLineCount()).toBe(linesBeforeNoop);

    // Switch back to user message and fork a new reply; working-tree files stay untouched
    const keepFile = join(dir, "keep.txt");
    writeFileSync(keepFile, "keep-me\n");
    await s.sendAnd(`/tree ${userId}`, new RegExp(`switched to ${userId}`));
    expect(readFileSync(keepFile, "utf8")).toBe("keep-me\n");
    await s.sendAnd("beta question", /beta-reply/);
    expect(userTexts(r.bodies[1])).toEqual(["alpha question\n\nbeta question"]);

    const list2 = await s.sendAnd("/tree", /switch branch with \/tree <id>/);
    expect(list2).toContain("alpha-reply");
    expect(list2).toContain("beta-reply");

    // Verify branching connector appears now that two branches exist
    expect(list2).toMatch(/├─ /);
    expect(list2).toMatch(/└─ /);

    // Switch back to original alpha-reply branch
    await s.sendAnd(`/tree ${replyId}`, new RegExp(`switched to ${replyId}`));

    // Immediately verify live transcript.json matches switched branch BEFORE any new turn runs
    const sessionsDir = join(home, ".xlr", "sessions");
    const projectDirs = require("node:fs").readdirSync(sessionsDir);
    const liveDirs = require("node:fs")
      .readdirSync(join(sessionsDir, projectDirs[0]!))
      .filter((n: string) => n.endsWith(".live"));
    expect(liveDirs.length).toBeGreaterThan(0);
    const transcriptNow = JSON.parse(
      readFileSync(join(sessionsDir, projectDirs[0]!, liveDirs[0]!, "transcript.json"), "utf8"),
    );
    const contentsNow = transcriptNow.map(
      (m: { role: string; content?: string }) => `${m.role}:${withoutMeter(m.content ?? "")}`,
    );
    expect(contentsNow).toContain("assistant:alpha-reply");
    expect(contentsNow).not.toContain("assistant:beta-reply");

    await s.sendAnd("gamma question", /gamma-reply/);
    expect(userTexts(r.bodies[2])).toEqual(["alpha question", "gamma question"]);

    await s.exit();
  });

  test("switching to an assistant message with unanswered tool_calls sanitizes orphaned calls", async () => {
    const store = await createSession({ cwd: dir, model: "m", home });
    await store.appendMessage({ role: "user", content: "do work" });
    const aCall = await store.appendMessage({
      role: "assistant",
      content: "calling",
      tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }],
    });
    await store.appendMessage({ role: "tool", tool_call_id: "call_1", content: "ok" });
    await store.appendMessage({ role: "assistant", content: "all done" });

    await store.moveHead(aCall.id, "tree");
    const ctx = buildSessionContext(store.entries());
    expect(ctx.messages).toEqual([{ role: "user", content: "do work" }]);
  });

  test("switching branches restores active tasks in store, REPL /tasks, and .live/tasks.json", async () => {
    const store = await createSession({ cwd: dir, model: "m", home });
    await store.appendMessage({ role: "user", content: "start" });
    const tA = await store.appendTasks([{ id: "1", title: "branch A task", status: "in_progress" }]);
    await store.moveHead(store.entries()[1]!.id, "tree");
    const tB = await store.appendTasks([{ id: "2", title: "branch B task", status: "done" }]);

    expect(store.activeTasks().map((t) => t.title)).toEqual(["branch B task"]);
    await store.moveHead(tA.id, "tree");
    expect(store.activeTasks().map((t) => t.title)).toEqual(["branch A task"]);
    await store.moveHead(tB.id, "tree");
    expect(store.activeTasks().map((t) => t.title)).toEqual(["branch B task"]);

    // Verify REPL /tasks resyncs on /tree switch and exact ID beats prefix collision
    const r = fakeRouter([]);
    routers.push(r);
    const s = await repl(r.url);
    await s.sendAnd(`/resume ${store.id}`, new RegExp(`resumed session ${store.id.slice(0, 8)}`));
    const before = await s.sendAnd("/tasks", /branch B task/);
    expect(before).toContain("branch B task");
    await s.sendAnd(`/tree ${tA.id}`, new RegExp(`switched to ${tA.id.slice(0, 8)}`));
    const after = await s.sendAnd("/tasks", /branch A task/);
    expect(after).toContain("branch A task");
    expect(after).not.toContain("branch B task");

    const tasksMirrorPath = join(home, ".xlr", "sessions", encodeProjectPath(dir), `${store.id}.live`, "tasks.json");
    const tasksMirror = JSON.parse(readFileSync(tasksMirrorPath, "utf8")) as {
      version: number;
      tasks: { title: string }[];
    };
    expect(tasksMirror.tasks.map((t) => t.title)).toEqual(["branch A task"]);

    const seed = await createSession({ cwd: dir, model: "fake-model", home });
    writeFileSync(
      seed.path,
      [
        JSON.stringify({
          id: "abc",
          parentId: null,
          ts: "2026-01-01T00:00:00.000Z",
          type: "session",
          version: 1,
          cwd: dir,
          model: "fake-model",
        }),
        JSON.stringify({
          id: "abcdef",
          parentId: "abc",
          ts: "2026-01-01T00:00:01.000Z",
          type: "message",
          message: { role: "user", content: "child" },
        }),
      ].join("\n") + "\n",
    );
    await s.sendAnd("/resume abc", /resumed session abc/);
    const exactOut = await s.sendAnd("/tree abc", /switched to abc \(0 messages\)/);
    expect(exactOut).toContain("switched to abc (0 messages)");
    await s.exit();
  });

  test("switching branches resets tracker via seat(ctx) and clears retracted flag", async () => {
    const r = fakeRouter([
      {
        text: "turn1-ok",
        usage: {
          prompt_tokens: 50000,
          completion_tokens: 100,
          total_tokens: 50100,
          prompt_tokens_details: { cached_tokens: 25000 },
        },
      },
      { text: "turn2-ok" },
      { status: 400, errorMessage: "bad request" },
    ]);
    routers.push(r);
    const s = await repl(r.url);
    await s.sendAnd("first turn", /turn1-ok/);

    const ctxBefore = await s.sendAnd("/context", /cache: 50%/);
    expect(ctxBefore).toContain("cache: 50%");

    await s.sendAnd("second turn", /turn2-ok/);

    const list = await s.sendAnd("/tree", /switch branch with \/tree <id>/);
    const reply1Id = list
      .split("\n")
      .find((l) => l.includes("assistant: turn1-ok"))!
      .match(/[●•○] ([0-9a-f]{8}) /)?.[1]!;

    // Trigger a non-retryable 400 so xlr sets retracted = true
    await s.sendAnd("failing turn", /bad request[\s\S]*\n› /);

    // Switch directly to turn1 reply (same 2-message prefix [u1, a1] as last usage record): seat(ctx) must reset tracker
    await s.sendAnd(`/tree ${reply1Id}`, new RegExp(`switched to ${reply1Id}`));
    const ctxAfter = await s.sendAnd("/context", /context: /);
    expect(ctxAfter).not.toContain("cache: 50%");

    // Run /undo right after switching: retracted must be cleared
    const undoOut = await s.sendAnd("/undo", /undid last turn|nothing to undo/);
    expect(undoOut).toContain("undid last turn");
    expect(undoOut).not.toContain("nothing to undo");

    await s.exit();
  });

  test("interactive TTY /tree picker pre-selects current head, cancels on Esc, filters, and switches on Enter", async () => {
    const r = fakeRouter([{ text: "alpha-reply" }]);
    routers.push(r);
    const s = tty(r.url);
    await s.wait(/fake-model · /);
    await s.type("alpha question\r");
    await s.wait(/alpha-reply/);

    const mark1 = s.raw().length;
    await s.type("/tree\r");
    await s.wait(/Session tree \(\d+\) · type to filter/, mark1);
    expect(plain(s.raw().slice(mark1))).toMatch(/▸ .*?\(current\)/);

    const linesBeforeEsc = sessionJsonlLineCount();
    const markEsc = s.raw().length;
    await s.type("\x1b");
    await Bun.sleep(300);
    expect(plain(s.raw().slice(markEsc))).not.toContain("switched to");
    expect(sessionJsonlLineCount()).toBe(linesBeforeEsc);

    const mark2 = s.raw().length;
    await s.type("/tree\r");
    await s.wait(/Session tree \(\d+\) · type to filter/, mark2);
    const markFilter = s.raw().length;
    await s.type("alpha question");
    await s.wait(/Session tree \(1\//, markFilter);
    await s.type("\r");
    await s.wait(/switched to [0-9a-f]{8} \(1 messages\)/, markFilter);

    expect(await s.exit()).toBe(0);
  }, 30_000);
});
