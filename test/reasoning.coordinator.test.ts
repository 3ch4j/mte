// COORDINATOR-OWNED tests. The implementer makes them pass and never edits or deletes one alone (CLAUDE.md, Feature workflow).
// Contract: docs/plan-reasoning.md §7.3 and §7.5 as amended for review rounds 2 and 3 (docs/fix-reasoning-r2.md, docs/fix-reasoning-r3.md).
// Round 2 fixtures: H1 (an empty string is missing), H2 (extra_content keeps set keys, fills missing ones), H3 (a new id is a new block).
// Round 3 fixtures: D2 (a signature-only fragment closes the open text block, whatever its id), D3 (extra_content merges at
// every depth), finding 9 (an object id is compared by content), and format "" (missing, so it defaults to Claude).
import { afterEach, describe, expect, test } from "bun:test";
import { createProvider, type AssistantMessage, type Message, type ToolSchema } from "../src/provider.ts";
import { mergeExtraContent, mergeReasoningDetails, sanitizeReasoningForReplay, type Detail, type Effort, type Format } from "../src/reasoning.ts";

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

// ================================================================ Round 3 (PR #13)
// Contract: docs/task-reasoning-r3-tests.md. C1: the replay sanitize runs in every reasoningFormat (issue #18); the
// format decides only the body shape and the DeepSeek placeholder. C2: the level-only hint under deepseek + tools.
// Written black-box from the contract, without reading the round 3 src diff.

const R3_FORMATS: (Format | undefined)[] = [undefined, "openai", "deepseek", "openrouter"];
const fmtLabel = (f: Format | undefined) => f ?? "unset";
const toolTurn = (over: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: "assistant",
  content: null,
  tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }],
  ...over,
});
const assistant = (fields: Record<string, unknown>): Message => ({ role: "assistant", content: "x", ...fields }) as unknown as Message;
const unsigned = (format: string) => ({ type: TEXT, text: "unsigned", format });

const NEW_ADVICE = "Try /thinking default to drop the level field; the reasoning_content placeholder is then sent on tool-call turns";
const LEVELS_LIST = "levels: default|none|minimal|low|medium|high|xhigh|max; a route may accept fewer";
const oldLevelHint = (format: Format, level: Effort) =>
  `(the reasoning level may be the cause: sent format ${format}, level ${level}; ${LEVELS_LIST}. Try /thinking default to send no field)`;

// One request through the fake SSE router; returns the assistant turns exactly as they went on the wire (parsed JSON).
async function replay(messages: Message[], opts: { format?: Format; effort?: Effort; tools?: ToolSchema[] } = {}) {
  const baseUrl = serve([delta({ content: "ok" }), DONE]);
  const p = createProvider({ baseUrl, apiKey: "sk-test", model: "m", reasoningFormat: opts.format, reasoningEffort: opts.effort });
  for await (const e of p(messages, opts.tools ?? [], new AbortController().signal)) void e;
  return (lastBody.messages as any[]).filter((m: any) => m.role === "assistant");
}

function serveError(status: number, body: string) {
  const s = Bun.serve({
    port: 0,
    async fetch(req) {
      lastBody = await req.json();
      return new Response(body, { status });
    },
  });
  servers.push(s);
  return `http://localhost:${s.port}/v1`;
}

// One failing request; returns the message the provider throws (the 400 hint lives there).
async function errorAt(status: number, opts: { format?: Format; effort?: Effort; tools?: ToolSchema[]; messages?: Message[]; body?: string } = {}) {
  const baseUrl = serveError(status, opts.body ?? "Bad request");
  const p = createProvider({ baseUrl, apiKey: "k", model: "m", reasoningFormat: opts.format, reasoningEffort: opts.effort });
  try {
    for await (const e of p(opts.messages ?? [user], opts.tools ?? [], new AbortController().signal)) void e;
  } catch (e) {
    return String((e as Error).message);
  }
  throw new Error("expected the request to fail");
}

