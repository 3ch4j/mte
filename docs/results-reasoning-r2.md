# Results of the review round 2 fixes: reasoning PR (`/thinking`)

> Date: 2026-11-23. Branch `feat/reasoning-effort`.
> Base before the fix: `d0c8d51` (review round 2 triage + coordinator fixtures).
> Current fix commit: `ad02464` (`fix(reasoning): address review round 2`), replacing `7bb78d5` after amending
> one comment (force-with-lease, the branch has no PR/approval yet). Remote `origin/feat/reasoning-effort` matches `ad02464`.
> Sources: `docs/review-reasoning-r2.md`, `docs/fix-reasoning-r2.md`, `docs/plan-reasoning.md` §7.3/§7.5,
> fixture `test/reasoning.coordinator.test.ts`.
> Status: Groups 1-3 are fixed, committed and pushed. 13/13 coordinator fixtures pass, the full `bun test` passes.
> `bun run typecheck` **is still red on one error inside the coordinator's fixture** (see §6); there is no mutation grading,
> no hand-test §10, no pass evidence and no review round 3 yet.

## 1. Context and scope

Review round 2 (`dcacd40..63f79ec`) classified 5 findings; the owner decided:

| # | Severity | Decision | Fix group |
|---|---|---|---|
| H1 | important | Valid, must fix: an empty string is never a key/identity, for every type | Group 1 |
| H2 | important | Valid, must fix: a regression from B2's `??=`; `extra_content` must keep keys already present and fill missing keys | Group 2 |
| H3 | pre_existing | Fix in this round: the `id` rule shared by every type | Group 1 |
| H4 | nit | Docs only; the printed `/thinking` string stays as is | Group 3 |
| H5 | nit | Comment only; no behavior change | Group 3 |

Constraints kept:

- No test in `test/reasoning.coordinator.test.ts` was changed or deleted.
- No expected value of any old test changed. `test/reasoning.test.ts` changed exactly one comment.
- Fixed from the shared root (`absent`, the `id` rule, the `extra_content` merge rule) instead of patching each branch separately.

## 2. Summary of fixed bugs

| Bug | Fix | Caught by fixture |
|---|---|---|
| H1 | `absent(v)` = `v == null \|\| v === ""`; shared by `continues`, `fill`, `canonicalKey`, `keepForReplay`, `withDeepSeekPlaceholders` | L2 H1 (3 tests); L4 H1 (2 tests + 1 control) |
| H2 | `extra_content` merged per top-level key, first-wins: `{ ...fragment, ...existing }` | L4 H2 (2 tests + 1 control) |
| H3 | Shared `id` rule in `continues`, placed before every type branch: both have different `id`s → new block | L2 H3 (2 tests + 2 controls) |
| H4 | Added the DeepSeek placeholder half-sentence to `.env.example` and `docs/architecture.md`; `/thinking` unchanged | — |
| H5 | Fixed the `src/ui.ts` comment; fixed the implementer-owned test comment | — |

No finding conflicted with an earlier design decision; no finding repeated round 1.

## 3. Change details

### 3.1. H1 + H3 — `src/reasoning.ts`

**A single definition of "missing"** (`src/reasoning.ts:20-21`):

```ts
// A missing field is absent, null or "": none is an identity or a signature, and none blocks a later real value.
const absent = (v: unknown) => v == null || v === "";
```

Consequences:

- `fill()` has no code change but inherits the new rule: `id: ""`/`format: ""` on the first fragment are filled from a later fragment.
- `signature: ""` no longer closes a text block; a real signature arriving later can still fill it.
- `canonicalKey` treats `id: ""` as missing and falls back to `data` (encrypted) or `signature` (text).
- `keepForReplay` treats `format: ""` as missing → defaults to `anthropic-claude-v1` (the comment now reads
  "null/undefined/empty", `src/reasoning.ts:77`).
- `withDeepSeekPlaceholders` shrinks to `if (!absent(m.reasoning_content)) return m;`
  (`src/reasoning.ts:129-133`). Behavior unchanged: `null`/`undefined`/`""` all get the `" "` placeholder.

**The shared `id` rule** (`src/reasoning.ts:39-45`), placed after the type check and before every branch:

```ts
function continues(last: Detail | undefined, frag: Detail): last is Detail {
  if (!last || last.type !== frag.type) return false;
  if (!absent(last.id) && !absent(frag.id) && last.id !== frag.id) return false; // a new id is a new block, for every type
  if (frag.type === "reasoning.text") return absent(last.signature); // open until a signature closes it
  if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id; // same blob only
  return frag.type === "reasoning.summary";
}
```

- Summary/text with a different `id` → two blocks (previously text split only by signature).
- A fragment without an `id` (or with `id: ""`) does not trigger the split rule, so it still continues the open block.
- Encrypted keeps its own rule: it continues only when the fragment has a real `id` that matches the open blob's `id`. So the
  comment of `mergeReasoningDetails` is rewritten to state this explicitly (`src/reasoning.ts:47-51`): a missing/empty `id` does not trigger the split rule,
  but encrypted still needs the same real `id`.

