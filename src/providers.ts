// Provider profiles: the on-disk store, the built-in presets, validation and the auth-header builder.
// See docs/plan-providers.md and docs/architecture.md §1/§8. Pure except the two file functions at the bottom.
import { chmodSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Format, isFormat } from "./reasoning.ts";

// The wire protocol one profile speaks. It is FIXED per profile: no per-model auto-routing, no model-name guessing.
// `chat-completions` is the historical default, so a store written before this field existed loads unchanged.
export const PROTOCOLS = ["chat-completions", "responses", "anthropic", "gemini"] as const;
export type Protocol = (typeof PROTOCOLS)[number];
export const DEFAULT_PROTOCOL: Protocol = "chat-completions";
export const isProtocol = (s: string): s is Protocol => (PROTOCOLS as readonly string[]).includes(s);

export type ProviderProfile = {
  name: string; // /^[a-z0-9][a-z0-9._-]{0,47}$/
  baseUrl: string; // http(s) URL, subpaths and query strings preserved
  apiKey: string; // opaque: "" for a local router; no prefix assumption (sk-, cmd_, a JWT, base64 with +/= ...)
  protocol?: Protocol; // wire protocol; default "chat-completions"
  authHeader?: string; // default "Authorization" (e.g. x-api-key, api-key)
  authScheme?: string; // default "Bearer" when authHeader is Authorization, "" otherwise
  headers?: Record<string, string>; // extra HTTP headers (gateway/version/referer headers)
  extraBody?: Record<string, unknown>; // extra top-level request-body keys; null deletes a default key
  reasoningFormat: Format; // still persisted for schema v1; unused on the wire by native protocols
  model?: string; // optional per-provider default model
  autoDiscover?: boolean; // opt-in per-key live catalog refresh for interactive sessions
};

export type ProvidersStore = { version: 1; active: string | null; providers: ProviderProfile[] };

export type Preset = {
  name: string;
  baseUrl: string;
  reasoningFormat: Format;
  requiresKey: boolean;
  protocol?: Protocol;
  authHeader?: string;
  authScheme?: string;
  headers?: Record<string, string>;
};

// The routers xlr knows by name. `requiresKey: false` is a local router: an empty key is normal, not a mistake.
export const PROVIDER_PRESETS: readonly Preset[] = [
  {
    name: "commandcode",
    baseUrl: "https://api.commandcode.ai/provider/v1/chat/completions",
    reasoningFormat: "openai",
    requiresKey: true,
  },
  { name: "openai", baseUrl: "https://api.openai.com/v1", reasoningFormat: "openai", requiresKey: true },
  { name: "openrouter", baseUrl: "https://openrouter.ai/api/v1", reasoningFormat: "openrouter", requiresKey: true },
  { name: "deepseek", baseUrl: "https://api.deepseek.com/v1", reasoningFormat: "deepseek", requiresKey: true },
  {
    name: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    reasoningFormat: "openai",
    requiresKey: true,
  },
  { name: "groq", baseUrl: "https://api.groq.com/openai/v1", reasoningFormat: "openai", requiresKey: true },
  { name: "ollama", baseUrl: "http://localhost:11434/v1", reasoningFormat: "openai", requiresKey: false },
  { name: "lmstudio", baseUrl: "http://localhost:1234/v1", reasoningFormat: "openai", requiresKey: false },
  // Native protocols: the key travels in the provider's own header, never in the URL.
  {
    name: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    reasoningFormat: "openai",
    requiresKey: true,
    protocol: "anthropic",
    authHeader: "x-api-key",
    authScheme: "",
    headers: { "anthropic-version": "2023-06-01" },
  },
  {
    name: "openai-responses",
    baseUrl: "https://api.openai.com/v1",
    reasoningFormat: "openai",
    requiresKey: true,
    protocol: "responses",
  },
  {
    name: "gemini-native",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    reasoningFormat: "openai",
    requiresKey: true,
    protocol: "gemini",
    authHeader: "x-goog-api-key",
    authScheme: "",
  },
];

export const presetByName = (name: string): Preset | undefined => PROVIDER_PRESETS.find((p) => p.name === name);

