// Provider retry & backoff policy (docs/plan-provider-retry.md §3.1).
// Pure helpers: no HTTP, no UI. `provider.ts` uses these from `openSse` for all four wire protocols.

export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_RETRY_BASE_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;
export const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([408, 429, 502, 503, 504, 529]);

export type RetryConfig = {
  maxRetries?: number; // integer >= 0; 0 disables retries; default DEFAULT_MAX_RETRIES (3)
  baseDelayMs?: number; // integer >= 0; default DEFAULT_RETRY_BASE_MS (500)
  maxDelayMs?: number; // integer >= 0; default DEFAULT_RETRY_MAX_DELAY_MS (30_000)
  random?: () => number; // [0, 1) jitter source; default Math.random
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>; // default sleepAbortable
  now?: () => number; // clock for HTTP-date Retry-After; default Date.now
};

export type RetryInfo = {
  attempt: number; // 1-based retry number (1 .. maxRetries)
  maxRetries: number; // configured maxRetries
  delayMs: number; // actual wait in ms before this retry
  status?: number; // HTTP status when triggered by an HTTP response
  reason: string; // concise single-line redacted reason (e.g. "HTTP 429" or network error message)
};

export const abortError = (): Error => {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
};

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUSES.has(status);
}

// RFC 9110 HTTP-date forms all name a month and a `HH:MM:SS` clock. Requiring both keeps Date.parse's lenient
// date-like garbage (`"2 3"`, `"-5"`) from being read as a retry delay.
const MONTH_NAME = /\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/i;
const CLOCK_TIME = /\d{1,2}:\d{2}:\d{2}/;

export function parseRetryAfter(header: string | null | undefined, now: () => number = Date.now): number | undefined {
  if (header == null) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  // Delta-seconds: non-negative decimal number, no sign, units or exponent.
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? Math.ceil(n * 1000) : undefined;
  }
  // A bare negative number is not a date, even though Date.parse may accept it.
  if (/^-\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  if (!MONTH_NAME.test(trimmed) || !CLOCK_TIME.test(trimmed)) return undefined;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(0, parsed - now());
}

const sanitizeNonNeg = (v: number | undefined, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;

export function computeRetryDelay(
  attempt: number,
  opts?: { retryAfterMs?: number; baseDelayMs?: number; maxDelayMs?: number; random?: () => number },
): number {
  const base = sanitizeNonNeg(opts?.baseDelayMs, DEFAULT_RETRY_BASE_MS);
  const cap = sanitizeNonNeg(opts?.maxDelayMs, DEFAULT_RETRY_MAX_DELAY_MS);
  const retryAfterMs = opts?.retryAfterMs;
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(Math.round(retryAfterMs), cap);
  }
  const exp = base * 2 ** (Math.max(1, Math.floor(attempt)) - 1);
  const capped = Math.min(exp, cap);
  const raw = opts?.random ? opts.random() : Math.random();
  const r = Number.isFinite(raw) ? Math.min(1, Math.max(0, raw)) : 0.5;
  return Math.round(capped * (0.75 + 0.25 * r));
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? abortError());
  if (ms <= 0 || !Number.isFinite(ms)) return Promise.resolve();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const onAbort = () => {
    clearTimeout(timer);
    reject(signal?.reason ?? abortError());
  };
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, Math.min(ms, 2 ** 31 - 1));
  signal?.addEventListener("abort", onAbort, { once: true });
  return promise;
}

export function isRetryableNetworkError(err: unknown): boolean {
  const obj = typeof err === "object" && err !== null ? (err as { name?: unknown; status?: unknown; message?: unknown }) : undefined;
  if (obj?.name === "AbortError") return false;
  if (err instanceof DOMException && err.name === "AbortError") return false;
  if (typeof obj?.status === "number") return false;
  const message = err instanceof Error ? err.message : String(err);
  if (/^Stream idle:/i.test(message)) return false;
  return true;
}
