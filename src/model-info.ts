// Pure model metadata parsing, discovery URL validation, effort option helpers, and display formatting.
// See docs/plan-flex-providers.md. Imports only from reasoning.ts and providers.ts (no I/O, no global state).
import { DEFAULT_PROTOCOL, isValidProviderName, type Protocol } from "./providers.ts";
import { EFFORTS, type Effort, isObj, LEVELS, type Level } from "./reasoning.ts";

export type ModelInfo = {
  id: string;
  ownedBy?: string;
  contextWindow?: number;
  displayName?: string;
  maxOutputTokens?: number;
  thinking?: boolean;
  reasoningEfforts?: Level[];
  maxReasoningEffort?: Level;
  maxReasoningTokens?: number;
};

export type DiscoveryErrorCode =
  | "http"
  | "timeout"
  | "invalid_catalog"
  | "unsafe_destination"
  | "connection_failed"
  | "no_compatible_models"
  | "retry_later"
  | "aborted";

export type DiscoveryErrorInfo = {
  code: DiscoveryErrorCode;
  message: string;
  status?: number;
  retryAfterMs?: number;
  transient: boolean;
  authFailure: boolean;
};

const LEVEL_SET: ReadonlySet<string> = new Set(LEVELS);
const isLevel = (v: unknown): v is Level => typeof v === "string" && LEVEL_SET.has(v);
const isPositiveSafeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;

// Strip OSC, CSI, 2-byte ESC, C0/C1 controls, Unicode line/paragraph separators, bidi/format controls, and braille blank.
// Collapse whitespace runs to a single space and trim.
const TERMINAL_CONTROL_RE =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|[\x00-\x1f\x7f-\x9f]|[\p{Zl}\p{Zp}]|[\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c\u2800]/gu;

export function stripTerminalControls(s: string): string {
  return s.replace(TERMINAL_CONTROL_RE, " ").replace(/\s+/g, " ").trim();
}

const UNSAFE_ID_RE =
  /[\x00-\x1f\x7f-\x9f\x1b\p{Zl}\p{Zp}\u200e\u200f\u202a-\u202e\u2066-\u2069\u061c\u2800\p{Default_Ignorable_Code_Point}]/u;

export function isSafeModelId(id: string): boolean {
  if (!id || id === "__proto__") return false;
  return !UNSAFE_ID_RE.test(id);
}

export function validateManualModelId(raw: string): { id?: string; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { error: "model ID is required" };
  if (!isSafeModelId(trimmed)) return { error: "invalid model ID" };
  return { id: trimmed };
}

export const INVALID_PROVIDER_URL_MESSAGE = "invalid provider URL: use HTTPS or loopback HTTP";

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
}

export function originOf(urlStr: string): string | undefined {
  const u = URL.parse(urlStr);
  return u ? u.origin : undefined;
}

