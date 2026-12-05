// Coordinator-owned black-box tests for the provider contract (docs/architecture.md §1).
// Implementer: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 framing → L3 errors → L4 real-world edges.
import { afterEach, describe, expect, test } from "bun:test";
import { createProvider, type Message } from "../src/provider.ts";

type Captured = { method: string; path: string; headers: Headers; body: any };
let server: ReturnType<typeof Bun.serve> | undefined;
let captured: Captured | undefined;

afterEach(() => {
  server?.stop(true);
  server = undefined;
  captured = undefined;
});

const tick = () => new Promise((r) => setTimeout(r, 5));

// Serves raw pieces (strings or bytes), each flushed separately so lines and even UTF-8 chars can be split across network chunks.
function serveRaw(pieces: (string | Uint8Array)[], opts: { close?: boolean; status?: number } = {}) {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      captured = {
        method: req.method,
        path: new URL(req.url).pathname,
        headers: req.headers,
        body: await req.json(),
      };
      if (opts.status && opts.status >= 400) return new Response(pieces.join(""), { status: opts.status });
      const enc = new TextEncoder();
      const stream = new ReadableStream({
        async start(c) {
          for (const p of pieces) {
            c.enqueue(typeof p === "string" ? enc.encode(p) : p);
            await tick();
          }
          if (opts.close !== false) c.close();
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return `http://localhost:${server.port}/v1`;
}

const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const DONE = "data: [DONE]\n\n";
const chunk = (delta: object) => data({ choices: [{ index: 0, delta }] });

const user: Message[] = [{ role: "user", content: "hi" }];

async function run(baseUrl: string, opts: { apiKey?: string; tools?: any[]; messages?: Message[] } = {}) {
  const p = createProvider({ baseUrl, apiKey: opts.apiKey ?? "sk-test", model: "test-model" });
  const texts: string[] = [];
  let done: any;
  for await (const e of p(opts.messages ?? user, opts.tools ?? [], new AbortController().signal)) {
    if (e.type === "text") texts.push(e.delta);
    else if (e.type === "done") done = e.message;
  }
  return { texts, done };
}

describe("L1 contract basics", () => {
  test("streams text deltas in order and assembles the final message", async () => {
    const url = serveRaw([chunk({ role: "assistant", content: "Hel" }), chunk({ content: "lo " }), chunk({ content: "world" }), DONE]);
    const { texts, done } = await run(url);
    expect(texts).toEqual(["Hel", "lo ", "world"]);
    expect(done.role).toBe("assistant");
    expect(done.content).toBe("Hello world");
    expect(done.tool_calls ?? []).toHaveLength(0);
  });

  test("merges a fragmented tool call: arguments appended, repeated name not doubled", async () => {
    const url = serveRaw([
      chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "" } }] }),
      chunk({ tool_calls: [{ index: 0, function: { name: "read", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] }),
      DONE,
    ]);
    const { texts, done } = await run(url);
    expect(texts).toEqual([]);
    expect(done.content).toBeNull();
    expect(done.tool_calls).toHaveLength(1);
    expect(done.tool_calls).toMatchObject([
      { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
    ]);
  });

  test("keeps parallel tool calls separate by index", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: '{"path"' } }] }),
      chunk({ tool_calls: [{ index: 1, id: "b", type: "function", function: { name: "search", arguments: '{"pattern"' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: ':"x"}' } }] }),
      chunk({ tool_calls: [{ index: 1, function: { arguments: ':"y"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(2);
    expect(done.tool_calls).toMatchObject([
      { id: "a", function: { name: "read", arguments: '{"path":"x"}' } },
      { id: "b", function: { name: "search", arguments: '{"pattern":"y"}' } },
    ]);
  });

  test("keeps text and tool calls in the same message", async () => {
    const url = serveRaw([
      chunk({ content: "Let me look." }),
      chunk({ tool_calls: [{ index: 0, id: "c", type: "function", function: { name: "read", arguments: "{}" } }] }),
      DONE,
    ]);
    const { texts, done } = await run(url);
    expect(texts).toEqual(["Let me look."]);
    expect(done.content).toBe("Let me look.");
    expect(done.tool_calls).toHaveLength(1);
  });

  test("sends the expected request", async () => {
    const url = serveRaw([DONE]);
    await run(url);
    expect(captured!.method).toBe("POST");
    expect(captured!.path).toBe("/v1/chat/completions");
    expect(captured!.headers.get("authorization")).toBe("Bearer sk-test");
    expect(captured!.headers.get("content-type")).toMatch(/^application\/json/);
    expect(captured!.body.model).toBe("test-model");
    expect(captured!.body.messages).toEqual(user);
    expect(captured!.body.max_tokens).toBe(64_000);
    expect(captured!.body.stream).toBe(true);
    expect(captured!.body.stream_options).toEqual({ include_usage: true });
    expect("tools" in captured!.body).toBe(false);
    for (const k of ["max_completion_tokens", "response_format", "parallel_tool_calls"]) expect(k in captured!.body).toBe(false);
  });

  test("sends tools when given", async () => {
    const tools = [{ type: "function", function: { name: "read", description: "read a file", parameters: { type: "object" } } }];
    const url = serveRaw([DONE]);
    await run(url, { tools });
    expect(captured!.body.tools).toEqual(tools);
  });

  test("omits the Authorization header when apiKey is empty", async () => {
    const url = serveRaw([DONE]);
    await run(url, { apiKey: "" });
    expect(captured!.headers.has("authorization")).toBe(false);
  });

  test("sends tool-result history in the shape routers expect", async () => {
    const messages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "read a.ts" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "file body" },
    ];
    const url = serveRaw([DONE]);
    await run(url, { messages });
    expect(captured!.body.messages).toEqual(messages);
  });
});

