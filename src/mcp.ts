// Zero-dependency MCP JSON-RPC 2.0 client (Step 6c, docs/plan-step-6-capabilities.md §3.3/§4).
// Config: ~/.mte/mcp.json plus <cwd>/.mte/mcp.json when the caller allows the project (trust is gated outside).
// Transports: stdio (spawnTool child, newline-delimited JSON-RPC) and Streamable HTTP (JSON or SSE responses,
// Mcp-Session-Id). MCP Tools only. All secrets from config env/headers are masked from statuses, errors and warnings.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { urlSecretsOf } from "./provider.ts";
import { clip, isInside, isProtectedReal, spawnTool, type Tool, type ToolCtx } from "./tools/guard.ts";
import { BUILTIN_TOOL_NAMES } from "./tools/index.ts";

// ---------- public types ----------

export type ConfigEnv = Record<string, string | undefined>;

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
  onWarning?: (warning: string) => void;
};

export type McpServerStatus = {
  name: string;
  transport: McpTransportKind;
  status: "connected" | "error" | "disabled";
  toolCount: number;
  error?: string; // always masked
};

export type McpManager = {
  tools(): Tool[];
  servers(): McpServerStatus[];
  reconnect(serverName?: string): Promise<void>;
  close(): Promise<void>;
  warnings(): string[];
};

export type McpManagerOpts = {
  cwd: string;
  home?: string;
  configEnv?: ConfigEnv;
  allowProject?: boolean;
  isProjectAllowed?: () => Promise<boolean>; // re-checked on reconnect
  protectedPaths?: readonly string[];
  timeoutMs?: number;
  onWarning?: (warning: string) => void;
};

export type McpRemoteTool = {
  name: string;
  description?: string;
  inputSchema?: unknown;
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
};

export type McpRequestOpts = { timeoutMs?: number; signal?: AbortSignal };

// ---------- small helpers ----------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const mask = (text: string, secrets: readonly string[]): string => maskSecrets(text, secrets);

const MAX_TIMER = 2 ** 31 - 1;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
const STDERR_MAX = 4_096;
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
const PROJECT_STDIO_ENV_ALLOWLIST = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM",
  "TMPDIR", "TEMP", "TMP", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_RUNTIME_DIR",
  "SYSTEMROOT", "COMSPEC", "PATHEXT", "WINDIR", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMFILES",
  "NUMBER_OF_PROCESSORS",
] as const;
const ENV_GLOB = new Bun.Glob(".env*");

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

const stripBunEnvFileFlags = (opts: string | undefined): string => {
  if (!opts) return "--no-env-file";
  const kept: string[] = [];
  const tokens = opts.split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--env-file") { i++; continue; }
    if (t.startsWith("--env-file=")) continue;
    if (t === "--no-env-file") continue;
    kept.push(t);
  }
  kept.push("--no-env-file");
  return kept.join(" ");
};

const isEnvBasename = (p: string): boolean => {
  const b = basename(p);
  return b === ".env" || b.startsWith(".env.");
};

const hasProtectedEnvFileAbove = (cwd: string, protectedPaths?: readonly string[]): boolean => {
  if (!protectedPaths?.length) return false;
  const root = (() => { try { return realpathSync.native(cwd); } catch { return cwd; } })();
  if (protectedPaths.some((p) => isInside(root, p) && isEnvBasename(p))) return true;
  for (let dir = root, up = ""; dir !== up; up = dir, dir = dirname(dir)) {
    let names: string[];
    try { names = [...ENV_GLOB.scanSync({ cwd: dir, dot: true, onlyFiles: false })]; } catch { continue; }
    const hit = names.some((n) => {
      if (n !== ".env" && !n.startsWith(".env.")) return false;
      try { return isProtectedReal(realpathSync.native(join(dir, n)), protectedPaths); } catch { return false; }
    });
    if (hit) return true;
  }
  return false;
};

const setHeaderCI = (headers: Record<string, string>, name: string, value: string): void => {
  const lower = name.toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) delete headers[k];
  }
  headers[name] = value;
};

export function maskSecrets(text: string, secrets: readonly string[]): string {
  if (!text || secrets.length === 0) return text;
  const list = [...new Set(secrets.filter((s) => typeof s === "string" && s.length > 0))].sort((a, b) => b.length - a.length);
  let out = text;
  for (const secret of list) out = out.split(secret).join("[redacted]");
  return out;
}

// ---------- config interpolation / loading ----------

