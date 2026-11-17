// Coordinator-owned black-box tests for PR 7: a generic, provider-agnostic request (no per-provider code).
// Contract: EXTRA_HEADERS / EXTRA_BODY (JSON objects in the harness env file) reach every request; null in
// EXTRA_BODY drops a default field; model/messages/tools/stream stay owned by the harness; baseUrl is used as given
// except a trailing "/" or "/chat/completions" (and a query string is kept after the path).
// Depends on PR 6 for loadConfig (src/index.ts); rebase onto main after PR 6 merges.
// Implementers: don't edit or delete these on your own; raise disagreements with the coordinator.
import { afterEach, describe, expect, test } from "bun:test";
import { createProvider } from "./provider.ts";
import { loadConfig } from "./index.ts";

type Seen = { path: string; search: string; headers: Headers; body: any };
let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => { server?.stop(true); server = undefined; });

function router() {
  const seen: Seen[] = [];
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const u = new URL(req.url);
      seen.push({ path: u.pathname, search: u.search, headers: req.headers, body: await req.json().catch(() => null) });
      if (!u.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const sse = [{ choices: [{ index: 0, delta: { content: "ok" } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }]
        .map((o) => `data: ${JSON.stringify(o)}\n\n`).join("") + "data: [DONE]\n\n";
      return new Response(sse, { headers: { "content-type": "text/event-stream" } });
    },
  });
  return { root: `http://localhost:${server.port}`, seen };
}

const user = [{ role: "user" as const, content: "hi" }];
const tool = { type: "function" as const, function: { name: "read", description: "read a file", parameters: { type: "object", properties: {} } } };
async function run(cfg: any, tools: any[] = []) {
  for await (const _ of createProvider(cfg)(user as any, tools, new AbortController().signal) as any) {}
}
const base = { apiKey: "sk-x", model: "m1" };
const env = (more: Record<string, string>) => ({ OPENAI_BASE_URL: "http://localhost:1/v1", OPENAI_API_KEY: "", MODEL: "m", ...more });

describe("L1 contract basics", () => {
  test("extraHeaders are sent on the request", async () => {
    const r = router();
    await run({ ...base, baseUrl: `${r.root}/v1`, extraHeaders: { "X-Title": "harness", "HTTP-Referer": "https://example.test" } });
    expect(r.seen[0]!.headers.get("x-title")).toBe("harness");
    expect(r.seen[0]!.headers.get("http-referer")).toBe("https://example.test");
    expect(r.seen[0]!.headers.get("authorization")).toBe("Bearer sk-x"); // defaults stay
  });

  test("extraBody fields are merged into the JSON body", async () => {
    const r = router();
    await run({ ...base, baseUrl: `${r.root}/v1`, extraBody: { temperature: 0.2, max_tokens: 512, reasoning: { effort: "high" } } });
    expect(r.seen[0]!.body).toMatchObject({ model: "m1", stream: true, temperature: 0.2, max_tokens: 512, reasoning: { effort: "high" } });
  });

  test("loadConfig parses EXTRA_HEADERS and EXTRA_BODY JSON", () => {
    const c = loadConfig(env({ EXTRA_HEADERS: '{"X-Org":"o1"}', EXTRA_BODY: '{"temperature":0}' }));
    expect(c).toMatchObject({ extraHeaders: { "X-Org": "o1" }, extraBody: { temperature: 0 } });
  });

  test("no extras: the request is exactly as before (no new fields)", async () => {
    const r = router();
    await run({ ...base, baseUrl: `${r.root}/v1` });
    expect(Object.keys(r.seen[0]!.body).sort()).toEqual(["messages", "model", "stream", "stream_options"]);
  });
});

describe("L2 format", () => {
  test.each([
    ["/v1", "/v1/chat/completions"],
    ["/v1/", "/v1/chat/completions"],
    ["/v1///", "/v1/chat/completions"],
    ["/v1/chat/completions", "/v1/chat/completions"],
    ["/v1/chat/completions/", "/v1/chat/completions"],
    ["/provider/v1", "/provider/v1/chat/completions"], // a non-standard prefix is used as given
    ["", "/chat/completions"], // a bare host (no /v1) is not "fixed" by adding one
  ])("baseUrl %p -> POST %p", async (suffix, path) => {
    const r = router();
    await run({ ...base, baseUrl: `${r.root}${suffix}` });
    expect(r.seen[0]!.path).toBe(path);
  });

  test("a query string on the baseUrl is kept after the path", async () => {
    const r = router();
    await run({ ...base, baseUrl: `${r.root}/openai/v1?api-version=2024-10-21` });
    expect(r.seen[0]!.path).toBe("/openai/v1/chat/completions");
    expect(r.seen[0]!.search).toBe("?api-version=2024-10-21");
  });

  test("EXTRA_* may be absent or blank", () => {
    expect(() => loadConfig(env({}))).not.toThrow();
    expect(() => loadConfig(env({ EXTRA_HEADERS: "", EXTRA_BODY: "  " }))).not.toThrow();
  });

  test("EXTRA_BODY keeps nested JSON and unicode as-is", () => {
    const c = loadConfig(env({ EXTRA_BODY: '{"provider":{"order":["a","b"],"allow_fallbacks":false},"user":"việt 🚀"}' }));
    expect(c.extraBody).toEqual({ provider: { order: ["a", "b"], allow_fallbacks: false }, user: "việt 🚀" });
  });
});

