// Core local privacy engine: policy loading, destination fingerprints, independent ephemeral grants,
// in-RAM path aliasing, prompt/output sanitization, and safe error codes. Zero non-leaf dependencies.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonicalPath, foldPath, isInside, isProtectedReal } from "./tools/guard.ts";

export type DataClassification = "standard" | "restricted" | "unknown";
export type PrivacyGrantKind = "processing" | "persistence" | "disclosure";

export type DestinationIdentity = {
  profileId: string; // profile name, or "env"
  protocol: string;
  endpoint: string; // normalized origin + basePath (no userinfo/query/hash/trailing slash)
  model: string;
};

export type DestinationFingerprint = {
  id: string; // `${profileId}|${protocol}|${endpoint}|${model}`
  hash: string; // first 16 hex chars of sha256(id)
  identity: DestinationIdentity;
  isLoopback: boolean; // informational only; NEVER proves isolation
};

export type StructuredSummaryPolicy = {
  allowedFields?: string[];
  deniedFields: string[];
  maxRows: number;
  maxBytes: number;
  maxFieldLength: number;
};

export type PrivacyPolicy = {
  version: 1;
  privacyMode: boolean;
  restrictedPaths: string[];
  restrictedMcpServers: string[];
  standardMcpServers: string[];
  requireMcpClassification: boolean;
  summary: StructuredSummaryPolicy;
};

export type SessionPrivacyMetadata = {
  restricted: boolean;
  destinationId?: string;
  destinationHash?: string;
};

export type PrivacySafeErrorCode =
  | "PRIVACY_PROCESSING_DENIED"
  | "PRIVACY_PERSISTENCE_DENIED"
  | "PRIVACY_DISCLOSURE_DENIED"
  | "PRIVACY_DESTINATION_UNKNOWN"
  | "PRIVACY_DESTINATION_MISMATCH"
  | "PRIVACY_CLASSIFICATION_UNKNOWN"
  | "PRIVACY_PROMPT_BLOCKED"
  | "PRIVACY_TOOL_BLOCKED"
  | "PRIVACY_BASH_BLOCKED"
  | "PRIVACY_WEB_BLOCKED"
  | "PRIVACY_PLUGIN_BLOCKED"
  | "PRIVACY_SUBAGENT_MISMATCH"
  | "PRIVACY_REPLAY_BLOCKED"
  | "PRIVACY_SNAPSHOT_SKIPPED"
  | "MCP_PROCESS_EXITED"
  | "MCP_HTTP_ERROR"
  | "MCP_INVALID_JSON"
  | "MCP_RPC_ERROR"
  | "MCP_TOOL_ERROR"
  | "MCP_TIMEOUT"
  | "MCP_ABORTED"
  | "MCP_TRANSPORT_ERROR"
  | "TOOL_EXEC_ERROR";

export type SafeErrorDetails = Record<string, string | number | boolean>;

export class PrivacySafeError extends Error {
  readonly code: PrivacySafeErrorCode;
  readonly details: SafeErrorDetails;
  constructor(code: PrivacySafeErrorCode, message: string, details?: SafeErrorDetails) {
    super(message);
    this.name = "PrivacySafeError";
    this.code = code;
    this.details = { ...(details ?? {}) };
  }
}

export const DEFAULT_DENIED_FIELDS: readonly string[] = [
  "operator",
  "operator_name",
  "operator_id",
  "email",
  "phone",
  "ssn",
  "patient",
  "employee",
  "user_name",
  "full_name",
];

export const privacyPolicyPath = (home?: string): string => join(home ?? homedir(), ".xlr", "privacy.json");
export const projectPrivacyPolicyPath = (cwd: string): string => join(cwd, ".xlr", "privacy.json");

const DEFAULT_SUMMARY: StructuredSummaryPolicy = {
  deniedFields: [...DEFAULT_DENIED_FIELDS],
  maxRows: 100,
  maxBytes: 32_768,
  maxFieldLength: 512,
};

const defaultPolicy = (): PrivacyPolicy => ({
  version: 1,
  privacyMode: false,
  restrictedPaths: [],
  restrictedMcpServers: [],
  standardMcpServers: [],
  requireMcpClassification: false,
  summary: { ...DEFAULT_SUMMARY, deniedFields: [...DEFAULT_DENIED_FIELDS] },
});

const cleanStringArray = (v: unknown): string[] => {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
};

const positiveInt = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : fallback;

const nonNegativeInt = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;

const parseSummaryPolicy = (raw: unknown): StructuredSummaryPolicy => {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const allowed = Array.isArray(r.allowedFields)
    ? cleanStringArray(r.allowedFields).map((f) => f.toLowerCase())
    : undefined;
  const denied = new Set<string>(DEFAULT_DENIED_FIELDS.map((f) => f.toLowerCase()));
  for (const f of cleanStringArray(r.deniedFields)) denied.add(f.toLowerCase());
  return {
    ...(allowed ? { allowedFields: allowed } : {}),
    deniedFields: [...denied],
    maxRows: nonNegativeInt(r.maxRows, DEFAULT_SUMMARY.maxRows),
    maxBytes: positiveInt(r.maxBytes, DEFAULT_SUMMARY.maxBytes),
    maxFieldLength: positiveInt(r.maxFieldLength, DEFAULT_SUMMARY.maxFieldLength),
  };
};

// Reject symlinked `.xlr` directory or symlinked policy file. Returns undefined when absent.
const readPolicyFileSafely = (filePath: string): { raw?: unknown; error?: string } | undefined => {
  const dir = dirname(filePath);
  try {
    const dirSt = lstatSync(dir);
    if (dirSt.isSymbolicLink())
      return { error: `${basename(filePath)} ignored: policy directory must not be a symlink` };
  } catch (e: any) {
    if (e?.code === "ENOENT") {
      return undefined;
    }
    return { error: `policy directory unreadable` };
  }
  const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
  let fd: number;
  try {
    fd = openSync(filePath, constants.O_RDONLY | noFollow);
  } catch (e: any) {
    if (e?.code === "ENOENT") return undefined;
    if (e?.code === "ELOOP") return { error: `policy file must not be a symlink` };
    return { error: `policy file unreadable` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { error: `policy path is not a regular file` };
    if (noFollow === 0 && lstatSync(filePath).isSymbolicLink()) {
      return { error: `policy file must not be a symlink` };
    }
    const text = readFileSync(fd, "utf8");
    return { raw: JSON.parse(text) };
  } catch {
    return { error: `corrupt policy JSON; fails closed` };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
};

const parsePolicyObject = (raw: unknown, _failClosedLabel: string): PrivacyPolicy => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...defaultPolicy(), privacyMode: true };
  }
  const r = raw as Record<string, unknown>;
  if (r.version !== undefined && r.version !== 1) {
    return { ...defaultPolicy(), privacyMode: true };
  }
  return {
    version: 1,
    privacyMode: r.privacyMode === true,
    restrictedPaths: cleanStringArray(r.restrictedPaths),
    restrictedMcpServers: cleanStringArray(r.restrictedMcpServers),
    standardMcpServers: cleanStringArray(r.standardMcpServers),
    requireMcpClassification: r.requireMcpClassification === true,
    summary: parseSummaryPolicy(r.summary),
  };
};

