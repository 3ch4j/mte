//! `read` tool: text file reader confined to the working directory with protected-path denial.

use std::fs;
use std::path::Path;

use serde_json::{Value, json};
use xlr_core::{ToolSchema, clip::cut_at};

use crate::guard::real_target_in_with_opts;
use crate::tools::{opt_positive_int_arg, str_arg};

pub const MAX_LINES: usize = 2000;
pub const MAX_RESULT: usize = xlr_core::MAX_RESULT;
const TRAILER_ROOM: usize = 120;
pub const MAX_READ_FILE_BYTES: u64 = 20 * 1024 * 1024;

pub fn schema() -> ToolSchema {
    ToolSchema {
        name: "read".to_string(),
        description: "Read a text file inside the working directory; large files return the requested line range with a continuation trailer.".to_string(),
        parameters: json!({
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "File path, relative to the working directory"},
                "offset": {"type": "integer", "minimum": 1, "description": "First line to read (1-based, default 1)"},
                "limit": {"type": "integer", "minimum": 1, "description": "Max lines (default 2000)"}
            },
            "required": ["path"]
        }),
    }
}

/// Split keeping each line's own `\n` (and `\r\n`); joining a prefix reproduces the stored text.
fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut lines = Vec::new();
    let mut start = 0usize;
    for (index, ch) in text.char_indices() {
        if ch == '\n' {
            lines.push(&text[start..=index]);
            start = index + 1;
        }
    }
    if start < text.len() {
        lines.push(&text[start..]);
    }
    lines
}

fn check_device_node(real: &Path, display: &str) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileTypeExt;
        if let Ok(meta) = fs::symlink_metadata(real) {
            let file_type = meta.file_type();
            if file_type.is_char_device()
                || file_type.is_block_device()
                || file_type.is_fifo()
                || file_type.is_socket()
            {
                return Err(format!(
                    "blocked by policy: cannot access special device or IPC node ({display})"
                ));
            }
        }
    }
    let _ = (real, display);
    Ok(())
}

pub fn run_read(
    cwd: &Path,
    protected_paths: &[std::path::PathBuf],
    args: &Value,
) -> Result<String, String> {
    run_read_with_allowed(cwd, protected_paths, &[], args)
}

