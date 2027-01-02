//! XLR runtime: config/profile loading, canonical path guard, native process supervisor,
//! the seven built-in tools (`read`, `edit`, `write`, `shell`, `search`, `glob`, `web`),
//! read-only memory index loading, file-based skill discovery, fail-closed privacy engine,
//! append-only JSONL session store and lazy stdio-only MCP client.

pub mod config;
pub mod guard;
pub mod mcp;
pub mod memory;
pub mod models;
pub mod privacy;
pub mod process;
pub mod session;
pub mod skills;
pub mod tools;

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use xlr_core::SystemPromptContext;

pub use config::{
    Config, ConfigError, ConfigMode, ConfigResult, LoadedConfig, NetworkSettings, Profile,
    ProviderStore, ResolveConfigOptions, installation_env_file, load_providers_file,
    parse_env_file, providers_path, resolve_config, resolve_config_in, resolve_model_metadata_for,
    xlr_config_dir,
};
pub use guard::{
    canonical_path, child_env, is_inside, is_protected_basename, is_protected_path, real_target_in,
    real_target_in_with_opts, reject_special_file, replace_file, resolve_in,
};
pub use mcp::{
    BUILTIN_TOOL_NAMES, DEFAULT_MCP_REQUEST_TIMEOUT_MS, LoadedMcpConfig, MAX_MCP_INDEX_BYTES,
    MAX_MCP_LINE_BYTES, McpCallResult, McpError, McpManager, McpManagerOptions, McpScope,
    McpServerConfig, McpTool, TrustEntry, TrustStore, build_mcp_stdio_env, format_mcp_activation,
    format_mcp_index, is_builtin_tool_name, is_project_trusted, load_mcp_config,
    load_trusted_store, mcp_tool_name, process_is_alive, project_trust_hash, project_trust_key,
    revoke_project_trust, sanitize_mcp_part, save_trusted_store, trust_project, trusted_store_path,
    untrust_project, validate_mcp_tool_names,
};
pub use memory::{
    MAX_INDEX_CHARS, combine_memory_index, encode_normalized_path, encode_project_path,
    global_memory_dir, memory_dir, read_combined_memory_index,
    read_combined_memory_index_with_budget, read_index_file,
};
pub use models::{
    DEFAULT_CONTEXT_WINDOW, MetadataSource, ModelMetadataInputs, ModelOverride,
    ResolvedModelMetadata, lookup_builtin_model_metadata, resolve_model_metadata,
};
pub use privacy::{
    DEFAULT_DENIED_FIELDS, DataClassification, DestinationFingerprint, DestinationIdentity,
    DestinationSwitchDenial, NormalizedEndpoint, PersistKind, PrivacyDenial, PrivacyError,
    PrivacyErrorCode, PrivacyGrantKind, PrivacyGrants, PrivacyLoadOptions, PrivacyPolicy,
    PrivacySessionState, PrivacyStatusSummary, ResolvedLocalPath, SendPurpose,
    SessionPrivacyMetadata, StructuredSummaryPolicy, compute_destination_fingerprint,
    load_privacy_policy, load_privacy_policy_with_options, merge_privacy_policies,
    normalize_endpoint, privacy_policy_path, project_privacy_policy_path,
};
pub use process::{ProcessError, ProcessOutput, ProcessSpec, StopReason, run_supervised};
pub use session::{
    CompactionData, HeadReason, LegacyEntry, SUMMARY_HEADER, SessionContext, SessionCreateOptions,
    SessionEntry, SessionEntryKind, SessionError, SessionGitInfo, SessionHeader, SessionStorage,
    SessionStore, SessionSummary, build_session_context, create_session,
    create_session_with_options, drop_unanswered_user_turn, encoded_project_dir,
    format_compaction_message, has_unanswered_user_turn, import_legacy_session, inspect_session,
    is_legacy_session_path, legacy_session_dir, list_legacy_sessions, list_sessions,
    list_v2_sessions, load_session, resolve_session_summary, session_dir, session_v2_dir,
};
pub use skills::{SkillEntry, SkillScope, discover_skills, format_skills_index};
pub use tools::ToolRuntime;

/// Detect a git repository by walking up for `.git` (directory or worktree file), without spawning git.
pub fn is_git_repo(cwd: &Path) -> bool {
    let mut dir = cwd.to_path_buf();
    loop {
        if dir.join(".git").exists() {
            return true;
        }
        match dir.parent() {
            Some(parent) if parent != dir => dir = parent.to_path_buf(),
            _ => return false,
        }
    }
}

