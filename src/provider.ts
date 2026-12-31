// Streaming provider transport. See docs/architecture.md §1 and docs/plan-native-endpoints.md.
// `chat-completions` is the original OpenAI-compatible wire; `anthropic`, `responses` and `gemini` are native adapters.
import { streamAnthropic } from "./adapters/anthropic.ts";
import { streamGemini } from "./adapters/gemini.ts";
import { streamResponses } from "./adapters/responses.ts";
import {
  type DiscoveryErrorCode,
  type DiscoveryErrorInfo,
  isSafeModelId,
  type ModelInfo,
  parseModelMetadata,
  stripTerminalControls,
  validateDiscoveryUrl,
} from "./model-info.ts";

export type { ModelInfo };

import {
  buildAuthHeaders,
  DEFAULT_PROTOCOL,
  FORBIDDEN_HEADERS,
  HEADER_NAME,
  OWNED_BODY,
  ownedBodyFor,
  type Protocol,
  shownName,
  TRANSMITTABLE,
  validateExtraBody,
} from "./providers.ts";
import {
  bodyFor,
  DEFAULT_FORMAT,
  type Detail,
  EFFORTS,
  type Effort,
  type Format,
  insertsPlaceholder,
  isObj,
  isRequestReasoningParamError,
  mergeExtraContent,
  mergeReasoningDetails,
  outboundMessages,
  renumberDetails,
  sentReasoningParamsOf,
  stripReasoningStrings,
} from "./reasoning.ts";
import {
  abortError,
  computeRetryDelay,
  DEFAULT_MAX_RETRIES,
  isRetryableNetworkError,
  isRetryableStatus,
  parseRetryAfter,
  type RetryConfig,
  type RetryInfo,
  sleepAbortable,
} from "./retry.ts";

// `OWNED_BODY`, `ownedBodyFor` and `validateExtraBody` live in `providers.ts` (the profile validator shares them), so the
// dependency stays one-way. They are re-exported here, unchanged, for every existing import of this module.
export { OWNED_BODY, ownedBodyFor, validateExtraBody };

// `extra_content` is a vendor passthrough (Gemini 3+ puts its thought signature there): it is kept and echoed verbatim, never parsed.
export type ToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  extra_content?: object;
};

export const emptyCall = (): ToolCall => ({ id: "", type: "function", function: { name: "", arguments: "" } });

export type NativeProtocol = Exclude<Protocol, "chat-completions">;

// Opaque, protocol-scoped vendor reasoning: input items, thinking blocks with signatures, thought parts. It is replayed
// verbatim only by the protocol that produced it; a mid-session switch ignores foreign blocks instead of corrupting them.
export type NativeReasoning = {
  protocol: NativeProtocol;
  blocks: unknown[];
};

// The reasoning fields are opaque vendor data. The agent pushes the provider's message into history as it is, so whatever
// arrives here is echoed on the next request; keeping the shape exact is what keeps a tool loop alive.
export type AssistantMessage = {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCall[];
  reasoning_content?: string; // DeepSeek, vLLM
  reasoning?: string; // OpenRouter, vLLM
  reasoning_details?: Detail[]; // OpenRouter
  native_reasoning?: NativeReasoning; // anthropic / responses / gemini
};

export type Message =
  | { role: "system" | "user"; content: string }
  | AssistantMessage
  | { role: "tool"; tool_call_id: string; content: string };

export type ToolSchema = {
  type: "function";
  function: { name: string; description: string; parameters: object };
};

// Token accounting the router reports (OpenAI `stream_options.include_usage`). `cached_tokens` covers both the
// OpenAI/OpenRouter `prompt_tokens_details.cached_tokens` shape and Anthropic-compatible `cache_read_input_tokens`.
export type Usage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens?: number;
  cached_tokens?: number;
};

export type ProviderEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "done"; message: AssistantMessage; finishReason: string | null; usage?: Usage };

export type Provider = (messages: Message[], tools: ToolSchema[], signal: AbortSignal) => AsyncGenerator<ProviderEvent>;

// The live config every adapter reads on each request. `protocol`, the auth fields and the effort are read there, so a
// `/providers use` or `/thinking` takes effect on the next request without rebuilding the provider.
export type ProviderConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  protocol?: Protocol;
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
  reasoningFormat?: Format; // shape of the chat-completions body; env-only
  reasoningEffort?: Effort; // live: /thinking writes this on cfg
  authHeader?: string;
  authScheme?: string;
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>; // extra top-level body keys; null deletes a default key; live too
  maxRetries?: number; // live: retries for transient failures (0 disables)
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  onRetry?: (info: RetryInfo) => void;
  retrySleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  retryRandom?: () => number;
  retryNow?: () => number;
  beforeSend?: (purpose: "turn" | "retry") => void;
};

// Read the retry settings from the live config at request time: a /providers switch or a test mutation takes effect on
// the next request without rebuilding the provider.
export function retryOf(
  cfg: ProviderConfig,
): RetryConfig & { onRetry?: (info: RetryInfo) => void; beforeSend?: (purpose: "turn" | "retry") => void } {
  return {
    maxRetries: cfg.maxRetries,
    baseDelayMs: cfg.retryBaseDelayMs,
    maxDelayMs: cfg.retryMaxDelayMs,
    random: cfg.retryRandom,
    sleep: cfg.retrySleep,
    now: cfg.retryNow,
    onRetry: cfg.onRetry,
    beforeSend: cfg.beforeSend,
  };
}

// The timers every protocol shares: connect bounds the wait for headers, idle bounds silence mid-stream, and after the
// finish marker only a short drain is needed for the usage chunk.
export type Transport = { idleMs: number; connectMs: number; drainMs: number };

export function transportOf(cfg: { idleTimeoutMs?: number; connectTimeoutMs?: number }): Transport {
  const idleMs = cfg.idleTimeoutMs ?? 120_000;
  const connectMs = cfg.connectTimeoutMs ?? idleMs;
  const drainMs = idleMs > 0 ? Math.min(DRAIN_MS, idleMs) : DRAIN_MS;
  return { idleMs, connectMs, drainMs };
}

// Any 400 can reach here, and its body usually does not name the field that was rejected (context overflow and a bad tool
// schema answer 400 too). So the hint names only what mte itself ADDED to this request, as a POSSIBLE cause, and
// offers the command that really removes each thing it names: `/thinking default` drops the level field, but only
// `/thinking none` stops the DeepSeek placeholder — at `default` it is still sent when the request has tools, so the
// level-only hint must not promise that `default` sends no field under `deepseek` with tools.
function reasoningHint(format: Format, level: Effort | undefined, placeholder: boolean, hasTools: boolean): string {
  const levelSent = !!level && level !== "default";
  if (!levelSent && !placeholder) return "";
  const levels = `levels: ${EFFORTS.join("|")}; a route may accept fewer`;
  if (levelSent && placeholder) {
    return ` (the reasoning level and the inserted reasoning_content placeholder may be the cause: sent format ${format}, level ${level}, plus the placeholder on tool-call turns; ${levels}. Try /thinking none to stop the placeholder; /thinking default drops only the level field, and the placeholder stays)`;
  }
  if (placeholder) {
    return ` (the reasoning_content placeholder may be the cause: sent format ${format} with the placeholder on tool-call turns; ${levels}. Try /thinking none to stop the placeholder)`;
  }
  const drop =
    format === "deepseek" && hasTools
      ? "/thinking default to drop the level field; the reasoning_content placeholder is then sent on tool-call turns"
      : "/thinking default to send no field";
  return ` (the reasoning level may be the cause: sent format ${format}, level ${level}; ${levels}. Try ${drop})`;
}

export const clip = (s: string, n = 500) => (s.length > n ? s.slice(0, n) + "…" : s);

// The key travels in a header, and a router may echo it back: a 401 body, a non-SSE 200 page, an SSE `error` event, a proxy
// rejecting the URL. Every error text mte builds from router/transport prose passes through this, so the key never reaches
// `err.message`, `err.body`, the CLI or a spilled log. An empty key is left alone (`"".split` would explode) and the key is
// opaque. Short secrets (< 8 chars) keep the standalone TOKEN_CHAR rule so a 1-char test key never corrupts words like
// `deepseek`; longer secrets (>= 8 chars) are replaced unconditionally, including URL-encoded and JSON-escaped forms.
export const TOKEN_CHAR = /[A-Za-z0-9]/;
const SENSITIVE_QUERY_PARAM = /^(?:key|api[_-]?key|token|access[_-]?token|secret|auth|password)$/i;
const PUBLIC_HEADERS = new Set(["content-type", "accept", "user-agent", "anthropic-version", "anthropic-beta"]);

export function urlSecretsOf(urlStr: string): string[] {
  const u = URL.parse(urlStr);
  if (!u) return [];
  const out: string[] = [];
  const add = (raw: string) => {
    if (!raw) return;
    out.push(raw);
    try {
      const dec = decodeURIComponent(raw);
      if (dec && dec !== raw) out.push(dec);
    } catch {}
  };
  if (u.password) add(u.password);
  if (u.username && (u.password || u.username.length >= 8)) add(u.username);
  for (const [k, v] of u.searchParams.entries()) {
    if (SENSITIVE_QUERY_PARAM.test(k) && v) add(v);
  }
  return out;
}

export function sanitizeUrlForError(urlStr: string): string {
  const u = URL.parse(urlStr);
  if (!u) return urlStr;
  if (u.password) u.password = "***";
  if (u.username && u.username.length >= 8) u.username = "***";
  let changed = false;
  for (const [k, v] of [...u.searchParams.entries()]) {
    if (SENSITIVE_QUERY_PARAM.test(k) && v) {
      u.searchParams.set(k, "[redacted]");
      changed = true;
    }
  }
  return u.toString();
}

