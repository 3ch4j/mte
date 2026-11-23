# Reasoning: follow-up fixes after review round 3

Scope: the code of commits `897841f` (round 3 fix) and `b6c94e5` (test), i.e. `git diff 897841f^..b6c94e5`. Docs are out of scope.

**Process note.** Round 3 is closed, and CLAUDE.md says no round 4. This file is not a round 4: the owner decided to fix the items below. Source of findings: the coordinator's own pass (code reading, probes, mutation runs on a scratch copy). A formal `/code-review xhigh` was started and then stopped by the owner, so it contributed nothing here. Nothing in the repo was changed while producing this file. Head at the time: `f475479`; `bun test` 650 pass / 1 skip / 0 fail; `bun run typecheck` clean.

## 1. Findings

| # | Severity | Where | Owner of the fix | Summary |
|---|----------|-------|------------------|---------|
| 1 | important (test gap) | `test/reasoning.coordinator.test.ts` (b6c94e5) | Coordinator | `closesOpenText` has three conjuncts; the commit pins two. Dropping `frag.type === "reasoning.text"` (`src/reasoning.ts:55`) keeps all 90 reasoning tests green. |
| 2 | nit | `docs/plan-reasoning.md`, `docs/architecture.md` "Known risks" | Implementer | Record the D2 consequence (see 3.2). Decision: owner. |
| 3 | nit (optional) | `src/reasoning.ts:38-46` | Implementer | A `__proto__` key in `extra_content` is not echoed (see 3.3). |
| 4 | nit | `src/index.ts:54-55` | Implementer | The DeepSeek placeholder comment sits on the `REASONING_EFFORT` parse line but describes `outboundMessages`. |

## 2. What to do

### Item 1 (coordinator writes the test; the implementer must not edit it alone)

No `src` change. Add one L2 test in the `describe("L2 … signature-only fragment closes the open text block …")` group:

- A `reasoning.summary` fragment that carries a `signature` and a **different** `id` starts a new block: `merged([{ type: SUM, summary: "a", id: "s1" }], [{ type: SUM, signature: "X", id: "s2" }])` has length 2, and `[1]` matches `{ type: SUM, signature: "X", id: "s2" }`.
- Optional twin for `reasoning.encrypted` (`{ id: "e1", data: "A" }` then `{ id: "e2", signature: "X" }` gives two blocks). It is not required for the mutant: the encrypted branch has its own `sameId` guard, so it passes either way; it only documents the contract.

Mutation check to rerun after adding the test: drop the type conjunct, `const closesOpenText = absent(frag.text) && !absent(frag.signature);`. It must go red. Score target: 6/6 on the six mutants below.

| Mutant (on `src/reasoning.ts`) | Before | Expected after |
|---|---|---|
| M1 drop `frag.type === "reasoning.text"` from `closesOpenText` | **survives** (0 fail) | caught |
| M2 drop `absent(frag.text)` | caught (1 fail) | caught |
| M3 drop `!absent(frag.signature)` | caught (1 fail) | caught |
| M4 `sameId` as `a === b` | caught (1 fail) | caught |
| M5 `mergeExtraContent`: later value wins | caught (6 fail) | caught |
| M6 `mergeExtraContent`: no recursion | caught (3 fail) | caught |

### Item 2 (implementer, after the owner confirms)

Add one bullet to `## Known risks` in `docs/architecture.md`, and one sentence next to the D2 rule in `docs/plan-reasoning.md` §7.3: a signature-only text fragment folds into the open unsigned text block even when its `id` differs. A standalone signed-hidden block (`text: ""`, signature only) that follows an unsigned text block therefore loses its own `id` and `format`. Accepted because real Claude streams close a block with its signature before the next one starts. No code change.

### Item 3 (implementer, optional; recommend accepting as a known risk unless cheap)

`mergeExtraContent` with a JSON-parsed `{"__proto__": {...}}` as `later`: `out["__proto__"]` reads `Object.prototype`, so the object branch assigns the merged value to `out`'s prototype. The key never becomes an own property, so `JSON.stringify` drops it when echoing. No global pollution (checked). If fixed: read with `Object.hasOwn(out, k) ? out[k] : undefined` and write with `Object.defineProperty(out, k, { value, enumerable: true, writable: true, configurable: true })`. If not fixed: add one line to Known risks. Either way, add no new test unless the fix is made.

### Item 4 (implementer)

Delete the two added comment lines at `src/index.ts:54-55`. The same rule is already stated at `src/reasoning.ts:153-154` (`outboundMessages`) and in `.env.example`.

## 3. Evidence

### 3.1 Mutation (scratch copy, not the repo)

Run: `bun test test/reasoning.coordinator.test.ts test/reasoning.test.ts` on a copy of `src` and `test`, one mutant at a time. Results are in the table in item 1.

### 3.2 Probe: signed-hidden block folded into an unsigned block

```
merge [{type:text, text:"abc", id:"t1", format:"unknown"}]
      [{type:text, text:"",  signature:"SIG", id:"t2", format:"anthropic-claude-v1"}]
=> [{type:text, text:"abc", id:"t1", format:"unknown", signature:"SIG"}]
```

### 3.3 Probe: `__proto__` key

```
mergeExtraContent({k:2}, JSON.parse('{"__proto__":{"x":1},"k":1}'))
=> {"k":2}   Object.keys = ["k"]   result.x === 1 (via prototype)   ({}).x === undefined
```

### 3.4 Checked and fine (no action)

- `sameId` compares by `JSON.stringify`, so object ids with different key order count as different. This matches `canonicalKey` and plan §7.3; routers keep key order stable.
- `mergeExtraContent` keeps the first value for type conflicts (object vs string, arrays as leaves), treats `false` and `0` as set, and replaces `null`/`""`. It never mutates its inputs.
- `provider.ts` first-fragment path copies with `{ ...t.extra_content }`; later merges build new objects, so shared nested references are never written to.
- The `.env.example` text "every level except `none`" matches `outboundMessages` (`level !== "none"`).

## 4. Done when

- [ ] Item 1: new L2 test merged into the coordinator file; mutant M1 red; mutation score 6/6.
- [ ] Items 2 and 4 applied; item 3 fixed or recorded as a known risk.
- [ ] `bun test` ×3 and `bun run typecheck` green on the new head.
- [ ] Pass evidence refreshed for the new head, and a fresh owner approval before any merge (a new push voids the old one).
