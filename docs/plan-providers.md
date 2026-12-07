# Plan: Provider Profiles (`feat/providers`)

> **Status:** the owner directed this work in the review round on `feat/providers` (the 9 blocking bugs in §6b, the seven in
> §6c, the `L1`–`L4` suite and this plan); the code and tests on this branch implement it. The `docs/architecture.md` and
> `docs/roadmap.md` edits in §8 belong to this feature.
> **Branch:** `feat/providers`.
> **Read first:** `CLAUDE.md`, `docs/architecture.md` §1, §7b, §7c, §8, `docs/plan-provider-flex.md`,
> `src/providers.ts`, `src/provider.ts`, `src/index.ts`, `src/term.ts`, `src/ui.ts`.

---

## 1. Goal

Switching between routers today means editing `.env` (URL, key, reasoning format) and restarting. mte should hold any
number of named **provider profiles** — URL, key, auth header, auth scheme, extra headers, reasoning format, default
model — keep them in mte's own store (`~/.mte/providers.json`, `0600`), and switch between them without losing history:

- On disk: `mte providers list|presets|show|use|add|edit|remove` (a wizard for `add`/`edit` when run on a terminal).
- In the session: `/providers …` with the same subcommands, plus an interactive menu and add/edit forms in the TUI.
- An **active** profile drives a session: its URL, key, auth fields and format win over `.env`, which then only supplies the
  optional settings (`TAVILY_API_KEY`, timeouts, `CONTEXT_WINDOW`, `REASONING_EFFORT`). An explicit `--config` or an env-only
  setup still works exactly as before.
- `mte` talks to routers whose auth is not `Authorization: Bearer`: `x-api-key`, `api-key`, a raw key with no scheme prefix,
  and gateway headers (`X-Org`, `X-Trace`).

## 2. Out of Scope

- OAuth, token refresh, key rotation, keychain storage (`Bun.secrets`).
- More than one active profile at a time; per-model profiles; per-project profiles.
- Importing or exporting from other tools (`~/.config/…`, `ollama list`, OpenRouter keys).
- Responses/Anthropic/Gemini native APIs, retry/backoff.
- A `providers.json` schema version other than `1`; migration from anything older.
- Printing or copying a key anywhere (see §4.6).

## 3. Exact Contract

### 3.1 The store (`src/providers.ts`)

```ts
type ProviderProfile = {
  name: string;                       // /^[a-z0-9][a-z0-9._-]{0,47}$/ — 48 characters max
  baseUrl: string;                    // http(s); subpaths and query strings are kept verbatim
  apiKey: string;                     // opaque; "" is normal (a local router)
  authHeader?: string;                // default "Authorization"
  authScheme?: string;                // default "Bearer" for Authorization, "" for any other header
  headers?: Record<string, string>;   // extra HTTP headers (gateway key, org id, referer)
  reasoningFormat: Format;            // openai | deepseek | openrouter
  model?: string;                     // optional per-profile default model
};
type ProvidersStore = { version: 1; active: string | null; providers: ProviderProfile[] };
```

- `providersPath(home = homedir())` → `<home>/.mte/providers.json`.
- `loadProviders(file)`: `{ store, exists, warning? }`. A missing file is `emptyStore()` with `exists: false` (first run). A
  corrupt or invalid file is ONE error line `"<file>: <why>"` (invalid JSON, wrong version, `providers` not an array, an item
  that is not an object, a field that fails `validateProfile`, a duplicate name, `active` not a name/null, `active` naming an
  unknown profile). It is never silently replaced. On POSIX a file readable by group/other yields
  `providers file is readable by other users; chmod 600 <file>`, printed as `⚠ <warning>` by the caller.
- `saveProviders(file, store)`: validates every profile and the active name, then writes `JSON.stringify(…, null, 2) + "\n"`
  through a unique `<file>.<pid>.<random>.tmp` created `0600` (plus `chmodSync 0600` on POSIX), renamed into place; a failure
  removes the temp file. The parent directory is created `0700`. Calls for one resolved path are serialized, so the last call is
  the last write.
- **Persistence rule**: `name`, `baseUrl`, `apiKey` and `reasoningFormat` are always written; `authHeader`, `headers` and `model`
  only when non-empty; `authScheme` whenever it is set at all — `""` is a real value (a raw key, no `Bearer ` prefix), not
  "unset", so it round-trips faithfully.