**`canonicalKey` keeps `id`'s original type** (`src/reasoning.ts:87-93`):

```ts
function canonicalKey(d: Detail): string | undefined {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const id: unknown =
    d.type === "reasoning.summary" ? str(d.summary)
    : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : d.id)
    : d.type === "reasoning.text" ? (str(d.text) ?? str(d.signature)) // signed-hidden thinking has text "" and only a signature
    : undefined;
  return id === undefined ? undefined : JSON.stringify([d.type, id]); // an unknown type has no identity, so it is dropped
}
```

- `0` and `"0"` give two different keys (`["reasoning.encrypted",0]` vs `["reasoning.encrypted","0"]`).
- `id: ""` is not a key: encrypted falls back to `data`, so two blobs with different data are both kept.
- An empty string is never a key for any type (`str()` remains the guard for summary/text).

### 3.2. H2 — `src/provider.ts:171`

```ts
if (isObj(t.extra_content)) call.extra_content = { ...t.extra_content, ...call.extra_content }; // a key already set is never replaced; a missing key is taken from a later fragment
```

- A key already present in `call.extra_content` wins; a missing key is filled from a later fragment.
- `{}` on the first fragment does not block a signature arriving later (fixture "`{}` first, thought signature later").
- An unrelated key (`trace`) and the `google` key coexist.
- When the same `google` key appears twice, the first value is kept.
- `extra_content: []` is still dropped by `isObj` (the old test still passes).

**Known limitation (per the fix doc, not changed unilaterally):** merging is top-level keys only. The sequence
`{ google: {} }` then `{ google: { thought_signature: "..." } }` keeps `{ google: {} }` and loses the signature inside.
If the hand-test hits this case, report it to the coordinator; do not switch to recursive merge in this PR.

### 3.3. H4 + H5 — docs and comments

| File | Change |
|---|---|
| `.env.example:13` | Added the line: `# With REASONING_FORMAT=deepseek and tools, tool-call turns still get the reasoning_content: " " placeholder.` |
| `docs/architecture.md:465` | At the end of the `/thinking` bullet: added `(with REASONING_FORMAT=deepseek and tools, tool-call turns still get the reasoning_content: " " placeholder)`. `src/index.ts` unchanged. |
| `src/ui.ts:28` | Moved the `org/m:tag` example to right after `"/model <one token>"`, keeping the rest of the comment as is. |
| `test/reasoning.test.ts:448` | Comment becomes `// an unsigned string would replay as an unsigned thinking block (Claude 400)`. `expect` unchanged. |

## 4. Files changed in the fix commit

`git show --stat ad02464`:

| File | +/− | Content |
|---|---|---|
| `src/reasoning.ts` | +9 −6 | H1 + H3 + comments |
| `src/provider.ts` | +1 −1 | H2 |
| `.env.example` | +1 | H4 |
| `docs/architecture.md` | +1 −1 | H4 |
| `src/ui.ts` | +1 −1 | H5 |
| `test/reasoning.test.ts` | +1 −1 | H5, comment only |

Total: 6 files, 14 insertions, 10 deletions.

## 5. Run evidence

### 5.1. Before the fix (`d0c8d51`)

```text
bun test test/reasoning.coordinator.test.ts
4 pass
9 fail
14 expect() calls
Ran 13 tests across 1 file. [24.00ms]

bun test
625 pass
1 skip
9 fail
192321 expect() calls
Ran 635 tests across 10 files. [136.44s]

bun run typecheck
<error file="test/reasoning.coordinator.test.ts" line="45" column="38" code="TS2322">
Found 1 error in 1 file, checked 22 files
```

All 9 failures are inside `test/reasoning.coordinator.test.ts`; the 4 passes are the control tests.

### 5.2. After the fix (`ad02464`)

```text
bun test test/reasoning.coordinator.test.ts
13 pass
0 fail
16 expect() calls
Ran 13 tests across 1 file. [26.00ms]
```

Full `bun test` on `ad02464`:

```text
 634 pass
 1 skip
 0 fail
 192323 expect() calls
Ran 635 tests across 10 files. [135.89s]
```

`bun run typecheck` on `ad02464`:

```text
$ bun check
<error file="test/reasoning.coordinator.test.ts" line="45" column="38" code="TS2322">
Type '{ type: string; function: { name: string; description: string; parameters: {}; }; }' is not assignable to type 'ToolSchema'.
  Types of property 'type' are incompatible.
    Type 'string' is not assignable to type '"function"'.
45 |   for await (const e of p(messages, [tool], new AbortController().signal)) if (e.type === "done") done = e.message;
                                          ^^^^
Found 1 error in 1 file, checked 22 files [64.14ms]
error: script "typecheck" exited with code 1
```