describe("L2 format and framing", () => {
  test("parses lines split across network chunks, CRLF endings, comments and no space after data:", async () => {
    const line = `data:${JSON.stringify({ choices: [{ index: 0, delta: { content: "split ok" } }] })}\r\n\r\n`;
    const cut1 = 7, cut2 = 30;
    const url = serveRaw([": keep-alive\r\n\r\n", line.slice(0, cut1), line.slice(cut1, cut2), line.slice(cut2), "data: [DONE]\r\n\r\n"]);
    const { texts, done } = await run(url);
    expect(texts.join("")).toBe("split ok");
    expect(done.content).toBe("split ok");
  });

  test("a multi-byte UTF-8 character cut between network chunks arrives intact", async () => {
    const text = "Tiếng Việt: lệnh ệ 🙂";
    const bytes = new TextEncoder().encode(chunk({ content: text }));
    const e = new TextEncoder().encode("ệ");
    const at = bytes.findIndex((_, i) => e.every((b, k) => bytes[i + k] === b)) + 1; // inside the 3-byte "ệ"
    const emoji = bytes.length - 8; // inside the 4-byte emoji, near the end of the JSON
    const url = serveRaw([bytes.slice(0, at), bytes.slice(at, emoji), bytes.slice(emoji), DONE]);
    const { texts, done } = await run(url);
    expect(done.content).toBe(text);
    expect(texts.join("")).toBe(text);
    expect(done.content).not.toContain("�");
  });

  test("skips empty data: lines", async () => {
    const url = serveRaw(["data:\n\n", chunk({ content: "ok" }), DONE]);
    const { done } = await run(url);
    expect(done.content).toBe("ok");
  });

  test("normalizes a trailing slash on baseUrl", async () => {
    const url = serveRaw([DONE]);
    await run(url + "/");
    expect(captured!.path).toBe("/v1/chat/completions");
  });

  test("finalizes the message when the stream ends without [DONE] but with a finish_reason", async () => {
    const url = serveRaw([chunk({ content: "no done marker" }), data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })]);
    const { done } = await run(url);
    expect(done.content).toBe("no done marker");
  });

  test("a body with only SSE field lines (event:, id:, retry:) says no data arrived", async () => {
    const url = serveRaw(["event: ping\nid: 1\nretry: 1000\n\n"]);
    await expect(run(url)).rejects.toThrow(/no data/i);
  });

  test("a body with only SSE comments says no data arrived, not that it isn't SSE", async () => {
    const url = serveRaw([": keep-alive\n\n"]);
    await expect(run(url)).rejects.toThrow(/no data/i);
  });
});

