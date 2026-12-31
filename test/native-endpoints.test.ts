// Coordinator-owned black-box tests for Native Endpoints (`docs/plan-native-endpoints.md`).
// Implementers: don't edit or delete these on your own; raise disagreements with the coordinator.
// Levels (CLAUDE.md "Test and evidence standard"): L1 contract → L2 framing → L3 errors → L4 real-world edges.
// Every network test uses a local Bun.serve fake HTTP/SSE server; a real router is never called. Profile tests use temp HOME dirs.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  estimateMessageTokens,
  isContextOverflowError,
  isReasoningRejectError,
  stripReasoningFields,
} from "../src/context.ts";
import { loadConfig } from "../src/index.ts";
import {
  anthropicMessagesUrl,
  completionsUrl,
  createProvider,
  geminiStreamUrl,
  listModels,
  type Message,
  modelsUrl,
  responsesUrl,
  supportsChatCompletions,
  supportsProtocolEndpoint,
  type ToolSchema,
} from "../src/provider.ts";
import {
  DEFAULT_PROTOCOL,
  emptyStore,
  loadProviders,
  PROTOCOLS,
  PROVIDER_PRESETS,
  type Protocol,
  type ProviderProfile,
  protocolOf,
  saveProviders,
  validateProfile,
} from "../src/providers.ts";

type Captured = { path: string; headers: Headers; body: any };
const servers: ReturnType<typeof Bun.serve>[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) {
    try {
      s.stop(true);
    } catch {}
  }
  for (const d of dirs.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

const tick = () => new Promise((r) => setTimeout(r, 2));

function raw(
  pieces: (string | Uint8Array)[],
  opts: { status?: number; contentType?: string; hang?: boolean; close?: boolean } = {},
): Response {
  if ((opts.status ?? 200) >= 400) return new Response(pieces.join(""), { status: opts.status });
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(c) {
      for (const p of pieces) {
        c.enqueue(typeof p === "string" ? enc.encode(p) : p);
        await tick();
      }
      if (opts.hang) return; // the body stays open: the stall watchdog must end it
      if (opts.close !== false) c.close();
    },
  });
  return new Response(stream, { headers: { "content-type": opts.contentType ?? "text/event-stream" } });
}

function serve(handler: (req: Request, n: number) => Response | Promise<Response>) {
  const captures: Captured[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      captures.push({
        path: new URL(req.url).pathname + new URL(req.url).search,
        headers: req.headers,
        body: await req.json().catch(() => undefined),
      });
      return handler(req, captures.length - 1);
    },
  });
  servers.push(server);
  return { base: `http://localhost:${server.port}/v1`, root: `http://localhost:${server.port}`, captures };
}

function servePieces(
  pieces: (string | Uint8Array)[],
  opts: { status?: number; contentType?: string; hang?: boolean } = {},
) {
  return serve(() => raw(pieces, opts));
}

const data = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
const event = (name: string, o: unknown) => `event: ${name}\ndata: ${JSON.stringify(o)}\n\n`;

const user: Message[] = [{ role: "user", content: "hi" }];
const tool: ToolSchema = {
  type: "function",
  function: {
    name: "read",
    description: "read a file",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
};
const tool2: ToolSchema = {
  type: "function",
  function: {
    name: "search",
    description: "search files",
    parameters: { type: "object", properties: { pattern: { type: "string" } } },
  },
};

async function run(
  protocol: Protocol | undefined,
  opts: {
    base: string;
    model?: string;
    messages?: Message[];
    tools?: ToolSchema[];
    signal?: AbortSignal;
    cfg?: Record<string, unknown>;
    apiKey?: string;
  },
) {
  const p = createProvider({
    baseUrl: opts.base,
    apiKey: opts.apiKey ?? "sk-test",
    model: opts.model ?? "test-model",
    ...(protocol && { protocol }),
    ...opts.cfg,
  } as any);
  const texts: string[] = [];
  let done: any;
  let error: any;
  try {
    for await (const e of p(opts.messages ?? user, opts.tools ?? [], opts.signal ?? new AbortController().signal)) {
      if (e.type === "text") texts.push(e.delta);
      else if (e.type === "done") done = e;
    }
  } catch (e) {
    error = e;
  }
  return { texts, done, error };
}

// ---- canonical SSE fixtures ----
const anthropicText = (text = "Hello", stop = "end_turn") => [
  event("message_start", {
    type: "message_start",
    message: {
      usage: { input_tokens: 10, cache_read_input_tokens: 5, cache_creation_input_tokens: 2, output_tokens: 1 },
    },
  }),
  event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
  ...text
    .split("")
    .map((ch) =>
      event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ch } }),
    ),
  event("content_block_stop", { type: "content_block_stop", index: 0 }),
  event("message_delta", { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 4 } }),
  event("message_stop", { type: "message_stop" }),
];

const anthropicTool = () => [
  event("message_start", { type: "message_start", message: { usage: { input_tokens: 7, output_tokens: 1 } } }),
  event("content_block_start", {
    type: "content_block_start",
    index: 0,
    content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} },
  }),
  event("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: '{"path":' },
  }),
  event("content_block_delta", {
    type: "content_block_delta",
    index: 0,
    delta: { type: "input_json_delta", partial_json: '"a.ts"}' },
  }),
  event("content_block_stop", { type: "content_block_stop", index: 0 }),
  event("message_delta", { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }),
  event("message_stop", { type: "message_stop" }),
];

const responsesText = (text = "Hello") => [
  event("response.created", { type: "response.created", response: { id: "resp_1" } }),
  ...text.split("").map((ch) => event("response.output_text.delta", { type: "response.output_text.delta", delta: ch })),
  event("response.completed", {
    type: "response.completed",
    response: {
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 3 } },
    },
  }),
];

const responsesTool = () => [
  event("response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "read", arguments: "" },
  }),
  event("response.function_call_arguments.delta", {
    type: "response.function_call_arguments.delta",
    output_index: 0,
    item_id: "fc_1",
    delta: '{"path":',
  }),
  event("response.function_call_arguments.delta", {
    type: "response.function_call_arguments.delta",
    output_index: 0,
    item_id: "fc_1",
    delta: '"a.ts"}',
  }),
  event("response.function_call_arguments.done", {
    type: "response.function_call_arguments.done",
    output_index: 0,
    item_id: "fc_1",
    arguments: '{"path":"a.ts"}',
  }),
  event("response.output_item.done", {
    type: "response.output_item.done",
    output_index: 0,
    item: { id: "fc_1", type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"a.ts"}' },
  }),
  event("response.completed", {
    type: "response.completed",
    response: { usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } },
  }),
];

