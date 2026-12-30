# Plan: MCP On-Demand Lifecycle & Bounded Integrations (#97)

## 1. Goal

Make MCP integrations in MTE **on-demand by default** and **strictly bounded** in process lifecycle, schema footprint, concurrency, timeouts, untrusted metadata handling, and structured outputs. An engineer with 20 configured servers starts **0 unused processes** and sends **0 unrelated server tool schemas** to the model until a server is explicitly selected or approved for activation.

## 2. Stack & Scope

- **Stack**: 100% TypeScript on Bun, zero new runtime dependencies, no MCP SDKs. Core installation remains **Bun + Git** only (`docs/proposal-polyglot-architecture.md`, `AGENTS.md`).
- **In scope (`feat/97-mcp-lifecycle`)**:
  - Compact offline catalog from global (`~/.mte/mcp.json`) and trusted project (`<cwd>/.mte/mcp.json`) configs without launching any server.
  - Default `on-demand` startup for all servers (both interactive and `-p`), with opt-in per-server `"startup": "eager"`.
  - Hybrid activation: explicit `/mcp start <server>` (interactive), repeatable `--mcp <server>` (`-p`), and a model-callable `mcp` meta-tool (`action: "list" | "activate"`) gated by trust, `/plan`, `-p` policy, and per-activation approval (`alwaysable: false`) **before** any process launch or network discovery.
  - Persistent user disable state at `~/.mte/mcp-state.json` (mode `0600`, atomic write, protected path) without mutating `mcp.json` or changing project trust hashes; `"disabled": true` in `mcp.json` acts as a **hard lock**.
  - Bounded lifecycle: idle cleanup (default 5 min for on-demand servers when `inFlight === 0`; eager servers stay connected unless configured otherwise), per-server concurrency cap (default `4`), result size & timeout bounds, `notifications/cancelled` + explicit uncertain-outcome reporting without transparent replay, malformed-reply teardown, and clean shutdown with zero orphan processes.
  - Untrusted metadata handling: `notifications/tools/list_changed` with debounce + rate limiting + JSON Schema validation; server config & tool capability fingerprinting; anti-rug-pull invalidation of both session `"always"` grants and per-tool `autoApprove` when schemas drift mid-session.
  - Full `/mcp` command suite: `list` / `status`, `inspect`, `start`, `stop`, `enable`, `disable`, `reconnect`, `reload`, `doctor` (offline, never launches untrusted code, never prints secrets).
  - First-class `StructuredToolResult` across `Tool -> src/agent.ts -> src/print.ts --json` while keeping `role: "tool"` strings and `session.jsonl` backward-compatible.
  - Local TypeScript fake-server tests (`L1`–`L4`) and `0 vs 20 -> 1 selected` benchmark measurements.
- **Out of scope (deferred)**:
  - MCP Resources, Prompts, and binary/image forwarding (kept disabled; tracked separately).
  - Windows abrupt parent-exit crash cleanup / Job Object supervision (`#100`).
  - Cross-tool sandbox/device policy matrix (`#98`) and cross-provider data-disclosure classification (`#99`).

## 3. Exact Contract & Interfaces

### 3.1 Structured Tool Output (`src/tools/guard.ts`, `src/agent.ts`, `src/print.ts`)

```ts
export type StructuredToolBlock =
  | { type: "text"; text: string }
  | { type: "resource"; uri?: string; text?: string; mimeType?: string }
  | { type: "image"; mimeType: string; omitted: true }
  | { type: "other"; data: unknown };

export type StructuredToolResult = {
  text: string;
  structured?: unknown;
  blocks?: StructuredToolBlock[];
};

export type ToolOutput = string | StructuredToolResult;
```

- `Tool.run(args: any, ctx: ToolCtx): Promise<ToolOutput>`.
- Optional `Tool.fingerprint?: string` allows `createAgent` (`refreshTools()`) to revoke session `"always"` approval if a tool's capability fingerprint changes even if its name stays the same.
- `isStructuredToolResult(v: unknown): v is StructuredToolResult`: checks object shape with `typeof v.text === "string"`.
- `formatToolOutputForModel(out: ToolOutput): string`:
  - Plain `string` returns as-is.
  - `StructuredToolResult`: if `out.structured !== undefined`, returns `out.text.trim() ? `${out.text}\n\n[structured]\n${safeJson(out.structured)}` : safeJson(out.structured)`; otherwise returns `out.text`.