const mergeTighten = (global: PrivacyPolicy, project: PrivacyPolicy): PrivacyPolicy => {
  const g = new Set(global.restrictedPaths);
  for (const p of project.restrictedPaths) g.add(p);
  const gm = new Set(global.restrictedMcpServers);
  for (const m of project.restrictedMcpServers) gm.add(m);
  // Project can NEVER add to standardMcpServers; it only removes entries it marks as restricted.
  const standard = global.standardMcpServers.filter((m) => !gm.has(m));
  const allowedFields =
    global.summary.allowedFields !== undefined
      ? project.summary.allowedFields !== undefined
        ? global.summary.allowedFields.filter((f) => project.summary.allowedFields!.includes(f))
        : global.summary.allowedFields
      : project.summary.allowedFields;
  const denied = new Set([...global.summary.deniedFields, ...project.summary.deniedFields].map((f) => f.toLowerCase()));
  return {
    version: 1,
    privacyMode: global.privacyMode || project.privacyMode,
    restrictedPaths: [...g],
    restrictedMcpServers: [...gm],
    standardMcpServers: standard,
    requireMcpClassification: global.requireMcpClassification || project.requireMcpClassification,
    summary: {
      ...(allowedFields ? { allowedFields } : {}),
      deniedFields: [...denied],
      maxRows: Math.min(global.summary.maxRows, project.summary.maxRows),
      maxBytes: Math.min(global.summary.maxBytes, project.summary.maxBytes),
      maxFieldLength: Math.min(global.summary.maxFieldLength, project.summary.maxFieldLength),
    },
  };
};

export async function loadPrivacyPolicy(
  cwd: string,
  opts?: { home?: string; forcePrivacyMode?: boolean },
): Promise<{ policy: PrivacyPolicy; warnings: string[] }> {
  const warnings: string[] = [];
  let policy: PrivacyPolicy | undefined;
  const globalPath = privacyPolicyPath(opts?.home);
  const globalRead = readPolicyFileSafely(globalPath);
  if (globalRead) {
    if (globalRead.error) {
      warnings.push(`global privacy policy: ${globalRead.error}`);
      policy = { ...defaultPolicy(), privacyMode: true };
    } else if (globalRead.raw !== undefined) {
      const parsed = parsePolicyObject(globalRead.raw, "global");
      if (
        !globalRead.raw ||
        typeof globalRead.raw !== "object" ||
        Array.isArray(globalRead.raw) ||
        ((globalRead.raw as Record<string, unknown>).version !== undefined &&
          (globalRead.raw as Record<string, unknown>).version !== 1)
      ) {
        warnings.push("global privacy policy: invalid structure; privacyMode forced on");
      }
      policy = parsed;
    }
  }

  const projectPath = projectPrivacyPolicyPath(cwd);
  const projectRead = readPolicyFileSafely(projectPath);
  if (projectRead) {
    if (projectRead.error) {
      warnings.push(`project privacy policy: ${projectRead.error}`);
      const fail = { ...defaultPolicy(), privacyMode: true };
      policy = policy ? mergeTighten(policy, fail) : fail;
    } else if (projectRead.raw !== undefined) {
      const raw = projectRead.raw;
      const invalid =
        !raw ||
        typeof raw !== "object" ||
        Array.isArray(raw) ||
        ((raw as Record<string, unknown>).version !== undefined && (raw as Record<string, unknown>).version !== 1);
      if (invalid) {
        warnings.push("project privacy policy: invalid structure; privacyMode forced on");
      }
      const parsed = parsePolicyObject(raw, "project");
      // Project policy can NEVER populate standardMcpServers even when no global policy exists.
      parsed.standardMcpServers = [];
      policy = policy ? mergeTighten(policy, parsed) : parsed;
    }
  }

  let final = policy ?? defaultPolicy();
  if (opts?.forcePrivacyMode) {
    final = { ...final, privacyMode: true };
  }
  return { policy: final, warnings };
}

export function normalizeEndpoint(rawUrl: string): { endpoint: string; isLoopback: boolean } | undefined {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return undefined;
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  if (!u.hostname) return undefined;
  // Origin strips userinfo/query/hash; URL.origin has no trailing slash; base path gets trailing slashes removed.
  const origin = u.origin;
  let basePath = u.pathname || "";
  basePath = basePath.replace(/\/+$/, "");
  const endpoint = `${origin}${basePath}`;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLoopback =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host.endsWith(".localhost");
  return { endpoint, isLoopback };
}

export function computeDestinationFingerprint(
  cfg: { baseUrl?: string; protocol?: string; model?: string },
  opts?: { mode?: "profile" | "env"; profileName?: string },
): DestinationFingerprint | undefined {
  const norm = normalizeEndpoint(cfg?.baseUrl ?? "");
  const protocol = cfg?.protocol?.trim().toLowerCase();
  const model = cfg?.model?.trim();
  if (!norm || !protocol || !model) return undefined;
  const profileId = opts?.mode === "profile" && opts.profileName?.trim() ? opts.profileName.trim() : "env";
  const identity: DestinationIdentity = { profileId, protocol, endpoint: norm.endpoint, model };
  const id = `${profileId}|${protocol}|${norm.endpoint}|${model}`;
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 16);
  return { id, hash, identity, isLoopback: norm.isLoopback };
}

export function isPrivacySafeError(err: unknown): err is PrivacySafeError {
  return err instanceof PrivacySafeError;
}

export function formatSafeErrorForModel(err: unknown, fallbackCode: PrivacySafeErrorCode = "TOOL_EXEC_ERROR"): string {
  const payload = toSafeErrorPayload(err, fallbackCode);
  const detailKeys = payload.details ? Object.keys(payload.details).sort() : [];
  const details = detailKeys.length
    ? ` (${detailKeys.map((k) => `${k}=${String(payload.details![k])}`).join(", ")})`
    : "";
  return `${payload.code}: ${payload.message}${details}`;
}

