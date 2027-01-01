# Security Boundaries Hardening Plan (`fix/security-boundaries`)

## Goal
Close all confirmed security-boundary vulnerabilities across `xlr`'s filesystem guards, git/session handling, live transcript & protocol adapters, HTTP redirects & SSRF protections, secret redaction, project trust gate, MCP/plugin/skill/memory permissions, and shell file-deletion guard.

## Out of Scope / Non-Goals
- Zero new dependencies beyond Bun and `git`.
- No edits to `docs/architecture.md`, `docs/roadmap.md`, or `CLAUDE.md` (require explicit owner sign-off).
- No live network calls in tests (all tests run offline under a temp `HOME` with local fake servers).
- Keep `generationConfig` permitted in Gemini `extraBody` (`gemini.ts` intentionally merges it).
- Keep bare `ri` out of POSIX `DELETERS` (collides with Ruby's `ri`; treat `ri` as a deleter only inside `powershell`/`pwsh`).

## Owner-Approved Policy Decisions
- **A1 (Skill & Memory permissions):**
  - `skill` `save`/`delete` require `[y/n]` approval (`dangerous` predicate + `alwaysable: false`) and are blocked in `/plan` mode. `list`/`read` remain auto-approved.
  - `memory` stays auto-approved in normal mode, adds `readOnlyAllowed` allowing only `list`/`read`/`search`/`recall` (blocking mutations in `/plan` and `--no-session`), and disables automatic memory distillation (`distillMemoryFromSummary`) in `/plan` and `--no-session`.
- **A2 (Project Trust Gate):**
  - Include `<cwd>/.xlr/skills/` in the project trust gate (`allowProject` defaults to `false`).
  - Recursively hash `.xlr/mcp.json`, `.xlr/tools/**`, and `.xlr/skills/**` (rejecting symlinked `.xlr` and symlinked entries).
  - Compute and display an artifact summary (plugin files, MCP servers/commands/URLs, `${VAR}` names, skill files, global shadows) and lock `expectedHash` *before* prompting `[y/N]`; abort trust save if files changed while the prompt was open.
  - Reject skills whose frontmatter `name:` disagrees with their directory or file stem; warn whenever a project skill or MCP server shadows a global one.
- **A3 (MCP Env Isolation):**
  - Strip xlr's internal secrets (`OPENAI_API_KEY`, `TAVILY_API_KEY`, `EXTRA_HEADERS`, `EXTRA_BODY`, `API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, plus values matching configured secrets of length ≥ 8) from `mcpConfigEnv` before `${VAR}` interpolation.
  - Project-scoped stdio MCP servers receive a minimal allowlisted baseline env plus explicit `config.env` (never full `process.env`). Global stdio MCP servers keep `childEnv()` (minus xlr secrets) *(superseded by #98 PR 1 in `docs/plan-mcp-stdio-env.md`: both global and project stdio MCP servers now start from the minimal allowlist + explicit `config.env`)*. Both apply `BUN_OPTIONS=--no-env-file` when a protected `.env` lives inside `cwd` or an ancestor.
- **A4 (HTTP Redirects & Proxy/SSRF):**
  - `openSse()`, `modelsPage()`, and HTTP MCP use `redirect: "manual"`, permitting up to 5 same-origin redirects (no cross-origin redirects, no HTTPS→HTTP downgrade, and for `POST` only `307`/`308`).
  - `tools/web.ts` pins validated DNS IPs directly using `node:http`/`node:https` custom `lookup` (preventing DNS rebinding and bypassing ambient `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` env vars), while `provider.ts` preserves proxy behavior for enterprise/VPN routers.

## Exact Contracts by Cluster

### 1. Filesystem, Symlinks, Protected Paths, Git & Session
- `canonicalPath(p)` resolves the nearest existing ancestor with `realpathSync.native` and appends missing leaf segments (falling back to `resolve(p)` on unresolvable errors). Used in `isProtectedReal()` and `config.ts:realOrResolve()`.
- `allowedDirs` rejects entries whose leaf is a symlink; `allowedPaths` rejects entries whose parent dir is a symlink; `assertSafeLiveDir(liveDir, sub?)` guards `archiveMessages`, `spillOutput`, and `createTranscriptSync`.
- Writes outside `cwd` (via `allowedWritePaths`, e.g., `transcript.json`) use `0o600` even on initial creation (`replaceFile(..., { private: true })`).
- `glob.ts` and `search.ts` use `realTargetIn()` directly instead of `resolveIn()`.
- `safeGitArgs(args)` prepends `-c core.fsmonitor=false -c core.hooksPath=/dev/null` across `checkGit`, `session.ts`, `glob.ts`, and `/diff` (which also passes `--no-ext-diff --no-textconv`).
- `session.ts`: validate `header.id` (`/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`, not `.` or `..`), validate `checkpoint.git.tree` (40/64 hex SHA) and `head` (`""` or hex SHA), store `GIT_INDEX_FILE` inside a `0o700` temp directory (`mkdtemp`), and scope `captureGitSnapshot`/`restoreGitSnapshot` to `relCwd` when `cwd` is a subdirectory of the repo (with symlink-parent safety before `unlink`).
- `memory.ts:writePrivate` tightens pre-existing directory permissions to `0o700` on POSIX.
- `runtime.ts:scrubProcessSecrets` compares both raw and trimmed env values against secrets.

### 2. Transcript & Protocol Validation
- `validateTranscript()` enforces strict `native_reasoning` validation (only on `assistant`, valid protocol & block shapes):
  - `anthropic`: `type: "thinking"` (with string `signature`) or `type: "redacted_thinking"`.
  - `responses`: `type: "reasoning"` only (no `message`, `developer`, `system`, `function_call`, etc.).
  - `gemini`: `thought === true` or string `thoughtSignature`, excluding `functionCall`, `functionResponse`, `fileData`, `inlineData`, `executableCode`, `codeExecutionResult`; non-thought parts must not contain `text`.
- `adapters/responses.ts` and `adapters/gemini.ts` enforce the same predicates as defense-in-depth; `gemini.ts` ensures `generation_config` does not override active `thinkingConfig`.
- `providers.ts`: expand `FORBIDDEN_HEADERS` (`content-length`, `transfer-encoding`, `host`, `connection`, `keep-alive`, `te`, `upgrade`, `proxy-authorization`, `cookie`) and add `system_instruction` to `OWNED_BY_PROTOCOL.gemini`.

### 3. Network, Redirects, SSRF & Secret Hygiene
- `provider.ts`:
  - `redactSecret(text, secretOrList)`: keeps standalone token rule for secrets `< 8` chars; for secrets `>= 8` chars replaces literal, `encodeURIComponent`, and JSON-escaped forms unconditionally.
  - `urlSecretsOf(url)` & `sanitizeUrlForError(url)`: extract/redact userinfo passwords and sensitive query params (`key`, `api_key`, `apikey`, `token`, `access_token`, `secret`, `auth`, `password`).
  - Redact `apiKey`, non-standard `headers` values, and URL secrets in `openSse()` and `listModels()`.
  - `fetchSameOrigin()` enforces A4 redirect rules.
  - `listModels()` rejects URL-like pagination cursors escaping the configured `baseOrigin` OR base path prefix, and sanitizes loop error URLs.
- `tools/web.ts`: `pinnedFetch()` via `node:http`/`node:https` custom `lookup` when `opts.fetchImpl === undefined && !opts.allowPrivate`; cap `search()` body at `MAX_BODY` (2 MiB).
- `config.ts:setup()`: `mkdirSync(..., { mode: 0o700 })` + random temp file with `flag: "wx"`, `mode: 0o600`, `chmodSync`, and `renameSync`.
- `providers.ts:saveProvidersNow()`: `writeFile(..., { mode: 0o600, flag: "wx" })` + `chmodSync` `.xlr` dir to `0o700`.
- Permission checks in `providers.ts`, `index.ts`, and `print.ts` check `& 0o077` (keeping `"readable by other users"` when `& 0o044` is set, adding `"writable by other users"` when only `& 0o022` is set).
- `ui.ts:formatProviderDetail()` sanitizes `baseUrl` and masks `headers` values.
- `providers-cli.ts:headerFlags()` avoids echoing raw header values on invalid syntax.

### 4. Trust Gate, Skills, Memory, Plugins, MCP & Approvals
- `trust.ts`: reject symlinked `<cwd>/.xlr`, hash `.xlr/mcp.json` + recursive `.xlr/tools/**` + recursive `.xlr/skills/**`, add `describeProjectTrust()`, verify `expectedHash` in `trustProject()`, refuse symlinked `trusted.json`.
- `skills.ts` / `tools/skill.ts`: non-symlink `<base>/.xlr` and `<base>/.xlr/skills` strictly matching `join(realBase, ".xlr", "skills")`, enforce frontmatter `name` matches dir/stem, `allowProject` defaults to `false`, warn on global shadows, `hasProjectSkills()`, `dangerous` + `alwaysable: false` for `save`/`delete`.
- `tools/memory.ts` / `runtime.ts` / `print.ts`: `readOnlyAllowed` for read-only actions, disable auto-distill in `/plan` and `--no-session`, block `memory` mutations in `--no-session`.
- `plugins.ts` / `runtime.ts`: reject symlinked `<cwd>/.xlr`, validate `requiresApproval` (fail-closed `true`), `readOnlyAllowed` (fail-closed `false`), `alwaysable` (fail-closed `false`), reject `mcp__*` plugin names, warn on dropped duplicate names in `mergeActiveTools`.
- `mcp.ts`: `filterMcpConfigEnv()`, reject symlinked `<cwd>/.xlr`, tag `scope`, warn on global overrides, project allowlist env + `BUN_OPTIONS=--no-env-file` for both scopes, `redirect: "manual"` same-origin checks, 16 MiB body/SSE caps, pre-parse stdio line length cap, pagination caps (100 pages / 2000 tools), `dangerous: true` + `readOnlyAllowed: false` + `requiresApproval: !autoApprove`, mask secrets on both success and error results + URL secrets, re-check `isProjectTrusted` on `/mcp reconnect`.
- `agent.ts` / `commands.ts` / `subagent.ts` / `index.ts` / `print.ts`: `liveRoot()` containment check, `agent.clearApprovals()` on `/clear`/`/resume`/`/tree`, propagate live `readOnlyMode` and `allowProjectSkills` to `worker` subagent, startup trust prompt displays artifact summary and uses `expectedHash`, skill invocation prints scope (`[project]`/`[global]`).

### 5. Shell Delete Guard & Child Env
- `childEnv()` removes `OPENAI_API_KEY`, `BASH_ENV`, `ENV`, `SHELLOPTS`, `BASHOPTS`, and `BASH_FUNC_*` in addition to `TAVILY_API_KEY`, `EXTRA_HEADERS`, `EXTRA_BODY`.
- `BUN_OPTIONS`: strip `--env-file` / `--env-file=...` when `configInside` and append `--no-env-file` last.
- `findDeleteCommand()` closes leading redirections/keywords, `env -S`/`--split-string`, `bash -ce`/`-c --`/`-o ... -c`/`+e`/`eval`/piped shell/here-string, `readDollarParen` comments & `case`, `\\\n` continuation, `$'...'`/`$"..."`, POSIX unescaping vs Windows relative paths, combined short flags, extra wrappers (`timeout`, `setsid`, `stdbuf`, `ionice`, `busybox`, `doas`), `cmd /cdel`, and `powershell`/`pwsh` (`Remove-Item`/`ri`/etc.).

## Test Plan (`test/security-boundaries.test.ts`)
- **L1:** Contract basics for `skill`, `memory`, MCP `autoApprove` in `/plan`, project skill trust gating, and valid `native_reasoning` replay.
- **L2:** Symlinked ancestors for `protectedPaths`, symlinked `.xlr`/`.xlr/skills`/`.live`, `session.id` traversal, `checkpoint.git.tree` flag injection, skill frontmatter name mismatch.
- **L3:** Transcript `native_reasoning` injection, cross-origin redirects & HTTPS→HTTP downgrades, `listModels()` path-escape cursor, `FORBIDDEN_HEADERS` & Gemini `system_instruction`, `redactSecret` variants, `extraHeaders`/URL/MCP non-error masking, `filterMcpConfigEnv`, project stdio env allowlist, `/mcp reconnect` trust re-check, `always` cleared across session switches, `worker` mid-turn `/plan on`.
- **L4:** `web.ts` DNS rebinding IP pinning & proxy bypass + search body cap, MCP HTTP/SSE/pagination caps, `trustProject` `expectedHash` TOCTOU & recursive hashing, all 6 `findDeleteCommand` bypass classes + `childEnv` + `BUN_OPTIONS`, git `core.fsmonitor=false` + `0o700` shadow index + subdirectory `/undo`, `setup()` atomic `wx` `0o600` temp file + `0o077` permission warnings.
