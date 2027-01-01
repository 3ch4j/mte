// Coordinator-owned black-box tests for the agent loop contract (docs/architecture.md §2–3, PR 3 plan).
// Implementer: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 format → L3 errors → L4 real-world edges.
// All providers here are scripted fakes; nothing talks to a real router.
import { describe, expect, test } from "bun:test";
import { type AgentEvent, createAgent } from "../src/agent.ts";
import type { AssistantMessage, Message, Provider, ToolCall, ToolSchema } from "../src/provider.ts";
import type { Tool } from "../src/tools/index.ts";

// ---------- scripted fake provider ----------
type Chunk = { type: "text"; delta: string } | { type: "done"; message: AssistantMessage; finishReason: string | null };
type Turn = (messages: Message[], tools: ToolSchema[], signal: AbortSignal) => AsyncGenerator<Chunk>;

function script(...turns: Turn[]) {
  const calls: { messages: Message[]; tools: ToolSchema[] }[] = [];
  const provider: Provider = (messages, tools, signal) => {
    calls.push({ messages: structuredClone(messages), tools });
    const turn = turns[calls.length - 1];
    if (!turn) throw new Error(`provider called ${calls.length} times, only ${turns.length} scripted`);
    return turn(messages, tools, signal) as any;
  };
  return { provider, calls };
}

const say = (text: string, finishReason: string | null = "stop"): Turn =>
  async function* (_m, _t, _signal) {
    if (text) yield { type: "text", delta: text };
    yield { type: "done", message: { role: "assistant", content: text }, finishReason };
  };

let idSeq = 0;
const call = (name: string, args: string | object = {}, id = `call_${++idSeq}`): ToolCall => ({
  id,
  type: "function",
  function: { name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
});
const use = (calls: ToolCall[], text = ""): Turn =>
  async function* (_m, _t, _signal) {
    if (text) yield { type: "text", delta: text };
    yield {
      type: "done",
      message: { role: "assistant", content: text || null, tool_calls: calls },
      finishReason: "tool_calls",
    };
  };

// A turn that streams some text, then hangs until aborted (like a real fetch under an AbortSignal).
const hang = (text = "partial"): Turn =>
  async function* (_m, _t, signal) {
    yield { type: "text", delta: text };
    await new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true }),
    );
  };

// ---------- fake tools ----------
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function fakeTools() {
  const ran: { name: string; args: any; cwd: string }[] = [];
  const gates: Record<string, () => void> = {};
  const mk = (name: string, run: Tool["run"], dangerous = false): Tool => ({
    name,
    description: `fake ${name} tool`,
    parameters: { type: "object", properties: {}, required: [] },
    dangerous,
    run: async (args, ctx) => {
      ran.push({ name, args, cwd: ctx.cwd });
      return run(args, ctx);
    },
  });
  const tools: Tool[] = [
    mk("echo", async (a) => `echo:${JSON.stringify(a)}`),
    mk("danger", async () => "danger ran", true),
    mk("danger2", async () => "danger2 ran", true),
    mk("boom", async () => {
      throw new Error("kaboom-123");
    }),
    mk("empty", async () => ""),
    mk("big", async () => "z".repeat(40_000)),
    // waits until the test opens its gate, or rejects when the run's signal aborts
    mk(
      "slow",
      (_a, { signal }) =>
        new Promise((resolve, reject) => {
          gates.slow = () => resolve("slow done");
          signal.addEventListener("abort", () => reject(new Error("aborted by signal")), { once: true });
        }),
    ),
  ];
  return { tools, ran, gates };
}

function setup(
  turns: Turn[],
  opts: { approve?: (c: ToolCall) => Promise<"yes" | "no" | "always">; system?: string; maxTurns?: number } = {},
) {
  const { provider, calls } = script(...turns);
  const ft = fakeTools();
  const events: AgentEvent[] = [];
  const asked: string[] = [];
  const agent = createAgent({
    provider,
    tools: ft.tools,
    cwd: "/fake/cwd",
    system: opts.system,
    maxTurns: opts.maxTurns,
    approve: async (c) => {
      asked.push(c.function.name);
      return (opts.approve ?? (async () => "yes"))(c);
    },
    onEvent: (e) => events.push(e),
  });
  return { agent, calls, events, asked, ...ft };
}

const types = (events: AgentEvent[]) => events.map((e) => e.type).filter((t) => t !== "text");
const toolMsgs = (m: Message[]) => m.filter((x): x is Extract<Message, { role: "tool" }> => x.role === "tool");
const waitFor = async (cond: () => boolean, ms = 2_000) => {
  for (const t0 = Date.now(); !cond(); await sleep(5)) if (Date.now() - t0 > ms) throw new Error("waitFor timed out");
};

// The invariant every router enforces: each assistant tool_call is answered by exactly one tool message,
// right after it and before the next assistant/user message, in order.
function expectValidHistory(messages: Message[]) {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role !== "assistant" || !m.tool_calls?.length) continue;
    const ids = m.tool_calls.map((c) => c.id);
    const answers = messages.slice(i + 1, i + 1 + ids.length);
    expect(answers.map((a) => a.role)).toEqual(ids.map(() => "tool"));
    expect(answers.map((a) => (a as any).tool_call_id)).toEqual(ids);
  }
  expect(messages.filter((m) => m.role === "tool").length).toBe(
    messages.reduce((n, m) => n + (m.role === "assistant" ? (m.tool_calls?.length ?? 0) : 0), 0),
  );
  for (const m of messages)
    if (m.role === "assistant") expect(m.content !== "" || (m.tool_calls?.length ?? 0) > 0).toBe(true);
}

