# Plan: Separate Local Processing, Persistence, and Provider Disclosure (#99)

## 1. Goal

Enforce strict separation across three independent privacy planes in XLR — **local processing**, **local persistence**, and **provider disclosure** — across both interactive and headless print (`-p`) sessions, covering built-in tools, MCP servers, plugins, subagents, retries, compaction, resume, and provider/endpoint/model switches.

A grant to read or analyze a restricted file locally MUST NOT implicitly grant permission to persist it to disk or disclose it to an LLM provider or external destination.

## 2. Scope & Core Invariants

- **Stack**: 100% TypeScript on Bun, zero new runtime dependencies.
- **Normal coding sessions**: Sessions without `privacyMode`, restricted rules, or restricted data continue working normally without extra friction.
- **Three independent grants (default `deny` for restricted data)**:
  1. `processing`: permission to read/analyze restricted data locally.
  2. `persistence`: permission to persist **safe metadata only** (never raw restricted content or markers, never persisted grants).
  3. `disclosure`: permission to send bounded, sanitized summaries/results to **one exact destination fingerprint** for the current session only.
- **Destination Identity (`DestinationFingerprint`)**:
  - Canonical tuple: `(profileId | "env", protocol, normalizedOriginAndBasePath, model)`.
  - Session-scoped in RAM only; **never persisted** and **never restored on `/resume`**.
  - Loopback/local-looking endpoints (`localhost`, `127.0.0.1`, `::1`) are **never** automatically treated as isolated or approved.
  - Rechecked immediately before **every** outbound request: main turns, transport retries, reactive retries (`overflow`/`reasoning`), compaction (auto and `/compact`), `/resume`, `/tree`, and subagents.
- **Destination Switch (No Silent Replay)**:
  - Switching profile, endpoint, protocol, or model while a session is tainted with restricted data MUST NOT replay restricted history to the new destination.
  - Interactive mode offers only `[Clean session / Cancel switch]`; there is no re-grant path to replay old restricted history to destination B.
- **Fail Closed**:
  - Unknown classification or unknown destination for restricted/protected flows fails closed.
  - Project config (`<cwd>/.xlr/privacy.json`) may ONLY tighten rules; it can never weaken global `~/.xlr/privacy.json` or grant any permission.
- **In-RAM Path Aliasing (Filename Marker Protection)**:
  - Restricted file paths/filenames are replaced with ephemeral in-RAM aliases (`restricted://doc-1`, `restricted://doc-2`, ...) before entering `messages`, logs, session history, tool results, errors, or outbound payloads.
  - Local tools resolve aliases back to real paths ONLY inside local execution after verifying `processing` grant + canonical realpath inside `cwd` + outside `protectedPaths`.
  - Aliasing never grants permission. If a user prompt contains an unsafe/unresolvable restricted path reference, sending is blocked (`PRIVACY_PROMPT_BLOCKED`) and the user is instructed to use local attach (`/privacy attach <path>`).
- **Bounded Structured Results & Safe Error Codes**:
  - Raw restricted data is blocked from leaving to any provider by default; only bounded, sanitized structured summaries (allowlist/denylist column filtering stripping PII such as `operator`, row/byte caps, aliased paths) may be disclosed to an approved destination.
  - Safe structured error codes apply globally to **all MCP errors** (process exit, stdio/HTTP transport, JSON-RPC, tool `isError`, timeout, abort) and **all restricted built-in tool errors**. Raw server `stderr` and raw HTTP error bodies MUST NEVER be forwarded to models, persisted artifacts, or `-p` stdout/stderr.
- **Persistence Freeze**:
  - Disk persistence freezes **before** processing the first restricted input when `persistence` is not granted.
  - Pre-restricted history already on disk stays intact; all subsequent writes are suppressed: session JSONL (`src/session.ts`), async appends, live transcript sync (`src/transcript.ts`), spill files (`outputs/`), pre-compaction archives (`archives/`), compaction summaries, subagent transcripts (`subagents/`), tasks mirror (`tasks.json`), memory auto-distillation & `memory` writes, `skill` writes, `/export`, and workspace `edit`/`write` when tainted without `persistence`.
  - **Git snapshots (`captureGitSnapshot`)**: checked before collecting files (including untracked files, even before turn 1). If restricted sources cannot be safely excluded, skip the snapshot and warn clearly about `/undo` restore limitations.
