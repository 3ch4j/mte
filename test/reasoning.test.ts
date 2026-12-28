// IMPLEMENTER-OWNED tests (not the coordinator's black-box suite; that one still has to be written from the plan contract).
// They exist so the code is verified before review: L1 contract → L2 framing → L3 errors → L4 real-world edges.
// Contract: docs/plan-reasoning.md §4-§7.
import { afterEach, describe, expect, test } from "bun:test";
import { createProvider, type AssistantMessage, type Message } from "../src/provider.ts";
import {
  EFFORTS,
  LEVELS,
  bodyFor,
  insertsPlaceholder,
  isEffort,
  mergeExtraContent,
  mergeReasoningDetails,
  renumberDetails,
  sanitizeReasoningForReplay,
  withDeepSeekPlaceholders,
  type Detail,
} from "../src/reasoning.ts";
import { formatThinking, routeInput } from "../src/ui.ts";

type Captured = { body: any };
let server: ReturnType<typeof Bun.serve> | undefined;
let captured: Captured | undefined;
afterEach(() => {
  server?.stop(true);
  server = undefined;
  captured = undefined;
});
const tick = () => new Promise((r) => setTimeout(r, 5));

function serve(pieces: string[]) {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      captured = { body: await req.json() };
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        async start(c) {
          for (const p of pieces) {
            c.enqueue(enc.encode(p));
            await tick();
          }
          c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return `http://localhost:${server.port}/v1`;
}
const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const DONE = "data: [DONE]\n\n";
const delta = (d: object) => data({ choices: [{ index: 0, delta: d }] });
const user: Message[] = [{ role: "user", content: "hi" }];

async function run(
  baseUrl: string,
  opts: { tools?: any[]; messages?: Message[]; format?: any; effort?: any } = {},
) {
  const p = createProvider({
    baseUrl,
    apiKey: "sk-test",
    model: "m",
    reasoningFormat: opts.format,
    reasoningEffort: opts.effort,
  });
  const texts: string[] = [];
  let done: AssistantMessage | undefined;
  for await (const e of p(opts.messages ?? user, opts.tools ?? [], new AbortController().signal)) {
    if (e.type === "text") texts.push(e.delta);
    else if (e.type === "done") done = e.message;
  }
  return { texts, message: done!, body: captured!.body };
}

const tool = { type: "function", function: { name: "read", description: "d", parameters: {} } };

// A history with one assistant tool-call turn that has no reasoning_content: the DeepSeek placeholder goes into it.
const withToolTurn = (): Message[] => [
  user[0]!,
  { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }] },
];

// Runs one request that answers with an error status and returns the message the provider throws (the 400 hint lives there).
async function error400(opts: { format?: any; effort?: any; status?: number; tools?: any[]; messages?: Message[] }): Promise<string> {
  server = Bun.serve({ port: 0, async fetch() { return new Response("Bad request", { status: opts.status ?? 400 }); } });
  const p = createProvider({
    baseUrl: `http://localhost:${server.port}/v1`,
    apiKey: "k",
    model: "m",
    reasoningFormat: opts.format,
    reasoningEffort: opts.effort,
  });
  try {
    for await (const _ of p(opts.messages ?? user, opts.tools ?? [], new AbortController().signal)) void _;
  } catch (e) {
    return String((e as Error).message);
  }
  throw new Error("expected the request to fail");
}

// ---------------------------------------------------------------- L1
describe("L1 contract basics (reasoning)", () => {
  test("unset effort adds no reasoning field in any format", () => {
    for (const format of ["openai", "deepseek", "openrouter"] as const) {
      expect(bodyFor(format, undefined)).toBeUndefined();
      expect(bodyFor(format, "default")).toBeUndefined();
    }
  });

  test("each format maps a level and none to the exact body fragment", () => {
    expect(bodyFor("openai", "high")).toEqual({ reasoning_effort: "high" });
    expect(bodyFor("openai", "none")).toEqual({ reasoning_effort: "none" });
    expect(bodyFor("deepseek", "high")).toEqual({ reasoning_effort: "high", thinking: { type: "enabled" } });
    expect(bodyFor("deepseek", "none")).toEqual({ thinking: { type: "disabled" } });
    expect(bodyFor("openrouter", "high")).toEqual({ reasoning: { effort: "high" } });
    expect(bodyFor("openrouter", "none")).toEqual({ reasoning: { effort: "none" } });
  });

  test("the provider reads cfg on every request: changing the effort changes the next body", async () => {
    const baseUrl = serve([delta({ content: "a" }), DONE]);
    const cfg = { baseUrl, apiKey: "sk-test", model: "m", reasoningFormat: "openai" as const, reasoningEffort: "high" as any };
    const p = createProvider(cfg);
    const drain = async () => {
      for await (const _ of p(user, [], new AbortController().signal)) void _;
      return captured!.body;
    };
    expect((await drain()).reasoning_effort).toBe("high");
    cfg.reasoningEffort = "low";
    expect((await drain()).reasoning_effort).toBe("low");
    cfg.reasoningEffort = "default";
    expect((await drain()).reasoning_effort).toBeUndefined();
  });

  test("reasoning deltas never leak into text, and content keeps its order", async () => {
    const baseUrl = serve([
      delta({ reasoning_content: "think-1 " }),
      delta({ content: "he" }),
      delta({ reasoning_content: "think-2" }),
      delta({ content: "llo" }),
      DONE,
    ]);
    const r = await run(baseUrl, { format: "deepseek", effort: "high" });
    expect(r.texts.join("")).toBe("hello");
    expect(r.message.reasoning_content).toBe("think-1 think-2");
  });

  test("a stream with only delta.reasoning still yields done.message.reasoning", async () => {
    const baseUrl = serve([delta({ reasoning: "why " }), delta({ reasoning: "so" }), delta({ content: "ok" }), DONE]);
    const r = await run(baseUrl);
    expect(r.message.reasoning).toBe("why so");
    expect(r.texts.join("")).toBe("ok");
  });

  test("done.message carries reasoning_content and the next request sends it back", async () => {
    const baseUrl = serve([delta({ reasoning_content: "r" }), delta({ content: "a" }), DONE]);
    const first = await run(baseUrl, { format: "openai", effort: "high" });
    expect(first.message.reasoning_content).toBe("r");
    const second = await run(baseUrl, { messages: [user[0]!, first.message] });
    const sent = second.body.messages.find((m: any) => m.role === "assistant");
    expect(sent.reasoning_content).toBe("r");
  });

  test("/thinking routes exactly one token; a sentence stays a prompt", () => {
    expect(routeInput("/thinking", false)).toEqual({ kind: "command", name: "thinking", args: "" });
    expect(routeInput("/thinking high", false)).toEqual({ kind: "command", name: "thinking", args: "high" });
    expect(routeInput("/thinking about it", false)).toEqual({ kind: "prompt", text: "/thinking about it" });
    expect(routeInput("/thinking high now", false)).toEqual({ kind: "prompt", text: "/thinking high now" });
  });

  test("formatThinking pins the two-line confirmation; default is spelled out per format", () => {
    expect(formatThinking("openai", "high")).toBe(
      "thinking: openai · high\nlevels: default|none|minimal|low|medium|high|xhigh|max (the route may accept fewer)",
    );
    expect(formatThinking("deepseek", "default")).toBe(
      "thinking: deepseek · default (no level field; reasoning_content placeholder still sent on tool-call turns — /thinking none to stop it)\nlevels: default|none|minimal|low|medium|high|xhigh|max (the route may accept fewer)",
    );
    expect(formatThinking("openai", "default")).toBe(
      "thinking: openai · default (no field sent)\nlevels: default|none|minimal|low|medium|high|xhigh|max (the route may accept fewer)",
    );
    expect(formatThinking("openrouter", "default").split("\n")[0]).toBe("thinking: openrouter · default (no field sent)");
  });

  test("isEffort accepts every allowlisted level plus default, and EFFORTS lists them all", () => {
    expect(isEffort("default")).toBe(true);
    expect(isEffort("high")).toBe(true);
    expect(isEffort("hgih")).toBe(false);
    expect(EFFORTS).toEqual(["default", ...LEVELS]);
  });
});

