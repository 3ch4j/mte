// Black-box tests for the live editable transcript (docs/plan-editable-transcript.md §3, §7): validation, sync/rollback,
// the .live/ read & write allowlist, the session snapshot, the ephemeral meter and the auto-approval bypass.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, type Approval, createAgent } from "../src/agent.ts";
import type { AssistantMessage, Message, Provider, ToolCall } from "../src/provider.ts";
import { buildSessionContext, createSession, formatCompactionMessage } from "../src/session.ts";
import { realTargetIn } from "../src/tools/guard.ts";
import { tools } from "../src/tools/index.ts";
import { createTranscriptSync, createTranscriptWriter, validateTranscript } from "../src/transcript.ts";
import { testOn } from "./platform.ts";

const POSIX = process.platform !== "win32";
let root: string;
let cwd: string;
let home: string;
let live: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-transcript-")));
  cwd = join(root, "project");
  home = join(root, "home");
  live = join(home, ".xlr", "sessions", "proj", "s1.live");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
});
afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

const tool = (name: string) => {
  const t = tools.find((t) => t.name === name);
  if (!t) throw new Error(`tool ${name} not registered`);
  return t;
};
type Ctx = { protectedPaths?: string[]; allowedReadDirs?: string[]; allowedWritePaths?: string[] };
const runTool = (name: string, args: Record<string, unknown>, extra: Ctx = {}) =>
  tool(name).run(args, { cwd, signal: new AbortController().signal, ...extra });
const fail = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected rejection");
    },
    (e: Error) => e,
  );

const history = (): Message[] => [
  { role: "user", content: "hello" },
  {
    role: "assistant",
    content: null,
    tool_calls: [
      {
        id: "c1",
        type: "function",
        function: { name: "read", arguments: '{"path":"a.txt"}' },
        extra_content: { signature: "sig-1" },
      },
    ],
    reasoning: "think",
    reasoning_content: "deep think",
    reasoning_details: [{ type: "reasoning.text", text: "opaque", index: 0 }],
  },
  { role: "tool", tool_call_id: "c1", content: "file body" },
  { role: "assistant", content: "done" },
];
const texts = (messages: readonly Message[]) =>
  messages.map((m) => (m.role === "assistant" ? (m.content ?? "") : m.content));

// A scripted provider: one reply per call, and every request's `sent` array kept for assertions.
type Reply = { content?: string | null; calls?: ToolCall[] };
function scripted(replies: Reply[], sent: Message[][] = []): Provider {
  return async function* (messages) {
    sent.push(messages);
    const r = replies.shift();
    if (!r) throw new Error("unexpected provider call");
    const message: AssistantMessage = {
      role: "assistant",
      content: r.content ?? (r.calls?.length ? null : ""),
      ...(r.calls?.length && { tool_calls: r.calls }),
    };
    yield { type: "done", message, finishReason: r.calls?.length ? "tool_calls" : "stop" };
  };
}
const emit = (events: AgentEvent[]) => (e: AgentEvent) => {
  events.push(e);
};

