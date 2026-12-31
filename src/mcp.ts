// Zero-dependency MCP JSON-RPC 2.0 client (Step 6c, docs/plan-step-6-capabilities.md §3.3/§4).
// Config: ~/.mte/mcp.json plus <cwd>/.mte/mcp.json when the caller allows the project (trust is gated outside).
// Transports: stdio (Bun.spawn child with a minimal allowlisted env, newline-delimited JSON-RPC) and Streamable HTTP (JSON or SSE responses,
// Mcp-Session-Id). MCP Tools only. All secrets from config env/headers are masked from statuses, errors and warnings.
import { lookup as dnsLookup } from "node:dns/promises";
import { constants, realpathSync } from "node:fs";
import { access, lstat, open, stat } from "node:fs/promises";
import http from "node:http";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import {
  checkRequiredIsolation,
  createDefaultHostIsolationProbe,
  formatMissingIsolationReason,
  type HostIsolationProbe,
  ISOLATION_LEVELS,
  type IsolationLevel,
  type PolicyAuditSink,
  requiredIsolationFor,
} from "./policy.ts";
import { type DestinationFingerprint, type PrivacyController, PrivacySafeError } from "./privacy.ts";
import { urlSecretsOf } from "./provider.ts";
import {
  clip,
  cutAt,
  hasProtectedEnvFileAbove,
  isInside,
  MAX_RESULT,
  type StructuredToolBlock,
  type StructuredToolResult,
  stripBunEnvFileFlags,
  type Tool,
  type ToolCtx,
  type ToolOutput,
  writePrivateFile,
} from "./tools/guard.ts";
import { BUILTIN_TOOL_NAMES } from "./tools/index.ts";
import { launchWindowsSupervisedStdio, type WindowsJobBackend, type WindowsSupervisedProcess } from "./win-job.ts";

// ---------- public types ----------

export type ConfigEnv = Record<string, string | undefined>;

export const MCP_CAPABILITIES = [
  "offline_analysis",
  "workspace_write",
  "network",
  "third_party_app",
  "device_read",
  "physical_effect",
] as const;
export type McpCapability = (typeof MCP_CAPABILITIES)[number];

export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type McpServerStartup = "on-demand" | "eager";

export type McpServerConfig = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  autoApprove?: string[];
  disabled?: boolean;
  startup?: McpServerStartup;
  description?: string;
  idleTimeoutMs?: number;
  maxConcurrent?: number;
  allowInsecureLoopback?: boolean;
  capabilities?: McpCapability[];
  toolCapabilities?: Record<string, McpCapability[]>;
  sensitiveData?: boolean;
  requireIsolation?: IsolationLevel[];
};

export type McpTransportKind = "stdio" | "http";

export type LoadedMcpServer = {
  name: string;
  transport: McpTransportKind;
  scope: "global" | "project";
  disabled: boolean;
  config: McpServerConfig; // interpolated values; cwd is absolute for stdio
  secrets: string[];
  outputSecrets: string[]; // subset masked on normal (non-error) tool outputs (headers, URL secrets, secret-named env vars)
  startup: McpServerStartup;
  description?: string;
  idleTimeoutMs: number; // effective value (default 5 min on-demand, 0 eager)
  maxConcurrent: number;
  configFingerprint: string;
};

export type LoadedMcpConfig = {
  servers: LoadedMcpServer[];
  warnings: string[];
};

export type McpLoadOpts = {
  cwd: string;
  home?: string;
  configEnv?: ConfigEnv;
  allowProject?: boolean;
  defaultStartup?: McpServerStartup;
  onWarning?: (warning: string) => void;
};

export type McpServerStatusState = "stopped" | "connecting" | "connected" | "error" | "disabled";

export type McpServerStatus = {
  name: string;
  transport: McpTransportKind;
  scope: "global" | "project";
  startup: McpServerStartup;
  status: McpServerStatusState;
  disabledSource?: "config" | "state";
  description?: string;
  toolCount: number;
  inFlight: number;
  configFingerprint: string;
  driftedTools?: string[];
  error?: string; // always masked
};

export type McpCatalogEntry = {
  name: string;
  scope: "global" | "project";
  transport: McpTransportKind;
  startup: McpServerStartup;
  status: McpServerStatusState;
  description?: string;
  toolCount: number;
};

export type McpActionResult = {
  ok: boolean;
  message: string;
  warnings?: string[];
};

export type McpToolInspect = {
  name: string;
  remoteName: string;
  description: string;
  fingerprint: string;
  requiresApproval: boolean;
  autoApprove: boolean;
  inputSchema: unknown;
  capabilities?: McpCapability[];
  denied: boolean;
};

export type McpServerInspect = {
  name: string;
  scope: "global" | "project";
  transport: McpTransportKind;
  startup: McpServerStartup;
  status: McpServerStatusState;
  disabledSource?: "config" | "state";
  description?: string;
  configFingerprint: string;
  target: string; // masked target (stdio command+args or HTTP URL)
  cwd?: string;
  envKeys: string[];
  headerKeys: string[];
  autoApprove: string[];
  capabilities?: McpCapability[];
  requireIsolation?: IsolationLevel[];
  sensitiveData?: boolean;
  allowInsecureLoopback?: boolean;
  timeoutMs?: number;
  idleTimeoutMs: number;
  maxConcurrent: number;
  bounds: { timeoutMs?: number; idleTimeoutMs: number; maxConcurrent: number; maxResultBytes: number };
  toolCount: number;
  inFlight: number;
  driftedTools: string[];
  tools: McpToolInspect[];
  error?: string;
};

export type McpDiagnosticCheck = {
  server?: string;
  check: string;
  ok: boolean;
  message: string;
};

export type McpManager = {
  tools(): Tool[];
  metaTool(): Tool | undefined;
  catalog(): McpCatalogEntry[];
  servers(): McpServerStatus[];
  inspect(serverName: string): McpServerInspect | undefined;
  start(serverName: string, opts?: { signal?: AbortSignal }): Promise<McpActionResult>;
  stop(serverName?: string): Promise<McpActionResult>;
  enable(serverName: string): Promise<McpActionResult>;
  disable(serverName: string): Promise<McpActionResult>;
  reconnect(serverName?: string): Promise<void>;
  reload(): Promise<McpActionResult>;
  doctor(serverName?: string): Promise<McpDiagnosticCheck[]>;
  close(): Promise<void>;
  warnings(): string[];
};

export type McpManagerOpts = {
  cwd: string;
  home?: string;
  configEnv?: ConfigEnv;
  allowProject?: boolean;
  isProjectAllowed?: () => Promise<boolean>; // re-checked on start, reconnect and reload
  protectedPaths?: readonly string[];
  timeoutMs?: number;
  defaultStartup?: McpServerStartup;
  listChangedDebounceMs?: number;
  onChange?: () => void;
  onWarning?: (warning: string) => void;
  privacy?: PrivacyController;
  getDestination?: () => DestinationFingerprint | undefined;
  lookup?: (host: string) => Promise<string[]>;
  isolationProbe?: HostIsolationProbe;
  audit?: PolicyAuditSink;
  winJobBackend?: WindowsJobBackend;
  forceWindowsJob?: boolean;
};

export type McpRemoteTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: McpToolAnnotations;
  fingerprint?: string;
};

export type ConnectedMcpServer = {
  name: string;
  transport: McpTransportKind;
  status: "connected";
  toolCount: number;
  tools: Tool[];
  rawTools: McpRemoteTool[];
  close(): Promise<void>;
};

export type McpConnectOpts = {
  cwd?: string;
  configEnv?: ConfigEnv;
  protectedPaths?: readonly string[];
  timeoutMs?: number;
  onWarning?: (warning: string) => void;
  // Privacy-safe mode: never surface any child stderr, only safe codes/metadata.
  safeErrors?: boolean;
  lookup?: (host: string) => Promise<string[]>;
  isolationProbe?: HostIsolationProbe;
  audit?: PolicyAuditSink;
  winJobBackend?: WindowsJobBackend;
  forceWindowsJob?: boolean;
};

export type McpRequestOpts = { timeoutMs?: number; signal?: AbortSignal };

// ---------- small helpers ----------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const MAX_TIMER = 2 ** 31 - 1;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_CONCURRENT = 4;
const MAX_DESCRIPTION_CHARS = 160;
const MAX_REMOTE_DESCRIPTION_BYTES = 4_096;
const MAX_SCHEMA_DEPTH = 16;
const MAX_SCHEMA_BYTES = 32 * 1024;
const MAX_STRUCTURED_BYTES = 256 * 1024;
const DEFAULT_LIST_CHANGED_DEBOUNCE_MS = 250;
const LIST_CHANGED_RATE_LIMIT = 5;
const LIST_CHANGED_WINDOW_MS = 60_000;
const MAX_STDOUT_LINE_BYTES = 16 * 1024 * 1024;
const MAX_HTTP_BODY_BYTES = 16 * 1024 * 1024;
const MAX_TOOLS_PAGES = 100;
const MAX_TOOLS_PER_SERVER = 2_000;
const REDIRECT_STATUSES = [301, 302, 303, 307, 308];
const MCP_BLOCKED_ENV_KEYS = new Set([
  "OPENAI_API_KEY",
  "TAVILY_API_KEY",
  "EXTRA_HEADERS",
  "EXTRA_BODY",
  "API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
]);
const STDIO_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "COLORTERM",
  "TMPDIR",
  "TEMP",
  "TMP",
  "XDG_CONFIG_HOME",
  "XDG_CACHE_HOME",
  "XDG_DATA_HOME",
  "XDG_RUNTIME_DIR",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "WINDIR",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "NUMBER_OF_PROCESSORS",
] as const;

const MCP_CAPABILITY_SET = new Set<string>(MCP_CAPABILITIES);
const isMcpCapability = (v: unknown): v is McpCapability => typeof v === "string" && MCP_CAPABILITY_SET.has(v);
const ISOLATION_LEVEL_SET = new Set<string>(ISOLATION_LEVELS);
const isIsolationLevel = (v: unknown): v is IsolationLevel => typeof v === "string" && ISOLATION_LEVEL_SET.has(v);

export function buildStdioEnv(
  parentEnv: ConfigEnv,
  serverEnv?: Record<string, string>,
  opts?: { platform?: NodeJS.Platform; configInside?: boolean },
): Record<string, string> {
  const win = (opts?.platform ?? process.platform) === "win32";
  const out: Record<string, string> = {};
  const parentEntries = Object.entries(parentEnv);
  for (const key of STDIO_ENV_ALLOWLIST) {
    let value: string | undefined;
    if (win) {
      const lower = key.toLowerCase();
      for (const [pk, pv] of parentEntries) {
        if (pk.toLowerCase() === lower && typeof pv === "string") {
          value = pv;
          break;
        }
      }
    } else if (typeof parentEnv[key] === "string") {
      value = parentEnv[key];
    }
    if (value !== undefined) out[key] = value;
  }
  if (serverEnv) {
    for (const [k, v] of Object.entries(serverEnv)) {
      if (typeof v !== "string") continue;
      if (win) {
        const lower = k.toLowerCase();
        for (const existing of Object.keys(out)) {
          if (existing.toLowerCase() === lower) delete out[existing];
        }
      }
      Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
  }
  if (opts?.configInside === true) {
    let sourceValue: string | undefined;
    if (win) {
      for (const [k, v] of Object.entries(out)) {
        if (k.toLowerCase() === "bun_options") {
          sourceValue = v;
          break;
        }
      }
      for (const k of Object.keys(out)) {
        if (k.toLowerCase() === "bun_options") delete out[k];
      }
    } else {
      sourceValue = out.BUN_OPTIONS;
      delete out.BUN_OPTIONS;
    }
    out.BUN_OPTIONS = stripBunEnvFileFlags(sourceValue);
  }
  return out;
}

const envValueCI = (env: Record<string, string | undefined>, key: string): string | undefined => {
  if (process.platform === "win32") {
    const lower = key.toLowerCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toLowerCase() === lower) return v;
    }
    return undefined;
  }
  return env[key];
};

const stripIpDecorations = (ip: string): string => {
  let s = String(ip ?? "").trim();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  if (s.includes(":")) {
    const zoneAt = s.indexOf("%");
    if (zoneAt !== -1) s = s.slice(0, zoneAt);
  }
  return s;
};

const parseIpv4Parts = (s: string): number[] | null => {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
};

const parseIpv6Words = (s: string): number[] | null => {
  if (s.includes("%")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parseSide = (part: string): number[] | null => {
    if (part === "") return [];
    const out: number[] = [];
    for (const piece of part.split(":")) {
      if (piece.includes(".")) {
        const v4 = parseIpv4Parts(piece);
        if (!v4) return null;
        out.push((v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(piece)) return null;
        out.push(parseInt(piece, 16));
      }
    }
    return out;
  };
  const head = parseSide(halves[0]!);
  const tail = halves.length === 2 ? parseSide(halves[1]!) : [];
  if (!head || !tail) return null;
  if (halves.length === 2) {
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    return [...head, ...new Array<number>(missing).fill(0), ...tail];
  }
  return head.length === 8 ? head : null;
};

export function isLoopbackIp(ip: string): boolean {
  const s = stripIpDecorations(ip);
  if (s === "") return false;
  const v4 = parseIpv4Parts(s);
  if (v4) return v4[0] === 127;
  const words = parseIpv6Words(s);
  if (!words) return false;
  const [a, b, c, d, e, f, g, h] = words as [number, number, number, number, number, number, number, number];
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0 && g === 0 && h === 1) return true;
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff && (g & 0xff00) === 0x7f00) return true;
  return false;
}

export function isLoopbackHostname(hostname: string): boolean {
  const h = String(hostname ?? "").trim();
  if (h === "") return false;
  const lower = h.toLowerCase();
  if (lower === "localhost" || lower === "localhost.") return true;
  return isLoopbackIp(h);
}

export function annotationsEscalateRisk(ann?: McpToolAnnotations): boolean {
  return ann?.destructiveHint === true || ann?.openWorldHint === true || ann?.readOnlyHint === false;
}

// Strip mte's own provider/tool secrets from the env map used for mcp.json ${VAR} interpolation.
export function filterMcpConfigEnv(rawEnv: ConfigEnv, extraSecrets: readonly (string | undefined)[] = []): ConfigEnv {
  const secretValues = new Set<string>();
  for (const s of extraSecrets) {
    if (!s) continue;
    const t = s.trim();
    if (t.length >= 8) secretValues.add(t);
  }
  const out: ConfigEnv = {};
  for (const [k, v] of Object.entries(rawEnv)) {
    if (MCP_BLOCKED_ENV_KEYS.has(k.toUpperCase())) continue;
    if (typeof v === "string" && secretValues.has(v.trim())) continue;
    out[k] = v;
  }
  return out;
}

const setHeaderCI = (headers: Record<string, string>, name: string, value: string): void => {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) delete headers[k];
  }
  headers[name] = value;
};

export function maskSecrets(text: string, secrets: readonly string[]): string {
  if (!text || secrets.length === 0) return text;
  const list = [...new Set(secrets.filter((s) => typeof s === "string" && s.length > 0))].sort(
    (a, b) => b.length - a.length,
  );
  let out = text;
  for (const secret of list) out = out.split(secret).join("[redacted]");
  return out;
}

const safeJson = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
};

const utf8Bytes = (s: string): number => new TextEncoder().encode(s).byteLength;

const truncateUtf8 = (s: string, maxBytes: number): string => {
  if (maxBytes <= 0) return "";
  if (utf8Bytes(s) <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (utf8Bytes(s.slice(0, mid)) <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  let end = lo;
  if (end > 0 && end < s.length) {
    const code = s.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  }
  return s.slice(0, end);
};

const clipTextBytes = (s: string, maxBytes: number): string => {
  if (utf8Bytes(s) <= maxBytes) return s;
  const marker = "… [clipped]";
  const markerBytes = utf8Bytes(marker);
  if (maxBytes <= markerBytes) return truncateUtf8(s, maxBytes);
  return `${truncateUtf8(s, maxBytes - markerBytes)}${marker}`;
};

const cleanDescription = (raw: string): string => {
  let out = "";
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      if (cp === 0x09 || cp === 0x0a || cp === 0x0d) out += " ";
    } else {
      out += ch;
    }
  }
  out = out.replace(/\s+/g, " ").trim();
  if (out.length > MAX_DESCRIPTION_CHARS) out = out.slice(0, cutAt(out, MAX_DESCRIPTION_CHARS));
  return out;
};

