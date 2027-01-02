//! Configuration and provider-profile loading.
//!
//! Resolution order:
//! 1. `--config <env-file>`: explicit env file (bypasses `~/.xlr/providers.json`)
//! 2. `~/.xlr/providers.json` v1 read-only, active profile
//! 3. installation `.env` fallback (next to the executable / install root), never the target `cwd/.env`
//!
//! `XLR_HOME`, `HOME` and `USERPROFILE` are supported for isolated temp-home tests.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Map, Value};
use xlr_core::Protocol;

use crate::models::{
    ModelMetadataInputs, ModelOverride, ResolvedModelMetadata, resolve_model_metadata,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigError(pub String);

impl fmt::Display for ConfigError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ConfigError {}

impl From<String> for ConfigError {
    fn from(value: String) -> Self {
        Self(value)
    }
}

impl From<&str> for ConfigError {
    fn from(value: &str) -> Self {
        Self(value.to_string())
    }
}

pub type ConfigResult<T> = Result<T, ConfigError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConfigMode {
    EnvFile,
    Profile,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NetworkSettings {
    pub idle_timeout_ms: Option<u64>,
    pub connect_timeout_ms: Option<u64>,
    pub max_retries: u32,
    pub retry_base_delay_ms: u64,
    pub retry_max_delay_ms: u64,
    pub post_finish_drain_ms: u64,
}

impl Default for NetworkSettings {
    fn default() -> Self {
        Self {
            idle_timeout_ms: Some(120_000),
            connect_timeout_ms: Some(120_000),
            max_retries: 3,
            retry_base_delay_ms: 500,
            retry_max_delay_ms: 30_000,
            post_finish_drain_ms: 2_000,
        }
    }
}

/// Live provider + runtime settings.
#[derive(Clone, Debug)]
pub struct Config {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    pub protocol: Protocol,
    pub auth_header: Option<String>,
    pub auth_scheme: Option<String>,
    pub headers: BTreeMap<String, String>,
    pub extra_body: Map<String, Value>,
    pub show_reasoning: bool,
    pub context_window: Option<u64>,
    pub network: NetworkSettings,
}

/// Resolved configuration plus the paths the guard protects.
#[derive(Clone, Debug)]
pub struct LoadedConfig {
    pub config: Config,
    pub mode: ConfigMode,
    pub env_file: Option<PathBuf>,
    pub providers_file: PathBuf,
    pub active_profile: Option<String>,
    pub xlr_dir: PathBuf,
    /// All profiles loaded from `providers.json` (empty in `--config` env mode or when the file is
    /// missing). Never mutated; `/provider` switching only affects the live session.
    pub profiles: Vec<Profile>,
    /// `CONTEXT_WINDOW` parsed from the env config file (or `--config` file), if any.
    pub env_context_window: Option<u64>,
    /// Resolved metadata for `config.model` (recompute with [`LoadedConfig::metadata_for`] when the
    /// model changes or when `--model` overrides it).
    pub model_metadata: ResolvedModelMetadata,
}

impl LoadedConfig {
    /// Look up the active profile in the loaded profile list, if any.
    pub fn profile_ref(&self) -> Option<&Profile> {
        let name = self.active_profile.as_deref()?;
        self.profiles.iter().find(|profile| profile.name == name)
    }

    /// Look up a profile by exact name.
    pub fn profile_by_name(&self, name: &str) -> Option<&Profile> {
        self.profiles.iter().find(|profile| profile.name == name)
    }

    /// Recompute model metadata for `model` preserving the configured overrides.
    pub fn metadata_for(
        &self,
        model: &str,
        cli_context_window: Option<u64>,
    ) -> ResolvedModelMetadata {
        resolve_model_metadata_for(
            model,
            cli_context_window,
            self.profile_ref(),
            self.env_context_window,
        )
    }

    /// Real paths of protected configuration files (the guard additionally rejects `.env*`,
    /// `providers.json` and `trusted.json` by basename anywhere in the workspace).
    pub fn protected_paths(&self, cwd: &Path) -> Vec<PathBuf> {
        let mut paths = Vec::new();
        if let Some(env_file) = &self.env_file {
            paths.push(crate::guard::canonical_path(env_file));
        }
        paths.push(crate::guard::canonical_path(&self.providers_file));
        paths.push(crate::guard::canonical_path(
            &self.xlr_dir.join("trusted.json"),
        ));
        paths.push(crate::guard::canonical_path(&self.xlr_dir.join("mcp.json")));
        // Keep the target cwd referenced for callers that want to extend the list.
        let _ = cwd;
        paths
    }
}

#[derive(Clone, Debug)]
pub struct ResolveConfigOptions {
    pub config_path: Option<PathBuf>,
    pub cwd: PathBuf,
    pub profile: Option<String>,
    pub context_window: Option<u64>,
}

impl ResolveConfigOptions {
    pub fn new(cwd: impl Into<PathBuf>) -> Self {
        Self {
            config_path: None,
            cwd: cwd.into(),
            profile: None,
            context_window: None,
        }
    }

    pub fn with_config(mut self, config_path: Option<PathBuf>) -> Self {
        self.config_path = config_path;
        self
    }

    pub fn with_profile(mut self, profile: Option<String>) -> Self {
        self.profile = profile;
        self
    }

    pub fn with_context_window(mut self, context_window: Option<u64>) -> Self {
        self.context_window = context_window;
        self
    }
}

/// Resolve the XLR config directory (`~/.xlr` by default).
/// `XLR_HOME` may point either to an `.xlr`-style directory (containing `providers.json`) or to a
/// temporary home directory containing `.xlr/`.
pub fn xlr_config_dir(env_vars: &BTreeMap<String, String>) -> PathBuf {
    if let Some(raw) = env_vars
        .get("XLR_HOME")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
    {
        let path = PathBuf::from(raw);
        if path.join("providers.json").exists() {
            return path;
        }
        let nested = path.join(".xlr");
        if nested.exists() {
            return nested;
        }
        if path.file_name().and_then(|name| name.to_str()) == Some(".xlr") {
            return path;
        }
        return path;
    }
    let home = env_vars
        .get("HOME")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            env_vars
                .get("USERPROFILE")
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
        })
        .map(PathBuf::from)
        .or_else(std::env::home_dir)
        .unwrap_or_else(|| PathBuf::from("."));
    home.join(".xlr")
}

pub fn providers_path(env_vars: &BTreeMap<String, String>) -> PathBuf {
    xlr_config_dir(env_vars).join("providers.json")
}

/// Locate the installation `.env` (next to the executable or the install root). Any candidate whose
/// lexical path OR canonical target lies inside the target working directory — including a
/// `<cwd>/.env` symlink pointing outside — is rejected: the target workspace's `.env` is never read.
pub fn installation_env_file(cwd: &Path, exe_dir: Option<&Path>) -> Option<PathBuf> {
    let absolute_lexical = |path: &Path| -> PathBuf {
        let joined = if path.is_absolute() {
            path.to_path_buf()
        } else {
            std::env::current_dir()
                .unwrap_or_else(|_| PathBuf::from("."))
                .join(path)
        };
        crate::guard::lexical_normalize(&joined)
    };
    let cwd_lexical = absolute_lexical(cwd);
    let cwd_real = crate::guard::canonical_path(cwd);
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(dir) = exe_dir {
        candidates.push(dir.join(".env"));
        if let Some(parent) = dir.parent() {
            candidates.push(parent.join(".env"));
        }
    }
    let mut seen = Vec::new();
    for candidate in candidates {
        if seen.contains(&candidate) {
            continue;
        }
        seen.push(candidate.clone());
        if !candidate.is_file() {
            continue;
        }
        let candidate_lexical = absolute_lexical(&candidate);
        let candidate_real = crate::guard::canonical_path(&candidate);
        let lexical_inside = crate::guard::is_inside(&cwd_lexical, &candidate_lexical)
            || crate::guard::is_inside(&cwd_real, &candidate_lexical);
        let target_inside = crate::guard::is_inside(&cwd_lexical, &candidate_real)
            || crate::guard::is_inside(&cwd_real, &candidate_real);
        if lexical_inside || target_inside {
            continue; // never read the target workspace's .env (including through a symlink)
        }
        return Some(candidate);
    }
    None
}

