# Custom providers and model discovery

Target: `docs/plan-flex-providers.md` on `upgrade-flex-providers`. Scope: design only. Coordinator decision: extend the existing v1 JSON profile and model picker. No migration or executable settings file.

## Outcome

From `/providers` or interactive `xlr providers add`, choose **Custom**, paste a provider API base URL and masked key, inspect the available models and save a default. A gateway such as Vilao AI can use the generic flow if its API matches a supported protocol. Its URL, response schema and available models require verification from documentation or a sanitized sample before adding vendor-specific mappings. No dedicated preset, model-name inference, automatic protocol switching, external registry, SDK, paid generation probes or remote key validation service.

## Interaction contract

1. Suggest a unique valid profile name from the hostname; allow editing. Accept an absolute HTTPS API base including version/subpath or an endpoint ending in `/chat/completions`, `/responses`, `/messages` or `/models`. Strip one recognized suffix and trailing slashes from the path; preserve the base path and query. Display the destination host and derived catalog path without query before sending credentials. No speculative `/v1` insertion. Reject userinfo, fragments and remote HTTP in this new wizard (`invalid provider URL: use HTTPS or loopback HTTP`). Allow HTTP only for localhost, 127.0.0.1 and [::1]. Existing profiles remain loadable.
2. Default to Chat Completions and Bearer. Advanced options reuse protocol, auth header/scheme, headers, reasoning format and extra body controls. Confirm the protocol explicitly for `/responses` or `/messages` URLs. Allow an empty key for local use. Never reuse a saved key or custom headers after changing origin without re-entry. Keep existing noninteractive add/edit offline.
3. Offer `Discover models` (default), `Enter model ID`, `Cancel`. Discovery runs `listModels` against the draft with the selected protocol and auth. Use an explicit discovery policy: refuse every redirect, including same-origin 303, before a follow-up request; retain the existing same-origin and base-path checks on next links. These rules apply to the new draft and opted-in catalog paths; keep legacy list and POST policies unchanged. Never print raw headers, keys, queries, server error bodies or untrusted control sequences.
4. Show searchable `Name (id)` or just `id`; details show context, output ceiling, thinking support, supported efforts, maximum effort and reasoning token ceiling. Missing values display `unknown`. Example synthetic result: `Demo (demo-a) | context 128000 | output 8192 | thinking yes | effort low, high | max high | reasoning tokens unknown`. The stored and transmitted model is always its ID. Allow manual ID entry even for an incomplete list. Reject blank IDs with `model ID is required`.
5. Failure messages: `model discovery: HTTP <status>` (401/403: append `; check key and auth header`, 404: `; check API base path`), `model discovery: timed out`, `model discovery: invalid catalog`, `model discovery: unsafe destination`, `model discovery: connection failed`, `model discovery: no compatible models`. Offer retry, edit connection, manual ID, cancel. Cancellation aborts in-flight work and leaves active config and disk untouched. Save only on confirmation; retain first-profile activation and existing edit/use rules.
6. Reopening `/model` refreshes discovery using current credentials. Apply the same model details in the startup picker. Discovery is optional; an unavailable catalog must never prevent use of a manually configured model.

## Live catalog per key

Show the refresh setting before saving: `Auto-refresh model list about once a minute while active: On / Off`. Default it to On for a new custom profile created through discovery, and Off for manual setup. Let the user toggle it before confirmation; preserve the saved flag on edits unless intentionally changed. A draft fetch alone never starts polling. Absent/false keeps legacy network behavior. Enable polling only for the active opted-in interactive profile, including when context is pinned. Start on session entry, activation, saved key or connection edit, and each `/model` open. Schedule the next normal refresh 60 seconds after completion. Coalesce concurrent calls. Stop and abort on switch or exit. Polling does not block a turn; provider-side propagation can add to detection delay.

