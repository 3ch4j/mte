# Issue #71 — Refresh the architecture guide from current source

Coordinator sign-off: approved for drafting. The owner must explicitly approve the architecture diff before merge.

## Scope and acceptance
Edit `docs/architecture.md` only apart from this plan. Correct the directory map and tool table against `src/tools/index.ts`: all eleven names and their approvals; v2 memory actions/scopes; skill read/list versus mutating actions; POSIX Bash and Windows Bun Shell fallback. Add sections for print mode, editable transcript and `/tree`; describe CLI usage, output and lifecycle boundaries accurately. Summarize existing security guarantees and link the implementation plan; avoid claims stronger than current behavior. Include the shared-redaction change only once it is actually on `main`.

## Verification
Cross-check every new claim against the active contracts and code. Check new links and review only docs changes. Do not change production code, the roadmap or merge policy. Keep the PR draft pending owner sign-off and the ordinary evidence gate.