/// Parse a `.env` file into a map without touching process environment. Supports `export`, single,
/// double and backtick quotes, and unquoted `#` comments.
pub fn parse_env_file(text: &str) -> BTreeMap<String, String> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut out = BTreeMap::new();
    for raw_line in text.lines() {
        let line = raw_line.trim_start();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let line = if let Some(rest) = line.strip_prefix("export") {
            if rest.starts_with(char::is_whitespace) {
                rest.trim_start()
            } else {
                line
            }
        } else {
            line
        };
        let Some((key, raw_value)) = line.split_once('=') else {
            continue;
        };
        let key = key.trim();
        if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            continue;
        }
        out.insert(key.to_string(), parse_env_value(raw_value));
    }
    out
}

fn parse_env_value(raw: &str) -> String {
    let value = raw.trim_start();
    if let Some(rest) = value.strip_prefix('\'') {
        if let Some(end) = rest.find('\'') {
            return rest[..end].replace("\\u0027", "'").replace("\\'", "'");
        }
        return rest.to_string();
    }
    if let Some(rest) = value.strip_prefix('"') {
        let mut out = String::new();
        let mut chars = rest.chars();
        while let Some(c) = chars.next() {
            match c {
                '"' => break,
                '\\' => match chars.next() {
                    Some('n') => out.push('\n'),
                    Some('r') => out.push('\r'),
                    Some('t') => out.push('\t'),
                    Some('"') => out.push('"'),
                    Some('\\') => out.push('\\'),
                    Some('$') => out.push('$'),
                    Some(other) => {
                        out.push('\\');
                        out.push(other);
                    }
                    None => {}
                },
                other => out.push(other),
            }
        }
        return out;
    }
    if let Some(rest) = value.strip_prefix('`') {
        if let Some(end) = rest.find('`') {
            return rest[..end].to_string();
        }
        return rest.to_string();
    }
    let trimmed = value.trim_end();
    let cut = trimmed.find('#').unwrap_or(trimmed.len());
    trimmed[..cut].trim_end().to_string()
}

fn is_http_url(value: &str) -> bool {
    let value = value.trim();
    if value.is_empty() || value.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return false;
    }
    let Some((scheme, rest)) = value.split_once("://") else {
        return false;
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    !authority.is_empty()
}

pub fn is_transmittable(value: &str) -> bool {
    value
        .bytes()
        .all(|byte| byte == 0x09 || (0x20..=0x7e).contains(&byte))
}

fn is_header_name(name: &str) -> bool {
    if name.is_empty() || name == "__proto__" {
        return false;
    }
    name.bytes().all(|b| {
        matches!(
            b,
            b'!' | b'#'
                | b'$'
                | b'%'
                | b'&'
                | b'\''
                | b'*'
                | b'+'
                | b'-'
                | b'.'
                | b'^'
                | b'_'
                | b'`'
                | b'|'
                | b'~'
                | b'0'..=b'9'
                | b'A'..=b'Z'
                | b'a'..=b'z'
        )
    })
}

fn is_forbidden_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "content-length"
            | "transfer-encoding"
            | "host"
            | "connection"
            | "keep-alive"
            | "te"
            | "upgrade"
            | "proxy-authorization"
            | "cookie"
    )
}

fn owned_body_keys(protocol: Protocol) -> &'static [&'static str] {
    const BASE: &[&str] = &["model", "messages", "tools", "stream"];
    match protocol {
        Protocol::ChatCompletions => BASE,
        Protocol::Anthropic => &["model", "messages", "tools", "stream", "system"],
        Protocol::Responses => &[
            "model",
            "messages",
            "tools",
            "stream",
            "input",
            "store",
            "instructions",
        ],
        Protocol::Gemini => &[
            "model",
            "messages",
            "tools",
            "stream",
            "contents",
            "systemInstruction",
            "system_instruction",
        ],
    }
}

fn parse_uint(env: &BTreeMap<String, String>, name: &str, min: u64) -> ConfigResult<Option<u64>> {
    let raw = env.get(name).map(|value| value.trim()).unwrap_or("");
    if raw.is_empty() {
        return Ok(None);
    }
    if !raw.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ConfigError(format!("{name} must be an integer >= {min}")));
    }
    let value: u64 = raw
        .parse()
        .map_err(|_| ConfigError(format!("{name} must be an integer >= {min}")))?;
    if value < min {
        return Err(ConfigError(format!("{name} must be an integer >= {min}")));
    }
    Ok(Some(value))
}

fn parse_show_reasoning(env: &BTreeMap<String, String>) -> ConfigResult<bool> {
    let value = env
        .get("SHOW_REASONING")
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    match value.as_str() {
        "" | "0" | "false" | "off" | "no" => Ok(false),
        "1" | "true" | "on" | "yes" => Ok(true),
        _ => Err(ConfigError(
            "SHOW_REASONING must be on/off (or true/false/1/0)".to_string(),
        )),
    }
}

fn parse_network_settings(env: &BTreeMap<String, String>) -> ConfigResult<NetworkSettings> {
    let idle = match parse_uint(env, "IDLE_TIMEOUT_MS", 0)? {
        None => Some(120_000),
        Some(0) => None,
        Some(ms) => Some(ms),
    };
    let connect = match parse_uint(env, "CONNECT_TIMEOUT_MS", 0)? {
        Some(0) => None,
        Some(ms) => Some(ms),
        None => idle,
    };
    let max_retries = parse_uint(env, "MAX_RETRIES", 0)?.unwrap_or(3).min(20) as u32;
    let retry_base_delay_ms = parse_uint(env, "RETRY_BASE_MS", 0)?.unwrap_or(500);
    let retry_max_delay_ms = parse_uint(env, "RETRY_MAX_MS", 0)?.unwrap_or(30_000);
    Ok(NetworkSettings {
        idle_timeout_ms: idle,
        connect_timeout_ms: connect,
        max_retries,
        retry_base_delay_ms,
        retry_max_delay_ms,
        post_finish_drain_ms: 2_000,
    })
}

fn parse_headers_value(value: &Value, label: &str) -> ConfigResult<BTreeMap<String, String>> {
    let Some(obj) = value.as_object() else {
        return Err(ConfigError(format!(
            "{label} must be a JSON object of header names and string values"
        )));
    };
    let mut out = BTreeMap::new();
    let mut seen = Vec::new();
    for (name, value) in obj {
        if name == "__proto__" || !is_header_name(name) {
            return Err(ConfigError(format!(
                "{label} has an invalid HTTP header name"
            )));
        }
        if is_forbidden_header(name) {
            return Err(ConfigError(format!(
                "{label} cannot set a header the HTTP client sets"
            )));
        }
        let lower = name.to_ascii_lowercase();
        if seen.contains(&lower) {
            return Err(ConfigError(format!("{label} sets a header more than once")));
        }
        seen.push(lower);
        let Some(text) = value.as_str() else {
            return Err(ConfigError(format!("{label} values must be strings")));
        };
        if !is_transmittable(text) {
            return Err(ConfigError(format!(
                "{label} values must be plain ASCII text"
            )));
        }
        out.insert(name.clone(), text.to_string());
    }
    Ok(out)
}