const geminiText = (text = "Hello") => [
  ...text.split("").map((ch) => data({ candidates: [{ content: { parts: [{ text: ch }] } }] })),
  data({
    candidates: [{ content: { parts: [] }, finishReason: "STOP" }],
    usageMetadata: {
      promptTokenCount: 10,
      candidatesTokenCount: 2,
      thoughtsTokenCount: 3,
      totalTokenCount: 15,
      cachedContentTokenCount: 4,
    },
  }),
];

const geminiTool = () => [
  data({
    candidates: [
      {
        content: {
          parts: [{ functionCall: { id: "g1", name: "read", args: { path: "a.ts" } }, thoughtSignature: "sig-1" }],
        },
        finishReason: "STOP",
      },
    ],
  }),
];

// =====================================================================================================================
describe("L1 contract basics: protocol schema & profiles", () => {
  test("PROTOCOLS are fixed, the default is chat-completions, and validation names an invalid protocol", () => {
    expect(PROTOCOLS).toEqual(["chat-completions", "responses", "anthropic", "gemini"]);
    expect(DEFAULT_PROTOCOL).toBe("chat-completions");
    const base: ProviderProfile = { name: "a", baseUrl: "http://h/v1", apiKey: "", reasoningFormat: "openai" };
    expect(validateProfile(base)).toBeUndefined();
    expect(protocolOf(base)).toBe("chat-completions");
    for (const protocol of PROTOCOLS) expect(validateProfile({ ...base, protocol })).toBeUndefined();
    expect(validateProfile({ ...base, protocol: "auto" as any })).toBe(
      'invalid protocol "auto" (use chat-completions, responses, anthropic or gemini)',
    );
  });

  test("cleanProfile omits the default protocol and persists native protocols; an old store loads unchanged", async () => {
    const dir = mkdtempSync(join(tmpdir(), "native-profile-"));
    dirs.push(dir);
    const file = join(dir, "providers.json");
    const base: ProviderProfile = { name: "a", baseUrl: "http://h/v1", apiKey: "", reasoningFormat: "openai" };
    await saveProviders(file, {
      version: 1,
      active: "a",
      providers: [
        { ...base, protocol: "chat-completions" },
        { ...base, name: "b", protocol: "anthropic" },
      ],
    });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.providers[0].protocol).toBeUndefined();
    expect(saved.providers[1].protocol).toBe("anthropic");
    expect(saved.providers[1].reasoningFormat).toBe("openai"); // schema v1 stays uniform
    const loaded = (await loadProviders(file)).store;
    expect(protocolOf(loaded.providers[0]!)).toBe("chat-completions");
    expect(protocolOf(loaded.providers[1]!)).toBe("anthropic");
    // A pre-feature file: no protocol key at all.
    const old = join(dir, "old.json");
    writeFileSync(
      old,
      JSON.stringify({
        version: 1,
        active: null,
        providers: [{ name: "c", baseUrl: "http://h/v1", apiKey: "", reasoningFormat: "deepseek" }],
      }),
    );
    const oldStore = (await loadProviders(old)).store;
    expect(oldStore.providers[0]!.protocol).toBeUndefined();
    expect(protocolOf(oldStore.providers[0]!)).toBe("chat-completions");
  });

  test("the three native presets carry protocol/auth fields and the existing eight stay unchanged", () => {
    const byName = Object.fromEntries(PROVIDER_PRESETS.map((p) => [p.name, p]));
    expect(byName.anthropic).toMatchObject({
      baseUrl: "https://api.anthropic.com/v1",
      protocol: "anthropic",
      authHeader: "x-api-key",
      authScheme: "",
      headers: { "anthropic-version": "2023-06-01" },
      requiresKey: true,
    });
    expect(byName["openai-responses"]).toMatchObject({
      baseUrl: "https://api.openai.com/v1",
      protocol: "responses",
      requiresKey: true,
    });
    expect(byName["gemini-native"]).toMatchObject({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      protocol: "gemini",
      authHeader: "x-goog-api-key",
      authScheme: "",
      requiresKey: true,
    });
    for (const p of PROVIDER_PRESETS.slice(0, 8)) expect(p.protocol).toBeUndefined();
  });

  test("API_PROTOCOL is trimmed, case-insensitive, defaults to chat-completions, and an invalid value stops startup", () => {
    const base = { OPENAI_BASE_URL: "http://h/v1" };
    expect(loadConfig(base).protocol).toBe("chat-completions");
    expect(loadConfig({ ...base, API_PROTOCOL: "  AnThRoPiC  " }).protocol).toBe("anthropic");
    expect(loadConfig({ ...base, API_PROTOCOL: "responses" }).protocol).toBe("responses");
    expect(loadConfig({ ...base, API_PROTOCOL: "gemini" }).protocol).toBe("gemini");
    expect(() => loadConfig({ ...base, API_PROTOCOL: "auto" })).toThrow(
      'API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini (got "auto")',
    );
  });

  test("endpoint URL builders preserve subpaths/query strings and never put the key in the URL", () => {
    expect(responsesUrl("https://h/v1")).toBe("https://h/v1/responses");
    expect(responsesUrl("https://h/v1/chat/completions?x=1")).toBe("https://h/v1/responses?x=1");
    expect(responsesUrl("https://h/v1/responses/")).toBe("https://h/v1/responses");
    expect(anthropicMessagesUrl("https://api.anthropic.com/v1")).toBe("https://api.anthropic.com/v1/messages");
    expect(anthropicMessagesUrl("https://h/v1/messages?x=1")).toBe("https://h/v1/messages?x=1");
    expect(geminiStreamUrl("https://h/v1beta", "models/gemini-2.5-pro")).toBe(
      "https://h/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );
    expect(geminiStreamUrl("https://h/v1beta/models/gemini-old", "gemini-new")).toBe(
      "https://h/v1beta/models/gemini-new:streamGenerateContent?alt=sse",
    );
    expect(geminiStreamUrl("https://h/v1beta?x=1", "m")).toBe(
      "https://h/v1beta/models/m:streamGenerateContent?x=1&alt=sse",
    );
    expect(modelsUrl("https://h/v1/responses")).toBe("https://h/v1/models");
    expect(modelsUrl("https://h/v1/messages?x=1")).toBe("https://h/v1/models?x=1");
    expect(completionsUrl("https://h/v1")).toBe("https://h/v1/chat/completions");
    for (const u of [
      responsesUrl,
      anthropicMessagesUrl,
      (b: string) => geminiStreamUrl(b, "m"),
      modelsUrl,
      completionsUrl,
    ]) {
      expect(u("https://h/v1")).not.toContain("sk-");
    }
  });

  test("supportsProtocolEndpoint matches each protocol's endpoint and keeps the chat wrapper", () => {
    const item = {
      supported_endpoints: [
        "/v1/chat/completions",
        "/v1/responses",
        "/v1/messages",
        "/v1beta/models/m:streamGenerateContent",
      ],
    };
    for (const p of PROTOCOLS) expect(supportsProtocolEndpoint(item, p)).toBe(true);
    expect(supportsProtocolEndpoint({ supported_endpoints: ["/v1/messages"] }, "chat-completions")).toBe(false);
    expect(supportsProtocolEndpoint({ supported_endpoints: ["/v1/messages"] }, "anthropic")).toBe(true);
    expect(supportsProtocolEndpoint({ supported_endpoints: ["/v1/responses"] }, "responses")).toBe(true);
    expect(
      supportsProtocolEndpoint({ supported_endpoints: ["/v1beta/models/x:streamGenerateContent"] }, "gemini"),
    ).toBe(true);
    expect(supportsProtocolEndpoint({ supported_endpoints: ["/v1beta/models/x:generateContent"] }, "gemini")).toBe(
      true,
    );
    expect(supportsProtocolEndpoint({ supported_endpoints: ["/v1beta/models/x:embedContent"] }, "gemini")).toBe(false);
    expect(supportsProtocolEndpoint({}, "gemini")).toBe(true);
    expect(supportsChatCompletions({ supported_endpoints: ["/v1/chat/completions"] })).toBe(true);
  });

  test("listModels serves all four protocols, including Gemini's catalog, filters and nextPageToken", async () => {
    const seen: { path: string; version: string | null; auth: string | null }[] = [];
    const s = serve((req) => {
      const url = new URL(req.url);
      seen.push({
        path: url.pathname + url.search,
        version: req.headers.get("anthropic-version"),
        auth: req.headers.get("x-goog-api-key"),
      });
      if (url.pathname.endsWith("/models")) {
        if (url.searchParams.get("pageToken") === "p2") {
          return Response.json({
            models: [
              { name: "models/gemini-c", inputTokenLimit: 3000, supportedGenerationMethods: ["generateContent"] },
            ],
          });
        }
        return Response.json({
          models: [
            {
              name: "models/gemini-a",
              inputTokenLimit: 1000,
              supportedGenerationMethods: ["generateContent"],
              owned_by: "google",
            },
            { name: "models/embed", supportedGenerationMethods: ["embedContent"] },
            {
              name: "models/gemini-b",
              inputTokenLimit: 2000,
              supported_endpoints: ["/v1beta/models/x:streamGenerateContent"],
            },
          ],
          nextPageToken: "p2",
        });
      }
      return new Response("not found", { status: 404 });
    });
    // Gemini
    const gemini = await listModels(
      { baseUrl: `${s.root}/v1beta`, apiKey: "g-key", authHeader: "x-goog-api-key", authScheme: "" },
      undefined,
      "gemini",
    );
    expect(gemini).toEqual([
      { id: "gemini-a", ownedBy: "google", contextWindow: 1000 },
      { id: "gemini-b", contextWindow: 2000 },
      { id: "gemini-c", contextWindow: 3000 },
    ]);
    expect(seen.some((x) => x.path.includes("pageToken=p2"))).toBe(true);
    expect(seen.every((x) => x.auth === "g-key")).toBe(true);
    // Anthropic sends its version header and reads the generic data shape.
    const s2 = serve((req) => Response.json({ data: [{ id: "claude-a", max_input_tokens: 200000 }] }));
    const anthropic = await listModels(
      { baseUrl: `${s2.root}/v1`, apiKey: "k", authHeader: "x-api-key", authScheme: "" },
      undefined,
      "anthropic",
    );
    expect(anthropic).toEqual([{ id: "claude-a", contextWindow: 200000 }]);
    expect(s2.captures[0]!.headers.get("anthropic-version")).toBe("2023-06-01");
    // chat-completions and responses keep filtering by their own endpoint.
    const s3 = serve(() =>
      Response.json({
        data: [
          { id: "a", supported_endpoints: ["/chat/completions"] },
          { id: "b", supported_endpoints: ["/responses"] },
        ],
      }),
    );
    expect((await listModels({ baseUrl: `${s3.root}/v1` })).map((m) => m.id)).toEqual(["a"]);
    expect((await listModels({ baseUrl: `${s3.root}/v1` }, undefined, "responses")).map((m) => m.id)).toEqual(["b"]);
  });
});