- **Cross-Path Tool & Subagent Parity**:
  - **`bash` (`shell`)**: blocked before execution (even on turn 1) whenever `privacyMode`, `tainted`, or restricted path rules exist in the session/policy.
  - **`web` (`fetch`/`search`) & uncontrollable plugins**: blocked whenever `privacyMode`, `tainted`, or restricted path rules exist; plugin declarations or project trust never grant privacy permissions.
  - **HTTP MCP**: requires an explicit destination grant for that normalized HTTP MCP endpoint when privacy/restricted controls apply.
  - **Tool schemas (`src/agent.ts`)**: tool schemas of restricted or unapproved MCP servers MUST NOT be included in outbound provider requests.
  - **Subagents (`research`/`worker`)**: inherit parent privacy controller & destination constraints; cannot widen grants; recheck actual target `(profile, protocol, endpoint, model)` including subagent model overrides (`args.model`, `SUBAGENT_MODEL`); apply identical input/output/error/persistence boundaries and sanitize the summary returned to the parent.
- **Headless Print Mode (`-p`) & `--config`**:
  - Fail closed by default; grants are supplied ONLY via explicit per-run CLI flags (`--privacy`, `--allow-local-processing`, `--allow-disclosure <dest>`, `--allow-persistence`, `--allow-http-mcp <endpoint>`, `--attach <path>`).
  - Static policy files never auto-grant permissions in `-p`.
  - Safe denial messages never echo restricted markers to `stdout` or `stderr`.

## 3. Exact Contract & Interfaces

### 3.1 `src/privacy.ts` (New Core Module)

```ts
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
  constructor(code: PrivacySafeErrorCode, message: string, details?: SafeErrorDetails);
}
```

Required exports from `src/privacy.ts`:
- `DEFAULT_DENIED_FIELDS`: includes `"operator"`, `"operator_name"`, `"operator_id"`, `"email"`, `"phone"`, `"ssn"`, `"patient"`, `"employee"`, `"user_name"`, `"full_name"`.
- `privacyPolicyPath(home?: string): string` -> `join(home ?? homedir(), ".xlr", "privacy.json")`
- `projectPrivacyPolicyPath(cwd: string): string` -> `join(cwd, ".xlr", "privacy.json")`
- `normalizeEndpoint(rawUrl: string): { endpoint: string; isLoopback: boolean } | undefined`
- `computeDestinationFingerprint(cfg: { baseUrl?: string; protocol?: string; model?: string }, opts?: { mode?: "profile" | "env"; profileName?: string }): DestinationFingerprint | undefined`
- `loadPrivacyPolicy(cwd: string, opts?: { home?: string; forcePrivacyMode?: boolean }): Promise<{ policy: PrivacyPolicy; warnings: string[] }>`
- `isPrivacySafeError(err: unknown): err is PrivacySafeError`
- `formatSafeErrorForModel(err: unknown, fallbackCode?: PrivacySafeErrorCode): string`
- `toSafeErrorPayload(err: unknown, fallbackCode?: PrivacySafeErrorCode): { code: PrivacySafeErrorCode; message: string; details?: SafeErrorDetails }`
- `sanitizeStructuredData(input: unknown, policy: StructuredSummaryPolicy, opts?: { scrubText?: (s: string) => string }): { text: string; structured: Record<string, unknown> }`
- `createPrivacyController(opts: { cwd: string; policy: PrivacyPolicy; protectedPaths?: readonly string[] }): PrivacyController`

