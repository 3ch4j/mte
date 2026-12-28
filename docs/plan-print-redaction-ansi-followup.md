# Worker plan: preserve plain print output across ANSI and redaction boundaries (#75)

**Coordinator decision:** approved for implementation, not merge approval. Follow [the completion contract](plan-print-redaction-completion.md) and [the print protocol](plan-print-mode.md). This is a regression fix, not a new output format.

## Baseline

Review compared `f005db1` → `a4d2e18` on `fix/75-print-redaction` and separately checked the uncommitted snapshot (`src/print.ts` blob `9864846`, `src/provider.ts` `1f4a2bb`, `test/print-secret-redaction.test.ts` `6f1d8dd`). Line references below are to that snapshot unless labeled **commit**. Check the actual worker branch before applying changes; do not overwrite, discard or duplicate the local work. If starting from the commit alone, coordinate transfer of those three changes first. Keep the existing PR and work in a separate worktree.

On Bun 1.4.5 the committed redaction suite passed 31 tests. The snapshot passed 191 tests across the four targeted files below. Additional fake-SSE runs still reproduced the failures below. These counts are baseline observations, not acceptance evidence.

## Required behavior and regressions

Inputs use TypeScript string escapes and synthetic values. Expected stdout is exact, including the final newline. Use `runInProcess` in `test/print-secret-redaction.test.ts` with the local fake router, not a real endpoint. Use `key` for the API key and `tavily` for opaque control-bearing test values. Unspecified credentials must not match the input.

| Case | Configuration and single-channel input | Observed plain stdout | Required plain stdout |
| --- | --- | --- | --- |
| A. Visible boundary after masked color reset | `key="pin"`, `tavily="dummy123!\x1b[0m"`; `"dummy123!\x1b[0m\x1b]x\x07pin"` | `"[REDACTED]pin\n"` | `"[REDACTED][REDACTED]\n"` |
| B. Overlapping ordinary and control-bearing matches | `key="abcdefghij"`, `tavily="efghij\tZ"`; `"abcdefghij\tZ"` | `"abcd[REDACTED]\n"` | `"[REDACTED]\tZ\n"` |
| C. Adjacent matches with a visibility change | `tavily="secret12\x07"`; `"a\x1b]0;secret12\x07secret12\x07end"` | `"aend\n"` in one delta, `"a[REDACTED]end\n"` split after first BEL | `"a[REDACTED]end\n"` for every split |
| D. Canceled or interrupted OSC | `"a\x1b]0;abc\x18OK"` and `"a\x1b]0;abc\x1b[0mOK"` | `"a\n"` on commit and snapshot | `"aOK\n"` |
| E. Raw short token joined to visible text | `key="abc"`; `"x\x1b]0;title\x07abc"` | `"xabc\n"` | `"x[REDACTED]\n"` |
| F. One match crosses from hidden to visible | `tavily="\x07TAILtext"`; `"before\x1b]0;x\x07TAILtext after"` | `"before after\n"` | `"before[REDACTED] after\n"` |

**Boundary decision for E:** prior docs did not explicitly address raw and visible neighbors disagreeing. Preserve a valid raw standalone match in visible text as the parent did, and also mask standalone tokens revealed by ANSI removal. Do not redact an ordinary substring embedded in a word in both views. Do not print markers for matches wholly inside stripped ANSI payloads. A generated marker is never input to a matcher.

**Additional error paths (commit and snapshot):**

- **G. Provider marker provenance** (`src/provider.ts:369–412`, `src/print.ts:481`). With API key `redacted]tail` and fake HTTP 401 body `redacted]tailtail`, the provider generates `[redacted]tail`. The next pass emits `Error: HTTP 401: [[REDACTED]` instead of `Error: HTTP 401: [redacted]tail`. Preserve generated spans across the provider-to-print handoff, or redact once with all necessary credentials before clipping. Do not exempt marker-looking text in raw input: a configured match extending past a literal marker still wins. Keep the provider default and mask print-only secrets in the same diagnostic. Assert exit 1 in both output modes.
- **H. Missing fallback after profile validation fails** (`src/config.ts:391–401`, `src/print.ts:518–521`). Use an isolated home with a valid profile except for `protocol: "bogus"`, no `--config`, and no default `.env`. The CLI currently reports only a missing `.env`. When no fallback exists, surface the safe profile failure as the primary error: `<providers.json path>: invalid schema: invalid protocol (use chat-completions, responses, anthropic or gemini)`. Keep the rejected value and queued warnings out. Do not replay arbitrary warnings. Preserve fallback to a usable `.env` and detailed direct/interactive diagnostics. Test stderr `Error: <message>\n` for plain mode; for JSON, one error and one failed empty result, stderr empty. Exit 1 with no router request.

