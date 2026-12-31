# Issue #100 Windows MCP Baseline Measurement (Beat 1) vs Job Object (Beat 2)

## Beat 1 — Baseline Measurement of Existing `src/mcp.ts` (`taskkill` Path) on `windows-latest` (Bun 1.4.4)

- **PR**: #107 (`test/100-windows-mcp`)
- **Baseline Runs on GitHub Actions `windows-latest` (Bun 1.4.4)**:
  - **Beat 1 (`b4ed921`)**: Run `52980050452` — `Test (windows-latest)` job `164036844733`
  - **Beat 1b (`07b8d14`)**: Run `52981512033` — `Test (windows-latest)` job `164041666492` (all 9 checks passed)
- **Observed baseline behavior on `windows-latest` (Bun 1.4.4)**:
  - Non-detached child + grandchild (`Bun.spawn` default without `detached: true`):
    - `[BASELINE hung_child] {"serverAlive":false,"grandchildAlive":false,"lockReleased":true}`
    - `[BASELINE abrupt_parent_exit] {"exitCode":137,"lockHeldBefore":true,"serverAlive":false,"grandchildAlive":false,"lockReleased":true,"bystanderAlive":true}`
    - `[BASELINE server_crash] {"lockHeldBefore":true,"serverAlive":false,"grandchildAlive":false,"lockReleased":true}`
- **Why explicit owned Win32 Job Object (`src/win-job.ts` + `src/win-job-shim.ts`) is still required in Beat 2**:
  1. **Eliminates PID-only `taskkill /T /F /PID`**: The legacy `createStdioTransport` path relied on `taskkill /T /F /PID <pid>`, which violates #100's PID-reuse safety requirement ("Never use PID-only cleanup against an unrelated process").
  2. **Explicit kernel-enforced ownership, not implicit runtime internals**: Relying on undocumented Bun runtime spawn behavior does not cover `detached: true` grandchildren spawned by arbitrary MCP servers (Python/Node/Go/C++/Bun), does not verify `IsProcessInJob` before launching the target server, and does not fail closed if an outer Job Object blocks assignment.
  3. **Deterministic lock/pipe drain on `close()`**: Beat 2's `closeTree()` closes `stdin`, waits a bounded grace period, terminates the Job Object if `ActiveProcesses > 0` even when the direct child already exited, polls until `ActiveProcesses === 0`, and idempotently closes the non-inheritable Job handle.
  4. **Beat 2 test hardening**: Beat 2 tests spawn grandchildren with `detached: true` (so the server's own exit does not tear down the grandchild) AND trigger abrupt parent exit via in-process `TerminateProcess(GetCurrentProcess(), 137)` (no external `parentProc.kill()` tree-kill), proving that MTE's own `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Job Object enforces cleanup.
