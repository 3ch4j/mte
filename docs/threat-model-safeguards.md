# Security and trust boundaries

This page describes the controls wired into the Rust `xlr` binary. It is not a sandbox guarantee or authorization to interact with hardware.

| Boundary | What XLR enforces |
| --- | --- |
| Configuration | An explicit `--config` file or the active provider profile takes precedence over installation config. Automatic discovery never loads the target project's `.env`. Built-in file tools protect known credential files and paths, including provider and trust config. |
| Filesystem tools | Resolve paths against the workspace and check canonical targets. `edit` and `write` stay inside the workspace and use atomic replacement for file contents. `read` has separate allowed roots for memory and skills. |
| Tool execution | `/plan` blocks `edit`, `write`, and `shell` even when `--yes` is set. Outside plan mode, a TTY can approve those tools; non-interactive mode denies them unless `--yes` is passed. Replies truncated by the provider run no tools. |
| Subprocesses | `shell` filters known provider credentials from its inherited environment and supervises children with POSIX process groups or Windows Job Objects. Approved commands still run with the current OS user's permissions. |
| Network | `web` fetches public HTTP(S) resources with address validation, DNS pinning, redirect checks, and response bounds. Plan mode does not block `web` or provider requests. API calls go to the configured provider; known credentials are redacted from provider diagnostics. |

Do not use `/plan` as an offline mode, or assume `--yes` is safe for untrusted projects. Path checks protect the built-in file tools, not arbitrary commands run via `shell`. Process supervision and environment filtering do not provide filesystem, network, or device isolation.

The runtime's [privacy, session, and stdio MCP modules](architecture.md#runtime-modules-not-wired-into-the-cli) are not active in the CLI. Do not rely on `privacy.json` to prevent a CLI prompt, project instruction, or tool result from being sent to the selected provider. The binary does not load external plugins or activate MCP servers. Any future integration that controls external applications or physical equipment needs a separate safety and isolation review before release.

The [archived design matrix](https://github.com/bachlongvi/xlr/blob/01ab26dadf98aa7c82cca9310161edc382f0b703/docs/threat-model-safeguards.md) describes the former implementation, not current enforcement.