export function toSafeErrorPayload(
  err: unknown,
  fallbackCode: PrivacySafeErrorCode = "TOOL_EXEC_ERROR",
): { code: PrivacySafeErrorCode; message: string; details?: SafeErrorDetails } {
  if (isPrivacySafeError(err)) {
    const details = Object.keys(err.details).length ? { ...err.details } : undefined;
    return { code: err.code, message: err.message, ...(details ? { details } : {}) };
  }
  const message = err instanceof Error ? err.message : typeof err === "string" ? err : "operation failed";
  return { code: fallbackCode, message: message || "operation failed" };
}

const fieldLower = (k: string) => k.trim().toLowerCase();

const truncateBytes = (s: string, maxBytes: number): string => {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(s.slice(0, mid), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  // avoid splitting surrogate pair
  let end = lo;
  if (end > 0) {
    const c = s.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
  }
  return s.slice(0, end);
};

const isDeniedKey = (key: string, denied: Set<string>): boolean => {
  const lk = fieldLower(key);
  if (denied.has(lk)) return true;
  // also reject normalized underscore/space variants
  const norm = lk.replace(/[\s-]+/g, "_");
  return norm !== lk && denied.has(norm);
};

const sanitizeValue = (
  value: unknown,
  policy: StructuredSummaryPolicy,
  opts: { scrubText?: (s: string) => string } | undefined,
  denied: Set<string>,
  depth = 0,
): unknown => {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    let s = value.length > policy.maxFieldLength ? value.slice(0, policy.maxFieldLength) : value;
    if (opts?.scrubText) s = opts.scrubText(s);
    return s.length > policy.maxFieldLength ? s.slice(0, policy.maxFieldLength) : s;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (depth > 6) return "[truncated]";
  if (Array.isArray(value)) {
    const rows = value.slice(0, policy.maxRows).map((v) => sanitizeValue(v, policy, opts, denied, depth + 1));
    return rows;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isDeniedKey(k, denied)) continue;
      if (policy.allowedFields && !policy.allowedFields.includes(fieldLower(k))) continue;
      out[k] = sanitizeValue(v, policy, opts, denied, depth + 1);
    }
    return out;
  }
  return opts?.scrubText ? opts.scrubText(String(value)) : String(value);
};

const parseDelimited = (text: string): { fields: string[]; rows: Record<string, string>[] } | undefined => {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const lines = trimmed.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length < 2) return undefined;
  const delimiter = lines[0]!.includes("\t") ? "\t" : lines[0]!.includes(",") ? "," : undefined;
  if (!delimiter) return undefined;
  const splitLine = (line: string): string[] => {
    if (delimiter === "\t") return line.split("\t");
    const cells: string[] = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quoted) {
        if (ch === '"') {
          if (line[i + 1] === '"') {
            cur += '"';
            i++;
          } else quoted = false;
        } else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === delimiter) {
        cells.push(cur);
        cur = "";
      } else cur += ch;
    }
    cells.push(cur);
    return cells;
  };
  const fields = splitLine(lines[0]!).map((f) => f.trim());
  if (fields.length < 2 || fields.some((f) => !f)) return undefined;
  const rows: Record<string, string>[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = splitLine(lines[i]!);
    const row: Record<string, string> = {};
    for (let j = 0; j < fields.length; j++) row[fields[j]!] = cells[j] ?? "";
    rows.push(row);
  }
  return { fields, rows };
};

export function sanitizeStructuredData(
  input: unknown,
  policy: StructuredSummaryPolicy,
  opts?: { scrubText?: (s: string) => string },
): { text: string; structured: Record<string, unknown> } {
  const denied = new Set(policy.deniedFields.map((f) => fieldLower(f)));
  const maxRows = Number.isFinite(policy.maxRows) && policy.maxRows >= 0 ? policy.maxRows : DEFAULT_SUMMARY.maxRows;
  const maxBytes = Number.isFinite(policy.maxBytes) && policy.maxBytes > 0 ? policy.maxBytes : DEFAULT_SUMMARY.maxBytes;
  const maxFieldLength =
    Number.isFinite(policy.maxFieldLength) && policy.maxFieldLength > 0
      ? policy.maxFieldLength
      : DEFAULT_SUMMARY.maxFieldLength;
  const effective: StructuredSummaryPolicy = {
    ...(policy.allowedFields ? { allowedFields: policy.allowedFields.map((f) => fieldLower(f)) } : {}),
    deniedFields: [...denied],
    maxRows,
    maxBytes,
    maxFieldLength,
  };

  // JSON string or structured object/array
  let value: unknown = input;
  if (typeof input === "string") {
    const trimmed = input.trim();
    let parsed: unknown;
    let isJson = false;
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        parsed = JSON.parse(trimmed);
        isJson = true;
      } catch {
        isJson = false;
      }
    }
    if (isJson) value = parsed;
    else {
      const table = parseDelimited(input);
      if (table) {
        const keptFields = table.fields.filter((f) => {
          if (isDeniedKey(f, denied)) return false;
          if (effective.allowedFields && !effective.allowedFields.includes(fieldLower(f))) return false;
          return true;
        });
        const keptRows = table.rows.slice(0, maxRows).map((row) => {
          const out: Record<string, string> = {};
          for (const f of keptFields) {
            let cell = row[f] ?? "";
            if (cell.length > maxFieldLength) cell = cell.slice(0, maxFieldLength);
            if (opts?.scrubText) cell = opts.scrubText(cell);
            out[f] = cell.length > maxFieldLength ? cell.slice(0, maxFieldLength) : cell;
          }
          return out;
        });
        const structured: Record<string, unknown> = {
          rows: keptRows,
          totalRows: table.rows.length,
          truncated: table.rows.length > keptRows.length,
        };
        const header = keptFields.join("\t");
        const body = keptRows.map((r) => keptFields.map((f) => r[f] ?? "").join("\t")).join("\n");
        const text = truncateBytes(header ? `${header}\n${body}` : body, maxBytes);
        return { text, structured };
      }
      // plain text: scrub & bound
      let text = opts?.scrubText ? opts.scrubText(input) : input;
      text = truncateBytes(text, maxBytes);
      return { text, structured: { summary: text } };
    }
  }

  if (Array.isArray(value)) {
    const rows = value.slice(0, maxRows).map((v) => sanitizeValue(v, effective, opts, denied));
    const structured: Record<string, unknown> = {
      rows,
      totalRows: value.length,
      truncated: value.length > rows.length,
    };
    const text = truncateBytes(JSON.stringify(structured), maxBytes);
    return { text, structured: structuredFromTruncatedText(structured, text, maxBytes) };
  }

  if (value && typeof value === "object") {
    const filtered = sanitizeValue(value, effective, opts, denied) as Record<string, unknown>;
    // If a top-level container has a rows/data field, keep it under that key; else return fields directly.
    const structured: Record<string, unknown> = { ...filtered };
    const text = truncateBytes(JSON.stringify(structured), maxBytes);
    if (Buffer.byteLength(text, "utf8") < Buffer.byteLength(JSON.stringify(structured), "utf8")) {
      const truncated: Record<string, unknown> = { truncated: true, preview: text };
      return { text: truncateBytes(JSON.stringify(truncated), maxBytes), structured: truncated };
    }
    return { text, structured };
  }

  let text = value === undefined || value === null ? "" : String(value);
  if (opts?.scrubText) text = opts.scrubText(text);
  text = truncateBytes(text, maxBytes);
  return { text, structured: { summary: text } };
}