describe("L3 errors", () => {
  test("invalid JSON names the variable", () => {
    expect(() => loadConfig(env({ EXTRA_HEADERS: "{x:1}" }))).toThrow(/EXTRA_HEADERS/);
    expect(() => loadConfig(env({ EXTRA_BODY: "{" }))).toThrow(/EXTRA_BODY/);
  });

  test("JSON that is not an object is rejected", () => {
    for (const v of ["[]", '"str"', "42", "null"]) {
      expect(() => loadConfig(env({ EXTRA_HEADERS: v }))).toThrow(/EXTRA_HEADERS/);
      expect(() => loadConfig(env({ EXTRA_BODY: v }))).toThrow(/EXTRA_BODY/);
    }
  });

  test("header values must be strings", () => {
    expect(() => loadConfig(env({ EXTRA_HEADERS: '{"X-N":1}' }))).toThrow(/EXTRA_HEADERS.*X-N|X-N.*EXTRA_HEADERS/);
  });

  test("EXTRA_BODY cannot take over harness-owned fields, and says which one", () => {
    for (const k of ["model", "messages", "tools", "stream"]) {
      expect(() => loadConfig(env({ EXTRA_BODY: JSON.stringify({ [k]: 1 }) }))).toThrow(new RegExp(`EXTRA_BODY.*\\b${k}\\b|\\b${k}\\b.*EXTRA_BODY`));
    }
  });
});

describe("L4 real-world edges", () => {
  test("null in extraBody drops a default field (servers that reject stream_options)", async () => {
    const r = router();
    await run({ ...base, baseUrl: `${r.root}/v1`, extraBody: { stream_options: null } });
    expect("stream_options" in r.seen[0]!.body).toBe(false);
    expect(r.seen[0]!.body.stream).toBe(true);
  });

  test("an extra header overrides the default one case-insensitively (custom auth scheme)", async () => {
    const r = router();
    await run({ ...base, baseUrl: `${r.root}/v1`, extraHeaders: { authorization: "Token abc" } });
    expect(r.seen[0]!.headers.get("authorization")).toBe("Token abc");
  });

  test("an api-key style header works with an empty OPENAI_API_KEY (no Bearer sent)", async () => {
    const r = router();
    await run({ ...base, apiKey: "", baseUrl: `${r.root}/v1`, extraHeaders: { "api-key": "k1" } });
    expect(r.seen[0]!.headers.get("api-key")).toBe("k1");
    expect(r.seen[0]!.headers.get("authorization")).toBeNull();
  });

  test("harness-owned fields win even if extraBody is passed straight to createProvider", async () => {
    const r = router();
    await run({ ...base, baseUrl: `${r.root}/v1`, extraBody: { model: "evil", stream: false, messages: [], tools: [] } }, [tool]);
    expect(r.seen[0]!.body).toMatchObject({ model: "m1", stream: true, messages: user });
    expect(r.seen[0]!.body.tools).toHaveLength(1);
  });

  test("extras apply to every request, not only the first", async () => {
    const r = router();
    const p = createProvider({ ...base, baseUrl: `${r.root}/v1`, extraHeaders: { "X-A": "1" }, extraBody: { temperature: 0 } } as any);
    for (let i = 0; i < 3; i++) for await (const _ of p(user as any, [], new AbortController().signal) as any) {}
    expect(r.seen.map((s) => [s.headers.get("x-a"), s.body.temperature])).toEqual([["1", 0], ["1", 0], ["1", 0]]);
  });

  test("wiring: createProvider(loadConfig(env)) sends what the env file says", async () => {
    const r = router();
    const c = loadConfig(env({ OPENAI_BASE_URL: `${r.root}/v1/chat/completions/`, EXTRA_HEADERS: '{"X-Org":"o1"}', EXTRA_BODY: '{"stream_options":null,"top_p":0.9}' }));
    await run(c);
    expect(r.seen[0]!.path).toBe("/v1/chat/completions");
    expect(r.seen[0]!.headers.get("x-org")).toBe("o1");
    expect(r.seen[0]!.body.top_p).toBe(0.9);
    expect("stream_options" in r.seen[0]!.body).toBe(false);
  });
});
