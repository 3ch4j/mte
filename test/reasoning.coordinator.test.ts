// COORDINATOR-OWNED tests. The implementer makes them pass and never edits or deletes one alone (CLAUDE.md, Feature workflow).
// Contract: docs/plan-reasoning.md §7.3 and §7.5 as amended for review round 2 (docs/fix-reasoning-r2.md).
// Round 2 fixtures: H1 (an empty string is missing), H2 (extra_content keeps set keys, fills missing ones), H3 (a new id is a new block).
import { afterEach, describe, expect, test } from "bun:test";
import { createProvider, type AssistantMessage, type Message } from "../src/provider.ts";
import { mergeReasoningDetails, sanitizeReasoningForReplay, type Detail } from "../src/reasoning.ts";

let server: ReturnType<typeof Bun.serve> | undefined;
let lastBody: any;
afterEach(() => {
  server?.stop(true);
  server = undefined;
  lastBody = undefined;
});

// Fake SSE router: one chunk per piece, a short gap between them so the client really sees separate reads.
function serve(pieces: string[]) {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      lastBody = await req.json();
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        async start(c) {
          for (const p of pieces) {
            c.enqueue(enc.encode(p));
            await new Promise((r) => setTimeout(r, 2));
          }
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return `http://localhost:${server.port}/v1`;
}
const delta = (d: object) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: d }] })}\n\n`;
const DONE = "data: [DONE]\n\n";
const tool = { type: "function", function: { name: "read", description: "d", parameters: {} } };
const user: Message = { role: "user", content: "hi" };

async function run(baseUrl: string, messages: Message[] = [user]) {
  const p = createProvider({ baseUrl, apiKey: "sk-test", model: "m" });
  let done: AssistantMessage | undefined;
  for await (const e of p(messages, [tool], new AbortController().signal)) if (e.type === "done") done = e.message;
  return { message: done!, body: lastBody };
}

const merged = (...chunks: Detail[][]) => {
  const acc: Detail[] = [];
  for (const c of chunks) mergeReasoningDetails(acc, c);
  return acc;
};
const turn = (details: Detail[]) => ({ role: "assistant", content: "x", reasoning_details: details });

const ENC = "reasoning.encrypted";
const TEXT = "reasoning.text";
const SUM = "reasoning.summary";

// ---------------------------------------------------------------- L2
describe("L2 format and framing: an empty string counts as missing (H1)", () => {
  test("two encrypted blobs with id \"\" stay two blobs, data untouched", () => {
    const out = merged([{ type: ENC, id: "", data: "A" }], [{ type: ENC, id: "", data: "B" }]);
    expect(out.map((d) => d.data)).toEqual(["A", "B"]);
  });

  test("signature \"\" does not close an open text block; the real signature later does", () => {
    const out = merged([{ type: TEXT, text: "a", signature: "" }], [{ type: TEXT, text: "b" }], [{ type: TEXT, signature: "S" }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ text: "ab", signature: "S" });
  });

  test("an empty id or format on the first fragment is filled by a later real value", () => {
    const out = merged([{ type: SUM, summary: "a", id: "", format: "" }], [{ type: SUM, summary: "b", id: "s1", format: "openai-responses-v1" }]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ summary: "ab", id: "s1", format: "openai-responses-v1" });
  });
});

// ---------------------------------------------------------------- L2
describe("L2 format and framing: a new id is a new block, for every type (H3)", () => {
  test("two summaries with different ids are two details, each with its own id", () => {
    const out = merged([{ type: SUM, summary: "a", id: "s1" }], [{ type: SUM, summary: "b", id: "s2" }]);
    expect(out.map((d) => [d.summary, d.id])).toEqual([["a", "s1"], ["b", "s2"]]);
  });

  test("two unsigned text blocks (format unknown) with different ids are two details", () => {
    const out = merged(
      [{ type: TEXT, text: "a", id: "t1", format: "unknown" }],
      [{ type: TEXT, text: "b", id: "t2", format: "unknown" }],
    );
    expect(out.map((d) => [d.text, d.id])).toEqual([["a", "t1"], ["b", "t2"]]);
  });

  test("a fragment with no id still continues the open block (no over-splitting)", () => {
    const out = merged([{ type: SUM, summary: "a", id: "s1" }], [{ type: SUM, summary: "b" }], [{ type: TEXT, text: "x", id: "t1" }], [{ type: TEXT, text: "y" }]);
    expect(out.map((d) => [d.type, d.summary ?? d.text, d.id])).toEqual([[SUM, "ab", "s1"], [TEXT, "xy", "t1"]]);
  });

  test("encrypted fragments of the same id still join (unchanged rule)", () => {
    const out = merged([{ type: ENC, id: "e1", data: "AA" }], [{ type: ENC, id: "e1", data: "BB" }]);
    expect(out.map((d) => d.data)).toEqual(["AABB"]);
  });
});

// ---------------------------------------------------------------- L4
describe("L4 real-world edges: replay dedupe keys (H1)", () => {
  test("two turns of encrypted id \"\" with different data each keep their blob", () => {
    const out = sanitizeReasoningForReplay([turn([{ type: ENC, id: "", data: "A" }]), turn([{ type: ENC, id: "", data: "B" }])]);
    expect(out.map((m) => m.reasoning_details!.map((d: any) => d.data))).toEqual([["A"], ["B"]]);
  });

  test("id 0 and id \"0\" are different keys", () => {
    const out = sanitizeReasoningForReplay([turn([{ type: ENC, id: 0, data: "A" }]), turn([{ type: ENC, id: "0", data: "B" }])]);
    expect(out.map((m) => m.reasoning_details!.length)).toEqual([1, 1]);
  });

  test("a real repeated id across turns is still deduped (control)", () => {
    const out = sanitizeReasoningForReplay([turn([{ type: ENC, id: "e1", data: "A" }]), turn([{ type: ENC, id: "e1", data: "A" }])]);
    expect(out.map((m) => m.reasoning_details!.length)).toEqual([1, 0]);
  });
});

// ---------------------------------------------------------------- L4
describe("L4 real-world edges: split tool call extra_content (H2)", () => {
  const call = (extra: unknown, first: boolean) =>
    delta({
      tool_calls: [
        first
          ? { index: 0, id: "c1", type: "function", function: { name: "read", arguments: "" }, extra_content: extra }
          : { index: 0, function: { arguments: "{}" }, extra_content: extra },
      ],
    });

  test("{} first, thought signature later: the signature is kept and replayed", async () => {
    const r = await run(serve([call({}, true), call({ google: { thought_signature: "ts" } }, false), DONE]));
    expect(r.message.tool_calls![0]!.extra_content).toEqual({ google: { thought_signature: "ts" } });

    const next = await run(serve([delta({ content: "a" }), DONE]), [user, r.message]);
    const sent = next.body.messages.find((m: any) => m.role === "assistant");
    expect(sent.tool_calls[0].extra_content).toEqual({ google: { thought_signature: "ts" } });
  });

  test("an unrelated key first does not block a later signature; both are kept", () => {
    return run(serve([call({ trace: "t" }, true), call({ google: { thought_signature: "ts" } }, false), DONE])).then((r) =>
      expect(r.message.tool_calls![0]!.extra_content).toEqual({ trace: "t", google: { thought_signature: "ts" } }),
    );
  });

  test("a key already set is never replaced by a later fragment", async () => {
    const r = await run(serve([call({ google: { thought_signature: "first" } }, true), call({ google: { thought_signature: "second" } }, false), DONE]));
    expect(r.message.tool_calls![0]!.extra_content).toEqual({ google: { thought_signature: "first" } });
  });
});
