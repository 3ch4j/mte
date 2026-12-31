# Threat Model & Cross-Path Safeguards Decision Matrix (#98)

> **Release-gate notice**: This document defines XLR's cross-tool safeguard model and enforcement boundaries. It is a **release gate** for integrations that could affect physical equipment, **not** authorization to connect real hardware. Physical writes, firmware flashing, and motion/actuation remain **hard-disabled pending separate safety review**.

---

## 1. Threat Model & Trust Boundaries

### 1.1 Assets to Protect
1. **Physical safety & equipment integrity**: Microcontrollers, robots, CNC/actuators, buses (CAN/I2C/SPI/GPIO), and serial-attached boards. Even **opening a serial port** (e.g., `/dev/ttyUSB0`, `/dev/ttyACM0`, `COM3`) can toggle DTR/RTS and reset a board or interrupt a live control loop.
2. **Credentials & provider secrets**: API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `TAVILY_API_KEY`), provider headers/URLs, `~/.xlr/.env`, `~/.xlr/providers.json`, `~/.xlr/trusted.json`, `~/.xlr/mcp.json`, `~/.xlr/mcp-state.json`, and per-session audit logs.
3. **Workspace & host integrity**: Repository files inside `cwd`, git hooks/config, user filesystem outside `cwd`, and running third-party desktop/engineering applications (e.g., CAD/IDE/COM automation hosts on Windows).

### 1.2 Untrusted Inputs (Cannot Grant Permissions)
The following inputs are **untrusted** and MUST NEVER grant permissions, bypass `/plan`, downgrade risk, or relax policy:
- Model output / tool arguments (prompt injection from files, web pages, tool results, or conversation history).
- Untrusted project configuration (`.xlr/mcp.json`, `.xlr/tools/*`, `.xlr/skills/*` before project trust hash confirmation).
- Document instructions (`README`, comments, code, CAD metadata, MCP tool descriptions).
- MCP server annotations (`readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`). Annotations are strictly monotonic: they may **escalate** risk (disabling `autoApprove`), never lower risk or authorize actions.

### 1.3 Core Security Principle: Cross-Path Parity
A restriction on an MCP tool is ineffective if the same action is permitted through `shell`, built-in file tools, plugins, or future LSP integrations. Policy MUST be enforced **outside the model** across every execution path, checked **both before subprocess launch/discovery and before every tool call**.

---

## 2. Capability Taxonomy

| Capability | Meaning | Examples | Default Required Isolation |
|---|---|---|---|
| `offline_analysis` | Read-only local computation / inspection without modifying workspace, network, apps, or hardware | `read`, `glob`, `search`, `mcp(list)`, offline CAD/log parsers, read-only LSP queries | `env_only` |
| `workspace_write` | Creates/modifies files or runs local build/test commands scoped to workspace | `edit`, `write`, `shell` (non-delete, non-device), `skill(save/delete)`, `memory` mutations, write-capable MCP/plugins | `env_only` |
| `network` | Outbound HTTP(S) or network calls | `web` (`fetch`/`search`), HTTP MCP servers, network-capable stdio MCP | `env_only` |
| `third_party_app` | Interacts with external desktop/engineering applications (IPC, sockets, Windows COM/OLE) | CAD/EDA/IDE bridges via COM or local IPC | `com_confined` (win32) / `fs_sandbox` (POSIX) |
| `device_read` | Read-only telemetry/diagnostics from local hardware/bus/instrument | Logic analyzer/oscilloscope capture, read-only sensor bridge (non-resetting) | `device_sandbox` |
| `physical_effect` | Physical writes, firmware flashing, board-resetting serial open, GPIO/I2C/CAN writes, actuator motion | `avrdude`, `esptool`, `openocd`, `ros2 topic pub`, `gpioset`, serial port open, motor/arm MCP tools | **HARD-DENIED** (disabled pending safety review; no sandbox or approval overrides) |

---

## 3. Cross-Path Decision Matrix

