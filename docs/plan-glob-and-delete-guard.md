# Plan: Read-Only `glob` Tool & Runtime File-Deletion Guard

> **Status:** Approved by owner (2026-12-05).
> **Primary reader:** Implementer / Executor (`omp`) and Coordinator.
> **Target branch:** `system-prompt` (current branch).
> **Prerequisites:** `CLAUDE.md`, `src/tools/guard.ts`, `src/tools/index.ts`, `src/tools/shell.ts`, `src/tools/search.ts`, `src/system.md`.

---

## 1. Goal

Close the two remaining code-level weaknesses identified in our real-task benchmarks:

1. **Read-only `glob` tool (`src/tools/glob.ts`)**: Give the model a fast, safe, auto-approved read-only tool to list and discover files in the workspace without invoking `shell` (`ls`/`find`) and interrupting the user with `[y/n]` prompts.
2. **Runtime file-deletion guard (`src/tools/shell.ts`)**: Hard-block file/directory deletion commands (`rm`, `rmdir`, `unlink`, `shred`, `del`, `erase`, `rd`, `git rm`, `git clean`, `find ... -delete`) in `shell.ts` **before** `spawnTool` runs — enforcing the zero-deletion safety rule even if a model ignores the system prompt or the user previously selected `[a]lways` for `shell`.

## 2. Out of Scope

- No changes to `docs/architecture.md`, `docs/roadmap.md`, `CLAUDE.md`, `src/agent.ts`, `src/provider.ts`, `src/prompt.ts`, `src/ui.ts`, or `src/index.ts`.
- Blocking indirect deletion via arbitrary interpreters (e.g. `python -c "os.remove(...)"` or `make clean`) is out of scope for V1 (handled by `[y/n]` approval on `shell` + system prompt).

---

## 3. Exact Contract

### 3.1 `[NEW] src/tools/glob.ts`

```ts
export const glob: Tool = {
  name: "glob",
  description: "List files matching a glob pattern in the working directory (read-only). Use instead of shell ls/find to discover files.",
  // NOT dangerous: auto-approved read-only tool
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Glob pattern relative to path (e.g. '**/*', 'src/**/*.ts', '*.urdf')" },
      path: { type: "string", description: "Subdirectory to search in, relative to working directory (default '.')" },
      limit: { type: "integer", minimum: 1, description: "Maximum number of file paths to return (default 200)" },
    },
    required: ["pattern"],
  },
  async run(args, { cwd, signal, protectedPaths }) { ... }
};
```