// ---------------------------------------------------------------- L1
// Contract C1.1 and C1.2: issue #18 — the sanitize ran only for openrouter; it must run for every format.
describe("L1 contract basics: the replay sanitize runs in every format (C1.1, C1.2)", () => {
  for (const format of R3_FORMATS) {
    test(`an unsigned Claude text is dropped, format ${fmtLabel(format)}`, async () => {
      const sent = await replay([user, assistant({ reasoning_details: [unsigned("anthropic-claude-v1")] })], { format });
      expect(sent).toHaveLength(1);
      expect(sent[0].reasoning_details).toEqual([]);
    });

    test(`an unsigned Gemini text is dropped, format ${fmtLabel(format)}`, async () => {
      const sent = await replay([user, assistant({ reasoning_details: [unsigned("google-gemini-v1")] })], { format });
      expect(sent[0].reasoning_details).toEqual([]);
    });

    test(`a signed text and an encrypted blob are sent unchanged, format ${fmtLabel(format)}`, async () => {
      const details = [
        { type: TEXT, text: "signed", signature: "S", format: "anthropic-claude-v1", index: 0 },
        { type: ENC, id: "e1", data: "blob", index: 1 },
      ];
      const sent = await replay([user, assistant({ reasoning_details: details })], { format });
      expect(sent[0].reasoning_details).toEqual(details);
    });
  }
});

// ---------------------------------------------------------------- L1
// Contract C2.1: a level was sent, no placeholder was inserted, and the request has tools.
describe("L1 contract basics: the deepseek level-only hint with tools (C2.1)", () => {
  test("level none with a tool-call turn names the level, not the placeholder", async () => {
    const msg = await errorAt(400, { format: "deepseek", effort: "none", tools: [tool], messages: [user, toolTurn()] });
    expect(msg).toContain("HTTP 400");
    expect(msg).not.toContain("send no field");
    expect(msg).toContain("sent format deepseek, level none");
    expect(msg).toContain(LEVELS_LIST);
    expect(msg).toContain(NEW_ADVICE);
  });
});

// ---------------------------------------------------------------- L2
// Contract C1.5 and C1.6: a message without the field is untouched; a non-array field is dropped.
describe("L2 format and framing: the history shape the sanitize must preserve (C1.5, C1.6)", () => {
  for (const format of R3_FORMATS) {
    test(`a message without reasoning_details is sent unchanged, format ${fmtLabel(format)}`, async () => {
      const asst = { role: "assistant", content: "answer", reasoning: "R", reasoning_content: "RC" };
      const sent = await replay([user, asst as any], { format });
      expect(sent[0]).toEqual(asst);
    });

    test(`a router-sent reasoning_details: [] is kept with both strings, format ${fmtLabel(format)}`, async () => {
      const asst = { role: "assistant", content: "answer", reasoning: "R", reasoning_content: "RC", reasoning_details: [] };
      const sent = await replay([user, asst as any], { format });
      expect(sent[0]).toEqual(asst);
    });

    test(`a string reasoning_details is dropped, format ${fmtLabel(format)}`, async () => {
      const sent = await replay([user, assistant({ reasoning: "R", reasoning_content: "RC", reasoning_details: "junk" })], { format });
      expect("reasoning_details" in sent[0]).toBe(false);
      expect(sent[0].reasoning).toBe("R");
      expect(sent[0].reasoning_content).toBe("RC");
    });

    test(`an object reasoning_details is dropped, format ${fmtLabel(format)}`, async () => {
      const sent = await replay([user, assistant({ reasoning_details: { type: TEXT, text: "unsigned" } })], { format });
      expect("reasoning_details" in sent[0]).toBe(false);
    });
  }

  test("other keys are unchanged too: a tool-call turn without the field keeps its calls", async () => {
    const asst = toolTurn({ reasoning: "R" });
    const sent = await replay([user, asst], { format: "openai", tools: [tool] });
    expect(sent[0]).toEqual(asst);
  });

  test("the unset format is openai for the body and sanitizes the same way", async () => {
    const sent = await replay([user, assistant({ reasoning_details: [unsigned("anthropic-claude-v1")] })], { effort: "high", tools: [tool] });
    expect(sent[0].reasoning_details).toEqual([]);
    expect(lastBody.reasoning_effort).toBe("high");
    expect(lastBody.thinking).toBeUndefined();
    expect(lastBody.reasoning).toBeUndefined();
  });
});

// ---------------------------------------------------------------- L2
// Contract C2.3: every other 400 keeps the exact old text.
describe("L2 format and framing: every other 400 keeps the old level-only text (C2.3)", () => {
  const cases: [string, Format, ToolSchema[]][] = [
    ["openai with tools", "openai", [tool]],
    ["openai without tools", "openai", []],
    ["openrouter with tools", "openrouter", [tool]],
    ["openrouter without tools", "openrouter", []],
    ["deepseek without tools", "deepseek", []],
  ];
  for (const [name, format, tools] of cases) {
    test(`${name} keeps the exact old text`, async () => {
      const msg = await errorAt(400, { format, effort: "high", tools });
      expect(msg).toContain(oldLevelHint(format, "high"));
      expect(msg).not.toContain("drop the level field");
    });
  }
});

