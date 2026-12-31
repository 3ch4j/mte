// Shared cross-tool safeguards policy engine (docs/plan-safeguards.md §2.1).
// One leaf module: no tool imports, no cycles. Host isolation probe, call classification,
// scoped approval keys, fail-closed evaluator, and redacted audit logging live here.
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { redactSecret } from "./provider.ts";
import {
  ensurePrivateDir,
  exactRealPath,
  foldPath,
  getToolDenyReason,
  type IsolationLevel,
  isToolDangerous,
  type PolicyCapability,
  realTargetIn,
  type Tool,
} from "./tools/guard.ts";
import { findDeviceCommand } from "./tools/shell.ts";

export {
  ISOLATION_LEVELS,
  type IsolationLevel,
  POLICY_CAPABILITIES,
  type PolicyCapability,
  type ToolPolicyMeta,
} from "./tools/guard.ts";

// ---- Host isolation probe (fail-closed) ----

export type IsolationStatus = {
  enforced: boolean;
  reason: string;
};

export type HostIsolationProbe = {
  readonly platform: NodeJS.Platform;
  check(level: IsolationLevel): IsolationStatus;
};

export function createDefaultHostIsolationProbe(platform: NodeJS.Platform = process.platform): HostIsolationProbe {
  return {
    platform,
    check(level: IsolationLevel): IsolationStatus {
      switch (level) {
        case "env_only":
          return { enforced: true, reason: "minimal child environment allowlist enforced" };
        case "fs_sandbox":
          return { enforced: false, reason: "OS filesystem sandbox is unavailable on this host" };
        case "net_sandbox":
          return { enforced: false, reason: "OS network sandbox is unavailable on this host" };
        case "device_sandbox":
          return { enforced: false, reason: "OS device isolation is unavailable on this host" };
        case "com_confined":
          return {
            enforced: false,
            reason: "process supervision cannot confine an already-running external Windows COM application",
          };
        default:
          return {
            enforced: false,
            reason: `unknown host isolation level (${String(level)}) is unavailable on this host`,
          };
      }
    },
  };
}

export function requiredIsolationFor(
  capabilities?: readonly PolicyCapability[],
  explicitRequireIsolation?: readonly IsolationLevel[],
  platform: NodeJS.Platform = process.platform,
): IsolationLevel[] {
  const out: IsolationLevel[] = [];
  const add = (level: IsolationLevel) => {
    if (!out.includes(level)) out.push(level);
  };
  if (Array.isArray(explicitRequireIsolation)) {
    for (const level of explicitRequireIsolation) {
      if (typeof level === "string" && level.trim() !== "") add(level as IsolationLevel);
    }
  }
  const caps = Array.isArray(capabilities) ? capabilities : [];
  if (caps.includes("device_read")) add("device_sandbox");
  if (caps.includes("third_party_app")) add(platform === "win32" ? "com_confined" : "fs_sandbox");
  return out;
}

type MissingIsolation = { level: IsolationLevel; reason: string };

export function checkRequiredIsolation(
  required: readonly IsolationLevel[],
  probe: HostIsolationProbe,
): { ok: true } | { ok: false; missing: MissingIsolation[] } {
  const missing: MissingIsolation[] = [];
  for (const level of required) {
    let status: IsolationStatus | undefined;
    let failure: string | undefined;
    try {
      status = probe.check(level);
      if (status?.enforced !== true) {
        failure =
          typeof status?.reason === "string" && status.reason.trim() !== ""
            ? status.reason
            : `isolation level "${level}" is not enforced`;
      }
    } catch (e) {
      failure = `isolation probe failed for ${level}: ${e instanceof Error ? e.message : String(e)}`;
    }
    if (failure !== undefined) missing.push({ level, reason: failure });
  }
  return missing.length === 0 ? { ok: true } : { ok: false, missing };
}

