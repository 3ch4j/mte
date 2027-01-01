//! XLR Slice 1 runtime: config/profile loading, canonical path guard, native process supervisor and
//! the four Slice 1 tools (`read`, `search`, `glob`, `shell`).

pub mod config;
pub mod guard;
pub mod process;
pub mod tools;

use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use xlr_core::SystemPromptContext;

pub use config::{
    Config, ConfigError, ConfigMode, ConfigResult, LoadedConfig, NetworkSettings, Profile,
    ProviderStore, ResolveConfigOptions, installation_env_file, load_providers_file,
    parse_env_file, providers_path, resolve_config, resolve_config_in, xlr_config_dir,
};
pub use guard::{
    canonical_path, child_env, is_inside, is_protected_basename, is_protected_path, real_target_in,
    resolve_in,
};
pub use process::{ProcessError, ProcessOutput, ProcessSpec, StopReason, run_supervised};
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

/// Build the system prompt context: static environment + global/project AGENTS.md (read once).
pub fn build_prompt_context(cwd: &Path, xlr_dir: &Path) -> Result<SystemPromptContext, String> {
    let cwd_display = cwd.to_string_lossy().to_string();
    let os = format!("{} {}", std::env::consts::OS, std::env::consts::ARCH);
    let date = today_utc();
    let is_git = is_git_repo(cwd);
    let mut ctx = SystemPromptContext::new(cwd_display, os, date, is_git);

    let global_path = xlr_dir.join("AGENTS.md");
    let project_path = cwd.join("AGENTS.md");
    let same_file = canonical_path(&global_path) == canonical_path(&project_path);
    ctx.global_agents =
        read_agents_md(&global_path).map_err(|err| format!("{err} ({})", global_path.display()))?;
    if same_file {
        ctx.project_agents = None;
    } else {
        ctx.project_agents = read_agents_md(&project_path)?;
    }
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
        // Running inside the xlr dir does not duplicate the same AGENTS.md.
        let ctx = build_prompt_context(&xlr_dir, &xlr_dir).unwrap();
        assert_eq!(ctx.global_agents.as_deref(), Some("global rules"));
        assert!(ctx.project_agents.is_none());
    }
}
