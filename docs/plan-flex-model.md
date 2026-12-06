# Plan: Flex Model — load every model from the router and choose one in the CLI (`feat/flex-model`)

> **Status:** approved by the owner. The owner also signed off on the `CLAUDE.md` and `docs/architecture.md`
> edits in §8 for this feature alone.
> **Branch:** `feat/flex-model`.
> **Read first:** `CLAUDE.md`, `docs/architecture.md` §1, §7b, §7c, §8, `src/provider.ts`, `src/index.ts`,
> `src/term.ts`.

---

## 1. Goal

A session no longer depends on a `MODEL=` line in `.env`. mte asks the router for **every** model it lists,
shows the list inside the terminal, and lets the user choose one with a searchable picker. The chosen model
is the session model and the new default in mte's own config file. The user can also save a different model
as the default with `Ctrl+S` without leaving the picker, or set one directly with `/model <name>`.

Main use cases:

- A fresh config: `mte` starts, loads `/models`, and opens the picker before the first prompt.
- A router with hundreds or thousands of models: every one is loaded and searchable; nothing is capped.
- A quick switch: `/model <name>` (one token) works during a run too and remembers the choice for the next run.

## 2. Out of Scope

- Model capabilities (context size, tool calling, pricing) from the router. `CONTEXT_WINDOW` stays env-only.
- Per-provider model-name parsing, aliases, or a `models` subcommand. `/model` is the only surface.
- A second `/models` command, pagination UI, or a "load more" button.
- Remembering more than the `MODEL=` line. `saveModelToEnv` touches that line only.
- Reading or writing config variables from `process.env` or the project `.env`. Unchanged.
- New dependencies. Bun APIs, git, and the existing modules only.
- Response streaming changes. `createProvider` gets one guard only.

## 3. Exact Contract

### 3.1 `modelsUrl(baseUrl: string): string` (pure, exported from `src/provider.ts`)

1. Parse the URL.
2. Remove every trailing `/` from the pathname.
3. If the pathname ends with `/chat/completions`, remove that suffix and the slashes before it.
4. If it still does not end with `/models`, append `/models`.
5. Keep the query string, including `?api-version=...`.

| Base URL | Result |
|---|---|
| `http://h/v1` | `http://h/v1/models` |
| `http://h/v1/` or `http://h/v1///` | `http://h/v1/models` |
| `http://h/v1/chat/completions`, with or without a trailing `/` | `http://h/v1/models` |
| `http://h/v1/models` or `http://h/v1/models/` | `http://h/v1/models` |
| `http://h/openai/v1?api-version=2024-10-21` | `http://h/openai/v1/models?api-version=2024-10-21` |
| `http://h` or `http://h/` | `http://h/models` |

### 3.2 `listModels(cfg, signal?): Promise<ModelInfo[]>` (`src/provider.ts`)

```ts
export type ModelInfo = { id: string; ownedBy?: string };
export async function listModels(
  cfg: { baseUrl: string; apiKey?: string; connectTimeoutMs?: number; idleTimeoutMs?: number },
  signal?: AbortSignal,
): Promise<ModelInfo[]>;
```

- **Request**: `GET modelsUrl(cfg.baseUrl)`, header `Accept: application/json`, plus
  `Authorization: Bearer <apiKey>` only when `apiKey` is non-empty.
- **Response shapes**: `{ data: [{ id, owned_by? }] }` (OpenAI) or a plain array `[{ id }]`. Anything else is
  an error. An item without a non-empty string `id` is skipped. `owned_by` is copied as `ownedBy` when it is
  a non-empty string.
- **No limit**: no `.slice`, no maximum count. 5, 50, 500, 2,000+ models are all returned. No page cap.
- **Pagination**: while `has_more === true`, take the first non-empty cursor in this order: `last_id`,
  `next_cursor`, `next_page`. A cursor that looks like a URL (`http(s)://`, `/`, `./`, `../`, `?`) is resolved
  against the current page; any other value is put in the query string under its own name plus the common
  aliases (`last_id` → `last_id`, `after_id`, `after`; `next_cursor` → `next_cursor`, `cursor`;
  `next_page` → `next_page`, `page`). The aliases of every cursor family are removed before the new family is
  set, so pages carry one cursor family. The original query string stays.
  - **Same origin only**: a URL-like cursor must resolve to an `http:`/`https:` URL whose origin equals the
    origin of `modelsUrl(cfg.baseUrl)`. A different host, port or scheme is refused with
    `pagination URL points to a different origin` before any request is sent, so the `Authorization: Bearer`
    key can never travel to a host the user did not configure. A relative URL on the same origin still works.
- **Loop protection**: a page URL already fetched is an error (`pagination looped at <url>`), not a loop.
  `has_more: true` with no cursor is also an error (`has_more is true but there is no cursor ...`).
