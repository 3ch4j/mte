// Per-session live model catalog tests covering D01-D07 and acceptance scenarios with injected clock and deferred fetch.
// See docs/plan-flex-providers.md.
import { describe, expect, test } from "bun:test";
import { createModelCatalog, type CatalogConnection, type CatalogSnapshot } from "../src/model-catalog.ts";
import type { ModelInfo } from "../src/model-info.ts";
import { discoverModels, makeDiscoveryError } from "../src/provider.ts";

function fakeClock(start = 1_000_000) {
  let time = start;
  let nextId = 1;
  const timers = new Map<number, { fn: () => void; at: number }>();
  return {
    now: () => time,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.set(id, { fn, at: time + ms });
      return id;
    },
    clearTimer: (handle: unknown) => {
      timers.delete(handle as number);
    },
    pendingCount: () => timers.size,
    delays: () => [...timers.values()].map((t) => t.at - time),
    advance: async (ms: number) => {
      time += ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= time).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, entry] = due[0]!;
        timers.delete(id);
        entry.fn();
        await Promise.resolve();
        await Promise.resolve();
      }
    },
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function waitForSnapshot(
  catalog: ReturnType<typeof createModelCatalog>,
  predicate: (snap: CatalogSnapshot) => boolean,
  timeoutMs = 5_000,
): Promise<CatalogSnapshot> {
  const current = catalog.getSnapshot();
  if (predicate(current)) return Promise.resolve(current);
  return new Promise<CatalogSnapshot>((resolve, reject) => {
    const timer = setTimeout(() => {
      unsub();
      reject(new Error(`timed out after ${timeoutMs}ms waiting for catalog snapshot`));
    }, timeoutMs);
    const unsub = catalog.subscribe((snap) => {
      if (!predicate(snap)) return;
      clearTimeout(timer);
      unsub();
      resolve(snap);
    });
  });
}

const conn = (overrides: Partial<CatalogConnection> = {}): CatalogConnection => ({
  baseUrl: "https://api.example.com/v1",
  apiKey: "key-A",
  protocol: "chat-completions",
  autoDiscover: true,
  ...overrides,
});

describe("L1 contract basics (live model catalog)", () => {
  test("acceptance: model added to key A appears on next 60s tick without restart", async () => {
    const clock = fakeClock();
    let tick = 0;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: async () => {
        tick++;
        return tick === 1
          ? [{ id: "demo-a", reasoningEfforts: ["low", "high"] }]
          : [{ id: "demo-a", reasoningEfforts: ["low", "high"] }, { id: "demo-b", thinking: true }];
      },
    });
    catalog.setConnection(conn());
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["demo-a"]);
    expect(clock.pendingCount()).toBe(1);
    expect(clock.delays()).toEqual([60_000]);

    await clock.advance(60_000);
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["demo-a", "demo-b"]);
    expect(tick).toBe(2);
    catalog.dispose();
    expect(clock.pendingCount()).toBe(0);
  });

  test("complete response replaces entire snapshot including empty list", async () => {
    const clock = fakeClock();
    let call = 0;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: async () => (++call === 1 ? [{ id: "old", displayName: "Old" }] : []),
    });
    catalog.setConnection(conn());
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["old"]);
    await clock.advance(60_000);
    expect(catalog.getSnapshot().hasComplete).toBe(true);
    expect(catalog.getSnapshot().models).toEqual([]);
    expect(catalog.getModel("old")).toBeUndefined();
    catalog.dispose();
  });
});