export function headerSecretsOf(headers: Record<string, string>, apiKey?: string, url?: string): string[] {
  const out: string[] = [];
  if (apiKey) out.push(apiKey);
  if (url) out.push(...urlSecretsOf(url));
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (!v || PUBLIC_HEADERS.has(lower) || lower.startsWith("x-stainless-")) continue;
    out.push(v);
    for (const part of v.trim().split(/[\s,;]+/)) {
      if (part.length >= 8 && !/^(bearer|basic|token|digest|apikey|api-key)$/i.test(part)) out.push(part);
    }
  }
  return out;
}

export type SecretPattern = { text: string; standalone: boolean };

function secretVariants(s: string): string[] {
  const variants = [s];
  try {
    const encoded = encodeURIComponent(s);
    if (encoded && encoded !== s) variants.push(encoded);
  } catch {}
  const jsonEscaped = JSON.stringify(s).slice(1, -1);
  if (jsonEscaped && !variants.includes(jsonEscaped)) variants.push(jsonEscaped);
  return variants;
}

export function collectSecretPatterns(secret?: string | readonly (string | undefined)[]): SecretPattern[] {
  if (!secret) return [];
  const rawList = typeof secret === "string" ? [secret] : secret;
  const byText = new Map<string, boolean>();
  for (const s of rawList) {
    if (typeof s !== "string" || !s.length) continue;
    if (s.length < 8) {
      if (!byText.has(s)) byText.set(s, true);
      continue;
    }
    for (const v of secretVariants(s)) {
      if (v) byText.set(v, false);
    }
  }
  return [...byText.entries()]
    .map(([text, standalone]) => ({ text, standalone }))
    .sort((a, b) => b.text.length - a.text.length || Number(a.standalone) - Number(b.standalone));
}

export type RedactPiece = {
  text: string;
  replacement: boolean;
  firstIsTokenChar?: boolean;
  lastIsTokenChar?: boolean;
  sourceText?: string;
};

export function scanRedactPieces(
  text: string,
  patterns: readonly SecretPattern[],
  marker = "[redacted]",
  opts?: { leftIsTokenChar?: boolean; final?: boolean; rightIsTokenChar?: boolean },
): { pieces: RedactPiece[]; remainder: string; leftIsTokenChar: boolean } {
  let leftIsTokenChar = opts?.leftIsTokenChar ?? false;
  const isFinal = opts?.final ?? true;
  const rightIsTokenChar = opts?.rightIsTokenChar;
  if (!text || !patterns.length) {
    const last = text ? text[text.length - 1] : undefined;
    return {
      pieces: text ? [{ text, replacement: false }] : [],
      remainder: "",
      leftIsTokenChar: last !== undefined ? TOKEN_CHAR.test(last) : leftIsTokenChar,
    };
  }
  const len = text.length;
  // Generated markers are atomic for idempotence, but a configured credential starting at or overlapping one always wins.
  const markers = [...new Set([marker, "[redacted]", "[REDACTED]"])].filter(Boolean);
  let maxPatternLen = 0;
  for (const p of patterns) if (p.text.length > maxPatternLen) maxPatternLen = p.text.length;
  let markerMaxLen = 0;
  for (const m of markers) if (m.length > markerMaxLen) markerMaxLen = m.length;
  const pieces: RedactPiece[] = [];
  const append = (
    s: string,
    replacement = false,
    extra?: { firstIsTokenChar?: boolean; lastIsTokenChar?: boolean; sourceText?: string },
  ) => {
    if (!s) return;
    const last = pieces[pieces.length - 1];
    // Ordinary text may coalesce, but each matched replacement span stays distinct so ANSI visibility is decided
    // per original span (a hidden match followed by a visible one must not be merged into one hidden span).
    if (!replacement && last && !last.replacement) {
      last.text += s;
    } else {
      pieces.push(extra ? { text: s, replacement, ...extra } : { text: s, replacement });
    }
  };
  const leftTokenAt = (i: number) => (i === 0 ? leftIsTokenChar : TOKEN_CHAR.test(text[i - 1]!));
  const matchAt = (i: number): number => {
    let best = 0;
    for (const p of patterns) {
      const plen = p.text.length;
      if (plen <= best || plen > len - i) continue;
      if (!text.startsWith(p.text, i)) continue;
      if (p.standalone) {
        if (leftTokenAt(i)) continue;
        const end = i + plen;
        if (end < len) {
          if (TOKEN_CHAR.test(text[end]!)) continue;
        } else if (rightIsTokenChar !== undefined) {
          if (rightIsTokenChar) continue;
        } else if (!isFinal) {
          continue;
        }
      }
      best = plen;
    }
    return best;
  };
  const pendingAt = (i: number): boolean => {
    if (isFinal) return false;
    const rem = len - i;
    if (rem > maxPatternLen) return false;
    const suffix = text.slice(i);
    for (const p of patterns) {
      const plen = p.text.length;
      if (p.standalone && leftTokenAt(i)) continue;
      if (plen > rem) {
        if (p.text.startsWith(suffix)) return true;
        continue;
      }
      if (!text.startsWith(p.text, i)) continue;
      if (p.standalone && i + plen === len && rightIsTokenChar === undefined) return true; // right boundary not known yet
    }
    return false;
  };
  // While a partial marker could still complete, hold it only when a configured credential could match inside the
  // completed marker (in which case the marker may win for a contained match, or be preempted for a longer one).
  const markerPendingAt = (i: number): boolean => {
    if (isFinal) return false;
    const rem = len - i;
    if (rem >= markerMaxLen) return false;
    const suffix = text.slice(i);
    for (const m of markers) {
      if (m.length <= rem || !m.startsWith(suffix)) continue;
      for (let j = 0; j < m.length; j++) {
        const leftToken = j === 0 ? leftTokenAt(i) : TOKEN_CHAR.test(m[j - 1]!);
        for (const p of patterns) {
          if (p.standalone && leftToken) continue;
          const available = m.length - j;
          if (p.text.length <= available) {
            if (!m.startsWith(p.text, j)) continue;
            if (p.standalone) {
              const end = j + p.text.length;
              if (end < m.length && TOKEN_CHAR.test(m[end]!)) continue;
            }
            return true;
          }
          const part = p.text.slice(0, available);
          if (m.startsWith(part, j)) return true;
        }
      }
    }
    return false;
  };
  const markerAt = (i: number): string | undefined => {
    let best: string | undefined;
    for (const m of markers) {
      if ((!best || m.length > best.length) && text.startsWith(m, i)) best = m;
    }
    return best;
  };
  // A marker must not skip over a credential that starts inside it and extends beyond its end. Credentials wholly inside
  // a marker stay ignored so a second pass over generated/provider markers remains idempotent. A pattern that could
  // extend past the marker once more bytes arrive is "pending" (not yet preempted) unless this is the final chunk.
  const markerPreemption = (i: number, mlen: number): "none" | "pending" | "definite" => {
    const markerEnd = i + mlen;
    let pending = false;
    for (let j = i + 1; j < markerEnd; j++) {
      const rem = len - j;
      for (const p of patterns) {
        const plen = p.text.length;
        if (j + plen <= markerEnd) continue;
        if (p.standalone && TOKEN_CHAR.test(text[j - 1]!)) continue;
        if (plen > rem) {
          if (!isFinal && p.text.startsWith(text.slice(j))) pending = true;
          continue;
        }
        if (!text.startsWith(p.text, j)) continue;
        if (p.standalone) {
          const end = j + plen;
          if (end < len) {
            if (TOKEN_CHAR.test(text[end]!)) continue;
          } else if (rightIsTokenChar !== undefined) {
            if (rightIsTokenChar) continue;
          } else if (!isFinal) {
            pending = true;
            continue;
          }
        }
        return "definite";
      }
    }
    return pending ? "pending" : "none";
  };
  let i = 0;
  while (i < len) {
    if (!isFinal && (pendingAt(i) || markerPendingAt(i))) break;
    const markerMatch = markerAt(i);
    const credLen = matchAt(i);
    if (markerMatch) {
      const preemption = markerPreemption(i, markerMatch.length);
      if (!isFinal && preemption === "pending") break;
      if (preemption === "none" && (credLen === 0 || markerMatch.length > credLen)) {
        append(markerMatch, false);
        i += markerMatch.length;
        leftIsTokenChar = TOKEN_CHAR.test(markerMatch[markerMatch.length - 1]!);
        continue;
      }
    }
    if (credLen > 0) {
      const end = i + credLen;
      const firstIsTokenChar = TOKEN_CHAR.test(text[i]!);
      const lastIsTokenChar = TOKEN_CHAR.test(text[end - 1]!);
      append(marker, true, { firstIsTokenChar, lastIsTokenChar, sourceText: text.slice(i, end) });
      i = end;
      // The boundary context of the next input character is the last raw input character, not the replacement marker.
      leftIsTokenChar = lastIsTokenChar;
      continue;
    }
    const ch = text[i]!;
    append(ch, false);
    leftIsTokenChar = TOKEN_CHAR.test(ch);
    i += 1;
  }
  return { pieces, remainder: text.slice(i), leftIsTokenChar };
}

export function scanRedact(
  text: string,
  patterns: readonly SecretPattern[],
  marker = "[redacted]",
  opts?: { leftIsTokenChar?: boolean; final?: boolean; rightIsTokenChar?: boolean },
): { output: string; remainder: string; leftIsTokenChar: boolean } {
  const res = scanRedactPieces(text, patterns, marker, opts);
  return {
    output: res.pieces.map((p) => p.text).join(""),
    remainder: res.remainder,
    leftIsTokenChar: res.leftIsTokenChar,
  };
}

export const redactSecret = (
  text: string,
  secret?: string | readonly (string | undefined)[],
  marker = "[redacted]",
): string => {
  if (!text || !secret) return text;
  const patterns = collectSecretPatterns(secret);
  if (!patterns.length) return text;
  return scanRedact(text, patterns, marker).output;
};

