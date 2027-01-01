//! File-based skill discovery (Pi-style): `SKILL.md` directories and `<name>.md` files under
//! `<xlr_dir>/skills/` and `<cwd>/.xlr/skills/`. The model loads a skill directly with `read`.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use crate::guard::is_inside;

pub const MAX_SKILLS_INDEX_CHARS: usize = 2_000;
pub const MAX_DESC_CHARS: usize = 200;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SkillScope {
    Project,
    Global,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SkillEntry {
    pub name: String,
    pub description: String,
    pub scope: SkillScope,
    pub location: PathBuf,
}

fn is_valid_skill_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    if !first.is_ascii_lowercase() && !first.is_ascii_digit() {
        return false;
    }
    name.len() <= 64
        && chars.all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '_' || ch == '-')
}

fn normalize_line(text: &str) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for ch in text.replace("\r\n", "\n").replace('\r', "\n").chars() {
        if ch.is_whitespace() {
            if !out.is_empty() {
                pending_space = true;
            }
        } else {
            if pending_space {
                out.push(' ');
                pending_space = false;
            }
            out.push(ch);
        }
    }
    out
}

fn clip_chars(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        text.to_string()
    } else {
        text.chars().take(max).collect()
    }
}

fn first_non_empty_line(text: &str) -> String {
    text.replace("\r\n", "\n")
        .replace('\r', "\n")
        .split('\n')
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or("")
        .to_string()
}

fn parse_scalar(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    let quote = s.as_bytes()[0] as char;
    if quote == '"' || quote == '\'' {
        let mut out = String::new();
        let mut chars = s[1..].char_indices().peekable();
        let mut closed = false;
        while let Some((index, ch)) = chars.next() {
            if quote == '"' && ch == '\\' {
                if let Some((_, next)) = chars.next() {
                    out.push(match next {
                        'n' => '\n',
                        'r' => '\r',
                        't' => '\t',
                        other => other,
                    });
                }
                continue;
            }
            if quote == '\'' && ch == '\'' {
                if let Some((_, '\'')) = chars.peek() {
                    out.push('\'');
                    chars.next();
                    continue;
                }
            }
            if ch == quote {
                let rest = s[1 + index + ch.len_utf8()..].trim();
                if rest.is_empty() || rest.starts_with('#') {
                    closed = true;
                    break;
                }
                return s.to_string();
            }
            out.push(ch);
        }
        if closed {
            return out;
        }
        return s.to_string();
    }
    let mut end = s.len();
    let bytes = s.as_bytes();
    for (index, byte) in bytes.iter().enumerate() {
        if *byte == b'#' && (index == 0 || bytes[index - 1].is_ascii_whitespace()) {
            end = index;
            break;
        }
    }
    s[..end].trim().to_string()
}

/// Parse flat YAML-like frontmatter (`---` delimiters, `key: value`, quotes and `#` comments).
/// Returns `(data, body)` or an error message.
fn parse_frontmatter(text: &str) -> Result<(BTreeMap<String, String>, String), String> {
    let src = text.strip_prefix('\u{feff}').unwrap_or(text);
    let Some(rest) = src.strip_prefix("---") else {
        return Ok((BTreeMap::new(), src.to_string()));
    };
    if !(rest.starts_with('\n') || rest.starts_with("\r\n") || rest.is_empty()) {
        return Ok((BTreeMap::new(), src.to_string()));
    }
    let after_open = rest
        .strip_prefix("\r\n")
        .or_else(|| rest.strip_prefix('\n'))
        .unwrap_or("");
    let mut closing_start = None;
    let mut offset = 0usize;
    for line in after_open.split_inclusive('\n') {
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed == "---" {
            closing_start = Some((offset, offset + line.len()));
            break;
        }
        offset += line.len();
    }
    let Some((close_start, after_close)) = closing_start else {
        return Err("unterminated YAML frontmatter".to_string());
    };
    let raw_frontmatter = &after_open[..close_start];
    let body = &after_open[after_close..];
    let mut data = BTreeMap::new();
    for raw_line in raw_frontmatter.split(['\r', '\n']) {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(colon) = line.find(':') else {
            return Err(format!("invalid YAML frontmatter line: {line}"));
        };
        if colon == 0 {
            return Err(format!("invalid YAML frontmatter line: {line}"));
        }
        let key = line[..colon].trim();
        if key.is_empty() {
            return Err(format!("invalid YAML frontmatter line: {line}"));
        }
        data.insert(key.to_string(), parse_scalar(&line[colon + 1..]));
    }
    Ok((data, body.to_string()))
}

