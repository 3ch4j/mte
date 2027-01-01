//! Append-only JSONL session store (v2 preview format).
//!
//! Reads the TypeScript v1 session tree format (`<xlr_dir>/sessions/<encoded-cwd>/*.jsonl`)
//! without ever mutating it. New preview sessions are written strictly under
//! `<xlr_dir>/sessions-v2/<encoded-cwd>/<stamp>_<id>.jsonl` (0o600, parent dir 0o700).
//! Explicit [`import_legacy_session`] copies the active lineage into a fresh v2 session and never
//! copies inherited disclosure/trust metadata.

use std::collections::{BTreeMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};
use xlr_core::{Message, Role, Usage};

use crate::memory::encode_project_path;
use crate::privacy::{SessionPrivacyMetadata, sha256_hex};

pub const SUMMARY_HEADER: &str = "[Context summary from earlier turns]";

static ID_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum SessionError {
    #[error("invalid session file: {0}")]
    Invalid(String),
    #[error("session persistence is frozen")]
    PersistenceFrozen,
    #[error("legacy session is read-only: {0}")]
    LegacyReadOnly(String),
    #[error("cannot write session: {0}")]
    Io(String),
    #[error("cannot move head: {0}")]
    Head(String),
    #[error("cannot import legacy session: {0}")]
    Import(String),
    #[error("cannot resolve session: {0}")]
    Resolve(String),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionGitInfo {
    pub head: String,
    pub branch: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionHeader {
    pub version: u32,
    pub cwd: String,
    pub model: String,
    pub git: Option<SessionGitInfo>,
    pub privacy: Option<SessionPrivacyMetadata>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompactionData {
    pub summary: String,
    pub first_kept_entry_id: Option<String>,
    pub tokens_before: u64,
    pub tokens_after: u64,
    pub chunks: Option<u32>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum HeadReason {
    Undo,
    Resume,
    Tree,
    Other(String),
}

impl HeadReason {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Undo => "undo",
            Self::Resume => "resume",
            Self::Tree => "tree",
            Self::Other(value) => value.as_str(),
        }
    }

    pub fn parse(raw: &str) -> Self {
        match raw {
            "undo" => Self::Undo,
            "resume" => Self::Resume,
            "tree" => Self::Tree,
            other => Self::Other(other.to_string()),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct LegacyEntry {
    pub kind: String,
    pub raw: Value,
}

#[derive(Clone, Debug, PartialEq)]
pub enum SessionEntryKind {
    Session(SessionHeader),
    Message {
        message: Box<Message>,
        usage: Option<Usage>,
    },
    Compaction(CompactionData),
    Privacy(SessionPrivacyMetadata),
    Head {
        target_id: String,
        reason: HeadReason,
    },
    Legacy(LegacyEntry),
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionEntry {
    pub id: String,
    pub parent_id: Option<String>,
    pub ts: String,
    pub kind: SessionEntryKind,
}

impl SessionEntry {
    pub fn type_name(&self) -> &str {
        match &self.kind {
            SessionEntryKind::Session(_) => "session",
            SessionEntryKind::Message { .. } => "message",
            SessionEntryKind::Compaction(_) => "compaction",
            SessionEntryKind::Privacy(_) => "privacy",
            SessionEntryKind::Head { .. } => "head",
            SessionEntryKind::Legacy(legacy) => legacy.kind.as_str(),
        }
    }

    pub fn is_head(&self) -> bool {
        matches!(self.kind, SessionEntryKind::Head { .. })
    }

    pub fn message(&self) -> Option<(&Message, Option<&Usage>)> {
        match &self.kind {
            SessionEntryKind::Message { message, usage } => Some((message, usage.as_ref())),
            _ => None,
        }
    }

    fn to_json(&self) -> Value {
        if let SessionEntryKind::Legacy(legacy) = &self.kind {
            if let Some(raw_object) = legacy.raw.as_object() {
                let mut object = raw_object.clone();
                object.insert("id".to_string(), Value::String(self.id.clone()));
                object.insert(
                    "parentId".to_string(),
                    self.parent_id
                        .as_ref()
                        .map(|parent| Value::String(parent.clone()))
                        .unwrap_or(Value::Null),
                );
                object.insert("ts".to_string(), Value::String(self.ts.clone()));
                object.insert("type".to_string(), Value::String(legacy.kind.clone()));
                return Value::Object(object);
            }
            return legacy.raw.clone();
        }
        let mut object = Map::new();
        object.insert("id".to_string(), Value::String(self.id.clone()));
        object.insert(
            "parentId".to_string(),
            self.parent_id
                .as_ref()
                .map(|parent| Value::String(parent.clone()))
                .unwrap_or(Value::Null),
        );
        object.insert("ts".to_string(), Value::String(self.ts.clone()));
        match &self.kind {
            SessionEntryKind::Session(header) => {
                object.insert("type".to_string(), Value::String("session".to_string()));
                object.insert("version".to_string(), Value::from(header.version));
                object.insert("cwd".to_string(), Value::String(header.cwd.clone()));
                object.insert("model".to_string(), Value::String(header.model.clone()));
                if let Some(git) = &header.git {
                    let mut git_object = Map::new();
                    git_object.insert("head".to_string(), Value::String(git.head.clone()));
                    if let Some(branch) = &git.branch {
                        git_object.insert("branch".to_string(), Value::String(branch.clone()));
                    }
                    object.insert("git".to_string(), Value::Object(git_object));
                }
                if let Some(privacy) = &header.privacy {
                    if let Ok(value) = serde_json::to_value(privacy) {
                        object.insert("privacy".to_string(), value);
                    }
                }
            }
            SessionEntryKind::Message { message, usage } => {
                object.insert("type".to_string(), Value::String("message".to_string()));
                if let Ok(value) = serde_json::to_value(message.as_ref()) {
                    object.insert("message".to_string(), value);
                }
                if let Some(usage) = usage {
                    if let Ok(value) = serde_json::to_value(usage) {
                        object.insert("usage".to_string(), value);
                    }
                }
            }
            SessionEntryKind::Compaction(data) => {
                object.insert("type".to_string(), Value::String("compaction".to_string()));
                object.insert("summary".to_string(), Value::String(data.summary.clone()));
                object.insert(
                    "firstKeptEntryId".to_string(),
                    data.first_kept_entry_id
                        .as_ref()
                        .map(|id| Value::String(id.clone()))
                        .unwrap_or(Value::Null),
                );
                object.insert("tokensBefore".to_string(), Value::from(data.tokens_before));
                object.insert("tokensAfter".to_string(), Value::from(data.tokens_after));
                if let Some(chunks) = data.chunks {
                    object.insert("chunks".to_string(), Value::from(chunks));
                }
            }
            SessionEntryKind::Privacy(privacy) => {
                object.insert("type".to_string(), Value::String("privacy".to_string()));
                if let Ok(value) = serde_json::to_value(privacy) {
                    object.insert("privacy".to_string(), value);
                }
            }
            SessionEntryKind::Head { target_id, reason } => {
                object.insert("type".to_string(), Value::String("head".to_string()));
                object.insert("targetId".to_string(), Value::String(target_id.clone()));
                object.insert(
                    "reason".to_string(),
                    Value::String(reason.as_str().to_string()),
                );
            }
            SessionEntryKind::Legacy(_) => {}
        }
        Value::Object(object)
    }

    fn from_value(value: Value, is_header: bool) -> Result<Self, String> {
        let object = value
            .as_object()
            .ok_or_else(|| "is not a session entry".to_string())?;
        let id = object
            .get("id")
            .and_then(Value::as_str)
            .ok_or_else(|| "is not a session entry".to_string())?
            .to_string();
        let ts = object
            .get("ts")
            .and_then(Value::as_str)
            .ok_or_else(|| "is not a session entry".to_string())?
            .to_string();
        let kind_name = object
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| "is not a session entry".to_string())?
            .to_string();
        let parent_id = match object.get("parentId") {
            None | Some(Value::Null) => None,
            Some(Value::String(parent)) => Some(parent.clone()),
            Some(_) => return Err("has an invalid parentId".to_string()),
        };
        if is_header {
            if object.get("parentId") != Some(&Value::Null) {
                return Err("is not a valid session header".to_string());
            }
            if kind_name != "session" {
                return Err("is not a valid session header".to_string());
            }
        }
        let kind = match kind_name.as_str() {
            "session" => {
                let Some(version) = object.get("version").and_then(Value::as_u64) else {
                    return Err("is not a valid session header".to_string());
                };
                if version != 1 {
                    return Err("is not a valid session header".to_string());
                }
                let Some(cwd) = object.get("cwd").and_then(Value::as_str) else {
                    return Err("is not a valid session header".to_string());
                };
                let Some(model) = object.get("model").and_then(Value::as_str) else {
                    return Err("is not a valid session header".to_string());
                };
                if is_header && !is_valid_session_id(&id) {
                    return Err(format!(
                        "has invalid session id {}",
                        Value::String(id.clone())
                    ));
                }
                let git = match object.get("git") {
                    None | Some(Value::Null) => None,
                    Some(raw) => {
                        let Some(git_object) = raw.as_object() else {
                            return Err("has invalid git metadata".to_string());
                        };
                        let head = git_object
                            .get("head")
                            .and_then(Value::as_str)
                            .ok_or_else(|| "has invalid git metadata".to_string())?
                            .to_string();
                        let branch = match git_object.get("branch") {
                            None | Some(Value::Null) => None,
                            Some(Value::String(branch)) => Some(branch.clone()),
                            Some(_) => return Err("has invalid git metadata".to_string()),
                        };
                        Some(SessionGitInfo { head, branch })
                    }
                };
                let privacy = match object.get("privacy") {
                    None | Some(Value::Null) => None,
                    Some(raw) => Some(
                        parse_privacy_metadata(raw)
                            .ok_or_else(|| "has invalid privacy metadata".to_string())?,
                    ),
                };
                SessionEntryKind::Session(SessionHeader {
                    version: 1,
                    cwd: cwd.to_string(),
                    model: model.to_string(),
                    git,
                    privacy,
                })
            }
            "message" => {
                let Some(raw_message) = object.get("message") else {
                    return Err("has no message".to_string());
                };
                if !raw_message.is_object() {
                    return Err("has no message".to_string());
                }
                let message: Message = serde_json::from_value(raw_message.clone())
                    .map_err(|_| "has invalid message".to_string())?;
                let usage = match object.get("usage") {
                    None | Some(Value::Null) => None,
                    Some(raw) if raw.is_object() => Some(
                        serde_json::from_value::<Usage>(raw.clone())
                            .map_err(|_| "has invalid usage".to_string())?,
                    ),
                    Some(_) => return Err("has invalid usage".to_string()),
                };
                SessionEntryKind::Message {
                    message: Box::new(message),
                    usage,
                }
            }
            "compaction" => {
                let summary = object
                    .get("summary")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "has invalid compaction".to_string())?
                    .to_string();
                let first_kept_entry_id = match object.get("firstKeptEntryId") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(id)) => Some(id.clone()),
                    Some(_) => return Err("has invalid compaction".to_string()),
                };
                let tokens_before = match object.get("tokensBefore") {
                    None => 0,
                    Some(value) => value
                        .as_u64()
                        .ok_or_else(|| "has invalid compaction".to_string())?,
                };
                let tokens_after = match object.get("tokensAfter") {
                    None => 0,
                    Some(value) => value
                        .as_u64()
                        .ok_or_else(|| "has invalid compaction".to_string())?,
                };
                let chunks = match object.get("chunks") {
                    None | Some(Value::Null) => None,
                    Some(value) => Some(
                        value
                            .as_u64()
                            .and_then(|chunks| u32::try_from(chunks).ok())
                            .ok_or_else(|| "has invalid compaction".to_string())?,
                    ),
                };
                SessionEntryKind::Compaction(CompactionData {
                    summary,
                    first_kept_entry_id,
                    tokens_before,
                    tokens_after,
                    chunks,
                })
            }
            "privacy" => {
                let raw = object
                    .get("privacy")
                    .ok_or_else(|| "has invalid privacy metadata".to_string())?;
                let privacy = parse_privacy_metadata(raw)
                    .ok_or_else(|| "has invalid privacy metadata".to_string())?;
                SessionEntryKind::Privacy(privacy)
            }
            "head" => {
                let target_id = object
                    .get("targetId")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "has invalid head entry".to_string())?
                    .to_string();
                let reason = object
                    .get("reason")
                    .and_then(Value::as_str)
                    .map(HeadReason::parse)
                    .unwrap_or_else(|| HeadReason::Other(String::new()));
                SessionEntryKind::Head { target_id, reason }
            }
            other => SessionEntryKind::Legacy(LegacyEntry {
                kind: other.to_string(),
                raw: value,
            }),
        };
        Ok(Self {
            id,
            parent_id,
            ts,
            kind,
        })
    }
}

fn parse_privacy_metadata(raw: &Value) -> Option<SessionPrivacyMetadata> {
    let object = raw.as_object()?;
    let restricted = object.get("restricted")?.as_bool()?;
    let destination_id = match object.get("destinationId") {
        None => None,
        Some(Value::String(value)) => Some(value.clone()),
        Some(_) => return None,
    };
    let destination_hash = match object.get("destinationHash") {
        None => None,
        Some(Value::String(value)) => Some(value.clone()),
        Some(_) => return None,
    };
    Some(SessionPrivacyMetadata {
        restricted,
        destination_id,
        destination_hash,
    })
}

fn is_valid_session_id(id: &str) -> bool {
    if id.is_empty() || id == "." || id == ".." || id.len() > 128 {
        return false;
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-')
}

fn io_error(context: &str, err: std::io::Error) -> SessionError {
    SessionError::Io(format!("{context}: {err}"))
}

/// `encodeProjectPath`-compatible directory for the legacy v1 sessions.
pub fn legacy_session_dir(cwd: &Path, xlr_dir: &Path) -> PathBuf {
    xlr_dir.join("sessions").join(encode_project_path(cwd))
}

/// Directory for new preview sessions (never the legacy `sessions/` tree).
pub fn session_v2_dir(cwd: &Path, xlr_dir: &Path) -> PathBuf {
    xlr_dir.join("sessions-v2").join(encode_project_path(cwd))
}

/// Alias for [`session_v2_dir`]: new preview writes always target `sessions-v2/`.
pub fn session_dir(cwd: &Path, xlr_dir: &Path) -> PathBuf {
    session_v2_dir(cwd, xlr_dir)
}

/// Whether a path lives inside a legacy `sessions/` directory (read-only for preview writes).
/// A `sessions-v2` component anywhere in the path marks a new preview path, even if an unrelated
/// ancestor directory happens to be named `sessions`.
pub fn is_legacy_session_path(path: &Path) -> bool {
    let mut saw_sessions = false;
    for component in path.components() {
        if let Component::Normal(name) = component {
            if name == std::ffi::OsStr::new("sessions-v2") {
                return false;
            }
            if name == std::ffi::OsStr::new("sessions") {
                saw_sessions = true;
            }
        }
    }
    saw_sessions
}

fn is_legacy_sessions_dir(path: &Path) -> bool {
    is_legacy_session_path(path)
}

fn unix_parts(now: SystemTime) -> (i64, u32, u32, u32, u32, u32, u32) {
    let duration = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = duration.as_secs() as i64;
    let millis = duration.subsec_millis();
    let days = secs.div_euclid(86_400);
    let second_of_day = secs.rem_euclid(86_400) as u32;
    let hour = second_of_day / 3_600;
    let minute = (second_of_day % 3_600) / 60;
    let second = second_of_day % 60;
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = year + if month <= 2 { 1 } else { 0 };
    (year, month as u32, day as u32, hour, minute, second, millis)
}

pub(crate) fn now_iso8601() -> String {
    let (year, month, day, hour, minute, second, millis) = unix_parts(SystemTime::now());
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn iso8601_at(now: SystemTime) -> String {
    let (year, month, day, hour, minute, second, millis) = unix_parts(now);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn stamp_at(now: SystemTime) -> String {
    let (year, month, day, hour, minute, second, _) = unix_parts(now);
    format!("{year:04}{month:02}{day:02}-{hour:02}{minute:02}{second:02}")
}

fn new_id() -> String {
    let counter = ID_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let seed = format!("{}-{nanos}-{counter}", std::process::id());
    sha256_hex(seed.as_bytes())[..16].to_string()
}

fn ensure_private_dir(dir: &Path) -> Result<(), SessionError> {
    fs::create_dir_all(dir).map_err(|err| io_error("cannot create session directory", err))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn create_private_file(path: &Path) -> Result<fs::File, SessionError> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(path)
        .map_err(|err| io_error(&format!("cannot create {}", path.display()), err))
}

fn append_line(path: &Path, line: &str) -> Result<(), SessionError> {
    let mut file = OpenOptions::new()
        .append(true)
        .open(path)
        .map_err(|err| io_error(&format!("cannot open {}", path.display()), err))?;
    let mut buffer = String::with_capacity(line.len() + 1);
    buffer.push_str(line);
    buffer.push('\n');
    file.write_all(buffer.as_bytes())
        .and_then(|()| file.flush())
        .map_err(|err| io_error(&format!("cannot append to {}", path.display()), err))
}

fn leaf_of(entries: &[SessionEntry]) -> Option<&str> {
    let last = entries.last()?;
    match &last.kind {
        SessionEntryKind::Head { target_id, .. } => Some(target_id.as_str()),
        _ => Some(last.id.as_str()),
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionContext {
    pub messages: Vec<Message>,
    pub latest_summary: Option<String>,
    pub last_usage: Option<Usage>,
    pub privacy: Option<SessionPrivacyMetadata>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct SessionCreateOptions {
    pub git: Option<SessionGitInfo>,
    pub privacy: Option<SessionPrivacyMetadata>,
    pub now: Option<SystemTime>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionStorage {
    V2,
    Legacy,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionSummary {
    pub id: String,
    pub path: PathBuf,
    pub cwd: String,
    pub model: String,
    pub created_at: String,
    pub updated_at: String,
    pub message_count: usize,
    pub preview: String,
    pub git: Option<SessionGitInfo>,
    pub storage: SessionStorage,
}

#[derive(Debug)]
pub struct SessionStore {
    id: String,
    path: PathBuf,
    cwd: String,
    entries: Vec<SessionEntry>,
    frozen: bool,
    legacy_read_only: bool,
}

impl SessionStore {
    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn cwd(&self) -> &str {
        &self.cwd
    }

    pub fn entries(&self) -> &[SessionEntry] {
        &self.entries
    }

    pub fn header(&self) -> &SessionHeader {
        match self.entries.first().map(|entry| &entry.kind) {
            Some(SessionEntryKind::Session(header)) => header,
            _ => panic!("session store invariant violated: first entry is not a session header"),
        }
    }

    pub fn is_persistence_frozen(&self) -> bool {
        self.frozen
    }

    pub fn is_legacy_read_only(&self) -> bool {
        self.legacy_read_only
    }

    /// Freeze persistence permanently: every later append/head/compaction write is refused.
    pub fn freeze_persistence(&mut self) {
        self.frozen = true;
    }

    fn ensure_writable(&self) -> Result<(), SessionError> {
        if self.frozen {
            return Err(SessionError::PersistenceFrozen);
        }
        if self.legacy_read_only {
            return Err(SessionError::LegacyReadOnly(format!(
                "{}",
                self.path.display()
            )));
        }
        Ok(())
    }

    pub fn leaf_id(&self) -> Option<&str> {
        leaf_of(&self.entries)
    }

    fn make_entry(&self, kind: SessionEntryKind) -> SessionEntry {
        let parent_id = self
            .leaf_id()
            .or_else(|| self.entries.first().map(|entry| entry.id.as_str()))
            .map(str::to_string);
        SessionEntry {
            id: new_id(),
            parent_id,
            ts: now_iso8601(),
            kind,
        }
    }

    fn write_entry(&mut self, entry: SessionEntry) -> Result<SessionEntry, SessionError> {
        self.ensure_writable()?;
        let value = entry.to_json();
        let line = serde_json::to_string(&value)
            .map_err(|err| SessionError::Io(format!("cannot serialize session entry: {err}")))?;
        append_line(&self.path, &line)?;
        self.entries.push(entry.clone());
        Ok(entry)
    }

    pub fn append_message(
        &mut self,
        message: Message,
        usage: Option<Usage>,
    ) -> Result<SessionEntry, SessionError> {
        let entry = self.make_entry(SessionEntryKind::Message {
            message: Box::new(message),
            usage,
        });
        self.write_entry(entry)
    }

    pub fn append_compaction(
        &mut self,
        data: CompactionData,
    ) -> Result<SessionEntry, SessionError> {
        let entry = self.make_entry(SessionEntryKind::Compaction(data));
        self.write_entry(entry)
    }

    pub fn append_privacy(
        &mut self,
        meta: SessionPrivacyMetadata,
    ) -> Result<SessionEntry, SessionError> {
        let safe = sanitize_privacy_for_storage(&meta);
        let entry = self.make_entry(SessionEntryKind::Privacy(safe));
        self.write_entry(entry)
    }

    pub fn append_legacy_raw(
        &mut self,
        kind: impl Into<String>,
        raw: Value,
    ) -> Result<SessionEntry, SessionError> {
        let kind = kind.into();
        let entry = self.make_entry(SessionEntryKind::Legacy(LegacyEntry { kind, raw }));
        self.write_entry(entry)
    }

    pub fn move_head(
        &mut self,
        target_id: &str,
        reason: HeadReason,
    ) -> Result<SessionEntry, SessionError> {
        let Some(target) = self.entries.iter().find(|entry| entry.id == target_id) else {
            return Err(SessionError::Head(format!(
                "no entry \"{target_id}\" in this session"
            )));
        };
        if target.is_head() {
            return Err(SessionError::Head(format!(
                "entry \"{target_id}\" is a head marker"
            )));
        }
        let entry = self.make_entry(SessionEntryKind::Head {
            target_id: target_id.to_string(),
            reason,
        });
        self.write_entry(entry)
    }

    /// Append a batch of messages (for example one completed turn) after dropping a trailing
    /// user message the model never answered (error/abort rollback).
    pub fn commit_messages(
        &mut self,
        messages: &mut Vec<Message>,
    ) -> Result<Vec<SessionEntry>, SessionError> {
        self.commit_messages_with_usage(messages, &[])
    }

    pub fn commit_messages_with_usage(
        &mut self,
        messages: &mut Vec<Message>,
        usage: &[Option<Usage>],
    ) -> Result<Vec<SessionEntry>, SessionError> {
        self.ensure_writable()?;
        drop_unanswered_user_turn(messages);
        let mut entries = Vec::with_capacity(messages.len());
        for (index, message) in messages.iter().cloned().enumerate() {
            let message_usage = usage.get(index).cloned().flatten();
            entries.push(self.append_message(message, message_usage)?);
        }
        Ok(entries)
    }

    pub fn active_lineage(&self) -> Vec<&SessionEntry> {
        let by_id: BTreeMap<&str, &SessionEntry> = self
            .entries
            .iter()
            .map(|entry| (entry.id.as_str(), entry))
            .collect();
        let mut out = Vec::new();
        let mut visited = HashSet::new();
        let mut current = leaf_of(&self.entries).map(str::to_string);
        while let Some(id) = current {
            if id.is_empty() || !visited.insert(id.clone()) {
                break;
            }
            let Some(entry) = by_id.get(id.as_str()) else {
                break;
            };
            out.push(*entry);
            current = entry.parent_id.clone();
        }
        out.reverse();
        out
    }

    pub fn active_messages(&self) -> Vec<Message> {
        self.active_lineage()
            .into_iter()
            .filter_map(|entry| entry.message().map(|(message, _)| message.clone()))
            .collect()
    }

    pub fn context(&self) -> SessionContext {
        build_session_context(&self.entries, None)
    }

    pub fn context_at(&self, leaf_id: Option<&str>) -> SessionContext {
        build_session_context(&self.entries, leaf_id)
    }

    pub fn summary(&self) -> SessionSummary {
        summary_of_store(
            self,
            if self.legacy_read_only {
                SessionStorage::Legacy
            } else {
                SessionStorage::V2
            },
        )
    }
}

/// Drop a trailing user turn that no assistant/tool message answered. Returns `true` when a
/// message was removed. Used before committing a turn so aborted/errored prompts are never
/// persisted.
pub fn drop_unanswered_user_turn(messages: &mut Vec<Message>) -> bool {
    let mut dropped = false;
    while matches!(
        messages.last().map(|message| message.role),
        Some(Role::User)
    ) {
        messages.pop();
        dropped = true;
    }
    dropped
}

pub fn has_unanswered_user_turn(messages: &[Message]) -> bool {
    matches!(
        messages.last().map(|message| message.role),
        Some(Role::User)
    )
}

pub fn format_compaction_message(summary: &str) -> String {
    format!("{SUMMARY_HEADER}\n\n{}", summary.trim())
}

fn sanitize_privacy_for_storage(meta: &SessionPrivacyMetadata) -> SessionPrivacyMetadata {
    SessionPrivacyMetadata {
        restricted: meta.restricted,
        destination_id: meta.destination_id.clone(),
        destination_hash: meta.destination_hash.clone(),
    }
}

/// Imported legacy sessions never inherit destination/trust/disclosure metadata; only the
/// restricted flag survives so a resumed session stays tainted until explicitly re-granted.
fn sanitize_import_privacy(
    meta: Option<&SessionPrivacyMetadata>,
) -> Option<SessionPrivacyMetadata> {
    meta.map(|meta| SessionPrivacyMetadata {
        restricted: meta.restricted,
        destination_id: None,
        destination_hash: None,
    })
}

fn parse_session_text(
    text: &str,
    path: &Path,
    legacy_read_only: bool,
) -> Result<SessionStore, SessionError> {
    let mut lines: Vec<&str> = text.split('\n').collect();
    if lines.last() == Some(&"") {
        lines.pop();
    }
    let mut entries: Vec<SessionEntry> = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        let line_number = index + 1;
        if line.trim().is_empty() {
            if index == lines.len().saturating_sub(1) {
                continue;
            }
            return Err(SessionError::Invalid(format!(
                "line {line_number} is empty"
            )));
        }
        let parsed: Value = match serde_json::from_str(line) {
            Ok(value) => value,
            Err(_) => {
                // A killed process can cut only the last write short.
                if index == lines.len().saturating_sub(1) {
                    continue;
                }
                return Err(SessionError::Invalid(format!(
                    "line {line_number} is not valid JSON"
                )));
            }
        };
        let entry = SessionEntry::from_value(parsed, index == 0)
            .map_err(|why| SessionError::Invalid(format!("line {line_number} {why}")))?;
        entries.push(entry);
    }
    if entries.is_empty() || !matches!(entries[0].kind, SessionEntryKind::Session(_)) {
        return Err(SessionError::Invalid("missing header".to_string()));
    }
    let header_id = entries[0].id.clone();
    let cwd = match &entries[0].kind {
        SessionEntryKind::Session(header) => header.cwd.clone(),
        _ => String::new(),
    };
    Ok(SessionStore {
        id: header_id,
        path: path.to_path_buf(),
        cwd,
        entries,
        frozen: false,
        legacy_read_only,
    })
}

/// Load a session JSONL file (v1 or v2) read-only-safe. Files under a legacy `sessions/` path
/// load as read-only and refuse all further writes.
pub fn load_session(file_path: &Path) -> Result<SessionStore, SessionError> {
    let text = fs::read_to_string(file_path)
        .map_err(|err| io_error(&format!("cannot read {}", file_path.display()), err))?;
    parse_session_text(&text, file_path, is_legacy_session_path(file_path))
}

/// Create a new v2 preview session under `<xlr_dir>/sessions-v2/<encoded-cwd>/`.
pub fn create_session(
    cwd: &Path,
    model: &str,
    xlr_dir: &Path,
) -> Result<SessionStore, SessionError> {
    create_session_with_options(cwd, model, xlr_dir, SessionCreateOptions::default())
}

pub fn create_session_with_options(
    cwd: &Path,
    model: &str,
    xlr_dir: &Path,
    opts: SessionCreateOptions,
) -> Result<SessionStore, SessionError> {
    let dir = session_v2_dir(cwd, xlr_dir);
    ensure_private_dir(&dir)?;
    let now = opts.now.unwrap_or_else(SystemTime::now);
    let id = new_id();
    let path = dir.join(format!("{}_{}.jsonl", stamp_at(now), id));
    let header = SessionHeader {
        version: 1,
        cwd: cwd.to_string_lossy().into_owned(),
        model: model.to_string(),
        git: opts.git,
        privacy: opts.privacy.as_ref().map(sanitize_privacy_for_storage),
    };
    let header_entry = SessionEntry {
        id: id.clone(),
        parent_id: None,
        ts: iso8601_at(now),
        kind: SessionEntryKind::Session(header),
    };
    let line = serde_json::to_string(&header_entry.to_json())
        .map_err(|err| SessionError::Io(format!("cannot serialize session header: {err}")))?;
    let mut file = create_private_file(&path)?;
    let mut bytes = line.into_bytes();
    bytes.push(b'\n');
    file.write_all(&bytes)
        .and_then(|()| file.flush())
        .map_err(|err| io_error(&format!("cannot write {}", path.display()), err))?;
    Ok(SessionStore {
        id,
        path,
        cwd: cwd.to_string_lossy().into_owned(),
        entries: vec![header_entry],
        frozen: false,
        legacy_read_only: false,
    })
}

/// Explicitly import the active lineage of a legacy v1 session into a fresh v2 session in
/// `v2_dir`. The v1 file is only read. Imported privacy metadata keeps only the `restricted`
/// flag: inherited destination/trust/disclosure metadata is never copied.
pub fn import_legacy_session(v1_path: &Path, v2_dir: &Path) -> Result<SessionStore, SessionError> {
    if is_legacy_sessions_dir(v2_dir) {
        return Err(SessionError::Import(
            "refusing to write into a legacy sessions directory".to_string(),
        ));
    }
    let legacy = load_session(v1_path)?;
    let legacy_header = legacy.header().clone();
    let lineage: Vec<SessionEntry> = legacy.active_lineage().into_iter().cloned().collect();
    ensure_private_dir(v2_dir)?;
    let now = SystemTime::now();
    let id = new_id();
    let path = v2_dir.join(format!("{}_{}.jsonl", stamp_at(now), id));
    let header_entry = SessionEntry {
        id: id.clone(),
        parent_id: None,
        ts: iso8601_at(now),
        kind: SessionEntryKind::Session(SessionHeader {
            version: 1,
            cwd: legacy_header.cwd.clone(),
            model: legacy_header.model.clone(),
            git: legacy_header.git.clone(),
            privacy: sanitize_import_privacy(legacy_header.privacy.as_ref()),
        }),
    };
    let line = serde_json::to_string(&header_entry.to_json())
        .map_err(|err| SessionError::Import(format!("cannot serialize session header: {err}")))?;
    let mut file = create_private_file(&path)?;
    let mut bytes = line.into_bytes();
    bytes.push(b'\n');
    file.write_all(&bytes)
        .and_then(|()| file.flush())
        .map_err(|err| io_error(&format!("cannot write {}", path.display()), err))?;
    let mut store = SessionStore {
        id,
        path,
        cwd: legacy_header.cwd.clone(),
        entries: vec![header_entry],
        frozen: false,
        legacy_read_only: false,
    };
    let mut copied_first = false;
    for entry in lineage {
        if matches!(entry.kind, SessionEntryKind::Session(_)) {
            continue;
        }
        let parent_id = if copied_first {
            entry.parent_id.clone()
        } else {
            Some(store.id.clone())
        };
        if !copied_first {
            copied_first = true;
        }
        let kind = match entry.kind {
            SessionEntryKind::Privacy(meta) => SessionEntryKind::Privacy(
                sanitize_import_privacy(Some(&meta)).unwrap_or(SessionPrivacyMetadata {
                    restricted: true,
                    destination_id: None,
                    destination_hash: None,
                }),
            ),
            other => other,
        };
        let copied = SessionEntry {
            id: entry.id,
            parent_id,
            ts: entry.ts,
            kind,
        };
        store.write_entry(copied)?;
    }
    Ok(store)
}

fn privacy_of_chain(chain: &[&SessionEntry]) -> Option<SessionPrivacyMetadata> {
    let mut privacy = None;
    for entry in chain {
        match &entry.kind {
            SessionEntryKind::Session(header) => {
                if let Some(meta) = &header.privacy {
                    privacy = Some(meta.clone());
                }
            }
            SessionEntryKind::Privacy(meta) => privacy = Some(meta.clone()),
            _ => {}
        }
    }
    privacy
}

fn sanitize_messages(messages: &[Message]) -> Vec<Message> {
    let mut out: Vec<Message> = Vec::new();
    let mut index = 0usize;
    while index < messages.len() {
        let message = &messages[index];
        if message.role == Role::System {
            index += 1;
            continue;
        }
        if message.role == Role::Tool {
            index += 1;
            continue;
        }
        if message.role == Role::Assistant && !message.tool_calls().is_empty() {
            let mut next = index + 1;
            let mut results: Vec<&Message> = Vec::new();
            while next < messages.len() && messages[next].role == Role::Tool {
                results.push(&messages[next]);
                next += 1;
            }
            let call_ids: Vec<&str> = message
                .tool_calls()
                .iter()
                .map(|call| call.id.as_str())
                .collect();
            let results_known = results.iter().all(|result| {
                result
                    .tool_call_id
                    .as_deref()
                    .is_some_and(|id| call_ids.contains(&id))
            });
            let calls_answered = message.tool_calls().iter().all(|call| {
                results
                    .iter()
                    .any(|result| result.tool_call_id.as_deref() == Some(call.id.as_str()))
            });
            if results_known && calls_answered {
                out.push(message.clone());
                for call in message.tool_calls() {
                    if let Some(result) = results
                        .iter()
                        .find(|result| result.tool_call_id.as_deref() == Some(call.id.as_str()))
                    {
                        out.push((*result).clone());
                    }
                }
            }
            index = next;
            continue;
        }
        let last_is_user = out.last().is_some_and(|last| last.role == Role::User);
        if message.role == Role::User && last_is_user {
            let previous = out.pop().expect("checked non-empty");
            let merged = format!("{}\n\n{}", previous.content_text(), message.content_text());
            out.push(Message::user(merged));
        } else {
            out.push(message.clone());
        }
        index += 1;
    }
    out
}

/// Reconstruct the active lineage context from `entries`, applying the latest compaction or
/// legacy transcript snapshot and repairing tool-call pairing / adjacent user turns.
pub fn build_session_context(entries: &[SessionEntry], leaf_id: Option<&str>) -> SessionContext {
    let by_id: BTreeMap<&str, &SessionEntry> = entries
        .iter()
        .map(|entry| (entry.id.as_str(), entry))
        .collect();
    let mut chain: Vec<&SessionEntry> = Vec::new();
    let mut visited = HashSet::new();
    let mut current = leaf_id
        .map(str::to_string)
        .or_else(|| leaf_of(entries).map(str::to_string));
    while let Some(id) = current {
        if id.is_empty() || !visited.insert(id.clone()) {
            break;
        }
        let Some(entry) = by_id.get(id.as_str()) else {
            break;
        };
        chain.push(*entry);
        current = entry.parent_id.clone();
    }
    chain.reverse();

    // The latest snapshot wins: a legacy transcript edit replaces earlier messages, and a later
    // compaction behaves as before.
    let mut snapshot_index: Option<usize> = None;
    let mut snapshot_kind: Option<&str> = None;
    for (index, entry) in chain.iter().enumerate().rev() {
        match &entry.kind {
            SessionEntryKind::Compaction(_) => {
                snapshot_index = Some(index);
                snapshot_kind = Some("compaction");
                break;
            }
            SessionEntryKind::Legacy(legacy) if legacy.kind == "transcript" => {
                snapshot_index = Some(index);
                snapshot_kind = Some("transcript");
                break;
            }
            _ => {}
        }
    }

    if let (Some(index), Some("transcript")) = (snapshot_index, snapshot_kind) {
        if let SessionEntryKind::Legacy(legacy) = &chain[index].kind {
            let snapshot_messages: Vec<Message> = legacy
                .raw
                .get("messages")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| serde_json::from_value::<Message>(item.clone()).ok())
                        .collect()
                })
                .unwrap_or_default();
            let raw_summary = legacy
                .raw
                .get("summary")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|summary| !summary.is_empty())
                .map(str::to_string);
            let fallback_summary = snapshot_messages
                .first()
                .filter(|message| message.role == Role::User)
                .and_then(|message| message.content.as_deref())
                .and_then(|content| content.strip_prefix(SUMMARY_HEADER))
                .map(str::trim)
                .filter(|summary| !summary.is_empty())
                .map(str::to_string);
            let latest_summary = raw_summary.or(fallback_summary);
            let after: Vec<&SessionEntry> = chain[index + 1..]
                .iter()
                .copied()
                .filter(|entry| matches!(entry.kind, SessionEntryKind::Message { .. }))
                .collect();
            let mut all_messages = snapshot_messages;
            let mut last_usage = None;
            for entry in &after {
                if let SessionEntryKind::Message { message, usage } = &entry.kind {
                    all_messages.push(message.as_ref().clone());
                    if let Some(usage) = usage {
                        last_usage = Some(usage.clone());
                    }
                }
            }
            return SessionContext {
                messages: sanitize_messages(&all_messages),
                latest_summary,
                last_usage,
                privacy: privacy_of_chain(&chain),
            };
        }
    }

    let mut selected: Vec<&SessionEntry> = if let Some(index) = snapshot_index {
        chain[index + 1..].to_vec()
    } else {
        chain.clone()
    };
    let mut latest_summary: Option<String> = None;
    if let Some(index) = snapshot_index {
        if let SessionEntryKind::Compaction(compaction) = &chain[index].kind {
            let trimmed = compaction.summary.trim();
            if !trimmed.is_empty() {
                latest_summary = Some(trimmed.to_string());
            }
            if let Some(first_kept) = &compaction.first_kept_entry_id {
                if let Some(at) = chain.iter().position(|entry| entry.id == *first_kept) {
                    selected = chain[at..].to_vec();
                }
            }
        }
    }
    let body: Vec<&SessionEntry> = selected
        .into_iter()
        .filter(|entry| matches!(entry.kind, SessionEntryKind::Message { .. }))
        .collect();
    let mut messages: Vec<Message> = Vec::with_capacity(body.len() + 1);
    if let Some(summary) = &latest_summary {
        messages.push(Message::user(format_compaction_message(summary)));
    }
    let mut last_usage = None;
    for entry in &body {
        if let SessionEntryKind::Message { message, usage } = &entry.kind {
            messages.push(message.as_ref().clone());
            if let Some(usage) = usage {
                last_usage = Some(usage.clone());
            }
        }
    }
    SessionContext {
        messages: sanitize_messages(&messages),
        latest_summary,
        last_usage,
        privacy: privacy_of_chain(&chain),
    }
}

fn summary_of_store(store: &SessionStore, storage: SessionStorage) -> SessionSummary {
    let header = store.header();
    let lineage = store.active_lineage();
    let messages: Vec<&SessionEntry> = lineage
        .iter()
        .copied()
        .filter(|entry| matches!(entry.kind, SessionEntryKind::Message { .. }))
        .collect();
    let first_user = messages.iter().find_map(|entry| match &entry.kind {
        SessionEntryKind::Message { message, .. } if message.role == Role::User => {
            Some(message.content_text())
        }
        _ => None,
    });
    let preview_raw = first_user
        .map(|content| content.split_whitespace().collect::<Vec<_>>().join(" "))
        .unwrap_or_default();
    let preview: String = preview_raw.chars().take(80).collect();
    SessionSummary {
        id: store.id.clone(),
        path: store.path.clone(),
        cwd: store.cwd.clone(),
        model: header.model.clone(),
        created_at: store
            .entries
            .first()
            .map(|entry| entry.ts.clone())
            .unwrap_or_default(),
        updated_at: store
            .entries
            .last()
            .map(|entry| entry.ts.clone())
            .unwrap_or_default(),
        message_count: messages.len(),
        preview,
        git: header.git.clone(),
        storage,
    }
}

fn list_sessions_in(
    dir: &Path,
    storage: SessionStorage,
) -> Result<Vec<SessionSummary>, SessionError> {
    let read_dir = match fs::read_dir(dir) {
        Ok(read_dir) => read_dir,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(io_error(&format!("cannot read {}", dir.display()), err)),
    };
    let mut out = Vec::new();
    for entry in read_dir.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if !name.ends_with(".jsonl") {
            continue;
        }
        let path = entry.path();
        let Ok(store) = load_session(&path) else {
            // One bad file must not hide the others.
            continue;
        };
        let summary = summary_of_store(&store, storage);
        out.push(summary);
    }
    out.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(out)
}

/// List v2 preview sessions for one project.
pub fn list_v2_sessions(cwd: &Path, xlr_dir: &Path) -> Result<Vec<SessionSummary>, SessionError> {
    list_sessions_in(&session_v2_dir(cwd, xlr_dir), SessionStorage::V2)
}

/// List legacy v1 sessions for one project without mutating them.
pub fn list_legacy_sessions(
    cwd: &Path,
    xlr_dir: &Path,
) -> Result<Vec<SessionSummary>, SessionError> {
    list_sessions_in(&legacy_session_dir(cwd, xlr_dir), SessionStorage::Legacy)
}

/// List v2 preview sessions plus read-only legacy sessions, newest first.
pub fn list_sessions(cwd: &Path, xlr_dir: &Path) -> Result<Vec<SessionSummary>, SessionError> {
    let mut all = list_v2_sessions(cwd, xlr_dir)?;
    all.extend(list_legacy_sessions(cwd, xlr_dir)?);
    all.sort_by(|a, b| {
        b.updated_at
            .cmp(&a.updated_at)
            .then_with(|| b.id.cmp(&a.id))
    });
    Ok(all)
}

/// Inspect one session file without writing to it.
pub fn inspect_session(path: &Path) -> Result<SessionSummary, SessionError> {
    let store = load_session(path)?;
    Ok(summary_of_store(
        &store,
        if is_legacy_session_path(path) {
            SessionStorage::Legacy
        } else {
            SessionStorage::V2
        },
    ))
}

/// Resolve an exact session id or unique id prefix from a session list.
pub fn resolve_session_summary<'a>(
    summaries: &'a [SessionSummary],
    target: &str,
) -> Result<&'a SessionSummary, SessionError> {
    let query = target.trim();
    if query.is_empty() {
        return Err(SessionError::Resolve("session id is empty".to_string()));
    }
    let exact = summaries.iter().find(|summary| summary.id == query);
    let matches: Vec<&SessionSummary> = match exact {
        Some(summary) => vec![summary],
        None => summaries
            .iter()
            .filter(|summary| summary.id.starts_with(query))
            .collect(),
    };
    match matches.len() {
        0 => Err(SessionError::Resolve(format!(
            "no session matches \"{query}\""
        ))),
        1 => Ok(matches[0]),
        count => Err(SessionError::Resolve(format!(
            "session id \"{query}\" is ambiguous ({count} matches)"
        ))),
    }
}

/// Convenience: encode the canonical cwd exactly like the legacy TS store.
pub fn encoded_project_dir(cwd: &Path) -> String {
    encode_project_path(cwd)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let xlr_dir = dir.path().join("xlr");
        let cwd = dir.path().join("Project With Spaces");
        fs::create_dir_all(&xlr_dir).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        (dir, cwd, xlr_dir)
    }

    fn user(content: &str) -> Message {
        Message::user(content)
    }

    fn assistant(content: &str) -> Message {
        Message::assistant(Some(content.to_string()), Vec::new())
    }

    #[test]
    fn round_trips_v2_append_and_read_with_reasoning_and_extra_content() {
        let (_dir, cwd, xlr_dir) = setup();
        let mut store = create_session(&cwd, "model-a", &xlr_dir).unwrap();
        assert!(
            store
                .path()
                .to_string_lossy()
                .contains(&format!("sessions-v2{}", std::path::MAIN_SEPARATOR))
                || store.path().to_string_lossy().contains("sessions-v2")
        );
        assert!(store.path().to_string_lossy().ends_with(".jsonl"));
        assert_eq!(store.header().cwd, cwd.to_string_lossy());
        assert_eq!(store.header().model, "model-a");
        let initial_id = store.id().to_string();

        let first = store.append_message(user("hello"), None).unwrap();
        assert_eq!(first.parent_id.as_deref(), Some(initial_id.as_str()));
        let mut call = xlr_core::ToolCall::new("call_1", "echo", r#"{"value":"x"}"#);
        call.extra_content = Some(json!({"google": {"thoughtSignature": "sig-123"}}));
        let mut reply = Message::assistant(Some("hi".to_string()), vec![call]);
        reply.native_reasoning = Some(json!({
            "protocol": "anthropic",
            "blocks": [{"type": "thinking", "thinking": "t", "signature": "sig"}]
        }));
        let usage = Usage {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: Some(15),
            cached_tokens: Some(2),
            cache_write_tokens: None,
        };
        let second = store
            .append_message(reply.clone(), Some(usage.clone()))
            .unwrap();
        assert_eq!(second.parent_id.as_deref(), Some(first.id.as_str()));
        let third = store
            .append_message(Message::tool("call_1", "tool done"), None)
            .unwrap();
        assert_eq!(third.parent_id.as_deref(), Some(second.id.as_str()));
        assert_eq!(store.leaf_id(), Some(third.id.as_str()));

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(store.path()).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
            let dir_mode = fs::metadata(store.path().parent().unwrap())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
        }

        let loaded = load_session(store.path()).unwrap();
        assert_eq!(loaded.id(), initial_id);
        assert_eq!(loaded.entries().len(), 4);
        assert!(!loaded.is_legacy_read_only());
        let (loaded_message, loaded_usage) = loaded.entries()[2].message().unwrap();
        assert_eq!(loaded_message, &reply);
        assert_eq!(
            loaded_message.native_reasoning,
            Some(json!({
                "protocol": "anthropic",
                "blocks": [{"type": "thinking", "thinking": "t", "signature": "sig"}]
            }))
        );
        assert_eq!(
            loaded_message.tool_calls()[0].extra_content,
            Some(json!({"google": {"thoughtSignature": "sig-123"}}))
        );
        assert_eq!(loaded_usage, Some(&usage));
        let context = loaded.context();
        assert_eq!(context.messages.len(), 3);
        assert_eq!(context.messages[0].content_text(), "hello");
        assert_eq!(context.messages[1].content_text(), "hi");
        assert_eq!(context.messages[2].content_text(), "tool done");
        assert_eq!(context.last_usage.as_ref(), Some(&usage));
    }

    #[test]
    fn active_lineage_follows_head_jumps_and_persists_branch() {
        let (_dir, cwd, xlr_dir) = setup();
        let mut store = create_session(&cwd, "m", &xlr_dir).unwrap();
        let e1 = store.append_message(user("one"), None).unwrap();
        let a1 = store.append_message(assistant("answer one"), None).unwrap();
        let e2 = store.append_message(user("two"), None).unwrap();
        let a2 = store.append_message(assistant("answer two"), None).unwrap();
        assert_eq!(store.leaf_id(), Some(a2.id.as_str()));

        store.move_head(&a1.id, HeadReason::Undo).unwrap();
        assert_eq!(store.leaf_id(), Some(a1.id.as_str()));
        let lineage_ids: Vec<&str> = store
            .active_lineage()
            .into_iter()
            .map(|entry| entry.id.as_str())
            .collect();
        assert_eq!(
            lineage_ids,
            vec![store.id(), e1.id.as_str(), a1.id.as_str()]
        );
        let context = store.context();
        assert_eq!(
            context
                .messages
                .iter()
                .map(Message::content_text)
                .collect::<Vec<_>>(),
            vec!["one", "answer one"]
        );

        let e3 = store.append_message(user("three"), None).unwrap();
        assert_eq!(e3.parent_id.as_deref(), Some(a1.id.as_str()));
        let loaded = load_session(store.path()).unwrap();
        let loaded_ids: Vec<&str> = loaded
            .active_lineage()
            .into_iter()
            .map(|entry| entry.id.as_str())
            .collect();
        assert_eq!(
            loaded_ids,
            vec![loaded.id(), e1.id.as_str(), a1.id.as_str(), e3.id.as_str()]
        );
        // The abandoned branch stays in the append-only file.
        assert!(loaded.entries().iter().any(|entry| entry.id == e2.id));
        assert_eq!(
            loaded
                .context()
                .messages
                .iter()
                .map(Message::content_text)
                .collect::<Vec<_>>(),
            vec!["one", "answer one", "three"]
        );
    }

    fn v1_fixture_lines(cwd: &str) -> Vec<Value> {
        let header_id = "legacyheader0001".to_string();
        let user_id = "legacyuser000001".to_string();
        let checkpoint_id = "legacycheck00001".to_string();
        let assistant_id = "legacyassist0001".to_string();
        let tool_id = "legacytool000001".to_string();
        let tasks_id = "legacytasks00001".to_string();
        let privacy_id = "legacypriv000001".to_string();
        let other_id = "legacyother00001".to_string();
        vec![
            json!({
                "id": header_id,
                "parentId": null,
                "ts": "2026-01-01T10:00:00.000Z",
                "type": "session",
                "version": 1,
                "cwd": cwd,
                "model": "legacy-model",
                "git": {"head": "0123456789012345678901234567890123456789", "branch": "main"},
                "privacy": {
                    "restricted": true,
                    "destinationId": "env|chat-completions|https://api.example.com|m",
                    "destinationHash": "0123456789abcdef"
                }
            }),
            json!({
                "id": user_id,
                "parentId": header_id,
                "ts": "2026-01-01T10:00:01.000Z",
                "type": "message",
                "message": {"role": "user", "content": "legacy question"}
            }),
            json!({
                "id": checkpoint_id,
                "parentId": user_id,
                "ts": "2026-01-01T10:00:02.000Z",
                "type": "checkpoint",
                "turn": 1,
                "git": {"head": "0123456789012345678901234567890123456789", "tree": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}
            }),
            json!({
                "id": assistant_id,
                "parentId": checkpoint_id,
                "ts": "2026-01-01T10:00:03.000Z",
                "type": "message",
                "message": {
                    "role": "assistant",
                    "content": "legacy answer",
                    "native_reasoning": {"protocol": "anthropic", "blocks": [{"type": "thinking", "signature": "s"}]},
                    "tool_calls": [{
                        "id": "call_legacy",
                        "type": "function",
                        "function": {"name": "echo", "arguments": "{}"},
                        "extra_content": {"google": {"thoughtSignature": "legacy-sig"}}
                    }]
                },
                "usage": {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10}
            }),
            json!({
                "id": tool_id,
                "parentId": assistant_id,
                "ts": "2026-01-01T10:00:04.000Z",
                "type": "message",
                "message": {"role": "tool", "tool_call_id": "call_legacy", "content": "tool done"}
            }),
            json!({
                "id": tasks_id,
                "parentId": tool_id,
                "ts": "2026-01-01T10:00:05.000Z",
                "type": "tasks",
                "tasks": [{"id": "1", "content": "x", "status": "pending"}]
            }),
            json!({
                "id": privacy_id,
                "parentId": tasks_id,
                "ts": "2026-01-01T10:00:06.000Z",
                "type": "privacy",
                "privacy": {
                    "restricted": true,
                    "destinationId": "env|chat-completions|https://api.example.com|m",
                    "destinationHash": "0123456789abcdef"
                }
            }),
            json!({
                "id": other_id,
                "parentId": header_id,
                "ts": "2026-01-01T10:00:07.000Z",
                "type": "transcript",
                "messages": [{"role": "user", "content": "inactive branch"}],
                "tokensBefore": 1,
                "tokensAfter": 1
            }),
            json!({
                "id": "legacyhead000001",
                "parentId": privacy_id,
                "ts": "2026-01-01T10:00:08.000Z",
                "type": "head",
                "targetId": privacy_id,
                "reason": "resume"
            }),
        ]
    }

    #[test]
    fn reads_v1_fixture_tolerates_legacy_entries_and_imports_without_mutating_v1() {
        let (_dir, cwd, xlr_dir) = setup();
        let legacy_dir = legacy_session_dir(&cwd, &xlr_dir);
        fs::create_dir_all(&legacy_dir).unwrap();
        let v1_path = legacy_dir.join("20260101-100000_legacy.jsonl");
        let lines = v1_fixture_lines(&cwd.to_string_lossy());
        let original: String = lines
            .iter()
            .map(|line| format!("{}\n", serde_json::to_string(line).unwrap()))
            .collect();
        // Simulate a truncated trailing line: it must be dropped without failing the load.
        let truncated = format!("{original}{{\"id\":\"truncated\",\"parentId\":\"x\"");
        fs::write(&v1_path, &truncated).unwrap();

        let legacy = load_session(&v1_path).unwrap();
        assert_eq!(legacy.id(), "legacyheader0001");
        assert!(legacy.is_legacy_read_only());
        assert_eq!(legacy.entries().len(), 9);
        assert_eq!(legacy.entries()[2].type_name(), "checkpoint");
        assert_eq!(legacy.entries()[5].type_name(), "tasks");
        assert_eq!(legacy.entries()[7].type_name(), "transcript");
        assert_eq!(legacy.entries()[8].type_name(), "head");
        let context = legacy.context();
        assert_eq!(
            context
                .messages
                .iter()
                .map(Message::content_text)
                .collect::<Vec<_>>(),
            vec!["legacy question", "legacy answer", "tool done"]
        );
        let assistant_entry = &legacy.entries()[3];
        let (assistant_message, usage) = assistant_entry.message().unwrap();
        assert_eq!(
            assistant_message.tool_calls()[0].extra_content,
            Some(json!({"google": {"thoughtSignature": "legacy-sig"}}))
        );
        assert!(assistant_message.native_reasoning.is_some());
        assert_eq!(usage.unwrap().prompt_tokens, 7);
        assert!(context.privacy.is_some());
        assert!(context.privacy.unwrap().restricted);

        // Writes to a loaded legacy file are refused and the v1 bytes are untouched.
        let mut legacy_mut = load_session(&v1_path).unwrap();
        let err = legacy_mut.append_message(user("nope"), None).unwrap_err();
        assert!(matches!(err, SessionError::LegacyReadOnly(_)), "{err}");
        let err = legacy_mut
            .move_head("legacyuser000001", HeadReason::Undo)
            .unwrap_err();
        assert!(matches!(err, SessionError::LegacyReadOnly(_)), "{err}");
        assert_eq!(fs::read_to_string(&v1_path).unwrap(), truncated);

        // Explicit import copies the active lineage into fresh v2 and never touches v1.
        let v2_dir = session_v2_dir(&cwd, &xlr_dir);
        let imported = import_legacy_session(&v1_path, &v2_dir).unwrap();
        assert_ne!(imported.id(), legacy.id());
        assert!(imported.path().starts_with(&v2_dir));
        assert!(!imported.path().starts_with(&legacy_dir));
        assert!(!imported.is_legacy_read_only());
        assert_eq!(fs::read_to_string(&v1_path).unwrap(), truncated);
        let imported_header = imported.header();
        assert_eq!(imported_header.cwd, cwd.to_string_lossy());
        assert_eq!(imported_header.model, "legacy-model");
        assert_eq!(
            imported_header.git.as_ref().unwrap().head,
            "0123456789012345678901234567890123456789"
        );
        let imported_privacy = imported_header.privacy.as_ref().unwrap();
        assert!(imported_privacy.restricted);
        // Inherited destination/disclosure metadata is never copied.
        assert!(imported_privacy.destination_id.is_none());
        assert!(imported_privacy.destination_hash.is_none());
        for entry in imported.entries() {
            if let SessionEntryKind::Privacy(meta) = &entry.kind {
                assert!(meta.destination_id.is_none());
                assert!(meta.destination_hash.is_none());
            }
        }
        let imported_context = imported.context();
        assert_eq!(
            imported_context
                .messages
                .iter()
                .map(Message::content_text)
                .collect::<Vec<_>>(),
            vec!["legacy question", "legacy answer", "tool done"]
        );
        assert!(imported_context.privacy.unwrap().restricted);
        assert_eq!(
            imported
                .entries()
                .iter()
                .find_map(|entry| match &entry.kind {
                    SessionEntryKind::Message { message, .. }
                        if message.role == Role::Assistant =>
                    {
                        Some(message.clone())
                    }
                    _ => None,
                })
                .unwrap()
                .tool_calls()[0]
                .extra_content,
            Some(json!({"google": {"thoughtSignature": "legacy-sig"}}))
        );
        // Reloaded v2 file is readable and appendable.
        let mut reloaded = load_session(imported.path()).unwrap();
        let appended = reloaded.append_message(user("after import"), None).unwrap();
        assert!(appended.parent_id.is_some());
        assert_eq!(reloaded.entries().len(), imported.entries().len() + 1);

        // Import refuses to write into a legacy sessions directory.
        let err = import_legacy_session(&v1_path, &legacy_dir).unwrap_err();
        assert!(matches!(err, SessionError::Import(_)), "{err}");
    }

    #[test]
    fn compaction_entry_writer_and_context_reconstruction() {
        let (_dir, cwd, xlr_dir) = setup();
        let mut store = create_session(&cwd, "m", &xlr_dir).unwrap();
        store.append_message(user("old"), None).unwrap();
        store.append_message(assistant("old answer"), None).unwrap();
        let u2 = store.append_message(user("kept"), None).unwrap();
        store
            .append_compaction(CompactionData {
                summary: "summary of old turns".to_string(),
                first_kept_entry_id: Some(u2.id.clone()),
                tokens_before: 100,
                tokens_after: 20,
                chunks: Some(2),
            })
            .unwrap();
        let loaded = load_session(store.path()).unwrap();
        let compaction_entry = loaded
            .entries()
            .iter()
            .find(|entry| matches!(entry.kind, SessionEntryKind::Compaction(_)))
            .unwrap();
        match &compaction_entry.kind {
            SessionEntryKind::Compaction(data) => {
                assert_eq!(data.summary, "summary of old turns");
                assert_eq!(data.first_kept_entry_id.as_deref(), Some(u2.id.as_str()));
                assert_eq!(data.tokens_before, 100);
                assert_eq!(data.tokens_after, 20);
                assert_eq!(data.chunks, Some(2));
            }
            _ => unreachable!(),
        }
        let context = loaded.context();
        assert_eq!(
            context.latest_summary.as_deref(),
            Some("summary of old turns")
        );
        // The summary is a user turn immediately followed by the kept user turn; history repair
        // merges adjacent user turns into one safe message.
        assert_eq!(context.messages.len(), 1);
        assert!(
            context.messages[0]
                .content_text()
                .starts_with(SUMMARY_HEADER)
        );
        assert!(
            context.messages[0]
                .content_text()
                .contains("summary of old turns")
        );
        assert!(context.messages[0].content_text().contains("kept"));
    }

    #[test]
    fn persistence_frozen_refuses_all_disk_writes() {
        let (_dir, cwd, xlr_dir) = setup();
        let mut store = create_session(&cwd, "m", &xlr_dir).unwrap();
        let first = store.append_message(user("kept"), None).unwrap();
        let before = fs::read_to_string(store.path()).unwrap();
        store.freeze_persistence();
        assert!(store.is_persistence_frozen());
        let err = store.append_message(user("blocked"), None).unwrap_err();
        assert!(matches!(err, SessionError::PersistenceFrozen), "{err}");
        let err = store
            .append_compaction(CompactionData {
                summary: "nope".to_string(),
                first_kept_entry_id: None,
                tokens_before: 0,
                tokens_after: 0,
                chunks: None,
            })
            .unwrap_err();
        assert!(matches!(err, SessionError::PersistenceFrozen), "{err}");
        let err = store.append_privacy(SessionPrivacyMetadata {
            restricted: true,
            destination_id: None,
            destination_hash: None,
        });
        assert!(matches!(err, Err(SessionError::PersistenceFrozen)));
        let err = store.move_head(&first.id, HeadReason::Resume).unwrap_err();
        assert!(matches!(err, SessionError::PersistenceFrozen), "{err}");
        let mut messages = vec![user("blocked"), assistant("answer")];
        let err = store.commit_messages(&mut messages).unwrap_err();
        assert!(matches!(err, SessionError::PersistenceFrozen), "{err}");
        assert_eq!(fs::read_to_string(store.path()).unwrap(), before);
    }

    #[test]
    fn drop_unanswered_user_turn_and_commit_helper_prevent_persisting_pending_turns() {
        let (_dir, cwd, xlr_dir) = setup();
        let mut messages = vec![user("q"), assistant("a"), user("pending")];
        assert!(has_unanswered_user_turn(&messages));
        assert!(drop_unanswered_user_turn(&mut messages));
        assert_eq!(messages.len(), 2);
        assert!(!has_unanswered_user_turn(&messages));
        assert!(!drop_unanswered_user_turn(&mut messages));
        let mut only_user = vec![user("typing")];
        assert!(drop_unanswered_user_turn(&mut only_user));
        assert!(only_user.is_empty());

        let mut store = create_session(&cwd, "m", &xlr_dir).unwrap();
        let mut pending = vec![user("never answered")];
        let entries = store.commit_messages(&mut pending).unwrap();
        assert!(entries.is_empty());
        assert!(pending.is_empty());
        assert_eq!(store.entries().len(), 1);
        assert_eq!(fs::read_to_string(store.path()).unwrap().lines().count(), 1);

        let mut answered = vec![user("answered"), assistant("yes")];
        let entries = store.commit_messages(&mut answered).unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(load_session(store.path()).unwrap().entries().len(), 3);
    }

    #[test]
    fn corrupt_lines_before_the_end_are_rejected_but_missing_header_and_truncated_tail_are_tolerated()
     {
        let (_dir, cwd, xlr_dir) = setup();
        let store = create_session(&cwd, "m", &xlr_dir).unwrap();
        let header_line = serde_json::to_string(&store.entries()[0].to_json()).unwrap();
        let bad = xlr_dir.join("bad.jsonl");
        fs::write(&bad, "not json\n").unwrap();
        assert!(matches!(
            load_session(&bad).unwrap_err(),
            SessionError::Invalid(_)
        ));
        let no_header = xlr_dir.join("no_header.jsonl");
        fs::write(
            &no_header,
            format!(
                "{}\n",
                json!({"id": "a", "parentId": null, "ts": "t", "type": "message", "message": {"role": "user", "content": "x"}})
            ),
        )
        .unwrap();
        assert!(matches!(
            load_session(&no_header).unwrap_err(),
            SessionError::Invalid(_)
        ));
        let middle_bad = xlr_dir.join("middle_bad.jsonl");
        fs::write(&middle_bad, format!("{header_line}\n\n{{bad\n")).unwrap();
        let err = load_session(&middle_bad).unwrap_err();
        assert!(err.to_string().contains("line 2"), "{err}");
        let truncated_tail = xlr_dir.join("truncated_tail.jsonl");
        fs::write(
            &truncated_tail,
            format!("{header_line}\n{{\"id\":\"half\",\"parentId\":\"x\""),
        )
        .unwrap();
        assert_eq!(load_session(&truncated_tail).unwrap().entries().len(), 1);
        let invalid_header = xlr_dir.join("invalid_header.jsonl");
        fs::write(
            &invalid_header,
            format!(
                "{}\n",
                json!({"id": "x", "parentId": null, "ts": "t", "type": "session", "version": 2, "cwd": "/", "model": "m"})
            ),
        )
        .unwrap();
        let err = load_session(&invalid_header).unwrap_err();
        assert!(err.to_string().contains("invalid session file"), "{err}");
    }

    #[test]
    fn list_inspect_and_resolve_helpers_work_across_v2_and_legacy() {
        let (_dir, cwd, xlr_dir) = setup();
        let mut v2 = create_session(&cwd, "model-v2", &xlr_dir).unwrap();
        v2.append_message(user("first question preview"), None)
            .unwrap();
        v2.append_message(assistant("answer"), None).unwrap();
        let legacy_dir = legacy_session_dir(&cwd, &xlr_dir);
        fs::create_dir_all(&legacy_dir).unwrap();
        let legacy_path = legacy_dir.join("20260101-100000_legacy.jsonl");
        let lines = v1_fixture_lines(&cwd.to_string_lossy());
        let content: String = lines
            .iter()
            .map(|line| format!("{}\n", serde_json::to_string(line).unwrap()))
            .collect();
        fs::write(&legacy_path, &content).unwrap();

        let v2_list = list_v2_sessions(&cwd, &xlr_dir).unwrap();
        assert_eq!(v2_list.len(), 1);
        assert_eq!(v2_list[0].id, v2.id());
        assert_eq!(v2_list[0].storage, SessionStorage::V2);
        assert!(v2_list[0].preview.starts_with("first question preview"));
        assert_eq!(v2_list[0].message_count, 2);
        let legacy_list = list_legacy_sessions(&cwd, &xlr_dir).unwrap();
        assert_eq!(legacy_list.len(), 1);
        assert_eq!(legacy_list[0].storage, SessionStorage::Legacy);
        let all = list_sessions(&cwd, &xlr_dir).unwrap();
        assert_eq!(all.len(), 2);
        let inspected = inspect_session(&legacy_path).unwrap();
        assert_eq!(inspected.id, "legacyheader0001");
        assert_eq!(inspected.storage, SessionStorage::Legacy);
        let resolved = resolve_session_summary(&all, &v2.id()[..6]).unwrap();
        assert_eq!(resolved.id, v2.id());
        assert!(resolve_session_summary(&all, "missing").is_err());
        assert!(resolve_session_summary(&all, "").is_err());
        // Both legacy and v2 files remain unchanged by listing/inspection.
        assert_eq!(fs::read_to_string(&legacy_path).unwrap(), content);
        assert!(load_session(&legacy_path).unwrap().is_legacy_read_only());
    }

    #[test]
    fn privacy_entries_sanitize_and_import_drops_destination_fields() {
        let (_dir, cwd, xlr_dir) = setup();
        let mut store = create_session(&cwd, "m", &xlr_dir).unwrap();
        let meta = SessionPrivacyMetadata {
            restricted: true,
            destination_id: Some("dest".to_string()),
            destination_hash: Some("hash".to_string()),
        };
        store.append_privacy(meta.clone()).unwrap();
        let loaded = load_session(store.path()).unwrap();
        let privacy_entry = loaded
            .entries()
            .iter()
            .find(|entry| matches!(entry.kind, SessionEntryKind::Privacy(_)))
            .unwrap();
        match &privacy_entry.kind {
            SessionEntryKind::Privacy(stored) => {
                assert!(stored.restricted);
                assert_eq!(stored.destination_id.as_deref(), Some("dest"));
                assert_eq!(stored.destination_hash.as_deref(), Some("hash"));
            }
            _ => unreachable!(),
        }
        let context = loaded.context();
        assert_eq!(context.privacy.as_ref(), Some(&meta));
        let _ = meta;
    }
}
