// Comprehensive tests for custom provider discovery, URL validation, metadata parsing, and security boundaries.
// Covers A01-A06 and B01-B07 from docs/plan-flex-providers.md. Uses local Bun.serve fixtures only.
import { afterEach, describe, expect, test } from "bun:test";
import {
  INVALID_PROVIDER_URL_MESSAGE,
  effortOptionsFor,
  effortWarningFor,
  formatModelDetails,
  formatModelHeading,
  isLoopbackHost,
  isSafeModelId,
  nativeMappedEffortLabel,
  nextEffortFor,
  parseModelMetadata,
  stripTerminalControls,
  suggestProfileName,
  validateDiscoveryUrl,
  validateManualModelId,
} from "../src/model-info.ts";
import {
  classifyDiscoveryError,
  discoverModels,
  extractContextWindow,
  isDiscoveryError,
  listModels,
} from "../src/provider.ts";

const servers: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) {
    try { s.stop(true); } catch {}
  }
});

function serve(handler: (req: Request) => Response | Promise<Response>) {
  const server = Bun.serve({ port: 0, fetch: handler });
  servers.push(server);
  return { server, url: `http://127.0.0.1:${server.port}/v1`, origin: `http://127.0.0.1:${server.port}` };
}

describe("L1 contract basics (model discovery & metadata)", () => {
  test("A01/A02: validateDiscoveryUrl accepts HTTPS and exact loopback HTTP, strips one endpoint suffix, preserves path and query", () => {
    const ok = validateDiscoveryUrl("https://api.example.com/proxy/v2/chat/completions/?api-version=2025%2F01&x=1");
    expect(ok).toEqual({
      ok: true,
      baseUrl: "https://api.example.com/proxy/v2?api-version=2025%2F01&x=1",
      catalogUrl: "https://api.example.com/proxy/v2/models?api-version=2025%2F01&x=1",
      host: "api.example.com",
      catalogPath: "/proxy/v2/models",
      origin: "https://api.example.com",
      strippedEndpoint: "/chat/completions",
    });

    // No speculative /v1 insertion
    const bare = validateDiscoveryUrl("https://api.example.com");
    expect(bare.ok).toBe(true);
    if (bare.ok) {
      expect(bare.baseUrl).toBe("https://api.example.com");
      expect(bare.catalogUrl).toBe("https://api.example.com/models");
      expect(bare.catalogPath).toBe("/models");
    }

    // Only ONE recognized suffix is stripped
    const doubled = validateDiscoveryUrl("https://api.example.com/v1/chat/completions/chat/completions/");
    expect(doubled.ok).toBe(true);
    if (doubled.ok) {
      expect(doubled.baseUrl).toBe("https://api.example.com/v1/chat/completions");
      expect(doubled.catalogPath).toBe("/v1/chat/completions/models");
    }

    // /responses, /messages, /models
    for (const [ep, base, cat] of [
      ["/responses", "/v1", "/v1/models"],
      ["/messages", "/api/v1", "/api/v1/models"],
      ["/models", "/gw/v1", "/gw/v1/models"],
    ] as const) {
      const r = validateDiscoveryUrl(`https://gw.example.com:8443${base}${ep}/`);
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.baseUrl).toBe(`https://gw.example.com:8443${base}`);
        expect(r.catalogPath).toBe(cat);
        expect(r.strippedEndpoint).toBe(ep);
      }
    }

    // Exact loopback hosts allowed with http://
    for (const u of [
      "http://localhost:11434/v1",
      "http://127.0.0.1:8080/v1",
      "http://[::1]:9000/v1",
    ]) {
      expect(validateDiscoveryUrl(u).ok).toBe(true);
    }

    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("localhost.evil.com")).toBe(false);
    expect(isLoopbackHost("127.0.0.1.evil.com")).toBe(false);
    expect(isLoopbackHost("127.0.0.2")).toBe(false);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);
  });

  test("A01: rejects userinfo, fragments, relative URLs, non-http schemes, deceptive loopback, and remote HTTP", () => {
    const bad = [
      "",
      "   ",
      "/v1/models",
      "api.example.com/v1",
      "ftp://api.example.com/v1",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "http://api.example.com/v1",
      "http://localhost.evil.com/v1",
      "http://127.0.0.1.evil.com/v1",
      "http://127.0.0.2:8080/v1",
      "http://0.0.0.0:8080/v1",
      "https://user:pass@api.example.com/v1",
      "https://user@api.example.com/v1",
      "https://@api.example.com/v1",
      "https://api.example.com/v1#frag",
      "https://api.example.com/v1#",
    ];
    for (const raw of bad) {
      expect(validateDiscoveryUrl(raw)).toEqual({ ok: false, error: INVALID_PROVIDER_URL_MESSAGE });
    }
  });

  test("suggestProfileName derives unique valid names from hostnames including IPv6 and collisions", () => {
    expect(suggestProfileName("https://api.example.com/v1", [])).toBe("api.example.com");
    expect(suggestProfileName("https://www.example.com/v1", [])).toBe("example.com");
    expect(suggestProfileName("https://api.example.com/v1", ["api.example.com"])).toBe("api.example.com-2");
    expect(suggestProfileName("https://api.example.com/v1", ["api.example.com", "api.example.com-2"])).toBe("api.example.com-3");
    expect(suggestProfileName("http://[::1]:8080/v1", [])).toBe("1");
    expect(suggestProfileName("https://" + "a".repeat(60) + ".com/v1", ["a".repeat(48)]).length).toBeLessThanOrEqual(48);
  });

  test("formatModelDetails matches exact synthetic contract example", () => {
    const line = formatModelDetails({
      id: "demo-a",
      displayName: "Demo",
      contextWindow: 128000,
      maxOutputTokens: 8192,
      thinking: true,
      reasoningEfforts: ["low", "high"],
      maxReasoningEffort: "high",
    });
    expect(line).toBe(
      "Demo (demo-a) | context 128000 | output 8192 | thinking yes | effort low, high | max high | reasoning tokens unknown",
    );
    expect(formatModelHeading({ id: "demo-a" })).toBe("demo-a");
    expect(formatModelHeading({ id: "demo-a", displayName: "demo-a" })).toBe("demo-a");
  });

  test("validateManualModelId rejects blank and control-bearing IDs", () => {
    expect(validateManualModelId("")).toEqual({ error: "model ID is required" });
    expect(validateManualModelId("   ")).toEqual({ error: "model ID is required" });
    expect(validateManualModelId("demo\x1b[31m").error).toBeDefined();
    expect(validateManualModelId("__proto__").error).toBeDefined();
    expect(validateManualModelId("  demo-a  ")).toEqual({ id: "demo-a" });
  });
});