fn absolute(path: &Path) -> PathBuf {
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(path)
    }
}

fn safe_skills_root(base: &Path, root: &Path) -> Option<PathBuf> {
    let base_abs = absolute(base);
    let base_real = fs::canonicalize(&base_abs).unwrap_or_else(|_| base_abs.clone());
    let xlr_dir = root.parent()?;
    for candidate in [xlr_dir, root] {
        let metadata = fs::symlink_metadata(candidate).ok()?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return None;
        }
    }
    let real_root = fs::canonicalize(root).ok()?;
    if !is_inside(&base_real, &real_root) {
        return None;
    }
    Some(real_root)
}

fn scan_scope(base: &Path, root: &Path, scope: SkillScope) -> Vec<SkillEntry> {
    let Some(real_root) = safe_skills_root(base, root) else {
        return Vec::new();
    };
    let Ok(read_dir) = fs::read_dir(&real_root) else {
        return Vec::new();
    };
    let mut names: Vec<(String, PathBuf)> = read_dir
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                return None;
            }
            Some((name, entry.path()))
        })
        .collect();
    names.sort_by(|a, b| a.0.cmp(&b.0));

    let mut found: BTreeMap<String, (SkillEntry, bool)> = BTreeMap::new();
    for (name, path) in &names {
        let metadata = match fs::symlink_metadata(path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if metadata.file_type().is_symlink() {
            if scope == SkillScope::Project {
                continue;
            }
            let Ok(real) = fs::canonicalize(path) else {
                continue;
            };
            if !is_inside(&real_root, &real) {
                continue;
            }
            let is_dir = fs::metadata(&real).map(|m| m.is_dir()).unwrap_or(false);
            let is_file = fs::metadata(&real)
                .map(|m| m.is_file() && name.ends_with(".md"))
                .unwrap_or(false);
            if is_dir {
                if let Some(entry) = load_dir_skill(&real_root, &real, name, scope) {
                    insert_candidate(&mut found, entry, true);
                }
            } else if is_file {
                if let Some(entry) = load_file_skill(&real_root, path, name, scope) {
                    insert_candidate(&mut found, entry, false);
                }
            }
            continue;
        }
        if metadata.is_dir() {
            if let Some(entry) = load_dir_skill(&real_root, path, name, scope) {
                insert_candidate(&mut found, entry, true);
            }
        } else if metadata.is_file() && name.ends_with(".md") {
            if let Some(entry) = load_file_skill(&real_root, path, name, scope) {
                insert_candidate(&mut found, entry, false);
            }
        }
    }
    found.into_values().map(|(entry, _)| entry).collect()
}

fn insert_candidate(
    found: &mut BTreeMap<String, (SkillEntry, bool)>,
    entry: SkillEntry,
    is_dir: bool,
) {
    match found.get(&entry.name) {
        Some((_, existing_is_dir)) => {
            if is_dir && !existing_is_dir {
                found.insert(entry.name.clone(), (entry, true));
            }
        }
        None => {
            found.insert(entry.name.clone(), (entry, is_dir));
        }
    }
}

fn load_dir_skill(
    real_root: &Path,
    dir: &Path,
    name: &str,
    scope: SkillScope,
) -> Option<SkillEntry> {
    if !is_valid_skill_name(name) {
        return None;
    }
    let entry_path = dir.join("SKILL.md");
    let metadata = fs::symlink_metadata(&entry_path).ok()?;
    if metadata.file_type().is_symlink() {
        if scope == SkillScope::Project {
            return None;
        }
        let real = fs::canonicalize(&entry_path).ok()?;
        if !is_inside(real_root, &real) {
            return None;
        }
    } else if !metadata.is_file() {
        return None;
    }
    let real = fs::canonicalize(&entry_path).ok()?;
    let real_dir = fs::canonicalize(dir).ok()?;
    if !is_inside(real_root, &real)
        || !is_inside(real_root, &real_dir)
        || !is_inside(&real_dir, &real)
    {
        return None;
    }
    let text = fs::read_to_string(&real).ok()?;
    let (data, body) = parse_frontmatter(&text).ok()?;
    let description = normalize_line(data.get("description").map(String::as_str).unwrap_or(""));
    if description.is_empty() {
        return None;
    }
    if let Some(frontmatter_name) = data.get("name").map(|value| value.trim()) {
        if !frontmatter_name.is_empty() && frontmatter_name != name {
            return None;
        }
    }
    let _ = body;
    Some(SkillEntry {
        name: name.to_string(),
        description: clip_chars(&description, MAX_DESC_CHARS),
        scope,
        location: real,
    })
}