export function formatMissingIsolationReason(missing: readonly { level: IsolationLevel; reason: string }[]): string {
  if (!missing.length) return "required host isolation is unavailable";
  return `missing required host isolation: ${missing.map((m) => `${m.level} (${m.reason})`).join("; ")}`;
}

// ---- Scoped approval keys ----

export function buildApprovalScopeKey(parts: {
  tool: string;
  capability: PolicyCapability;
  operation: string;
  target: string;
  fingerprint?: string;
}): string {
  const canonical = JSON.stringify({
    tool: parts.tool ?? "",
    capability: parts.capability ?? "",
    operation: parts.operation ?? "",
    target: parts.target ?? "",
    fingerprint: parts.fingerprint ?? "",
  });
  return new Bun.CryptoHasher("sha256").update(canonical).digest("hex");
}

// ---- Tool call classification ----

export type PolicyDecisionKind = "allow" | "prompt" | "deny";

export type PolicyDecisionCode =
  | "ok"
  | "auto_approved"
  | "scoped_approval_hit"
  | "requires_approval"
  | "plan_mode"
  | "physical_effect"
  | "shell_delete_guard"
  | "shell_device_guard"
  | "missing_isolation"
  | "noninteractive_restricted"
  | "tool_policy_deny"
  | "user_denied";

export type ToolCallClassification = {
  capability: PolicyCapability;
  operation: string;
  target: string;
  alwaysable: boolean;
  requiredIsolation: IsolationLevel[];
  hardDeny?: {
    code: "physical_effect" | "missing_isolation" | "shell_delete_guard" | "shell_device_guard" | "tool_policy_deny";
    reason: string;
  };
};

const SHELL_META = /[;&|><`\n\r]|\$\(/;
const SHELL_WRAPPERS: ReadonlySet<string> = new Set([
  "env",
  "sudo",
  "doas",
  "bash",
  "sh",
  "zsh",
  "dash",
  "ksh",
  "ash",
  "cmd",
  "powershell",
  "pwsh",
  "eval",
  "exec",
  "xargs",
]);

export function normalizeShellApprovalTarget(command: string, cwd: string): string {
  const canonicalCwd = foldPath(exactRealPath(cwd));
  const trimmed = (typeof command === "string" ? command : "").trim();
  if (!trimmed || SHELL_META.test(trimmed)) return `exact:${trimmed}@${canonicalCwd}`;
  const token = trimmed.split(/\s+/)[0] ?? "";
  if (!token || /['"`$(){}]/.test(token) || token.includes("=")) return `exact:${trimmed}@${canonicalCwd}`;
  const rawBase = token.slice(Math.max(token.lastIndexOf("/"), token.lastIndexOf("\\")) + 1).toLowerCase();
  if (!rawBase) return `exact:${trimmed}@${canonicalCwd}`;
  const bare = rawBase.replace(/\.(?:exe|cmd|bat)$/, "");
  if (SHELL_WRAPPERS.has(rawBase) || SHELL_WRAPPERS.has(bare)) return `exact:${trimmed}@${canonicalCwd}`;
  return `cmd:${rawBase}@${canonicalCwd}`;
}

const CAPABILITY_RISK_ORDER: readonly PolicyCapability[] = [
  "physical_effect",
  "device_read",
  "third_party_app",
  "network",
  "workspace_write",
  "offline_analysis",
];

const MCP_TARGET_KEYS = [
  "path",
  "file",
  "uri",
  "url",
  "target",
  "host",
  "resource",
  "project",
  "server",
  "id",
  "name",
] as const;

const stringArg = (args: Record<string, unknown>, key: string): string | undefined => {
  const v = args[key];
  if (typeof v !== "string") return undefined;
  const t = v.trim();
  return t ? t : undefined;
};