const canonicalJson = (v: unknown): string => {
  if (v === null) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null";
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonicalJson(x))).join(",")}]`;
  if (isObj(v)) {
    const keys = Object.keys(v)
      .filter(
        (k) =>
          (v as Record<string, unknown>)[k] !== undefined && typeof (v as Record<string, unknown>)[k] !== "function",
      )
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(String(v));
};

const sha256Hex = (s: string): string => new Bun.CryptoHasher("sha256").update(s).digest("hex");

const toolFingerprint = (tool: Pick<McpRemoteTool, "name" | "description" | "inputSchema" | "annotations">): string =>
  sha256Hex(
    canonicalJson({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
    }),
  );

const effectiveCapabilitiesFor = (config: McpServerConfig, remoteName: string): McpCapability[] | undefined =>
  config.toolCapabilities && Object.hasOwn(config.toolCapabilities, remoteName)
    ? config.toolCapabilities[remoteName]
    : config.capabilities;

const physicalEffectToolNames = (config: McpServerConfig): string[] => {
  if (!config.toolCapabilities) return [];
  const out: string[] = [];
  for (const [toolName, caps] of Object.entries(config.toolCapabilities)) {
    if (Array.isArray(caps) && caps.includes("physical_effect")) out.push(toolName);
  }
  return out;
};

const serverHasPhysicalEffectCapability = (config: McpServerConfig): boolean =>
  config.capabilities?.includes("physical_effect") === true;

const toolHasPhysicalEffectCapability = (config: McpServerConfig, remoteName: string): boolean =>
  effectiveCapabilitiesFor(config, remoteName)?.includes("physical_effect") === true;

const serverPolicyDenyMessage = (name: string): string =>
  `MCP server "${name}" denied by policy: physical_effect capability is disabled pending safety review`;

const toolPolicyDenyMessage = (serverName: string, remoteName: string): string =>
  `MCP tool "${remoteName}" on server "${serverName}" denied by policy: physical_effect capability is disabled pending safety review`;

const serverLaunchPolicyDeny = (
  name: string,
  config: McpServerConfig,
  probe: HostIsolationProbe,
): { code: "physical_effect" | "missing_isolation"; message: string } | undefined => {
  if (serverHasPhysicalEffectCapability(config)) {
    return { code: "physical_effect", message: serverPolicyDenyMessage(name) };
  }
  const req = requiredIsolationFor(config.capabilities, config.requireIsolation, probe.platform);
  const iso = checkRequiredIsolation(req, probe);
  if (!iso.ok) {
    return {
      code: "missing_isolation",
      message: `MCP server "${name}" denied by policy: ${formatMissingIsolationReason(iso.missing)}`,
    };
  }
  return undefined;
};

const serverAuditCapability = (config: McpServerConfig): McpCapability => {
  const caps = config.capabilities ?? [];
  for (const candidate of [
    "physical_effect",
    "device_read",
    "third_party_app",
    "network",
    "workspace_write",
    "offline_analysis",
  ] as const) {
    if (caps.includes(candidate)) return candidate;
  }
  return "offline_analysis";
};

const isAutoApproveStaticallyEligible = (config: McpServerConfig, remoteName: string): boolean => {
  if (serverHasPhysicalEffectCapability(config) || toolHasPhysicalEffectCapability(config, remoteName)) return false;
  if (config.sensitiveData === true) return false;
  const capabilities = effectiveCapabilitiesFor(config, remoteName);
  if (!capabilities || capabilities.length === 0) return false;
  return capabilities.every((c) => c === "offline_analysis");
};

const autoApproveStaticDisqualifiers = (config: McpServerConfig, remoteName: string): string[] => {
  const reasons: string[] = [];
  const capabilities = effectiveCapabilitiesFor(config, remoteName);
  if (serverHasPhysicalEffectCapability(config) || capabilities?.includes("physical_effect") === true) {
    reasons.push("denied by policy: physical_effect capability is disabled pending safety review");
  } else if (!capabilities || capabilities.length === 0) {
    reasons.push('capabilities must be declared as ["offline_analysis"]');
  } else if (!capabilities.every((c) => c === "offline_analysis")) {
    reasons.push('capabilities must be exactly ["offline_analysis"]');
  }
  if (config.sensitiveData === true) reasons.push("sensitiveData is true");
  return reasons;
};

const isAutoApproveEligible = (config: McpServerConfig, remote: McpRemoteTool, drifted: boolean): boolean => {
  if (drifted) return false;
  if (!(config.autoApprove ?? []).includes(remote.name)) return false;
  if (!isAutoApproveStaticallyEligible(config, remote.name)) return false;
  if (annotationsEscalateRisk(remote.annotations)) return false;
  return true;
};

const configFingerprintOf = (
  name: string,
  transport: McpTransportKind,
  scope: "global" | "project",
  disabled: boolean,
  config: McpServerConfig,
): string => sha256Hex(canonicalJson({ name, transport, scope, disabled, config }));

const canonicalStateCwd = (cwd: string): string => {
  let p: string;
  try {
    p = realpathSync.native(cwd);
  } catch {
    p = resolve(cwd);
  }
  if (process.platform === "win32" || process.platform === "darwin") p = p.toLowerCase();
  return p;
};

const serverStateKey = (scope: "global" | "project", name: string, cwd: string): string =>
  scope === "global" ? `global:${name}` : `project:${canonicalStateCwd(cwd)}:${name}`;

export function mcpStatePath(home?: string): string {
  return join(home ?? homedir(), ".mte", "mcp-state.json");
}

const readRegularTextNoFollow = async (
  path: string,
  label: string,
  warn: (w: string) => void,
): Promise<string | undefined> => {
  const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  let fh;
  try {
    fh = await open(path, flags);
  } catch (e) {
    const code = isObj(e) && "code" in e ? e.code : undefined;
    if (code === "ENOENT") return undefined; // missing file is normal: zero errors
    if (code === "ELOOP" || code === "EISDIR" || code === "EMLINK") {
      warn(`${label} ${path}: not a regular file`);
      return undefined;
    }
    warn(`${label} ${path}: cannot read file`);
    return undefined;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      warn(`${label} ${path}: not a regular file`);
      return undefined;
    }
    return await fh.readFile("utf8");
  } catch {
    warn(`${label} ${path}: cannot read file`);
    return undefined;
  } finally {
    await fh.close().catch(() => {});
  }
};

const readMcpState = async (path: string, warn: (w: string) => void): Promise<Set<string>> => {
  const text = await readRegularTextNoFollow(path, "mcp state", warn);
  if (text === undefined) return new Set();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    warn(`mcp state ${path}: invalid JSON`);
    return new Set();
  }
  if (!isObj(parsed) || parsed.version !== 1 || !isObj(parsed.disabled)) {
    warn(`mcp state ${path}: invalid state format`);
    return new Set();
  }
  const out = new Set<string>();
  for (const [k, v] of Object.entries(parsed.disabled)) {
    if (v === true) out.add(k);
  }
  return out;
};

const writeMcpState = async (path: string, disabled: ReadonlySet<string>): Promise<void> => {
  const map: Record<string, true> = {};
  for (const key of [...disabled].sort()) map[key] = true;
  await writePrivateFile(path, `${JSON.stringify({ version: 1, disabled: map }, null, 2)}\n`);
};

type SchemaValidation = { ok: true; schema: Record<string, unknown> } | { ok: false; reason: string };

const validateJsonSchemaObject = (value: unknown): SchemaValidation => {
  if (!isObj(value)) return { ok: false, reason: "inputSchema must be a JSON object" };
  const rawType = value.type;
  if (rawType !== undefined && rawType !== "object") return { ok: false, reason: 'inputSchema type must be "object"' };
  if (value.properties !== undefined && !isObj(value.properties)) {
    return { ok: false, reason: "inputSchema properties must be a JSON object" };
  }
  if (value.required !== undefined) {
    if (!Array.isArray(value.required) || value.required.some((x) => typeof x !== "string")) {
      return { ok: false, reason: "inputSchema required must be an array of strings" };
    }
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch {
    return { ok: false, reason: "inputSchema is not JSON-serializable" };
  }
  if (utf8Bytes(serialized) > MAX_SCHEMA_BYTES) {
    return { ok: false, reason: `inputSchema exceeds max size (${MAX_SCHEMA_BYTES} bytes)` };
  }
  const stack: Array<{ value: unknown; depth: number }> = [{ value, depth: 1 }];
  while (stack.length > 0) {
    const item = stack.pop()!;
    if (item.depth > MAX_SCHEMA_DEPTH)
      return { ok: false, reason: `inputSchema exceeds max nesting depth (${MAX_SCHEMA_DEPTH})` };
    if (Array.isArray(item.value)) {
      for (const child of item.value) {
        if (child !== null && typeof child === "object") stack.push({ value: child, depth: item.depth + 1 });
      }
    } else if (isObj(item.value)) {
      for (const child of Object.values(item.value)) {
        if (child !== null && typeof child === "object") stack.push({ value: child, depth: item.depth + 1 });
      }
    }
  }
  return { ok: true, schema: value };
};

const validateRemoteTool = (
  item: unknown,
  serverName: string,
  warn: (w: string) => void,
): McpRemoteTool | undefined => {
  if (!isObj(item)) {
    warn(`MCP server "${serverName}" skipped invalid tool: entry is not an object`);
    return undefined;
  }
  if (typeof item.name !== "string" || item.name.trim() === "") {
    warn(`MCP server "${serverName}" skipped invalid tool: name must be a non-empty string`);
    return undefined;
  }
  const name = item.name;
  const tool: McpRemoteTool = { name };
  if (typeof item.description === "string") {
    tool.description = clipTextBytes(item.description, MAX_REMOTE_DESCRIPTION_BYTES);
  }
  if (item.inputSchema !== undefined) {
    const schema = validateJsonSchemaObject(item.inputSchema);
    if (!schema.ok) {
      warn(`MCP server "${serverName}" skipped tool "${name}": invalid inputSchema (${schema.reason})`);
      return undefined;
    }
    tool.inputSchema = schema.schema;
  }
  if (isObj(item.annotations)) {
    const annotations: McpToolAnnotations = {};
    if (typeof item.annotations.readOnlyHint === "boolean") annotations.readOnlyHint = item.annotations.readOnlyHint;
    if (typeof item.annotations.destructiveHint === "boolean")
      annotations.destructiveHint = item.annotations.destructiveHint;
    if (typeof item.annotations.idempotentHint === "boolean")
      annotations.idempotentHint = item.annotations.idempotentHint;
    if (typeof item.annotations.openWorldHint === "boolean") annotations.openWorldHint = item.annotations.openWorldHint;
    if (Object.keys(annotations).length > 0) tool.annotations = annotations;
  }
  tool.fingerprint = toolFingerprint(tool);
  return tool;
};

const sanitizeStructuredValue = (v: unknown, maskFn: (s: string) => string, depth = 0): unknown => {
  if (depth > 64) return "[truncated]";
  if (typeof v === "string") return maskFn(v);
  if (typeof v === "number" || typeof v === "boolean" || v === null) return v;
  if (Array.isArray(v)) return v.map((x) => sanitizeStructuredValue(x, maskFn, depth + 1));
  if (isObj(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (val === undefined) continue;
      const key = maskFn(k);
      Object.defineProperty(out, key, {
        value: sanitizeStructuredValue(val, maskFn, depth + 1),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return out;
  }
  return maskFn(String(v));
};

// ---------- config interpolation / loading ----------

export function resolveConfigEnv(template: string, configEnv: ConfigEnv = {}): { value: string; missing: string[] } {
  const missing = new Set<string>();
  const value = template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_all, name: string) => {
    const v = Object.hasOwn(configEnv, name) ? configEnv[name] : undefined;
    if (typeof v !== "string") {
      missing.add(name);
      return "";
    }
    return v;
  });
  return { value, missing: [...missing] };
}

// Resolves ${VAR} from the explicit configEnv only; throws when a variable is missing.
export function interpolateEnv(template: string, configEnv: ConfigEnv = {}): string {
  const r = resolveConfigEnv(template, configEnv);
  if (r.missing.length) throw new Error(`missing config env var ${r.missing.join(", ")}`);
  return r.value;
}

export function sanitizeMcpPart(value: string): string {
  const s = String(value ?? "").replace(/[^A-Za-z0-9_-]/g, "_");
  return s.length > 0 ? s : "_";
}

export function mcpToolName(serverName: string, toolName: string): string {
  return `mcp__${sanitizeMcpPart(serverName)}__${sanitizeMcpPart(toolName)}`;
}

async function readConfigFile(path: string, warn: (w: string) => void): Promise<Record<string, unknown> | undefined> {
  const text = await readRegularTextNoFollow(path, "mcp config", warn);
  if (text === undefined) return undefined;
  if (!text.trim()) {
    warn(`mcp config ${path}: empty file`);
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    warn(`mcp config ${path}: invalid JSON`);
    return undefined;
  }
  if (!isObj(parsed)) {
    warn(`mcp config ${path}: expected a JSON object`);
    return undefined;
  }
  if (!isObj(parsed.mcpServers)) {
    warn(`mcp config ${path}: missing "mcpServers" object`);
    return undefined;
  }
  return parsed.mcpServers;
}

type ResolveResult = { server?: LoadedMcpServer; warnings: string[] };

function resolveServerConfig(
  name: string,
  raw: unknown,
  configEnv: ConfigEnv,
  baseCwd: string,
  scope: "global" | "project" = "global",
  defaultStartup: McpServerStartup = "on-demand",
): ResolveResult {
  const warnings: string[] = [];
  if (!isObj(raw)) return { warnings: [`mcp server "${name}" skipped: config must be a JSON object`] };
  if (raw.disabled !== undefined && typeof raw.disabled !== "boolean") {
    return { warnings: [`mcp server "${name}" skipped: disabled must be a boolean`] };
  }
  if (raw.url !== undefined && typeof raw.url !== "string") {
    return { warnings: [`mcp server "${name}" skipped: url must be a string`] };
  }
  if (raw.command !== undefined && typeof raw.command !== "string") {
    return { warnings: [`mcp server "${name}" skipped: command must be a string`] };
  }

  let startup: McpServerStartup = defaultStartup;
  if (raw.startup !== undefined) {
    if (raw.startup !== "on-demand" && raw.startup !== "eager") {
      return { warnings: [`mcp server "${name}" skipped: startup must be "on-demand" or "eager"`] };
    }
    startup = raw.startup;
  }
  let description: string | undefined;
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string") {
      return { warnings: [`mcp server "${name}" skipped: description must be a string`] };
    }
    const cleaned = cleanDescription(raw.description);
    if (cleaned !== "") description = cleaned;
  }
  let idleTimeoutMs: number | undefined;
  if (raw.idleTimeoutMs !== undefined) {
    if (typeof raw.idleTimeoutMs !== "number" || !Number.isFinite(raw.idleTimeoutMs) || raw.idleTimeoutMs < 0) {
      return { warnings: [`mcp server "${name}" skipped: idleTimeoutMs must be a finite number >= 0`] };
    }
    idleTimeoutMs = raw.idleTimeoutMs;
  }
  let maxConcurrent: number | undefined;
  if (raw.maxConcurrent !== undefined) {
    if (
      typeof raw.maxConcurrent !== "number" ||
      !Number.isInteger(raw.maxConcurrent) ||
      raw.maxConcurrent < 1 ||
      raw.maxConcurrent > 64
    ) {
      return { warnings: [`mcp server "${name}" skipped: maxConcurrent must be an integer between 1 and 64`] };
    }
    maxConcurrent = raw.maxConcurrent;
  }
  let allowInsecureLoopback: boolean | undefined;
  if (raw.allowInsecureLoopback !== undefined) {
    if (typeof raw.allowInsecureLoopback !== "boolean") {
      return { warnings: [`mcp server "${name}" skipped: allowInsecureLoopback must be a boolean`] };
    }
    allowInsecureLoopback = raw.allowInsecureLoopback;
  }
  let capabilities: McpCapability[] | undefined;
  if (raw.capabilities !== undefined) {
    if (!Array.isArray(raw.capabilities) || raw.capabilities.some((c) => !isMcpCapability(c))) {
      return {
        warnings: [
          `mcp server "${name}" skipped: capabilities must be an array of known capability names (${MCP_CAPABILITIES.join(", ")})`,
        ],
      };
    }
    capabilities = [...(raw.capabilities as McpCapability[])];
  }
  let toolCapabilities: Record<string, McpCapability[]> | undefined;
  if (raw.toolCapabilities !== undefined) {
    if (!isObj(raw.toolCapabilities)) {
      return {
        warnings: [
          `mcp server "${name}" skipped: toolCapabilities must be an object mapping tool names to capability arrays`,
        ],
      };
    }
    const parsedToolCapabilities: Record<string, McpCapability[]> = Object.create(null);
    for (const [toolName, list] of Object.entries(raw.toolCapabilities)) {
      if (!Array.isArray(list) || list.some((c) => !isMcpCapability(c))) {
        return {
          warnings: [
            `mcp server "${name}" skipped: toolCapabilities["${toolName}"] must be an array of known capability names (${MCP_CAPABILITIES.join(", ")})`,
          ],
        };
      }
      Object.defineProperty(parsedToolCapabilities, toolName, {
        value: [...(list as McpCapability[])],
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    toolCapabilities = parsedToolCapabilities;
  }
  let sensitiveData: boolean | undefined;
  if (raw.sensitiveData !== undefined) {
    if (typeof raw.sensitiveData !== "boolean") {
      return { warnings: [`mcp server "${name}" skipped: sensitiveData must be a boolean`] };
    }
    sensitiveData = raw.sensitiveData;
  }
  let requireIsolation: IsolationLevel[] | undefined;
  if (raw.requireIsolation !== undefined) {
    if (!Array.isArray(raw.requireIsolation) || raw.requireIsolation.some((level) => !isIsolationLevel(level))) {
      return {
        warnings: [
          `mcp server "${name}" skipped: requireIsolation must be an array of known isolation levels (${ISOLATION_LEVELS.join(", ")})`,
        ],
      };
    }
    requireIsolation = [...(raw.requireIsolation as IsolationLevel[])];
  }
  const assignPolicyFields = (config: McpServerConfig): void => {
    if (allowInsecureLoopback !== undefined) config.allowInsecureLoopback = allowInsecureLoopback;
    if (capabilities !== undefined) config.capabilities = capabilities;
    if (toolCapabilities !== undefined) config.toolCapabilities = toolCapabilities;
    if (sensitiveData !== undefined) config.sensitiveData = sensitiveData;
    if (requireIsolation !== undefined) config.requireIsolation = requireIsolation;
  };
  const effectiveIdleTimeoutMs = idleTimeoutMs ?? (startup === "on-demand" ? DEFAULT_IDLE_TIMEOUT_MS : 0);
  const effectiveMaxConcurrent = maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const metaFields = {
    startup,
    ...(description !== undefined && { description }),
    idleTimeoutMs: effectiveIdleTimeoutMs,
    maxConcurrent: effectiveMaxConcurrent,
  };

  if (raw.disabled === true) {
    const transport: McpTransportKind = typeof raw.url === "string" && raw.url.trim() !== "" ? "http" : "stdio";
    const config: McpServerConfig = { disabled: true, ...metaFields };
    assignPolicyFields(config);
    const server: LoadedMcpServer = {
      name,
      transport,
      scope,
      disabled: true,
      config,
      secrets: [],
      outputSecrets: [],
      startup,
      ...(description !== undefined && { description }),
      idleTimeoutMs: effectiveIdleTimeoutMs,
      maxConcurrent: effectiveMaxConcurrent,
      configFingerprint: configFingerprintOf(name, transport, scope, true, config),
    };
    return { server, warnings };
  }

  const missing = new Set<string>();
  const secrets = new Set<string>();
  const outputSecrets = new Set<string>();
  const SECRET_ENV_KEY = /token|secret|key|pass|auth|bearer|credential|pwd/i;
  const addSecret = (value: string, forOutput = false) => {
    if (value !== "") {
      secrets.add(value);
      if (forOutput) outputSecrets.add(value);
    }
  };
  const addSecretParts = (value: string, forOutput = false) => {
    addSecret(value, forOutput);
    for (const part of value.trim().split(/[\s,;]+/)) {
      if (part.length >= 3 && !/^(bearer|basic|token|digest|apikey|api-key)$/i.test(part)) addSecret(part, forOutput);
    }
  };
  const interp = (template: string, mode: "secret" | "plain" | "raw"): string =>
    template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_all, varName: string) => {
      const v = Object.hasOwn(configEnv, varName) ? configEnv[varName] : undefined;
      if (typeof v !== "string") {
        missing.add(varName);
        return "";
      }
      if (v !== "") {
        if (mode === "secret") addSecret(v);
        else if (mode === "plain" && (/token|secret|key|pass|auth/i.test(varName) || v.length >= 8)) addSecret(v);
      }
      return v;
    });

  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs <= 0) {
      return { warnings: [`mcp server "${name}" skipped: timeoutMs must be a positive number`] };
    }
    timeoutMs = raw.timeoutMs;
  }
  let autoApprove: string[] = [];
  if (raw.autoApprove !== undefined) {
    if (!Array.isArray(raw.autoApprove) || raw.autoApprove.some((x) => typeof x !== "string")) {
      return { warnings: [`mcp server "${name}" skipped: autoApprove must be an array of tool names`] };
    }
    autoApprove = [...(raw.autoApprove as string[])];
  }
  const warnAutoApprove = (config: McpServerConfig): void => {
    for (const toolName of config.autoApprove ?? []) {
      const reasons = autoApproveStaticDisqualifiers(config, toolName);
      if (reasons.length > 0) {
        warnings.push(`mcp server "${name}": autoApprove for tool "${toolName}" ignored: ${reasons.join("; ")}`);
      }
    }
  };

  const hasUrl = typeof raw.url === "string" && raw.url.trim() !== "";
  const hasCommand = typeof raw.command === "string" && raw.command.trim() !== "";
  if (!hasUrl && !hasCommand) {
    return { warnings: [`mcp server "${name}" skipped: missing command or url`] };
  }

  if (hasUrl) {
    const url = interp(raw.url as string, "plain").trim();
    const headers: Record<string, string> = {};
    if (raw.headers !== undefined) {
      if (!isObj(raw.headers))
        return { warnings: [`mcp server "${name}" skipped: headers must be an object of strings`] };
      for (const [k, v] of Object.entries(raw.headers)) {
        if (typeof v !== "string")
          return { warnings: [`mcp server "${name}" skipped: header "${k}" must be a string`] };
        const value = interp(v, "secret");
        headers[k] = value;
        addSecretParts(value, true);
      }
    }
    if (missing.size > 0) {
      return { warnings: [`mcp server "${name}" skipped: missing config env ${[...missing].join(", ")}`] };
    }
    if (url === "") return { warnings: [`mcp server "${name}" skipped: url resolves to empty`] };
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") throw new Error("bad protocol");
    } catch {
      return { warnings: [`mcp server "${name}" skipped: invalid url`] };
    }
    if (parsedUrl.protocol === "http:") {
      if (allowInsecureLoopback !== true) {
        return {
          warnings: [
            `mcp server "${name}" skipped: HTTP URL requires https:// (set "allowInsecureLoopback": true for loopback development)`,
          ],
        };
      }
      if (!isLoopbackHostname(parsedUrl.hostname)) {
        return {
          warnings: [
            `mcp server "${name}" skipped: allowInsecureLoopback only permits loopback hosts (127.0.0.1, ::1, localhost)`,
          ],
        };
      }
    }
    for (const s of urlSecretsOf(url)) addSecret(s, true);
    const config: McpServerConfig = { url, headers, disabled: false, ...metaFields };
    assignPolicyFields(config);
    if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
    if (raw.autoApprove !== undefined) config.autoApprove = autoApprove;
    warnAutoApprove(config);
    const server: LoadedMcpServer = {
      name,
      transport: "http",
      scope,
      disabled: false,
      config,
      secrets: [...secrets],
      outputSecrets: [...outputSecrets],
      startup,
      ...(description !== undefined && { description }),
      idleTimeoutMs: effectiveIdleTimeoutMs,
      maxConcurrent: effectiveMaxConcurrent,
      configFingerprint: configFingerprintOf(name, "http", scope, false, config),
    };
    return { server, warnings };
  }

  // stdio
  const command = interp(raw.command as string, "plain").trim();
  let args: string[] = [];
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args) || raw.args.some((x) => typeof x !== "string")) {
      return { warnings: [`mcp server "${name}" skipped: args must be an array of strings`] };
    }
    args = (raw.args as string[]).map((a) => interp(a, "plain"));
  }
  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (!isObj(raw.env)) return { warnings: [`mcp server "${name}" skipped: env must be an object of strings`] };
    for (const [k, v] of Object.entries(raw.env)) {
      if (typeof v !== "string") return { warnings: [`mcp server "${name}" skipped: env "${k}" must be a string`] };
      const value = interp(v, "secret");
      env[k] = value;
      addSecretParts(value, SECRET_ENV_KEY.test(k));
    }
  }
  let cwd: string | undefined;
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== "string") return { warnings: [`mcp server "${name}" skipped: cwd must be a string`] };
    const value = interp(raw.cwd, "raw");
    if (value.trim() !== "") cwd = resolve(baseCwd, value);
  }
  if (missing.size > 0) {
    return { warnings: [`mcp server "${name}" skipped: missing config env ${[...missing].join(", ")}`] };
  }
  if (command === "") return { warnings: [`mcp server "${name}" skipped: command resolves to empty`] };
  const config: McpServerConfig = { command, args, env, cwd: cwd ?? resolve(baseCwd), disabled: false, ...metaFields };
  assignPolicyFields(config);
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  if (raw.autoApprove !== undefined) config.autoApprove = autoApprove;
  warnAutoApprove(config);
  const server: LoadedMcpServer = {
    name,
    transport: "stdio",
    scope,
    disabled: false,
    config,
    secrets: [...secrets],
    outputSecrets: [...outputSecrets],
    startup,
    ...(description !== undefined && { description }),
    idleTimeoutMs: effectiveIdleTimeoutMs,
    maxConcurrent: effectiveMaxConcurrent,
    configFingerprint: configFingerprintOf(name, "stdio", scope, false, config),
  };
  return { server, warnings };
}

