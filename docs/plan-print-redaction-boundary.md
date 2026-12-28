# Plan: preserve raw token boundaries across generated redaction segments (#75)

**Coordinator sign-off:** approved for this boundary regression patch only, not merge approval. The existing print mode, redaction completion, ANSI follow-up and review plans govern. No changes to provider requests, config discovery, sessions, approvals, markers or NDJSON schema. No new dependencies or unbounded buffering.

## Problem

`redactSegments()` converts `RedactPiece` entries to `SanitizedSegment` entries without carrying the matched source's `firstIsTokenChar`/`lastIsTokenChar`. `redactSegmentsForPrint()` then scans each literal run around a provider-generated `[redacted]` span with `redactSecrets()`, whose defaults reset the left boundary to non-token and leave the right boundary unknown. A short print-only credential adjacent to a provider-generated span is therefore classified as standalone even though the original raw message joined it directly to the provider secret.

## Contract

- Generated `SanitizedSegment` entries carry `firstIsTokenChar` and `lastIsTokenChar` computed from the first and last characters of the raw matched span, and `clipSegments()` preserves these fields when copying or slicing segments. The appended clipping `…` remains a non-generated literal segment.
- `redactSegmentsForPrint()` scans each literal run with `scanRedactPieces(run, patterns, REDACTED_MARKER, { leftIsTokenChar, rightIsTokenChar, final: true })`. The left boundary comes from the previous generated segment's `lastIsTokenChar`, and the right boundary from the next generated segment's `firstIsTokenChar`; without a neighbor the defaults remain `false`/`undefined`. Generated span text is emitted untouched.
- With API key `sk-provider-secret-123` and print-only standalone token `bad`:
  - 401 body `badsk-provider-secret-123` → `HTTP 401: bad[redacted]`.
  - 401 body `sk-provider-secret-123bad` → `HTTP 401: [redacted]bad`.
  - 401 body `bad sk-provider-secret-123 bad` → `HTTP 401: [REDACTED] [redacted] [REDACTED]`.
  - Each case exits 1; plain mode writes `Error: HTTP 401: <message>\n` to stderr with empty stdout, and `--json` writes one error event then one failed empty result with empty stderr.
- A boundary whose raw neighbor character is not a token character keeps the standalone classification (e.g. an API key beginning or ending with punctuation).

## Scope and tests

Worker edits only `src/provider.ts` and `src/print.ts`. Coordinator adds public regression tests to `test/print-secret-redaction.test.ts` for both output modes across left-adjacent, right-adjacent and space-separated cases, plus clipped error bodies that force the generated segment through `clipSegments()`. Hidden holdouts stay outside the PR and add independent generated-segment boundary cases. Verify with `bun run typecheck`, the four targeted print/security/provider files, three consecutive full `bun test` runs, hidden holdouts, the mutation set (including generated-segment boundary carry), and CI on the exact head SHA.