## Work order

1. **Coordinator — pin the examples first.** Add independent assertions for the expected strings, not just equivalence between modes. Cover whole input, every two-way split and one-character deltas. For C, put the split immediately after the first BEL in a named case. Run the failing cases on the starting snapshot. Keep independent holdouts separate. Worker must preserve existing coordinator assertions.
2. **Worker — preserve match order and individual spans** (`src/provider.ts:278–289`, `src/print.ts:431–444`, B/C/E). Do not give later control-containing matches priority by filtering out earlier ordinary ones. Use the shared earliest-start, longest-valid-at-that-start policy across raw candidates. Keep each matched span distinct until its ANSI visibility has been decided. Coalescing ordinary output is fine. Consume original source through the decoder exactly once, including control terminators, without sending source metadata to output. Keep the post-ANSI scan for matches assembled from visible text.
3. **Worker — keep raw and visible neighbors distinct** (`src/print.ts:241–244,348–351,435–439`, A/E/F). Decide whether any character of each matched span would be visible, not just whether the decoder started in ground state. For visible matching, use the first and last visible original characters of a masked span, not ANSI syntax or the brackets of the marker. Hidden-only spans must advance decoder state without resetting the visible context or splitting a pending visible match. Test both sides, with punctuation and alphanumeric neighbors. Keep raw context for raw decisions.
4. **Worker — recover from interrupted control strings** (`src/print.ts:328–336`, **commit** `305–313`, D). Handle CAN/SUB cancellation and a fresh escape sequence interrupting OSC. Distinguish `ESC \\` termination from a new `ESC [` sequence even when split between characters. Preserve BEL and C1 ST handling, incomplete-at-EOF behavior and bounded state. Never collect the control payload to find its end.
5. **Worker — address G and H separately** using the error-path requirements above. Add coverage for each with the coordinator before implementation.
6. **Coordinator — verify the replacement head.** Test plain success (exit 0, empty stderr), errors and abort (exit 1, pending output drained once), and unchanged NDJSON framing: one terminal result, text equal to joined sanitized answer deltas, no reasoning in the result. NDJSON uses raw matching and `clean()`, not plain ANSI removal. A gated stream must deliver a safe prefix before EOF. Keep existing diagnostics, config resolution, provider requests, session storage, environment filtering and approval behavior unchanged. No new dependencies or full-response buffering.

### Commit regressions already addressed in the local snapshot

Preserve the local fixes and regression tests; do not implement these twice. Verify them on the actual delivery commit.

| `a4d2e18` location | Acceptance check |
| --- | --- |
| `src/provider.ts:348` | With `REDACTED` and `REDACTED]-synthetic`, `[REDACTED]` stays atomic at EOF and before ` hello` regardless of splits. A complete extending match still wins. |
| `src/print.ts:233–235` | With `secret123` and `abc`, `abcsecret123` → `abc[REDACTED]` and `secret123abc` → `[REDACTED]abc`. |
| `src/print.ts:396` | A match in an OSC title produces no marker. A match covering a CSI terminator must not swallow the first visible answer character. |
| `src/print.ts:269–271,305–312` | `\x9b31mhello\x9b0m` → `hello`; C1 ST ends OSC and preserves following text. |

## Verification and handoff

```sh
bun test test/print-secret-redaction.test.ts test/print-mode.test.ts test/security-boundaries.test.ts test/provider.test.ts
bun run typecheck
```

Return the new SHA, changed files and before/after results for A–H. Independently mutate span coalescing, match order, boundary carry, and cancellation recovery; each non-equivalent mutation must fail a regression test. Follow all `CLAUDE.md` gates on that SHA, including isolated review, three full clean test runs, hidden checks, CI and evidence. Do not merge on these targeted runs alone.