Scope the in-memory catalog to a connection generation. On profile, key, URL, protocol or header changes, invalidate it synchronously before fetching. Ignore all late responses and errors from previous generations. Never persist credentials in cache identifiers. On a complete successful response replace the entire snapshot, including an empty list. Add new IDs, update changed metadata and remove missing rows. Preserve search and selection by ID in an open picker. If the active ID disappears, show `current model is no longer listed for this key` at the next picker; keep the user's selection until changed. A listing may be global and cannot guarantee access.

On transient failure retain the same generation's last complete snapshot marked `stale`; the local delays are 120, 240, then 300 seconds. Carry a typed status and parsed `Retry-After` delay from the failing page to the catalog scheduler; don't infer either from an error string. For 429 use the later of the local backoff and a valid server deadline. Missing, invalid or past values fall back to local backoff; a deadline beyond the timer's maximum is checked in bounded intervals without issuing early requests. Reset on success. Clear the snapshot on 401/403 and pause automatic retries until user refresh or connection change. Display failures in the picker using the messages above. No recurring terminal notifications.

## Metadata contract

Extend `ModelInfo` with optional `displayName`, `maxOutputTokens`, `thinking` (boolean), `reasoningEfforts` (nonempty subset of existing `LEVELS`), `maxReasoningEffort` and `maxReasoningTokens`. Keep `id`, `ownedBy`, `contextWindow` and existing ID normalization including Gemini. Map the first valid value per field:

| Field | Catalog keys in priority order |
| --- | --- |
| displayName | `display_name`, `displayName`, non-Gemini `name` |
| contextWindow | existing `extractContextWindow` rules |
| maxOutputTokens | `max_output_tokens`, `outputTokenLimit`, `top_provider.max_completion_tokens` |
| thinking | boolean `supports_reasoning`, `supports_thinking`, `capabilities.thinking`; otherwise positive evidence from efforts, reasoning budget or `supported_parameters` containing `reasoning` or `reasoning_effort` |
| reasoningEfforts | `supported_reasoning_efforts`, `reasoning_efforts` |
| maxReasoningEffort | `max_reasoning_effort`, otherwise highest member of a complete recognized effort list in `LEVELS` order |
| maxReasoningTokens | `max_reasoning_tokens`, `reasoning.max_tokens` |

Trim labels and strip terminal controls. Accept positive safe integers for new token limits. Ignore malformed fields individually. Deduplicate efforts; treat lists with unknown values as incomplete and avoid deriving a maximum or restricting choices from them. `default` means omit the field. Explicit false suppresses reasoning details. If explicit maximum conflicts with an enumerated list, mark both unknown. A maximum alone does not enumerate supported levels. Never derive output or reasoning limits from context length. No reasoning parameter in a catalog means unknown support.

## Settings and runtime

Use existing `~/.xlr/providers.json` profiles with one optional boolean. Example fragment with synthetic values:

```json
{
  "model": "demo-a",
  "autoDiscover": true
}
```

Reject non-boolean values with `autoDiscover must be a boolean` via the existing schema error path. Preserve the flag on edit, omit absent settings, never rewrite invalid stores. Retain atomic 0600 writes, protected paths and `--config` isolation. Never persist discovered models or metadata.

Resolve by current connection generation and exact model ID. Preserve existing context precedence: session override > env > router > 128000. Keep existing context resolution events and generation guards. Background catalog updates alone never change active context, reasoning settings, max tokens or an in-flight request.

Keep advertised levels in provider order for display, with a separate `default` reset. If a complete list can be represented exactly by the active adapter, offer exactly those levels. Example DeepSeek format: `[low, high, max, none]` has no medium or xhigh. If an advertised level is unrepresentable, show it as advertised but unavailable (`not available with this protocol`); do not silently substitute another wire value. Preserve existing manual settings and their wire mappings. `none` uses the existing adapter behavior; `default` omits XLR's explicit effort setting and does not remove `extraBody` or existing replay fields. A max value alone cannot fill gaps. Explicit thinking=false offers reset only. With missing/incomplete levels, preserve manual controls and mark only the missing data `unknown`; keep an explicit thinking=true visible. Warn on an explicit incompatible effort (`reasoning effort <level> is not advertised for <id>`). Display token ceilings only. Keep output defaults, reasoning budgets and `extraBody` precedence unchanged.

