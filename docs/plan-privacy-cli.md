# Privacy CLI integration plan

Coordinator sign-off: approved

## 1. Goal

Wire `xlr-runtime::privacy` into the `xlr` CLI (`-p`/`--json` and the interactive REPL) so the
fail-closed local privacy policy engine is enforced end to end:

- Policy loading fails closed before any turn, REPL prompt, or HTTP request.
- Tool guards cover `read`, `search`, `glob`, `edit`, `write`, `shell`, and `web`.
- Restricted reads/mutations taint the session and freeze persistence; workspace writes check
  persistence before writing any bytes.
- Provider disclosure checks are destination-bound and run before the wrapped provider can issue
  any HTTP request.

## 2. CLI flag and startup fail-closed contract

- Add `--privacy` to the CLI flags; it works in both `-p` print mode and the interactive REPL and
  is documented in `--help`.
- Load `<xlr_dir>/privacy.json` and `<cwd>/.xlr/privacy.json` via:
  `load_privacy_policy_with_options(&cwd, &loaded.xlr_dir, PrivacyLoadOptions { force_privacy_mode: flags.privacy })`
  before starting any turn or REPL input loop.
- Any invalid policy (corrupt JSON, unsupported version, symlinked policy file or directory,
  unreadable file, unknown/invalid field, malformed restricted glob) fails closed with exit code
  `1` before any HTTP request. In `-p --json`, emit an `error` event and a `result` event with
  `exitCode: 1`.
- Missing policy files yield the default permissive `PrivacyPolicy`, preserving existing
  non-privacy behavior.
- Compute the session destination:
  `compute_destination_fingerprint(&base_url, protocol.as_str(), &model, loaded.active_profile.as_deref())`.

## 3. Tool enforcement (`ToolRuntime::with_privacy(Arc<Mutex<PrivacySessionState>>)`)

- Keep `ToolRuntime::new(...)` backward-compatible and add
  `.with_privacy(Arc<Mutex<PrivacySessionState>>)`.
- `read`: before reading bytes, if the canonicalized target path is
  `DataClassification::Restricted`, require a `processing` grant; otherwise deny with
  `Error: PRIVACY_PROCESSING_DENIED: ...` and read zero bytes. With a grant, call
  `freeze_persistence_before_restricted()` before returning content.
- `search` and `glob`: if an explicit `path` argument is `Restricted` without a `processing`
  grant, deny with `PRIVACY_PROCESSING_DENIED`. During traversal, skip/exclude `Restricted` paths
  without a `processing` grant so filenames and contents never leak. If a `processing` grant is
  active and a restricted file is accessed/matched, call
  `freeze_persistence_before_restricted()` before returning results.
- `edit` and `write`: if the target path is `Restricted`, require a `processing` grant
  (`PRIVACY_PROCESSING_DENIED`), then call `freeze_persistence_before_restricted()`. Before
  writing any file when tainted/frozen, check `can_persist(PersistKind::WorkspaceWrite)`; if false,
  deny with `Error: PRIVACY_PERSISTENCE_DENIED: ...` and write zero bytes.
- `shell`: check `can_use_shell()` before approval and before execution; deny with
  `Error: PRIVACY_BASH_BLOCKED: ...`. `--yes` never bypasses privacy.
- `web`: check `can_use_web()` before DNS or HTTP; deny with
  `Error: PRIVACY_WEB_BLOCKED: ...`.
- System prompt context filters restricted `AGENTS.md`, memory index files, and skill files
  matched by `restricted_paths` so restricted content never enters the prompt.

## 4. Provider disclosure gate (`PrivacyProvider<P: ChatProvider>`)

- Wrap `UnifiedProvider` in a small `ChatProvider` adapter (`crates/xlr-cli/src/privacy.rs`) that
  calls `privacy.lock().check_before_send(destination.as_ref(), SendPurpose::Turn)` before
  delegating to `inner.complete_turn(...)`.
- If denied (`PRIVACY_DISCLOSURE_DENIED`, `PRIVACY_DESTINATION_UNKNOWN`,
  `PRIVACY_DESTINATION_MISMATCH`, ...), return a non-retryable `ProviderError` before any HTTP
  request is sent (zero HTTP requests for that turn).
- `Agent` stops cleanly and surfaces the `PRIVACY_*` error without retrying.

## 5. Interactive REPL slash commands (`commands.rs` and `tui.rs`)

- `/privacy` or `/privacy status`: print privacy mode, tainted state, persistence-frozen state,
  grants (processing, persistence, disclosure destination), and restricted path rule count.
- `/privacy on` / `/privacy off`: call `set_privacy_mode`; refuse `off` when policy-forced or
  tainted, printing the denial message.
- `/privacy grant processing` | `/privacy grant persistence` | `/privacy grant disclosure`:
  grant the corresponding ephemeral grant. Disclosure binds to the current destination
  fingerprint; unknown destination produces a clean error.
- `/privacy revoke [processing|persistence|disclosure|all]` (default `all`).
- `/clear` calls `privacy.reset_for_clean_session()` (clears taint, grants, aliases, and
  persistence freeze while preserving the policy's `privacyMode`).
- `/status` displays privacy state; `/help` documents `/privacy`.
- Grants are ephemeral (in-memory only, never persisted, never auto-granted by `--yes`).

## 6. Docs and tests

- Update `docs/architecture.md`, tick only the Privacy CLI roadmap item in `docs/roadmap.md`,
  and keep Session CLI and MCP CLI unchecked.
- Add L1-L4 coverage across `xlr-runtime` and `xlr-cli`:
  - Invalid global/project `privacy.json` cases (corrupt JSON, wrong version, symlink, unknown
    field, malformed glob) fail closed with exit code 1 and 0 HTTP requests in plain, `--json`,
    and interactive modes.
  - `--privacy` blocks `shell` (`PRIVACY_BASH_BLOCKED`) and `web` (`PRIVACY_WEB_BLOCKED`) even
    with `--yes`.
  - Restricted paths via `read`, `search`, `glob`, `edit`, and `write` are denied without a
    `processing` grant (`PRIVACY_PROCESSING_DENIED`) and never leak content or filenames.
  - A symlink inside the workspace pointing to a restricted file is classified `Restricted` and
    denied.
  - Interactive flow: `/privacy grant processing` allows reading a restricted file and taints
    the session; write fails with `PRIVACY_PERSISTENCE_DENIED`; the next provider turn fails
    before HTTP with `PRIVACY_DISCLOSURE_DENIED` (0 requests); `/privacy grant disclosure`
    allows sending to the exact bound destination; `/privacy off` is refused while tainted;
    `/clear` resets taint and grants.
- No hardcoded `sk-...` literals in new tests; keep Unix/Windows cfg boundaries clean.

## Verification before PR

```sh
cargo metadata --locked --format-version 1 > /dev/null
cargo fmt --check
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo test --locked --workspace
cargo build --locked --release
```