function canonicalJsonForScope(v: unknown, depth = 0): string {
  if (depth > 16) return '"[depth]"';
  if (v === null) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null";
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v))
    return `[${v.map((x) => (x === undefined ? "null" : canonicalJsonForScope(x, depth + 1))).join(",")}]`;
  if (typeof v === "object") {
    const rec = v as Record<string, unknown>;
    const keys = Object.keys(rec)
      .filter((k) => rec[k] !== undefined && typeof rec[k] !== "function")
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonForScope(rec[k], depth + 1)}`).join(",")}}`;
  }
  return JSON.stringify(String(v));
}

function mcpPrimaryTarget(serverName: string, remoteName: string, args: Record<string, unknown>): string {
  const keys = Object.keys(args).filter((k) => args[k] !== undefined && typeof args[k] !== "function");
  if (keys.length === 0) return `${serverName}:${remoteName}:empty`;
  const argsHash = new Bun.CryptoHasher("sha256").update(canonicalJsonForScope(args)).digest("hex").slice(0, 12);
  for (const key of MCP_TARGET_KEYS) {
    if (!Object.hasOwn(args, key)) continue;
    const v = args[key];
    if (typeof v === "string") {
      const t = v.trim();
      if (t) return `${serverName}:${remoteName}:${key}=${t}#${argsHash}`;
    } else if (typeof v === "number" || typeof v === "boolean") {
      return `${serverName}:${remoteName}:${key}=${String(v)}#${argsHash}`;
    }
  }
  return `${serverName}:${remoteName}:args#${argsHash}`;
}

function canonicalEditTarget(
  cwd: string,
  path: string,
  protectedPaths?: readonly string[],
  allowedWritePaths?: readonly string[],
): string {
  try {
    return realTargetIn(cwd, path, protectedPaths, { allowedPaths: allowedWritePaths });
  } catch {
    return resolve(cwd, path);
  }
}

