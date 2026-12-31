# Issue #100 Windows MCP Process-Tree Cleanup Evidence (PR #107)

## 1. Baseline Measurement (Beat 1 — Pre-Job-Object `taskkill` Path on `windows-latest`, Bun 1.4.4)

- **PR**: #107 (`test/100-windows-mcp`)
- **Baseline CI runs on `windows-latest` (Bun 1.4.4)**:
  - Beat 1 (`b4ed921`): Run `52980050452` — `Test (windows-latest)` job `164036844733`
  - Beat 1b (`07b8d14`): Run `52981512033` — `Test (windows-latest)` job `164041666492` (all 9 checks passed)
- **Measured findings on existing path**:
  - Non-detached Bun child + grandchild:
    - `[BASELINE hung_child] {"serverAlive":false,"grandchildAlive":false,"lockReleased":true}`
    - `[BASELINE abrupt_parent_exit] {"exitCode":137,"lockHeldBefore":true,"serverAlive":false,"grandchildAlive":false,"lockReleased":true,"bystanderAlive":true}`
    - `[BASELINE server_crash] {"lockHeldBefore":true,"serverAlive":false,"grandchildAlive":false,"lockReleased":true}`
  - Key measurement takeaway:
    1. External `parentProc.kill("SIGKILL")` from Bun's test runner kills descendants from outside, masking abrupt-exit leaks unless the parent self-terminates via Win32 `TerminateProcess(GetCurrentProcess(), 137)`.
    2. Legacy `src/mcp.ts` relied on `taskkill /T /F /PID <pid>` (PID-only cleanup forbidden by #100 due to PID-reuse risk against unrelated processes) and undocumented implicit Bun runtime spawn behavior rather than an explicit, verified, non-inheritable Win32 Job Object.

## 2. Beat 2 — Explicit Win32 `kernel32.dll` Job Object + Trusted Bun IPC Shim

- **Implementation**:
  - `src/win-job.ts`: Lazy `kernel32.dll` FFI (`FFIType.u64` handles, `FFIType.i32` Win32 `BOOL`, `FFIType.ptr` buffers), non-inheritable `SECURITY_ATTRIBUTES` (`nLength=24`, `bInheritHandle=0`), `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (`0x2000`) ONLY (no `BREAKAWAY_OK` / `SILENT_BREAKAWAY_OK`), `OpenProcess(PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION)` + `GetExitCodeProcess === STILL_ACTIVE` + `AssignProcessToJobObject` + `IsProcessInJob` verification before sending `GO`, `ActiveProcesses` read at x64 offset `40`, fail-closed setup cleanup with secret masking, and idempotent `closeTree()`.
  - `src/win-job-shim.ts`: MTE-root trusted Bun IPC shim (`--no-env-file`, `--config=<empty>`, neutral `cwd`, minimal `buildShimEnv` without `BUN_OPTIONS`/secrets), out-of-band IPC control channel preserving MCP stdio framing and Unicode/spaces argv.
  - `src/mcp.ts`: Async `createStdioTransport` wired to `launchWindowsSupervisedStdio` on `win32`, PID-only `taskkill` fallback completely deleted, unexpected fatal exit triggers idempotent `close()`, POSIX path and `#98` `HostIsolationProbe` / policy boundaries preserved unchanged.
  - `src/tools/guard.ts`: `spawnExactEnv` centralizes exact-env `Bun.spawn` calls per repository invariant (`test/repl.test.ts`).
- **Windows CI Verification (`e0ffaa0`, Run `52984760486`, Bun 1.4.4)**:
  - `win32/L1`: `passed=412 failed=0 skipped=0 (35.002s)`
  - `win32/L2`: `passed=484 failed=0 skipped=0 (41.301s)`
  - `win32/L3`: `passed=588 failed=0 skipped=0 (64.355s)`
  - `win32/L4`: `passed=674 failed=0 skipped=0 (183.355s)`
  - **Total on `windows-latest`: 2,158 pass, 0 fail, 0 skip** — including all 8 native `win32` Job Object tests with `detached: true` grandchildren holding exclusive Win32 file locks (`dwShareMode=0`) and inherited pipes, `TerminateProcess(GetCurrentProcess(), 137)` abrupt parent exit, hung child, unexpected server crash, reconnect, request cancellation vs termination, spaces + Vietnamese/Japanese Unicode paths, bystander survival, and `createKernel32JobBackend()` ABI verification.
  - `linux` (`ubuntu-latest`): **2,196 pass, 0 fail, 0 skip**.
  - `CodeQL`: **pass (0 alerts)**.

## 3. Mutation & Review Audit Trail

| Review Round | Head | Findings | Resolution |
|---|---|---|---|
| Round 1 (`pi` / DeepSeek) | `e1bb1e5` | 1. `FFIType.buffer` rejected by Bun `dlopen` (`invalid ABI type`). 2. FFI backend fail-closed checks untested (mutants survived). | Fixed to `FFIType.ptr` in `KERNEL32_JOB_FFI_SCHEMA`, added `createJobBackendFromSymbols` + L3 fail-closed backend tests + native `createKernel32JobBackend` ABI test (`e0ffaa0`). |
| CodeQL | `e1bb1e5` | 2 useless initial assignments (`active`, `masked`) in `src/win-job.ts`. | Removed useless initializers (`e0ffaa0`). |
| Round 2 (`opencode` / DeepSeek) | `e0ffaa0` | 3 remaining mutation gaps in `test/windows-mcp-cleanup.test.ts`: `OpenProcess` access mask, API failure branches (`CreateJobObjectW`/`OpenProcess`/`GetExitCodeProcess`/`QueryInformationJobObject`/`TerminateJobObject`/`CloseHandle`), and exact `KERNEL32_JOB_FFI_SCHEMA` signature assertion. | Added exact assertions covering every non-equivalent mutant in `src/win-job.ts`. |

## 4. Documented Races, Restrictions & Non-Claims

- Target MCP server and descendants spawn only after `IsProcessInJob` succeeds, preventing target processes from starting before Job assignment; setup races (EOF before `READY`/`GO`, abort, timeout, or restrictive outer Job Objects blocking nested assignment) fail closed without fallback.
- A Job Object is strictly lifecycle supervision and is NOT an `IsolationLevel` in `HostIsolationProbe`. On Windows, `fs_sandbox`, `net_sandbox`, `device_sandbox`, and `com_confined` remain `enforced: false`; restricted launches fail closed without unsandboxed fallback.