export function resolveConfigEnv(template: string, configEnv: ConfigEnv = {}): { value: string; missing: string[] } {
  const missing = new Set<string>();
  const value = template.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_all, name: string) => {
    const v = Object.prototype.hasOwnProperty.call(configEnv, name) ? configEnv[name] : undefined;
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
  let st;
  try {
    st = await lstat(path);
  } catch (e) {
    const code = isObj(e) && "code" in e ? e.code : undefined;
    if (code === "ENOENT") return undefined; // missing file is normal: zero errors
    warn(`mcp config ${path}: cannot read file`);
    return undefined;
  }
  if (!st.isFile()) {
    warn(`mcp config ${path}: not a regular file`);
    return undefined;
  }
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    warn(`mcp config ${path}: cannot read file`);
    return undefined;
  }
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

  if (raw.disabled === true) {
    const transport: McpTransportKind = typeof raw.url === "string" && raw.url.trim() !== "" ? "http" : "stdio";
    return { server: { name, transport, scope, disabled: true, config: { disabled: true }, secrets: [], outputSecrets: [] }, warnings };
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
      const v = Object.prototype.hasOwnProperty.call(configEnv, varName) ? configEnv[varName] : undefined;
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

  const hasUrl = typeof raw.url === "string" && raw.url.trim() !== "";
  const hasCommand = typeof raw.command === "string" && raw.command.trim() !== "";
  if (!hasUrl && !hasCommand) {
    return { warnings: [`mcp server "${name}" skipped: missing command or url`] };
  }

  if (hasUrl) {
    const url = interp(raw.url as string, "plain").trim();
    let headers: Record<string, string> = {};
    if (raw.headers !== undefined) {
      if (!isObj(raw.headers)) return { warnings: [`mcp server "${name}" skipped: headers must be an object of strings`] };
      for (const [k, v] of Object.entries(raw.headers)) {
        if (typeof v !== "string") return { warnings: [`mcp server "${name}" skipped: header "${k}" must be a string`] };
        const value = interp(v, "secret");
        headers[k] = value;
        addSecretParts(value, true);
      }
    }
    if (missing.size > 0) {
      return { warnings: [`mcp server "${name}" skipped: missing config env ${[...missing].join(", ")}`] };
    }
    if (url === "") return { warnings: [`mcp server "${name}" skipped: url resolves to empty`] };
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("bad protocol");
    } catch {
      return { warnings: [`mcp server "${name}" skipped: invalid url`] };
    }
    for (const s of urlSecretsOf(url)) addSecret(s, true);
    const config: McpServerConfig = { url, headers, disabled: false };
    if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
    if (raw.autoApprove !== undefined) config.autoApprove = autoApprove;
    const server: LoadedMcpServer = {
      name, transport: "http", scope, disabled: false, config, secrets: [...secrets], outputSecrets: [...outputSecrets],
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
  let env: Record<string, string> = {};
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
  const config: McpServerConfig = { command, args, env, cwd: cwd ?? resolve(baseCwd), disabled: false };
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  if (raw.autoApprove !== undefined) config.autoApprove = autoApprove;
  const server: LoadedMcpServer = {
    name, transport: "stdio", scope, disabled: false, config, secrets: [...secrets], outputSecrets: [...outputSecrets],
  };
  return { server, warnings };
}

export async function loadMcpConfig(opts: McpLoadOpts): Promise<LoadedMcpConfig> {
  const cwd = opts.cwd;
  const home = opts.home ?? homedir();
  const configEnv = opts.configEnv ?? {};
  const warnings: string[] = [];
  const warn = (w: string) => {
    warnings.push(w);
    opts.onWarning?.(w);
  };
  const globalPath = join(home, ".mte", "mcp.json");
  const projectPath = join(cwd, ".mte", "mcp.json");
  const merged = new Map<string, { raw: unknown; scope: "global" | "project" }>();
  const globalServers = await readConfigFile(globalPath, warn);
  if (globalServers) for (const [name, raw] of Object.entries(globalServers)) merged.set(name, { raw, scope: "global" });
  const realGlobal = (() => { try { return realpathSync.native(globalPath); } catch { return resolve(globalPath); } })();
  const realProject = (() => { try { return realpathSync.native(projectPath); } catch { return resolve(projectPath); } })();
  if (opts.allowProject && realProject !== realGlobal) {
    let projectMteOk = false;
    try {
      const st = await lstat(join(cwd, ".mte"));
      projectMteOk = st.isDirectory() && !st.isSymbolicLink() && isInside(realpathSync.native(cwd), realpathSync.native(join(cwd, ".mte")));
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
    const res = resolveServerConfig(name, entry.raw, configEnv, cwd, entry.scope);
    for (const w of res.warnings) warn(w);
    if (res.server) servers.push(res.server);
  }
  return { servers, warnings };
}

// ---------- JSON-RPC error + masking helpers ----------

function makeRpcError(method: string, err: unknown, maskFn: (s: string) => string = (s) => s): Error {
  const obj = isObj(err) ? err : {};
  const msgText = typeof obj.message === "string" && obj.message !== "" ? obj.message : typeof err === "string" ? err : JSON.stringify(err);
  const codeText = obj.code !== undefined ? ` (code ${String(obj.code)})` : "";
  const e = new Error(maskFn(`MCP error in ${method}${codeText}: ${msgText ?? "unknown error"}`)) as Error & {
    rpc?: true;
    code?: unknown;
    data?: unknown;
  };
  e.name = "McpRpcError";
  e.rpc = true;
  if (obj.code !== undefined) e.code = obj.code;
  if (obj.data !== undefined) e.data = obj.data;
  return e;
}

function maskError(e: unknown, maskFn: (s: string) => string): Error {
  if (!(e instanceof Error)) return new Error(maskFn(String(e)));
  const masked = maskFn(e.message);
  if (masked === e.message) return e;
  const out = new Error(masked) as Error & { rpc?: true; code?: unknown; data?: unknown };
  out.name = e.name;
  if ((e as any).rpc === true) out.rpc = true;
  if ((e as any).code !== undefined) out.code = (e as any).code;
  if ((e as any).data !== undefined) out.data = (e as any).data;
  return out;
}

const hasRpcPayload = (item: Record<string, unknown>): boolean =>
  "result" in item || (item.error !== undefined && item.error !== null);
const isRpcResponse = (item: Record<string, unknown>): boolean =>
  hasRpcPayload(item) && (typeof item.method !== "string" || item.method.trim().length === 0);
const isRpcRequest = (item: Record<string, unknown>): boolean =>
  typeof item.method === "string" && (item.method.trim().length > 0 || !hasRpcPayload(item));

function rpcResponseOf(parsed: unknown, id: number): Record<string, unknown> | undefined {
  const matches = (item: unknown): item is Record<string, unknown> =>
    isObj(item) && isRpcResponse(item)
    && (item.id === id || (typeof item.id === "string" && item.id === String(id)));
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

function createStdioTransport(
  serverName: string,
  config: McpServerConfig,
  baseCwd: string,
  secrets: string[],
  scope: "global" | "project" = "global",
  protectedPaths?: readonly string[],
): InternalTransport {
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
  let stderrBuf = "";

  const configInside = hasProtectedEnvFileAbove(cwd, protectedPaths) || hasProtectedEnvFileAbove(baseCwd, protectedPaths);
  const bunNoEnv = configInside ? { BUN_OPTIONS: stripBunEnvFileFlags(process.env.BUN_OPTIONS) } : undefined;

  let proc: Bun.PipedSubprocess;
  try {
    if (scope === "project") {
      // Project stdio MCP servers get a minimal allowlisted baseline env + explicit config.env (never full process.env).
      const env: Record<string, string | undefined> = {};
      for (const k of PROJECT_STDIO_ENV_ALLOWLIST) {
        if (process.env[k] !== undefined) env[k] = process.env[k];
      }
      Object.assign(env, config.env, bunNoEnv);
      proc = Bun.spawn<"pipe", "pipe", "pipe">([command, ...args], {
        cwd,
        env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: posix,
      });
    } else {
      proc = spawnTool<"pipe", "pipe", "pipe">([command, ...args], {
        cwd,
        env: { ...config.env, ...bunNoEnv },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        detached: posix,
      });
    }
  } catch (e) {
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
        const reply = (msg.method as string).trim() === ""
          ? { jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "Invalid Request" } }
          : msg.method === "ping"
            ? { jsonrpc: "2.0", id: msg.id, result: {} }
            : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } };
        writeJson(reply).catch(() => {});
      }
      return; // notifications (no id) are ignored
    }
    if ((msg.id === null || msg.id === undefined) && msg.error !== undefined && msg.error !== null) {
      if (allowNullIdError && pending.size === 1) {
        const [onlyId, onlyPending] = pending.entries().next().value!;
        settle(onlyId, false, makeRpcError(onlyPending.method, msg.error, maskFn));
      }
      return;
    }
    if (typeof msg.id !== "number" && typeof msg.id !== "string") return;
    const id = typeof msg.id === "number" ? msg.id : /^(?:0|[1-9]\d*)$/.test(msg.id) ? Number(msg.id) : NaN;
    if (!Number.isSafeInteger(id)) return;
    const p = pending.get(id);
    if (!p) return;
    if (msg.error !== undefined && msg.error !== null) settle(id, false, makeRpcError(p.method, msg.error, maskFn));
    else if ("result" in msg) settle(id, true, msg.result);
  };

  const handleLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line) return;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // non-JSON stdout noise is ignored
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

  let closeTransport: (() => Promise<void>) | undefined;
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
          }
        }
        if (tooLong) {
          stdoutBuf = "";
          rejectAll(new Error(maskFn(`MCP server "${serverName}" exceeded max line length`)));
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

  const errDecoder = new TextDecoder();
  const errReader = proc.stderr.getReader();
  const pumpErr = (async () => {
    try {
      for (;;) {
        const r = await errReader.read();
        if (r.done) break;
        stderrBuf += errDecoder.decode(r.value, { stream: true });
        if (stderrBuf.length > STDERR_MAX) stderrBuf = stderrBuf.slice(-STDERR_MAX);
      }
      stderrBuf += errDecoder.decode();
      if (stderrBuf.length > STDERR_MAX) stderrBuf = stderrBuf.slice(-STDERR_MAX);
    } catch {
      // stream closed/cancelled
    }
  })();

  const exitReason = (code: number | null): Error => {
    const tail = stderrBuf.trim().slice(-400);
    const codeText = code !== null ? ` (code ${code})` : "";
    return new Error(maskFn(`MCP server "${serverName}" exited${codeText}${tail ? `: ${tail}` : ""}`));
  };

  const onExit = proc.exited.then(async (code) => {
    await Promise.race([Promise.allSettled([pumpOut, pumpErr]), Bun.sleep(50)]);
    exited = true;
    exitError = exitReason(code);
    rejectAll(exitError);
  });
  onExit.catch(() => {});

  const writeJson = async (obj: unknown): Promise<void> => {
    if (closed) throw new Error(maskFn(`MCP server "${serverName}" is closed`));
    if (exited) throw exitError ?? new Error(maskFn(`MCP server "${serverName}" is not running`));
    try {
      await proc.stdin.write(JSON.stringify(obj) + "\n");
      await proc.stdin.flush();
    } catch (e) {
      throw new Error(maskFn(`failed to write to MCP server "${serverName}": ${errText(e)}`));
    }
  };

  const request = (method: string, params: unknown, opts: McpRequestOpts = {}): Promise<unknown> => {
    if (closed) return Promise.reject(new Error(maskFn(`MCP server "${serverName}" is closed`)));
    if (exited) return Promise.reject(exitError ?? new Error(maskFn(`MCP server "${serverName}" is not running`)));
    if (opts.signal?.aborted) return Promise.reject(new Error(`MCP request "${method}" aborted`));
    const id = nextId++;
    const timeoutMs = Math.max(1, Math.min(opts.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS, MAX_TIMER));
    return new Promise((resolve, reject) => {
      const entry: Pending = { method, resolve, reject, signal: opts.signal };
      entry.timer = setTimeout(
        () => settle(id, false, new Error(maskFn(`MCP request "${method}" timed out after ${timeoutMs}ms`))),
        timeoutMs,
      );
      if (opts.signal) {
        entry.onAbort = () => settle(id, false, new Error(`MCP request "${method}" aborted`));
        opts.signal.addEventListener("abort", entry.onAbort, { once: true });
      }
      pending.set(id, entry);
      writeJson({ jsonrpc: "2.0", id, method, params: params ?? {} }).catch((e) => {
        settle(id, false, maskError(e, maskFn));
      });
    });
  };

  const notify = async (method: string, params?: unknown, opts: McpRequestOpts = {}): Promise<void> => {
    if (opts.signal?.aborted) throw new Error(`MCP request "${method}" aborted`);
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    await writeJson(msg);
  };

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      rejectAll(new Error(maskFn(`MCP server "${serverName}" closed`)));
      try {
        const ended = proc.stdin.end();
        if (ended && typeof (ended as any).catch === "function") (ended as any).catch(() => {});
      } catch {
        // stdin already gone
      }
      const pid = proc.pid;
      const signalTree = (sig: "SIGTERM" | "SIGKILL") => {
        try {
          if (posix && pid) process.kill(-pid, sig);
          else if (!posix && pid && sig === "SIGKILL") {
            void spawnTool(["taskkill", "/T", "/F", "/PID", String(pid)], { stdout: "ignore", stderr: "ignore" })
              .exited.then((c) => { if (c && proc.exitCode === null) proc.kill(); })
              .catch(() => { try { proc.kill(sig); } catch {} });
          } else proc.kill(sig);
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

  return { request, notify, close };
}

// ---------- Streamable HTTP transport ----------

function rpcNullIdError(parsed: unknown): Record<string, unknown> | undefined {
  const matches = (item: unknown): item is Record<string, unknown> =>
    isObj(item) && isRpcResponse(item) && (item.id === null || item.id === undefined)
    && item.error !== undefined && item.error !== null;
  if (Array.isArray(parsed)) return parsed.find(matches);
  return matches(parsed) ? parsed : undefined;
}

async function readBoundedText(res: Response, maxBytes = MAX_HTTP_BODY_BYTES): Promise<string> {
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
        throw new Error(`MCP HTTP response exceeds max size (${maxBytes} bytes)`);
      }
      chunks.push(r.value);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { merged.set(c, offset); offset += c.byteLength; }
  return new TextDecoder("utf-8").decode(merged);
}

async function fetchMcpSameOrigin(
  startUrl: string,
  init: RequestInit,
): Promise<Response> {
  let current = new URL(startUrl);
  for (let redirects = 0; ; redirects++) {
    const res = await fetch(current.toString(), { ...init, redirect: "manual" });
    if (!REDIRECT_STATUSES.includes(res.status)) return res;
    const location = res.headers.get("location");
    res.body?.cancel().catch(() => {});
    if (!location) throw new Error("MCP redirect without a Location header");
    if (redirects >= 5) throw new Error("MCP too many redirects (max 5)");
    let next: URL;
    try { next = new URL(location, current); } catch { throw new Error("MCP redirect URL is invalid"); }
    if (next.protocol !== "http:" && next.protocol !== "https:") throw new Error("MCP redirect URL must be http:// or https://");
    if (current.protocol === "https:" && next.protocol === "http:") throw new Error("MCP redirect from https to http is not allowed");
    if (next.origin !== current.origin) throw new Error(`MCP cross-origin redirect refused (${next.origin})`);
    if (res.status !== 307 && res.status !== 308) throw new Error(`MCP HTTP ${res.status} redirect on POST refused`);
    current = next;
  }
}

async function readSseResult(
  res: Response,
  id: number,
  method: string,
  isTimedOut: () => boolean,
  timeoutMs: number,
): Promise<unknown> {
  if (!res.body) throw new Error(`MCP server returned an empty SSE body for ${method}`);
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
      if (dataBytes > MAX_HTTP_BODY_BYTES) throw new Error(`MCP SSE event exceeds max size (${MAX_HTTP_BODY_BYTES} bytes)`);
      dataLines.push(value);
    }
  };

  try {
    while (!found) {
      const r = await reader.read();
      if (r.done) break;
      totalBytes += r.value.byteLength;
      if (totalBytes > MAX_HTTP_BODY_BYTES) throw new Error(`MCP SSE stream exceeds max size (${MAX_HTTP_BODY_BYTES} bytes)`);
      buf += decoder.decode(r.value, { stream: true });
      if (buf.length > MAX_HTTP_BODY_BYTES) throw new Error(`MCP SSE stream exceeds max buffer size (${MAX_HTTP_BODY_BYTES} bytes)`);
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (line.length > MAX_HTTP_BODY_BYTES) throw new Error(`MCP SSE line exceeds max size (${MAX_HTTP_BODY_BYTES} bytes)`);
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
    if (isTimedOut()) throw new Error(`MCP request "${method}" timed out after ${timeoutMs}ms`);
    throw new Error(`MCP server SSE stream ended without a response for ${method}`);
  }
  if (found.error !== undefined && found.error !== null) throw makeRpcError(method, found.error);
  return found.result;
}