// =====================================================================================================================
describe("L1 contract basics: native happy paths", () => {
  test("anthropic streams text, normalizes usage/cached tokens, and sends the modern body", async () => {
    const s = servePieces(anthropicText("Hello"));
    const { texts, done, error } = await run("anthropic", {
      base: s.base,
      messages: [
        { role: "system", content: "S" },
        { role: "user", content: "U" },
      ],
    });
    expect(error).toBeUndefined();
    expect(texts.join("")).toBe("Hello");
    expect(done.finishReason).toBe("stop");
    expect(done.message.content).toBe("Hello");
    expect(done.usage).toEqual({ prompt_tokens: 17, completion_tokens: 4, total_tokens: 21, cached_tokens: 5 });
    expect(s.captures[0]!.path).toBe("/v1/messages");
    const body = s.captures[0]!.body;
    expect(body).toMatchObject({ model: "test-model", stream: true, max_tokens: 64_000 });
    expect(body.system).toEqual([{ type: "text", text: "S", cache_control: { type: "ephemeral" } }]);
    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "U", cache_control: { type: "ephemeral" } }] },
    ]);
    expect(body.thinking).toBeUndefined();
    expect(body.output_config).toBeUndefined();
    expect(s.captures[0]!.headers.get("anthropic-version")).toBe("2023-06-01");
  });

  test("anthropic accumulates a tool call and maps stop_reason tool_use", async () => {
    const s = servePieces(anthropicTool());
    const { done, error } = await run("anthropic", { base: s.base });
    expect(error).toBeUndefined();
    expect(done.finishReason).toBe("tool_calls");
    expect(done.message.content).toBeNull();
    expect(done.message.tool_calls).toEqual([
      { id: "toolu_1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
    ]);
  });

  test("responses streams text, normalizes usage, and is strictly stateless", async () => {
    const s = servePieces(responsesText("Hello"));
    const { texts, done, error } = await run("responses", {
      base: s.base,
      messages: [
        { role: "system", content: "S" },
        { role: "system", content: "T" },
        { role: "user", content: "U" },
      ],
    });
    expect(error).toBeUndefined();
    expect(texts.join("")).toBe("Hello");
    expect(done.finishReason).toBe("stop");
    expect(done.usage).toEqual({ prompt_tokens: 10, completion_tokens: 4, total_tokens: 14, cached_tokens: 3 });
    expect(s.captures[0]!.path).toBe("/v1/responses");
    const body = s.captures[0]!.body;
    expect(body).toMatchObject({
      model: "test-model",
      stream: true,
      store: false,
      max_output_tokens: 64_000,
      instructions: "S\n\nT",
    });
    expect(body.input).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "U" }] }]);
    expect(body.previous_response_id).toBeUndefined();
    expect(body.reasoning).toBeUndefined();
    expect(body.include).toBeUndefined();
  });

  test("responses accumulates a function call from output items and argument deltas", async () => {
    const s = servePieces(responsesTool());
    const { done, error } = await run("responses", { base: s.base });
    expect(error).toBeUndefined();
    expect(done.finishReason).toBe("tool_calls");
    expect(done.message.tool_calls).toEqual([
      { id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } },
    ]);
  });

  test("gemini streams text, normalizes usage (candidates + thoughts), and sends the native body", async () => {
    const s = servePieces(geminiText("Hello"));
    const { texts, done, error } = await run("gemini", {
      base: s.base,
      messages: [
        { role: "system", content: "S" },
        { role: "user", content: "U" },
      ],
    });
    expect(error).toBeUndefined();
    expect(texts.join("")).toBe("Hello");
    expect(done.finishReason).toBe("stop");
    expect(done.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cached_tokens: 4 });
    const body = s.captures[0]!.body;
    expect(body).toMatchObject({
      systemInstruction: { parts: [{ text: "S" }] },
      generationConfig: { maxOutputTokens: 64_000 },
    });
    expect(body.generationConfig.thinkingConfig).toBeUndefined();
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "U" }] }]);
    expect(s.captures[0]!.path).toBe("/v1/models/test-model:streamGenerateContent?alt=sse");
  });

  test("gemini accumulates a function call with its thoughtSignature", async () => {
    const s = servePieces(geminiTool());
    const { done, error } = await run("gemini", { base: s.base });
    expect(error).toBeUndefined();
    expect(done.finishReason).toBe("tool_calls");
    expect(done.message.tool_calls[0]).toEqual({
      id: "g1",
      type: "function",
      function: { name: "read", arguments: '{"path":"a.ts"}' },
      extra_content: { google: { thought_signature: "sig-1" } },
    });
  });
});