Behavior rules:
1. Validate `pattern = str(args, "pattern")`:
   - If `!pattern.trim()`, throw `new Error("pattern is empty")`.
   - Reject absolute patterns (starts with `/` or `\` or Windows drive like `C:`) or parent traversal segments (`/(^|[\\/])\.\.([\\/]|$)/`) with `new Error(\`pattern must stay inside the working directory: \${pattern}\`)`.
2. Validate `limit = int(args, "limit", 200)`.
3. Validate `path`:
   - If `args.path == null` (omitted or `null`), target is `resolveIn(cwd, ".", protectedPaths)`.
   - Otherwise target is `resolveIn(cwd, str(args, "path"), protectedPaths)`.
   - Call `stat(target)`: if missing (`ENOENT`), throw `new Error(\`directory not found: \${args.path ?? "."}\`)`; if `!st.isDirectory()`, throw `new Error(\`not a directory: \${args.path ?? "."}\`)`.
4. Check `signal.throwIfAborted()` before and during scanning.
5. Scan with `new Bun.Glob(pattern).scan({ cwd: target, dot: false, onlyFiles: true, followSymlinks: false })`:
   - Skip any match inside `.git/` (e.g. `/(^|\/)\.git(\/|$)/` after normalizing to `/`).
   - Resolve `full = resolve(target, entry)`.
   - Verify real path stays inside `root = realpathSync.native(cwd)` (`isInside(root, real)`) and is **not** protected (`!isProtectedReal(real, protectedPaths)`). Silently drop protected paths (never mention or count them) and any symlink escaping `cwd`.
   - Format each kept path as `relative(root, full).replaceAll(sep, "/")`.
6. Sort kept paths lexicographically (`a < b ? -1 : a > b ? 1 : 0`).
7. If `results.length === 0`, return `"No files matched"`.
8. If `results.length > limit`, slice to `limit` and append `\n[showing first ${limit} of ${results.length} files; narrow pattern or path to see more]`.
9. Otherwise return `results.join("\n")`.

### 3.2 `[MODIFY] src/tools/index.ts`

Import `glob` from `./glob.ts` and include it in `tools`:
```ts
export const tools: Tool[] = [read, edit, write, shell, search, glob, web];
```

### 3.3 `[MODIFY] src/tools/shell.ts`

Add exported pure helper `export function findDeleteCommand(command: string): string | undefined` and call it in `shell.run()` right after the empty-command check (before `spawnTool` is ever called):

```ts
const hit = findDeleteCommand(command);
if (hit) {
  throw new Error(`blocked: file deletion is forbidden in mte (${hit}). Ask the user to delete files manually.`);
}
```

Contract for `findDeleteCommand(command: string): string | undefined`:
1. Tokenize the shell command respecting single quotes `'...'`, double quotes `"..."` (note: inside double quotes, `$(...)` and `` `...` `` command substitutions still execute subcommands and MUST be scanned!), and backslash escapes `\x`.
2. Split into command segments on unquoted shell operators: `;`, `&&`, `||`, `|`, `&`, `\n`, `(`, `)`, `{`, `}`, and recursively scan command substitutions `$(...)` and `` `...` ``.
3. For each command segment's tokens:
   - Skip leading env assignments (`^[A-Za-z_][A-Za-z0-9_]*=`).
   - Skip leading transparent wrappers: `sudo` (and its short flags like `-u root`), `env`, `command`, `nohup`, `time`, `nice`, `exec`, `builtin`.
   - For `xargs`: scan the target command token after `xargs` flags (e.g. `xargs -0 rm` → blocked as `"rm"`).
   - Normalize the command executable token: strip outer quotes/backslashes (`\rm`, `'rm'`, `"rm"` → `rm`), take basename after `/` or `\` (`/bin/rm`, `/usr/bin/unlink` → `rm`, `unlink`), lowercase.
   - Block if executable is in: `rm`, `rmdir`, `unlink`, `shred`, `del`, `erase`, `rd` → return that executable name (e.g. `"rm"`).
   - If executable is `git`: skip global git flags (`-C <dir>`, `--git-dir <dir>`, `--git-dir=...`, `--work-tree <dir>`, `--work-tree=...`, `-c <k=v>`, `--no-pager`, `-p`, etc.); if the subcommand is `rm` or `clean`, return `"git rm"` or `"git clean"`.
   - If executable is `find`: if any argument token in that segment is `-delete`, return `"find -delete"`.
4. Must NOT false-positive on:
   - `echo "rm -rf foo"` or `echo 'git clean -fd'` (inside quotes as arguments to `echo`)
   - `grep rm README.md`, `cat firmware/rm_notes.txt`, `arm-none-eabi-gcc --version`, `chmod +x script.sh`
   - `git status`, `git diff`, `git commit -m "rm old file"`, `git log --grep="rm"`
   - `find . -name '*.c'` (no `-delete`)
5. Must block:
   - `rm foo.txt`, `rm -rf logs/`, `/bin/rm foo`, `\rm foo`, `'rm' foo`, `"rm" foo`
   - `ls && rm foo.txt`, `true; rm -f a`, `echo $(rm foo.txt)`, ``echo `rm foo.txt` ``
   - `sudo rm -rf dir`, `env rm foo`, `command rm foo`, `find . -name '*.tmp' | xargs rm`
   - `rmdir build`, `unlink a.txt`, `shred secret.txt`
   - `git rm foo.txt`, `git -C sub rm foo.txt`, `git clean -fd`
   - `find . -name '*.log' -delete`

### 3.4 `[MODIFY] src/system.md`

Update `# Tools` and `# Agent Loop & Tool Coordination` concisely to include `glob`:
- Add bullet under `# Tools`:
  `- \`glob\`: list files matching a glob pattern inside the working directory (read-only). Prefer it over \`shell\` \`ls\`/\`find\` to discover files.`
- Update pipeline line under `# Agent Loop & Tool Coordination` to include `glob` alongside `search` and `read`:
  `glob`/`search` -> `read` -> `web` (if needed) -> `edit`/`write` -> `shell` (build/test/sim), and explicitly mention using `glob` instead of `shell` `ls`/`find`.

---

## 4. Test Plan (`L1`–`L4` required by CI)

1. **`[NEW] test/glob.test.ts`** — `describe("L1 ...")`, `L2`, `L3`, `L4`:
   - `L1`: lists matching files sorted lexicographically, respects `path` subdirectory, returns `"No files matched"` when empty, `glob.dangerous` is falsy.
   - `L2`: `limit` truncates with `[showing first ...]` note, `null` for optional `path`/`limit` uses defaults, skips `.git/` internals, normalizes separators to `/`.
   - `L3`: rejects empty pattern, absolute pattern (`/etc/*`), traversal pattern (`../**`), path outside `cwd`, missing directory, non-directory path, pre-aborted `AbortSignal`.
   - `L4`: silently drops `protectedPaths` (never shown or counted), silently drops symlinks escaping `cwd`.
2. **`[NEW] test/shell-delete-guard.test.ts`** — `describe("L1 ...")`, `L2`, `L3`, `L4`:
   - `L1`: `findDeleteCommand` blocks direct `rm`, `rmdir`, `unlink`, `shred`, `git rm`, `git clean`, `find ... -delete`; `shell.run` throws `/blocked: file deletion is forbidden/` without deleting the file on disk.
   - `L2`: blocks chained/obfuscated forms (`ls && rm a`, `true; /bin/rm a`, `\rm a`, `'rm' a`, `$(rm a)`, `` `rm a` ``, `sudo rm -rf a`, `git -C sub rm a`, `echo a | xargs rm`).
   - `L3`: allows benign commands without false positives (`echo "rm -rf"`, `grep rm file`, `arm-none-eabi-gcc`, `git commit -m "rm old"`, `find . -name '*.ts'`, `ls -la`).
   - `L4`: real `shell.run` on a temp file with `rm target.txt` rejects AND leaves `target.txt` intact on disk; `echo "rm -rf"` executes normally.

---

## 5. Verification

1. `bun run typecheck` — 0 errors.
2. `bun test` — 100% pass across all files.
3. CI level check: `bun test -t '^(?!L[1-4] )'` matches 0 tests.