function createHttpTransport(serverName: string, config: McpServerConfig, secrets: string[]): InternalTransport {
  const url = config.url ?? "";
  const defaultHeaders: Record<string, string> = {};
  setHeaderCI(defaultHeaders, "Content-Type", "application/json");
  setHeaderCI(defaultHeaders, "Accept", "application/json, text/event-stream");
  for (const [k, v] of Object.entries(config.headers ?? {})) setHeaderCI(defaultHeaders, k, v);
  const maskFn = (s: string) => maskSecrets(s, secrets);
  let sessionId: string | undefined;
  let nextId = 1;
  let closed = false;

  const post = async (msg: Record<string, unknown>, opts: McpRequestOpts, readResponse: boolean, method: string): Promise<unknown> => {
    if (closed) throw new Error(maskFn(`MCP server "${serverName}" is closed`));
    if (opts.signal?.aborted) throw new Error(`MCP request "${method}" aborted`);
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
      const res = await fetchMcpSameOrigin(url, { method: "POST", headers, body: JSON.stringify(msg), signal });
      const sid = res.headers.get("mcp-session-id");
      if (sid !== null && sid.trim() !== "") sessionId = sid;
      if (!res.ok) {
        const body = await readBoundedText(res).catch(() => "");
        const masked = maskFn(`MCP HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ""}: ${clip(body.trim() || "(no body)", 300)}`);
        throw new Error(masked);
      }
      if (!readResponse) {
        if (res.body) await res.body.cancel().catch(() => {});
        return undefined;
      }
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      if (contentType.includes("text/event-stream")) {
        return await readSseResult(res, msg.id as number, method, () => timedOut, timeoutMs);
      }
      const text = await readBoundedText(res);
      if (!text.trim()) throw new Error(`MCP server "${serverName}" returned an empty response for ${method}`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error(maskFn(`MCP server "${serverName}" returned invalid JSON for ${method}: ${clip(text, 200)}`));
      }
      const hit = rpcResponseOf(parsed, msg.id as number) ?? rpcNullIdError(parsed);
      if (!hit) {
        throw new Error(`MCP server "${serverName}" returned a response with mismatched id for ${method}`);
      }
      if (hit.error !== undefined && hit.error !== null) throw makeRpcError(method, hit.error);
      return hit.result;
    } catch (e) {
      if (timedOut) throw new Error(maskFn(`MCP request "${method}" timed out after ${timeoutMs}ms`));
      if (opts.signal?.aborted) throw new Error(`MCP request "${method}" aborted`);
      throw maskError(e, maskFn);
    } finally {
      clearTimeout(timer);
    }
  };

  const request = async (method: string, params: unknown, opts: McpRequestOpts = {}): Promise<unknown> => {
    if (closed) throw new Error(maskFn(`MCP server "${serverName}" is closed`));
    if (opts.signal?.aborted) throw new Error(`MCP request "${method}" aborted`);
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

  return { request, notify, close };
}

