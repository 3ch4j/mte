//! Read-only memory index loader.
//!
//! Memory shards live outside the project at `~/.xlr/memory/<encoded-cwd>/` (project) and
//! `~/.xlr/memory/_global/` (global). Only `index.md` from each scope is injected into the system
//! prompt; the model reads individual shards with the `read` tool when needed.

use std::fs;
use std::path::{Path, PathBuf};

use crate::guard::{canonical_path, is_inside, lexical_normalize, strip_verbatim};

pub const MAX_INDEX_CHARS: usize = 2_000;
pub const GLOBAL_DIR_NAME: &str = "_global";

fn absolute(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

fn sha256(data: &[u8]) -> [u8; 32] {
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

    for chunk in message.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (index, bytes) in chunk.chunks_exact(4).enumerate() {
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
    let mut out = [0u8; 32];
    for (index, word) in h.iter().enumerate() {
        out[index * 4..index * 4 + 4].copy_from_slice(&word.to_be_bytes());
    }
    out
}

fn encode_path_slug(normalized: &Path) -> String {
    let raw_name = normalized
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let mut slug = String::new();
    let mut last_dash = false;
    for ch in raw_name.to_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            slug.push(ch);
            last_dash = false;
        } else if !last_dash && !slug.is_empty() {
            slug.push('-');
            last_dash = true;
        }
    }
    let slug = slug.trim_matches('-');
    let mut trimmed: String = slug.chars().take(32).collect();
    while trimmed.ends_with('-') {
        trimmed.pop();
    }
    if trimmed.is_empty() {
        "project".to_string()
    } else {
        trimmed
    }
}

/// Encode an already normalized (canonical, verbatim-stripped) project path the same way as the
/// TypeScript runtime: `<slug>-<first 12 hex chars of sha256(normalized)>`.
pub fn encode_normalized_path(normalized: &Path) -> String {
    let slug = encode_path_slug(normalized);
    let digest = sha256(normalized.to_string_lossy().as_bytes());
    let mut hex = String::with_capacity(12);
    for byte in digest.iter().take(6) {
        hex.push_str(&format!("{byte:02x}"));
    }
    format!("{slug}-{hex}")
}

/// Encode the canonical project path the same way as the TypeScript runtime:
/// `<slug>-<first 12 hex chars of sha256(realpath)>`. Windows `\\?\` prefixes are stripped so the
/// hashed string matches TypeScript's `fs.realpathSync` / `path.resolve` form (`C:\...`).
pub fn encode_project_path(cwd: &Path) -> String {
    let raw = fs::canonicalize(cwd).unwrap_or_else(|_| lexical_normalize(&absolute(cwd)));
    let normalized = strip_verbatim(&raw);
    encode_normalized_path(&normalized)
}

/// Memory directory for one project (`<xlr_dir>/memory/<encoded-cwd>`).
pub fn memory_dir(cwd: &Path, xlr_dir: &Path) -> PathBuf {
    xlr_dir.join("memory").join(encode_project_path(cwd))
}

/// Global memory directory (`<xlr_dir>/memory/_global`).
pub fn global_memory_dir(xlr_dir: &Path) -> PathBuf {
    xlr_dir.join("memory").join(GLOBAL_DIR_NAME)
}

fn read_index_file(dir: &Path) -> Result<Option<String>, String> {
    let file = dir.join("index.md");
    let metadata = match fs::symlink_metadata(&file) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("cannot read {}: {err}", file.display())),
    };
    if metadata.file_type().is_dir() {
        return Err(format!("cannot read {}: is a directory", file.display()));
    }
    if metadata.file_type().is_symlink() {
        let real = fs::canonicalize(&file)
            .map_err(|err| format!("cannot read {}: {err}", file.display()))?;
        let real_dir = fs::canonicalize(dir).unwrap_or_else(|_| canonical_path(dir));
        if !is_inside(&real_dir, &real) {
            return Err(format!(
                "memory path escapes the memory directory: {}",
                file.display()
            ));
        }
    }
    let text = fs::read_to_string(&file)
        .map_err(|err| format!("cannot read {}: {err}", file.display()))?;
    let body = text.trim();
    if body.is_empty() {
        Ok(None)
    } else {
        Ok(Some(body.to_string()))
    }
}

fn js_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn clip_lines(text: &str, max: usize) -> String {
    if js_len(text) <= max {
        return text.to_string();
    }
    let mut out = String::new();
    let mut out_len = 0usize;
    for line in text.split('\n') {
        let line_len = js_len(line);
        let extra = if out.is_empty() {
            line_len
        } else {
            1 + line_len
        };
        if out_len + extra > max {
            break;
        }
        if !out.is_empty() {
            out.push('\n');
            out_len += 1;
        }
        out.push_str(line);
        out_len += line_len;
    }
    out
}

