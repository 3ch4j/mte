//! `edit` tool: exact text replacement(s) in an existing file inside the working directory.
//!
//! Supports both the legacy `{ path, old_text, new_text, replace_all? }` form and the Pi-style
//! multi-edit `{ path, edits: [{ old_text, new_text }] }` form. Multi-edits are evaluated against
//! the original file text, must each match uniquely and non-overlap, and commit atomically.

use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use xlr_core::ToolSchema;

use crate::guard::{real_target_in, reject_special_file, replace_file};
use crate::tools::{opt_bool_arg, str_arg};

const MAX_DIFF_CHARS: usize = 4_000;

pub fn schema() -> ToolSchema {
    ToolSchema {
        name: "edit".to_string(),
        description: "Replace exact text in an existing file inside the working directory. Use edits[] for multiple non-overlapping unique edits against the original bytes, or old_text/new_text for one. Atomic; preserves BOM/CRLF.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "File path, relative to the working directory"},
                "old_text": {"type": "string", "description": "Exact text to replace; must appear once"},
                "new_text": {"type": "string", "description": "Replacement; empty deletes"},
                "replace_all": {"type": "boolean", "description": "Replace all non-overlapping occurrences (default false)"},
                "edits": {
                    "type": "array",
                    "description": "Multiple exact edits",
                    "items": {
                        "type": "object",
                        "properties": {
                            "old_text": {"type": "string"},
                            "new_text": {"type": "string"}
                        },
                        "required": ["old_text", "new_text"]
                    }
                }
            },
            "required": ["path"]
        }),
    }
}

enum EditRequest {
    Single {
        old_text: String,
        new_text: String,
        replace_all: bool,
    },
    Multi(Vec<(String, String)>),
}

fn validate_pair(old_text: &str, new_text: &str) -> Result<(), String> {
    if old_text.is_empty() {
        return Err("argument \"old_text\" must not be empty".to_string());
    }
    if old_text == new_text {
        return Err("old_text and new_text are identical; nothing to change".to_string());
    }
    Ok(())
}

fn parse_request(args: &Value) -> Result<(String, EditRequest), String> {
    let path = str_arg(args, "path")?;
    let edits_value = args.get("edits");
    match edits_value {
        Some(Value::Array(items)) => {
            if args.get("old_text").is_some_and(|v| !v.is_null())
                || args.get("new_text").is_some_and(|v| !v.is_null())
            {
                return Err(
                    "give either \"edits\" or \"old_text\"/\"new_text\", not both".to_string(),
                );
            }
            if opt_bool_arg(args, "replace_all")? == Some(true) {
                return Err("replace_all cannot be used with edits".to_string());
            }
            if items.is_empty() {
                return Err("argument \"edits\" must contain at least one edit".to_string());
            }
            let mut edits = Vec::with_capacity(items.len());
            for (index, item) in items.iter().enumerate() {
                if !item.is_object() {
                    return Err(format!("edits[{index}] must be an object"));
                }
                let old_text =
                    str_arg(item, "old_text").map_err(|err| format!("edits[{index}]: {err}"))?;
                let new_text =
                    str_arg(item, "new_text").map_err(|err| format!("edits[{index}]: {err}"))?;
                validate_pair(&old_text, &new_text)
                    .map_err(|err| format!("edits[{index}]: {err}"))?;
                edits.push((old_text, new_text));
            }
            Ok((path, EditRequest::Multi(edits)))
        }
        Some(Value::Null) | None => {
            let old_text = str_arg(args, "old_text")?;
            let new_text = str_arg(args, "new_text")?;
            validate_pair(&old_text, &new_text)?;
            let replace_all = opt_bool_arg(args, "replace_all")?.unwrap_or(false);
            Ok((
                path,
                EditRequest::Single {
                    old_text,
                    new_text,
                    replace_all,
                },
            ))
        }
        Some(_) => Err("argument \"edits\" must be an array".to_string()),
    }
}

