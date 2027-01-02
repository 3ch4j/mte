//! Fail-closed local privacy engine: policy loading/merging, destination fingerprints,
//! independent ephemeral grants, canonical restricted-path classification and destination-bound
//! disclosure checks.
//!
//! Policy files (`<xlr_dir>/privacy.json` and `<cwd>/.xlr/privacy.json`) are strictly parsed:
//! corrupt JSON, wrong versions, unreadable files, symlinked policy paths and unknown or
//! invalid fields are hard errors and never fall back to a permissive policy.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::guard::{canonical_path, is_inside, lexical_normalize, strip_verbatim};

pub const DEFAULT_DENIED_FIELDS: &[&str] = &[
    "operator",
    "operator_name",
    "operator_id",
    "email",
    "phone",
    "ssn",
    "patient",
    "employee",
    "user_name",
    "full_name",
];

const TOP_LEVEL_FIELDS: &[&str] = &[
    "version",
    "privacyMode",
    "restrictedPaths",
    "restrictedMcpServers",
    "standardMcpServers",
    "requireMcpClassification",
    "summary",
];

const SUMMARY_FIELDS: &[&str] = &[
    "allowedFields",
    "deniedFields",
    "maxRows",
    "maxBytes",
    "maxFieldLength",
];

const DEFAULT_MAX_ROWS: usize = 100;
const DEFAULT_MAX_BYTES: usize = 32_768;
const DEFAULT_MAX_FIELD_LENGTH: usize = 512;

fn default_denied_fields() -> Vec<String> {
    DEFAULT_DENIED_FIELDS
        .iter()
        .map(|field| (*field).to_string())
        .collect()
}

