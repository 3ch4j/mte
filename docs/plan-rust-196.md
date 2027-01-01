# Rust 1.96 maintenance verification plan

Coordinator sign-off: approved for verification and publication as a maintenance PR. This records the existing working-tree changes requested by the owner, not a pre-implementation feature specification. No new feature, protocol, or dependency is proposed. The owner's direction covers the Rust documentation, contributor guide, architecture, and roadmap; the conditional merge instruction applies only after verification.

## Scope and contract

- All four packages inherit Rust 1.96. The committed lockfile must work unmodified on 1.96.0; CI also retains current stable formatting, lint, and cross-platform test/build gates. Fix lints in place rather than suppressing warnings.
- Keep existing v1 formats, public tool contracts, approval and cancellation behavior, streaming, and session compatibility. Do not enable privacy policies, persistent sessions, or MCP in the CLI. No new network services or real credentials in tests.
- Align the current guides, examples, archive and review instructions, dependency automation and release notes with the Rust workspace. Link the historical material by immutable revision; identify the FreeHand, Pi and fx references without claiming a direct port.
- Missing config or model must exit 1 and give supported recovery guidance (`--config`, `MODEL`, `--model`), not suggest a nonexistent setup wizard or picker. An explicit missing file names the path. Reject missing model before any HTTP request for all four protocols. Do not print credentials or use the target project's `.env`.

Affected areas: root manifest, CI and dependency automation, documentation and sample config, Rust workspace source and CLI/provider tests. No lockfile, data migration, version bump of the executable, or release publication.

## Verification

1. L1: workspace metadata, declared minimum, link targets, version and supported flags. L2: local SSE and NDJSON framing with a model override. L3: missing config, missing model on all protocols and denial. L4: interactive streaming and plan-mode state in a disposable terminal. Keep independent holdout fixtures outside Git.
2. Verify the exact PR head in a clean worktree. Run locked builds, format and strict Clippy, three workspace test runs, and targeted mutations in an isolated copy. Capture hands-on release evidence, inspect full logs, and check the exact-head CI jobs before publishing evidence. No merge on stale or incomplete results.