`PrivacyController` required methods:
- `policy(): PrivacyPolicy`
- `isPrivacyMode(): boolean`
- `setPrivacyMode(enabled: boolean): { ok: boolean; message: string }` (refuses disabling when `tainted` or global policy forces `privacyMode`)
- `isTainted(): boolean`
- `isPersistenceFrozen(): boolean`
- `hasRestrictedRules(): boolean`
- `hasRestrictedPathRules(): boolean`
- `isGuarded(): boolean` (`isPrivacyMode() || isTainted() || hasRestrictedPathRules()`)
- `grants(): { processing: boolean; persistence: boolean; disclosureDestinationId?: string; disclosureDestinationHash?: string; httpMcpDestinations: string[] }`
- `boundDestinationId(): string | undefined`
- `grantProcessing(): void`
- `grantPersistence(): void`
- `grantDisclosure(dest: DestinationFingerprint): void`
- `grantHttpMcpDestination(rawEndpoint: string): boolean`
- `revoke(kind?: PrivacyGrantKind | "all"): void`
- `freezePersistenceBeforeRestricted(): void`
- `classifyPath(targetPath: string, cwd?: string): DataClassification`
- `classifyMcpServer(serverName: string): DataClassification`
- `canUseShell(): { allowed: true } | { allowed: false; code: PrivacySafeErrorCode; message: string }`
- `canUseWeb(): { allowed: true } | { allowed: false; code: PrivacySafeErrorCode; message: string }`
- `canUsePlugin(toolName: string): { allowed: true } | { allowed: false; code: PrivacySafeErrorCode; message: string }`
- `canPersist(kind: "session" | "transcript" | "spill" | "archive" | "summary" | "memory" | "subagent" | "tasks" | "export" | "skill" | "workspace_write"): boolean`
- `canCaptureGitSnapshot(cwd?: string): Promise<{ allowed: true } | { allowed: false; code: PrivacySafeErrorCode; message: string }>`
- `attachLocalPath(rawPath: string, cwd?: string): { ok: true; alias: string } | { ok: false; code: PrivacySafeErrorCode; message: string }`
- `aliasForPath(realPath: string): string`
- `isAlias(value: string): boolean`
- `resolveLocalAlias(aliasOrPath: string, opts?: { cwd?: string; requireProcessingGrant?: boolean }): { ok: true; realPath: string; alias?: string; restricted: boolean } | { ok: false; code: PrivacySafeErrorCode; message: string }`
- `sanitizeUserPrompt(text: string, cwd?: string): { ok: true; text: string; touchedRestricted: boolean; aliases: string[] } | { ok: false; code: PrivacySafeErrorCode; message: string }`
- `checkBeforeSend(dest: DestinationFingerprint | undefined, opts?: { purpose?: "turn" | "retry" | "compact" | "resume" | "subagent" }): { allowed: true } | { allowed: false; code: PrivacySafeErrorCode; message: string }`
- `checkDestinationSwitch(nextDest: DestinationFingerprint | undefined): { allowed: true } | { allowed: false; requiresCleanSession: true; code: PrivacySafeErrorCode; message: string }`
- `canExposeMcpServer(serverName: string, dest: DestinationFingerprint | undefined): boolean`
- `canCallHttpMcp(serverName: string, rawUrl: string): { allowed: true } | { allowed: false; code: PrivacySafeErrorCode; message: string }`
- `sanitizeRestrictedOutput(input: unknown, opts?: { alias?: string; source?: string }): { text: string; structured: Record<string, unknown> }`
- `scrubText(text: string): string`
- `markResumedRestricted(meta: SessionPrivacyMetadata): void`
- `resetForCleanSession(): void`
- `safePersistenceMetadata(): SessionPrivacyMetadata | undefined`
- `statusSummary(): { privacyMode: boolean; tainted: boolean; persistenceFrozen: boolean; grants: { processing: boolean; persistence: boolean; disclosureDestinationId?: string; disclosureDestinationHash?: string; httpMcpCount: number }; boundDestinationId?: string; aliasCount: number; restrictedPathRuleCount: number; restrictedMcpCount: number }`