fn civil_date_from_unix_days(days: i64) -> String {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02}")
}

/// Current UTC calendar date as `YYYY-MM-DD` (no chrono dependency).
pub fn today_utc() -> String {
    let days = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| (duration.as_secs() / 86_400) as i64)
        .unwrap_or(0);
    civil_date_from_unix_days(days)
}

fn read_agents_md(path: &Path) -> Result<Option<String>, String> {
    match fs::read_to_string(path) {
        Ok(text) => {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                Ok(None)
            } else {
                Ok(Some(trimmed.chars().take(20_000).collect()))
            }
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("cannot read {}: {err}", path.display())),
    }
}

/// Build the system prompt context: static environment, global/project AGENTS.md, the read-only
/// memory index and the file-based skills index (all read once at startup).
pub fn build_prompt_context(cwd: &Path, xlr_dir: &Path) -> Result<SystemPromptContext, String> {
    build_prompt_context_with_privacy(cwd, xlr_dir, None)
}

/// Like [`build_prompt_context`], omitting any `AGENTS.md`, memory index, or skill entry whose
/// path is classified `Restricted` by the privacy state so restricted content never leaks into
/// the system prompt.
pub fn build_prompt_context_with_privacy(
    cwd: &Path,
    xlr_dir: &Path,
    privacy: Option<&crate::privacy::PrivacySessionState>,
) -> Result<SystemPromptContext, String> {
    let cwd_display = cwd.to_string_lossy().to_string();
    let os = format!("{} {}", std::env::consts::OS, std::env::consts::ARCH);
    let date = today_utc();
    let is_git = is_git_repo(cwd);
    let mut ctx = SystemPromptContext::new(cwd_display, os, date, is_git);
    let is_restricted = |path: &Path| {
        privacy.is_some_and(|state| {
            state.classify_path(path, Some(cwd)) == crate::privacy::DataClassification::Restricted
        })
    };

    let global_path = xlr_dir.join("AGENTS.md");
    let project_path = cwd.join("AGENTS.md");
    let same_file = canonical_path(&global_path) == canonical_path(&project_path);
    ctx.global_agents = if is_restricted(&global_path) {
        None
    } else {
        read_agents_md(&global_path).map_err(|err| format!("{err} ({})", global_path.display()))?
    };
    if same_file {
        ctx.project_agents = None;
    } else {
        ctx.project_agents = if is_restricted(&project_path) {
            None
        } else {
            read_agents_md(&project_path)?
        };
    }
    let project_memory_dir = memory::memory_dir(cwd, xlr_dir);
    let global_memory_dir = memory::global_memory_dir(xlr_dir);
    let project_index = if is_restricted(&project_memory_dir.join("index.md")) {
        None
    } else {
        memory::read_index_file(&project_memory_dir)?
    };
    let global_index = if is_restricted(&global_memory_dir.join("index.md")) {
        None
    } else {
        memory::read_index_file(&global_memory_dir)?
    };
    ctx.memory_index = memory::combine_memory_index(
        project_index.as_deref(),
        global_index.as_deref(),
        memory::MAX_INDEX_CHARS,
    );
    let discovered = skills::discover_skills(cwd, xlr_dir);
    let filtered: Vec<_> = discovered
        .into_iter()
        .filter(|skill| !is_restricted(&skill.location))
        .collect();
    ctx.skills_index = skills::format_skills_index(&filtered);
    Ok(ctx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_date_conversion_is_correct_for_known_dates() {
        assert_eq!(civil_date_from_unix_days(0), "1970-01-01");
        assert_eq!(civil_date_from_unix_days(19_723), "2024-01-01");
        assert_eq!(civil_date_from_unix_days(20_089), "2025-01-01"); // leap year 2024 included
    }

    #[test]
    fn git_repo_detection_walks_up() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        let nested = repo.join("a/b");
        fs::create_dir_all(&nested).unwrap();
        assert!(!is_git_repo(&nested));
        fs::create_dir_all(repo.join(".git")).unwrap();
        assert!(is_git_repo(&nested));
    }

    #[test]
    fn prompt_context_reads_agents_files_and_skips_duplicates() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_dir = dir.path().join("xlr");
        let cwd = dir.path().join("work");
        fs::create_dir_all(&xlr_dir).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        fs::write(xlr_dir.join("AGENTS.md"), " global rules \n").unwrap();
        fs::write(cwd.join("AGENTS.md"), "\nproject rules\n").unwrap();
        let ctx = build_prompt_context(&cwd, &xlr_dir).unwrap();
        assert_eq!(ctx.global_agents.as_deref(), Some("global rules"));
        assert_eq!(ctx.project_agents.as_deref(), Some("project rules"));
        assert!(ctx.cwd.ends_with("work"));
        assert_eq!(ctx.date.len(), 10);
        assert!(ctx.memory_index.is_none());
        assert!(ctx.skills_index.is_none());
        // Running inside the xlr dir does not duplicate the same AGENTS.md.
        let ctx = build_prompt_context(&xlr_dir, &xlr_dir).unwrap();
        assert_eq!(ctx.global_agents.as_deref(), Some("global rules"));
        assert!(ctx.project_agents.is_none());
    }

    #[test]
    fn prompt_context_injects_memory_index_and_skills() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_dir = dir.path().join("xlr");
        let cwd = dir.path().join("work");
        fs::create_dir_all(&cwd).unwrap();
        let memory_dir = memory::memory_dir(&cwd, &xlr_dir);
        fs::create_dir_all(&memory_dir).unwrap();
        fs::write(
            memory_dir.join("index.md"),
            "- `decisions` (1 line): prefer rust\n",
        )
        .unwrap();
        let skills_dir = xlr_dir.join("skills").join("demo");
        fs::create_dir_all(&skills_dir).unwrap();
        fs::write(
            skills_dir.join("SKILL.md"),
            "---\nname: demo\ndescription: Demo skill\n---\nDo the thing.\n",
        )
        .unwrap();
        let ctx = build_prompt_context(&cwd, &xlr_dir).unwrap();
        let memory_index = ctx.memory_index.as_deref().unwrap();
        assert!(memory_index.contains("`decisions`"));
        let skills_index = ctx.skills_index.as_deref().unwrap();
        assert!(skills_index.starts_with("# Available Skills"));
        assert!(skills_index.contains("<location>"));
        let prompt = xlr_core::build_system_prompt(&ctx);
        assert!(prompt.contains("# Project Memory Index"));
        assert!(prompt.contains("# Available Skills"));
        assert!(
            prompt.find("# Environment").unwrap() < prompt.find("# Project Memory Index").unwrap()
        );
    }

    #[test]
    fn prompt_context_filters_restricted_agents_memory_and_skills() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_dir = dir.path().join("xlr");
        let cwd = dir.path().join("work");
        fs::create_dir_all(&xlr_dir).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        fs::write(xlr_dir.join("AGENTS.md"), "global rules\n").unwrap();
        fs::write(cwd.join("AGENTS.md"), "project secret rules\n").unwrap();

        let project_memory_dir = memory::memory_dir(&cwd, &xlr_dir);
        fs::create_dir_all(&project_memory_dir).unwrap();
        let project_index_path = project_memory_dir.join("index.md");
        fs::write(&project_index_path, "- secret-mem (1 line): infer\n").unwrap();

        let global_skill_dir = xlr_dir.join("skills").join("public");
        fs::create_dir_all(&global_skill_dir).unwrap();
        fs::write(
            global_skill_dir.join("SKILL.md"),
            "---\nname: public\ndescription: Public skill\n---\nBody\n",
        )
        .unwrap();
        let project_skill_dir = cwd.join(".xlr").join("skills").join("secret");
        fs::create_dir_all(&project_skill_dir).unwrap();
        fs::write(
            project_skill_dir.join("SKILL.md"),
            "---\nname: secret\ndescription: Restricted skill\n---\nBody\n",
        )
        .unwrap();

        let policy = crate::privacy::PrivacyPolicy {
            restricted_paths: vec![
                "AGENTS.md".to_string(),
                ".xlr/skills/secret".to_string(),
                ".xlr/skills/secret/**".to_string(),
                project_index_path.to_string_lossy().to_string(),
            ],
            ..crate::privacy::PrivacyPolicy::default()
        };
        let state = crate::privacy::PrivacySessionState::new(&cwd, policy, &[]);
        let ctx = build_prompt_context_with_privacy(&cwd, &xlr_dir, Some(&state)).unwrap();
        assert_eq!(ctx.global_agents.as_deref(), Some("global rules"));
        assert!(ctx.project_agents.is_none(), "{:?}", ctx.project_agents);
        assert!(ctx.memory_index.is_none(), "{:?}", ctx.memory_index);
        let skills = ctx.skills_index.as_deref().unwrap_or("");
        assert!(skills.contains("<name>public</name>"), "{skills}");
        assert!(!skills.contains("secret"), "{skills}");
        assert!(!skills.contains("Restricted skill"), "{skills}");
    }
}