- `AgentEvent` (`tool_end`): `{ type: "tool_end"; call: ToolCall; result: string; error: boolean; structured?: unknown }`.
- `agent.ts`: formats `ToolOutput` via `formatToolOutputForModel` for the `role: "tool"` message (still applying `spillOutput` + `clip(result, MAX_RESULT, spillPath) || "(no output)"`), keeping `session.jsonl` on the standard `Message` schema. Attaches `structured` to `tool_end` event only when present.
- `PrintNdjsonEvent` (`tool_end`): adds optional `structured?: unknown`. `formatNdjsonEvent` recursively sanitizes all string values inside `structured` using `clean(redactSecrets(...))` while preserving JSON structure, and bounds serialized structured size (falling back to a truncated note if oversized).

### 3.2 MCP Config & Persistent Disable State (`src/mcp.ts`, `src/runtime.ts`)

- Additional optional fields on `McpServerConfig`:
  - `startup?: "on-demand" | "eager"` (invalid value skips server with warning; default determined by manager `defaultStartup`, which is `"on-demand"` for `createMcpManager` and `"eager"` for `connectMcpServers`).
  - `description?: string` (trimmed, control chars cleaned, max 160 chars; treated as untrusted text; invalid non-string skips with warning).
  - `idleTimeoutMs?: number` (finite `>= 0`; `0` disables idle cleanup; default `300_000` for `on-demand` servers, `0` for `eager` servers).
  - `maxConcurrent?: number` (integer `1..64`; default `4`).
- `mcpStatePath(home?: string): string` -> `join(home ?? homedir(), ".mte", "mcp-state.json")`.
  - Added to `extraProtectedPaths(cwd, home)` in `src/runtime.ts`.
  - File format: `{ "version": 1, "disabled": { "<key>": true } }` written atomically with mode `0o600` (`writePrivateFile`).
  - Key format:
    - Global server: `global:${name}`
    - Project server: `project:${canonicalCwd}:${name}` (canonicalized via `realpathSync.native` fallback `resolve`, folded lowercase on `win32`/`darwin`).
  - **Hard lock precedence**:
    - If `mcp.json` sets `"disabled": true`: server status is `"disabled"` with `disabledSource: "config"`. `enable(name)` MUST refuse (`ok: false`, message telling the user to edit `mcp.json`).
    - Otherwise, if `mcp-state.json` marks the server key disabled: status is `"disabled"` with `disabledSource: "state"`. `enable(name)` clears the key from `mcp-state.json`, persists it, and transitions the server to `"stopped"` (never auto-spawning on `enable`).
    - `disable(name)`: stops any active connection cleanly, writes the key into `mcp-state.json`, transitions status to `"disabled"` (`disabledSource: "state"` if not already config-disabled), removes its tools from active schemas.
  - Corrupt/unreadable `mcp-state.json`: emits a masked warning and treats state as empty (fail-safe; never crashes startup or reload).

### 3.3 Manager API, Catalog & Meta-tool (`src/mcp.ts`, `src/prompt.ts`)

```ts
export type McpServerStatusState = "stopped" | "connecting" | "connected" | "error" | "disabled";

export type McpServerStatus = {
  name: string;
  transport: McpTransportKind;
  scope: "global" | "project";
  startup: "on-demand" | "eager";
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
  startup: "on-demand" | "eager";
  status: McpServerStatusState;
  description?: string;
  toolCount: number;
};

export type McpActionResult = {
  ok: boolean;
  message: string;
  warnings?: string[];
};
```