const structuredFromTruncatedText = (
  structured: Record<string, unknown>,
  text: string,
  maxBytes: number,
): Record<string, unknown> => {
  if (Buffer.byteLength(JSON.stringify(structured), "utf8") <= maxBytes) return structured;
  return { truncated: true, preview: text };
};

type GateDenial = { allowed: false; code: PrivacySafeErrorCode; message: string };
type GateResult = { allowed: true } | GateDenial;

const denial = (code: PrivacySafeErrorCode, message: string): GateDenial => ({ allowed: false, code, message });

const collectFiles = (dir: string, out: string[], depth = 0): void => {
  if (depth > 12) return;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === ".git" || name === "node_modules") continue;
    const p = join(dir, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) collectFiles(p, out, depth + 1);
    else if (st.isFile()) out.push(p);
  }
};

export function createPrivacyController(opts: {
  cwd: string;
  policy: PrivacyPolicy;
  protectedPaths?: readonly string[];
}): PrivacyController {
  return new PrivacyController(opts);
}

export class PrivacyController {
  readonly #cwd: string;
  readonly #rootCwd: string;
  readonly #policy: PrivacyPolicy;
  readonly #protectedPaths: string[];
  #privacyMode: boolean;
  #tainted = false;
  #persistenceFrozen = false;
  #processingGrant = false;
  #persistenceGrant = false;
  #disclosureDestId: string | undefined;
  #disclosureDestHash: string | undefined;
  #boundDestId: string | undefined;
  #boundDestHash: string | undefined;
  #httpMcpDestinations = new Set<string>();
  readonly #pathToAlias = new Map<string, string>();
  readonly #aliasToPath = new Map<string, string>();
  #nextAlias = 1;
  #strictPathMode = false;