// ---------------------------------------------------------------- L2
describe("L2 format and framing (reasoning_details merge)", () => {
  test("text fragments at index 0 plus a signature-only fragment with no index become ONE signed detail", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "a", index: 0, format: "anthropic-claude-v1" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "b", index: 0 }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.text", signature: "sig-1" }]); // no text, no index, no id
    renumberDetails(acc);
    expect(acc).toEqual([{ type: "reasoning.text", text: "ab", index: 0, format: "anthropic-claude-v1", signature: "sig-1" }]);
  });

  test("text/encrypted/text splits on the type transition instead of merging by index", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "one", index: 0 }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", id: "e1", data: "zzz", index: 0 }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "two", index: 0 }]);
    renumberDetails(acc);
    expect(acc.map((d) => d.type)).toEqual(["reasoning.text", "reasoning.encrypted", "reasoning.text"]);
    expect(acc.map((d) => d.index)).toEqual([0, 1, 2]);
    expect(acc[0]!.text).toBe("one");
    expect(acc[2]!.text).toBe("two");
  });

  test("many summary fragments at index 0 become one summary", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.summary", summary: "s1", index: 0 }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.summary", summary: "s2", index: 0 }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.summary", summary: "s3", index: 0 }]);
    renumberDetails(acc);
    expect(acc).toEqual([{ type: "reasoning.summary", summary: "s1s2s3", index: 0 }]);
  });

  test("two encrypted blobs with different ids stay whole and never concatenate data", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", id: "e1", data: "AAA", index: 0 }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", id: "e2", data: "BBB", index: 0 }]);
    renumberDetails(acc);
    expect(acc).toEqual([
      { type: "reasoning.encrypted", id: "e1", data: "AAA", index: 0 },
      { type: "reasoning.encrypted", id: "e2", data: "BBB", index: 1 },
    ]);
  });

  test("encrypted fragments sharing an id are one blob", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", id: "e1", data: "AAA" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", id: "e1", data: "BBB" }]);
    expect(acc).toEqual([{ type: "reasoning.encrypted", id: "e1", data: "AAABBB" }]);
  });

  test("a signature that is already set is never overwritten by a later null", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "x", signature: "real" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.text", signature: null }]);
    expect(acc[0]!.signature).toBe("real");
  });

  test("a later null never erases the format/id already set on the open text block", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "a", format: "anthropic-claude-v1", id: "blk-1" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "b", format: null, id: null }]);
    expect(acc).toHaveLength(1);
    expect(acc[0]!.format).toBe("anthropic-claude-v1"); // losing it would make the replay filter drop a good block
    expect(acc[0]!.id).toBe("blk-1");
  });

  test("the first format wins when a later fragment names a different one", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "a", format: "google-gemini-v1" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "b", format: "anthropic-claude-v1" }]);
    expect(acc).toHaveLength(1); // same open block, no signature in between
    expect(acc[0]!.format).toBe("google-gemini-v1");
  });

  test("a summary's missing format is filled in by a later fragment", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.summary", summary: "s1" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.summary", summary: "s2", format: "google-gemini-v1" }]);
    expect(acc).toHaveLength(1);
    expect(acc[0]!.format).toBe("google-gemini-v1");
  });

  test("an encrypted fragment with the same id but no data continues the blob and only fills its format", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", id: "e1", data: "AAA" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", id: "e1", format: "anthropic-claude-v1" }]);
    renumberDetails(acc);
    expect(acc).toHaveLength(1); // pushing the format-only fragment would replay a second, empty blob
    expect(acc).toEqual([{ type: "reasoning.encrypted", id: "e1", data: "AAA", format: "anthropic-claude-v1", index: 0 }]);
  });

  test("a later summary fragment fills the id the earlier one did not carry", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.summary", summary: "s" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.summary", summary: "!", id: "sum-1" }]);
    renumberDetails(acc);
    expect(acc).toHaveLength(1);
    expect(acc).toEqual([{ type: "reasoning.summary", summary: "s!", id: "sum-1", index: 0 }]);
  });

  test("a non-array reasoning_details never throws and never pushes", () => {
    // A string is iterable and an object is not: both must be rejected up front, not iterated.
    const acc: Detail[] = [];
    for (const bad of ["garbage", { a: 1 }, 42, null, undefined]) mergeReasoningDetails(acc, bad);
    expect(acc).toEqual([]);
  });

  test("non-object items inside a valid array are skipped, not pushed", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, ["str", 7, null, [1], { type: "reasoning.text", text: "ok" }]);
    expect(acc).toEqual([{ type: "reasoning.text", text: "ok" }]);
  });

  test("a signed text block closes; the next text fragment starts a NEW detail", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "a", signature: "s1" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "b" }]);
    renumberDetails(acc);
    expect(acc).toHaveLength(2);
    expect(acc[0]!.text).toBe("a");
    expect(acc[1]!.text).toBe("b");
  });

  test("several details inside one chunk merge in arrival order", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [
      { type: "reasoning.text", text: "a", index: 0 },
      { type: "reasoning.encrypted", id: "e1", data: "b", index: 0 },
      { type: "reasoning.summary", summary: "c", index: 0 },
    ]);
    renumberDetails(acc);
    expect(acc.map((d) => d.type)).toEqual(["reasoning.text", "reasoning.encrypted", "reasoning.summary"]);
    expect(acc.map((d) => d.index)).toEqual([0, 1, 2]);
  });

  test("the renumbered sequence matches the non-streaming message shape", () => {
    const streamed: Detail[] = [];
    for (const frag of [
      { type: "reasoning.text", text: "He", index: 0 },
      { type: "reasoning.text", text: "llo", index: 0 },
      { type: "reasoning.text", signature: "sig" },
      { type: "reasoning.encrypted", id: "e1", data: "zz", index: 0 },
    ])
      mergeReasoningDetails(streamed, [frag]);
    renumberDetails(streamed);
    const nonStreaming = [
      { type: "reasoning.text", text: "Hello", signature: "sig", index: 0 },
      { type: "reasoning.encrypted", id: "e1", data: "zz", index: 1 },
    ];
    expect(streamed).toEqual(nonStreaming);
  });

  test("SSE split mid-JSON and mid-UTF-8 still merges reasoning", async () => {
    const full = delta({ reasoning_content: "日本語" }) + delta({ content: "ok" }) + DONE;
    const bytes = new TextEncoder().encode(full);
    const baseUrl = serve([]); // replaced below with a byte-level server
    server!.stop(true);
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        captured = { body: await req.json() };
        const stream = new ReadableStream({
          async start(c) {
            for (let i = 0; i < bytes.length; i += 3) {
              c.enqueue(bytes.slice(i, i + 3));
              await tick();
            }
            c.close();
          },
        });
        return new Response(stream, { headers: { "content-type": "text/event-stream" } });
      },
    });
    void baseUrl;
    const r = await run(`http://localhost:${server.port}/v1`, { format: "deepseek", effort: "high" });
    expect(r.message.reasoning_content).toBe("日本語");
    expect(r.texts.join("")).toBe("ok");
  });

  test("DeepSeek e2e: the placeholder goes on tool-call turns only, never when thinking is off", async () => {
    const asstNoReasoning: AssistantMessage = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] };
    const asstPlain: AssistantMessage = { role: "assistant", content: "done" };
    const history: Message[] = [user[0]!, asstNoReasoning, { role: "tool", tool_call_id: "c1", content: "x" }, asstPlain];

    const on = await run(serve([delta({ content: "a" }), DONE]), { messages: history, tools: [tool], format: "deepseek", effort: "high" });
    expect(on.body.messages[1].reasoning_content).toBe(" "); // tool-call turn
    expect(on.body.messages[3].reasoning_content).toBeUndefined(); // plain answer turn

    const off = await run(serve([delta({ content: "a" }), DONE]), { messages: history, tools: [tool], format: "deepseek", effort: "none" });
    expect(off.body.messages[1].reasoning_content).toBeUndefined();
  });

  test("DeepSeek/OpenRouter never receive \"\" as a placeholder", async () => {
    const asst: AssistantMessage = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }], reasoning_content: "" };
    const r = await run(serve([delta({ content: "a" }), DONE]), { messages: [user[0]!, asst], tools: [tool], format: "deepseek", effort: "medium" });
    expect(r.body.messages[1].reasoning_content).toBe(" ");
  });

  test("DeepSeek placeholder covers default and unset effort, but never none and never a run without tools", async () => {
    const asst: AssistantMessage = { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] };
    const history: Message[] = [user[0]!, asst, { role: "tool", tool_call_id: "c1", content: "x" }];
    const withTools = async (effort?: "default" | "none") =>
      (await run(serve([delta({ content: "a" }), DONE]), { messages: history, tools: [tool], format: "deepseek", effort })).body;
    expect((await withTools("default")).messages[1].reasoning_content).toBe(" "); // default/unset still owes DeepSeek the echo
    expect((await withTools(undefined)).messages[1].reasoning_content).toBe(" ");
    expect((await withTools("none")).messages[1].reasoning_content).toBeUndefined();
    const noTools = await run(serve([delta({ content: "a" }), DONE]), { messages: history, format: "deepseek", effort: "high" });
    expect(noTools.body.messages[1].reasoning_content).toBeUndefined(); // no tool round this request, no echo needed
  });

  test("OpenRouter replay sanitize drops unsigned Claude/Gemini text and keeps the encrypted blob", () => {
    const [m] = sanitizeReasoningForReplay([
      {
        role: "assistant",
        reasoning_details: [
          { type: "reasoning.text", text: "t", format: "google-gemini-v1", index: 0 },
          { type: "reasoning.encrypted", id: "e1", data: "zzz", index: 1 },
        ],
      },
    ] as any);
    expect(m!.reasoning_details).toEqual([{ type: "reasoning.encrypted", id: "e1", data: "zzz", index: 0 }]);
  });

  test("OpenRouter replay sanitize: unsigned text with no format is treated as Claude and dropped; signed and unknown survive", () => {
    const [m] = sanitizeReasoningForReplay([
      {
        role: "assistant",
        reasoning_details: [
          { type: "reasoning.text", text: "no-format" },
          { type: "reasoning.text", text: "signed", signature: "s" },
          { type: "reasoning.text", text: "unknown", format: "unknown" },
        ],
      },
    ] as any);
    const kept = (m!.reasoning_details as Detail[]).map((d) => d.text);
    expect(kept).toEqual(["signed", "unknown"]);
    expect((m!.reasoning_details as Detail[]).map((d) => d.index)).toEqual([0, 1]);
  });

  test("OpenRouter replay sanitize dedupes across the whole history", () => {
    const out = sanitizeReasoningForReplay([
      { role: "assistant", reasoning_details: [{ type: "reasoning.summary", summary: "same" }, { type: "reasoning.text", text: "dup", signature: "s1" }] },
      { role: "assistant", reasoning_details: [{ type: "reasoning.summary", summary: "same" }, { type: "reasoning.text", text: "dup", signature: "s1" }, { type: "reasoning.text", text: "fresh", signature: "s2" }] },
    ] as any);
    expect((out[0]!.reasoning_details as Detail[]).map((d) => d.text ?? d.summary)).toEqual(["same", "dup"]);
    expect((out[1]!.reasoning_details as Detail[]).map((d) => d.text)).toEqual(["fresh"]);
  });

  test("OpenRouter replay sanitize keeps [] and drops the shadow strings only when details existed", () => {
    const out = sanitizeReasoningForReplay([
      { role: "assistant", reasoning: "shadow", reasoning_details: [{ type: "reasoning.text", text: "unsigned" }] },
      { role: "assistant", reasoning: "string-only" },
      { role: "assistant", reasoning: "empty-array", reasoning_details: [] },
    ] as any);
    expect("reasoning" in out[0]!).toBe(false); // details were there, all filtered out → string must go
    expect(out[0]!.reasoning_details).toEqual([]);
    expect(out[1]!.reasoning).toBe("string-only"); // never had the array: keep the string
    expect(out[2]!.reasoning_details).toEqual([]);
  });

  test("OpenRouter replay sanitize keeps each empty-text signed block in its own turn", () => {
    const out = sanitizeReasoningForReplay([
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "", signature: "S1" }] },
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "", signature: "S2" }] },
    ]);
    // text: "" is not an identity: keying on it would merge the second turn into the first and drop its signature.
    expect(out[0]!.reasoning_details as Detail[]).toEqual([{ type: "reasoning.text", text: "", signature: "S1", index: 0 }]);
    expect(out[1]!.reasoning_details as Detail[]).toEqual([{ type: "reasoning.text", text: "", signature: "S2", index: 0 }]);
  });

  test("OpenRouter replay sanitize keys signed text by signature first so distinct signed turns both survive (#19)", () => {
    const out = sanitizeReasoningForReplay([
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "abc", signature: "S1" }] },
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "abc", signature: "S2" }] },
    ]);
    expect(out[0]!.reasoning_details as Detail[]).toEqual([{ type: "reasoning.text", text: "abc", signature: "S1", index: 0 }]);
    expect(out[1]!.reasoning_details as Detail[]).toEqual([{ type: "reasoning.text", text: "abc", signature: "S2", index: 0 }]);
  });

  test("OpenRouter replay sanitize drops a summary whose summary is the empty string", () => {
    const out = sanitizeReasoningForReplay([{ role: "assistant", reasoning_details: [{ type: "reasoning.summary", summary: "" }] }]);
    expect(out[0]!.reasoning_details).toEqual([]); // an empty string is never a key
  });

  test("OpenRouter replay sanitize keeps both strings when the original reasoning_details was []", () => {
    const out = sanitizeReasoningForReplay([{ role: "assistant", reasoning: "r", reasoning_content: "rc", reasoning_details: [] }]);
    expect(out[0]!.reasoning).toBe("r"); // the router sent an empty array: nothing was filtered out
    expect(out[0]!.reasoning_content).toBe("rc");
    expect(out[0]!.reasoning_details).toEqual([]);
  });

  test("OpenRouter replay sanitize drops reasoning but never reasoning_content when all details were filtered", () => {
    const out = sanitizeReasoningForReplay([
      { role: "assistant", reasoning: "r", reasoning_content: "rc", reasoning_details: [{ type: "reasoning.text", text: "unsigned" }] },
    ]);
    expect("reasoning" in out[0]!).toBe(false); // an unsigned string would replay as an unsigned thinking block (Claude 400)
    expect(out[0]!.reasoning_content).toBe("rc"); // DeepSeek's echo is not a shadow of the details
    expect(out[0]!.reasoning_details).toEqual([]);
  });

  test("OpenRouter replay sanitize never confuses a text prefix with a signature", () => {
    const out = sanitizeReasoningForReplay([
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", text: "sig:X", signature: "Q" }] },
      { role: "assistant", reasoning_details: [{ type: "reasoning.text", signature: "X" }] },
    ]);
    // A `type:value` string key would give both turns the same key and drop the second signature.
    expect(out[0]!.reasoning_details as Detail[]).toEqual([{ type: "reasoning.text", text: "sig:X", signature: "Q", index: 0 }]);
    expect(out[1]!.reasoning_details as Detail[]).toEqual([{ type: "reasoning.text", signature: "X", index: 0 }]);
  });

  test("OpenRouter e2e: the sanitized details are what actually goes on the wire", async () => {
    const history: Message[] = [
      user[0]!,
      {
        role: "assistant",
        content: "hi",
        reasoning_details: [
          { type: "reasoning.text", text: "unsigned" },
          { type: "reasoning.text", text: "signed", signature: "s1" },
        ],
      } as any,
    ];
    const r = await run(serve([delta({ content: "a" }), DONE]), { messages: history, format: "openrouter", effort: "high" });
    const sent = r.body.messages.find((m: any) => m.role === "assistant");
    expect(sent.reasoning_details).toEqual([{ type: "reasoning.text", text: "signed", signature: "s1", index: 0 }]);
  });

  test("Gemini 3+ extra_content survives the stream and the next request, including content:null + tool_calls", async () => {
    const baseUrl = serve([
      delta({
        tool_calls: [
          { index: 0, id: "c1", type: "function", function: { name: "read", arguments: "{}" }, extra_content: { google: { thought_signature: "ts-abc" } } },
        ],
      }),
      DONE,
    ]);
    const r = await run(baseUrl, { tools: [tool] });
    expect(r.message.content).toBeNull();
    expect(r.message.tool_calls![0]!.extra_content).toEqual({ google: { thought_signature: "ts-abc" } });

    const next = await run(serve([delta({ content: "a" }), DONE]), { messages: [user[0]!, r.message], tools: [tool] });
    const sent = next.body.messages.find((m: any) => m.role === "assistant");
    expect(sent.tool_calls[0].extra_content).toEqual({ google: { thought_signature: "ts-abc" } });
  });

  test("a split tool call keeps the first extra_content when a later fragment sends {}", async () => {
    const baseUrl = serve([
      delta({
        tool_calls: [
          { index: 0, id: "c1", type: "function", function: { name: "read", arguments: "{}" }, extra_content: { google: { thought_signature: "ts" } } },
        ],
      }),
      delta({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { arguments: "" }, extra_content: {} }] }),
      DONE,
    ]);
    const r = await run(baseUrl, { tools: [tool] });
    expect(r.message.tool_calls![0]!.extra_content).toEqual({ google: { thought_signature: "ts" } }); // the empty object must not erase it

    const next = await run(serve([delta({ content: "a" }), DONE]), { messages: [user[0]!, r.message], tools: [tool] });
    const sent = next.body.messages.find((m: any) => m.role === "assistant");
    expect(sent.tool_calls[0].extra_content).toEqual({ google: { thought_signature: "ts" } });
  });

  test("extra_content: [] is not an object and is never attached to a tool call", async () => {
    const r = await run(
      serve([
        delta({
          tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read", arguments: "{}" }, extra_content: [] }],
        }),
        DONE,
      ]),
      { tools: [tool] },
    );
    expect("extra_content" in r.message.tool_calls![0]!).toBe(false);

    const next = await run(serve([delta({ content: "a" }), DONE]), { messages: [user[0]!, r.message], tools: [tool] });
    const sent = next.body.messages.find((m: any) => m.role === "assistant");
    expect("extra_content" in sent.tool_calls[0]).toBe(false);
  });

  test("reasoning_details survives the agent's content:null branch shape", () => {
    const reply = { role: "assistant" as const, content: "  ", reasoning_details: [{ type: "reasoning.encrypted", id: "e", data: "z" }] };
    const stored = { ...reply, content: null };
    expect(stored.reasoning_details).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- L3
describe("L3 errors and recovery (reasoning)", () => {
  test.each([
    ["REASONING_FORMAT", "REASONING_FORMAT must be one of openai, deepseek, openrouter (got \"bogus\")"],
  ])("%s is validated at startup with the variable name and value", async (name, message) => {
    const { loadConfig } = await import("../src/index.ts");
    expect(() => loadConfig({ OPENAI_BASE_URL: "http://x/v1", MODEL: "m", [name]: "bogus" } as any)).toThrow(message);
  });

  test("an unknown REASONING_EFFORT is a startup error that names the variable and value", async () => {
    const { loadConfig } = await import("../src/index.ts");
    expect(() => loadConfig({ OPENAI_BASE_URL: "http://x/v1", MODEL: "m", REASONING_EFFORT: "hgih" } as any)).toThrow(
      /REASONING_EFFORT must be one of default, none, minimal, low, medium, high, xhigh, max \(got "hgih"\)/,
    );
  });

  test("empty and 'default' both mean no field; trim and case are normalised", async () => {
    const { loadConfig } = await import("../src/index.ts");
    const base = { OPENAI_BASE_URL: "http://x/v1", MODEL: "m" };
    expect(loadConfig({ ...base, REASONING_EFFORT: "" } as any).reasoningEffort).toBe("default");
    expect(loadConfig({ ...base, REASONING_EFFORT: " DEFAULT " } as any).reasoningEffort).toBe("default");
    expect(loadConfig({ ...base, REASONING_EFFORT: " HIGH " } as any).reasoningEffort).toBe("high");
    expect(loadConfig({ ...base, REASONING_FORMAT: " OpenRouter " } as any).reasoningFormat).toBe("openrouter");
  });

  test("REASONING_FORMAT without REASONING_EFFORT is valid and sends no field", async () => {
    const { loadConfig } = await import("../src/index.ts");
    const cfg = loadConfig({ OPENAI_BASE_URL: "http://x/v1", MODEL: "m", REASONING_FORMAT: "openrouter" } as any);
    expect(cfg.reasoningFormat).toBe("openrouter");
    expect(bodyFor(cfg.reasoningFormat, cfg.reasoningEffort)).toBeUndefined();
  });

  test("every allowlisted level is accepted", async () => {
    const { loadConfig } = await import("../src/index.ts");
    for (const level of LEVELS)
      expect(loadConfig({ OPENAI_BASE_URL: "http://x/v1", MODEL: "m", REASONING_EFFORT: level } as any).reasoningEffort).toBe(level);
  });

  test("a reply with only reasoning and no content stays an 'empty reply' error and is not stored", async () => {
    const baseUrl = serve([delta({ reasoning_content: "just thinking" }), DONE]);
    const { createAgent } = await import("../src/agent.ts");
    const p = createProvider({ baseUrl, apiKey: "k", model: "m", reasoningFormat: "deepseek", reasoningEffort: "high" });
    const errors: any[] = [];
    const agent = createAgent({
      provider: p,
      tools: [],
      cwd: process.cwd(),
      approve: async () => "yes",
      onEvent: (e) => (e.type === "error" ? errors.push(e.error) : undefined),
    });
    await agent.prompt("hi");
    expect(errors.map((e) => String(e.message))).toEqual(["empty reply from the model"]);
  });

  test("a 400 while echoing reasoning surfaces as an error with status and body", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        return new Response("Invalid signature in thinking block", { status: 400 });
      },
    });
    const { createAgent } = await import("../src/agent.ts");
    const p = createProvider({ baseUrl: `http://localhost:${server.port}/v1`, apiKey: "k", model: "m", reasoningFormat: "openrouter", reasoningEffort: "high" });
    const errors: any[] = [];
    const agent = createAgent({ provider: p, tools: [], cwd: process.cwd(), approve: async () => "yes", onEvent: (e) => (e.type === "error" ? errors.push(e.error) : undefined) });
    await agent.prompt("hi");
    expect(String(errors[0]!.message)).toContain("HTTP 400");
    expect(String(errors[0]!.message)).toContain("Invalid signature");
  });

  test("a 400 with a level sent appends the format, the level and the full allowlist after the body", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        return new Response("Unsupported reasoning_effort: max", { status: 400 });
      },
    });
    const { createAgent } = await import("../src/agent.ts");
    const p = createProvider({ baseUrl: `http://localhost:${server.port}/v1`, apiKey: "k", model: "m", reasoningFormat: "deepseek", reasoningEffort: "max" });
    const errors: any[] = [];
    const agent = createAgent({ provider: p, tools: [], cwd: process.cwd(), approve: async () => "yes", onEvent: (e) => (e.type === "error" ? errors.push(e.error) : undefined) });
    await agent.prompt("hi");
    const message = String(errors[0]!.message);
    expect(message).toContain("HTTP 400");
    expect(message).toContain("Unsupported reasoning_effort: max");
    expect(message).toContain("(the reasoning level may be the cause: sent format deepseek, level max; levels: default|none|minimal|low|medium|high|xhigh|max; a route may accept fewer. Try /thinking default to send no field)");
  });

  test("a 400 with the level unset adds no reasoning hint", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        return new Response("Bad request", { status: 400 });
      },
    });
    const { createAgent } = await import("../src/agent.ts");
    const p = createProvider({ baseUrl: `http://localhost:${server.port}/v1`, apiKey: "k", model: "m" });
    const errors: any[] = [];
    const agent = createAgent({ provider: p, tools: [], cwd: process.cwd(), approve: async () => "yes", onEvent: (e) => (e.type === "error" ? errors.push(e.error) : undefined) });
    await agent.prompt("hi");
    const message = String(errors[0]!.message);
    expect(message).toContain("HTTP 400");
    expect(message).not.toContain("reasoning:");
  });

  test("a 400 with the level explicitly default adds no reasoning hint", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        return new Response("Bad request", { status: 400 });
      },
    });
    const { createAgent } = await import("../src/agent.ts");
    const p = createProvider({ baseUrl: `http://localhost:${server.port}/v1`, apiKey: "k", model: "m", reasoningEffort: "default" });
    const errors: any[] = [];
    const agent = createAgent({ provider: p, tools: [], cwd: process.cwd(), approve: async () => "yes", onEvent: (e) => (e.type === "error" ? errors.push(e.error) : undefined) });
    await agent.prompt("hi");
    const message = String(errors[0]!.message);
    expect(message).toContain("HTTP 400");
    expect(message).not.toContain("reasoning:");
  });

  test("a 500 never gets the reasoning hint, even with a level sent", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        return new Response("Internal error", { status: 500 });
      },
    });
    const { createAgent } = await import("../src/agent.ts");
    const p = createProvider({ baseUrl: `http://localhost:${server.port}/v1`, apiKey: "k", model: "m", reasoningFormat: "openai", reasoningEffort: "high" });
    const errors: any[] = [];
    const agent = createAgent({ provider: p, tools: [], cwd: process.cwd(), approve: async () => "yes", onEvent: (e) => (e.type === "error" ? errors.push(e.error) : undefined) });
    await agent.prompt("hi");
    const message = String(errors[0]!.message);
    expect(message).toContain("HTTP 500");
    expect(message).not.toContain("reasoning:");
  });

  test("a 400 with the level unset and a DeepSeek placeholder names reasoning_content and /thinking none", async () => {
    const message = await error400({ format: "deepseek", tools: [tool], messages: withToolTurn() });
    expect(message).toContain("HTTP 400");
    expect(message).toContain("the reasoning_content placeholder may be the cause");
    expect(message).toContain("sent format deepseek");
    expect(message).toContain("levels: default|none|minimal|low|medium|high|xhigh|max");
    expect(message).toContain("Try /thinking none to stop the placeholder");
    expect(message).not.toContain("the reasoning level may be the cause"); // no level was sent
    expect(message).not.toContain("/thinking default"); // it would not stop the placeholder
  });

  test("a 400 with an explicit default level and a placeholder still names the placeholder", async () => {
    const message = await error400({ format: "deepseek", effort: "default", tools: [tool], messages: withToolTurn() });
    expect(message).toContain("the reasoning_content placeholder may be the cause");
    expect(message).toContain("Try /thinking none to stop the placeholder");
  });

  test("a 400 with both a level and a placeholder does not offer /thinking default alone as the fix", async () => {
    const message = await error400({ format: "deepseek", effort: "high", tools: [tool], messages: withToolTurn() });
    expect(message).toContain("sent format deepseek, level high");
    expect(message).toContain("reasoning_content placeholder");
    expect(message).toContain("/thinking none to stop the placeholder");
    expect(message).toContain("/thinking default drops only the level field"); // not "send no field": the placeholder stays
  });

  test("a 400 with both names /thinking default only at the drop that leaves the placeholder", async () => {
    const message = await error400({ format: "deepseek", effort: "high", tools: [tool], messages: withToolTurn() });
    expect(message).not.toContain("/thinking default to send no field"); // that would be a fix that does not work
    expect(message).toContain("the placeholder stays");
  });

  test("a 400 with the level and no placeholder keeps the level-only hint", async () => {
    const message = await error400({ format: "deepseek", effort: "high" }); // no tools: nothing inserted
    expect(message).toContain("the reasoning level may be the cause: sent format deepseek, level high");
    expect(message).toContain("Try /thinking default to send no field");
    expect(message).not.toContain("reasoning_content");
  });

  test("a 400 with tools but no inserted placeholder adds no hint at default", async () => {
    // A tool-call turn that already has its own reasoning_content: nothing is inserted, so nothing is named.
    const asst: AssistantMessage = {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }],
      reasoning_content: "real",
    };
    const message = await error400({ format: "deepseek", tools: [tool], messages: [user[0]!, asst] });
    expect(message).toContain("HTTP 400");
    expect(message).not.toContain("may be the cause");
  });

  test("a 400 with tools and no tool-call turn adds no hint at default", async () => {
    const message = await error400({ format: "deepseek", tools: [tool] });
    expect(message).toContain("HTTP 400");
    expect(message).not.toContain("may be the cause");
  });

  test("a 400 with /thinking none is not named as a placeholder cause", async () => {
    const message = await error400({ format: "deepseek", effort: "none", tools: [tool], messages: withToolTurn() });
    expect(message).toContain("HTTP 400");
    expect(message).toContain("sent format deepseek, level none");
    expect(message).not.toContain("placeholder may be the cause"); // none inserts no placeholder, so it is never blamed
    expect(message).toContain("Try /thinking default to drop the level field"); // deepseek + tools: default brings the placeholder back
  });

  test("a 500 never gets the placeholder hint", async () => {
    const message = await error400({ format: "deepseek", status: 500, tools: [tool], messages: withToolTurn() });
    expect(message).toContain("HTTP 500");
    expect(message).not.toContain("may be the cause");
  });

  test("an abort mid-reasoning ends the stream with an abort, never a done message", async () => {
    const baseUrl = serve([delta({ reasoning_content: "x" }), delta({ reasoning_content: "y" }), delta({ content: "z" }), DONE]);
    const p = createProvider({ baseUrl, apiKey: "k", model: "m" });
    const ac = new AbortController();
    let sawDone = false;
    const seen: string[] = [];
    const pump = (async () => {
      for await (const e of p(user, [], ac.signal)) {
        if (e.type === "text") seen.push(e.delta);
        else if (e.type === "done") sawDone = true;
      }
    })();
    setTimeout(() => ac.abort(), 1);
    await expect(pump).rejects.toThrow(); // the caller must learn the turn did not complete
    expect(sawDone).toBe(false); // nothing to store: the agent has no reply to keep
    expect(seen).toEqual([]);
  });
});