## Change boundaries and review map

Paths below refer to the repository. Line numbers are navigation hints for the planning snapshot. Keep new helpers as Bun/TypeScript functions with no additional dependencies.

| File | Responsibility and invariant |
| --- | --- |
| `src/providers.ts` | `ProviderProfile`, validation, `cleanProfile`, mutations and safe display. Editing a model or unrelated header must retain the discovery flag. No store version bump. |
| `src/config.ts` | Carry the active profile setting through config resolution. Keep `findCachedModel` (around 112) for existing context matching. Use exact ID for capabilities: a case-insensitive or suffix match could attach another deployment's thinking levels. Preserve `.env` and `--config` isolation. |
| `src/provider.ts` | `modelsUrl`, `ModelInfo`, `modelsPage`, `listModels` (around 537–780). Preserve exports, header construction, request timeout, pagination and protocol filtering. Classify catalog errors before rendering them. Keep POST retry and streaming untouched. |
| `src/model-info.ts` (new) | Pure metadata parsing, effort options and labels. Use existing `LEVELS` as the supported vocabulary. Keep wire conversion in adapters. |
| `src/model-catalog.ts` (new) | Per-session refresh function with injected clock and fetch callback. Own generation, latest completed snapshot, single in-flight promise, abort controller, next timer, retry deadline and error state. No global registry. |
| `src/providers-cli.ts` | Interactive add/edit, masked entry, opt-in/out, retry and manual path; reuse current defaults for scripted commands. No background process. |
| `src/commands.ts` | `/providers` draft and switch (around 161–423), `/model`, `/context auto`, `/thinking` and status (around 525–650, 1266). Replace direct writes to the opted-in cache with the shared refresh path. |
| `src/index.ts` | Connect startup, explicit fetch, context resolution and picker (around 440–623), effort cycling (906), command callbacks and shutdown. Preserve existing model save destination and context generations. |
| `src/ui.ts` | `formatThinking` and help: list the same options as the picker when capabilities are known. Keep general troubleshooting hints clearly labeled as protocol guidance. |
| `src/term.ts` | Limit changes to model/effort picker refresh, filtering, stable selection, label clipping and cleanup. Preserve other `pick` callers, pasted input, prompt drafts and terminal restore. |
| `README.md` | Document setup, automatic requests, limits, opt-out, stale/error states and example redacted configuration. |

Regression-only boundaries: `src/reasoning.ts`, `src/adapters/{anthropic,gemini,responses}.ts`, `src/context.ts` and `src/agent.ts`. Verify their observable behavior before considering edits. No changes planned to replay, tool calls, compaction, usage metering, generation or session persistence. Keep `docs/architecture.md`, `docs/roadmap.md` and `CLAUDE.md` unchanged in this plan-only change.

## State transitions and priority

- A draft uses its own connection snapshot and abort controller. Only a successful save and activation can replace the live connection. The CLI exits after saving. In-session editing of an inactive profile leaves the active catalog intact. Changing the flag to false cancels the timer and returns to legacy behavior.
- Capture immutable connection fields before page one. Each completion, error handler, cleanup and timer checks its generation and request identity. A → B → A creates three generations. A late `finally` must never clear B's controller or schedule a second timer.
- Reuse a pending fetch for startup, picker, context and timer on the same connection. A context waiter captures connection generation, context generation and selected model before awaiting; it may apply context only if all three remain current and the waiter is still live. Keep the existing five-second provider-switch wait budget: timeout or Ctrl+C detaches the waiter and clears its own busy state, while shared consumers continue. A standalone canceled draft stops immediately.
- Schedule the next tick from completion, once. On wake, issue at most one overdue request. Respect a server retry deadline for manual refresh too; show `model discovery: retry later` and keep stale rows. A transient failure includes network/timeout/5xx, invalid data and partial pagination. Other 4xx except 408/429 pause automatic retry pending explicit action. 401/403 here refer to the catalog endpoint only; preserve generation credentials and manual model entry.
- `/thinking <level>` keeps existing validation for known XLR levels. An explicit known but unadvertised choice emits the warning above and remains a manual override. A level absent from the new picker stays visible as the current setting until user action; cycling from an unavailable level starts at `default`. Keyboard, confirmation and picker use one option function. Explicit false means only reset is offered. Unknown vendor levels cannot be sent as arbitrary request fields.
- Use a stable ID for selection through resorting. If the highlighted row disappears clear the selection and require a fresh choice (`model list changed; select again`). Apply the same generation and ID check to Enter and Ctrl+S. Recheck after awaited profile reads, before applying the model or dispatching a write; capture the selected profile identity so a pending save cannot target a new connection. Once a write starts, a later refresh does not roll it back; stale completions must not update the new picker or live profile. Manual ID entry remains exempt from membership checks. Empty success shows the manual path; empty success and fetch failure have different cache semantics.