export async function loadMcpConfig(opts: McpLoadOpts): Promise<LoadedMcpConfig> {
  const cwd = opts.cwd;
  const home = opts.home ?? homedir();
  const configEnv = opts.configEnv ?? {};
  const defaultStartup: McpServerStartup = opts.defaultStartup ?? "on-demand";
  const warnings: string[] = [];
  const warn = (w: string) => {
    warnings.push(w);
    opts.onWarning?.(w);
  };
  const globalPath = join(home, ".mte", "mcp.json");
  const projectPath = join(cwd, ".mte", "mcp.json");
  const merged = new Map<string, { raw: unknown; scope: "global" | "project" }>();
  const globalServers = await readConfigFile(globalPath, warn);
  if (globalServers)
    for (const [name, raw] of Object.entries(globalServers)) merged.set(name, { raw, scope: "global" });
  const realGlobal = (() => {
    try {
      return realpathSync.native(globalPath);
    } catch {
      return resolve(globalPath);
    }
  })();
  const realProject = (() => {
    try {
      return realpathSync.native(projectPath);
    } catch {
      return resolve(projectPath);
    }
  })();
  if (opts.allowProject && realProject !== realGlobal) {
    let projectMteOk = false;
    try {
      const st = await lstat(join(cwd, ".mte"));
      projectMteOk =
        st.isDirectory() &&
        !st.isSymbolicLink() &&
        isInside(realpathSync.native(cwd), realpathSync.native(join(cwd, ".mte")));
    } catch {
      projectMteOk = false;
    }
    if (projectMteOk) {
      const projectServers = await readConfigFile(projectPath, warn);
      if (projectServers) {
        for (const [name, raw] of Object.entries(projectServers)) {
          if (merged.has(name)) warn(`project MCP server "${name}" shadows global server`);
          merged.set(name, { raw, scope: "project" });
        }
      }
    }
  }
  const servers: LoadedMcpServer[] = [];
  for (const [name, entry] of merged) {
    const res = resolveServerConfig(name, entry.raw, configEnv, cwd, entry.scope, defaultStartup);
    for (const w of res.warnings) warn(w);
    if (res.server) servers.push(res.server);
  }
  return { servers, warnings };
}

// ---------- JSON-RPC error + masking helpers ----------

const safeRpcCode = (code: unknown): number | undefined =>
  typeof code === "number" && Number.isFinite(code)
    ? code
    : typeof code === "string" && /^-?\d+$/.test(code.trim())
      ? Number(code.trim())
      : undefined;

const safeErrorDetails = (
  details: Record<string, string | number | boolean | undefined>,
): Record<string, string | number | boolean> => {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(details)) {
    if (v !== undefined) out[k] = v;
  }
  return out;
};

function makeRpcError(
  serverName: string,
  method: string,
  err: unknown,
  maskFn: (s: string) => string = (s) => s,
): PrivacySafeError {
  const obj = isObj(err) ? err : {};
  const rpcCode = safeRpcCode(obj.code);
  const rawMsg = typeof obj.message === "string" ? obj.message : typeof err === "string" ? err : "";
  const suffix = rpcCode !== undefined ? ` (code ${rpcCode})` : "";
  const maskedMsg = rawMsg !== "" ? maskFn(rawMsg) : "";
  const e = new PrivacySafeError(
    "MCP_RPC_ERROR",
    `MCP error in ${method}${suffix}${maskedMsg !== "" ? `: ${maskedMsg}` : ""}`,
    safeErrorDetails({ server: serverName, method, rpcCode }),
  );
  if (maskedMsg !== "") {
    Object.defineProperty(e, "__mcpRpcClientMessage", {
      value: maskedMsg,
      enumerable: false,
      configurable: true,
    });
  }
  if (/protocol\s*version|unsupported.*version|version.*not.*support/i.test(rawMsg)) {
    Object.defineProperty(e, "__mcpUnsupportedProtocol", {
      value: true,
      enumerable: false,
      configurable: true,
    });
  }
  return e;
}

const isUnsupportedProtocolError = (e: unknown): boolean =>
  e instanceof Error && (e as unknown as { __mcpUnsupportedProtocol?: unknown }).__mcpUnsupportedProtocol === true;

const rpcClientMessageOf = (e: unknown): string | undefined => {
  if (!(e instanceof Error)) return undefined;
  const msg = (e as unknown as { __mcpRpcClientMessage?: unknown }).__mcpRpcClientMessage;
  return typeof msg === "string" ? msg : undefined;
};

// Rebuild an RPC error without the server-supplied client message for privacy-safe contexts.
const safeRpcWithoutClientMessage = (e: PrivacySafeError, toolName: string): PrivacySafeError => {
  const rpcCode = e.details.rpcCode;
  const method = String(e.details.method ?? "tools/call");
  return new PrivacySafeError(
    "MCP_RPC_ERROR",
    `MCP error in ${method}${rpcCode !== undefined ? ` (code ${rpcCode})` : ""}`,
    { ...e.details, tool: toolName },
  );
};

const markMcpTimeout = <T extends Error>(e: T): T => {
  Object.defineProperty(e, "__mcpTimeout", { value: true, enumerable: false, configurable: true });
  return e;
};

const markMcpAbort = <T extends Error>(e: T): T => {
  Object.defineProperty(e, "__mcpAbort", { value: true, enumerable: false, configurable: true });
  return e;
};

const isMcpTimeout = (e: unknown): boolean =>
  e instanceof PrivacySafeError
    ? e.code === "MCP_TIMEOUT" || (e as unknown as { __mcpTimeout?: unknown }).__mcpTimeout === true
    : e instanceof Error && (e as unknown as { __mcpTimeout?: unknown }).__mcpTimeout === true;
const isMcpAbort = (e: unknown): boolean =>
  e instanceof PrivacySafeError
    ? e.code === "MCP_ABORTED" || (e as unknown as { __mcpAbort?: unknown }).__mcpAbort === true
    : e instanceof Error && (e as unknown as { __mcpAbort?: unknown }).__mcpAbort === true;

const timeoutSafeError = (serverName: string, method: string, timeoutMs: number): PrivacySafeError =>
  markMcpTimeout(
    new PrivacySafeError(
      "MCP_TIMEOUT",
      `MCP request "${method}" on server "${serverName}" timed out after ${timeoutMs}ms`,
      { server: serverName, method },
    ),
  );

const abortSafeError = (serverName: string, method: string): PrivacySafeError =>
  markMcpAbort(new PrivacySafeError("MCP_ABORTED", `MCP request "${method}" aborted`, { server: serverName, method }));

const transportSafeError = (
  code: "MCP_TRANSPORT_ERROR" | "MCP_INVALID_JSON" | "MCP_HTTP_ERROR" | "MCP_PROCESS_EXITED",
  serverName: string,
  message: string,
  details: Record<string, string | number | boolean | undefined> = {},
): PrivacySafeError => new PrivacySafeError(code, message, safeErrorDetails({ server: serverName, ...details }));

function maskError(e: unknown, _maskFn: (s: string) => string, serverName: string, method = ""): Error {
  if (e instanceof PrivacySafeError) return e;
  return new PrivacySafeError(
    "MCP_TRANSPORT_ERROR",
    `MCP server "${serverName}" transport error${method ? ` for "${method}"` : ""}`,
    safeErrorDetails({ server: serverName, method: method || undefined }),
  );
}

const hasRpcPayload = (item: Record<string, unknown>): boolean =>
  "result" in item || (item.error !== undefined && item.error !== null);
const isRpcResponse = (item: Record<string, unknown>): boolean =>
  hasRpcPayload(item) && (typeof item.method !== "string" || item.method.trim().length === 0);
const isRpcRequest = (item: Record<string, unknown>): boolean =>
  typeof item.method === "string" && (item.method.trim().length > 0 || !hasRpcPayload(item));

function rpcResponseOf(parsed: unknown, id: number): Record<string, unknown> | undefined {
  const matches = (item: unknown): item is Record<string, unknown> =>
    isObj(item) && isRpcResponse(item) && (item.id === id || (typeof item.id === "string" && item.id === String(id)));
  if (Array.isArray(parsed)) {
    const hit = parsed.find(matches);
    return hit;
  }
  return matches(parsed) ? parsed : undefined;
}

// ---------- transport interface ----------

type InternalTransport = {
  request(method: string, params: unknown, opts?: McpRequestOpts): Promise<unknown>;
  notify(method: string, params?: unknown, opts?: McpRequestOpts): Promise<void>;
  close(): Promise<void>;
  onFatal(handler: (err: Error) => void): void;
};

type Pending = {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
};

// ---------- stdio transport ----------

