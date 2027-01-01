# Plan: #98 PR 2 — Cross-Tool Safeguards Framework

## 1. Goal & Scope

Second and final PR of the #98 two-PR stack, built on `main` after PR #103 (#98 PR 1). Delivers the shared cross-tool safeguard enforcement layer outside the model: Threat Model & Decision Matrix, Capability-Based Policy Evaluator across built-ins / `shell` / `MCP` / `plugins`, shell static device/flashing/motion/serial guard, built-in device-node guard, fail-closed `HostIsolationProbe`, scoped session approvals, `-p --yes` boundary, and redacted audit logging.

### In Scope (PR 2)
1. **Threat Model, Decision Matrix & Platform Gaps** (`docs/threat-model-safeguards.md`, `docs/plan-safeguards.md`).
2. **Shared Policy Engine, Host Isolation Probe & Redacted Audit Logger** (`src/policy.ts`).
3. **Cross-Path Parity Guards**:
   - Shell static device/flashing/motion/serial guard (`findDeviceCommand` in `src/tools/shell.ts`, enforced both in `PolicyEvaluator` before `approve()` and inside `shell.run()` before spawn).
   - Built-in device-node guard (`assertNotDeviceNode` in `src/tools/guard.ts`, called in `src/tools/read.ts`, `src/tools/edit.ts`, `src/tools/write.ts`).
4. **MCP Pre-Launch & Pre-Call Isolation + Policy Integration** (`src/mcp.ts`, `src/commands.ts`):
   - Add `requireIsolation?: IsolationLevel[]` to `McpServerConfig`, `McpServerInspect`, `configFingerprint`, and `/mcp inspect`.
   - Pass injectable `isolationProbe?: HostIsolationProbe` and `audit?: PolicyAuditSink` on `McpManagerOpts` / `McpConnectOpts`.
   - Enforce required isolation (explicit `requireIsolation` unioned with implicit requirements for `device_read` -> `device_sandbox`, `third_party_app` -> `com_confined` on `win32` / `fs_sandbox` on POSIX) **before launch/discovery** AND **before call**, denying fail-closed with no unsandboxed fallback.
   - Attach structured `Tool.policy` metadata on MCP tools and `mcp` meta-tool so `agent.ts` evaluates every call through the shared `PolicyEvaluator`.
5. **Scoped Session Approvals, `-p --yes` Boundary & Redacted Audit Wiring** (`src/tools/guard.ts`, `src/agent.ts`, `src/runtime.ts`, `src/index.ts`, `src/print.ts`):
   - Upgrade `agent.ts` `"always"` map from bare `tool.name` to scoped approval key `(tool, capability, operation, normalizedTarget, fingerprint)` per session, preserving `alwaysable: false` on `edit`/`write`/`web`/`skill`/`mcp(activate)`/`device_read`/`third_party_app`/`physical_effect`/`sensitiveData: true`.
   - Enforce `nonInteractive` (`-p --yes`) fail-closed denial for `device_read`, `third_party_app`, hard-deny, `--plan`, and missing isolation.
   - Record redacted policy decisions (`launch` and `call`) into `~/.xlr/sessions/<encoded-cwd>/<sessionId>.audit.jsonl` (mode `0o600`, protected path, rejecting symlinks) when a session exists, and into an in-memory buffer + redacted `{ type: "policy_decision", ... }` NDJSON events in `--no-session` / `-p --json` mode (zero files written to `cwd`).
6. **Offline Fake-Only Tests (`L1`–`L4` + Holdouts + Platform Manifest)**:
   - `test/safeguards.test.ts` covering denied launches, cross-path parity, stale/scoped approvals, missing host isolation, secret-redacted audit log, `-p --yes` boundary, cancellation/uncertain outcomes, and platform gaps.