## Edge-case register and expected results

Each row is a family of test inputs. P0 covers credential exposure, wrong-model requests and state corruption. P1 covers correctness and recovery. P2 covers scale and usability. All current-scope contract violations block release.

| ID | Scenario | Expected behavior |
| --- | --- | --- |
| A01 P0 | Userinfo, URL fragments, relative URL, unsupported scheme, deceptive loopback suffix, remote HTTP | Reject before I/O. Parse normalized origin, never trust hostname prefixes. Apply new discovery checks to hand-edited opted-in profiles too. |
| A02 P1 | Versioned proxy path, trailing slash, `/models`, full generation endpoint, query with encoded separators, IPv6 and explicit ports | Derive exactly one catalog suffix. Preserve routing path and query, avoid double decoding, omit secrets from preview. |
| A03 P0 | 301/302/307/308; absolute or protocol-relative next URL changes scheme, port or host | Fail safely before any follow-up. A second fake origin must receive zero traffic. |
| A04 P0 | Raw key, `+`, `/`, `=`, blank local key, duplicate case variants of auth headers, CRLF, forbidden headers | Preserve opaque credentials and existing header validation. No duplicate credentials or forwarding a previous origin's extras. |
| A05 P0 | Error body reflects credentials; token embedded in query, page cursor, model name or ID | Never log payloads or sensitive URLs. Redact credential echoes from display; reject unsafe IDs before persistence. Check stderr, status, JSON errors and saved model fields with sentinel secrets. |
| A06 P0 | ANSI/OSC escapes, newline, bidi controls, `__proto__`, model name resembling a command | Display inert text, skip control-bearing IDs; key by Map, never interpret catalog data as configuration, terminal commands or agent instructions. |
| B01 P1 | Array, `{data:[]}`, Gemini `{models:[]}`, ID-only rows, missing owner, null fields | Parse supported shapes; use canonical ID as label fallback, preserve unknown fields as unknown. |
| B02 P1 | HTTP 200 HTML login, error envelope, malformed/truncated JSON, 204, nonempty array of wholly invalid rows | Invalid catalog; keep last good snapshot. A real empty list or valid rows all excluded by protocol constitute empty success. |
| B03 P1 | Duplicate ID across pages, conflicting metadata, first row incompatible with protocol, equal labels | First valid compatible occurrence wins. Distinguish labels by ID. Preserve protocol filtering before deduplication. |
| B04 P0 | Case variants, organization prefixes, aliases, same suffix in two namespaces, Gemini `models/` prefix | Follow current wire ID normalization. Never infer capability matches by shortened name. |
| B05 P1 | Zero, negative, fractional, unsafe integer, numeric string, null, context smaller than reported output | Ignore invalid new limits individually. Preserve existing context parsing. Do not infer effective output, clamp settings or subtract reasoning tokens. |
| B06 P1 | Repeated cursor, page two timeout, 401 on last page, abort between pages, catalog changes while paging | Stop on a loop or failure. Publish only complete results; auth failure clears prior snapshot. Reconcile upstream churn on the next full pass. |
| B07 P2 | Thousands of models, large page count, endless unique cursors, slow chunks | Preserve uncapped pagination. Apply a whole-refresh deadline to opted-in discovery (proposed 60 s in addition to existing request timeout); abort cleanly without partial publication. Measure memory and picker responsiveness. |
| C01 P1 | Sparse `low, high, max, none`; duplicate entries; `none` only; maximum but no list | Preserve advertised order, deduplicate, never fill gaps. `default` is a local reset. A maximum alone supplies display metadata. |
| C02 P1 | Unknown effort, empty/mixed list, `default` inside vendor list, conflicting max, boolean false plus positive budget | Use incomplete-data rules; explicit false wins. No guessed levels or synthesized wire format. |
| C03 P0 | DeepSeek `none` vs `default` during tool replay; Anthropic/Gemini level mapping; Responses encrypted reasoning | Assert unchanged POST bodies and replay rules. Distinguish provider labels from mapped native values in UI where different. |
| C04 P1 | User pinned high, new model offers low only; effort disappears while picker open; stale catalog | Keep current setting; show warning and reset path. Validate selected option against latest snapshot. Label stale data. |
| C05 P0 | Context override or model change during refresh, `/context auto` concurrent with startup, smaller window while streaming | Only existing explicit context paths apply under generation checks. Background metadata never triggers compaction or modifies a running turn. |
| D01 P0 | Same URL and IDs, different key, organization header or protocol; A → B → A with late success or error | Discard obsolete results, timers and errors. No cross-profile access or stale credential reuse. |
| D02 P1 | Key gains/loses access without rotation, provider changes only display name or effort list | Replace complete rows on the next successful fetch. Remove obsolete fields, keep selected ID and search text. |
| D03 P1 | `/model` opened repeatedly at timer boundary, cancel, immediately reopen, sleep/resume, clock jumps | One fetch per connection at a time, one timer; no catch-up storm, stale renders or permanently stuck busy state. |
| D04 P1 | DNS/TLS failure, connection reset, 408/429/5xx, Retry-After seconds, HTTP date, invalid or past date | Keep stale rows with status. Parse valid deadline; otherwise use local backoff. Never disable TLS verification. |
| D05 P1 | 401/403 for catalog but generation works; catalog lists inaccessible model; listing denied later | Avoid inferring generation permission from discovery. Keep explicit selection, show actual endpoint error and permit manual work. |
| D06 P0 | Exit, Ctrl-C, provider removal, opt-out, editing active profile mid-refresh, draft canceled during signin | Abort owned work and detach callbacks. No late write, dangling timer, unhandled rejection or delayed exit. |
| D07 P0 | New catalog arrives during retry, tool approval, SSE stream or history replay | No extra generation request, automatic model fallback, prompt output, credential swap or mutation of the active turn. |
| E01 P0 | Corrupt JSON, invalid flag, old v1 store, permission denied, disk full, atomic rename fails | Keep invalid files untouched; report save failure. Failed draft save never activates the draft. Preserve legacy permissions and mode warnings. |
| E02 P1 | `--config`, `.env`, explicit context pin, inactive profile, manual-only setup, noninteractive CLI | No additional background requests outside the active opted-in interactive profile. Existing manual commands remain available. |
| E03 P1 | CLI and TUI edit same profile; external file changes while a model is being saved | Re-read before mutation, preserve unrelated latest fields, refuse stale identity with `provider changed; reopen provider settings`. No automatic live reload of external edits. |
| E04 P2 | Long names, CJK, emoji, narrow terminal, resize, pasted input, duplicate labels, no search match | Clip by display width, keep ID accessible and distinguishable, maintain draft and keyboard focus, restore cursor on cancel. |
| E05 P1 | Startup without model, offline with saved ID, all models filtered, selected model delisted then restored | Manual selection available. Never silently choose first row, overwrite stored ID or block startup with a configured model. |