describe("L1 contract basics", () => {
  test("validateTranscript accepts a full history and preserves the opaque reasoning fields verbatim", () => {
    const raw = history();
    const v = validateTranscript(raw);
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    expect(v.messages).toEqual(raw);
    expect(v.messages[1]).toBe(raw[1] as Message); // returned as parsed, nothing rebuilt
    const assistant = v.messages[1];
    if (assistant?.role !== "assistant") throw new Error("expected the assistant message");
    expect(assistant.reasoning).toBe("think");
    expect(assistant.reasoning_content).toBe("deep think");
    expect(assistant.reasoning_details).toEqual([{ type: "reasoning.text", text: "opaque", index: 0 }]);
    expect(assistant.tool_calls?.[0]?.extra_content).toEqual({ signature: "sig-1" });
  });

  test("syncOut writes transcript.json and transcript.last_good.json atomically, private on POSIX", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut(history());
    const text = JSON.stringify(history(), null, 2) + "\n";
    expect(readFileSync(sync.transcriptPath, "utf8")).toBe(text);
    expect(readFileSync(sync.lastGoodPath, "utf8")).toBe(text);
    if (POSIX) {
      expect(statSync(live).mode & 0o777).toBe(0o700);
      expect(statSync(sync.transcriptPath).mode & 0o777).toBe(0o600);
      expect(statSync(sync.lastGoodPath).mode & 0o777).toBe(0o600);
    }
  });

  test("syncIn adopts a valid edit and refreshes the last-good snapshot", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut([{ role: "user", content: "hello" }]);
    const edited = JSON.stringify([{ role: "user", content: "edited by hand" }], null, 2) + "\n";
    writeFileSync(sync.transcriptPath, edited);
    const res = await sync.syncIn([{ role: "user", content: "hello" }]);
    expect(res.status).toBe("updated");
    if (res.status !== "updated") return;
    expect(texts(res.messages)).toEqual(["edited by hand"]);
    expect(JSON.parse(readFileSync(sync.lastGoodPath, "utf8"))).toEqual([{ role: "user", content: "edited by hand" }]);
  });

  test("read may enter the session's .live/ but edit/write stay on the exact transcript.json", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut([{ role: "user", content: "hello" }]);
    const outputs = join(live, "outputs");
    mkdirSync(outputs, { recursive: true });
    writeFileSync(join(outputs, "t000_c0.txt"), "full tool output");
    expect(await runTool("read", { path: join(live, "transcript.json") }, { allowedReadDirs: [live] })).toContain(
      "hello",
    );
    expect(await runTool("read", { path: join(outputs, "t000_c0.txt") }, { allowedReadDirs: [live] })).toBe(
      "full tool output",
    );
    expect(await runTool("read", { path: sync.lastGoodPath }, { allowedReadDirs: [live] })).toContain("hello");
    const allowedWritePaths = [sync.transcriptPath];
    await runTool(
      "edit",
      { path: sync.transcriptPath, old_string: "hello", new_string: "hello there" },
      { allowedWritePaths },
    );
    expect(readFileSync(sync.transcriptPath, "utf8")).toContain("hello there");
    await runTool("write", { path: sync.transcriptPath, content: "[]\n" }, { allowedWritePaths });
    expect(readFileSync(sync.transcriptPath, "utf8")).toBe("[]\n");
  });

  test("the ephemeral meter rides on a copy of the last sent message and never enters agent.messages", async () => {
    const sent: Message[][] = [];
    const events: AgentEvent[] = [];
    const agent = createAgent({
      provider: scripted([{ content: "answer" }], sent),
      tools: [],
      cwd,
      approve: async () => "no",
      onEvent: emit(events),
      formatContextMeter: () => "[context: 1k/8k (12%)]",
    });
    await agent.prompt("hi");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(1);
    expect(sent[0]![0]).toMatchObject({ role: "user", content: "hi\n\n[context: 1k/8k (12%)]" });
    expect(agent.messages[0]).toEqual({ role: "user", content: "hi" });
    expect(agent.messages[1]).toEqual({ role: "assistant", content: "answer" });
    expect(JSON.stringify(agent.messages)).not.toContain("[context:");
  });

  test("a transcript session entry is the base snapshot, and /undo returns to before the turn", async () => {
    const store = await createSession({ cwd, model: "fake", home });
    await store.appendCheckpoint(1);
    await store.appendMessage({ role: "user", content: "old" });
    await store.appendMessage({ role: "assistant", content: "old answer" });
    await store.appendTranscript({
      messages: [
        { role: "user", content: "kept" },
        { role: "assistant", content: "kept answer" },
      ],
      tokensBefore: 100,
      tokensAfter: 10,
    });
    await store.appendMessage({ role: "user", content: "next" });
    expect(texts(buildSessionContext(store.entries()).messages)).toEqual(["kept", "kept answer", "next"]);
    const lastTurn = store.lastTurnCheckpoint();
    expect(lastTurn).toBeDefined();
    expect(buildSessionContext(store.entries(), lastTurn!.parentBeforeTurn).messages).toEqual([]);
  });
});

