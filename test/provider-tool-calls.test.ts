// Regressions for #21 (string indexes), #24 (hardened tool_calls loop), and #25 (422 reasoning hint).
import { describe, expect, spyOn, test } from "bun:test";
import { createProvider } from "../src/provider.ts";

function call(index: number | string | undefined, id: string | undefined, name: string | undefined, args: string) {
  return { index, id, type: "function", function: { name, arguments: args } };
}

function expected(id: string, name: string, args: string) {
  return { id, type: "function" as const, function: { name, arguments: args } };
}

async function stream(frames: unknown[]) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const [i, tool_calls] of frames.entries()) {
        const delta = { content: i === 0 ? "ok" : undefined, tool_calls };
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`));
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  const mock = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(body, { headers: { "content-type": "text/event-stream" } }),
  );
  try {
    const provider = createProvider({ baseUrl: "https://router.invalid/v1", apiKey: "fake", model: "test" });
    for await (const event of provider([{ role: "user", content: "hi" }], [], new AbortController().signal)) {
      if (event.type === "done") {
        expect(event.message.content).toBe("ok");
        return event.message;
      }
    }
    throw new Error("missing done event");
  } finally {
    mock.mockRestore();
  }
}

describe("L4 chat-completions tool calls from inconsistent routers (#24)", () => {
  test("a reused index with a different id redirects later fragments to the new call", async () => {
    const reply = await stream([
      [call(0, "a", "read", '{"path":"x"}')],
      [call(0, "b", "search", '{"pattern":')],
      [call(0, undefined, undefined, '"y"}')],
    ]);
    expect(reply.tool_calls).toEqual([
      expected("a", "read", '{"path":"x"}'),
      expected("b", "search", '{"pattern":"y"}'),
    ]);
  });

  test("a repeated id at the same index continues one call", async () => {
    const reply = await stream([
      [call(0, "a", "read", '{"path":')],
      [call(0, "a", undefined, '"x"}')],
    ]);
    expect(reply.tool_calls).toEqual([expected("a", "read", '{"path":"x"}')]);
  });

  for (const index of [-1, 2 ** 32]) {
    test(`index ${index} falls back to an unindexed call`, async () => {
      const reply = await stream([
        [call(index, "a", "read", '{"path":')],
        [call(undefined, undefined, undefined, '"x"}')],
      ]);
      expect(reply.tool_calls).toEqual([expected("a", "read", '{"path":"x"}')]);
    });
  }

  test("a malformed tool_calls container leaves the reply intact", async () => {
    const reply = await stream([{}, [call(0, "a", "read", "{}")]]);
    expect(reply.tool_calls).toEqual([expected("a", "read", "{}")]);
  });

  test("a null item does not discard neighboring calls", async () => {
    const reply = await stream([
      [call(0, "a", "read", "{}"), null, call(1, "b", "search", "{}")],
    ]);
    expect(reply.tool_calls).toEqual([expected("a", "read", "{}"), expected("b", "search", "{}")]);
  });
});

describe("L4 chat-completions string tool_call indexes (#21)", () => {
  test("numeric string indexes without ids keep parallel calls separate", async () => {
    const reply = await stream([
      [call("0", undefined, "read", '{"path":"a"}')],
      [call("1", undefined, "search", '{"pattern":"b"}')],
    ]);
    expect(reply.tool_calls).toHaveLength(2);
    expect(reply.tool_calls![0]!.function).toEqual({ name: "read", arguments: '{"path":"a"}' });
    expect(reply.tool_calls![1]!.function).toEqual({ name: "search", arguments: '{"pattern":"b"}' });
  });

  test("numeric string indexes merge fragments for the same slot", async () => {
    const reply = await stream([
      [call("0", "a", "read", '{"path":')],
      [call("1", "b", "search", '{"pattern":')],
      [call("0", undefined, undefined, '"a"}')],
      [call("1", undefined, undefined, '"b"}')],
    ]);
    expect(reply.tool_calls).toEqual([
      expected("a", "read", '{"path":"a"}'),
      expected("b", "search", '{"pattern":"b"}'),
    ]);
  });

  for (const index of ["abc", "-1"]) {
    test(`non-numeric string index ${JSON.stringify(index)} falls back to unindexed path`, async () => {
      const reply = await stream([
        [call(index, "a", "read", '{"path":')],
        [call(undefined, undefined, undefined, '"x"}')],
      ]);
      expect(reply.tool_calls).toEqual([expected("a", "read", '{"path":"x"}')]);
    });
  }
});

describe("L3 reasoning hint on HTTP 422 (#25)", () => {
  test("HTTP 422 with reasoning level includes the reasoning hint", async () => {
    const mock = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Invalid Parameters", { status: 422 }),
    );
    try {
      const provider = createProvider({
        baseUrl: "https://router.invalid/v1",
        apiKey: "fake",
        model: "test",
        reasoningFormat: "deepseek",
        reasoningEffort: "max",
        maxRetries: 0,
      });
      await expect(async () => {
        for await (const _ of provider([{ role: "user", content: "hi" }], [], new AbortController().signal)) {}
      }).toThrow(/HTTP 422.*\/thinking/s);
    } finally {
      mock.mockRestore();
    }
  });

  test("HTTP 500 does not include the reasoning hint", async () => {
    const mock = spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("Internal Server Error", { status: 500 }),
    );
    try {
      const provider = createProvider({
        baseUrl: "https://router.invalid/v1",
        apiKey: "fake",
        model: "test",
        reasoningFormat: "deepseek",
        reasoningEffort: "max",
        maxRetries: 0,
      });
      let msg = "";
      try {
        for await (const _ of provider([{ role: "user", content: "hi" }], [], new AbortController().signal)) {}
      } catch (e) {
        msg = e instanceof Error ? e.message : String(e);
      }
      expect(msg).toMatch(/HTTP 500/);
      expect(msg).not.toMatch(/\/thinking/);
    } finally {
      mock.mockRestore();
    }
  });
});