- **Deduplication**: by `id`, first occurrence wins and the router's order is kept.
- **Timeout**: `connectTimeoutMs ?? idleTimeoutMs ?? 30_000`, per page. `<= 0` means no timer; values above
  `2^31-1` ms are clamped. A timeout is `timed out after <ms>ms`.
- **Abort**: the caller's `AbortSignal` cancels the fetch and the body read. An already-aborted signal is
  `aborted`.
- **Errors**: one line, prefixed with the operation: `HTTP <status>: <body>`, `invalid JSON: ...`,
  `response has no model list ...`, `timed out after ...`, `aborted`, `pagination looped ...`,
  `pagination URL points to a different origin ...`. The `apiKey` is replaced with `[redacted]` in every error
  string. The URL never carries the key.
- **Malformed JSON** is an error, not an empty list. A response with `data: []` is a valid empty list.

### 3.3 `createProvider` without a model (`src/provider.ts`)

The returned generator starts with:

```ts
if (!cfg.model.trim()) throw new Error("No model selected. Run /model to choose one.");
```

The check runs when a request starts, not when `createProvider` is called, so startup without a model is
valid and `/model` can fill it in later.

### 3.4 Config (`src/index.ts`)

- `loadConfig(env)`: `model: env.MODEL?.trim() ?? ""`. `MODEL` is optional; it is no longer a startup error.
  `OPENAI_BASE_URL` stays required and validated as before.
- The wizard (`--setup` and the first run) asks three questions only: `OPENAI_BASE_URL`, `OPENAI_API_KEY`,
  `TAVILY_API_KEY`. `WIZARD_KEYS` is exactly those three. The `MODEL (` question is removed.
- An old `.env` with `MODEL=...` keeps that line byte for byte through `--setup`: it is an "other line", not a
  wizard key. The wizard's whole-file `parseEnv` round trip still checks it, like every other line.
