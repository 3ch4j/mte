# Production CI Pipeline Hardening

Branch: `ci/production-pipeline` (off `main` at `c35d5e2`)

## Goal

Upgrade `mte`'s GitHub Actions CI pipeline to a production-grade, defense-in-depth merge gate while preserving every existing contract (zero runtime dependencies, Bun `1.4.4`, 3-OS `L1`–`L4` matrix, exact-SHA cross-platform coverage verification, and no changes to `src/` runtime behavior).

## Scope

1. **Static quality & formatting (`@biomejs/biome`, `devDependencies` only):**
   - Configure `biome.json` matching `mte`'s existing style (2-space indent, double quotes, semicolons, 120-char line width).
   - Enable bug-catching static lint rules (`correctness`, `suspicious`, `security`, `complexity`, `style`) while avoiding noisy rewrites in unrelated modules.
   - Add `format`, `format:check`, `lint`, `check:policy`, `smoke`, and `verify:fast` scripts to `package.json`.
   - Add `.git-blame-ignore-revs` if a bulk formatting pass is applied so `git blame` remains clean.

2. **Repository policy guard (`scripts/check-repo-policy.ts`):**
   - Zero-dependency Bun script verifying:
     - `package.json` has zero runtime `dependencies` and `optionalDependencies`, and no disallowed provider SDK packages in `devDependencies`.
     - No `.env` or secret files (`providers.json`, `*.pem`, `*.key`) tracked in Git, and `.gitignore` covers `.env`.
     - No accidental `.only(` (`test.only`, `describe.only`, `it.only`) in `test/`.
     - No unresolved Git conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) in tracked source/config/test files.
     - `test/platform-manifest.json` is structurally valid JSON (non-empty array, valid OS sets, valid `L1 `–`L4 ` prefixes, no empty OS arrays, no duplicate entries).
   - Exit codes: `0` pass, `1` policy violation(s) printed with exact rule + file/line, `2` invalid CLI args.

3. **Out-of-repo CLI smoke test (`scripts/ci-smoke.ts`):**
   - Runs `mte` from a fresh temp directory outside the repository root with a fresh temp `HOME`/`USERPROFILE` and a decoy `.env` placed inside the target project directory:
     - Verifies `mte --help` exits 0 with expected CLI usage.
     - Verifies `mte providers presets` exits 0 on a clean home without creating unexpected artifacts.
     - Verifies `mte -p` against a local fake HTTP/SSE server completes cleanly, prints the assistant response, and **never** loads or leaks the target project's decoy `.env`.
   - Works identically across Linux, macOS, and Windows.

4. **Hardened GitHub Actions workflows:**
   - `.github/workflows/ci.yml`:
     - Top-level `permissions: {}` (least privilege), per-job minimal grants.
     - `concurrency` canceling superseded PR runs while never canceling `main` runs.
     - `workflow_dispatch` and weekly `schedule` on `main`.
     - All third-party Actions pinned to full 40-char commit SHAs with version comments.
     - Jobs:
       1. `quality` (Ubuntu, fail-fast gate): `bun install --frozen-lockfile`, `bun run lint` (Biome format + lint), `bun run typecheck`, `bun run check:policy`, and fast unlevelled test check.
       2. `security` (Ubuntu, parallel with `quality`): `gitleaks` secret scan + `bun audit` dependency audit.
       3. `test` (3-OS matrix: `ubuntu-latest`, `windows-latest`, `macos-15-intel`, `needs: quality`): preserves exact Bun `1.4.4`, `L1`–`L4` JUnit + log capture, per-OS unlevelled check, out-of-repo `bun run smoke` step on all 3 OSes (reusing the provisioned VM rather than requesting duplicate macOS/Windows runners), and artifact uploads.
       4. `coverage` (`needs: [test]`, `if: always()`): unchanged exact-SHA `scripts/check-platform-coverage.ts` contract + Job Summary report.
       5. `ci-gate` (`needs: [quality, security, test, coverage]`, `if: always()`): single required merge-gate status check for GitHub Branch Rulesets + consolidated `$GITHUB_STEP_SUMMARY`.
   - `.github/workflows/codeql.yml`: TypeScript/JavaScript CodeQL SAST on PRs, `main`, and weekly schedule.
   - `.github/dependabot.yml`: weekly updates for `github-actions` and `bun` (`devDependencies`).
   - `.gitleaks.toml`: default secret-scanning rules with narrow allowlist for synthetic test fixtures.

5. **Repo-local Git Hooks & Antigravity Lifecycle Hooks (self-contained in repo):**
   - `.githooks/pre-commit`, `.githooks/pre-push` + `scripts/hooks/git-hooks.ts` + `bun run hooks:install`: fast local commit/push guards (block direct `main` commits, staged secrets, `.only()`, Biome staged check, `bun check`, `L1`–`L4` check, and `platform-manifest.json` reminder).
   - `.agents/hooks.json` + `scripts/hooks/agent-hooks.ts`: low-token Antigravity hooks (`PreToolUse` safety guards, silent `PostToolUse` Biome auto-format on edited `.ts`/config files, and single-shot `Stop` `verify:fast` guard).

## Security and Edge Cases

- Never print raw secret values, `.env` contents, or auth headers in diagnostics or CI logs.
- Policy checks operate on tracked files (or explicit directory args for unit testing) and never assume Unix-only binaries (`grep`, `sed`).
- Smoke tests bind only `127.0.0.1` ephemeral ports, clean up child processes and temp dirs in `finally`, and pass `--no-env-file`.
- `ci-gate` fails closed if any upstream job is `failure`, `cancelled`, or `skipped`.

## Affected Files

- `package.json`, `bun.lock`, `biome.json`, `.gitleaks.toml`
- `scripts/check-repo-policy.ts`, `scripts/ci-smoke.ts`, `scripts/hooks/git-hooks.ts`, `scripts/hooks/agent-hooks.ts`
- `.githooks/pre-commit`, `.githooks/pre-push`, `.agents/hooks.json`
- `test/repo-policy.test.ts`, `test/ci-smoke.test.ts`, `test/hooks.test.ts`, `test/platform-manifest.json`
- `.github/workflows/ci.yml`, `.github/workflows/codeql.yml`, `.github/dependabot.yml`
- `docs/plan-ci-hardening.md`

## Test Plan

- `test/repo-policy.test.ts`:
  - `L1`: valid repo passes; detects runtime `dependencies`, disallowed SDKs, `.only`, conflict markers, tracked `.env`, malformed manifest.
  - `L2`: JSON/path normalization, CRLF files, diagnostic formatting without secret values.
  - `L3`: invalid CLI args exit 2; missing `package.json` or unreadable manifest exits 1 cleanly.
  - `L4`: real repository root passes `scripts/check-repo-policy.ts`; multiple simultaneous violations are all reported.
- `test/ci-smoke.test.ts`:
  - `L1`: smoke runner succeeds against the real `mte` entrypoint with isolated temp `HOME` and decoy `.env`.
  - `L2`: stdout/stderr framing and clean exit code.
  - `L3`: fails with clear error when entrypoint is missing or returns non-zero.
  - `L4`: cross-platform path handling and subprocess cleanup without stray processes or files.
- Register all new tests in `test/platform-manifest.json`.
- Verify `bun run lint`, `bun run typecheck`, `bun run check:policy`, `bun run smoke`, and clean `bun test`.