### 3.2 MCP Safe Errors & Privacy Integration (`src/mcp.ts`)
- Remove raw `stderr` tail (400 chars) from `exitError` and raw HTTP response bodies (300 / 200 chars) from `tools/call` and `activate` errors.
- Map all MCP errors to `PrivacySafeError` with safe codes (`MCP_PROCESS_EXITED`, `MCP_HTTP_ERROR`, `MCP_INVALID_JSON`, `MCP_RPC_ERROR`, `MCP_TOOL_ERROR`, `MCP_TIMEOUT`, `MCP_ABORTED`, `MCP_TRANSPORT_ERROR`) and safe metadata fields only (e.g., `server`, `tool`, `status`, `exitCode`, `rpcCode`, `reason`).
- Accept optional `privacy?: PrivacyController` and `getDestination?: () => DestinationFingerprint | undefined` in `createMcpManager` / `connectMcpServers`:
  - `tools()` omits tools from servers where `privacy.canExposeMcpServer(serverName, getDestination?.())` is `false`.
  - `catalog()` omits descriptions for restricted/unknown servers.
  - Before calling any restricted/unknown MCP tool: verify classification (unknown fails closed `PRIVACY_CLASSIFICATION_UNKNOWN`), freeze persistence if needed (`freezePersistenceBeforeRestricted()`), verify `processing` grant (`PRIVACY_PROCESSING_DENIED`), verify HTTP MCP destination grant if transport is `"http"`, and sanitize result via `privacy.sanitizeRestrictedOutput(...)` + verify disclosure grant before returning structured summary.
  - `autoApprove` MUST NEVER bypass privacy checks.

### 3.3 Session, Transcript & System Prompt (`src/session.ts`, `src/transcript.ts`, `src/prompt.ts`)
- `SessionEntry` (`session` header and optional `privacy` entry) supports optional `privacy?: SessionPrivacyMetadata`.
- `buildSessionContext` extracts latest `privacy` metadata so `/resume` can call `privacy.markResumedRestricted(meta)` without restoring any grants.
- `captureGitSnapshot` accepts optional `shouldSkip?: () => Promise<{ allowed: boolean; message?: string }>` (or checks privacy controller before running `git add -A` / `git write-tree`); returns `{ skipped: true, reason }` or `undefined` with warning callback when restricted files cannot be excluded.
- `buildSystem` accepts optional `privacy?: { active?: boolean; hideLivePaths?: boolean; allowedMcpNames?: ReadonlySet<string> }` so restricted/unapproved MCP server metadata is excluded from the system prompt.

### 3.4 Agent, Runtime, Provider & Subagents (`src/agent.ts`, `src/runtime.ts`, `src/provider.ts`, `src/subagent.ts`)
- `extraProtectedPaths` includes `privacyPolicyPath(home)` and `projectPrivacyPolicyPath(cwd)`.
- `createAgent` accepts optional `privacy?: PrivacyController` and `getDestination?: () => DestinationFingerprint | undefined`:
  - Filters outgoing tool schemas (`refreshTools` / pre-send) to exclude restricted/unapproved MCP tools and blocked tools (`shell`, `web`, plugins when guarded).
  - Runs `privacy.sanitizeUserPrompt()` BEFORE adding user message or persisting.
  - Runs `privacy.checkBeforeSend(getDestination?.(), { purpose })` immediately before EVERY `provider(...)` call (initial turn, retries, `onModelError` recovery).
  - In tool execution: checks built-in/plugin/MCP privacy gates BEFORE execution and BEFORE approval prompts; freezes persistence before restricted input; converts restricted/MCP errors via `formatSafeErrorForModel()`.
  - Never calls `spillOutput` when `privacy && !privacy.canPersist("spill")`.