describe("L2 format, metadata parsing, and framing (B01-B05)", () => {
  test("B01: parses array, {data:[]}, Gemini {models:[]}, ID-only rows, and null fields", async () => {
    const plainArr = serve(() => Response.json([{ id: "m-1", display_name: null, owned_by: null }]));
    expect(await discoverModels({ baseUrl: plainArr.url })).toEqual([{ id: "m-1" }]);

    const dataObj = serve(() => Response.json({
      data: [{
        id: "m-2",
        displayName: "Model Two",
        context_length: 64000,
        outputTokenLimit: 4096,
        supports_thinking: true,
        reasoning_efforts: ["low", "high", "low"],
        reasoning: { max_tokens: 2048 },
      }],
    }));
    expect(await discoverModels({ baseUrl: dataObj.url })).toEqual([{
      id: "m-2",
      displayName: "Model Two",
      contextWindow: 64000,
      maxOutputTokens: 4096,
      thinking: true,
      reasoningEfforts: ["low", "high"],
      maxReasoningEffort: "high",
      maxReasoningTokens: 2048,
    }]);

    // Gemini native: strips models/ prefix and does NOT use `name` as displayName
    const gemini = serve(() => Response.json({
      models: [
        { name: "models/gemini-x", displayName: "Gemini X", inputTokenLimit: 100000, outputTokenLimit: 8192, supportedGenerationMethods: ["generateContent"] },
        { name: "models/embed-1", supportedGenerationMethods: ["embedContent"] },
        { name: "models/no-display", supportedGenerationMethods: ["generateContent"] },
      ],
    }));
    expect(await discoverModels({ baseUrl: gemini.url }, { protocol: "gemini" })).toEqual([
      { id: "gemini-x", displayName: "Gemini X", contextWindow: 100000, maxOutputTokens: 8192 },
      { id: "no-display" },
    ]);
  });

  test("B01/B05: ignores invalid numeric limits individually, never derives limits from context, explicit false wins", () => {
    const meta = parseModelMetadata({
      id: "x",
      context_length: 4096,
      max_output_tokens: 0,
      outputTokenLimit: -10,
      top_provider: { max_completion_tokens: 8192 }, // valid fallback even > context_length
      max_reasoning_tokens: 1.5,
      reasoning: { max_tokens: Number.MAX_SAFE_INTEGER + 1 },
    }, "chat-completions", extractContextWindow);
    expect(meta).toEqual({ contextWindow: 4096, maxOutputTokens: 8192 });

    // String / null / NaN ignored individually
    const meta2 = parseModelMetadata({
      id: "y",
      max_output_tokens: "8192",
      max_reasoning_tokens: null,
      context_length: 128000,
    }, "chat-completions", extractContextWindow);
    expect(meta2).toEqual({ contextWindow: 128000 });

    // Explicit false suppresses reasoning details
    const disabled = parseModelMetadata({
      id: "z",
      supports_reasoning: false,
      supported_reasoning_efforts: ["low", "high"],
      max_reasoning_effort: "high",
      max_reasoning_tokens: 4096,
      supported_parameters: ["reasoning"],
      max_output_tokens: 2048,
    }, "chat-completions", extractContextWindow);
    expect(disabled).toEqual({ maxOutputTokens: 2048, thinking: false });

    // Positive evidence via supported_parameters
    const byParam = parseModelMetadata({
      id: "p",
      supported_parameters: ["temperature", "reasoning_effort"],
    }, "chat-completions", extractContextWindow);
    expect(byParam).toEqual({ thinking: true });

    // No reasoning metadata => thinking stays undefined (never false)
    expect(parseModelMetadata({ id: "plain" }, "chat-completions", extractContextWindow).thinking).toBeUndefined();
  });

  test("B01/C01/C02: effort list rules — sparse order, dedup, incomplete, conflicting max, max alone", () => {
    // DeepSeek sparse list: no medium or xhigh
    const sparse = parseModelMetadata({
      id: "ds",
      supported_reasoning_efforts: ["low", "high", "max", "none", "low"],
    }, "chat-completions", extractContextWindow);
    expect(sparse.reasoningEfforts).toEqual(["low", "high", "max", "none"]);
    expect(sparse.maxReasoningEffort).toBe("max");
    expect(effortOptionsFor({ id: "ds", ...sparse })).toEqual({
      options: ["low", "high", "max", "none", "default"],
      advertised: ["low", "high", "max", "none"],
      unavailable: [],
      restricted: true,
      thinkingDisabled: false,
      complete: true,
    });
    expect(effortWarningFor("medium", { id: "ds", ...sparse })).toBe("reasoning effort medium is not advertised for ds");
    expect(nextEffortFor("medium", { id: "ds", ...sparse })).toBe("default");
    expect(nextEffortFor("high", { id: "ds", ...sparse })).toBe("max");

    // R01: Gemini cannot send `max`/`xhigh` without substituting HIGH; Anthropic cannot send `minimal`/`xhigh`
    expect(effortOptionsFor({ id: "g", reasoningEfforts: ["low", "high", "max"] }, "gemini")).toEqual({
      options: ["low", "high", "default"],
      advertised: ["low", "high", "max"],
      unavailable: ["max"],
      restricted: true,
      thinkingDisabled: false,
      complete: true,
    });
    expect(nextEffortFor("high", { id: "g", reasoningEfforts: ["low", "high", "max"] }, "gemini")).toBe("default");
    expect(effortOptionsFor({ id: "a", reasoningEfforts: ["minimal", "low", "xhigh", "max"] }, "anthropic")).toEqual({
      options: ["low", "max", "default"],
      advertised: ["minimal", "low", "xhigh", "max"],
      unavailable: ["minimal", "xhigh"],
      restricted: true,
      thinkingDisabled: false,
      complete: true,
    });

    // Incomplete list (unknown value): no derived max, no restriction, positive thinking evidence kept
    const incomplete = parseModelMetadata({
      id: "inc",
      supported_reasoning_efforts: ["low", "turbo"],
    }, "chat-completions", extractContextWindow);
    expect(incomplete.reasoningEfforts).toBeUndefined();
    expect(incomplete.maxReasoningEffort).toBeUndefined();
    expect(incomplete.thinking).toBe(true);
    expect(effortOptionsFor({ id: "inc", ...incomplete }).restricted).toBe(false);

    // `default` inside vendor list marks it incomplete
    const withDefault = parseModelMetadata({
      id: "def",
      supported_reasoning_efforts: ["default", "high"],
    }, "chat-completions", extractContextWindow);
    expect(withDefault.reasoningEfforts).toBeUndefined();

    // Conflicting explicit max vs enumerated list marks BOTH unknown
    const conflict = parseModelMetadata({
      id: "cf",
      supported_reasoning_efforts: ["low", "high"],
      max_reasoning_effort: "medium",
    }, "chat-completions", extractContextWindow);
    expect(conflict.reasoningEfforts).toBeUndefined();
    expect(conflict.maxReasoningEffort).toBeUndefined();

    const conflict2 = parseModelMetadata({
      id: "cf2",
      supported_reasoning_efforts: ["low", "high"],
      max_reasoning_effort: "low",
    }, "chat-completions", extractContextWindow);
    expect(conflict2.reasoningEfforts).toBeUndefined();
    expect(conflict2.maxReasoningEffort).toBeUndefined();

    // Max alone does not enumerate levels
    const maxOnly = parseModelMetadata({
      id: "mo",
      max_reasoning_effort: "high",
    }, "chat-completions", extractContextWindow);
    expect(maxOnly.reasoningEfforts).toBeUndefined();
    expect(maxOnly.maxReasoningEffort).toBe("high");
    expect(effortOptionsFor({ id: "mo", ...maxOnly }).restricted).toBe(false);

    // Native protocol mapping annotations
    expect(nativeMappedEffortLabel("anthropic", "minimal")).toBe("sends low");
    expect(nativeMappedEffortLabel("anthropic", "xhigh")).toBe("sends max");
    expect(nativeMappedEffortLabel("gemini", "xhigh")).toBe("sends HIGH");
    expect(nativeMappedEffortLabel("gemini", "none")).toBe("sends thinkingBudget 0");
    expect(nativeMappedEffortLabel("chat-completions", "high")).toBeUndefined();
  });

  test("B03: protocol filtering happens before deduplication; first compatible occurrence wins", async () => {
    const r = serve(() => Response.json({
      data: [
        { id: "shared", display_name: "Wrong", supported_endpoints: ["/messages"] },
        { id: "shared", display_name: "Right", supported_endpoints: ["/chat/completions"] },
        { id: "shared", display_name: "Later" },
      ],
    }));
    const models = await discoverModels({ baseUrl: r.url }, { protocol: "chat-completions" });
    expect(models).toEqual([{ id: "shared", displayName: "Right" }]);
  });

  test("chunked multi-byte UTF-8 model display names decode intact", async () => {
    const payload = new TextEncoder().encode(JSON.stringify({ data: [{ id: "u-1", display_name: "Mô hình 日本語 🚀" }] }));
    const r = serve(() => new Response(new ReadableStream({
      start(c) {
        for (let i = 0; i < payload.length; i += 3) {
          c.enqueue(payload.slice(i, i + 3));
        }
        c.close();
      },
    }), { headers: { "content-type": "application/json" } }));
    const models = await discoverModels({ baseUrl: r.url });
    expect(models).toEqual([{ id: "u-1", displayName: "Mô hình 日本語 🚀" }]);
  });
});