### Out of Scope (Deferred)
- Selecting or bundling an OS sandbox runtime (`bwrap`, `sandbox-exec`, AppContainer) or native helper.
- Raw `stderr`/error body sanitization and cross-provider data disclosure (#99).
- Windows abrupt parent-exit crash cleanup / Job Object evaluation (#100).
- Edits to `docs/architecture.md` or `docs/roadmap.md`.
- Any new runtime dependencies beyond Bun + Git; zero real hardware in tests.

---

## 2. Exact Contracts & Interfaces

### 2.1 `src/policy.ts`

```ts
export const POLICY_CAPABILITIES = [
  "offline_analysis",
  "workspace_write",
  "network",
  "third_party_app",
  "device_read",
  "physical_effect",
] as const;
export type PolicyCapability = (typeof POLICY_CAPABILITIES)[number];

export const ISOLATION_LEVELS = [
  "env_only",
  "fs_sandbox",
  "net_sandbox",
  "device_sandbox",
  "com_confined",
] as const;
export type IsolationLevel = (typeof ISOLATION_LEVELS)[number];

export type IsolationStatus = {
  enforced: boolean;
  reason: string;
};

export type HostIsolationProbe = {
  readonly platform: NodeJS.Platform;
  check(level: IsolationLevel): IsolationStatus;
};

export type ToolPolicyMeta = {
  capabilities?: readonly PolicyCapability[];
  requireIsolation?: readonly IsolationLevel[];
  sensitiveData?: boolean;
  serverName?: string;
  remoteName?: string;
  resolveDynamic?: (args: any) => {
    capabilities?: readonly PolicyCapability[];
    requireIsolation?: readonly IsolationLevel[];
    sensitiveData?: boolean;
    operation?: string;
    target?: string;
    alwaysable?: boolean;
  } | undefined;
};
```

- `createDefaultHostIsolationProbe(platform?: NodeJS.Platform): HostIsolationProbe`:
  - `env_only`: `{ enforced: true, reason: "minimal child environment allowlist enforced" }`.
  - `fs_sandbox`: `{ enforced: false, reason: "OS filesystem sandbox is unavailable on this host" }`.
  - `net_sandbox`: `{ enforced: false, reason: "OS network sandbox is unavailable on this host" }`.
  - `device_sandbox`: `{ enforced: false, reason: "OS device isolation is unavailable on this host" }`.
  - `com_confined`: `{ enforced: false, reason: "process supervision cannot confine an already-running external Windows COM application" }`.
- `requiredIsolationFor(capabilities, explicitRequireIsolation, platform)`:
  - Always includes `explicitRequireIsolation`.
  - Adds `"device_sandbox"` if `capabilities` includes `"device_read"`.
  - Adds `platform === "win32" ? "com_confined" : "fs_sandbox"` if `capabilities` includes `"third_party_app"`.
- `checkRequiredIsolation(required, probe)`:
  - Checks every required level; if ANY level returns `!enforced` (or `probe.check` throws), returns `{ ok: false, missing: [...] }` (fail-closed, never unsandboxed fallback).
- `classifyToolCall(tool, args, cwd)`:
  - Determines `{ capability, operation, target, alwaysable, requiredIsolation, hardDenyReason }`:
    - Checks `getToolDenyReason(tool, args)` first (including `physical_effect`).
    - For `shell`: runs `findDeleteCommand(command)` (`shell_delete_guard`) and `findDeviceCommand(command)` (`shell_device_guard` -> `physical_effect`); for normal commands, computes normalized target (`cmd:<exe>@<canonicalCwd>` for simple single commands with no pipes/chains/redirections/subshells, `exact:<trimmed>@<canonicalCwd>` for compound/piped/redirected commands).
    - For `read`/`glob`/`search`: `offline_analysis`, normalized target = path/pattern.
    - For `edit`/`write`: `workspace_write`, `alwaysable: false`, target = canonical path.
    - For `web`: `network`, `alwaysable: false`, target = URL origin or `"search"`.
    - For `skill`: `list`/`read` -> `offline_analysis`; `save`/`delete` -> `workspace_write`, `alwaysable: false`.
    - For `memory`: `list`/`read`/`search`/`recall` -> `offline_analysis`; mutations -> `workspace_write`.
    - For `subagent`: `research` -> `offline_analysis`; `worker` -> `workspace_write`.
    - For `mcp` / `mcp__*` / plugins: reads `tool.policy` (and `resolveDynamic(args)` if present); `physical_effect` -> hard-deny; checks `requiredIsolation` against `probe`; `device_read`, `third_party_app`, `sensitiveData`, `mcp(activate)` -> `alwaysable: false`; `mcp__*` target = `serverName:remoteName:<normalizedPrimaryTarget>`.
- `buildApprovalScopeKey(parts: { tool: string; capability: PolicyCapability; operation: string; target: string; fingerprint?: string }): string`:
  - Deterministic SHA-256 over canonical JSON of the 5 fields.
- `PolicyDecision` & `evaluateToolPolicy(ctx)`:
  - Precedence (strict fail-closed):
    1. Hard-deny (`physical_effect`, `tool_policy_deny`, `shell_delete_guard`, `shell_device_guard`) -> `decision: "deny"`. Never prompts, never bypassed by `autoApprove`, `[a]lways`, or `--yes`.
    2. Host isolation check (`checkRequiredIsolation`) -> if missing, `decision: "deny"`, `code: "missing_isolation"` (never unsandboxed fallback, never bypassed by approval or `--yes`).
    3. `/plan` mode (`readOnlyMode`) -> blocks dangerous / non-read-only tools (`code: "plan_mode"`).
    4. Non-interactive restriction (`nonInteractive === true`) -> if `capability === "device_read" || capability === "third_party_app"`, `decision: "deny"`, `code: "noninteractive_restricted"` (even with `--yes` and even if isolation is mocked as available).
    5. Approval requirement (`needsApproval`):
       - If `!needsApproval` -> `decision: "allow"`, `code: "ok"` (or `"auto_approved"`).
       - If transcript `bypass` -> `decision: "allow"`, `code: "auto_approved"`.
       - If scoped approval hit (`alwaysable && scopedApprovals.has(scopeKey)`) -> `decision: "allow"`, `code: "scoped_approval_hit"`.
       - Otherwise -> `decision: "prompt"`, `code: "requires_approval"`.
- `PolicyAuditLogger` (`createPolicyAuditLogger`):
  - Redacts all configured secrets (`redactSecret`) and bounds string fields (`max 300 chars`).
  - Stores in-memory entries (capped ring buffer, e.g. 1000 entries, readable via `entries()`).
  - Optional `filePath?: () => string | undefined`: when present (session mode, e.g. `sessionAuditPath(session.path)` -> `<sessionPathWithoutJsonl>.audit.jsonl` in `~/.xlr/sessions/<encoded-cwd>/`, mode `0o600`, directory `0o700`, symlink-refused via `lstat`), appends one JSONL line per decision sequentially. Never writes to `cwd` when `filePath` is absent (`--no-session` / `-p`).
  - Optional `onEntry?: (entry: PolicyAuditEntry) => void`: used by `print.ts --json` to emit redacted `{ type: "policy_decision", ... }` NDJSON events.

### 2.2 Shell Static Device Guard (`src/tools/shell.ts`)

- Export `findDeviceCommand(command: string): string | undefined` (reusing the same shell tokenizer, wrapper stripper, subshell/pipe/here-string/`cmd /c`/`powershell -c` recursion as `findDeleteCommand`).
- Returns a concise reason string (e.g. `"firmware flashing tool (esptool)"`, `"serial/hardware device access (/dev/ttyUSB0)"`, `"hardware motion/bus command (ros2 topic pub)"`) when the command:
  1. Invokes flashing/programmer/JTAG/DFU tools: `avrdude`, `esptool`, `esptool.py`, `openocd`, `st-flash`, `stm32flash`, `dfu-util`, `bossac`, `nrfjprog`, `pyocd`, `probe-rs`, `jlink`, `jlinkexe`, `flashrom`, `picotool`, `teensy_loader_cli`, `arduino-cli` (`upload` / `burn-bootloader`), `pio`/`platformio` (`-t upload` / `--target upload` / `--target=upload`).
  2. Invokes serial/terminal/bus/actuator write tools: `picocom`, `minicom`, `stty`, `cu`, `tio`, `cansend`, `cangen`, `canplayer`, `gpioset`, `i2cset`, `ros2 topic pub`, `ros2 action send_goal`, `ros2 service call`, `rostopic pub`, `rosservice call`.
  3. Invokes `dd` with `of=/dev/*` or `if=` pointing at a hardware/block/serial device path.
  4. References or redirects (`<`, `>`, `>>`, `<>`) a hardware device path (`/dev/ttyUSB*`, `/dev/ttyACM*`, `/dev/ttyS*`, `/dev/ttyAMA*`, `/dev/cu.*`, `/dev/hidraw*`, `/dev/spidev*`, `/dev/i2c-*`, `/dev/gpiochip*`, `/dev/sd[a-z]*`, `/dev/nvme*`, `/dev/disk*`, `\\.\COM*`, `COM1`–`COM99`) on ANY command **except** safe read-only enumeration commands without device redirections (`ls`, `stat`, `file`, `lsusb`, `lspci`, `udevadm`, `readlink`, `realpath`, `find` without `-exec`/`-execdir`/`-ok`/`-okdir`, `echo`/`printf` with no redirection to a device path).
- Enforced BOTH in `evaluateToolPolicy` (before `approve()`) AND inside `shell.run()` (defense-in-depth before `spawnTool`).

### 2.3 Built-in Device-Node Guard (`src/tools/guard.ts`, `read.ts`, `edit.ts`, `write.ts`)

- Export `assertNotDeviceNode(realPath: string, displayPath: string): Promise<void>` in `src/tools/guard.ts`:
  - Checks `lstat(realPath)` and (when existing) `stat(realPath)`; if `ENOENT`, returns cleanly (e.g., `write` creating a new file).
  - If `st.isCharacterDevice() || st.isBlockDevice() || st.isFIFO() || st.isSocket()`, throws `Error(\`blocked by policy: cannot access special device or IPC node (${displayPath})\`)`.
- Call `await assertNotDeviceNode(real, path)` in `read.ts`, `edit.ts`, and `write.ts` right after `realTargetIn(...)`.

### 2.4 MCP Isolation & Policy Metadata (`src/mcp.ts`, `src/commands.ts`)

- `McpServerConfig`: add `requireIsolation?: IsolationLevel[]` (validated against `ISOLATION_LEVELS`, included in `configFingerprint`).
- `McpServerInspect`: add `requireIsolation?: IsolationLevel[]` (displayed in `/mcp inspect`).
- `McpManagerOpts` / `McpConnectOpts`: add optional `isolationProbe?: HostIsolationProbe` (defaults to `createDefaultHostIsolationProbe()`) and `audit?: PolicyAuditSink`.
- Pre-launch/pre-discovery check (`connectMcpServer`, `startState`, `connectState`, `reconnectState`, `metaTool.denyReason`, `metaTool.run`, `doctor()`):
  - Check `physical_effect` first (hard-deny).
  - Check `checkRequiredIsolation(requiredIsolationFor(config.capabilities, config.requireIsolation, probe.platform), probe)` next -> if `!ok`, deny fail-closed BEFORE spawning process or opening HTTP connection, emit audit entry (`phase: "launch"`, `decision: "deny"`, `code: "missing_isolation"`), and report `policy` check `ok: false` in `doctor()`.
- Per-tool metadata (`buildServerTools`):
  - Set `tool.policy` with `{ capabilities: effectiveCapabilities, requireIsolation: config.requireIsolation, sensitiveData: config.sensitiveData, serverName, remoteName }`.
  - If tool's effective capabilities include `device_read`, `third_party_app`, `physical_effect`, or `config.sensitiveData === true`, set `tool.alwaysable = false`.
  - If tool's required isolation is missing on `probe`, set `tool.denyReason` AND check inside `tool.run()` (defense-in-depth, fail-closed before RPC).
- `metaTool`: attach `tool.policy` with `resolveDynamic(args)` returning the target server's capabilities, `requireIsolation`, `sensitiveData`, `operation: args?.action`, `target: args?.server`, `alwaysable: false`.

### 2.5 Agent Scoped Approvals & Audit Wiring (`src/agent.ts`, `src/runtime.ts`, `src/index.ts`, `src/print.ts`)

- `createAgent` options: add optional `isolationProbe?: HostIsolationProbe`, `nonInteractive?: boolean`, `audit?: PolicyAuditSink`.
- Replace `always = new Map<string, Tool["fingerprint"]>()` with scoped approval storage keyed by `scopeKey` (`Map<string, { toolName: string; toolRef: Tool; fingerprint: Tool["fingerprint"] }>`) so:
  - `refreshTools()` removes any scoped approval whose tool was removed, replaced, or changed `fingerprint`.
  - `clearApprovals()` clears all scoped approvals (called on `/clear`, `/resume`, `/tree`).
  - `evaluateToolPolicy(...)` checks `hard-deny` -> `isolation` -> `/plan` -> `nonInteractive` -> `autoApprove`/`bypass`/`scopedApproval` -> `approve()`.
  - Records every policy decision (allow, prompt outcome yes/no/always, deny) via `audit?.record(...)` with secret redaction.
- `src/runtime.ts`: export `sessionAuditPath(sessionFilePath: string): string` (`sessionPath.replace(/\.jsonl$/, ".audit.jsonl")`) and include active session audit path in `protectedPaths` (or protect `~/.xlr/sessions` audit files).
- `src/index.ts`: create `PolicyAuditLogger` backed by `() => session ? sessionAuditPath(session.path) : undefined` + active secrets; pass to `createAgent` and `createMcpManager`; include `sessionAuditPath` in `protectedPaths`.
- `src/print.ts`: create `PolicyAuditLogger` (file-less when `--no-session`, session-backed when session exists, NEVER writing to `cwd`); emit redacted `{ type: "policy_decision", ... }` NDJSON event when `--json` is set; pass `nonInteractive: true` and `audit` to `createAgent` and `createMcpManager`.

---

## 3. Affected Files

- `docs/threat-model-safeguards.md` (new)
- `docs/plan-safeguards.md` (new)
- `src/policy.ts` (new — shared policy evaluator, `HostIsolationProbe`, scoped approval keys, redacted audit logger)
- `src/tools/guard.ts` (`Tool.policy`, `assertNotDeviceNode`)
- `src/tools/read.ts`, `src/tools/edit.ts`, `src/tools/write.ts` (device-node guard)
- `src/tools/shell.ts` (`findDeviceCommand` static guard)
- `src/mcp.ts` (`requireIsolation`, `isolationProbe`, pre-launch/pre-call isolation enforcement, `Tool.policy`, `audit` hook)
- `src/commands.ts` (`/mcp inspect` showing `requireIsolation`)
- `src/agent.ts` (shared `evaluateToolPolicy`, scoped approvals, `nonInteractive`, `audit`)
- `src/runtime.ts`, `src/index.ts`, `src/print.ts`, `src/subagent.ts` (audit logger, protected audit path, `nonInteractive`, NDJSON `policy_decision`, propagate `isolationProbe`/`nonInteractive`/`audit` to subagent)
- `test/safeguards.test.ts` (new coordinator-owned L1–L4 black-box suite)
- `test/platform-manifest.json` (register new tests)
- Targeted test update in `test/mcp-hardening.test.ts` (if `devread`/`comapp` in L3 `autoApprove` test now need a fake `isolationProbe` to verify `autoApprove` ignoring when isolation IS present, while default-host fail-closed denial is tested directly in `test/safeguards.test.ts`).

---

## 4. Verification Plan

- **L1 (contract)**: Default `HostIsolationProbe` reports `env_only: true` and all OS sandbox/COM levels `false`; `evaluateToolPolicy` enforces cross-path parity across built-ins, `shell`, `MCP`, and `plugins`; scoped approvals allow same target/command and re-prompt on different target/command; redacted audit log records decisions in session `.audit.jsonl` (`0o600`) and in-memory/NDJSON in `--no-session`/`-p`.
- **L2 (format/framing)**: `findDeviceCommand` parses wrappers (`sudo`, `env`, `bash -c`, `sh -c`, `timeout`, `xargs`, `cmd /c`, `powershell -c`), pipes, here-strings, and redirections for flashing/serial/motion/block devices while permitting read-only enumeration (`ls /dev/tty*`, `lsusb`, `udevadm info`); `buildApprovalScopeKey` determinism; `requireIsolation` config validation & `configFingerprint`.
- **L3 (errors/security/recovery)**: Denied launches on missing host isolation (`device_read`, `third_party_app`, explicit `requireIsolation`) with 0 spawns and no unsandboxed fallback; Windows COM caveat (`com_confined: false`); `physical_effect` hard-denied even when fake probe reports all isolation enforced; stale approval invalidation on fingerprint change, reconnect/reload, session switch, and `/plan`; `-p --yes` denies `device_read` & `third_party_app` fail-closed even with fake isolation probe; built-in `read`/`edit`/`write` reject FIFO/special nodes; audit log redacts all secrets and refuses symlinks; uncertain cancellation/timeout never auto-replays.
- **L4 (real-world edges)**: Full end-to-end `-p --yes --json` CLI test emitting redacted `policy_decision` NDJSON with zero files created in `cwd`; worker subagent inherits `nonInteractive`, `isolationProbe`, and `audit`; cross-path parity test verifying same physical/device action is denied across `shell`, `MCP`, and `built-ins`.
- **Holdouts (outside implementation branch)**: Adversarial shell device bypass attempts (`printf ... | sh`, `bash -ce`, `env -S`, PowerShell `COM3`, `dd of=/dev/sda`, symlinked audit file, approval cross-target escape on `shell` & `mcp__*`, subagent escalation attempts).
- **Merge gates**: `bun run format:check`, `bun run verify:fast`, `bun run smoke`, 3 consecutive clean `bun test` runs, independent holdout suite, mutation checks killing all non-equivalent mutants, and isolated adversarial review.