describe("L3 errors and recovery", () => {
  test("throws when the stream ends with neither [DONE] nor a finish_reason (truncated)", async () => {
    const url = serveRaw([chunk({ tool_calls: [{ index: 0, id: "t", type: "function", function: { name: "read", arguments: '{"path":' } }] })]);
    await expect(run(url)).rejects.toThrow(/cut off/i);
  });

  test("throws on a 200 response whose body is not SSE", async () => {
    const url = serveRaw([JSON.stringify({ error: { message: "model not found" } })]);
    await expect(run(url)).rejects.toThrow(/model not found/);
  });

  test("a non-SSE body after keep-alive comments reports the body, not the comments", async () => {
    const url = serveRaw([": keep-alive\n\n", JSON.stringify({ error: { message: "model not found" } })]);
    const err = await run(url).then(() => undefined, (e: Error) => e);
    expect(err?.message).toMatch(/model not found/);
    expect(err?.message).not.toMatch(/keep-alive/);
  });

  test("throws on an error chunk", async () => {
    const url = serveRaw([chunk({ content: "partial" }), data({ error: { message: "rate limited" } })]);
    await expect(run(url)).rejects.toThrow(/rate limited/);
  });

  test("throws on a non-2xx response, mentioning the status and the router's message", async () => {
    const url = serveRaw([JSON.stringify({ error: { message: "invalid api key" } })], { status: 401 });
    const err = await run(url).then(() => undefined, (e: Error) => e);
    expect(err?.message).toMatch(/401/);
    expect(err?.message).toMatch(/invalid api key/);
  });

  test("throws on malformed JSON in a data line", async () => {
    const url = serveRaw(["data: {not json\n\n", DONE]);
    await expect(run(url)).rejects.toThrow(/not json/);
  });
});