export function classifyToolCall(
  tool: Tool,
  args: Record<string, unknown>,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
  protectedPaths?: readonly string[],
  allowedWritePaths?: readonly string[],
): ToolCallClassification {
  const a: Record<string, unknown> = args && typeof args === "object" ? args : {};
  const denyReason = getToolDenyReason(tool, a);
  let hardDeny: ToolCallClassification["hardDeny"] =
    denyReason !== undefined
      ? {
          code: /physical_effect/i.test(denyReason)
            ? "physical_effect"
            : /missing required host isolation/i.test(denyReason)
              ? "missing_isolation"
              : "tool_policy_deny",
          reason: denyReason,
        }
      : undefined;

  // Explicit structured policy metadata applies to MCP tools, plugins, and any future tool.
  if (tool.policy) {
    const policy = tool.policy;
    type ResolvedPolicy = {
      capabilities?: readonly PolicyCapability[];
      requireIsolation?: readonly IsolationLevel[];
      sensitiveData?: boolean;
      operation?: string;
      target?: string;
      alwaysable?: boolean;
    };
    let dynamic: ResolvedPolicy | undefined;
    if (typeof policy.resolveDynamic === "function") {
      try {
        const resolved = policy.resolveDynamic(a);
        dynamic = resolved && typeof resolved === "object" ? resolved : undefined;
      } catch {
        if (!hardDeny) {
          hardDeny = { code: "tool_policy_deny", reason: "dynamic policy resolution failed" };
        }
      }
    }

    const capabilities: PolicyCapability[] = [];
    const addCaps = (list: readonly PolicyCapability[] | undefined) => {
      if (!Array.isArray(list)) return;
      for (const c of list) if (!capabilities.includes(c)) capabilities.push(c);
    };
    addCaps(policy.capabilities);
    addCaps(dynamic?.capabilities);

    const requiredExplicit: IsolationLevel[] = [];
    const addIsolation = (list: readonly IsolationLevel[] | undefined) => {
      if (!Array.isArray(list)) return;
      for (const level of list) if (!requiredExplicit.includes(level)) requiredExplicit.push(level);
    };
    addIsolation(policy.requireIsolation);
    addIsolation(dynamic?.requireIsolation);

    const sensitiveData = policy.sensitiveData === true || dynamic?.sensitiveData === true;

    let capability: PolicyCapability = "workspace_write";
    for (const candidate of CAPABILITY_RISK_ORDER) {
      if (capabilities.includes(candidate)) {
        capability = candidate;
        break;
      }
    }

    if (capabilities.includes("physical_effect") && !hardDeny) {
      hardDeny = { code: "physical_effect", reason: "physical_effect capability is disabled pending safety review" };
    }

    const requiredIsolation = requiredIsolationFor(capabilities, requiredExplicit, platform);
    const alwaysable = !(
      tool.alwaysable === false ||
      dynamic?.alwaysable === false ||
      sensitiveData === true ||
      capability === "physical_effect" ||
      capability === "device_read" ||
      capability === "third_party_app"
    );

    const operation =
      dynamic && typeof dynamic.operation === "string" && dynamic.operation.trim() !== ""
        ? dynamic.operation
        : tool.name;
    let target: string;
    if (dynamic && typeof dynamic.target === "string") target = dynamic.target;
    else if (policy.serverName && policy.remoteName) target = mcpPrimaryTarget(policy.serverName, policy.remoteName, a);
    else target = tool.name;

    return { capability, operation, target, alwaysable, requiredIsolation, ...(hardDeny ? { hardDeny } : {}) };
  }

  switch (tool.name) {
    case "shell": {
      const command = typeof a.command === "string" ? a.command : typeof a.cmd === "string" ? a.cmd : "";
      const target = normalizeShellApprovalTarget(command, cwd);
      const alwaysable = tool.alwaysable !== false;
      const deviceHit = findDeviceCommand(command);
      if (deviceHit) {
        const effectiveDeny = hardDeny ?? { code: "shell_device_guard" as const, reason: deviceHit };
        return {
          capability: "physical_effect",
          operation: "exec",
          target,
          alwaysable: false,
          requiredIsolation: requiredIsolationFor(["physical_effect"], undefined, platform),
          hardDeny: effectiveDeny,
        };
      }
      return {
        capability: "workspace_write",
        operation: "exec",
        target,
        alwaysable: hardDeny ? false : alwaysable,
        requiredIsolation: requiredIsolationFor(["workspace_write"], undefined, platform),
        ...(hardDeny ? { hardDeny } : {}),
      };
    }

    case "read":
    case "glob":
    case "search": {
      const path = stringArg(a, "path");
      const pattern = stringArg(a, "pattern");
      const target = path ?? pattern ?? cwd;
      return {
        capability: "offline_analysis",
        operation: tool.name,
        target,
        alwaysable: tool.alwaysable !== false,
        requiredIsolation: requiredIsolationFor(["offline_analysis"], undefined, platform),
        ...(hardDeny ? { hardDeny } : {}),
      };
    }

    case "edit":
    case "write": {
      const path = typeof a.path === "string" ? a.path : "";
      const target = canonicalEditTarget(cwd, path, protectedPaths, allowedWritePaths);
      return {
        capability: "workspace_write",
        operation: tool.name,
        target,
        alwaysable: false,
        requiredIsolation: requiredIsolationFor(["workspace_write"], undefined, platform),
        ...(hardDeny ? { hardDeny } : {}),
      };
    }

    case "web": {
      const rawAction = stringArg(a, "action");
      const action = rawAction?.toLowerCase();
      const urlArg = stringArg(a, "url");
      let target = "search";
      if ((action === "fetch" || action === undefined) && urlArg) {
        try {
          target = new URL(urlArg).origin;
        } catch {
          target = "search";
        }
      }
      const operation = action ?? (urlArg ? "fetch" : a.query != null ? "search" : tool.name);
      return {
        capability: "network",
        operation,
        target,
        alwaysable: false,
        requiredIsolation: requiredIsolationFor(["network"], undefined, platform),
        ...(hardDeny ? { hardDeny } : {}),
      };
    }

    case "skill": {
      const action = stringArg(a, "action");
      const readOnly = action === "list" || action === "read";
      const target = stringArg(a, "name") ?? tool.name;
      return {
        capability: readOnly ? "offline_analysis" : "workspace_write",
        operation: action ?? tool.name,
        target,
        alwaysable: readOnly ? tool.alwaysable !== false : false,
        requiredIsolation: requiredIsolationFor(
          [readOnly ? "offline_analysis" : "workspace_write"],
          undefined,
          platform,
        ),
        ...(hardDeny ? { hardDeny } : {}),
      };
    }

    case "memory": {
      const action = stringArg(a, "action");
      const readOnly = action === "list" || action === "read" || action === "search" || action === "recall";
      const target = stringArg(a, "topic") ?? stringArg(a, "scope") ?? tool.name;
      return {
        capability: readOnly ? "offline_analysis" : "workspace_write",
        operation: action ?? tool.name,
        target,
        alwaysable: tool.alwaysable !== false,
        requiredIsolation: requiredIsolationFor(
          [readOnly ? "offline_analysis" : "workspace_write"],
          undefined,
          platform,
        ),
        ...(hardDeny ? { hardDeny } : {}),
      };
    }

    case "subagent": {
      const profile = stringArg(a, "profile") === "worker" ? "worker" : "research";
      return {
        capability: profile === "worker" ? "workspace_write" : "offline_analysis",
        operation: profile,
        target: tool.name,
        alwaysable: tool.alwaysable !== false,
        requiredIsolation: requiredIsolationFor(
          [profile === "worker" ? "workspace_write" : "offline_analysis"],
          undefined,
          platform,
        ),
        ...(hardDeny ? { hardDeny } : {}),
      };
    }

    case "task": {
      const action = stringArg(a, "action");
      const readOnly = action === "read" || action === "list";
      return {
        capability: readOnly ? "offline_analysis" : "workspace_write",
        operation: action ?? tool.name,
        target: tool.name,
        alwaysable: tool.alwaysable !== false,
        requiredIsolation: requiredIsolationFor(
          [readOnly ? "offline_analysis" : "workspace_write"],
          undefined,
          platform,
        ),
        ...(hardDeny ? { hardDeny } : {}),
      };
    }

    default: {
      const capability: PolicyCapability = isToolDangerous(tool, a) ? "workspace_write" : "offline_analysis";
      return {
        capability,
        operation: tool.name,
        target: tool.name,
        alwaysable: tool.alwaysable !== false,
        requiredIsolation: requiredIsolationFor([capability], undefined, platform),
        ...(hardDeny ? { hardDeny } : {}),
      };
    }
  }
}

