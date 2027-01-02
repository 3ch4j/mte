# Session CLI integration plan

Coordinator sign-off: approved

## 1. Goal

Wire `xlr-runtime::session` into the `xlr` CLI (`-p`/`--json` and the interactive REPL) so that:

- Sessions persist as v2 JSONL files under `<xlr_dir>/sessions-v2/<encoded-cwd>/`.
- Resuming works for both v2 sessions and legacy v1 sessions (v1 files stay read-only).
- Privacy persistence grants, persistence freezing, safe metadata persistence, and resume-time
  taint/destination binding are enforced end to end.
- `--no-session` disables creating or writing any session file in both modes.

## 2. CLI flags (`crates/xlr-cli/src/main.rs`)

- `--no-session`: valid in BOTH `-p` print mode and interactive REPL (remove the old
  "`--no-session` requires `--print`" restriction). Disables creating or writing any session file
  for the invocation.
- `--resume <id>` (also `--resume=<id>`): resume a project session matching an exact id or
  unique prefix via `list_sessions(&cwd, &xlr_dir)` + `resolve_session_summary`. Missing or
  ambiguous ids exit with code `1` and a clear error; in `-p --json` this emits an `error` event
  and a `result` event with `exitCode: 1`, with zero HTTP requests.
- `--continue` / `-c`: resume the newest session for `cwd` from
  `list_sessions(&cwd, &xlr_dir)`. Exits `1` if no session exists for `cwd`.
- Combining `--continue` and `--resume` is rejected at flag parsing with exit code `2`.
- Combining `--resume`/`--continue` with `--no-session` is allowed: prior messages load into
  memory, but no new session bytes are written to disk.
- `--help` documents `--resume`, `--continue`, and the updated `--no-session` behavior.

## 3. Persistence rules (lazy, privacy-enforced, v1 read-only)

- **Never mutate legacy v1 files** (`<xlr_dir>/sessions/<encoded-cwd>/*.jsonl`).
- **Lazy creation**: no v2 session file is created until a turn completes with at least one
  answered message (checked after `drop_unanswered_user_turn`). Startup failures, `/exit` with no
  turns, and aborted/errored first turns with no answered messages create zero files.
- **V1 resume**: read the v1 session with `load_session` without touching it and keep the v1 path
  as a pending legacy import. When the first new turn commits and persistence is allowed
  (`!no_session && privacy.can_persist(PersistKind::Session)`), call
  `import_legacy_session(&v1_path, &session_v2_dir(&cwd, &xlr_dir))` to create a fresh v2 store
  and append the new turn there; the v1 file stays byte-for-byte unmodified. With `--no-session`
  or frozen persistence, never create or write any file.
- **Privacy enforcement on persistence**:
  - Before creating, importing, or appending to any session file, check
    `privacy.can_persist(PersistKind::Session)`.
  - If it is false, freeze the active store (`store.freeze_persistence()`) if one exists and write
    **0 bytes** to disk. Do not fail the user's turn solely because persistence is frozen.
  - If `privacy.is_tainted()` and `can_persist(PersistKind::Session)` is true (persistence was
    granted before taint), record `privacy.safe_persistence_metadata()` via
    `SessionCreateOptions.privacy` on creation and `store.append_privacy(meta)` on later commits.
- **Privacy enforcement on resume**:
  - Whenever a session (v1 or v2) is resumed via `--resume`, `--continue`, or `/resume`, and its
    `SessionContext.privacy` has `restricted == true`, call
    `privacy.mark_resumed_restricted(&meta)` immediately: taints the session, freezes
    persistence, binds `destination_id`/`destination_hash` when present, and never restores
    grants.
  - Subsequent sends without an explicit `/privacy grant disclosure` for the matching destination
    fail before HTTP with `PRIVACY_DISCLOSURE_DENIED` (or `PRIVACY_DESTINATION_MISMATCH` when the
    provider/model destination changed).

## 4. Interactive REPL slash commands (`commands.rs` and `tui.rs`)

- `/sessions`: list sessions for `cwd` newest first with sanitized id, storage label `[v2]` or
  `[v1 read-only]`, message count, and preview; print `no saved sessions` when empty.
- `/resume <id>`: resolve via `resolve_session_summary`, load `SessionContext` into `Agent`,
  apply `mark_resumed_restricted` for restricted sessions or `reset_for_clean_session()` for clean
  sessions, and update the active store handle (v2 store or pending v1 read-only handle).
- `/clear`: clear `Agent` messages, reset privacy with `reset_for_clean_session()`, and detach the
  current session store so the next completed turn starts a fresh v2 session file.
- `/status`: show session id and persistence state (`session:  <id> (v2)`, `(frozen)`,
  `(no-session)`, `(none)`, or `<id> (v1 read-only)`).
- `/help`: document `/sessions` and `/resume <id>`.

## 5. `xlr-core::Agent` helper

Add minimal hydration support to `Agent` (`set_messages(Vec<Message>)` / `with_messages`) so the
CLI can hydrate resumed history and commit only newly completed messages from each turn without
duplicating prior history.

## 6. Docs and tests

- Update `docs/architecture.md` and tick the Session CLI roadmap item in `docs/roadmap.md`
  (leave MCP CLI unchecked).
- Add L1-L4 coverage in `xlr-cli` (`tests/e2e.rs`, `tests/tui.rs`, `commands.rs` unit tests):
  - L1: `-p` creates a v2 session under `sessions-v2/<encoded-cwd>/`; `--resume <id>` and
    `--continue` send prior history on the next turn; `--no-session` creates zero files in both
    `-p` and interactive mode.
  - L2: Interactive `/sessions`, `/resume <id>`, `/clear` starts a new v2 file without mutating
    the old one; `/status` shows session state.
  - L3: Invalid/missing/ambiguous `--resume` fails with exit 1 (`-p --json` emits `error` +
    `result.exitCode = 1`) and 0 HTTP requests; `--continue --resume x` exits 2; aborted/errored
    turns do not persist unanswered user prompts.
  - L4 (privacy + legacy v1):
    - Resuming a legacy v1 file reads history, leaves the v1 file byte-for-byte untouched
      (bytes + len + mtime) and writes new turns only to a fresh v2 file without copying
      inherited destination/disclosure metadata.
    - Reading a restricted file without a persistence grant freezes persistence and writes zero
      new session bytes.
    - Resuming a restricted/tainted v2 session calls `mark_resumed_restricted`, blocking outbound
      HTTP with `PRIVACY_DISCLOSURE_DENIED` (0 requests) until `/privacy grant disclosure` for the
      bound destination, and blocking with `PRIVACY_DESTINATION_MISMATCH` if provider/model
      changed.
- Never hardcode `sk-...` literals in tests; keep `#[cfg(unix)]`/`#[cfg(windows)]` boundaries
  clean for 3-OS CI.

## Verification before PR

```sh
cargo metadata --locked --format-version 1 > /dev/null
cargo fmt --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo build --locked --release
```