// One piece of a sanitized string plus whether mte/provider redaction generated it. Generated replacement spans are
// carried alongside an error message so a later redaction pass can match the original literal text without matching
// across a generated span (and without exposing the unsanitized input).
export type SanitizedSegment = {
  text: string;
  generated: boolean;
  firstIsTokenChar?: boolean;
  lastIsTokenChar?: boolean;
};
const SEGMENTS_KEY = Symbol.for("mte.sanitizedSegments");

export const segmentsText = (segments: readonly SanitizedSegment[]): string => segments.map((s) => s.text).join("");

export function redactSegments(
  text: string,
  secret?: string | readonly (string | undefined)[],
  marker = "[redacted]",
): SanitizedSegment[] {
  if (!text) return [];
  const patterns = collectSecretPatterns(secret);
  if (!patterns.length) return [{ text, generated: false }];
  return scanRedactPieces(text, patterns, marker).pieces.map((p) => ({
    text: p.text,
    generated: p.replacement,
    ...(p.firstIsTokenChar !== undefined ? { firstIsTokenChar: p.firstIsTokenChar } : {}),
    ...(p.lastIsTokenChar !== undefined ? { lastIsTokenChar: p.lastIsTokenChar } : {}),
  }));
}

export function clipSegments(segments: readonly SanitizedSegment[], n = 500): SanitizedSegment[] {
  let total = 0;
  for (const s of segments) total += s.text.length;
  if (total <= n) return segments.map((s) => ({ ...s }));
  const out: SanitizedSegment[] = [];
  let left = n;
  for (const s of segments) {
    if (left <= 0) break;
    if (s.text.length <= left) {
      out.push({ ...s });
      left -= s.text.length;
    } else {
      out.push({ ...s, text: s.text.slice(0, left) });
      left = 0;
    }
  }
  out.push({ text: "…", generated: false });
  return out;
}

export function attachSegments<T extends Error>(err: T, segments: readonly SanitizedSegment[]): T {
  (err as T & { [SEGMENTS_KEY]?: readonly SanitizedSegment[] })[SEGMENTS_KEY] = segments;
  return err;
}

export function sanitizedSegmentsOf(e: unknown): readonly SanitizedSegment[] | undefined {
  if (!(e instanceof Error)) return undefined;
  const segs = (e as Error & { [SEGMENTS_KEY]?: readonly SanitizedSegment[] })[SEGMENTS_KEY];
  return Array.isArray(segs) ? segs : undefined;
}

export function segmentedError(segments: readonly SanitizedSegment[]): Error {
  return attachSegments(new Error(segmentsText(segments)), segments);
}

const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

// Follow at most 5 redirects, strictly same-origin, never downgrading HTTPS -> HTTP, and refusing POST method/body drops.
async function fetchSameOrigin(
  startUrl: string,
  init: RequestInit,
  opts: { allowPostRedirect?: boolean } = {},
): Promise<Response> {
  let current = new URL(startUrl);
  const method = (init.method ?? "GET").toUpperCase();
  for (let redirects = 0; ; redirects++) {
    const res = await fetch(current.toString(), { ...init, redirect: "manual" });
    if (!REDIRECT_STATUSES.includes(res.status)) return res;
    const location = res.headers.get("location");
    res.body?.cancel().catch(() => {});
    if (!location) throw new Error("redirect without a Location header");
    if (redirects >= 5) throw new Error("too many redirects (max 5)");
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw new Error("redirect URL is invalid");
    }
    if (next.protocol !== "http:" && next.protocol !== "https:")
      throw new Error("redirect URL must be http:// or https://");
    if (current.protocol === "https:" && next.protocol === "http:")
      throw new Error("redirect from https to http is not allowed");
    if (next.origin !== current.origin) throw new Error(`cross-origin redirect refused (${next.origin})`);
    if (method === "POST" && !opts.allowPostRedirect) throw new Error(`HTTP ${res.status} redirect on POST refused`);
    if (method === "POST" && res.status !== 307 && res.status !== 308) {
      throw new Error(`HTTP ${res.status} redirect on POST refused`);
    }
    current = next;
  }
}

function isUnsupportedReasoningFieldError(err: unknown, sentTopLevelReasoning = false): boolean {
  const e = err as { status?: unknown; body?: unknown; sentReasoningParams?: unknown } | null;
  if (!e || (e.status !== 400 && e.status !== 422)) return false;
  const body = typeof e.body === "string" ? e.body : "";
  const sentParams = Array.isArray(e.sentReasoningParams)
    ? e.sentReasoningParams.filter((x): x is string => typeof x === "string")
    : sentTopLevelReasoning
      ? ["reasoning"]
      : undefined;
  if (isRequestReasoningParamError(body, sentParams)) return false;
  return (
    /(?:^|[^a-z0-9_])reasoning(?:_content)?(?=$|[^a-z0-9_])(?!\.[a-z0-9_])/i.test(body) &&
    /unsupported|unknown|unexpected|unrecognized|not allowed|extra|additional/i.test(body)
  );
}

// An HTTP failure from the router. `message` is what the CLI shows (clipped body + mte's hint); `status` and `body` keep
// what the ROUTER answered, so a recovery classifier reads the router's own words and never the hint mte appended: the
// hint names `reasoning`/`thinking` by design and would otherwise turn every unrelated 400 into a reasoning rejection.
export const httpError = (
  status: number,
  body: string,
  hint: string,
  sentReasoningParams?: readonly string[],
  bodySegments?: readonly SanitizedSegment[],
): Error => {
  const err = new Error(`HTTP ${status}: ${clip(body)}${hint}`) as Error & {
    status: number;
    body: string;
    sentReasoningParams?: readonly string[];
  };
  err.status = status;
  err.body = clip(body, 4_000);
  if (sentReasoningParams?.length) err.sentReasoningParams = sentReasoningParams;
  const clippedBody = bodySegments ? clipSegments(bodySegments, 500) : [{ text: clip(body), generated: false }];
  attachSegments(err, [
    { text: `HTTP ${status}: `, generated: false },
    ...clippedBody,
    ...(hint ? [{ text: hint, generated: false }] : []),
  ]);
  return err;
};

// A native 400 hint names only what mte ADDED for that protocol, and stays silent at `default`/unset (nothing was added).
export function nativeReasoningHint(protocol: NativeProtocol, level: Effort | undefined): string {
  if (!level || level === "default") return "";
  const drop = "try /thinking default to send no field";
  if (protocol === "anthropic") {
    const sent =
      level === "none"
        ? "thinking: { type: disabled }"
        : `thinking: { type: adaptive } + output_config.effort "${level}"`;
    return ` (the thinking config may be the cause: sent ${sent}; ${drop})`;
  }
  if (protocol === "responses") {
    return ` (the reasoning effort may be the cause: sent reasoning.effort "${level}"; ${drop})`;
  }
  const sent = level === "none" ? "thinkingConfig.thinkingBudget 0" : "thinkingConfig.thinkingLevel";
  return ` (the thinking config may be the cause: sent ${sent}; ${drop})`;
}

const DRAIN_MS = 2_000; // after the finish_reason, how long to keep reading for the usage chunk / [DONE]
export const MAX_TOKENS = 64_000; // hard output ceiling (covers reasoning + answer on modern models; raise when models upgrade)

// The hint after "is not valid JSON". The .env form needs the quoting note (its value is shell-quoted JSON); the TUI and the
// CLI flag must NOT repeat it, because a shell quote typed into a prompt or passed as one argument is part of the value and
// makes the parse fail. Both forms keep the parser's own message out of the error (it may quote the input).
const ENV_JSON_HINT = "(quote the value with single quotes, see .env.example)";
export const EXTRA_BODY_JSON_HINT = '(expected a JSON object like {"top_p":0.9})';
export const EXTRA_HEADERS_JSON_HINT = '(expected a JSON object like {"X-Org":"acme"})';

// The .env / --config form of the body override: one line of JSON, never echoed back. `label` and `hint` are overridden by
// the profile forms (the TUI prompt and the `--extra-body` flag), which are not .env values.
export function parseExtraBody(
  raw: string | undefined,
  label = "EXTRA_BODY",
  hint = ENV_JSON_HINT,
  protocol?: Protocol,
  opts?: { safeErrors?: boolean },
): Record<string, unknown> {
  const text = raw?.trim() ?? "";
  if (!text) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON ${hint}`);
  }
  const err = validateExtraBody(value, label, protocol, opts);
  if (err) throw new Error(err);
  return value as Record<string, unknown>;
}

// The .env / --config header form. Same rules as a profile's `headers`: an RFC 9110 token, a value Bun can transmit, no header
// the HTTP client owns, and no two names that differ only by case.
export function parseExtraHeaders(
  raw: string | undefined,
  labelOrOpts: string | { safeErrors?: boolean } = "EXTRA_HEADERS",
  hint = ENV_JSON_HINT,
  opts?: { safeErrors?: boolean },
): Record<string, string> {
  const label = typeof labelOrOpts === "string" ? labelOrOpts : "EXTRA_HEADERS";
  const safe = (typeof labelOrOpts === "string" ? opts : labelOrOpts)?.safeErrors === true;
  const text = raw?.trim() ?? "";
  if (!text) return {};
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${label} is not valid JSON ${hint}`);
  }
  if (!isObj(value)) throw new Error(`${label} must be a JSON object of header names and string values`);
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [k, v] of Object.entries(value)) {
    // `__proto__` is a valid token but an own-property assignment would silently set the prototype instead of the header.
    // The name goes through JSON.stringify so a control character can never turn the one-line error into two.
    const shown = JSON.stringify(k);
    if (k === "__proto__" || !HEADER_NAME.test(k))
      throw new Error(
        safe ? `${label} has an invalid HTTP header name` : `${label} name ${shown} is not a valid HTTP header name`,
      );
    if (FORBIDDEN_HEADERS.has(k.toLowerCase()))
      throw new Error(
        safe
          ? `${label} cannot set a header the HTTP client sets`
          : `${label} cannot set ${shown}: the HTTP client sets it`,
      );
    const lower = k.toLowerCase();
    if (seen.has(lower))
      throw new Error(safe ? `${label} sets a header more than once` : `${label} sets ${shown} more than once`);
    seen.add(lower);
    if (typeof v !== "string")
      throw new Error(safe ? `${label} values must be strings` : `${label} value for ${shown} must be a string`);
    if (!TRANSMITTABLE.test(v))
      throw new Error(
        safe ? `${label} values must be plain ASCII text` : `${label} value for ${shown} must be plain ASCII text`,
      );
    out[k] = v;
  }
  return out;
}