## Review follow-up for `0a3f6f3`

Reviewed the docs-only diff on its exact commit in an isolated worktree per `CLAUDE.md`; source references describe baseline behavior used to check the proposed contract. No runtime regression is attributed to the documentation commit. The revised requirements above address these implementation blockers:

| ID / severity | Scenario and root cause | Regression check for implementation |
| --- | --- | --- |
| R01 · Blocking / P1 | The original exact-effort picker could offer Gemini `max` even though `thinkingConfig` sends `HIGH`; Anthropic likewise maps `xhigh` to `max` (`src/adapters/gemini.ts:30`, `src/adapters/anthropic.ts:47`). A complete provider list is not proof of exact wire support. | Show the advertised level as unavailable when it cannot be sent exactly. Test keyboard and picker parity, DeepSeek's sparse list, and unchanged serialized payloads for manual overrides. |
| R02 · Blocking / P1 | If page two returns 429 with a longer `Retry-After`, the baseline `modelsPage` / `listModels` text errors discard the header (`src/provider.ts:677`, `src/provider.ts:812`). The scheduler cannot honor the plan's deadline from that result. | Fake a two-page catalog with a page-two 429; retain the prior snapshot, publish no partial rows, and issue no timed or manual refresh before the deadline. Cover HTTP-date, invalid/past values, and timer-range overflow. |
| R03 · Blocking / P1 | Direct transport reuse follows same-origin GET redirects, despite the new draft contract requiring refusal (`src/provider.ts:245`). A gateway returning 303 would trigger a second request. | Assert the new discovery paths issue no follow-up for any supported redirect status, including a same-origin 303. Check unchanged legacy behavior separately. |
| R04 · Blocking / P1 | A provider switch already has a five-second foreground budget (`src/index.ts:481`); a shared refresh may run much longer. Also, `/context auto` applies context after an await (`src/commands.ts:592`), so a detached or obsolete waiter needs its own guard as well as the fetch guard. | Join a delayed poll from switch/context, then cancel, time out or change the selected model or context override. Assert the waiter cannot apply context or clear another command's busy state; live consumers may still get the snapshot. |
| R05 · Blocking / P1 | The original selection rule covered Enter only; Ctrl+S invokes the persistence hook separately and keeps the picker open (`src/term.ts:1143`, `src/index.ts:607`). A refresh can invalidate the selection while an asynchronous save is preparing. | Remove the highlighted ID or replace the connection during the pre-write read; neither Enter nor Ctrl+S may write the stale choice. A completion after picker replacement must not change the new live selection/default label. |

