// Per-session live model catalog controller with generation guards, request coalescing, backoff, and Retry-After handling.
// See docs/plan-flex-providers.md. No global registry, no classes, no credential caching keys.
import type { DiscoveryErrorInfo, ModelInfo } from "./model-info.ts";
import { classifyDiscoveryError, discoverModels, makeDiscoveryError } from "./provider.ts";
import type { Protocol } from "./providers.ts";

export type CatalogConnection = {
  baseUrl: string;
  apiKey?: string;
  protocol: Protocol;
  authHeader?: string;
  authScheme?: string;
  extraHeaders?: Record<string, string>;
  autoDiscover: boolean;
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
};

export type CatalogSnapshot = {
  generation: number;
  models: readonly ModelInfo[];
  byId: ReadonlyMap<string, ModelInfo>;
  hasComplete: boolean;
  stale: boolean;
  loading: boolean;
  error?: DiscoveryErrorInfo;
  retryAfterAt?: number;
  pausedAuth: boolean;
  pausedClient: boolean;
  lastSuccessAt?: number;
};

export type CatalogRefreshResult =
  | { ok: true; generation: number; models: readonly ModelInfo[]; snapshot: CatalogSnapshot }
  | { ok: false; generation: number; error: DiscoveryErrorInfo; snapshot: CatalogSnapshot };

export type CatalogTimerHandle = unknown;

export type ModelCatalogDeps = {
  fetchCatalog?: (conn: CatalogConnection, signal: AbortSignal) => Promise<ModelInfo[]>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => CatalogTimerHandle;
  clearTimer?: (handle: CatalogTimerHandle) => void;
  pollIntervalMs?: number;
  retryDelaysMs?: readonly number[];
  onUpdate?: (snapshot: CatalogSnapshot) => void;
};

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [120_000, 240_000, 300_000];
const MAX_TIMER_MS = 2 ** 31 - 1;

const cloneConnection = (conn: CatalogConnection): CatalogConnection => ({
  baseUrl: conn.baseUrl,
  ...(conn.apiKey !== undefined ? { apiKey: conn.apiKey } : {}),
  protocol: conn.protocol,
  ...(conn.authHeader !== undefined ? { authHeader: conn.authHeader } : {}),
  ...(conn.authScheme !== undefined ? { authScheme: conn.authScheme } : {}),
  ...(conn.extraHeaders ? { extraHeaders: { ...conn.extraHeaders } } : {}),
  autoDiscover: conn.autoDiscover,
  ...(conn.connectTimeoutMs !== undefined ? { connectTimeoutMs: conn.connectTimeoutMs } : {}),
  ...(conn.idleTimeoutMs !== undefined ? { idleTimeoutMs: conn.idleTimeoutMs } : {}),
});

const emptySnapshot = (generation: number): CatalogSnapshot => ({
  generation,
  models: [],
  byId: new Map<string, ModelInfo>(),
  hasComplete: false,
  stale: false,
  loading: false,
  pausedAuth: false,
  pausedClient: false,
});

