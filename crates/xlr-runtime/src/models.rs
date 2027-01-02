//! Offline model metadata: deterministic context-window catalog and override precedence.
//!
//! No network calls are ever made here. Metadata is resolved from explicit CLI flags, the active
//! profile's per-model or profile-wide overrides, an environment config `CONTEXT_WINDOW`, a small
//! built-in offline catalog, and finally [`DEFAULT_CONTEXT_WINDOW`].

/// Fallback context window used when nothing else declares one.
pub const DEFAULT_CONTEXT_WINDOW: u64 = 128_000;

/// Where the resolved context window came from (highest precedence first).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MetadataSource {
    CliFlag,
    ProfileModel,
    Profile,
    EnvOverride,
    BuiltinCatalog,
    Default,
}

impl MetadataSource {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::CliFlag => "cli-flag",
            Self::ProfileModel => "profile-model",
            Self::Profile => "profile",
            Self::EnvOverride => "env",
            Self::BuiltinCatalog => "builtin-catalog",
            Self::Default => "default",
        }
    }
}

impl std::fmt::Display for MetadataSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Optional per-model overrides declared in a profile's `models` field.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ModelOverride {
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u64>,
}

/// Resolved model metadata for the active model.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedModelMetadata {
    pub context_window: u64,
    pub max_output_tokens: Option<u64>,
    pub source: MetadataSource,
}

impl Default for ResolvedModelMetadata {
    fn default() -> Self {
        Self {
            context_window: DEFAULT_CONTEXT_WINDOW,
            max_output_tokens: None,
            source: MetadataSource::Default,
        }
    }
}

/// Inputs to [`resolve_model_metadata`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ModelMetadataInputs<'a> {
    pub model: &'a str,
    pub cli_context_window: Option<u64>,
    pub profile_context_window: Option<u64>,
    pub profile_max_output_tokens: Option<u64>,
    pub model_override: Option<&'a ModelOverride>,
    pub env_context_window: Option<u64>,
}

/// Normalize a model ID for offline catalog matching: trim, lowercase, and strip one known vendor
/// prefix (`anthropic/`, `openai/`, `google/`, `deepseek/`, or `models/`).
fn normalize_model_id(model: &str) -> String {
    let mut normalized = model.trim().to_ascii_lowercase();
    loop {
        let mut stripped = false;
        for prefix in ["anthropic/", "openai/", "google/", "deepseek/", "models/"] {
            if let Some(rest) = normalized.strip_prefix(prefix) {
                normalized = rest.to_string();
                stripped = true;
                break;
            }
        }
        if !stripped {
            break;
        }
    }
    normalized
}

fn starts_with_family(model: &str, family: &str) -> bool {
    model == family
        || model
            .strip_prefix(family)
            .is_some_and(|rest| rest.starts_with(['-', '.', ':', '_']))
}

/// Deterministic offline catalog lookup. Returns `(context_window, max_output_tokens)` for known
/// model families, or `None` when the model is unknown.
pub fn lookup_builtin_model_metadata(model: &str) -> Option<(u64, Option<u64>)> {
    let normalized = normalize_model_id(model);
    if normalized.is_empty() {
        return None;
    }
    let context = if normalized.contains("claude") {
        Some(200_000)
    } else if starts_with_family(&normalized, "gpt-5") || starts_with_family(&normalized, "gpt-4.1")
    {
        Some(1_000_000)
    } else if starts_with_family(&normalized, "gpt-4o") {
        Some(128_000)
    } else if starts_with_family(&normalized, "o1")
        || starts_with_family(&normalized, "o3")
        || starts_with_family(&normalized, "o4")
    {
        Some(200_000)
    } else if normalized.contains("gemini") {
        Some(1_000_000)
    } else if normalized.contains("deepseek")
        && ["chat", "reasoner", "v3", "v4", "r1"]
            .iter()
            .any(|token| normalized.contains(token))
    {
        Some(128_000)
    } else {
        None
    };
    context.map(|context_window| (context_window, None))
}