// Shallow merge, in place, so `null` can DELETE a default (stream_options, max_tokens, max_output_tokens, generationConfig...).
// Owned keys are skipped even when a direct caller bypassed validation: the protocol keys stay mte's.
export function applyExtraBody(
  body: Record<string, unknown>,
  extraBody: Record<string, unknown> | undefined,
  owned: { has(key: string): boolean } = OWNED_BODY,
): void {
  for (const [k, v] of Object.entries(extraBody ?? {})) {
    if (k === "" || k === "__proto__" || owned.has(k)) continue;
    if (v === null) delete body[k];
    else body[k] = v;
  }
}

// Names only, never values: a 400 may be caused by a setting mte did not add for the user, and an API key or prompt fragment
// can live in either place. Silent when nothing was set, and called only for a 400.
export function extraSettingsHint(
  extraBody: Record<string, unknown> | undefined,
  extraHeaders: Record<string, string> | undefined,
  owned: { has(key: string): boolean } = OWNED_BODY,
): string {
  const bodyKeys = Object.keys(extraBody ?? {})
    .filter((k) => k !== "" && k !== "__proto__" && !owned.has(k))
    .map(shownName);
  const headerNames = Object.keys(extraHeaders ?? {}).map(shownName);
  if (!bodyKeys.length && !headerNames.length) return "";
  const parts = [
    ...(bodyKeys.length ? [`extraBody keys ${bodyKeys.join(", ")}`] : []),
    ...(headerNames.length ? [`extraHeaders names ${headerNames.join(", ")}`] : []),
  ];
  return ` (extra settings may be the cause: ${parts.join("; ")})`;
}
const MAX_TIMER = 2 ** 31 - 1;
// <= 0 or non-finite means no timer; above setTimeout's limit it would fire at once, so clamp.
const arm = (ms: number, f: () => void) =>
  ms > 0 && Number.isFinite(ms) ? setTimeout(f, Math.min(ms, MAX_TIMER)) : undefined;

// Yields complete lines across network chunks; flushes the unterminated tail at EOF.
// `nextTimer` arms the stall watchdog before each read (it runs only while waiting on the network); when it fires,
// `stalled` is aborted and the stream just ends. The caller decides whether the cut-off tail is usable.
export async function* lines(
  body: ReadableStream<Uint8Array>,
  nextTimer: () => Timer | undefined,
  stalled: AbortSignal,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const t = nextTimer();
      const r = await reader
        .read()
        .catch((e) => {
          if (stalled.aborted) return { done: true as const, value: undefined };
          throw e;
        })
        .finally(() => clearTimeout(t));
      if (r.done) break;
      buf += decoder.decode(r.value, { stream: true });
      const parts = buf.split(/\r?\n/);
      buf = parts.pop()!;
      yield* parts;
    }
  } finally {
    reader.cancel().catch(() => {}); // stop reading on [DONE] / early exit, like `for await` + break did
  }
  buf += decoder.decode();
  if (buf) yield buf;
}

// One streaming POST with the shared timeout/watchdog/error machinery. Every protocol calls this, so an HTTP failure,
// a stalled body, a slow prefill and a user abort behave identically on all four wires. `hint` is appended only to a 400.
export type SseConnection = {
  body: ReadableStream<Uint8Array>;
  idle: AbortController;
  idleError: (ms: number) => Error;
  watch: (ms: number) => Timer | undefined;
  redact: (text: string) => string; // the configured key, removed from every error text built from router prose
  redactSegments: (text: string) => SanitizedSegment[]; // same, keeping generated markers distinct from literal text
  idleMs: number;
  drainMs: number;
};

export async function openSse(opts: {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal;
  transport: Transport;
  apiKey?: string; // redacted from `err.message`/`err.body`; a router that echoes it must not leak it
  hint?: string;
  retry?: RetryConfig & { onRetry?: (info: RetryInfo) => void; beforeSend?: (purpose: "turn" | "retry") => void };
}): Promise<SseConnection> {
  const { idleMs, connectMs, drainMs } = opts.transport;
  const rawMax = opts.retry?.maxRetries;
  const maxRetries =
    rawMax === undefined
      ? DEFAULT_MAX_RETRIES
      : typeof rawMax === "number" && Number.isFinite(rawMax)
        ? Math.max(0, Math.floor(rawMax))
        : 0;
  const baseDelayMs = opts.retry?.baseDelayMs;
  const maxDelayMs = opts.retry?.maxDelayMs;
  const random = opts.retry?.random;
  const sleep = opts.retry?.sleep ?? sleepAbortable;
  const now = opts.retry?.now;
  const onRetry = opts.retry?.onRetry;
  const notify = (info: RetryInfo) => {
    try {
      onRetry?.(info);
    } catch {}
  };
  const secrets = headerSecretsOf(opts.headers, opts.apiKey, opts.url);
  for (let attempt = 0; ; attempt++) {
    if (opts.signal.aborted) throw opts.signal.reason ?? abortError();
    opts.retry?.beforeSend?.(attempt === 0 ? "turn" : "retry");
    // Stalled network: abort our own fetch. A user abort still comes through `signal`. Fresh per attempt: a retry
    // after a stalled error body must not inherit an already-aborted controller.
    const idle = new AbortController();
    const idleError = (ms: number) => new Error(`Stream idle: no data for ${ms}ms (stalled, timed out)`);
    const watch = (ms: number) => arm(ms, () => idle.abort());
    const connect = watch(connectMs);
    let res: Response;
    try {
      res = await fetchSameOrigin(
        opts.url,
        {
          method: "POST",
          headers: opts.headers,
          body: JSON.stringify(opts.body),
          signal: AbortSignal.any([opts.signal, idle.signal]),
        },
        { allowPostRedirect: true },
      );
    } catch (e) {
      clearTimeout(connect);
      if (idle.signal.aborted) throw idleError(connectMs);
      if (opts.signal.aborted) throw e; // a user abort is not a router/proxy error to rebuild
      const msgSegments = redactSegments(e instanceof Error ? e.message : String(e), secrets);
      const msg = segmentsText(msgSegments);
      if (attempt < maxRetries && isRetryableNetworkError(e)) {
        const delayMs = computeRetryDelay(attempt + 1, { baseDelayMs, maxDelayMs, random });
        notify({
          attempt: attempt + 1,
          maxRetries,
          delayMs,
          reason: clip(msg.replace(/\s+/g, " ").trim() || "network error", 120),
        });
        await sleep(delayMs, opts.signal);
        continue;
      }
      throw attachSegments(new Error(msg), msgSegments);
    }
    clearTimeout(connect);
    if (!res.ok) {
      const t = watch(idleMs); // an error body that never ends must not hang the run either
      const raw = await res
        .text()
        .catch((e) => {
          if (idle.signal.aborted) return "(error body stalled or unreadable)"; // only our own stall is mapped; a user abort must surface as one
          throw e;
        })
        .finally(() => clearTimeout(t));
      if (opts.signal.aborted) throw opts.signal.reason ?? abortError(); // user abort: never retried
      const textSegments = redactSegments(raw, secrets); // before the hint and `httpError`: neither may carry the key
      const text = segmentsText(textSegments);
      const sentReasoningParams = isObj(opts.body) ? sentReasoningParamsOf(opts.body) : undefined;
      const err = httpError(
        res.status,
        text,
        res.status === 400 || res.status === 422 ? (opts.hint ?? "") : "",
        sentReasoningParams,
        textSegments,
      );
      if (attempt < maxRetries && isRetryableStatus(res.status)) {
        const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"), now);
        const delayMs = computeRetryDelay(attempt + 1, { retryAfterMs, baseDelayMs, maxDelayMs, random });
        notify({ attempt: attempt + 1, maxRetries, delayMs, status: res.status, reason: `HTTP ${res.status}` });
        await sleep(delayMs, opts.signal);
        continue;
      }
      throw err;
    }
    if (!res.body) throw new Error("Stream closed with no data");
    return {
      body: res.body,
      idle,
      idleError,
      watch,
      redact: (text) => redactSecret(text, secrets),
      redactSegments: (text) => redactSegments(text, secrets),
      idleMs,
      drainMs,
    };
  }
}

// The shared end-of-stream diagnosis for the native adapters: a stall after the finish marker is normal, a stall (or EOF)
// before it is an error, and a body that was never SSE names what it really was. `ended` means the protocol's own
// completion event arrived; `what` names it in the cut-off line.
export function endStreamCheck(conn: SseConnection, ended: boolean, sawData: boolean, raw: string, what: string): void {
  if (ended) return;
  if (conn.idle.signal.aborted) throw conn.idleError(conn.idleMs);
  if (sawData) throw new Error(`Stream ended before ${what} (cut off)`);
  const segs = conn.redactSegments(raw.trim()); // a non-SSE page may echo the key back
  const text = segmentsText(segs);
  throw text
    ? segmentedError([{ text: "Response is not an SSE stream: ", generated: false }, ...clipSegments(segs, 200)])
    : new Error("Stream closed with no data");
}