- Pure mutations, each returning a NEW store: `upsertProvider(store, profile, setActive?)`, `removeProvider(store, name)` (the
  active row is cleared when it was that profile), `setActiveProvider(store, name)`, `setProviderModel(store, name, model)` (`""`
  clears the field), `getActiveProvider(store)`. Unknown names throw `no such provider: <name>`.
- `PROVIDER_PRESETS`: `commandcode` (`https://api.commandcode.ai/provider/v1`, openai, key needed), `openai`, `openrouter`
  (openrouter format), `deepseek` (deepseek format), `gemini`, `groq`, `ollama` and `lmstudio` (the last two need no key).
  `presetByName(name)` and `emptyStore()` are pure.
- `isValidProviderName`, `validateProfile(profile): string | undefined` (one line naming the first bad field, never the key),
  `hostOf(baseUrl)` (host only: never a path or a query that could carry a secret), `maskApiKey(key)` (see §4.6).

### 3.2 Auth headers (`buildAuthHeaders`)

```ts
type AuthCfg = { apiKey?: string; authHeader?: string; authScheme?: string; headers?: Record<string,string>; extraHeaders?: Record<string,string> };
buildAuthHeaders(cfg: AuthCfg, defaults?: Record<string, string>): Record<string, string>;
```

Merge order, **case-insensitive at every step** (an existing key of the same name, whatever its case, is replaced):

1. `defaults` — the request's own headers (`Content-Type: application/json` for chat, `Accept: application/json` for
   `/models`).
