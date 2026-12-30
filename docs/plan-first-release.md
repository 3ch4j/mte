# Issue #74 — Version and document the first mte release

Coordinator sign-off: approved for implementation. Review and merge gates follow `docs/review-workflow.md`. The release tag must target the exact merged release commit, never a topic commit or a commit that still declares version 0.0.0.

## Contract
- `package.json` is the version source; bump it to `0.1.0`. `mte --version` and `mte -v` print exactly `0.1.0` plus newline, exit 0, and do not load user configuration, start onboarding, or contact a provider. `mte --help` shows the version and documents both aliases. Preserve the provider CLI, print flags, and existing parser behavior for other invocations.
- Add `CHANGELOG.md` summarizing the shipped steps, including the hardening changes, without claiming the unpublished stash is shipped. Document the existing Bun installation and version command. Keep the package private, raw TypeScript entry point and dependency surface unchanged; no npm publication.
- After the version PR passes all gates and merges, the coordinator may tag `v0.1.0` on that merged commit and verify the remote tag does not already exist before creating it. No tag/release while evidence is incomplete.

## Files and tests
`package.json`, `src/index.ts`, `src/print.ts`, `CHANGELOG.md`, optional `README.md`, and focused CLI fixtures. L1: flags print the package version; L2: help format and aliases; L3: version succeeds despite missing/invalid config; L4: normal CLI and print behavior still use current routing. Use fake/local fixtures only and keep version/output tested without real configuration.