fn load_file_skill(
    real_root: &Path,
    path: &Path,
    file_name: &str,
    scope: SkillScope,
) -> Option<SkillEntry> {
    let stem = file_name.strip_suffix(".md")?;
    if !is_valid_skill_name(stem) {
        return None;
    }
    let real = fs::canonicalize(path).ok()?;
    if !is_inside(real_root, &real) {
        return None;
    }
    let metadata = fs::metadata(&real).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let text = fs::read_to_string(&real).ok()?;
    let (data, body) = parse_frontmatter(&text).ok()?;
    if let Some(frontmatter_name) = data.get("name").map(|value| value.trim()) {
        if !frontmatter_name.is_empty() && frontmatter_name != stem {
            return None;
        }
    }
    let raw = normalize_line(data.get("description").map(String::as_str).unwrap_or(""));
    let description = if raw.is_empty() {
        normalize_line(&first_non_empty_line(&body))
    } else {
        raw
    };
    if description.is_empty() {
        return None;
    }
    Some(SkillEntry {
        name: stem.to_string(),
        description: clip_chars(&description, MAX_DESC_CHARS),
        scope,
        location: real,
    })
}

/// Discover global (`<xlr_dir>/skills`) and project (`<cwd>/.xlr/skills`) skills. Project skills
/// override global skills with the same name; symlinks escaping the skills root are skipped.
pub fn discover_skills(cwd: &Path, xlr_dir: &Path) -> Vec<SkillEntry> {
    let global_root = xlr_dir.join("skills");
    let project_root = cwd.join(".xlr").join("skills");
    let global_base = xlr_dir.parent().unwrap_or(xlr_dir);
    let mut merged: BTreeMap<String, SkillEntry> = BTreeMap::new();
    for entry in scan_scope(global_base, &global_root, SkillScope::Global) {
        merged.insert(entry.name.clone(), entry);
    }
    let same_root = fs::canonicalize(&global_root).ok().is_some_and(|global| {
        fs::canonicalize(&project_root)
            .ok()
            .is_some_and(|project| project == global)
    });
    if !same_root {
        for entry in scan_scope(cwd, &project_root, SkillScope::Project) {
            merged.insert(entry.name.clone(), entry);
        }
    }
    merged.into_values().collect()
}

fn xml_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn take_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        text.to_string()
    } else {
        text.chars().take(max_chars).collect()
    }
}

fn clip_with_ellipsis(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    if max_chars == 0 {
        return String::new();
    }
    let mut out: String = text.chars().take(max_chars.saturating_sub(1)).collect();
    out.push('…');
    out
}

fn skill_block(name: &str, description: &str, location: &str) -> String {
    format!(
        "  <skill>\n    <name>{name}</name>\n    <description>{description}</description>\n    <location>{location}</location>\n  </skill>"
    )
}

fn compact_skill_block(name: &str, description: &str, location: &str, max_chars: usize) -> String {
    let overhead = skill_block("", "", "").chars().count();
    if max_chars <= overhead {
        return take_chars(&skill_block(name, description, location), max_chars);
    }
    let mut remaining = max_chars - overhead;
    let name = clip_with_ellipsis(name, remaining.min(name.chars().count()));
    remaining = remaining.saturating_sub(name.chars().count());
    let desc_len = description.chars().count();
    let loc_len = location.chars().count();
    let desc_room = if desc_len == 0 {
        0
    } else if remaining >= desc_len.min(MAX_DESC_CHARS) + 16 || loc_len == 0 {
        remaining.min(desc_len).min(MAX_DESC_CHARS)
    } else {
        remaining / 2
    };
    let description = clip_with_ellipsis(description, desc_room);
    let location_room = remaining.saturating_sub(description.chars().count());
    let location = clip_with_ellipsis(location, location_room);
    skill_block(&name, &description, &location)
}

fn skills_trailer(remaining: usize) -> String {
    if remaining == 0 {
        String::new()
    } else {
        format!(
            "\n... (+{remaining} more skill{})",
            if remaining == 1 { "" } else { "s" }
        )
    }
}

