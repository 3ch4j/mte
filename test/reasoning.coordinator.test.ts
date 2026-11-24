// COORDINATOR-OWNED tests. The implementer makes them pass and never edits or deletes one alone (CLAUDE.md, Feature workflow).
// Contract: docs/plan-reasoning.md §7.3 and §7.5 as amended for review rounds 2 and 3 (docs/fix-reasoning-r2.md, docs/fix-reasoning-r3.md).
// Round 2 fixtures: H1 (an empty string is missing), H2 (extra_content keeps set keys, fills missing ones), H3 (a new id is a new block).
// Round 3 fixtures: D2 (a signature-only fragment closes the open text block, whatever its id), D3 (extra_content merges at
// every depth), finding 9 (an object id is compared by content), and format "" (missing, so it defaults to Claude).
import { afterEach, describe, expect, test } from "bun:test";
import { createProvider, type AssistantMessage, type Message } from "../src/provider.ts";
import { mergeExtraContent, mergeReasoningDetails, sanitizeReasoningForReplay, type Detail } from "../src/reasoning.ts";

const servers: ReturnType<typeof Bun.serve>[] = [];
let lastBody: any;
afterEach(() => {
  for (const s of servers) s.stop(true);
  servers.length = 0;
  lastBody = undefined;
});

// Fake SSE router: one chunk per piece, a short gap between them so the client really sees separate reads.
// Every server is tracked so afterEach stops the ones a test did not replace.
function serve(pieces: string[]) {
  const s = Bun.serve({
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
  servers.push(s);
  return `http://localhost:${s.port}/v1`;
}
const delta = (d: object) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: d }] })}\n\n`;
const DONE = "data: [DONE]\n\n";
const tool = { type: "function" as const, function: { name: "read", description: "d", parameters: {} } };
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

// ---------------------------------------------------------------- L2
describe("L2 format and framing: a signature-only fragment closes the open text block, whatever its id (D2)", () => {
  test("a signature-only fragment with a different id signs the open block and keeps its first id", () => {
    const out = merged(
      [{ type: TEXT, text: "a", id: "t1", format: "unknown" }],
      [{ type: TEXT, signature: "S", id: "t2", format: "unknown" }],
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ type: TEXT, text: "a", signature: "S", id: "t1" });
  });

  test("a text-less, signature-less fragment with a different id does not close the open block", () => {
    const out = merged([{ type: TEXT, text: "a", id: "t1", format: "unknown" }], [{ type: TEXT, id: "t2" }]);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ type: TEXT, id: "t2" });
  });

  test("a text fragment with a signature and a different id starts a new block, not a signature-only close", () => {
    const out = merged(
      [{ type: TEXT, text: "a", id: "t1", format: "unknown" }],
      [{ type: TEXT, text: "b", signature: "S", id: "t2", format: "unknown" }],
    );
    expect(out).toHaveLength(2);
    expect(out.map((d) => [d.text, d.signature, d.id])).toEqual([
      ["a", undefined, "t1"],
      ["b", "S", "t2"],
    ]);
  });

  test("an encrypted fragment without an id after an id-carrying blob starts a new block", () => {
    const out = merged([{ type: ENC, id: "e1", data: "A" }], [{ type: ENC, data: "B" }]);
    expect(out.map((d) => d.data)).toEqual(["A", "B"]);
  });

  test("a summary fragment carrying a signature and a different id starts a new block", () => {
    const out = merged([{ type: SUM, summary: "a", id: "s1" }], [{ type: SUM, signature: "X", id: "s2" }]);
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ type: SUM, signature: "X", id: "s2" });
  });
});

// ---------------------------------------------------------------- L2
describe("L2 format and framing: format \"\" means the default Claude format (finding 4)", () => {
  const detailsAfter = (detail: Detail) =>
    (sanitizeReasoningForReplay([turn([detail])])[0]!.reasoning_details ?? []) as Detail[];

  test("a text block with format \"\" and no signature is dropped", () => {
    expect(detailsAfter({ type: TEXT, text: "a", format: "" })).toHaveLength(0);
  });

  test("a text block with format \"\" and a signature is kept", () => {
    expect(detailsAfter({ type: TEXT, text: "a", format: "", signature: "S" })).toHaveLength(1);
  });

  test("a text block with format \"unknown\" and no signature is kept", () => {
    expect(detailsAfter({ type: TEXT, text: "a", format: "unknown" })).toHaveLength(1);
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
describe("L4 real-world edges: an object id is compared by content (finding 9)", () => {
  test("two encrypted fragments with structurally equal object ids are one blob", () => {
    const out = merged(
      [{ type: ENC, id: { msg: "m", index: 0 }, data: "A" }],
      [{ type: ENC, id: { msg: "m", index: 0 }, data: "B" }],
    );
    expect(out).toHaveLength(1);
    expect(out[0]!.data).toBe("AB");
  });

  test("replay dedupes the same object id across two turns", () => {
    const out = sanitizeReasoningForReplay([
      turn([{ type: ENC, id: { msg: "m", index: 0 }, data: "A" }]),
      turn([{ type: ENC, id: { msg: "m", index: 0 }, data: "B" }]),
    ]);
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

// ---------------------------------------------------------------- L4
describe("L4 real-world edges: extra_content merges at every depth (D3)", () => {
  const call = (extra: unknown, first: boolean) =>
    delta({
      tool_calls: [
        first
          ? { index: 0, id: "c1", type: "function", function: { name: "read", arguments: "" }, extra_content: extra }
          : { index: 0, function: { arguments: "{}" }, extra_content: extra },
      ],
    });

  test("an empty nested object is filled by a later nested signature, and replayed", async () => {
    const r = await run(serve([call({ google: {} }, true), call({ google: { thought_signature: "ts" } }, false), DONE]));
    expect(r.message.tool_calls![0]!.extra_content).toEqual({ google: { thought_signature: "ts" } });

    const next = await run(serve([delta({ content: "a" }), DONE]), [user, r.message]);
    const sent = next.body.messages.find((m: { role: string }) => m.role === "assistant");
    expect(sent.tool_calls[0].extra_content).toEqual({ google: { thought_signature: "ts" } });
  });

  test("a nested missing key is filled", () => {
    expect(mergeExtraContent({ google: {} }, { google: { thought_signature: "ts" } })).toEqual({ google: { thought_signature: "ts" } });
  });

  test("a nested value already set is never replaced", () => {
    expect(mergeExtraContent({ google: { thought_signature: "a" } }, { google: { thought_signature: "b" } })).toEqual({
      google: { thought_signature: "a" },
    });
  });

  test("arrays are leaves", () => {
    expect(mergeExtraContent({ tags: ["a"] }, { tags: ["b"] })).toEqual({ tags: ["a"] });
  });

  test("a non-object value on the first side wins", () => {
    expect(mergeExtraContent({ a: "s" }, { a: { b: 1 } })).toEqual({ a: "s" });
  });

  test("a non-object value on the later side does not replace an object", () => {
    expect(mergeExtraContent({ a: { b: 1 } }, { a: "s" })).toEqual({ a: { b: 1 } });
  });

  test("inputs are not mutated and the result is a new object", () => {
    const first = { google: {}, trace: { id: 1 }, tags: ["a"] };
    const later = { google: { thought_signature: "ts" }, fresh: { on: true }, tags: ["b"] };
    const beforeFirst = JSON.stringify(first);
    const beforeLater = JSON.stringify(later);
    const out = mergeExtraContent(first, later);
    expect(JSON.stringify(first)).toBe(beforeFirst);
    expect(JSON.stringify(later)).toBe(beforeLater);
    expect(out).not.toBe(first);
    expect(out).not.toBe(later);
    expect(out.google).not.toBe(first.google);
    expect(out).toEqual({ google: { thought_signature: "ts" }, trace: { id: 1 }, tags: ["a"], fresh: { on: true } });
  });
});

// ---------------------------------------------------------------- L4
// Round 1 review of 7960fea, finding 4: a router that repeats the whole encrypted blob (same id, same data) must not double it.
describe("L4 real-world edges: a repeated encrypted blob is not doubled (review r1 #4)", () => {
  test("same id and same data twice stays one blob with the data once", () => {
    const out = merged([{ type: ENC, id: "tool_1", data: "ABC" }], [{ type: ENC, id: "tool_1", data: "ABC" }]);
    expect(out).toEqual([{ type: ENC, id: "tool_1", data: "ABC" }]);
  });

  test("the repeat is caught after a real continuation too (compared with the joined data)", () => {
    const out = merged(
      [{ type: ENC, id: "e1", data: "AB" }],
      [{ type: ENC, id: "e1", data: "C" }],
      [{ type: ENC, id: "e1", data: "ABC" }],
    );
    expect(out.map((d) => d.data)).toEqual(["ABC"]);
  });

  test("same id with new data still appends", () => {
    const out = merged([{ type: ENC, id: "tool_1", data: "ABC" }], [{ type: ENC, id: "tool_1", data: "DEF" }]);
    expect(out.map((d) => d.data)).toEqual(["ABCDEF"]);
  });

  test("a different id with the same data is a second blob, not a repeat", () => {
    const out = merged([{ type: ENC, id: "a", data: "ABC" }], [{ type: ENC, id: "b", data: "ABC" }]);
    expect(out.map((d) => [d.id, d.data])).toEqual([["a", "ABC"], ["b", "ABC"]]);
  });

  test("a repeat inside one chunk array is caught as well", () => {
    const out = merged([{ type: ENC, id: "tool_1", data: "ABC" }, { type: ENC, id: "tool_1", data: "ABC" }]);
    expect(out.map((d) => d.data)).toEqual(["ABC"]);
  });
});