// ---- Unified policy evaluator ----

export type PolicyDecision = {
  decision: PolicyDecisionKind;
  code: PolicyDecisionCode;
  reason: string;
  capability: PolicyCapability;
  operation: string;
  target: string;
  scopeKey?: string;
  alwaysable: boolean;
  requiredIsolation: IsolationLevel[];
};

export function evaluateToolPolicy(input: {
  tool: Tool;
  args: Record<string, unknown>;
  cwd: string;
  readOnlyMode?: boolean;
  nonInteractive?: boolean;
  bypass?: boolean;
  isolationProbe?: HostIsolationProbe;
  scopedApprovals?: ReadonlySet<string>;
  protectedPaths?: readonly string[];
  allowedWritePaths?: readonly string[];
}): PolicyDecision {
  const tool = input.tool;
  const args = input.args && typeof input.args === "object" ? input.args : {};
  const probe = input.isolationProbe ?? createDefaultHostIsolationProbe();
  const platform = input.isolationProbe?.platform ?? process.platform;

  let c: ToolCallClassification;
  try {
    c = classifyToolCall(tool, args, input.cwd, platform, input.protectedPaths, input.allowedWritePaths);
  } catch {
    return {
      decision: "deny",
      code: "tool_policy_deny",
      reason: "policy classification failed",
      capability: "workspace_write",
      operation: tool?.name ?? "unknown",
      target: tool?.name ?? "unknown",
      alwaysable: false,
      requiredIsolation: [],
    };
  }

  const scopeKey = c.alwaysable
    ? buildApprovalScopeKey({
        tool: tool.name,
        capability: c.capability,
        operation: c.operation,
        target: c.target,
        fingerprint: tool.fingerprint,
      })
    : undefined;

  const decision = (kind: PolicyDecisionKind, code: PolicyDecisionCode, reason: string): PolicyDecision => ({
    decision: kind,
    code,
    reason,
    capability: c.capability,
    operation: c.operation,
    target: c.target,
    ...(scopeKey !== undefined ? { scopeKey } : {}),
    alwaysable: c.alwaysable,
    requiredIsolation: c.requiredIsolation,
  });

  // 1. Hard deny: never prompts, never bypassed by approval, always or --yes.
  if (c.hardDeny) {
    return decision("deny", c.hardDeny.code, c.hardDeny.reason);
  }

  // 2. Missing required host isolation: fail closed, no unsandboxed fallback.
  const iso = checkRequiredIsolation(c.requiredIsolation, probe);
  if (!iso.ok) {
    return decision("deny", "missing_isolation", formatMissingIsolationReason(iso.missing));
  }

  // 3. /plan mode: fail-closed read-only gate.
  if (input.readOnlyMode) {
    const dangerous = isToolDangerous(tool, args);
    const ro = tool.readOnlyAllowed;
    const allowedInPlan =
      typeof ro === "function"
        ? (() => {
            try {
              return Boolean(ro(args));
            } catch {
              return false;
            }
          })()
        : ro;
    if (dangerous || allowedInPlan === false) {
      return decision("deny", "plan_mode", `tool "${tool.name}" is blocked in plan (read-only) mode`);
    }
  }

  // 4. Non-interactive restriction: device_read and third_party_app never auto-run without an operator.
  if (input.nonInteractive === true && (c.capability === "device_read" || c.capability === "third_party_app")) {
    return decision(
      "deny",
      "noninteractive_restricted",
      `non-interactive mode denies ${c.capability} capability for tool "${tool.name}"`,
    );
  }

  // 5. Approval requirement.
  const needsApproval =
    tool.requiresApproval === undefined
      ? isToolDangerous(tool, args)
      : typeof tool.requiresApproval === "function"
        ? (() => {
            try {
              return Boolean(tool.requiresApproval(args));
            } catch {
              return true; // fail closed: broken predicate asks for approval
            }
          })()
        : Boolean(tool.requiresApproval);

  if (!needsApproval) {
    return decision(
      "allow",
      tool.policy?.serverName ? "auto_approved" : "ok",
      tool.policy?.serverName ? "auto-approved by MCP policy" : "no approval required",
    );
  }

  if (input.bypass) {
    return decision("allow", "auto_approved", "auto-approved by session bypass");
  }

  if (c.alwaysable && scopeKey && input.scopedApprovals?.has(scopeKey)) {
    return decision("allow", "scoped_approval_hit", "matched existing scoped approval");
  }

  return decision("prompt", "requires_approval", `approval required for tool "${tool.name}" (${c.capability})`);
}