describe("L2 format and framing", () => {
  const user = { role: "user", content: "u" };
  const call = (id = "c1", extra: object = {}) => ({
    id,
    type: "function",
    function: { name: "read", arguments: "{}" },
    ...extra,
  });
  const cases: { why: string; raw: unknown; reason: string }[] = [
    { why: "not an array", raw: { role: "user" }, reason: "non-empty JSON array" },
    { why: "empty array", raw: [], reason: "non-empty JSON array" },
    { why: "system role", raw: [{ role: "system", content: "s" }], reason: "invalid role" },
    { why: "assistant first", raw: [{ role: "assistant", content: "a" }], reason: "start with a user" },
    { why: "two user turns", raw: [user, { role: "user", content: "u2" }], reason: "consecutive user" },
    { why: "empty assistant", raw: [user, { role: "assistant", content: "   " }], reason: "empty assistant" },
    {
      why: "orphan tool result",
      raw: [user, { role: "tool", tool_call_id: "x", content: "r" }],
      reason: "orphan tool result",
    },
    {
      why: "missing tool result",
      raw: [user, { role: "assistant", content: null, tool_calls: [call()] }, { role: "assistant", content: "a" }],
      reason: "expected tool result",
    },
    {
      why: "unanswered call at the end",
      raw: [user, { role: "assistant", content: null, tool_calls: [call()] }],
      reason: "unanswered tool_call_id",
    },
    {
      why: "duplicate call id",
      raw: [user, { role: "assistant", content: null, tool_calls: [call("c1"), call("c1")] }],
      reason: "duplicate tool_call id",
    },
    {
      why: "empty tool_calls array",
      raw: [user, { role: "assistant", content: "a", tool_calls: [] }],
      reason: "non-empty array",
    },
    {
      why: "wrong call type",
      raw: [user, { role: "assistant", content: null, tool_calls: [call("c1", { type: "other" })] }],
      reason: 'type must be "function"',
    },
    {
      why: "non-string arguments",
      raw: [
        user,
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: 1 } }],
        },
      ],
      reason: "function arguments must be a string",
    },
    { why: "assistant content number", raw: [user, { role: "assistant", content: 1 }], reason: "string or null" },
    { why: "user content number", raw: [{ role: "user", content: 1 }], reason: "user content must be a string" },
    {
      why: "tool content number",
      raw: [
        user,
        { role: "assistant", content: null, tool_calls: [call()] },
        { role: "tool", tool_call_id: "c1", content: 1 },
      ],
      reason: "tool content must be a string",
    },
    { why: "message is not an object", raw: [user, 42], reason: "must be a JSON object" },
  ];
  test("every protocol violation is rejected with a useful reason", () => {
    for (const c of cases) {
      const v = validateTranscript(c.raw);
      expect({ why: c.why, ok: v.ok }).toEqual({ why: c.why, ok: false });
      if (!v.ok) expect(v.reason).toContain(c.reason);
    }
  });

  test("an empty assistant content is valid when tool_calls answer it", () => {
    const raw: Message[] = [
      { role: "user", content: "u" },
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "r" },
    ];
    expect(validateTranscript(raw).ok).toBe(true);
  });

  test("a missing file is unchanged, and an empty synced transcript stays unchanged", async () => {
    const sync = createTranscriptSync(live);
    expect(await sync.syncIn([])).toEqual({ status: "unchanged" }); // no transcript yet
    await sync.syncOut([]); // startup/clear writes a real, inspectable `[]`
    expect(readFileSync(sync.transcriptPath, "utf8")).toBe("[]\n");
    expect(await sync.syncIn([])).toEqual({ status: "unchanged" });
  });

  test("syncIn ignores an untouched file and detects only real changes", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut(history());
    expect(await sync.syncIn(history())).toEqual({ status: "unchanged" });
    expect(await sync.syncIn(history())).toEqual({ status: "unchanged" });
    writeFileSync(sync.transcriptPath, JSON.stringify([{ role: "user", content: "changed" }], null, 2) + "\n");
    expect((await sync.syncIn(history())).status).toBe("updated");
    expect((await sync.syncIn(history())).status).toBe("unchanged");
  });

  test("CJK, emoji and reasoning fields survive a write/read round trip byte for byte", async () => {
    const raw: Message[] = [
      { role: "user", content: "你好，世界 🌍" },
      {
        role: "assistant",
        content: "回答: 🚀",
        reasoning: "phân tích tiếng Việt",
        reasoning_details: [{ type: "reasoning.text", text: "データ", index: 0 }],
      },
    ];
    const sync = createTranscriptSync(live);
    await sync.syncOut(raw);
    expect(JSON.parse(readFileSync(sync.transcriptPath, "utf8"))).toEqual(raw);
    const edited = JSON.parse(JSON.stringify(raw)) as Message[];
    edited[0] = { role: "user", content: "你好，世界 🌍 — hand edited" };
    writeFileSync(sync.transcriptPath, JSON.stringify(edited, null, 2) + "\n");
    const res = await sync.syncIn(raw);
    expect(res.status).toBe("updated");
    if (res.status === "updated") expect(res.messages).toEqual(edited);
  });

  test("an in-flight tail is merged, and two adjacent user turns are fused", async () => {
    const sync = createTranscriptSync(live);
    const base: Message[] = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "hi" },
    ];
    await sync.syncOut(base);
    // The model's edit ends the file with a user turn; the new prompt is also a user turn.
    writeFileSync(sync.transcriptPath, JSON.stringify([{ role: "user", content: "edited" }], null, 2) + "\n");
    const res = await sync.syncIn([...base, { role: "user", content: "prompt" }]);
    expect(res.status).toBe("updated");
    if (res.status !== "updated") return;
    expect(texts(res.messages)).toEqual(["edited\n\nprompt"]);
  });

  test("a transcript snapshot replaces older message entries; a later compaction still wins", async () => {
    const store = await createSession({ cwd, model: "fake", home });
    await store.appendMessage({ role: "user", content: "old" });
    await store.appendTranscript({ messages: [{ role: "user", content: "snap" }], tokensBefore: 5, tokensAfter: 2 });
    expect(texts(buildSessionContext(store.entries()).messages)).toEqual(["snap"]);
    await store.appendCompaction({ summary: "sum", firstKeptEntryId: null, tokensBefore: 10, tokensAfter: 5 });
    await store.appendMessage({ role: "assistant", content: "after" });
    const ctx = buildSessionContext(store.entries());
    expect(texts(ctx.messages)).toEqual([formatCompactionMessage("sum"), "after"]);
    expect(ctx.latestSummary).toBe("sum");
  });

  test("the latest snapshot wins across compaction → transcript → compaction", async () => {
    const store = await createSession({ cwd, model: "fake", home });
    await store.appendCompaction({
      summary: "first summary",
      firstKeptEntryId: null,
      tokensBefore: 100,
      tokensAfter: 20,
    });
    await store.appendMessage({ role: "user", content: "kept by the first compaction" });
    // A transcript edit made after the compaction replaces that compaction base entirely.
    await store.appendTranscript({
      messages: [
        { role: "user", content: "edited" },
        { role: "assistant", content: "edited answer" },
      ],
      tokensBefore: 20,
      tokensAfter: 4,
    });
    let ctx = buildSessionContext(store.entries());
    expect(texts(ctx.messages)).toEqual(["edited", "edited answer"]);
    expect(ctx.latestSummary).toBeUndefined(); // the edited snapshot does not carry the older summary
    // A later compaction wins over the older transcript snapshot, just as the transcript won over the older compaction.
    await store.appendCompaction({
      summary: "second summary",
      firstKeptEntryId: null,
      tokensBefore: 50,
      tokensAfter: 5,
    });
    ctx = buildSessionContext(store.entries());
    expect(texts(ctx.messages)).toEqual([formatCompactionMessage("second summary")]);
    expect(ctx.latestSummary).toBe("second summary");
  });

  test("a transcript snapshot that opens with the summary header exposes the summary text", async () => {
    const store = await createSession({ cwd, model: "fake", home });
    await store.appendTranscript({
      messages: [
        { role: "user", content: formatCompactionMessage("earlier work") },
        { role: "assistant", content: "ok" },
      ],
      tokensBefore: 50,
      tokensAfter: 5,
    });
    const ctx = buildSessionContext(store.entries());
    expect(ctx.latestSummary).toBe("earlier work");
    expect(ctx.messages).toHaveLength(2);
  });
});