// The protocol a profile really speaks: a missing field (an older store) is the chat-completions default.
export const protocolOf = (p: { protocol?: Protocol }): Protocol => p.protocol ?? DEFAULT_PROTOCOL;

export const emptyStore = (): ProvidersStore => ({ version: 1, active: null, providers: [] });

export function providersPath(home = homedir()): string {
  return join(home, ".xlr", "providers.json");
}

const NAME = /^[a-z0-9][a-z0-9._-]{0,47}$/;
export const isValidProviderName = (name: string): boolean => NAME.test(name);

// A key or a header value that Bun's Headers can transmit: printable ASCII plus tab. CR and LF are refused (header injection),
// and so is anything else (a non-ASCII key a router would receive mangled). Nothing about the key's PREFIX is assumed.
export const TRANSMITTABLE = /^[\x09\x20-\x7e]*$/;
export const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/; // RFC 9110 token
export const FORBIDDEN_HEADERS = new Set([
  "content-length",
  "transfer-encoding",
  "host",
  "connection",
  "keep-alive",
  "te",
  "upgrade",
  "proxy-authorization",
  "cookie",
]); // Bun's fetch or HTTP framing/origin security owns these; user/extra headers must not override them
// `__proto__` is a valid RFC 9110 token, but assigning that own key sets the object's prototype instead of a header. The
// profile validator and `parseExtraHeaders` must refuse it for the same reason.
const isHeaderName = (s: string) => HEADER_NAME.test(s) && s !== "__proto__" && !FORBIDDEN_HEADERS.has(s.toLowerCase());

const httpUrl = (s: string) => {
  const u = URL.parse(s);
  return u !== null && (u.protocol === "http:" || u.protocol === "https:");
};

// The request keys xlr owns: an extra body cannot replace them, so a router-specific tweak never changes the protocol xlr
// speaks or overwrites its system prompt / history. Exported as arrays (the style of FORMATS/EFFORTS) with a `has` helper.
// They live here, beside the profile validator that uses them, so the dependency stays one-way (`provider.ts -> providers.ts`);
// `provider.ts` re-exports `OWNED_BODY`, `ownedBodyFor` and `validateExtraBody`.
const OWNED_BODY_NAMES = ["model", "messages", "tools", "stream"] as const;
const makeOwned = (names: readonly string[]): readonly string[] & { has(key: string): boolean } =>
  Object.assign([...names], { has: (key: string) => names.includes(key) });
export const OWNED_BODY = makeOwned(OWNED_BODY_NAMES);
const OWNED_BY_PROTOCOL: Record<Protocol, readonly string[] & { has(key: string): boolean }> = {
  "chat-completions": OWNED_BODY,
  anthropic: makeOwned([...OWNED_BODY_NAMES, "system"]),
  responses: makeOwned([...OWNED_BODY_NAMES, "input", "store", "instructions"]),
  gemini: makeOwned([...OWNED_BODY_NAMES, "contents", "systemInstruction", "system_instruction"]),
};
export const ownedBodyFor = (protocol?: Protocol): readonly string[] & { has(key: string): boolean } =>
  OWNED_BY_PROTOCOL[protocol ?? DEFAULT_PROTOCOL];

// A body override is a top-level JSON object. `null` is a real value (it deletes that key), so only an EMPTY object is dropped.
// A literal `{ __proto__: ... }` changes the prototype instead of creating an own key; rejecting a non-plain prototype is
// what catches that form, while JSON.parse (which creates an own `__proto__` key) is caught by the key walk below.
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

// Names only in the error: a value may carry a key or a prompt fragment that must not reach the terminal.
export function validateExtraBody(
  value: unknown,
  label = "EXTRA_BODY",
  protocol?: Protocol,
  opts?: { safeErrors?: boolean },
): string | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) return `${label} must be a JSON object`;
  const owned = ownedBodyFor(protocol);
  const safe = opts?.safeErrors === true;
  for (const k of Object.keys(value)) {
    const shown = JSON.stringify(k); // quoted and escaped, so a control character cannot split the one-line error
    if (k === "__proto__" || k === "")
      return safe ? `${label} key is not allowed` : `${label} key ${shown} is not allowed`;
    if (owned.has(k))
      return safe
        ? `${label} cannot set an xlr-owned key: xlr sets it on every request`
        : `${label} cannot set ${shown}: xlr sets it on every request`;
  }
  return undefined;
}

