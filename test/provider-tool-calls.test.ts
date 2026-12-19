// Coordinator-owned black-box regressions for #24.
import { describe, expect, spyOn, test } from "bun:test";
import { createProvider } from "../src/provider.ts";

function call(index: number | undefined, id: string | undefined, name: string | undefined, args: string) {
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

describe("L4 chat-completions tool calls from inconsistent routers", () => {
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
