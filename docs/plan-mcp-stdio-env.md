# Plan: #98 PR 1 — MCP Hardening (Minimal Stdio Env, HTTPS-by-Default & Policy-Guarded `autoApprove`)

## 1. Goal & Scope

First PR of the #98 two-PR stack on top of `main` (`61d0703`, post-#97 MCP on-demand lifecycle). Replaces the global stdio inheritance exception in `docs/plan-security-boundaries.md`, enforces HTTPS-by-default with verified loopback HTTP opt-in, introduces the user-declared MCP capability/sensitivity config schema shared with PR 2, enforces pre-launch/pre-call `physical_effect` hard-deny, and guards `autoApprove` fail-closed.

### In Scope (PR 1)
1. **Minimal stdio environment for both global and project MCP servers** (`src/mcp.ts`).
2. **HTTPS-by-default for HTTP MCP with verified loopback opt-in** (`src/mcp.ts`).
3. **User-declared capability/sensitivity schema, monotonic server annotation escalation, pre-launch/pre-call `physical_effect` hard-deny, and fail-closed `autoApprove` guard** (`src/mcp.ts`, `src/tools/guard.ts`, `src/agent.ts`, `src/commands.ts`).
4. **User-facing configuration guidance** (`README.md`) and **offline fake-server tests** (`L1`–`L4` + `test/platform-manifest.json`).