| Path / Tool | Subprocess Startup | `offline_analysis` | `workspace_write` | `network` | `third_party_app` | `device_read` | `physical_effect` |
|---|---|---|---|---|---|---|---|
| **Built-ins (`read`, `glob`, `search`, `task`)** | None (`glob` uses `safeGitArgs`) | **Allow** (`realTargetIn` + reject device nodes) | N/A | N/A | N/A | **Deny** (device nodes rejected) | **Deny** (device nodes rejected) |
| **Built-ins (`edit`, `write`)** | None | N/A | **Prompt** (`alwaysable: false`, `/plan` blocks, reject device nodes; live transcript bypass only) | N/A | N/A | **Deny** (device nodes rejected) | **Deny** (device nodes rejected) |
| **Built-in (`web`)** | None (`pinnedFetch` IP pinning) | N/A | N/A | **Prompt** (`alwaysable: false`, SSRF/private IP blocked, `/plan` blocks) | N/A | N/A | N/A |
| **Built-in (`shell`)** | `spawnTool` (`childEnv()` strips XLR secrets; `BUN_OPTIONS=--no-env-file` on protected `.env`) | Read-only enumeration (`ls /dev/tty*`, `lsusb`, `udevadm info`) -> **Prompt** (scoped `[a]lways`) | Non-delete, non-device command -> **Prompt** (scoped `[a]lways`, `/plan` blocks); delete guard -> **Hard-Deny** | Same as `shell` (prompt, `/plan` blocks) | Static guard does not confine COM; interactive prompt only | Serial/device open -> **Hard-Deny** (opening serial can reset boards) | Flashing, serial open, raw block write, motion/bus write -> **Hard-Deny** (no `[y]`, no `--yes`) |
| **MCP (`mcp` meta-tool & `mcp__*`)** | `on-demand` default; minimal `STDIO_ENV_ALLOWLIST` (global & project); HTTPS-by-default + verified loopback pinning; pre-launch policy & isolation gate | **Prompt** (or `autoApprove` iff strictly `["offline_analysis"]`, `!sensitiveData`, non-drifted, non-escalated; `/plan` blocks) | **Prompt** (scoped `[a]lways`; `autoApprove` ignored; `/plan` blocks) | **Prompt** (scoped `[a]lways`; `autoApprove` ignored; `/plan` blocks) | **Deny fail-closed** if required isolation (`com_confined`/`fs_sandbox`) unavailable; else **Prompt** (`alwaysable: false`; denied in `-p --yes`) | **Deny fail-closed** if `device_sandbox` unavailable; else **Prompt** (`alwaysable: false`; denied in `-p --yes`) | **Hard-Deny** before launch/discovery (server-level) AND before `approve()` (tool-level); never downgraded by disabling `autoApprove` or `--yes` |
| **Plugins (`.xlr/tools/*`)** | In-process Bun module (gated by project trust hash) | Fail-closed `requiresApproval: true`, `readOnlyAllowed: false`, `alwaysable: false` unless explicitly safe | **Prompt** (trust-gated, `/plan` blocks) | **Prompt** | **Deny fail-closed** if policy declares isolation beyond host | **Deny fail-closed** if policy declares isolation beyond host | **Hard-Deny** if policy declares `physical_effect` |
| **Future LSP path (design reservation)** | Must use minimal `STDIO_ENV_ALLOWLIST`, on-demand lifecycle, pre-launch policy & trust gate | Read-only symbol/diagnostics queries (`offline_analysis`) | Code-action/workspace edits gated identically to `edit`/`write` | Disallowed by default (`net_sandbox` required if ever enabled) | Disallowed | Disallowed | **Hard-Deny** |

---

## 4. Approval, Non-Interactive, and Uncertainty Rules

1. **Approval cannot replace isolation or physical interlocks**: Passing interactive `[y]` or `-p --yes` MUST NEVER bypass `physical_effect` hard-deny, shell delete/device guards, `/plan`, or missing host isolation.
2. **Scoped low-risk approvals (`[a]lways`)**:
   - Scoped per session to `(tool, capability, operation, normalized target, tool/config fingerprint)`.
   - Offered ONLY for low-risk actions (`alwaysable !== false`). Never offered for `edit`, `write`, `web`, `skill(save/delete)`, `mcp(activate)`, `device_read`, `third_party_app`, `physical_effect`, or `sensitiveData: true`.
   - Invalidated immediately on session switch (`/clear`, `/resume`, `/tree`), tool/config `fingerprint` change, server reconnect/reload/drift, trust revocation, or `/plan` mode.
3. **Non-interactive (`-p --yes`)**:
   - Auto-approves ONLY allowed low-risk actions (`offline_analysis`, `workspace_write`, `network`, and `mcp` activate whose isolation requirements are met).
   - `--plan` overrides `--yes`.
   - Always denies `device_read` and `third_party_app` fail-closed in `-p` (even if a test host probe reports isolation available), because no interactive operator is present.
4. **Uncertain outcomes**:
   - On timeout, abort, or disconnect during an operation with potential side effects, XLR MUST NEVER auto-retry or transparently replay the call; it reports the outcome as **unknown** (preserving PR #97's `notifications/cancelled` + single terminal uncertain-outcome error).

---

## 5. Explicit Platform Gaps & Non-Claims

1. **Static guards are NOT a sandbox**: `findDeleteCommand` and `findDeviceCommand` in `src/tools/shell.ts` catch direct/wrapped/subshell command patterns before spawn, but cannot inspect arbitrary compiled binaries, obfuscated interpreter scripts (`python -c` with dynamic strings), or symlinks resolved at runtime inside a child process. They are defense-in-depth, not OS containment.
2. **`env_only` is NOT filesystem, network, device, or COM isolation**: Restricting inherited environment variables stops automatic credential leakage, but does NOT confine what an executable can access under the user's OS privileges.
3. **No OS sandbox runtime ships in XLR core today**: On Linux, macOS, and Windows, `createDefaultHostIsolationProbe()` honestly reports:
   - `env_only`: **enforced**
   - `fs_sandbox`, `net_sandbox`, `device_sandbox`, `com_confined`: **unavailable**
   Therefore, any server or action requiring isolation beyond `env_only` (including `device_read`, `third_party_app`, or explicit `requireIsolation`) is **denied fail-closed** without unsandboxed fallback until a reviewed OS isolation backend is implemented.
4. **Windows COM caveat**: Process supervision (such as a Windows Job Object, tracked in #100) does **not** confine an already-running external Windows application reached via COM/OLE/RPC (e.g., an open CAD or IDE instance). `com_confined` remains `enforced: false` on Windows even if process-tree cleanup is added later.
5. **Separated follow-up issues**:
   - **#99**: Scoped data handling, raw `stderr`/error body sanitization for models/artifacts, and cross-provider disclosure control.
   - **#100**: Windows-native process-tree cleanup verification on abrupt parent exit and Job Object evaluation.