- `McpManager`:
  - `tools(): Tool[]` — returns **only** connected servers' `mcp__<server>__<tool>` tools (0 when none connected).
  - `metaTool(): Tool | undefined` — returns `undefined` when 0 enabled (non-disabled) servers exist; otherwise returns a single `Tool` named `"mcp"` (`O(1)` schema):
    - `parameters`: `{ type: "object", properties: { action: { type: "string", enum: ["list", "activate"] }, server: { type: "string" } }, required: ["action"] }`
    - `dangerous: (args) => args?.action !== "list"`
    - `readOnlyAllowed: (args) => args?.action === "list"` (blocks `activate` in `/plan` mode fail-closed)
    - `requiresApproval: (args) => args?.action !== "list"`
    - `alwaysable: false` (every activation requires explicit approval)
    - `action: "list"`: offline read-only catalog (names, scope, transport, status, short descriptions, toolCount — **zero** process launches, **zero** commands/args/urls/env/secrets). Returns `StructuredToolResult` with `{ text, structured: { servers: [...] } }`.
    - `action: "activate"`: validates `server` string, checks enabled & project trust (`isProjectAllowed`) **before** launch, calls `start(server, { signal: ctx.signal })`, returns `StructuredToolResult` listing loaded tool names (or throws a masked error on refusal/failure).
  - `catalog(): McpCatalogEntry[]` — offline catalog of enabled (non-disabled) servers.
  - `servers(): McpServerStatus[]` — status of all configured servers (including disabled).
  - `inspect(serverName: string): McpServerInspect | undefined` — offline inspection of a server's config metadata (masked target, env/header **key names only**, bounds, autoApprove, driftedTools, loaded tool metadata — **never** launches code or reveals secret values).
  - `start(serverName: string, opts?: { signal?: AbortSignal }): Promise<McpActionResult>` — launches & discovers one server after checking closed/disabled/project trust; idempotent if already connected.
  - `stop(serverName?: string): Promise<McpActionResult>` — cleanly stops one or all running servers, clears their schemas, transitions to `"stopped"` without error.
  - `enable(serverName: string): Promise<McpActionResult>` — clears state-file disable (refuses if hard-locked in `mcp.json`).
  - `disable(serverName: string): Promise<McpActionResult>` — stops if running, persists disable to `mcp-state.json`.
  - `reconnect(serverName?: string): Promise<void>` — reconnects target server (if enabled & allowed) or all currently running/errored enabled servers (keeping stopped/disabled servers stopped unless `defaultStartup === "eager"` or explicitly targeted).
  - `reload(): Promise<McpActionResult>` — re-reads global + project `mcp.json` and `mcp-state.json` from disk, re-checks `isProjectAllowed`, keeps disabled and unselected on-demand servers `stopped`, stops removed/disabled/revoked servers, reconnects running servers whose `configFingerprint` changed (invalidating stale grants/schemas), starts newly-added `eager` servers if enabled & trusted.
  - `doctor(serverName?: string): Promise<McpDiagnosticCheck[]>` — strictly offline diagnostics: validates config syntax, scope & project trust status, hard/state disable status, stdio executable existence/permissions (via PATH/fs stat without executing!), stdio `cwd` existence, HTTP URL scheme/syntax, secret-redaction check (no raw secrets in output). Never executes untrusted binaries or opens network connections.
  - `close(): Promise<void>` — aborts in-flight connects, clears all idle timers, closes all transports cleanly, waits for in-flight shutdown.
  - `warnings(): string[]`.
- `formatMcpCatalogIndex(entries: readonly McpCatalogEntry[]): string` (`src/mcp.ts`, used by `src/prompt.ts`):
  - Returns `""` if `entries.length === 0`.
  - Otherwise formats compact lines `- <name>: <short description>` (or `- <name> (<transport>)`), capped at 4096 bytes total, omitting status churn to keep system prompt KV-cache stable. Never includes commands, args, URLs, headers, env, or secrets.
- `connectMcpServers(opts)` remains exported as `createMcpManager({ ...opts, defaultStartup: "eager" })` for callers explicitly requesting eager parallel startup.

### 3.4 Bounded Execution, Cancellation, Idle Cleanup & `tools/list_changed`

- **Concurrency**: Each server connection tracks `inFlight` and enforces `maxConcurrent` (default `4`). If `inFlight >= maxConcurrent`, `tools/call` fails fast with an explicit bounded error (`MCP server "<name>" reached max concurrency (<N>)`) — one deterministic terminal result, no unbounded queueing.
- **Idle cleanup**:
  - When a call finishes and `inFlight` drops to `0`, if `effectiveIdleTimeoutMs > 0` (default `300_000` for `on-demand`, `0` for `eager`), arm a single idle timer (using `.unref?.()` so it never blocks process exit).
  - Any new call or `inFlight > 0` clears the idle timer — idle cleanup **never** interrupts an in-flight call.
  - When the idle timer fires with `inFlight === 0`, cleanly close the connection, transition state to `"stopped"`, remove its tools from `manager.tools()`, and invoke `onChange?.()`.
- **Cancellation & timeouts**:
  - On `tools/call` abort or timeout: send best-effort JSON-RPC notification `notifications/cancelled` with `{ requestId, reason }` (ignoring send errors), settle the call once with an error explicitly stating that **server-side effects are unknown and the call was not replayed**, and **never** transparently retry.
  - Keep a healthy transport alive on single-call timeout/abort; close transport and transition server to `"error"` when the child exits, stdout exceeds `MAX_STDOUT_LINE_BYTES`, or framing/protocol breaks fatally.