describe("L4 real-world edges", () => {
  test("a usage-only chunk (choices: []) after finish_reason, as include_usage produces, is accepted", async () => {
    const url = serveRaw([
      chunk({ role: "assistant", content: "hi there" }),
      data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      data({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }),
      data({ usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } }), // some proxies drop `choices` entirely
      DONE,
    ]);
    const { texts, done } = await run(url);
    expect(texts).toEqual(["hi there"]);
    expect(done.content).toBe("hi there");
  });

  test("fills in a unique id when the router sends tool calls without one", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ index: 0, type: "function", function: { name: "read", arguments: "{}" } }] }),
      chunk({ tool_calls: [{ index: 1, type: "function", function: { name: "search", arguments: "{}" } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    const ids = done.tool_calls.map((c: any) => c.id);
    expect(ids.every((id: unknown) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(new Set(ids).size).toBe(2);
  });

  test("filled-in ids never collide with real ids or repeat across turns", async () => {
    const pieces = [
      chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] }),
      chunk({ tool_calls: [{ index: 1, type: "function", function: { name: "read", arguments: "{}" } }] }),
      DONE,
    ];
    const turn1 = (await run(serveRaw(pieces))).done.tool_calls.map((c: any) => c.id);
    server!.stop(true);
    const turn2 = (await run(serveRaw(pieces))).done.tool_calls.map((c: any) => c.id);
    expect(turn1[0]).toBe("call_1");
    expect(new Set(turn1).size).toBe(2);
    expect(turn2[1]).not.toBe(turn1[1]);
    // OpenAI/Azure reject tool_call ids longer than 40 chars
    for (const id of [...turn1, ...turn2]) expect(id.length).toBeLessThanOrEqual(40);
  });

  // Routers that omit `index` (Gemini's OpenAI-compatible route is one) still send parallel calls: a new non-empty id marks a new call.
  test("splits parallel tool calls by id when the router sends no index", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }] }),
      chunk({ tool_calls: [{ id: "b", type: "function", function: { name: "search", arguments: '{"pattern":"y"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls.map((c: any) => [c.id, c.function.name])).toEqual([["a", "read"], ["b", "search"]]);
    for (const c of done.tool_calls) expect(() => JSON.parse(c.function.arguments)).not.toThrow();
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
    expect(JSON.parse(done.tool_calls[1].function.arguments)).toEqual({ pattern: "y" });
  });

  test("without an index, a chunk with no id keeps extending the latest call", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ function: { arguments: '"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(done.tool_calls[0].id).toBe("a");
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  test("without an index, the same id repeated on every chunk stays one call", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: '"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  // A1: some routers send `index: null` instead of omitting it. Null must behave exactly like a missing index.
  test("index: null on a single call keeps the call", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ index: null, id: "a", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(done.tool_calls[0].id).toBe("a");
    expect(done.tool_calls[0].function.name).toBe("read");
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  test("index: null continuation without an id extends the same call", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ index: null, id: "a", type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ index: null, function: { arguments: '"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  test("index: null parallel calls split by a new id, like a missing index", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ index: null, id: "a", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }] }),
      chunk({ tool_calls: [{ index: null, id: "b", type: "function", function: { name: "search", arguments: '{"pattern":"y"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls.map((c: any) => [c.id, c.function.name])).toEqual([["a", "read"], ["b", "search"]]);
    expect(JSON.parse(done.tool_calls[1].function.arguments)).toEqual({ pattern: "y" });
  });

  test("index: null after an indexed call extends the latest call, not a hidden slot", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ index: null, function: { arguments: '"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  test("index: null after two indexed calls extends the latest call, not slot 0", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }] }),
      chunk({ tool_calls: [{ index: 1, id: "b", type: "function", function: { name: "search", arguments: '{"pattern":' } }] }),
      chunk({ tool_calls: [{ index: null, function: { arguments: '"y"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(2);
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
    expect(JSON.parse(done.tool_calls[1].function.arguments)).toEqual({ pattern: "y" });
  });

  // A2 (owner-agreed rule): without an index, a chunk with a non-empty id starts a new call when the latest call has a
  // different id, or has no id but already has a name and the chunk also carries a name.
  test("without an index, an id-less named call followed by an id + name is two calls", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ type: "function", function: { name: "read", arguments: '{"path":"x"}' } }] }),
      chunk({ tool_calls: [{ id: "b", type: "function", function: { name: "search", arguments: '{"pattern":"y"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(2);
    expect(done.tool_calls.map((c: any) => c.function.name)).toEqual(["read", "search"]);
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
    expect(JSON.parse(done.tool_calls[1].function.arguments)).toEqual({ pattern: "y" });
    expect(done.tool_calls[1].id).toBe("b");
    // the id-less call still gets a non-empty, distinct id
    expect(done.tool_calls[0].id).toBeTruthy();
    expect(done.tool_calls[0].id).not.toBe("b");
  });

  test("without an index, a chunk after the split extends the new call", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ type: "function", function: { name: "read", arguments: '{"path":"x"}' } }] }),
      chunk({ tool_calls: [{ id: "b", type: "function", function: { name: "search", arguments: '{"pattern":' } }] }),
      chunk({ tool_calls: [{ function: { arguments: '"y"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(2);
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
    expect(JSON.parse(done.tool_calls[1].function.arguments)).toEqual({ pattern: "y" });
  });

  test("without an index, a router repeating the name with no id stays one call", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ type: "function", function: { name: "read", arguments: '"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  test("without an index, a name and id arriving after a nameless id-less start stay one call", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ type: "function", function: { arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ id: "a", type: "function", function: { name: "read", arguments: '"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(done.tool_calls[0].id).toBe("a");
    expect(done.tool_calls[0].function.name).toBe("read");
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  test("without an index, an empty-string id with a name does not split an id-less call", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ id: "", type: "function", function: { name: "read", arguments: '"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  test("without an index, an id-only chunk after a named id-less call extends it", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ id: "a", type: "function", function: { arguments: '"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(done.tool_calls[0].id).toBe("a");
    expect(done.tool_calls[0].function.name).toBe("read");
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  test("a non-integer index (a string) counts as missing, so a new id splits the call", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ index: "0", id: "a", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }] }),
      chunk({ tool_calls: [{ index: "0", id: "b", type: "function", function: { name: "read", arguments: '{"path":"y"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(2);
    expect(done.tool_calls.map((c: any) => JSON.parse(c.function.arguments).path)).toEqual(["x", "y"]);
  });

  test("an indexed slot keeps one call when the id arrives after the name", async () => {
    const url = serveRaw([
      chunk({ tool_calls: [{ index: 0, type: "function", function: { name: "read", arguments: '{"path":' } }] }),
      chunk({ tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: '"x"}' } }] }),
      DONE,
    ]);
    const { done } = await run(url);
    expect(done.tool_calls).toHaveLength(1);
    expect(done.tool_calls[0].id).toBe("a");
    expect(JSON.parse(done.tool_calls[0].function.arguments)).toEqual({ path: "x" });
  });

  test("abort stops a stream that is still open", async () => {
    const url = serveRaw([chunk({ content: "first" })], { close: false });
    const p = createProvider({ baseUrl: url, apiKey: "sk-test", model: "test-model" });
    const ac = new AbortController();
    const consume = (async () => {
      for await (const e of p(user, [], ac.signal)) if (e.type === "text") ac.abort();
    })();
    // Contract: the run settles (throwing or returning is both fine) instead of hanging on the open stream.
    const settled = consume.then(() => "settled", () => "settled");
    const hung = new Promise((r) => setTimeout(() => r("hung"), 2000));
    expect(await Promise.race([settled, hung])).toBe("settled");
  });

  // ---- PR 3: finishReason on "done", idle timeout ----
  const finish = async (url: string, idleTimeoutMs?: number) => {
    const p = createProvider({ baseUrl: url, apiKey: "sk-test", model: "test-model", ...(idleTimeoutMs !== undefined && { idleTimeoutMs }) });
    let last: any;
    for await (const e of p(user, [], new AbortController().signal)) if (e.type === "done") last = e;
    return last;
  };

  test("the done event carries the finish_reason (stop, length, tool_calls)", async () => {
    for (const reason of ["stop", "length", "tool_calls"]) {
      const d = await finish(serveRaw([chunk({ content: "x" }), data({ choices: [{ index: 0, delta: {}, finish_reason: reason }] }), DONE]));
      expect(d.finishReason).toBe(reason);
      server!.stop(true);
    }
  });

  test("the done event has finishReason null when the router only sends [DONE]", async () => {
    const d = await finish(serveRaw([chunk({ content: "x" }), DONE]));
    expect(d.finishReason).toBeNull();
    expect(d.message.content).toBe("x");
  });

  test("a stream that goes silent mid-answer fails after idleTimeoutMs instead of hanging", async () => {
    const url = serveRaw([chunk({ content: "half" })], { close: false });
    const t0 = Date.now();
    const r = await Promise.race([
      finish(url, 300).then(() => "resolved", (e: Error) => "rejected: " + e.message),
      new Promise((r) => setTimeout(() => r("hung"), 3000)),
    ]);
    expect(r).toMatch(/^rejected: .*(idle|stall|timed out|no data)/i);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250); // honours idleTimeoutMs: 300, not some shorter constant
    expect(Date.now() - t0).toBeLessThan(2500);
  });

  test("a stream that goes silent AFTER finish_reason completes normally (some routers never send [DONE] or close)", async () => {
    const url = serveRaw([chunk({ content: "complete answer" }), data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })], { close: false });
    const t0 = Date.now();
    const d = await Promise.race([finish(url, 300), new Promise((r) => setTimeout(() => r("hung"), 3000))]);
    expect(d).not.toBe("hung");
    expect((d as any).message.content).toBe("complete answer");
    expect((d as any).finishReason).toBe("stop");
    expect(Date.now() - t0).toBeLessThan(2500);
  });

  test("a slow but alive stream is not cut by the idle timeout (the timer resets on every byte)", async () => {
    const pieces = Array.from({ length: 120 }, (_, i) => chunk({ content: String(i % 10) }));
    const url = serveRaw([...pieces, DONE]); // ~5ms apart: 600ms+ in total, longer than the 400ms limit, each gap far below it
    const t0 = Date.now();
    const d = await finish(url, 400); // 400ms, not less: a loaded CI runner can stall the shared event loop for 100ms+
    expect(Date.now() - t0).toBeGreaterThan(400); // the stream really outlasted one idle window
    expect(d.message.content).toBe("0123456789".repeat(12));
  });

  test("the done event keeps the last NON-EMPTY finish_reason", async () => {
    const stop = (r: unknown) => data({ choices: [{ index: 0, delta: {}, finish_reason: r }] });
    const usage = data({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
    let d = await finish(serveRaw([chunk({ content: "x" }), stop("stop"), stop(null), stop(""), usage, DONE]));
    expect(d.finishReason).toBe("stop"); // later null / "" / usage-only chunks don't erase it
    server!.stop(true);
    d = await finish(serveRaw([chunk({ content: "x" }), stop("stop"), stop("length"), DONE]));
    expect(d.finishReason).toBe("length"); // a later non-empty one wins
    server!.stop(true);
    d = await finish(serveRaw([chunk({ content: "x" }), stop(""), DONE]));
    expect(d.finishReason).toBeNull(); // only empty ones: null
  });

  test("an open connection after finish_reason ends within a short drain, not the full idle timeout", async () => {
    const url = serveRaw([chunk({ content: "answer" }), data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }), data({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })], { close: false });
    const t0 = Date.now();
    const d = await Promise.race([finish(url, 20_000), new Promise((r) => setTimeout(() => r("hung"), 8_000))]);
    expect(d).not.toBe("hung");
    expect((d as any).message.content).toBe("answer");
    expect(Date.now() - t0).toBeLessThan(5_000); // a few seconds at most, never the 20s idle window
  }, 15_000);

  test("a complete final line sent without a trailing newline is still used when the stream then stalls", async () => {
    const last = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}`; // deliberately no trailing blank line
    const url = serveRaw([last], { close: false });
    const d = await Promise.race([finish(url, 300), new Promise((r) => setTimeout(() => r("hung"), 3_000))]).catch((e: Error) => "rejected: " + e.message);
    expect(d).not.toBe("hung");
    expect((d as any).message?.content).toBe("done");
  });

  test("idleTimeoutMs 0, Infinity or above 2^31 does not make every request fail at once", async () => {
    for (const idleTimeoutMs of [0, Infinity, 2 ** 31]) {
      const url = serveRaw([chunk({ content: "a" }), chunk({ content: "b" }), DONE]);
      const p = createProvider({ baseUrl: url, apiKey: "sk-test", model: "test-model", idleTimeoutMs });
      let last: any;
      for await (const e of p(user, [], new AbortController().signal)) if (e.type === "done") last = e;
      expect(last.message.content).toBe("ab");
      server!.stop(true);
    }
  });

  test("connectTimeoutMs bounds the wait for headers separately from the idle gap", async () => {
    server = Bun.serve({
      port: 0,
      async fetch() {
        await new Promise((r) => setTimeout(r, 600)); // slow prefill: no headers for 600ms
        return new Response(chunk({ content: "late but fine" }) + DONE, { headers: { "content-type": "text/event-stream" } });
      },
    });
    const p = createProvider({ baseUrl: `http://localhost:${server.port}/v1`, apiKey: "sk-test", model: "test-model", idleTimeoutMs: 200, connectTimeoutMs: 3_000 } as any);
    let last: any;
    for await (const e of p(user, [], new AbortController().signal)) if (e.type === "done") last = e;
    expect(last.message.content).toBe("late but fine");
  });

  test("a connectTimeoutMs SMALLER than idleTimeoutMs is honoured for the wait on headers", async () => {
    server = Bun.serve({ port: 0, async fetch() { await new Promise((r) => setTimeout(r, 1_500)); return new Response(DONE, { headers: { "content-type": "text/event-stream" } }); } });
    const p = createProvider({ baseUrl: "http://localhost:" + server.port + "/v1", apiKey: "sk-test", model: "test-model", idleTimeoutMs: 10_000, connectTimeoutMs: 300 });
    const t0 = Date.now();
    const r = await (async () => { for await (const _ of p(user, [], new AbortController().signal)); })().then(() => "resolved", (e: Error) => "rejected: " + e.message);
    expect(r).toMatch(/^rejected: .*(idle|stall|timed out)/i);
    expect(Date.now() - t0).toBeLessThan(1_200);
  });

  test("Ctrl+C while an HTTP error body is being read is an abort, not 'stalled'", async () => {
    server = Bun.serve({ port: 0, fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"error":"partial')); } }), { status: 500 }) });
    const p = createProvider({ baseUrl: "http://localhost:" + server.port + "/v1", apiKey: "sk-test", model: "test-model", idleTimeoutMs: 10_000 });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 200);
    const r = await (async () => { for await (const _ of p(user, [], ac.signal)); })().then(() => "resolved", (e: Error) => "rejected: " + e.name + " " + e.message);
    expect(r).toMatch(/^rejected: /);
    expect(r).not.toMatch(/stalled|unreadable/i);
    expect(r).toMatch(/abort/i);
  });

  test("a stall in the middle of an SSE line is reported as idle, not as bad JSON", async () => {
    const url = serveRaw(['data: {"choices":[{"index":0,"delta":{"content":"Hel'], { close: false });
    const r = await finish(url, 300).then(() => "resolved", (e: Error) => "rejected: " + e.message);
    expect(r).toMatch(/idle|stall|timed out/i);
    expect(r).not.toMatch(/bad json/i);
  });

  test("a stall mid-line AFTER the finish_reason still returns the finished answer", async () => {
    const url = serveRaw([chunk({ content: "complete answer" }), data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }), 'data: {"usage":{"prompt_to'], { close: false });
    const d = await Promise.race([finish(url, 300), new Promise((r) => setTimeout(() => r("hung"), 3000))]).catch((e: Error) => "rejected: " + e.message);
    expect(d).not.toBe("hung");
    expect((d as any).message?.content).toBe("complete answer");
  });

  test("an HTTP error whose body never finishes still fails within the idle timeout", async () => {
    server = Bun.serve({
      port: 0,
      fetch: () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"error":"partial')); } }), { status: 500 }),
    });
    const t0 = Date.now();
    const r = await Promise.race([
      finish(`http://localhost:${server.port}/v1`, 300).then(() => "resolved", (e: Error) => "rejected: " + e.message),
      new Promise((r) => setTimeout(() => r("hung"), 3000)),
    ]);
    expect(r).toMatch(/^rejected: .*(500|idle|stall|timed out)/i);
    expect(Date.now() - t0).toBeLessThan(2_500);
  });

  test("a 2xx response with no body at all is a clear provider error, not an engine TypeError", async () => {
    server = Bun.serve({ port: 0, fetch: () => new Response(null, { status: 204 }) });
    const r = await finish(`http://localhost:${server.port}/v1`).then(() => "resolved", (e: Error) => "rejected: " + e.message);
    expect(r).toMatch(/^rejected: /);
    expect(r).toMatch(/no data|empty|no body/i);
    expect(r).not.toMatch(/null is not an object|cannot read|getReader/i);
  });

  test("a router that stalls before sending any response headers also hits the idle timeout", async () => {
    server = Bun.serve({ port: 0, async fetch() { await new Promise((r) => setTimeout(r, 3_000)); return new Response(DONE, { headers: { "content-type": "text/event-stream" } }); } });
    const t0 = Date.now();
    const r = await finish(`http://localhost:${server.port}/v1`, 300).then(() => "resolved", (e: Error) => "rejected: " + e.message);
    expect(r).toMatch(/^rejected: .*(idle|stall|timed out|no data)/i);
    expect(Date.now() - t0).toBeLessThan(2_500);
  });
});

async function runUsage(url: string) {
  const p = createProvider({ baseUrl: url, apiKey: "sk-test", model: "test-model" });
  let usage: unknown;
  let content: string | null | undefined;
  for await (const e of p([{ role: "user", content: "hi" }], [], new AbortController().signal)) {
    if (e.type === "done") {
      usage = e.usage;
      content = e.message.content;
    }
  }
  return { usage, content };
}

describe("L1 usage parsing", () => {
  test("a usage-only final chunk (choices: []) populates done.usage including cached_tokens", async () => {
    const url = serveRaw([
      chunk({ role: "assistant", content: "hi" }),
      data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      data({ choices: [], usage: { prompt_tokens: 123, completion_tokens: 4, total_tokens: 127, prompt_tokens_details: { cached_tokens: 100 } } }),
      DONE,
    ]);
    const { usage, content } = await runUsage(url);
    expect(content).toBe("hi");
    expect(usage).toEqual({ prompt_tokens: 123, completion_tokens: 4, total_tokens: 127, cached_tokens: 100 });
  });
});

describe("L2 usage framing", () => {
  test("a usage chunk with no `choices` key at all is still read, and cache_read_input_tokens fills cached_tokens", async () => {
    const url = serveRaw([
      chunk({ role: "assistant", content: "ok" }),
      data({ usage: { prompt_tokens: 10, completion_tokens: 2, cache_read_input_tokens: 8 } }),
      DONE,
    ]);
    const { usage } = await runUsage(url);
    expect(usage).toEqual({ prompt_tokens: 10, completion_tokens: 2, cached_tokens: 8 });
  });

  test("usage split across network chunks by the transport still parses", async () => {
    const text = data({ choices: [], usage: { prompt_tokens: 9, completion_tokens: 1 } });
    const url = serveRaw([chunk({ role: "assistant", content: "x" }), text.slice(0, 20), text.slice(20), DONE]);
    const { usage } = await runUsage(url);
    expect(usage).toEqual({ prompt_tokens: 9, completion_tokens: 1 });
  });
});

describe("L3 usage errors", () => {
  test("negative or non-numeric fields invalidate the chunk; no usage reaches done", async () => {
    for (const bad of [
      { prompt_tokens: -1, completion_tokens: 2 },
      { prompt_tokens: 5, completion_tokens: "2" },
      { prompt_tokens: null, completion_tokens: 2 },
      { prompt_tokens: 5, completion_tokens: -2 },
    ]) {
      const url = serveRaw([chunk({ role: "assistant", content: "x" }), data({ choices: [], usage: bad }), DONE]);
      const { usage } = await runUsage(url);
      expect(usage).toBeUndefined();
      server?.stop(true);
      server = undefined;
    }
  });
});

describe("L4 usage real-world edges", () => {
  test("the latest valid usage chunk wins", async () => {
    const url = serveRaw([
      chunk({ role: "assistant", content: "x" }),
      data({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }),
      data({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } }),
      DONE,
    ]);
    const { usage } = await runUsage(url);
    expect(usage).toEqual({ prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 });
  });

  test("a router that sends no usage omits the field", async () => {
    const url = serveRaw([chunk({ role: "assistant", content: "plain" }), DONE]);
    const { usage, content } = await runUsage(url);
    expect(content).toBe("plain");
    expect(usage).toBeUndefined();
  });
});
