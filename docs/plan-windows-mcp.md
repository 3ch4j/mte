# Plan: Windows MCP Process-Tree Cleanup & Isolation Parity (#100)

## 1. Goal

Verify and harden Windows stdio MCP process-tree cleanup in `mte` — including abrupt parent exit, hung children, and lingering grandchildren holding file locks or inherited stdio pipes — using a Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) with a trusted MTE-owned Bun trampoline shim, while keeping default core install strictly **Bun + Git** (zero new dependencies, no native binaries) and preserving `#98`'s fail-closed isolation boundaries.

## 2. Scope & Boundaries

- **Base branch**: `main` (`10b0eef`, includes `#97` MCP lifecycle and `#98` cross-tool safeguards & `HostIsolationProbe`).
- **In scope (`test/100-windows-mcp`)**:
  - Leaf Win32 Job Object & trusted Bun shim module (`src/win-job.ts`, `src/win-job-shim.ts`) used by `createStdioTransport` in `src/mcp.ts` on `process.platform === "win32"`.
  - Complete removal of the PID-only `taskkill /T /F /PID` fallback in `src/mcp.ts`.
  - Async Windows stdio startup handshake (`READY` -> verify identity + `AssignProcessToJobObject` + `IsProcessInJob` -> `GO` -> `SPAWNED`) with strict fail-closed cleanup and secret masking on any failure, EOF before `GO`, abort, or timeout.
  - Idempotent Windows `close()` sequence: close `stdin`, wait bounded grace window, tear down the Job Object (`TerminateJobObject` + bounded wait for `ActiveProcesses === 0` before `CloseHandle`) **even if the direct child already exited**.
  - Unexpected fatal server exit triggers idempotent transport cleanup so orphaned grandchildren are not left alive while `mte` keeps running.
  - Preserve POSIX (`linux`/`darwin`) stdio behavior and all `#98` policy/isolation rules (`src/policy.ts` untouched).
  - Baseline measurement on `windows-latest` CI (Bun 1.4.4) before replacing the legacy cleanup path, followed by Job Object verification and before/after evidence in `docs/evidence/`.
  - Windows-native and cross-platform black-box tests (`L1`–`L4`) registered in `test/platform-manifest.json`, plus holdouts outside the implementation branch.
- **Out of scope**:
  - Built-in `shell` tool (`src/tools/shell.ts`) — stays unchanged in `#100`.
  - OS sandboxing (`fs_sandbox`, `net_sandbox`, `device_sandbox`, `com_confined`) — a Job Object is strictly lifecycle supervision, **never** access control.
  - Native compiled helpers or new runtime dependencies.
  - Real hardware, vendor apps, or admin privileges in tests.

## 3. Exact Contract & Interfaces

### 3.1 Win32 Job Object & Trusted Shim (`src/win-job.ts`, `src/win-job-shim.ts`)

```ts
export type WindowsJobHandle = {
  activeProcesses(): number;
  terminate(exitCode?: number): void;
  close(opts?: { waitMs?: number }): Promise<void>;
  closeSync(): void;
  readonly closed: boolean;
};

export type WindowsJobBackend = {
  createJob(): bigint;
  assignAndVerify(job: bigint, pid: number, opts?: { isStillAlive?: () => boolean }): void;
  queryActiveProcesses(job: bigint): number;
  terminateJob(job: bigint, exitCode: number): void;
  closeHandle(handle: bigint): void;
};

export type WindowsSupervisedSpawnOpts = {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  serverName: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maskFn?: (text: string) => string;
  backend?: WindowsJobBackend;
  shimPath?: string;
  bunPath?: string;
  force?: boolean;
};

export type WindowsSupervisedProcess = {
  proc: Bun.PipedSubprocess;
  job: WindowsJobHandle;
  closeTree(opts?: { graceMs?: number; terminateWaitMs?: number }): Promise<void>;
};

export function createKernel32JobBackend(): WindowsJobBackend;
export function buildShimEnv(parentEnv: Record<string, string | undefined>): Record<string, string>;
export function launchWindowsSupervisedStdio(opts: WindowsSupervisedSpawnOpts): Promise<WindowsSupervisedProcess>;
```