// ---- Redacted audit logger ----

export type PolicyAuditEntry = {
  ts: string;
  phase: "launch" | "call";
  tool: string;
  capability: PolicyCapability;
  operation: string;
  target: string;
  decision: PolicyDecisionKind;
  code: PolicyDecisionCode;
  reason: string;
  scopeKey?: string;
  nonInteractive?: boolean;
  planMode?: boolean;
};

export type PolicyAuditSink = {
  record(entry: Omit<PolicyAuditEntry, "ts"> & { ts?: string }): void;
  entries(): readonly PolicyAuditEntry[];
  flush(): Promise<void>;
};

const MAX_AUDIT_FIELD_CHARS = 300;

export function createPolicyAuditLogger(opts?: {
  filePath?: () => string | undefined;
  getSecrets?: () => readonly string[];
  onEntry?: (entry: PolicyAuditEntry) => void;
  maxInMemory?: number;
}): PolicyAuditSink {
  const rawMax = opts?.maxInMemory;
  const maxInMemory = typeof rawMax === "number" && Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : 1000;
  const buffer: PolicyAuditEntry[] = [];
  let queue: Promise<void> = Promise.resolve();

  const secretsNow = (): readonly string[] => {
    try {
      const raw = opts?.getSecrets?.();
      if (!Array.isArray(raw)) return [];
      return raw.filter((s): s is string => typeof s === "string" && s.length > 0);
    } catch {
      return [];
    }
  };

  const sanitizeField = (value: unknown, secrets: readonly string[]): string => {
    const s = typeof value === "string" ? value : value == null ? "" : String(value);
    let out: string;
    try {
      out = redactSecret(s, secrets, "[REDACTED]");
    } catch {
      out = "[REDACTED]";
    }
    return out.length > MAX_AUDIT_FIELD_CHARS ? out.slice(0, MAX_AUDIT_FIELD_CHARS) : out;
  };

  const appendLine = async (filePath: string, line: string): Promise<void> => {
    try {
      const parent = dirname(filePath);
      await ensurePrivateDir(parent);
      const flags =
        constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_APPEND |
        (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
      const fh = await open(filePath, flags, 0o600);
      try {
        const st = await fh.stat();
        if (!st.isFile()) return;
        if (process.platform !== "win32") {
          try {
            await fh.chmod(0o600);
          } catch {
            // best effort on filesystems without POSIX modes
          }
        }
        await fh.write(line, undefined, "utf8");
      } finally {
        await fh.close().catch(() => {});
      }
    } catch {
      // Audit disk failures (including ELOOP on symlinked audit files) must never crash the agent;
      // the in-memory record is already kept.
    }
  };

  return {
    record(entry) {
      const secrets = secretsNow();
      const sanitized: PolicyAuditEntry = {
        ts: typeof entry.ts === "string" && entry.ts !== "" ? entry.ts : new Date().toISOString(),
        phase: entry.phase,
        tool: sanitizeField(entry.tool, secrets),
        capability: entry.capability,
        operation: sanitizeField(entry.operation, secrets),
        target: sanitizeField(entry.target, secrets),
        decision: entry.decision,
        code: entry.code,
        reason: sanitizeField(entry.reason, secrets),
        ...(entry.scopeKey !== undefined ? { scopeKey: entry.scopeKey } : {}),
        ...(entry.nonInteractive !== undefined ? { nonInteractive: entry.nonInteractive } : {}),
        ...(entry.planMode !== undefined ? { planMode: entry.planMode } : {}),
      };

      buffer.push(sanitized);
      while (buffer.length > maxInMemory) buffer.shift();

      try {
        opts?.onEntry?.(sanitized);
      } catch {
        // Callback failures never break audit recording.
      }

      let filePath: string | undefined;
      try {
        const p = opts?.filePath?.();
        if (typeof p === "string" && p.length > 0) filePath = p;
      } catch {
        filePath = undefined;
      }
      if (filePath !== undefined) {
        try {
          const line = `${JSON.stringify(sanitized)}\n`;
          const targetPath = filePath;
          queue = queue.then(() => appendLine(targetPath, line)).catch(() => {});
        } catch {
          // Serialization failure: keep the in-memory entry only.
        }
      }
    },

    entries() {
      return buffer.slice();
    },

    async flush() {
      for (;;) {
        const pending = queue;
        await pending;
        if (pending === queue) return;
      }
    },
  };
}