describe("L2 generation isolation and coalescing (D01-D03)", () => {
  test("D01: rotating key A -> key B on same URL discards late A response and A -> B -> A uses 3 generations", async () => {
    const clock = fakeClock();
    const pending: { key?: string; def: ReturnType<typeof deferred<ModelInfo[]>>; signal: AbortSignal }[] = [];
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: (c, signal) => {
        const def = deferred<ModelInfo[]>();
        pending.push({ key: c.apiKey, def, signal });
        return def.promise;
      },
    });

    catalog.setConnection(conn({ apiKey: "key-A" }));
    const gen1 = catalog.getGeneration();
    catalog.setConnection(conn({ apiKey: "key-B" }));
    const gen2 = catalog.getGeneration();
    expect(pending[0]!.signal.aborted).toBe(true);
    expect(gen2).toBeGreaterThan(gen1);

    // Late response for A arrives after switching to B: MUST be ignored.
    pending[0]!.def.resolve([{ id: "shared", reasoningEfforts: ["low", "medium", "high"] }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getSnapshot().models).toEqual([]);

    // B succeeds with different effort list for the same model ID
    pending[1]!.def.resolve([{ id: "shared", reasoningEfforts: ["low", "max"] }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getModel("shared")?.reasoningEfforts).toEqual(["low", "max"]);

    // Switching back to A creates a THIRD distinct generation and clears B synchronously
    catalog.setConnection(conn({ apiKey: "key-A" }));
    const gen3 = catalog.getGeneration();
    expect(gen3).toBeGreaterThan(gen2);
    expect(catalog.getSnapshot().models).toEqual([]);
    expect(catalog.getModel("shared")).toBeUndefined();

    // Exact lookup only: case/suffix never match
    pending[2]!.def.resolve([{ id: "org/Demo-A", reasoningEfforts: ["high"] }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getModel("org/Demo-A")?.reasoningEfforts).toEqual(["high"]);
    expect(catalog.getModel("demo-a")).toBeUndefined();
    expect(catalog.getModel("org/demo-a")).toBeUndefined();
    catalog.dispose();
  });

  test("D03: coalesces concurrent refresh calls; cancelling one waiter does not abort the shared fetch", async () => {
    const clock = fakeClock();
    const def = deferred<ModelInfo[]>();
    let fetchCount = 0;
    let sharedSignal!: AbortSignal;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: (_c, signal) => {
        fetchCount++;
        sharedSignal = signal;
        return def.promise;
      },
    });
    catalog.setConnection(conn(), { fetch: false });
    const waiter1Ctl = new AbortController();
    const p1 = catalog.refresh({ manual: true, signal: waiter1Ctl.signal });
    const p2 = catalog.refresh({ manual: true });
    expect(fetchCount).toBe(1);

    waiter1Ctl.abort();
    const r1 = await p1;
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.code).toBe("aborted");
    expect(sharedSignal.aborted).toBe(false);

    def.resolve([{ id: "m-1" }]);
    const r2 = await p2;
    expect(r2.ok).toBe(true);
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["m-1"]);
    expect(clock.pendingCount()).toBe(1);
    catalog.dispose();
  });
});