describe("L1 contract basics", () => {
  test("a plain text reply streams, ends, and lands in history", async () => {
    const s = setup([say("Hello there")]);
    await s.agent.prompt("hi");
    expect(
      s.events
        .filter((e) => e.type === "text")
        .map((e: any) => e.delta)
        .join(""),
    ).toBe("Hello there");
    expect(types(s.events)).toEqual(["user", "end"]);
    expect(s.events[0]).toEqual({ type: "user", text: "hi", via: "prompt" });
    expect(s.agent.messages).toEqual([
      { role: "user", content: "hi" },
      { role: "assistant", content: "Hello there" },
    ]);
  });

  test("one tool round: parsed args, ctx.cwd, result sent back, then the final answer", async () => {
    const c = call("echo", { x: 1 });
    const s = setup([use([c]), say("done")]);
    await s.agent.prompt("go");
    expect(s.ran).toEqual([{ name: "echo", args: { x: 1 }, cwd: "/fake/cwd" }]);
    expect(types(s.events)).toEqual(["user", "tool_start", "tool_end", "end"]);
    const end = s.events.find((e) => e.type === "tool_end") as any;
    expect(end.call.id).toBe(c.id);
    expect(end.result).toBe('echo:{"x":1}');
    expect(end.error).toBe(false);
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1]!.messages.at(-1)).toEqual({ role: "tool", tool_call_id: c.id, content: 'echo:{"x":1}' });
    expect(s.agent.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
    expectValidHistory(s.agent.messages);
    expectValidHistory(s.calls[1]!.messages); // what the router actually received, not just our copy
  });

  test("every request in a run carries the system prompt and the tools, not just the first", async () => {
    const s = setup([use([call("echo")]), say("done")], { system: "S" });
    await s.agent.prompt("go");
    for (const c of s.calls) {
      expect(c.messages[0]).toEqual({ role: "system", content: "S" });
      expect(c.tools).toHaveLength(7);
    }
  });

  test("the system prompt goes first and tools are sent as OpenAI function schemas", async () => {
    const s = setup([say("ok")], { system: "You are a test." });
    await s.agent.prompt("hi");
    expect(s.calls[0]!.messages[0]).toEqual({ role: "system", content: "You are a test." });
    expect(s.calls[0]!.messages[1]).toEqual({ role: "user", content: "hi" });
    const echo = s.calls[0]!.tools.find((t) => t.function.name === "echo");
    expect(echo).toEqual({
      type: "function",
      function: {
        name: "echo",
        description: "fake echo tool",
        parameters: { type: "object", properties: {}, required: [] },
      },
    });
    expect(s.calls[0]!.tools).toHaveLength(7);
  });

  test("prompt() resolves only after the run has ended", async () => {
    const s = setup([hang("streaming")]);
    const p = s.agent.prompt("go");
    await waitFor(() => s.events.some((e) => e.type === "text"));
    const state = await Promise.race([p.then(() => "resolved"), sleep(100).then(() => "pending")]);
    expect(state).toBe("pending"); // still running: must not resolve early
    s.agent.abort();
    await p;
    expect(s.events.at(-1)).toEqual({ type: "end" });
    expect(s.events.filter((e) => e.type === "end")).toHaveLength(1);
  });

  test("a null finishReason (the router only sent [DONE]) is a normal end", async () => {
    const s = setup([say("ok", null)]);
    await s.agent.prompt("hi");
    expect(s.events.filter((e) => e.type === "error")).toHaveLength(0);
    expect(s.agent.messages.at(-1)).toEqual({ role: "assistant", content: "ok" });
    expect(s.events.at(-1)).toEqual({ type: "end" });
  });
});

describe("L2 format and history", () => {
  test("several tool calls in one turn run in order, each answered once with its own id", async () => {
    const a = call("echo", { n: 1 }),
      b = call("echo", { n: 2 }),
      c = call("echo", { n: 3 });
    const s = setup([use([a, b, c]), say("ok")]);
    await s.agent.prompt("go");
    expect(s.ran.map((r) => r.args.n)).toEqual([1, 2, 3]);
    expect(toolMsgs(s.agent.messages).map((m) => m.tool_call_id)).toEqual([a.id, b.id, c.id]);
    expect(types(s.events)).toEqual([
      "user",
      "tool_start",
      "tool_end",
      "tool_start",
      "tool_end",
      "tool_start",
      "tool_end",
      "end",
    ]);
    expectValidHistory(s.agent.messages);
  });

  test("text that comes with tool calls is kept on the assistant message", async () => {
    const s = setup([use([call("echo")], "Let me check."), say("ok")]);
    await s.agent.prompt("go");
    expect(s.agent.messages[1]).toMatchObject({ role: "assistant", content: "Let me check." });
  });

  test("a long tool result keeps its END for the model (exit code, error, where it hung)", async () => {
    const loud: Tool = {
      name: "loud",
      description: "long log then a failure line",
      parameters: { type: "object", properties: {}, required: [] },
      run: async () => "log line\n".repeat(5_000) + "FATAL: build failed\nexit code: 3",
    };
    const { provider } = script(use([call("loud")]), say("ok"));
    const agent = createAgent({ provider, tools: [loud], cwd: "/x", approve: async () => "yes", onEvent: () => {} });
    await agent.prompt("go");
    const content = toolMsgs(agent.messages)[0]!.content;
    expect(content.length).toBeLessThan(30_200);
    expect(content).toContain("exit code: 3");
    expect(content).toContain("FATAL: build failed");
    expect(content.startsWith("log line\n")).toBe(true);
  });

  test("a huge tool result is clipped before it goes into history", async () => {
    const s = setup([use([call("big")]), say("ok")]);
    await s.agent.prompt("go");
    const content = toolMsgs(s.agent.messages)[0]!.content;
    expect(content.length).toBeLessThan(30_200);
    expect(content).toMatch(/clipped/i);
    expect((s.events.find((e) => e.type === "tool_end") as any).result).toBe(content); // the UI sees what the model sees
  });

  test("an empty tool result becomes '(no output)', never empty content", async () => {
    const s = setup([use([call("empty")]), say("ok")]);
    await s.agent.prompt("go");
    expect(toolMsgs(s.agent.messages)[0]!.content).toBe("(no output)");
  });

  test('arguments "" are treated as {}', async () => {
    const s = setup([use([call("echo", "")]), say("ok")]);
    await s.agent.prompt("go");
    expect(s.ran[0]!.args).toEqual({});
    expect((s.events.find((e) => e.type === "tool_end") as any).error).toBe(false);
  });

  test("a second prompt continues the same conversation", async () => {
    const s = setup([say("first"), say("second")]);
    await s.agent.prompt("one");
    await s.agent.prompt("two");
    expect(s.calls[1]!.messages).toEqual([
      { role: "user", content: "one" },
      { role: "assistant", content: "first" },
      { role: "user", content: "two" },
    ]);
    expect(s.events.filter((e) => e.type === "end")).toHaveLength(2);
  });
});