/// Resolve model metadata with exact precedence (highest to lowest):
/// 1. CLI `--context-window` -> [`MetadataSource::CliFlag`]
/// 2. Active profile per-model `contextWindow` -> [`MetadataSource::ProfileModel`]
/// 3. Active profile `contextWindow` -> [`MetadataSource::Profile`]
/// 4. Env config `CONTEXT_WINDOW` -> [`MetadataSource::EnvOverride`]
/// 5. Offline builtin catalog -> [`MetadataSource::BuiltinCatalog`]
/// 6. [`DEFAULT_CONTEXT_WINDOW`] -> [`MetadataSource::Default`]
///
/// `max_output_tokens` resolves from profile per-model override, then profile-wide override, then
/// the offline catalog, then `None`.
pub fn resolve_model_metadata(inputs: &ModelMetadataInputs<'_>) -> ResolvedModelMetadata {
    let catalog = lookup_builtin_model_metadata(inputs.model);
    let model_override = inputs.model_override;

    let (context_window, source) = if let Some(cli) = inputs.cli_context_window {
        (cli, MetadataSource::CliFlag)
    } else if let Some(context) = model_override.and_then(|entry| entry.context_window) {
        (context, MetadataSource::ProfileModel)
    } else if let Some(context) = inputs.profile_context_window {
        (context, MetadataSource::Profile)
    } else if let Some(env) = inputs.env_context_window {
        (env, MetadataSource::EnvOverride)
    } else if let Some((context, _)) = catalog {
        (context, MetadataSource::BuiltinCatalog)
    } else {
        (DEFAULT_CONTEXT_WINDOW, MetadataSource::Default)
    };

    let max_output_tokens = model_override
        .and_then(|entry| entry.max_output_tokens)
        .or(inputs.profile_max_output_tokens)
        .or_else(|| catalog.and_then(|(_, max)| max));

    ResolvedModelMetadata {
        context_window,
        max_output_tokens,
        source,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_catalog_matches_known_families_and_normalizes_prefixes() {
        let cases = [
            ("claude-3-5-sonnet-20241022", 200_000),
            ("claude-3.7-sonnet", 200_000),
            ("claude-opus-4", 200_000),
            ("anthropic/claude-sonnet-4", 200_000),
            ("Claude-Haiku-3.5", 200_000),
            ("gpt-4o", 128_000),
            ("openai/gpt-4o-mini", 128_000),
            ("gpt-4.1", 1_000_000),
            ("gpt-4.1-mini", 1_000_000),
            ("gpt-5", 1_000_000),
            ("gpt-5-mini", 1_000_000),
            ("o1", 200_000),
            ("o1-preview", 200_000),
            ("o3-mini", 200_000),
            ("o4-mini", 200_000),
            ("gemini-1.5-pro", 1_000_000),
            ("google/gemini-2.0-flash", 1_000_000),
            ("gemini-2.5-pro", 1_000_000),
            ("models/gemini-2.5-flash", 1_000_000),
            ("deepseek-chat", 128_000),
            ("deepseek-reasoner", 128_000),
            ("deepseek-v3", 128_000),
            ("deepseek/deepseek-v4", 128_000),
            ("deepseek-r1", 128_000),
        ];
        for (model, expected) in cases {
            let (context, max_output) =
                lookup_builtin_model_metadata(model).unwrap_or_else(|| panic!("{model}"));
            assert_eq!(context, expected, "{model}");
            assert_eq!(max_output, None, "{model}");
        }
        assert_eq!(lookup_builtin_model_metadata("unknown-local-model"), None);
        assert_eq!(lookup_builtin_model_metadata("  "), None);
        assert_eq!(lookup_builtin_model_metadata("deepseek-unknown"), None);
    }

    #[test]
    fn precedence_cli_over_profile_model_over_profile_over_env_over_catalog_over_default() {
        let model_override = ModelOverride {
            context_window: Some(300_000),
            max_output_tokens: Some(16_384),
        };
        let base = ModelMetadataInputs {
            model: "claude-sonnet-4",
            cli_context_window: Some(64_000),
            profile_context_window: Some(500_000),
            profile_max_output_tokens: Some(8_192),
            model_override: Some(&model_override),
            env_context_window: Some(32_000),
        };
        let resolved = resolve_model_metadata(&base);
        assert_eq!(resolved.context_window, 64_000);
        assert_eq!(resolved.source, MetadataSource::CliFlag);
        assert_eq!(resolved.max_output_tokens, Some(16_384));

        let mut inputs = base.clone();
        inputs.cli_context_window = None;
        let resolved = resolve_model_metadata(&inputs);
        assert_eq!(resolved.context_window, 300_000);
        assert_eq!(resolved.source, MetadataSource::ProfileModel);

        inputs.model_override = None;
        let resolved = resolve_model_metadata(&inputs);
        assert_eq!(resolved.context_window, 500_000);
        assert_eq!(resolved.source, MetadataSource::Profile);
        assert_eq!(resolved.max_output_tokens, Some(8_192));

        inputs.profile_context_window = None;
        inputs.profile_max_output_tokens = None;
        let resolved = resolve_model_metadata(&inputs);
        assert_eq!(resolved.context_window, 32_000);
        assert_eq!(resolved.source, MetadataSource::EnvOverride);
        assert_eq!(resolved.max_output_tokens, None);

        inputs.env_context_window = None;
        let resolved = resolve_model_metadata(&inputs);
        assert_eq!(resolved.context_window, 200_000);
        assert_eq!(resolved.source, MetadataSource::BuiltinCatalog);

        inputs.model = "unknown-local-model";
        let resolved = resolve_model_metadata(&inputs);
        assert_eq!(resolved.context_window, DEFAULT_CONTEXT_WINDOW);
        assert_eq!(resolved.source, MetadataSource::Default);
    }
}
