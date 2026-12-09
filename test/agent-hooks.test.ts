// Black-box tests for the agent hooks added by feat/memory-context (plan §5.5).
import { describe, expect, test } from "bun:test";
import { createAgent, type AgentEvent } from "../src/agent.ts";
import type { AssistantMessage, Message, Provider, ToolCall, Usage } from "../src/provider.ts";
import type { Tool } from "../src/tools/index.ts";

type Reply = { content?: string | null; calls?: ToolCall[]; usage?: Usage };
function scripted(replies: Reply[], sent: Message[][] = [], gate?: Promise<void>): Provider {
  return async function* (messages) {
    sent.push(messages);
    const r = replies.shift();
    if (!r) throw new Error("unexpected provider call");
    if (r.content) yield { type: "text", delta: r.content };
    if (gate) await gate;
    const message: AssistantMessage = {
      role: "assistant",
      content: r.content ?? (r.calls?.length ? null : ""),
      ...(r.calls?.length && { tool_calls: r.calls }),
    };
    yield {
      type: "done",
      message,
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
const call = (id: string, text: string): ToolCall => ({ id, type: "function", function: { name: "echo", arguments: JSON.stringify({ text }) } });

function make(provider: Provider, o: Partial<Parameters<typeof createAgent>[0]> = {}) {
  const events: AgentEvent[] = [];
  const agent = createAgent({
    provider,
    tools: [echo],
    cwd: "/tmp",
    approve: async () => "yes",
    onEvent: (e) => events.push(e),
    ...o,
  });
  return { agent, events };
}

const roles = (messages: readonly Message[]) => messages.map((m) => m.role);
const types = (events: AgentEvent[]) => events.map((e) => e.type).filter((t) => t !== "text");
const textOf = (m: Message) => (m.role === "assistant" ? m.content ?? "" : m.content);

describe("L1 contract basics", () => {
  test("onMessage receives every committed message, and usage returns a context status", async () => {
    const usage: Usage = { prompt_tokens: 100, completion_tokens: 5, cached_tokens: 64 };
    const persisted: { message: Message; usage?: Usage }[] = [];
    const counted: [Usage, number][] = [];
    const { agent, events } = make(scripted([{ content: "hello", usage }]), {
      onMessage: (message, u) => { persisted.push({ message, usage: u }); },
      onUsage: (u, count) => {
        counted.push([u, count]);
        return { used: 105, limit: 1000, compactLimit: 800, percent: 11, source: "usage", cachedTokens: 64 };
      },
    });
    await agent.prompt("hi");
    expect(roles(persisted.map((p) => p.message))).toEqual(["user", "assistant"]);
    expect(persisted[1]!.usage).toEqual(usage);
    expect(counted).toHaveLength(1);
    expect(counted[0]![1]).toBe(2); // the history including the committed reply
    const ev = events.find((e) => e.type === "usage");
    expect(ev).toMatchObject({ type: "usage", usage, context: { used: 105, limit: 1000, percent: 11, source: "usage" } });
  });
});

describe("L2 format and framing", () => {
  test("beforeModelCall can replace the history sent to the provider", async () => {
    const sent: Message[][] = [];
    let first = true;
    const { agent } = make(scripted([{ content: "ok" }], sent), {
      beforeModelCall: async () => {
        if (!first) return;
        first = false;
        return [{ role: "user", content: "replaced" }];
      },
    });
    await agent.prompt("original");
    expect(sent[0]!.filter((m) => m.role !== "system").map(textOf)).toEqual(["replaced"]);
    expect(agent.messages.map(textOf)).toEqual(["replaced", "ok"]);
  });

  test("replaceMessages works while idle and refuses while a run is in progress", async () => {
    const gate = Promise.withResolvers<void>();
    const { agent, events } = make(scripted([{ content: "slow" }], [], gate.promise));
    agent.replaceMessages([{ role: "user", content: "seeded" }]);
    expect(agent.messages).toEqual([{ role: "user", content: "seeded" }]);
    const run = agent.prompt("hi");
    expect(() => agent.replaceMessages([])).toThrow("agent is busy: cannot modify history while running");
    gate.resolve();
    await run;
    expect(types(events)).toContain("end");
    expect(agent.messages.at(-1)!.role).toBe("assistant");
    agent.replaceMessages([]);
    expect(agent.messages).toEqual([]);
  });
});

describe("L3 errors and recovery", () => {
  test("a throwing onMessage hook never breaks the run", async () => {
    const { agent, events } = make(scripted([{ content: "fine" }]), {
      onMessage: () => { throw new Error("disk full"); },
    });
    await agent.prompt("hi");
    expect(types(events)).not.toContain("error");
    expect(agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "fine" });
  });

  test("a throwing beforeModelCall becomes an error event and the next run still works", async () => {
    let fail = true;
    const { agent, events } = make(scripted([{ content: "ok" }]), {
      beforeModelCall: async () => {
        if (fail) throw new Error("compact exploded");
        return;
      },
    });
    await agent.prompt("one");
    expect(events.find((e) => e.type === "error")).toMatchObject({ type: "error" });
    fail = false;
    await agent.prompt("two");
    expect(agent.messages.at(-1)).toMatchObject({ role: "assistant", content: "ok" });
  });
});

describe("L4 real-world edges", () => {
  test("tool results are persisted in order between the assistant calls", async () => {
    const persisted: Message[] = [];
    const { agent } = make(scripted([{ calls: [call("c1", "one")] }, { content: "done" }]), {
      onMessage: (message) => { persisted.push(message); },
    });
    await agent.prompt("go");
    expect(roles(persisted)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(persisted[2]).toMatchObject({ role: "tool", tool_call_id: "c1", content: "echo:one" });
  });

  test("a router without usage emits no usage event", async () => {
    const { agent, events } = make(scripted([{ content: "plain" }]));
    await agent.prompt("hi");
    expect(events.filter((e) => e.type === "usage")).toHaveLength(0);
  });

  test("an async onMessage rejection is swallowed too", async () => {
    const { agent, events } = make(scripted([{ content: "ok" }]), {
      onMessage: async () => { throw new Error("async disk full"); },
    });
    await agent.prompt("hi");
    expect(types(events)).toContain("end");
    expect(agent.messages).toHaveLength(2);
  });
});