### Out of Scope (Deferred)
- Cross-tool Policy Evaluator, shell static device/flashing/motion guard, built-in device-node guard, `HostIsolationProbe`, scoped `[a]lways` approvals, `-p --yes` device/third-party boundary, redacted audit log, and `docs/threat-model-safeguards.md` (PR 2 of #98).
- Raw server `stderr`/error body sanitization and cross-provider data disclosure (#99).
- Windows abrupt parent-exit crash cleanup / Job Object process-tree containment (#100).
- Edits to `docs/architecture.md` or `docs/roadmap.md`.
- Any new runtime dependency (core install remains Bun + Git).

---

## 2. Exact Contracts & Interfaces

### 2.1 Minimal Stdio Environment (`src/mcp.ts`)

- Replace `PROJECT_STDIO_ENV_ALLOWLIST` with `STDIO_ENV_ALLOWLIST` (same baseline allowlist of OS/terminal/locale/XDG/Windows system keys) applied to **both global and project** stdio servers. Never use `spawnTool` (which merges `childEnv()` / `process.env`) for stdio MCP servers.
- Export pure helper:
  ```ts
  export function buildStdioEnv(
    parentEnv: ConfigEnv,
    serverEnv?: Record<string, string>,
    opts?: { platform?: NodeJS.Platform; configInside?: boolean },
  ): Record<string, string>;
  ```
  - Copies ONLY allowlisted keys from `parentEnv` (never copies unrelated parent variables or ambient `BUN_OPTIONS`).
  - On `win32` (`platform === "win32"`), performs case-insensitive lookup against `parentEnv` (e.g., `Path` matches `PATH`, `SystemRoot` matches `SYSTEMROOT`) and deduplicates keys case-insensitively when `serverEnv` overrides baseline entries (removing any prior colliding casing before setting the new entry).
  - Applies explicit `serverEnv` entries on top of baseline.
  - When `configInside === true` (`hasProtectedEnvFileAbove(cwd, protectedPaths) || hasProtectedEnvFileAbove(baseCwd, protectedPaths)`), resolves any `BUN_OPTIONS` entry in the child env (case-insensitively on `win32`), strips `--env-file` flags via `stripBunEnvFileFlags(...)`, and sets canonical `BUN_OPTIONS` (removing any colliding casing on `win32`).
  - Never retries with full environment inheritance on spawn or connect failure.
- `${VAR}` interpolation continues to read ONLY from filtered `configEnv` (never `process.env` or `cwd/.env`).
- `doctor()` resolves stdio executable `PATH` using `buildStdioEnv(process.env, loaded.config.env, { configInside: false })` (case-insensitively on Windows).

### 2.2 HTTPS-by-Default & Verified Loopback HTTP (`src/mcp.ts`)

- Add `allowInsecureLoopback?: boolean` to `McpServerConfig` (default `false`; non-boolean rejected with config skip warning).
- Export pure helpers:
  - `isLoopbackIp(ip: string): boolean` — returns `true` ONLY for IPv4 `127.0.0.0/8`, IPv6 `::1`, and IPv4-mapped IPv6 loopback `::ffff:127.0.0.0/104` (including hex form `::ffff:7f00:0001` etc., stripping brackets/zone).
  - `isLoopbackHostname(hostname: string): boolean` — returns `true` for `isLoopbackIp(hostname)` or `localhost` / `localhost.` (case-insensitive).
- **Config validation (`resolveServerConfig`)**:
  - `https://` URLs are allowed as before.
  - `http://` URLs:
    - If `allowInsecureLoopback !== true`: skip server with warning `mcp server "<name>" skipped: HTTP URL requires https:// (set "allowInsecureLoopback": true for loopback development)`.
    - If `allowInsecureLoopback === true` and `!isLoopbackHostname(parsed.hostname)`: skip server with warning `mcp server "<name>" skipped: allowInsecureLoopback only permits loopback hosts (127.0.0.1, ::1, localhost)`.
    - Remote `http://` is ALWAYS refused even when `allowInsecureLoopback: true`.
  - Rejected HTTP servers produce config warnings that cause `doctor()` to emit `ok: false`.
- **Runtime loopback verification & pinning (`fetchMcpSameOrigin`)**:
  - Re-checks `allowInsecureLoopback === true` and `isLoopbackHostname(current.hostname)` before every HTTP request and every redirect hop.
  - Preserves all existing redirect rules: max 5 redirects, same-origin only, POST 307/308 only, no HTTPS → HTTP downgrade.
  - For any `http://` request:
    - If hostname is a literal loopback IP (`isLoopbackIp(host)`), pin directly to that IP via `node:http` (bypassing ambient `HTTP_PROXY`/`ALL_PROXY`).
    - If hostname is `localhost` / `localhost.`, resolve via DNS (`dnsLookup(host, { all: true, verbatim: true })`, injectable via `opts.lookup` in `McpConnectOpts`/`McpManagerOpts` for offline tests). Verify that at least one address is returned AND **every** resolved address satisfies `isLoopbackIp(addr.address)`. If resolution fails, returns empty, or returns any non-loopback IP, **fail closed** with an error (`MCP HTTP loopback verification failed for "<host>": resolved to non-loopback address`) without opening a socket.
    - Connect via `node:http` with custom `lookup` pinned strictly to the verified loopback address(es), `agent: false`, supporting POST body, SSE/chunked streaming response, and `AbortSignal`.

### 2.3 Capability Schema, Monotonic Annotations, Hard-Deny & `autoApprove` Guard

- Shared capability taxonomy (shared with PR 2):
  ```ts
  export const MCP_CAPABILITIES = [
    "offline_analysis",
    "workspace_write",
    "network",
    "third_party_app",
    "device_read",
    "physical_effect",
  ] as const;
  export type McpCapability = (typeof MCP_CAPABILITIES)[number];
  ```
- New optional fields on `McpServerConfig` (all included in `configFingerprint`):
  - `capabilities?: McpCapability[]`
  - `toolCapabilities?: Record<string, McpCapability[]>`
  - `sensitiveData?: boolean`
  - `allowInsecureLoopback?: boolean`
- Validation in `resolveServerConfig`: invalid types or unknown capability names skip the server with a clear warning.
- **Server annotations (`McpRemoteTool.annotations`)**:
  - Parse boolean hints `{ readOnlyHint?, destructiveHint?, idempotentHint?, openWorldHint? }` from `tools/list` items.
  - Include `annotations` in `toolFingerprint` so mid-session annotation changes trigger drift / anti-rug-pull invalidation.
  - Monotonic risk-escalation rule: `destructiveHint === true || openWorldHint === true || readOnlyHint === false` escalates risk and **disables `autoApprove`**. Positive/safe hints (`readOnlyHint === true`, `destructiveHint === false`) **never** grant `autoApprove` or lower risk.
- **Pre-launch / Pre-discovery Hard-Deny**:
  - If server-level `capabilities` includes `"physical_effect"`, **hard-deny BEFORE spawning a process or opening an HTTP connection**:
    - `startState` / `connectState` / `reconnectState` / `connectMcpServer` refuse launch with `MCP server "<name>" denied by policy: physical_effect capability is disabled pending safety review`.
    - `mcp` meta-tool exposes `denyReason(args)` returning that policy denial when `action === "activate"` targets a `physical_effect` server, so `agent.ts` denies it BEFORE `approve()` (never prompting, never bypassed by `--yes`).
    - `doctor()` reports a `policy` check with `ok: false` for any server declaring `physical_effect`.
- **Pre-call Hard-Deny (`src/tools/guard.ts`, `src/agent.ts`, `src/mcp.ts`)**:
  - Add `denyReason?: string | ((args: any) => string | undefined)` to `Tool` and export `getToolDenyReason(tool, args): string | undefined` (fail-closed if predicate throws).
  - In `src/agent.ts`, check `getToolDenyReason(tool, args)` **BEFORE** `/plan`, `approve()`, `always`, and `bypass`; if non-empty, return `["Error: denied by policy: " + reason, true]` without calling `approve()` or `tool.run()`.
  - For any MCP tool whose effective capabilities (`toolCapabilities[remoteName] ?? capabilities`) include `"physical_effect"`: set `denyReason` AND throw the same policy error inside `tool.run()` (defense-in-depth), set `autoApprove: false`, `requiresApproval: true`, `alwaysable: false`.
  - Disabling `autoApprove` NEVER downgrades a hard-deny into an approval prompt (neither interactive nor `-p --yes`).
- **Fail-closed `autoApprove` Guard (soft-compat)**:
  - For a non-hard-denied tool, `autoApprove` is effective **ONLY IF** ALL hold:
    1. `remoteName` is listed in `config.autoApprove`
    2. Not drifted (`!state.driftedTools.has(remoteName)`)
    3. `config.sensitiveData !== true`
    4. Effective capabilities exist, are non-empty, and consist strictly of `"offline_analysis"`
    5. Server annotations did NOT escalate risk (`destructiveHint !== true && openWorldHint !== true && readOnlyHint !== false`)
  - When `config.autoApprove` lists a tool that fails static config rules (undeclared capabilities, non-`offline_analysis` capability, or `sensitiveData: true`): keep the server loaded, emit a clear warning, and ignore `autoApprove` for that tool (falls back to requiring approval; or remains hard-denied if `physical_effect`).
  - Re-evaluated on `start`, `reconnect`, `reload`, and `notifications/tools/list_changed`.
- **Inspection (`McpServerInspect`, `McpToolInspect`, `/mcp inspect` in `src/commands.ts`)**:
  - Expose `capabilities`, `sensitiveData`, `allowInsecureLoopback` on `McpServerInspect`, and `capabilities`, `denied` on `McpToolInspect`. Never leak secret values.

---

## 3. Security Limits & Non-Claims

- Limiting inherited environment restricts automatic parent-secret inheritance; it does not confine what a local executable can read using OS filesystem permissions.
- `env_only` is NOT sufficient for operations requiring device or Windows COM isolation; static config guards are NOT a sandbox (full host-isolation probe and cross-path guards land in PR 2).
- Explicit server `env` values remain sensitive and continue to be masked in statuses, errors, warnings, and outputs.

---

## 4. Affected Files

- `docs/plan-mcp-stdio-env.md` (this plan)
- `src/mcp.ts` (stdio env allowlist + Windows casing, HTTPS-by-default + verified loopback HTTP pinning, capability schema, monotonic annotations, pre-launch & pre-call hard-deny, `autoApprove` guard, `inspect`/`doctor`)
- `src/tools/guard.ts` (`Tool.denyReason` + `getToolDenyReason`)
- `src/agent.ts` (pre-approve `getToolDenyReason` hard-deny gate)
- `src/commands.ts` (`/mcp inspect` policy metadata display)
- `README.md` (user-facing MCP env, HTTPS/loopback, and capability/`autoApprove` guidance)
- `test/mcp-hardening.test.ts` (new coordinator-owned L1–L4 black-box test suite)
- `test/platform-manifest.json` (register new tests)
- Targeted fixture updates in existing MCP tests where fixtures explicitly used `http://127.0.0.1` without `allowInsecureLoopback: true` or `autoApprove` without `capabilities: ["offline_analysis"]`

---

## 5. Verification Plan

- **L1 (contract)**: global & project stdio minimal env (`STDIO_ENV_ALLOWLIST` + explicit override, zero private parent canary, reconnect preserves isolation); HTTPS allowed; `http://` rejected by default; `allowInsecureLoopback: true` allows `127.0.0.1` / `::1` / verified `localhost`; `capabilities: ["offline_analysis"]` permits `autoApprove`; `inspect` and `doctor` reflect policy metadata.
- **L2 (format/framing)**: `buildStdioEnv` Windows case-insensitive matching & override deduplication (`Path`/`PATH`, `bun_options`/`BUN_OPTIONS`); `isLoopbackIp` / `isLoopbackHostname` IPv4/IPv6/mapped forms; config schema validation warnings; `toolFingerprint` includes annotations.
- **L3 (errors/security/recovery)**: remote `http://` refused even with `allowInsecureLoopback: true`; `localhost` resolving to non-loopback IP (via fake `lookup`) rejected fail-closed without socket connect; HTTPS→HTTP redirect downgrade & cross-origin redirect still refused; `physical_effect` server hard-denied BEFORE launch/discovery (0 spawns, 0 HTTP requests, no `approve()` prompt even with `-p --yes`); `physical_effect` tool hard-denied BEFORE `approve()` even with `autoApprove` and `--yes`; `autoApprove` ignored with warning for undeclared / `device_read` / `third_party_app` / `workspace_write` / `network` / `sensitiveData: true` / annotation-escalated tools; reconnect/reload/list_changed re-evaluates policy and revokes drifted/escalated grants; protected `.env` keeps `BUN_OPTIONS=--no-env-file` without copying ambient `BUN_OPTIONS`; launch errors remain masked and never retry with full inheritance.
- **L4 (real-world edges)**: proxy bypass on loopback HTTP (ambient `HTTP_PROXY` cannot hijack verified loopback MCP); `localhost` returning mixed `[127.0.0.1, 93.184.216.34]` fails closed; `configFingerprint` changes on `capabilities`/`sensitiveData`/`allowInsecureLoopback` trigger reload/invalidation; full cross-platform manifest registration.
- **Merge gates**: `bun run verify:fast`, `bun run format:check`, 3 consecutive clean `bun test` runs, independent holdout suite, mutation checks catching every non-equivalent mutant, isolated review.