// =====================================================================================================================
describe("L2 format and framing", () => {
  test("Anthropic survives CRLF, split lines, split multi-byte UTF-8 and omitted event: lines", async () => {
    const framed = anthropicText("Hé!").join("").replace(/\n/g, "\r\n").replaceAll("event: message_start\r\n", "");
    const bytes = new TextEncoder().encode(framed);
    const pieces: Uint8Array[] = [];
    for (let i = 0; i < bytes.length; i += 7) pieces.push(bytes.slice(i, i + 7)); // cut inside lines AND inside "é"
    const s = servePieces(pieces);
    const { texts, done, error } = await run("anthropic", { base: s.base });
    expect(error).toBeUndefined();
    expect(texts.join("")).toBe("Hé!");
    expect(done.message.content).toBe("Hé!");
  });

  test("Anthropic merges tool results with steering text, sanitizes cross-protocol tool ids, and places 3 cache breakpoints", async () => {
    const s = servePieces(anthropicText("ok"));
    const messages: Message[] = [
      { role: "system", content: "S1" },
      { role: "system", content: "S2" },
      { role: "user", content: "start" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call:with.dots-and-a-very-long-id-0123456789012345678901234567890123456789",
            type: "function",
            function: { name: "read", arguments: "not json" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call:with.dots-and-a-very-long-id-0123456789012345678901234567890123456789",
        content: "result",
      },
      { role: "user", content: "steer" },
    ];
    await run("anthropic", { base: s.base, messages, tools: [tool, tool2] });
    const body = s.captures[0]!.body;
    expect(body.system).toEqual([{ type: "text", text: "S1\n\nS2", cache_control: { type: "ephemeral" } }]);
    const assistant = body.messages.find((m: any) => m.role === "assistant");
    const toolUse = assistant.content.find((b: any) => b.type === "tool_use");
    expect(toolUse.id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(toolUse.input).toEqual({});
    const merged = body.messages.at(-1);
    expect(merged.role).toBe("user");
    expect(merged.content).toHaveLength(2);
    expect(merged.content[0]).toMatchObject({ type: "tool_result", tool_use_id: toolUse.id, content: "result" });
    expect(merged.content[1]).toEqual({ type: "text", text: "steer", cache_control: { type: "ephemeral" } });
    expect(body.tools).toHaveLength(2);
    expect(body.tools[0]).toEqual({ name: "read", description: "read a file", input_schema: tool.function.parameters });
    expect(body.tools[1]).toEqual({
      name: "search",
      description: "search files",
      input_schema: tool2.function.parameters,
      cache_control: { type: "ephemeral" },
    });
  });

  test("Anthropic keeps a thinking block only when a signature arrived", async () => {
    const signed = servePieces([
      event("message_start", { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "kept" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig" },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 0 }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 1 },
      }),
      event("message_stop", { type: "message_stop" }),
    ]);
    expect((await run("anthropic", { base: signed.base })).done.message.native_reasoning.blocks).toEqual([
      { type: "thinking", thinking: "kept", signature: "sig" },
    ]);
    const unsigned = servePieces([
      event("message_start", { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "dropped" },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 0 }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 1 },
      }),
      event("message_stop", { type: "message_stop" }),
    ]);
    expect((await run("anthropic", { base: unsigned.base })).done.message.native_reasoning).toBeUndefined();
  });

  test("Responses sends instructions/tools/input and replays encrypted reasoning items without transient status", async () => {
    const s = servePieces(responsesText("ok"));
    const messages: Message[] = [
      { role: "system", content: "S" },
      { role: "user", content: "U" },
      {
        role: "assistant",
        content: "A",
        native_reasoning: {
          protocol: "responses",
          blocks: [{ type: "reasoning", id: "rs_1", encrypted_content: "enc", summary: [], status: "completed" }],
        },
        tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "R" },
    ];
    await run("responses", { base: s.base, messages, tools: [tool] });
    const body = s.captures[0]!.body;
    expect(body.instructions).toBe("S");
    expect(body.tools).toEqual([
      { type: "function", name: "read", description: "read a file", parameters: tool.function.parameters },
    ]);
    expect(body.input[0]).toEqual({ type: "message", role: "user", content: [{ type: "input_text", text: "U" }] });
    // Reasoning items come first, then the assistant text, then the function call (the stateless replay order).
    expect(body.input[1]).toEqual({ type: "reasoning", id: "rs_1", encrypted_content: "enc", summary: [] });
    expect(body.input[2]).toEqual({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: "A" }],
    });
    expect(body.input[3]).toEqual({
      type: "function_call",
      call_id: "call_1",
      name: "read",
      arguments: '{"path":"a"}',
    });
    expect(body.input[4]).toEqual({ type: "function_call_output", call_id: "call_1", output: "R" });
  });

  test("unknown SSE events, content blocks and JSON fields are ignored without breaking the stream", async () => {
    const a = servePieces([
      event("future_event", { type: "future_event", extra: { nested: true } }),
      event("message_start", {
        type: "message_start",
        message: { usage: { input_tokens: 1, output_tokens: 1 }, future: true },
      }),
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "future_block", payload: "x" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "MUST-NOT-SHOW" },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 0 }),
      event("content_block_start", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "ok", future: 1 },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 1 }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 1 },
      }),
      event("message_stop", { type: "message_stop" }),
    ]);
    const one = await run("anthropic", { base: a.base });
    expect(one.error).toBeUndefined();
    expect(one.texts.join("")).toBe("ok");
    const r = servePieces([event("response.future", { type: "response.future", payload: 1 }), ...responsesText("ok")]);
    expect((await run("responses", { base: r.base })).texts.join("")).toBe("ok");
    const g = servePieces([
      data({ candidates: [{ content: { parts: [{ futurePart: {} }, { text: "ok" }] } }], future: 1 }),
      data({ candidates: [{ finishReason: "STOP", future: 2 }] }),
    ]);
    expect((await run("gemini", { base: g.base })).texts.join("")).toBe("ok");
  });

  test("Gemini sanitizes function schemas recursively and merges consecutive user turns", async () => {
    const s = servePieces(geminiText("ok"));
    const schema = {
      $schema: "x",
      type: "object",
      additionalProperties: false,
      properties: { a: { type: "string", additionalProperties: false, $schema: "y" } },
    };
    const messages: Message[] = [
      { role: "system", content: "S" },
      { role: "user", content: "U1" },
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "" } }],
      },
      { role: "tool", tool_call_id: "c1", content: "R" },
      { role: "user", content: "U2" },
    ];
    await run("gemini", {
      base: s.base,
      messages,
      tools: [{ type: "function", function: { name: "read", description: "d", parameters: schema } }],
    });
    const body = s.captures[0]!.body;
    expect(body.tools[0].functionDeclarations[0].parameters).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
    });
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "U1" }] },
      { role: "model", parts: [{ functionCall: { id: "c1", name: "read", args: {} } }] },
      {
        role: "user",
        parts: [{ functionResponse: { id: "c1", name: "read", response: { output: "R" } } }, { text: "U2" }],
      },
    ]);
  });
});