// A name as ONE line: JSON escapes every control character, so a newline or ANSI sequence in a hand-edited key cannot break
// the line or reach the terminal raw. Values are never shown this way, only key/header names.
export const shownName = (name: string) => JSON.stringify(name).slice(1, -1);

// One line naming the first bad field, or undefined when the profile is usable. Never includes the apiKey in the message.
export function validateProfile(p: ProviderProfile, opts?: { safeErrors?: boolean }): string | undefined {
  const safe = opts?.safeErrors === true;
  if (typeof p?.name !== "string" || !isValidProviderName(p.name)) {
    return safe
      ? "invalid provider name (lowercase letters, digits, dot, dash, underscore; max 48)"
      : `invalid provider name "${String(p?.name ?? "")}" (lowercase letters, digits, dot, dash, underscore; max 48)`;
  }
  // Never echo the URL: userinfo or a query parameter may carry a credential (plan-print-redaction-completion).
  if (typeof p.baseUrl !== "string" || !httpUrl(p.baseUrl))
    return "invalid baseUrl (must be an http:// or https:// URL)";
  if (typeof p.apiKey !== "string") return "invalid apiKey (must be a string)";
  if (!TRANSMITTABLE.test(p.apiKey))
    return "invalid apiKey (contains CR, LF or a non-ASCII character; a header cannot carry it)";
  if (p.protocol !== undefined && (typeof p.protocol !== "string" || !isProtocol(p.protocol))) {
    return safe
      ? "invalid protocol (use chat-completions, responses, anthropic or gemini)"
      : `invalid protocol "${String(p.protocol)}" (use chat-completions, responses, anthropic or gemini)`;
  }
  if (p.authHeader !== undefined && (typeof p.authHeader !== "string" || !isHeaderName(p.authHeader))) {
    return safe
      ? 'invalid authHeader (must be a valid HTTP header name, not Content-Length, Transfer-Encoding or "__proto__")'
      : `invalid authHeader "${String(p.authHeader)}" (must be a valid HTTP header name, not Content-Length, Transfer-Encoding or "__proto__")`;
  }
  if (p.authScheme !== undefined && (typeof p.authScheme !== "string" || !TRANSMITTABLE.test(p.authScheme))) {
    return "invalid authScheme (must be plain ASCII without CR or LF)";
  }
  if (p.headers !== undefined) {
    if (typeof p.headers !== "object" || p.headers === null || Array.isArray(p.headers))
      return "invalid headers (must be an object of header names to values)";
    const seen = new Set<string>();
    for (const [k, v] of Object.entries(p.headers)) {
      if (!isHeaderName(k))
        return safe
          ? 'invalid header name (not Content-Length, Transfer-Encoding or "__proto__")'
          : `invalid header name "${k}" (not Content-Length, Transfer-Encoding or "__proto__")`;
      const lower = k.toLowerCase();
      if (seen.has(lower))
        return safe
          ? "duplicate header (header names are case-insensitive)"
          : `duplicate header "${k}" (header names are case-insensitive)`;
      seen.add(lower);
      if (typeof v !== "string" || !TRANSMITTABLE.test(v))
        return safe
          ? "invalid header value (must be plain ASCII without CR or LF)"
          : `invalid value for header "${k}" (must be plain ASCII without CR or LF)`;
    }
  }
  if (p.extraBody !== undefined) {
    const err = validateExtraBody(p.extraBody, "extraBody", p.protocol, opts);
    if (err) return err;
  }
  if (typeof p.reasoningFormat !== "string" || !isFormat(p.reasoningFormat)) {
    return safe
      ? "invalid reasoningFormat (use openai, deepseek or openrouter)"
      : `invalid reasoningFormat "${String(p.reasoningFormat)}" (use openai, deepseek or openrouter)`;
  }
  if (p.model !== undefined && (typeof p.model !== "string" || /[\r\n]/.test(p.model)))
    return "invalid model (must be one line)";
  if (p.autoDiscover !== undefined && typeof p.autoDiscover !== "boolean") return "autoDiscover must be a boolean";
  return undefined;
}