/// Format the Pi-style `# Available Skills` section listing `<name>`, `<description>` and
/// `<location>` for each skill. Returns `None` when there are no skills. The whole section
/// (including any omission trailer) always fits within [`MAX_SKILLS_INDEX_CHARS`].
pub fn format_skills_index(skills: &[SkillEntry]) -> Option<String> {
    if skills.is_empty() {
        return None;
    }
    let header = "# Available Skills\n\nSkills provide specialized instructions. When a task matches a skill's description, open its file at the `<location>` path with the `read` tool and follow the instructions there.\n\n<available_skills>\n";
    let footer = "</available_skills>";
    let fixed_len = header.chars().count() + 1 + footer.chars().count();
    let trailer_reserve = skills_trailer(skills.len()).chars().count();
    let body_budget = MAX_SKILLS_INDEX_CHARS.saturating_sub(fixed_len + trailer_reserve);
    let blocks: Vec<(String, String, String)> = skills
        .iter()
        .map(|skill| {
            (
                xml_escape(&skill.name),
                xml_escape(&skill.description),
                xml_escape(&skill.location.to_string_lossy()),
            )
        })
        .collect();
    let mut body = String::new();
    let mut shown = 0usize;
    for (name, description, location) in &blocks {
        let full = skill_block(name, description, location);
        let separator = usize::from(!body.is_empty());
        let current_len = body.chars().count();
        if current_len + separator + full.chars().count() <= body_budget {
            if !body.is_empty() {
                body.push('\n');
            }
            body.push_str(&full);
            shown += 1;
            continue;
        }
        if shown == 0 {
            let compact = compact_skill_block(name, description, location, body_budget);
            body.push_str(&compact);
            shown = 1;
        }
        break;
    }
    let remaining = skills.len().saturating_sub(shown);
    let mut section = format!("{header}{body}\n{footer}{}", skills_trailer(remaining));
    if section.chars().count() > MAX_SKILLS_INDEX_CHARS {
        section = section.chars().take(MAX_SKILLS_INDEX_CHARS).collect();
    }
    Some(section)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let xlr_dir = dir.path().join("home").join(".xlr");
        let cwd = dir.path().join("work");
        fs::create_dir_all(&xlr_dir).unwrap();
        fs::create_dir_all(&cwd).unwrap();
        (dir, cwd, xlr_dir)
    }

    #[test]
    fn parses_frontmatter_with_quotes_comments_and_body() {
        let (data, body) = parse_frontmatter(
            "---\nname: demo # comment\ndescription: \"hello \\\"world\\\"\"\n---\nBody\n",
        )
        .unwrap();
        assert_eq!(data.get("name").map(String::as_str), Some("demo"));
        assert_eq!(
            data.get("description").map(String::as_str),
            Some("hello \"world\"")
        );
        assert_eq!(body, "Body\n");
        let (data, body) = parse_frontmatter("no frontmatter").unwrap();
        assert!(data.is_empty());
        assert_eq!(body, "no frontmatter");
        assert!(parse_frontmatter("---\nname: x\n").is_err());
    }

    #[test]
    fn discovers_dir_and_file_skills_with_project_override_and_pi_format() {
        let (_dir, cwd, xlr_dir) = setup();
        let global_skills = xlr_dir.join("skills");
        fs::create_dir_all(global_skills.join("review")).unwrap();
        fs::write(
            global_skills.join("review").join("SKILL.md"),
            "---\nname: review\ndescription: Global review skill\n---\nSteps\n",
        )
        .unwrap();
        fs::write(
            global_skills.join("single.md"),
            "---\ndescription: Single file skill\n---\nBody\n",
        )
        .unwrap();
        let project_skills = cwd.join(".xlr").join("skills");
        fs::create_dir_all(project_skills.join("review")).unwrap();
        fs::write(
            project_skills.join("review").join("SKILL.md"),
            "---\ndescription: Project review skill\n---\nSteps\n",
        )
        .unwrap();
        fs::write(
            project_skills.join("plain.md"),
            "Plain description from body.\n",
        )
        .unwrap();

        let skills = discover_skills(&cwd, &xlr_dir);
        let names: Vec<&str> = skills.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, vec!["plain", "review", "single"]);
        let review = skills.iter().find(|s| s.name == "review").unwrap();
        assert_eq!(review.scope, SkillScope::Project);
        assert_eq!(review.description, "Project review skill");
        assert!(
            review
                .location
                .ends_with(Path::new("review").join("SKILL.md"))
        );
        let single = skills.iter().find(|s| s.name == "single").unwrap();
        assert_eq!(single.scope, SkillScope::Global);
        assert_eq!(single.description, "Single file skill");

        let section = format_skills_index(&skills).unwrap();
        assert!(section.starts_with("# Available Skills\n"));
        assert!(section.contains("<available_skills>"));
        assert!(section.contains("<name>review</name>"));
        assert!(section.contains("<description>Project review skill</description>"));
        assert!(section.contains("<location>"));
        assert!(section.contains(&xml_escape(&review.location.to_string_lossy())));
        assert!(format_skills_index(&[]).is_none());
    }

    #[test]
    fn skips_invalid_names_and_missing_descriptions() {
        let (_dir, cwd, xlr_dir) = setup();
        let global_skills = xlr_dir.join("skills");
        fs::create_dir_all(global_skills.join("BadName")).unwrap();
        fs::write(
            global_skills.join("BadName").join("SKILL.md"),
            "---\ndescription: x\n---\n",
        )
        .unwrap();
        fs::create_dir_all(global_skills.join("nodesc")).unwrap();
        fs::write(
            global_skills.join("nodesc").join("SKILL.md"),
            "---\nname: nodesc\n---\n",
        )
        .unwrap();
        assert!(discover_skills(&cwd, &xlr_dir).is_empty());
    }

    #[test]
    fn skills_index_enforces_hard_budget_with_trailer_and_huge_entries() {
        let ten: Vec<SkillEntry> = (0..10)
            .map(|index| SkillEntry {
                name: format!("skill-{index:02}"),
                description: "d".repeat(200),
                scope: SkillScope::Global,
                location: PathBuf::from(format!("/tmp/skills/skill-{index:02}/SKILL.md")),
            })
            .collect();
        let index = format_skills_index(&ten).unwrap();
        assert!(
            index.chars().count() <= MAX_SKILLS_INDEX_CHARS,
            "len {}",
            index.chars().count()
        );
        assert!(index.contains("more skill"), "{index}");

        let giant = SkillEntry {
            name: "giant".to_string(),
            description: "d".repeat(5_000),
            scope: SkillScope::Global,
            location: PathBuf::from(format!("/tmp/{}/SKILL.md", "p".repeat(5_000))),
        };
        let index = format_skills_index(&[giant]).unwrap();
        assert!(
            index.chars().count() <= MAX_SKILLS_INDEX_CHARS,
            "len {}",
            index.chars().count()
        );
        assert!(index.contains("<name>giant</name>"), "{index}");
    }

    #[test]
    fn discover_220_skills_index_stays_within_budget_with_trailer() {
        let (_dir, cwd, xlr_dir) = setup();
        let global_skills = xlr_dir.join("skills");
        fs::create_dir_all(&global_skills).unwrap();
        for index in 0..220 {
            let name = format!("skill-{index:03}");
            let dir = global_skills.join(&name);
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("SKILL.md"),
                format!(
                    "---\nname: {name}\ndescription: Skill number {index} with a sufficiently long description\n---\nBody\n"
                ),
            )
            .unwrap();
        }
        let skills = discover_skills(&cwd, &xlr_dir);
        assert_eq!(skills.len(), 220);
        let index = format_skills_index(&skills).unwrap();
        assert!(
            index.chars().count() <= MAX_SKILLS_INDEX_CHARS,
            "len {}",
            index.chars().count()
        );
        assert!(index.contains("more skill"), "trailer missing: {index}");
        assert!(index.contains("(+"), "trailer missing: {index}");
    }

    #[cfg(unix)]
    #[test]
    fn skips_symlinks_escaping_the_skills_root() {
        let (dir, cwd, xlr_dir) = setup();
        let global_skills = xlr_dir.join("skills");
        fs::create_dir_all(&global_skills).unwrap();
        let outside = dir.path().join("outside");
        fs::create_dir_all(outside.join("evil")).unwrap();
        fs::write(
            outside.join("evil").join("SKILL.md"),
            "---\ndescription: Escape\n---\n",
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.join("evil"), global_skills.join("evil")).unwrap();
        let project_skills = cwd.join(".xlr").join("skills");
        fs::create_dir_all(&project_skills).unwrap();
        std::os::unix::fs::symlink(&outside, project_skills.join("escaped")).unwrap();
        assert!(discover_skills(&cwd, &xlr_dir).is_empty());
    }
}