/// SHA-256 hex digest implemented locally so the runtime needs no extra crate.
pub(crate) fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in message.as_chunks::<64>().0 {
        let mut w = [0u32; 64];
        for (index, bytes) in chunk.as_chunks::<4>().0.iter().enumerate() {
            w[index] = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        }
        for index in 16..64 {
            let s0 = w[index - 15].rotate_right(7)
                ^ w[index - 15].rotate_right(18)
                ^ (w[index - 15] >> 3);
            let s1 = w[index - 2].rotate_right(17)
                ^ w[index - 2].rotate_right(19)
                ^ (w[index - 2] >> 10);
            w[index] = w[index - 16]
                .wrapping_add(s0)
                .wrapping_add(w[index - 7])
                .wrapping_add(s1);
        }
        let mut a = h[0];
        let mut b = h[1];
        let mut c = h[2];
        let mut d = h[3];
        let mut e = h[4];
        let mut f = h[5];
        let mut g = h[6];
        let mut hh = h[7];
        for index in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[index])
                .wrapping_add(w[index]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }
    let mut out = String::with_capacity(64);
    for word in h {
        out.push_str(&format!("{word:08x}"));
    }
    out
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DataClassification {
    Standard,
    Restricted,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrivacyGrantKind {
    Processing,
    Persistence,
    Disclosure,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PersistKind {
    Session,
    Transcript,
    Spill,
    Archive,
    Summary,
    Memory,
    Subagent,
    Tasks,
    Export,
    Skill,
    WorkspaceWrite,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SendPurpose {
    #[default]
    Turn,
    Retry,
    Compact,
    Resume,
    Subagent,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StructuredSummaryPolicy {
    pub allowed_fields: Option<Vec<String>>,
    pub denied_fields: Vec<String>,
    pub max_rows: usize,
    pub max_bytes: usize,
    pub max_field_length: usize,
}

impl Default for StructuredSummaryPolicy {
    fn default() -> Self {
        Self {
            allowed_fields: None,
            denied_fields: default_denied_fields(),
            max_rows: DEFAULT_MAX_ROWS,
            max_bytes: DEFAULT_MAX_BYTES,
            max_field_length: DEFAULT_MAX_FIELD_LENGTH,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrivacyPolicy {
    pub version: u32,
    pub privacy_mode: bool,
    pub restricted_paths: Vec<String>,
    pub restricted_mcp_servers: Vec<String>,
    pub standard_mcp_servers: Vec<String>,
    pub require_mcp_classification: bool,
    pub summary: StructuredSummaryPolicy,
}

impl Default for PrivacyPolicy {
    fn default() -> Self {
        Self {
            version: 1,
            privacy_mode: false,
            restricted_paths: Vec::new(),
            restricted_mcp_servers: Vec::new(),
            standard_mcp_servers: Vec::new(),
            require_mcp_classification: false,
            summary: StructuredSummaryPolicy::default(),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionPrivacyMetadata {
    pub restricted: bool,
    pub destination_id: Option<String>,
    pub destination_hash: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PrivacyError {
    #[error("privacy policy {path}: {message}")]
    Policy { path: String, message: String },
    #[error("privacy policy {path}: corrupt JSON; fails closed")]
    CorruptJson { path: String },
    #[error("privacy policy {path}: unreadable: {message}")]
    Unreadable { path: String, message: String },
    #[error("privacy policy {path}: unsupported version {version}")]
    UnsupportedVersion { path: String, version: String },
    #[error("privacy policy {path}: invalid field \"{field}\": {message}")]
    InvalidField {
        path: String,
        field: String,
        message: String,
    },
    #[error("privacy policy {path}: unknown field \"{field}\"")]
    UnknownField { path: String, field: String },
    #[error("privacy policy {path}: policy file must not be a symlink")]
    Symlink { path: String },
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PrivacyLoadOptions {
    pub force_privacy_mode: bool,
}

pub fn privacy_policy_path(xlr_dir: &Path) -> PathBuf {
    xlr_dir.join("privacy.json")
}

pub fn project_privacy_policy_path(cwd: &Path) -> PathBuf {
    cwd.join(".xlr").join("privacy.json")
}

fn policy_error(path: &Path, message: impl Into<String>) -> PrivacyError {
    PrivacyError::Policy {
        path: path.display().to_string(),
        message: message.into(),
    }
}

fn invalid_field(path: &Path, field: &str, message: impl Into<String>) -> PrivacyError {
    PrivacyError::InvalidField {
        path: path.display().to_string(),
        field: field.to_string(),
        message: message.into(),
    }
}

fn read_policy_file(path: &Path) -> Result<Option<Value>, PrivacyError> {
    let dir = path.parent().unwrap_or_else(|| Path::new("."));
    match fs::symlink_metadata(dir) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() {
                return Err(policy_error(path, "policy directory must not be a symlink"));
            }
            if !metadata.is_dir() {
                return Err(PrivacyError::Unreadable {
                    path: path.display().to_string(),
                    message: "policy directory is not a directory".to_string(),
                });
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(PrivacyError::Unreadable {
                path: path.display().to_string(),
                message: format!("policy directory unreadable: {err}"),
            });
        }
    }
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() {
                return Err(PrivacyError::Symlink {
                    path: path.display().to_string(),
                });
            }
            if !metadata.is_file() {
                return Err(policy_error(path, "policy path is not a regular file"));
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(PrivacyError::Unreadable {
                path: path.display().to_string(),
                message: format!("policy file unreadable: {err}"),
            });
        }
    }
    let text = fs::read_to_string(path).map_err(|err| PrivacyError::Unreadable {
        path: path.display().to_string(),
        message: format!("policy file unreadable: {err}"),
    })?;
    let value: Value = serde_json::from_str(&text).map_err(|_| PrivacyError::CorruptJson {
        path: path.display().to_string(),
    })?;
    Ok(Some(value))
}

fn parse_string_array(
    path: &Path,
    object: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<Option<Vec<String>>, PrivacyError> {
    let Some(raw) = object.get(field) else {
        return Ok(None);
    };
    let Some(items) = raw.as_array() else {
        return Err(invalid_field(path, field, "must be an array of strings"));
    };
    let mut out = Vec::new();
    for item in items {
        let Some(text) = item.as_str() else {
            return Err(invalid_field(path, field, "must be an array of strings"));
        };
        let trimmed = text.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    Ok(Some(out))
}

fn parse_bool_field(
    path: &Path,
    object: &serde_json::Map<String, Value>,
    field: &str,
) -> Result<Option<bool>, PrivacyError> {
    match object.get(field) {
        None => Ok(None),
        Some(Value::Bool(value)) => Ok(Some(*value)),
        Some(_) => Err(invalid_field(path, field, "must be a boolean")),
    }
}

fn parse_positive_int_field(
    path: &Path,
    object: &serde_json::Map<String, Value>,
    field_name: &str,
    default: usize,
    allow_zero: bool,
) -> Result<usize, PrivacyError> {
    let Some(raw) = object.get(field_name) else {
        return Ok(default);
    };
    let value = if let Some(value) = raw.as_u64() {
        value
    } else if let Some(value) = raw.as_i64() {
        if value < 0 {
            return Err(invalid_field(
                path,
                &format!("summary.{field_name}"),
                "must be a non-negative integer",
            ));
        }
        value as u64
    } else {
        return Err(invalid_field(
            path,
            &format!("summary.{field_name}"),
            "must be a non-negative integer",
        ));
    };
    if !allow_zero && value == 0 {
        return Err(invalid_field(
            path,
            &format!("summary.{field_name}"),
            "must be greater than zero",
        ));
    }
    usize::try_from(value)
        .map_err(|_| invalid_field(path, &format!("summary.{field_name}"), "value is too large"))
}

fn parse_summary_policy(path: &Path, raw: &Value) -> Result<StructuredSummaryPolicy, PrivacyError> {
    let Some(object) = raw.as_object() else {
        return Err(invalid_field(path, "summary", "must be a JSON object"));
    };
    for key in object.keys() {
        if !SUMMARY_FIELDS.contains(&key.as_str()) {
            return Err(PrivacyError::UnknownField {
                path: path.display().to_string(),
                field: format!("summary.{key}"),
            });
        }
    }
    let allowed_fields = match object.get("allowedFields") {
        None => None,
        Some(_) => {
            let parsed = parse_string_array(path, object, "allowedFields")?.unwrap_or_default();
            Some(parsed.into_iter().map(|f| f.to_lowercase()).collect())
        }
    };
    let mut denied = default_denied_fields();
    if object.contains_key("deniedFields") {
        let parsed = parse_string_array(path, object, "deniedFields")?.unwrap_or_default();
        for field in parsed {
            let lowered = field.to_lowercase();
            if !denied
                .iter()
                .any(|existing| existing.eq_ignore_ascii_case(&lowered))
            {
                denied.push(lowered);
            }
        }
    }
    Ok(StructuredSummaryPolicy {
        allowed_fields,
        denied_fields: denied,
        max_rows: parse_positive_int_field(path, object, "maxRows", DEFAULT_MAX_ROWS, true)?,
        max_bytes: parse_positive_int_field(path, object, "maxBytes", DEFAULT_MAX_BYTES, false)?,
        max_field_length: parse_positive_int_field(
            path,
            object,
            "maxFieldLength",
            DEFAULT_MAX_FIELD_LENGTH,
            false,
        )?,
    })
}

fn parse_policy_object(
    path: &Path,
    raw: &Value,
    project: bool,
) -> Result<PrivacyPolicy, PrivacyError> {
    let Some(object) = raw.as_object() else {
        return Err(invalid_field(path, "root", "expected a JSON object"));
    };
    for key in object.keys() {
        if !TOP_LEVEL_FIELDS.contains(&key.as_str()) {
            return Err(PrivacyError::UnknownField {
                path: path.display().to_string(),
                field: key.clone(),
            });
        }
    }
    let Some(version_raw) = object.get("version") else {
        return Err(invalid_field(
            path,
            "version",
            "missing required version field",
        ));
    };
    match version_raw.as_i64() {
        Some(1) => {}
        Some(other) => {
            return Err(PrivacyError::UnsupportedVersion {
                path: path.display().to_string(),
                version: other.to_string(),
            });
        }
        None if version_raw.is_number() => {
            return Err(PrivacyError::UnsupportedVersion {
                path: path.display().to_string(),
                version: version_raw.to_string(),
            });
        }
        None => return Err(invalid_field(path, "version", "must be the integer 1")),
    }
    let privacy_mode = parse_bool_field(path, object, "privacyMode")?.unwrap_or(false);
    let require_mcp_classification =
        parse_bool_field(path, object, "requireMcpClassification")?.unwrap_or(false);
    let mut standard_mcp_servers =
        parse_string_array(path, object, "standardMcpServers")?.unwrap_or_default();
    if project {
        // A project policy can never whitelist an MCP server, even when no global policy exists.
        standard_mcp_servers.clear();
    }
    let summary = match object.get("summary") {
        None => StructuredSummaryPolicy::default(),
        Some(raw_summary) => parse_summary_policy(path, raw_summary)?,
    };
    let restricted_paths = parse_string_array(path, object, "restrictedPaths")?.unwrap_or_default();
    validate_restricted_path_rules(path, &restricted_paths)?;
    Ok(PrivacyPolicy {
        version: 1,
        privacy_mode,
        restricted_paths,
        restricted_mcp_servers: parse_string_array(path, object, "restrictedMcpServers")?
            .unwrap_or_default(),
        standard_mcp_servers,
        require_mcp_classification,
        summary,
    })
}

/// Merge global and project policies while only tightening restrictions. Project policies can
/// add restricted paths/servers, turn on privacy mode/classification requirements, narrow summary
/// allowlists/caps and add denied fields, but can never remove restrictions or widen limits.
pub fn merge_privacy_policies(global: &PrivacyPolicy, project: &PrivacyPolicy) -> PrivacyPolicy {
    let mut restricted_paths = global.restricted_paths.clone();
    for path in &project.restricted_paths {
        if !restricted_paths.iter().any(|existing| existing == path) {
            restricted_paths.push(path.clone());
        }
    }
    let mut restricted_mcp_servers = global.restricted_mcp_servers.clone();
    for server in &project.restricted_mcp_servers {
        if !restricted_mcp_servers
            .iter()
            .any(|existing| existing == server)
        {
            restricted_mcp_servers.push(server.clone());
        }
    }
    let standard_mcp_servers = global
        .standard_mcp_servers
        .iter()
        .filter(|server| !restricted_mcp_servers.iter().any(|r| r == *server))
        .cloned()
        .collect();
    let allowed_fields = match (
        &global.summary.allowed_fields,
        &project.summary.allowed_fields,
    ) {
        (Some(g), Some(p)) => Some(
            g.iter()
                .filter(|field| p.iter().any(|f| f.eq_ignore_ascii_case(field)))
                .cloned()
                .collect(),
        ),
        (Some(g), None) => Some(g.clone()),
        (None, Some(p)) => Some(p.clone()),
        (None, None) => None,
    };
    let mut denied_fields = global.summary.denied_fields.clone();
    for field in &project.summary.denied_fields {
        if !denied_fields
            .iter()
            .any(|existing| existing.eq_ignore_ascii_case(field))
        {
            denied_fields.push(field.to_lowercase());
        }
    }
    PrivacyPolicy {
        version: 1,
        privacy_mode: global.privacy_mode || project.privacy_mode,
        restricted_paths,
        restricted_mcp_servers,
        standard_mcp_servers,
        require_mcp_classification: global.require_mcp_classification
            || project.require_mcp_classification,
        summary: StructuredSummaryPolicy {
            allowed_fields,
            denied_fields,
            max_rows: global.summary.max_rows.min(project.summary.max_rows),
            max_bytes: global.summary.max_bytes.min(project.summary.max_bytes),
            max_field_length: global
                .summary
                .max_field_length
                .min(project.summary.max_field_length),
        },
    }
}

/// Load and validate global + project privacy policies. Missing files yield the default policy;
/// any corrupt, unreadable, symlinked, wrong-version or unknown-field policy is a hard error.
pub fn load_privacy_policy(cwd: &Path, xlr_dir: &Path) -> Result<PrivacyPolicy, PrivacyError> {
    load_privacy_policy_with_options(cwd, xlr_dir, PrivacyLoadOptions::default())
}

pub fn load_privacy_policy_with_options(
    cwd: &Path,
    xlr_dir: &Path,
    opts: PrivacyLoadOptions,
) -> Result<PrivacyPolicy, PrivacyError> {
    let global_path = privacy_policy_path(xlr_dir);
    let global = match read_policy_file(&global_path)? {
        Some(raw) => Some(parse_policy_object(&global_path, &raw, false)?),
        None => None,
    };
    let project_path = project_privacy_policy_path(cwd);
    let project = match read_policy_file(&project_path)? {
        Some(raw) => Some(parse_policy_object(&project_path, &raw, true)?),
        None => None,
    };
    let mut policy = match (global, project) {
        (Some(global), Some(project)) => merge_privacy_policies(&global, &project),
        (Some(global), None) => global,
        (None, Some(project)) => project,
        (None, None) => PrivacyPolicy::default(),
    };
    if opts.force_privacy_mode {
        policy.privacy_mode = true;
    }
    Ok(policy)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NormalizedEndpoint {
    pub endpoint: String,
    pub is_loopback: bool,
}

/// Normalize an HTTP(S) endpoint to `scheme://host[:port][/base-path]`, stripping userinfo,
/// query, fragment, default ports and trailing slashes. `is_loopback` is informational only.
pub fn normalize_endpoint(raw_url: &str) -> Option<NormalizedEndpoint> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (scheme, rest) = trimmed.split_once("://")?;
    let scheme = scheme.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let without_suffix = rest.split(['?', '#']).next().unwrap_or_default();
    let (authority, path) = match without_suffix.find('/') {
        Some(index) => (&without_suffix[..index], &without_suffix[index..]),
        None => (without_suffix, ""),
    };
    if authority.is_empty() {
        return None;
    }
    let host_port = match authority.rfind('@') {
        Some(index) => &authority[index + 1..],
        None => authority,
    };
    if host_port.is_empty() {
        return None;
    }
    let (host_raw, port_raw) = if host_port.starts_with('[') {
        let end = host_port.find(']')?;
        let host = &host_port[..=end];
        let after = &host_port[end + 1..];
        if after.is_empty() {
            (host, None)
        } else {
            let port = after.strip_prefix(':')?;
            (host, Some(port))
        }
    } else if let Some(index) = host_port.rfind(':') {
        if host_port[index + 1..].contains(':') {
            (host_port, None)
        } else {
            (&host_port[..index], Some(&host_port[index + 1..]))
        }
    } else {
        (host_port, None)
    };
    if host_raw.is_empty() || host_raw == "[]" {
        return None;
    }
    if host_raw
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return None;
    }
    let mut port_out: Option<String> = None;
    if let Some(port_text) = port_raw {
        if port_text.is_empty() || !port_text.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let port_number: u32 = port_text.parse().ok()?;
        if port_number == 0 || port_number > 65_535 {
            return None;
        }
        let default_port =
            (scheme == "http" && port_number == 80) || (scheme == "https" && port_number == 443);
        if !default_port {
            port_out = Some(port_number.to_string());
        }
    }
    let host_lower = host_raw.to_ascii_lowercase();
    let authority_out = match port_out {
        Some(port) => format!("{host_lower}:{port}"),
        None => host_lower.clone(),
    };
    let base_path = path.trim_end_matches('/');
    let endpoint = format!("{scheme}://{authority_out}{base_path}");
    let hostname = host_lower
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    let is_loopback = hostname == "localhost"
        || hostname == "127.0.0.1"
        || hostname == "::1"
        || hostname == "0:0:0:0:0:0:0:1"
        || hostname.ends_with(".localhost");
    Some(NormalizedEndpoint {
        endpoint,
        is_loopback,
    })
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DestinationIdentity {
    pub profile_id: String,
    pub protocol: String,
    pub endpoint: String,
    pub model: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DestinationFingerprint {
    pub id: String,
    pub hash: String,
    pub identity: DestinationIdentity,
    pub is_loopback: bool,
}

/// Compute the canonical destination identity/fingerprint from a provider configuration.
/// `profile_name` is used as the profile id when present; otherwise the id is `"env"`.
pub fn compute_destination_fingerprint(
    base_url: &str,
    protocol: &str,
    model: &str,
    profile_name: Option<&str>,
) -> Option<DestinationFingerprint> {
    let normalized = normalize_endpoint(base_url)?;
    let protocol = protocol.trim().to_ascii_lowercase();
    let model = model.trim();
    if protocol.is_empty() || model.is_empty() {
        return None;
    }
    let profile_id = profile_name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("env")
        .to_string();
    let identity = DestinationIdentity {
        profile_id: profile_id.clone(),
        protocol: protocol.clone(),
        endpoint: normalized.endpoint.clone(),
        model: model.to_string(),
    };
    let id = format!("{profile_id}|{protocol}|{}|{model}", normalized.endpoint);
    let hash = sha256_hex(id.as_bytes())[..16].to_string();
    Some(DestinationFingerprint {
        id,
        hash,
        identity,
        is_loopback: normalized.is_loopback,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrivacyErrorCode {
    PrivacyProcessingDenied,
    PrivacyPersistenceDenied,
    PrivacyDisclosureDenied,
    PrivacyDestinationUnknown,
    PrivacyDestinationMismatch,
    PrivacyClassificationUnknown,
    PrivacyPromptBlocked,
    PrivacyToolBlocked,
    PrivacyBashBlocked,
    PrivacyWebBlocked,
    PrivacyPluginBlocked,
    PrivacySubagentMismatch,
    PrivacyReplayBlocked,
    PrivacySnapshotSkipped,
    McpProcessExited,
    McpHttpError,
    McpInvalidJson,
    McpRpcError,
    McpToolError,
    McpTimeout,
    McpAborted,
    McpTransportError,
    ToolExecError,
}

impl PrivacyErrorCode {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::PrivacyProcessingDenied => "PRIVACY_PROCESSING_DENIED",
            Self::PrivacyPersistenceDenied => "PRIVACY_PERSISTENCE_DENIED",
            Self::PrivacyDisclosureDenied => "PRIVACY_DISCLOSURE_DENIED",
            Self::PrivacyDestinationUnknown => "PRIVACY_DESTINATION_UNKNOWN",
            Self::PrivacyDestinationMismatch => "PRIVACY_DESTINATION_MISMATCH",
            Self::PrivacyClassificationUnknown => "PRIVACY_CLASSIFICATION_UNKNOWN",
            Self::PrivacyPromptBlocked => "PRIVACY_PROMPT_BLOCKED",
            Self::PrivacyToolBlocked => "PRIVACY_TOOL_BLOCKED",
            Self::PrivacyBashBlocked => "PRIVACY_BASH_BLOCKED",
            Self::PrivacyWebBlocked => "PRIVACY_WEB_BLOCKED",
            Self::PrivacyPluginBlocked => "PRIVACY_PLUGIN_BLOCKED",
            Self::PrivacySubagentMismatch => "PRIVACY_SUBAGENT_MISMATCH",
            Self::PrivacyReplayBlocked => "PRIVACY_REPLAY_BLOCKED",
            Self::PrivacySnapshotSkipped => "PRIVACY_SNAPSHOT_SKIPPED",
            Self::McpProcessExited => "MCP_PROCESS_EXITED",
            Self::McpHttpError => "MCP_HTTP_ERROR",
            Self::McpInvalidJson => "MCP_INVALID_JSON",
            Self::McpRpcError => "MCP_RPC_ERROR",
            Self::McpToolError => "MCP_TOOL_ERROR",
            Self::McpTimeout => "MCP_TIMEOUT",
            Self::McpAborted => "MCP_ABORTED",
            Self::McpTransportError => "MCP_TRANSPORT_ERROR",
            Self::ToolExecError => "TOOL_EXEC_ERROR",
        }
    }
}

impl fmt::Display for PrivacyErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrivacyDenial {
    pub code: PrivacyErrorCode,
    pub message: String,
}

impl PrivacyDenial {
    pub fn new(code: PrivacyErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for PrivacyDenial {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for PrivacyDenial {}

fn denial(code: PrivacyErrorCode, message: impl Into<String>) -> PrivacyDenial {
    PrivacyDenial::new(code, message)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DestinationSwitchDenial {
    pub requires_clean_session: bool,
    pub code: PrivacyErrorCode,
    pub message: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrivacyGrants {
    pub processing: bool,
    pub persistence: bool,
    pub disclosure_destination_id: Option<String>,
    pub disclosure_destination_hash: Option<String>,
    pub http_mcp_destinations: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ResolvedLocalPath {
    pub real_path: PathBuf,
    pub alias: Option<String>,
    pub restricted: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PrivacyStatusSummary {
    pub privacy_mode: bool,
    pub tainted: bool,
    pub persistence_frozen: bool,
    pub grants: PrivacyGrants,
    pub bound_destination_id: Option<String>,
    pub alias_count: usize,
    pub restricted_path_rule_count: usize,
    pub restricted_mcp_count: usize,
}

fn absolute_path(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

/// Canonical path without Windows verbatim prefixes, matching privacy comparisons.
fn plain_canonical(path: &Path) -> PathBuf {
    strip_verbatim(&canonical_path(path))
}

fn paths_equal(a: &Path, b: &Path) -> bool {
    is_inside(a, b) && is_inside(b, a)
}

fn path_key(path: &Path) -> String {
    let plain = strip_verbatim(path);
    let text = plain.to_string_lossy().into_owned();
    if cfg!(target_os = "linux") {
        text
    } else {
        text.to_lowercase()
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

fn is_glob_pattern(rule: &str) -> bool {
    rule.chars()
        .any(|ch| matches!(ch, '*' | '?' | '[' | ']' | '{' | '}'))
}

fn compile_glob(pattern: &str) -> Option<globset::GlobMatcher> {
    globset::GlobBuilder::new(pattern)
        .literal_separator(false)
        .build()
        .ok()
        .map(|glob| glob.compile_matcher())
}

/// Returns `None` when `pattern` is a malformed glob so callers can fail closed instead of
/// silently treating the rule as unmatched.
fn glob_match(pattern: &str, candidate: &str) -> Option<bool> {
    compile_glob(pattern).map(|matcher| matcher.is_match(candidate))
}

fn validate_restricted_path_rules(path: &Path, rules: &[String]) -> Result<(), PrivacyError> {
    for rule in rules {
        let normalized = rule.replace('\\', "/");
        if is_glob_pattern(&normalized) && compile_glob(&normalized).is_none() {
            return Err(invalid_field(
                path,
                "restrictedPaths",
                format!("malformed restricted path glob \"{rule}\""),
            ));
        }
    }
    Ok(())
}

fn relative_posix(base: &Path, path: &Path) -> Option<String> {
    let base = strip_verbatim(base);
    let path = strip_verbatim(path);
    let (base_cmp, path_cmp) = if cfg!(windows) {
        (
            PathBuf::from(base.to_string_lossy().to_lowercase()),
            PathBuf::from(path.to_string_lossy().to_lowercase()),
        )
    } else {
        (base, path)
    };
    let relative = path_cmp.strip_prefix(&base_cmp).ok()?;
    let parts: Vec<String> = relative
        .components()
        .filter_map(|component| match component {
            Component::Normal(part) => Some(part.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect();
    if parts.is_empty() {
        Some(String::new())
    } else {
        Some(parts.join("/"))
    }
}

/// Session-local privacy state with independent ephemeral grants, canonical restricted-path
/// classification, persistence freezing and destination-bound disclosure checks.
pub struct PrivacySessionState {
    root_cwd: PathBuf,
    root_real: PathBuf,
    cwd: PathBuf,
    policy: PrivacyPolicy,
    protected_paths: Vec<PathBuf>,
    privacy_mode: bool,
    tainted: bool,
    persistence_frozen: bool,
    processing_grant: bool,
    persistence_grant: bool,
    disclosure_dest_id: Option<String>,
    disclosure_dest_hash: Option<String>,
    bound_dest_id: Option<String>,
    bound_dest_hash: Option<String>,
    http_mcp_destinations: BTreeSet<String>,
    path_to_alias: BTreeMap<String, String>,
    alias_to_path: BTreeMap<String, PathBuf>,
    next_alias: u64,
    strict_path_mode: bool,
}

impl PrivacySessionState {
    pub fn new(cwd: &Path, policy: PrivacyPolicy, protected_paths: &[PathBuf]) -> Self {
        let root_cwd = lexical_normalize(&absolute_path(cwd));
        let root_real = plain_canonical(&root_cwd);
        let protected_paths = protected_paths
            .iter()
            .map(|path| canonical_path(path))
            .collect();
        Self {
            root_cwd,
            root_real: root_real.clone(),
            cwd: root_real,
            privacy_mode: policy.privacy_mode,
            policy,
            protected_paths,
            tainted: false,
            persistence_frozen: false,
            processing_grant: false,
            persistence_grant: false,
            disclosure_dest_id: None,
            disclosure_dest_hash: None,
            bound_dest_id: None,
            bound_dest_hash: None,
            http_mcp_destinations: BTreeSet::new(),
            path_to_alias: BTreeMap::new(),
            alias_to_path: BTreeMap::new(),
            next_alias: 1,
            strict_path_mode: false,
        }
    }

    /// Enable fail-closed path classification: paths that do not match a restricted rule become
    /// `Unknown` instead of `Standard`.
    pub fn set_strict_path_mode(&mut self, enabled: bool) {
        self.strict_path_mode = enabled;
    }

    pub fn policy(&self) -> &PrivacyPolicy {
        &self.policy
    }

    pub fn is_privacy_mode(&self) -> bool {
        self.privacy_mode
    }

    pub fn set_privacy_mode(&mut self, enabled: bool) -> Result<(), PrivacyDenial> {
        if !enabled {
            if self.policy.privacy_mode {
                return Err(denial(
                    PrivacyErrorCode::PrivacyToolBlocked,
                    "privacy mode is enabled by policy and cannot be disabled",
                ));
            }
            if self.tainted {
                return Err(denial(
                    PrivacyErrorCode::PrivacyToolBlocked,
                    "privacy mode cannot be disabled while the session is tainted with restricted data",
                ));
            }
            self.privacy_mode = false;
            return Ok(());
        }
        self.privacy_mode = true;
        Ok(())
    }

    pub fn is_tainted(&self) -> bool {
        self.tainted
    }

    pub fn is_persistence_frozen(&self) -> bool {
        self.persistence_frozen
    }

    pub fn persistence_frozen(&self) -> bool {
        self.persistence_frozen
    }

    pub fn has_restricted_rules(&self) -> bool {
        !self.policy.restricted_paths.is_empty() || !self.policy.restricted_mcp_servers.is_empty()
    }

    pub fn has_restricted_path_rules(&self) -> bool {
        !self.policy.restricted_paths.is_empty()
    }

    pub fn is_guarded(&self) -> bool {
        self.is_privacy_mode()
            || self.is_tainted()
            || self.has_restricted_rules()
            || self.policy.require_mcp_classification
    }

    pub fn grants(&self) -> PrivacyGrants {
        PrivacyGrants {
            processing: self.processing_grant,
            persistence: self.persistence_grant,
            disclosure_destination_id: self.disclosure_dest_id.clone(),
            disclosure_destination_hash: self.disclosure_dest_hash.clone(),
            http_mcp_destinations: self.http_mcp_destinations.iter().cloned().collect(),
        }
    }

    pub fn bound_destination_id(&self) -> Option<&str> {
        self.bound_dest_id
            .as_deref()
            .or(self.disclosure_dest_id.as_deref())
    }

    pub fn grant_processing(&mut self) {
        self.processing_grant = true;
    }

    pub fn grant_persistence(&mut self) {
        self.persistence_grant = true;
    }

    pub fn grant_disclosure(&mut self, dest: &DestinationFingerprint) {
        self.disclosure_dest_id = Some(dest.id.clone());
        self.disclosure_dest_hash = Some(dest.hash.clone());
        if self.bound_dest_id.is_none() {
            self.bound_dest_id = Some(dest.id.clone());
            self.bound_dest_hash = Some(dest.hash.clone());
        }
    }

    pub fn grant_http_mcp_destination(&mut self, raw_endpoint: &str) -> bool {
        match normalize_endpoint(raw_endpoint) {
            Some(normalized) => {
                self.http_mcp_destinations.insert(normalized.endpoint);
                true
            }
            None => false,
        }
    }

    /// Revoke one grant kind, or all grants when `kind` is `None`.
    pub fn revoke(&mut self, kind: Option<PrivacyGrantKind>) {
        match kind {
            None => {
                self.processing_grant = false;
                self.persistence_grant = false;
                self.disclosure_dest_id = None;
                self.disclosure_dest_hash = None;
                self.http_mcp_destinations.clear();
            }
            Some(PrivacyGrantKind::Processing) => self.processing_grant = false,
            Some(PrivacyGrantKind::Persistence) => self.persistence_grant = false,
            Some(PrivacyGrantKind::Disclosure) => {
                self.disclosure_dest_id = None;
                self.disclosure_dest_hash = None;
                self.http_mcp_destinations.clear();
            }
        }
    }

    pub fn revoke_all(&mut self) {
        self.revoke(None);
    }

    /// Mark the session tainted and freeze disk persistence before restricted data is returned,
    /// unless safe metadata persistence was explicitly granted beforehand.
    pub fn freeze_persistence_before_restricted(&mut self) {
        self.tainted = true;
        if !self.persistence_grant {
            self.persistence_frozen = true;
        }
    }

    /// Unconditionally freeze persistence. Once frozen, every `can_persist` check fails.
    pub fn freeze_persistence(&mut self) {
        self.persistence_frozen = true;
    }

    pub fn can_persist(&self, kind: PersistKind) -> bool {
        if !self.tainted && !self.persistence_frozen {
            return true;
        }
        if !self.persistence_grant || self.persistence_frozen {
            return false;
        }
        // Even with persistence granted, raw/derivative content artifacts stay disabled for
        // tainted sessions; only safe session metadata and sanitized entries may be persisted.
        !matches!(
            kind,
            PersistKind::Spill
                | PersistKind::Archive
                | PersistKind::Memory
                | PersistKind::Export
                | PersistKind::Subagent
        )
    }

    pub fn can_use_shell(&self) -> Result<(), PrivacyDenial> {
        if self.is_guarded() {
            return Err(denial(
                PrivacyErrorCode::PrivacyBashBlocked,
                "shell execution is blocked while privacy mode, restricted rules, or tainted restricted data are active",
            ));
        }
        Ok(())
    }

    pub fn can_use_web(&self) -> Result<(), PrivacyDenial> {
        if self.is_guarded() {
            return Err(denial(
                PrivacyErrorCode::PrivacyWebBlocked,
                "web access is blocked while privacy mode, restricted rules, or tainted restricted data are active",
            ));
        }
        Ok(())
    }

    pub fn can_use_plugin(&self, tool_name: &str) -> Result<(), PrivacyDenial> {
        if self.is_guarded() {
            return Err(denial(
                PrivacyErrorCode::PrivacyPluginBlocked,
                format!(
                    "plugin tool \"{tool_name}\" is blocked while privacy mode, restricted rules, or tainted restricted data are active"
                ),
            ));
        }
        Ok(())
    }

    fn canonical_target(&self, target_path: &Path, cwd: Option<&Path>) -> PathBuf {
        let base = cwd
            .map(|base| {
                if base.is_absolute() {
                    base.to_path_buf()
                } else {
                    self.root_cwd.join(base)
                }
            })
            .unwrap_or_else(|| self.root_cwd.clone());
        let joined = if target_path.is_absolute() {
            target_path.to_path_buf()
        } else {
            base.join(target_path)
        };
        plain_canonical(&lexical_normalize(&joined))
    }

    fn matches_rule(&self, real_path: &Path, rule: &str) -> bool {
        let raw_rule = rule.trim();
        if raw_rule.is_empty() {
            return false;
        }
        // A rule must not match the working directory root itself as "everything".
        if paths_equal(real_path, &self.cwd)
            || paths_equal(real_path, &self.root_real)
            || paths_equal(real_path, &self.root_cwd)
        {
            return false;
        }
        let normalized_rule = raw_rule.replace('\\', "/");
        if is_glob_pattern(&normalized_rule) {
            let mut rels = BTreeSet::new();
            for base in [&self.cwd, &self.root_real, &self.root_cwd] {
                if let Some(rel) = relative_posix(base, real_path)
                    && !rel.is_empty()
                    && !rel.starts_with("..")
                {
                    rels.insert(rel);
                }
            }
            let patterns = if normalized_rule.contains('/') {
                vec![normalized_rule.clone()]
            } else {
                vec![normalized_rule.clone(), format!("**/{normalized_rule}")]
            };
            // A malformed restricted glob must fail closed (Restricted), never silently compile
            // to "no match" and downgrade the path to Standard.
            for pattern in &patterns {
                if compile_glob(pattern).is_none() {
                    return true;
                }
            }
            for rel in &rels {
                for pattern in &patterns {
                    if glob_match(pattern, rel).unwrap_or(true) {
                        return true;
                    }
                }
            }
            if !normalized_rule.contains('/')
                && let Some(basename) = real_path.file_name().and_then(|name| name.to_str())
                && glob_match(&normalized_rule, basename).unwrap_or(true)
            {
                return true;
            }
            return false;
        }
        let expanded_raw = if let Some(rest) = raw_rule.strip_prefix("~/") {
            match home_dir() {
                Some(home) => home.join(rest),
                None => PathBuf::from(raw_rule),
            }
        } else {
            PathBuf::from(raw_rule)
        };
        let candidates = if expanded_raw.is_absolute() {
            vec![expanded_raw]
        } else {
            vec![
                self.cwd.join(&expanded_raw),
                self.root_real.join(&expanded_raw),
                self.root_cwd.join(&expanded_raw),
            ]
        };
        for candidate in candidates {
            let rule_real = plain_canonical(&candidate);
            if paths_equal(&rule_real, real_path) || is_inside(&rule_real, real_path) {
                return true;
            }
        }
        false
    }

    pub fn classify_path(&self, target_path: &Path, cwd: Option<&Path>) -> DataClassification {
        let real = self.canonical_target(target_path, cwd);
        for rule in &self.policy.restricted_paths {
            if self.matches_rule(&real, rule) {
                return DataClassification::Restricted;
            }
        }
        if self.strict_path_mode {
            DataClassification::Unknown
        } else {
            DataClassification::Standard
        }
    }

    pub fn classify_mcp_server(&self, server_name: &str) -> DataClassification {
        let name = server_name.trim();
        if self
            .policy
            .restricted_mcp_servers
            .iter()
            .any(|server| server == name)
        {
            return DataClassification::Restricted;
        }
        if self
            .policy
            .standard_mcp_servers
            .iter()
            .any(|server| server == name)
        {
            return DataClassification::Standard;
        }
        if self.privacy_mode
            || self.tainted
            || self.has_restricted_rules()
            || self.policy.require_mcp_classification
        {
            return DataClassification::Unknown;
        }
        DataClassification::Standard
    }

    pub fn can_expose_mcp_server(
        &self,
        server_name: &str,
        dest: Option<&DestinationFingerprint>,
    ) -> bool {
        match self.classify_mcp_server(server_name) {
            DataClassification::Standard => true,
            DataClassification::Unknown => false,
            DataClassification::Restricted => {
                if !self.processing_grant {
                    return false;
                }
                let Some(dest) = dest else {
                    return false;
                };
                let Some(dest_id) = self.disclosure_dest_id.as_deref() else {
                    return false;
                };
                dest_id == dest.id
                    && self.disclosure_dest_hash.as_deref() == Some(dest.hash.as_str())
            }
        }
    }

    /// Check access to a local stdio MCP server. `Unknown` denies, `Restricted` requires the
    /// processing grant and returns `Ok(true)` so callers freeze persistence before returning
    /// results, and `Standard` returns `Ok(false)`.
    pub fn check_mcp_server_access(&self, server_name: &str) -> Result<bool, PrivacyDenial> {
        match self.classify_mcp_server(server_name) {
            DataClassification::Standard => Ok(false),
            DataClassification::Unknown => Err(denial(
                PrivacyErrorCode::PrivacyClassificationUnknown,
                format!("MCP server \"{server_name}\" is not classified"),
            )),
            DataClassification::Restricted => {
                if self.processing_grant {
                    Ok(true)
                } else {
                    Err(denial(
                        PrivacyErrorCode::PrivacyProcessingDenied,
                        "local processing grant is required for restricted MCP server",
                    ))
                }
            }
        }
    }

    pub fn can_call_http_mcp(&self, server_name: &str, raw_url: &str) -> Result<(), PrivacyDenial> {
        if !self.is_guarded() {
            return Ok(());
        }
        match self.classify_mcp_server(server_name) {
            DataClassification::Unknown => {
                return Err(denial(
                    PrivacyErrorCode::PrivacyClassificationUnknown,
                    format!("MCP server \"{server_name}\" is not classified"),
                ));
            }
            DataClassification::Restricted if !self.processing_grant => {
                return Err(denial(
                    PrivacyErrorCode::PrivacyProcessingDenied,
                    "local processing grant is required for restricted MCP server",
                ));
            }
            _ => {}
        }
        let Some(normalized) = normalize_endpoint(raw_url) else {
            return Err(denial(
                PrivacyErrorCode::PrivacyToolBlocked,
                format!("MCP server \"{server_name}\" has an invalid endpoint"),
            ));
        };
        if !self.http_mcp_destinations.contains(&normalized.endpoint) {
            return Err(denial(
                PrivacyErrorCode::PrivacyDisclosureDenied,
                format!("HTTP MCP destination for \"{server_name}\" is not approved"),
            ));
        }
        Ok(())
    }

    /// Destination-bound disclosure check. Restricted/tainted data may only be sent to a
    /// destination that matches an explicit disclosure grant; denial happens before any approval.
    pub fn check_before_send(
        &mut self,
        dest: Option<&DestinationFingerprint>,
        purpose: SendPurpose,
    ) -> Result<(), PrivacyDenial> {
        if !self.is_guarded() && !self.tainted {
            return Ok(());
        }
        let Some(dest) = dest else {
            return Err(denial(
                PrivacyErrorCode::PrivacyDestinationUnknown,
                "outbound destination is unknown; refusing restricted disclosure",
            ));
        };
        if (!self.policy.restricted_mcp_servers.is_empty()
            || self.privacy_mode
            || self.policy.require_mcp_classification)
            && dest.id.is_empty()
        {
            return Err(denial(
                PrivacyErrorCode::PrivacyDestinationUnknown,
                "outbound destination identity is invalid",
            ));
        }
        if self.tainted {
            if let Some(bound_id) = &self.bound_dest_id {
                let bound_mismatch = bound_id != &dest.id
                    || self
                        .bound_dest_hash
                        .as_ref()
                        .is_some_and(|hash| hash != &dest.hash);
                if bound_mismatch {
                    if purpose == SendPurpose::Subagent {
                        return Err(denial(
                            PrivacyErrorCode::PrivacySubagentMismatch,
                            "subagent destination does not match the bound session destination",
                        ));
                    }
                    return Err(denial(
                        PrivacyErrorCode::PrivacyDestinationMismatch,
                        "destination differs from the bound restricted session destination",
                    ));
                }
            }
            if self.disclosure_dest_id.is_none() && self.disclosure_dest_hash.is_none() {
                return Err(denial(
                    PrivacyErrorCode::PrivacyDisclosureDenied,
                    "disclosure grant is required before sending restricted data",
                ));
            }
            let disclosure_matches = self.disclosure_dest_id.as_deref() == Some(dest.id.as_str())
                && self.disclosure_dest_hash.as_deref() == Some(dest.hash.as_str());
            if !disclosure_matches {
                if purpose == SendPurpose::Subagent {
                    return Err(denial(
                        PrivacyErrorCode::PrivacySubagentMismatch,
                        "subagent destination does not match the approved disclosure destination",
                    ));
                }
                return Err(denial(
                    PrivacyErrorCode::PrivacyDestinationMismatch,
                    "destination differs from the approved disclosure destination",
                ));
            }
            if self.bound_dest_id.is_none() {
                self.bound_dest_id = Some(dest.id.clone());
                self.bound_dest_hash = Some(dest.hash.clone());
            }
            return Ok(());
        }
        if self.privacy_mode && dest.id.is_empty() {
            return Err(denial(
                PrivacyErrorCode::PrivacyDestinationUnknown,
                "outbound destination identity is invalid",
            ));
        }
        Ok(())
    }

    /// Convenience wrapper for the normal turn purpose.
    pub fn check_send(
        &mut self,
        dest: Option<&DestinationFingerprint>,
    ) -> Result<(), PrivacyDenial> {
        self.check_before_send(dest, SendPurpose::Turn)
    }

    pub fn check_destination_switch(
        &self,
        next_dest: Option<&DestinationFingerprint>,
    ) -> Result<(), DestinationSwitchDenial> {
        if !self.tainted {
            return Ok(());
        }
        let current = self
            .bound_dest_id
            .as_deref()
            .or(self.disclosure_dest_id.as_deref());
        let current_hash = self
            .bound_dest_hash
            .as_deref()
            .or(self.disclosure_dest_hash.as_deref());
        let Some(next_dest) = next_dest else {
            return Err(DestinationSwitchDenial {
                requires_clean_session: true,
                code: PrivacyErrorCode::PrivacyReplayBlocked,
                message: "destination is unknown; start a clean session before switching"
                    .to_string(),
            });
        };
        if current == Some(next_dest.id.as_str())
            && current_hash.is_none_or(|hash| hash == next_dest.hash.as_str())
        {
            return Ok(());
        }
        Err(DestinationSwitchDenial {
            requires_clean_session: true,
            code: PrivacyErrorCode::PrivacyReplayBlocked,
            message: "switching destination with restricted session data requires a clean session"
                .to_string(),
        })
    }

    pub fn attach_local_path(
        &mut self,
        raw_path: &Path,
        cwd: Option<&Path>,
    ) -> Result<String, PrivacyDenial> {
        let base = cwd.unwrap_or(&self.root_cwd);
        let base_real = plain_canonical(&lexical_normalize(&absolute_path(base)));
        let real = self.canonical_target(raw_path, cwd);
        if !is_inside(&base_real, &real) {
            return Err(denial(
                PrivacyErrorCode::PrivacyPromptBlocked,
                "path is outside the working directory",
            ));
        }
        if crate::guard::is_protected_path(&real, &self.protected_paths) {
            return Err(denial(
                PrivacyErrorCode::PrivacyPromptBlocked,
                "path is protected",
            ));
        }
        Ok(self.alias_for_path(&real))
    }

    pub fn alias_for_path(&mut self, real_path: &Path) -> String {
        let resolved = if real_path.is_absolute() {
            real_path.to_path_buf()
        } else {
            self.root_cwd.join(real_path)
        };
        let real = plain_canonical(&resolved);
        let key = path_key(&real);
        if let Some(existing) = self.path_to_alias.get(&key) {
            return existing.clone();
        }
        let alias = format!("restricted://doc-{}", self.next_alias);
        self.next_alias += 1;
        self.path_to_alias.insert(key, alias.clone());
        self.alias_to_path.insert(alias.clone(), real);
        alias
    }

    pub fn is_alias(&self, value: &str) -> bool {
        let trimmed = value.trim();
        let Some(suffix) = trimmed.strip_prefix("restricted://doc-") else {
            return false;
        };
        !suffix.is_empty() && suffix.bytes().all(|byte| byte.is_ascii_digit())
    }

    pub fn resolve_local_alias(
        &mut self,
        alias_or_path: &str,
        cwd: Option<&Path>,
        require_processing_grant: bool,
    ) -> Result<ResolvedLocalPath, PrivacyDenial> {
        let base = cwd.unwrap_or(&self.root_cwd);
        let base_real = plain_canonical(&lexical_normalize(&absolute_path(base)));
        let trimmed = alias_or_path.trim();
        if self.is_alias(trimmed) {
            let Some(real) = self.alias_to_path.get(trimmed).cloned() else {
                return Err(denial(
                    PrivacyErrorCode::PrivacyPromptBlocked,
                    "unknown restricted alias",
                ));
            };
            if require_processing_grant && !self.processing_grant {
                return Err(denial(
                    PrivacyErrorCode::PrivacyProcessingDenied,
                    "local processing grant is required",
                ));
            }
            let judged = self.canonical_target(&real, cwd);
            if !is_inside(&base_real, &judged) || !paths_equal(&judged, &real) {
                return Err(denial(
                    PrivacyErrorCode::PrivacyProcessingDenied,
                    "restricted path is no longer valid inside the workspace",
                ));
            }
            if crate::guard::is_protected_path(&real, &self.protected_paths) {
                return Err(denial(
                    PrivacyErrorCode::PrivacyProcessingDenied,
                    "path is protected",
                ));
            }
            self.freeze_persistence_before_restricted();
            return Ok(ResolvedLocalPath {
                real_path: real,
                alias: Some(trimmed.to_string()),
                restricted: true,
            });
        }
        let classification = self.classify_path(Path::new(trimmed), cwd);
        if classification == DataClassification::Restricted {
            if require_processing_grant && !self.processing_grant {
                return Err(denial(
                    PrivacyErrorCode::PrivacyProcessingDenied,
                    "local processing grant is required",
                ));
            }
            let real = self.canonical_target(Path::new(trimmed), cwd);
            if !is_inside(&base_real, &real) {
                return Err(denial(
                    PrivacyErrorCode::PrivacyProcessingDenied,
                    "path is outside the working directory",
                ));
            }
            if crate::guard::is_protected_path(&real, &self.protected_paths) {
                return Err(denial(
                    PrivacyErrorCode::PrivacyProcessingDenied,
                    "path is protected",
                ));
            }
            self.freeze_persistence_before_restricted();
            let alias = self.alias_for_path(&real);
            return Ok(ResolvedLocalPath {
                real_path: real,
                alias: Some(alias),
                restricted: true,
            });
        }
        let real = self.canonical_target(Path::new(trimmed), cwd);
        if !is_inside(&base_real, &real) {
            return Err(denial(
                PrivacyErrorCode::PrivacyProcessingDenied,
                "path is outside the working directory",
            ));
        }
        if crate::guard::is_protected_path(&real, &self.protected_paths) {
            return Err(denial(
                PrivacyErrorCode::PrivacyProcessingDenied,
                "path is protected",
            ));
        }
        Ok(ResolvedLocalPath {
            real_path: real,
            alias: None,
            restricted: false,
        })
    }

    pub fn mark_resumed_restricted(&mut self, meta: &SessionPrivacyMetadata) {
        if meta.restricted {
            self.tainted = true;
            self.persistence_frozen = true;
            self.bound_dest_id = meta.destination_id.clone();
            self.bound_dest_hash = meta.destination_hash.clone();
        }
        // Never restore grants on resume.
        self.processing_grant = false;
        self.persistence_grant = false;
        self.disclosure_dest_id = None;
        self.disclosure_dest_hash = None;
        self.http_mcp_destinations.clear();
    }

    pub fn reset_for_clean_session(&mut self) {
        self.tainted = false;
        self.persistence_frozen = false;
        self.processing_grant = false;
        self.persistence_grant = false;
        self.disclosure_dest_id = None;
        self.disclosure_dest_hash = None;
        self.bound_dest_id = None;
        self.bound_dest_hash = None;
        self.http_mcp_destinations.clear();
        self.path_to_alias.clear();
        self.alias_to_path.clear();
        self.next_alias = 1;
    }

    pub fn safe_persistence_metadata(&self) -> Option<SessionPrivacyMetadata> {
        if !self.tainted {
            return None;
        }
        let destination_id = self
            .bound_dest_id
            .clone()
            .or_else(|| self.disclosure_dest_id.clone());
        let destination_hash = self
            .bound_dest_hash
            .clone()
            .or_else(|| self.disclosure_dest_hash.clone());
        Some(SessionPrivacyMetadata {
            restricted: true,
            destination_id,
            destination_hash,
        })
    }

    pub fn status_summary(&self) -> PrivacyStatusSummary {
        PrivacyStatusSummary {
            privacy_mode: self.is_privacy_mode(),
            tainted: self.tainted,
            persistence_frozen: self.persistence_frozen,
            grants: self.grants(),
            bound_destination_id: self.bound_destination_id().map(str::to_string),
            alias_count: self.alias_to_path.len(),
            restricted_path_rule_count: self.policy.restricted_paths.len(),
            restricted_mcp_count: self.policy.restricted_mcp_servers.len(),
        }
    }
}

// Serialization for session privacy metadata lives here so both the privacy engine and session
// store share the exact safe camelCase wire fields.
impl Serialize for SessionPrivacyMetadata {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Repr<'a> {
            restricted: bool,
            #[serde(skip_serializing_if = "Option::is_none")]
            destination_id: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            destination_hash: Option<&'a str>,
        }
        Repr {
            restricted: self.restricted,
            destination_id: self.destination_id.as_deref(),
            destination_hash: self.destination_hash.as_deref(),
        }
        .serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for SessionPrivacyMetadata {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        struct Repr {
            restricted: bool,
            #[serde(default)]
            destination_id: Option<String>,
            #[serde(default)]
            destination_hash: Option<String>,
        }
        let repr = Repr::deserialize(deserializer)?;
        Ok(Self {
            restricted: repr.restricted,
            destination_id: repr.destination_id,
            destination_hash: repr.destination_hash,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let xlr_dir = dir.path().join("xlr");
        let cwd = dir.path().join("work");
        fs::create_dir_all(&xlr_dir).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        (dir, cwd, xlr_dir)
    }

    fn write_json(path: &Path, value: &Value) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).unwrap();
        }
        fs::write(path, serde_json::to_string_pretty(value).unwrap()).unwrap();
    }

    #[test]
    fn loads_valid_global_and_project_policy() {
        let (_dir, cwd, xlr_dir) = setup();
        write_json(
            &privacy_policy_path(&xlr_dir),
            &json!({
                "version": 1,
                "privacyMode": false,
                "restrictedPaths": ["restricted/**"],
                "restrictedMcpServers": ["secret_mcp"],
                "standardMcpServers": ["public_mcp"],
                "requireMcpClassification": false,
                "summary": {
                    "allowedFields": ["Status", "Count"],
                    "deniedFields": ["operator"],
                    "maxRows": 5,
                    "maxBytes": 2048,
                    "maxFieldLength": 80
                }
            }),
        );
        let policy = load_privacy_policy(&cwd, &xlr_dir).unwrap();
        assert_eq!(policy.version, 1);
        assert!(!policy.privacy_mode);
        assert_eq!(policy.restricted_paths, vec!["restricted/**"]);
        assert_eq!(policy.restricted_mcp_servers, vec!["secret_mcp"]);
        assert_eq!(policy.standard_mcp_servers, vec!["public_mcp"]);
        assert_eq!(
            policy.summary.allowed_fields.as_deref(),
            Some(&["status".to_string(), "count".to_string()][..])
        );
        assert!(
            policy
                .summary
                .denied_fields
                .contains(&"operator".to_string())
        );
        assert_eq!(policy.summary.max_rows, 5);
        assert_eq!(policy.summary.max_bytes, 2048);
        assert_eq!(policy.summary.max_field_length, 80);
    }

    #[test]
    fn missing_policies_yield_safe_defaults_and_force_mode_works() {
        let (_dir, cwd, xlr_dir) = setup();
        let policy = load_privacy_policy(&cwd, &xlr_dir).unwrap();
        assert_eq!(policy, PrivacyPolicy::default());
        assert!(!policy.privacy_mode);
        let forced = load_privacy_policy_with_options(
            &cwd,
            &xlr_dir,
            PrivacyLoadOptions {
                force_privacy_mode: true,
            },
        )
        .unwrap();
        assert!(forced.privacy_mode);
        assert_eq!(
            PrivacyPolicy::default().summary.denied_fields,
            default_denied_fields()
        );
    }

    #[test]
    fn corrupt_wrong_version_unreadable_and_unknown_fields_fail_closed() {
        let (_dir, cwd, xlr_dir) = setup();
        let global_path = privacy_policy_path(&xlr_dir);
        fs::write(&global_path, "{ not valid json").unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::CorruptJson { .. }), "{err}");

        fs::write(&global_path, r#"{"version": 2, "privacyMode": true}"#).unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(
            matches!(err, PrivacyError::UnsupportedVersion { .. }),
            "{err}"
        );

        fs::write(&global_path, r#"{"version": 1, "privacyMode": "yes"}"#).unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::InvalidField { .. }), "{err}");

        fs::write(&global_path, r#"{"version": 1, "unknownRule": true}"#).unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::UnknownField { .. }), "{err}");

        fs::write(&global_path, r#"{"version": 1, "restrictedPaths": "nope"}"#).unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::InvalidField { .. }), "{err}");

        fs::write(&global_path, r#"{"version": 1, "summary": {"bogus": 1}}"#).unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::UnknownField { .. }), "{err}");

        fs::write(
            &global_path,
            r#"{"version": 1, "summary": {"maxRows": -1}}"#,
        )
        .unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::InvalidField { .. }), "{err}");

        // A directory at the policy path is unreadable/not a regular file -> hard error.
        fs::remove_file(&global_path).unwrap();
        fs::create_dir_all(&global_path).unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::Policy { .. }), "{err}");
        fs::remove_dir(&global_path).unwrap();

        // Corrupt project policy also fails closed even when global is valid.
        write_json(&global_path, &json!({"version": 1, "privacyMode": false}));
        let project_path = project_privacy_policy_path(&cwd);
        fs::create_dir_all(project_path.parent().unwrap()).unwrap();
        fs::write(&project_path, "[1,2,3]").unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::InvalidField { .. }), "{err}");
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_policy_file_or_directory_fails_closed() {
        let (dir, cwd, xlr_dir) = setup();
        let real_policy = dir.path().join("real.json");
        write_json(&real_policy, &json!({"version": 1, "privacyMode": false}));
        let global_path = privacy_policy_path(&xlr_dir);
        std::os::unix::fs::symlink(&real_policy, &global_path).unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::Symlink { .. }), "{err}");
        fs::remove_file(&global_path).unwrap();

        let fake_xlr = dir.path().join("other_xlr");
        fs::create_dir_all(&fake_xlr).unwrap();
        write_json(
            &fake_xlr.join("privacy.json"),
            &json!({"version": 1, "privacyMode": false}),
        );
        fs::remove_dir_all(&xlr_dir).unwrap();
        std::os::unix::fs::symlink(&fake_xlr, &xlr_dir).unwrap();
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::Policy { .. }), "{err}");
    }

    #[test]
    fn merge_only_tightens_global_policy() {
        let global = PrivacyPolicy {
            version: 1,
            privacy_mode: false,
            restricted_paths: vec!["restricted".to_string()],
            restricted_mcp_servers: vec!["g".to_string()],
            standard_mcp_servers: vec!["std_a".to_string(), "std_b".to_string()],
            require_mcp_classification: false,
            summary: StructuredSummaryPolicy {
                allowed_fields: Some(vec!["a".to_string(), "b".to_string()]),
                denied_fields: vec!["operator".to_string(), "x".to_string()],
                max_rows: 50,
                max_bytes: 4096,
                max_field_length: 100,
            },
        };
        let project = PrivacyPolicy {
            version: 1,
            privacy_mode: true,
            restricted_paths: vec!["other".to_string()],
            restricted_mcp_servers: vec!["std_a".to_string(), "p".to_string()],
            // A project can never whitelist servers.
            standard_mcp_servers: vec!["evil".to_string()],
            require_mcp_classification: true,
            summary: StructuredSummaryPolicy {
                allowed_fields: Some(vec!["b".to_string(), "c".to_string()]),
                denied_fields: vec!["y".to_string()],
                max_rows: 10,
                max_bytes: 1024,
                max_field_length: 20,
            },
        };
        let merged = merge_privacy_policies(&global, &project);
        assert!(merged.privacy_mode);
        assert!(merged.require_mcp_classification);
        assert_eq!(merged.restricted_paths, vec!["restricted", "other"]);
        assert_eq!(merged.restricted_mcp_servers, vec!["g", "std_a", "p"]);
        assert_eq!(merged.standard_mcp_servers, vec!["std_b"]);
        assert_eq!(merged.summary.allowed_fields, Some(vec!["b".to_string()]));
        assert!(
            merged
                .summary
                .denied_fields
                .contains(&"operator".to_string())
        );
        assert!(merged.summary.denied_fields.contains(&"x".to_string()));
        assert!(merged.summary.denied_fields.contains(&"y".to_string()));
        assert_eq!(merged.summary.max_rows, 10);
        assert_eq!(merged.summary.max_bytes, 1024);
        assert_eq!(merged.summary.max_field_length, 20);

        // A project-only policy never populates standardMcpServers.
        let (_dir, cwd, xlr_dir) = setup();
        write_json(
            &project_privacy_policy_path(&cwd),
            &json!({
                "version": 1,
                "restrictedPaths": ["secret"],
                "standardMcpServers": ["attempt"],
                "summary": {"maxRows": 3}
            }),
        );
        let loaded = load_privacy_policy(&cwd, &xlr_dir).unwrap();
        assert!(!loaded.privacy_mode);
        assert_eq!(loaded.restricted_paths, vec!["secret"]);
        assert!(loaded.standard_mcp_servers.is_empty());
        assert_eq!(loaded.summary.max_rows, 3);
    }

    #[test]
    fn destination_fingerprint_normalizes_userinfo_query_fragment_and_trailing_slash() {
        let a = compute_destination_fingerprint(
            "https://user:pass@Example.COM:443/v1/chat/?api_key=secret#frag",
            " Chat-Completions ",
            " model-a ",
            None,
        )
        .unwrap();
        assert_eq!(a.identity.profile_id, "env");
        assert_eq!(a.identity.protocol, "chat-completions");
        assert_eq!(a.identity.endpoint, "https://example.com/v1/chat");
        assert_eq!(a.identity.model, "model-a");
        assert_eq!(
            a.id,
            "env|chat-completions|https://example.com/v1/chat|model-a"
        );
        assert_eq!(a.hash.len(), 16);
        assert!(
            a.hash
                .chars()
                .all(|ch| ch.is_ascii_hexdigit() && !ch.is_ascii_uppercase())
        );
        assert_eq!(a.hash, sha256_hex(a.id.as_bytes())[..16]);
        assert!(!a.is_loopback);

        let b = compute_destination_fingerprint(
            "https://example.com/v1/chat",
            "chat-completions",
            "model-a",
            Some("prod"),
        )
        .unwrap();
        assert_eq!(b.identity.profile_id, "prod");
        assert_ne!(a.id, b.id);
        assert_ne!(a.hash, b.hash);

        // Different userinfo/query/fragment/trailing slash normalize to the same fingerprint.
        let c = compute_destination_fingerprint(
            "https://other:secret@example.com/v1/chat///?x=1#y",
            "chat-completions",
            "model-a",
            None,
        )
        .unwrap();
        assert_eq!(a.id, c.id);
        assert_eq!(a.hash, c.hash);

        // Model, protocol, endpoint and profile all participate in the identity.
        let d = compute_destination_fingerprint(
            "https://example.com/v1/chat",
            "responses",
            "model-a",
            None,
        )
        .unwrap();
        assert_ne!(a.id, d.id);
        let e = compute_destination_fingerprint(
            "https://example.com/v1/chat",
            "chat-completions",
            "model-b",
            None,
        )
        .unwrap();
        assert_ne!(a.id, e.id);
        let f = compute_destination_fingerprint(
            "https://example.com/v1/other",
            "chat-completions",
            "model-a",
            None,
        )
        .unwrap();
        assert_ne!(a.id, f.id);

        let loopback = compute_destination_fingerprint(
            "http://localhost:8080/v1/",
            "chat-completions",
            "m",
            None,
        )
        .unwrap();
        assert!(loopback.is_loopback);
        assert_eq!(loopback.identity.endpoint, "http://localhost:8080/v1");
        assert_eq!(
            normalize_endpoint("http://[::1]:80/").unwrap().endpoint,
            "http://[::1]"
        );
        assert!(normalize_endpoint("ftp://example.com").is_none());
        assert!(normalize_endpoint("not a url").is_none());
        assert!(compute_destination_fingerprint("https://example.com", "", "m", None).is_none());
    }

    fn restricted_state(cwd: &Path, xlr_dir: &Path) -> PrivacySessionState {
        let policy = PrivacyPolicy {
            version: 1,
            privacy_mode: false,
            restricted_paths: vec!["restricted".to_string(), "restricted/**".to_string()],
            restricted_mcp_servers: vec!["restricted_mcp".to_string()],
            standard_mcp_servers: vec!["standard_mcp".to_string()],
            require_mcp_classification: false,
            summary: StructuredSummaryPolicy::default(),
        };
        let _ = xlr_dir;
        PrivacySessionState::new(cwd, policy, &[])
    }

    #[test]
    fn classifies_restricted_paths_and_mcp_servers() {
        let (_dir, cwd, xlr_dir) = setup();
        fs::create_dir_all(cwd.join("restricted")).unwrap();
        fs::write(cwd.join("restricted").join("secret.csv"), "operator,value").unwrap();
        fs::write(cwd.join("normal.txt"), "ok").unwrap();
        let state = restricted_state(&cwd, &xlr_dir);
        assert_eq!(
            state.classify_path(Path::new("restricted/secret.csv"), Some(&cwd)),
            DataClassification::Restricted
        );
        assert_eq!(
            state.classify_path(Path::new("normal.txt"), Some(&cwd)),
            DataClassification::Standard
        );
        assert_eq!(
            state.classify_mcp_server("restricted_mcp"),
            DataClassification::Restricted
        );
        assert_eq!(
            state.classify_mcp_server("standard_mcp"),
            DataClassification::Standard
        );
        // With restricted rules present an unclassified server is Unknown (fail-closed).
        assert_eq!(
            state.classify_mcp_server("unclassified"),
            DataClassification::Unknown
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_into_restricted_directory_is_restricted() {
        let (dir, cwd, xlr_dir) = setup();
        fs::create_dir_all(cwd.join("restricted")).unwrap();
        fs::write(cwd.join("restricted").join("secret.csv"), "secret").unwrap();
        let outside = dir.path().join("outside_secret.txt");
        fs::write(&outside, "outside secret").unwrap();
        // A symlink inside cwd pointing at a restricted file, and a symlinked directory whose
        // target is the restricted directory, must both classify as Restricted after canonicalizing.
        std::os::unix::fs::symlink(
            cwd.join("restricted").join("secret.csv"),
            cwd.join("link.csv"),
        )
        .unwrap();
        std::os::unix::fs::symlink(cwd.join("restricted"), cwd.join("link_dir")).unwrap();
        std::os::unix::fs::symlink(&outside, cwd.join("outside_link.txt")).unwrap();
        let state = restricted_state(&cwd, &xlr_dir);
        assert_eq!(
            state.classify_path(Path::new("link.csv"), Some(&cwd)),
            DataClassification::Restricted
        );
        assert_eq!(
            state.classify_path(Path::new("link_dir/secret.csv"), Some(&cwd)),
            DataClassification::Restricted
        );
        assert_eq!(
            state.classify_path(Path::new("outside_link.txt"), Some(&cwd)),
            DataClassification::Standard
        );
    }

    #[test]
    fn persistence_freezes_before_restricted_access_unless_granted() {
        let (_dir, cwd, xlr_dir) = setup();
        fs::create_dir_all(cwd.join("restricted")).unwrap();
        fs::write(cwd.join("restricted").join("secret.csv"), "secret").unwrap();
        let mut state = restricted_state(&cwd, &xlr_dir);
        assert!(state.can_persist(PersistKind::Session));
        assert!(!state.is_persistence_frozen());
        // Restricted alias resolution freezes persistence before data is returned.
        let err = state
            .resolve_local_alias("restricted/secret.csv", Some(&cwd), true)
            .unwrap_err();
        assert_eq!(err.code, PrivacyErrorCode::PrivacyProcessingDenied);
        state.grant_processing();
        let resolved = state
            .resolve_local_alias("restricted/secret.csv", Some(&cwd), true)
            .unwrap();
        assert!(resolved.restricted);
        assert!(resolved.alias.unwrap().starts_with("restricted://doc-"));
        assert!(state.is_tainted());
        assert!(state.is_persistence_frozen());
        for kind in [
            PersistKind::Session,
            PersistKind::Transcript,
            PersistKind::Summary,
            PersistKind::Spill,
            PersistKind::Memory,
        ] {
            assert!(!state.can_persist(kind), "{kind:?}");
        }

        // With an explicit safe-metadata persistence grant made before restricted access, only
        // safe session metadata entries remain persistable; raw artifacts stay denied.
        let mut granted = restricted_state(&cwd, &xlr_dir);
        granted.grant_persistence();
        granted.freeze_persistence_before_restricted();
        assert!(!granted.is_persistence_frozen());
        assert!(granted.can_persist(PersistKind::Session));
        assert!(granted.can_persist(PersistKind::Transcript));
        assert!(granted.can_persist(PersistKind::Summary));
        assert!(!granted.can_persist(PersistKind::Spill));
        assert!(!granted.can_persist(PersistKind::Archive));
        assert!(!granted.can_persist(PersistKind::Memory));
        assert!(!granted.can_persist(PersistKind::Export));
        assert!(!granted.can_persist(PersistKind::Subagent));
        granted.freeze_persistence();
        assert!(granted.is_persistence_frozen());
        assert!(!granted.can_persist(PersistKind::Session));
    }

    #[test]
    fn destination_bound_disclosure_and_mismatch_denial() {
        let (_dir, cwd, xlr_dir) = setup();
        let mut state = restricted_state(&cwd, &xlr_dir);
        let dest_a = compute_destination_fingerprint(
            "https://api.example.com/v1",
            "chat-completions",
            "model-a",
            None,
        )
        .unwrap();
        let dest_b = compute_destination_fingerprint(
            "https://api.example.com/v1",
            "chat-completions",
            "model-b",
            None,
        )
        .unwrap();
        let dest_a_loopback = compute_destination_fingerprint(
            "http://127.0.0.1:8080/v1",
            "chat-completions",
            "model-a",
            None,
        )
        .unwrap();
        assert!(dest_a_loopback.is_loopback);
        // Loopback is informational only: no auto-grant of disclosure.
        state.grant_processing();
        state.freeze_persistence_before_restricted();
        state.grant_disclosure(&dest_a);

        assert!(
            state
                .check_before_send(Some(&dest_a), SendPurpose::Turn)
                .is_ok()
        );
        let mismatch = state
            .check_before_send(Some(&dest_b), SendPurpose::Turn)
            .unwrap_err();
        assert_eq!(mismatch.code, PrivacyErrorCode::PrivacyDestinationMismatch);
        let subagent = state
            .check_before_send(Some(&dest_b), SendPurpose::Subagent)
            .unwrap_err();
        assert_eq!(subagent.code, PrivacyErrorCode::PrivacySubagentMismatch);
        let unknown = state
            .check_before_send(None, SendPurpose::Turn)
            .unwrap_err();
        assert_eq!(unknown.code, PrivacyErrorCode::PrivacyDestinationUnknown);
        // Even a loopback destination must not inherit the disclosure grant for another endpoint.
        let loopback_denied = state
            .check_before_send(Some(&dest_a_loopback), SendPurpose::Turn)
            .unwrap_err();
        assert_eq!(
            loopback_denied.code,
            PrivacyErrorCode::PrivacyDestinationMismatch
        );

        // Revoking disclosure removes the approval; sending restricted data is denied.
        state.revoke(Some(PrivacyGrantKind::Disclosure));
        let no_grant = state
            .check_before_send(Some(&dest_a), SendPurpose::Turn)
            .unwrap_err();
        assert_eq!(no_grant.code, PrivacyErrorCode::PrivacyDisclosureDenied);

        // Switching destination with restricted data requires a clean session.
        state.grant_disclosure(&dest_a);
        assert!(state.check_destination_switch(Some(&dest_a)).is_ok());
        let switch = state.check_destination_switch(Some(&dest_b)).unwrap_err();
        assert_eq!(switch.code, PrivacyErrorCode::PrivacyReplayBlocked);
        assert!(switch.requires_clean_session);
        let switch_unknown = state.check_destination_switch(None).unwrap_err();
        assert_eq!(switch_unknown.code, PrivacyErrorCode::PrivacyReplayBlocked);

        // Without taint, privacy mode alone still requires a known destination.
        let (_d2, cwd2, xlr2) = setup();
        let mut privacy_only = PrivacySessionState::new(
            &cwd2,
            PrivacyPolicy {
                privacy_mode: true,
                ..PrivacyPolicy::default()
            },
            &[],
        );
        assert_eq!(
            privacy_only
                .check_before_send(None, SendPurpose::Turn)
                .unwrap_err()
                .code,
            PrivacyErrorCode::PrivacyDestinationUnknown
        );
        privacy_only
            .check_before_send(Some(&dest_a), SendPurpose::Turn)
            .unwrap();
        let _ = xlr2;
    }

    #[test]
    fn resumed_restricted_metadata_never_restores_grants_and_reset_clears_state() {
        let (_dir, cwd, xlr_dir) = setup();
        let mut state = restricted_state(&cwd, &xlr_dir);
        let dest = compute_destination_fingerprint(
            "https://api.example.com/v1",
            "chat-completions",
            "m",
            None,
        )
        .unwrap();
        state.grant_processing();
        state.grant_persistence();
        state.grant_disclosure(&dest);
        let meta = SessionPrivacyMetadata {
            restricted: true,
            destination_id: Some(dest.id.clone()),
            destination_hash: Some(dest.hash.clone()),
        };
        state.mark_resumed_restricted(&meta);
        assert!(state.is_tainted());
        assert!(state.is_persistence_frozen());
        let grants = state.grants();
        assert!(!grants.processing);
        assert!(!grants.persistence);
        assert!(grants.disclosure_destination_id.is_none());
        assert_eq!(state.bound_destination_id(), Some(dest.id.as_str()));
        assert_eq!(
            state
                .check_before_send(Some(&dest), SendPurpose::Turn)
                .unwrap_err()
                .code,
            PrivacyErrorCode::PrivacyDisclosureDenied
        );
        let safe = state.safe_persistence_metadata().unwrap();
        assert!(safe.restricted);
        assert_eq!(safe.destination_id.as_deref(), Some(dest.id.as_str()));

        state.reset_for_clean_session();
        assert!(!state.is_tainted());
        assert!(!state.is_persistence_frozen());
        assert!(state.safe_persistence_metadata().is_none());
        let err = state
            .resolve_local_alias("restricted://doc-1", Some(&cwd), true)
            .unwrap_err();
        assert_eq!(err.code, PrivacyErrorCode::PrivacyPromptBlocked);
    }

    #[test]
    fn privacy_mode_cannot_be_disabled_by_policy_or_taint() {
        let (_dir, cwd, _xlr_dir) = setup();
        let mut forced = PrivacySessionState::new(
            &cwd,
            PrivacyPolicy {
                privacy_mode: true,
                ..PrivacyPolicy::default()
            },
            &[],
        );
        assert!(forced.set_privacy_mode(false).is_err());
        assert!(forced.is_privacy_mode());

        let mut state = PrivacySessionState::new(&cwd, PrivacyPolicy::default(), &[]);
        state.freeze_persistence_before_restricted();
        assert!(state.set_privacy_mode(false).is_err());
    }

    #[test]
    fn alias_resolution_freezes_persistence_and_rejects_protected_aliases() {
        let (_dir, cwd, xlr_dir) = setup();
        fs::create_dir_all(cwd.join("restricted")).unwrap();
        fs::write(cwd.join("restricted").join("secret.csv"), "secret").unwrap();
        let mut state = restricted_state(&cwd, &xlr_dir);
        state.grant_processing();
        let alias = state
            .attach_local_path(Path::new("restricted/secret.csv"), Some(&cwd))
            .unwrap();
        assert!(alias.starts_with("restricted://doc-"));
        assert!(!state.is_tainted());
        assert!(!state.is_persistence_frozen());
        let resolved = state.resolve_local_alias(&alias, Some(&cwd), true).unwrap();
        assert!(resolved.restricted);
        assert_eq!(resolved.alias.as_deref(), Some(alias.as_str()));
        assert!(state.is_tainted());
        assert!(state.is_persistence_frozen());
        assert!(!state.can_persist(PersistKind::Session));
        assert!(!state.can_persist(PersistKind::Transcript));

        let mut protected_state = restricted_state(&cwd, &xlr_dir);
        let protected_alias = protected_state.alias_for_path(Path::new(".env"));
        let err = protected_state
            .resolve_local_alias(&protected_alias, Some(&cwd), false)
            .unwrap_err();
        assert_eq!(err.code, PrivacyErrorCode::PrivacyProcessingDenied);
        assert!(err.message.contains("protected"), "{err}");
        assert!(!protected_state.is_tainted());
        assert!(!protected_state.is_persistence_frozen());
    }

    #[test]
    fn restricted_mcp_only_policy_is_guarded_and_fails_closed() {
        let (_dir, cwd, _xlr_dir) = setup();
        let mut state = PrivacySessionState::new(
            &cwd,
            PrivacyPolicy {
                version: 1,
                restricted_mcp_servers: vec!["secret_mcp".to_string()],
                ..PrivacyPolicy::default()
            },
            &[],
        );
        assert!(state.is_guarded());
        let err = state
            .can_call_http_mcp("secret_mcp", "https://api.example.com/mcp")
            .unwrap_err();
        assert_eq!(err.code, PrivacyErrorCode::PrivacyProcessingDenied);
        let err = state
            .can_call_http_mcp("other_mcp", "https://api.example.com/mcp")
            .unwrap_err();
        assert_eq!(err.code, PrivacyErrorCode::PrivacyClassificationUnknown);
        let err = state
            .check_before_send(None, SendPurpose::Turn)
            .unwrap_err();
        assert_eq!(err.code, PrivacyErrorCode::PrivacyDestinationUnknown);
        assert!(!state.is_privacy_mode());
        assert!(!state.is_tainted());
        state.grant_processing();
        let err = state
            .can_call_http_mcp("secret_mcp", "https://api.example.com/mcp")
            .unwrap_err();
        assert_eq!(err.code, PrivacyErrorCode::PrivacyDisclosureDenied);

        // requireMcpClassification alone guards and rejects unknown servers.
        let mut classification_only = PrivacySessionState::new(
            &cwd,
            PrivacyPolicy {
                version: 1,
                require_mcp_classification: true,
                ..PrivacyPolicy::default()
            },
            &[],
        );
        assert!(classification_only.is_guarded());
        let err = classification_only
            .can_call_http_mcp("anything", "https://api.example.com/mcp")
            .unwrap_err();
        assert_eq!(err.code, PrivacyErrorCode::PrivacyClassificationUnknown);
        let err = classification_only
            .check_before_send(None, SendPurpose::Turn)
            .unwrap_err();
        assert_eq!(err.code, PrivacyErrorCode::PrivacyDestinationUnknown);
    }

    #[test]
    fn malformed_restricted_path_globs_fail_closed_in_parsing_and_classification() {
        let (_dir, cwd, xlr_dir) = setup();
        write_json(
            &privacy_policy_path(&xlr_dir),
            &json!({"version": 1, "restrictedPaths": ["restricted/["]}),
        );
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::InvalidField { .. }), "{err}");

        fs::remove_file(privacy_policy_path(&xlr_dir)).unwrap();
        write_json(
            &project_privacy_policy_path(&cwd),
            &json!({"version": 1, "restrictedPaths": ["ok/**", "bad/["]}),
        );
        let err = load_privacy_policy(&cwd, &xlr_dir).unwrap_err();
        assert!(matches!(err, PrivacyError::InvalidField { .. }), "{err}");

        // Direct PrivacyPolicy construction bypassing parsing still fails closed when a rule
        // cannot compile as a glob.
        let state = PrivacySessionState::new(
            &cwd,
            PrivacyPolicy {
                version: 1,
                restricted_paths: vec!["restricted/[".to_string()],
                ..PrivacyPolicy::default()
            },
            &[],
        );
        assert_eq!(
            state.classify_path(Path::new("restricted/["), Some(&cwd)),
            DataClassification::Restricted
        );
        assert_eq!(
            state.classify_path(Path::new("restricted/anything.txt"), Some(&cwd)),
            DataClassification::Restricted
        );
        assert_eq!(
            state.classify_path(Path::new("normal.txt"), Some(&cwd)),
            DataClassification::Restricted
        );

        let state = PrivacySessionState::new(
            &cwd,
            PrivacyPolicy {
                version: 1,
                restricted_paths: vec!["bad[".to_string()],
                ..PrivacyPolicy::default()
            },
            &[],
        );
        assert_eq!(
            state.classify_path(Path::new("normal.txt"), Some(&cwd)),
            DataClassification::Restricted
        );
    }
}