// ---------- tools/call result flattening ----------

const safeJson = (v: unknown): string => {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
};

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
};

async function openConnection(server: LoadedMcpServer, opts: OpenConnectionOpts): Promise<InternalConnection> {
  const signal = opts.signal;
  if (signal?.aborted) throw new Error(`MCP server "${server.name}" failed to connect: connection aborted`);
  const timeoutMs = server.config.timeoutMs ?? opts.timeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const remaining = (): number => {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`MCP server "${server.name}" timed out after ${timeoutMs}ms`);
    return Math.max(1, Math.floor(left));
  };
  const transport =
    server.transport === "http"
      ? createHttpTransport(server.name, server.config, server.secrets)
      : createStdioTransport(server.name, server.config, opts.cwd, server.secrets, server.scope, opts.protectedPaths);
  opts.onTransport?.(transport);
  const requestOpts = (): McpRequestOpts => ({ timeoutMs: remaining(), signal });
  try {
    const initParams = (protocolVersion: string) => ({
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "mte", version: "0.0.0" },
    });
    try {
      await transport.request("initialize", initParams("2025-03-26"), requestOpts());
    } catch (e) {
      const message = errText(e);
      const protocolError = /protocol\s*version|unsupported.*version|version.*not.*support/i.test(message);
      if (!protocolError || /timed out|aborted/i.test(message)) throw e;
      await transport.request("initialize", initParams("2024-11-05"), requestOpts());
    }
    await transport.notify("notifications/initialized", undefined, requestOpts());
    const rawTools: McpRemoteTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; ; page++) {
      if (page >= MAX_TOOLS_PAGES) throw new Error(`MCP server "${server.name}" tools/list exceeded max pages (${MAX_TOOLS_PAGES})`);
      const params = cursor !== undefined ? { cursor } : {};
      const result = await transport.request("tools/list", params, requestOpts());
      const r = isObj(result) ? result : {};
      if (Array.isArray(r.tools)) {
        for (const item of r.tools) {
          if (rawTools.length >= MAX_TOOLS_PER_SERVER) {
            throw new Error(`MCP server "${server.name}" tools/list exceeded max tools (${MAX_TOOLS_PER_SERVER})`);
          }
          if (!isObj(item)) continue;
          if (typeof item.name !== "string" || item.name.trim() === "") continue;
          const tool: McpRemoteTool = { name: item.name };
          if (typeof item.description === "string") tool.description = item.description;
          if (item.inputSchema !== undefined) tool.inputSchema = item.inputSchema;
          rawTools.push(tool);
        }
      }
      const next = typeof r.nextCursor === "string" && r.nextCursor !== "" ? r.nextCursor : undefined;
      if (!next) break;
      if (seenCursors.has(next)) throw new Error(`MCP server "${server.name}" tools/list pagination looped`);
      seenCursors.add(next);
      cursor = next;
    }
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
    const text = maskSecrets(errText(e), server.secrets);
    throw new Error(`MCP server "${server.name}" failed to connect: ${text}`);
  }
}