- `createProvider` accepts optional `beforeSend?: (purpose: "turn" | "retry") => void` so even low-level transport retries in `openSse()` recheck the active destination & disclosure grant before every retry attempt.
- `createSessionRuntime`:
  - Gates `onMessage`, `TranscriptSync`/`TranscriptWriter`, `archiveMessages`, `spillOutput`, `commitCompaction`, `distillMemoryFromSummary`, `writeTasksMirror`, and `runSubagent` transcript writes on `privacy.canPersist(...)`.
  - Rechecks `privacy.checkBeforeSend(dest, { purpose: "compact" })` before calling `compactMessages`.
  - Omits `<session>.live/transcript.json` path from the ephemeral context meter when `privacy.isGuarded()`.
- `runSubagent`:
  - Computes child's actual `DestinationFingerprint` (with child `model`) and runs `privacy.checkBeforeSend(childDest, { purpose: "subagent" })` — fails closed (`PRIVACY_SUBAGENT_MISMATCH` / `PRIVACY_DISCLOSURE_DENIED`) if model differs or unapproved.
  - Propagates `privacy` controller to child `createAgent`, skips writing `.live/subagents/<id>.json` when `!privacy.canPersist("subagent")`, and scrubs/sanitizes the summary returned to the parent.

### 3.5 Built-in Tools & Plugins (`src/tools/*`, `src/plugins.ts`)
- `ToolCtx` adds optional `privacy?: PrivacyController`.
- `shell`: checks `privacy.canUseShell()` before running; throws `PrivacySafeError("PRIVACY_BASH_BLOCKED", ...)`.
- `web`: checks `privacy.canUseWeb()` before running; throws `PrivacySafeError("PRIVACY_WEB_BLOCKED", ...)`.
- `plugins`: tool wrapper checks `privacy.canUsePlugin(tool.name)` before running; throws `PrivacySafeError("PRIVACY_PLUGIN_BLOCKED", ...)`.
- `read`:
  - Resolves alias or classifies path via `privacy`.
  - For restricted files: freezes persistence before reading, requires `processing` grant (`PRIVACY_PROCESSING_DENIED`), resolves real path inside `cwd`, reads locally, and returns bounded sanitized structured summary (`privacy.sanitizeRestrictedOutput(...)`) with alias instead of real filename. Never echoes real restricted path in errors.
- `glob` & `search`:
  - Exclude or alias restricted paths so raw restricted filenames and restricted file contents never leak in results or errors.
- `edit` & `write`:
  - Block modifying restricted paths without `processing` + `persistence`, and block workspace writes when `tainted && !privacy.canPersist("workspace_write")`.
- `memory` & `skill`:
  - Block `save`/`delete` when `!privacy.canPersist("memory" | "skill")`.

### 3.6 Interactive Commands, Main App & Print Mode (`src/commands.ts`, `src/index.ts`, `src/print.ts`)
- `/privacy` command suite: `status`, `on`, `off`, `attach <path>`, `grant <processing|persistence|disclosure>`, `revoke [kind|all]`.
- `/providers use`, `/providers edit` (active), `/model`: check `privacy.checkDestinationSwitch(nextDest)` before mutating `cfg`. If blocked, prompt `[Clean session / Cancel]`; on Clean session, clear messages/session and call `privacy.resetForCleanSession()`; on Cancel, keep current provider/model untouched.
- `/resume` and `/tree`: if resumed session carries restricted metadata, call `privacy.markResumedRestricted(meta)` (never restoring grants) and warn user that destination re-verification & new grants are required before sending.
- `/export`: blocked when `!privacy.canPersist("export")`.
- Print mode (`-p`):
  - Add flags: `--privacy`, `--allow-local-processing`, `--allow-disclosure <dest>`, `--allow-persistence`, `--allow-http-mcp <endpoint>`, `--attach <path>`.
  - Apply grants ONLY when explicitly passed on CLI AND `<dest>` matches actual `DestinationFingerprint.id` or `DestinationFingerprint.hash`.
  - Scrub any known restricted aliases/paths from `-p` stdout/stderr and NDJSON events; never print forbidden markers on success, error, or denial.

## 4. Test Plan (`test/data-privacy.test.ts`)