fn parse_extra_headers_env(
    env: &BTreeMap<String, String>,
) -> ConfigResult<BTreeMap<String, String>> {
    let raw = env
        .get("EXTRA_HEADERS")
        .map(|value| value.trim())
        .unwrap_or("");
    if raw.is_empty() {
        return Ok(BTreeMap::new());
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| {
        ConfigError(
            "EXTRA_HEADERS is not valid JSON (expected a JSON object of header names and string values)"
                .to_string(),
        )
    })?;
    parse_headers_value(&value, "EXTRA_HEADERS")
}

fn parse_extra_body_value(
    value: &Value,
    label: &str,
    protocol: Protocol,
) -> ConfigResult<Map<String, Value>> {
    let Some(obj) = value.as_object() else {
        return Err(ConfigError(format!("{label} must be a JSON object")));
    };
    let owned = owned_body_keys(protocol);
    for key in obj.keys() {
        if key == "__proto__" || key.is_empty() {
            return Err(ConfigError(format!("{label} key is not allowed")));
        }
        if owned.contains(&key.as_str()) {
            let shown = serde_json::to_string(key).unwrap_or_else(|_| "\"?\"".to_string());
            return Err(ConfigError(format!(
                "{label} cannot set {shown}: xlr sets it on every request"
            )));
        }
    }
    Ok(obj.clone())
}

fn parse_extra_body_env(
    env: &BTreeMap<String, String>,
    protocol: Protocol,
) -> ConfigResult<Map<String, Value>> {
    let raw = env
        .get("EXTRA_BODY")
        .map(|value| value.trim())
        .unwrap_or("");
    if raw.is_empty() {
        return Ok(Map::new());
    }
    let value: Value = serde_json::from_str(raw).map_err(|_| {
        ConfigError("EXTRA_BODY is not valid JSON (expected one JSON object)".into())
    })?;
    parse_extra_body_value(&value, "EXTRA_BODY", protocol)
}

fn validate_reasoning_format(env: &BTreeMap<String, String>) -> ConfigResult<()> {
    let raw = env
        .get("REASONING_FORMAT")
        .map(|s| s.trim().to_ascii_lowercase())
        .unwrap_or_default();
    if raw.is_empty() || matches!(raw.as_str(), "openai" | "deepseek" | "openrouter") {
        Ok(())
    } else {
        Err(ConfigError(
            "REASONING_FORMAT must be one of openai, deepseek, openrouter".to_string(),
        ))
    }
}

fn load_env_config(env: &BTreeMap<String, String>) -> ConfigResult<Config> {
    let base_url = env
        .get("OPENAI_BASE_URL")
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| ConfigError("OPENAI_BASE_URL is not set".to_string()))?
        .to_string();
    if !is_http_url(&base_url) {
        return Err(ConfigError(
            "OPENAI_BASE_URL must be an http:// or https:// URL".to_string(),
        ));
    }
    let raw_protocol = env
        .get("API_PROTOCOL")
        .map(|value| value.trim())
        .unwrap_or("");
    let protocol = Protocol::parse(raw_protocol).ok_or_else(|| {
        ConfigError(
            "API_PROTOCOL must be one of chat-completions, responses, anthropic, gemini"
                .to_string(),
        )
    })?;
    validate_reasoning_format(env)?;
    let headers = parse_extra_headers_env(env)?;
    let extra_body = parse_extra_body_env(env, protocol)?;
    let network = parse_network_settings(env)?;
    let show_reasoning = parse_show_reasoning(env)?;
    let context_window = parse_uint(env, "CONTEXT_WINDOW", 1)?;
    Ok(Config {
        base_url,
        api_key: env
            .get("OPENAI_API_KEY")
            .map(|value| value.trim().to_string())
            .unwrap_or_default(),
        model: env
            .get("MODEL")
            .map(|value| value.trim().to_string())
            .unwrap_or_default(),
        protocol,
        auth_header: None,
        auth_scheme: None,
        headers,
        extra_body,
        show_reasoning,
        context_window,
        network,
    })
}

#[derive(Clone, Debug)]
pub struct Profile {
    pub name: String,
    pub base_url: String,
    pub api_key: String,
    pub protocol: Protocol,
    pub auth_header: Option<String>,
    pub auth_scheme: Option<String>,
    pub headers: BTreeMap<String, String>,
    pub extra_body: Map<String, Value>,
    pub model: Option<String>,
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u64>,
    pub models: BTreeMap<String, ModelOverride>,
}

impl Profile {
    /// Per-model overrides declared in this profile (exact model ID match).
    pub fn model_override(&self, model: &str) -> Option<&ModelOverride> {
        self.models.get(model.trim())
    }
}

#[derive(Clone, Debug)]
pub struct ProviderStore {
    pub active: Option<String>,
    pub profiles: Vec<Profile>,
}

fn valid_provider_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    if name.len() > 48 {
        return false;
    }
    bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
}

fn parse_positive_json_uint(value: &Value, label: &str) -> Result<u64, String> {
    match value.as_u64() {
        Some(number) if number >= 1 => Ok(number),
        _ => Err(format!("invalid {label} (must be a positive integer >= 1)")),
    }
}

fn parse_optional_positive_field(
    value: Option<&Value>,
    label: &str,
) -> Result<Option<u64>, String> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(value) => parse_positive_json_uint(value, label).map(Some),
    }
}

fn validate_model_id(name: &str, label: &str) -> Result<(), String> {
    if name.is_empty() || name.contains(['\r', '\n']) || name.chars().any(char::is_control) {
        return Err(format!(
            "invalid {label} (model IDs must be non-empty single-line names)"
        ));
    }
    Ok(())
}

fn parse_profile_models(value: Option<&Value>) -> Result<BTreeMap<String, ModelOverride>, String> {
    let mut models = BTreeMap::new();
    match value {
        None | Some(Value::Null) => {}
        Some(Value::Array(items)) => {
            for item in items {
                let Some(name) = item.as_str() else {
                    return Err(
                        "invalid models (expected an array of model ID strings or an object mapping model IDs to overrides)"
                            .to_string(),
                    );
                };
                validate_model_id(name, "models")?;
                if models
                    .insert(name.to_string(), ModelOverride::default())
                    .is_some()
                {
                    return Err("invalid models (duplicate model ID)".to_string());
                }
            }
        }
        Some(Value::Object(entries)) => {
            for (name, value) in entries {
                validate_model_id(name, "models")?;
                let Some(entry) = value.as_object() else {
                    return Err(
                        "invalid models (model overrides must be objects with contextWindow and/or maxOutputTokens)"
                            .to_string(),
                    );
                };
                let model_override = ModelOverride {
                    context_window: parse_optional_positive_field(
                        entry.get("contextWindow"),
                        "models.contextWindow",
                    )?,
                    max_output_tokens: parse_optional_positive_field(
                        entry.get("maxOutputTokens"),
                        "models.maxOutputTokens",
                    )?,
                };
                models.insert(name.clone(), model_override);
            }
        }
        Some(_) => {
            return Err(
                "invalid models (expected an array of model ID strings or an object mapping model IDs to overrides)"
                    .to_string(),
            );
        }
    }
    Ok(models)
}

