# Model/Profile Navigation & Model Metadata

Coordinator sign-off: approved

## Goal

Add explicit provider/profile and model navigation (`--profile`, `--context-window`, `/provider`,
`/model`) and deterministic offline model metadata (`context_window`, `max_output_tokens`,
`MetadataSource`) with explicit override precedence, enforcing
`PrivacySessionState::check_destination_switch` on tainted sessions and keeping `providers.json`
strictly read-only.

## Model Metadata & Exact Override Precedence

`crates/xlr-runtime/src/models.rs` (re-exported from `xlr-runtime`) exports:

- `DEFAULT_CONTEXT_WINDOW: u64 = 128_000`
- `MetadataSource` (`CliFlag`, `ProfileModel`, `Profile`, `EnvOverride`, `BuiltinCatalog`,
  `Default`)
- `ResolvedModelMetadata { context_window: u64, max_output_tokens: Option<u64>, source: MetadataSource }`
- `ModelOverride { context_window: Option<u64>, max_output_tokens: Option<u64> }`
- `ModelMetadataInputs`
- `lookup_builtin_model_metadata(model: &str) -> Option<(u64, Option<u64>)>`
- `resolve_model_metadata(&ModelMetadataInputs) -> ResolvedModelMetadata`

`Profile` in `crates/xlr-runtime/src/config.rs` keeps every existing v1 `providers.json` file
100% backward-compatible and strictly read-only, adding optional validated fields:

- `contextWindow`: optional positive integer (`>= 1`)
- `maxOutputTokens`: optional positive integer (`>= 1`)
- `models`: optional array of non-empty single-line model ID strings OR object mapping model ID to
  `{ contextWindow?: positive int, maxOutputTokens?: positive int }`; invalid types, zero/negative
  numbers, or multi-line names fail closed with clean schema errors.

`lookup_builtin_model_metadata` is a deterministic offline static table matching normalized model
IDs (case-insensitive, stripping optional vendor prefixes `anthropic/`, `openai/`, `google/`,
`deepseek/`, and `models/`):

- Claude 3.5/3.7/4/Sonnet/Opus/Haiku: `200_000`
- GPT-4o: `128_000`
- GPT-4.1 / GPT-5: `1_000_000`
- o1/o3/o4-mini: `200_000`
- Gemini 1.5/2.0/2.5: `1_000_000`
- DeepSeek chat/reasoner/v3/v4/r1: `128_000`

It never makes network calls.

Context-window override precedence (highest to lowest):

1. CLI flag `--context-window <n>` (`MetadataSource::CliFlag`)
2. Active profile per-model override `profile.models.<model>.contextWindow`
   (`MetadataSource::ProfileModel`)
3. Active profile-level `profile.contextWindow` (`MetadataSource::Profile`)
4. Env config `CONTEXT_WINDOW` from explicit `--config <file>` or installation `.env`
   (`MetadataSource::EnvOverride`)
5. Offline builtin model catalog (`MetadataSource::BuiltinCatalog`)
6. Fallback default `DEFAULT_CONTEXT_WINDOW = 128_000` (`MetadataSource::Default`)

In explicit `--config` env mode, profile steps are absent, so precedence is `--context-window` >
`CONTEXT_WINDOW` from `--config` > catalog > default. `max_output_tokens` resolves from profile
per-model override > profile-wide override > catalog > `None`.

`ResolveConfigOptions` gains `.with_profile(Option<String>)` and
`.with_context_window(Option<u64>)` while keeping existing constructors/methods backward-compatible.

Provider selection precedence:

1. `--config <file>` (reject combining `--config` and `--profile` with exit code `2`)
2. `--profile <name>` (fails closed with a clear error if `providers.json` is missing or the
   profile is unknown, listing available profile names if any)
3. `providers.json` `active` profile
4. installation `.env` fallback (never `<cwd>/.env`)

`LoadedConfig` exposes `profiles: Vec<Profile>` (empty when in `--config` env mode or when no
`providers.json` exists), `env_context_window`, `model_metadata`, and helpers to recompute metadata
when `--model`, `/model`, or `/provider` changes.

## CLI Flags

- `--profile <name>` / `--profile=<name>`: select a named profile from
  `<xlr_dir>/providers.json` for this invocation (read-only; valid in `-p` and interactive mode).
  Reject an empty value or combining with `--config` with exit code `2`. Unknown profile or missing
  `providers.json` exits `1` with zero HTTP requests (and emits `error` + `result.exitCode = 1` in
  `-p --json`).
- `--context-window <n>` / `--context-window=<n>`: positive integer (`>= 1`) in both `-p` and
  interactive mode; reject `0`, negative, or non-digits with exit code `2`.
- `--help` documents both flags.

## Interactive REPL Navigation

- `/provider` or `/provider list` (alias `/providers`): lists configured profiles from
  `providers.json`, marks the active profile with `*`, shows protocol, sanitized endpoint from
  `normalize_endpoint` (never API keys, credentials, or query strings), and default model. In
  `--config`/env mode or when no profiles exist, prints a clear status.
- `/provider <name>` / `/provider use <name>`: switches the active in-session profile (read-only;
  never writes `providers.json`). Fails cleanly for unknown profiles or explicit `--config` (which
  bypasses profiles). Rebuilds `UnifiedProvider`, updates `DestinationFingerprint`, updates the
  active model to the target profile's default model (warning when empty), recalculates
  `ResolvedModelMetadata` preserving any CLI `--context-window` override, and updates
  `ToolRuntime`'s `api_key`.
- `/model` or `/model list`: shows active model, resolved `context_window` (+ `max_output_tokens`
  when known) and `MetadataSource`, plus models declared on the active profile.
- `/model <name>` / `/model use <name>`: switches the active in-session model (rejects empty or
  multi-line names), rebuilds `UnifiedProvider`, updates `DestinationFingerprint`, and recalculates
  `ResolvedModelMetadata`.
- Privacy destination-switch gate: before mutating provider/model on `/provider <name>` or
  `/model <name>`, compute the next destination fingerprint and call
  `privacy.check_destination_switch(next_dest.as_ref())`. A tainted session attempting to switch is
  refused with the `PRIVACY_REPLAY_BLOCKED` denial message and leaves provider, model, destination,
  and `ToolRuntime` unchanged.
- `/status` displays the real provider source (`profile "<name>" (<protocol>)` vs
  `env (<protocol>)`) and `context:  <window> tokens (<source>)` (+ `max output <n>` if present).
- `/help` documents `/provider [list|<name>]` and `/model [list|<name>]`.

## Docs & Tests

- `docs/architecture.md` documents `--profile`, `--context-window`, `/provider`, `/model`,
  metadata sources, default budget `128_000`, and exact override precedence.
- `docs/roadmap.md` ticks the model/profile navigation item; long-conversation compaction stays
  unchecked.
- L1–L4 tests cover override precedence, profile routing without modifying `providers.json`,
  interactive navigation, CLI validation exits, invalid schema fail-closed behavior, secret
  redaction, and the tainted-session destination-switch gate.