  constructor(opts: { cwd: string; policy: PrivacyPolicy; protectedPaths?: readonly string[] }) {
    this.#rootCwd = resolve(opts.cwd);
    this.#cwd = canonicalPath(opts.cwd);
    this.#policy = {
      ...opts.policy,
      restrictedPaths: [...opts.policy.restrictedPaths],
      restrictedMcpServers: [...opts.policy.restrictedMcpServers],
      standardMcpServers: [...opts.policy.standardMcpServers],
      summary: {
        ...opts.policy.summary,
        ...(opts.policy.summary.allowedFields ? { allowedFields: [...opts.policy.summary.allowedFields] } : {}),
        deniedFields: [...opts.policy.summary.deniedFields],
      },
    };
    this.#privacyMode = opts.policy.privacyMode;
    this.#protectedPaths = (opts.protectedPaths ?? []).map((p) => resolve(p));
  }

  policy(): PrivacyPolicy {
    return this.#policy;
  }

  isPrivacyMode(): boolean {
    return this.#privacyMode;
  }

  setPrivacyMode(enabled: boolean): { ok: boolean; message: string } {
    if (!enabled) {
      if (this.#policy.privacyMode) {
        return { ok: false, message: "privacy mode is enabled by policy and cannot be disabled" };
      }
      if (this.#tainted) {
        return {
          ok: false,
          message: "privacy mode cannot be disabled while the session is tainted with restricted data",
        };
      }
      this.#privacyMode = false;
      return { ok: true, message: "privacy mode off" };
    }
    this.#privacyMode = true;
    return { ok: true, message: "privacy mode on" };
  }

  isTainted(): boolean {
    return this.#tainted;
  }

  isPersistenceFrozen(): boolean {
    return this.#persistenceFrozen;
  }

  hasRestrictedRules(): boolean {
    return this.#policy.restrictedPaths.length > 0 || this.#policy.restrictedMcpServers.length > 0;
  }

  hasRestrictedPathRules(): boolean {
    return this.#policy.restrictedPaths.length > 0;
  }

  isGuarded(): boolean {
    return this.isPrivacyMode() || this.isTainted() || this.hasRestrictedPathRules();
  }

  grants(): {
    processing: boolean;
    persistence: boolean;
    disclosureDestinationId?: string;
    disclosureDestinationHash?: string;
    httpMcpDestinations: string[];
  } {
    return {
      processing: this.#processingGrant,
      persistence: this.#persistenceGrant,
      ...(this.#disclosureDestId ? { disclosureDestinationId: this.#disclosureDestId } : {}),
      ...(this.#disclosureDestHash ? { disclosureDestinationHash: this.#disclosureDestHash } : {}),
      httpMcpDestinations: [...this.#httpMcpDestinations],
    };
  }

  boundDestinationId(): string | undefined {
    return this.#boundDestId ?? this.#disclosureDestId;
  }

  grantProcessing(): void {
    this.#processingGrant = true;
  }

  grantPersistence(): void {
    this.#persistenceGrant = true;
  }

  grantDisclosure(dest: DestinationFingerprint): void {
    this.#disclosureDestId = dest.id;
    this.#disclosureDestHash = dest.hash;
    if (!this.#boundDestId) {
      this.#boundDestId = dest.id;
      this.#boundDestHash = dest.hash;
    }
  }

  grantHttpMcpDestination(rawEndpoint: string): boolean {
    const norm = normalizeEndpoint(rawEndpoint);
    if (!norm) return false;
    this.#httpMcpDestinations.add(norm.endpoint);
    return true;
  }

  revoke(kind?: PrivacyGrantKind | "all"): void {
    if (!kind || kind === "all") {
      this.#processingGrant = false;
      this.#persistenceGrant = false;
      this.#disclosureDestId = undefined;
      this.#disclosureDestHash = undefined;
      this.#httpMcpDestinations.clear();
      return;
    }
    if (kind === "processing") this.#processingGrant = false;
    if (kind === "persistence") this.#persistenceGrant = false;
    if (kind === "disclosure") {
      this.#disclosureDestId = undefined;
      this.#disclosureDestHash = undefined;
      this.#httpMcpDestinations.clear();
    }
  }

  freezePersistenceBeforeRestricted(): void {
    this.#tainted = true;
    if (!this.#persistenceGrant) this.#persistenceFrozen = true;
  }

  #canonicalTarget(targetPath: string, cwd: string): { ok: true; real: string } | { ok: false; message: string } {
    const baseRaw = resolve(cwd);
    let baseReal: string;
    try {
      baseReal = canonicalPath(baseRaw);
    } catch {
      baseReal = baseRaw;
    }
    const abs = resolve(baseRaw, targetPath);
    let real: string;
    try {
      real = canonicalPath(abs);
    } catch {
      return { ok: false, message: "path cannot be resolved" };
    }
    try {
      lstatSync(abs);
      // existing path: require realpath to exist as well (canonicalPath may return lexical for dangling symlinks)
    } catch {
      // non-existent path is allowed if lexically inside cwd
    }
    if (!isInside(baseReal, real)) return { ok: false, message: "path is outside the working directory" };
    if (isProtectedReal(real, this.#protectedPaths)) {
      return { ok: false, message: "path is protected" };
    }
    return { ok: true, real };
  }

  #matchesRule(realPath: string, rule: string): DataClassification | undefined {
    const cwd = this.#cwd;
    const root = this.#rootCwd;
    const rawRule = rule.trim();
    if (!rawRule) return undefined;
    const normRule = rawRule.replaceAll("\\", "/");
    // Support glob patterns (e.g., restricted/**, *.csv, **/secret_*.csv) via Bun.Glob
    if (/[*?[\]{}]/.test(normRule)) {
      const relCwd = relative(cwd, realPath).replaceAll(sep, "/");
      const relRoot = relative(root, realPath).replaceAll(sep, "/");
      const bn = basename(realPath);
      const patterns = normRule.includes("/") ? [normRule] : [normRule, `**/${normRule}`];
      for (const pat of patterns) {
        try {
          const g = new Bun.Glob(pat);
          if (relCwd && !relCwd.startsWith("..") && g.match(relCwd)) return "restricted";
          if (relRoot && !relRoot.startsWith("..") && g.match(relRoot)) return "restricted";
          if (!pat.includes("/") && g.match(bn)) return "restricted";
        } catch {
          // ignore malformed glob; fall through to prefix check
        }
      }
      return undefined;
    }
    const expanded = rawRule.startsWith("~/") ? join(homedir(), rawRule.slice(2)) : rawRule;
    const candidates: string[] = isAbsolute(expanded) ? [expanded] : [resolve(cwd, expanded), resolve(root, expanded)];
    for (const c of candidates) {
      const rc = canonicalPath(c);
      const foldReal = foldPath(realPath);
      const foldRule = foldPath(rc);
      if (foldReal === foldRule || isInside(rc, realPath) || isInside(foldRule, foldReal)) {
        // rule must not match cwd root itself as "everything"
        if (foldPath(realPath) === foldPath(cwd) || foldPath(realPath) === foldPath(root)) return undefined;
        return "restricted";
      }
    }
    return undefined;
  }

  classifyPath(targetPath: string, cwd?: string): DataClassification {
    const base = cwd ?? this.#rootCwd;
    const abs = resolve(base, targetPath);
    let real: string;
    try {
      real = canonicalPath(abs);
    } catch {
      real = abs;
    }
    // Check restricted rules first (even outside cwd)
    for (const rule of this.#policy.restrictedPaths) {
      if (this.#matchesRule(real, rule)) return "restricted";
    }
    if (this.#strictPathMode) return "unknown";
    return "standard";
  }

  classifyMcpServer(serverName: string): DataClassification {
    const name = serverName.trim();
    if (this.#policy.restrictedMcpServers.includes(name)) return "restricted";
    if (this.#policy.standardMcpServers.includes(name)) return "standard";
    if (this.#privacyMode || this.#tainted || this.hasRestrictedRules() || this.#policy.requireMcpClassification) {
      return "unknown";
    }
    return "standard";
  }

  canUseShell(): GateResult {
    if (this.isGuarded()) {
      return denial(
        "PRIVACY_BASH_BLOCKED",
        "shell execution is blocked while privacy mode, restricted rules, or tainted restricted data are active",
      );
    }
    return { allowed: true };
  }

  canUseWeb(): GateResult {
    if (this.isGuarded()) {
      return denial(
        "PRIVACY_WEB_BLOCKED",
        "web access is blocked while privacy mode, restricted rules, or tainted restricted data are active",
      );
    }
    return { allowed: true };
  }

  canUsePlugin(toolName: string): GateResult {
    if (this.isGuarded()) {
      return denial(
        "PRIVACY_PLUGIN_BLOCKED",
        `plugin tool "${toolName}" is blocked while privacy mode, restricted rules, or tainted restricted data are active`,
      );
    }
    return { allowed: true };
  }

  canPersist(
    kind:
      | "session"
      | "transcript"
      | "spill"
      | "archive"
      | "summary"
      | "memory"
      | "subagent"
      | "tasks"
      | "export"
      | "skill"
      | "workspace_write",
  ): boolean {
    if (!this.#tainted && !this.#persistenceFrozen) return true;
    if (!this.#persistenceGrant || this.#persistenceFrozen) return false;
    // Even with persistence granted, raw/derivative content artifacts stay disabled for tainted sessions;
    // only safe session metadata & sanitized session/task entries may be persisted.
    if (kind === "spill" || kind === "archive" || kind === "memory" || kind === "export" || kind === "subagent") {
      return false;
    }
    return true;
  }

  async canCaptureGitSnapshot(cwd?: string): Promise<GateResult> {
    if (!this.isGuarded()) return { allowed: true };
    const base = cwd ?? this.#rootCwd;
    const files: string[] = [];
    collectFiles(resolve(base), files);
    let restrictedExists = false;
    for (const f of files) {
      let real: string;
      try {
        real = canonicalPath(f);
      } catch {
        continue;
      }
      if (this.classifyPath(real, base) === "restricted") {
        restrictedExists = true;
        break;
      }
    }
    if (!restrictedExists) {
      // Also inspect policy rules: a rule pointing inside cwd that isn't excluded may appear later or track ignored files
      for (const rule of this.#policy.restrictedPaths) {
        if (/[*?[\]{}]/.test(rule)) {
          restrictedExists = true;
          break;
        }
        const expanded = rule.startsWith("~/") ? join(homedir(), rule.slice(2)) : rule;
        const rc = canonicalPath(resolve(this.#rootCwd, expanded));
        if (isInside(this.#cwd, rc) || isInside(this.#rootCwd, rc)) {
          restrictedExists = true;
          break;
        }
        // rule covering an ancestor of cwd means everything is restricted
        if (isInside(rc, this.#cwd)) {
          restrictedExists = true;
          break;
        }
      }
    }
    if (restrictedExists) {
      return denial(
        "PRIVACY_SNAPSHOT_SKIPPED",
        "git snapshot skipped because restricted files exist or cannot be safely excluded; /undo restore may be limited",
      );
    }
    return { allowed: true };
  }

  attachLocalPath(
    rawPath: string,
    cwd?: string,
  ): { ok: true; alias: string } | { ok: false; code: PrivacySafeErrorCode; message: string } {
    // Creating an in-RAM alias never grants processing/persistence/disclosure permissions.
    const judged = this.#canonicalTarget(rawPath, cwd ?? this.#rootCwd);
    if (!judged.ok) {
      return { ok: false, code: "PRIVACY_PROMPT_BLOCKED", message: judged.message };
    }
    const alias = this.aliasForPath(judged.real);
    return { ok: true, alias };
  }

  aliasForPath(realPath: string): string {
    let real: string;
    try {
      real = canonicalPath(realPath);
    } catch {
      real = resolve(realPath);
    }
    const key = foldPath(real);
    const existing = this.#pathToAlias.get(key);
    if (existing) return existing;
    const alias = `restricted://doc-${this.#nextAlias++}`;
    this.#pathToAlias.set(key, alias);
    this.#aliasToPath.set(alias, real);
    return alias;
  }

  isAlias(value: string): boolean {
    return /^restricted:\/\/doc-\d+$/.test(value.trim());
  }

  #resolveAliasPath(alias: string): string | undefined {
    return this.#aliasToPath.get(alias.trim());
  }

  resolveLocalAlias(
    aliasOrPath: string,
    opts?: { cwd?: string; requireProcessingGrant?: boolean },
  ):
    | { ok: true; realPath: string; alias?: string; restricted: boolean }
    | { ok: false; code: PrivacySafeErrorCode; message: string } {
    const base = opts?.cwd ?? this.#rootCwd;
    const trimmed = aliasOrPath.trim();
    if (this.isAlias(trimmed)) {
      const real = this.#resolveAliasPath(trimmed);
      if (!real) {
        return { ok: false, code: "PRIVACY_PROMPT_BLOCKED", message: "unknown restricted alias" };
      }
      if (opts?.requireProcessingGrant !== false && !this.#processingGrant) {
        return { ok: false, code: "PRIVACY_PROCESSING_DENIED", message: "local processing grant is required" };
      }
      const judged = this.#canonicalTarget(real, base);
      if (!judged.ok || foldPath(judged.real) !== foldPath(real)) {
        return {
          ok: false,
          code: "PRIVACY_PROCESSING_DENIED",
          message: "restricted path is no longer valid inside the workspace",
        };
      }
      return { ok: true, realPath: real, alias: trimmed, restricted: true };
    }

    // Check whether the literal path matches or reveals a restricted file. Find all restricted files referenced.
    const classification = this.classifyPath(trimmed, base);
    if (classification === "restricted") {
      if (opts?.requireProcessingGrant !== false && !this.#processingGrant) {
        return { ok: false, code: "PRIVACY_PROCESSING_DENIED", message: "local processing grant is required" };
      }
      this.freezePersistenceBeforeRestricted();
      const judged = this.#canonicalTarget(trimmed, base);
      if (!judged.ok) return { ok: false, code: "PRIVACY_PROCESSING_DENIED", message: judged.message };
      const alias = this.aliasForPath(judged.real);
      return { ok: true, realPath: judged.real, alias, restricted: true };
    }
    const judged = this.#canonicalTarget(trimmed, base);
    if (!judged.ok) {
      return { ok: false, code: "PRIVACY_PROCESSING_DENIED", message: judged.message };
    }
    return { ok: true, realPath: judged.real, restricted: false };
  }

  #isFileRule(rc: string): boolean {
    try {
      const st = lstatSync(rc);
      return st.isFile();
    } catch {
      // rule that doesn't exist yet: treat trailing extension/name as file-like only if it names a file
      return false;
    }
  }

  sanitizeUserPrompt(
    text: string,
    cwd?: string,
  ):
    | { ok: true; text: string; touchedRestricted: boolean; aliases: string[] }
    | { ok: false; code: PrivacySafeErrorCode; message: string } {
    if (typeof text !== "string") return { ok: false, code: "PRIVACY_PROMPT_BLOCKED", message: "invalid prompt" };
    if (!this.#policy.restrictedPaths.length && !this.#tainted) {
      return { ok: true, text, touchedRestricted: false, aliases: [] };
    }
    const base = cwd ?? this.#rootCwd;

    // Detect new restricted references in the prompt
    const mentionedRules = new Set<string>();
    for (const rule of this.#policy.restrictedPaths) {
      if (/[*?[\]{}]/.test(rule)) continue;
      const expanded = rule.startsWith("~/") ? join(homedir(), rule.slice(2)) : rule;
      const rc = canonicalPath(resolve(this.#rootCwd, expanded));
      const bn = basename(rc);
      const fileLike = this.#isFileRule(rc) || bn.length >= 3;
      const regex = fileLike ? new RegExp(escapeRegExp(bn)) : undefined;
      if (text.includes(rule) || text.includes(rc) || text.includes(expanded) || (regex && regex.test(text))) {
        mentionedRules.add(rc);
      }
    }
    // Also detect path-like tokens matching glob/path rules (catches nonexistent/unscanned filenames too)
    for (const m of text.matchAll(/(?:^|[\s"'`([<{])([^\s"'`()[\]{}<>,;]+)(?=$|[\s"'`)\]>},;])/g)) {
      const tok = m[1];
      if (!tok || this.isAlias(tok)) continue;
      if (tok.includes("/") || tok.includes("\\") || /\.[a-z0-9]{1,8}$/i.test(tok)) {
        if (this.classifyPath(tok, base) === "restricted") {
          mentionedRules.add(canonicalPath(resolve(base, tok)));
        }
      }
    }
    // Scan existing restricted files under cwd mentioned in prompt
    const files: string[] = [];
    collectFiles(this.#rootCwd, files);
    for (const f of files) {
      let real: string;
      try {
        real = canonicalPath(f);
      } catch {
        continue;
      }
      if (this.classifyPath(real, base) !== "restricted") continue;
      const bn = basename(real);
      const rel = relative(this.#rootCwd, real);
      const relPosix = rel.replaceAll(sep, "/");
      if (
        text.includes(real) ||
        text.includes(rel) ||
        text.includes(relPosix) ||
        (bn.length >= 3 && text.includes(bn))
      ) {
        mentionedRules.add(real);
      }
    }

    // Also detect unknown/unsafe restricted:// aliases
    for (const m of text.matchAll(/restricted:\/\/doc-\d+/g)) {
      if (!this.#aliasToPath.has(m[0])) {
        return { ok: false, code: "PRIVACY_PROMPT_BLOCKED", message: "unknown restricted alias in prompt" };
      }
    }

    // If text mentions a restricted path/rule but processing grant is missing, block
    if (mentionedRules.size > 0 && !this.#processingGrant) {
      return {
        ok: false,
        code: "PRIVACY_PROMPT_BLOCKED",
        message: "restricted path reference requires local processing grant; use /privacy attach <path>",
      };
    }

    let out = text;
    const aliases: string[] = [];
    let touched = false;
    for (const ref of mentionedRules) {
      // If ref points at a file inside cwd, verify canonical and restrictions
      const judged = this.#canonicalTarget(ref, base);
      if (!judged.ok) {
        return { ok: false, code: "PRIVACY_PROMPT_BLOCKED", message: judged.message };
      }
      this.freezePersistenceBeforeRestricted();
      const alias = this.aliasForPath(judged.real);
      aliases.push(alias);
      touched = true;
      // Replace full paths, relative paths, and basename occurrences
      const variants = new Set<string>([ref, judged.real, resolve(this.#rootCwd, ref)]);
      const relInRoot = relative(this.#rootCwd, judged.real);
      if (relInRoot && !relInRoot.startsWith("..")) {
        const relPosix = relInRoot.replaceAll(sep, "/");
        variants.add(relInRoot);
        variants.add(relPosix);
        variants.add(`./${relPosix}`);
      }
      const bn = basename(judged.real);
      for (const v of [...variants].sort((a, b) => b.length - a.length)) {
        if (v) out = out.split(v).join(alias);
      }
      if (bn.length >= 3) out = out.split(bn).join(alias);
    }

    // Any remaining raw restricted path tokens after replacement (e.g. from other rules) fail closed
    for (const rule of this.#policy.restrictedPaths) {
      if (/[*?[\]{}]/.test(rule)) continue;
      const expanded = rule.startsWith("~/") ? join(homedir(), rule.slice(2)) : rule;
      const rc = canonicalPath(resolve(this.#rootCwd, expanded));
      const bn = basename(rc);
      if (out.includes(rc) || out.includes(expanded) || (bn.length >= 3 && out.includes(bn) && this.#isFileRule(rc))) {
        return {
          ok: false,
          code: "PRIVACY_PROMPT_BLOCKED",
          message: "prompt still contains an unsafe restricted path reference; use /privacy attach <path>",
        };
      }
    }
    return { ok: true, text: out, touchedRestricted: touched, aliases };
  }

  checkBeforeSend(
    dest: DestinationFingerprint | undefined,
    opts?: { purpose?: "turn" | "retry" | "compact" | "resume" | "subagent" },
  ): GateResult {
    if (!this.isGuarded()) {
      // In standard sessions destination may be unknown only when no restricted data is involved
      if (!this.#tainted) return { allowed: true };
    }
    if (!this.#tainted && !this.#privacyMode && !this.hasRestrictedRules()) return { allowed: true };
    if (!dest) {
      return denial("PRIVACY_DESTINATION_UNKNOWN", "outbound destination is unknown; refusing restricted disclosure");
    }
    if ((this.#policy.restrictedMcpServers.length > 0 || this.#privacyMode) && !dest.id) {
      return denial("PRIVACY_DESTINATION_UNKNOWN", "outbound destination identity is invalid");
    }
    if (this.#tainted) {
      if (
        this.#boundDestId &&
        (this.#boundDestId !== dest.id || (this.#boundDestHash && this.#boundDestHash !== dest.hash))
      ) {
        if (opts?.purpose === "subagent") {
          return denial(
            "PRIVACY_SUBAGENT_MISMATCH",
            "subagent destination does not match the bound session destination",
          );
        }
        return denial(
          "PRIVACY_DESTINATION_MISMATCH",
          "destination differs from the bound restricted session destination",
        );
      }
      if (!this.#disclosureDestId && !this.#disclosureDestHash) {
        return denial("PRIVACY_DISCLOSURE_DENIED", "disclosure grant is required before sending restricted data");
      }
      if (this.#disclosureDestId !== dest.id || this.#disclosureDestHash !== dest.hash) {
        if (opts?.purpose === "subagent") {
          return denial(
            "PRIVACY_SUBAGENT_MISMATCH",
            "subagent destination does not match the approved disclosure destination",
          );
        }
        return denial("PRIVACY_DESTINATION_MISMATCH", "destination differs from the approved disclosure destination");
      }
      if (!this.#boundDestId) {
        this.#boundDestId = dest.id;
        this.#boundDestHash = dest.hash;
      }
      return { allowed: true };
    }
    // privacyMode/restricted rules with no taint: standard data may be sent if destination known
    if (this.#privacyMode && !dest.id) {
      return denial("PRIVACY_DESTINATION_UNKNOWN", "outbound destination identity is invalid");
    }
    return { allowed: true };
  }

  checkDestinationSwitch(
    nextDest: DestinationFingerprint | undefined,
  ): { allowed: true } | { allowed: false; requiresCleanSession: true; code: PrivacySafeErrorCode; message: string } {
    if (!this.#tainted) return { allowed: true };
    const current = this.#boundDestId ?? this.#disclosureDestId;
    const currentHash = this.#boundDestHash ?? this.#disclosureDestHash;
    if (!nextDest) {
      return {
        allowed: false,
        requiresCleanSession: true,
        code: "PRIVACY_REPLAY_BLOCKED",
        message: "destination is unknown; start a clean session before switching",
      };
    }
    if (current && current === nextDest.id && (!currentHash || currentHash === nextDest.hash)) return { allowed: true };
    return {
      allowed: false,
      requiresCleanSession: true,
      code: "PRIVACY_REPLAY_BLOCKED",
      message: "switching destination with restricted session data requires a clean session",
    };
  }

  canExposeMcpServer(serverName: string, dest: DestinationFingerprint | undefined): boolean {
    const classification = this.classifyMcpServer(serverName);
    if (classification === "standard") return true;
    if (classification === "unknown") return false;
    // restricted: only if guarded session has processing + disclosure matching dest
    if (!this.#processingGrant) return false;
    if (!dest || !this.#disclosureDestId) return false;
    return this.#disclosureDestId === dest.id && this.#disclosureDestHash === dest.hash;
  }

  canCallHttpMcp(serverName: string, rawUrl: string): GateResult {
    if (!this.isGuarded()) return { allowed: true };
    const classification = this.classifyMcpServer(serverName);
    if (classification === "unknown") {
      return denial("PRIVACY_CLASSIFICATION_UNKNOWN", `MCP server "${serverName}" is not classified`);
    }
    if (classification === "restricted" && !this.#processingGrant) {
      return denial("PRIVACY_PROCESSING_DENIED", "local processing grant is required for restricted MCP server");
    }
    const norm = normalizeEndpoint(rawUrl);
    if (!norm) {
      return denial("PRIVACY_TOOL_BLOCKED", `MCP server "${serverName}" has an invalid endpoint`);
    }
    if (!this.#httpMcpDestinations.has(norm.endpoint)) {
      return denial("PRIVACY_DISCLOSURE_DENIED", `HTTP MCP destination for "${serverName}" is not approved`);
    }
    return { allowed: true };
  }

  sanitizeRestrictedOutput(
    input: unknown,
    opts?: { alias?: string; source?: string },
  ): { text: string; structured: Record<string, unknown> } {
    this.freezePersistenceBeforeRestricted();
    const scrub = (s: string) => this.scrubText(s);
    const result = sanitizeStructuredData(input, this.#policy.summary, { scrubText: scrub });
    const sourceLabel = opts?.alias ?? (opts?.source ? scrub(opts.source) : undefined);
    if (sourceLabel) {
      const structured = { ...result.structured, source: sourceLabel };
      const text = truncateBytes(JSON.stringify(structured), this.#policy.summary.maxBytes);
      return { text, structured };
    }
    return result;
  }

  scrubText(text: string): string {
    let out = text;
    // Replace known aliases back? No: scrub REAL paths/basenames into aliases.
    const paths = [...this.#aliasToPath.values()];
    // Also scan restricted files under cwd not yet aliased
    const files: string[] = [];
    collectFiles(this.#rootCwd, files);
    for (const f of files) {
      let real: string;
      try {
        real = canonicalPath(f);
      } catch {
        continue;
      }
      if (this.classifyPath(real, this.#rootCwd) === "restricted") paths.push(real);
    }
    const unique = [...new Set(paths.map((p) => foldPath(p)))];
    const replacements: { needle: string; alias: string }[] = [];
    for (const key of unique) {
      // find original path casing from alias map or files
      let original: string | undefined;
      for (const p of this.#aliasToPath.values()) if (foldPath(p) === key) original = p;
      if (!original) {
        for (const f of files) if (foldPath(canonicalPath(f)) === key) original = canonicalPath(f);
      }
      if (!original) continue;
      const alias = this.aliasForPath(original);
      const bn = basename(original);
      const rel = relative(this.#rootCwd, original);
      if (rel && !rel.startsWith("..")) {
        replacements.push({ needle: rel, alias });
        const relPosix = rel.replaceAll(sep, "/");
        if (relPosix !== rel) replacements.push({ needle: relPosix, alias });
      }
      replacements.push({ needle: original, alias });
      if (bn && bn.length >= 3) replacements.push({ needle: bn, alias });
    }
    replacements.sort((a, b) => b.needle.length - a.needle.length);
    for (const { needle, alias } of replacements) {
      if (needle && out.includes(needle)) out = out.split(needle).join(alias);
    }
    // Scrub any remaining restricted alias markers? Keep aliases (they are safe).
    return out;
  }

  markResumedRestricted(meta: SessionPrivacyMetadata): void {
    if (meta?.restricted) {
      this.#tainted = true;
      this.#persistenceFrozen = true;
      this.#boundDestId = meta.destinationId;
      this.#boundDestHash = meta.destinationHash;
    }
    // Never restore grants.
    this.#processingGrant = false;
    this.#persistenceGrant = false;
    this.#disclosureDestId = undefined;
    this.#disclosureDestHash = undefined;
    this.#httpMcpDestinations.clear();
  }

  resetForCleanSession(): void {
    this.#tainted = false;
    this.#persistenceFrozen = false;
    this.#processingGrant = false;
    this.#persistenceGrant = false;
    this.#disclosureDestId = undefined;
    this.#disclosureDestHash = undefined;
    this.#boundDestId = undefined;
    this.#boundDestHash = undefined;
    this.#httpMcpDestinations.clear();
    this.#pathToAlias.clear();
    this.#aliasToPath.clear();
    this.#nextAlias = 1;
  }

  safePersistenceMetadata(): SessionPrivacyMetadata | undefined {
    if (!this.#tainted) return undefined;
    const destId = this.#boundDestId ?? this.#disclosureDestId;
    const destHash = this.#boundDestHash ?? this.#disclosureDestHash;
    return {
      restricted: true,
      ...(destId ? { destinationId: destId } : {}),
      ...(destHash ? { destinationHash: destHash } : {}),
    };
  }

  statusSummary(): {
    privacyMode: boolean;
    tainted: boolean;
    persistenceFrozen: boolean;
    grants: {
      processing: boolean;
      persistence: boolean;
      disclosureDestinationId?: string;
      disclosureDestinationHash?: string;
      httpMcpCount: number;
    };
    boundDestinationId?: string;
    aliasCount: number;
    restrictedPathRuleCount: number;
    restrictedMcpCount: number;
  } {
    const bound = this.#boundDestId ?? this.#disclosureDestId;
    return {
      privacyMode: this.isPrivacyMode(),
      tainted: this.#tainted,
      persistenceFrozen: this.#persistenceFrozen,
      grants: {
        processing: this.#processingGrant,
        persistence: this.#persistenceGrant,
        ...(this.#disclosureDestId ? { disclosureDestinationId: this.#disclosureDestId } : {}),
        ...(this.#disclosureDestHash ? { disclosureDestinationHash: this.#disclosureDestHash } : {}),
        httpMcpCount: this.#httpMcpDestinations.size,
      },
      ...(bound ? { boundDestinationId: bound } : {}),
      aliasCount: this.#aliasToPath.size,
      restrictedPathRuleCount: this.#policy.restrictedPaths.length,
      restrictedMcpCount: this.#policy.restrictedMcpServers.length,
    };
  }
}

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