pub fn run_read_with_allowed(
    cwd: &Path,
    protected_paths: &[std::path::PathBuf],
    allowed_read_dirs: &[std::path::PathBuf],
    args: &Value,
) -> Result<String, String> {
    let offset = opt_positive_int_arg(args, "offset", 1)?;
    let limit = opt_positive_int_arg(args, "limit", MAX_LINES)?;
    let path = str_arg(args, "path")?;

    let real = real_target_in_with_opts(cwd, &path, protected_paths, allowed_read_dirs)?;
    check_device_node(&real, &path)?;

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
    let size = metadata.len();
    if size > MAX_READ_FILE_BYTES {
        return Err(format!(
            "file is too large to read as text: {path} ({size} bytes; max {MAX_READ_FILE_BYTES} bytes)"
        ));
    }
    let bytes = fs::read(&real).map_err(|err| format!("cannot read {path}: {err}"))?;
    let probe_len = bytes.len().min(8192);
    if bytes[..probe_len].contains(&0) {
        return Err(format!(
            "binary file cannot be read as text: {path} ({} bytes)",
            bytes.len()
        ));
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let all = split_lines(&text);
    if offset == 1 && all.is_empty() {
        return Ok(String::new());
    }
    if offset > all.len() {
        return Err(format!(
            "offset {offset} is past the end: the file has {} lines",
            all.len()
        ));
    }

    // The requested range is the whole rest of the file and it fits: return it exactly.
    if limit > all.len() - offset {
        let mut whole = 0usize;
        for line in &all[offset - 1..] {
            whole += line.chars().count();
            if whole > MAX_RESULT {
                break;
            }
        }
        if whole <= MAX_RESULT {
            if offset == 1 {
                return Ok(text);
            }
            return Ok(all[offset - 1..].concat());
        }
    }

    let mut shown: Vec<&str> = Vec::new();
    let mut size_chars = 0usize;
    let mut index = offset - 1;
    while index < all.len() && shown.len() < limit {
        let line = all[index];
        let line_chars = line.chars().count();
        if size_chars + line_chars > MAX_RESULT - TRAILER_ROOM {
            if !shown.is_empty() {
                break;
            }
            let has_more = index + 1 < all.len();
            let pre = format!("\n… [line {} truncated at ", index + 1);
            let post = format!(
                " of {line_chars} chars]{}",
                if has_more {
                    format!(" Use offset={} to read on.", index + 2)
                } else {
                    String::new()
                }
            );
            let trailer = if has_more {
                format!(
                    "\n[showing lines {}-{} of {}. Use offset={} to read more.]",
                    offset,
                    index + 1,
                    all.len(),
                    index + 2
                )
            } else {
                String::new()
            };
            let digits = MAX_RESULT.to_string().len();
            let reserve =
                (pre.chars().count() + post.chars().count() + digits).max(trailer.chars().count());
            let room = MAX_RESULT.saturating_sub(reserve);
            let cut_byte = cut_at(line, room);
            let cut_chars = line[..cut_byte].chars().count();
            if cut_chars < line_chars {
                return Ok(format!("{}{}{}{}", &line[..cut_byte], pre, cut_chars, post));
            }
            // It fits once only its note (not the trailer) shares the cap: keep it whole.
        }
        shown.push(line);
        size_chars += line_chars;
        index += 1;
    }

    let end = offset - 1 + shown.len();
    let body = shown.concat();
    if end < all.len() {
        Ok(format!(
            "{body}\n[showing lines {offset}-{end} of {}. Use offset={} to read more.]",
            all.len(),
            end + 1
        ))
    } else {
        Ok(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn setup(
        files: &[(&str, &str)],
    ) -> (
        tempfile::TempDir,
        std::path::PathBuf,
        Vec<std::path::PathBuf>,
    ) {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        fs::create_dir_all(&cwd).unwrap();
        for (name, content) in files {
            let path = cwd.join(name);
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent).unwrap();
            }
            fs::write(path, content).unwrap();
        }
        (dir, cwd, Vec::new())
    }

    #[test]
    fn schema_requires_path_and_uses_one_based_offsets() {
        let schema = schema();
        assert_eq!(schema.name, "read");
        assert_eq!(schema.parameters["required"], json!(["path"]));
        assert!(schema.parameters["properties"]["offset"]["minimum"] == 1);
    }

    #[test]
    fn reads_small_file_verbatim() {
        let (_dir, cwd, protected) =
            setup(&[("fixture-note.txt", "benchmark tool result fixture line\n")]);
        let out = run_read(&cwd, &protected, &json!({"path": "fixture-note.txt"})).unwrap();
        assert_eq!(out, "benchmark tool result fixture line\n");
    }

    #[test]
    fn offset_and_limit_return_selected_lines_with_trailer() {
        let content = (0..10).map(|i| format!("line{i}\n")).collect::<String>();
        let (_dir, cwd, protected) = setup(&[("a.txt", &content)]);
        let out = run_read(
            &cwd,
            &protected,
            &json!({"path": "a.txt", "offset": 2, "limit": 3}),
        )
        .unwrap();
        assert!(out.starts_with("line1\nline2\nline3\n"));
        assert!(out.contains("[showing lines 2-4 of 10. Use offset=5 to read more.]"));
        // Whole rest fits -> verbatim, no trailer.
        let out = run_read(&cwd, &protected, &json!({"path": "a.txt", "offset": 8})).unwrap();
        assert_eq!(out, "line7\nline8\nline9\n");
        // Offset past end.
        let err = run_read(&cwd, &protected, &json!({"path": "a.txt", "offset": 11})).unwrap_err();
        assert_eq!(err, "offset 11 is past the end: the file has 10 lines");
    }

    #[test]
    fn null_optional_args_use_defaults_and_empty_file_is_empty() {
        let (_dir, cwd, protected) = setup(&[("empty.txt", "")]);
        let out = run_read(
            &cwd,
            &protected,
            &json!({"path": "empty.txt", "offset": null, "limit": null}),
        )
        .unwrap();
        assert_eq!(out, "");
        let err =
            run_read(&cwd, &protected, &json!({"path": "empty.txt", "offset": 2})).unwrap_err();
        assert_eq!(err, "offset 2 is past the end: the file has 0 lines");
    }

    #[test]
    fn rejects_binary_file_and_non_file_and_invalid_args() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        fs::create_dir_all(cwd.join("sub")).unwrap();
        fs::write(cwd.join("bin.dat"), b"abc\0def").unwrap();
        let protected = Vec::new();
        let err = run_read(&cwd, &protected, &json!({"path": "bin.dat"})).unwrap_err();
        assert!(err.contains("binary file cannot be read as text"));
        let err = run_read(&cwd, &protected, &json!({"path": "sub"})).unwrap_err();
        assert!(err.contains("not a file"));
        let err = run_read(&cwd, &protected, &json!({"path": "missing.txt"})).unwrap_err();
        assert!(err.contains("file not found"));
        assert!(run_read(&cwd, &protected, &json!({"path": 5})).is_err());
        assert!(run_read(&cwd, &protected, &json!({"path": "bin.dat", "offset": 0})).is_err());
    }

    #[test]
    fn clips_long_files_at_line_boundaries_with_trailer() {
        let content = (0..5000)
            .map(|i| format!("line {i} {}\n", "x".repeat(20)))
            .collect::<String>();
        let (_dir, cwd, protected) = setup(&[("long.txt", &content)]);
        let out = run_read(&cwd, &protected, &json!({"path": "long.txt"})).unwrap();
        assert!(out.chars().count() <= MAX_RESULT);
        assert!(out.contains("[showing lines 1-"));
        assert!(out.contains("Use offset="));
    }

    #[test]
    fn long_single_line_is_truncated_with_note() {
        let line = "y".repeat(MAX_RESULT + 5000);
        let (_dir, cwd, protected) = setup(&[("one.txt", &line)]);
        let out = run_read(&cwd, &protected, &json!({"path": "one.txt"})).unwrap();
        assert!(out.chars().count() <= MAX_RESULT);
        assert!(out.contains("truncated at"));
    }

    #[test]
    fn rejects_traversal_absolute_and_protected() {
        let (_dir, cwd, _) = setup(&[("ok.txt", "ok")]);
        let protected = Vec::new();
        assert!(run_read(&cwd, &protected, &json!({"path": "../outside"})).is_err());
        assert!(run_read(&cwd, &protected, &json!({"path": "/etc/passwd"})).is_err());
        fs::write(cwd.join(".env"), "OPENAI_API_KEY=secret").unwrap();
        fs::write(cwd.join("providers.json"), "{}").unwrap();
        for name in [".env", ".env.local", "providers.json"] {
            let err = run_read(&cwd, &protected, &json!({"path": name})).unwrap_err();
            assert!(err.contains("protected"), "{name}: {err}");
        }
    }

    #[test]
    fn allowed_read_dirs_allow_memory_and_skill_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        let memory = dir.path().join("xlr/memory/proj");
        let skills = dir.path().join("xlr/skills/demo");
        fs::create_dir_all(&cwd).unwrap();
        fs::create_dir_all(&memory).unwrap();
        fs::create_dir_all(&skills).unwrap();
        fs::write(memory.join("index.md"), "memory index body\n").unwrap();
        fs::write(skills.join("SKILL.md"), "skill body\n").unwrap();
        fs::write(dir.path().join("xlr/secret.txt"), "secret\n").unwrap();
        let allowed = vec![dir.path().join("xlr/memory"), dir.path().join("xlr/skills")];
        let out = run_read_with_allowed(
            &cwd,
            &[],
            &allowed,
            &json!({"path": memory.join("index.md").to_str().unwrap()}),
        )
        .unwrap();
        assert_eq!(out, "memory index body\n");
        let out = run_read_with_allowed(
            &cwd,
            &[],
            &allowed,
            &json!({"path": "../xlr/skills/demo/SKILL.md"}),
        )
        .unwrap();
        assert_eq!(out, "skill body\n");
        // Outside every allowed directory.
        assert!(
            run_read_with_allowed(&cwd, &[], &allowed, &json!({"path": "../xlr/secret.txt"}),)
                .is_err()
        );
        // No allowed dirs -> outside working directory.
        assert!(
            run_read(
                &cwd,
                &[],
                &json!({"path": memory.join("index.md").to_str().unwrap()})
            )
            .is_err()
        );
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_allowed_dir_and_escape_inside_it() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("work");
        let real_memory = dir.path().join("real-memory");
        let link_memory = dir.path().join("link-memory");
        fs::create_dir_all(&cwd).unwrap();
        fs::create_dir_all(&real_memory).unwrap();
        fs::write(real_memory.join("index.md"), "index\n").unwrap();
        let outside = dir.path().join("outside.txt");
        fs::write(&outside, "secret\n").unwrap();
        std::os::unix::fs::symlink(&real_memory, &link_memory).unwrap();
        let allowed = vec![link_memory];
        assert!(
            run_read_with_allowed(
                &cwd,
                &[],
                &allowed,
                &json!({"path": real_memory.join("index.md").to_str().unwrap()}),
            )
            .is_err()
        );
        let allowed = vec![real_memory.clone()];
        std::os::unix::fs::symlink(&outside, real_memory.join("escape.md")).unwrap();
        assert!(
            run_read_with_allowed(
                &cwd,
                &[],
                &allowed,
                &json!({"path": real_memory.join("escape.md").to_str().unwrap()}),
            )
            .is_err()
        );
    }
}
