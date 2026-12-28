# Issue #75 — Share credential redaction with print mode

Coordinator sign-off: approved for implementation. This plan does not authorize a change to the merge gates.

## Goal and scope
Prevent configured credential echoes in plain stdout, NDJSON text/reasoning/tool data/result and error/warning output. Keep the current CLI protocol, terminal text behavior, and provider redaction policy. Do not change sessions, prompts, provider requests, secrets discovery from arbitrary content, or config/environment loading.

## Contract
- Print must use the same credential matching rules as the provider: literal matching, with short secrets matched only as whole tokens; long credentials also match their URI-component encoded and JSON-escaped forms. Include API and Tavily keys, URL credentials recognized by the provider, and sensitive extra-header values and credential parts. Retain the `[REDACTED]` marker already used by print. Non-secret neighboring text, record types and final exit codes stay unchanged.
- Matching a stream (text or shown reasoning) must be independent of how its input is split into deltas. Do not flush a possible match before it can be classified; retain the left context for short tokens, and flush on normal completion or error. Do not buffer an entire response or delay text except the bounded suffix needed for matching. A match split across several deltas must not appear in plain text or any NDJSON record. Deltas and the result must agree on the redacted answer. Formatter must apply redaction to complete record string values; no output after final result.
- Redact raw error strings before whitespace normalization; warning and error routes retain their existing stream, framing and human-readable context. Empty credential strings are ignored. Redaction should not depend on percent encoding being possible for ill-formed UTF-16 input.

## Files and implementation slices
Share the provider's credential collection and matching in `src/provider.ts` or a small leaf module with provider exports preserved. Consume this policy in `src/print.ts`. Keep existing app tests and add coordinator fixtures in `test/print-mode.test.ts` or dedicated leveled test files.

## Verification
L1: output marker and unchanged surrounding text. L2: plain and NDJSON split/literal/URI/JSON echoes with matching terminal result. L3: router error/warning without unmasked credentials, unchanged exit and output channel. L4: URL and header parts, short-token boundaries, shown reasoning, and overlapping prefixes. Private holdouts vary credential and chunk boundaries. Mutate independently: drop short handling, encoded/escaped matching, URL/header collection, or streaming carry. Final merge requires all checks in `CLAUDE.md` at the PR head.