describe("L3 errors and recovery", () => {
  test("invalid JSON arguments: the tool is not run, the model gets an error result and continues", async () => {
    const s = setup([use([call("echo", '{"x": ')]), say("fixed")]);
    await s.agent.prompt("go");
    expect(s.ran).toHaveLength(0);
    const end = s.events.find((e) => e.type === "tool_end") as any;
    expect(end.error).toBe(true);
    expect(toolMsgs(s.agent.messages)[0]!.content).toMatch(/json/i);
    expect(s.calls).toHaveLength(2);
    expectValidHistory(s.agent.messages);
  });

  test("an unknown tool gets an error result naming it", async () => {
    const s = setup([use([call("nope")]), say("ok")]);
    await s.agent.prompt("go");
    expect(toolMsgs(s.agent.messages)[0]!.content).toMatch(/unknown tool.*nope|nope.*unknown/i);
    expect((s.events.find((e) => e.type === "tool_end") as any).error).toBe(true);
    expect(s.calls).toHaveLength(2); // the model sees the error and answers
    expect(s.agent.messages.at(-1)).toEqual({ role: "assistant", content: "ok" });
    expectValidHistory(s.agent.messages);
  });

  test("a tool that throws becomes an error result; the loop does not crash", async () => {
    const s = setup([use([call("boom"), call("echo")]), say("ok")]);
    await s.agent.prompt("go");
    const [first, second] = toolMsgs(s.agent.messages);
    expect(first!.content).toContain("kaboom-123");
    expect(second!.content).toMatch(/^echo:/);
    expect(s.events.filter((e) => e.type === "error")).toHaveLength(0);
    expect(s.events.filter((e) => e.type === "tool_end").map((e: any) => e.error)).toEqual([true, false]);
    expect(s.calls).toHaveLength(2);
    expectValidHistory(s.agent.messages);
  });

  test("approve() is asked only for dangerous tools; 'no' skips the tool with a denial result", async () => {
    const s = setup([use([call("echo"), call("danger")]), say("ok")], { approve: async () => "no" });
    await s.agent.prompt("go");
    expect(s.asked).toEqual(["danger"]);
    expect(s.ran.map((r) => r.name)).toEqual(["echo"]);
    expect(toolMsgs(s.agent.messages)[1]!.content).toMatch(/denied|declined|rejected/i);
    expect(s.events.filter((e) => e.type === "tool_end").map((e: any) => e.error)).toEqual([false, true]);
    expect(s.calls).toHaveLength(2);
    expectValidHistory(s.agent.messages);
  });

  test("approve() 'yes' runs the dangerous tool once and is not remembered", async () => {
    const s = setup([use([call("danger")]), say("ok"), use([call("danger")]), say("ok2")], {
      approve: async () => "yes",
    });
    await s.agent.prompt("one");
    expect(s.ran.map((r) => r.name)).toEqual(["danger"]);
    expect(toolMsgs(s.agent.messages)[0]!.content).toBe("danger ran");
    expect((s.events.find((e) => e.type === "tool_end") as any).error).toBe(false);
    await s.agent.prompt("two");
    expect(s.asked).toEqual(["danger", "danger"]); // "yes" is one-shot, unlike "always"
  });

  test("approve() 'no' is not remembered either: the next call asks again", async () => {
    const answers: ("no" | "yes")[] = ["no", "yes"];
    const s = setup([use([call("danger")]), use([call("danger")]), say("ok")], {
      approve: async () => answers.shift()!,
    });
    await s.agent.prompt("go");
    expect(s.asked).toEqual(["danger", "danger"]);
    expect(s.ran.map((r) => r.name)).toEqual(["danger"]);
  });

  test("approve() 'always' is remembered for that tool for the rest of the session", async () => {
    const s = setup([use([call("danger"), call("danger")]), say("ok"), use([call("danger")]), say("ok2")], {
      approve: async () => "always",
    });
    await s.agent.prompt("one");
    await s.agent.prompt("two");
    expect(s.asked).toEqual(["danger"]);
    expect(s.ran.filter((r) => r.name === "danger")).toHaveLength(3);
  });

  test("approve() 'always' covers only that tool, not every dangerous tool", async () => {
    const s = setup([use([call("danger"), call("danger2")]), say("ok")], { approve: async () => "always" });
    await s.agent.prompt("go");
    expect(s.asked).toEqual(["danger", "danger2"]);
  });

  test("approve() throwing (UI closed, stdin EOF) becomes an error result; the history stays valid", async () => {
    const s = setup([use([call("danger"), call("echo")]), say("ok")], {
      approve: async () => {
        throw new Error("stdin closed");
      },
    });
    await s.agent.prompt("go");
    expect(s.ran.map((r) => r.name)).toEqual(["echo"]);
    const [first, second] = toolMsgs(s.agent.messages);
    expect(first!.content).toContain("stdin closed");
    expect(second!.content).toMatch(/^echo:/);
    expect(s.calls).toHaveLength(2);
    expectValidHistory(s.agent.messages);
  });

  test("a UI onEvent that throws mid tool round never leaves tool_calls without results", async () => {
    const { provider, calls } = script(use([call("echo"), call("echo")]), say("ok"), say("again"));
    let thrown = false;
    const agent = createAgent({
      provider,
      tools: fakeTools().tools,
      cwd: "/fake/cwd",
      approve: async () => "yes",
      onEvent: (e) => {
        if (e.type === "tool_start" && !thrown) {
          thrown = true;
          throw new Error("ui crashed");
        }
      },
    });
    await agent.prompt("go");
    expectValidHistory(agent.messages);
    await agent.prompt("next"); // the session is still usable
    expectValidHistory(calls.at(-1)!.messages);
    expect(agent.messages.at(-1)).toMatchObject({ role: "assistant" });
  });

  test("a tool that returns a non-string still yields exactly one result", async () => {
    const weird: Tool = {
      name: "weird",
      description: "returns undefined",
      parameters: { type: "object", properties: {}, required: [] },
      run: async () => undefined as any,
    };
    const { provider } = script(use([call("weird")]), say("ok"));
    const agent = createAgent({ provider, tools: [weird], cwd: "/x", approve: async () => "yes", onEvent: () => {} });
    await agent.prompt("go");
    expectValidHistory(agent.messages);
    expect(agent.messages.at(-1)).toEqual({ role: "assistant", content: "ok" });
  });

  test("arguments that parse to a non-object ([], null, 123) get an error result and the tool is not run", async () => {
    const s = setup([use([call("echo", "[]"), call("echo", "null"), call("echo", "123")]), say("ok")]);
    await s.agent.prompt("go");
    expect(s.ran).toHaveLength(0);
    for (const m of toolMsgs(s.agent.messages)) expect(m.content).toMatch(/object/i);
    expectValidHistory(s.agent.messages);
  });

  test("approve() and tool.run() that return plain values (not promises) still work", async () => {
    const plain: Tool = {
      name: "plain",
      description: "sync tool",
      parameters: { type: "object", properties: {}, required: [] },
      dangerous: true,
      run: (() => "plain result") as any,
    };
    const { provider } = script(use([call("plain")]), say("ok"));
    const agent = createAgent({
      provider,
      tools: [plain],
      cwd: "/x",
      onEvent: () => {},
      approve: (() => "yes") as any,
    });
    await agent.prompt("go");
    expect(toolMsgs(agent.messages)[0]!.content).toBe("plain result");
  });

  test("a UI onEvent that throws on ANY event never makes prompt() reject or break the history", async () => {
    for (const bad of ["user", "text", "tool_start", "tool_end", "error", "end"]) {
      const failing: Turn = async function* () {
        throw new Error("router down");
      };
      const { provider } = script(use([call("echo")], "hi"), failing);
      const agent = createAgent({
        provider,
        tools: fakeTools().tools,
        cwd: "/x",
        approve: async () => "yes",
        onEvent: (e) => {
          if (e.type === bad) throw new Error("ui bug on " + bad);
        },
      });
      const r = await agent.prompt("go").then(
        () => "resolved",
        (e: Error) => "rejected: " + e.message,
      );
      expect(r).toBe("resolved");
      expectValidHistory(agent.messages);
    }
  });

  test("a whitespace-only reply is treated as empty and never stored", async () => {
    const s = setup([say("\n  \n")]);
    await s.agent.prompt("hi");
    expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/empty/i);
    expect(s.agent.messages).toEqual([]); // no reply stored, so the turn is rolled back
  });

  test("whitespace-only text alongside tool calls is stored as content null", async () => {
    const s = setup([use([call("echo")], "\n"), say("ok")]);
    await s.agent.prompt("go");
    expect(s.agent.messages[1]).toMatchObject({ role: "assistant", content: null });
  });

  test("finish_reason 'content_filter' is reported like 'length'", async () => {
    const s = setup([say("partial answer", "content_filter")]);
    await s.agent.prompt("hi");
    expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/content_filter|filter/i);
    expect(s.agent.messages.at(-1)).toEqual({ role: "assistant", content: "partial answer" });
  });

  test("a run that fails before any reply is rolled back: history is exactly what it was before the run", async () => {
    // retyping after a 503 must not send the text twice; strict templates also reject two user turns in a row
    const failing: Turn = async function* () {
      throw new Error("HTTP 503: overloaded");
    };
    const s = setup([say("hello"), failing, failing, say("finally")]);
    await s.agent.prompt("hi");
    const before = structuredClone(s.agent.messages);
    await s.agent.prompt("first question");
    expect(s.agent.messages).toEqual(before);
    await s.agent.prompt("second question");
    expect(s.agent.messages).toEqual(before);
    await s.agent.prompt("third question");
    expect(s.calls.at(-1)!.messages).toEqual([...before, { role: "user", content: "third question" }]);
    expect(s.agent.messages.at(-1)).toEqual({ role: "assistant", content: "finally" });
    // the UI was still told about every prompt, so it can show what failed and let the user retype it
    expect(s.events.filter((e) => e.type === "user").map((e: any) => e.text)).toEqual([
      "hi",
      "first question",
      "second question",
      "third question",
    ]);
  });

  test("Ctrl+C before any reply retracts the prompt: the model never sees it", async () => {
    const s = setup([hang("thinking"), say("ok")]);
    const p = s.agent.prompt("delete the build dir");
    await waitFor(() => s.events.some((e) => e.type === "text"));
    s.agent.abort();
    await p;
    expect(s.agent.messages).toEqual([]);
    await s.agent.prompt("no, just list it");
    expect(s.calls[1]!.messages).toEqual([{ role: "user", content: "no, just list it" }]);
  });

  test("steers merged into a run that then fails are rolled back with it", async () => {
    let release!: () => void;
    const emptyThenFail: Turn = async function* () {
      await new Promise<void>((r) => (release = r));
      yield { type: "done", message: { role: "assistant", content: "" }, finishReason: "stop" };
    };
    const failing: Turn = async function* () {
      throw new Error("HTTP 502");
    };
    const s = setup([emptyThenFail, failing, say("ok")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!release);
    s.agent.steer("and also X");
    release();
    await p;
    expect(s.agent.messages).toEqual([]);
    await s.agent.prompt("fresh start");
    expect(s.calls.at(-1)!.messages).toEqual([{ role: "user", content: "fresh start" }]);
  });

  test("a steer that landed after a tool round but was never answered is retracted when the run is cancelled", async () => {
    // the run had a reply (the tool round stays), but Ctrl+C came before the model answered "s1": the user cancelled it
    const failing: Turn = async function* () {
      throw new Error("HTTP 503");
    };
    const s = setup([use([call("slow")]), hang("thin"), failing, say("ok")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!s.gates.slow);
    s.agent.steer("s1");
    s.gates.slow!();
    await waitFor(() => s.events.some((e) => e.type === "text"));
    s.agent.abort();
    await p;
    expect(s.agent.messages.at(-1)!.role).toBe("tool"); // the tool round is kept, "s1" is not
    expect(s.agent.messages.some((m) => m.role === "user" && String(m.content).includes("s1"))).toBe(false);
    expectValidHistory(s.agent.messages);
    const before = structuredClone(s.agent.messages);
    await s.agent.prompt("retry"); // fails with no reply: rolled back
    expect(s.agent.messages).toEqual(before);
    await s.agent.prompt("next");
    expect(s.calls.at(-1)!.messages.at(-1)).toEqual({ role: "user", content: "next" }); // no cancelled text rides along
  });

  test("a retracted steer leaves no tool result that cites it: the skipped calls say the run was cancelled", async () => {
    const s = setup([use([call("slow"), call("echo", { x: 1 })]), hang("thin"), say("ok")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!s.gates.slow);
    s.agent.steer("stop, do X");
    s.gates.slow!();
    await waitFor(() => s.events.some((e) => e.type === "text"));
    s.agent.abort();
    await p;
    const tools = s.agent.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(tools).toHaveLength(2);
    expect(tools.some((t) => /new message/i.test(t))).toBe(false); // that message was retracted
    expect(tools[1]).toMatch(/cancel/i);
    expect(s.agent.messages.some((m) => m.role === "user" && String(m.content).includes("stop, do X"))).toBe(false);
    expectValidHistory(s.agent.messages);
    await s.agent.prompt("next");
    expect(s.calls.at(-1)!.messages.at(-1)).toEqual({ role: "user", content: "next" });
  });

  test("a steer that WAS answered keeps its 'user sent a new message' skips", async () => {
    const s = setup([use([call("slow"), call("echo", { x: 1 })]), say("ok, doing X")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!s.gates.slow);
    s.agent.steer("stop, do X");
    s.gates.slow!();
    await p;
    expect(s.agent.messages.filter((m) => m.role === "tool").map((m) => String(m.content))[1]).toMatch(/new message/i);
  });

  test("merging into a user turn never changes a message array the provider already received", async () => {
    let first: Message[] | undefined;
    let release!: () => void;
    const emptyLater: Turn = async function* (messages) {
      first = messages; // the raw array, as a real provider (or a UI) might keep it
      await new Promise<void>((r) => (release = r));
      yield { type: "done", message: { role: "assistant", content: "" }, finishReason: "stop" };
    };
    const s = setup([emptyLater, say("ok")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!release);
    s.agent.steer("and X");
    release();
    await p;
    expect(s.calls[1]!.messages.at(-1)).toEqual({ role: "user", content: "go\n\nand X" });
    expect(first!.find((m) => m.role === "user")).toEqual({ role: "user", content: "go" }); // untouched
  });

  test("in one run, an answered steer keeps its skips while a later retracted steer's skips say cancelled", async () => {
    const s = setup([
      use([call("slow"), call("echo", { n: 1 })]),
      use([call("slow"), call("echo", { n: 2 })]),
      hang("thin"),
      say("ok"),
    ]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!s.gates.slow);
    const g1 = s.gates.slow!;
    s.agent.steer("s1"); // answered: the model replies to it with the second tool round
    g1();
    await waitFor(() => !!s.gates.slow && s.gates.slow !== g1);
    s.agent.steer("s2"); // never answered: Ctrl+C during the next model call
    s.gates.slow!();
    await waitFor(() => s.events.some((e) => e.type === "text"));
    s.agent.abort();
    await p;
    const tools = s.agent.messages.filter((m) => m.role === "tool").map((m) => String(m.content));
    expect(tools).toHaveLength(4);
    expect(tools[1]).toMatch(/new message/i); // s1 is still in history, so its skip may cite it
    expect(tools[3]).toMatch(/cancel/i); // s2 was retracted
    expect(s.agent.messages.some((m) => m.role === "user" && String(m.content).includes("s1"))).toBe(true);
    expect(s.agent.messages.some((m) => m.role === "user" && String(m.content).includes("s2"))).toBe(false);
  });

  test("a follow-up that started a new model call but failed is retracted, the answered part stays", async () => {
    const failing: Turn = async function* () {
      throw new Error("HTTP 500");
    };
    const s = setup([use([call("slow")]), say("first done"), failing, say("ok")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!s.gates.slow);
    s.agent.followUp("then do Y");
    s.gates.slow!();
    await p;
    expect(s.agent.messages.at(-1)).toEqual({ role: "assistant", content: "first done" });
    await s.agent.prompt("do Y");
    expect(
      s.calls
        .at(-1)!
        .messages.filter((m) => m.role === "user")
        .map((m) => m.content),
    ).toEqual(["go", "do Y"]); // retyped once, not twice
  });

  test("a run that got a reply before failing keeps it (only a run with NO reply is rolled back)", async () => {
    const failing: Turn = async function* () {
      throw new Error("HTTP 500");
    };
    const s = setup([use([call("echo", { text: "a" })]), failing, say("next")]);
    await s.agent.prompt("do it");
    expect(s.agent.messages[0]).toEqual({ role: "user", content: "do it" });
    expect(s.agent.messages.some((m) => m.role === "assistant")).toBe(true);
    expectValidHistory(s.agent.messages);
    await s.agent.prompt("go on");
    const roles = s.calls.at(-1)!.messages.map((m) => m.role);
    for (let i = 1; i < roles.length; i++) expect(roles[i] === "user" && roles[i - 1] === "user").toBe(false);
  });

  test("a provider error emits error then end, resolves prompt(), and the next prompt still works", async () => {
    const failing: Turn = async function* () {
      yield { type: "text", delta: "par" };
      throw new Error("HTTP 500: router down");
    };
    const s = setup([failing, say("recovered")]);
    await s.agent.prompt("one");
    expect(types(s.events)).toEqual(["user", "error", "end"]);
    expect(String((s.events.find((e) => e.type === "error") as any).error)).toContain("router down");
    expect(s.agent.messages).toEqual([]); // no reply was stored, so "one" is rolled back
    await s.agent.prompt("two");
    expect(s.agent.messages).toEqual([
      { role: "user", content: "two" },
      { role: "assistant", content: "recovered" },
    ]);
    expect(s.calls[1]!.messages).toEqual([{ role: "user", content: "two" }]);
  });

  test("the loop stops after maxTurns model calls with an error", async () => {
    const loopTurn = (): Turn => use([call("echo")]);
    const s = setup(Array.from({ length: 10 }, loopTurn), { maxTurns: 3 });
    await s.agent.prompt("go");
    expect(s.calls).toHaveLength(3);
    expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/turn/i);
    expect(s.events.at(-1)).toEqual({ type: "end" });
    expectValidHistory(s.agent.messages);
  });

  test("without maxTurns the loop allows 50 model calls, no more", async () => {
    const s = setup(Array.from({ length: 52 }, () => use([call("echo")])));
    await s.agent.prompt("go");
    expect(s.calls).toHaveLength(50);
    expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/turn/i);
    expectValidHistory(s.agent.messages);
  });

  test("an empty assistant reply is reported and never stored as an empty message", async () => {
    const s = setup([say("")]);
    await s.agent.prompt("hi");
    expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/empty/i);
    expect(s.agent.messages).toEqual([]); // no reply stored, so the turn is rolled back
    expect(s.calls).toHaveLength(1);
    expect(s.events.at(-1)).toEqual({ type: "end" });
    expectValidHistory(s.agent.messages);
  });

  test("prompt() while a run is active rejects instead of interleaving two runs", async () => {
    const s = setup([use([call("slow")]), say("ok")]);
    const p = s.agent.prompt("one");
    await waitFor(() => !!s.gates.slow);
    await expect(s.agent.prompt("two")).rejects.toThrow(/running|busy|progress/i);
    s.gates.slow!();
    await p;
    expect(s.agent.messages.filter((m) => m.role === "user")).toHaveLength(1);
  });
});

describe("L4 real-world edges", () => {
  test("steer() during a tool: the rest of the turn is skipped, the message goes in right after the results", async () => {
    const a = call("slow"),
      b = call("echo"),
      c = call("danger");
    const s = setup([use([a, b, c]), say("changed course")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!s.gates.slow);
    s.agent.steer("stop, do X instead");
    s.gates.slow!();
    await p;
    expect(s.ran.map((r) => r.name)).toEqual(["slow"]);
    expect(s.asked).toEqual([]); // a skipped dangerous tool is never even asked about
    const results = toolMsgs(s.agent.messages);
    expect(results.map((r) => r.content)).toEqual([
      "slow done",
      "skipped: user sent a new message",
      "skipped: user sent a new message",
    ]);
    expect(s.calls[1]!.messages.at(-1)).toEqual({ role: "user", content: "stop, do X instead" });
    expect(s.events.filter((e) => e.type === "tool_end").map((e: any) => e.error)).toEqual([false, true, true]); // anything that didn't run normally is flagged
    expect(s.events).toContainEqual({ type: "user", text: "stop, do X instead", via: "steer" });
    expectValidHistory(s.agent.messages);
  });

  test("several queued steers are inserted together, in order, before the next model call", async () => {
    const s = setup([use([call("slow")]), say("ok")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!s.gates.slow);
    s.agent.steer("first");
    s.agent.steer("second");
    s.gates.slow!();
    await p;
    expect(s.calls).toHaveLength(2);
    // one user turn holding both, in order: two user turns in a row break strict chat templates
    const last = s.calls[1]!.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(last.content).toBe("first\n\nsecond"); // joined by a blank line, as docs §2 says
    expect(s.calls[1]!.messages.at(-2)!.role).not.toBe("user");
    expect(s.events.filter((e) => e.type === "user" && (e as any).via === "steer").map((e: any) => e.text)).toEqual([
      "first",
      "second",
    ]); // the UI still sees each one
  });

  test("a steer that arrives while the model is streaming text continues the run instead of ending it", async () => {
    let release!: () => void;
    const gated: Turn = async function* () {
      yield { type: "text", delta: "thinking" };
      await new Promise<void>((r) => (release = r));
      yield { type: "done", message: { role: "assistant", content: "thinking" }, finishReason: "stop" };
    };
    const s = setup([gated, say("ok, switching")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!release);
    s.agent.steer("actually do Y");
    release();
    await p;
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1]!.messages.slice(-2)).toEqual([
      { role: "assistant", content: "thinking" },
      { role: "user", content: "actually do Y" },
    ]);
  });

  test("follow-ups wait until the agent would stop, then run one at a time, in order", async () => {
    const s = setup([use([call("slow"), call("echo")]), say("task 1 done"), say("task 2 done"), say("task 3 done")]);
    const p = s.agent.prompt("task 1");
    await waitFor(() => !!s.gates.slow);
    s.agent.followUp("task 2");
    s.agent.followUp("task 3");
    s.gates.slow!();
    await p;
    expect(s.ran.map((r) => r.name)).toEqual(["slow", "echo"]); // the tool round was not cut short
    expect(s.calls).toHaveLength(4);
    expect(s.calls[2]!.messages.at(-1)).toEqual({ role: "user", content: "task 2" });
    expect(s.calls[3]!.messages.at(-1)).toEqual({ role: "user", content: "task 3" });
    expect(s.calls[3]!.messages.at(-2)).toEqual({ role: "assistant", content: "task 2 done" });
    expect(s.events.filter((e) => e.type === "user").map((e: any) => e.via)).toEqual([
      "prompt",
      "follow_up",
      "follow_up",
    ]);
    expect(s.events.filter((e) => e.type === "end")).toHaveLength(1);
  });

  test("abort() while streaming ends the run quietly; nothing partial is stored; the next prompt works", async () => {
    const s = setup([hang("half a thou"), say("fresh start")]);
    const p = s.agent.prompt("one");
    await waitFor(() => s.events.some((e) => e.type === "text"));
    s.agent.abort();
    const settled = await Promise.race([p.then(() => "settled"), sleep(2_000).then(() => "hung")]);
    expect(settled).toBe("settled");
    expect(types(s.events)).toEqual(["user", "end"]); // a user abort is not an error
    expect(s.agent.messages).toEqual([]); // nothing partial, and the aborted prompt is retracted
    await s.agent.prompt("two");
    expect(s.agent.messages.at(-1)).toEqual({ role: "assistant", content: "fresh start" });
    expectValidHistory(s.agent.messages);
  });

  test("abort() during a tool: the running tool and the rest get 'aborted' results, and the model is not called again", async () => {
    const s = setup([use([call("slow"), call("echo")]), say("never")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!s.gates.slow);
    s.agent.abort();
    expect(await Promise.race([p.then(() => "settled"), sleep(2_000).then(() => "hung")])).toBe("settled");
    expect(s.calls).toHaveLength(1);
    expect(s.ran.map((r) => r.name)).toEqual(["slow"]);
    expect(s.events.filter((e) => e.type === "tool_end").map((e: any) => e.error)).toEqual([true, true]);
    const results = toolMsgs(s.agent.messages);
    expect(results).toHaveLength(2);
    for (const r of results) expect(r.content).toMatch(/aborted/i);
    expect(s.events.at(-1)).toEqual({ type: "end" });
    expectValidHistory(s.agent.messages);
  });

  test("abort() while waiting for approval ends the run even if approve() never answers", async () => {
    // Ctrl+C at the [y/n/a] prompt: the UI may never resolve the pending approval
    const s = setup([use([call("danger"), call("echo")]), say("never")], { approve: () => new Promise(() => {}) });
    const p = s.agent.prompt("go");
    await waitFor(() => s.asked.length === 1);
    s.agent.abort();
    expect(await Promise.race([p.then(() => "settled"), sleep(2_000).then(() => "hung")])).toBe("settled");
    expect(s.ran).toHaveLength(0);
    const results = toolMsgs(s.agent.messages);
    expect(results).toHaveLength(2);
    for (const r of results) expect(r.content).toMatch(/aborted/i);
    expect(s.calls).toHaveLength(1);
    expectValidHistory(s.agent.messages);
  });

  test("abort() ends the run even when the running tool ignores the signal", async () => {
    const stuck: Tool = {
      name: "stuck",
      description: "never settles, ignores signal",
      parameters: { type: "object", properties: {}, required: [] },
      run: () => new Promise(() => {}),
    };
    let started = false;
    const { provider, calls } = script(use([call("stuck"), call("stuck")]), say("after")); // the aborted run makes no 2nd call
    const agent = createAgent({
      provider,
      tools: [stuck],
      cwd: "/x",
      approve: async () => "yes",
      onEvent: (e) => {
        if (e.type === "tool_start") started = true;
      },
    });
    const p = agent.prompt("go");
    await waitFor(() => started);
    agent.abort();
    expect(await Promise.race([p.then(() => "settled"), sleep(2_000).then(() => "hung")])).toBe("settled");
    expect(toolMsgs(agent.messages).map((m) => m.content)).toEqual(["aborted", "aborted"]);
    expect(calls).toHaveLength(1);
    await agent.prompt("next"); // not stuck "busy"
    expect(agent.messages.at(-1)).toEqual({ role: "assistant", content: "after" });
  });

  test("approve() gets the run's signal so the UI can cancel its prompt on Ctrl+C", async () => {
    let seen: AbortSignal | undefined;
    const { provider } = script(use([call("danger")]), say("never"));
    const agent = createAgent({
      provider,
      tools: fakeTools().tools,
      cwd: "/x",
      onEvent: () => {},
      approve: ((_c: ToolCall, _t: Tool, signal: AbortSignal) => {
        seen = signal;
        return new Promise(() => {});
      }) as any,
    });
    const p = agent.prompt("go");
    await waitFor(() => !!seen);
    expect(seen!.aborted).toBe(false);
    agent.abort();
    await p;
    expect(seen!.aborted).toBe(true);
  });

  test("approve() rejecting because of the abort is reported as 'aborted', not as an approval failure", async () => {
    // a raw (non-async) approve, so its rejection is not delayed behind the abort by an extra wrapper
    let cancel!: (e: Error) => void;
    const { provider } = script(use([call("danger"), call("echo")]), say("never"));
    const agent = createAgent({
      provider,
      tools: fakeTools().tools,
      cwd: "/x",
      onEvent: () => {},
      approve: () => new Promise((_, rej) => (cancel = rej)),
    });
    const p = agent.prompt("go");
    await waitFor(() => !!cancel);
    cancel(new Error("prompt cancelled")); // Ctrl+C: the UI tears its prompt down first...
    agent.abort(); // ...and the abort lands in the same tick
    await p;
    expect(toolMsgs(agent.messages).map((m) => m.content)).toEqual(["aborted", "aborted"]);
  });

  test("abort() lets a tool that is tearing down finish (briefly) before the run ends", async () => {
    let settledAt = 0;
    const slowStop: Tool = {
      name: "slowstop",
      description: "takes 300ms to clean up after abort",
      parameters: { type: "object", properties: {}, required: [] },
      run: (_a, { signal }) =>
        new Promise((_, rej) =>
          signal.addEventListener(
            "abort",
            () =>
              setTimeout(() => {
                settledAt = Date.now();
                rej(new Error("killed"));
              }, 300),
            { once: true },
          ),
        ),
    };
    let started = false;
    const { provider } = script(use([call("slowstop")]));
    const agent = createAgent({
      provider,
      tools: [slowStop],
      cwd: "/x",
      approve: async () => "yes",
      onEvent: (e) => {
        if (e.type === "tool_start") started = true;
      },
    });
    const p = agent.prompt("go");
    await waitFor(() => started);
    agent.abort();
    await p;
    const endedAt = Date.now();
    expect(settledAt).toBeGreaterThan(0); // the tool's teardown ran to completion...
    expect(endedAt).toBeGreaterThanOrEqual(settledAt); // ...before the run ended, so the next run can't overlap it
    expect(toolMsgs(agent.messages)[0]!.content).toMatch(/aborted/i);
  });

  test("a reply that completes in the same moment as abort() is not stored either", async () => {
    // race: the router finishes just as the user hits Ctrl+C, so the provider returns normally instead of throwing
    let agentRef!: ReturnType<typeof createAgent>;
    const racing: Turn = async function* () {
      yield { type: "text", delta: "done" };
      agentRef.abort();
      yield {
        type: "done",
        message: { role: "assistant", content: "done", tool_calls: [call("echo")] },
        finishReason: "tool_calls",
      };
    };
    const s = setup([racing, say("never")]);
    agentRef = s.agent;
    await s.agent.prompt("go");
    expect(s.agent.messages).toEqual([]); // nothing from the aborted turn, and the prompt is retracted
    expect(s.ran).toHaveLength(0);
    expect(s.calls).toHaveLength(1);
  });

  test("abort() drops queued steers and follow-ups", async () => {
    const s = setup([use([call("slow")]), say("next run")]);
    const p = s.agent.prompt("go");
    await waitFor(() => !!s.gates.slow);
    s.agent.steer("s1");
    s.agent.followUp("f1");
    s.agent.abort();
    expect(await Promise.race([p.then(() => "settled"), sleep(2_000).then(() => "hung")])).toBe("settled");
    expect(s.calls).toHaveLength(1);
    await s.agent.prompt("again");
    expect(s.calls[1]!.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["go", "again"]);
    // nothing from the aborted run may surface later either
    expect(s.calls).toHaveLength(2);
    expect(s.agent.messages.filter((m) => m.role === "user").map((m) => m.content)).toEqual(["go", "again"]);
    expect(s.events.filter((e) => e.type === "error")).toHaveLength(0);
  });

  test("each run gets a fresh signal: a new prompt after abort is not born aborted", async () => {
    let seen: AbortSignal | undefined;
    const peek: Turn = async function* (_m, _t, signal) {
      seen = signal;
      yield* say("ok")(_m, _t, signal);
    };
    const s = setup([hang(), peek]);
    const p = s.agent.prompt("one");
    await waitFor(() => s.events.some((e) => e.type === "text"));
    s.agent.abort();
    await p;
    await s.agent.prompt("two");
    expect(seen?.aborted).toBe(false);
  });

  test("finish_reason 'length' is reported as an error, and the reply is still handled", async () => {
    const s = setup([say("This answer was cut of", "length")]);
    await s.agent.prompt("hi");
    expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/length|cut off|truncat/i);
    expect(s.agent.messages.at(-1)).toEqual({ role: "assistant", content: "This answer was cut of" });
    expect(s.calls).toHaveLength(1);
    expect(s.events.at(-1)).toEqual({ type: "end" });
  });

  test("a tool call cut off by 'length' (broken JSON) still gets exactly one result", async () => {
    const cut: Turn = async function* () {
      yield {
        type: "done",
        message: { role: "assistant", content: null, tool_calls: [call("echo", '{"path": "a')] },
        finishReason: "length",
      };
    };
    const s = setup([cut, say("retrying")]);
    await s.agent.prompt("go");
    expect(s.ran).toHaveLength(0);
    expect(toolMsgs(s.agent.messages)).toHaveLength(1);
    expect(toolMsgs(s.agent.messages)[0]!.content).toMatch(/json/i);
    expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/length|cut off|truncat/i); // length is always reported
    expect(s.calls).toHaveLength(2); // the model gets the error result and can retry
    expectValidHistory(s.agent.messages);
  });

  test("a steer or follow-up queued while the model returns an EMPTY reply is not lost", async () => {
    for (const via of ["steer", "followUp"] as const) {
      let release!: () => void;
      const emptyLater: Turn = async function* () {
        await new Promise<void>((r) => (release = r));
        yield { type: "done", message: { role: "assistant", content: "" }, finishReason: "stop" };
      };
      const s = setup([emptyLater, say("handled it")]);
      const p = s.agent.prompt("go");
      await waitFor(() => !!release);
      s.agent[via]("please do X");
      release();
      await p;
      expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/empty/i); // still reported
      expect(s.calls).toHaveLength(2);
      // the empty reply was not stored, so "go" is still unanswered: the queued text joins that turn, never a 2nd user turn
      const sent = s.calls[1]!.messages;
      expect(sent.map((m) => m.role)).toEqual(["user"]);
      expect(sent[0]!.content).toBe("go\n\nplease do X");
      expectValidHistory(s.agent.messages);
    }
  });

  test("steer() and followUp() while idle change nothing", async () => {
    const s = setup([say("ok")]);
    s.agent.steer("ignored");
    s.agent.followUp("ignored too");
    expect(s.agent.messages).toEqual([]);
    expect(s.events).toEqual([]);
    await s.agent.prompt("real");
    expect(s.calls[0]!.messages).toEqual([{ role: "user", content: "real" }]);
    expect(s.calls).toHaveLength(1); // the idle follow-up was not queued for later
    expect(s.agent.messages).toEqual([
      { role: "user", content: "real" },
      { role: "assistant", content: "ok" },
    ]);
  });

  test("the loop never prints: all output goes through onEvent", async () => {
    // assumes bun runs test files one after another (its default), so nothing else prints in this window
    const orig = {
      log: console.log,
      error: console.error,
      warn: console.warn,
      info: console.info,
      debug: console.debug,
      trace: console.trace,
    };
    const write = process.stdout.write,
      ewrite = process.stderr.write;
    const printed: unknown[] = [];
    console.log =
      console.error =
      console.warn =
      console.info =
      console.debug =
      console.trace =
        (...a: unknown[]) => {
          printed.push(a);
        };
    process.stdout.write = process.stderr.write = ((c: unknown) => (printed.push(c), true)) as any;
    try {
      const failing: Turn = async function* () {
        throw new Error("x");
      };
      const s = setup([use([call("boom"), call("nope"), call("echo", "{bad")], "Let me check"), failing]); // text, tools, then a provider error
      await s.agent.prompt("go");
    } finally {
      Object.assign(console, orig);
      process.stdout.write = write;
      process.stderr.write = ewrite;
    }
    expect(printed).toEqual([]);
  });
});