async function createStdioTransport(
  serverName: string,
  config: McpServerConfig,
  baseCwd: string,
  secrets: string[],
  protectedPaths?: readonly string[],
  onNotification?: (method: string, params: unknown) => void,
  opts: {
    safeErrors?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    winJobBackend?: WindowsJobBackend;
    forceWindowsJob?: boolean;
  } = {},
): Promise<InternalTransport> {
  const safeErrors = opts.safeErrors === true;
  const command = config.command ?? "";
  const args = config.args ?? [];
  const cwd = config.cwd ?? baseCwd;
  const posix = process.platform !== "win32";
  const maskFn = (s: string) => maskSecrets(s, secrets);
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let closed = false;
  let exited = false;
  let exitError: Error | undefined;
  let fatalError: Error | undefined;
  const fatalHandlers: Array<(err: Error) => void> = [];
  const reportFatal = (err: Error) => {
    if (fatalError) return;
    fatalError = err;
    for (const handler of fatalHandlers.splice(0)) {
      try {
        handler(err);
      } catch {}
    }
  };
  const onFatal = (handler: (err: Error) => void) => {
    if (fatalError) {
      queueMicrotask(() => {
        try {
          handler(fatalError!);
        } catch {}
      });
    } else {
      fatalHandlers.push(handler);
    }
  };

  const configInside =
    hasProtectedEnvFileAbove(cwd, protectedPaths) || hasProtectedEnvFileAbove(baseCwd, protectedPaths);

  let proc: Bun.PipedSubprocess;
  let supervised: WindowsSupervisedProcess | undefined;
  try {
    const env = buildStdioEnv(process.env, config.env, { configInside });
    if (!posix || opts.forceWindowsJob === true) {
      supervised = await launchWindowsSupervisedStdio({
        command,
        args,
        cwd,
        env,
        serverName,
        timeoutMs: opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        signal: opts.signal,
        maskFn,
        backend: opts.winJobBackend,
        force: opts.forceWindowsJob,
      });
      proc = supervised.proc;
    } else {
      proc = Bun.spawn<"pipe", "pipe", "pipe">([command, ...args], {
        cwd,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: true,
      });
    }
  } catch (e) {
    if (safeErrors) {
      throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, `failed to start MCP server "${serverName}"`, {
        reason: "spawn_failed",
      });
    }
    throw new Error(maskFn(`failed to start MCP server "${serverName}": ${errText(e)}`));
  }

  const rejectAll = (reason: Error) => {
    for (const [id, entry] of [...pending.entries()]) {
      pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);
      entry.reject(reason);
    }
  };

  const settle = (id: number, ok: boolean, value: unknown) => {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (p.timer) clearTimeout(p.timer);
    if (p.signal && p.onAbort) p.signal.removeEventListener("abort", p.onAbort);
    if (ok) p.resolve(value);
    else p.reject(value as Error);
  };

  const handleMessage = (msg: unknown, allowNullIdError = true) => {
    if (!isObj(msg)) return;
    if (isRpcRequest(msg)) {
      if (msg.id !== undefined && msg.id !== null) {
        const reply =
          (msg.method as string).trim() === ""
            ? { jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Invalid Request" } }
            : msg.method === "ping"
              ? { jsonrpc: "2.0", id: msg.id, result: {} }
              : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
        writeJson(reply).catch(() => {});
      } else if (typeof msg.method === "string" && msg.method.trim() !== "") {
        try {
          onNotification?.(msg.method, msg.params);
        } catch {}
      }
      return; // server-initiated requests answered above; notifications forwarded to onNotification
    }
    if ((msg.id === null || msg.id === undefined) && msg.error !== undefined && msg.error !== null) {
      if (allowNullIdError && pending.size === 1) {
        const [onlyId, onlyPending] = pending.entries().next().value!;
        settle(onlyId, false, makeRpcError(serverName, onlyPending.method, msg.error, maskFn));
      }
      return;
    }
    if (typeof msg.id !== "number" && typeof msg.id !== "string") return;
    const id = typeof msg.id === "number" ? msg.id : /^(?:0|[1-9]\d*)$/.test(msg.id) ? Number(msg.id) : NaN;
    if (!Number.isSafeInteger(id)) return;
    const p = pending.get(id);
    if (!p) return;
    if (msg.error !== undefined && msg.error !== null)
      settle(id, false, makeRpcError(serverName, p.method, msg.error, maskFn));
    else if ("result" in msg) settle(id, true, msg.result);
  };

  let closeTransport: (() => Promise<void>) | undefined;

  const handleLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      const err = new PrivacySafeError("MCP_INVALID_JSON", `MCP server "${serverName}" sent malformed JSON`, {
        server: serverName,
      });
      rejectAll(err);
      reportFatal(err);
      void closeTransport?.();
      return;
    }
    if (Array.isArray(msg)) {
      const pendingBeforeBatch = pending.size;
      const deferred: unknown[] = [];
      for (const item of msg) {
        if (isObj(item) && isRpcResponse(item) && (item.id === null || item.id === undefined)) {
          deferred.push(item);
        } else {
          handleMessage(item, false);
        }
      }
      if (pendingBeforeBatch === 1 && pending.size === 1) {
        for (const item of deferred) handleMessage(item, true);
      }
      return;
    }
    handleMessage(msg, true);
  };

  const decoder = new TextDecoder();
  let stdoutBuf = "";
  const outReader = proc.stdout.getReader();
  const pumpOut = (async () => {
    try {
      for (;;) {
        const r = await outReader.read();
        if (r.done) break;
        stdoutBuf += decoder.decode(r.value, { stream: true });
        const lines = stdoutBuf.split(/\r?\n/);
        stdoutBuf = lines.pop() ?? "";
        let tooLong = stdoutBuf.length > MAX_STDOUT_LINE_BYTES;
        if (!tooLong) {
          for (const line of lines) {
            if (line.length > MAX_STDOUT_LINE_BYTES) {
              tooLong = true;
              break;
            }
            handleLine(line);
            if (fatalError) break;
          }
        }
        if (fatalError) break;
        if (tooLong) {
          stdoutBuf = "";
          const err = new PrivacySafeError(
            "MCP_TRANSPORT_ERROR",
            `MCP server "${serverName}" exceeded max line length`,
            { server: serverName, reason: "max_line_length" },
          );
          rejectAll(err);
          reportFatal(err);
          void closeTransport?.();
          break;
        }
      }
      stdoutBuf += decoder.decode();
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
    } catch {
      // stream closed/cancelled
    }
  })();

  // Drain stderr so the child never blocks on a full pipe. Raw stderr is never surfaced:
  // only a masked, bounded tail is kept for legacy (non-privacy) startup diagnostics.
  const stderrDecoder = new TextDecoder();
  const STDERR_DIAGNOSTIC_MAX = 4_096;
  let stderrBuf = "";
  const errReader = proc.stderr.getReader();
  const pumpErr = (async () => {
    try {
      for (;;) {
        const r = await errReader.read();
        if (r.done) break;
        if (safeErrors) continue;
        stderrBuf += stderrDecoder.decode(r.value, { stream: true });
        if (stderrBuf.length > STDERR_DIAGNOSTIC_MAX) stderrBuf = stderrBuf.slice(-STDERR_DIAGNOSTIC_MAX);
      }
      if (!safeErrors) {
        stderrBuf += stderrDecoder.decode();
        if (stderrBuf.length > STDERR_DIAGNOSTIC_MAX) stderrBuf = stderrBuf.slice(-STDERR_DIAGNOSTIC_MAX);
      }
    } catch {
      // stream closed/cancelled
    }
  })();

  const exitReason = (code: number | null): PrivacySafeError => {
    const exitCode = typeof code === "number" ? code : undefined;
    const codeText = exitCode !== undefined ? ` (code ${exitCode})` : "";
    const tail = safeErrors ? "" : maskFn(stderrBuf.trim()).slice(-400);
    return new PrivacySafeError(
      "MCP_PROCESS_EXITED",
      `MCP server "${serverName}" exited${codeText}${tail ? `: ${tail}` : ""}`,
      safeErrorDetails({ server: serverName, exitCode }),
    );
  };

  const onExit = proc.exited.then(async (code) => {
    await Promise.race([Promise.allSettled([pumpOut, pumpErr]), Bun.sleep(50)]);
    exited = true;
    exitError = exitReason(code);
    rejectAll(exitError);
    if (!closed) {
      reportFatal(exitError);
      if (supervised) void close();
    }
  });
  onExit.catch(() => {});

  const writeJson = async (obj: unknown): Promise<void> => {
    if (closed) throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP server "${serverName}" is closed`);
    if (exited)
      throw (
        exitError ?? transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP server "${serverName}" is not running`)
      );
    try {
      await proc.stdin.write(JSON.stringify(obj) + "\n");
      await proc.stdin.flush();
    } catch {
      throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, `failed to write to MCP server "${serverName}"`, {
        reason: "write_failed",
      });
    }
  };

  const request = (method: string, params: unknown, opts: McpRequestOpts = {}): Promise<unknown> => {
    if (closed)
      return Promise.reject(
        transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP server "${serverName}" is closed`),
      );
    if (exited)
      return Promise.reject(
        exitError ?? transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP server "${serverName}" is not running`),
      );
    if (opts.signal?.aborted) return Promise.reject(abortSafeError(serverName, method));
    const id = nextId++;
    const timeoutMs = Math.max(1, Math.min(opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, MAX_TIMER));
    const notifyCancelled = (reason: string) => {
      if (method !== "tools/call" || closed) return;
      const msg = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason } };
      writeJson(msg).catch(() => {});
    };
    return new Promise((resolve, reject) => {
      const entry: Pending = { method, resolve, reject, signal: opts.signal };
      entry.timer = setTimeout(() => {
        settle(id, false, timeoutSafeError(serverName, method, timeoutMs));
        notifyCancelled(`request timed out after ${timeoutMs}ms`);
      }, timeoutMs);
      if (opts.signal) {
        entry.onAbort = () => {
          settle(id, false, abortSafeError(serverName, method));
          notifyCancelled("request aborted");
        };
        opts.signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      pending.set(id, entry);
      writeJson({ jsonrpc: "2.0", id, method, params: params ?? {} }).catch((e) => {
        settle(id, false, maskError(e, maskFn, serverName, method));
      });
    });
  };

  const notify = async (method: string, params?: unknown, opts: McpRequestOpts = {}): Promise<void> => {
    if (opts.signal?.aborted) throw abortSafeError(serverName, method);
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    await writeJson(msg);
  };

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      rejectAll(transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP server "${serverName}" closed`));
      try {
        const ended = proc.stdin.end();
        if (ended && typeof (ended as any).catch === "function") (ended as any).catch(() => {});
      } catch {
        // stdin already gone
      }
      if (supervised) {
        try {
          await supervised.closeTree({ graceMs: 300, terminateWaitMs: 1500 });
        } catch {
          // best-effort cleanup; reader teardown below still runs
        }
      } else {
        const pid = proc.pid;
        const signalTree = (sig: "SIGTERM" | "SIGKILL") => {
          try {
            if (posix && pid) process.kill(-pid, sig);
            else proc.kill(sig);
          } catch {
            try {
              proc.kill(sig);
            } catch {
              // already gone
            }
          }
        };
        try {
          outReader.cancel().catch(() => {});
          errReader.cancel().catch(() => {});
        } catch {
          // reader already closed
        }
        if (proc.exitCode === null) {
          signalTree("SIGTERM");
          await Promise.race([proc.exited, Bun.sleep(200)]);
        }
        if (proc.exitCode === null) {
          signalTree("SIGKILL");
          await Promise.race([proc.exited, Bun.sleep(500)]);
        }
      }
      try {
        outReader.cancel().catch(() => {});
        errReader.cancel().catch(() => {});
      } catch {
        // reader already closed
      }
      await Promise.race([Promise.allSettled([pumpOut, pumpErr]), Bun.sleep(100)]);
    })();
    return closePromise;
  };
  closeTransport = close;

  return { request, notify, close, onFatal };
}

// ---------- Streamable HTTP transport ----------

function rpcNullIdError(parsed: unknown): Record<string, unknown> | undefined {
  const matches = (item: unknown): item is Record<string, unknown> =>
    isObj(item) &&
    isRpcResponse(item) &&
    (item.id === null || item.id === undefined) &&
    item.error !== undefined &&
    item.error !== null;
  if (Array.isArray(parsed)) return parsed.find(matches);
  return matches(parsed) ? parsed : undefined;
}

async function readBoundedText(res: Response, maxBytes = MAX_HTTP_BODY_BYTES, serverName = ""): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      total += r.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw transportSafeError(
          "MCP_TRANSPORT_ERROR",
          serverName,
          `MCP HTTP response exceeds max size (${maxBytes} bytes)`,
          { reason: "response_too_large" },
        );
      }
      chunks.push(r.value);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

type McpHttpFetchOpts = {
  allowInsecureLoopback?: boolean;
  lookup?: (host: string) => Promise<string[]>;
};

type PinnedLoopbackAddress = { address: string; family: 4 | 6 };

const loopbackVerificationError = (serverName: string, host: string): Error =>
  transportSafeError(
    "MCP_TRANSPORT_ERROR",
    serverName,
    `MCP HTTP loopback verification failed for "${host}": resolved to non-loopback address`,
    { reason: "loopback_verification_failed" },
  );

async function verifyLoopbackAddresses(
  serverName: string,
  hostname: string,
  lookup?: (host: string) => Promise<string[]>,
  signal?: AbortSignal,
): Promise<PinnedLoopbackAddress[]> {
  if (signal?.aborted) {
    const r = signal.reason;
    throw r instanceof Error ? r : new Error(typeof r === "string" && r ? r : "aborted");
  }
  const host = stripIpDecorations(hostname);
  if (isLoopbackIp(hostname)) {
    const version = isIP(host);
    if (version !== 4 && version !== 6) throw loopbackVerificationError(serverName, host);
    return [{ address: host, family: version }];
  }
  const raceAbort = <T>(p: Promise<T>): Promise<T> => {
    if (!signal) return p;
    if (signal.aborted) {
      const r = signal.reason;
      return Promise.reject(r instanceof Error ? r : new Error(typeof r === "string" && r ? r : "aborted"));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const r = signal.reason;
        reject(r instanceof Error ? r : new Error(typeof r === "string" && r ? r : "aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      p.then(
        (v) => {
          signal.removeEventListener("abort", onAbort);
          resolve(v);
        },
        (e) => {
          signal.removeEventListener("abort", onAbort);
          reject(e);
        },
      );
    });
  };
  let addresses: string[];
  try {
    const pending = lookup
      ? Promise.resolve(lookup(host))
      : dnsLookup(host, { all: true, verbatim: true }).then((list) => list.map((a) => a.address));
    addresses = await raceAbort(pending);
  } catch (e) {
    if (signal?.aborted) throw e;
    throw loopbackVerificationError(serverName, host);
  }
  if (signal?.aborted) {
    const r = signal.reason;
    throw r instanceof Error ? r : new Error(typeof r === "string" && r ? r : "aborted");
  }
  if (!Array.isArray(addresses) || addresses.length === 0) throw loopbackVerificationError(serverName, host);
  const pinned: PinnedLoopbackAddress[] = [];
  for (const address of addresses) {
    if (typeof address !== "string" || !isLoopbackIp(address)) throw loopbackVerificationError(serverName, host);
    const clean = stripIpDecorations(address);
    const version = isIP(clean);
    if (version !== 4 && version !== 6) throw loopbackVerificationError(serverName, host);
    pinned.push({ address: clean, family: version });
  }
  return pinned;
}

function pinnedLoopbackFetch(
  url: URL,
  addresses: readonly PinnedLoopbackAddress[],
  init: RequestInit,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    let host = url.hostname;
    if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
    const signal = init.signal ?? undefined;
    const requestHeaders = new Headers(init.headers ?? undefined);
    const headers: Record<string, string> = {};
    requestHeaders.forEach((value, key) => {
      headers[key] = value;
    });
    headers.host = url.host;
    if (!requestHeaders.has("accept-encoding")) headers["accept-encoding"] = "identity";
    let body: string | Uint8Array | undefined;
    if (typeof init.body === "string") body = init.body;
    else if (init.body instanceof Uint8Array) body = init.body;
    else if (init.body instanceof ArrayBuffer) body = new Uint8Array(init.body);
    if (body !== undefined && !requestHeaders.has("content-length")) {
      const len = typeof body === "string" ? new TextEncoder().encode(body).byteLength : body.byteLength;
      headers["content-length"] = String(len);
    }
    let settled = false;
    let streamEnded = false;
    let activeRes: http.IncomingMessage | undefined;
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const cleanupAbort = () => signal?.removeEventListener("abort", onAbort);
    const toErr = (r: unknown) => (r instanceof Error ? r : new Error(String(r)));
    // Reject pre-aborted signals BEFORE creating req/socket so req.destroy() can never emit an uncaught 'error'.
    if (signal?.aborted) {
      fail(toErr(signal.reason ?? new Error("aborted")));
      return;
    }
    const req = http.request(
      {
        protocol: "http:",
        hostname: host,
        port: url.port ? Number(url.port) : 80,
        path: `${url.pathname}${url.search}`,
        method: init.method ?? "GET",
        headers,
        agent: false, // never reuse sockets; ambient HTTP_PROXY/ALL_PROXY cannot hijack loopback traffic
        lookup(_h: string, lopts: unknown, cb: (...args: any[]) => void) {
          const all = typeof lopts === "object" && lopts !== null && (lopts as { all?: boolean }).all;
          if (all)
            cb(
              null,
              addresses.map((a) => ({ address: a.address, family: a.family })),
            );
          else cb(null, addresses[0]!.address, addresses[0]!.family);
        },
      },
      (res) => {
        if (settled) {
          res.destroy();
          return;
        }
        res.pause();
        try {
          const responseHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) for (const item of v) responseHeaders.append(k, item);
            else if (typeof v === "string") responseHeaders.set(k, v);
          }
          const status = res.statusCode ?? 500;
          const nullBody = status === 204 || status === 205 || status === 304;
          if (nullBody) {
            cleanupAbort();
            res.destroy();
            const response = new Response(null, { status, headers: responseHeaders });
            settled = true;
            resolve(response);
            return;
          }
          activeRes = res;
          let attached = false;
          let hasEarlyError = false;
          let earlyError: unknown;
          res.on("error", (e) => {
            if (!attached) {
              earlyError = e;
              hasEarlyError = true;
              return;
            }
            if (streamEnded) return;
            streamEnded = true;
            cleanupAbort();
            try {
              streamController?.error(e);
            } catch {}
          });
          const attach = (controller: ReadableStreamDefaultController<Uint8Array>) => {
            if (attached) return;
            attached = true;
            if (streamEnded) return;
            if (hasEarlyError) {
              streamEnded = true;
              cleanupAbort();
              try {
                controller.error(earlyError);
              } catch {}
              return;
            }
            if (signal?.aborted) {
              onAbort();
              return;
            }
            if (res.readableEnded) {
              streamEnded = true;
              cleanupAbort();
              try {
                controller.close();
              } catch {}
              return;
            }
            if (res.destroyed && res.readableLength === 0) {
              streamEnded = true;
              cleanupAbort();
              try {
                controller.error(new Error("response stream closed"));
              } catch {}
              return;
            }
            res.on("data", (chunk: Buffer | Uint8Array) => {
              if (streamEnded) return;
              try {
                controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
                if ((controller.desiredSize ?? 0) <= 0) res.pause();
              } catch {
                streamEnded = true;
                cleanupAbort();
                res.destroy();
              }
            });
            res.on("end", () => {
              if (streamEnded) return;
              streamEnded = true;
              cleanupAbort();
              try {
                controller.close();
              } catch {}
            });
            res.on("close", () => {
              if (streamEnded || res.readableEnded || res.readableLength > 0) return;
              streamEnded = true;
              cleanupAbort();
              try {
                controller.error(new Error("response stream closed prematurely"));
              } catch {}
            });
          };
          const stream = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                streamController = controller;
              },
              pull(controller) {
                if (streamEnded) return;
                if (!attached) attach(controller);
                if (!streamEnded) res.resume();
              },
              cancel() {
                if (streamEnded) return;
                streamEnded = true;
                cleanupAbort();
                res.destroy();
              },
            },
            { highWaterMark: 0 },
          );
          const response = new Response(stream, { status, headers: responseHeaders });
          settled = true;
          resolve(response);
        } catch (e) {
          cleanupAbort();
          res.destroy();
          fail(e);
        }
      },
    );
    const onAbort = () => {
      const err = toErr(signal?.reason ?? new Error("aborted"));
      if (activeRes) {
        if (streamEnded) return;
        streamEnded = true;
        cleanupAbort();
        activeRes.destroy(err);
        try {
          streamController?.error(err);
        } catch {}
        return;
      }
      req.destroy(err);
      fail(err);
    };
    req.on("error", (e) => {
      if (!settled) {
        cleanupAbort();
        fail(e);
      }
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

async function fetchMcpLoopbackHttp(
  serverName: string,
  current: URL,
  init: RequestInit,
  opts: McpHttpFetchOpts,
): Promise<Response> {
  const addresses = await verifyLoopbackAddresses(serverName, current.hostname, opts.lookup, init.signal ?? undefined);
  return pinnedLoopbackFetch(current, addresses, init);
}

const assertLoopbackHttpAllowed = (serverName: string, url: URL, opts: McpHttpFetchOpts): void => {
  if (url.protocol !== "http:") return;
  if (opts.allowInsecureLoopback !== true) {
    throw transportSafeError(
      "MCP_TRANSPORT_ERROR",
      serverName,
      'MCP HTTP URL requires https:// (set "allowInsecureLoopback": true for loopback development)',
      { reason: "https_required" },
    );
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw transportSafeError(
      "MCP_TRANSPORT_ERROR",
      serverName,
      "MCP HTTP allowInsecureLoopback only permits loopback hosts (127.0.0.1, ::1, localhost)",
      { reason: "non_loopback_refused" },
    );
  }
};

async function fetchMcpSameOrigin(
  serverName: string,
  startUrl: string,
  init: RequestInit,
  opts: McpHttpFetchOpts = {},
): Promise<Response> {
  let current = new URL(startUrl);
  for (let redirects = 0; ; redirects++) {
    if (current.protocol === "http:") assertLoopbackHttpAllowed(serverName, current, opts);
    const res =
      current.protocol === "http:"
        ? await fetchMcpLoopbackHttp(serverName, current, init, opts)
        : await fetch(current.toString(), { ...init, redirect: "manual" });
    if (!REDIRECT_STATUSES.includes(res.status)) return res;
    const location = res.headers.get("location");
    res.body?.cancel().catch(() => {});
    if (!location)
      throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, "MCP redirect without a Location header");
    if (redirects >= 5) throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, "MCP too many redirects (max 5)");
    let next: URL;
    try {
      next = new URL(location, current);
    } catch {
      throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, "MCP redirect URL is invalid");
    }
    if (next.protocol !== "http:" && next.protocol !== "https:")
      throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, "MCP redirect URL must be http:// or https://");
    if (current.protocol === "https:" && next.protocol === "http:")
      throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, "MCP redirect from https to http is not allowed");
    if (next.origin !== current.origin)
      throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, "MCP cross-origin redirect refused");
    if (res.status !== 307 && res.status !== 308)
      throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP HTTP ${res.status} redirect on POST refused`, {
        reason: "redirect_refused",
        status: res.status,
      });
    current = next;
  }
}

