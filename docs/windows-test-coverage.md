# Windows test coverage note (issue #76)

This note records the focused changes from `docs/plan-windows-test-coverage.md`; CI, not this note, is the Windows execution evidence.

## Shared across POSIX and Windows
- `test/edit.test.ts` uses directory junctions on Windows (`dirLink`, no developer privilege) for the directory-link cases:
  - real target shown in approval block, ask prompt, tool head and start line
  - a directory link inside cwd is not a file
  - `replaceFile` refuses a checked directory swapped for a link and still writes nothing outside or into the existing target
  - `replaceFile` refuses before `mkdir` when an ancestor directory becomes a link and creates nothing outside
- `test/shell-contract.test.ts` exercises the supported Bun Shell subset on every platform: echo/pipes/`&&`, command
  substitution, `if/then`, `2>&1`, and expected stdout/stderr plus `exit code:` with a non-zero exit, using `bun` (installed
  on every runner) rather than a POSIX-only utility. The dash-leading command test also runs everywhere.

## Residual POSIX-only assertions in the touched/related files (explained, not silent no-ops)
- File-symlink tests (`edit.test.ts`, `security.test.ts`): creating file symlinks on Windows may require developer/admin
  privilege. Directory-junction equivalents cover the no-privilege directory-link paths.
- `chmod`/mode tests (`edit.test.ts`): POSIX mode bits (`0o000`, `0o444`, `0o750`, `0o600`, special bits) have no Windows
  chmod equivalent here. This note does not claim a Windows ACL guarantee the product does not implement.
- FIFO test (`edit.test.ts`): Windows has no `mkfifo` FIFO filesystem entry.
- Bash-only shell checks (`shell-contract.test.ts`): `for` loops, heredocs, `$(( ))`, `>&2`, `> /dev/null 2>&1`, `set -e`,
  and the Bash process-group timeout test stay POSIX-only; the supported Bun Shell subset is covered on Windows instead.

## Verification
- Linux focused run and typecheck pass locally.
- Windows/macOS execution must be confirmed by CI on the PR head; residual skips reported by CI remain a gating/owner
  decision and this note does not call the merge gate PASS.