Additional cases to include in the public matrix and independent holdout design:

| ID | Scenario | Expected behavior |
| --- | --- | --- |
| F01 P1 | Explicit thinking=true with an absent, empty or partially unknown effort list | Show thinking support as known; show the effort list as unknown or incomplete and keep manual controls. |
| F02 P1 | Draft discovery succeeds but user switches refresh Off before saving; user edits an already opted-in profile without changing its flag | First profile schedules zero background GETs; second retains opt-in and exactly one timer if active. A draft never starts a timer before confirmation. |
| F03 P1 | All selectable IDs are removed while search is active; same ID subsequently reappears | Keep the search text, clear selection, and require a fresh choice; do not auto-select the returning row. Existing manual ID entry remains available. |
| F04 P1 | Refresh fails after a successful empty snapshot; fresh connection fails before its first snapshot | Distinguish stale empty from no snapshot, with no false claim that a model was delisted before a complete response. |

## Longer-term risks and scope limits

| Future condition | Current fallback and trigger for further work |
| --- | --- |
| Provider returns global catalog, stale CDN data or scoped project lists | Display the provider response. If a documented entitlement endpoint exists later, design explicit same-origin opt-in. No paid validation calls. |
| Catalog only lists IDs; separate details endpoint, nonstandard schema or new vendor levels | Keep unknown values explicit. Require a sanitized real fixture, field semantics and protocol tests before extending parser or wire vocabulary. Avoid one request per model. |
| Router exposes numeric budgets, adaptive thinking, per-tier prices, output shared with reasoning, variable windows by input size | Display only unambiguous metadata. Plan typed controls independently before translating a budget to a level or changing generation cost. |
| Router requires OAuth refresh, expiring signed queries, region failover, self-signed certificate or multiple origins | Surface auth/transport error. Reconfigure explicitly. Separate credential lifecycle and destination trust design required. |
| Multiple XLR processes poll the same key; per-page billing or low rate limits | At 60 s an idle one-page session can issue roughly 60 scheduled GETs/hour plus manual requests. Document opt-out. Consider configurable intervals, conditional GET and jitter if measured demand warrants it. Avoid shared credential caches. |
| Providers add ETag, delta events, push notifications or server-defined TTL | Continue snapshot polling. Require version ordering, reconnect and full resync rules before enabling another transport. |
| Huge or unbounded response body, compression expansion, pagination changing forever | Deadline limits elapsed time only. Review streaming parsing and byte budgets separately; large single responses remain a memory risk. |
| External key rotation or simultaneous writers in different processes | Reload using session restart or explicit profile reactivation. Atomic rename protects file integrity; cross-process conflict prevention requires a lock or revision protocol. |
| Renamed model ID, changing alias target, region-specific model, multimodal-only or tools disabled | Treat IDs as opaque, retain compatibility filters. No implicit substitution or promise of tool support. Revisit model migration and capability gating with documented metadata. |
| Downgrade to older XLR that drops optional fields on save | Document re-enabling discovery after downgrade. Restore legacy behavior with `autoDiscover: false` and restart. No data migration required. |