export function stripUrlQuery(urlStr: string): string {
  const u = URL.parse(urlStr);
  if (!u) return stripTerminalControls(urlStr);
  const path = u.pathname === "/" && !urlStr.replace(/^[a-z]+:\/\/[^/?#]+/i, "").startsWith("/") ? "" : u.pathname;
  return `${u.origin}${path}`;
}

const RECOGNIZED_ENDPOINTS = ["/chat/completions", "/responses", "/messages", "/models"] as const;

export type DiscoveryUrlResult =
  | {
      ok: true;
      baseUrl: string;
      catalogUrl: string;
      host: string;
      catalogPath: string;
      origin: string;
      strippedEndpoint?: (typeof RECOGNIZED_ENDPOINTS)[number];
    }
  | { ok: false; error: string };

// Validate a custom provider URL for discovery:
// - HTTPS anywhere, or HTTP only on exact loopback (localhost, 127.0.0.1, [::1])
// - No userinfo, no fragment, no relative URL, no unsupported scheme
// - Strip trailing slashes and AT MOST ONE recognized endpoint suffix
// - Preserve base path and verbatim query string (no speculative /v1 insertion)
export function validateDiscoveryUrl(raw: string): DiscoveryUrlResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: INVALID_PROVIDER_URL_MESSAGE };
  if (trimmed.includes("#")) return { ok: false, error: INVALID_PROVIDER_URL_MESSAGE };
  // Catch empty userinfo forms like `https://@host` or `https://:@host` that URL.username/password normalize away.
  const authMatch = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(trimmed);
  if (!authMatch || authMatch[1]!.includes("@")) {
    return { ok: false, error: INVALID_PROVIDER_URL_MESSAGE };
  }
  const u = URL.parse(trimmed);
  if (!u) return { ok: false, error: INVALID_PROVIDER_URL_MESSAGE };
  if (u.username || u.password || u.hash) {
    return { ok: false, error: INVALID_PROVIDER_URL_MESSAGE };
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    return { ok: false, error: INVALID_PROVIDER_URL_MESSAGE };
  }
  if (u.protocol === "http:" && !isLoopbackHost(u.hostname)) {
    return { ok: false, error: INVALID_PROVIDER_URL_MESSAGE };
  }

  let path = u.pathname.replace(/\/+$/, "");
  const lowerPath = path.toLowerCase();
  let strippedEndpoint: (typeof RECOGNIZED_ENDPOINTS)[number] | undefined;
  for (const endpoint of RECOGNIZED_ENDPOINTS) {
    if (lowerPath.endsWith(endpoint)) {
      strippedEndpoint = endpoint;
      path = path.slice(0, -endpoint.length).replace(/\/+$/, "");
      break;
    }
  }
  const normalizedBasePath = path ? (path.startsWith("/") ? path : `/${path}`) : "";
  const catalogPath = `${normalizedBasePath}/models`;
  const search = u.search; // preserved verbatim, no double-decoding
  const baseUrl = `${u.origin}${normalizedBasePath}${search}`;
  const catalogUrl = `${u.origin}${catalogPath}${search}`;
  return {
    ok: true,
    baseUrl,
    catalogUrl,
    host: u.host,
    catalogPath,
    origin: u.origin,
    ...(strippedEndpoint ? { strippedEndpoint } : {}),
  };
}

export function suggestProfileName(urlStr: string, existingNames: Iterable<string>): string {
  const taken = new Set<string>();
  for (const name of existingNames) taken.add(name.toLowerCase());
  const parsed = URL.parse(urlStr);
  let raw = (parsed?.hostname ?? "").toLowerCase();
  if (raw.startsWith("[") && raw.endsWith("]")) raw = raw.slice(1, -1);
  if (raw.startsWith("www.")) raw = raw.slice(4);
  raw = raw
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-._]+$/, "");
  let base = raw || "custom";
  if (base.length > 48) base = base.slice(0, 48).replace(/[-._]+$/, "") || "custom";
  if (!isValidProviderName(base)) base = "custom";
  if (!taken.has(base)) return base;
  for (let n = 2; n < 10_000; n++) {
    const suffix = `-${n}`;
    const trimmedBase = base.slice(0, 48 - suffix.length).replace(/[-._]+$/, "") || "c";
    const candidate = `${trimmedBase}${suffix}`;
    if (!taken.has(candidate) && isValidProviderName(candidate)) return candidate;
  }
  return `custom-${Date.now().toString(36).slice(-6)}`;
}

const highestLevel = (levels: readonly Level[]): Level | undefined => {
  let bestIdx = -1;
  for (const lv of levels) {
    const idx = LEVELS.indexOf(lv);
    if (idx > bestIdx) bestIdx = idx;
  }
  return bestIdx >= 0 ? LEVELS[bestIdx] : undefined;
};

const firstPositiveSafeInt = (values: readonly unknown[]): number | undefined => {
  for (const v of values) if (isPositiveSafeInt(v)) return v;
  return undefined;
};

const firstBoolean = (values: readonly unknown[]): boolean | undefined => {
  for (const v of values) if (typeof v === "boolean") return v;
  return undefined;
};

const firstCleanString = (values: readonly unknown[]): string | undefined => {
  for (const v of values) {
    if (typeof v !== "string") continue;
    const cleaned = stripTerminalControls(v);
    if (cleaned) return cleaned;
  }
  return undefined;
};