// The model list lives beside the chat endpoint: `/models` on the same base path, with the query string kept
// (`?api-version=...`). A base URL that already names an endpoint loses it first, so `/v1/chat/completions` gives
// `/v1/models` and not `/v1/chat/completions/models`.
export function modelsUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  let path = u.pathname.replace(/\/+$/, "");
  for (const endpoint of ["/chat/completions", "/responses", "/messages"]) {
    if (path.endsWith(endpoint)) {
      path = path.slice(0, -endpoint.length).replace(/\/+$/, "");
      break;
    }
  }
  if (!path.toLowerCase().endsWith("/models")) path += "/models";
  u.pathname = path.startsWith("/") ? path : `/${path}`;
  return u.toString();
}

// The chat endpoint that goes with one base URL. Like modelsUrl: trim trailing `/`, drop ONE trailing `/chat/completions`, append
// `/chat/completions`, and keep the query string (`?api-version=...`), so a base URL that already names an endpoint or a path
// under `/provider/v1` gets the URL the router really serves.
export function completionsUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  let path = u.pathname.replace(/\/+$/, "");
  if (path.endsWith("/chat/completions")) path = path.slice(0, -"/chat/completions".length).replace(/\/+$/, "");
  if (!path.endsWith("/chat/completions")) path += "/chat/completions";
  u.pathname = path.startsWith("/") ? path : `/${path}`;
  return u.toString();
}

// The native endpoints follow the same rule as completionsUrl: drop ONE trailing endpoint name, append the protocol's own,
// keep subpaths and the query string, and never put the key in the URL.
export function responsesUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  let path = u.pathname.replace(/\/+$/, "");
  for (const endpoint of ["/responses", "/chat/completions"]) {
    if (path.endsWith(endpoint)) {
      path = path.slice(0, -endpoint.length).replace(/\/+$/, "");
      break;
    }
  }
  if (!path.endsWith("/responses")) path += "/responses";
  u.pathname = path.startsWith("/") ? path : `/${path}`;
  return u.toString();
}

export function anthropicMessagesUrl(baseUrl: string): string {
  const u = new URL(baseUrl);
  let path = u.pathname.replace(/\/+$/, "");
  if (path.endsWith("/messages")) path = path.slice(0, -"/messages".length).replace(/\/+$/, "");
  if (!path.endsWith("/messages")) path += "/messages";
  u.pathname = path.startsWith("/") ? path : `/${path}`;
  return u.toString();
}

