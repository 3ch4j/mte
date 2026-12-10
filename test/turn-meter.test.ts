// Tests for the FreeHand-inspired system prompt rework & ephemeral turn/elapsed context meter.
// Levels per CLAUDE.md: L1 contract -> L2 format -> L3 errors -> L4 real-world edges.
import { describe, expect, test } from "bun:test";
import { createAgent, type AgentEvent } from "../src/agent.ts";
import { fmtElapsed } from "../src/context.ts";
import type { AssistantMessage, Message, Provider } from "../src/provider.ts";
import type { Tool } from "../src/tools/index.ts";

const makeProvider = (replies: (AssistantMessage | (() => AssistantMessage))[]) => {
  const sent: Message[][] = [];
  let i = 0;
  const provider: Provider = async function* (messages) {
    sent.push(messages.map((m) => ({ ...m })));
    const next = replies[i++];
    const message = typeof next === "function" ? next() : next ?? { role: "assistant", content: "done" };
    yield { type: "done", message, finishReason: "stop" };
  };
  return { provider, sent };
};

const echoTool: Tool = {
  name: "echo",
  description: "echo text",
  parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  async run(args) {
    return String(args.text ?? "");
  },
};

describe("L1 turn/elapsed context meter contract", () => {
  test("formatContextMeter receives (messages, { turn, maxTurns, elapsedMs }) and rides ephemerally on sent[last]", async () => {
    let clock = 10_000;
    const seenMeta: Array<{ turn: number; maxTurns: number; elapsedMs: number } | undefined> = [];
    const { provider, sent } = makeProvider([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: '{"text":"hello"}' } }],
      },
      () => {
        clock += 2_500;
        return { role: "assistant", content: "all set" };
      },
    ]);
    const events: AgentEvent[] = [];
    const agent = createAgent({
      provider,
      tools: [echoTool],
      cwd: process.cwd(),
      maxTurns: 25,
      now: () => clock,
      formatContextMeter: (_messages, meta) => {
        seenMeta.push(meta);
        if (!meta) return undefined;
        return `[context: 1k/8k (12%) · turn ${meta.turn}/${meta.maxTurns} · elapsed ${fmtElapsed(meta.elapsedMs)}]`;
      },
      approve: async () => "yes",
      onEvent: (e) => events.push(e),
    });

    await agent.prompt("hi");

    expect(seenMeta).toEqual([
      { turn: 1, maxTurns: 25, elapsedMs: 0 },
      { turn: 2, maxTurns: 25, elapsedMs: 0 },
    ]);
    expect(sent[0]!.at(-1)).toMatchObject({ role: "user", content: "hi\n\n[context: 1k/8k (12%) · turn 1/25 · elapsed 0s]" });
    expect(sent[1]!.at(-1)).toMatchObject({ role: "tool", content: "hello\n\n[context: 1k/8k (12%) · turn 2/25 · elapsed 0s]" });
    // Stored history and UI tool_end never contain the ephemeral meter.
    expect(JSON.stringify(agent.messages)).not.toContain("[context:");
    const toolEnd = events.find((e) => e.type === "tool_end");
    expect(toolEnd && toolEnd.type === "tool_end" ? toolEnd.result : "").toBe("hello");
  });
});

describe("L2 fmtElapsed formatting", () => {
  test("formats sub-minute durations with one decimal (stripping .0) and >=60s symmetrically as XmYYs", () => {
    expect(fmtElapsed(0)).toBe("0s");
    expect(fmtElapsed(4_200)).toBe("4.2s");
    expect(fmtElapsed(5_000)).toBe("5s");
    expect(fmtElapsed(59_949)).toBe("59.9s");
    expect(fmtElapsed(59_950)).toBe("1m00s");
    expect(fmtElapsed(60_000)).toBe("1m00s");
    expect(fmtElapsed(65_000)).toBe("1m05s");
    expect(fmtElapsed(65_499)).toBe("1m05s");
    expect(fmtElapsed(65_500)).toBe("1m06s");
    expect(fmtElapsed(119_500)).toBe("2m00s");
    expect(fmtElapsed(-500)).toBe("0s");
    expect(fmtElapsed(Number.NaN)).toBe("0s");
    expect(fmtElapsed(Number.POSITIVE_INFINITY)).toBe("0s");
  });
});

describe("L3 meter error resilience and whitespace guard", () => {
  test("whitespace-only meter return appends nothing and a throwing meter never breaks the loop", async () => {
    let calls = 0;
    const { provider, sent } = makeProvider([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: '{"text":"ok"}' } }],
      },
      { role: "assistant", content: "done" },
    ]);
    const agent = createAgent({
      provider,
      tools: [echoTool],
      cwd: process.cwd(),
      formatContextMeter: () => {
        calls++;
        if (calls === 1) return "   \t\n  ";
        throw new Error("meter boom");
      },
      approve: async () => "yes",
      onEvent: () => {},
    });

    await agent.prompt("hi");
    expect(sent[0]!.at(-1)).toMatchObject({ role: "user", content: "hi" });
    expect(sent[1]!.at(-1)).toMatchObject({ role: "tool", content: "ok" });
  });
});

describe("L4 multi-run reset and literal skipped tool output", () => {
  test("consecutive agent.prompt runs reset turn to 1 and elapsedMs to a fresh runStart", async () => {
    let clock = 1_000;
    const seen: Array<{ turn: number; elapsedMs: number }> = [];
    const { provider } = makeProvider([
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "echo", arguments: '{"text":"a"}' } }],
      },
      { role: "assistant", content: "first done" },
      { role: "assistant", content: "second done" },
    ]);
    const slowEcho: Tool = {
      ...echoTool,
      async run(args) {
        clock += 4_200;
        return String(args.text ?? "");
      },
    };
    const agent = createAgent({
      provider,
      tools: [slowEcho],
      cwd: process.cwd(),
      now: () => clock,
      formatContextMeter: (_messages, meta) => {
        if (meta) seen.push({ turn: meta.turn, elapsedMs: meta.elapsedMs });
        return undefined;
      },
      approve: async () => "yes",
      onEvent: () => {},
    });

    await agent.prompt("run 1");
    clock += 30_000;
    await agent.prompt("run 2");

    expect(seen).toEqual([
      { turn: 1, elapsedMs: 0 },
      { turn: 2, elapsedMs: 4_200 },
      { turn: 1, elapsedMs: 0 },
    ]);
  });

  test("a tool literally returning 'skipped: user sent a new message' is not misclassified as a skipped steer", async () => {
    const { provider } = makeProvider([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "echo", arguments: '{"text":"skipped: user sent a new message"}' },
          },
        ],
      },
      () => {
        throw new Error("provider boom");
      },
    ]);
    const agent = createAgent({
      provider,
      tools: [echoTool],
      cwd: process.cwd(),
      approve: async () => "yes",
      onEvent: () => {},
    });

    await agent.prompt("go");
    const toolMsg = agent.messages.find((m) => m.role === "tool");
    expect(toolMsg && toolMsg.role === "tool" ? toolMsg.content : "").toBe("skipped: user sent a new message");
  });
});