- `saveModelToEnv(envFile: string, model: string): Promise<string | undefined>`:
  - Replaces the first `MODEL=` line (including the `export`/indent prefix) or appends one. Any other
    `MODEL=` line is removed so the file has one.
  - Every other line keeps its exact bytes and its CRLF/LF ending. A new line uses the file's ending style.
  - The value uses the first quote style (plain, `"`, `'`, `` ` ``) that makes the **whole file** parse with
    `parseEnv` to the requested model and the same other keys. If no style works, nothing is written.
  - The write is atomic: write a unique temp file `<file>.<pid>.<random>.tmp` with `mode: 0o600`
    (`chmodSync` again on POSIX), then `renameSync` over the config. On any error the temp file is removed.
    Saves to the same resolved config path are serialized through one promise chain, so a Ctrl+S save and an
    immediately following Enter save run in call order and the last call is the last write. Different config
    paths do not block each other. No two writes share a temp file name.
  - A read-only config or an IO error returns one warning line
    (`could not save MODEL to <file>: ...`); it never throws, so the chat session continues.
  - Model values with a newline are refused the same way.

### 3.5 Keys and picker (`src/term.ts`)

- `Key` gets `{ kind: "ctrlS" }`; `\x13` parses to it in `SIMPLE`. `edit()` ignores it, like Ctrl+C.
  A broken ("late") paste ends on Ctrl+S like on the other control keys.
- `PickRequest` gains:
  - `searchable?: boolean` — typed characters append to a case-insensitive filter; Backspace removes the last
    grapheme cluster (an emoji, a flag or a letter with a combining mark is one step, never half of it). The
    filter is split on spaces and every word must occur in the label or value. The title is
    `Select model (N) · type to filter` when the filter is empty and
    `Select model (k/N) · filter: <query>` otherwise. No item is capped: the list window stays at `room - 2`
    rows (title + items + hint), so a 500–2,000+ item list renders in `rows - 2` lines. When the filter matches
    nothing, Enter is ignored (there is nothing to select); Backspace edits the query, and only Esc/Ctrl+C
    close the picker.
  - `onSave?: (value: string) => Promise<string | void> | string | void` — Ctrl+S calls it on the
    highlighted **visible** item. While it runs the hint row says `saving...`; on success the item gets the
    `(default)` suffix and the returned string (or `saved as default`) is shown in the hint row; on failure
    the label does not move and `save failed: <reason>` is shown. The picker stays open and the layout is
    clipped exactly as before.
  - `filter?`, `saved?`, `status?` — the controller's view of the query, the saved default value, and the
    one-line feedback. The caller normally does not set them.
- Existing `/thinking` and `/resume` pickers do not set `searchable` or `onSave`, so their keys, labels,
  selection and rows are unchanged. Ctrl+S without `onSave` is ignored.
- `statusLine`: when the model is empty and `cols >= 20`, the first segment is `(no model)` in the `warn`
  colour. Above 20 columns the rest of the row is unchanged.

### 3.6 `/model` and startup (`src/index.ts`)

All user-visible strings are English.

- **Startup with `cfg.model === ""`**:
  - TUI: after the header and status row, run the `/model` flow automatically (load the list, open the
    picker). Esc or an API error prints a short warning and leaves the user in the CLI.
  - Line mode: print `No model selected. Run /model to choose one, or /model <name> to set manually.` and
    keep the REPL. No network request is made at startup.
- **Prompt while `cfg.model === ""`**: print
  `No model selected. Run /model to choose one, or /model <name> to set manually.` and do not call the agent.
- **`/model <name>`** (one whitespace-free token, works while busy): set `cfg.model`, call
  `term?.setModel`, `await saveModelToEnv(envFile, cfg.model)`, print `model: <clean(name)>`. If saving fails,
  print the warning after that line. The request uses the new model from the next call.
- **`/model` (no argument)**:
  - TUI while `busy`: `cannot run /model while a turn is in progress (press Ctrl+C to stop first)`.
  - Load with `listModels(cfg, ctl.signal)`; the TUI shows the `Loading models` activity and Ctrl+C aborts it.
  - TUI: open `term.pick` with **all** models, `searchable: true`, selected at `cfg.model`, the `.env` model
    labelled `(default)`, hint
    `↑/↓ move · Enter select · Ctrl+S save default · Esc cancel`.
    - Enter: set `cfg.model`, save it with `saveModelToEnv`, update the status row, print `model: <clean(id)>`.
    - Ctrl+S: save the highlighted model as the `.env` default through `onSave`; the label and a short status
      update inside the picker. The session model does not change.
    - Esc/Ctrl+C: close and keep `cfg.model`.
  - Line mode: print `model: <current or (none)>`, then every model as `1. <id>` … `N. <id>`, then
    `use /model <name> to select`. Nothing is truncated.
  - API error / empty list: one clear line with the manual hint, keep `cfg.model`. When an API error leaves a
    non-empty `cfg.model` in place, the line also names it as `(current: <model>)`, so the user can see which
    model the session still uses.
  - Startup cancel: print the no-model line once.

## 4. Config, Security, Edge Cases

- The models request uses the same config source as chat: mte's own file only, never the project `.env` or
  `process.env`.
- The API key travels only in the `Authorization` header. Error text redacts it. No warning, list row or
  picker label prints it. Pagination never follows a URL-like cursor to another origin: a different host,
  port or scheme is refused before the request, so the key cannot leak through a router-supplied page URL.
- `MODEL` is written to mte's config with `0o600`; the atomic rename never leaves a half file or a unique
  temp file. Saves to one config path run in call order (Ctrl+S then Enter cannot interleave), and a failed
  write removes its own temp file.
- A read-only config is a warning, not a crash: the session model still changes for this run.
- Models are arbitrary router data: every id printed in the picker or the line list goes through `clean()`
  (picker labels also through `flat()`), so an ANSI sequence cannot control the terminal.
- A router that repeats the same cursor cannot loop mte. A router that returns `has_more` without a cursor is
  reported. Duplicate ids across pages keep their first position.
- A page count is never capped. Huge lists are memory-bound only by the router's answer, and the picker only
  renders `room - 2` rows.
- The picker never changes the model on its own: only Enter or `/model <name>` does. Ctrl+S changes the
  default only.
- A new `MODEL=` line is written even when the old config had none; `--setup` does not add one.

## 5. Files and Slices

| File | Change |
|---|---|
| `src/provider.ts` | `modelsUrl`, `ModelInfo`, `listModels`, the empty-model guard in `createProvider`. |
| `src/index.ts` | Optional `MODEL`, 3-key wizard, `saveModelToEnv`, `chooseModel`, startup flow, prompt guard, new `/model` branches. |
| `src/term.ts` | `ctrlS` key, `PickRequest.searchable/onSave/filter/saved/status`, filter rendering and window, `savePicked`, `(no model)` status. |
| `test/model-flex.test.ts` | NEW coordinator-style tests, L1–L4. |
| `test/repl.test.ts`, `test/pr10-e2e.test.ts` | Updated for the 3-question wizard, optional `MODEL`, and the saving `/model`. |
| `docs/plan-flex-model.md` | This plan. |
| `docs/architecture.md`, `CLAUDE.md` | Owner-approved feature contract. |
| `.env.example`, `README.md` | Wizard key count and model-optional wording. |

Slices, in order:

1. **Provider list**: `modelsUrl`, `listModels`, the empty-model guard, and their L1–L3 tests. Hand test:
   `OPENAI_BASE_URL` pointed at a local server that prints `/models` requests.
2. **Config**: optional `MODEL`, 3-key wizard, `saveModelToEnv`, direct tests. Hand test: `--setup` on a file
   with an old `MODEL` line, then `/model <name>`.
3. **Picker**: `Ctrl+S`, searchable filter, `(no model)` status, pure tests. Hand test: `/thinking` and
   `/resume` still behave exactly as before.
4. **Wiring**: startup flow, prompt guard, `/model` and Ctrl+S save. Hand test: run with no `MODEL` in a real
   terminal, choose a model, send a prompt.
5. **Docs and full verification**: tests updated, `bun run typecheck`, `bun test` three times.

## 6. Test Plan (`test/model-flex.test.ts`)

All network tests use a local `Bun.serve` fake; no real router is called.

- **L1 contract basics**
  - `modelsUrl` and `listModels`: GET, `Accept`, Bearer, OpenAI shape, plain array, skipped invalid ids.
  - `loadConfig` accepts a missing/blank `MODEL`.
  - `--setup` asks URL, key, Tavily only; no `MODEL` question and no `MODEL` line on a fresh file.
  - `saveModelToEnv` updates or appends, keeps other lines, writes `0600`, leaves no `.tmp`.
  - `/model <name>` changes the session model and writes the config.
- **L2 format and framing**
  - Every `modelsUrl` row above.
  - 500-model scale test: every model returned; a 500-item picker fits `rows - 2` and filters the last one.
  - Three-page pagination, 350+ models, deduplicated, ordered, query string kept.
  - Case-insensitive multi-word filter; `(k/N)` title and window.
  - `(no model)` in the status row from 20 columns.
  - `\x13` parses as `ctrlS`.
- **L3 errors and recovery**
  - HTTP 401/404/500, invalid JSON, missing `data`, timeout, abort.
  - Endless pagination and `has_more` without a cursor.
  - A URL-like cursor to another origin (absolute and scheme-relative) is refused before a second request;
    a local second origin receives no `Authorization`; a same-origin URL cursor still follows its page.
  - Read-only `.env`: warning, file unchanged, session still works.
  - A prompt without a model sends no chat request.
  - `createProvider` refuses an empty model before any fetch.
- **L4 real-world edges**
  - Three concurrent `saveModelToEnv` calls: no error, the last call wins, every other line is intact and no
    temp file is left.
  - TUI startup without `MODEL`: picker opens, filters, Enter selects and saves, the chat uses the model.
  - TUI startup: Esc keeps the CLI alive; `/model <name>` is the manual path.
  - TUI searchable picker: Enter with no matches keeps it open, Backspace restores the list; Backspace
    removes a whole emoji, flag or combining-mark cluster.
  - Ctrl+S saves `(default)` without changing the session model.
  - ANSI in a model id is escaped in both the picker and the line-mode list.
  - A failing `/models`: one line naming the current model, the manual hint, and the current model kept.
  - Line mode lists every model with `use /model <name> to select`.
- **Existing suites**: all current tests stay green; `repl.test.ts` and `pr10-e2e.test.ts` are updated only
  where the 3-question wizard and the saving `/model` changed their contract.

## 7. Verification Before Merge

- `bun run typecheck`.
- `bun test` three consecutive runs, all green, logs inspected (no skips beyond the platform ones, no noise).
- The new suite and the updated suites pass on the exact head commit.
- Hand check in a real terminal: no `MODEL`, choose one, Ctrl+S, `/model <name>`, `/thinking`, `/resume`.
- Pass evidence per `CLAUDE.md`.

## 8. Doc Changes (owner-approved for this feature)

- `CLAUDE.md`: the provider speaks `/chat/completions` for chat and `GET /models` for the list; `MODEL` is
  optional and `/model` is the selection surface.
- `docs/architecture.md` §1: `modelsUrl`, `listModels`, pagination, empty-model guard.
- `docs/architecture.md` §7b/§7c: Ctrl+S, searchable picker, `(no model)` status.
- `docs/architecture.md` §8: `MODEL` optional, 3-key wizard, `saveModelToEnv`, `/model` behavior, startup.
- `.env.example`, `README.md`: three wizard questions and an optional `MODEL`.

## 9. Open Decisions

| ID | Question | Decision |
|---|---|---|
| D1 | Ask for a model in the wizard when the list is unavailable? | No. The wizard asks three questions; a missing model has `/model <name>` and the startup picker. |
| D2 | Restrict `/model`'s picker to a page size? | No. Every model is loaded; only the rendered window is bounded. |
| D3 | What does Ctrl+S do to the current session? | Nothing. It saves the `.env` default only. Enter selects. |
| D4 | Which cursor parameter names? | Own name plus the common aliases of each family; one family per page. |
| D5 | Should a read-only config stop the session? | No. One warning; the in-memory model still changes. |
| D6 | Should an old `MODEL=` line survive `--setup`? | Yes, byte for byte, like every non-wizard line. |
| D7 | Should the startup flow run in line mode? | No. Line mode prints the no-model line; `/model` prints the full list on demand. |
