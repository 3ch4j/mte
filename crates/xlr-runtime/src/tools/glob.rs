//! `glob` tool: file listing inside the working directory using `ignore` + `globset`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use globset::GlobBuilder;
use ignore::WalkBuilder;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::ToolSchema;

use crate::guard::{
    canonical_path, is_inside, is_protected_basename, is_protected_path, real_target_in,
};
use crate::privacy::{DataClassification, PrivacyErrorCode, PrivacySessionState};
use crate::tools::{
    opt_bool_arg, opt_positive_int_arg, opt_str_arg, privacy_classify,
    privacy_explicit_path_restricted, privacy_freeze_before_restricted, privacy_processing_granted,
    str_arg,
};

const DEFAULT_LIMIT: usize = 200;

pub fn schema() -> ToolSchema {
    ToolSchema {
        name: "glob".to_string(),
        description: "List files matching a glob pattern in the working directory. Respects .gitignore unless include_ignored is true.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string", "description": "Glob pattern relative to path (e.g. '**/*', 'src/**/*.rs')"},
                "path": {"type": "string", "description": "Subdirectory to search (default '.')"},
                "limit": {"type": "integer", "minimum": 1, "description": "Max file paths to return (default 200)"},
                "include_ignored": {"type": "boolean", "description": "Include git-ignored files (default false)"}
            },
            "required": ["pattern"]
        }),
    }
}