## Delivery and verification

1. `src/provider.ts`, `src/model-info.ts`: normalize catalogs and model details; verify legacy fixtures and all four protocols with a fake server.
2. `src/providers.ts`, `src/config.ts`: validate and round-trip `autoDiscover`. Verify old v1 profiles and invalid-store preservation with a temporary home.
3. `src/providers-cli.ts`, `src/commands.ts`: share draft discovery, failure handling and model labels. Hand-test add, edit, manual entry and cancel against loopback fixtures.
4. `src/index.ts` and existing picker/effort handlers: refresh, invalidate and display capabilities. Switch profiles sharing an ID while a previous response is delayed. Verify requests still use the selected ID and existing wire settings.
5. Document the wizard and sample JSON in README. Coordinator tests: L1 happy path and ID-only fallback; L2 alternate shapes, Unicode, fragmented JSON, pagination and invalid limits; L3 every error above, key redaction, redirect refusal, cancellation and disk failures; L4 stale results, same ID across profiles, manual selection, context pins and unchanged payloads. Use Bun fixtures only, no live router calls. Apply repository holdout, mutation, typecheck, repeated test and review gates to implementation.

### Verification map for implementation

| Tests | Coverage |
| --- | --- |
| New `test/model-discovery.test.ts` + existing `test/model-flex.test.ts`, `test/provider-flex.test.ts` | A01–A06, B01–B07, R03. Two loopback origins, captured requests, split UTF-8, chunked bodies, secret sentinels. |
| New `test/model-catalog.test.ts` | D01–D07, R02, F04. Injected time, deferred responses, explicit fetch counts, snapshot assertions, zero pending timers after teardown. |
| `test/reasoning.test.ts`, `test/ui-commands.test.ts`, `test/term.test.ts` | C01–C04, E04, R01, R05, F01, F03. Match direct commands, choices, status, confirmation and keyboard cycling. Compare serialized payloads across protocols. |
| `test/context-flex.test.ts`, `test/providers.test.ts`, `test/repl.test.ts` | C05, E01–E03, E05, R04, R05, F02. Temporary home and fake credentials; compare files before/after failure and count background requests. |

Mutation targets: remove generation guard, publish page one early, merge instead of replacing rows, treat missing thinking as false, fill gaps below max, confuse `none` with `default`, apply polling limits to a live turn, skip redirect check, lose opt-out or register duplicate timers. Require a failing test for every non-equivalent change. Use the repository's isolated review and evidence process before release.

Acceptance: with a fake clock and server, add a model to key A during an open session and verify visibility on the next tick without restart. Rotate to key B on the same URL while A is pending; only B's IDs and effort list survive. Cover revocation, empty snapshots, transient failures, retry timing, cleanup, sparse effort lists and DeepSeek `none` vs `default`. Verify unchanged base settings and payloads before and after refresh.