// The scheme the profile really sends: an explicit authScheme wins; otherwise only the default Authorization header is a
// bearer token. `x-api-key` with an implicit "Bearer " would send the wrong thing to every Anthropic-style gateway.
export const effectiveScheme = (header: string, scheme?: string) =>
  scheme !== undefined ? scheme : header.toLowerCase() === "authorization" ? "Bearer" : "";

export type AuthCfg = {
  apiKey?: string;
  authHeader?: string;
  authScheme?: string;
  headers?: Record<string, string>; // the profile's extra headers
  extraHeaders?: Record<string, string>; // cfg-level extras (they win over the profile's)
};

// Case-insensitive set: an extra header replaces one of the same name, and the auth header replaces any extra of its name, so
// the key always travels where the profile says it does. `defaults` (the request's own `Content-Type`/`Accept`) go in first, so an
// extra header replaces one of them whatever its case: two keys that differ only by case would reach the wire joined. Neither
// input object is mutated.
export function buildAuthHeaders(cfg: AuthCfg, defaults?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const put = (name: string, value: string) => {
    const lower = name.toLowerCase();
    for (const k of Object.keys(out)) if (k.toLowerCase() === lower) delete out[k];
    out[name] = value;
  };
  for (const [k, v] of Object.entries(defaults ?? {})) put(k, v);
  for (const [k, v] of Object.entries(cfg.headers ?? {})) put(k, v);
  for (const [k, v] of Object.entries(cfg.extraHeaders ?? {})) put(k, v);
  const key = cfg.apiKey ?? "";
  if (key) {
    const header = cfg.authHeader?.trim() || "Authorization";
    const scheme = effectiveScheme(header, cfg.authScheme);
    put(header, scheme ? `${scheme} ${key}` : key);
  }
  return out;
}