function buildServerTools(conn: InternalConnection, used: Set<string>): Tool[] {
  const serverName = conn.server.name;
  const severitySecrets = conn.server.secrets;
  const autoApprove = new Set(conn.server.config.autoApprove ?? []);
  const tools: Tool[] = [];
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
    const tool: Tool = {
      name,
      description,
      parameters,
      dangerous: true,
      readOnlyAllowed: false, // autoApprove skips the prompt only; /plan mode still blocks MCP tools
      requiresApproval: !autoApprove.has(remote.name),
      async run(args: any, ctx: ToolCtx): Promise<string> {
        if (ctx?.signal?.aborted) throw new Error(`MCP tool call aborted`);
        const requestArgs = isObj(args) ? args : {};
        const timeoutMs = conn.server.config.timeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
        let result: unknown;
        try {
          result = await conn.request("tools/call", { name: remote.name, arguments: requestArgs }, { timeoutMs, signal: ctx?.signal });
        } catch (e) {
          throw maskError(e, (s) => maskSecrets(s, severitySecrets));
        }
        const rawFlattened = flattenMcpContent(result);
        const isError = isObj(result) && result.isError === true;
        if (isError) {
          const masked = maskSecrets(rawFlattened, severitySecrets);
          const text = masked.trim() !== "" ? masked : `MCP tool "${remote.name}" returned an error`;
          throw new Error(clip(text));
        }
        return clip(maskSecrets(rawFlattened, conn.server.outputSecrets));
      },
    };
    tools.push(tool);
  }
  return tools;
}