fn normalize(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

pub fn run_glob(
    cwd: &Path,
    protected_paths: &[PathBuf],
    args: &Value,
    cancel: &CancellationToken,
) -> Result<String, String> {
    run_glob_with_privacy(cwd, protected_paths, args, cancel, None)
}

pub fn run_glob_with_privacy(
    cwd: &Path,
    protected_paths: &[PathBuf],
    args: &Value,
    cancel: &CancellationToken,
    privacy: Option<&Arc<Mutex<PrivacySessionState>>>,
) -> Result<String, String> {
    let pattern = str_arg(args, "pattern")?;
    if pattern.trim().is_empty() {
        return Err("pattern is empty".to_string());
    }
    if pattern.starts_with('/')
        || pattern.starts_with('\\')
        || pattern.as_bytes().get(1) == Some(&b':')
        || pattern.split(['/', '\\']).any(|segment| segment == "..")
    {
        return Err(format!(
            "pattern must stay inside the working directory: {pattern}"
        ));
    }
    let limit = opt_positive_int_arg(args, "limit", DEFAULT_LIMIT)?;
    let include_ignored = opt_bool_arg(args, "include_ignored")?.unwrap_or(false);
    let explicit_path = opt_str_arg(args, "path")?;
    let raw_where = explicit_path.clone().unwrap_or_else(|| ".".to_string());

    let target_real = real_target_in(cwd, &raw_where, protected_paths)?;
    if is_protected_path(&target_real, protected_paths) {
        return Err(format!("path is protected (xlr config): {raw_where}"));
    }
    let mut restricted_access = false;
    if explicit_path.is_some() && privacy_explicit_path_restricted(privacy, &target_real, cwd) {
        if !privacy_processing_granted(privacy) {
            return Err(format!(
                "{}: local processing grant is required to list a restricted path; run /privacy grant processing",
                PrivacyErrorCode::PrivacyProcessingDenied
            ));
        }
        restricted_access = true;
    }
    let metadata = fs::metadata(&target_real).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            format!("directory not found: {raw_where}")
        } else {
            format!("cannot access directory: {err}")
        }
    })?;
    if !metadata.is_dir() {
        return Err(format!("not a directory: {raw_where}"));
    }
    let cwd_real = fs::canonicalize(cwd)
        .map(|path| canonical_path(&path))
        .map_err(|_| format!("working directory is not accessible: {}", cwd.display()))?;

    let normalized_pattern = pattern.replace('\\', "/");
    let pattern_allows_dot = normalized_pattern
        .split('/')
        .any(|segment| segment.starts_with('.') && segment.len() > 1);
    let matcher = GlobBuilder::new(&normalized_pattern)
        .literal_separator(true)
        .build()
        .map_err(|err| format!("invalid glob pattern: {err}"))?
        .compile_matcher();

    let mut builder = WalkBuilder::new(&target_real);
    builder
        .hidden(false)
        .parents(true)
        .ignore(!include_ignored)
        .git_ignore(!include_ignored)
        .git_global(!include_ignored)
        .git_exclude(!include_ignored)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            let name = entry.file_name().to_string_lossy();
            if name == ".git" || is_protected_basename(&name) {
                return false;
            }
            !entry.path_is_symlink()
        });

    let mut results: Vec<String> = Vec::new();
    let mut seen = std::collections::BTreeSet::new();
    for entry in builder.build() {
        if cancel.is_cancelled() {
            return Err("glob aborted".to_string());
        }
        let entry = match entry {
            Ok(entry) => entry,
            Err(_) => continue,
        };
        let Some(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_file() {
            continue;
        }
        let path = entry.path();
        let Ok(pattern_rel) = path.strip_prefix(&target_real) else {
            continue;
        };
        let pattern_rel_string = normalize(pattern_rel);
        if !pattern_allows_dot
            && pattern_rel_string
                .split('/')
                .any(|segment| segment.starts_with('.'))
        {
            continue;
        }
        if !matcher.is_match(&pattern_rel_string) {
            continue;
        }
        let real = match fs::canonicalize(path) {
            Ok(real) => real,
            Err(_) => continue,
        };
        if !is_inside(&cwd_real, &real) {
            continue;
        }
        if is_protected_path(&real, protected_paths) {
            continue;
        }
        if privacy_classify(privacy, &real, cwd) == DataClassification::Restricted {
            if !privacy_processing_granted(privacy) {
                continue;
            }
            restricted_access = true;
        }
        let Ok(output_rel) = path.strip_prefix(&cwd_real) else {
            continue;
        };
        let output_rel = normalize(output_rel);
        if output_rel.split('/').any(|segment| segment == ".git") {
            continue;
        }
        if seen.insert(output_rel.clone()) {
            results.push(output_rel);
        }
    }
    if restricted_access {
        privacy_freeze_before_restricted(privacy);
    }
    results.sort();
    if results.is_empty() {
        return Ok("No files matched".to_string());
    }
    if results.len() > limit {
        let total = results.len();
        let shown = results
            .into_iter()
            .take(limit)
            .collect::<Vec<_>>()
            .join("\n");
        return Ok(format!(
            "{shown}\n[showing first {limit} of {total} files; narrow pattern or path to see more]"
        ));
    }
    Ok(results.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn setup(files: &[(&str, &str)], git: bool) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        fs::create_dir_all(&cwd).unwrap();
        if git {
            fs::create_dir_all(cwd.join(".git")).unwrap();
        }
        for (name, content) in files {
            let path = cwd.join(name);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(path, content).unwrap();
        }
        (dir, cwd)
    }

    fn canceled() -> CancellationToken {
        CancellationToken::new()
    }

    #[test]
    fn schema_requires_pattern() {
        let schema = schema();
        assert_eq!(schema.name, "glob");
        assert_eq!(schema.parameters["required"], json!(["pattern"]));
    }

    #[test]
    fn lists_files_sorted_and_respects_limit_and_gitignore() {
        let (_dir, cwd) = setup(
            &[
                ("src/b.rs", "b"),
                ("src/a.rs", "a"),
                ("root.txt", "r"),
                ("ignored.txt", "i"),
                (".gitignore", "ignored.txt\n"),
                (".git/config", "g"),
                (".hidden.txt", "h"),
            ],
            true,
        );
        let out = run_glob(&cwd, &[], &json!({"pattern": "**/*"}), &canceled()).unwrap();
        assert_eq!(out, "root.txt\nsrc/a.rs\nsrc/b.rs");
        assert!(!out.contains("ignored.txt"));
        assert!(!out.contains(".git"));
        assert!(!out.contains(".hidden.txt"));

        let out = run_glob(
            &cwd,
            &[],
            &json!({"pattern": "**/*", "include_ignored": true}),
            &canceled(),
        )
        .unwrap();
        assert!(out.contains("ignored.txt"));

        let out = run_glob(
            &cwd,
            &[],
            &json!({"pattern": "**/*", "limit": 1}),
            &canceled(),
        )
        .unwrap();
        assert!(out.starts_with("root.txt"));
        assert!(out.contains("[showing first 1 of 3 files; narrow pattern or path to see more]"));

        let out = run_glob(
            &cwd,
            &[],
            &json!({"pattern": "*.rs", "path": "src"}),
            &canceled(),
        )
        .unwrap();
        assert_eq!(out, "src/a.rs\nsrc/b.rs");
    }

    #[test]
    fn rejects_escape_patterns_and_protected_and_skips_links() {
        let (_dir, cwd) = setup(
            &[("a.txt", "a"), (".env", "secret"), ("providers.json", "{}")],
            false,
        );
        #[cfg(unix)]
        {
            let outside = _dir.path().join("outside");
            fs::create_dir_all(&outside).unwrap();
            fs::write(outside.join("leak.txt"), "leak").unwrap();
            std::os::unix::fs::symlink(&outside, cwd.join("linkdir")).unwrap();
            std::os::unix::fs::symlink(outside.join("leak.txt"), cwd.join("leak.txt")).unwrap();
        }
        assert!(run_glob(&cwd, &[], &json!({"pattern": "../*"}), &canceled()).is_err());
        assert!(run_glob(&cwd, &[], &json!({"pattern": "/etc/*"}), &canceled()).is_err());
        assert!(
            run_glob(
                &cwd,
                &[],
                &json!({"pattern": "a.txt", "path": "../x"}),
                &canceled()
            )
            .is_err()
        );
        let out = run_glob(&cwd, &[], &json!({"pattern": "**/*"}), &canceled()).unwrap();
        assert_eq!(out, "a.txt");
        let out = run_glob(&cwd, &[], &json!({"pattern": ".env*"}), &canceled()).unwrap();
        assert_eq!(out, "No files matched");
        let out = run_glob(&cwd, &[], &json!({"pattern": "missing/*"}), &canceled()).unwrap();
        assert_eq!(out, "No files matched");
    }

    #[test]
    fn dot_segment_pattern_can_match_hidden_files() {
        let (_dir, cwd) = setup(&[(".github/workflows/ci.yml", "x"), ("a.txt", "a")], false);
        let out = run_glob(
            &cwd,
            &[],
            &json!({"pattern": ".github/**/*.yml"}),
            &canceled(),
        )
        .unwrap();
        assert_eq!(out, ".github/workflows/ci.yml");
    }
}
