//! `search` tool: embedded ripgrep crates (`ignore` + `grep-regex` + `grep-searcher`).
//!
//! Works inside and outside Git repositories (`.gitignore` is honored with `require_git(false)`),
//! never follows symlinks, excludes binary files, and bounds output hits/bytes.
//! Note: pattern syntax is Rust `regex` (close to POSIX ERE but not identical: e.g. no backreferences).

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use globset::{GlobBuilder, GlobMatcher};
use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkContext, SinkMatch};
use ignore::WalkBuilder;
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;
use xlr_core::ToolSchema;

use crate::guard::{
    canonical_path, is_inside, is_protected_basename, is_protected_path, real_target_in,
};
use crate::privacy::{DataClassification, PrivacyErrorCode, PrivacySessionState};
use crate::tools::{
    opt_bool_arg, opt_nonneg_int_arg, opt_str_arg, privacy_classify,
    privacy_explicit_path_restricted, privacy_freeze_before_restricted, privacy_processing_granted,
    str_arg,
};

const MAX_OUT_BYTES: usize = 1_000_000;
const MAX_HITS: usize = 10_000;
const MAX_CONTEXT: usize = 10;

pub fn schema() -> ToolSchema {
    ToolSchema {
        name: "search".to_string(),
        description: "Search file contents with a regular expression. Respects .gitignore and skips binary files; returns file:line:text.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string", "description": "Regular expression"},
                "path": {"type": "string", "description": "File or directory to search (relative to the working directory)"},
                "ignore_case": {"type": "boolean", "description": "Case-insensitive matching (default false)"},
                "glob": {"type": "string", "description": "Filter files by glob (e.g. '*.rs', 'src/**/*.py')"},
                "context": {"type": "integer", "minimum": 0, "maximum": MAX_CONTEXT, "description": "Context lines before and after (0-10, default 0)"}
            },
            "required": ["pattern"]
        }),
    }
}

struct SearchAccumulator {
    output: String,
    lines: usize,
    hits: usize,
    truncated: bool,
    stopped: bool,
}

impl SearchAccumulator {
    fn new() -> Self {
        Self {
            output: String::new(),
            lines: 0,
            hits: 0,
            truncated: false,
            stopped: false,
        }
    }

    fn push_line(&mut self, line: &str) -> bool {
        if self.stopped {
            return false;
        }
        let cost = line.len() + 1;
        if self.output.len() + cost > MAX_OUT_BYTES {
            self.truncated = true;
            self.stopped = true;
            return false;
        }
        if !self.output.is_empty() {
            self.output.push('\n');
        }
        self.output.push_str(line);
        self.lines += 1;
        true
    }

    fn count_hit(&mut self) -> bool {
        self.hits += 1;
        if self.hits >= MAX_HITS {
            self.truncated = true;
            self.stopped = true;
            return false;
        }
        true
    }
}

struct MatchSink<'a> {
    rel_path: String,
    accumulator: &'a mut SearchAccumulator,
}

fn trim_line_ending(bytes: &[u8]) -> String {
    let mut text = String::from_utf8_lossy(bytes).into_owned();
    while text.ends_with('\n') || text.ends_with('\r') {
        text.pop();
    }
    text
}

impl Sink for MatchSink<'_> {
    type Error = std::io::Error;

    fn matched(&mut self, _searcher: &Searcher, mat: &SinkMatch<'_>) -> Result<bool, Self::Error> {
        if self.accumulator.stopped {
            return Ok(false);
        }
        let line_no = mat.line_number().unwrap_or(0);
        let text = trim_line_ending(mat.bytes());
        let line = format!("{}:{}:{}", self.rel_path, line_no, text);
        if !self.accumulator.push_line(&line) {
            return Ok(false);
        }
        if !self.accumulator.count_hit() {
            return Ok(false);
        }
        Ok(true)
    }

    fn context(
        &mut self,
        _searcher: &Searcher,
        context: &SinkContext<'_>,
    ) -> Result<bool, Self::Error> {
        if self.accumulator.stopped {
            return Ok(false);
        }
        let line_no = context.line_number().unwrap_or(0);
        let text = trim_line_ending(context.bytes());
        let line = format!("{}-{}-{}", self.rel_path, line_no, text);
        Ok(self.accumulator.push_line(&line))
    }

    fn context_break(&mut self, _searcher: &Searcher) -> Result<bool, Self::Error> {
        if self.accumulator.stopped {
            return Ok(false);
        }
        if self.accumulator.lines > 0 {
            return Ok(self.accumulator.push_line("--"));
        }
        Ok(true)
    }

    fn binary_data(
        &mut self,
        _searcher: &Searcher,
        _binary_byte_offset: u64,
    ) -> Result<bool, Self::Error> {
        Ok(false)
    }
}