- **Structured `tools/call` results**:
  - Parse `content[]` into typed `StructuredToolBlock[]` (masking secrets in text/resource fields, omitting raw image bytes as `{ type: "image", mimeType, omitted: true }`), preserve `structuredContent` (deep-cloned/validated, secret-masked across all string leaves, bounded to max 256 KiB serialized — if larger, drop/replace with bounded truncation marker).
  - Return `StructuredToolResult` when `structuredContent !== undefined` or non-trivial blocks exist; plain masked & clipped `string` when only simple text exists (or `StructuredToolResult` with `text` always populated so `formatToolOutputForModel` stays clean).
  - On `isError === true`: mask with full `secrets`, bound size, throw `Error` (producing exactly one error tool result).
- **`notifications/tools/list_changed` & Anti-Rug-Pull**:
  - Stdio transport invokes an `onNotification(method, params)` callback when receiving server JSON-RPC notifications (ignoring unknown ones).
  - On `notifications/tools/list_changed`:
    - Debounce bursts (`250ms` default, configurable for tests) and enforce rate limit (max `5` refreshes per `60s` sliding window; excess notifications emit a warning and are dropped).
    - Re-run bounded `tools/list` (respecting `MAX_TOOLS_PAGES`, `MAX_TOOLS_PER_SERVER`, and connect timeout).
    - Validate each remote tool: non-empty string `name`, `description` clipped to max 4 KiB, `inputSchema` validated as a plain JSON Schema object (`type === "object"` or valid schema object, max nesting depth `16`, max serialized size `32 KiB`). Invalid individual tools are skipped with a warning (never crashing the server or poisoning other tools).
    - Compute per-tool capability fingerprint `sha256(canonical({ name, description, inputSchema }))`.
    - Compare against the initial fingerprint snapshot from when the server started/reloaded: if an existing tool's fingerprint changed mid-session, record it in `driftedTools`, **strip `autoApprove`** for that tool (`requiresApproval: true`), emit a warning, and rebuild `Tool` instances (fresh references + new `fingerprint` -> `agent.ts` revokes `"always"` approval automatically).

### 3.5 Slash Commands & CLI Flags (`src/ui.ts`, `src/commands.ts`, `src/index.ts`, `src/print.ts`)

- **`src/ui.ts` `routeInput` grammar for `/mcp`** (preserving existing single-space rules so `/mcp reconnect a b` remains a prompt):
  - `/mcp`, `/mcp list`, `/mcp status`, `/mcp status <server>`
  - `/mcp inspect <server>`
  - `/mcp start <server>`
  - `/mcp stop`, `/mcp stop <server>`
  - `/mcp enable <server>`, `/mcp disable <server>`
  - `/mcp reconnect`, `/mcp reconnect <server>`
  - `/mcp reload`
  - `/mcp doctor`, `/mcp doctor <server>`
- **`src/commands.ts`**: handles all subcommands above, refreshes `toolsHash`, system prompt catalog, and meter after state-changing commands (`start`, `stop`, `enable`, `disable`, `reconnect`, `reload`), prints warnings and clean masked output.
- **`src/index.ts`**:
  - Uses `createMcpManager({ ..., defaultStartup: "on-demand", onChange })`.
  - Wires `mcpManager.metaTool()` into `activeTools()` (ahead of plugins so plugins cannot shadow `"mcp"`).
  - Passes `mcpCatalog: mcpManager?.catalog()` into `buildSystem` (and refreshes `system` + `systemHash` when `enable`/`disable`/`reload` changes enabled servers).
  - Passes `system: () => system` to `createAgent` so updated catalog is visible on the next turn without recreating the agent.
- **`src/print.ts`**:
  - Adds repeatable `--mcp <name>` CLI option (`requires --print`, non-empty name).
  - Uses `createMcpManager({ ..., defaultStartup: "on-demand" })`.
  - Pre-starts each `--mcp <name>` server before turn 1 (failing closed with exit code `1` and clear masked error if unknown, disabled, untrusted, or failed to start).
  - Wires `mcpManager.metaTool()` into `activeTools()` and `mcpCatalog` into `buildSystem`:
    - Without `--yes`: model calling `mcp({ action: "activate" })` is denied by `approve` (`DENY_HINT`).
    - With `--yes` (and NOT `--plan`): model may activate trusted, enabled servers on demand.
    - With `--plan`: model `activate` and all MCP tool calls are blocked (fail-closed; `--plan` overrides `--yes`).
  - Emits optional `structured` field on NDJSON `tool_end` events with secret redaction.

## 4. Security & Edge Cases

