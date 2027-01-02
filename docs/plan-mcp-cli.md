# MCP CLI integration plan

Coordinator sign-off: approved

## 1. Goal

Wire `xlr-runtime::mcp` into the `xlr` CLI (`-p`/`--json` and the interactive REPL) with explicit
lazy stdio activation, project trust management, approval, privacy enforcement, cancellation,
and guaranteed subprocess cleanup. **Zero MCP subprocesses may ever start before explicit
activation.**

## 2. Lazy loading and zero-process-before-activation

- At CLI startup (`run_print` and `tui::run_interactive`), load MCP config metadata lazily via
  `McpManager::load(&cwd, &loaded.xlr_dir)` (spawns 0 processes).
- Attach the `McpManager` (`Arc<tokio::sync::Mutex<McpManager>>`) to `ToolRuntime` (for example
  `.with_mcp(...)`), keeping `ToolRuntime::new(...)` backward-compatible.
- When trusted, enabled servers exist (and are permitted by
  `privacy.can_expose_mcp_server(name, dest)`), append the compact `# Available MCP Servers` index
  (`format_mcp_index`) to the system prompt context. If no servers are eligible, add 0 bytes to the
  system prompt.
- Only expose the `mcp` activation tool in `ToolRuntime::schemas()` when at least one configured
  or untrusted server is present (or always when the MCP manager has servers/untrusted servers),
  and dynamically expose discovered `mcp__<server>__<tool>` schemas once a server is activated.

## 3. Activation, execution, approval and plan mode

- The `mcp` tool accepts `{"server": "<name>"}` (string, required). It activates `<name>` lazily
  via `McpManager::activate(name, cancel)` and returns the activated server's discovered tool
  names (`mcp__<server>__<tool>`) and descriptions.
- `mcp__<server>__<tool>` tools are routed to
  `McpManager::call_tool(server, tool_name, args, cancel)`, returning the tool's text/structured
  output, or `ToolOutcome::error(...)` when `is_error` is true or on `McpError`.
- **Mutating and approval gate**: `ToolExecutor::is_mutating` MUST return `true` for `"mcp"` AND
  any tool whose name starts with `"mcp__"`, and `is_read_only_parallel` MUST return `false`.
  Therefore:
  - `/plan` / `--plan` blocks `"mcp"` and `"mcp__*"` BEFORE approval, even with `--yes`
    (0 subprocesses spawned).
  - Without `--yes`, `-p` / non-TTY denies `"mcp"` and `"mcp__*"` with `DENY_HINT`
    (0 subprocesses spawned), and interactive TTY prompts for `[y/n/a]` approval BEFORE spawning
    or calling.

## 4. Trust and privacy enforcement

- Project `.xlr/mcp.json` servers stay disabled/refused fail-closed unless
  `<xlr_dir>/trusted.json` matches the project's SHA-256 trust hash (already enforced by
  `McpManager`).
- Before activating or calling an MCP server, enforce `PrivacySessionState` (if attached):
  - `DataClassification::Unknown` denies (`PRIVACY_CLASSIFICATION_UNKNOWN`).
  - `DataClassification::Restricted` requires a `processing` grant
    (`PRIVACY_PROCESSING_DENIED`), and calls `freeze_persistence_before_restricted()` before
    returning results.

## 5. Interactive REPL slash commands (`commands.rs` and `tui.rs`)

- `/mcp` or `/mcp status` lists configured servers (name, scope `global`/`project`, state
  `idle`/`active (pid <n>)`/`disabled`/`untrusted`, tool count if active) and any load warnings
  (sanitized). If none are configured, prints `no MCP servers configured`.
- `/mcp trust` writes the project trust record via `trust_project(&cwd, &xlr_dir)` and reloads
  `McpManager` (still idle: 0 processes spawned).
- `/mcp untrust` revokes project trust (`revoke_project_trust`), stops any active project MCP
  servers immediately, and reloads `McpManager`.
- `/mcp activate <server>` explicitly activates `<server>` (enforcing trust, privacy, and
  cancellation; prints discovered tool names).
- `/mcp stop <server>` and `/mcp stop all` stop active server(s) immediately and reap
  subprocesses.
- `/help` documents `/mcp`; `/status` includes an MCP summary when servers are configured or
  active.

## 6. Cancellation and guaranteed cleanup (critical)

- Pass the active `CancellationToken` into `activate` and `call_tool` so Ctrl+C / SIGINT / SIGTERM
  aborts in-flight MCP calls cleanly.
- Because `main()` calls `std::process::exit(code)` (which skips outer stack `Drop`s), BOTH
  `run_print` and `tui::run_interactive` MUST explicitly call `mcp.shutdown_all()` on EVERY exit
  path (normal completion, `/exit`, EOF, error, signal abort) BEFORE returning to `main()`. Zero
  orphan MCP processes may remain after `xlr` exits.

## 7. Docs and tests

- Update `docs/architecture.md` (move MCP from unwired to active CLI behavior; remove the
  "not wired into the CLI" table since Privacy, Session, and MCP are all now wired) and tick the
  MCP CLI item in `docs/roadmap.md`.
- Add thorough L1-L4 tests in `crates/xlr-cli/tests/e2e.rs`, `crates/xlr-cli/tests/tui.rs`, and
  `commands.rs` using a tiny local mock stdio MCP script/binary (cross-platform, matching the
  rustc-compiled fixture in `crates/xlr-runtime/tests/mcp_stdio.rs` so Linux, macOS, and Windows
  all pass):
  - L1: Startup with configured global MCP server spawns ZERO subprocesses before activation
    (verify via sentinel/PID file). With `-p --yes`, the model activates the server via the `mcp`
    tool, calls a discovered `mcp__<server>__<tool>`, gets the result, and after `xlr` exits the
    MCP subprocess PID is dead.
  - L2: Interactive `/mcp status`, `/mcp trust`, `/mcp activate <server>`, `/mcp stop <server>`,
    `/mcp untrust`, `/help`, `/status`.
  - L3: Untrusted project `.xlr/mcp.json` is refused fail-closed (0 subprocesses); `-p` without
    `--yes` denies `mcp` activation with `DENY_HINT` (0 subprocesses); `--plan --yes` blocks
    `mcp` activation (0 subprocesses); privacy `requireMcpClassification` /
    `restrictedMcpServers` denies unclassified/ungranted server (0 subprocesses).
  - L4: Cancellation (SIGINT / Ctrl+C) aborts a hung MCP tool call cleanly and kills the MCP
    subprocess tree (verify PID is dead after exit).
- Never hardcode `sk-...` literals in tests. Keep `#[cfg(unix)]` / `#[cfg(windows)]` boundaries
  clean for 3-OS CI.

## Verification before PR

```sh
cargo metadata --locked --format-version 1 > /dev/null
cargo fmt --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo build --locked --release
```