### 5.3. The coordinator's 13 fixtures

| # | Level | Test | Bug |
|---|---|---|---|
| 1 | L2 | two encrypted blobs with id "" stay two blobs, data untouched | H1 |
| 2 | L2 | signature "" does not close an open text block; the real signature later does | H1 |
| 3 | L2 | an empty id or format on the first fragment is filled by a later real value | H1 |
| 4 | L2 | two summaries with different ids are two details, each with its own id | H3 |
| 5 | L2 | two unsigned text blocks (format unknown) with different ids are two details | H3 |
| 6 | L2 | a fragment with no id still continues the open block (no over-splitting) | H3 control |
| 7 | L2 | encrypted fragments of the same id still join (unchanged rule) | control |
| 8 | L4 | two turns of encrypted id "" with different data each keep their blob | H1 |
| 9 | L4 | id 0 and id "0" are different keys | H1 |
| 10 | L4 | a real repeated id across turns is still deduped (control) | control |
| 11 | L4 | {} first, thought signature later: the signature is kept and replayed | H2 |
| 12 | L4 | an unrelated key first does not block a later signature; both are kept | H2 |
| 13 | L4 | a key already set is never replaced by a later fragment | H2 control |

## 6. Blocker: `bun run typecheck` red on the coordinator fixture

- File: `test/reasoning.coordinator.test.ts`, line 41 declares `const tool = { type: "function", ... }`; the error
  surfaces at line 45 when passing `[tool]` into `createProvider`.
- Cause: TypeScript widens `type` to `string`; `ToolSchema` requires the literal `"function"`.
- The error exists since `d0c8d51` (the fixture commit), is not caused by this fix and is not in the PR code.
- The minimum the coordinator must change in the fixture (the implementer does not touch coordinator tests):
  `type: "function" as const`, or annotate `const tool: ToolSchema`.
- After fixing the fixture, `bun run typecheck` must be rerun; there are currently no other type errors in the 22 checked files.
- Because of this error, the fix doc's "clean typecheck" condition **is not met**; pass evidence cannot be finalized yet.

## 7. Feedback after the first report

1. **The `mergeReasoningDetails` comment is wrong for encrypted** (nit): valid. The old sentence said broadly "missing/empty `id` never
   splits a block", while the encrypted branch still pushes a new blob when `frag.id` is missing/empty. Changed to two sentences that state it clearly
   (`src/reasoning.ts:50-51`) and amended into commit `ad02464`; `7bb78d5` is no longer on the remote.
2. **The `keepForReplay` comment still says "null/undefined"**: stale response. The comment became
   "A null/undefined/empty `format`..." in the first commit already; no further change needed.

The amend changed only comments, not logic; the coordinator suite was rerun on `ad02464` and is still 13/13.

## 8. Known limitations and risks

- **H2 merges top-level keys only** (section 3.2). No recursion, per the fix doc's decision.
- **H3 compares `id` with `!==`**: `0` and `"0"` split correctly; two `id` objects with the same content but different references count as
  different ids. Real routers use strings/integers; there is no fixture for object ids.
- **`canonicalKey` uses `JSON.stringify`**: `NaN`/`Infinity` both become `null` in the array, so two different non-finite ids
  can collide; `null`/`undefined`/`""` are handled by `absent` beforehand. No fixture; a theoretical risk with real router data.
- **Hand-test §10 not done**: OpenRouter + Claude, DeepSeek direct, DeepSeek via OpenRouter, Gemini 3+ thought signature.
- **No mutation grading, screenshots or pass evidence yet**: the coordinator owns them; they must be rerun after the fixture
  typecheck is fixed (the head will change).

## 9. Hand-off

- **Coordinator:**
  - Fix the typecheck in `test/reasoning.coordinator.test.ts` (`as const`/`ToolSchema`).
  - Add the black-box suite still owed per the closing note of `docs/fix-reasoning-r2.md`: the `/thinking` handler, a fake router
    returning 400, abort after a reasoning chunk.
  - Grade mutations per the fix doc's §2 table; rerun `bun test` 3 times, typecheck and CI on the new head; capture the logs.
  - Hand-test §10.
- **Owner:** `/simplify` then `/code-review` round 3 on the new diff (at most 3 rounds; if anything important remains after round 3,
  stop and report to the owner).
- **Not merged yet.** There is no approval; every new push needs fresh evidence and a fresh approval on the exact head commit.

## 10. Commit history

| Commit | Content | Notes |
|---|---|---|
| `d0c8d51` | docs(reasoning): triage review round 2 + coordinator fixtures | base before the fix; fixtures red 9/13, typecheck red |
| `7bb78d5` | fix(reasoning): address review round 2 | first pushed version; replaced by the amend |
| `ad02464` | fix(reasoning): address review round 2 | current head; remote matches; the amend only changed the H3 comment |
| this report | docs(reasoning): report review round 2 results | separate docs commit after `ad02464` |
