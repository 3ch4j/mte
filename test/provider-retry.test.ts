// Coordinator black-box tests for provider retry & backoff (docs/plan-provider-retry.md).
// L1–L4 offline tests using fake HTTP/SSE servers and temp HOME; never calls a real router.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/index.ts";
import { createProvider, type Message, type ProviderConfig } from "../src/provider.ts";
import {
  computeRetryDelay,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  isRetryableNetworkError,
  isRetryableStatus,
  parseRetryAfter,
  RETRYABLE_STATUSES,
  type RetryInfo,
  sleepAbortable,
} from "../src/retry.ts";

const USER: Message[] = [{ role: "user", content: "hi" }];
const servers: { stop(force?: boolean): void }[] = [];
const procs: { kill(): void }[] = [];
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-retry-")));
});

afterEach(() => {
  for (const p of procs.splice(0))
    try {
      p.kill();
    } catch {}
  for (const s of servers.splice(0))
    try {
      s.stop(true);
    } catch {}
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {}
});

function serve(handler: (req: Request, n: number) => Response | Promise<Response>) {
  let hits = 0;
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      if (req.method === "GET" && new URL(req.url).pathname.endsWith("/models")) {
        return Response.json({ data: [] });
      }
      hits++;
      return handler(req, hits);
    },
  });
  servers.push(server);
  return {
    base: `http://127.0.0.1:${server.port}/v1`,
    get hits() {
      return hits;
    },
    stop() {
      server.stop(true);
    },
  };
}

const sseChat = (text: string) =>
  new Response(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
      "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );

const sseAnthropic = (text: string) =>
  new Response(
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1 } } })}\n\n` +
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n` +
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