// Parse extended catalog metadata for one model item in priority order.
// Never derives output/reasoning limits from contextWindow; ignores malformed fields individually.
export function parseModelMetadata(
  item: unknown,
  protocol: Protocol,
  extractContextWindow: (raw: unknown) => number | undefined,
): Omit<ModelInfo, "id"> {
  if (!isObj(item)) return {};
  const ownedBy = typeof item.owned_by === "string" && item.owned_by ? item.owned_by : undefined;
  const contextWindow = extractContextWindow(item);
  const displayName = firstCleanString(
    protocol === "gemini" ? [item.display_name, item.displayName] : [item.display_name, item.displayName, item.name],
  );
  const maxOutputTokens = firstPositiveSafeInt([
    item.max_output_tokens,
    item.outputTokenLimit,
    isObj(item.top_provider) ? item.top_provider.max_completion_tokens : undefined,
  ]);
  const explicitThinking = firstBoolean([
    item.supports_reasoning,
    item.supports_thinking,
    isObj(item.capabilities) ? item.capabilities.thinking : undefined,
  ]);

  // Explicit false suppresses all reasoning details.
  if (explicitThinking === false) {
    return {
      ...(ownedBy && { ownedBy }),
      ...(contextWindow !== undefined && { contextWindow }),
      ...(displayName && { displayName }),
      ...(maxOutputTokens !== undefined && { maxOutputTokens }),
      thinking: false,
    };
  }

  const maxReasoningTokens = firstPositiveSafeInt([
    item.max_reasoning_tokens,
    isObj(item.reasoning) ? item.reasoning.max_tokens : undefined,
  ]);

  const rawEfforts =
    Array.isArray(item.supported_reasoning_efforts) && item.supported_reasoning_efforts.length > 0
      ? item.supported_reasoning_efforts
      : Array.isArray(item.reasoning_efforts) && item.reasoning_efforts.length > 0
        ? item.reasoning_efforts
        : undefined;

  const explicitMax = isLevel(item.max_reasoning_effort) ? item.max_reasoning_effort : undefined;

  let reasoningEfforts: Level[] | undefined;
  let maxReasoningEffort: Level | undefined;
  let hasPositiveEffortEvidence = false;

  if (rawEfforts) {
    let complete = true;
    const deduped: Level[] = [];
    const seen = new Set<Level>();
    for (const entry of rawEfforts) {
      if (!isLevel(entry)) {
        complete = false;
        continue;
      }
      if (entry !== "none") hasPositiveEffortEvidence = true;
      if (!seen.has(entry)) {
        seen.add(entry);
        deduped.push(entry);
      }
    }
    if (complete && deduped.length > 0) {
      const derivedMax = highestLevel(deduped);
      if (explicitMax !== undefined && (!seen.has(explicitMax) || explicitMax !== derivedMax)) {
        // Explicit maximum conflicts with enumerated list: mark both unknown.
        reasoningEfforts = undefined;
        maxReasoningEffort = undefined;
      } else {
        reasoningEfforts = deduped;
        maxReasoningEffort = explicitMax ?? derivedMax;
      }
    } else {
      // Incomplete list: never restrict choices or derive a maximum from it.
      reasoningEfforts = undefined;
      maxReasoningEffort = explicitMax;
    }
  } else {
    maxReasoningEffort = explicitMax;
  }

  if (explicitMax && explicitMax !== "none") hasPositiveEffortEvidence = true;

  const hasSupportedReasoningParam =
    Array.isArray(item.supported_parameters) &&
    item.supported_parameters.some((p) => p === "reasoning" || p === "reasoning_effort");

  const thinking: boolean | undefined =
    explicitThinking === true
      ? true
      : hasPositiveEffortEvidence || maxReasoningTokens !== undefined || hasSupportedReasoningParam
        ? true
        : undefined;

  return {
    ...(ownedBy && { ownedBy }),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(displayName && { displayName }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
    ...(thinking !== undefined && { thinking }),
    ...(reasoningEfforts && { reasoningEfforts }),
    ...(maxReasoningEffort && { maxReasoningEffort }),
    ...(maxReasoningTokens !== undefined && { maxReasoningTokens }),
  };
}

export type EffortOptions = {
  options: Effort[];
  advertised: Level[];
  unavailable: Level[];
  restricted: boolean;
  thinkingDisabled: boolean;
  complete: boolean;
};

// Whether the active protocol adapter can send this level EXACTLY without silently substituting another wire value (R01).
// - anthropic adapter maps minimal -> low and xhigh -> max (src/adapters/anthropic.ts)
// - gemini adapter maps xhigh/max -> HIGH (src/adapters/gemini.ts)
export function isRepresentableEffort(protocol: Protocol, level: Level): boolean {
  if (protocol === "anthropic") return level !== "minimal" && level !== "xhigh";
  if (protocol === "gemini") return level !== "xhigh" && level !== "max";
  return true;
}

// Single source of truth for /thinking picker, Ctrl+T cycling, and formatThinking when model capabilities are known.
export function effortOptionsFor(model?: ModelInfo, protocol: Protocol = DEFAULT_PROTOCOL): EffortOptions {
  if (model?.thinking === false) {
    return {
      options: ["default"],
      advertised: [],
      unavailable: [],
      restricted: true,
      thinkingDisabled: true,
      complete: true,
    };
  }
  if (model?.reasoningEfforts && model.reasoningEfforts.length > 0) {
    const advertised = [...model.reasoningEfforts];
    const representable: Effort[] = [];
    const unavailable: Level[] = [];
    for (const lv of advertised) {
      if (isRepresentableEffort(protocol, lv)) representable.push(lv);
      else unavailable.push(lv);
    }
    return {
      options: [...representable, "default"],
      advertised,
      unavailable,
      restricted: true,
      thinkingDisabled: false,
      complete: true,
    };
  }
  return {
    options: [...EFFORTS],
    advertised: [],
    unavailable: [],
    restricted: false,
    thinkingDisabled: false,
    complete: false,
  };
}

export function nextEffortFor(current: Effort, model?: ModelInfo, protocol: Protocol = DEFAULT_PROTOCOL): Effort {
  const { options } = effortOptionsFor(model, protocol);
  const idx = options.indexOf(current);
  if (idx < 0) return "default";
  return options[(idx + 1) % options.length]!;
}

export function effortWarningFor(level: Effort, model?: ModelInfo): string | undefined {
  if (!model || level === "default") return undefined;
  if (model.thinking === false) {
    return `reasoning effort ${level} is not advertised for ${model.id}`;
  }
  if (model.reasoningEfforts && model.reasoningEfforts.length > 0 && !model.reasoningEfforts.includes(level)) {
    return `reasoning effort ${level} is not advertised for ${model.id}`;
  }
  return undefined;
}

// Human-readable mapping note where native wire values differ from the XLR level label.
export function nativeMappedEffortLabel(protocol: Protocol, level: Effort): string | undefined {
  if (level === "default") return undefined;
  if (protocol === "anthropic") {
    if (level === "minimal") return "sends low";
    if (level === "xhigh") return "sends max";
    return undefined;
  }
  if (protocol === "gemini") {
    if (level === "none") return "sends thinkingBudget 0";
    if (level === "xhigh" || level === "max") return "sends HIGH";
    return undefined;
  }
  return undefined;
}

export function formatModelHeading(m: ModelInfo): string {
  const id = stripTerminalControls(m.id) || m.id;
  const name = m.displayName ? stripTerminalControls(m.displayName) : "";
  if (name && name !== id) return `${name} (${id})`;
  return id;
}

export function formatModelDetails(m: ModelInfo): string {
  const ctx = m.contextWindow !== undefined ? String(m.contextWindow) : "unknown";
  const out = m.maxOutputTokens !== undefined ? String(m.maxOutputTokens) : "unknown";
  const thinking = m.thinking === true ? "yes" : m.thinking === false ? "no" : "unknown";
  const effort = m.reasoningEfforts && m.reasoningEfforts.length > 0 ? m.reasoningEfforts.join(", ") : "unknown";
  const max = m.maxReasoningEffort ?? "unknown";
  const tokens = m.maxReasoningTokens !== undefined ? String(m.maxReasoningTokens) : "unknown";
  return `${formatModelHeading(m)} | context ${ctx} | output ${out} | thinking ${thinking} | effort ${effort} | max ${max} | reasoning tokens ${tokens}`;
}