/// Combine project and global index rows under one shared character budget.
pub fn combine_memory_index(
    project: Option<&str>,
    global: Option<&str>,
    max: usize,
) -> Option<String> {
    let project_text = project
        .map(|text| clip_lines(text, max))
        .unwrap_or_default();
    if project_text.is_empty() {
        let global = global?;
        let header = "## Global\n";
        let header_len = js_len(header);
        let room = max.saturating_sub(header_len);
        let global_text = if room > 0 {
            clip_lines(global, room)
        } else {
            String::new()
        };
        if global_text.is_empty() {
            None
        } else {
            Some(format!("{header}{global_text}"))
        }
    } else if let Some(global) = global {
        let sep = "\n\n## Global\n";
        let sep_len = js_len(sep);
        let room = max.saturating_sub(js_len(&project_text) + sep_len);
        if room == 0 {
            return Some(project_text);
        }
        let global_text = clip_lines(global, room);
        if global_text.is_empty() {
            Some(project_text)
        } else {
            Some(format!("{project_text}{sep}{global_text}"))
        }
    } else {
        Some(project_text)
    }
}

pub fn read_combined_memory_index_with_budget(
    cwd: &Path,
    xlr_dir: &Path,
    max_chars: usize,
) -> Result<Option<String>, String> {
    let project = read_index_file(&memory_dir(cwd, xlr_dir))?;
    let global = read_index_file(&global_memory_dir(xlr_dir))?;
    Ok(combine_memory_index(
        project.as_deref(),
        global.as_deref(),
        max_chars,
    ))
}

/// Read `index.md` from the project and global memory directories with the shared 2,000-char budget.
pub fn read_combined_memory_index(cwd: &Path, xlr_dir: &Path) -> Result<Option<String>, String> {
    read_combined_memory_index_with_budget(cwd, xlr_dir, MAX_INDEX_CHARS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(
            sha256(b"abc")
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256(b"")
                .iter()
                .take(2)
                .map(|byte| format!("{byte:02x}"))
                .collect::<String>(),
            "e3b0"
        );
    }

    #[test]
    fn encode_normalized_path_matches_typescript_formula() {
        let normalized = Path::new("/tmp/My Project!");
        let digest = sha256(b"/tmp/My Project!");
        let hex: String = digest
            .iter()
            .take(6)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(
            encode_normalized_path(normalized),
            format!("my-project-{hex}")
        );
    }

    #[test]
    fn encode_project_path_matches_real_tempdir_on_every_platform() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().join("My Project!");
        fs::create_dir_all(&cwd).unwrap();
        let canonical = fs::canonicalize(&cwd).unwrap();
        let normalized = strip_verbatim(&canonical);
        assert_eq!(
            encode_project_path(&cwd),
            encode_normalized_path(&normalized)
        );
    }

    #[test]
    fn combine_memory_index_respects_budget_and_global_header() {
        assert_eq!(combine_memory_index(None, None, 2000), None);
        assert_eq!(
            combine_memory_index(None, Some("g1\ng2"), 2000).as_deref(),
            Some("## Global\ng1\ng2")
        );
        let project = "p1\np2";
        let combined = combine_memory_index(Some(project), Some("g1"), 2000).unwrap();
        assert_eq!(combined, "p1\np2\n\n## Global\ng1");

        // Budget clips at line boundaries and never splits a row.
        let clipped = combine_memory_index(Some("row1\nrow2\nrow3"), None, 9).unwrap();
        assert_eq!(clipped, "row1\nrow2".chars().take(9).collect::<String>());
        assert_eq!(
            combine_memory_index(Some("row1\nrow2"), Some("g1"), 12).as_deref(),
            Some("row1\nrow2")
        );
        // Too small for the Global header alone -> nothing rather than an orphan header.
        assert_eq!(combine_memory_index(None, Some("g1"), 5), None);
    }

    #[test]
    fn reads_project_and_global_indexes_and_missing_is_none() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_dir = dir.path().join("xlr");
        let cwd = dir.path().join("work");
        fs::create_dir_all(&cwd).unwrap();
        assert_eq!(read_combined_memory_index(&cwd, &xlr_dir).unwrap(), None);
        let project_dir = memory_dir(&cwd, &xlr_dir);
        fs::create_dir_all(&project_dir).unwrap();
        fs::write(
            project_dir.join("index.md"),
            "- `decisions` (1 line): use rust\n",
        )
        .unwrap();
        let global_dir = global_memory_dir(&xlr_dir);
        fs::create_dir_all(&global_dir).unwrap();
        fs::write(
            global_dir.join("index.md"),
            "- `preferences` (1 line): tabs\n",
        )
        .unwrap();
        let combined = read_combined_memory_index(&cwd, &xlr_dir).unwrap().unwrap();
        assert!(combined.contains("`decisions`"));
        assert!(combined.contains("## Global"));
        assert!(combined.contains("`preferences`"));
    }

    #[cfg(unix)]
    #[test]
    fn rejects_index_symlink_escaping_memory_dir() {
        let dir = tempfile::tempdir().unwrap();
        let xlr_dir = dir.path().join("xlr");
        let cwd = dir.path().join("work");
        fs::create_dir_all(&cwd).unwrap();
        let project_dir = memory_dir(&cwd, &xlr_dir);
        fs::create_dir_all(&project_dir).unwrap();
        let outside = dir.path().join("secret.md");
        fs::write(&outside, "secret").unwrap();
        std::os::unix::fs::symlink(&outside, project_dir.join("index.md")).unwrap();
        let err = read_combined_memory_index(&cwd, &xlr_dir).unwrap_err();
        assert!(err.contains("escapes"), "{err}");
    }
}
