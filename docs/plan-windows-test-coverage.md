# Issue #76 — Exercise Windows-specific filesystem and shell behavior

Coordinator sign-off: approved for implementation. This plan does not waive any skip/merge rule or change production security behavior.

## Baseline
On `main` at `47690d0`, CI run [51974019540](https://github.com/3ch4j/mte/actions/runs/51974019540) shows 62 actual skips on Windows (L1/2/3/4: 1/10/22/29), 2 on macOS, and 2 on Ubuntu. The issue's 65 is a static approximation, not a measured Windows run. In particular, some POSIX mode, FIFO, signal and raw-PTY assertions have no Windows equivalent.

## Contract and boundaries
- Share existing directory-link edit/replace tests across POSIX and Windows using directory junctions on Windows, keeping assertions that replacement never writes outside the checked parent and leaves existing files unchanged. Do not assume developer privileges for file symlinks. Consider additional direct equivalents only if justified.
- Exercise the actually supported Bun Shell subset on Windows beyond echo/pipe, including an error and expected stdout/stderr, using commands that do not depend on Git Bash. Keep the Bash-specific contract on POSIX intact.
- Explicitly explain unsupported POSIX-only assertions; do not claim Windows chmod equivalence or a Windows ACL guarantee the product does not implement. Do not suppress test output, rewrite covered assertions into no-ops, change CLAUDE.md or modify CI to accept skips implicitly.

## Slices and verification
Update `test/edit.test.ts`, `test/shell-contract.test.ts`, and optionally a focused CI coverage note. Run focused tests and typecheck. CI must provide the Windows execution evidence; report residual skips rather than calling the merge gate PASS. An explicit owner decision is needed on residual platform-specific skips or a follow-up implementing equivalent verification.