- **No untrusted execution before trust/policy/approval**: `catalog()`, `inspect()`, `doctor()`, `mcp(action: "list")`, and startup with default `on-demand` servers NEVER spawn child processes or open HTTP connections.
- **No secret leakage**: All statuses, errors, warnings, `inspect`, `doctor`, `StructuredToolResult` text & `structured`, and NDJSON outputs mask configured secrets. `inspect` prints env/header **key names only**.
- **Protected state file**: `~/.mte/mcp-state.json` is in `protectedPaths`, written atomically with `0o600`, and never mutates `mcp.json` or project trust hashes.
- **Hard-lock disable**: `"disabled": true` in `mcp.json` cannot be bypassed by `/mcp enable`, `--mcp`, or `mcp(action: "activate")`.
- **Stale trust & grants**: `start`, `reconnect`, and `reload` re-check `isProjectAllowed()`. Mid-session schema drift revokes both session `"always"` and config `autoApprove`.
- **Uncertain cancellation**: Aborted or timed-out calls send `notifications/cancelled`, return exactly one terminal error stating server-side effects are unknown, and never auto-replay.
- **No orphan processes**: `stop`, idle timeout, `reload`, `close`, and process exit terminate stdio process trees cleanly.

## 5. Affected Files

- **Slice A (Core MCP Engine)**:
  - `src/mcp.ts`
- **Slice B (Core Harness, CLI & Commands Wiring)**:
  - `src/tools/guard.ts`
  - `src/agent.ts`
  - `src/runtime.ts`
  - `src/prompt.ts`
  - `src/ui.ts`
  - `src/commands.ts`
  - `src/index.ts`
  - `src/print.ts`
- **Tests & Docs (Coordinator-owned)**:
  - `docs/plan-mcp-lifecycle.md` (this file)
  - `test/mcp-lifecycle.test.ts` (new L1–L4 black-box tests + 0-vs-20 benchmark verification)
  - `test/platform-manifest.json` (register new tests)
  - Targeted updates to legacy eager E2E/unit fixtures (`test/step6-e2e.test.ts`, `test/step6-mcp.test.ts`, `test/security-boundaries.test.ts`, `test/step6-edge-regressions.test.ts`) where old tests explicitly expected pre-#97 eager default.

## 6. Test & Verification Plan

- **L1 (contract)**: Default on-demand startup starts 0 processes & exposes 0 server schemas; `startup: "eager"` auto-connects; `catalog()` / `inspect()` / `doctor()` work offline; `start` / `stop` / `enable` / `disable` / `reload` lifecycle; `mcp-state.json` persistence & hard-lock precedence; `mcp` meta-tool `list` & `activate`; `--mcp` flag in `-p`; `StructuredToolResult` through `agent.ts` & `print --json`.
- **L2 (format/framing)**: `routeInput` grammar for all `/mcp` subcommands (preserving `/mcp reconnect a b` as prompt); `formatMcpCatalogIndex` 0-vs-N bytes and secret exclusion; `StructuredToolResult` serialization for LLM vs NDJSON redaction; `notifications/tools/list_changed` debounced refresh & schema validation.
- **L3 (errors/security/recovery)**: Trust revocation on `start`/`reconnect`/`reload`; `/plan` blocks model `activate` and MCP tools; `-p` denies model `activate` without `--yes` and allows with `--yes` (unless `--plan`); anti-rug-pull revokes `"always"` AND `autoApprove` on mid-session schema drift; invalid tool schema dropped safely without breaking server; concurrency limit fail-fast; timeout/cancel sends `notifications/cancelled`, reports uncertain outcome, never replays; malformed reply closes transport; corrupt `mcp-state.json` fails safe; secrets never appear in `inspect`/`doctor`/errors/structured output.
- **L4 (real-world edges & 0-vs-20 benchmark)**: 0 vs 20 configured local TypeScript fake stdio servers, then 1 selected — asserts process starts (`0 -> 0 -> 1`), schema bytes sent (`0 -> O(1) meta-tool only -> 1 server`), first-use latency, memory, idle cleanup without interrupting in-flight calls (and eager server staying connected), and clean exit with zero orphan PIDs.
- **Holdouts (outside implementation branch)**: Independent black-box holdout suite testing edge races (idle timer vs in-flight call boundary, concurrent `start` coalescing, `reload` during active config drift, rug-pull on `autoApprove`, `-p --mcp` + `--plan` + `--yes` interactions, NDJSON structured secret redaction).
- **Merge gates**: `bun run verify:fast`, `bun run format:check`, 3 consecutive clean `bun test` runs, passing holdouts, mutation checks catching all non-equivalent mutants, isolated worktree review (max 3 fix rounds; escalate via `/grill-me` if unresolved), green CI, and published Pass evidence.