- **Win32 `kernel32.dll` FFI (`createKernel32JobBackend`)**:
  - Lazy-loaded via `bun:ffi` ONLY when invoked on `win32` (never loaded on Linux/macOS).
  - `CreateJobObjectW(sa, null)`: `SECURITY_ATTRIBUTES` has `bInheritHandle = 0` (non-inheritable; parent holds sole ownership of the handle).
  - `SetInformationJobObject(job, JobObjectExtendedLimitInformation = 9, info, size)`: sets `LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`0x2000`) ONLY — MUST NOT set `JOB_OBJECT_LIMIT_BREAKAWAY_OK` (`0x0800`) or `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK` (`0x1000`).
  - `assignAndVerify(job, pid, opts)`:
    - Checks `opts?.isStillAlive?.() !== false` before opening the handle.
    - Opens process with `OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid)` (`bInheritHandle = false`).
    - Verifies `GetExitCodeProcess(hProc)` returns `STILL_ACTIVE` (`259`) and `opts?.isStillAlive?.() !== false` after `OpenProcess` (preventing PID-reuse assignment).
    - Calls `AssignProcessToJobObject(job, hProc)` and verifies `IsProcessInJob(hProc, job, &inJob)` returns `true` with `inJob !== 0`.
    - Always closes `hProc` in `finally` so only the Job handle remains open.
  - `queryActiveProcesses(job)`: calls `QueryInformationJobObject(job, JobObjectBasicAccountingInformation = 1, ...)` and reads `ActiveProcesses` (DWORD at x64 offset 40).
  - `terminateJob(job, exitCode)`: calls `TerminateJobObject(job, exitCode)`.
  - `closeHandle(handle)`: calls `CloseHandle(handle)`.
  - Win32 ABI types: use `FFIType.u64` for all `HANDLE` arguments/returns and `FFIType.i32` for all Win32 `BOOL` arguments/returns (`!== 0`).
- **Trusted Shim (`src/win-job-shim.ts`)**:
  - Resolved strictly from MTE's own directory (`fileURLToPath(new URL("./win-job-shim.ts", import.meta.url))`), never relative to workspace `cwd`.
  - Spawned via `spawnExactEnv` (`src/tools/guard.ts`) using `process.execPath` with `--no-env-file`, `--config=<empty-temp-bunfig>` (using `=` form because space-separated `--config <path>` skips the entrypoint on Bun 1.4.x; temp dir cleaned immediately after `READY`), neutral `cwd` (MTE's shim dir, not workspace `cwd`), and minimal `buildShimEnv(process.env)` (strips `BUN_OPTIONS` and all secrets; never passes `config.env` or target args on the shim command line).
  - Uses a control channel completely separate from `stdin`/`stdout`/`stderr` (`Bun.spawn({ ipc })` on Bun 1.4.4, or named-pipe fallback if Windows CI spike uncovers an IPC quirk).
  - Protocol:
    1. Shim starts, performs no spawning, sends `{ type: "ready", pid: process.pid }`.
    2. Parent verifies `pid === proc.pid`, runs `assignAndVerify(job, proc.pid, { isStillAlive: () => proc.exitCode === null })`.
    3. Only after `assignAndVerify` succeeds, parent sends `{ type: "go", command, args, cwd, env }`.
    4. Shim spawns `[command, ...args]` with `{ cwd, env, stdin: "inherit", stdout: "inherit", stderr: "inherit" }`, sends `{ type: "spawned", pid: child.pid }` (or `{ type: "spawn_error", message }`), disconnects/closes the control channel, waits for `child.exited`, and exits with `child.exitCode ?? 1`.
  - Unicode/spaces preservation: `command`, `args`, `cwd`, and `env` travel as UTF-8 JSON over the control channel and pass directly to `Bun.spawn` (`CreateProcessW` argv array), avoiding shell quoting issues.

### 3.2 `src/mcp.ts` Integration

- `McpManagerOpts` and `McpConnectOpts` accept optional test seams:
  - `winJobBackend?: WindowsJobBackend`
  - `forceWindowsJob?: boolean`
- `createStdioTransport` becomes `async` (`Promise<InternalTransport>`) and receives connect `timeoutMs` and `signal`:
  - On `win32` (or when `forceWindowsJob === true`): launches via `launchWindowsSupervisedStdio(...)`.
  - On POSIX (`!win32 && !forceWindowsJob`): preserves existing `Bun.spawn(..., { detached: true })` + `process.kill(-pid, sig)` behavior unchanged.
  - Deletes the PID-only `taskkill /T /F /PID` fallback completely.
- **Fail-closed setup**: Any Job creation/assignment/verification failure, EOF before `GO`, `spawn_error`, abort, or timeout kills the shim via Job or `proc.kill()` handle (never PID-only `taskkill`), closes the Job handle, and throws a masked error (`maskSecrets`).
- **Idempotent `close()` on Windows**:
  1. Memoize `closePromise`; reject pending RPCs; mark `closed = true`.
  2. Call `supervised.closeTree({ graceMs: 300, terminateWaitMs: 1500 })`:
     - End `proc.stdin` (EOF).
     - Wait up to `graceMs` for `proc.exited` AND `job.activeProcesses() === 0`.
     - Even if `proc.exitCode !== null`, check `job.activeProcesses()`; if `> 0`, call `job.terminate(1)` and poll until `activeProcesses() === 0` (bounded by `terminateWaitMs`), then close the Job handle idempotently (`jobHandle = 0n` before `CloseHandle`).
  3. Cancel `outReader`/`errReader` and drain `pumpOut`/`pumpErr` (bounded).
- **Fatal exit cleanup**: When `proc.exited` fires unexpectedly (`!closed`), trigger `void close()` so orphaned grandchildren are killed rather than lingering while `mte` stays alive.
- **Request cancellation vs server termination**: Single `tools/call` timeout/abort sends `notifications/cancelled`, settles with the uncertain-outcome error, and keeps the server & Job Object alive.

## 4. Security, Races, Restrictions & Edge Cases

- **Lifecycle vs Access Control**: Job Object is NOT added to `ISOLATION_LEVELS` and does NOT change `createDefaultHostIsolationProbe()`. On Windows, `fs_sandbox`, `net_sandbox`, `device_sandbox`, and `com_confined` remain `enforced: false`; restricted launches continue to fail closed without unsandboxed fallback.
- **Honest race & restriction documentation**:
  - Target server & its grandchildren spawn only after `IsProcessInJob` succeeds, closing the target post-spawn race in design; we do not claim "zero-race" until verified empirically on Windows CI.
  - Remaining boundaries documented honestly: shim failure/EOF before `GO` (handled fail-closed), restrictive outer Job Objects blocking nested jobs (handled fail-closed — launch refused), and the fundamental Windows boundary that a Job Object does not confine already-running external COM applications, network sockets, files, or hardware devices.
- **Secret hygiene**: Setup/runtime errors, shim spawn errors, and stderr tails pass through `maskSecrets`; shim never receives `config.env` on CLI or process env before `GO`.
- **Unrelated processes**: Zero PID-based external `taskkill` calls exist; cleanup only acts on handles/Job Objects owned by `mte`.

## 5. Affected Files

- **Slice A (`pi` / DeepSeek)**:
  - `src/win-job.ts`
  - `src/win-job-shim.ts`
- **Slice B (`opencode` / DeepSeek)**:
  - `src/mcp.ts`
- **Coordinator-owned**:
  - `src/tools/guard.ts` (`spawnExactEnv` helper preserving centralized spawn invariant)
  - `docs/plan-windows-mcp.md` (this file)
  - `test/windows-mcp-cleanup.test.ts` (public L1–L4 tests)
  - `test/platform-manifest.json` (register new tests)
  - `docs/evidence/` (Windows CI baseline vs Job Object comparison & Pass evidence)
  - Independent holdouts kept outside the implementation branch

## 6. Windows CI Spikes & Test Plan

- **Spikes on `windows-latest` (Bun 1.4.4)**:
  1. Confirm exact flags preventing workspace/home `bunfig.toml` preload in shim.
  2. Confirm `Bun.spawn({ ipc })` + `stdin/stdout/stderr: "pipe"` + clean `disconnect()` (or switch to named-pipe control channel if needed).
  3. Confirm x64 Win32 struct offsets (`SECURITY_ATTRIBUTES`, `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`, `JOBOBJECT_BASIC_ACCOUNTING_INFORMATION`) and nested Job Object support on GitHub Actions `windows-latest`.
- **Two-beat Windows CI verification**:
  - **Beat 1**: Run baseline measurement test on `windows-latest` against pre-Job-Object `createStdioTransport` to capture real Windows orphan/lock behavior.
  - **Beat 2**: Integrate Slices A + B, delete `taskkill` fallback, verify all L1–L4 tests pass across Linux, macOS, and Windows (3 clean local runs, holdouts, mutation checks, isolated review, green CI).
- **Test Levels (`test/windows-mcp-cleanup.test.ts`)**:
  - **L1 (contract)**: Windows Job Object normal close (child exits first while grandchild holds temp file lock & inherited pipe -> both PIDs dead & lock released), request cancellation vs server termination (`notifications/cancelled` keeps server & grandchild alive for subsequent call), reconnect cleans old tree and launches fresh Job, isolation parity (`com_confined`/`fs_sandbox`/`device_sandbox` still denied fail-closed).
  - **L2 (format/framing)**: Unicode & space-containing paths/argv/cwd passed cleanly through shim without corruption; control channel keeps MCP JSON-RPC stdout/stdin framing clean.
  - **L3 (errors/security/recovery)**: Job creation/assignment/`IsProcessInJob` failure fails closed with masked error and zero PID-only fallback; EOF before `GO`, abort, connect timeout, and `spawn_error` clean up and mask secrets; idempotent concurrent/repeated `close()`; shim strips `BUN_OPTIONS`/secrets and resists workspace `.env`/`bunfig.toml` preload; unexpected server crash cleans up grandchild.
  - **L4 (real-world edges)**: Hung child (ignores stdin EOF -> killed after grace & lock released), **abrupt parent exit** (parent harness killed with `SIGKILL`/`TerminateProcess` -> `KILL_ON_JOB_CLOSE` kills shim + server + immediately-spawned grandchild and releases file lock), and **unrelated bystander process survival** verified across all cleanup/crash scenarios.
