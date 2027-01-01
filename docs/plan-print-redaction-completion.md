# Plan: finish print-mode credential redaction (#75)

**Coordinator sign-off:** approved as the completion plan for [issue #75](https://github.com/bachlongvi/xlr/issues/75). This is a plan, not verification or merge approval.

## Starting point and decision

`fix/75-print-` starts at `47690d0`, the same commit as `main` at inspection. [PR #81](https://github.com/bachlongvi/xlr/pull/81) already targets this issue from `fix/75-print-redaction` on the same base. Its `d522cd5` contains the original plan and public tests; `83f63fe` is the proposed fix. **Reuse that work rather than write a second redactor or open a competing PR.**

At implementation handoff, refresh the issue, PR head and merge base. If #81 is still open, use it as the single delivery PR: integrate this plan there, extend the contract tests and fix only uncovered gaps. Bring the verified change back to this branch from `main` after merge. If #81 has already landed, sync with `main` first and pursue only reproducible residual failures. If closed unmerged, port the test commit before the fix on this branch and verify anew. Do not assume a previous head's evidence applies.

## Why the current branch leaks

- `src/print.ts:200–258,379` drops secrets shorter than eight characters, matches literals only and retains prefixes of raw keys only. Its list omits URL credentials and tokens inside composite headers. Compare `src/provider.ts:150–240`.
- `src/print.ts:261–357,642–680` handles streams, nested event strings, warnings, errors and final text separately. Normalizing errors before matching can destroy a match. Treating each delta as a complete string loses token boundaries. Flushing at an unrelated event can expose a credential when clients concatenate deltas.
- `test/print-mode.test.ts:357–375` checks an HTTP error that `openSse` already masks (`src/provider.ts:506`). A successful fake-router echo and print-owned diagnostics are needed to exercise print itself.

## Output contract

After config resolution, protect the API key, Tavily key, existing full extra-header values, provider-recognized header credential parts and `urlSecretsOf(cfg.baseUrl)` values. Collect before replaying config warnings. Ignore empty and duplicate values. Before resolution succeeds there is no reliable credential list. In print mode, validation errors before resolution succeeds keep the field name, validation guidance (allowed choices or bounds), output channel, exit status and config path, but never the rejected value or queued warnings that could echo one (including invalid protocol, format, effort, integer and profile fields). Direct `loadConfig` and interactive diagnostics keep their existing detailed messages. Do not read additional files or environment variables to discover secrets.

| Input | Required behavior |
| --- | --- |
| Secret length 1–7 | Match literally only when neither neighbor is ASCII alphanumeric. For key `test`, `test! contest test2` becomes `[REDACTED]! contest test2`. |
| Secret length ≥8 | Match literal, `encodeURIComponent` and JSON string contents without outer quotes, including inside other text. If URI encoding throws on malformed UTF-16, still handle literal and JSON forms. |
| Plain `-p` | Stream answer text only, preserve ANSI stripping and trailing newline rules. Warnings, `Error: <message>` and denial hints remain on stderr. |
| `-p --json` | Valid NDJSON only on stdout. Mask text, enabled reasoning, nested tool data, error messages and final text. Preserve schema keys, event discriminators and `call.type` even when a short key equals `text`, `result` or `function`. Warnings stay on stderr. |
| Completion, failure or abort | Preserve existing messages (except pre-resolution print-mode config validation errors, which stay value-free as specified above) and exit codes (success 0, runtime/config error or abort 1, usage 2). Redact raw messages **before** collapsing whitespace once credentials are known. For a started JSON run emit exactly one terminal `result`; its `text` equals joined sanitized text deltas, excluding reasoning. No output follows it. |

Use `[REDACTED]` for print replacements and preserve the provider's `[redacted]` default. Do not rematch generated markers. No changes to provider requests, session storage, approvals, reasoning visibility, process/MCP environment policy or detection of arbitrary unconfigured secrets.

## Implementation and verification order

1. **Coordinator: specify regressions first.** Use `test/print-secret-redaction.test.ts` and existing fake SSE/CLI helpers in `test/print-mode.test.ts`. Use only synthetic credentials and temporary config. Demonstrate each new regression on the affected baseline or candidate; keep hidden holdouts outside the PR. No real routers or timing sleeps.
2. **Implementer: share the policy.** In `src/provider.ts` or a dependency-free leaf, share collection, variant generation and matching with `src/print.ts`. Preserve existing provider exports. Prefer the longest valid match at the current input position. Keep print output discovery distinct from the inputs to `scrubProcessSecrets` and `filterMcpConfigEnv` (`src/print.ts:390–403`).
3. **Implementer: stream safely.** Track text and visible reasoning separately. Retain only the undecidable raw suffix, bounded by the longest variant, plus left-neighbor context. Wait for right context for short tokens. Emit safe prefixes immediately. Do not treat usage, tool events or channel switches as end-of-input: an undecided suffix may be delayed across them, but per-channel order must hold. Drain pending input once on completion, error or abort before the terminal record. Never buffer a whole reply just to decide matches.
4. **Implementer: audit output paths.** Sanitize payload strings once, not protocol constants. Avoid a second standalone-token pass over already masked deltas. Build JSON `result.text` from the same safe answer chunks. Keep the plain path streaming. Update `docs/plan-print-mode.md` §3.3 and §3.5 to reflect the contract.

### Acceptance matrix

- **L1 — policy:** empty values, lengths 1/7/8, both token boundaries, literal/URI/JSON forms, unchanged adjacent text, distinct markers and stable event types.
- **L2 — framing:** successful fake SSE replies in both modes. Compare whole input, every two-way split and one-character deltas against explicit expected strings. Parse every NDJSON line and check joined deltas, final text, stdout and stderr. Verify a safe prefix is delivered before EOF with a controlled stream, not a timer.
- **L3 — failures:** injected config warning after resolution, multiline error, provider failure, denial and mid-stream abort. Assert correct channels, context, exit status, single final record and benign incomplete prefix preserved at EOF.
- **L4 — realistic combinations:** URL password/query, isolated header token, Tavily key, nested tool arguments/results, shown versus hidden reasoning, overlapping prefixes, malformed UTF-16 and marker collisions. Interleave a non-text event between two pieces of a synthetic credential and check the reconstructed channel, not just individual lines.

Run `bun test test/print-secret-redaction.test.ts test/print-mode.test.ts test/security-boundaries.test.ts test/provider.test.ts` once the candidate tests are present. Independently mutate short-token boundaries, encoded/escaped variants, URL/header collection, suffix retention and output framing. Every non-equivalent mutant must be caught.

## Stop conditions

At inspection, [CI run 52096429103](https://github.com/bachlongvi/xlr/actions/runs/52096429103) for `83f63fe` passed Ubuntu and Windows but macOS was cancelled because a hosted runner was not acquired. This is missing coverage, not a test failure diagnosis. Re-run on the actual delivery head. The PR also reports platform skips; [#76](https://github.com/bachlongvi/xlr/issues/76) tracks coverage separately. Do not waive the zero-skip gate.

Before merge, satisfy all `CLAUDE.md` gates on the exact current SHA in isolated reviewer worktrees: no blocking findings, `bun run typecheck`, three consecutive full `bun test` runs, hidden holdouts, mutation checks, green three-OS CI, full log inspection and published Pass evidence with process audit. A new SHA invalidates earlier verification. Stop if any gate is unmet.