describe("L3 errors and recovery", () => {
  test("broken JSON rolls transcript.json back to the last good snapshot", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut(history());
    writeFileSync(sync.transcriptPath, "{ not json");
    const res = await sync.syncIn(history());
    expect(res.status).toBe("rolled_back");
    if (res.status !== "rolled_back") return;
    expect(res.reason).toContain("invalid JSON");
    expect(JSON.parse(readFileSync(sync.transcriptPath, "utf8"))).toEqual(history());
    if (POSIX) expect(statSync(sync.transcriptPath).mode & 0o777).toBe(0o600);
    // The restored file is now the synced text: a second check sees no change.
    expect(await sync.syncIn(history())).toEqual({ status: "unchanged" });
  });

  test("a schema violation rolls back with the validator's reason", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut(history());
    writeFileSync(sync.transcriptPath, JSON.stringify([{ role: "system", content: "x" }]));
    const res = await sync.syncIn(history());
    expect(res.status).toBe("rolled_back");
    if (res.status !== "rolled_back") return;
    expect(res.reason).toContain("invalid role");
    expect(JSON.parse(readFileSync(sync.transcriptPath, "utf8"))).toEqual(history());
  });

  test("a missing or corrupt last-good falls back to the live history", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut(history());
    rmSync(sync.lastGoodPath);
    writeFileSync(sync.transcriptPath, "broken");
    let res = await sync.syncIn([{ role: "user", content: "memory" }]);
    expect(res.status).toBe("rolled_back");
    expect(JSON.parse(readFileSync(sync.transcriptPath, "utf8"))).toEqual([{ role: "user", content: "memory" }]);

    writeFileSync(sync.lastGoodPath, "also broken");
    writeFileSync(sync.transcriptPath, "still broken");
    res = await sync.syncIn([{ role: "user", content: "memory 2" }]);
    expect(res.status).toBe("rolled_back");
    expect(JSON.parse(readFileSync(sync.transcriptPath, "utf8"))).toEqual([{ role: "user", content: "memory 2" }]);
  });

  test("edit/write refuse every .live/ file except the exact transcript.json", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut(history());
    mkdirSync(join(live, "archives"), { recursive: true });
    mkdirSync(join(live, "outputs"), { recursive: true });
    writeFileSync(join(live, "archives", "compact-001.json"), "[]");
    writeFileSync(join(live, "outputs", "t000_c0.txt"), "out");
    const allowedWritePaths = [sync.transcriptPath];
    for (const path of [
      sync.lastGoodPath,
      join(live, "archives", "compact-001.json"),
      join(live, "outputs", "t000_c0.txt"),
    ]) {
      const e1 = await fail(runTool("write", { path, content: "x" }, { allowedWritePaths }));
      expect(e1.message).toContain("outside the working directory");
      const e2 = await fail(runTool("edit", { path, old_string: "[]", new_string: "x" }, { allowedWritePaths }));
      expect(e2.message).toContain("outside the working directory");
    }
    // Without the allowlist, the transcript itself is outside cwd too.
    expect((await fail(runTool("write", { path: sync.transcriptPath, content: "x" }))).message).toContain(
      "outside the working directory",
    );
  });

  testOn(
    ["linux", "darwin"],
    "a symlink swapped in at transcript.json is refused, and links inside .live/ cannot escape it",
    async () => {
      const sync = createTranscriptSync(live);
      await sync.syncOut(history());
      const outside = join(root, "outside.txt");
      writeFileSync(outside, "secret");
      // A link inside .live/ pointing outside: read and write both refuse it.
      const escape = join(live, "escape.txt");
      symlinkSync(outside, escape);
      expect((await fail(runTool("read", { path: escape }, { allowedReadDirs: [live] }))).message).toContain(
        "outside the working directory",
      );
      expect(
        (await fail(runTool("write", { path: escape, content: "x" }, { allowedWritePaths: [sync.transcriptPath] })))
          .message,
      ).toContain("outside the working directory");
      // The transcript path itself replaced by a link: the exact-file check must not follow it.
      rmSync(sync.transcriptPath);
      symlinkSync(outside, sync.transcriptPath);
      const e = await fail(
        runTool(
          "write",
          { path: sync.transcriptPath, content: "overwrite" },
          { allowedWritePaths: [sync.transcriptPath] },
        ),
      );
      expect(e.message).toContain("outside the working directory");
      expect(readFileSync(outside, "utf8")).toBe("secret");
    },
    { reason: "file symlink swapped at transcript.json; Windows file symlinks may need privilege" },
  );

  test("a protected path stays refused even when it is on the write allowlist", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut(history());
    const protectedFile = join(root, "config.env");
    writeFileSync(protectedFile, "KEY=1");
    const e = await fail(
      runTool(
        "write",
        { path: protectedFile, content: "x" },
        { allowedWritePaths: [protectedFile], protectedPaths: [protectedFile] },
      ),
    );
    expect(e.message).toContain("path is protected");
  });

  test("a protected path inside allowedReadDirs stays refused by read and realTargetIn", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut(history());
    const protectedFile = join(live, "config.env");
    writeFileSync(protectedFile, "KEY=1");
    // Without the protected entry the whole .live/ directory is readable, so the refusal below is the config, not the sandbox.
    expect(await runTool("read", { path: protectedFile }, { allowedReadDirs: [live] })).toBe("KEY=1");
    const e = await fail(
      runTool("read", { path: protectedFile }, { allowedReadDirs: [live], protectedPaths: [protectedFile] }),
    );
    expect(e.message).toContain("path is protected");
    let guardError: Error | undefined;
    try {
      realTargetIn(cwd, protectedFile, [protectedFile], { allowedDirs: [live] });
    } catch (err) {
      guardError = err as Error;
    }
    expect(guardError?.message).toContain("path is protected");
  });

  test("a throwing meter hook never breaks the run", async () => {
    const events: AgentEvent[] = [];
    const agent = createAgent({
      provider: scripted([{ content: "fine" }]),
      tools: [],
      cwd,
      approve: async () => "no",
      onEvent: emit(events),
      formatContextMeter: () => {
        throw new Error("meter bug");
      },
    });
    await agent.prompt("hi");
    expect(agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "fine" });
    expect(events.some((e) => e.type === "error")).toBe(false);
  });
});