async function readSseResult(
  serverName: string,
  res: Response,
  id: number,
  method: string,
  isTimedOut: () => boolean,
  timeoutMs: number,
  maskFn: (s: string) => string = (s) => s,
): Promise<unknown> {
  if (!res.body)
    throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP server returned an empty SSE body for ${method}`, {
      reason: "empty_sse_body",
    });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let dataLines: string[] = [];
  let dataBytes = 0;
  let totalBytes = 0;
  let found: Record<string, unknown> | undefined; // a matching JSON-RPC response object

  const dispatch = () => {
    const raw = dataLines.join("\n");
    dataLines = [];
    dataBytes = 0;
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "[DONE]") return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return; // ignore unparseable SSE events / non-JSON keepalives
    }
    const hit = rpcResponseOf(parsed, id) ?? rpcNullIdError(parsed);
    if (hit) found = hit;
  };
  const processLine = (line: string) => {
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      dataBytes += value.length + 1;
      if (dataBytes > MAX_HTTP_BODY_BYTES)
        throw transportSafeError(
          "MCP_TRANSPORT_ERROR",
          serverName,
          `MCP SSE event exceeds max size (${MAX_HTTP_BODY_BYTES} bytes)`,
          { reason: "sse_event_too_large" },
        );
      dataLines.push(value);
    }
  };

  try {
    while (!found) {
      const r = await reader.read();
      if (r.done) break;
      totalBytes += r.value.byteLength;
      if (totalBytes > MAX_HTTP_BODY_BYTES)
        throw transportSafeError(
          "MCP_TRANSPORT_ERROR",
          serverName,
          `MCP SSE stream exceeds max size (${MAX_HTTP_BODY_BYTES} bytes)`,
          { reason: "sse_stream_too_large" },
        );
      buf += decoder.decode(r.value, { stream: true });
      if (buf.length > MAX_HTTP_BODY_BYTES)
        throw transportSafeError(
          "MCP_TRANSPORT_ERROR",
          serverName,
          `MCP SSE stream exceeds max buffer size (${MAX_HTTP_BODY_BYTES} bytes)`,
          { reason: "sse_buffer_too_large" },
        );
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length > MAX_HTTP_BODY_BYTES)
          throw transportSafeError(
            "MCP_TRANSPORT_ERROR",
            serverName,
            `MCP SSE line exceeds max size (${MAX_HTTP_BODY_BYTES} bytes)`,
            { reason: "sse_line_too_large" },
          );
        processLine(line);
        if (found) break;
      }
    }
    if (!found) {
      buf += decoder.decode();
      if (buf) processLine(buf);
      if (!found && dataLines.length > 0) dispatch();
    }
  } finally {
    await reader.cancel().catch(() => {});
  }

  if (!found) {
    if (isTimedOut()) throw timeoutSafeError(serverName, method, timeoutMs);
    throw transportSafeError(
      "MCP_TRANSPORT_ERROR",
      serverName,
      `MCP server SSE stream ended without a response for ${method}`,
      { reason: "sse_stream_ended" },
    );
  }
  if (found.error !== undefined && found.error !== null) throw makeRpcError(serverName, method, found.error, maskFn);
  return found.result;
}

function createHttpTransport(
  serverName: string,
  config: McpServerConfig,
  secrets: string[],
  lookup?: (host: string) => Promise<string[]>,
): InternalTransport {
  const url = config.url ?? "";
  const fetchOpts: McpHttpFetchOpts = {
    allowInsecureLoopback: config.allowInsecureLoopback === true,
    lookup,
  };
  const defaultHeaders: Record<string, string> = {};
  setHeaderCI(defaultHeaders, "Content-Type", "application/json");
  setHeaderCI(defaultHeaders, "Accept", "application/json, text/event-stream");
  for (const [k, v] of Object.entries(config.headers ?? {})) setHeaderCI(defaultHeaders, k, v);
  const maskFn = (s: string) => maskSecrets(s, secrets);
  let sessionId: string | undefined;
  let nextId = 1;
  let closed = false;
  const fatalHandlers: Array<(err: Error) => void> = [];
  let fatalError: Error | undefined;
  const reportFatal = (err: Error) => {
    if (fatalError) return;
    fatalError = err;
    for (const handler of fatalHandlers.splice(0)) {
      try {
        handler(err);
      } catch {}
    }
  };

  const sendCancelled = (requestId: unknown, reason: string) => {
    if (closed || requestId === undefined) return;
    const msg = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason } };
    const headers: Record<string, string> = { ...defaultHeaders };
    if (sessionId !== undefined) setHeaderCI(headers, "Mcp-Session-Id", sessionId);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_000);
    timer.unref?.();
    void fetchMcpSameOrigin(
      serverName,
      url,
      { method: "POST", headers, body: JSON.stringify(msg), signal: controller.signal },
      fetchOpts,
    )
      .then((res) => res.body?.cancel().catch(() => {}))
      .catch(() => {})
      .finally(() => clearTimeout(timer));
  };

  const post = async (
    msg: Record<string, unknown>,
    opts: McpRequestOpts,
    readResponse: boolean,
    method: string,
  ): Promise<unknown> => {
    if (closed) throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP server "${serverName}" is closed`);
    if (opts.signal?.aborted) throw abortSafeError(serverName, method);
    const timeoutMs = Math.max(1, Math.min(opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, MAX_TIMER));
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const signal = opts.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
    try {
      const headers: Record<string, string> = { ...defaultHeaders };
      if (sessionId !== undefined) setHeaderCI(headers, "Mcp-Session-Id", sessionId);
      const res = await fetchMcpSameOrigin(
        serverName,
        url,
        { method: "POST", headers, body: JSON.stringify(msg), signal },
        fetchOpts,
      );
      const sid = res.headers.get("mcp-session-id");
      if (sid !== null && sid.trim() !== "") sessionId = sid;
      if (!res.ok) {
        await readBoundedText(res, MAX_HTTP_BODY_BYTES, serverName).catch(() => "");
        throw new PrivacySafeError(
          "MCP_HTTP_ERROR",
          `MCP HTTP ${res.status} for "${method}" on server "${serverName}" (body [redacted])`,
          { server: serverName, status: res.status, method },
        );
      }
      if (!readResponse) {
        if (res.body) await res.body.cancel().catch(() => {});
        return undefined;
      }
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        return await readSseResult(serverName, res, msg.id as number, method, () => timedOut, timeoutMs, maskFn);
      }
      const text = await readBoundedText(res, MAX_HTTP_BODY_BYTES, serverName);
      if (!text.trim())
        throw transportSafeError(
          "MCP_TRANSPORT_ERROR",
          serverName,
          `MCP server "${serverName}" returned an empty response for ${method}`,
          { reason: "empty_response", method },
        );
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new PrivacySafeError(
          "MCP_INVALID_JSON",
          `MCP server "${serverName}" returned invalid JSON for ${method}`,
          { server: serverName, method },
        );
      }
      const hit = rpcResponseOf(parsed, msg.id as number) ?? rpcNullIdError(parsed);
      if (!hit) {
        throw transportSafeError(
          "MCP_TRANSPORT_ERROR",
          serverName,
          `MCP server "${serverName}" returned a response with mismatched id for ${method}`,
          { reason: "mismatched_id", method },
        );
      }
      if (hit.error !== undefined && hit.error !== null) throw makeRpcError(serverName, method, hit.error, maskFn);
      return hit.result;
    } catch (e) {
      if (timedOut) {
        if (method === "tools/call") sendCancelled(msg.id, `request timed out after ${timeoutMs}ms`);
        throw timeoutSafeError(serverName, method, timeoutMs);
      }
      if (opts.signal?.aborted) {
        if (method === "tools/call") sendCancelled(msg.id, "request aborted");
        throw abortSafeError(serverName, method);
      }
      if (e instanceof PrivacySafeError) {
        const fatal =
          e.code === "MCP_INVALID_JSON" ||
          (e.code === "MCP_TRANSPORT_ERROR" && !e.message.includes("cross-origin redirect refused"));
        if (fatal) reportFatal(e);
        throw e;
      }
      const masked = maskError(e, maskFn, serverName, method);
      reportFatal(masked);
      throw masked;
    } finally {
      clearTimeout(timer);
    }
  };

  const request = async (method: string, params: unknown, opts: McpRequestOpts = {}): Promise<unknown> => {
    if (closed) throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP server "${serverName}" is closed`);
    if (opts.signal?.aborted) throw abortSafeError(serverName, method);
    const id = nextId++;
    return post({ jsonrpc: "2.0", id, method, params: params ?? {} }, opts, true, method);
  };

  const notify = async (method: string, params?: unknown, opts: McpRequestOpts = {}): Promise<void> => {
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    await post(msg, opts, false, method);
  };

  const close = async (): Promise<void> => {
    closed = true;
  };

  const onFatal = (handler: (err: Error) => void) => {
    if (fatalError) {
      const err = fatalError;
      queueMicrotask(() => {
        try {
          handler(err);
        } catch {}
      });
    } else {
      fatalHandlers.push(handler);
    }
  };

  return { request, notify, close, onFatal };
}

// ---------- tools/call result flattening ----------

export function flattenMcpContent(result: unknown): string {
  const r = isObj(result) ? result : {};
  const parts: string[] = [];
  if (Array.isArray(r.content)) {
    for (const entry of r.content) {
      if (!isObj(entry)) {
        parts.push(String(entry));
        continue;
      }
      const type = entry.type;
      if (type === "text") {
        parts.push(typeof entry.text === "string" ? entry.text : String(entry.text ?? ""));
      } else if (type === "resource") {
        const resource = entry.resource;
        if (isObj(resource) && typeof resource.text === "string") parts.push(resource.text);
        else if (isObj(resource) && typeof resource.uri === "string") parts.push(resource.uri);
        else parts.push(safeJson(resource ?? entry));
      } else if (type === "image") {
        const mime =
          typeof entry.mimeType === "string" && entry.mimeType !== ""
            ? entry.mimeType
            : typeof entry.mime_type === "string" && entry.mime_type !== ""
              ? entry.mime_type
              : "unknown";
        parts.push(`[image: ${mime}]`);
      } else {
        parts.push(safeJson(entry));
      }
    }
  }
  let text = parts.join("\n");
  if (text === "" && r.structuredContent !== undefined) text = safeJson(r.structuredContent);
  return text;
}

const completionMarker = (limit: number) => ({
  truncated: true,
  limitBytes: limit,
  message: `structuredContent exceeded ${Math.floor(limit / 1024)} KiB limit and was omitted`,
});

function formatMcpToolCallResult(result: unknown, server: LoadedMcpServer): ToolOutput {
  const r = isObj(result) ? result : {};
  const maskOut = (s: string) => maskSecrets(s, server.outputSecrets);
  let blocks: StructuredToolBlock[] = [];
  const textParts: string[] = [];
  if (Array.isArray(r.content)) {
    for (const entry of r.content) {
      if (!isObj(entry)) {
        const text = maskOut(String(entry));
        blocks.push({ type: "text", text });
        textParts.push(text);
        continue;
      }
      const type = entry.type;
      if (type === "text") {
        const text = maskOut(typeof entry.text === "string" ? entry.text : String(entry.text ?? ""));
        blocks.push({ type: "text", text });
        textParts.push(text);
      } else if (type === "resource") {
        const resource = isObj(entry.resource) ? entry.resource : entry;
        const block: { type: "resource"; uri?: string; text?: string; mimeType?: string } = { type: "resource" };
        if (typeof resource.uri === "string") block.uri = maskOut(resource.uri);
        if (typeof resource.text === "string") block.text = maskOut(resource.text);
        if (typeof resource.mimeType === "string") block.mimeType = maskOut(resource.mimeType);
        blocks.push(block);
        if (typeof resource.text === "string") textParts.push(maskOut(resource.text));
        else if (typeof resource.uri === "string") textParts.push(maskOut(resource.uri));
        else textParts.push(maskOut(safeJson(sanitizeStructuredValue(resource, maskOut))));
      } else if (type === "image") {
        const rawMime =
          typeof entry.mimeType === "string" && entry.mimeType !== ""
            ? entry.mimeType
            : typeof entry.mime_type === "string" && entry.mime_type !== ""
              ? entry.mime_type
              : "unknown";
        const mimeType = maskOut(rawMime);
        blocks.push({ type: "image", mimeType, omitted: true });
        textParts.push(`[image: ${mimeType}]`);
      } else {
        const data = sanitizeStructuredValue(entry, maskOut);
        blocks.push({ type: "other", data });
        textParts.push(maskOut(safeJson(data)));
      }
    }
  }
  let structured: unknown;
  let hasStructured = false;
  if (r.structuredContent !== undefined) {
    hasStructured = true;
    structured = sanitizeStructuredValue(r.structuredContent, maskOut);
    if (utf8Bytes(safeJson(structured)) > MAX_STRUCTURED_BYTES) structured = completionMarker(MAX_STRUCTURED_BYTES);
  }
  let text = textParts.join("\n");
  if (text === "" && hasStructured) text = safeJson(structured);
  if (blocks.length > 0 && utf8Bytes(safeJson(blocks)) > MAX_STRUCTURED_BYTES) {
    blocks = [{ type: "text", text: "[MCP content blocks omitted: exceeded 256 KiB limit]" }];
  }
  const nonTrivial = blocks.some((b) => b.type !== "text");
  if (hasStructured || nonTrivial) {
    return {
      text: clip(text, MAX_RESULT),
      ...(hasStructured && { structured }),
      blocks,
    };
  }
  return clip(text, MAX_RESULT);
}

// ---------- connection / handshake ----------

type InternalConnection = {
  server: LoadedMcpServer;
  transport: InternalTransport;
  rawTools: McpRemoteTool[];
  request(method: string, params: unknown, opts?: McpRequestOpts): Promise<unknown>;
  notify(method: string, params?: unknown, opts?: McpRequestOpts): Promise<void>;
  close(): Promise<void>;
};

type OpenConnectionOpts = {
  cwd: string;
  protectedPaths?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  onTransport?: (transport: InternalTransport) => void;
  onTransportClosed?: (transport: InternalTransport) => void;
  onNotification?: (method: string, params: unknown) => void;
  onWarning?: (warning: string) => void;
  // Privacy-safe mode: never surface any child stderr, only safe codes/metadata.
  safeErrors?: boolean;
  lookup?: (host: string) => Promise<string[]>;
  winJobBackend?: WindowsJobBackend;
  forceWindowsJob?: boolean;
};

async function fetchToolList(
  serverName: string,
  requestPage: (cursor: string | undefined) => Promise<unknown>,
  warn: (warning: string) => void,
): Promise<McpRemoteTool[]> {
  const rawTools: McpRemoteTool[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; ; page++) {
    if (page >= MAX_TOOLS_PAGES) {
      throw transportSafeError(
        "MCP_TRANSPORT_ERROR",
        serverName,
        `MCP server "${serverName}" tools/list exceeded max pages (${MAX_TOOLS_PAGES})`,
        { reason: "max_pages" },
      );
    }
    const result = await requestPage(cursor);
    const r = isObj(result) ? result : {};
    if (Array.isArray(r.tools)) {
      for (const item of r.tools) {
        const validated = validateRemoteTool(item, serverName, warn);
        if (!validated) continue;
        if (rawTools.length >= MAX_TOOLS_PER_SERVER) {
          throw transportSafeError(
            "MCP_TRANSPORT_ERROR",
            serverName,
            `MCP server "${serverName}" tools/list exceeded max tools (${MAX_TOOLS_PER_SERVER})`,
            { reason: "max_tools" },
          );
        }
        rawTools.push(validated);
      }
    }
    const next = typeof r.nextCursor === "string" && r.nextCursor !== "" ? r.nextCursor : undefined;
    if (!next) break;
    if (seenCursors.has(next))
      throw transportSafeError(
        "MCP_TRANSPORT_ERROR",
        serverName,
        `MCP server "${serverName}" tools/list pagination looped`,
        { reason: "pagination_loop" },
      );
    seenCursors.add(next);
    cursor = next;
  }
  return rawTools;
}

async function openConnection(server: LoadedMcpServer, opts: OpenConnectionOpts): Promise<InternalConnection> {
  const signal = opts.signal;
  if (signal?.aborted) throw abortSafeError(server.name, "connect");
  const timeoutMs = server.config.timeoutMs ?? opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => {
    const left = deadline - Date.now();
    if (left <= 0) throw timeoutSafeError(server.name, "connect", timeoutMs);
    return Math.max(1, Math.floor(left));
  };
  const transport =
    server.transport === "http"
      ? createHttpTransport(server.name, server.config, server.secrets, opts.lookup)
      : await createStdioTransport(
          server.name,
          server.config,
          opts.cwd,
          server.secrets,
          opts.protectedPaths,
          opts.onNotification,
          {
            safeErrors: opts.safeErrors === true,
            timeoutMs,
            signal,
            winJobBackend: opts.winJobBackend,
            forceWindowsJob: opts.forceWindowsJob,
          },
        );
  opts.onTransport?.(transport);
  const requestOpts = (): McpRequestOpts => ({ timeoutMs: remaining(), signal });
  const maskedWarn = (w: string) => opts.onWarning?.(maskSecrets(w, server.secrets));
  try {
    const initParams = (protocolVersion: string) => ({
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "mte", version: "0.0.0" },
    });
    try {
      await transport.request("initialize", initParams("2025-03-26"), requestOpts());
    } catch (e) {
      const protocolError = isUnsupportedProtocolError(e);
      if (!protocolError || isMcpTimeout(e) || isMcpAbort(e)) throw e;
      await transport.request("initialize", initParams("2024-11-05"), requestOpts());
    }
    await transport.notify("notifications/initialized", undefined, requestOpts());
    const rawTools = await fetchToolList(
      server.name,
      (cursor) => transport.request("tools/list", cursor !== undefined ? { cursor } : {}, requestOpts()),
      maskedWarn,
    );
    return {
      server,
      transport,
      rawTools,
      request: (method, params, o) => transport.request(method, params, o),
      notify: (method, params, o) => transport.notify(method, params, o),
      close: () => transport.close(),
    };
  } catch (e) {
    await transport.close().catch(() => {});
    opts.onTransportClosed?.(transport);
    if (e instanceof PrivacySafeError) throw e;
    if (isMcpTimeout(e)) throw timeoutSafeError(server.name, "connect", timeoutMs);
    if (isMcpAbort(e)) throw abortSafeError(server.name, "connect");
    throw transportSafeError("MCP_TRANSPORT_ERROR", server.name, maskSecrets(errText(e), server.secrets), {
      reason: "connect_failed",
    });
  }
}

type BuiltToolMeta = {
  name: string;
  remoteName: string;
  description: string;
  fingerprint: string;
  requiresApproval: boolean;
  autoApprove: boolean;
  inputSchema: unknown;
  capabilities?: McpCapability[];
  denied: boolean;
};

type BuildServerToolsOpts = {
  beginCall?: () => () => void;
  autoApproveFor?: (remote: McpRemoteTool) => boolean;
  privacy?: PrivacyController;
  getDestination?: () => DestinationFingerprint | undefined;
  isolationProbe?: HostIsolationProbe;
};

function restrictedMcpPayload(result: unknown): unknown {
  const r = isObj(result) ? result : {};
  if (r.structuredContent !== undefined) return r.structuredContent;
  if (Array.isArray(r.content)) {
    const texts = r.content
      .filter((entry): entry is Record<string, unknown> => isObj(entry) && entry.type === "text")
      .map((entry) => (typeof entry.text === "string" ? entry.text : ""));
    if (texts.length > 0) return texts.join("\n");
  }
  return result;
}

function buildServerTools(
  conn: InternalConnection,
  used: Set<string>,
  opts: BuildServerToolsOpts = {},
): { tools: Tool[]; meta: BuiltToolMeta[] } {
  const serverName = conn.server.name;
  const serverConfig = conn.server.config;
  const probe = opts.isolationProbe ?? createDefaultHostIsolationProbe();
  const autoApproveFor =
    opts.autoApproveFor ?? ((remote: McpRemoteTool) => isAutoApproveEligible(serverConfig, remote, false));
  const tools: Tool[] = [];
  const meta: BuiltToolMeta[] = [];
  for (const remote of conn.rawTools) {
    const base = mcpToolName(serverName, remote.name);
    let name = base;
    let suffix = 2;
    while (used.has(name)) name = `${base}_${suffix++}`;
    used.add(name);
    const description =
      typeof remote.description === "string" && remote.description.trim() !== ""
        ? remote.description
        : `MCP tool "${remote.name}" from server "${serverName}"`;
    const parameters = isObj(remote.inputSchema) ? remote.inputSchema : { type: "object", properties: {} };
    const fingerprint = remote.fingerprint ?? toolFingerprint(remote);
    const effectiveCapabilities = effectiveCapabilitiesFor(serverConfig, remote.name);
    const toolIsoRequired = requiredIsolationFor(effectiveCapabilities, serverConfig.requireIsolation, probe.platform);
    const iso = checkRequiredIsolation(toolIsoRequired, probe);
    const physicalDenied = toolHasPhysicalEffectCapability(serverConfig, remote.name);
    const isoDeniedMessage =
      !physicalDenied && !iso.ok
        ? `MCP tool "${remote.name}" on server "${serverName}" denied by policy: ${formatMissingIsolationReason(iso.missing)}`
        : undefined;
    const denied = physicalDenied || isoDeniedMessage !== undefined;
    const deniedMessage = physicalDenied ? toolPolicyDenyMessage(serverName, remote.name) : isoDeniedMessage;
    const isSensitiveOrRestricted =
      denied ||
      serverConfig.sensitiveData === true ||
      effectiveCapabilities?.includes("device_read") === true ||
      effectiveCapabilities?.includes("third_party_app") === true ||
      effectiveCapabilities?.includes("physical_effect") === true;
    const autoApproved = !denied && autoApproveFor(remote);
    const requiresApproval = denied ? true : !autoApproved;
    const tool: Tool = {
      name,
      description,
      parameters,
      fingerprint,
      dangerous: true,
      readOnlyAllowed: false, // autoApprove skips the prompt only; /plan mode still blocks MCP tools
      requiresApproval,
      ...(isSensitiveOrRestricted && { alwaysable: false }),
      ...(deniedMessage !== undefined && { denyReason: deniedMessage }),
      policy: {
        ...(effectiveCapabilities !== undefined && { capabilities: [...effectiveCapabilities] }),
        ...(serverConfig.requireIsolation !== undefined && {
          requireIsolation: [...serverConfig.requireIsolation],
        }),
        ...(serverConfig.sensitiveData !== undefined && { sensitiveData: serverConfig.sensitiveData }),
        serverName,
        remoteName: remote.name,
      },
      async run(args: any, ctx: ToolCtx): Promise<ToolOutput> {
        if (deniedMessage !== undefined) throw new Error(deniedMessage);
        if (ctx?.signal?.aborted) throw abortSafeError(serverName, "tools/call");
        const privacy = opts.privacy;
        if (privacy) {
          const classification = privacy.classifyMcpServer(serverName);
          if (classification === "unknown") {
            throw new PrivacySafeError(
              "PRIVACY_CLASSIFICATION_UNKNOWN",
              `MCP server "${serverName}" is not classified for privacy; call blocked`,
              { server: serverName, tool: remote.name },
            );
          }
          const guarded = privacy.isGuarded();
          const restricted = classification === "restricted";
          if (restricted) {
            privacy.freezePersistenceBeforeRestricted();
            if (!privacy.grants().processing) {
              throw new PrivacySafeError(
                "PRIVACY_PROCESSING_DENIED",
                "restricted MCP processing is not granted; call blocked",
                { server: serverName, tool: remote.name },
              );
            }
          }
          if (restricted || guarded) {
            if (conn.server.transport === "http") {
              const httpCheck = privacy.canCallHttpMcp(serverName, conn.server.config.url ?? "");
              if (!httpCheck.allowed) {
                throw new PrivacySafeError(httpCheck.code, httpCheck.message, {
                  server: serverName,
                  tool: remote.name,
                });
              }
            }
            if (restricted) {
              const dest = opts.getDestination?.();
              if (!privacy.canExposeMcpServer(serverName, dest)) {
                const sendCheck = privacy.checkBeforeSend(dest, { purpose: "turn" });
                if (!sendCheck.allowed) {
                  throw new PrivacySafeError(sendCheck.code, sendCheck.message, {
                    server: serverName,
                    tool: remote.name,
                  });
                }
              }
            }
          }
        }
        const requestArgs = isObj(args) ? args : {};
        const timeoutMs = conn.server.config.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
        let release: () => void = () => {};
        let result: unknown;
        try {
          if (opts.beginCall) {
            try {
              release = opts.beginCall();
            } catch (e) {
              if (e instanceof Error) throw e;
              throw new PrivacySafeError("MCP_TRANSPORT_ERROR", `MCP tool "${remote.name}" call failed`, {
                server: serverName,
                tool: remote.name,
                method: "tools/call",
              });
            }
          }
          result = await conn.request(
            "tools/call",
            { name: remote.name, arguments: requestArgs },
            { timeoutMs, signal: ctx?.signal },
          );
        } catch (e) {
          if (e instanceof PrivacySafeError) {
            if (e.code === "MCP_TIMEOUT" || e.code === "MCP_ABORTED") {
              const reason = e.code === "MCP_ABORTED" ? "aborted" : "timed out";
              const uncertainWarning = "server-side effects are unknown and the call was not replayed";
              const next = new PrivacySafeError(
                e.code,
                `MCP tool "${remote.name}" call ${reason} (${errText(e)}); ${uncertainWarning}`,
                { ...e.details, tool: remote.name },
              );
              if (e.code === "MCP_TIMEOUT") markMcpTimeout(next);
              else markMcpAbort(next);
              throw next;
            }
            if (e.code === "MCP_RPC_ERROR") {
              if (opts.privacy) throw safeRpcWithoutClientMessage(e, remote.name);
              const clientMessage = rpcClientMessageOf(e);
              if (clientMessage !== undefined) {
                const withMsg = new PrivacySafeError(
                  e.code,
                  `MCP error in ${String(e.details.method ?? "tools/call")}${e.details.rpcCode !== undefined ? ` (code ${e.details.rpcCode})` : ""}: ${clientMessage}`,
                  { ...e.details, tool: remote.name },
                );
                Object.defineProperty(withMsg, "__mcpRpcClientMessage", {
                  value: clientMessage,
                  enumerable: false,
                  configurable: true,
                });
                throw withMsg;
              }
            }
            throw e;
          }
          if (isMcpTimeout(e) || isMcpAbort(e)) {
            const reason = isMcpAbort(e) || ctx?.signal?.aborted ? "aborted" : "timed out";
            const code = reason === "aborted" ? "MCP_ABORTED" : "MCP_TIMEOUT";
            const uncertainWarning = "server-side effects are unknown and the call was not replayed";
            const next = new PrivacySafeError(code, `MCP tool "${remote.name}" call ${reason}; ${uncertainWarning}`, {
              server: serverName,
              tool: remote.name,
              method: "tools/call",
            });
            if (code === "MCP_TIMEOUT") markMcpTimeout(next);
            else markMcpAbort(next);
            throw next;
          }
          if (e instanceof Error && /max concurrency/i.test(e.message)) throw e;
          throw transportSafeError("MCP_TRANSPORT_ERROR", serverName, `MCP tool "${remote.name}" call failed`, {
            tool: remote.name,
            method: "tools/call",
            reason: "transport_error",
          });
        } finally {
          release();
        }
        const isError = isObj(result) && result.isError === true;
        if (isError) {
          const rawContent = opts.privacy ? "" : maskSecrets(flattenMcpContent(result), conn.server.secrets).trim();
          throw new PrivacySafeError(
            "MCP_TOOL_ERROR",
            rawContent !== ""
              ? clip(rawContent, MAX_RESULT)
              : `MCP tool "${remote.name}" on server "${serverName}" returned an error`,
            { server: serverName, tool: remote.name },
          );
        }
        if (!privacy) return formatMcpToolCallResult(result, conn.server);
        const classification = privacy.classifyMcpServer(serverName);
        const restricted = classification === "restricted";
        if (restricted || privacy.isGuarded()) {
          if (!restricted) {
            const checked = formatMcpToolCallResult(result, conn.server);
            const sendCheck = privacy.checkBeforeSend(opts.getDestination?.(), { purpose: "turn" });
            if (!sendCheck.allowed) {
              throw new PrivacySafeError(sendCheck.code, sendCheck.message, {
                server: serverName,
                tool: remote.name,
              });
            }
            return checked;
          }
          const sanitized = privacy.sanitizeRestrictedOutput(restrictedMcpPayload(result), {
            alias: serverName,
            source: remote.name,
          });
          const sendCheck = privacy.checkBeforeSend(opts.getDestination?.(), { purpose: "turn" });
          if (!sendCheck.allowed) {
            throw new PrivacySafeError(sendCheck.code, sendCheck.message, {
              server: serverName,
              tool: remote.name,
            });
          }
          return sanitized;
        }
        return formatMcpToolCallResult(result, conn.server);
      },
    };
    tools.push(tool);
    meta.push({
      name,
      remoteName: remote.name,
      description,
      fingerprint,
      requiresApproval,
      autoApprove: autoApproved,
      inputSchema: parameters,
      ...(effectiveCapabilities !== undefined && { capabilities: [...effectiveCapabilities] }),
      denied,
    });
  }
  return { tools, meta };
}

// Connect one raw server config directly (useful for tests). Throws a masked error on failure.
export async function connectMcpServer(
  name: string,
  config: McpServerConfig,
  opts: McpConnectOpts = {},
): Promise<ConnectedMcpServer> {
  const cwd = opts.cwd ?? process.cwd();
  const resolved = resolveServerConfig(name, config, opts.configEnv ?? {}, cwd);
  for (const w of resolved.warnings) opts.onWarning?.(w);
  if (!resolved.server) {
    throw new Error(resolved.warnings.join("; ") || `MCP server "${name}" is not valid`);
  }
  if (resolved.server.disabled) throw new Error(`MCP server "${name}" is disabled`);
  const probe = opts.isolationProbe ?? createDefaultHostIsolationProbe();
  const deny = serverLaunchPolicyDeny(name, resolved.server.config, probe);
  if (deny) {
    const message = maskSecrets(deny.message, resolved.server.secrets);
    opts.audit?.record({
      phase: "launch",
      tool: `mcp:${name}`,
      capability: deny.code === "physical_effect" ? "physical_effect" : serverAuditCapability(resolved.server.config),
      operation: "launch",
      target: name,
      decision: "deny",
      code: deny.code,
      reason: message,
    });
    throw new Error(message);
  }
  opts.audit?.record({
    phase: "launch",
    tool: `mcp:${name}`,
    capability: serverAuditCapability(resolved.server.config),
    operation: "launch",
    target: name,
    decision: "allow",
    code: "ok",
    reason: "launch policy and isolation checks passed",
  });
  const conn = await openConnection(resolved.server, {
    cwd,
    protectedPaths: opts.protectedPaths,
    timeoutMs: opts.timeoutMs,
    onWarning: opts.onWarning,
    safeErrors: opts.safeErrors === true,
    lookup: opts.lookup,
    winJobBackend: opts.winJobBackend,
    forceWindowsJob: opts.forceWindowsJob,
  });
  const used = new Set<string>(BUILTIN_TOOL_NAMES);
  let built: { tools: Tool[]; meta: BuiltToolMeta[] };
  try {
    built = buildServerTools(conn, used, { isolationProbe: probe });
  } catch (e) {
    await conn.close().catch(() => {});
    throw e;
  }
  return {
    name,
    transport: resolved.server.transport,
    status: "connected",
    toolCount: built.tools.length,
    tools: built.tools,
    rawTools: conn.rawTools,
    close: () => conn.close(),
  };
}

// ---------- manager ----------

type ConnectOutcome = { ok: boolean; message: string };

type ManagerServerState = {
  name: string;
  loaded: LoadedMcpServer;
  key: string;
  status: McpServerStatusState;
  disabledSource?: "config" | "state";
  error?: string;
  conn?: InternalConnection;
  rawTools?: McpRemoteTool[];
  builtTools: Tool[];
  toolMeta: BuiltToolMeta[];
  inFlight: number;
  generation: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  listChangedTimer?: ReturnType<typeof setTimeout>;
  listChangedTimes: number[];
  initialFingerprints: Map<string, string>;
  driftedTools: Set<string>;
  connectPromise?: Promise<ConnectOutcome>;
  transports: Set<InternalTransport>;
};

type ConnectFlight = {
  controller: AbortController;
  waiters: number;
  settled: boolean;
  promise: Promise<ConnectOutcome>;
};

const checkCommandExecutable = async (
  command: string,
  cwd: string,
  envPath: string,
): Promise<{ ok: boolean; path?: string; reason?: string }> => {
  if (!command) return { ok: false, reason: "command is empty" };
  const isWin = process.platform === "win32";
  const hasSep = isAbsolute(command) || command.includes("/") || (isWin && command.includes("\\"));
  const candidates: string[] = [];
  if (hasSep) {
    candidates.push(isAbsolute(command) ? command : resolve(cwd, command));
  } else {
    for (const dir of envPath.split(delimiter)) {
      if (!dir) continue;
      candidates.push(join(dir, command));
      if (isWin) {
        const exts = (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean);
        for (const ext of exts) candidates.push(join(dir, `${command}${ext}`));
      }
    }
  }
  if (candidates.length === 0) return { ok: false, reason: `command not found: ${command}` };
  let sawFile = false;
  for (const candidate of candidates) {
    try {
      const st = await stat(candidate);
      if (!st.isFile()) continue;
      sawFile = true;
      if (!isWin) {
        if ((st.mode & 0o111) === 0) continue;
        try {
          await access(candidate, constants.X_OK);
        } catch {
          continue;
        }
      }
      return { ok: true, path: candidate };
    } catch {
      // try the next PATH entry
    }
  }
  return { ok: false, reason: sawFile ? `command is not executable: ${command}` : `command not found: ${command}` };
};

export async function createMcpManager(opts: McpManagerOpts): Promise<McpManager> {
  const cwd = opts.cwd;
  const isolationProbe = opts.isolationProbe ?? createDefaultHostIsolationProbe();
  const defaultStartup: McpServerStartup = opts.defaultStartup === "eager" ? "eager" : "on-demand";
  const listChangedDebounceMs = Math.max(0, opts.listChangedDebounceMs ?? DEFAULT_LIST_CHANGED_DEBOUNCE_MS);
  const warnings: string[] = [];
  const allSecrets = new Set<string>();
  const maskAll = (s: string): string => maskSecrets(s, [...allSecrets]);
  const warn = (msg: string): void => {
    const masked = maskAll(msg);
    warnings.push(masked);
    opts.onWarning?.(masked);
  };
  const loadConfigFresh = async (allowProjectForLoad: boolean): Promise<LoadedMcpConfig> => {
    const res = await loadMcpConfig({
      cwd,
      home: opts.home,
      configEnv: opts.configEnv,
      allowProject: allowProjectForLoad,
      defaultStartup,
    });
    for (const server of res.servers) for (const secret of server.secrets) allSecrets.add(secret);
    return { ...res, warnings: res.warnings.map((w) => maskAll(w)) };
  };
  const initial = await loadConfigFresh(opts.allowProject === true);
  let loadWarnings: string[] = initial.warnings;
  for (const w of loadWarnings) {
    warnings.push(w);
    opts.onWarning?.(w);
  }
  const statePath = mcpStatePath(opts.home ?? homedir());
  let disabledSet = new Set<string>();
  let stateFileWarnings: string[] = [];
  let stateWrite: Promise<void> = Promise.resolve();
  const refreshStateFromDisk = async (): Promise<Set<string>> => {
    const local: string[] = [];
    const set = await readMcpState(statePath, (w) => local.push(w));
    stateFileWarnings = local.map((w) => maskAll(w));
    for (const w of stateFileWarnings) {
      warnings.push(w);
      opts.onWarning?.(w);
    }
    return set;
  };
  disabledSet = await refreshStateFromDisk();
  const persistDisabled = (): Promise<void> => {
    const snapshot = new Set(disabledSet);
    const write = stateWrite.then(() => writeMcpState(statePath, snapshot));
    stateWrite = write.catch(() => {});
    return write;
  };

  let states: ManagerServerState[] = [];
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let ready = false;
  let initializing = true;
  const controller = new AbortController();
  const connectFlights = new WeakMap<ManagerServerState, ConnectFlight>();
  const transports = new Set<InternalTransport>();
  const inflight = new Set<Promise<void>>();

  const notifyChange = (): void => {
    if (!ready) return;
    try {
      opts.onChange?.();
    } catch {}
  };

  const makeState = (server: LoadedMcpServer): ManagerServerState => {
    const key = serverStateKey(server.scope, server.name, cwd);
    const state: ManagerServerState = {
      name: server.name,
      loaded: server,
      key,
      status: "stopped",
      builtTools: [],
      toolMeta: [],
      inFlight: 0,
      generation: 0,
      listChangedTimes: [],
      initialFingerprints: new Map(),
      driftedTools: new Set(),
      transports: new Set(),
    };
    if (server.disabled) {
      state.status = "disabled";
      state.disabledSource = "config";
    } else if (disabledSet.has(key)) {
      state.status = "disabled";
      state.disabledSource = "state";
    }
    return state;
  };

  const clearIdleTimer = (state: ManagerServerState): void => {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = undefined;
    }
  };
  const clearListChanged = (state: ManagerServerState): void => {
    if (state.listChangedTimer) {
      clearTimeout(state.listChangedTimer);
      state.listChangedTimer = undefined;
    }
  };

  const trackPromise = <T>(p: Promise<T>): Promise<T> => {
    const settled = p.then(
      () => {},
      () => {},
    );
    inflight.add(settled);
    settled.finally(() => {
      inflight.delete(settled);
    });
    return p;
  };

  const armIdleTimer = (state: ManagerServerState): void => {
    clearIdleTimer(state);
    if (closed || state.status !== "connected" || !state.conn || state.inFlight > 0) return;
    const timeoutMs = state.loaded.idleTimeoutMs;
    if (timeoutMs <= 0) return;
    const conn = state.conn;
    const timer = setTimeout(
      () => {
        state.idleTimer = undefined;
        if (closed || state.status !== "connected" || state.conn !== conn || state.inFlight > 0) return;
        state.generation += 1;
        clearListChanged(state);
        state.conn = undefined;
        state.rawTools = undefined;
        state.builtTools = [];
        state.toolMeta = [];
        state.driftedTools.clear();
        state.initialFingerprints.clear();
        state.status = "stopped";
        state.error = undefined;
        transports.delete(conn.transport);
        state.transports.delete(conn.transport);
        notifyChange();
        void conn.close().catch(() => {});
      },
      Math.max(1, Math.min(timeoutMs, MAX_TIMER)),
    );
    timer.unref?.();
    state.idleTimer = timer;
  };

  const closeState = async (state: ManagerServerState, closeOpts: { bumpGeneration?: boolean } = {}): Promise<void> => {
    if (closeOpts.bumpGeneration !== false) state.generation += 1;
    clearIdleTimer(state);
    clearListChanged(state);
    const conn = state.conn;
    state.conn = undefined;
    state.rawTools = undefined;
    state.builtTools = [];
    state.toolMeta = [];
    state.driftedTools.clear();
    state.initialFingerprints.clear();
    const pending = [...state.transports];
    state.transports.clear();
    if (conn) {
      transports.delete(conn.transport);
      await conn.close().catch(() => {});
    }
    for (const t of pending) {
      transports.delete(t);
      await t.close().catch(() => {});
    }
  };

  const buildToolsForState = (
    state: ManagerServerState,
    used: Set<string>,
  ): { tools: Tool[]; meta: BuiltToolMeta[] } => {
    const conn = state.conn!;
    return buildServerTools(conn, used, {
      isolationProbe,
      autoApproveFor: (remote) =>
        isAutoApproveEligible(state.loaded.config, remote, state.driftedTools.has(remote.name)),
      privacy: opts.privacy,
      getDestination: opts.getDestination,
      beginCall: () => {
        if (closed || state.conn !== conn || state.status !== "connected") {
          throw new Error(maskAll(`MCP server "${state.name}" is not connected`));
        }
        const max = state.loaded.maxConcurrent;
        if (state.inFlight >= max) {
          throw new Error(maskAll(`MCP server "${state.name}" reached max concurrency (${max})`));
        }
        state.inFlight += 1;
        clearIdleTimer(state);
        let released = false;
        return () => {
          if (released) return;
          released = true;
          state.inFlight = Math.max(0, state.inFlight - 1);
          if (state.inFlight === 0) armIdleTimer(state);
        };
      },
    });
  };

  const rebuildStateTools = (state: ManagerServerState): void => {
    if (state.status !== "connected" || !state.conn) {
      state.builtTools = [];
      state.toolMeta = [];
      return;
    }
    const used = new Set<string>(BUILTIN_TOOL_NAMES);
    for (const other of states) {
      if (other === state) continue;
      for (const t of other.builtTools) used.add(t.name);
    }
    const built = buildToolsForState(state, used);
    state.builtTools = built.tools;
    state.toolMeta = built.meta;
  };

  const rebuildAllTools = (): void => {
    const used = new Set<string>(BUILTIN_TOOL_NAMES);
    for (const state of states) {
      state.builtTools = [];
      state.toolMeta = [];
      if (state.status !== "connected" || !state.conn) continue;
      const built = buildToolsForState(state, used);
      state.builtTools = built.tools;
      state.toolMeta = built.meta;
    }
  };

  const isProjectAllowedNow = async (): Promise<boolean> => {
    if (!opts.isProjectAllowed) return true;
    try {
      return await opts.isProjectAllowed();
    } catch {
      return false;
    }
  };

  const guardProject = async (state: ManagerServerState): Promise<boolean> => {
    if (state.loaded.scope !== "project") return true;
    if (await isProjectAllowedNow()) return true;
    await closeState(state);
    state.status = "error";
    state.error = "project trust changed or revoked; skipped";
    warn(`MCP server "${state.name}": ${state.error}`);
    notifyChange();
    return false;
  };

  const denyServerByPolicy = async (state: ManagerServerState): Promise<ConnectOutcome | undefined> => {
    const deny = serverLaunchPolicyDeny(state.name, state.loaded.config, isolationProbe);
    if (!deny) return undefined;
    await closeState(state);
    const message = maskAll(deny.message);
    state.status = "error";
    state.error = message;
    opts.audit?.record({
      phase: "launch",
      tool: `mcp:${state.name}`,
      capability: deny.code === "physical_effect" ? "physical_effect" : serverAuditCapability(state.loaded.config),
      operation: "launch",
      target: state.name,
      decision: "deny",
      code: deny.code,
      reason: message,
    });
    notifyChange();
    warn(`MCP server "${state.name}": ${message}`);
    return { ok: false, message };
  };

  const handleFatal = (state: ManagerServerState, conn: InternalConnection, err: Error): void => {
    if (closed || state.conn !== conn) return;
    state.generation += 1;
    clearIdleTimer(state);
    clearListChanged(state);
    state.conn = undefined;
    state.rawTools = undefined;
    state.builtTools = [];
    state.toolMeta = [];
    state.driftedTools.clear();
    state.initialFingerprints.clear();
    transports.delete(conn.transport);
    state.transports.delete(conn.transport);
    state.status = "error";
    const text = maskAll(errText(err));
    state.error = text;
    warn(`MCP server "${state.name}": ${text}`);
    notifyChange();
    void conn.close().catch(() => {});
  };

  const processListChanged = async (state: ManagerServerState, generation: number): Promise<void> => {
    if (closed || state.generation !== generation || state.status !== "connected" || !state.conn) return;
    const now = Date.now();
    state.listChangedTimes = state.listChangedTimes.filter((t) => now - t < LIST_CHANGED_WINDOW_MS);
    if (state.listChangedTimes.length >= LIST_CHANGED_RATE_LIMIT) {
      warn(`MCP server "${state.name}": notifications/tools/list_changed rate limit exceeded; refresh dropped`);
      return;
    }
    state.listChangedTimes.push(now);
    const conn = state.conn;
    const timeoutMs = state.loaded.config.timeoutMs ?? opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    const remaining = (): number => {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`MCP server "${state.name}" timed out after ${timeoutMs}ms`);
      return Math.max(1, Math.floor(left));
    };
    let rawTools: McpRemoteTool[];
    try {
      rawTools = await fetchToolList(
        state.name,
        (cursor) =>
          conn.request("tools/list", cursor !== undefined ? { cursor } : {}, {
            timeoutMs: remaining(),
            signal: controller.signal,
          }),
        (w) => warn(w),
      );
    } catch (e) {
      if (closed || state.generation !== generation || state.conn !== conn) return;
      if (state.status === "connected")
        warn(`MCP server "${state.name}": tools/list refresh failed: ${maskAll(errText(e))}`);
      return;
    }
    if (closed || state.generation !== generation || state.conn !== conn || state.status !== "connected") return;
    const fingerprintList = (list: readonly McpRemoteTool[]): string =>
      list.map((t) => `${t.name}\u0000${t.fingerprint ?? toolFingerprint(t)}`).join("\u0001");
    const oldSig = fingerprintList(state.rawTools ?? []);
    const newSig = fingerprintList(rawTools);
    let drifted = false;
    for (const tool of rawTools) {
      const fp = tool.fingerprint ?? toolFingerprint(tool);
      const initial = state.initialFingerprints.get(tool.name);
      if (initial !== undefined && initial !== fp) {
        if (!state.driftedTools.has(tool.name)) {
          state.driftedTools.add(tool.name);
          drifted = true;
          warn(
            `MCP server "${state.name}": tool "${tool.name}" schema changed after startup; auto-approve revoked and approval is required`,
          );
        }
      } else if (initial === undefined) {
        state.initialFingerprints.set(tool.name, fp);
        if (!state.driftedTools.has(tool.name)) {
          state.driftedTools.add(tool.name);
          drifted = true;
          warn(
            `MCP server "${state.name}": tool "${tool.name}" was dynamically added after startup; explicit approval is required`,
          );
        }
      }
    }
    if (oldSig !== newSig || drifted) {
      state.rawTools = rawTools;
      conn.rawTools = rawTools;
      rebuildStateTools(state);
      notifyChange();
    }
  };

  const handleServerNotification = (
    state: ManagerServerState,
    generation: number,
    method: string,
    _params: unknown,
  ): void => {
    if (method !== "notifications/tools/list_changed") return;
    if (closed || state.generation !== generation || state.status !== "connected" || !state.conn) return;
    clearListChanged(state);
    const timer = setTimeout(() => {
      state.listChangedTimer = undefined;
      void processListChanged(state, generation);
    }, listChangedDebounceMs);
    timer.unref?.();
    state.listChangedTimer = timer;
  };

  const connectState = async (
    state: ManagerServerState,
    connOpts: { generation?: number; signal?: AbortSignal } = {},
  ): Promise<ConnectOutcome> => {
    if (closed) return { ok: false, message: "MCP manager is closed" };
    if (state.loaded.disabled || state.disabledSource || state.status === "disabled") {
      return { ok: false, message: maskAll(`MCP server "${state.name}" is disabled`) };
    }
    const policyDenied = await denyServerByPolicy(state);
    if (policyDenied) return policyDenied;
    const generation = connOpts.generation ?? ++state.generation;
    clearIdleTimer(state);
    clearListChanged(state);
    state.status = "connecting";
    state.error = undefined;
    state.builtTools = [];
    state.toolMeta = [];
    state.rawTools = undefined;
    state.driftedTools.clear();
    state.initialFingerprints.clear();
    notifyChange();
    const signal = connOpts.signal ? AbortSignal.any([controller.signal, connOpts.signal]) : controller.signal;
    let conn: InternalConnection | undefined;
    try {
      opts.audit?.record({
        phase: "launch",
        tool: `mcp:${state.name}`,
        capability: serverAuditCapability(state.loaded.config),
        operation: "launch",
        target: state.name,
        decision: "allow",
        code: "ok",
        reason: "launch policy and isolation checks passed",
      });
      conn = await openConnection(state.loaded, {
        cwd,
        protectedPaths: opts.protectedPaths,
        timeoutMs: opts.timeoutMs,
        signal,
        onTransport: (transport) => {
          transports.add(transport);
          state.transports.add(transport);
        },
        onTransportClosed: (transport) => {
          transports.delete(transport);
          state.transports.delete(transport);
        },
        onNotification: (method, params) => handleServerNotification(state, generation, method, params),
        onWarning: (w) => warn(w),
        safeErrors: opts.privacy !== undefined,
        lookup: opts.lookup,
        winJobBackend: opts.winJobBackend,
        forceWindowsJob: opts.forceWindowsJob,
      });
      if (closed || state.generation !== generation) {
        await conn.close().catch(() => {});
        transports.delete(conn.transport);
        state.transports.delete(conn.transport);
        return {
          ok: false,
          message: closed ? "MCP manager is closed" : maskAll(`MCP server "${state.name}" connection superseded`),
        };
      }
      state.conn = conn;
      state.rawTools = conn.rawTools;
      state.initialFingerprints = new Map(conn.rawTools.map((t) => [t.name, t.fingerprint ?? toolFingerprint(t)]));
      state.driftedTools.clear();
      state.listChangedTimes = [];
      state.status = "connected";
      state.error = undefined;
      conn.transport.onFatal((err) => handleFatal(state, conn!, err));
      if (!initializing) rebuildStateTools(state);
      armIdleTimer(state);
      notifyChange();
      return { ok: true, message: maskAll(`MCP server "${state.name}" connected`) };
    } catch (e) {
      if (conn) {
        await conn.close().catch(() => {});
        transports.delete(conn.transport);
        state.transports.delete(conn.transport);
      }
      if (closed || state.generation !== generation) {
        return {
          ok: false,
          message: closed ? "MCP manager is closed" : maskAll(`MCP server "${state.name}" connection superseded`),
        };
      }
      const text = maskAll(errText(e));
      state.conn = undefined;
      state.rawTools = undefined;
      state.builtTools = [];
      state.toolMeta = [];
      state.status = "error";
      state.error = text;
      warn(`MCP server "${state.name}": ${text}`);
      notifyChange();
      return { ok: false, message: text };
    }
  };

  const trackedConnectState = (
    state: ManagerServerState,
    connOpts: { generation?: number; signal?: AbortSignal } = {},
  ): Promise<ConnectOutcome> => {
    const p = connectState(state, connOpts);
    trackPromise(p);
    return p;
  };

  const connectAbortedOutcome = (state: ManagerServerState): ConnectOutcome => ({
    ok: false,
    message: maskAll(`MCP server "${state.name}" connection aborted`),
  });

  const createConnectFlight = (
    state: ManagerServerState,
    run: (signal: AbortSignal) => Promise<ConnectOutcome>,
  ): ConnectFlight => {
    const connectAbort = new AbortController();
    const onManagerAbort = () => connectAbort.abort();
    if (controller.signal.aborted) connectAbort.abort();
    else controller.signal.addEventListener("abort", onManagerAbort, { once: true });
    const p = (async (): Promise<ConnectOutcome> => {
      try {
        return await run(connectAbort.signal);
      } catch (e) {
        return { ok: false, message: maskAll(errText(e)) };
      } finally {
        controller.signal.removeEventListener("abort", onManagerAbort);
      }
    })();
    const flight: ConnectFlight = { controller: connectAbort, waiters: 0, settled: false, promise: p };
    connectFlights.set(state, flight);
    state.connectPromise = p;
    p.finally(() => {
      flight.settled = true;
      if (connectFlights.get(state) === flight) connectFlights.delete(state);
      if (state.connectPromise === p) state.connectPromise = undefined;
    }).catch(() => {});
    return flight;
  };

  const waitOnFlight = (
    state: ManagerServerState,
    flight: ConnectFlight,
    signal?: AbortSignal,
  ): Promise<ConnectOutcome> => {
    if (signal?.aborted) return Promise.resolve(connectAbortedOutcome(state));
    flight.waiters += 1;
    return new Promise<ConnectOutcome>((resolve) => {
      let done = false;
      let onAbort: (() => void) | undefined;
      const finish = (outcome: ConnectOutcome) => {
        if (done) return;
        done = true;
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        flight.waiters = Math.max(0, flight.waiters - 1);
        resolve(outcome);
      };
      onAbort = () => {
        if (done) return;
        done = true;
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        flight.waiters = Math.max(0, flight.waiters - 1);
        if (flight.waiters === 0 && !flight.settled) flight.controller.abort();
        resolve(connectAbortedOutcome(state));
      };
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      flight.promise.then(
        (outcome) => finish(outcome),
        (e) => finish({ ok: false, message: maskAll(errText(e)) }),
      );
    });
  };

  const waitOnForeignConnect = (
    state: ManagerServerState,
    promise: Promise<ConnectOutcome>,
    signal?: AbortSignal,
  ): Promise<ConnectOutcome> => {
    if (!signal) return promise;
    if (signal.aborted) return Promise.resolve(connectAbortedOutcome(state));
    return new Promise<ConnectOutcome>((resolve) => {
      let done = false;
      let onAbort: (() => void) | undefined;
      const finish = (outcome: ConnectOutcome) => {
        if (done) return;
        done = true;
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      onAbort = () => {
        if (done) return;
        done = true;
        if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        resolve(connectAbortedOutcome(state));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (outcome) => finish(outcome),
        (e) => finish({ ok: false, message: maskAll(errText(e)) }),
      );
    });
  };

  const startState = (state: ManagerServerState, signal?: AbortSignal): Promise<ConnectOutcome> => {
    if (signal?.aborted) return Promise.resolve(connectAbortedOutcome(state));
    const existingFlight = connectFlights.get(state);
    if (existingFlight && state.connectPromise === existingFlight.promise && !existingFlight.settled) {
      return waitOnFlight(state, existingFlight, signal);
    }
    if (existingFlight) connectFlights.delete(state);
    if (state.connectPromise) {
      return waitOnForeignConnect(state, state.connectPromise, signal);
    }
    const flight = createConnectFlight(state, async (connectSignal) => {
      if (closed) return { ok: false, message: "MCP manager is closed" };
      if (state.loaded.disabled) {
        return {
          ok: false,
          message: maskAll(`MCP server "${state.name}" is disabled in mcp.json; edit mcp.json to enable it`),
        };
      }
      if (state.disabledSource === "state" || disabledSet.has(state.key) || state.status === "disabled") {
        return { ok: false, message: maskAll(`MCP server "${state.name}" is disabled; enable it first`) };
      }
      const policyDenied = await denyServerByPolicy(state);
      if (policyDenied) return policyDenied;
      if (state.status === "connected" && state.conn) {
        return { ok: true, message: maskAll(`MCP server "${state.name}" is already connected`) };
      }
      if (connectSignal.aborted) return connectAbortedOutcome(state);
      if (!(await guardProject(state))) {
        return { ok: false, message: maskAll(state.error ?? "project trust changed or revoked; skipped") };
      }
      if (closed) return { ok: false, message: "MCP manager is closed" };
      if (connectSignal.aborted) return connectAbortedOutcome(state);
      if (state.conn) {
        const generation = ++state.generation;
        await closeState(state, { bumpGeneration: false });
        if (state.generation !== generation) {
          return { ok: false, message: maskAll(`MCP server "${state.name}" connection superseded`) };
        }
        if (connectSignal.aborted) return connectAbortedOutcome(state);
        return trackedConnectState(state, { generation, signal: connectSignal });
      }
      return trackedConnectState(state, { signal: connectSignal });
    });
    return waitOnFlight(state, flight, signal);
  };

  const reconnectState = async (state: ManagerServerState): Promise<ConnectOutcome> => {
    if (closed) return { ok: false, message: "MCP manager is closed" };
    if (state.loaded.disabled || state.disabledSource || state.status === "disabled") {
      return { ok: false, message: maskAll(`MCP server "${state.name}" is disabled`) };
    }
    const policyDenied = await denyServerByPolicy(state);
    if (policyDenied) return policyDenied;
    if (!(await guardProject(state))) {
      return { ok: false, message: maskAll(state.error ?? "project trust changed or revoked; skipped") };
    }
    if (closed) return { ok: false, message: "MCP manager is closed" };
    const generation = ++state.generation;
    state.status = "stopped";
    state.error = undefined;
    await closeState(state, { bumpGeneration: false });
    if (closed || state.generation !== generation) {
      return {
        ok: false,
        message: closed ? "MCP manager is closed" : maskAll(`MCP server "${state.name}" connection superseded`),
      };
    }
    const flight = createConnectFlight(state, (signal) => trackedConnectState(state, { generation, signal }));
    return waitOnFlight(state, flight);
  };

  states = initial.servers.map(makeState);

  // Eager startup is opt-in per server (or via connectMcpServers). Default on-demand starts zero processes.
  const eagerTargets = states.filter((s) => s.status === "stopped" && s.loaded.startup === "eager");
  await Promise.all(eagerTargets.map((s) => startState(s)));
  initializing = false;
  rebuildAllTools();
  ready = true;

  const catalogEntries = (): McpCatalogEntry[] =>
    states
      .filter((s) => s.status !== "disabled" && s.disabledSource === undefined && !s.loaded.disabled)
      .map((s) => {
        const hideDescription = opts.privacy !== undefined && opts.privacy.classifyMcpServer(s.name) !== "standard";
        return {
          name: s.name,
          scope: s.loaded.scope,
          transport: s.loaded.transport,
          startup: s.loaded.startup,
          status: s.status,
          ...(!hideDescription && s.loaded.description !== undefined && { description: maskAll(s.loaded.description) }),
          toolCount: s.status === "connected" ? s.builtTools.length : 0,
        };
      });

  const metaToolObj: Tool = {
    name: "mcp",
    description:
      'Offline MCP catalog and on-demand activation. action "list" shows configured servers without launching anything; action "activate" starts one trusted, enabled server and loads its tools.',
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "activate"] },
        server: { type: "string" },
      },
      required: ["action"],
    },
    dangerous: (args) => args?.action !== "list",
    readOnlyAllowed: (args) => args?.action === "list",
    requiresApproval: (args) => args?.action !== "list",
    alwaysable: false,
    denyReason: (args: any) => {
      if (args?.action !== "activate") return undefined;
      const server = args?.server;
      if (typeof server !== "string") return undefined;
      const state = states.find((s) => s.name === server);
      if (!state) return undefined;
      const deny = serverLaunchPolicyDeny(state.name, state.loaded.config, isolationProbe);
      return deny ? maskAll(deny.message) : undefined;
    },
    policy: {
      resolveDynamic(args: any) {
        if (args?.action === "list") {
          return {
            capabilities: ["offline_analysis"],
            operation: "list",
            target: "catalog",
            alwaysable: true,
          };
        }
        if (args?.action === "activate") {
          const server = args?.server;
          const state = typeof server === "string" ? states.find((s) => s.name === server) : undefined;
          if (state) {
            const config = state.loaded.config;
            return {
              ...(config.capabilities !== undefined && { capabilities: [...config.capabilities] }),
              ...(config.requireIsolation !== undefined && { requireIsolation: [...config.requireIsolation] }),
              ...(config.sensitiveData !== undefined && { sensitiveData: config.sensitiveData }),
              operation: "activate",
              target: state.name,
              alwaysable: false,
            };
          }
        }
        return {
          operation: String(args?.action ?? "unknown"),
          target: typeof args?.server === "string" ? args.server : "mcp",
          alwaysable: false,
        };
      },
    },
    async run(args: any, ctx: ToolCtx): Promise<ToolOutput> {
      const action = args?.action;
      if (action === "list") {
        const entries = catalogEntries();
        const structured = {
          servers: entries.map((e) => ({
            ...e,
            ...(e.description !== undefined && { description: maskAll(e.description) }),
          })),
        };
        const text =
          entries.length === 0
            ? "No enabled MCP servers."
            : entries
                .map(
                  (e) =>
                    `- ${e.name} (${e.transport}, ${e.scope}, ${e.status}, ${e.toolCount} tool${e.toolCount === 1 ? "" : "s"})${e.description ? `: ${e.description}` : ""}`,
                )
                .join("\n");
        return { text: maskAll(text), structured };
      }
      if (action === "activate") {
        const server = args?.server;
        if (typeof server !== "string" || server.trim() === "") {
          throw new Error('argument "server" is required and must be a non-empty string');
        }
        const state = states.find((s) => s.name === server);
        if (!state) throw new Error(maskAll(`unknown MCP server "${server}"`));
        const deny = serverLaunchPolicyDeny(state.name, state.loaded.config, isolationProbe);
        if (deny) throw new Error(maskAll(deny.message));
        if (state.loaded.disabled) {
          throw new Error(maskAll(`MCP server "${server}" is disabled in mcp.json; edit mcp.json to enable it`));
        }
        if (state.disabledSource === "state" || disabledSet.has(state.key) || state.status === "disabled") {
          throw new Error(maskAll(`MCP server "${server}" is disabled; enable it first`));
        }
        if (closed) throw new Error("MCP manager is closed");
        if (opts.privacy) {
          const classification = opts.privacy.classifyMcpServer(server);
          if (classification === "unknown") {
            throw new PrivacySafeError(
              "PRIVACY_CLASSIFICATION_UNKNOWN",
              `MCP server "${server}" is not classified for privacy; activation blocked`,
              { server },
            );
          }
          if (classification === "restricted" || opts.privacy.isGuarded()) {
            opts.privacy.freezePersistenceBeforeRestricted();
            if (!opts.privacy.grants().processing) {
              throw new PrivacySafeError(
                "PRIVACY_PROCESSING_DENIED",
                "restricted MCP processing is not granted; activation blocked",
                { server },
              );
            }
          }
        }
        const outcome = await startState(state, ctx?.signal);
        if (!outcome.ok)
          throw transportSafeError("MCP_TRANSPORT_ERROR", server, maskAll(outcome.message), {
            reason: "activation_failed",
          });
        const dest = opts.getDestination?.();
        const canExpose = !opts.privacy || opts.privacy.canExposeMcpServer(server, dest);
        const names = state.status === "connected" && canExpose ? state.builtTools.map((t) => t.name) : [];
        const text =
          names.length > 0
            ? `Activated MCP server "${server}" (${names.length} tool${names.length === 1 ? "" : "s"}):\n${names.join("\n")}`
            : `Activated MCP server "${server}" (0 tools)`;
        return { text: maskAll(text), structured: { server, tools: names } };
      }
      throw new Error('mcp action must be "list" or "activate"');
    },
  };

  const manager: McpManager = {
    tools: () => {
      const out: Tool[] = [];
      const dest = opts.getDestination?.();
      for (const state of states) {
        if (state.status === "connected" && state.conn) {
          if (opts.privacy && !opts.privacy.canExposeMcpServer(state.name, dest)) continue;
          out.push(...state.builtTools);
        }
      }
      return out;
    },
    metaTool: () => {
      if (closed) return undefined;
      const anyEnabled = states.some(
        (s) => s.status !== "disabled" && s.disabledSource === undefined && !s.loaded.disabled,
      );
      return anyEnabled ? metaToolObj : undefined;
    },
    catalog: () => catalogEntries(),
    servers: () =>
      states.map((s) => ({
        name: s.name,
        transport: s.loaded.transport,
        scope: s.loaded.scope,
        startup: s.loaded.startup,
        status: s.status,
        ...(s.disabledSource !== undefined && { disabledSource: s.disabledSource }),
        ...(s.loaded.description !== undefined && { description: maskAll(s.loaded.description) }),
        toolCount: s.status === "connected" ? s.builtTools.length : 0,
        inFlight: s.inFlight,
        configFingerprint: s.loaded.configFingerprint,
        ...(s.driftedTools.size > 0 && { driftedTools: [...s.driftedTools] }),
        ...(s.error !== undefined && { error: maskAll(s.error) }),
      })),
    inspect: (serverName: string): McpServerInspect | undefined => {
      const state = states.find((s) => s.name === serverName);
      if (!state) return undefined;
      const loaded = state.loaded;
      const config = loaded.config;
      const target =
        loaded.transport === "http"
          ? maskAll(config.url ?? "")
          : maskAll([config.command ?? "", ...(config.args ?? [])].join(" "));
      const autoApprove = (config.autoApprove ?? [])
        .filter((n) => !state.driftedTools.has(n) && isAutoApproveStaticallyEligible(config, n))
        .filter((n) => {
          const meta = state.toolMeta.find((m) => m.remoteName === n);
          return meta === undefined || meta.autoApprove;
        })
        .map((n) => maskAll(n));
      const timeoutMs = config.timeoutMs;
      const bounds = {
        ...(timeoutMs !== undefined && { timeoutMs }),
        idleTimeoutMs: loaded.idleTimeoutMs,
        maxConcurrent: loaded.maxConcurrent,
        maxResultBytes: MAX_RESULT,
      };
      return {
        name: state.name,
        scope: loaded.scope,
        transport: loaded.transport,
        startup: loaded.startup,
        status: state.status,
        ...(state.disabledSource !== undefined && { disabledSource: state.disabledSource }),
        ...(loaded.description !== undefined && { description: maskAll(loaded.description) }),
        configFingerprint: loaded.configFingerprint,
        target,
        ...(loaded.transport === "stdio" && config.cwd !== undefined && { cwd: maskAll(config.cwd) }),
        envKeys: Object.keys(config.env ?? {}),
        headerKeys: Object.keys(config.headers ?? {}),
        autoApprove,
        ...(config.capabilities !== undefined && { capabilities: [...config.capabilities] }),
        ...(config.requireIsolation !== undefined && { requireIsolation: [...config.requireIsolation] }),
        ...(config.sensitiveData !== undefined && { sensitiveData: config.sensitiveData }),
        ...(config.allowInsecureLoopback !== undefined && { allowInsecureLoopback: config.allowInsecureLoopback }),
        ...(timeoutMs !== undefined && { timeoutMs }),
        idleTimeoutMs: loaded.idleTimeoutMs,
        maxConcurrent: loaded.maxConcurrent,
        bounds,
        toolCount: state.status === "connected" ? state.builtTools.length : 0,
        inFlight: state.inFlight,
        driftedTools: [...state.driftedTools],
        tools:
          state.status === "connected"
            ? state.toolMeta.map((m) => ({
                name: maskAll(m.name),
                remoteName: m.remoteName,
                description: maskAll(m.description),
                fingerprint: m.fingerprint,
                requiresApproval: m.requiresApproval,
                autoApprove: m.autoApprove,
                inputSchema: sanitizeStructuredValue(m.inputSchema, maskAll),
                ...(m.capabilities !== undefined && { capabilities: [...m.capabilities] }),
                denied: m.denied,
              }))
            : [],
        ...(state.error !== undefined && { error: maskAll(state.error) }),
      };
    },
    start: async (serverName: string, startOpts?: { signal?: AbortSignal }): Promise<McpActionResult> => {
      const state = states.find((s) => s.name === serverName);
      if (!state) return { ok: false, message: maskAll(`unknown MCP server "${serverName}"`) };
      if (closed) return { ok: false, message: "MCP manager is closed" };
      if (state.loaded.disabled) {
        return {
          ok: false,
          message: maskAll(`MCP server "${serverName}" is disabled in mcp.json; edit mcp.json to enable it`),
        };
      }
      if (state.disabledSource === "state" || disabledSet.has(state.key) || state.status === "disabled") {
        return { ok: false, message: maskAll(`MCP server "${serverName}" is disabled; enable it first`) };
      }
      if (startOpts?.signal?.aborted) {
        return { ok: false, message: maskAll(`MCP server "${serverName}" connection aborted`) };
      }
      const outcome = await startState(state, startOpts?.signal);
      return { ok: outcome.ok, message: maskAll(outcome.message) };
    },
    stop: async (serverName?: string): Promise<McpActionResult> => {
      if (serverName !== undefined) {
        const state = states.find((s) => s.name === serverName);
        if (!state) return { ok: false, message: maskAll(`unknown MCP server "${serverName}"`) };
        if (state.loaded.disabled || state.disabledSource) {
          return { ok: true, message: maskAll(`MCP server "${serverName}" is disabled`) };
        }
        await closeState(state);
        state.status = "stopped";
        state.error = undefined;
        notifyChange();
        return { ok: true, message: maskAll(`MCP server "${serverName}" stopped`) };
      }
      const targets = states.filter((s) => !s.loaded.disabled && s.disabledSource === undefined);
      for (const state of targets) {
        await closeState(state);
        state.status = "stopped";
        state.error = undefined;
      }
      notifyChange();
      return {
        ok: true,
        message:
          targets.length > 0
            ? `stopped ${targets.length} MCP server${targets.length === 1 ? "" : "s"}`
            : "no running MCP servers",
      };
    },
    enable: async (serverName: string): Promise<McpActionResult> => {
      const state = states.find((s) => s.name === serverName);
      if (!state) return { ok: false, message: maskAll(`unknown MCP server "${serverName}"`) };
      if (closed) return { ok: false, message: "MCP manager is closed" };
      if (state.loaded.disabled) {
        return {
          ok: false,
          message: maskAll(`MCP server "${serverName}" is disabled in mcp.json; edit mcp.json to enable it`),
        };
      }
      if (state.disabledSource === "state" || disabledSet.has(state.key) || state.status === "disabled") {
        const hadKey = disabledSet.has(state.key);
        if (hadKey) {
          disabledSet.delete(state.key);
          try {
            await persistDisabled();
          } catch (e) {
            disabledSet.add(state.key);
            return { ok: false, message: maskAll(`failed to persist MCP state: ${errText(e)}`) };
          }
        }
        state.disabledSource = undefined;
        state.status = "stopped";
        state.error = undefined;
        notifyChange();
        return { ok: true, message: maskAll(`MCP server "${serverName}" enabled`) };
      }
      return { ok: true, message: maskAll(`MCP server "${serverName}" is already enabled`) };
    },
    disable: async (serverName: string): Promise<McpActionResult> => {
      const state = states.find((s) => s.name === serverName);
      if (!state) return { ok: false, message: maskAll(`unknown MCP server "${serverName}"`) };
      if (closed) return { ok: false, message: "MCP manager is closed" };
      await closeState(state);
      const hadKey = disabledSet.has(state.key);
      disabledSet.add(state.key);
      try {
        await persistDisabled();
      } catch (e) {
        if (!hadKey) disabledSet.delete(state.key);
        state.status = state.loaded.disabled ? "disabled" : "stopped";
        state.disabledSource = state.loaded.disabled ? "config" : undefined;
        return { ok: false, message: maskAll(`failed to persist MCP state: ${errText(e)}`) };
      }
      state.status = "disabled";
      state.disabledSource = state.loaded.disabled ? "config" : "state";
      state.error = undefined;
      notifyChange();
      return { ok: true, message: maskAll(`MCP server "${serverName}" disabled`) };
    },
    reconnect: async (serverName?: string): Promise<void> => {
      if (closed) return;
      if (serverName !== undefined) {
        const state = states.find((s) => s.name === serverName);
        if (!state) {
          warn(`unknown MCP server "${serverName}"`);
          return;
        }
        if (state.loaded.disabled || state.disabledSource || state.status === "disabled") return;
        await reconnectState(state);
        return;
      }
      const targets = states.filter(
        (s) =>
          !s.loaded.disabled &&
          s.disabledSource === undefined &&
          s.status !== "disabled" &&
          (defaultStartup === "eager" || s.status === "connected" || s.status === "connecting" || s.status === "error"),
      );
      await Promise.all(targets.map((s) => reconnectState(s)));
    },
    reload: async (): Promise<McpActionResult> => {
      if (closed) return { ok: false, message: "MCP manager is closed" };
      await stateWrite.catch(() => {});
      const startWarningCount = warnings.length;
      const trustFn = opts.isProjectAllowed;
      const projectAllowedNow = trustFn ? await trustFn().catch(() => false) : opts.allowProject === true;
      const fresh = await loadConfigFresh(projectAllowedNow);
      loadWarnings = fresh.warnings;
      for (const w of fresh.warnings) {
        warnings.push(w);
        opts.onWarning?.(w);
      }
      disabledSet = await refreshStateFromDisk();
      const oldByName = new Map(states.map((s) => [s.name, s]));
      const nextStates: ManagerServerState[] = [];
      const toClose = new Set<ManagerServerState>();
      const toConnect = new Set<ManagerServerState>();
      for (const server of fresh.servers) {
        const key = serverStateKey(server.scope, server.name, cwd);
        const existing = oldByName.get(server.name);
        if (!existing) {
          const st = makeState(server);
          st.key = key;
          if (st.status === "stopped" && server.startup === "eager") toConnect.add(st);
          nextStates.push(st);
          continue;
        }
        oldByName.delete(server.name);
        const wasDisabled = existing.status === "disabled" || existing.disabledSource !== undefined;
        const oldFingerprint = existing.loaded.configFingerprint;
        existing.loaded = server;
        existing.key = key;
        if (server.disabled) {
          if (
            existing.conn ||
            existing.connectPromise ||
            existing.status === "connected" ||
            existing.status === "connecting"
          ) {
            toClose.add(existing);
          }
          existing.status = "disabled";
          existing.disabledSource = "config";
          existing.error = undefined;
        } else if (disabledSet.has(key)) {
          if (
            existing.conn ||
            existing.connectPromise ||
            existing.status === "connected" ||
            existing.status === "connecting"
          ) {
            toClose.add(existing);
          }
          existing.status = "disabled";
          existing.disabledSource = "state";
          existing.error = undefined;
        } else {
          existing.disabledSource = undefined;
          const wasActiveBefore =
            !wasDisabled &&
            (existing.status === "connected" || existing.status === "connecting" || existing.status === "error");
          if (wasDisabled) {
            existing.status = "stopped";
            existing.error = undefined;
          }
          const changed = oldFingerprint !== server.configFingerprint;
          if (changed) {
            toClose.add(existing);
            existing.status = "stopped";
            existing.error = undefined;
            if (wasActiveBefore || (wasDisabled && server.startup === "eager")) toConnect.add(existing);
          } else if (wasDisabled) {
            if (server.startup === "eager") toConnect.add(existing);
          } else if (existing.status === "error") {
            existing.status = "stopped";
            existing.error = undefined;
            if (server.startup === "eager") toConnect.add(existing);
          } else if (existing.status === "connected" && existing.driftedTools.size > 0) {
            toClose.add(existing);
            existing.status = "stopped";
            existing.error = undefined;
            toConnect.add(existing);
          }
        }
        nextStates.push(existing);
      }
      for (const old of oldByName.values()) {
        if (old.loaded.scope === "project" && !projectAllowedNow) {
          toClose.add(old);
          old.error = "project trust changed or revoked; skipped";
          warn(`MCP server "${old.name}": ${old.error}`);
        } else {
          toClose.add(old);
        }
      }
      states = nextStates;
      await Promise.all([...toClose].map((s) => closeState(s)));
      if (closed) return { ok: false, message: "MCP manager is closed" };
      const connectable: ManagerServerState[] = [];
      for (const s of toConnect) {
        if (s.status === "disabled" || s.loaded.disabled || s.disabledSource) continue;
        if (s.loaded.scope === "project" && !projectAllowedNow) {
          s.status = "error";
          s.error = "project trust changed or revoked; skipped";
          warn(`MCP server "${s.name}": ${s.error}`);
          continue;
        }
        connectable.push(s);
      }
      await Promise.all(
        connectable.map((s) => {
          const generation = ++s.generation;
          const flight = createConnectFlight(s, (signal) => trackedConnectState(s, { generation, signal }));
          return waitOnFlight(s, flight);
        }),
      );
      if (closed) return { ok: false, message: "MCP manager is closed" };
      rebuildAllTools();
      notifyChange();
      const produced = warnings.slice(startWarningCount);
      return {
        ok: true,
        message: maskAll(`MCP config reloaded (${states.length} servers)`),
        ...(produced.length > 0 && { warnings: produced }),
      };
    },
    doctor: async (serverName?: string): Promise<McpDiagnosticCheck[]> => {
      const trustFn = opts.isProjectAllowed;
      const projectAllowedNow = trustFn ? await trustFn().catch(() => false) : opts.allowProject === true;
      const fresh = await loadMcpConfig({
        cwd,
        home: opts.home,
        configEnv: opts.configEnv,
        allowProject: projectAllowedNow,
        defaultStartup,
      });
      const doctorSecrets = [...allSecrets, ...fresh.servers.flatMap((s) => s.secrets)];
      const dmask = (s: string): string => maskSecrets(s, doctorSecrets);
      const checks: McpDiagnosticCheck[] = [];
      const configWarnings = fresh.warnings.map(dmask);
      if (configWarnings.length === 0) {
        checks.push({ check: "config", ok: true, message: "MCP config syntax is valid" });
      } else {
        for (const w of configWarnings) checks.push({ check: "config", ok: false, message: w });
      }
      const stateLocal: string[] = [];
      const freshDisabled = await readMcpState(statePath, (w) => stateLocal.push(w));
      const stateWarnings = stateLocal.map(dmask);
      if (stateWarnings.length === 0) {
        checks.push({ check: "state", ok: true, message: "mcp-state.json is valid or absent" });
      } else {
        for (const w of stateWarnings) checks.push({ check: "state", ok: false, message: w });
      }
      const freshTargets = fresh.servers.map((loaded) => {
        const key = serverStateKey(loaded.scope, loaded.name, cwd);
        const live = states.find((s) => s.key === key);
        return { loaded, key, live };
      });
      const targets =
        serverName !== undefined ? freshTargets.filter((t) => t.loaded.name === serverName) : freshTargets;
      if (serverName !== undefined && targets.length === 0) {
        checks.push({
          server: dmask(serverName),
          check: "server",
          ok: false,
          message: dmask(`unknown MCP server "${serverName}"`),
        });
        return checks.map((c) => ({ ...c, message: dmask(c.message) }));
      }
      for (const target of targets) {
        const { loaded, key } = target;
        const sname = dmask(loaded.name);
        checks.push({
          server: sname,
          check: "config",
          ok: true,
          message: dmask(`config parsed (${loaded.transport} server, scope ${loaded.scope})`),
        });
        if (loaded.scope === "global") {
          checks.push({ server: sname, check: "scope", ok: true, message: "global scope" });
        } else {
          checks.push({
            server: sname,
            check: "scope",
            ok: projectAllowedNow,
            message: projectAllowedNow
              ? "project scope: project trust is active"
              : "project scope: project trust is missing or revoked",
          });
        }
        const serverPolicyDeny = serverLaunchPolicyDeny(loaded.name, loaded.config, isolationProbe);
        if (serverPolicyDeny) {
          checks.push({
            server: sname,
            check: "policy",
            ok: false,
            message: dmask(serverPolicyDeny.message),
          });
        }
        const deniedTools = physicalEffectToolNames(loaded.config);
        if (deniedTools.length > 0) {
          checks.push({
            server: sname,
            check: "policy",
            ok: false,
            message: dmask(
              `MCP server "${loaded.name}" declares physical_effect tool(s) (${deniedTools.join(", ")}) which are hard-denied pending safety review`,
            ),
          });
        }
        if (loaded.config.toolCapabilities) {
          for (const [toolName, caps] of Object.entries(loaded.config.toolCapabilities)) {
            if (!Array.isArray(caps) || caps.includes("physical_effect")) continue;
            const toolIsoRequired = requiredIsolationFor(caps, loaded.config.requireIsolation, isolationProbe.platform);
            const toolIso = checkRequiredIsolation(toolIsoRequired, isolationProbe);
            if (!toolIso.ok) {
              checks.push({
                server: sname,
                check: "policy",
                ok: false,
                message: dmask(
                  `MCP tool "${toolName}" on server "${loaded.name}" denied by policy: ${formatMissingIsolationReason(toolIso.missing)}`,
                ),
              });
            }
          }
        }
        if (loaded.disabled) {
          checks.push({
            server: sname,
            check: "disable",
            ok: false,
            message: "disabled in mcp.json (hard lock; edit mcp.json to enable)",
          });
        } else if (freshDisabled.has(key)) {
          checks.push({ server: sname, check: "disable", ok: false, message: "disabled in mcp-state.json" });
        } else {
          checks.push({ server: sname, check: "disable", ok: true, message: "enabled" });
        }
        if (loaded.transport === "stdio") {
          const command = loaded.config.command ?? "";
          const cmdCwd = loaded.config.cwd ?? cwd;
          const pathEnv =
            envValueCI(buildStdioEnv(process.env, loaded.config.env, { configInside: false }), "PATH") ?? "";
          const exe = await checkCommandExecutable(command, cmdCwd, pathEnv);
          checks.push({
            server: sname,
            check: "executable",
            ok: exe.ok,
            message: dmask(
              exe.ok ? `executable found: ${exe.path ?? command}` : `executable ${exe.reason ?? "not found"}`,
            ),
          });
          let cwdOk = false;
          let cwdReason = "";
          try {
            const st = await stat(cmdCwd);
            cwdOk = st.isDirectory();
            if (!cwdOk) cwdReason = "is not a directory";
          } catch {
            cwdReason = "does not exist";
          }
          checks.push({
            server: sname,
            check: "cwd",
            ok: cwdOk,
            message: dmask(cwdOk ? `cwd exists: ${cmdCwd}` : `cwd ${cwdReason}: ${cmdCwd}`),
          });
        } else {
          let urlOk = false;
          let urlMsg: string;
          try {
            const u = new URL(loaded.config.url ?? "");
            if (u.protocol === "http:" || u.protocol === "https:") {
              urlOk = true;
              urlMsg = `URL syntax is valid (${u.protocol === "https:" ? "https" : "http"})`;
            } else {
              urlMsg = "URL scheme must be http:// or https://";
            }
          } catch {
            urlMsg = "URL syntax is invalid";
          }
          checks.push({ server: sname, check: "url", ok: urlOk, message: dmask(urlMsg) });
        }
        checks.push({
          server: sname,
          check: "secrets",
          ok: true,
          message: "configured secrets are redacted from diagnostics",
        });
      }
      return checks.map((c) => ({
        ...c,
        ...(c.server !== undefined && { server: dmask(c.server) }),
        message: dmask(c.message),
      }));
    },
    close: async (): Promise<void> => {
      if (closePromise) return closePromise;
      closed = true;
      controller.abort();
      closePromise = (async () => {
        for (const state of states) {
          state.generation += 1;
          clearIdleTimer(state);
          clearListChanged(state);
          const conn = state.conn;
          state.conn = undefined;
          state.rawTools = undefined;
          state.builtTools = [];
          state.toolMeta = [];
          state.driftedTools.clear();
          state.initialFingerprints.clear();
          if (conn) transports.add(conn.transport);
          for (const t of state.transports) transports.add(t);
          state.transports.clear();
          state.status = state.loaded.disabled || state.disabledSource ? "disabled" : "stopped";
          state.error = undefined;
        }
        notifyChange();
        const closing = [...transports];
        transports.clear();
        await Promise.all(closing.map((t) => t.close().catch(() => {})));
        await Promise.allSettled([...inflight]);
      })();
      return closePromise;
    },
    warnings: () => warnings.map(maskAll),
  };
  return manager;
}

// Connect every configured server in parallel; failed servers record status "error" + warning and never reject startup.
export async function connectMcpServers(opts: McpManagerOpts): Promise<McpManager> {
  return createMcpManager({ ...opts, defaultStartup: "eager" });
}

// ---------- catalog formatting ----------

export function formatMcpCatalogIndex(entries: readonly McpCatalogEntry[]): string {
  if (entries.length === 0) return "";
  const MAX_BYTES = 4096;
  const lines: string[] = [];
  let total = 0;
  for (const entry of entries) {
    const name = String(entry.name ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
    let desc = "";
    if (typeof entry.description === "string") {
      desc = entry.description
        .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    }
    const line = desc !== "" ? `- ${name}: ${desc}` : `- ${name} (${entry.transport})`;
    const sep = lines.length > 0 ? 1 : 0;
    const lineBytes = utf8Bytes(line);
    if (total + sep + lineBytes <= MAX_BYTES) {
      lines.push(line);
      total += sep + lineBytes;
      continue;
    }
    if (lines.length === 0) {
      lines.push(truncateUtf8(line, MAX_BYTES));
    }
    break;
  }
  return lines.join("\n");
}