// =====================================================================================================================
describe("L3 errors and recovery", () => {
  test("HTTP errors keep the raw status and body for every native protocol", async () => {
    for (const protocol of ["anthropic", "responses", "gemini"] as const) {
      const s = servePieces(["prompt is too long: context_length_exceeded"], { status: 400 });
      const { error } = await run(protocol, { base: s.base, cfg: { reasoningEffort: "high" } });
      expect(error).toBeInstanceOf(Error);
      expect(error.status).toBe(400);
      expect(error.body).toContain("prompt is too long");
      expect(String(error.message)).toContain("HTTP 400");
      // The hint names only what xlr added for this protocol.
      const hint =
        protocol === "anthropic" ? /thinking/ : protocol === "responses" ? /reasoning\.effort/ : /thinkingConfig/;
      expect(String(error.message)).toMatch(hint);
    }
  });

  test("at default thinking the 400 hint stays silent", async () => {
    for (const protocol of ["anthropic", "responses", "gemini"] as const) {
      for (const effort of [undefined, "default"] as const) {
        const s = servePieces(["bad request"], { status: 400 });
        const { error } = await run(protocol, { base: s.base, cfg: effort ? { reasoningEffort: effort } : {} });
        expect(String(error.message)).toBe("HTTP 400: bad request");
      }
    }
  });

  test("in-stream error events throw Provider error; a non-SSE body and a truncated stream are clear errors", async () => {
    const a = servePieces([event("error", { type: "error", error: { type: "overloaded_error", message: "busy" } })]);
    expect((await run("anthropic", { base: a.base })).error.message).toContain(
      'Provider error: {"type":"overloaded_error","message":"busy"}',
    );
    const r = servePieces([
      event("response.failed", { type: "response.failed", response: { error: { message: "nope" } } }),
    ]);
    expect((await run("responses", { base: r.base })).error.message).toContain("Provider error:");
    const g = servePieces([data({ error: { code: 500, message: "boom" } })]);
    expect((await run("gemini", { base: g.base })).error.message).toContain(
      'Provider error: {"code":500,"message":"boom"}',
    );
    const html = servePieces(["<html>bad gateway</html>"], { contentType: "text/html" });
    expect((await run("anthropic", { base: html.base })).error.message).toMatch(/not an SSE stream/);
    const cut = servePieces([
      event("message_start", { type: "message_start", message: { usage: { input_tokens: 1 } } }),
    ]);
    expect((await run("anthropic", { base: cut.base })).error.message).toMatch(/cut off/);
  });

  test("the stall watchdog ends a hanging native stream with the shared idle error", async () => {
    for (const protocol of ["anthropic", "responses", "gemini"] as const) {
      const s = servePieces([event("ping", { type: "ping" })], { hang: true });
      const { error } = await run(protocol, { base: s.base, cfg: { idleTimeoutMs: 80 } });
      expect(String(error.message)).toMatch(/Stream idle: no data for 80ms/);
    }
  });

  test("an AbortSignal mid-stream surfaces as an abort instead of a fake finish", async () => {
    const ctl = new AbortController();
    const s = servePieces(
      [
        event("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        }),
        event("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "x" },
        }),
      ],
      { hang: true },
    );
    const p = createProvider({ baseUrl: s.base, apiKey: "k", model: "m", protocol: "anthropic" });
    let error: any;
    try {
      for await (const e of p(user, [], ctl.signal)) {
        if (e.type === "text") ctl.abort();
      }
    } catch (e) {
      error = e;
    }
    expect(error).toBeDefined();
    expect(String(error.name ?? error.message)).toMatch(/Abort/i);
  });

  test("context overflow and reasoning-rejection classifiers cover the native wordings", () => {
    const overflow = [
      new Error("prompt is too long: 210000 tokens > 200000 maximum"),
      Object.assign(new Error("HTTP 400: bad request"), { code: "context_length_exceeded" }),
      new Error("The input token count (300000) exceeds the maximum number of tokens allowed (200000)."),
    ];
    for (const e of overflow) expect(isContextOverflowError(e)).toBe(true);
    for (const e of [
      new Error("HTTP 400: invalid_request_error: budget_tokens is not supported for this model"),
      new Error("HTTP 400: invalid_request_error: thinking.budget_tokens is not supported"),
      new Error("HTTP 400: invalid_request_error: thinking is enabled but thinkingBudget is not supported"),
      new Error("HTTP 400: thinking_budget must be positive"),
      new Error("HTTP 400: thinkingLevel is invalid"),
      new Error("HTTP 400: output_config.effort is not supported"),
      new Error("HTTP 400: reasoning_effort is invalid"),
    ]) {
      expect(isReasoningRejectError(e)).toBe(false);
    }
    // A real signature rejection still belongs to the strip-and-retry path.
    expect(isReasoningRejectError(new Error("HTTP 400: invalid signature in thinking block"))).toBe(true);
  });

  test("stripReasoningFields also removes native_reasoning and extra_content, counting the turn once", () => {
    const messages: Message[] = [
      { role: "user", content: "u" },
      {
        role: "assistant",
        content: "a",
        native_reasoning: { protocol: "gemini", blocks: [{ thought: true, text: "t" }] },
        tool_calls: [
          {
            id: "c",
            type: "function",
            function: { name: "read", arguments: "{}" },
            extra_content: { google: { thought_signature: "s" } },
          },
        ],
      },
    ];
    const out = stripReasoningFields(messages);
    expect(out.strippedCount).toBe(1);
    expect(out.messages[1]).toEqual({
      role: "assistant",
      content: "a",
      tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }],
    });
    expect((out.messages[1] as any).native_reasoning).toBeUndefined();
    // native_reasoning ALONE is enough to owe a strip (no extra_content/tool call needed).
    const nativeOnly = stripReasoningFields([
      { role: "assistant", content: "a", native_reasoning: { protocol: "responses", blocks: [{ type: "reasoning" }] } },
    ]);
    expect(nativeOnly.strippedCount).toBe(1);
    expect(nativeOnly.messages[0]).toEqual({ role: "assistant", content: "a" });
  });
});