export function createModelCatalog(deps: ModelCatalogDeps = {}) {
  const fetchCatalog = deps.fetchCatalog ?? ((conn: CatalogConnection, signal: AbortSignal) =>
    discoverModels(conn, { signal, protocol: conn.protocol, now: deps.now }));
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const retryDelaysMs = deps.retryDelaysMs?.length ? deps.retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;

  let generation = 0;
  let reqSeq = 0;
  let activeReqSeq = 0;
  let connection: CatalogConnection | undefined;
  let snapshot: CatalogSnapshot = emptySnapshot(0);
  let inFlightCtl: AbortController | undefined;
  let inFlightPromise: Promise<CatalogRefreshResult> | undefined;
  let inFlightGen = -1;
  let pollTimer: CatalogTimerHandle | undefined;
  let transientFailures = 0;
  let disposed = false;
  const listeners = new Set<(snap: CatalogSnapshot) => void>();

  const snapshotView = (): CatalogSnapshot => snapshot;

  const notify = () => {
    const view = snapshotView();
    if (deps.onUpdate) {
      try { deps.onUpdate(view); } catch { /* listener errors must not break scheduling */ }
    }
    for (const fn of [...listeners]) {
      try { fn(view); } catch { /* listener errors must not break scheduling */ }
    }
  };

  const clearPollTimer = () => {
    if (pollTimer !== undefined) {
      clearTimer(pollTimer);
      pollTimer = undefined;
    }
  };

  const abortInFlight = () => {
    const ctl = inFlightCtl;
    inFlightCtl = undefined;
    inFlightPromise = undefined;
    inFlightGen = -1;
    activeReqSeq = 0;
    if (ctl) ctl.abort();
  };

  // Step in bounded MAX_TIMER_MS intervals so a Retry-After deadline beyond setTimeout's 32-bit limit never fires early (R02).
  const schedulePollUntil = (gen: number, targetAt: number) => {
    if (disposed || gen !== generation || !connection?.autoDiscover) return;
    if (snapshot.pausedAuth || snapshot.pausedClient) return;
    clearPollTimer();
    const remaining = Math.max(0, Math.floor(targetAt - now()));
    const wait = Math.min(remaining, MAX_TIMER_MS);
    pollTimer = setTimer(() => {
      pollTimer = undefined;
      if (disposed || gen !== generation || !connection?.autoDiscover) return;
      if (snapshot.pausedAuth || snapshot.pausedClient) return;
      if (now() < targetAt) {
        schedulePollUntil(gen, targetAt);
        return;
      }
      if (inFlightPromise && inFlightGen === gen) return;
      void refresh({ manual: false });
    }, wait);
  };

  const schedulePoll = (gen: number, delayMs: number) => {
    schedulePollUntil(gen, now() + Math.max(0, Math.floor(delayMs)));
  };

  const awaitWithSignal = (
    promise: Promise<CatalogRefreshResult>,
    signal?: AbortSignal,
  ): Promise<CatalogRefreshResult> => {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.resolve({
        ok: false,
        generation,
        error: makeDiscoveryError("aborted").discovery,
        snapshot: snapshotView(),
      });
    }
    return new Promise<CatalogRefreshResult>((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        resolve({
          ok: false,
          generation,
          error: makeDiscoveryError("aborted").discovery,
          snapshot: snapshotView(),
        });
      };
      signal.addEventListener("abort", onAbort, { once: true });
      void promise.then((res) => {
        signal.removeEventListener("abort", onAbort);
        if (settled) return;
        settled = true;
        resolve(res);
      });
    });
  };

  const refresh = (opts: { manual?: boolean; signal?: AbortSignal } = {}): Promise<CatalogRefreshResult> => {
    if (disposed || !connection) {
      return Promise.resolve({
        ok: false,
        generation,
        error: makeDiscoveryError("connection_failed").discovery,
        snapshot: snapshotView(),
      });
    }
    if (opts.signal?.aborted) {
      return Promise.resolve({
        ok: false,
        generation,
        error: makeDiscoveryError("aborted").discovery,
        snapshot: snapshotView(),
      });
    }
    const gen = generation;
    // Respect server Retry-After deadline for manual refreshes too.
    if (snapshot.retryAfterAt !== undefined && now() < snapshot.retryAfterAt) {
      const error = makeDiscoveryError("retry_later").discovery;
      return Promise.resolve({ ok: false, generation: gen, error, snapshot: snapshotView() });
    }
    if (inFlightPromise && inFlightGen === gen) {
      return awaitWithSignal(inFlightPromise, opts.signal);
    }

    clearPollTimer();
    const conn = cloneConnection(connection);
    const seq = ++reqSeq;
    activeReqSeq = seq;
    const ctl = new AbortController();
    inFlightCtl = ctl;
    inFlightGen = gen;
    snapshot = { ...snapshot, loading: true };
    notify();

    const shared: Promise<CatalogRefreshResult> = (async () => {
      try {
        const models = await fetchCatalog(conn, ctl.signal);
        if (disposed || gen !== generation || seq !== activeReqSeq) {
          return {
            ok: false,
            generation: gen,
            error: makeDiscoveryError("aborted").discovery,
            snapshot: snapshotView(),
          };
        }
        const byId = new Map<string, ModelInfo>();
        for (const m of models) byId.set(m.id, m);
        transientFailures = 0;
        snapshot = {
          generation: gen,
          models: [...models],
          byId,
          hasComplete: true,
          stale: false,
          loading: false,
          pausedAuth: false,
          pausedClient: false,
          lastSuccessAt: now(),
        };
        inFlightCtl = undefined;
        inFlightPromise = undefined;
        inFlightGen = -1;
        activeReqSeq = 0;
        notify();
        schedulePoll(gen, pollIntervalMs);
        return { ok: true, generation: gen, models: snapshot.models, snapshot: snapshotView() };
      } catch (err) {
        if (disposed || gen !== generation || seq !== activeReqSeq) {
          return {
            ok: false,
            generation: gen,
            error: makeDiscoveryError("aborted").discovery,
            snapshot: snapshotView(),
          };
        }
        const info = classifyDiscoveryError(err);
        inFlightCtl = undefined;
        inFlightPromise = undefined;
        inFlightGen = -1;
        activeReqSeq = 0;

        if (info.code === "aborted") {
          snapshot = { ...snapshot, loading: false };
          notify();
          return { ok: false, generation: gen, error: info, snapshot: snapshotView() };
        }

        if (info.authFailure) {
          transientFailures = 0;
          snapshot = {
            generation: gen,
            models: [],
            byId: new Map<string, ModelInfo>(),
            hasComplete: false,
            stale: false,
            loading: false,
            error: info,
            pausedAuth: true,
            pausedClient: false,
          };
          notify();
          return { ok: false, generation: gen, error: info, snapshot: snapshotView() };
        }

        if (info.transient) {
          const idx = Math.min(transientFailures, retryDelaysMs.length - 1);
          const backoffDelay = retryDelaysMs[idx]!;
          transientFailures += 1;
          const retryAfterMs = info.status === 429 && info.retryAfterMs !== undefined && Number.isFinite(info.retryAfterMs) && info.retryAfterMs > 0
            ? info.retryAfterMs
            : undefined;
          const retryAfterAt = retryAfterMs !== undefined ? now() + retryAfterMs : undefined;
          const delayMs = retryAfterMs !== undefined ? Math.max(backoffDelay, retryAfterMs) : backoffDelay;
          const nextSnap: CatalogSnapshot = {
            ...snapshot,
            stale: snapshot.hasComplete,
            loading: false,
            error: info,
            pausedAuth: false,
            pausedClient: false,
          };
          if (retryAfterAt !== undefined) nextSnap.retryAfterAt = retryAfterAt;
          else delete nextSnap.retryAfterAt;
          snapshot = nextSnap;
          notify();
          schedulePoll(gen, delayMs);
          return { ok: false, generation: gen, error: info, snapshot: snapshotView() };
        }

        // Non-transient 4xx (other than 401/403/408/429) or unsafe_destination: pause automatic retries.
        snapshot = {
          ...snapshot,
          stale: snapshot.hasComplete,
          loading: false,
          error: info,
          pausedAuth: false,
          pausedClient: true,
        };
        notify();
        return { ok: false, generation: gen, error: info, snapshot: snapshotView() };
      }
    })();

    inFlightPromise = shared;
    return awaitWithSignal(shared, opts.signal);
  };

  const setConnection = (conn: CatalogConnection | undefined, opts: { fetch?: boolean } = {}) => {
    clearPollTimer();
    abortInFlight();
    generation += 1;
    transientFailures = 0;
    connection = conn ? cloneConnection(conn) : undefined;
    snapshot = emptySnapshot(generation);
    notify();
    if (!disposed && connection?.autoDiscover && opts.fetch !== false) {
      void refresh({ manual: false });
    }
  };

  const stop = () => {
    clearPollTimer();
    abortInFlight();
    if (snapshot.loading) {
      snapshot = { ...snapshot, loading: false };
      notify();
    }
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearPollTimer();
    abortInFlight();
    listeners.clear();
  };

  const subscribe = (fn: (snap: CatalogSnapshot) => void): (() => void) => {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
  };

  return {
    setConnection,
    refresh,
    getSnapshot: snapshotView,
    // Exact ID lookup ONLY: never case-insensitive or suffix match for capabilities.
    getModel: (id: string): ModelInfo | undefined => snapshot.byId.get(id.trim()),
    isOptedIn: (): boolean => Boolean(connection?.autoDiscover),
    getGeneration: (): number => generation,
    subscribe,
    stop,
    dispose,
  };
}

export type ModelCatalog = ReturnType<typeof createModelCatalog>;