// What the UI may show of a key. The full key is never printed anywhere: the first and last 4 characters only.
export function maskApiKey(key: string): string {
  if (!key) return "(none)";
  if (key.length <= 8) return "••••";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

// The host a profile talks to: one line, never the path or a query string that could carry a secret.
export function hostOf(baseUrl: string): string {
  return URL.parse(baseUrl)?.host ?? baseUrl;
}

export type LoadedProviders = { store: ProvidersStore; exists: boolean; warning?: string };

// A missing file is an empty store, not an error (first run). A corrupt or invalid file is ONE line naming the path: it is never
// silently replaced, or a typo in a hand-made file would delete every profile.
export async function loadProviders(filePath: string, opts?: { safeErrors?: boolean }): Promise<LoadedProviders> {
  const fail = (why: string) => new Error(`${filePath}: ${why}`);
  const safe = opts?.safeErrors === true;
  const file = Bun.file(filePath);
  let text: string;
  try {
    text = await file.text();
  } catch (e: any) {
    if (e?.code === "ENOENT") return { store: emptyStore(), exists: false };
    throw fail(`cannot read: ${e instanceof Error ? e.message : String(e)}`);
  }
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch (e) {
    // The parser's own message is NOT echoed: V8 and JSC quote the offending token, and in a store that token may be a key
    // (`"apiKey":AKIA...`), which no error line may print (§4.6). Position only, which is enough to find the typo.
    const msg = e instanceof Error ? e.message : String(e);
    // V8 says "position N" and JSC "at position N": one pattern covers both, since the longer form contains the shorter one.
    const at = msg.match(/position (\d+)/i);
    throw fail(`invalid JSON${at ? ` near character ${at[1]}` : ""} (the file is not valid JSON; fix or delete it)`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw fail("invalid schema: expected an object");
  if (raw.version !== 1)
    throw fail(
      safe
        ? "invalid schema: unsupported version (expected 1)"
        : `invalid schema: unsupported version ${JSON.stringify(raw.version)} (expected 1)`,
    );
  if (!Array.isArray(raw.providers)) throw fail("invalid schema: providers must be an array");
  const seen = new Set<string>();
  const providers: ProviderProfile[] = [];
  for (const item of raw.providers) {
    if (typeof item !== "object" || item === null || Array.isArray(item))
      throw fail("invalid schema: a provider is not an object");
    const err = validateProfile(item as ProviderProfile, opts);
    if (err) throw fail(`invalid schema: ${err}`);
    const p = item as ProviderProfile;
    if (seen.has(p.name))
      throw fail(safe ? "invalid schema: duplicate provider name" : `invalid schema: duplicate provider "${p.name}"`);
    seen.add(p.name);
    providers.push(cleanProfile(p));
  }
  if (raw.active !== null && typeof raw.active !== "string")
    throw fail("invalid schema: active must be a name or null");
  if (typeof raw.active === "string" && !seen.has(raw.active))
    throw fail(
      safe
        ? "invalid schema: active names an unknown provider"
        : `invalid schema: active names an unknown provider "${raw.active}"`,
    );
  const mode = process.platform !== "win32" ? (fileStatMode(filePath) ?? 0) : 0;
  const warning =
    process.platform !== "win32" && mode & 0o077
      ? `providers file is ${mode & 0o044 ? "readable" : (mode & 0o022) ? "writable" : "accessible"} by other users; chmod 600 ${filePath}`
      : undefined;
  return { store: { version: 1, active: raw.active, providers }, exists: true, warning };
}

const fileStatMode = (p: string): number | undefined => {
  try {
    return statSync(p).mode;
  } catch {
    return undefined;
  }
};

// Persist only the fields that carry information: an empty authHeader/headers/model is the default, not a value. `authScheme` is
// the exception: `""` is a real value (a raw key, no `Bearer ` prefix), so it round-trips whenever it is set at all.
function cleanProfile(p: ProviderProfile): ProviderProfile {
  return {
    name: p.name,
    baseUrl: p.baseUrl,
    apiKey: p.apiKey,
    ...(p.protocol && p.protocol !== DEFAULT_PROTOCOL ? { protocol: p.protocol } : {}),
    ...(p.authHeader ? { authHeader: p.authHeader } : {}),
    ...(p.authScheme !== undefined ? { authScheme: p.authScheme } : {}),
    ...(p.headers && Object.keys(p.headers).length ? { headers: { ...p.headers } } : {}),
    // Keys with a `null` value are information too (they delete a default body key), so only an EMPTY object is dropped.
    ...(p.extraBody && Object.keys(p.extraBody).length ? { extraBody: { ...p.extraBody } } : {}),
    reasoningFormat: p.reasoningFormat,
    ...(p.model ? { model: p.model } : {}),
    ...(p.autoDiscover !== undefined ? { autoDiscover: p.autoDiscover } : {}),
  };
}

// Same serialization as saveModelToEnv: calls for one resolved path run in call order (the last call is the last write), and
// different paths never block each other.
const saveQueues = new Map<string, Promise<unknown>>();

export async function saveProviders(filePath: string, store: ProvidersStore): Promise<void> {
  const key = resolve(filePath);
  const prev = saveQueues.get(key);
  const run = (prev ? prev.catch(() => {}) : Promise.resolve()).then(() => saveProvidersNow(filePath, store));
  saveQueues.set(key, run);
  try {
    await run;
  } finally {
    if (saveQueues.get(key) === run) saveQueues.delete(key);
  }
}

async function saveProvidersNow(filePath: string, store: ProvidersStore): Promise<void> {
  if (store.version !== 1) throw new Error(`unsupported providers store version ${String(store.version)}`);
  if (store.active !== null && !store.providers.some((p) => p.name === store.active))
    throw new Error(`active names an unknown provider "${store.active}"`);
  const names = new Set<string>();
  for (const p of store.providers) {
    const err = validateProfile(p);
    if (err) throw new Error(err);
    if (names.has(p.name)) throw new Error(`duplicate provider "${p.name}"`);
    names.add(p.name);
  }
  const data = `${JSON.stringify({ version: 1, active: store.active, providers: store.providers.map(cleanProfile) }, null, 2)}\n`;
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32" && dir.endsWith(".xlr")) chmodSync(dir, 0o700);
  // A unique temp file per write, 0o600 while it holds the keys, renamed into place: a failed write never leaves half a store.
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmp, data, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") chmodSync(tmp, 0o600);
    renameSync(tmp, filePath);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* the write/rename failure is the one to report */
    }
    throw e;
  }
}

// ---- Pure mutations: each returns a NEW store and leaves its input alone. ----

export function upsertProvider(store: ProvidersStore, profile: ProviderProfile, setActive = false): ProvidersStore {
  const i = store.providers.findIndex((p) => p.name === profile.name);
  const providers = i < 0 ? [...store.providers, profile] : store.providers.map((p, j) => (j === i ? profile : p));
  return { version: 1, active: setActive ? profile.name : store.active, providers };
}

export function removeProvider(store: ProvidersStore, name: string): ProvidersStore {
  if (!store.providers.some((p) => p.name === name)) throw new Error(`no such provider: ${name}`);
  return {
    version: 1,
    active: store.active === name ? null : store.active,
    providers: store.providers.filter((p) => p.name !== name),
  };
}

export function setActiveProvider(store: ProvidersStore, name: string): ProvidersStore {
  if (!store.providers.some((p) => p.name === name)) throw new Error(`no such provider: ${name}`);
  return { ...store, active: name };
}

// An empty model clears the per-provider default (the store keeps no `model: ""`).
export function setProviderModel(store: ProvidersStore, name: string, model: string): ProvidersStore {
  const p = store.providers.find((x) => x.name === name);
  if (!p) throw new Error(`no such provider: ${name}`);
  const next: ProviderProfile = { ...p };
  if (model) next.model = model;
  else delete next.model;
  return { ...store, providers: store.providers.map((x) => (x.name === name ? next : x)) };
}

export function getActiveProvider(store: ProvidersStore): ProviderProfile | undefined {
  if (!store.active) return undefined;
  return store.providers.find((p) => p.name === store.active);
}

export const PROVIDER_CHANGED_MESSAGE = "provider changed; reopen provider settings";

export function sameProviderIdentity(a: ProviderProfile, b: ProviderProfile): boolean {
  return (
    a.baseUrl === b.baseUrl &&
    protocolOf(a) === protocolOf(b) &&
    a.apiKey === b.apiKey &&
    (a.authHeader ?? undefined) === (b.authHeader ?? undefined) &&
    a.authScheme === b.authScheme
  );
}

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// Reconcile an edited profile against the latest on-disk version (E03):
// - If the profile vanished or its identity (baseUrl/protocol/apiKey/authHeader/authScheme) changed externally, refuse.
// - Otherwise preserve unrelated fields that changed on disk while applying every field this edit changed.
export function mergeEditedProfile(
  original: ProviderProfile,
  latestOnDisk: ProviderProfile | undefined,
  edited: ProviderProfile,
): ProviderProfile | string {
  if (!latestOnDisk || !sameProviderIdentity(original, latestOnDisk)) return PROVIDER_CHANGED_MESSAGE;
  const merged: ProviderProfile = { ...latestOnDisk };
  if (edited.baseUrl !== original.baseUrl) merged.baseUrl = edited.baseUrl;
  if (edited.apiKey !== original.apiKey) merged.apiKey = edited.apiKey;
  if (protocolOf(edited) !== protocolOf(original)) merged.protocol = protocolOf(edited);
  if ((edited.authHeader ?? undefined) !== (original.authHeader ?? undefined)) {
    if (edited.authHeader) merged.authHeader = edited.authHeader;
    else delete merged.authHeader;
  }
  if (edited.authScheme !== original.authScheme) {
    if (edited.authScheme !== undefined) merged.authScheme = edited.authScheme;
    else delete merged.authScheme;
  }
  if (!sameJson(edited.headers, original.headers)) {
    if (edited.headers && Object.keys(edited.headers).length) merged.headers = { ...edited.headers };
    else delete merged.headers;
  }
  if (!sameJson(edited.extraBody, original.extraBody)) {
    if (edited.extraBody && Object.keys(edited.extraBody).length) merged.extraBody = { ...edited.extraBody };
    else delete merged.extraBody;
  }
  if (edited.reasoningFormat !== original.reasoningFormat) merged.reasoningFormat = edited.reasoningFormat;
  if ((edited.model ?? undefined) !== (original.model ?? undefined)) {
    if (edited.model) merged.model = edited.model;
    else delete merged.model;
  }
  if (edited.autoDiscover !== original.autoDiscover) {
    if (edited.autoDiscover !== undefined) merged.autoDiscover = edited.autoDiscover;
    else delete merged.autoDiscover;
  }
  const err = validateProfile(merged);
  return err ?? merged;
}