2. `cfg.headers` — the profile's extra headers.
3. `cfg.extraHeaders` — cfg-level extras (they win over the profile's; this is how the live cfg carries a profile).
4. The auth header, when a key is non-empty: `authHeader?.trim() || "Authorization"`, value
   `${effectiveScheme(header, scheme)} ${key}` or just `key` when the scheme is `""`.

`effectiveScheme(header, scheme)` = `scheme` when it is defined, otherwise `"Bearer"` for `authorization` (any case) and `""`
for any other header. So `x-api-key` sends the key raw unless the profile asks for `Token`/`Bearer`.

The case-insensitive merge is what keeps `Content-Type` and `Accept` single-valued: `Headers` would otherwise join a
`Content-Type` and a `content-type` into `application/json, text/plain`, and an `accept` extra would arrive beside the default.

### 3.3 The request (`src/provider.ts`)

- `completionsUrl(baseUrl)`: trim trailing `/`, drop ONE trailing `/chat/completions`, append `/chat/completions`, keep the
  query string. `http://h/provider/v1` → `http://h/provider/v1/chat/completions`;
  `http://h/openai/v1?api-version=…` → `…/openai/v1/chat/completions?api-version=…`; `http://h/v1/chat/completions` →
  `http://h/v1/chat/completions`.
- `createProvider` reads `authHeader`, `authScheme`, `apiKey` and `extraHeaders` from `cfg` on **every** request (never cached at
  creation), so a live `/providers use` takes effect on the next request.
- `listModels` uses the same auth builder with the `Accept` default, so a profile whose key travels in `x-api-key` can list models.

### 3.4 Config resolution (`resolveConfig`)

| `--config` | active profile | `.env` (default path) | result |
|---|---|---|---|
| given | any | exists | the `.env` alone; `providers.json` is not consulted (a typo in a path must not be rescued by a profile) |
| given | any | missing | error `config file not found; use --setup to create it` (unchanged) |
| none | yes | exists | profile + the optional settings from `.env` |
| none | yes | missing | profile + defaults (no crash: the file is simply absent) |
| none | no | exists | the `.env` alone, and the store's profiles travel in memory |
| none | no | missing | the first-run wizard (unchanged) |

- The store's mode warning is printed whether or not a profile is active: the file is what is world-readable, not the session.
- The saved profiles reach the session in every non-`--config` case, so `/providers list`, `use`, `edit` and `remove` start from
  what is on disk instead of replacing it with an empty store.

### 3.5 The CLI (`mte providers …`)

```
usage: mte providers [list | presets | show [name] | use <name>]
       mte providers add [preset-or-name] [--url <url>] [--key <key>] [--auth-header <h>] [--auth-scheme <s>]
                                  [--header <k:v>] [--format <openai|deepseek|openrouter>] [--model <m>] [--use]
       mte providers edit <name> [--url …] [--key …] [--auth-header …] [--auth-scheme …] [--header k:v] [--format …] [--model …]
       mte providers remove <name> [--yes]
```

- No subcommand is `list`. `rm` is an alias of `remove`. `--help`/`help` prints the usage.
- `add`: with `--url`, `--key` or a preset it is fully non-interactive; `--key ""` is an explicit "no key". Otherwise it asks
  every field (preset or name, name, URL, key, auth header, auth scheme, format, default model). The **first** profile — the one
  added to an empty store — is activated automatically; a store that already holds rows and `active: null` keeps that choice (the
  `.env` still drives the session), and `--use` activates any profile. `/providers add` follows the same rule.
- `edit`: with flags it changes only the given fields (`--auth-scheme ""` stores a raw key; `--model ""` clears the default).
  Without flags it asks every field and an empty Enter keeps the value shown; the typed `format` is validated and applied.
- `remove` asks `[y/N]` unless `--yes`; a "no" prints `cancelled` and exits 0.
- `show` defaults to the active profile. Every command reads the store first, so the row being edited is the one on disk.
- Errors are one line through `die()`: `Error: <message> (<file>)`, exit 1, no stack.
- `--header k:v` pairs merge left to right; a repeated name (any case) keeps the last one.

### 3.6 `/providers` in the session

`routeInput` accepts `/providers` and `/providers <sub>` where `<sub>` is exactly one of the forms above (`rm` aliased, also
alone: `/providers rm` is `remove`). A
sentence such as `/providers are broken today` or `/providers use a b` stays text for the model. `/providers` runs while a turn
is in progress only to refuse (like `/clear`), so a switch never races a streaming request.

| Input | TUI | line mode |
|---|---|---|
| `/providers` | menu: every profile, `+ Add provider…`, `✎ Edit provider…`, `✕ Remove provider…` | the same list as `/providers list` |
| `list` / `presets` / `show [name]` | printed | printed |
| `use <name>` | switches live | switches live |
| `add [name]` | preset picker, then the form | a one-line hint naming the CLI command |
| `edit [name]` | a picker when no name, then the form | a one-line hint naming the CLI command |
| `remove [name]` | a picker when no name, then a confirm (`No, keep it` is the default) | the usage line when no name, then the same `[y/N]` the CLI asks (`n`, anything not yes, and EOF all cancel) |

- `add` (TUI) asks URL → key (masked) → auth header → auth scheme → format (picker) → default model. `edit` starts from the
  saved profile; an empty Enter keeps the value, a masked key keeps the old one on Enter.
- `remove` with no name opens a picker over the saved profiles (`no saved providers` when there are none); the confirm defaults
  to "No, keep it".
- `show`, `list` and the CLI print only a masked key.

### 3.7 The live switch (`applyProviderSwitch`)

Setting the profile active mutates the live `cfg` in place (the provider reads it per request):

1. `baseUrl`, `apiKey`, `authHeader`, `authScheme`, `extraHeaders` (from `headers`), `reasoningFormat`.
2. `cfg.model` = the profile's default, or `""` — a model id belongs to the router that knows it.
3. `modelCache.clear()`, `routerGen++` and `contextGen++`: nothing from the old router may survive, and an answer already in flight
   from it is discarded whole (it applies no limit and never refills the cache — two profiles may name the same model id).
   The provider key is scrubbed from
   `process.env` (only keys of 8+ characters, so a placeholder cannot wipe unrelated variables).
4. `resolveModelContext()`, **before** the no-model branch: in auto mode the limit drops to the 128k default until the new router
   answers (a profile without a model must not leave the previous router's limit on the status row either); in `env`/`manual` mode
   the pinned limit is left untouched.
5. `loadContextInBackground(cfg.model)` **only in auto mode**: a pinned limit needs no `/models`, and a router that cannot list
   its models must not be poked.
6. `saveProviders(setActiveProvider(…))` persists the choice (`⚠ could not save …` if it fails; the session survives).
7. No model: the TUI opens the `/model` picker, line mode prints `No model selected. Run /model to choose one, or /model <name>
   to set manually.`. History is never touched.

With a model, the line printed is `provider: <name> (<host>) · model: <id> (context: <fmtTokens> <source>)`.

### 3.8 Startup

- An active profile prints `provider: <name> (<host>)` right under the banner, so the user knows which router won.
- `MODEL` saving follows the resolved mode, not the live profile: profile mode writes the profile's `model` field (also after
  its own row was removed — then it prints that the profile is gone instead of writing a `.env`), env mode writes the `.env`
  `MODEL=` line. A `.env` is never created for a MODEL line alone.
- `protectedPaths` = the real `.env` and the real `providers.json` (each resolved, and resolved-lexically when missing), so
  `read`/`write`/`edit`/`search` refuse both, also through links and also when the `.env` does not exist.

## 4. Security, edge cases, errors

### 4.1 Validation (`validateProfile`, one line, first bad field)

| Field | Rule | Message |
|---|---|---|
| `name` | `^[a-z0-9][a-z0-9._-]{0,47}$` | `invalid provider name "<name>" (lowercase letters, digits, dot, dash, underscore; max 48)` |
| `baseUrl` | `http:` or `https:` URL | `invalid baseUrl "<url>" (must be an http:// or https:// URL)` |
| `apiKey` | string, printable ASCII + tab only | `invalid apiKey (must be a string)` / `invalid apiKey (contains CR, LF or a non-ASCII character; a header cannot carry it)` |
| `authHeader` | RFC 9110 token, not `content-length`/`transfer-encoding` | `invalid authHeader "<h>" (must be a valid HTTP header name, not Content-Length or Transfer-Encoding)` |
| `authScheme` | printable ASCII + tab | `invalid authScheme (must be plain ASCII without CR or LF)` |
| `headers` | object of token → ASCII; one spelling per name | `invalid headers (…)`, `invalid header name "<k>" (not Content-Length or Transfer-Encoding)`, `duplicate header "<k>" (header names are case-insensitive)`, `invalid value for header "<k>" (must be plain ASCII without CR or LF)` |
| `reasoningFormat` | `isFormat` | `invalid reasoningFormat "<f>" (use openai, deepseek or openrouter)` |
| `model` | one line | `invalid model (must be one line)` |

CR/LF in a key, header or scheme is refused (header injection); non-ASCII is refused because Bun's `Headers` refuses it, so it
is caught at startup instead of mid-request.

### 4.2 Duplicate and case-variant headers

`headers` may not carry two spellings of one name (validation). Across the defaults, the profile's headers and the auth header,
the case-insensitive merge makes the later one win — one key on the wire, never a joined value.

### 4.3 No active profile

`emptyStore()` is used only when the file is absent. A store with saved profiles and `active: null` is kept as it is: `list`,
`use`, `edit` and `remove` all see the profiles, and the `.env` drives the session.

### 4.4 Missing `.env`

A profile session does not need a `.env`. The mode check stats the file first and skips the warning when it is absent; the
protected-path list resolves it lexically instead of throwing `ENOENT`.

### 4.5 Corrupt store

`loadProviders` throws one line naming the path; the REPL prints it as `⚠ <line>` and continues with an empty in-memory store
(every mutation re-reads the file, so a broken file is never written over), the CLI exits 1, and neither writes the file. A
hand-edited file therefore never loses its profiles to a typo, and the session stays usable for the command that shows what is wrong.

### 4.6 Keys

`maskApiKey`: `(none)` for `""`, `••••` for 8 characters or fewer, `<first 4>…<last 4>` otherwise. No other code path prints a
key: not `list`, `show`, `presets`, `edit`, `remove`, the wizard prompts, an error message or the validation text. A key that
equals a `process.env` value of 8+ characters is deleted from the environment (so `shell` children cannot see it).

A value the inline prompt shows may come from elsewhere (a saved profile's model id, a hand-edited store), so the field cleans it
exactly like a title: an ESC is drawn as `\x1b`, never sent to the terminal.

### 4.7 The masked prompt (`readMasked`)

In `mte providers add/edit` (a terminal only) the key is typed into a raw-mode reader: `setRawMode(true)` before the first byte
(so the terminal never echoes), keys decoded as one grapheme-aware stream (`TextDecoder({ stream: true })`, an unfinished
escape waits 50 ms and a lone Esc cancels), `•` drawn per grapheme, `setRawMode(false)` and `pause()` in the exit path. The
wizard's `readline` is closed first, so two readers never share the stream; the next `readLine` builds a fresh one.

### 4.8 The inline prompt (`term.prompt`)

`promptEdit` is a one-line field: Enter submits, Esc/Ctrl+C/Ctrl+D cancel, every paste loses its line breaks, cursor moves and
deletes go by grapheme. `promptRows` renders `title`, `› <value>` and a hint row, masks a secret as one `•` per grapheme, and
scrolls a long value so the cursor stays visible. `renderBar` offsets `promptRows`' cursor row by the rows already above it (the
activity row), so the cursor lands on the input row; the cursor is **not** hidden for a prompt (a text field must show it). The
value never enters the editor history and never reaches the scroll region.

## 5. Files and slices

| File | Change |
|---|---|
| `src/providers.ts` | NEW: the store, presets, validation, auth builder, masking, pure mutations |
| `src/provider.ts` | `completionsUrl`, per-request auth builder, `Accept` default |
| `src/index.ts` | `resolveConfig`, `loadProfileConfig`, the CLI, `/providers`, the live switch, `readMasked` |
| `src/term.ts` | `PromptRequest`/`promptEdit`/`promptRows`, `term.prompt`, the bar cursor offset |
| `src/ui.ts` | `routeInput` `/providers`, `formatProviderList`/`formatPresetList`/`formatProviderDetail` |
| `test/providers.test.ts` | NEW: coordinator-owned `L1`–`L4` |
| `docs/plan-providers.md` | this file |
| `docs/architecture.md`, `docs/roadmap.md` | §8 of this plan |

Slices, in order: store + presets + validation (pure) → `completionsUrl` and the auth builder → the CLI → `resolveConfig` and
the profile config → the live `/providers` command and the switch → the TUI prompt and the forms → docs.

## 6. Test plan (`test/providers.test.ts`)

- **L1 contract**: save/load round-trip with `0600`/`0700` and no temp file; pure mutations; presets (`commandcode` included);
  `routeInput`; every CLI subcommand; the piped wizard.
- **L2 format and framing**: `maskApiKey` (empty, short, Command Code, JWT, base64); `completionsUrl` (subpaths, trailing
  slashes, query strings, a doubled `/chat/completions`); custom `authHeader`/`authScheme` including `""` (regression);
  case-insensitive `Content-Type`/`Accept` (regression); `promptEdit`/`promptRows`/`renderBar` cursor offset (regression); the
  list/detail/preset formatters and `clean()`.
- **L3 errors and recovery**: every validation message; a corrupt store (9 shapes) never overwritten; unknown profiles and bad
  flags; busy refusal; no key in any output; `protectedPaths` on `providers.json`; startup with a profile and no `.env`
  (regression); `active: null` keeps the profiles and the warning (regression); the interactive `edit` applies `format`
  (regression).
- **L4 real-world edges**: a live switch between two local routers (auth header, extra headers, format, model, history, saved
  active row); `CONTEXT_WINDOW` pinned across a switch and no `/models` then (regression); a manual `/context` across a switch;
  auto mode drops to the default and follows the new router; a profile without a model asks for one (line and TUI); the TUI
  remove menu (regression); the line-mode usage line; `.env`-only and `--config` precedence; model saving per mode; the prompt
  cursor (regression).

## 6b. Review round: the 9 blocking bugs (and their regression tests)

| # | Defect | Root cause | Fix | Test |
|---|---|---|---|---|
| B1 | startup crash with an active profile and no `.env` | `.env` was stat'ed and `realpathSync`'d unconditionally | `stat` guarded with ENOENT; `realOrResolve` for the protected path | L3 "startup with an active provider and NO .env file" |
| B2 | the API key was echoed in plain text | `readMasked` never called `setRawMode(true)`, and it read the stream while the wizard's `readline` still owned it | raw mode on, `readline` closed first (`closeWizard`), one listener set, streaming decoder, 50 ms lone-Esc | L1 "on a terminal the key is typed in raw mode" |
| B3 | interactive `mte providers edit` ignored the typed format | `f.format` (always `undefined` there) was passed instead of the answer | validate and pass the typed `fmt` | L3 "interactive `mte providers edit` applies the typed format" |
| B4 | `authScheme: ""` reverted to `Bearer` | truthiness checks dropped `""` in `cleanProfile` and `withFields` | both use `!== undefined` | L2 "authScheme `""` round-trips" |
| B5 | TUI `✕ Remove provider…` printed a usage line | `removeProviderCmd` returned on `!arg` before the picker | the usage line is line-mode only; TUI opens the picker (`no saved providers` when empty) | L4 "the TUI remove menu opens a picker" |
| B6 | a stale limit and a `/models` call in `env`/`manual` mode | inverted condition and an unconditional lookup | `resolveModelContext()` always, `loadContextInBackground` only in auto mode | L4 "an env-pinned CONTEXT_WINDOW survives", "a manual /context limit survives", "auto mode after a switch" |
| B7 | duplicate `Content-Type`/`Accept` keys | the defaults were spread before a case-sensitive merge | `buildAuthHeaders(cfg, defaults)` merges case-insensitively | L2 "Content-Type and Accept are overridden case-insensitively" |
| B8 | the prompt hid the cursor and misplaced it | `ESC[?25l` for `prompt`; the cursor row missed the rows above | `ESC[?25h`, and `base = lines.length` added to `cursor.row` | L2 "promptRows scopes its cursor row", L4 "the TUI prompt keeps the cursor visible" |
| B9 | saved profiles and the warning lost when `active === null` | `emptyStore()` replaced the loaded store and the warning was printed only in the active branch | the warning is printed for the file, the loaded store is returned | L3 "resolveConfig keeps the saved profiles…" |

Two smaller repairs found while fixing them, with tests where they change behavior:

- `loadContextInBackground` read `contextGen` before the request, so a switch's own lookup could be fenced out by a generation
  it never saw. It now snapshots both generations (router and context) at call time, after the caller's own bump.
- `/providers use` and `/providers remove` with no name are commands now (`use`, `remove` without a token), so line mode prints
  the usage line instead of sending the text to the model.

### 6c. Review round 2: the seven blocking bugs

| # | Defect | Root cause | Fix | Test |
|---|---|---|---|---|
| R1 | line-mode `/providers remove <name>` deleted a profile and its key with no question | the confirm lived only inside `if (term)` | line mode asks the same `[y/N]` the CLI asks (`askLine`); `n`, anything but yes and EOF cancel | L4 "a line-mode remove asks [y/N]" |
| R2 | removing the active profile, then `/model`, wrote a `MODEL`-only `.env` and the next startup failed with `OPENAI_BASE_URL is not set` | `activeProvider = undefined` switched the session to env mode, and `saveModelToEnv` creates a missing file | the session keeps `activeProvider` (the running session still uses that router) and `saveModel` follows the resolved `providers` mode; with the row gone it prints that instead of writing a `.env` | L4 "never leaves a MODEL-only .env behind" |
| R3 | a corrupt `providers.json` ended the REPL with exit 1 | `resolveConfig` used `.catch((e) => die(e))` | the one line is printed as `⚠ …` and the session continues with an empty store; every mutation still re-reads the file | L4 "a corrupt store is one printed line and the session survives it" |
| R4 | `add` activated any profile whenever `active` was null | `first = store.active === null` in both the CLI and the TUI | `first = store.providers.length === 0`: only the profile added to an empty store is activated; `--use` and `/providers use` still activate | L4 "does not activate it" |
| R5 | the inline prompt sent a raw ESC from the value it showed (a saved model id, a hand-edited store) | only title/placeholder/hint went through `clean()` | every drawn grapheme is cleaned unless it is already plain (a tab becomes a space); the cursor still maps through the raw text | L4 "a control byte in a prompt value is drawn as an escape" |
| R6 | a switch to a model-less profile kept the old router's limit on the status row | `resolveModelContext()` sat after the early return for `cfg.model === ""` | the limit is resolved before the no-model branch | L4 "a model-less profile drops the previous router's limit at once" |
| R7 | a bare `/providers rm` was sent to the model | the alias rewrite matched only `rm` followed by whitespace | `rm` alone maps to `remove` | L4 "/providers rm (bare) is the alias of remove" |

## 7. Verification

`bun run typecheck` and `bun test` (three consecutive runs) must pass, with no key printed in any test output. The mutation
check: a store that never warns, a switch that keeps the old cache, an auth builder that merges by exact case, a `cleanProfile`
that drops `authScheme: ""`, an edit that ignores the typed format, a `readMasked` without raw mode, a prompt cursor without the
offset, a `resolveConfig` that empties the store, a `remove` that prints usage in the TUI, a stale answer from the previous
router, and each of R1–R7 — every non-equivalent mutant must fail a test.

## 8. Doc changes

- `docs/architecture.md` §1 (auth headers, `completionsUrl`, profiles), §7b/§7c (inline prompt, cursor), §8 (config resolution,
  the store, the CLI, `/providers`, the switch).
- `docs/roadmap.md`: Step 2d.