// ---------------------------------------------------------------- L4
describe("L4 real-world edges (reasoning)", () => {
  test("reasoning_details as a string or object is dropped, never echoed, and the next request is fine", async () => {
    const history: Message[] = [
      user[0]!,
      { role: "assistant", content: "hi", reasoning_details: "not-an-array" } as any,
      { role: "assistant", content: "ho", reasoning_details: { type: "reasoning.text", text: "x" } } as any,
    ];
    const r = await run(serve([delta({ content: "a" }), DONE]), { messages: history, format: "openrouter", effort: "high" });
    for (const m of r.body.messages.filter((m: any) => m.role === "assistant")) expect("reasoning_details" in m).toBe(false);
  });

  test("a non-array delta.reasoning_details is ignored and never stored", async () => {
    const baseUrl = serve([delta({ reasoning_details: "garbage" }), delta({ reasoning_details: { a: 1 } }), delta({ content: "a" }), DONE]);
    const r = await run(baseUrl);
    expect("reasoning_details" in r.message).toBe(false);
  });

  test("detailing with no id and no format still merges and renumbers", () => {
    const acc: Detail[] = [];
    mergeReasoningDetails(acc, [{ type: "reasoning.text", text: "a" }]);
    mergeReasoningDetails(acc, [{ type: "reasoning.encrypted", data: "zz" }]);
    renumberDetails(acc);
    expect(acc.map((d) => d.index)).toEqual([0, 1]);
  });

  test("both reasoning and reasoning_content are kept exactly as received", async () => {
    const baseUrl = serve([delta({ reasoning: "A", reasoning_content: "B" }), delta({ content: "x" }), DONE]);
    const r = await run(baseUrl);
    expect(r.message.reasoning).toBe("A");
    expect(r.message.reasoning_content).toBe("B");
  });

  test("null reasoning values are ignored, not stored as empty", async () => {
    const baseUrl = serve([delta({ reasoning: null, reasoning_content: null }), delta({ content: "x" }), DONE]);
    const r = await run(baseUrl);
    expect("reasoning" in r.message).toBe(false);
    expect("reasoning_content" in r.message).toBe(false);
  });

  test("a very large reasoning blob is not clipped or crashed", async () => {
    const big = "z".repeat(300_000);
    const baseUrl = serve([delta({ reasoning_content: big }), delta({ content: "ok" }), DONE]);
    const r = await run(baseUrl);
    expect(r.message.reasoning_content!.length).toBe(300_000);
  });

  test("with no tools the DeepSeek placeholder is not added", async () => {
    const asst: AssistantMessage = { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }] };
    const r = await run(serve([delta({ content: "a" }), DONE]), { messages: [user[0]!, asst], format: "deepseek", effort: "high" });
    expect(r.body.messages[1].reasoning_content).toBeUndefined();
  });

  test("withDeepSeekPlaceholders leaves models that already have reasoning_content untouched", () => {
    const msgs = [
      { role: "assistant", tool_calls: [{}], reasoning_content: "real" },
      { role: "assistant", tool_calls: [{}] },
      { role: "assistant" },
      { role: "user" },
    ];
    const out = withDeepSeekPlaceholders(msgs as any);
    expect(out[0]!.reasoning_content).toBe("real");
    expect(out[1]!.reasoning_content).toBe(" ");
    expect("reasoning_content" in out[2]!).toBe(false);
    expect("reasoning_content" in out[3]!).toBe(false);
  });

  test("insertsPlaceholder is true only when the request really inserts one", () => {
    const toolTurn = { role: "assistant", tool_calls: [{}] };
    const hasReal = { role: "assistant", tool_calls: [{}], reasoning_content: "real" };
    const plain = { role: "assistant" };
    // deepseek + tools + a level other than `none` + a turn that lacks the field
    expect(insertsPlaceholder([toolTurn] as any, "deepseek", "high", true)).toBe(true);
    expect(insertsPlaceholder([toolTurn] as any, "deepseek", "default", true)).toBe(true); // default/unset still owes the echo
    expect(insertsPlaceholder([toolTurn] as any, "deepseek", undefined, true)).toBe(true);
    // nothing is inserted: no tools, level `none`, the field is already there, or no tool-call turn
    expect(insertsPlaceholder([toolTurn] as any, "deepseek", "high", false)).toBe(false);
    expect(insertsPlaceholder([toolTurn] as any, "deepseek", "none", true)).toBe(false);
    expect(insertsPlaceholder([hasReal] as any, "deepseek", "high", true)).toBe(false);
    expect(insertsPlaceholder([plain] as any, "deepseek", "high", true)).toBe(false);
    // another format never inserts it
    expect(insertsPlaceholder([toolTurn] as any, "openai", "high", true)).toBe(false);
    expect(insertsPlaceholder([toolTurn] as any, "openrouter", "high", true)).toBe(false);
  });

  test("repeated /thinking values leave the last one in effect", async () => {
    const baseUrl = serve([delta({ content: "a" }), DONE]);
    const cfg = { baseUrl, apiKey: "k", model: "m", reasoningFormat: "openai" as const, reasoningEffort: "low" as any };
    const p = createProvider(cfg);
    for (const level of ["high", "none", "medium"] as const) cfg.reasoningEffort = level;
    for await (const _ of p(user, [], new AbortController().signal)) void _;
    expect(captured!.body.reasoning_effort).toBe("medium");
  });

  test("an empty reasoning_details array streamed by the router is echoed back as []", async () => {
    const baseUrl = serve([delta({ reasoning_details: [] }), delta({ content: "a" }), DONE]);
    const r = await run(baseUrl, { format: "openrouter", effort: "high" });
    expect(r.message.reasoning_details).toEqual([]);
    const next = await run(serve([delta({ content: "b" }), DONE]), { messages: [user[0]!, r.message], format: "openrouter", effort: "high" });
    const sent = next.body.messages.find((m: any) => m.role === "assistant");
    expect(sent.reasoning_details).toEqual([]);
  });

  test("without an index, a first chunk with no id then an id stays one call", async () => {
    const baseUrl = serve([
      delta({ tool_calls: [{ type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      delta({ tool_calls: [{ id: "a", function: { arguments: '"x"}' } }] }),
      DONE,
    ]);
    const r = await run(baseUrl);
    expect(r.message.tool_calls).toHaveLength(1);
    expect(r.message.tool_calls![0]!.id).toBe("a");
    expect(JSON.parse(r.message.tool_calls![0]!.function.arguments)).toEqual({ path: "x" });
  });

  test("without an index, a continuation after indexed parallel calls extends the latest call", async () => {
    const baseUrl = serve([
      delta({ tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      delta({ tool_calls: [{ index: 1, id: "b", type: "function", function: { name: "search", arguments: '{"pattern":' } }] }),
      delta({ tool_calls: [{ function: { arguments: '"y"}' } }] }),
      DONE,
    ]);
    const r = await run(baseUrl);
    expect(r.message.tool_calls).toHaveLength(2);
    expect(r.message.tool_calls![0]!.function.arguments).toBe('{"path":');
    expect(JSON.parse(r.message.tool_calls![1]!.function.arguments)).toEqual({ pattern: "y" });
  });

  test("a JSON __proto__ key in extra_content is echoed as an own key and never pollutes the prototype", () => {
    const later = JSON.parse('{"__proto__":{"x":1},"k":1}');
    const out = mergeExtraContent({ k: 2 }, later);
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(out["__proto__"]).toEqual({ x: 1 });
    expect(Object.keys(out).sort()).toEqual(["__proto__", "k"]);
    expect(JSON.stringify(out)).toBe('{"k":2,"__proto__":{"x":1}}');
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });

  test("a JSON __proto__ key with a non-object value is echoed as an own key too", () => {
    for (const value of ["s", 1, true, [1]]) {
      const later = JSON.parse(`{"__proto__":${JSON.stringify(value)},"k":1}`);
      const out = mergeExtraContent({ k: 2 }, later);
      expect(Object.hasOwn(out, "__proto__")).toBe(true);
      expect(out["__proto__"]).toEqual(value);
      expect(JSON.stringify(out)).toBe(`{"k":2,"__proto__":${JSON.stringify(value)}}`);
    }
  });

  test("a __proto__ key already set in the first fragment is kept, and its object value is merged with a later one", () => {
    const first = JSON.parse('{"__proto__":{"y":1}}');
    const out = mergeExtraContent(first, JSON.parse('{"__proto__":{"x":1,"y":2}}'));
    expect(Object.hasOwn(out, "__proto__")).toBe(true);
    expect(JSON.stringify(out)).toBe('{"__proto__":{"y":1,"x":1}}');
    expect(mergeExtraContent(JSON.parse('{"__proto__":"s"}'), JSON.parse('{"__proto__":"t"}'))["__proto__"]).toBe("s");
  });

  test("C01-C04/R01/F01: formatThinking reflects known sparse capabilities, unrepresentable native levels, explicit thinking=true with unknown list, disabled thinking, and unadvertised warning", () => {
    const sparse = { id: "ds", reasoningEfforts: ["low", "high", "max", "none"] as ("low" | "high" | "max" | "none")[], thinking: true };
    const sparseText = formatThinking("deepseek", "medium", { model: sparse, protocol: "chat-completions" });
    expect(sparseText).toContain("⚠ reasoning effort medium is not advertised for ds");
    expect(sparseText).toContain("levels: low|high|max|none|default");

    // R01: Gemini max/xhigh and Anthropic minimal/xhigh marked unavailable (never silently substituted)
    const gemModel = { id: "gem-x", reasoningEfforts: ["low", "high", "max"] as ("low" | "high" | "max")[], thinking: true };
    const gemText = formatThinking("openai", "high", { model: gemModel, protocol: "gemini" });
    expect(gemText).toContain("max (not available with this protocol: sends HIGH)");

    const antModel = { id: "claude-x", reasoningEfforts: ["minimal", "low", "xhigh", "max"] as ("minimal" | "low" | "xhigh" | "max")[], thinking: true };
    const antText = formatThinking("openai", "low", { model: antModel, protocol: "anthropic" });
    expect(antText).toContain("minimal (not available with this protocol: sends low)");
    expect(antText).toContain("xhigh (not available with this protocol: sends max)");

    const disabled = { id: "plain-no-think", thinking: false };
    const disabledText = formatThinking("openai", "high", { model: disabled, protocol: "chat-completions" });
    expect(disabledText).toContain("model does not advertise thinking");
    expect(disabledText).toContain("levels: default (reset only");

    // F01: explicit thinking=true with absent effort list keeps thinking supported visible and effort list unknown
    const thinkUnknownEfforts = { id: "think-only", thinking: true };
    const f01Text = formatThinking("openai", "default", { model: thinkUnknownEfforts, protocol: "chat-completions" });
    expect(f01Text).toContain("thinking supported; effort list unknown");

    const unknown = { id: "unknown-caps" };
    const unknownText = formatThinking("anthropic", "minimal", { model: unknown, protocol: "anthropic" });
    expect(unknownText).toContain("support unknown; protocol guidance");
  });

  test("C03: DeepSeek none vs default tool replay and native protocol POST payloads stay unchanged", async () => {
    const bodies: any[] = [];
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        bodies.push(await req.json());
        const url = new URL(req.url);
        if (url.pathname.endsWith("/messages")) {
          return new Response(
            'event: message_start\ndata: {"type":"message_start","message":{}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (url.pathname.endsWith("/responses")) {
          return new Response(
            'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        if (url.pathname.includes(":streamGenerateContent")) {
          return new Response(
            'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n',
            { headers: { "content-type": "text/event-stream" } },
          );
        }
        return new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { "content-type": "text/event-stream" } });
      },
    });
    const base = `http://127.0.0.1:${server.port}/v1`;
    const toolHistory: Message[] = [
      { role: "user", content: "run" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "t", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "done" },
    ];
    const tools = [{ type: "function" as const, function: { name: "t", description: "d", parameters: { type: "object" } } }];
    const drain = async (p: ReturnType<typeof createProvider>, msgs: Message[], t: typeof tools) => {
      for await (const _e of p(msgs, t, new AbortController().signal)) { /* drain */ }
    };
    await drain(createProvider({ baseUrl: base, apiKey: "", model: "ds", reasoningFormat: "deepseek", reasoningEffort: "default" }), toolHistory, tools);
    await drain(createProvider({ baseUrl: base, apiKey: "", model: "ds", reasoningFormat: "deepseek", reasoningEffort: "none" }), toolHistory, tools);
    await drain(createProvider({ baseUrl: base, apiKey: "", model: "cl", protocol: "anthropic", reasoningEffort: "xhigh" }), [{ role: "user", content: "hi" }], []);
    await drain(createProvider({ baseUrl: base, apiKey: "", model: "gm", protocol: "gemini", reasoningEffort: "max" }), [{ role: "user", content: "hi" }], []);
    await drain(createProvider({ baseUrl: base, apiKey: "", model: "rp", protocol: "responses", reasoningEffort: "high" }), [{ role: "user", content: "hi" }], []);

    // DeepSeek default with tools omits level field and keeps placeholder; none disables thinking and omits placeholder
    expect(bodies[0].reasoning_effort).toBeUndefined();
    expect(bodies[0].thinking).toBeUndefined();
    expect(bodies[0].messages[1].reasoning_content).toBe(" ");
    expect(bodies[1].thinking).toEqual({ type: "disabled" });
    expect(bodies[1].reasoning_effort).toBeUndefined();
    expect(bodies[1].messages[1].reasoning_content).toBeUndefined();
    // Native manual overrides retain existing wire mappings
    expect(bodies[2].output_config).toEqual({ effort: "max" });
    expect(bodies[3].generationConfig.thinkingConfig).toEqual({ thinkingLevel: "HIGH", includeThoughts: true });
    expect(bodies[4].reasoning).toEqual({ effort: "high" });
    expect(bodies[4].include).toEqual(["reasoning.encrypted_content"]);
  });
});