fn parse_profile(value: &Value) -> Result<Profile, String> {
    let Some(obj) = value.as_object() else {
        return Err("a provider is not an object".to_string());
    };
    let name = match obj.get("name").and_then(Value::as_str) {
        Some(name) if valid_provider_name(name) => name.to_string(),
        _ => {
            return Err(
                "invalid provider name (lowercase letters, digits, dot, dash, underscore; max 48)"
                    .to_string(),
            );
        }
    };
    let base_url = match obj.get("baseUrl").and_then(Value::as_str) {
        Some(url) if is_http_url(url) => url.to_string(),
        _ => return Err("invalid baseUrl (must be an http:// or https:// URL)".to_string()),
    };
    let api_key = match obj.get("apiKey").and_then(Value::as_str) {
        Some(key) if is_transmittable(key) => key.to_string(),
        Some(_) => {
            return Err(
                "invalid apiKey (contains CR, LF or a non-ASCII character; a header cannot carry it)"
                    .to_string(),
            );
        }
        None => return Err("invalid apiKey (must be a string)".to_string()),
    };
    let protocol = match obj.get("protocol") {
        None | Some(Value::Null) => Protocol::ChatCompletions,
        Some(Value::String(raw)) => Protocol::parse(raw).ok_or_else(|| {
            "invalid protocol (use chat-completions, responses, anthropic or gemini)".to_string()
        })?,
        Some(_) => {
            return Err(
                "invalid protocol (use chat-completions, responses, anthropic or gemini)"
                    .to_string(),
            );
        }
    };
    let auth_header = match obj.get("authHeader") {
        None | Some(Value::Null) => None,
        Some(Value::String(header)) => {
            if !is_header_name(header) || is_forbidden_header(header) {
                return Err(
                    "invalid authHeader (must be a valid HTTP header name, not Content-Length, Transfer-Encoding or \"__proto__\")"
                        .to_string(),
                );
            }
            Some(header.clone())
        }
        Some(_) => {
            return Err(
                "invalid authHeader (must be a valid HTTP header name, not Content-Length, Transfer-Encoding or \"__proto__\")"
                    .to_string(),
            );
        }
    };
    let auth_scheme = match obj.get("authScheme") {
        None | Some(Value::Null) => None,
        Some(Value::String(scheme)) if is_transmittable(scheme) => Some(scheme.clone()),
        Some(_) => {
            return Err("invalid authScheme (must be plain ASCII without CR or LF)".to_string());
        }
    };
    let headers = match obj.get("headers") {
        None | Some(Value::Null) => BTreeMap::new(),
        Some(value) => {
            if !value.is_object() {
                return Err(
                    "invalid headers (must be an object of header names to values)".to_string(),
                );
            }
            parse_headers_value(value, "headers").map_err(|err| match err.0.as_str() {
                msg if msg.contains("invalid HTTP header name") => {
                    "invalid header name (not Content-Length, Transfer-Encoding or \"__proto__\")"
                        .to_string()
                }
                msg if msg.contains("cannot set a header") => {
                    "invalid header name (not Content-Length, Transfer-Encoding or \"__proto__\")"
                        .to_string()
                }
                msg if msg.contains("more than once") => {
                    "duplicate header (header names are case-insensitive)".to_string()
                }
                msg if msg.contains("must be strings") => {
                    "invalid header value (must be plain ASCII without CR or LF)".to_string()
                }
                msg if msg.contains("plain ASCII") => {
                    "invalid header value (must be plain ASCII without CR or LF)".to_string()
                }
                _ => err.0,
            })?
        }
    };
    let extra_body = match obj.get("extraBody") {
        None | Some(Value::Null) => Map::new(),
        Some(value) => parse_extra_body_value(value, "extraBody", protocol).map_err(|err| err.0)?,
    };
    match obj.get("reasoningFormat") {
        Some(Value::String(format))
            if matches!(format.as_str(), "openai" | "deepseek" | "openrouter") => {}
        _ => {
            return Err("invalid reasoningFormat (use openai, deepseek or openrouter)".to_string());
        }
    }
    let model = match obj.get("model") {
        None | Some(Value::Null) => None,
        Some(Value::String(model)) => {
            if model.contains(['\r', '\n']) {
                return Err("invalid model (must be one line)".to_string());
            }
            if model.is_empty() {
                None
            } else {
                Some(model.clone())
            }
        }
        Some(_) => return Err("invalid model (must be one line)".to_string()),
    };
    match obj.get("autoDiscover") {
        None | Some(Value::Null) => {}
        Some(Value::Bool(_)) => {}
        Some(_) => return Err("autoDiscover must be a boolean".to_string()),
    }
    let context_window = parse_optional_positive_field(obj.get("contextWindow"), "contextWindow")?;
    let max_output_tokens =
        parse_optional_positive_field(obj.get("maxOutputTokens"), "maxOutputTokens")?;
    let models = parse_profile_models(obj.get("models"))?;
    Ok(Profile {
        name,
        base_url,
        api_key,
        protocol,
        auth_header,
        auth_scheme,
        headers,
        extra_body,
        model,
        context_window,
        max_output_tokens,
        models,
    })
}

/// Read-only load of a v1 `providers.json`. `Ok(None)` means the file does not exist.
pub fn load_providers_file(path: &Path) -> ConfigResult<Option<ProviderStore>> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(ConfigError(format!(
                "{}: cannot read (check file permissions)",
                path.display()
            )));
        }
    };
    let fail = |why: String| ConfigError(format!("{}: {why}", path.display()));
    let raw: Value = match serde_json::from_str(&text) {
        Ok(value) => value,
        Err(err) => {
            return Err(fail(format!(
                "invalid JSON near line {} column {} (the file is not valid JSON; fix or delete it)",
                err.line(),
                err.column()
            )));
        }
    };
    let Some(obj) = raw.as_object() else {
        return Err(fail("invalid schema: expected an object".to_string()));
    };
    if obj.get("version").and_then(Value::as_u64) != Some(1)
        || obj
            .get("version")
            .is_some_and(|v| !matches!(v, Value::Number(n) if n.as_u64() == Some(1)))
    {
        return Err(fail(
            "invalid schema: unsupported version (expected 1)".to_string(),
        ));
    }
    let Some(providers_value) = obj.get("providers") else {
        return Err(fail(
            "invalid schema: providers must be an array".to_string(),
        ));
    };
    let Some(items) = providers_value.as_array() else {
        return Err(fail(
            "invalid schema: providers must be an array".to_string(),
        ));
    };
    let mut profiles = Vec::new();
    let mut seen = Vec::new();
    for item in items {
        let profile = parse_profile(item).map_err(|why| fail(format!("invalid schema: {why}")))?;
        if seen.contains(&profile.name) {
            return Err(fail("invalid schema: duplicate provider name".to_string()));
        }
        seen.push(profile.name.clone());
        profiles.push(profile);
    }
    let active = match obj.get("active") {
        None | Some(Value::Null) => None,
        Some(Value::String(name)) => {
            if !seen.contains(name) {
                return Err(fail(
                    "invalid schema: active names an unknown provider".to_string(),
                ));
            }
            Some(name.clone())
        }
        Some(_) => {
            return Err(fail(
                "invalid schema: active must be a name or null".to_string(),
            ));
        }
    };
    Ok(Some(ProviderStore { active, profiles }))
}

fn load_profile_config(env: &BTreeMap<String, String>, profile: &Profile) -> ConfigResult<Config> {
    let network = parse_network_settings(env)?;
    let show_reasoning = parse_show_reasoning(env)?;
    let context_window = parse_uint(env, "CONTEXT_WINDOW", 1)?;
    Ok(Config {
        base_url: profile.base_url.clone(),
        api_key: profile.api_key.clone(),
        model: profile
            .model
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .to_string(),
        protocol: profile.protocol,
        auth_header: profile.auth_header.clone(),
        auth_scheme: profile.auth_scheme.clone(),
        headers: profile.headers.clone(),
        extra_body: profile.extra_body.clone(),
        show_reasoning,
        context_window,
        network,
    })
}

/// Resolve metadata for `model` using an optional active profile and env `CONTEXT_WINDOW`.
pub fn resolve_model_metadata_for(
    model: &str,
    cli_context_window: Option<u64>,
    profile: Option<&Profile>,
    env_context_window: Option<u64>,
) -> ResolvedModelMetadata {
    let inputs = ModelMetadataInputs {
        model,
        cli_context_window,
        profile_context_window: profile.and_then(|profile| profile.context_window),
        profile_max_output_tokens: profile.and_then(|profile| profile.max_output_tokens),
        model_override: profile.and_then(|profile| profile.model_override(model)),
        env_context_window,
    };
    resolve_model_metadata(&inputs)
}