describe("L3 backoff, Retry-After, and 401/403 revocation (D04-D06)", () => {
  test("D04: transient failure keeps stale snapshot and retries at 120s -> 240s -> 300s cap, resetting on success", async () => {
    const clock = fakeClock();
    let mode: "ok" | "500" = "ok";
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: async () => {
        if (mode === "ok") return [{ id: "m-1" }];
        throw makeDiscoveryError("http", { status: 500 });
      },
    });
    catalog.setConnection(conn());
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["m-1"]);
    expect(clock.delays()).toEqual([60_000]);

    mode = "500";
    await clock.advance(60_000);
    expect(catalog.getSnapshot().stale).toBe(true);
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["m-1"]);
    expect(clock.delays()).toEqual([120_000]);

    await clock.advance(120_000);
    expect(clock.delays()).toEqual([240_000]);

    await clock.advance(240_000);
    expect(clock.delays()).toEqual([300_000]);

    await clock.advance(300_000);
    expect(clock.delays()).toEqual([300_000]);

    // Recovery resets backoff to 60s
    mode = "ok";
    await clock.advance(300_000);
    expect(catalog.getSnapshot().stale).toBe(false);
    expect(clock.delays()).toEqual([60_000]);
    catalog.dispose();
  });

  test("D04: 429 Retry-After longer than backoff is honored for both auto retry and manual refresh", async () => {
    const clock = fakeClock();
    let calls = 0;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: async () => {
        calls++;
        if (calls === 1) return [{ id: "m-1" }];
        if (calls === 2) throw makeDiscoveryError("http", { status: 429, retryAfterMs: 420_000 });
        return [{ id: "m-2" }];
      },
    });
    catalog.setConnection(conn());
    await Promise.resolve();
    await Promise.resolve();
    await clock.advance(60_000);
    expect(calls).toBe(2);
    expect(catalog.getSnapshot().stale).toBe(true);
    expect(clock.delays()).toEqual([420_000]);

    // Manual refresh before deadline returns retry_later with zero extra fetches
    const early = await catalog.refresh({ manual: true });
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.error.message).toBe("model discovery: retry later");
    expect(calls).toBe(2);
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["m-1"]);

    await clock.advance(420_000);
    expect(calls).toBe(3);
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["m-2"]);
    catalog.dispose();
  });

  test("D05: 401/403 clears snapshot and pauses automatic retries until user refresh or connection change", async () => {
    const clock = fakeClock();
    let failAuth = false;
    let calls = 0;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: async () => {
        calls++;
        if (failAuth) throw makeDiscoveryError("http", { status: 401 });
        return [{ id: "m-1" }];
      },
    });
    catalog.setConnection(conn());
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["m-1"]);

    failAuth = true;
    await clock.advance(60_000);
    expect(catalog.getSnapshot().models).toEqual([]);
    expect(catalog.getSnapshot().hasComplete).toBe(false);
    expect(catalog.getSnapshot().stale).toBe(false);
    expect(catalog.getSnapshot().pausedAuth).toBe(true);
    expect(clock.pendingCount()).toBe(0);

    // Advancing far forward triggers zero retries
    await clock.advance(600_000);
    expect(calls).toBe(2);

    // Explicit manual refresh resumes
    failAuth = false;
    const res = await catalog.refresh({ manual: true });
    expect(res.ok).toBe(true);
    expect(catalog.getSnapshot().pausedAuth).toBe(false);
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["m-1"]);
    expect(clock.pendingCount()).toBe(1);
    catalog.dispose();
  });

  test("D06: dispose aborts in-flight fetch, clears timers, and ignores late results", async () => {
    const clock = fakeClock();
    const def = deferred<ModelInfo[]>();
    let sig!: AbortSignal;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: (_c, signal) => {
        sig = signal;
        return def.promise;
      },
    });
    catalog.setConnection(conn());
    catalog.dispose();
    expect(sig.aborted).toBe(true);
    expect(clock.pendingCount()).toBe(0);
    def.resolve([{ id: "late" }]);
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getSnapshot().models).toEqual([]);
    expect(clock.pendingCount()).toBe(0);
  });

  test("R02: Retry-After beyond setTimeout MAX_TIMER_MS steps in bounded intervals without early requests", async () => {
    const MAX_TIMER_MS = 2 ** 31 - 1;
    const clock = fakeClock();
    const hugeDelay = MAX_TIMER_MS + 500_000;
    let calls = 0;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: async () => {
        calls++;
        if (calls === 1) return [{ id: "m-1" }];
        if (calls === 2) throw makeDiscoveryError("http", { status: 429, retryAfterMs: hugeDelay });
        return [{ id: "m-2" }];
      },
    });
    catalog.setConnection(conn());
    await Promise.resolve();
    await Promise.resolve();
    await clock.advance(60_000);
    expect(calls).toBe(2);
    expect(clock.delays()).toEqual([MAX_TIMER_MS]);

    // First bounded tick fires, deadline still ahead -> NO early fetch, re-arms for remaining 500_000ms.
    await clock.advance(MAX_TIMER_MS);
    expect(calls).toBe(2);
    expect(clock.delays()).toEqual([500_000]);

    // Manual call before deadline still returns retry later.
    const early = await catalog.refresh({ manual: true });
    expect(early.ok).toBe(false);
    if (!early.ok) expect(early.error.message).toBe("model discovery: retry later");
    expect(calls).toBe(2);

    await clock.advance(500_000);
    expect(calls).toBe(3);
    expect(catalog.getSnapshot().models.map((m) => m.id)).toEqual(["m-2"]);
    catalog.dispose();
  });

  test("R02: invalid or past Retry-After falls back to local backoff without retryAfterAt", async () => {
    const clock = fakeClock();
    let calls = 0;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: async () => {
        calls++;
        if (calls === 1) throw makeDiscoveryError("http", { status: 429, retryAfterMs: 0 });
        return [{ id: "m-1" }];
      },
    });
    catalog.setConnection(conn());
    await Promise.resolve();
    await Promise.resolve();
    expect(calls).toBe(1);
    expect(catalog.getSnapshot().retryAfterAt).toBeUndefined();
    expect(clock.delays()).toEqual([120_000]);
    catalog.dispose();
  });

  test("F04: distinguishes stale empty snapshot from fresh connection failure before first snapshot", async () => {
    const clock = fakeClock();
    let step = 0;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: async () => {
        step++;
        if (step === 1) throw makeDiscoveryError("http", { status: 500 });
        if (step === 2) return [];
        throw makeDiscoveryError("http", { status: 503 });
      },
    });
    // Fresh failure before any complete snapshot: hasComplete=false, stale=false
    catalog.setConnection(conn());
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getSnapshot().hasComplete).toBe(false);
    expect(catalog.getSnapshot().stale).toBe(false);
    expect(catalog.getSnapshot().models).toEqual([]);

    // Complete empty snapshot
    await clock.advance(120_000);
    expect(catalog.getSnapshot().hasComplete).toBe(true);
    expect(catalog.getSnapshot().stale).toBe(false);
    expect(catalog.getSnapshot().models).toEqual([]);

    // Subsequent transient failure: hasComplete=true, stale=true (stale empty!)
    await clock.advance(60_000);
    expect(catalog.getSnapshot().hasComplete).toBe(true);
    expect(catalog.getSnapshot().stale).toBe(true);
    expect(catalog.getSnapshot().models).toEqual([]);
    catalog.dispose();
  });

  test("D02/D03: row replacement drops obsolete metadata fields and keeps exactly one poll timer", async () => {
    const clock = fakeClock();
    let tick = 0;
    const catalog = createModelCatalog({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      fetchCatalog: async () => {
        tick++;
        if (tick === 1) {
          return [{
            id: "demo-a",
            displayName: "Demo",
            maxOutputTokens: 8192,
            thinking: true,
            reasoningEfforts: ["low", "high"],
            maxReasoningEffort: "high",
          }];
        }
        return [{ id: "demo-a" }];
      },
    });
    catalog.setConnection(conn());
    await Promise.resolve();
    await Promise.resolve();
    expect(catalog.getModel("demo-a")?.displayName).toBe("Demo");
    expect(catalog.getModel("demo-a")?.reasoningEfforts).toEqual(["low", "high"]);
    expect(clock.pendingCount()).toBe(1);

    await clock.advance(60_000);
    expect(catalog.getModel("demo-a")).toEqual({ id: "demo-a" });
    expect(catalog.getModel("demo-a")?.displayName).toBeUndefined();
    expect(catalog.getModel("demo-a")?.reasoningEfforts).toBeUndefined();
    expect(catalog.getModel("demo-a")?.maxOutputTokens).toBeUndefined();
    expect(clock.pendingCount()).toBe(1);
    catalog.dispose();
  });

  test("R02 end-to-end: discoverModels page-two 429 HTTP-date Retry-After keeps prior snapshot and blocks early refresh", async () => {
    const baseMs = Date.UTC(2026, 11, 29, 0, 0, 0);
    const retryDate = new Date(baseMs + 300_000).toUTCString();
    const clock = fakeClock(baseMs);
    let call = 0;
    const srv = Bun.serve({
      port: 0,
      fetch(req) {
        const cursor = new URL(req.url).searchParams.get("next_cursor");
        if (!cursor) call++;
        if (call === 1) return Response.json({ data: [{ id: "orig-a" }] });
        if (!cursor) return Response.json({ data: [{ id: "partial-should-not-leak" }], has_more: true, next_cursor: "p2" });
        return new Response("rate limited", { status: 429, headers: { "retry-after": retryDate } });
      },
    });
    try {
      const catalog = createModelCatalog({
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        fetchCatalog: (c, signal) => discoverModels(c, { signal, protocol: c.protocol, now: clock.now }),
      });
      catalog.setConnection(conn({ baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: "" }));
      const firstSnap = await waitForSnapshot(catalog, (s) => !s.loading && s.hasComplete);
      expect(firstSnap.models.map((m) => m.id)).toEqual(["orig-a"]);

      await clock.advance(60_000);
      const secondSnap = await waitForSnapshot(catalog, (s) => !s.loading && s.error !== undefined);
      expect(secondSnap.stale).toBe(true);
      expect(secondSnap.models.map((m) => m.id)).toEqual(["orig-a"]);
      expect(secondSnap.error?.status).toBe(429);
      expect(secondSnap.retryAfterAt).toBe(baseMs + 60_000 + 240_000);

      const early = await catalog.refresh({ manual: true });
      expect(early.ok).toBe(false);
      if (!early.ok) expect(early.error.message).toBe("model discovery: retry later");
      catalog.dispose();
    } finally {
      srv.stop(true);
    }
  });

  test("A05/B02 end-to-end: credential-filtered-only catalog keeps prior snapshot stale, while empty and incompatible-only replace it", async () => {
    const SENTINEL = "sk-FILTER-ALL-ROWS-SECRET-99999";
    const clock = fakeClock();
    let step = 0;
    const srv = Bun.serve({
      port: 0,
      fetch() {
        step++;
        if (step === 1) return Response.json({ data: [{ id: "orig-a" }] });
        if (step === 2) return Response.json({ data: [{ id: `leak-${SENTINEL}` }] });
        if (step === 3) return Response.json({ data: [{ id: "anth-only", supported_endpoints: ["/messages"] }] });
        if (step === 4) return Response.json({ data: [{ id: "orig-b" }] });
        return Response.json({ data: [] });
      },
    });
    try {
      const catalog = createModelCatalog({
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        fetchCatalog: (c, signal) => discoverModels(c, { signal, protocol: c.protocol, now: clock.now }),
      });
      catalog.setConnection(conn({ baseUrl: `http://127.0.0.1:${srv.port}/v1`, apiKey: SENTINEL }));
      const s1 = await waitForSnapshot(catalog, (s) => !s.loading && s.hasComplete);
      expect(s1.models.map((m) => m.id)).toEqual(["orig-a"]);
      expect(s1.stale).toBe(false);

      // Step 2: every row fails credential ID check -> invalid_catalog -> prior good snapshot preserved as stale
      await clock.advance(60_000);
      const s2 = await waitForSnapshot(catalog, (s) => !s.loading && s.error !== undefined);
      expect(s2.stale).toBe(true);
      expect(s2.hasComplete).toBe(true);
      expect(s2.error?.code).toBe("invalid_catalog");
      expect(s2.models.map((m) => m.id)).toEqual(["orig-a"]);

      // Step 3: valid IDs filtered out only by protocol -> complete empty snapshot (stale: false)
      await clock.advance(120_000);
      const s3 = await waitForSnapshot(catalog, (s) => !s.loading && !s.stale && s.error === undefined);
      expect(s3.hasComplete).toBe(true);
      expect(s3.stale).toBe(false);
      expect(s3.models).toEqual([]);

      // Step 4 -> Step 5: good snapshot then real empty catalog -> complete empty snapshot (stale: false)
      await clock.advance(60_000);
      const s4 = await waitForSnapshot(catalog, (s) => !s.loading && s.models.length === 1);
      expect(s4.models.map((m) => m.id)).toEqual(["orig-b"]);

      await clock.advance(60_000);
      const s5 = await waitForSnapshot(catalog, (s) => !s.loading && s.models.length === 0);
      expect(s5.hasComplete).toBe(true);
      expect(s5.stale).toBe(false);
      expect(s5.error).toBeUndefined();
      catalog.dispose();
    } finally {
      srv.stop(true);
    }
  });
});