// ---------- round 6 (PR 6): tools that cannot be remembered, and a fail-closed approval gate ----------
describe("L3 errors and recovery (round 6)", () => {
  test("an approval that is not yes/no/always (undefined, a typo, null) denies: the gate fails closed", async () => {
    for (const odd of [undefined, "", "Yes", null, "maybe"]) {
      const s = setup([use([call("danger")]), say("ok")], { approve: async () => odd as any });
      await s.agent.prompt("go");
      expect({ odd, ran: s.ran.map((r) => r.name) }).toEqual({ odd, ran: [] });
      expect(toolMsgs(s.agent.messages)[0]!.content).toMatch(/denied|declined/i);
      expectValidHistory(s.agent.messages);
    }
  });
});

describe("L4 real-world edges (round 6)", () => {
  test("'always' on a tool with alwaysable:false runs that call once and asks again next time", async () => {
    const s = setup([use([call("danger")]), use([call("danger")]), say("ok")], { approve: async () => "always" });
    // mark the fake dangerous tool as not rememberable (like `write`) before the run
    const t = (s as any).tools.find((x: Tool) => x.name === "danger") as Tool & { alwaysable?: boolean };
    t.alwaysable = false;
    await s.agent.prompt("go");
    expect(s.ran.map((r) => r.name)).toEqual(["danger", "danger"]); // each call ran: "always" was a yes, never a denial
    expect(s.asked).toEqual(["danger", "danger"]); // and it was not remembered: the second call asked again
    expectValidHistory(s.agent.messages);
  });
});