// Connect one raw server config directly (useful for tests). Throws a masked error on failure.
export async function connectMcpServer(name: string, config: McpServerConfig, opts: McpConnectOpts = {}): Promise<ConnectedMcpServer> {
  const cwd = opts.cwd ?? process.cwd();
  const resolved = resolveServerConfig(name, config, opts.configEnv ?? {}, cwd);
  for (const w of resolved.warnings) opts.onWarning?.(w);
  if (!resolved.server) {
    throw new Error(resolved.warnings.join("; ") || `MCP server "${name}" is not valid`);
  }
  if (resolved.server.disabled) throw new Error(`MCP server "${name}" is disabled`);
  const conn = await openConnection(resolved.server, { cwd, protectedPaths: opts.protectedPaths, timeoutMs: opts.timeoutMs });
  const used = new Set<string>(BUILTIN_TOOL_NAMES);
  const tools = buildServerTools(conn, used);
  return {
    name,
    transport: resolved.server.transport,
    status: "connected",
    toolCount: tools.length,
    tools,
    rawTools: conn.rawTools,
    close: () => conn.close(),
  };
}

// ---------- manager ----------

type ManagerServerState = {
  name: string;
  loaded: LoadedMcpServer;
  status: "connected" | "error" | "disabled";
  error?: string;
  toolCount: number;
  conn?: InternalConnection;
  generation: number;
};