struct Replacement {
    start: usize,
    end: usize,
    new_text: String,
    edit_index: usize,
}

fn non_overlapping_matches(text: &str, needle: &str) -> Vec<usize> {
    let mut positions = Vec::new();
    let mut offset = 0usize;
    while offset <= text.len() {
        let Some(relative) = text[offset..].find(needle) else {
            break;
        };
        let start = offset + relative;
        positions.push(start);
        offset = start + needle.len();
    }
    positions
}

fn overlapping_match_count_capped(text: &str, needle: &str, cap: usize) -> Vec<usize> {
    let mut positions = Vec::new();
    let mut offset = 0usize;
    while offset <= text.len() && positions.len() < cap {
        let Some(relative) = text[offset..].find(needle) else {
            break;
        };
        let start = offset + relative;
        positions.push(start);
        let step = text[start..]
            .chars()
            .next()
            .map(char::len_utf8)
            .unwrap_or(1);
        offset = start + step;
    }
    positions
}

fn apply_replacements(text: &str, mut replacements: Vec<Replacement>) -> Result<String, String> {
    replacements.sort_by_key(|replacement| replacement.start);
    for pair in replacements.windows(2) {
        if pair[1].start < pair[0].end {
            return Err(format!(
                "edits overlap (edits[{}] and edits[{}]); keep each old_text non-overlapping",
                pair[0].edit_index, pair[1].edit_index
            ));
        }
    }
    let mut out = String::with_capacity(text.len());
    let mut cursor = 0usize;
    for replacement in replacements {
        if replacement.start < cursor || replacement.end > text.len() {
            return Err("edit ranges are invalid".to_string());
        }
        out.push_str(&text[cursor..replacement.start]);
        out.push_str(&replacement.new_text);
        cursor = replacement.end;
    }
    out.push_str(&text[cursor..]);
    Ok(out)
}

fn build_plan(path: &str, text: &str, request: &EditRequest) -> Result<(String, usize), String> {
    match request {
        EditRequest::Single {
            old_text,
            new_text,
            replace_all,
        } => {
            if *replace_all {
                let positions = non_overlapping_matches(text, old_text);
                if positions.is_empty() {
                    return Err(format!(
                        "old_text not found in {path} (read the file and match its exact text, line endings included)"
                    ));
                }
                let count = positions.len();
                let replacements = positions
                    .into_iter()
                    .map(|start| Replacement {
                        start,
                        end: start + old_text.len(),
                        new_text: new_text.clone(),
                        edit_index: 0,
                    })
                    .collect();
                Ok((apply_replacements(text, replacements)?, count))
            } else {
                let positions = overlapping_match_count_capped(text, old_text, 2);
                let Some(&start) = positions.first() else {
                    return Err(format!(
                        "old_text not found in {path} (read the file and match its exact text, line endings included)"
                    ));
                };
                if positions.len() > 1 {
                    return Err(format!(
                        "old_text matches more than once in {path}; include more surrounding text to make it unique"
                    ));
                }
                let replacements = vec![Replacement {
                    start,
                    end: start + old_text.len(),
                    new_text: new_text.clone(),
                    edit_index: 0,
                }];
                Ok((apply_replacements(text, replacements)?, 1))
            }
        }
        EditRequest::Multi(edits) => {
            let mut replacements = Vec::with_capacity(edits.len());
            for (index, (old_text, new_text)) in edits.iter().enumerate() {
                let positions = overlapping_match_count_capped(text, old_text, 2);
                let Some(&start) = positions.first() else {
                    return Err(format!(
                        "edits[{index}]: old_text not found in {path} (read the file and match its exact text, line endings included)"
                    ));
                };
                if positions.len() > 1 {
                    return Err(format!(
                        "edits[{index}]: old_text matches more than once in {path}; include more surrounding text to make it unique"
                    ));
                }
                replacements.push(Replacement {
                    start,
                    end: start + old_text.len(),
                    new_text: new_text.clone(),
                    edit_index: index,
                });
            }
            let count = replacements.len();
            let output = apply_replacements(text, replacements)?;
            Ok((output, count))
        }
    }
}