// ---------------------------------------------------------------- L3
// Contract C2.1, C2.2, C2.4: the new hint only promises what the harness really does, and the old hints stay.
describe("L3 errors and recovery: the deepseek hint names only what was added (C2.1, C2.2, C2.4)", () => {
  test("level max with tools but no tool-call turn gets the new hint", async () => {
    const msg = await errorAt(400, { format: "deepseek", effort: "max", tools: [tool] });
    expect(msg).not.toContain("send no field");
    expect(msg).toContain("sent format deepseek, level max");
    expect(msg).toContain(LEVELS_LIST);
    expect(msg).toContain(NEW_ADVICE);
  });

  test("level none never names the placeholder as the cause (C2.2)", async () => {
    const msg = await errorAt(400, { format: "deepseek", effort: "none", tools: [tool], messages: [user, toolTurn()] });
    expect(msg).not.toContain("placeholder may be the cause");
    expect(msg).not.toContain("the inserted reasoning_content placeholder");
    expect(msg).not.toContain("send no field");
  });

  test("nothing added means no hint: unset and default with no tool-call turn", async () => {
    const unset = await errorAt(400, { format: "deepseek", tools: [tool] });
    const dflt = await errorAt(400, { format: "deepseek", effort: "default", tools: [tool] });
    for (const msg of [unset, dflt]) {
      expect(msg).toContain("HTTP 400");
      expect(msg).not.toContain("may be the cause");
      expect(msg).not.toContain("Try /thinking");
    }
  });

  test("a 500 gets no hint even when a level and tools were sent (C2.4)", async () => {
    const msg = await errorAt(500, { format: "deepseek", effort: "max", tools: [tool] });
    expect(msg).toContain("HTTP 500");
    expect(msg).not.toContain("may be the cause");
    expect(msg).not.toContain("Try /thinking");
  });

  test("the placeholder-only and both hints are unchanged (C2.4)", async () => {
    const placeholderOnly = await errorAt(400, { format: "deepseek", tools: [tool], messages: [user, toolTurn()] });
    expect(placeholderOnly).toContain("the reasoning_content placeholder may be the cause");
    expect(placeholderOnly).toContain("Try /thinking none to stop the placeholder");
    expect(placeholderOnly).not.toContain("/thinking default");

    const both = await errorAt(400, { format: "deepseek", effort: "high", tools: [tool], messages: [user, toolTurn()] });
    expect(both).toContain("sent format deepseek, level high");
    expect(both).toContain("reasoning_content placeholder");
    expect(both).toContain("/thinking none to stop the placeholder");
    expect(both).toContain("/thinking default drops only the level field");
    expect(both).toContain("the placeholder stays");
    expect(both).not.toContain("/thinking default to send no field");
    expect(both).not.toContain("drop the level field;");
  });

  test("the 400 still carries the router body", async () => {
    const msg = await errorAt(400, {
      format: "deepseek",
      effort: "none",
      tools: [tool],
      messages: [user, toolTurn()],
      body: '{"error":{"message":"deepseek rejected reasoning_content"}}',
    });
    expect(msg).toContain("HTTP 400");
    expect(msg).toContain("deepseek rejected reasoning_content");
  });
});

// ---------------------------------------------------------------- L4
// Contract C1.3: dedupe spans the history and runs in every format.
describe("L4 real-world edges: dedupe across turns in every format (C1.3)", () => {
  for (const format of R3_FORMATS) {
    test(`the same encrypted id in two turns is sent once, format ${fmtLabel(format)}`, async () => {
      const sent = await replay(
        [
          user,
          assistant({ reasoning_details: [{ type: ENC, id: "e1", data: "A" }] }),
          { role: "user", content: "again" },
          assistant({ reasoning_details: [{ type: ENC, id: "e1", data: "A" }] }),
        ],
        { format },
      );
      expect(sent.map((m) => m.reasoning_details.length)).toEqual([1, 0]);
    });
  }
});