// =====================================================================================================================
describe("L4 real-world edges", () => {
  test("anthropic replays a signed thinking block on the next turn and drops it when the signature is empty", async () => {
    const first = servePieces([
      event("message_start", { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "plan" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig-abc" },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 0 }),
      event("content_block_start", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "answer" },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 1 }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 2 },
      }),
      event("message_stop", { type: "message_stop" }),
    ]);
    const one = await run("anthropic", { base: first.base });
    expect(one.done.message.native_reasoning).toEqual({
      protocol: "anthropic",
      blocks: [{ type: "thinking", thinking: "plan", signature: "sig-abc" }],
    });
    const messages: Message[] = [{ role: "user", content: "u" }, one.done.message, { role: "user", content: "next" }];
    const second = servePieces(anthropicText("ok"));
    await run("anthropic", { base: second.base, messages });
    const assistant = second.captures[0]!.body.messages.find((m: any) => m.role === "assistant");
    expect(assistant.content[0]).toEqual({ type: "thinking", thinking: "plan", signature: "sig-abc" });
    // A block without a signature is not replayed (Anthropic would reject it).
    second.captures.length = 0;
    const unsigned: Message[] = [
      { role: "user", content: "u" },
      {
        ...one.done.message,
        native_reasoning: { protocol: "anthropic", blocks: [{ type: "thinking", thinking: "x", signature: "" }] },
      },
      { role: "user", content: "next" },
    ];
    const third = servePieces(anthropicText("ok"));
    await run("anthropic", { base: third.base, messages: unsigned });
    expect(
      third.captures[0]!.body.messages.find((m: any) => m.role === "assistant").content.some(
        (b: any) => b.type === "thinking",
      ),
    ).toBe(false);
  });

  test("responses replays encrypted reasoning items on the next turn, stripping the transient status", async () => {
    const first = servePieces([
      event("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: { id: "rs_1", type: "reasoning", encrypted_content: "enc-blob", summary: [], status: "completed" },
      }),
      event("response.output_text.delta", { type: "response.output_text.delta", delta: "answer" }),
      event("response.completed", {
        type: "response.completed",
        response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
      }),
    ]);
    const one = await run("responses", { base: first.base });
    expect(one.done.message.native_reasoning).toEqual({
      protocol: "responses",
      blocks: [{ id: "rs_1", type: "reasoning", encrypted_content: "enc-blob", summary: [] }],
    });
    const second = servePieces(responsesText("ok"));
    await run("responses", {
      base: second.base,
      messages: [{ role: "user", content: "u" }, one.done.message, { role: "user", content: "next" }],
    });
    const input = second.captures[0]!.body.input;
    const reasoning = input.find((x: any) => x.type === "reasoning");
    expect(reasoning).toEqual({ id: "rs_1", type: "reasoning", encrypted_content: "enc-blob", summary: [] });
    expect(reasoning.status).toBeUndefined();
  });

  test("gemini replays thought parts and thoughtSignature on the function call and resolves the functionResponse name", async () => {
    const first = servePieces([
      data({
        candidates: [
          {
            content: {
              parts: [
                { thought: true, text: "plan", thoughtSignature: "ts-1" },
                { functionCall: { id: "g1", name: "read", args: { path: "a" } }, thoughtSignature: "ts-2" },
              ],
            },
            finishReason: "STOP",
          },
        ],
      }),
    ]);
    const one = await run("gemini", { base: first.base });
    expect(one.done.message.native_reasoning).toEqual({
      protocol: "gemini",
      blocks: [{ thought: true, text: "plan", thoughtSignature: "ts-1" }],
    });
    const second = servePieces(geminiText("ok"));
    await run("gemini", {
      base: second.base,
      messages: [
        { role: "user", content: "u" },
        one.done.message,
        { role: "tool", tool_call_id: "g1", content: "R" },
        { role: "user", content: "next" },
      ],
    });
    const body = second.captures[0]!.body;
    expect(body.contents[1]).toEqual({
      role: "model",
      parts: [
        { thought: true, text: "plan", thoughtSignature: "ts-1" },
        { functionCall: { id: "g1", name: "read", args: { path: "a" } }, thoughtSignature: "ts-2" },
      ],
    });
    expect(body.contents[2]).toEqual({
      role: "user",
      parts: [{ functionResponse: { id: "g1", name: "read", response: { output: "R" } } }, { text: "next" }],
    });
  });

  test("a mid-session protocol switch never leaks foreign native_reasoning onto the wire", async () => {
    const foreign: Message = {
      role: "assistant",
      content: "A",
      native_reasoning: { protocol: "anthropic", blocks: [{ type: "thinking", thinking: "secret", signature: "s" }] },
      tool_calls: [{ id: "c", type: "function", function: { name: "read", arguments: "{}" } }],
    };
    const messages: Message[] = [{ role: "user", content: "u" }, foreign, { role: "user", content: "next" }];
    // responses
    const r = servePieces(responsesText("ok"));
    await run("responses", { base: r.base, messages });
    expect(JSON.stringify(r.captures[0]!.body.input)).not.toContain("secret");
    // gemini
    const g = servePieces(geminiText("ok"));
    await run("gemini", { base: g.base, messages });
    expect(JSON.stringify(g.captures[0]!.body.contents)).not.toContain("secret");
    // chat-completions (native_reasoning must not be echoed either)
    const c = servePieces([
      data({ choices: [{ index: 0, delta: { content: "ok" } }] }),
      data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ]);
    await run("chat-completions", { base: c.base, messages });
    expect(JSON.stringify(c.captures[0]!.body.messages)).not.toContain("native_reasoning");
    expect(JSON.stringify(c.captures[0]!.body.messages)).not.toContain("secret");
  });

  test("Anthropic normalizes a zero-argument tool_use to valid JSON across a protocol switch", async () => {
    const a = servePieces([
      event("message_start", { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
      // No input_json_delta at all.
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_zero", name: "read", input: {} },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 0 }),
      // An empty input_json_delta is the same zero-argument call.
      event("content_block_start", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "toolu_empty", name: "read", input: {} },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: "" },
      }),
      event("content_block_stop", { type: "content_block_stop", index: 1 }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 2 },
      }),
      event("message_stop", { type: "message_stop" }),
    ]);
    const one = await run("anthropic", { base: a.base });
    expect(one.done.message.tool_calls.map((c: any) => c.function.arguments)).toEqual(["{}", "{}"]);
    const messages: Message[] = [
      { role: "user", content: "u" },
      one.done.message,
      { role: "tool", tool_call_id: "toolu_zero", content: "R0" },
      { role: "tool", tool_call_id: "toolu_empty", content: "R1" },
    ];
    // A mid-session switch to Responses must replay valid JSON, not "".
    const r = servePieces(responsesText("ok"));
    await run("responses", { base: r.base, messages });
    expect(
      r.captures[0]!.body.input.filter((x: any) => x.type === "function_call").map((x: any) => x.arguments),
    ).toEqual(["{}", "{}"]);
    // The same for chat-completions.
    const c = servePieces([
      data({ choices: [{ index: 0, delta: { content: "ok" } }] }),
      data({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
      "data: [DONE]\n\n",
    ]);
    await run("chat-completions", { base: c.base, messages });
    const assistant = c.captures[0]!.body.messages.find((m: any) => m.role === "assistant");
    expect(assistant.tool_calls.map((x: any) => x.function.arguments)).toEqual(["{}", "{}"]);
  });

  test("empty tool ids are synthesized uniquely and malformed arguments replay as {}", async () => {
    for (const protocol of ["anthropic", "responses", "gemini"] as const) {
      const fixture =
        protocol === "anthropic"
          ? [
              event("message_start", {
                type: "message_start",
                message: { usage: { input_tokens: 1, output_tokens: 1 } },
              }),
              event("content_block_start", {
                type: "content_block_start",
                index: 0,
                content_block: { type: "tool_use", id: "", name: "read", input: {} },
              }),
              event("content_block_delta", {
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: "{bad" },
              }),
              event("content_block_stop", { type: "content_block_stop", index: 0 }),
              event("message_delta", {
                type: "message_delta",
                delta: { stop_reason: "tool_use" },
                usage: { output_tokens: 1 },
              }),
              event("message_stop", { type: "message_stop" }),
            ]
          : protocol === "responses"
            ? [
                event("response.output_item.done", {
                  type: "response.output_item.done",
                  output_index: 0,
                  item: { id: "fc", type: "function_call", call_id: "", name: "read", arguments: "{bad" },
                }),
                event("response.completed", {
                  type: "response.completed",
                  response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } },
                }),
              ]
            : [
                data({
                  candidates: [
                    { content: { parts: [{ functionCall: { name: "read", args: undefined } }] }, finishReason: "STOP" },
                  ],
                }),
              ];
      const s = servePieces(fixture);
      const one = await run(protocol, { base: s.base });
      const call = one.done.message.tool_calls[0];
      expect(call.id).toMatch(/^call_[0-9a-f]+$/);
      expect(call.function.arguments).toBe(protocol === "gemini" ? "{}" : "{bad");
      // Replaying that turn must not crash and must give the native wire a plain object.
      const second = servePieces(
        protocol === "anthropic"
          ? anthropicText("ok")
          : protocol === "responses"
            ? responsesText("ok")
            : geminiText("ok"),
      );
      await run(protocol, {
        base: second.base,
        messages: [
          { role: "user", content: "u" },
          one.done.message,
          { role: "tool", tool_call_id: call.id, content: "R" },
        ],
      });
      const body = second.captures[0]!.body;
      const input =
        protocol === "anthropic"
          ? body.messages.find((m: any) => m.role === "assistant").content.find((b: any) => b.type === "tool_use").input
          : protocol === "responses"
            ? body.input.find((x: any) => x.type === "function_call").arguments
            : body.contents.find((m: any) => m.role === "model").parts.find((p: any) => p.functionCall).functionCall
                .args;
      if (protocol === "responses")
        expect(input).toBe("{bad"); // Responses replays the raw string
      else expect(input).toEqual({});
    }
  });

  test("listModels redacts the key from an error body on every protocol", async () => {
    for (const protocol of ["chat-completions", "responses", "anthropic", "gemini"] as const) {
      const s = servePieces(["invalid key sk-SECRET-123"], { status: 401 });
      let err: any;
      try {
        await listModels({ baseUrl: s.base, apiKey: "sk-SECRET-123" }, undefined, protocol);
      } catch (e) {
        err = e;
      }
      expect(String(err.message)).toContain("[redacted]");
      expect(String(err.message)).not.toContain("sk-SECRET-123");
    }
  });
});