/// Resolve config against an explicit environment map and executable directory (testable).
pub fn resolve_config_in(
    opts: &ResolveConfigOptions,
    env_vars: &BTreeMap<String, String>,
    exe_dir: Option<&Path>,
) -> ConfigResult<LoadedConfig> {
    let xlr_dir = xlr_config_dir(env_vars);
    let providers_file = xlr_dir.join("providers.json");
    let install_env = installation_env_file(&opts.cwd, exe_dir);

    if opts.config_path.is_some() && opts.profile.is_some() {
        return Err(ConfigError(
            "--config and --profile cannot be combined".to_string(),
        ));
    }

    if let Some(path) = &opts.config_path {
        if !path.is_file() {
            if path.exists() {
                return Err(ConfigError(format!(
                    "config path is not a file ({})",
                    path.display()
                )));
            }
            return Err(ConfigError(format!(
                "config file not found ({}); create the file and retry",
                path.display()
            )));
        }
        let text = fs::read_to_string(path)
            .map_err(|_| ConfigError(format!("cannot read config file ({})", path.display())))?;
        let env = parse_env_file(&text);
        let config = load_env_config(&env)
            .map_err(|err| ConfigError(format!("{} ({})", err.0, path.display())))?;
        let env_context_window = config.context_window;
        let model_metadata = resolve_model_metadata_for(
            &config.model,
            opts.context_window,
            None,
            env_context_window,
        );
        return Ok(LoadedConfig {
            config,
            mode: ConfigMode::EnvFile,
            env_file: Some(path.clone()),
            providers_file,
            active_profile: None,
            xlr_dir,
            profiles: Vec::new(),
            env_context_window,
            model_metadata,
        });
    }

    let store = load_providers_file(&providers_file)?;
    let profiles = store
        .as_ref()
        .map(|store| store.profiles.clone())
        .unwrap_or_default();

    let selected_name: Option<String> = if let Some(requested) = &opts.profile {
        let requested = requested.trim();
        if requested.is_empty() {
            return Err(ConfigError("--profile needs a profile name".to_string()));
        }
        let Some(store) = &store else {
            return Err(ConfigError(format!(
                "profile \"{requested}\" not found ({} does not exist)",
                providers_file.display()
            )));
        };
        if !store
            .profiles
            .iter()
            .any(|profile| profile.name == requested)
        {
            let available: Vec<&str> = store
                .profiles
                .iter()
                .map(|profile| profile.name.as_str())
                .collect();
            let detail = if available.is_empty() {
                "no profiles configured".to_string()
            } else {
                format!("available profiles: {}", available.join(", "))
            };
            return Err(ConfigError(format!(
                "{}: unknown profile \"{requested}\" ({detail})",
                providers_file.display()
            )));
        }
        Some(requested.to_string())
    } else {
        store.as_ref().and_then(|store| store.active.clone())
    };

    if let Some(active) = selected_name {
        let profile = profiles
            .iter()
            .find(|profile| profile.name == active)
            .ok_or_else(|| {
                ConfigError(format!(
                    "{}: invalid schema: active names an unknown provider",
                    providers_file.display()
                ))
            })?
            .clone();
        let env = match &install_env {
            Some(path) => {
                let text = fs::read_to_string(path).map_err(|_| {
                    ConfigError(format!("cannot read config file ({})", path.display()))
                })?;
                parse_env_file(&text)
            }
            None => BTreeMap::new(),
        };
        let config = load_profile_config(&env, &profile)
            .map_err(|err| ConfigError(format!("provider profile: {}", err.0)))?;
        let env_context_window = config.context_window;
        let model_metadata = resolve_model_metadata_for(
            &config.model,
            opts.context_window,
            Some(&profile),
            env_context_window,
        );
        return Ok(LoadedConfig {
            config,
            mode: ConfigMode::Profile,
            env_file: install_env,
            providers_file,
            active_profile: Some(active),
            xlr_dir,
            profiles,
            env_context_window,
            model_metadata,
        });
    }

    if let Some(path) = &install_env {
        let text = fs::read_to_string(path)
            .map_err(|_| ConfigError(format!("cannot read config file ({})", path.display())))?;
        let env = parse_env_file(&text);
        let config = load_env_config(&env)
            .map_err(|err| ConfigError(format!("{} ({})", err.0, path.display())))?;
        let env_context_window = config.context_window;
        let model_metadata = resolve_model_metadata_for(
            &config.model,
            opts.context_window,
            None,
            env_context_window,
        );
        return Ok(LoadedConfig {
            config,
            mode: ConfigMode::EnvFile,
            env_file: Some(path.clone()),
            providers_file,
            active_profile: None,
            xlr_dir,
            profiles,
            env_context_window,
            model_metadata,
        });
    }

    Err(ConfigError(
        "config file not found; pass --config <file> or set an active provider profile".to_string(),
    ))
}