All tests run 100% offline with local fake HTTP servers (Fake Provider A, Fake Provider B), fake stdio/HTTP MCP servers, temporary `HOME` and workspace, and zero real credentials or paid calls.

Unique synthetic markers injected across test fixtures:
- Filename marker: `MARKER_FILENAME_99_ALPHA`
- Operator column PII marker: `MARKER_OPERATOR_99_BRAVO`
- Raw restricted payload marker: `MARKER_RAW_RESULT_99_CHARLIE`
- Approved summary value: `SUMMARY_SAFE_99_DELTA` (e.g., numeric count / status / safe column)
- Simulated MCP stderr / HTTP error body marker: `MARKER_STDERR_99_ECHO`, `MARKER_HTTP_ERR_99_FOXTROT`

Levels:
- **L1 (Contract)**:
  - Three separate grants (`processing`, `persistence`, `disclosure`) independent; granting `processing` alone denies disclosure and persistence.
  - Approved summary with `processing` + `disclosure` for Provider A succeeds (`SUMMARY_SAFE_99_DELTA` reaches A), while zero forbidden markers (`MARKER_FILENAME_99_ALPHA`, `MARKER_OPERATOR_99_BRAVO`, `MARKER_RAW_RESULT_99_CHARLIE`) appear in requests to A or on disk.
  - Destination fingerprint includes `(profileId|"env", protocol, endpoint, model)`; loopback URL is NOT automatically trusted; changing `model` on same endpoint invalidates grant.
  - Project `.xlr/privacy.json` can tighten rules, cannot weaken global policy or grant permissions.
  - Normal (non-restricted) coding session continues working without privacy interference.
- **L2 (Format & Framing)**:
  - In-RAM path aliasing (`restricted://doc-1`) across user prompt, `glob`, `search`, `read`, and MCP arguments/results; real filename marker never enters `messages`, outbound requests, or `-p` JSON/text output.
  - Bounded structured summary strips denied columns (`operator`), respects allowlist and row/byte limits.
  - MCP tool schemas of restricted/unapproved servers are omitted from outbound provider requests.
  - Safe structured error codes on MCP process exit (`stderr`), HTTP non-2xx body, JSON-RPC error, tool `isError`, timeout, and cancellation — zero `MARKER_STDERR_99_ECHO` / `MARKER_HTTP_ERR_99_FOXTROT` in model payloads, artifacts, or `-p` stdout/stderr.
- **L3 (Errors & Recovery)**:
  - Unknown classification (unclassified MCP server in privacy mode) and unknown destination fail closed.
  - Switching from Provider A to Provider B (profile, endpoint, or model) blocks replay (`PRIVACY_REPLAY_BLOCKED`), offers clean session, sends **zero** restricted requests to Provider B; clean session works on Provider B with zero prior markers.
  - Recheck enforced on transport retry, reactive overflow/reasoning retry, compaction (`/compact` and auto-compaction), and `/resume` (grants never restored on resume).
  - Cancellation (`AbortSignal`) mid-tool or mid-request produces zero leaked markers in tool results, artifacts, or follow-up requests.
  - Persistence freeze across session JSONL, live transcript, spill files, archives, compaction summaries, memory distillation, `/export`, `memory save`, `skill save`, and `captureGitSnapshot` skip.
- **L4 (Real-World Edges)**:
  - Built-in cross-path parity: `bash` blocked even on turn 1 when restricted rules exist; `web` and plugins blocked; HTTP MCP requires destination grant; `autoApprove` never bypasses privacy policy.
  - Subagent (`research`/`worker`) inherits parent privacy policy, fails closed when child model differs from approved destination, writes zero subagent transcript files when persistence is denied.
  - Print mode (`-p`) and `--config` end-to-end: fail closed without CLI flags; succeeds for approved summary with explicit `--allow-local-processing --allow-disclosure <dest>`; zero forbidden markers in Provider A requests, Provider B requests, disk artifacts, stdout, and stderr across success, error, cancellation, and switching.