const sseResponses = (text: string) =>
  new Response(
    `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n` +
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

const sseGemini = (text: string) =>
  new Response(
    `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

async function runStream(cfg: ProviderConfig, signal = new AbortController().signal) {
  const p = createProvider(cfg);
  const deltas: string[] = [];
  let done: any;
  for await (const ev of p(USER, [], signal)) {
    if (ev.type === "text") deltas.push(ev.delta);
    else done = ev;
  }
  return { deltas, done };
}

describe("L1 contract basics", () => {
  test("constants and isRetryableStatus classify transient vs non-transient statuses", () => {
    expect(DEFAULT_MAX_RETRIES).toBe(3);
    expect(DEFAULT_RETRY_BASE_MS).toBe(500);
    expect(DEFAULT_RETRY_MAX_DELAY_MS).toBe(30_000);
    for (const s of [408, 429, 502, 503, 504, 529]) {
      expect(RETRYABLE_STATUSES.has(s)).toBe(true);
      expect(isRetryableStatus(s)).toBe(true);
    }
    for (const s of [200, 204, 301, 400, 401, 403, 404, 413, 422, 500, 501, Number.NaN]) {
      expect(isRetryableStatus(s)).toBe(false);
    }
  });

  test("parseRetryAfter parses integer delta-seconds and HTTP-date", () => {
    const fixedNow = () => Date.UTC(2026, 9, 21, 7, 28, 0);
    expect(parseRetryAfter("2", fixedNow)).toBe(2000);
    expect(parseRetryAfter("0", fixedNow)).toBe(0);
    expect(parseRetryAfter("Wed, 21 Oct 2026 07:28:05 GMT", fixedNow)).toBe(5000);
    expect(parseRetryAfter(null, fixedNow)).toBeUndefined();
    expect(parseRetryAfter(undefined, fixedNow)).toBeUndefined();
    expect(parseRetryAfter("", fixedNow)).toBeUndefined();
  });

  test("computeRetryDelay applies exponential backoff with bounded jitter and honors retryAfterMs", () => {
    // random = 0 => 0.75 * exp; random = 1 => 1.0 * exp
    expect(computeRetryDelay(1, { baseDelayMs: 500, maxDelayMs: 30_000, random: () => 0 })).toBe(375);
    expect(computeRetryDelay(1, { baseDelayMs: 500, maxDelayMs: 30_000, random: () => 1 })).toBe(500);
    expect(computeRetryDelay(2, { baseDelayMs: 500, maxDelayMs: 30_000, random: () => 1 })).toBe(1000);
    expect(computeRetryDelay(3, { baseDelayMs: 500, maxDelayMs: 30_000, random: () => 1 })).toBe(2000);
    expect(computeRetryDelay(10, { baseDelayMs: 500, maxDelayMs: 5000, random: () => 1 })).toBe(5000);
    // retryAfterMs overrides exponential backoff but still respects maxDelayMs
    expect(computeRetryDelay(1, { retryAfterMs: 1200, baseDelayMs: 500, maxDelayMs: 30_000, random: () => 0 })).toBe(
      1200,
    );
    expect(computeRetryDelay(1, { retryAfterMs: 90_000, baseDelayMs: 500, maxDelayMs: 30_000, random: () => 0 })).toBe(
      30_000,
    );
  });

  test("createProvider retries transient 429/502/503/504/529/408 and succeeds", async () => {
    for (const status of [408, 429, 502, 503, 504, 529]) {
      const s = serve((_req, n) => (n === 1 ? new Response("busy", { status }) : sseChat(`ok-${status}`)));
      const retries: RetryInfo[] = [];
      const sleeps: number[] = [];
      const { done } = await runStream({
        baseUrl: s.base,
        apiKey: "sk-test",
        model: "m",
        retryBaseDelayMs: 100,
        retryRandom: () => 1,
        retrySleep: async (ms) => {
          sleeps.push(ms);
        },
        onRetry: (info) => retries.push(info),
      });
      expect(done.message.content).toBe(`ok-${status}`);
      expect(s.hits).toBe(2);
      expect(retries).toHaveLength(1);
      expect(retries[0]).toEqual({
        attempt: 1,
        maxRetries: 3,
        delayMs: 100,
        status,
        reason: `HTTP ${status}`,
      });
      expect(sleeps).toEqual([100]);
      s.stop();
    }
  });

  test("maxRetries: 0 disables retries completely", async () => {
    const s = serve((_req, n) => (n === 1 ? new Response("rate limit", { status: 429 }) : sseChat("never")));
    const retries: RetryInfo[] = [];
    const err = await runStream({
      baseUrl: s.base,
      apiKey: "sk-test",
      model: "m",
      maxRetries: 0,
      onRetry: (info) => retries.push(info),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.status).toBe(429);
    expect(s.hits).toBe(1);
    expect(retries).toHaveLength(0);
  });

  test("loadConfig parses MAX_RETRIES, RETRY_BASE_MS, and RETRY_MAX_MS", () => {
    const baseEnv = { OPENAI_BASE_URL: "http://localhost:1/v1", OPENAI_API_KEY: "k", MODEL: "m" };
    const unset = loadConfig(baseEnv);
    expect(unset.maxRetries).toBeUndefined();
    expect(unset.retryBaseDelayMs).toBeUndefined();
    expect(unset.retryMaxDelayMs).toBeUndefined();

    const set = loadConfig({ ...baseEnv, MAX_RETRIES: "5", RETRY_BASE_MS: "250", RETRY_MAX_MS: "10000" });
    expect(set.maxRetries).toBe(5);
    expect(set.retryBaseDelayMs).toBe(250);
    expect(set.retryMaxDelayMs).toBe(10000);

    const zero = loadConfig({ ...baseEnv, MAX_RETRIES: "0", RETRY_BASE_MS: "0", RETRY_MAX_MS: "0" });
    expect(zero.maxRetries).toBe(0);
    expect(zero.retryBaseDelayMs).toBe(0);
    expect(zero.retryMaxDelayMs).toBe(0);
  });
});

describe("L2 format and framing", () => {
  test("parseRetryAfter handles decimals, whitespace, past dates, and rejects malformed values", () => {
    const now = () => Date.UTC(2026, 9, 21, 7, 28, 0);
    expect(parseRetryAfter("  1.5  ", now)).toBe(1500);
    expect(parseRetryAfter("0.001", now)).toBe(1);
    expect(parseRetryAfter("Wed, 21 Oct 2026 07:27:00 GMT", now)).toBe(0); // past date -> 0
    for (const bad of ["   ", "-5", "5s", "1e5", "NaN", "Infinity", "not-a-date", "2 3"]) {
      expect(parseRetryAfter(bad, now)).toBeUndefined();
    }
  });

  test("computeRetryDelay clamps extreme Retry-After, cap < base, and base = 0", () => {
    expect(computeRetryDelay(1, { retryAfterMs: 86_400_000, maxDelayMs: 30_000 })).toBe(30_000);
    expect(computeRetryDelay(1, { baseDelayMs: 5000, maxDelayMs: 1000, random: () => 1 })).toBe(1000);
    expect(computeRetryDelay(1, { baseDelayMs: 0, maxDelayMs: 30_000, random: () => 1 })).toBe(0);
    expect(computeRetryDelay(1, { retryAfterMs: 2000, maxDelayMs: 0 })).toBe(0);
    expect(computeRetryDelay(0, { baseDelayMs: 500, maxDelayMs: 30_000, random: () => 1 })).toBe(500);
  });

  test("Retry-After response header drives the delay across retries (delta and HTTP-date)", async () => {
    const fixedNow = () => Date.UTC(2026, 9, 21, 7, 28, 0);
    const s = serve((_req, n) => {
      if (n === 1) return new Response("slow down", { status: 429, headers: { "Retry-After": "2" } });
      if (n === 2)
        return new Response("still busy", { status: 503, headers: { "Retry-After": "Wed, 21 Oct 2026 07:28:04 GMT" } });
      return sseChat("done");
    });
    const sleeps: number[] = [];
    const { done } = await runStream({
      baseUrl: s.base,
      apiKey: "sk-test",
      model: "m",
      retryBaseDelayMs: 100,
      retryMaxDelayMs: 30_000,
      retryNow: fixedNow,
      retrySleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    expect(done.message.content).toBe("done");
    expect(s.hits).toBe(3);
    expect(sleeps).toEqual([2000, 4000]);
  });

  test("retry works uniformly across all 4 protocols (chat-completions, anthropic, responses, gemini)", async () => {
    const cases = [
      { protocol: "chat-completions" as const, ok: () => sseChat("ok-chat") },
      { protocol: "anthropic" as const, ok: () => sseAnthropic("ok-anthropic") },
      { protocol: "responses" as const, ok: () => sseResponses("ok-responses") },
      { protocol: "gemini" as const, ok: () => sseGemini("ok-gemini") },
    ];
    for (const c of cases) {
      const s = serve((_req, n) => (n === 1 ? new Response("overloaded", { status: 529 }) : c.ok()));
      const retries: RetryInfo[] = [];
      const { done } = await runStream({
        baseUrl: s.base,
        apiKey: "sk-test",
        model: "m",
        protocol: c.protocol,
        retryBaseDelayMs: 10,
        retrySleep: async () => {},
        onRetry: (info) => retries.push(info),
      });
      expect(done.message.content).toBe(`ok-${c.protocol === "chat-completions" ? "chat" : c.protocol}`);
      expect(s.hits).toBe(2);
      expect(retries).toHaveLength(1);
      expect(retries[0]?.status).toBe(529);
      s.stop();
    }
  });
});

describe("L3 errors and recovery", () => {
  test("non-retryable statuses fail on attempt 1 with zero retries", async () => {
    for (const status of [400, 401, 403, 404, 413, 422, 500]) {
      const s = serve(() => new Response(`err-${status}`, { status }));
      const retries: RetryInfo[] = [];
      const err = await runStream({
        baseUrl: s.base,
        apiKey: "sk-test",
        model: "m",
        retrySleep: async () => {},
        onRetry: (info) => retries.push(info),
      }).catch((e) => e);
      expect(err.status).toBe(status);
      expect(err.body).toContain(`err-${status}`);
      expect(s.hits).toBe(1);
      expect(retries).toHaveLength(0);
      s.stop();
    }
  });

  test("exhausted retries throw the last httpError with status and body preserved", async () => {
    const s = serve((_req, n) => new Response(`fail-attempt-${n}`, { status: 503 }));
    const retries: RetryInfo[] = [];
    const err = await runStream({
      baseUrl: s.base,
      apiKey: "sk-test",
      model: "m",
      maxRetries: 2,
      retryBaseDelayMs: 50,
      retryRandom: () => 1,
      retrySleep: async () => {},
      onRetry: (info) => retries.push(info),
    }).catch((e) => e);
    expect(s.hits).toBe(3); // 1 initial + 2 retries
    expect(retries.map((r) => [r.attempt, r.maxRetries, r.delayMs])).toEqual([
      [1, 2, 50],
      [2, 2, 100],
    ]);
    expect(err.status).toBe(503);
    expect(err.body).toBe("fail-attempt-3");
    expect(err.message).toContain("HTTP 503: fail-attempt-3");
  });

  test("connectTimeoutMs timeout is NOT retried", async () => {
    const s = serve(async () => {
      await Bun.sleep(1000);
      return sseChat("too-late");
    });
    const retries: RetryInfo[] = [];
    const err = await runStream({
      baseUrl: s.base,
      apiKey: "sk-test",
      model: "m",
      connectTimeoutMs: 120,
      idleTimeoutMs: 5000,
      retrySleep: async () => {},
      onRetry: (info) => retries.push(info),
    }).catch((e) => e);
    expect(err.message).toMatch(/Stream idle: no data for 120ms/);
    expect(s.hits).toBe(1);
    expect(retries).toHaveLength(0);
  });

  test("mid-stream cutoff or stall after 200 is NEVER retried (no duplicate partial output)", async () => {
    const s = serve(
      () =>
        new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "partial" } }] })}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const retries: RetryInfo[] = [];
    const deltas: string[] = [];
    const p = createProvider({
      baseUrl: s.base,
      apiKey: "sk-test",
      model: "m",
      retrySleep: async () => {},
      onRetry: (info) => retries.push(info),
    });
    const err = await (async () => {
      for await (const ev of p(USER, [], new AbortController().signal)) {
        if (ev.type === "text") deltas.push(ev.delta);
      }
    })().catch((e) => e);
    expect(deltas).toEqual(["partial"]);
    expect(err.message).toMatch(/cut off/i);
    expect(s.hits).toBe(1);
    expect(retries).toHaveLength(0);
  });

  test("transient network error retries up to maxRetries and reports redacted error", async () => {
    // Bind and immediately close a port so fetch hits ECONNREFUSED deterministically.
    const tmp = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const closedUrl = `http://127.0.0.1:${tmp.port}/v1`;
    tmp.stop(true);
    const retries: RetryInfo[] = [];
    const err = await runStream({
      baseUrl: closedUrl,
      apiKey: "sk-secret",
      model: "m",
      maxRetries: 2,
      retryBaseDelayMs: 10,
      retrySleep: async () => {},
      onRetry: (info) => retries.push(info),
    }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(retries).toHaveLength(2);
    expect(retries[0]?.attempt).toBe(1);
    expect(retries[1]?.attempt).toBe(2);
    expect(retries[0]?.status).toBeUndefined();
    expect(err.message).not.toContain("sk-secret");
  });

  test("isRetryableNetworkError rejects AbortError, HTTP status errors, and idle timeouts", () => {
    const abort = new Error("Aborted");
    abort.name = "AbortError";
    expect(isRetryableNetworkError(abort)).toBe(false);
    expect(isRetryableNetworkError(Object.assign(new Error("HTTP 400"), { status: 400 }))).toBe(false);
    expect(isRetryableNetworkError(new Error("Stream idle: no data for 100ms"))).toBe(false);
    expect(isRetryableNetworkError(new TypeError("Unable to connect"))).toBe(true);
  });

  test("loadConfig rejects invalid MAX_RETRIES, RETRY_BASE_MS, and RETRY_MAX_MS", () => {
    const baseEnv = { OPENAI_BASE_URL: "http://localhost:1/v1", OPENAI_API_KEY: "k", MODEL: "m" };
    expect(() => loadConfig({ ...baseEnv, MAX_RETRIES: "-1" })).toThrow(/MAX_RETRIES must be an integer >= 0/);
    expect(() => loadConfig({ ...baseEnv, RETRY_BASE_MS: "abc" })).toThrow(/RETRY_BASE_MS must be an integer >= 0/);
    expect(() => loadConfig({ ...baseEnv, RETRY_MAX_MS: "1.5" })).toThrow(/RETRY_MAX_MS must be an integer >= 0/);
  });
});