// ---------------------------------------------------------------- L4
// Contract C1.4: reasoning is a shadow of the details; reasoning_content is DeepSeek's echo.
describe("L4 real-world edges: a filtered-out history drops reasoning, never reasoning_content (C1.4)", () => {
  for (const format of R3_FORMATS) {
    test(`format ${fmtLabel(format)}`, async () => {
      const sent = await replay(
        [user, assistant({ reasoning: "R", reasoning_content: "RC", reasoning_details: [unsigned("anthropic-claude-v1")] })],
        { format },
      );
      expect(sent[0].reasoning_details).toEqual([]);
      expect("reasoning" in sent[0]).toBe(false);
      expect(sent[0].reasoning_content).toBe("RC");
    });
  }
});

// ---------------------------------------------------------------- L4
// Contract C1.7: the DeepSeek placeholder and the sanitize apply to the same message.
describe("L4 real-world edges: the deepseek placeholder and the sanitize on one message (C1.7)", () => {
  const history = () => [user, toolTurn({ reasoning_details: [unsigned("anthropic-claude-v1")] })];

  for (const level of ["high", "max"] as const) {
    test(`level ${level} inserts " " and drops the unsigned text on the same message`, async () => {
      const sent = await replay(history(), { format: "deepseek", effort: level, tools: [tool] });
      expect(sent[0].reasoning_content).toBe(" ");
      expect(sent[0].reasoning_details).toEqual([]);
    });
  }

  test("default/unset still inserts the placeholder and still sanitizes", async () => {
    const sent = await replay(history(), { format: "deepseek", tools: [tool] });
    expect(sent[0].reasoning_content).toBe(" ");
    expect(sent[0].reasoning_details).toEqual([]);
  });

  test("level none inserts no placeholder but still sanitizes (control)", async () => {
    const sent = await replay(history(), { format: "deepseek", effort: "none", tools: [tool] });
    expect(sent[0].reasoning_content).toBeUndefined();
    expect(sent[0].reasoning_details).toEqual([]);
  });
});

// ---------------------------------------------------------------- L4
// Contract C1.8: the agent's history is the source of truth and is never modified by a request.
describe("L4 real-world edges: the history is never modified (C1.8)", () => {
  for (const format of R3_FORMATS) {
    test(`format ${fmtLabel(format)}`, async () => {
      const messages: Message[] = [
        user,
        toolTurn({ reasoning: "R", reasoning_details: [unsigned("anthropic-claude-v1"), { type: ENC, id: "e1", data: "A" }] }),
        { role: "user", content: "next" },
      ];
      const before = JSON.stringify(messages);
      await replay(messages, { format, effort: "high", tools: [tool] });
      expect(JSON.stringify(messages)).toBe(before);
    });
  }
});

// ---------------------------------------------------------------- L4
// Contract C1: a realistic mixed history under the default format.
describe("L4 real-world edges: a long mixed history under openai", () => {
  test("string-only, signed, encrypted, [] and a repeated blob each keep their rule", async () => {
    const signed = { type: TEXT, text: "signed", signature: "S", format: "anthropic-claude-v1", index: 0 };
    const enc = { type: ENC, id: "e1", data: "BLOB", index: 1 };
    const sent = await replay(
      [
        user,
        assistant({ content: "one", reasoning: "r1", reasoning_content: "rc1" }),
        { role: "user", content: "u2" },
        assistant({ content: "two", reasoning: "r2", reasoning_details: [unsigned("google-gemini-v1"), signed, enc] }),
        { role: "user", content: "u3" },
        assistant({ content: "three", reasoning: "r3", reasoning_content: "rc3", reasoning_details: [] }),
        { role: "user", content: "u4" },
        assistant({ content: "four", reasoning: "r4", reasoning_content: "rc4", reasoning_details: [{ type: ENC, id: "e1", data: "BLOB" }] }),
      ],
      { format: "openai" },
    );
    expect(sent).toHaveLength(4);
    expect(sent[0]).toEqual({ role: "assistant", content: "one", reasoning: "r1", reasoning_content: "rc1" });
    expect(sent[1].reasoning_details).toEqual([signed, enc]);
    expect(sent[1].reasoning).toBe("r2");
    expect(sent[2]).toEqual({ role: "assistant", content: "three", reasoning: "r3", reasoning_content: "rc3", reasoning_details: [] });
    expect(sent[3].reasoning_details).toEqual([]);
    expect("reasoning" in sent[3]).toBe(false);
    expect(sent[3].reasoning_content).toBe("rc4");
  });
});