// =====================================================================================================================
// Adversarial regressions: request bodies and the SSE reader must survive what real routers and edited transcripts send.
describe("L4 regression: native endpoint hardening", () => {
  test("Anthropic drops blank text blocks (and a whitespace system) instead of an uncacheable request", async () => {
    const s = servePieces(anthropicText("ok"));
    await run("anthropic", {
      base: s.base,
      messages: [
        { role: "system", content: "   " },
        { role: "user", content: "" },
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "t1", content: "result" },
        { role: "user", content: "" },
      ],
    });
    const body = s.captures[0]!.body;
    expect(body).not.toHaveProperty("system");
    expect(body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: " " }] },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "read", input: {} }] },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "t1", content: "result", cache_control: { type: "ephemeral" } }],
      },
    ]);

    // A standalone empty turn stays a turn, but its blank text never carries the cache breakpoint.
    await run("anthropic", {
      base: s.base,
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: "answer" },
        { role: "user", content: "  " },
      ],
    });
    const messages = s.captures[1]!.body.messages;
    expect(messages.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: " " }] });
    expect(JSON.stringify(messages)).not.toContain("cache_control");
  });

  test("Anthropic recovers an open thinking block and a tool_use input when content_block_stop never arrives", async () => {
    const s = servePieces([
      event("message_start", { type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 1 } } }),
      event("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "thinking", thinking: "" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "thinking_delta", thinking: "plan" },
      }),
      event("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "signature_delta", signature: "sig" },
      }),
      event("content_block_start", {
        type: "content_block_start",
        index: 1,
        content_block: { type: "tool_use", id: "t1", name: "read", input: { path: "x" } },
      }),
      event("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 2 },
      }),
      event("message_stop", { type: "message_stop" }),
    ]);
    const { done } = await run("anthropic", { base: s.base });
    expect(done.message.tool_calls).toEqual([
      { id: "t1", type: "function", function: { name: "read", arguments: '{"path":"x"}' } },
    ]);
    expect(done.message.native_reasoning.blocks).toEqual([{ type: "thinking", thinking: "plan", signature: "sig" }]);
  });

  test("Anthropic opens a truncated assistant history with a user turn", async () => {
    const s = servePieces(anthropicText("ok"));
    await run("anthropic", {
      base: s.base,
      messages: [
        { role: "assistant", content: "orphan" },
        { role: "user", content: "hi" },
      ],
    });
    expect(s.captures[0]!.body.messages).toEqual([
      { role: "user", content: [{ type: "text", text: " " }] },
      { role: "assistant", content: [{ type: "text", text: "orphan" }] },
      { role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] },
    ]);
  });

  test("a non-array native reasoning block list is ignored instead of crashing the request", async () => {
    const a = servePieces(anthropicText("ok"));
    const aRun = await run("anthropic", {
      base: a.base,
      messages: [
        ...user,
        { role: "assistant", content: "answer", native_reasoning: { protocol: "anthropic", blocks: {} as any } },
      ],
    });
    expect(aRun.error).toBeUndefined();
    expect(a.captures[0]!.body.messages.at(-1)).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "answer" }],
    });

    const r = servePieces(responsesText("ok"));
    const rRun = await run("responses", {
      base: r.base,
      messages: [
        ...user,
        { role: "assistant", content: "answer", native_reasoning: { protocol: "responses", blocks: {} as any } },
      ],
    });
    expect(rRun.error).toBeUndefined();
    expect(r.captures[0]!.body.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      { type: "message", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
    ]);
  });

  test("Responses keeps output_item.added arguments separate from the deltas, and falls back when nothing follows", async () => {
    const deltas = servePieces([
      event("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "fc", type: "function_call", call_id: "c", name: "read", arguments: '{"a":1}' },
      }),
      event("response.function_call_arguments.delta", {
        type: "response.function_call_arguments.delta",
        output_index: 0,
        item_id: "fc",
        delta: '{"a":',
      }),
      event("response.function_call_arguments.delta", {
        type: "response.function_call_arguments.delta",
        output_index: 0,
        item_id: "fc",
        delta: "1}",
      }),
      event("response.completed", { type: "response.completed", response: {} }),
    ]);
    const one = await run("responses", { base: deltas.base });
    expect(one.done.message.tool_calls[0].function.arguments).toBe('{"a":1}');

    const addedOnly = servePieces([
      event("response.output_item.added", {
        type: "response.output_item.added",
        output_index: 0,
        item: { id: "fc", type: "function_call", call_id: "c", name: "read", arguments: '{"a":1}' },
      }),
      event("response.completed", { type: "response.completed", response: {} }),
    ]);
    const two = await run("responses", { base: addedOnly.base });
    expect(two.done.message.tool_calls[0].function.arguments).toBe('{"a":1}');
  });

  test("Responses appends every output_item.done message when no text delta arrived", async () => {
    const s = servePieces([
      event("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 0,
        item: { id: "m1", type: "message", content: [{ type: "output_text", text: "one" }] },
      }),
      event("response.output_item.done", {
        type: "response.output_item.done",
        output_index: 1,
        item: { id: "m2", type: "message", content: [{ type: "output_text", text: "two" }] },
      }),
      event("response.completed", { type: "response.completed", response: {} }),
    ]);
    const { texts, done } = await run("responses", { base: s.base });
    expect(texts).toEqual(["one", "two"]);
    expect(done.message.content).toBe("onetwo");
  });

  test("response.incomplete with an empty reason still maps to length", async () => {
    const s = servePieces([
      event("response.incomplete", { type: "response.incomplete", response: { incomplete_details: { reason: "" } } }),
    ]);
    const { done } = await run("responses", { base: s.base });
    expect(done.finishReason).toBe("length");
  });

  test("estimateMessageTokens counts native_reasoning", () => {
    const base = estimateMessageTokens({ role: "assistant", content: null });
    const big = "x".repeat(4_000);
    const withNative = estimateMessageTokens({
      role: "assistant",
      content: null,
      native_reasoning: { protocol: "anthropic", blocks: [{ type: "thinking", thinking: big, signature: "sig" }] },
    });
    expect(withNative - base).toBeGreaterThan(500);
  });

  test("modelsUrl treats the /models suffix case-insensitively", () => {
    expect(modelsUrl("https://h/v1/MODELS")).toBe("https://h/v1/MODELS");
    expect(modelsUrl("https://h/v1/Models?x=1")).toBe("https://h/v1/Models?x=1");
    expect(modelsUrl("https://h/v1/chat/completions")).toBe("https://h/v1/models");
  });

  test("streaming network and body errors redact the key on every protocol", async () => {
    const key = "sk-network-secret";
    const original = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.reject(new TypeError(`proxy rejected https://router.invalid/v1?key=${key}`))) as unknown as typeof fetch;
    try {
      for (const protocol of ["chat-completions", "responses", "anthropic", "gemini"] as const) {
        // One attempt per protocol: this test pins redaction on the network-error path, not retry timing.
        const { error } = await run(protocol, {
          base: "https://router.invalid/v1",
          apiKey: key,
          cfg: { maxRetries: 0 },
        });
        expect(String(error.message)).toContain("[redacted]");
        expect(String(error.message)).not.toContain(key);
      }
    } finally {
      globalThis.fetch = original;
    }

    for (const protocol of ["chat-completions", "responses", "anthropic", "gemini"] as const) {
      const http = servePieces([`invalid key ${key}`], { status: 401 });
      const { error } = await run(protocol, { base: http.base, apiKey: key });
      expect(String(error.message)).toContain("[redacted]");
      expect(String(error.message)).not.toContain(key);
      expect(String(error.body ?? "")).not.toContain(key);

      const html = servePieces([`<html>invalid key ${key}</html>`], { contentType: "text/html" });
      const { error: bodyError } = await run(protocol, { base: html.base, apiKey: key });
      expect(String(bodyError.message)).toContain("[redacted]");
      expect(String(bodyError.message)).not.toContain(key);
    }
  });
});