export async function createMcpManager(opts: McpManagerOpts): Promise<McpManager> {
  const cwd = opts.cwd;
  const warnings: string[] = [];
  const warn = (msg: string) => {
    warnings.push(msg);
    opts.onWarning?.(msg);
  };
  const loaded = await loadMcpConfig({
    cwd,
    home: opts.home,
    configEnv: opts.configEnv,
    allowProject: opts.allowProject,
    onWarning: warn,
  });
  const states: ManagerServerState[] = loaded.servers.map((server) => ({
    name: server.name,
    loaded: server,
    status: server.disabled ? "disabled" : "error",
    toolCount: 0,
    generation: 0,
  }));
  let toolList: Tool[] = [];
  let closed = false;
  let closePromise: Promise<void> | undefined;
  const controller = new AbortController();
  const transports = new Set<InternalTransport>();
  const inflight = new Set<Promise<void>>();

  const connectState = async (state: ManagerServerState): Promise<void> => {
    if (closed) return;
    if (state.loaded.disabled) {
      state.status = "disabled";
      state.error = undefined;
      state.toolCount = 0;
      return;
    }
    const generation = ++state.generation;
    state.error = undefined;
    try {
      const conn = await openConnection(state.loaded, {
        cwd,
        protectedPaths: opts.protectedPaths,
        timeoutMs: opts.timeoutMs,
        signal: controller.signal,
        onTransport: (transport) => {
          transports.add(transport);
        },
        onTransportClosed: (transport) => {
          transports.delete(transport);
        },
      });
      if (closed || state.generation !== generation) {
        await conn.close().catch(() => {});
        transports.delete(conn.transport);
        return;
      }
      const prev = state.conn;
      state.conn = conn;
      state.status = "connected";
      state.error = undefined;
      if (prev) {
        await prev.close().catch(() => {});
        transports.delete(prev.transport);
      }
    } catch (e) {
      if (closed || state.generation !== generation) return;
      const prev = state.conn;
      state.conn = undefined;
      if (prev) {
        await prev.close().catch(() => {});
        transports.delete(prev.transport);
      }
      if (closed || state.generation !== generation) return;
      state.status = "error";
      const text = maskSecrets(errText(e), state.loaded.secrets);
      state.error = text;
      warn(`MCP server "${state.name}": ${text}`);
    }
  };

  const trackedConnect = (state: ManagerServerState): Promise<void> => {
    const promise = connectState(state);
    inflight.add(promise);
    const clear = () => {
      inflight.delete(promise);
    };
    promise.then(clear, clear);
    return promise;
  };

  const closeState = async (state: ManagerServerState): Promise<void> => {
    const conn = state.conn;
    state.conn = undefined;
    state.toolCount = 0;
    if (conn) {
      await conn.close().catch(() => {});
      transports.delete(conn.transport);
    }
  };

  const rebuild = () => {
    const used = new Set<string>(BUILTIN_TOOL_NAMES);
    const out: Tool[] = [];
    for (const state of states) {
      state.toolCount = 0;
      if (state.status !== "connected" || !state.conn) continue;
      const built = buildServerTools(state.conn, used);
      state.toolCount = built.length;
      out.push(...built);
    }
    toolList = out;
  };

  await Promise.all(states.filter((s) => !s.loaded.disabled).map(trackedConnect));
  rebuild();

  const manager: McpManager = {
    tools: () => [...toolList],
    servers: () =>
      states.map((s) => ({
        name: s.name,
        transport: s.loaded.transport,
        status: s.status,
        toolCount: s.toolCount,
        ...(s.error !== undefined && { error: s.error }),
      })),
    reconnect: async (serverName?: string): Promise<void> => {
      if (closed) return;
      const projectAllowed = opts.isProjectAllowed ? await opts.isProjectAllowed().catch(() => false) : true;
      const guardProject = async (s: ManagerServerState): Promise<boolean> => {
        if (s.loaded.scope !== "project" || projectAllowed) return true;
        await closeState(s);
        s.status = "error";
        s.error = "project trust changed or revoked; skipped";
        warn(`MCP server "${s.name}": ${s.error}`);
        return false;
      };
      if (serverName !== undefined) {
        const state = states.find((s) => s.name === serverName);
        if (!state) {
          warn(`unknown MCP server "${serverName}"`);
          return;
        }
        if (state.loaded.disabled) return;
        if (!(await guardProject(state))) {
          rebuild();
          return;
        }
        const generation = ++state.generation;
        await closeState(state);
        if (closed || state.generation !== generation) return;
        state.status = "error";
        state.error = undefined;
        await trackedConnect(state);
      } else {
        const enabled = states.filter((s) => !s.loaded.disabled);
        const allowed: ManagerServerState[] = [];
        for (const s of enabled) {
          if (await guardProject(s)) allowed.push(s);
        }
        const generations = new Map(allowed.map((s) => [s, ++s.generation]));
        await Promise.all(allowed.map((s) => closeState(s)));
        if (closed) return;
        const live = allowed.filter((s) => s.generation === generations.get(s));
        for (const s of live) {
          s.status = "error";
          s.error = undefined;
        }
        await Promise.all(live.map((s) => trackedConnect(s)));
        if (closed) return;
      }
      rebuild();
    },
    close: async (): Promise<void> => {
      if (closePromise) return closePromise;
      closed = true;
      controller.abort();
      closePromise = (async () => {
        const conns = states.map((s) => s.conn).filter((c): c is InternalConnection => c !== undefined);
        for (const state of states) {
          state.generation += 1;
          state.conn = undefined;
          state.toolCount = 0;
        }
        rebuild();
        for (const c of conns) transports.add(c.transport);
        const closing = [...transports];
        transports.clear();
        await Promise.all(closing.map((t) => t.close().catch(() => {})));
        await Promise.allSettled([...inflight]);
      })();
      return closePromise;
    },
    warnings: () => [...warnings],
  };
  return manager;
}

// Connect every configured server in parallel; failed servers record status "error" + warning and never reject startup.
export async function connectMcpServers(opts: McpManagerOpts): Promise<McpManager> {
  return createMcpManager(opts);
}
