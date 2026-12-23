import { afterEach, describe, expect, test } from "bun:test";
import { createProvider, type AssistantMessage, type Message } from "../src/provider.ts";
import {
  mergeReasoningDetails,
  sanitizeReasoningForReplay,
  stripReasoningStrings,
  type Detail,
} from "../src/reasoning.ts";

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
});

const sse = (chunks: unknown[]) => {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
};

describe("L1 contract basics (reasoning replay #19/#20/#23)", () => {
  test("#19 two turns with identical reasoning.text and different signatures both survive", () => {
    const out = sanitizeReasoningForReplay([
      {
        role: "assistant",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
        reasoning: "I'll check the file.",
        reasoning_details: [{ type: "reasoning.text", text: "I'll check the file.", signature: "sig-1" }],
      },
      {
        role: "assistant",
        tool_calls: [{ id: "c2", type: "function", function: { name: "read", arguments: "{}" } }],
        reasoning: "I'll check the file.",
        reasoning_details: [{ type: "reasoning.text", text: "I'll check the file.", signature: "sig-2" }],
      },
    ] as any);
    expect(out[0]!.reasoning_details).toHaveLength(1);
    expect(out[1]!.reasoning_details).toHaveLength(1);
    expect((out[1]!.reasoning_details![0] as Detail).signature).toBe("sig-2");
    expect(out[1]!.reasoning).toBe("I'll check the file.");
  });

  test("#23 piecewise repeated encrypted blob collapses (A,B,A,B -> AB)", () => {
    const acc: Detail[] = [];
    for (const part of ["A", "B", "A", "B"]) {
      mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", id: "e1", data: part }]);
    }
    expect(acc).toHaveLength(1);
    expect(acc[0]!.data).toBe("AB");
  });

  test("#20 stripReasoningStrings omits reasoning/reasoning_content without mutating input", () => {
    const orig: Message[] = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: null,
        reasoning: "r1",
        reasoning_content: "rc1",
        reasoning_details: [{ type: "reasoning.encrypted", id: "e", data: "abc" }],
        tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }],
      },
    ];
    const res = stripReasoningStrings(orig);
    expect(res.stripped).toBe(true);
    expect("reasoning" in res.messages[1]!).toBe(false);
    expect("reasoning_content" in res.messages[1]!).toBe(false);
    expect((res.messages[1] as AssistantMessage).reasoning_details).toEqual([{ type: "reasoning.encrypted", id: "e", data: "abc" }]);
    expect((orig[1] as AssistantMessage).reasoning).toBe("r1");
    expect((orig[1] as AssistantMessage).reasoning_content).toBe("rc1");
    expect(stripReasoningStrings(res.messages).stripped).toBe(false);
  });
});

describe("L2 format (reasoning replay #19/#20/#23)", () => {
  test("#19 duplicate same signature still dedupes; unsigned text still dedupes by text", () => {
    const out = sanitizeReasoningForReplay([
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "same", signature: "s1" }] },
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "different-text-same-sig", signature: "s1" }] },
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "u1", format: "unknown" }] },
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "u1", format: "unknown" }] },
    ] as any);
    expect(out[0]!.reasoning_details).toHaveLength(1);
    expect(out[1]!.reasoning_details).toHaveLength(0);
    expect(out[2]!.reasoning_details).toHaveLength(1);
    expect(out[3]!.reasoning_details).toHaveLength(0);
  });

  test("#23 handles triple repeat, re-chunked repeat, whole repeat, mismatch, and incomplete prefix", () => {
    const mergeSeq = (parts: string[]) => {
      const acc: Detail[] = [];
      for (const data of parts) mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", id: "e", data }]);
      return acc[0]!.data;
    };
    expect(mergeSeq(["A", "B", "A", "B", "A", "B"])).toBe("AB");
    expect(mergeSeq(["AB", "CD", "ABC", "D"])).toBe("ABCD");
    expect(mergeSeq(["A", "B", "AB"])).toBe("AB");
    expect(mergeSeq(["A", "B", "A", "C"])).toBe("ABAC");
    expect(mergeSeq(["A", "B", "A"])).toBe("ABA");
  });
});

describe("L3 errors (reasoning replay #19/#20/#23)", () => {
  test("#20 unrelated HTTP 400 and HTTP 500 do NOT retry", async () => {
    for (const [status, body] of [
      [400, { error: { message: "context length exceeded" } }],
      [500, { error: { message: "property reasoning is unsupported" } }],
    ] as const) {
      let calls = 0;
      server = Bun.serve({
        port: 0,
        fetch() {
          calls++;
          return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
        },
      });
      const p = createProvider({
        baseUrl: `http://localhost:${server.port}/v1`,
        apiKey: "sk-test",
        model: "m",
        maxRetries: 0,
      });
      const msgs: Message[] = [
        { role: "user", content: "hi" },
        { role: "assistant", content: "ok", reasoning: "think", reasoning_content: "think" },
        { role: "user", content: "next" },
      ];
      let threw = false;
      try {
        for await (const _ of p(msgs, [], new AbortController().signal)) {}
      } catch {
        threw = true;
      }
      expect(threw).toBe(true);
      expect(calls).toBe(1);
      server.stop(true);
      server = undefined;
    }
  });
});

describe("L4 real-world edges (reasoning replay #19/#20/#23)", () => {
  test("#20 strict router returning 400 unsupported reasoning retries once without reasoning strings", async () => {
    const seen: any[] = [];
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const b = (await req.json()) as any;
        seen.push(b);
        if (seen.length === 1) {
          return new Response(
            JSON.stringify({ error: { message: "property 'reasoning' is unsupported" } }),
            { status: 400, headers: { "content-type": "application/json" } },
          );
        }
        return sse([{ choices: [{ index: 0, delta: { content: "recovered" }, finish_reason: "stop" }] }]);
      },
    });
    const p = createProvider({
      baseUrl: `http://localhost:${server.port}/v1`,
      apiKey: "sk-test",
      model: "m",
      maxRetries: 0,
    });
    const msgs: Message[] = [
      { role: "user", content: "hi" },
      { role: "assistant", content: "first", reasoning: "r1", reasoning_content: "rc1" },
      { role: "user", content: "next" },
    ];
    let text = "";
    for await (const e of p(msgs, [], new AbortController().signal)) {
      if (e.type === "text") text += e.delta;
    }
    expect(text).toBe("recovered");
    expect(seen).toHaveLength(2);
    expect(seen[0].messages[1].reasoning).toBe("r1");
    expect(seen[0].messages[1].reasoning_content).toBe("rc1");
    expect("reasoning" in seen[1].messages[1]).toBe(false);
    expect("reasoning_content" in seen[1].messages[1]).toBe(false);
  });
});