// ---------- issue 121: cut-off replies must never execute tool calls ----------
describe("L3 errors and recovery (issue 121: cut-off replies never run tools)", () => {
  const cutOff = (calls: ToolCall[], finishReason: "length" | "content_filter"): Turn =>
    async function* () {
      yield { type: "done", message: { role: "assistant", content: null, tool_calls: calls }, finishReason };
    };

  test("finish_reason 'length' with a syntactically valid tool call runs nothing and returns an error result", async () => {
    const c = call("echo", { x: 1 });
    const s = setup([cutOff([c], "length"), say("retrying")]);
    await s.agent.prompt("go");
    expect(s.ran).toHaveLength(0);
    expect(s.asked).toEqual([]);
    const results = toolMsgs(s.agent.messages);
    expect(results).toHaveLength(1);
    expect(results[0]!.tool_call_id).toBe(c.id);
    expect(results[0]!.content).toMatch(/not executed.*reply ended early.*length/i);
    expect(results[0]!.content).toMatch(/json/i);
    expect(s.events.filter((e) => e.type === "tool_end").map((e: any) => [e.call.id, e.error])).toEqual([[c.id, true]]);
    expect(s.events.filter((e) => e.type === "tool_start")).toHaveLength(0);
    expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/length/i);
    expect(s.calls).toHaveLength(2); // the model gets the error result and can re-issue with complete arguments
    expectValidHistory(s.agent.messages);
  });

  test("finish_reason 'length' with a multi-call batch runs none of them and settles every call in order", async () => {
    const a = call("echo", { a: 1 });
    const b = call("danger", { b: 2 }); // dangerous: reaching execute() would ask for approval
    const s = setup([cutOff([a, b], "length"), say("retrying")]);
    await s.agent.prompt("go");
    expect(s.ran).toEqual([]);
    expect(s.asked).toEqual([]); // no approval was requested either
    const results = toolMsgs(s.agent.messages);
    expect(results.map((m) => m.tool_call_id)).toEqual([a.id, b.id]);
    for (const m of results) expect(m.content).toMatch(/not executed.*reply ended early.*length/i);
    expect(s.events.filter((e) => e.type === "tool_end").map((e: any) => [e.call.id, e.error])).toEqual([
      [a.id, true],
      [b.id, true],
    ]);
    expect(s.events.filter((e) => e.type === "tool_start")).toHaveLength(0);
    expect(s.events.filter((e) => e.type === "error")).toHaveLength(1);
    expect(s.calls).toHaveLength(2);
    expectValidHistory(s.agent.messages);
  });

  test("finish_reason 'content_filter' with a syntactically valid tool call runs nothing and stops the loop", async () => {
    const c = call("echo", { x: 1 });
    const s = setup([cutOff([c], "content_filter"), say("must not be called")]);
    await s.agent.prompt("go");
    expect(s.ran).toHaveLength(0);
    expect(s.asked).toEqual([]);
    const results = toolMsgs(s.agent.messages);
    expect(results).toHaveLength(1);
    expect(results[0]!.tool_call_id).toBe(c.id);
    expect(results[0]!.content).toMatch(/not executed.*reply ended early.*content_filter/i);
    expect(s.events.filter((e) => e.type === "tool_end").map((e: any) => [e.call.id, e.error])).toEqual([[c.id, true]]);
    expect(s.events.filter((e) => e.type === "tool_start")).toHaveLength(0);
    expect(String((s.events.find((e) => e.type === "error") as any)?.error)).toMatch(/content_filter|filter/i);
    expect(s.calls).toHaveLength(1); // no second model call after a content-filter cutoff
    expect(s.events.at(-1)).toEqual({ type: "end" });
    expectValidHistory(s.agent.messages);
  });
});