describe("L4 real-world edges", () => {
  test("abort during backoff sleep cancels immediately without issuing the next request", async () => {
    const s = serve(() => new Response("rate limit", { status: 429, headers: { "Retry-After": "10" } }));
    const ac = new AbortController();
    const t0 = Date.now();
    const err = await runStream(
      {
        baseUrl: s.base,
        apiKey: "sk-test",
        model: "m",
        maxRetries: 3,
        retryMaxDelayMs: 30_000,
        onRetry: () => {
          setTimeout(() => ac.abort(), 50);
        },
      },
      ac.signal,
    ).catch((e) => e);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(s.hits).toBe(1);
    expect(String(err?.name ?? err?.message)).toMatch(/abort/i);
  });

  test("pre-aborted signal makes zero requests and sleepAbortable rejects immediately even when ms=0", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(sleepAbortable(0, ac.signal)).rejects.toThrow();
    const s = serve(() => sseChat("never"));
    await expect(runStream({ baseUrl: s.base, apiKey: "sk-test", model: "m" }, ac.signal)).rejects.toThrow();
    expect(s.hits).toBe(0);
  });

  test("apiKey echoed in 429/503 body is redacted in final error and never appears in onRetry.reason", async () => {
    const secret = "sk-TOPSECRET-98765";
    const s = serve(() => new Response(`rate limit for key ${secret}`, { status: 429 }));
    const retries: RetryInfo[] = [];
    const err = await runStream({
      baseUrl: s.base,
      apiKey: secret,
      model: "m",
      maxRetries: 1,
      retryBaseDelayMs: 10,
      retrySleep: async () => {},
      onRetry: (info) => retries.push(info),
    }).catch((e) => e);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.reason).not.toContain(secret);
    expect(err.message).not.toContain(secret);
    expect(err.body).not.toContain(secret);
    expect(err.body).toContain("[redacted]");
  });

  test("a throwing onRetry callback never breaks the retry loop", async () => {
    const s = serve((_req, n) => (n === 1 ? new Response("busy", { status: 503 }) : sseChat("survived")));
    const { done } = await runStream({
      baseUrl: s.base,
      apiKey: "sk-test",
      model: "m",
      retryBaseDelayMs: 10,
      retrySleep: async () => {},
      onRetry: () => {
        throw new Error("UI crashed");
      },
    });
    expect(done.message.content).toBe("survived");
    expect(s.hits).toBe(2);
  });

  test("a stalled 503 error body still retries cleanly with a fresh idle controller", async () => {
    const s = serve((_req, n) => {
      if (n === 1) {
        return new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode("partial error"));
            },
          }),
          { status: 503 },
        );
      }
      return sseChat("recovered-after-stall");
    });
    const retries: RetryInfo[] = [];
    const { done } = await runStream({
      baseUrl: s.base,
      apiKey: "sk-test",
      model: "m",
      idleTimeoutMs: 120,
      retryBaseDelayMs: 10,
      retrySleep: async () => {},
      onRetry: (info) => retries.push(info),
    });
    expect(done.message.content).toBe("recovered-after-stall");
    expect(s.hits).toBe(2);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.status).toBe(503);
  });

  test("REPL E2E: transient 429 prints retry status line and recovers with the final answer", async () => {
    const cwd = join(root, "project");
    const home = join(root, "home");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home, { recursive: true });
    Bun.spawnSync(["git", "init", "-q"], { cwd });

    const s = serve((_req, n) => (n === 1 ? new Response("rate limited", { status: 429 }) : sseChat("all-clear")));
    const envFile = join(root, ".env");
    writeFileSync(
      envFile,
      [
        `OPENAI_BASE_URL=${s.base}`,
        "OPENAI_API_KEY=sk-test",
        "MODEL=test-model",
        "MAX_RETRIES=2",
        "RETRY_BASE_MS=50",
        "RETRY_MAX_MS=200",
      ].join("\n") + "\n",
    );

    const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "index.ts"), "--config", envFile], {
      cwd,
      env: { ...process.env, HOME: home, NO_COLOR: "1" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    procs.push(proc);

    let out = "";
    const read = async (stream: ReadableStream<Uint8Array>) => {
      const dec = new TextDecoder();
      for await (const chunk of stream) out += dec.decode(chunk, { stream: true });
    };
    const drain = Promise.all([read(proc.stdout), read(proc.stderr)]);

    const waitFor = async (re: RegExp, ms = 15_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (re.test(out)) return;
        await Bun.sleep(25);
      }
      throw new Error(`timed out waiting for ${re}; output:\n${out}`);
    };

    await waitFor(/› /);
    proc.stdin.write("hello\n");
    await waitFor(/all-clear/);
    expect(out).toMatch(/retrying \(1\/2\) in \d+ms — HTTP 429/);
    expect(s.hits).toBe(2);
    proc.stdin.write("/exit\n");
    proc.stdin.end();
    await drain;
    expect(await proc.exited).toBe(0);
  }, 25_000);
});