/// Resolve config from the live process environment.
pub fn resolve_config(opts: &ResolveConfigOptions) -> ConfigResult<LoadedConfig> {
    let env_vars: BTreeMap<String, String> = std::env::vars().collect();
    let exe = std::env::current_exe().ok();
    let exe_dir = exe.as_deref().and_then(Path::parent);
    resolve_config_in(opts, &env_vars, exe_dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn env_parser_handles_quotes_comments_export_and_bom() {
        let text = "\u{feff}# comment\nOPENAI_BASE_URL=http://127.0.0.1:1234/v1\nMODEL='my model' # tail\nexport OPENAI_API_KEY=\"sk-a\\tb\"\nQUOTED=`raw value`\nUNQUOTED=abc#comment\nEMPTY=\nBAD LINE\n";
        let env = parse_env_file(text);
        assert_eq!(
            env.get("OPENAI_BASE_URL").unwrap(),
            "http://127.0.0.1:1234/v1"
        );
        assert_eq!(env.get("MODEL").unwrap(), "my model");
        assert_eq!(env.get("OPENAI_API_KEY").unwrap(), "sk-a\tb");
        assert_eq!(env.get("QUOTED").unwrap(), "raw value");
        assert_eq!(env.get("UNQUOTED").unwrap(), "abc");
        assert_eq!(env.get("EMPTY").unwrap(), "");
    }

    #[test]
    fn explicit_config_env_mode_builds_config_and_never_reads_cwd_env() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let work = dir.path().join("work");
        let install = dir.path().join("install");
        fs::create_dir_all(home.join(".xlr")).unwrap();
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(&install).unwrap();
        fs::write(
            work.join(".env"),
            "OPENAI_BASE_URL=http://bad/v1\nMODEL=bad\n",
        )
        .unwrap();
        let cfg_path = dir.path().join("cfg.env");
        fs::write(
            &cfg_path,
            "OPENAI_BASE_URL=http://127.0.0.1:9999/v1\nOPENAI_API_KEY=test-key\nMODEL=test-model\nMAX_RETRIES=0\nSHOW_REASONING=1\n",
        )
        .unwrap();
        let env = env_map(&[("HOME", home.to_str().unwrap())]);
        let opts = ResolveConfigOptions::new(&work).with_config(Some(cfg_path.clone()));
        let loaded = resolve_config_in(&opts, &env, Some(&install)).unwrap();
        assert_eq!(loaded.mode, ConfigMode::EnvFile);
        assert_eq!(loaded.config.base_url, "http://127.0.0.1:9999/v1");
        assert_eq!(loaded.config.model, "test-model");
        assert_eq!(loaded.config.api_key, "test-key");
        assert_eq!(loaded.config.network.max_retries, 0);
        assert!(loaded.config.show_reasoning);
        assert_eq!(loaded.env_file.as_deref(), Some(cfg_path.as_path()));
    }

    #[test]
    fn missing_config_falls_back_to_install_env_but_never_cwd_env() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let work = dir.path().join("work");
        let install = dir.path().join("install");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(&install).unwrap();
        fs::write(
            work.join(".env"),
            "OPENAI_BASE_URL=http://127.0.0.1:1/v1\nMODEL=from-cwd\n",
        )
        .unwrap();
        let env = env_map(&[("HOME", home.to_str().unwrap())]);
        let opts = ResolveConfigOptions::new(&work);
        // No install .env either: target cwd/.env must not be read.
        let missing = resolve_config_in(&opts, &env, Some(&install)).unwrap_err();
        assert!(missing.0.contains("config file not found"));
        // Installation .env is the fallback.
        fs::write(
            install.join(".env"),
            "OPENAI_BASE_URL=http://127.0.0.1:2/v1\nMODEL=install-model\n",
        )
        .unwrap();
        let loaded = resolve_config_in(&opts, &env, Some(&install)).unwrap();
        assert_eq!(loaded.config.base_url, "http://127.0.0.1:2/v1");
        assert_eq!(loaded.config.model, "install-model");
        assert_eq!(
            loaded.env_file.as_deref(),
            Some(install.join(".env").as_path())
        );
    }

    #[test]
    fn install_env_inside_cwd_is_skipped() {
        let dir = tempfile::tempdir().unwrap();
        let work = dir.path().join("work");
        fs::create_dir_all(&work).unwrap();
        fs::write(
            work.join(".env"),
            "OPENAI_BASE_URL=http://127.0.0.1:2/v1\nMODEL=leak\n",
        )
        .unwrap();
        let env = env_map(&[("HOME", dir.path().join("home").to_str().unwrap())]);
        let opts = ResolveConfigOptions::new(&work);
        // exe_dir == work would find work/.env, but it is the target cwd and must be skipped.
        let missing = resolve_config_in(&opts, &env, Some(&work)).unwrap_err();
        assert!(missing.0.contains("config file not found"));
    }

    #[test]
    fn providers_json_active_profile_and_xlr_home_are_read_only_compatible() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_home = dir.path().join("xlr-home");
        let work = dir.path().join("work");
        fs::create_dir_all(&xlr_home).unwrap();
        fs::create_dir_all(&work).unwrap();
        let store = serde_json::json!({
            "version": 1,
            "active": "local",
            "providers": [
                {
                    "name": "local",
                    "baseUrl": "http://127.0.0.1:1234/v1",
                    "apiKey": "profile-key",
                    "protocol": "chat-completions",
                    "model": "profile-model",
                    "authHeader": "x-api-key",
                    "authScheme": "",
                    "headers": {"X-Gateway": "gw"},
                    "extraBody": {"temperature": 0.1},
                    "reasoningFormat": "openai"
                },
                {
                    "name": "other",
                    "baseUrl": "https://example.invalid/v1",
                    "apiKey": "",
                    "reasoningFormat": "deepseek"
                }
            ]
        });
        fs::write(
            xlr_home.join("providers.json"),
            serde_json::to_string_pretty(&store).unwrap(),
        )
        .unwrap();
        let env = env_map(&[("XLR_HOME", xlr_home.to_str().unwrap())]);
        let opts = ResolveConfigOptions::new(&work);
        let loaded = resolve_config_in(&opts, &env, None).unwrap();
        assert_eq!(loaded.mode, ConfigMode::Profile);
        assert_eq!(loaded.active_profile.as_deref(), Some("local"));
        assert_eq!(loaded.config.base_url, "http://127.0.0.1:1234/v1");
        assert_eq!(loaded.config.api_key, "profile-key");
        assert_eq!(loaded.config.model, "profile-model");
        assert_eq!(loaded.config.auth_header.as_deref(), Some("x-api-key"));
        assert_eq!(loaded.config.auth_scheme.as_deref(), Some(""));
        assert_eq!(loaded.config.headers.get("X-Gateway").unwrap(), "gw");
        assert_eq!(loaded.config.extra_body.get("temperature").unwrap(), 0.1);
        assert_eq!(loaded.providers_file, xlr_home.join("providers.json"));
    }

    #[test]
    fn nested_temp_home_with_xlr_home_and_dot_xlr_works() {
        let dir = tempfile::tempdir().unwrap();
        let temp_home = dir.path().join("home");
        let work = dir.path().join("work");
        fs::create_dir_all(temp_home.join(".xlr")).unwrap();
        fs::create_dir_all(&work).unwrap();
        fs::write(
            temp_home.join(".xlr/providers.json"),
            r#"{"version":1,"active":"p","providers":[{"name":"p","baseUrl":"http://127.0.0.1:1/v1","apiKey":"k","model":"m","reasoningFormat":"openai"}]}"#,
        )
        .unwrap();
        let env = env_map(&[("XLR_HOME", temp_home.to_str().unwrap())]);
        let loaded = resolve_config_in(&ResolveConfigOptions::new(&work), &env, None).unwrap();
        assert_eq!(loaded.config.model, "m");
    }

    #[test]
    fn corrupt_providers_json_names_path_and_version_must_be_1() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_home = dir.path().join("xh");
        fs::create_dir_all(&xlr_home).unwrap();
        fs::write(xlr_home.join("providers.json"), "{not json").unwrap();
        let env = env_map(&[("XLR_HOME", xlr_home.to_str().unwrap())]);
        let err =
            resolve_config_in(&ResolveConfigOptions::new(dir.path()), &env, None).unwrap_err();
        assert!(err.0.contains("providers.json"));
        assert!(err.0.contains("invalid JSON"));
        fs::write(
            xlr_home.join("providers.json"),
            r#"{"version":2,"active":null,"providers":[]}"#,
        )
        .unwrap();
        let err =
            resolve_config_in(&ResolveConfigOptions::new(dir.path()), &env, None).unwrap_err();
        assert!(err.0.contains("unsupported version"));
    }

    #[test]
    fn invalid_profile_fields_are_rejected_without_leaking_values() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_home = dir.path().join("xh");
        fs::create_dir_all(&xlr_home).unwrap();
        let env = env_map(&[("XLR_HOME", xlr_home.to_str().unwrap())]);
        fs::write(
            xlr_home.join("providers.json"),
            r#"{"version":1,"active":"p","providers":[{"name":"p","baseUrl":"ftp://x","apiKey":"SECRET","reasoningFormat":"openai"}]}"#,
        )
        .unwrap();
        let err =
            resolve_config_in(&ResolveConfigOptions::new(dir.path()), &env, None).unwrap_err();
        assert!(err.0.contains("invalid baseUrl"));
        assert!(!err.0.contains("SECRET"));
        fs::write(
            xlr_home.join("providers.json"),
            r#"{"version":1,"active":"p","providers":[{"name":"p","baseUrl":"http://h/v1","apiKey":"SECRET\nKEY","reasoningFormat":"openai"}]}"#,
        )
        .unwrap();
        let err =
            resolve_config_in(&ResolveConfigOptions::new(dir.path()), &env, None).unwrap_err();
        assert!(err.0.contains("invalid apiKey"));
        assert!(!err.0.contains("SECRET"));
    }

    #[test]
    fn extra_headers_and_extra_body_validation() {
        let mut env = env_map(&[(
            "EXTRA_HEADERS",
            r#"{"X-Gateway":"gw","content-type":"text/plain"}"#,
        )]);
        let headers = parse_extra_headers_env(&env).unwrap();
        assert_eq!(headers.get("X-Gateway").unwrap(), "gw");
        assert_eq!(headers.get("content-type").unwrap(), "text/plain");
        env.insert("EXTRA_HEADERS".into(), r#"{"Content-Length":"10"}"#.into());
        assert!(parse_extra_headers_env(&env).is_err());
        env.insert("EXTRA_HEADERS".into(), r#"{"X-A":"1","x-a":"2"}"#.into());
        assert!(parse_extra_headers_env(&env).is_err());
        let mut env = env_map(&[("EXTRA_BODY", r#"{"temperature":0.2,"stream_options":null}"#)]);
        let body = parse_extra_body_env(&env, Protocol::ChatCompletions).unwrap();
        assert_eq!(body.get("temperature").unwrap(), 0.2);
        assert!(body.get("stream_options").unwrap().is_null());
        env.insert("EXTRA_BODY".into(), r#"{"model":"hijack"}"#.into());
        assert!(parse_extra_body_env(&env, Protocol::ChatCompletions).is_err());
    }

    #[test]
    fn network_settings_defaults_and_overrides() {
        let env = env_map(&[]);
        let settings = parse_network_settings(&env).unwrap();
        assert_eq!(settings.idle_timeout_ms, Some(120_000));
        assert_eq!(settings.connect_timeout_ms, Some(120_000));
        assert_eq!(settings.max_retries, 3);
        assert_eq!(settings.retry_base_delay_ms, 500);
        assert_eq!(settings.retry_max_delay_ms, 30_000);

        let env = env_map(&[
            ("IDLE_TIMEOUT_MS", "0"),
            ("MAX_RETRIES", "2"),
            ("RETRY_BASE_MS", "10"),
            ("RETRY_MAX_MS", "100"),
        ]);
        let settings = parse_network_settings(&env).unwrap();
        assert_eq!(settings.idle_timeout_ms, None);
        assert_eq!(settings.connect_timeout_ms, None);
        assert_eq!(settings.max_retries, 2);
        assert_eq!(settings.retry_base_delay_ms, 10);
        assert_eq!(settings.retry_max_delay_ms, 100);

        let env = env_map(&[("MAX_RETRIES", "-1")]);
        assert!(parse_network_settings(&env).is_err());
    }

    #[test]
    fn protected_paths_include_config_providers_and_trusted() {
        let dir = tempfile::tempdir().unwrap();
        let cfg = dir.path().join("cfg.env");
        fs::write(&cfg, "OPENAI_BASE_URL=http://127.0.0.1:1/v1\nMODEL=m\n").unwrap();
        let env = env_map(&[("HOME", dir.path().join("h").to_str().unwrap())]);
        let loaded = resolve_config_in(
            &ResolveConfigOptions::new(dir.path()).with_config(Some(cfg.clone())),
            &env,
            None,
        )
        .unwrap();
        let protected = loaded.protected_paths(dir.path());
        assert!(protected.iter().any(|p| p.ends_with("cfg.env")));
        assert!(protected.iter().any(|p| p.ends_with("providers.json")));
        assert!(protected.iter().any(|p| p.ends_with("trusted.json")));
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_cwd_dotenv_is_never_loaded_as_installation_config() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        let cwd = dir.path().join("work");
        let bin = cwd.join("bin");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&bin).unwrap();
        let outside_env = dir.path().join("outside.env");
        fs::write(
            &outside_env,
            "OPENAI_BASE_URL=http://127.0.0.1:9/v1\nMODEL=outside\n",
        )
        .unwrap();
        std::os::unix::fs::symlink(&outside_env, cwd.join(".env")).unwrap();
        let env = env_map(&[("HOME", home.to_str().unwrap())]);
        let opts = ResolveConfigOptions::new(&cwd);

        // Candidate <cwd>/.env (exe_dir == cwd) and <cwd>/bin/../.env (exe_dir == cwd/bin)
        // must both be rejected even though the symlink target is outside cwd.
        assert!(installation_env_file(&cwd, Some(&cwd)).is_none());
        assert!(installation_env_file(&cwd, Some(&bin)).is_none());
        let err = resolve_config_in(&opts, &env, Some(&bin)).unwrap_err();
        assert!(err.0.contains("config file not found"), "{err}");

        // A candidate whose lexical path is outside cwd but whose canonical target is inside cwd
        // must also be rejected.
        let install = dir.path().join("install");
        fs::create_dir_all(&install).unwrap();
        let inside_env = cwd.join("inside.env");
        fs::write(
            &inside_env,
            "OPENAI_BASE_URL=http://127.0.0.1:9/v1\nMODEL=inside\n",
        )
        .unwrap();
        std::os::unix::fs::symlink(&inside_env, install.join(".env")).unwrap();
        assert!(installation_env_file(&cwd, Some(&install)).is_none());
    }
    fn write_providers(xlr_home: &Path, value: &Value) {
        fs::create_dir_all(xlr_home).unwrap();
        fs::write(
            xlr_home.join("providers.json"),
            serde_json::to_string_pretty(value).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn profile_metadata_fields_parse_and_invalid_values_fail_closed() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_home = dir.path().join("xh");
        let work = dir.path().join("work");
        fs::create_dir_all(&work).unwrap();
        let env = env_map(&[("XLR_HOME", xlr_home.to_str().unwrap())]);
        write_providers(
            &xlr_home,
            &serde_json::json!({
                "version": 1,
                "active": "a",
                "providers": [{
                    "name": "a",
                    "baseUrl": "http://127.0.0.1:1/v1",
                    "apiKey": "k",
                    "model": "m1",
                    "reasoningFormat": "openai",
                    "contextWindow": 100000,
                    "maxOutputTokens": 4096,
                    "models": {
                        "m1": {"contextWindow": 50000, "maxOutputTokens": 2048},
                        "m2": {}
                    }
                }, {
                    "name": "arr",
                    "baseUrl": "http://127.0.0.1:2/v1",
                    "apiKey": "k",
                    "model": "m1",
                    "reasoningFormat": "openai",
                    "models": ["m1", "m2"]
                }]
            }),
        );
        let loaded = resolve_config_in(&ResolveConfigOptions::new(&work), &env, None).unwrap();
        assert_eq!(loaded.profiles.len(), 2);
        let profile = loaded.profile_ref().unwrap();
        assert_eq!(profile.context_window, Some(100_000));
        assert_eq!(profile.max_output_tokens, Some(4096));
        assert_eq!(profile.models.len(), 2);
        assert_eq!(profile.models["m1"].context_window, Some(50_000));
        assert_eq!(profile.models["m1"].max_output_tokens, Some(2048));
        assert!(profile.models["m2"].context_window.is_none());
        assert_eq!(loaded.model_metadata.context_window, 50_000);
        assert_eq!(
            loaded.model_metadata.source,
            crate::MetadataSource::ProfileModel
        );
        assert_eq!(loaded.model_metadata.max_output_tokens, Some(2048));
        // Non-declared model on the same profile falls back to the profile-wide value.
        let metadata = loaded.metadata_for("other-model", None);
        assert_eq!(metadata.context_window, 100_000);
        assert_eq!(metadata.source, crate::MetadataSource::Profile);
        assert_eq!(metadata.max_output_tokens, Some(4096));
        // Array form is accepted and carries no overrides.
        let arr = loaded.profile_by_name("arr").unwrap();
        assert_eq!(arr.models.len(), 2);
        assert!(arr.models["m1"].context_window.is_none());

        for bad in [
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","contextWindow":0}]}),
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","contextWindow":-5}]}),
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","contextWindow":"100"}]}),
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","maxOutputTokens":1.5}]}),
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","models":"m1"}]}),
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","models":["bad\nname"]}]}),
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","models":[""]}]}),
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","models":{"m1":{"contextWindow":0}}}]}),
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","models":{"m1":"bad"}}]}),
            serde_json::json!({"version":1,"active":"a","providers":[{"name":"a","baseUrl":"http://127.0.0.1:1/v1","apiKey":"SECRET","reasoningFormat":"openai","models":{"m1":{"maxOutputTokens":-1}}}]}),
        ] {
            write_providers(&xlr_home, &bad);
            let err = resolve_config_in(&ResolveConfigOptions::new(&work), &env, None)
                .unwrap_err()
                .to_string();
            assert!(err.contains("invalid schema"), "{err}");
            assert!(!err.contains("SECRET"), "{err}");
        }
    }

    #[test]
    fn explicit_profile_selection_fails_closed_and_lists_available_profiles() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_home = dir.path().join("xh");
        let work = dir.path().join("work");
        fs::create_dir_all(&work).unwrap();
        let env = env_map(&[("XLR_HOME", xlr_home.to_str().unwrap())]);
        // Missing providers.json: explicit --profile fails closed even if an install .env exists.
        let install = dir.path().join("install");
        fs::create_dir_all(&install).unwrap();
        fs::write(
            install.join(".env"),
            "OPENAI_BASE_URL=http://127.0.0.1:5/v1\nMODEL=env-model\n",
        )
        .unwrap();
        let opts = ResolveConfigOptions::new(&work).with_profile(Some("local".to_string()));
        let err = resolve_config_in(&opts, &env, Some(&install))
            .unwrap_err()
            .to_string();
        assert!(err.contains("not found"), "{err}");
        assert!(err.contains("providers.json"), "{err}");

        write_providers(
            &xlr_home,
            &serde_json::json!({
                "version": 1,
                "active": "first",
                "providers": [
                    {"name":"first","baseUrl":"http://127.0.0.1:1/v1","apiKey":"k","model":"m1","reasoningFormat":"openai"},
                    {"name":"second","baseUrl":"http://127.0.0.1:2/v1","apiKey":"k","model":"m2","reasoningFormat":"openai"}
                ]
            }),
        );
        let err = resolve_config_in(
            &ResolveConfigOptions::new(&work).with_profile(Some("bogus".to_string())),
            &env,
            None,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("unknown profile \"bogus\""), "{err}");
        assert!(err.contains("available profiles: first, second"), "{err}");

        let loaded = resolve_config_in(
            &ResolveConfigOptions::new(&work).with_profile(Some("second".to_string())),
            &env,
            None,
        )
        .unwrap();
        assert_eq!(loaded.active_profile.as_deref(), Some("second"));
        assert_eq!(loaded.config.base_url, "http://127.0.0.1:2/v1");
        assert_eq!(loaded.config.model, "m2");
        assert_eq!(loaded.profiles.len(), 2);

        // Combining --config and --profile is rejected.
        let cfg = dir.path().join("cfg.env");
        fs::write(&cfg, "OPENAI_BASE_URL=http://127.0.0.1:1/v1\nMODEL=m\n").unwrap();
        let err = resolve_config_in(
            &ResolveConfigOptions::new(&work)
                .with_config(Some(cfg))
                .with_profile(Some("first".to_string())),
            &env,
            None,
        )
        .unwrap_err()
        .to_string();
        assert!(err.contains("--config and --profile"), "{err}");
    }

    #[test]
    fn context_override_precedence_across_config_and_profile_modes() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_home = dir.path().join("xh");
        let work = dir.path().join("work");
        let install = dir.path().join("install");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(&install).unwrap();
        fs::write(install.join(".env"), "CONTEXT_WINDOW=33000\n").unwrap();
        let env = env_map(&[("XLR_HOME", xlr_home.to_str().unwrap())]);
        write_providers(
            &xlr_home,
            &serde_json::json!({
                "version": 1,
                "active": "local",
                "providers": [{
                    "name": "local",
                    "baseUrl": "http://127.0.0.1:1/v1",
                    "apiKey": "k",
                    "model": "claude-sonnet-4",
                    "reasoningFormat": "openai",
                    "contextWindow": 55000,
                    "maxOutputTokens": 4096,
                    "models": {"claude-sonnet-4": {"contextWindow": 44000}}
                }, {
                    "name": "plain",
                    "baseUrl": "http://127.0.0.1:2/v1",
                    "apiKey": "k",
                    "model": "claude-sonnet-4",
                    "reasoningFormat": "openai"
                }]
            }),
        );
        // Profile model override beats profile-wide, env, and catalog.
        let loaded =
            resolve_config_in(&ResolveConfigOptions::new(&work), &env, Some(&install)).unwrap();
        assert_eq!(loaded.model_metadata.context_window, 44_000);
        assert_eq!(
            loaded.model_metadata.source,
            crate::MetadataSource::ProfileModel
        );
        // CLI flag beats everything, including the profile model override.
        let loaded = resolve_config_in(
            &ResolveConfigOptions::new(&work).with_context_window(Some(12_345)),
            &env,
            Some(&install),
        )
        .unwrap();
        assert_eq!(loaded.model_metadata.context_window, 12_345);
        assert_eq!(loaded.model_metadata.source, crate::MetadataSource::CliFlag);

        // Profile without metadata: env CONTEXT_WINDOW beats the builtin catalog.
        let loaded = resolve_config_in(
            &ResolveConfigOptions::new(&work).with_profile(Some("plain".to_string())),
            &env,
            Some(&install),
        )
        .unwrap();
        assert_eq!(loaded.model_metadata.context_window, 33_000);
        assert_eq!(
            loaded.model_metadata.source,
            crate::MetadataSource::EnvOverride
        );

        // No env CONTEXT_WINDOW: catalog for a known model, default for an unknown one.
        fs::write(install.join(".env"), "SHOW_REASONING=off\n").unwrap();
        let loaded = resolve_config_in(
            &ResolveConfigOptions::new(&work).with_profile(Some("plain".to_string())),
            &env,
            Some(&install),
        )
        .unwrap();
        assert_eq!(loaded.model_metadata.context_window, 200_000);
        assert_eq!(
            loaded.model_metadata.source,
            crate::MetadataSource::BuiltinCatalog
        );
        let metadata = loaded.metadata_for("unknown-local-model", None);
        assert_eq!(metadata.context_window, DEFAULT_CONTEXT_WINDOW_FOR_TESTS);
        assert_eq!(metadata.source, crate::MetadataSource::Default);

        // --config env mode: --context-window > config CONTEXT_WINDOW > catalog > default.
        let cfg = dir.path().join("cfg.env");
        fs::write(
            &cfg,
            "OPENAI_BASE_URL=http://127.0.0.1:1/v1\nMODEL=claude-sonnet-4\nCONTEXT_WINDOW=64000\n",
        )
        .unwrap();
        let loaded = resolve_config_in(
            &ResolveConfigOptions::new(&work).with_config(Some(cfg.clone())),
            &env,
            None,
        )
        .unwrap();
        assert_eq!(loaded.model_metadata.context_window, 64_000);
        assert_eq!(
            loaded.model_metadata.source,
            crate::MetadataSource::EnvOverride
        );
        assert!(loaded.profiles.is_empty());
        let loaded = resolve_config_in(
            &ResolveConfigOptions::new(&work)
                .with_config(Some(cfg.clone()))
                .with_context_window(Some(128)),
            &env,
            None,
        )
        .unwrap();
        assert_eq!(loaded.model_metadata.context_window, 128);
        assert_eq!(loaded.model_metadata.source, crate::MetadataSource::CliFlag);
        fs::write(
            &cfg,
            "OPENAI_BASE_URL=http://127.0.0.1:1/v1\nMODEL=claude-sonnet-4\n",
        )
        .unwrap();
        let loaded = resolve_config_in(
            &ResolveConfigOptions::new(&work).with_config(Some(cfg)),
            &env,
            None,
        )
        .unwrap();
        assert_eq!(loaded.model_metadata.context_window, 200_000);
        assert_eq!(
            loaded.model_metadata.source,
            crate::MetadataSource::BuiltinCatalog
        );
    }

    const DEFAULT_CONTEXT_WINDOW_FOR_TESTS: u64 = 128_000;
}