describe("L3 errors, redirects, secret redaction, and control stripping (A03-A06, B02, B06)", () => {
  test("A03/R03: refuses 301/302/303/307/308 redirects (including same-origin 303) with zero follow-up traffic", async () => {
    let targetHits = 0;
    const target = serve(() => {
      targetHits++;
      return Response.json({ data: [{ id: "stolen" }] });
    });
    for (const status of [301, 302, 303, 307, 308]) {
      const redir = serve(() => new Response(null, { status, headers: { location: `${target.origin}/v1/models` } }));
      try {
        await discoverModels({ baseUrl: redir.url, apiKey: "sk-SENTINEL-REDIRECT" });
        expect.unreachable(`expected redirect ${status} to fail`);
      } catch (e) {
        expect(isDiscoveryError(e)).toBe(true);
        expect((e as Error).message).toBe("model discovery: unsafe destination");
      }
    }
    expect(targetHits).toBe(0);

    // Same-origin 303 must also be refused with zero follow-up request.
    let sameOriginHits = 0;
    const sameOrigin = serve((req) => {
      sameOriginHits++;
      if (new URL(req.url).pathname.endsWith("/models")) {
        return new Response(null, { status: 303, headers: { location: "/v1/other-models" } });
      }
      return Response.json({ data: [{ id: "should-not-fetch" }] });
    });
    await expect(discoverModels({ baseUrl: sameOrigin.url })).rejects.toThrow("model discovery: unsafe destination");
    expect(sameOriginHits).toBe(1);
  });

  test("A03: refuses cross-origin and protocol-relative pagination URLs with zero follow-up traffic", async () => {
    let targetHits = 0;
    const target = serve(() => {
      targetHits++;
      return Response.json({ data: [{ id: "stolen" }] });
    });
    const absCursor = serve(() => Response.json({ data: [{ id: "a" }], has_more: true, next_cursor: `${target.origin}/v1/models` }));
    await expect(discoverModels({ baseUrl: absCursor.url, apiKey: "sk-SENTINEL" })).rejects.toThrow("model discovery: unsafe destination");

    const protoRel = serve(() => Response.json({ data: [{ id: "a" }], has_more: true, next_cursor: `//127.0.0.1:${target.server.port}/v1/models` }));
    await expect(discoverModels({ baseUrl: protoRel.url, apiKey: "sk-SENTINEL" })).rejects.toThrow("model discovery: unsafe destination");
    expect(targetHits).toBe(0);
  });

  test("A05: HTTP errors classify exactly and never leak sentinel secrets, headers, queries, or bodies", async () => {
    const SENTINEL = "sk-SUPER-SECRET-SENTINEL-99999";
    for (const [status, expected] of [
      [401, "model discovery: HTTP 401; check key and auth header"],
      [403, "model discovery: HTTP 403; check key and auth header"],
      [404, "model discovery: HTTP 404; check API base path"],
      [408, "model discovery: HTTP 408"],
      [429, "model discovery: HTTP 429"],
      [500, "model discovery: HTTP 500"],
      [503, "model discovery: HTTP 503"],
    ] as const) {
      const r = serve(() => new Response(`echoed ${SENTINEL}`, {
        status,
        headers: status === 429 ? { "retry-after": "150" } : {},
      }));
      try {
        await discoverModels({ baseUrl: `${r.url}?token=${SENTINEL}`, apiKey: SENTINEL });
        expect.unreachable(`expected HTTP ${status}`);
      } catch (e) {
        const info = classifyDiscoveryError(e);
        expect(info.message).toBe(expected);
        expect(info.message).not.toContain(SENTINEL);
        expect(info.authFailure).toBe(status === 401 || status === 403);
        expect(info.transient).toBe(status === 408 || status === 429 || status >= 500);
        if (status === 429) expect(info.retryAfterMs).toBe(150_000);
      }
    }
  });

  test("A06: skips control-bearing and __proto__ IDs, strips terminal controls from displayName", async () => {
    expect(stripTerminalControls("Demo\x1b]0;title\x07\x1b[31m\u202e\nName")).toBe("Demo Name");
    expect(isSafeModelId("ok-model_1:latest")).toBe(true);
    expect(isSafeModelId("bad\x1b[31m")).toBe(false);
    expect(isSafeModelId("bad\u202e")).toBe(false);
    expect(isSafeModelId("bad\n")).toBe(false);
    expect(isSafeModelId("__proto__")).toBe(false);

    const r = serve(() => Response.json({
      data: [
        { id: "__proto__", display_name: "evil" },
        { id: "evil\x1b[2K", display_name: "ansi" },
        { id: "bidi\u202e", display_name: "bidi" },
        { id: "safe-1", display_name: "Safe\x1b[31m\u202e Name" },
      ],
    }));
    const models = await discoverModels({ baseUrl: r.url });
    expect(models).toEqual([{ id: "safe-1", displayName: "Safe Name" }]);
  });

  test("B02: rejects 204, HTML 200, truncated JSON, error envelope, and wholly-invalid arrays; accepts real empty list", async () => {
    const cases = [
      () => new Response(null, { status: 204 }),
      () => new Response("<html>login</html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => new Response('{"data":[{"id":"cut', { status: 200 }),
      () => Response.json({ error: { message: "bad" } }),
      () => Response.json({ data: [{ foo: 1 }, null, { id: "" }] }),
    ];
    for (const handler of cases) {
      const r = serve(handler);
      await expect(discoverModels({ baseUrl: r.url })).rejects.toThrow("model discovery: invalid catalog");
    }

    // Real empty list is empty success
    const empty = serve(() => Response.json({ data: [] }));
    expect(await discoverModels({ baseUrl: empty.url })).toEqual([]);

    // Valid rows all filtered out by protocol is empty success
    const filtered = serve(() => Response.json({ data: [{ id: "c-1", supported_endpoints: ["/messages"] }] }));
    expect(await discoverModels({ baseUrl: filtered.url }, { protocol: "chat-completions" })).toEqual([]);
  });

  test("B06/R02: repeated cursor, page-two 401, page-two 429 Retry-After, and page-two timeout fail whole refresh without partial results", async () => {
    const loop = serve(() => Response.json({ data: [{ id: "a" }], has_more: true, next_cursor: "same" }));
    await expect(discoverModels({ baseUrl: loop.url })).rejects.toThrow("model discovery: invalid catalog");

    let n = 0;
    const p2Auth = serve(() => (++n === 1
      ? Response.json({ data: [{ id: "a" }], has_more: true, next_cursor: "p2" })
      : new Response("denied", { status: 401 })));
    await expect(discoverModels({ baseUrl: p2Auth.url })).rejects.toThrow("model discovery: HTTP 401; check key and auth header");

    let r2 = 0;
    const p2Rate = serve(() => (++r2 === 1
      ? Response.json({ data: [{ id: "a" }], has_more: true, next_cursor: "p2" })
      : new Response("slow down", { status: 429, headers: { "retry-after": "360" } })));
    try {
      await discoverModels({ baseUrl: p2Rate.url });
      expect.unreachable("expected page-two 429");
    } catch (e) {
      expect(isDiscoveryError(e)).toBe(true);
      if (isDiscoveryError(e)) {
        expect(e.status).toBe(429);
        expect(e.retryAfterMs).toBe(360_000);
        expect(e.discovery.status).toBe(429);
        expect(e.discovery.retryAfterMs).toBe(360_000);
      }
    }

    let m = 0;
    const p2Timeout = serve(async () => {
      if (++m === 1) return Response.json({ data: [{ id: "a" }], has_more: true, next_cursor: "p2" });
      await Bun.sleep(200);
      return Response.json({ data: [{ id: "b" }], has_more: false });
    });
    await expect(discoverModels({ baseUrl: p2Timeout.url, connectTimeoutMs: 40 })).rejects.toThrow("model discovery: timed out");
  });

  test("B07: handles 2,000+ models across multiple pages and enforces whole-refresh deadline", async () => {
    const total = 2_100;
    const pageSize = 700;
    const paged = serve((req) => {
      const page = Number(new URL(req.url).searchParams.get("next_page") ?? "0");
      const start = page * pageSize;
      const slice = Array.from({ length: Math.min(pageSize, total - start) }, (_, i) => ({ id: `m-${start + i}` }));
      const hasMore = start + pageSize < total;
      return Response.json({ data: slice, has_more: hasMore, ...(hasMore ? { next_page: page + 1 } : {}) });
    });
    const models = await discoverModels({ baseUrl: paged.url });
    expect(models).toHaveLength(total);
    expect(models.at(-1)!.id).toBe(`m-${total - 1}`);

    // Whole-refresh deadline aborts endless slow pages
    let pageNum = 0;
    const slowEndless = serve(async () => {
      await Bun.sleep(40);
      return Response.json({ data: [{ id: `s-${pageNum}` }], has_more: true, next_page: ++pageNum });
    });
    await expect(discoverModels({ baseUrl: slowEndless.url, connectTimeoutMs: 5_000 }, { totalTimeoutMs: 120 }))
      .rejects.toThrow("model discovery: timed out");
  });

  test("R03: legacy listModels still follows same-origin 303 redirect while discoverModels refuses it", async () => {
    let hits = 0;
    const srv = serve((req) => {
      hits++;
      if (new URL(req.url).pathname.endsWith("/models")) {
        return new Response(null, { status: 303, headers: { location: "/v1/real-models" } });
      }
      return Response.json({ data: [{ id: "legacy-ok" }] });
    });
    const legacy = await listModels({ baseUrl: srv.url });
    expect(legacy).toEqual([{ id: "legacy-ok" }]);
    expect(hits).toBe(2);

    hits = 0;
    await expect(discoverModels({ baseUrl: srv.url })).rejects.toThrow("model discovery: unsafe destination");
    expect(hits).toBe(1);
  });

  test("A05: redacts sentinel secrets echoed in display_name and skips model IDs echoing a credential", async () => {
    const SENTINEL = "sk-CATALOG-ECHO-SECRET-88888";
    const srv = serve(() => Response.json({
      data: [
        { id: `bad-${SENTINEL}`, display_name: "Should Skip" },
        { id: "safe-id", display_name: `Model ${SENTINEL} Name` },
      ],
    }));
    const models = await discoverModels({ baseUrl: srv.url, apiKey: SENTINEL });
    expect(models).toEqual([{ id: "safe-id", displayName: "Model [redacted] Name" }]);
    expect(JSON.stringify(models)).not.toContain(SENTINEL);
  });

  test("A05/B02: distinguishes invalid ID-filtered catalog from real empty and protocol-incompatible catalogs", async () => {
    const SENTINEL = "sk-ONLY-SECRET-FILTERED-77777";
    const onlySecret = serve(() => Response.json({
      data: [
        { id: `echo-${SENTINEL}` },
        { id: `encoded-${encodeURIComponent(SENTINEL)}` },
      ],
    }));
    await expect(discoverModels({ baseUrl: onlySecret.url, apiKey: SENTINEL }))
      .rejects.toThrow("model discovery: invalid catalog");

    const onlyUnsafe = serve(() => Response.json({
      data: [{ id: "__proto__" }, { id: "bad\x1b[31m" }, { id: "bidi\u202e" }],
    }));
    await expect(discoverModels({ baseUrl: onlyUnsafe.url }))
      .rejects.toThrow("model discovery: invalid catalog");

    // Real empty catalog is valid empty success
    const realEmpty = serve(() => Response.json({ data: [] }));
    expect(await discoverModels({ baseUrl: realEmpty.url })).toEqual([]);
    const geminiEmpty = serve(() => Response.json({ models: [] }));
    expect(await discoverModels({ baseUrl: geminiEmpty.url }, { protocol: "gemini" })).toEqual([]);

    // Valid safe IDs filtered out only by protocol compatibility is valid empty success
    const incompatibleChat = serve(() => Response.json({
      data: [{ id: "anthropic-only", supported_endpoints: ["/messages"] }],
    }));
    expect(await discoverModels({ baseUrl: incompatibleChat.url }, { protocol: "chat-completions" })).toEqual([]);

    const incompatibleGemini = serve(() => Response.json({
      models: [{ name: "models/embedding-001", supportedGenerationMethods: ["embedContent"] }],
    }));
    expect(await discoverModels({ baseUrl: incompatibleGemini.url }, { protocol: "gemini" })).toEqual([]);
  });
});