#[derive(Clone, Copy)]
enum DiffOp<'a> {
    Same(&'a str),
    Del(&'a str),
    Add(&'a str),
}

fn diff_ops<'a>(old_lines: &[&'a str], new_lines: &[&'a str]) -> Vec<DiffOp<'a>> {
    let mut prefix = 0usize;
    while prefix < old_lines.len()
        && prefix < new_lines.len()
        && old_lines[prefix] == new_lines[prefix]
    {
        prefix += 1;
    }
    let mut suffix = 0usize;
    while suffix < old_lines.len().saturating_sub(prefix)
        && suffix < new_lines.len().saturating_sub(prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }
    let old_mid = &old_lines[prefix..old_lines.len() - suffix];
    let new_mid = &new_lines[prefix..new_lines.len() - suffix];
    let mut ops: Vec<DiffOp<'a>> = Vec::new();
    for line in &old_lines[..prefix] {
        ops.push(DiffOp::Same(line));
    }
    if old_mid.len().saturating_mul(new_mid.len()) <= 1_000_000 {
        let n = old_mid.len();
        let m = new_mid.len();
        let width = m + 1;
        let mut dp = vec![0u32; (n + 1) * width];
        for i in (0..n).rev() {
            for j in (0..m).rev() {
                dp[i * width + j] = if old_mid[i] == new_mid[j] {
                    dp[(i + 1) * width + (j + 1)] + 1
                } else {
                    dp[(i + 1) * width + j].max(dp[i * width + (j + 1)])
                };
            }
        }
        let mut i = 0usize;
        let mut j = 0usize;
        while i < n && j < m {
            if old_mid[i] == new_mid[j] {
                ops.push(DiffOp::Same(old_mid[i]));
                i += 1;
                j += 1;
            } else if dp[(i + 1) * width + j] >= dp[i * width + (j + 1)] {
                ops.push(DiffOp::Del(old_mid[i]));
                i += 1;
            } else {
                ops.push(DiffOp::Add(new_mid[j]));
                j += 1;
            }
        }
        while i < n {
            ops.push(DiffOp::Del(old_mid[i]));
            i += 1;
        }
        while j < m {
            ops.push(DiffOp::Add(new_mid[j]));
            j += 1;
        }
    } else {
        for line in old_mid {
            ops.push(DiffOp::Del(line));
        }
        for line in new_mid {
            ops.push(DiffOp::Add(line));
        }
    }
    for line in &old_lines[old_lines.len() - suffix..] {
        ops.push(DiffOp::Same(line));
    }
    ops
}

fn unified_diff(path: &str, old: &str, new: &str) -> String {
    if old == new {
        return String::new();
    }
    let display_path: String = path
        .chars()
        .map(|ch| if ch == '\n' || ch == '\r' { ' ' } else { ch })
        .collect();
    let old_lines: Vec<&str> = old.lines().collect();
    let new_lines: Vec<&str> = new.lines().collect();
    let ops = diff_ops(&old_lines, &new_lines);
    let mut changed: Vec<usize> = ops
        .iter()
        .enumerate()
        .filter_map(|(index, op)| match op {
            DiffOp::Same(_) => None,
            _ => Some(index),
        })
        .collect();
    if changed.is_empty() {
        // Only a trailing-newline change was not visible to line splitting.
        let _ = &changed;
        return String::new();
    }
    let context = 2usize;
    let mut hunks: Vec<(usize, usize)> = Vec::new();
    let mut start = changed[0];
    let mut end = changed[0];
    for &index in &changed[1..] {
        if index <= end + context * 2 + 1 {
            end = index;
        } else {
            hunks.push((start, end));
            start = index;
            end = index;
        }
    }
    hunks.push((start, end));
    // Keep only the start positions; `changed` is only used above.
    changed.clear();

    let mut out = format!("--- a/{display_path}\n+++ b/{display_path}\n");
    let mut old_line = 1usize;
    let mut new_line = 1usize;
    let mut op_index = 0usize;
    for (hunk_start, hunk_end) in hunks {
        let from = hunk_start.saturating_sub(context);
        let to = (hunk_end + context + 1).min(ops.len());
        while op_index < from {
            match ops[op_index] {
                DiffOp::Same(_) => {
                    old_line += 1;
                    new_line += 1;
                }
                DiffOp::Del(_) => old_line += 1,
                DiffOp::Add(_) => new_line += 1,
            }
            op_index += 1;
        }
        let old_start = old_line;
        let new_start = new_line;
        let mut old_count = 0usize;
        let mut new_count = 0usize;
        let mut body = String::new();
        for op in &ops[from..to] {
            match op {
                DiffOp::Same(line) => {
                    old_count += 1;
                    new_count += 1;
                    body.push(' ');
                    body.push_str(line);
                    body.push('\n');
                }
                DiffOp::Del(line) => {
                    old_count += 1;
                    body.push('-');
                    body.push_str(line);
                    body.push('\n');
                }
                DiffOp::Add(line) => {
                    new_count += 1;
                    body.push('+');
                    body.push_str(line);
                    body.push('\n');
                }
            }
        }
        out.push_str(&format!(
            "@@ -{old_start},{old_count} +{new_start},{new_count} @@\n"
        ));
        out.push_str(&body);
        if out.chars().count() > MAX_DIFF_CHARS {
            out = out.chars().take(MAX_DIFF_CHARS).collect();
            out.push_str("\n[diff truncated]\n");
            break;
        }
        for op in &ops[from..to] {
            match op {
                DiffOp::Same(_) => {
                    old_line += 1;
                    new_line += 1;
                }
                DiffOp::Del(_) => old_line += 1,
                DiffOp::Add(_) => new_line += 1,
            }
        }
        op_index = to;
    }
    out
}

pub fn run_edit(cwd: &Path, protected_paths: &[PathBuf], args: &Value) -> Result<String, String> {
    let (path, request) = parse_request(args)?;
    let real = real_target_in(cwd, &path, protected_paths)?;
    reject_special_file(&real, &path)?;
    let metadata = fs::metadata(&real).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            format!("file not found: {path}")
        } else {
            format!("cannot read {path}: {err}")
        }
    })?;
    if !metadata.is_file() {
        return Err(format!("not a file: {path}"));
    }
    let bytes = fs::read(&real).map_err(|err| format!("cannot read {path}: {err}"))?;
    let text = String::from_utf8(bytes).map_err(|_| format!("not a UTF-8 text file: {path}"))?;
    let (new_text, count) = build_plan(&path, &text, &request)?;
    // Revalidate the judged real target right before the atomic replace: a swapped link or
    // directory in between must not redirect the write.
    let rechecked = real_target_in(cwd, &path, protected_paths)?;
    if rechecked != real {
        return Err(format!(
            "{path}: the target changed during the edit; nothing was written"
        ));
    }
    replace_file(&real, new_text.as_bytes())?;
    let summary = if count > 1 {
        format!("edited {path} ({count} replacements)")
    } else {
        format!("edited {path}")
    };
    let diff = unified_diff(&path, &text, &new_text);
    if diff.is_empty() {
        Ok(summary)
    } else {
        Ok(format!("{summary}\n{diff}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn setup(content: &[u8]) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        fs::create_dir_all(&cwd).unwrap();
        fs::write(cwd.join("file.txt"), content).unwrap();
        (dir, cwd)
    }

    #[test]
    fn schema_supports_legacy_and_multi_edit() {
        let schema = schema();
        assert_eq!(schema.name, "edit");
        let props = &schema.parameters["properties"];
        assert!(props.get("old_text").is_some());
        assert!(props.get("new_text").is_some());
        assert!(props.get("edits").is_some());
        assert_eq!(schema.parameters["required"], json!(["path"]));
    }

    #[test]
    fn legacy_single_edit_and_replace_all() {
        let (_dir, cwd) = setup(b"alpha beta alpha\n");
        let out = run_edit(
            &cwd,
            &[],
            &json!({"path": "file.txt", "old_text": "alpha", "new_text": "gamma", "replace_all": true}),
        )
        .unwrap();
        assert!(out.starts_with("edited file.txt (2 replacements)"), "{out}");
        assert!(out.contains("@@"), "{out}");
        assert_eq!(
            fs::read(cwd.join("file.txt")).unwrap(),
            b"gamma beta gamma\n"
        );

        let err = run_edit(
            &cwd,
            &[],
            &json!({"path": "file.txt", "old_text": "gamma", "new_text": "x"}),
        )
        .unwrap_err();
        assert!(err.contains("more than once"), "{err}");

        let out = run_edit(
            &cwd,
            &[],
            &json!({"path": "file.txt", "old_text": "beta", "new_text": "delta"}),
        )
        .unwrap();
        assert!(out.starts_with("edited file.txt"), "{out}");
        assert_eq!(
            fs::read(cwd.join("file.txt")).unwrap(),
            b"gamma delta gamma\n"
        );

        let err = run_edit(
            &cwd,
            &[],
            &json!({"path": "file.txt", "old_text": "missing", "new_text": "x"}),
        )
        .unwrap_err();
        assert!(err.contains("old_text not found"), "{err}");
        assert!(err.contains("line endings"), "{err}");
    }

    #[test]
    fn multi_edit_uses_original_bytes_and_is_atomic() {
        let (_dir, cwd) = setup(b"one\ntwo\nthree\n");
        let out = run_edit(
            &cwd,
            &[],
            &json!({
                "path": "file.txt",
                "edits": [
                    {"old_text": "one", "new_text": "two"},
                    {"old_text": "three", "new_text": "four"}
                ]
            }),
        )
        .unwrap();
        assert!(out.starts_with("edited file.txt (2 replacements)"), "{out}");
        assert_eq!(fs::read(cwd.join("file.txt")).unwrap(), b"two\ntwo\nfour\n");

        // Overlap: replacing "one" and "one\ntwo" must be rejected before any write.
        fs::write(cwd.join("file.txt"), b"one\ntwo\n").unwrap();
        let err = run_edit(
            &cwd,
            &[],
            &json!({
                "path": "file.txt",
                "edits": [
                    {"old_text": "one", "new_text": "x"},
                    {"old_text": "one\ntwo", "new_text": "y"}
                ]
            }),
        )
        .unwrap_err();
        assert!(err.contains("overlap"), "{err}");
        assert_eq!(fs::read(cwd.join("file.txt")).unwrap(), b"one\ntwo\n");

        // Missing second edit leaves the file untouched (all-or-nothing).
        let err = run_edit(
            &cwd,
            &[],
            &json!({
                "path": "file.txt",
                "edits": [
                    {"old_text": "one", "new_text": "x"},
                    {"old_text": "nope", "new_text": "y"}
                ]
            }),
        )
        .unwrap_err();
        assert!(err.contains("edits[1]"), "{err}");
        assert_eq!(fs::read(cwd.join("file.txt")).unwrap(), b"one\ntwo\n");
    }

    #[test]
    fn preserves_bom_and_crlf_line_endings() {
        let (_dir, cwd) = setup(b"\xef\xbb\xbfalpha\r\nbeta\r\n");
        run_edit(
            &cwd,
            &[],
            &json!({"path": "file.txt", "old_text": "beta", "new_text": "gamma"}),
        )
        .unwrap();
        assert_eq!(
            fs::read(cwd.join("file.txt")).unwrap(),
            b"\xef\xbb\xbfalpha\r\ngamma\r\n"
        );
    }

    #[test]
    fn rejects_non_utf8_missing_and_protected_files() {
        let (_dir, cwd) = setup(b"abc\xff");
        let err = run_edit(
            &cwd,
            &[],
            &json!({"path": "file.txt", "old_text": "abc", "new_text": "x"}),
        )
        .unwrap_err();
        assert!(err.contains("not a UTF-8 text file"), "{err}");

        fs::write(cwd.join(".env"), "x").unwrap();
        let err = run_edit(
            &cwd,
            &[],
            &json!({"path": ".env", "old_text": "x", "new_text": "y"}),
        )
        .unwrap_err();
        assert!(err.contains("protected"), "{err}");

        let err = run_edit(
            &cwd,
            &[],
            &json!({"path": "missing.txt", "old_text": "x", "new_text": "y"}),
        )
        .unwrap_err();
        assert!(err.contains("file not found"), "{err}");
    }

    #[test]
    fn unified_diff_emits_multiple_hunks_for_distant_edits() {
        let content: String = (0..12).map(|index| format!("line{index}\n")).collect();
        let (_dir, cwd) = setup(content.as_bytes());
        let out = run_edit(
            &cwd,
            &[],
            &json!({
                "path": "file.txt",
                "edits": [
                    {"old_text": "line1\n", "new_text": "LINE_ONE\n"},
                    {"old_text": "line10\n", "new_text": "LINE_TEN\n"}
                ]
            }),
        )
        .unwrap();
        assert!(out.starts_with("edited file.txt (2 replacements)"), "{out}");
        assert_eq!(out.matches("@@ ").count(), 2, "{out}");
        assert!(out.contains("-line1\n+LINE_ONE"), "{out}");
        assert!(out.contains("-line10\n+LINE_TEN"), "{out}");
    }

    #[test]
    fn rejects_bad_arguments() {
        let (_dir, cwd) = setup(b"abc");
        assert!(
            run_edit(
                &cwd,
                &[],
                &json!({"path": "file.txt", "old_text": "abc", "new_text": "abc"})
            )
            .is_err()
        );
        assert!(
            run_edit(
                &cwd,
                &[],
                &json!({"path": "file.txt", "old_text": "", "new_text": "x"})
            )
            .is_err()
        );
        assert!(run_edit(&cwd, &[], &json!({"path": "file.txt", "edits": []})).is_err());
        assert!(
            run_edit(
                &cwd,
                &[],
                &json!({"path": "file.txt", "old_text": "a", "new_text": "b", "replace_all": true, "edits": [{"old_text": "a", "new_text": "b"}]})
            )
            .is_err()
        );
        assert!(
            run_edit(
                &cwd,
                &[],
                &json!({"path": "file.txt", "old_text": 1, "new_text": "x"})
            )
            .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_escaping_symlink_and_fifo() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let (dir, cwd) = setup(b"inside");
        let outside = dir.path().join("outside.txt");
        fs::write(&outside, "outside").unwrap();
        std::os::unix::fs::symlink(&outside, cwd.join("link.txt")).unwrap();
        let err = run_edit(
            &cwd,
            &[],
            &json!({"path": "link.txt", "old_text": "outside", "new_text": "x"}),
        )
        .unwrap_err();
        assert!(err.contains("outside the working directory"), "{err}");

        let fifo = cwd.join("pipe");
        let c_path = CString::new(fifo.as_os_str().as_bytes()).unwrap();
        let rc = unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) };
        assert_eq!(rc, 0, "mkfifo failed: {}", std::io::Error::last_os_error());
        let err = run_edit(
            &cwd,
            &[],
            &json!({"path": "pipe", "old_text": "x", "new_text": "y"}),
        )
        .unwrap_err();
        assert!(err.contains("special device or IPC node"), "{err}");
    }
}
