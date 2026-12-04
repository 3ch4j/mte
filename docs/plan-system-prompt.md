# Plan: Dynamic System Prompt & `AGENTS.md` Memory (Roadmap Step 2)

> **Status:** **Approved 2026-12-04** (owner authorized senior-dev coordinator sign-off on all decisions, including `docs/architecture.md` and `docs/roadmap.md`, and merge to `main` once all conditions pass).
> **Primary reader:** Implementer / Executor (`omp`) and Coordinator.
> **Target branch:** `feat/system-prompt-dynamic` off `main` (Path A — supersedes stale PR #11).
> **Prerequisites to read first:** `CLAUDE.md`, `docs/architecture.md` §4–§5, `docs/roadmap.md` Step 2, `src/prompt.ts`, `src/index.ts` (lines 195–205, 370–380), `test/repl.test.ts` (lines 295–365).

---

## 1. Current State Snapshot

Measured against `main` at commit `36fce59`:

| Area | Current state on `main` | Gap to close |
|---|---|---|
| `src/prompt.ts` | `buildSystem()` takes no arguments and returns `Bun.file(join(import.meta.dir, "system.md")).text()` verbatim. | Add `isGitRepo(cwd)` and dynamic tail (`# Environment` + optional `~/.mte/AGENTS.md` and `<cwd>/AGENTS.md`). |
| `src/index.ts` | Line 375 calls `await buildSystem().catch((e) => die(e, " (system prompt)"))`. | Pass `cwd`: `buildSystem(cwd)`. |
| `docs/roadmap.md` | Step 2 has 1 of 3 boxes checked (`system.md` + `prompt.ts` static). Step 2b has a hard gate: *"Do not start Step 3 while Step 2 is not fully ticked."* | Tick both remaining Step 2 checkboxes. |
| `docs/architecture.md` | Directory tree line 12 and §4 line 199 state *"dynamic part later"* / *"still to come"*. | Update to reflect the shipped dynamic prompt and `AGENTS.md` loading. |
| `test/repl.test.ts` | Line 351–364 asserts exact byte-for-byte equality `messages[0].content === system.md`. Lines 300 & 1471 forward host `HOME`/`USERPROFILE` to spawned `mte`. | Update the assertion to check the static prefix + `# Environment` block, and isolate `HOME`/`USERPROFILE` so a host `~/.mte/AGENTS.md` cannot break tests. |
| Open PR #11 (`feat/system-prompt`) | Opened 12 days ago before the rename to `mte`. Uses `~/.harness/AGENTS.md` (wrong path), uses `import ... with { type: "text" }` + `src/text.d.ts` (violates `architecture.md` §4 under `bun check`), and conflicts with `main`. | Supersede via Path A or Path B (§2). |

---

## 2. Ways to Complete This PR

### 2.1 Branch & PR Strategy

| Path | How it works | Pros | Cons |
|---|---|---|---|
| **Path A (Recommended): Fresh branch + new PR** | Cut `feat/system-prompt-dynamic` from `main` (`36fce59`). Open a new PR referencing and closing stale PR #11 (`Supersedes #11`). | Clean linear diff, no merge conflicts with post-rename `main`, no force-push history clutter. | Closes PR #11 instead of reusing its PR number. |
| **Path B: Reuse PR #11 (`feat/system-prompt`)** | Reset/rebase `feat/system-prompt` onto `main`, replace `src/prompt.ts` & tests with this spec, remove `src/text.d.ts`, and force-push (`--force-with-lease`). | Keeps PR #11's URL and discussion thread. | Requires force-push and rewriting almost every line of the old PR anyway. |

### 2.2 Technical Design Choices & Alternatives Considered

| Topic | Chosen approach | Alternative(s) considered | Why chosen |
|---|---|---|---|
| Reading `system.md` | `Bun.file(join(import.meta.dir, "system.md")).text()` | `import system from "./system.md" with { type: "text" }` + `src/text.d.ts` | `docs/architecture.md` §4 explicitly forbids text imports because their type is unreliable under `bun check` (`bun run typecheck`). |
| Git repo detection | `isGitRepo(cwd)`: walk upward from `resolve(cwd)` checking `existsSync(join(dir, ".git"))` | Reuse `checkGit(cwd)` (spawns `git rev-parse`) | Zero process spawn; works even when `git` is slow, broken, or missing; handles normal repos, subdirs, worktrees (`.git` file), and submodules (`.git` file); does not block agent creation on the 2 s `checkGit` race. |
| Time & home injection for tests | Optional `opts?: { home?: string; now?: Date }` on `buildSystem` | Mutate `process.env.HOME` or mock `Date` globally | Pure dependency injection keeps unit tests parallel-safe and cross-platform (Windows uses `USERPROFILE`, POSIX uses `HOME`). |
| Duplicate memory path (`cwd === ~/.mte`) | Compare `resolve(globalPath) === resolve(projectPath)`; if equal, emit only `# AGENTS.md (global)` | Load the same file twice under both headings | Prevents wasting tokens and confusing the model with duplicated instructions when the user runs `mte` inside `~/.mte`. (Confirm in §10 Open Decisions.) |
| `AGENTS.md` size cap | No truncation in V1 (send whole file) | Clip at 30 KB like tool output | Matches `docs/architecture.md` §5 and `write`/`edit` V1 rules; context budgeting belongs to Roadmap Step 4. |

---

## 3. Goal & Acceptance Criteria (Definition of Done)

**Goal (one sentence):** Append a session-scoped dynamic block (`# Environment` with `cwd`, OS, local date, git repo status; plus optional `~/.mte/AGENTS.md` and `<cwd>/AGENTS.md`) after the fixed `system.md` prefix in `buildSystem()`, built once at startup so the static prefix stays prompt-cacheable.

**Done when all boxes are checked:**
- [ ] `buildSystem(cwd, opts?)` returns the fixed `system.md` head byte-identical to `src/system.md` (trimmed only at trailing whitespace before the separator) followed by `# Environment` and any non-empty `AGENTS.md` sections.
- [ ] `isGitRepo(cwd)` returns `true` for a repo root, nested subdirectory, worktree (`.git` file), and submodule (`.git` file), and `false` outside any repo.
- [ ] `~/.mte/AGENTS.md` (global) is loaded before `<cwd>/AGENTS.md` (project); missing or all-whitespace files add no section; non-`ENOENT` read errors throw `cannot read <path>: <reason>`.
- [ ] `src/index.ts` passes `cwd` to `buildSystem(cwd)` once at startup before `createAgent(...)`; `/model` and `/thinking` do not rebuild or duplicate the system message.
- [ ] `test/prompt.test.ts` (coordinator black-box L1–L4) passes, `test/repl.test.ts` passes, all existing tests pass, and `bun run typecheck` has 0 errors.
- [ ] CI matrix (`ubuntu-latest`, `windows-latest`, `macos-latest`) is green on the PR head commit, including the `Every test belongs to a level` check.
- [ ] Mutation check achieves 100% score on all non-equivalent mutants (§8.2) and pass evidence artifact is published.
- [ ] `docs/architecture.md` and `docs/roadmap.md` are updated (with owner sign-off).

---

## 4. Out of Scope

Do **not** implement any of the following in this PR (discuss with coordinator first if needed):

- Per-turn dynamic values (wall-clock time, `git status`, current branch, dirty file count, token count) — these bust provider prompt caches.
- Walking parent directories for ancestor `AGENTS.md` files (monorepo inheritance); only `~/.mte/AGENTS.md` and `<cwd>/AGENTS.md` are loaded in V1.
- Supporting `CLAUDE.md`, `.cursorrules`, or other filenames.
- A dedicated memory tool (the model uses `edit`/`write` directly per `docs/architecture.md` §5).
- A `/reload` command to re-read `AGENTS.md` mid-session.
- Token limits, clipping, or summarization of `AGENTS.md` (belongs to Step 4).
- Changes to `src/system.md`, `src/agent.ts`, `src/provider.ts`, `src/ui.ts`, `src/term.ts`, or `src/tools/*`.
- Creating `src/text.d.ts` or switching `system.md` to a text import.

---

## 5. Exact Contract (`src/prompt.ts`)

### 5.1 Exports & Signatures

```ts
export function isGitRepo(cwd: string): boolean;

export async function buildSystem(
  cwd: string,
  opts?: { home?: string; now?: Date },
): Promise<string>;
```

### 5.2 `isGitRepo(cwd: string): boolean`

1. Normalize starting directory: `let dir = resolve(cwd);` (so relative paths such as `"."` or `"sub"` walk all the way to the filesystem root instead of stopping at `dirname(".") === "."`).
2. Loop:
   - If `existsSync(join(dir, ".git"))` is `true`, return `true`.
   - Compute `const parent = dirname(dir);`.
   - If `parent === dir`, return `false`.
   - Set `dir = parent` and repeat.
3. Matches both `.git` directories (standard repo) and `.git` files (worktrees, submodules). Does not spawn `git`.

### 5.3 Memory File Reading (`readMemory(path: string): Promise<string | undefined>`)

1. Read with `Bun.file(path).text()`.
2. On error `e`:
   - If `(e as { code?: string })?.code === "ENOENT"`, return `undefined` (missing file or missing `~/.mte/` directory is normal).
   - For **any other error** (e.g., `EISDIR` when `AGENTS.md` is a directory, `EACCES`/`EPERM` permission denied, `ENOTDIR` when `~/.mte` is a regular file), throw:
     ```ts
     throw new Error(`cannot read ${path}: ${errText(e)}`);
     ```
     (Reuse `errText` from `./agent.ts` or `e instanceof Error ? e.message : String(e)` so the message never prints `[object Object]`.)
3. Trim outer whitespace: `const body = text.trim();`.
   - If `body === ""` (empty or whitespace-only: spaces, tabs, `\r`, `\n`), return `undefined` (no heading emitted).
   - Otherwise return `body` (internal newlines, blank lines, headings, and indentation preserved verbatim).

### 5.4 Prompt Assembly & Exact Output Format

1. Compute paths:
   - `const home = opts?.home ?? homedir();`
   - `const globalPath = join(home, ".mte", "AGENTS.md");`
   - `const projectPath = join(cwd, "AGENTS.md");`
   - `const sameMemory = resolve(globalPath) === resolve(projectPath);`
2. Read `system.md` and memory files in parallel with `Promise.all`:
   - `Bun.file(join(import.meta.dir, "system.md")).text()`
   - `readMemory(globalPath)`
   - `sameMemory ? Promise.resolve(undefined) : readMemory(projectPath)`
3. Compute local calendar date from `const d = opts?.now ?? new Date();`:
   ```ts
   const date = `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
   ```
   - Must use **local** getters (`getFullYear`, `getMonth`, `getDate`), **not** `toISOString().slice(0, 10)` (which uses UTC and can be off by one day for the user).
4. Assemble sections in strict order:
   ```ts
   const parts: string[] = [
     fixed.trimEnd(),
     [
       "# Environment",
       "",
       `- cwd: ${cwd}`,
       `- os: ${platform()} ${arch()}`,
       `- date: ${date}`,
       `- git repo: ${isGitRepo(cwd) ? "yes" : "no"}`,
     ].join("\n"),
   ];
   if (globalMem) parts.push(`# AGENTS.md (global)\n\n${globalMem}`);
   if (projectMem) parts.push(`# AGENTS.md (project)\n\n${projectMem}`);
   return parts.join("\n\n") + "\n";
   ```
5. Exact example output when both memory files exist:
   ```markdown
   <exact contents of src/system.md with trailing whitespace trimmed>

   # Environment

   - cwd: /path/to/project
   - os: linux x64
   - date: 2026-12-04
   - git repo: yes

   # AGENTS.md (global)

   <trimmed ~/.mte/AGENTS.md>

   # AGENTS.md (project)

   <trimmed <cwd>/AGENTS.md>
   ```
   Always ends with exactly one trailing `\n`.

### 5.5 Wiring in `src/index.ts`

- Line 375 changes from:
  ```ts
  const system = await buildSystem().catch((e) => die(e, " (system prompt)"));
  ```
  to:
  ```ts
  const system = await buildSystem(cwd).catch((e) => die(e, " (system prompt)"));
  ```
- Failure behavior: `die(e, " (system prompt)")` prints `Error: cannot read <path>: <reason> (system prompt)` (cleaned of ANSI/control characters, single line, no stack) to stderr and exits with code `1`.
- Cache invariant: `buildSystem(cwd)` runs **once** before `createAgent({ ..., system })`. Switching models (`/model`) or reasoning levels (`/thinking`) does not rebuild `system`.

---

## 6. Security, Config & Edge Cases

| Case | Expected behavior |
|---|---|
| Missing `~/.mte/` directory or missing `AGENTS.md` | `ENOENT` → silently omitted; no `# AGENTS.md` heading in prompt. |
| Empty or whitespace-only `AGENTS.md` (`""`, `"  \n\t\r\n"`) | Treated as absent; no `# AGENTS.md` heading in prompt. |
| `AGENTS.md` is a directory (`EISDIR`) or unreadable (`EACCES`) | Startup fails with `Error: cannot read <path>: ... (system prompt)` and exit code 1. Never silently skipped. |
| `~/.mte` is a regular file instead of a directory (`ENOTDIR`) | Startup fails with `cannot read <path>: ...` (not silently skipped, since error code is `ENOTDIR`, not `ENOENT`). |
| `cwd` is `~/.mte` (same file for global and project) | Deduplicated via `resolve(globalPath) === resolve(projectPath)`; included once under `# AGENTS.md (global)`. |
| `cwd` is a relative path (e.g. `"."`, `"sub/dir"`) | `isGitRepo` resolves `cwd` before walking up; `- cwd: <cwd>` prints the `cwd` string passed in. |
| `cwd` contains spaces, Unicode, or accented characters | Preserved verbatim in `- cwd: ...` and in `<cwd>/AGENTS.md` path lookup. |
| `AGENTS.md` has UTF-8 BOM (`\uFEFF`) | `Bun.file().text()` strips BOM; leading text is clean. |
| `AGENTS.md` has CRLF (`\r\n`) or internal blank lines | Outer whitespace trimmed; internal content preserved verbatim. |
| Large `AGENTS.md` (e.g. 200 KB) | Included whole without clipping. |
| Symlinked `AGENTS.md` | Followed normally by `Bun.file().text()`; dangling symlink produces `ENOENT` (treated as absent). |
| `mte` config isolation (`--no-env-file`) | `buildSystem` does not read `.env` or any API keys; only reads `system.md` and the two `AGENTS.md` files. |
| Cross-platform (Linux, macOS, Windows) | `node:path` `join`/`dirname`/`resolve` and `node:os` `homedir`/`platform`/`arch` handle Windows drive roots (`C:\`), backslashes, and `USERPROFILE` cleanly. |
| Host contamination in `test/repl.test.ts` | `test/repl.test.ts` forwards host `HOME`/`USERPROFILE` to spawned `mte`. Tests that assert prompt content must isolate `HOME`/`USERPROFILE` to a temp dir so a developer's personal `~/.mte/AGENTS.md` never causes false failures. |

---

## 7. Executor Build Plan (Step-by-Step Slices)

Execute in this exact order. Run `bun run typecheck` and `bun test` after each slice.

### Slice 1 — Branch Setup
1. Ensure working tree is clean on `main` (`git status`, `git checkout main && git pull --ff-only`).
2. Create feature branch:
   - **Path A (Recommended):** `git checkout -b feat/system-prompt-dynamic`
   - **Path B:** `git checkout feat/system-prompt && git reset --hard main`

### Slice 2 — Core Implementation (`src/prompt.ts` & `src/index.ts`)
1. Edit `src/prompt.ts`:
   - Import `existsSync` from `"node:fs"`, `arch, homedir, platform` from `"node:os"`, `dirname, join, resolve` from `"node:path"`, and `errText` from `"./agent.ts"`.
   - Implement `isGitRepo(cwd: string): boolean` (§5.2).
   - Implement internal `readMemory(path: string): Promise<string | undefined>` (§5.3).
   - Update `buildSystem(cwd: string, opts: { home?: string; now?: Date } = {}): Promise<string>` (§5.4).
   - Keep file concise, no classes, no extra dependencies, no `src/text.d.ts`.
2. Edit `src/index.ts`:
   - Line 375: change `buildSystem()` to `buildSystem(cwd)`.
3. Verify: `bun run typecheck` must pass with 0 errors.

### Slice 3 — Update Existing REPL Test (`test/repl.test.ts`)
1. Inspect `test/repl.test.ts` lines 351–364 (`the static system prompt is sent first and exactly once...`).
2. Update the test so it:
   - Isolates `HOME` and `USERPROFILE` to an empty temp directory (or verifies without host `~/.mte/AGENTS.md` interference).
   - Asserts `r.bodies[0].messages[0].role === "system"`.
   - Asserts `r.bodies[0].messages[0].content.startsWith(md.trimEnd() + "\n\n# Environment\n")` (proves fixed `system.md` is first, byte-for-byte, for cacheability).
   - Asserts the dynamic block includes `- cwd: ${dir}` and `- git repo: yes`.
   - Keeps `expect(r.bodies[0].messages.filter((m: { role: string }) => m.role === "system")).toHaveLength(1)`.
3. Run `bun test test/repl.test.ts` — must be 100% green.

### Slice 4 — Coordinator Black-Box Tests (`test/prompt.test.ts`)
> Per `CLAUDE.md`, the coordinator writes `test/prompt.test.ts` black-box from §5–§6 without reading the implementation. The implementer makes it pass and never edits or deletes coordinator tests without agreement.

- Every `describe(...)` block **must** start with `L1 `, `L2 `, `L3 `, or `L4 ` (required by `.github/workflows/ci.yml`'s `Every test belongs to a level` check).
- Run `bun test test/prompt.test.ts` and full `bun test`.

### Slice 5 — Docs & Roadmap (Requires Owner Sign-Off)
1. `docs/architecture.md`:
   - Line 12: update `prompt.ts` comment from `# buildSystem(): reads system.md at startup (dynamic part later)` to `# buildSystem(): system.md + dynamic environment & AGENTS.md`.
   - §4 (line 199): update the paragraph to record that `buildSystem(cwd, opts?)` reads `system.md` via `Bun.file(...)`, appends `# Environment` (`cwd`, `os`, local `date`, `git repo` via `.git` walk), and appends non-blank `~/.mte/AGENTS.md` and `<cwd>/AGENTS.md` once at startup.
2. `docs/roadmap.md`:
   - Under `## Step 2: System prompt and long-term memory`, tick both remaining boxes:
     - `- [x] buildSystem() dynamic part: cwd, OS, date, whether it is a git repo`
     - `- [x] Load ~/.mte/AGENTS.md and <cwd>/AGENTS.md`

### Slice 6 — Manual Hand-Test & Verification
1. Run `bun run typecheck`.
2. Run `bun test` **3 times** consecutively (verify zero flakiness).
3. Run the exact CI level checks locally:
   ```bash
   bun test -t "^L1 "
   bun test -t "^L2 "
   bun test -t "^L3 "
   bun test -t "^L4 "
   bun test -t '^(?!L[1-4] )' # must report matched 0 tests
   ```
4. Hand-test in a temp directory:
   - Create temp project dir with `AGENTS.md` containing a unique instruction (e.g. `"Always end replies with [PROJECT-OK]."`).
   - Run `mte` and verify the model follows it, and verify startup fails cleanly with a 1-line `Error: cannot read ...` if `AGENTS.md` is replaced by a directory.
5. Commit cleanly (e.g. `feat(prompt): dynamic system prompt and AGENTS.md memory`), push branch, and open PR (referencing `Supersedes #11` if using Path A).

### Files Summary

| File | Action | Notes |
|---|---|---|
| `src/prompt.ts` | Modify | Add `isGitRepo`, `readMemory`, updated `buildSystem(cwd, opts?)` |
| `src/index.ts` | Modify | Pass `cwd` to `buildSystem(cwd)` on line 375 |
| `test/repl.test.ts` | Modify | Update static-only assertion on lines 351–364 + isolate `HOME` |
| `test/prompt.test.ts` | Create (Coordinator) | Black-box L1–L4 unit + E2E tests |
| `docs/architecture.md` | Modify (Owner sign-off) | Update tree comment + §4 |
| `docs/roadmap.md` | Modify (Owner sign-off) | Tick Step 2 remaining boxes |

---

## 8. Test Plan & Mutation Matrix (Coordinator Black-Box)

### 8.1 Test Levels (`test/prompt.test.ts`)

- **`describe("L1 contract basics")`**
  - Fixed `system.md` text appears first, byte-for-byte (`.trimEnd()`), strictly before `# Environment`.
  - `# Environment` contains `- cwd: <cwd>`, `- os: <platform> <arch>`, `- date: YYYY-MM-DD`, `- git repo: no` (outside repo), and ends with `\n`.
  - `isGitRepo(cwd)` returns `true` and prompt contains `- git repo: yes` when `<cwd>/.git` exists.
  - Both `~/.mte/AGENTS.md` and `<cwd>/AGENTS.md` are loaded in order: `# AGENTS.md (global)` before `# AGENTS.md (project)`.
  - **E2E (`describe("L1 end to end: index.ts sends it")`)**: spawn real `src/index.ts` with isolated `HOME`/`USERPROFILE` against a fake SSE server; verify the first request has exactly 1 `system` message containing `system.md`, `- cwd: <cwd>`, global `AGENTS.md`, and project `AGENTS.md`.
- **`describe("L2 format and framing")`**
  - Local date is zero-padded (`2026-01-05` for `new Date(2026, 0, 5)`), and uses local calendar day (not UTC) around midnight boundary.
  - Missing memory files and all-whitespace memory files (`""`, `" \t\r\n"`) add no `# AGENTS.md` section.
  - Leading/trailing whitespace in `AGENTS.md` is trimmed while internal blank lines, markdown headings, and indentation are kept verbatim; sections are separated by `\n\n` with no triple newlines.
  - Worktree (`.git` regular file) and nested subdirectory (`<repo>/src/deep`) both report `isGitRepo(...) === true`.
  - Global-only (no project file) and project-only (no global file) each render only their own heading.
- **`describe("L3 errors and recovery")`**
  - Unreadable memory file (e.g., `~/.mte/AGENTS.md` is a directory → `EISDIR`, or `<cwd>/AGENTS.md` is a directory) rejects with `/cannot read .*AGENTS\.md/`.
  - `~/.mte` as a regular file (`ENOTDIR`) rejects with `/cannot read .*AGENTS\.md/` (not silently ignored).
  - Real `src/index.ts` E2E startup failure when `<cwd>/AGENTS.md` is a directory: exits with code `1`, stderr prints one `Error: cannot read ... (system prompt)` line without stack trace.
  - Determinism: calling `buildSystem(cwd, { home, now })` twice returns byte-identical strings.
- **`describe("L4 real-world edges")`**
  - Large memory file (200 KB) is included whole, not clipped.
  - `cwd` with spaces and non-ASCII Unicode (e.g. `dự án có dấu cách`) survives verbatim.
  - Relative `cwd` (e.g. `"."` inside a repo subdir) still detects `isGitRepo` accurately.
  - Deduplication: when `cwd` is `~/.mte`, `AGENTS.md` is included once (`# AGENTS.md (global)`), not duplicated.
  - Multiple turns in E2E (including after `/model` switch): system message remains identical and appears exactly once per request.

### 8.2 Expected Mutants (100% Kill Target)

| # | Mutant (drawn from spec & real-world pitfalls) | Expected killer test |
|---|---|---|
| 1 | Put `# Environment` before `system.md` (breaks prompt caching) | L1 order check |
| 2 | Read `~/.harness/AGENTS.md` instead of `~/.mte/AGENTS.md` | L1 global memory |
| 3 | Put project `AGENTS.md` before global `AGENTS.md` | L1 global-before-project |
| 4 | Use `toISOString().slice(0, 10)` (UTC) instead of local date | L2 local date boundary |
| 5 | Omit zero-padding on month/day (`2026-1-5`) | L2 zero-padded date |
| 6 | Emit empty `# AGENTS.md (global)` heading when file is missing or whitespace-only | L2 missing/blank |
| 7 | Swallow all read errors (not just `ENOENT`) | L3 `EISDIR` / `ENOTDIR` |
| 8 | Omit file path in read error message | L3 error regex |
| 9 | Check only `join(cwd, ".git")` without walking parent dirs | L2 nested subdir |
| 10 | Check `statSync(...).isDirectory()` instead of `existsSync` (breaks worktrees/submodules) | L2 `.git` file worktree |
| 11 | Do not `resolve(cwd)` in `isGitRepo` (relative path misses parent `.git`) | L4 relative `cwd` |
| 12 | Clip memory file at 30 KB | L4 200 KB file |
| 13 | Duplicate `AGENTS.md` when `cwd === ~/.mte` | L4 dedupe |
| 14 | Forget to pass `cwd` in `src/index.ts` | L1 E2E (`- cwd:`) |

---

## 9. Review, Evidence & Merge Checklist

Per `CLAUDE.md`:
1. Implementer pushes branch and notifies coordinator.
2. Owner runs `/simplify` and `/code-review` (max 3 review rounds; round 2–3 diff-only; no repeats).
3. Coordinator grades `test/prompt.test.ts` against the mutation table (§8.2) — every non-equivalent mutant must be caught.
4. Coordinator publishes the **Pass Evidence** artifact containing:
   - Problem statement (what L1–L4 check and why).
   - Logs: `bun test` ×3, `bun run typecheck`, and CI run log for the head commit.
   - Screenshots of the test and CI runs.
   - Metrics: pass/fail & duration per level + mutation score.
   - Detailed measurement table (1 row per mutant + killer test).
5. Because this PR modifies `docs/architecture.md` and `docs/roadmap.md`, confirm **explicit owner sign-off** before running `gh pr merge <n> --squash`.
6. If Path A was used, close PR #11 with a comment linking to the merged PR.

---

## 10. Resolved Decisions (Signed Off 2026-12-04)

| # | Decision | Final choice |
|---|---|---|
| 1 | Branch / PR strategy (§2.1) | **Path A:** fresh branch `feat/system-prompt-dynamic` off `main`, close stale PR #11 after merge |
| 2 | `cwd === ~/.mte` duplicate `AGENTS.md` | Deduplicate: emit `# AGENTS.md (global)` once |
| 3 | Sign-off for `docs/architecture.md` + `docs/roadmap.md` updates | Approved to update both docs in this PR per Slice 5 |