export function geminiStreamUrl(baseUrl: string, model: string): string {
  const u = new URL(baseUrl);
  let path = u.pathname.replace(/\/+$/, "");
  // Strip one trailing `/models` or `/models/<id>` from the configured base URL: the model argument supplies it next.
  path = path.replace(/\/models(?:\/[^/]+)?$/, "").replace(/\/+$/, "");
  const cleanModel = model.trim().replace(/^models\//, "");
  path += `/models/${encodeURIComponent(cleanModel)}:streamGenerateContent`;
  u.pathname = path.startsWith("/") ? path : `/${path}`;
  u.searchParams.set("alt", "sse");
  return u.toString();
}

// One item of GET /models, read by the field names the family of routers each uses, in ONE fixed priority order (the first
// valid value wins). The output-limit fields (`max_tokens`, `max_output_tokens`, `max_completion_tokens`,
// `output_token_limit`) are never read: they cap the answer, not the context.
const CONTEXT_WINDOW_FIELDS: ((item: Record<string, unknown>) => unknown)[] = [
  (i) => i.context_length, // OpenRouter, Together, Fireworks, DeepInfra, 9router, Ollama-compat
  (i) => i.context_window, // Groq, OpenAI-compatible gateways
  (i) => i.max_model_len, // vLLM, SGLang, TGI
  (i) => i.max_context_length, // LM Studio, custom routers
  (i) => i.max_input_tokens, // LiteLLM, Anthropic-compat
  (i) => i.input_token_limit, // Gemini / Google OpenAI-compat
  (i) => i.inputTokenLimit, // Gemini native /v1beta/models
  (i) => (isObj(i.top_provider) ? i.top_provider.context_length : undefined), // OpenRouter nested fallback
  (i) => (isObj(i.limits) ? i.limits.context : undefined), // aggregator gateways
  (i) => (isObj(i.meta) ? i.meta.n_ctx_train : undefined), // llama.cpp /v1/models
  (i) => i.max_context_tokens, // Command Code and other OpenAI-compatible routers
  (i) => i.context_size, // gateway catalogs that call the window a size
  (i) => i.n_ctx, // llama.cpp server, raw llama-family metadata
  (i) => (isObj(i.limits) ? i.limits.max_context_tokens : undefined), // nested cap under `limits`
];

// A context window is a positive safe integer; `0`, a negative number, a float, `NaN`, `Infinity`, a string, a boolean,
// `null` and an object are all invalid, and the lookup continues with the next field instead of giving up.
const isContextWindow = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

export function extractContextWindow(item: unknown): number | undefined {
  if (!isObj(item)) return undefined;
  for (const field of CONTEXT_WINDOW_FIELDS) {
    const v = field(item);
    if (isContextWindow(v)) return v;
  }
  return undefined;
}

// Whether a GET /models item can be used with the OpenAI-compatible `POST /chat/completions` endpoint mte speaks. A router
// that sends no `supported_endpoints` (most of them), a non-array value, or an empty array restricts nothing, so the item is
// compatible. A router that lists its endpoints is compatible only when one of them is `/chat/completions`: Command Code
// advertises `["/messages"]` for Claude and `["/chat/completions", "/responses"]` for its chat models, and offering a
// `/messages`-only model in `/model` would only produce an HTTP 400. Each entry is compared trimmed, lowercased, without its
// query/fragment and without its trailing `/`s, so `"/v1/chat/completions/"`, `"/v1/chat/completions?api-version=1"` and
// `" /CHAT/COMPLETIONS "` all match. An array with no string entry (e.g. `[{ path: "/chat/completions" }]`) is a schema this
// filter cannot read, so it restricts nothing: dropping every model of such a router would empty the whole list.
export function supportsProtocolEndpoint(item: unknown, protocol: Protocol = DEFAULT_PROTOCOL): boolean {
  if (!isObj(item)) return false;
  const list = item.supported_endpoints;
  if (!Array.isArray(list) || list.length === 0) return true;
  const paths = list.filter((e): e is string => typeof e === "string");
  if (paths.length === 0) return true;
  const match = (path: string) => {
    const clean = path.trim().toLowerCase().split(/[?#]/, 1)[0]?.replace(/\/+$/, "") ?? "";
    if (protocol === "chat-completions") return clean.endsWith("/chat/completions");
    if (protocol === "responses") return clean.endsWith("/responses");
    if (protocol === "anthropic") return clean.endsWith("/messages");
    return (
      clean.endsWith("/generatecontent") ||
      clean.endsWith("/streamgeneratecontent") ||
      clean.endsWith(":generatecontent") ||
      clean.endsWith(":streamgeneratecontent")
    );
  };
  return paths.some(match);
}

// Backward-compatible name: chat-completions is the historical protocol this filter was written for.
export function supportsChatCompletions(item: unknown): boolean {
  return supportsProtocolEndpoint(item, "chat-completions");
}

const msgOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const MAX_PAGE_TIMER = 2 ** 31 - 1;
// The cursor is sent under its own name and the common aliases: Anthropic-style `last_id` routes read `after_id`,
// generic routers read `after`/`cursor`/`page`, and a test or a router that reads the field name itself still works.
const CURSOR_PARAMS: Record<string, string[]> = {
  last_id: ["last_id", "after_id", "after"],
  next_cursor: ["next_cursor", "cursor"],
  next_page: ["next_page", "page"],
};
const urlLike = (v: string) =>
  /^(?:https?:)?\/\//i.test(v) || v.startsWith("/") || v.startsWith("./") || v.startsWith("../") || v.startsWith("?");

const isDiscoveryErrorInfo = (v: unknown): v is DiscoveryErrorInfo =>
  isObj(v) &&
  typeof v.code === "string" &&
  typeof v.message === "string" &&
  typeof v.transient === "boolean" &&
  typeof v.authFailure === "boolean";

export type DiscoveryError = Error & {
  discovery: DiscoveryErrorInfo;
  status?: number;
  retryAfterMs?: number;
};

export function makeDiscoveryError(
  code: DiscoveryErrorCode,
  opts?: { status?: number; retryAfterMs?: number },
): DiscoveryError {
  let message: string;
  let transient = false;
  let authFailure = false;
  const status = opts?.status;
  const retryAfterMs = opts?.retryAfterMs;
  switch (code) {
    case "http": {
      const st = status ?? 0;
      if (st === 401 || st === 403) {
        message = `model discovery: HTTP ${st}; check key and auth header`;
        authFailure = true;
      } else if (st === 404) {
        message = "model discovery: HTTP 404; check API base path";
      } else if (st === 408 || st === 429 || (st >= 500 && st <= 599)) {
        message = `model discovery: HTTP ${st}`;
        transient = true;
      } else {
        message = `model discovery: HTTP ${st}`;
      }
      break;
    }
    case "timeout":
      message = "model discovery: timed out";
      transient = true;
      break;
    case "invalid_catalog":
      message = "model discovery: invalid catalog";
      transient = true;
      break;
    case "unsafe_destination":
      message = "model discovery: unsafe destination";
      break;
    case "connection_failed":
      message = "model discovery: connection failed";
      transient = true;
      break;
    case "no_compatible_models":
      message = "model discovery: no compatible models";
      break;
    case "retry_later":
      message = "model discovery: retry later";
      transient = true;
      break;
    case "aborted":
      message = "model discovery: aborted";
      break;
  }
  const info: DiscoveryErrorInfo = {
    code,
    message,
    ...(status !== undefined ? { status } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    transient,
    authFailure,
  };
  const err = new Error(message) as DiscoveryError;
  err.name = "DiscoveryError";
  err.discovery = info;
  if (status !== undefined) err.status = status;
  if (retryAfterMs !== undefined) err.retryAfterMs = retryAfterMs;
  return err;
}

export function isDiscoveryError(err: unknown): err is DiscoveryError {
  return err instanceof Error && isDiscoveryErrorInfo((err as { discovery?: unknown }).discovery);
}

export function classifyDiscoveryError(err: unknown): DiscoveryErrorInfo {
  if (isDiscoveryError(err)) return err.discovery;
  const msg = msgOf(err);
  if (/^aborted$/i.test(msg.trim())) return makeDiscoveryError("aborted").discovery;
  const httpMatch = /\bHTTP (\d{3})\b/.exec(msg);
  if (httpMatch) {
    const status = Number(httpMatch[1]);
    return makeDiscoveryError("http", { status }).discovery;
  }
  if (/timed out/i.test(msg)) return makeDiscoveryError("timeout").discovery;
  if (/cross-origin|redirect|different origin|escapes configured base path|invalid provider URL|unsafe/i.test(msg)) {
    return makeDiscoveryError("unsafe_destination").discovery;
  }
  if (/invalid JSON|no model list|has_more|pagination looped/i.test(msg)) {
    return makeDiscoveryError("invalid_catalog").discovery;
  }
  return makeDiscoveryError("connection_failed").discovery;
}

function nextPaginationUrl(
  url: string,
  page: any,
  protocol: Protocol,
  assertSameBase: (nextUrl: URL) => void,
): string | undefined {
  if (protocol === "gemini" && typeof page?.nextPageToken === "string" && page.nextPageToken !== "") {
    const token = page.nextPageToken;
    // A token is normally opaque, but the same guard as every other cursor applies if a router makes it URL-like: the
    // key must never follow it to another origin or outside the configured base path.
    if (urlLike(token)) assertSameBase(new URL(token, url));
    const u = new URL(url);
    u.searchParams.set("pageToken", token);
    const next = u.toString();
    if (next === url) throw new Error(`pagination looped at ${sanitizeUrlForError(url)}`);
    return next;
  }
  if (page?.has_more !== true) return undefined;
  const field = ["last_id", "next_cursor", "next_page"].find((k) => {
    const v = page?.[k];
    return (typeof v === "string" && v !== "") || typeof v === "number";
  });
  if (!field) throw new Error("has_more is true but there is no cursor (last_id, next_cursor or next_page)");
  const cursor = String(page[field]);
  let next: string;
  if (urlLike(cursor)) {
    const nextUrl = new URL(cursor, url);
    assertSameBase(nextUrl);
    next = nextUrl.toString();
  } else {
    const u = new URL(url);
    // A page carries ONE cursor family: the aliases of every family go first, or an old next_cursor would compete
    // with the newest last_id on the next page.
    for (const name of Object.values(CURSOR_PARAMS).flat()) u.searchParams.delete(name);
    for (const name of CURSOR_PARAMS[field]!) u.searchParams.set(name, cursor);
    next = u.toString();
  }
  if (next === url) throw new Error(`pagination looped at ${sanitizeUrlForError(url)}`);
  return next;
}

// One page of the list endpoint. The timeout covers the headers and the body; a user abort always wins over the timer.
async function modelsPage(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<any> {
  if (signal?.aborted) throw new Error("aborted");
  const timer = new AbortController();
  const t =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? setTimeout(() => timer.abort(), Math.min(timeoutMs, MAX_PAGE_TIMER))
      : undefined;
  try {
    const res = await fetchSameOrigin(url, {
      headers,
      signal: signal ? AbortSignal.any([signal, timer.signal]) : timer.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`HTTP ${res.status}: ${clip(body || res.statusText || "(no body)")}`);
    }
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`invalid JSON: ${clip(msgOf(e), 200)}`);
    }
  } catch (e) {
    if (signal?.aborted) throw new Error("aborted");
    if (timer.signal.aborted) throw new Error(`timed out after ${timeoutMs}ms`);
    throw e;
  } finally {
    clearTimeout(t);
  }
}

function modelListFromPage(page: any, protocol: Protocol): any[] | undefined {
  if (Array.isArray(page)) return page;
  if (!isObj(page)) return undefined;
  if (protocol === "gemini" && Array.isArray(page.models)) return page.models;
  if (Array.isArray(page.data)) return page.data;
  return undefined;
}

function isGeminiCompatible(item: any, protocol: Protocol): boolean {
  if (protocol !== "gemini") return true;
  if (!Array.isArray(item?.supportedGenerationMethods) || !item.supportedGenerationMethods.length) return true;
  if (
    item.supportedGenerationMethods.every((m: unknown) => typeof m === "string") &&
    !item.supportedGenerationMethods.includes("generateContent")
  )
    return false;
  return true;
}

// Every model the router lists that this protocol can use, in the router's order. No page or item count is capped: a router
// with 2,000 models returns 2,000. An item whose `supported_endpoints` excludes the protocol's endpoint is skipped
// (`supportsProtocolEndpoint`): `/model` never offers a model that would answer 400. Pagination follows `has_more: true`
// with `last_id`, `next_cursor` or `next_page` (or Gemini's `nextPageToken`) until the router says there is no more; a
// repeated URL/cursor is an error instead of a loop. Duplicates across pages keep their first place.
export async function listModels(
  cfg: {
    baseUrl: string;
    apiKey?: string;
    connectTimeoutMs?: number;
    idleTimeoutMs?: number;
    authHeader?: string;
    authScheme?: string;
    extraHeaders?: Record<string, string>;
  },
  signal?: AbortSignal,
  protocol: Protocol = DEFAULT_PROTOCOL,
): Promise<ModelInfo[]> {
  const timeoutMs = cfg.connectTimeoutMs ?? cfg.idleTimeoutMs ?? 30_000;
  // Anthropic's /v1/models requires its version header; a profile header of the same name still wins.
  const defaults: Record<string, string> = {
    Accept: "application/json",
    ...(protocol === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}),
  };
  const headers: Record<string, string> = buildAuthHeaders(cfg, defaults);
  const startUrl = modelsUrl(cfg.baseUrl);
  const redact = (s: string) => redactSecret(s, headerSecretsOf(headers, cfg.apiKey, startUrl)); // whatever header/URL carried it
  try {
    const models: ModelInfo[] = [];
    const seenIds = new Set<string>();
    const seenUrls = new Set<string>();
    const startUrlObj = new URL(startUrl);
    const baseOrigin = startUrlObj.origin;
    const basePrefix = startUrlObj.pathname.slice(0, startUrlObj.pathname.lastIndexOf("/") + 1);
    const assertSameBase = (nextUrl: URL) => {
      if ((nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") || nextUrl.origin !== baseOrigin) {
        throw new Error(`pagination URL points to a different origin: ${sanitizeUrlForError(nextUrl.toString())}`);
      }
      if (nextUrl.pathname !== startUrlObj.pathname && !nextUrl.pathname.startsWith(basePrefix)) {
        throw new Error(`pagination URL escapes configured base path: ${sanitizeUrlForError(nextUrl.toString())}`);
      }
    };
    let url: string | undefined = startUrl;
    while (url !== undefined) {
      if (seenUrls.has(url)) throw new Error(`pagination looped at ${sanitizeUrlForError(url)}`);
      seenUrls.add(url);
      const page = await modelsPage(url, headers, signal, timeoutMs);
      const data = modelListFromPage(page, protocol);
      if (!data) {
        throw new Error(
          protocol === "gemini"
            ? "response has no model list (expected { models: [...] }, { data: [...] } or an array)"
            : "response has no model list (expected { data: [...] } or an array)",
        );
      }
      for (const item of data) {
        const rawId =
          protocol === "gemini" && typeof item?.name === "string"
            ? item.name
            : typeof item?.id === "string"
              ? item.id
              : "";
        const id = protocol === "gemini" ? rawId.trim().replace(/^models\//, "") : rawId.trim();
        if (!id || seenIds.has(id)) continue;
        // Filtered BEFORE the id is marked seen: an endpoint-only entry never hides a usable model of the same id later.
        if (!supportsProtocolEndpoint(item, protocol)) continue;
        if (!isGeminiCompatible(item, protocol)) continue;
        seenIds.add(id);
        models.push({ id, ...parseModelMetadata(item, protocol, extractContextWindow) });
      }
      url = nextPaginationUrl(url, page, protocol, assertSameBase);
    }
    return models;
  } catch (e) {
    // Every failure is one line: an HTTP body may carry newlines, and the CLI prints this straight into the bar.
    throw new Error(redact(msgOf(e)).replace(/\s+/g, " ").trim());
  }
}

export type DiscoverModelsOptions = {
  signal?: AbortSignal;
  protocol?: Protocol;
  totalTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
};

// Strict discovery transport for the Custom wizard and opted-in live catalogs (R02/R03):
// - Validates HTTPS or loopback HTTP, no userinfo/fragments BEFORE any I/O
// - Refuses ALL redirects (301/302/303/307/308), including same-origin 303, with zero follow-up traffic
// - Refuses cross-origin, scheme/port-changing, userinfo/fragment, or path-escaping pagination cursors
// - Rejects 204, HTML/invalid JSON, missing list / error envelopes, wholly-invalid arrays, and incomplete paging
// - Carries typed HTTP status and parsed Retry-After delay from ANY failing page (never inferred from strings)
// - Skips control-bearing / unsafe model IDs (`isSafeModelId`)
// - Never includes raw headers, keys, queries, or response bodies in error messages
export async function discoverModels(
  cfg: {
    baseUrl: string;
    apiKey?: string;
    connectTimeoutMs?: number;
    idleTimeoutMs?: number;
    authHeader?: string;
    authScheme?: string;
    extraHeaders?: Record<string, string>;
  },
  opts: DiscoverModelsOptions = {},
): Promise<ModelInfo[]> {
  const protocol = opts.protocol ?? DEFAULT_PROTOCOL;
  const validated = validateDiscoveryUrl(cfg.baseUrl);
  if (!validated.ok) throw makeDiscoveryError("unsafe_destination");
  const signal = opts.signal;
  if (signal?.aborted) throw makeDiscoveryError("aborted");

  const pageTimeoutMs = cfg.connectTimeoutMs ?? cfg.idleTimeoutMs ?? 30_000;
  const totalTimeoutMs = opts.totalTimeoutMs ?? 60_000;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;

  const defaults: Record<string, string> = {
    Accept: "application/json",
    ...(protocol === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}),
  };
  const headers: Record<string, string> = buildAuthHeaders(cfg, defaults);
  const startUrl = validated.catalogUrl;
  const secrets = headerSecretsOf(headers, cfg.apiKey, startUrl);
  const startUrlObj = new URL(startUrl);
  const baseOrigin = startUrlObj.origin;
  const basePrefix = startUrlObj.pathname.slice(0, startUrlObj.pathname.lastIndexOf("/") + 1);

  const totalCtl = new AbortController();
  const totalTimer =
    totalTimeoutMs > 0 && Number.isFinite(totalTimeoutMs)
      ? setTimeout(() => totalCtl.abort(), Math.min(totalTimeoutMs, MAX_PAGE_TIMER))
      : undefined;
  const refreshSignal = signal ? AbortSignal.any([signal, totalCtl.signal]) : totalCtl.signal;

  const assertSameBase = (nextUrl: URL) => {
    if (
      (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") ||
      nextUrl.origin !== baseOrigin ||
      nextUrl.username ||
      nextUrl.password ||
      nextUrl.hash
    ) {
      throw makeDiscoveryError("unsafe_destination");
    }
    if (nextUrl.pathname !== startUrlObj.pathname && !nextUrl.pathname.startsWith(basePrefix)) {
      throw makeDiscoveryError("unsafe_destination");
    }
  };

  try {
    const models: ModelInfo[] = [];
    const seenIds = new Set<string>();
    const seenUrls = new Set<string>();
    let url: string | undefined = startUrl;
    while (url !== undefined) {
      if (signal?.aborted) throw makeDiscoveryError("aborted");
      if (totalCtl.signal.aborted) throw makeDiscoveryError("timeout");
      if (seenUrls.has(url)) throw makeDiscoveryError("invalid_catalog");
      seenUrls.add(url);

      const pageCtl = new AbortController();
      const pageTimer =
        pageTimeoutMs > 0 && Number.isFinite(pageTimeoutMs)
          ? setTimeout(() => pageCtl.abort(), Math.min(pageTimeoutMs, MAX_PAGE_TIMER))
          : undefined;
      let page: any;
      try {
        const res = await fetchImpl(url, {
          method: "GET",
          headers,
          redirect: "manual",
          signal: AbortSignal.any([refreshSignal, pageCtl.signal]),
        });
        if (REDIRECT_STATUSES.includes(res.status)) {
          res.body?.cancel().catch(() => {});
          throw makeDiscoveryError("unsafe_destination");
        }
        if (!res.ok) {
          const retryAfterMs = res.status === 429 ? parseRetryAfter(res.headers.get("retry-after"), now) : undefined;
          res.body?.cancel().catch(() => {});
          throw makeDiscoveryError("http", {
            status: res.status,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          });
        }
        if (res.status === 204) {
          res.body?.cancel().catch(() => {});
          throw makeDiscoveryError("invalid_catalog");
        }
        const text = await res.text();
        if (!text.trim()) throw makeDiscoveryError("invalid_catalog");
        try {
          page = JSON.parse(text);
        } catch {
          throw makeDiscoveryError("invalid_catalog");
        }
      } catch (e) {
        if (isDiscoveryError(e)) throw e;
        if (signal?.aborted) throw makeDiscoveryError("aborted");
        if (totalCtl.signal.aborted || pageCtl.signal.aborted) throw makeDiscoveryError("timeout");
        throw makeDiscoveryError("connection_failed");
      } finally {
        clearTimeout(pageTimer);
      }

      const data = modelListFromPage(page, protocol);
      if (!data) throw makeDiscoveryError("invalid_catalog");
      let sawValidRow = false;
      for (const item of data) {
        if (!isObj(item)) continue;
        const rawId =
          protocol === "gemini" && typeof item.name === "string"
            ? item.name
            : typeof item.id === "string"
              ? item.id
              : "";
        const id = protocol === "gemini" ? rawId.trim().replace(/^models\//, "") : rawId.trim();
        if (!id || !isSafeModelId(id)) continue;
        // A05: never display or persist a model ID that echoes a configured credential.
        if (secrets.some((s) => s.length >= 8 && (id.includes(s) || id.includes(encodeURIComponent(s))))) continue;
        sawValidRow = true;
        if (seenIds.has(id)) continue;
        if (!supportsProtocolEndpoint(item, protocol)) continue;
        if (!isGeminiCompatible(item, protocol)) continue;
        seenIds.add(id);
        const meta = parseModelMetadata(item, protocol, extractContextWindow);
        if (meta.displayName) {
          const cleanName = stripTerminalControls(redactSecret(meta.displayName, secrets));
          if (cleanName) meta.displayName = cleanName;
          else delete meta.displayName;
        }
        models.push({ id, ...meta });
      }
      if (data.length > 0 && !sawValidRow) throw makeDiscoveryError("invalid_catalog");

      try {
        url = nextPaginationUrl(url, page, protocol, assertSameBase);
      } catch (e) {
        if (isDiscoveryError(e)) throw e;
        throw makeDiscoveryError("invalid_catalog");
      }
    }
    return models;
  } catch (e) {
    if (isDiscoveryError(e)) throw e;
    if (signal?.aborted) throw makeDiscoveryError("aborted");
    if (totalCtl.signal.aborted) throw makeDiscoveryError("timeout");
    throw classifyDiscoveryError(e);
  } finally {
    clearTimeout(totalTimer);
  }
}

// Tool arguments are replayed by three native protocols that need a plain JSON object; empty or invalid JSON falls back
// to `{}` instead of crashing a request (an array or a scalar is not a tool input either).
export function parseToolArgs(args: string): Record<string, unknown> {
  try {
    const v = JSON.parse(args);
    return isObj(v) ? v : {};
  } catch {
    return {};
  }
}

// Every protocol synthesizes a missing tool id the same way; an empty id makes the next request get rejected. Dashes are
// dropped so the id stays under the limits OpenAI/Azure enforce.
export function finalizeToolCalls(calls: ToolCall[]): ToolCall[] {
  const tool_calls = calls.filter(Boolean);
  for (const c of tool_calls) c.id ||= `call_${crypto.randomUUID().replaceAll("-", "")}`;
  return tool_calls;
}

export function createProvider(
  cfg: ProviderConfig,
  opts?: { beforeSend?: (purpose: "turn" | "retry") => void },
): Provider {
  if (opts?.beforeSend) cfg.beforeSend = opts.beforeSend;
  return async function* (messages, tools, signal) {
    // A session may start without a model: it is chosen with /model, and a request before that must say so, not send "".
    if (!cfg.model.trim()) throw new Error("No model selected. Run /model to choose one.");
    // Read on EVERY request: /providers switches the protocol, the key, its header and the extra headers on the live cfg.
    const protocol = cfg.protocol ?? DEFAULT_PROTOCOL;
    cfg.beforeSend?.("turn");
    if (protocol === "anthropic") {
      yield* streamAnthropic(cfg, messages, tools, signal);
      return;
    }
    if (protocol === "responses") {
      yield* streamResponses(cfg, messages, tools, signal);
      return;
    }
    if (protocol === "gemini") {
      yield* streamGemini(cfg, messages, tools, signal);
      return;
    }
    yield* streamChatCompletions(cfg, messages, tools, signal);
  };
}

// The original OpenAI-compatible wire. Its behavior is intentionally unchanged when `protocol` is unset or
// `chat-completions`: the native endpoints are separate adapters, not a rewrite of this path.
async function* streamChatCompletions(
  cfg: ProviderConfig,
  messages: Message[],
  tools: ToolSchema[],
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  // Read on EVERY request: /providers switches the key, its header and the extra headers on the live cfg, and the next
  // request must carry them. A profile with no key sends no auth header at all (a local router). `Content-Type` is a default,
  // so an extra header of the same name replaces it whatever its case (two case-variant keys would reach the wire joined).
  const headers: Record<string, string> = buildAuthHeaders(cfg, { "Content-Type": "application/json" });
  // Read BOTH every request: the fragment must change the moment /thinking does, and the history rules depend on the
  // format. Anything bodyFor returns stays out of the body when the level is unset.
  const format = cfg.reasoningFormat ?? DEFAULT_FORMAT;
  const level = cfg.reasoningEffort;
  const hasTools = tools.length > 0;
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages: outboundMessages(messages, format, level, hasTools),
    ...(tools.length && { tools }), // some routers reject `tools: []`
    max_tokens: MAX_TOKENS,
    stream: true,
    stream_options: { include_usage: true },
  };
  applyExtraBody(body, cfg.extraBody);
  const thinking = bodyFor(format, level);
  if (thinking) {
    const merged: Record<string, unknown> = { ...thinking };
    if (level !== "none" && isObj(merged.reasoning) && isObj(body.reasoning)) {
      const baseReasoning =
        format === "openrouter" && "effort" in merged.reasoning
          ? (() => {
              const { max_tokens: _dropMax, enabled: _dropEnabled, ...rest } = body.reasoning;
              return rest;
            })()
          : body.reasoning;
      merged.reasoning = { ...baseReasoning, ...merged.reasoning };
    }
    Object.assign(body, merged);
  }
  if ((format === "deepseek" && level === "none") || (format === "openrouter" && level && level !== "default")) {
    delete body.reasoning_effort;
  }
  // Whether a placeholder is really in this body, for the 400 hint (tools alone insert nothing).
  const placeholder = insertsPlaceholder(messages, format, level, hasTools);
  // Any 400 can reach here, and its body usually does not name the field that was rejected (context overflow and a bad
  // tool schema answer 400 too). The hint names only what mte itself ADDED to this request, as a POSSIBLE cause; it
  // stays silent when nothing was added (level unset/`default` and no placeholder).
  const sseOpts = {
    url: completionsUrl(cfg.baseUrl),
    headers,
    body,
    signal,
    transport: transportOf(cfg),
    hint: reasoningHint(format, level, placeholder, hasTools) + extraSettingsHint(cfg.extraBody, cfg.extraHeaders),
    apiKey: cfg.apiKey,
    retry: retryOf(cfg),
  };
  let conn: Awaited<ReturnType<typeof openSse>>;
  try {
    conn = await openSse(sseOpts);
  } catch (err) {
    if (!isUnsupportedReasoningFieldError(err, body.reasoning !== undefined)) throw err;
    const stripped = stripReasoningStrings(body.messages as Message[]);
    if (!stripped.stripped) throw err;
    cfg.beforeSend?.("retry");
    conn = await openSse({ ...sseOpts, body: { ...body, messages: stripped.messages } });
  }
  const { idle, idleError, watch, idleMs, drainMs } = conn;

  let content = "";
  let reasoning = ""; // delta.reasoning (OpenRouter, vLLM)
  let reasoningContent = ""; // delta.reasoning_content (DeepSeek)
  let details: Detail[] | undefined; // set once the stream SENDS the array, so [] is echoed
  // Keep sparse wire indexes separate from output positions. A router may reuse an index for several calls.
  const slots = new Map<number, { active: ToolCall; calls: Map<string, ToolCall> }>();
  let latest = -1;
  let nextIndex = 0;
  let ended = false; // saw [DONE] or a finish_reason; otherwise the stream was cut off
  let finishReason: string | null = null; // last non-empty finish_reason; null if the router only sent [DONE]
  let usage: Usage | undefined; // latest valid usage chunk; usage-only chunks have no choices
  let sawData = false;
  let raw = ""; // non-SSE lines, kept for the error when the body isn't SSE at all
  for await (const line of lines(conn.body, () => watch(ended ? drainMs : idleMs), idle.signal)) {
    if (!line.startsWith("data:")) {
      // comments (`:`) and other SSE fields are framing, not a sign the body isn't SSE
      if (!sawData && !/^(:|event:|id:|retry:)/.test(line) && raw.length < 200) raw += line + "\n";
      continue;
    }
    const data = line.slice(5).trim();
    if (!data) continue;
    sawData = true;
    if (data === "[DONE]") {
      ended = true;
      break;
    }

    let chunk: any;
    try {
      chunk = JSON.parse(data);
    } catch {
      if (idle.signal.aborted) break; // the stall cut this last line short: not a router bug
      throw segmentedError([
        { text: "Bad JSON in stream: ", generated: false },
        ...clipSegments(conn.redactSegments(data), 200),
      ]);
    }
    if (chunk?.error)
      throw segmentedError([
        { text: "Provider error: ", generated: false },
        ...clipSegments(conn.redactSegments(JSON.stringify(chunk.error))),
      ]);

    // Usage arrives on its own chunk (choices: [], or no choices at all) AFTER finish_reason, so it is read before
    // the delta is looked at. Only finite non-negative numbers count; a bad field invalidates the whole chunk.
    const u = chunk?.usage;
    if (u !== null && typeof u === "object") {
      const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
      const prompt = finite(u.prompt_tokens) ? u.prompt_tokens : undefined;
      const completion = finite(u.completion_tokens) ? u.completion_tokens : undefined;
      if (prompt !== undefined && completion !== undefined) {
        const total = finite(u.total_tokens) ? u.total_tokens : undefined;
        const cached = finite(u.prompt_tokens_details?.cached_tokens)
          ? u.prompt_tokens_details.cached_tokens
          : finite(u.cache_read_input_tokens)
            ? u.cache_read_input_tokens
            : undefined;
        usage = {
          prompt_tokens: prompt,
          completion_tokens: completion,
          ...(total !== undefined && { total_tokens: total }),
          ...(cached !== undefined && { cached_tokens: cached }),
        };
      }
    }

    const choice = chunk?.choices?.[0]; // usage-only chunks have no choices
    if (typeof choice?.finish_reason === "string" && choice.finish_reason) {
      ended = true;
      finishReason = choice.finish_reason;
    }
    const delta = choice?.delta;
    if (!delta) continue;
    if (typeof delta.content === "string" && delta.content) {
      content += delta.content;
      yield { type: "text", delta: delta.content };
    }
    // Reasoning is accumulated verbatim for replay, and emitted separately for opt-in display with strict priority so
    // gateways that mirror the same text across multiple fields never duplicate it.
    if (typeof delta.reasoning_content === "string") reasoningContent += delta.reasoning_content;
    if (typeof delta.reasoning === "string") reasoning += delta.reasoning;
    if (Array.isArray(delta.reasoning_details)) mergeReasoningDetails((details ??= []), delta.reasoning_details); // a non-array is dropped whole: echoing it back makes some routes answer 500
    let displayReasoning = "";
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) {
      displayReasoning = delta.reasoning_content;
    } else if (typeof delta.reasoning === "string" && delta.reasoning) {
      displayReasoning = delta.reasoning;
    } else if (Array.isArray(delta.reasoning_details)) {
      const parts: string[] = [];
      for (const d of delta.reasoning_details) {
        if (!isObj(d)) continue;
        if (d.type === "reasoning.text" && typeof d.text === "string" && d.text) parts.push(d.text);
        else if (d.type === "reasoning.summary" && typeof d.summary === "string" && d.summary) parts.push(d.summary);
      }
      displayReasoning = parts.join("");
    }
    if (displayReasoning) yield { type: "reasoning", delta: displayReasoning };
    if (!Array.isArray(delta.tool_calls)) continue;
    for (const t of delta.tool_calls) {
      if (!isObj(t)) continue;
      const id = typeof t.id === "string" ? t.id : "";
      const fn = isObj(t.function) ? t.function : undefined;
      const name = typeof fn?.name === "string" ? fn.name : "";
      if (!id && !name && typeof fn?.arguments !== "string" && !isObj(t.extra_content)) continue;
      const rawIndex = typeof t.index === "string" && /^\d+$/.test(t.index) ? Number(t.index) : t.index;
      const indexed =
        typeof rawIndex === "number" && Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < 0xffffffff;
      let key = indexed ? rawIndex : latest;
      let slot = slots.get(key);
      // Without a usable index, extend the latest call unless the fragment starts a new one.
      if (!slot || (!indexed && id && (slot.active.id ? id !== slot.active.id : name && slot.active.function.name))) {
        if (!indexed) key = nextIndex;
        const call = emptyCall();
        slot = { active: call, calls: new Map([[id, call]]) };
        slots.set(key, slot);
        nextIndex = Math.max(nextIndex, key + 1);
      } else if (id && id !== slot.active.id) {
        // An id can arrive late for the first fragment, or select a different call at this same index.
        if (!slot.active.id) slot.calls.delete("");
        else slot.active = slot.calls.get(id) ?? emptyCall();
        slot.calls.set(id, slot.active);
      }
      latest = key;
      const call = slot.active;
      if (id) call.id = id;
      if (name) call.function.name = name; // routers repeat the name: overwrite
      if (typeof fn?.arguments === "string") call.function.arguments += fn.arguments;
      // recursive at every depth: a value already set is never replaced, a missing one is taken from a later fragment;
      // arrays are leaves, and neither input is mutated
      if (isObj(t.extra_content))
        call.extra_content = isObj(call.extra_content)
          ? mergeExtraContent(call.extra_content, t.extra_content)
          : { ...t.extra_content };
    }
  }

  // A stall after the finish_reason is a normal end (some routers never send [DONE] or close); before it, an error.
  if (!ended) {
    if (idle.signal.aborted) throw idleError(idleMs);
    if (sawData) throw new Error("Stream ended before [DONE] or a finish_reason (cut off)");
    const segs = conn.redactSegments(raw.trim()); // a non-SSE page may echo the key back
    const text = segmentsText(segs);
    throw text
      ? segmentedError([{ text: "Response is not an SSE stream: ", generated: false }, ...clipSegments(segs, 200)])
      : new Error("Stream closed with no data");
  }

  const calls = [...slots].sort(([a], [b]) => a - b).flatMap(([, slot]) => [...slot.calls.values()]);
  const tool_calls = finalizeToolCalls(calls);
  if (finishReason === "stop" && tool_calls.length > 0) finishReason = "tool_calls";
  // An empty string is not carried: the route rejects it in some places and it carries no information. `reasoning_details`
  // is the exception: when the stream sent the field, `[]` must be echoed (DeepSeek V4 thinking does this), so the array
  // is renumbered and kept even when empty.
  yield {
    type: "done",
    message: {
      role: "assistant",
      content: content || (tool_calls.length ? null : ""),
      ...(tool_calls.length && { tool_calls }),
      ...(reasoningContent && { reasoning_content: reasoningContent }),
      ...(reasoning && { reasoning }),
      ...(details && { reasoning_details: renumberDetails(details) }),
    },
    finishReason,
    ...(usage && { usage }),
  };
}