describe("L4 real-world edges", () => {
  test("two sequential edits in one turn can drop an old assistant+tool pair; the in-flight tail survives", async () => {
    const sync = createTranscriptSync(live);
    const base: Message[] = [
      { role: "user", content: "one" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "a", content: "old result 1" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "two" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "b", type: "function", function: { name: "read", arguments: "{}" } }],
      },
      { role: "tool", tool_call_id: "b", content: "old result 2" },
      { role: "assistant", content: "second answer" },
    ];
    await sync.syncOut(base);
    // First edit: drop the assistant a + tool a pair. Second edit: drop the assistant b + tool b pair.
    const twice: Message[] = [
      { role: "user", content: "one" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "two" },
      { role: "assistant", content: "second answer" },
    ];
    writeFileSync(sync.transcriptPath, JSON.stringify(twice, null, 2) + "\n");
    // The live history still has the two edit tool calls and their results appended after the last sync.
    const editCall = (id: string): Message => ({
      role: "assistant",
      content: null,
      tool_calls: [{ id, type: "function", function: { name: "edit", arguments: "{}" } }],
    });
    const tail: Message[] = [
      editCall("e1"),
      { role: "tool", tool_call_id: "e1", content: "edited 1" },
      editCall("e2"),
      { role: "tool", tool_call_id: "e2", content: "edited 2" },
    ];
    const res = await sync.syncIn([...base, ...tail]);
    expect(res.status).toBe("updated");
    if (res.status !== "updated") return;
    expect(texts(res.messages)).toEqual([
      "one",
      "first answer",
      "two",
      "second answer",
      "",
      "edited 1",
      "",
      "edited 2",
    ]);
  });

  test("only the last sent message is modified; every earlier element is the stored object", async () => {
    const sent: Message[][] = [];
    const editCall: ToolCall = {
      id: "e1",
      type: "function",
      function: {
        name: "edit",
        arguments: JSON.stringify({ path: join(cwd, "a.txt"), old_string: "a", new_string: "b" }),
      },
    };
    writeFileSync(join(cwd, "a.txt"), "a");
    const agent = createAgent({
      provider: scripted([{ calls: [editCall] }, { content: "done" }, { content: "done again" }], sent),
      tools: [tool("edit")],
      cwd,
      system: "SYS",
      approve: async () => "yes",
      onEvent: () => {},
      formatContextMeter: () => "METER",
    });
    await agent.prompt("hi");
    expect(sent).toHaveLength(2);
    expect(sent[0]![0]).toMatchObject({ role: "system", content: "SYS" });
    expect(sent[0]![1]).toMatchObject({ role: "user", content: "hi\n\nMETER" });
    // Second request: stored history untouched, only the last (tool) copy carries the meter.
    expect(sent[1]!.slice(0, -1)).toEqual([{ role: "system", content: "SYS" }, ...agent.messages.slice(0, 2)]);
    expect(sent[1]![1]).toBe(agent.messages[0]); // the same stored user object, no meter on it
    expect(sent[1]!.at(-1)).toMatchObject({ role: "tool" });
    expect(sent[1]!.at(-1)!.content).toEndWith("\n\nMETER");
    expect(agent.messages[2]!.content).not.toContain("METER");
    await agent.prompt("again");
    expect(sent).toHaveLength(3);
    expect(sent[2]![1]).toBe(agent.messages[0]);
    expect(sent[2]!.at(-1)!.content).toEndWith("\n\nMETER");
    expect(agent.messages[0]!.content).toBe("hi");
  });

  test("session switches rotate the allowlist: the old .live/ transcript is refused, the new one auto-approved", async () => {
    const liveA = join(root, "a.live");
    const liveB = join(root, "b.live");
    const syncA = createTranscriptSync(liveA);
    const syncB = createTranscriptSync(liveB);
    await syncA.syncOut([{ role: "user", content: "a" }]);
    await syncB.syncOut([{ role: "user", content: "b" }]);
    let current = syncA;
    const approvals: ToolCall[] = [];
    const approve = async (call: ToolCall): Promise<Approval> => {
      approvals.push(call);
      return "no";
    };
    const editCall = (path: string, oldS: string, newS: string): ToolCall => ({
      id: crypto.randomUUID(),
      type: "function",
      function: { name: "edit", arguments: JSON.stringify({ path, old_string: oldS, new_string: newS }) },
    });
    const sent: Message[][] = [];
    const agent = createAgent({
      provider: scripted(
        [
          { calls: [editCall(syncA.transcriptPath, "a", "A")] },
          { content: "one" },
          { calls: [editCall(syncA.transcriptPath, "A", "AA")] },
          { content: "two" },
          { calls: [editCall(syncB.transcriptPath, "b", "B")] },
          { content: "three" },
        ],
        sent,
      ),
      tools: [tool("edit")],
      cwd,
      approve,
      onEvent: () => {},
      allowedWritePaths: () => [current.transcriptPath],
      autoApproveWritePaths: () => [current.transcriptPath],
    });
    await agent.prompt("turn 0");
    expect(readFileSync(syncA.transcriptPath, "utf8")).toContain('"A"');
    expect(approvals).toHaveLength(0); // the active transcript needs no prompt
    current = syncB;
    await agent.prompt("turn 1");
    expect(approvals).toHaveLength(1); // the old session's file is now an ordinary outside path: it asks (and is denied)
    expect(readFileSync(syncA.transcriptPath, "utf8")).toContain('"A"');
    expect(readFileSync(syncA.transcriptPath, "utf8")).not.toContain('"AA"');
    await agent.prompt("turn 2");
    expect(approvals).toHaveLength(1);
    expect(readFileSync(syncB.transcriptPath, "utf8")).toContain('"B"');
  });

  test("a queued transcript write keeps the history it was queued with when /clear replaces the live array", async () => {
    const sync = createTranscriptSync(live);
    const writer = createTranscriptWriter(() => sync);
    const agent = createAgent({
      provider: scripted([{ content: "answer" }]),
      tools: [],
      cwd,
      approve: async () => "no",
      onEvent: () => {},
    });
    await agent.prompt("before-clear");
    // The end-of-turn write is queued; /clear runs before it lands and replaces the live history in place.
    const queued = writer.out(agent.messages);
    agent.replaceMessages([]);
    expect(agent.messages).toEqual([]);
    await queued;
    expect(JSON.parse(readFileSync(sync.transcriptPath, "utf8"))).toEqual([
      { role: "user", content: "before-clear" },
      { role: "assistant", content: "answer" },
    ]);
  });

  test("a fail-closed bypass asks when the path cannot be resolved", async () => {
    const sync = createTranscriptSync(live);
    await sync.syncOut([{ role: "user", content: "x" }]);
    const approvals: ToolCall[] = [];
    const bad = (path: string): ToolCall => ({
      id: "b1",
      type: "function",
      function: { name: "write", arguments: JSON.stringify({ path, content: "x" }) },
    });
    const agent = createAgent({
      provider: scripted([
        { calls: [bad(sync.transcriptPath)] },
        { content: "ok" },
        { calls: [bad(join(root, "missing", "..", "nope.txt"))] },
        { content: "ok" },
      ]),
      tools: [tool("write")],
      cwd,
      approve: async (call) => {
        approvals.push(call);
        return "no";
      },
      onEvent: () => {},
      allowedWritePaths: () => [sync.transcriptPath],
      autoApproveWritePaths: () => [sync.transcriptPath],
    });
    await agent.prompt("one");
    expect(approvals).toHaveLength(0);
    await agent.prompt("two");
    expect(approvals).toHaveLength(1);
  });
});