fn normalize_rel_path(path: &Path) -> String {
    path.to_string_lossy().replace('\\', "/")
}

fn search_one_file(
    matcher: &grep_regex::RegexMatcher,
    searcher: &mut Searcher,
    file_path: &Path,
    rel_path: &str,
    accumulator: &mut SearchAccumulator,
) {
    if accumulator.stopped {
        return;
    }
    let mut sink = MatchSink {
        rel_path: rel_path.to_string(),
        accumulator,
    };
    // An unreadable single file is skipped; a search is best-effort across the tree.
    let _ = searcher.search_path(matcher, file_path, &mut sink);
}

#[allow(clippy::too_many_arguments)]
pub fn run_search(
    cwd: &Path,
    protected_paths: &[PathBuf],
    args: &Value,
    cancel: &CancellationToken,
) -> Result<String, String> {
    run_search_with_privacy(cwd, protected_paths, args, cancel, None)
}

#[allow(clippy::too_many_arguments)]
pub fn run_search_with_privacy(
    cwd: &Path,
    protected_paths: &[PathBuf],
    args: &Value,
    cancel: &CancellationToken,
    privacy: Option<&Arc<Mutex<PrivacySessionState>>>,
) -> Result<String, String> {
    let pattern = str_arg(args, "pattern")?;
    let ignore_case = opt_bool_arg(args, "ignore_case")?.unwrap_or(false);
    let context = opt_nonneg_int_arg(args, "context", 0, MAX_CONTEXT)?;
    let glob_spec = match opt_str_arg(args, "glob")? {
        None => None,
        Some(glob) => {
            if glob.trim().is_empty() {
                return Err("glob is empty".to_string());
            }
            if glob.starts_with('/')
                || glob.starts_with('\\')
                || glob.as_bytes().get(1) == Some(&b':')
                || glob.split(['/', '\\']).any(|segment| segment == "..")
            {
                return Err(format!(
                    "glob must stay inside the working directory: {glob}"
                ));
            }
            let normalized = glob.replace('\\', "/");
            let spec = if normalized.contains('/') {
                normalized
            } else {
                format!("**/{normalized}")
            };
            let matcher = GlobBuilder::new(&spec)
                .literal_separator(true)
                .build()
                .map_err(|err| format!("invalid glob: {err}"))?
                .compile_matcher();
            Some(matcher)
        }
    };
    let path_arg = opt_str_arg(args, "path")?;

    if cancel.is_cancelled() {
        return Err("search aborted".to_string());
    }

    let cwd_real = fs::canonicalize(cwd)
        .map(|path| canonical_path(&path))
        .map_err(|_| format!("working directory is not accessible: {}", cwd.display()))?;
    let target_real = match &path_arg {
        Some(path) => real_target_in(cwd, path, protected_paths)?,
        None => cwd_real.clone(),
    };
    let metadata = fs::metadata(&target_real).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            format!("path not found: {}", path_arg.as_deref().unwrap_or("."))
        } else {
            format!("cannot access path: {err}")
        }
    })?;
    let target_is_dir = metadata.is_dir();
    if glob_spec.is_some() && path_arg.is_some() && !target_is_dir {
        return Err("glob can only be used with a directory path".to_string());
    }
    if is_protected_path(&target_real, protected_paths) {
        return Err(format!(
            "path is protected (xlr config): {}",
            path_arg.as_deref().unwrap_or(".")
        ));
    }

    let mut restricted_access = false;
    if path_arg.is_some() && privacy_explicit_path_restricted(privacy, &target_real, cwd) {
        if !privacy_processing_granted(privacy) {
            return Err(format!(
                "{}: local processing grant is required to search a restricted path; run /privacy grant processing",
                PrivacyErrorCode::PrivacyProcessingDenied
            ));
        }
        restricted_access = true;
    }

    let mut matcher_builder = RegexMatcherBuilder::new();
    matcher_builder.case_insensitive(ignore_case);
    let matcher = matcher_builder
        .build(&pattern)
        .map_err(|err| format!("invalid regex: {err}"))?;

    let mut searcher_builder = SearcherBuilder::new();
    searcher_builder
        .line_number(true)
        .binary_detection(BinaryDetection::quit(0))
        .before_context(context)
        .after_context(context);
    let mut searcher = searcher_builder.build();

    let mut accumulator = SearchAccumulator::new();
    let glob_matcher: Option<&GlobMatcher> = glob_spec.as_ref();

    if !target_is_dir {
        let rel = target_real
            .strip_prefix(&cwd_real)
            .map(normalize_rel_path)
            .unwrap_or_else(|_| normalize_rel_path(&target_real));
        if let Some(glob) = glob_matcher
            && !glob.is_match(&rel)
        {
            return Ok("No matches".to_string());
        }
        search_one_file(
            &matcher,
            &mut searcher,
            &target_real,
            &rel,
            &mut accumulator,
        );
    } else {
        let walk_root = target_real.clone();
        let protected_check_root = cwd_real.clone();
        let mut builder = WalkBuilder::new(&walk_root);
        builder
            .hidden(false)
            .parents(true)
            .ignore(true)
            .git_ignore(true)
            .git_global(true)
            .git_exclude(true)
            .require_git(false)
            .follow_links(false)
            .filter_entry(|entry| {
                let name = entry.file_name().to_string_lossy();
                if name == ".git" || is_protected_basename(&name) {
                    return false;
                }
                if entry.path_is_symlink() {
                    return false;
                }
                true
            });

        for entry in builder.build() {
            if cancel.is_cancelled() {
                return Err("search aborted".to_string());
            }
            if accumulator.stopped {
                break;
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
            let Ok(rel) = path.strip_prefix(&protected_check_root) else {
                continue;
            };
            let rel_string = normalize_rel_path(rel);
            if rel_string == ".git" || rel_string.starts_with(".git/") {
                continue;
            }
            if let Some(glob) = glob_matcher
                && !glob.is_match(&rel_string)
            {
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
            search_one_file(
                &matcher,
                &mut searcher,
                &real,
                &rel_string,
                &mut accumulator,
            );
        }
    }

    if restricted_access {
        privacy_freeze_before_restricted(privacy);
    }

    let mut result = if accumulator.output.is_empty() {
        "No matches".to_string()
    } else {
        accumulator.output
    };
    if accumulator.truncated {
        if !result.is_empty() {
            result.push('\n');
        }
        result.push_str(&format!(
            "… [truncated: output cut at the {MAX_OUT_BYTES}-byte limit; narrow the path or pattern]"
        ));
    }
    Ok(result)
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
    fn schema_requires_pattern_and_limits_context() {
        let schema = schema();
        assert_eq!(schema.name, "search");
        assert_eq!(schema.parameters["required"], json!(["pattern"]));
        assert_eq!(schema.parameters["properties"]["context"]["maximum"], 10);
    }

    #[test]
    fn search_finds_matches_inside_and_outside_git_and_respects_gitignore() {
        for git in [true, false] {
            let (_dir, cwd) = setup(
                &[
                    ("a.txt", "hello world\nsecond line\n"),
                    ("sub/b.txt", "world peace\n"),
                    ("ignored.txt", "world ignored\n"),
                    (".gitignore", "ignored.txt\n"),
                    ("bin.dat", "world\0binary\n"),
                ],
                git,
            );
            let out = run_search(&cwd, &[], &json!({"pattern": "world"}), &canceled()).unwrap();
            assert!(out.contains("a.txt:1:hello world"), "git={git}: {out}");
            assert!(out.contains("sub/b.txt:1:world peace"), "git={git}: {out}");
            assert!(!out.contains("ignored.txt"), "git={git}: {out}");
            assert!(!out.contains("bin.dat"), "git={git}: {out}");
            assert!(!out.contains("No matches"));
        }
    }

    #[test]
    fn search_ignore_case_glob_context_and_path() {
        let (_dir, cwd) = setup(
            &[
                (
                    "a.rs",
                    "enum Value {}\nconst OTHER: u8 = 2;\nfn value() {}\nfn tail() {}\n",
                ),
                ("b.py", "value = 1\n"),
                ("dir/c.rs", "const VALUE: u8 = 9;\n"),
            ],
            false,
        );
        let out = run_search(
            &cwd,
            &[],
            &json!({"pattern": "value", "ignore_case": true, "glob": "*.rs"}),
            &canceled(),
        )
        .unwrap();
        assert!(out.contains("a.rs:1:enum Value {}"));
        assert!(out.contains("a.rs:3:fn value() {}"));
        assert!(out.contains("dir/c.rs:1:const VALUE: u8 = 9;"));
        assert!(!out.contains("b.py"));

        let out = run_search(
            &cwd,
            &[],
            &json!({"pattern": "value", "ignore_case": true, "path": "dir"}),
            &canceled(),
        )
        .unwrap();
        assert!(out.contains("dir/c.rs:1:const VALUE: u8 = 9;"));
        assert!(!out.contains("a.rs"));

        let out = run_search(
            &cwd,
            &[],
            &json!({"pattern": "Value", "context": 1}),
            &canceled(),
        )
        .unwrap();
        assert!(out.contains("a.rs-2-const OTHER: u8 = 2;"));
        assert!(out.contains("a.rs:1:enum Value {}"));
    }

    #[test]
    fn search_skips_symlinks_protected_and_returns_no_matches() {
        let (_dir, cwd) = setup(
            &[
                ("a.txt", "needle here\n"),
                (".env", "needle secret\n"),
                ("providers.json", "needle config\n"),
            ],
            false,
        );
        #[cfg(unix)]
        {
            let outside = _dir.path().join("outside");
            fs::create_dir_all(&outside).unwrap();
            fs::write(outside.join("leak.txt"), "needle outside\n").unwrap();
            std::os::unix::fs::symlink(outside.join("leak.txt"), cwd.join("link.txt")).unwrap();
        }
        let out = run_search(&cwd, &[], &json!({"pattern": "needle"}), &canceled()).unwrap();
        assert!(out.contains("a.txt:1:needle here"));
        assert!(!out.contains(".env"));
        assert!(!out.contains("providers.json"));
        assert!(!out.contains("leak.txt"));
        let out = run_search(
            &cwd,
            &[],
            &json!({"pattern": "does-not-exist-anywhere"}),
            &canceled(),
        )
        .unwrap();
        assert_eq!(out, "No matches");
    }

    #[test]
    fn search_validates_args_protected_paths_and_patterns() {
        let (_dir, cwd) = setup(&[("a.txt", "x\n")], false);
        assert!(run_search(&cwd, &[], &json!({}), &canceled()).is_err());
        assert!(run_search(&cwd, &[], &json!({"pattern": "["}), &canceled()).is_err());
        assert!(
            run_search(
                &cwd,
                &[],
                &json!({"pattern": "x", "context": 11}),
                &canceled()
            )
            .is_err()
        );
        assert!(
            run_search(
                &cwd,
                &[],
                &json!({"pattern": "x", "glob": "../*"}),
                &canceled()
            )
            .is_err()
        );
        assert!(
            run_search(
                &cwd,
                &[],
                &json!({"pattern": "x", "path": "../outside"}),
                &canceled()
            )
            .is_err()
        );
        assert!(
            run_search(
                &cwd,
                &[],
                &json!({"pattern": "x", "path": ".env"}),
                &canceled()
            )
            .is_err()
        );
        assert!(
            run_search(
                &cwd,
                &[],
                &json!({"pattern": "x", "glob": "*.txt", "path": "a.txt"}),
                &canceled()
            )
            .is_err()
        );
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(
            run_search(&cwd, &[], &json!({"pattern": "x"}), &cancel)
                .unwrap_err()
                .contains("aborted")
        );
    }
}
