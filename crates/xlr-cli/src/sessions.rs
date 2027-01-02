//! CLI session persistence: lazy v2 creation, read-only v1 resume/import, privacy enforcement.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use xlr_core::Message;
use xlr_runtime::{
    PersistKind, PrivacySessionState, SessionContext, SessionCreateOptions, SessionPrivacyMetadata,
    SessionStore, create_session_with_options, drop_unanswered_user_turn, import_legacy_session,
    list_sessions, load_session, resolve_session_summary, session_v2_dir,
};

/// A loaded session ready to hydrate `Agent` and, when persistence is enabled, keep appending.
pub struct ResumedSession {
    pub store: SessionStore,
    pub context: SessionContext,
}

/// Resolve `--resume <id>` or `--continue` into a loaded session without writing anything.
pub fn resolve_resume(
    cwd: &Path,
    xlr_dir: &Path,
    resume: Option<&str>,
    continue_latest: bool,
) -> Result<Option<ResumedSession>, String> {
    if resume.is_none() && !continue_latest {
        return Ok(None);
    }
    let summaries = list_sessions(cwd, xlr_dir).map_err(|err| err.to_string())?;
    let summary = match resume {
        Some(target) => resolve_session_summary(&summaries, target)
            .map_err(|err| err.to_string())?
            .clone(),
        None => summaries
            .into_iter()
            .next()
            .ok_or_else(|| "no saved sessions for this directory".to_string())?,
    };
    let store = load_session(&summary.path).map_err(|err| err.to_string())?;
    let context = store.context();
    Ok(Some(ResumedSession { store, context }))
}

/// Prepare resumed history for `Agent` hydration. A trailing unanswered user turn is dropped so
/// the next `push_user` appends a fresh user message instead of merging the new prompt into an
/// already-persisted turn; that would hide the prompt from the next persistence slice.
/// Returns the hydrated messages and how many of them are already persisted/imported.
pub fn prepare_resumed_messages(mut messages: Vec<Message>) -> (Vec<Message>, usize) {
    drop_unanswered_user_turn(&mut messages);
    let persisted_len = messages.len();
    (messages, persisted_len)
}

/// Apply resume-time privacy rules: restricted sessions taint, freeze, and bind destination;
/// clean sessions clear any prior taint/grants.
pub fn apply_resumed_privacy(
    state: &mut PrivacySessionState,
    privacy: Option<&SessionPrivacyMetadata>,
) {
    state.reset_for_clean_session();
    if let Some(meta) = privacy
        && meta.restricted
    {
        state.mark_resumed_restricted(meta);
    }
}

/// Holds the active session handle across turns. Files are created lazily on the first
/// completed turn with answered messages when persistence is allowed.
pub struct SessionPersistence {
    cwd: PathBuf,
    xlr_dir: PathBuf,
    model: String,
    enabled: bool,
    store: Option<SessionStore>,
    pending_legacy: Option<(PathBuf, String)>,
}

impl SessionPersistence {
    pub fn new(cwd: PathBuf, xlr_dir: PathBuf, model: String, no_session: bool) -> Self {
        Self {
            cwd,
            xlr_dir,
            model,
            enabled: !no_session,
            store: None,
            pending_legacy: None,
        }
    }

    /// Attach a resumed session. Legacy v1 sessions stay pending so the first allowed commit
    /// imports them into a fresh v2 store; the v1 file is never written.
    /// Update the model recorded in newly created session headers after `/model` or `/provider`.
    pub fn set_model(&mut self, model: String) {
        self.model = model;
    }

    pub fn attach_resumed(&mut self, resumed: ResumedSession) {
        if !self.enabled {
            return;
        }
        let ResumedSession { store, .. } = resumed;
        if store.is_legacy_read_only() {
            let path = store.path().to_path_buf();
            let id = store.id().to_string();
            self.store = None;
            self.pending_legacy = Some((path, id));
        } else {
            self.pending_legacy = None;
            self.store = Some(store);
        }
    }

    /// Forget the current session handle so the next completed turn starts a fresh v2 file.
    pub fn detach_for_clear(&mut self) {
        self.store = None;
        self.pending_legacy = None;
    }

    pub fn status_label(&self, privacy: &PrivacySessionState) -> String {
        if !self.enabled {
            return "(no-session)".to_string();
        }
        let frozen = privacy.is_persistence_frozen();
        if let Some(store) = &self.store {
            let state = if frozen || store.is_persistence_frozen() {
                "frozen"
            } else {
                "v2"
            };
            return format!("{} ({state})", store.id());
        }
        if let Some((_, id)) = &self.pending_legacy {
            return format!("{id} (v1 read-only)");
        }
        if frozen {
            "(frozen)".to_string()
        } else {
            "(none)".to_string()
        }
    }

    /// Persist the answered messages of one completed turn. Never creates or writes a file when
    /// disabled, frozen, or privacy denies session persistence. Returns how many messages were
    /// actually committed after dropping any trailing unanswered user turn.
    pub fn commit_turn(
        &mut self,
        new_messages: &[Message],
        privacy: &Mutex<PrivacySessionState>,
    ) -> usize {
        if !self.enabled {
            return 0;
        }
        let meta = {
            let mut state = privacy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if !state.can_persist(PersistKind::Session) {
                state.freeze_persistence();
                drop(state);
                if let Some(store) = &mut self.store {
                    store.freeze_persistence();
                }
                return 0;
            }
            if state.is_tainted() {
                state.safe_persistence_metadata()
            } else {
                None
            }
        };
        let mut messages: Vec<Message> = new_messages.to_vec();
        drop_unanswered_user_turn(&mut messages);
        if messages.is_empty() {
            return 0;
        }
        if self
            .store
            .as_ref()
            .is_some_and(SessionStore::is_persistence_frozen)
        {
            return 0;
        }
        let mut metadata_in_header = false;
        if self.store.is_none() {
            if let Some((v1_path, id)) = self.pending_legacy.take() {
                let v2_dir = session_v2_dir(&self.cwd, &self.xlr_dir);
                match import_legacy_session(&v1_path, &v2_dir) {
                    Ok(store) => self.store = Some(store),
                    Err(_) => {
                        self.pending_legacy = Some((v1_path, id));
                        return 0;
                    }
                }
            } else {
                let options = SessionCreateOptions {
                    git: None,
                    privacy: meta.clone(),
                    now: None,
                };
                match create_session_with_options(&self.cwd, &self.model, &self.xlr_dir, options) {
                    Ok(store) => {
                        self.store = Some(store);
                        metadata_in_header = true;
                    }
                    Err(_) => return 0,
                }
            }
        }
        let Some(store) = &mut self.store else {
            return 0;
        };
        if !metadata_in_header && let Some(meta) = meta {
            let _ = store.append_privacy(meta);
        }
        match store.commit_messages(&mut messages) {
            Ok(entries) => entries.len(),
            Err(_) => 0,
        }
    }
}
