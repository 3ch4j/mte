// Skills: dual-scope SKILL.md / <name>.md discovery, frontmatter parsing, companion reads and $ARGUMENTS expansion.
// See docs/plan-step-6-capabilities.md §3.2 and §4.
import { lstatSync, realpathSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { clip, cutAt, foldPath, isInside, isProtectedReal, realTarget, replaceFile } from "./tools/guard.ts";

export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const MAX_SKILLS_INDEX_CHARS = 2_000;
export const MAX_DESC_CHARS = 200;
export const MAX_ARG_HINT_CHARS = 100;
export const MAX_COMPANION_FILES = 50;

export type SkillScope = "project" | "global";

export type SkillEntry = {
  name: string;
  description: string;
  argumentHint?: string;
  scope: SkillScope;
  kind: "dir" | "file";
  entryPath: string;
  dirPath: string;
  files: string[];
};

export type SkillWarning = { path: string; reason: string };
export type DiscoverResult = { skills: SkillEntry[]; warnings: SkillWarning[] };

export type FrontmatterResult = { data: Record<string, string>; body: string } | { error: string };

export type SaveSkillInput = {
  name: string;
  description: string;
  content: string;
  argumentHint?: string;
  scope?: SkillScope;
};

export type SaveSkillOptions = {
  description?: string;
  argumentHint?: string;
  scope?: SkillScope;
  home?: string;
};

const errCode = (e: unknown): unknown => (typeof e === "object" && e !== null && "code" in e ? e.code : undefined);
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isEnoent = (e: unknown) => errCode(e) === "ENOENT";

function tryRealpath(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

const clipText = (text: string, max: number) => (text.length <= max ? text : text.slice(0, cutAt(text, max)));

function normalizeLine(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\s*\n\s*/g, " ")
    .trim();
}

function firstNonEmptyLine(text: string): string {
  for (const raw of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    if (line) return line;
  }
  return "";
}

function parseScalar(raw: string): string {
  const s = raw.trim();
  if (s === "") return "";
  const quote = s[0];
  if (quote === '"' || quote === "'") {
    let out = "";
    let i = 1;
    let closed = false;
    for (; i < s.length; i++) {
      const ch = s[i]!;
      if (quote === '"' && ch === "\\" && i + 1 < s.length) {
        const n = s[i + 1]!;
        out += n === "n" ? "\n" : n === "r" ? "\r" : n === "t" ? "\t" : n;
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && s[i + 1] === "'") {
        out += "'";
        i++;
        continue;
      }
      if (ch === quote) {
        closed = true;
        i++;
        break;
      }
      out += ch;
    }
    if (closed) {
      const rest = s.slice(i).trim();
      if (rest === "" || rest.startsWith("#")) return out;
    }
    return s; // unmatched quote: keep the literal value instead of guessing
  }
  let cut = s.length;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "#" && (i === 0 || /\s/.test(s[i - 1]!))) {
      cut = i;
      break;
    }
  }
  return s.slice(0, cut).trim();
}

// Zero-dependency frontmatter: `---` line, flat `key: value` lines, optional matching quotes and # comments.
export function parseFrontmatter(text: string): FrontmatterResult {
  const src = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!/^---(?:\r?\n|$)/.test(src)) return { data: {}, body: src };
  const firstNl = src.indexOf("\n");
  if (firstNl < 0) return { error: "unterminated YAML frontmatter" };
  const afterOpen = src.slice(firstNl + 1);
  const closing = /^(?:([\s\S]*?)\r?\n)?---(?:\r?\n|$)/.exec(afterOpen);
  if (!closing) return { error: "unterminated YAML frontmatter" };
  const rawFrontmatter = closing[1] ?? "";
  const body = afterOpen.slice(closing[0].length);
  const data: Record<string, string> = {};
  for (const rawLine of rawFrontmatter.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) return { error: `invalid YAML frontmatter line: ${line}` };
    const key = line.slice(0, colon).trim();
    if (!key) return { error: `invalid YAML frontmatter line: ${line}` };
    data[key] = parseScalar(line.slice(colon + 1));
  }
  return { data, body };
}

function yamlScalar(value: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9 .,()_/-]*$/.test(value) && !/^(true|false|null|yes|no|~)$/i.test(value)) return value;
  return JSON.stringify(value);
}

async function collectCompanionFiles(realDir: string, warnings: SkillWarning[], scope: SkillScope): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, relBase: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (e) {
      warnings.push({ path: dir, reason: `cannot read skill directory: ${errText(e)}` });
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.name.startsWith(".")) continue;
      const rel = relBase === "" ? entry.name : `${relBase}/${entry.name}`;
      if (relBase === "" && entry.name === "SKILL.md") continue;
      const abs = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const real = tryRealpath(abs);
        if (!real || !isInside(realDir, real)) {
          warnings.push({ path: abs, reason: `symlink escapes the skill directory: ${rel}` });
          continue;
        }
        if (scope === "project") {
          warnings.push({ path: abs, reason: `symlink is not allowed in project skills: ${rel}` });
          continue;
        }
        const st = await stat(real).catch(() => undefined);
        if (st?.isFile()) out.push(rel);
        continue;
      }
      if (entry.isDirectory()) {
        await walk(abs, rel);
        continue;
      }
      if (entry.isFile()) out.push(rel);
    }
  }
  await walk(realDir, "");
  out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return out.slice(0, MAX_COMPANION_FILES);
}

type Candidate = { entry: SkillEntry; kind: "dir" | "file"; source: string };

// Ensure <base>/.xlr and <base>/.xlr/skills are non-symlink directories (when they exist) and that the resolved root
// equals join(realBase, ".xlr", "skills").
function checkSkillsRootComponents(
  base: string,
  root: string,
): { ok: true; realRoot?: string } | { ok: false; reason: string } {
  const realBase = tryRealpath(base) ?? resolve(base);
  const xlrDir = join(realBase, ".xlr");
  try {
    const xlrStat = lstatSync(xlrDir);
    if (xlrStat.isSymbolicLink() || !xlrStat.isDirectory()) {
      return { ok: false, reason: "skills directory escapes the scope base (.xlr must not be a symlink)" };
    }
  } catch (e) {
    if (!isEnoent(e)) return { ok: false, reason: `cannot access .xlr: ${errText(e)}` };
    return { ok: true };
  }
  try {
    const skillsStat = lstatSync(join(xlrDir, "skills"));
    if (skillsStat.isSymbolicLink() || !skillsStat.isDirectory()) {
      return { ok: false, reason: "skills directory escapes the scope base (must not be a symlink)" };
    }
  } catch (e) {
    if (!isEnoent(e)) return { ok: false, reason: `cannot access skills directory: ${errText(e)}` };
    return { ok: true };
  }
  const realRoot = tryRealpath(root);
  if (!realRoot) return { ok: true };
  const expected = join(realBase, ".xlr", "skills");
  if (!isInside(realBase, realRoot) || foldPath(realRoot) !== foldPath(expected)) {
    return { ok: false, reason: "skills directory escapes the scope base" };
  }
  return { ok: true, realRoot };
}

async function scanScope(
  root: string,
  scope: SkillScope,
  warnings: SkillWarning[],
  base: string,
): Promise<Map<string, Candidate>> {
  const found = new Map<string, Candidate>();
  const checked = checkSkillsRootComponents(base, root);
  if (!checked.ok) {
    warnings.push({ path: root, reason: checked.reason });
    return found;
  }
  const realRoot = checked.realRoot;
  if (!realRoot) return found;

  let dirents;
  try {
    dirents = await readdir(realRoot, { withFileTypes: true });
  } catch (e) {
    warnings.push({ path: root, reason: `cannot read skills directory: ${errText(e)}` });
    return found;
  }
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const dirs: string[] = [];
  const files: string[] = [];
  for (const dirent of dirents) {
    if (dirent.name.startsWith(".")) continue;
    const abs = join(realRoot, dirent.name);
    if (dirent.isSymbolicLink()) {
      const real = tryRealpath(abs);
      if (!real) {
        warnings.push({ path: abs, reason: "unresolvable symlink" });
        continue;
      }
      if (!isInside(realRoot, real)) {
        warnings.push({ path: abs, reason: "symlink escapes the skills directory" });
        continue;
      }
      if (scope === "project") {
        warnings.push({ path: abs, reason: "symlink is not allowed in project skills" });
        continue;
      }
      const st = await stat(real).catch(() => undefined);
      if (st?.isDirectory()) dirs.push(abs);
      else if (st?.isFile() && dirent.name.endsWith(".md")) files.push(abs);
      continue;
    }
    if (dirent.isDirectory()) dirs.push(abs);
    else if (dirent.isFile() && dirent.name.endsWith(".md")) files.push(abs);
  }

  const addCandidate = (candidate: Candidate, displayPath: string) => {
    const existing = found.get(candidate.entry.name);
    if (!existing) {
      found.set(candidate.entry.name, candidate);
      return;
    }
    if (existing.kind === "dir" && candidate.kind === "file") {
      warnings.push({
        path: displayPath,
        reason: `duplicate skill "${candidate.entry.name}" (directory SKILL.md wins over single-file .md)`,
      });
      return;
    }
    if (existing.kind === "file" && candidate.kind === "dir") {
      warnings.push({
        path: existing.entry.entryPath,
        reason: `duplicate skill "${candidate.entry.name}" (directory SKILL.md wins over single-file .md)`,
      });
      found.set(candidate.entry.name, candidate);
      return;
    }
    warnings.push({
      path: displayPath,
      reason: `duplicate skill "${candidate.entry.name}" (already defined at ${existing.entry.entryPath})`,
    });
  };

  // Directories first, so `<name>/SKILL.md` beats `<name>.md` within the same scope.
  for (const dirPath of dirs) {
    const dirName = dirPath.slice(realRoot.length + 1);
    if (dirName.includes("/") || dirName.includes("\\")) continue;
    if (!SKILL_NAME_RE.test(dirName)) {
      warnings.push({ path: dirPath, reason: `invalid skill name "${dirName}"` });
      continue;
    }
    const entryPath = join(dirPath, "SKILL.md");
    let entryStat;
    try {
      entryStat = lstatSync(entryPath);
    } catch (e) {
      if (isEnoent(e)) {
        warnings.push({ path: entryPath, reason: "missing SKILL.md" });
        continue;
      }
      warnings.push({ path: entryPath, reason: `cannot access SKILL.md: ${errText(e)}` });
      continue;
    }
    const realDir = tryRealpath(dirPath);
    const realEntry = tryRealpath(entryPath);
    if (!realDir || !realEntry) {
      warnings.push({ path: entryPath, reason: "unresolvable skill path" });
      continue;
    }
    if (!isInside(realRoot, realDir) || !isInside(realRoot, realEntry) || !isInside(realDir, realEntry)) {
      warnings.push({ path: entryPath, reason: "symlink escapes the skills directory" });
      continue;
    }
    if (entryStat.isSymbolicLink() && scope === "project") {
      warnings.push({ path: entryPath, reason: "symlink is not allowed in project skills" });
      continue;
    }
    if (entryStat.isSymbolicLink() || !entryStat.isFile()) {
      const realStat = await stat(realEntry).catch(() => undefined);
      if (!realStat?.isFile()) {
        warnings.push({ path: entryPath, reason: "SKILL.md is not a file" });
        continue;
      }
    }
    let text: string;
    try {
      text = await Bun.file(realEntry).text();
    } catch (e) {
      warnings.push({ path: entryPath, reason: `cannot read SKILL.md: ${errText(e)}` });
      continue;
    }
    const parsed = parseFrontmatter(text);
    if ("error" in parsed) {
      warnings.push({ path: entryPath, reason: parsed.error });
      continue;
    }
    const description = clipText(normalizeLine(parsed.data.description ?? ""), MAX_DESC_CHARS);
    if (!description) {
      warnings.push({ path: entryPath, reason: "missing description in frontmatter" });
      continue;
    }
    const fmName = parsed.data.name?.trim();
    if (fmName && fmName !== dirName) {
      warnings.push({ path: entryPath, reason: `frontmatter name "${fmName}" does not match directory "${dirName}"` });
      continue;
    }
    const skillName = dirName;
    if (!SKILL_NAME_RE.test(skillName)) {
      warnings.push({ path: entryPath, reason: `invalid skill name "${skillName}"` });
      continue;
    }
    const rawHint = normalizeLine(parsed.data["argument-hint"] ?? parsed.data.argumentHint ?? "");
    const argumentHint = rawHint ? clipText(rawHint, MAX_ARG_HINT_CHARS) : undefined;
    const files = await collectCompanionFiles(realDir, warnings, scope);
    const entry: SkillEntry = {
      name: skillName,
      description,
      ...(argumentHint ? { argumentHint } : {}),
      scope,
      kind: "dir",
      entryPath: realEntry,
      dirPath: realDir,
      files,
    };
    addCandidate({ entry, kind: "dir", source: entryPath }, entryPath);
  }

  for (const filePath of files) {
    const fileName = filePath.slice(realRoot.length + 1);
    const stem = fileName.slice(0, -3);
    if (!SKILL_NAME_RE.test(stem)) {
      warnings.push({ path: filePath, reason: `invalid skill name "${stem}"` });
      continue;
    }
    const realEntry = tryRealpath(filePath);
    if (!realEntry) {
      warnings.push({ path: filePath, reason: "unresolvable skill path" });
      continue;
    }
    if (!isInside(realRoot, realEntry)) {
      warnings.push({ path: filePath, reason: "symlink escapes the skills directory" });
      continue;
    }
    const st = await stat(realEntry).catch(() => undefined);
    if (!st?.isFile()) {
      warnings.push({ path: filePath, reason: "skill path is not a file" });
      continue;
    }
    let text: string;
    try {
      text = await Bun.file(realEntry).text();
    } catch (e) {
      warnings.push({ path: filePath, reason: `cannot read skill file: ${errText(e)}` });
      continue;
    }
    const parsed = parseFrontmatter(text);
    if ("error" in parsed) {
      warnings.push({ path: filePath, reason: parsed.error });
      continue;
    }
    const fmName = parsed.data.name?.trim();
    if (fmName && fmName !== stem) {
      warnings.push({ path: filePath, reason: `frontmatter name "${fmName}" does not match file "${stem}.md"` });
      continue;
    }
    const skillName = stem;
    if (!SKILL_NAME_RE.test(skillName)) {
      warnings.push({ path: filePath, reason: `invalid skill name "${skillName}"` });
      continue;
    }
    const rawDesc = normalizeLine(parsed.data.description ?? "") || normalizeLine(firstNonEmptyLine(parsed.body));
    const description = clipText(rawDesc, MAX_DESC_CHARS);
    if (!description) {
      warnings.push({ path: filePath, reason: "missing description" });
      continue;
    }
    const rawHint = normalizeLine(parsed.data["argument-hint"] ?? parsed.data.argumentHint ?? "");
    const argumentHint = rawHint ? clipText(rawHint, MAX_ARG_HINT_CHARS) : undefined;
    const entry: SkillEntry = {
      name: skillName,
      description,
      ...(argumentHint ? { argumentHint } : {}),
      scope,
      kind: "file",
      entryPath: realEntry,
      dirPath: realRoot,
      files: [],
    };
    addCandidate({ entry, kind: "file", source: filePath }, filePath);
  }

  return found;
}

export async function hasProjectSkills(cwd: string): Promise<boolean> {
  const projectRoot = join(cwd, ".xlr", "skills");
  const checked = checkSkillsRootComponents(cwd, projectRoot);
  if (!checked.ok || !checked.realRoot) return false;
  try {
    const entries = await readdir(checked.realRoot, { withFileTypes: true });
    return entries.some((e) => !e.name.startsWith(".") && (e.isDirectory() || (e.isFile() && e.name.endsWith(".md"))));
  } catch {
    return false;
  }
}

export async function discoverSkills(
  cwd: string,
  opts: { home?: string; allowProject?: boolean } = {},
): Promise<DiscoverResult> {
  const home = opts.home ?? homedir();
  const warnings: SkillWarning[] = [];
  const globalRoot = join(home, ".xlr", "skills");
  const projectRoot = join(cwd, ".xlr", "skills");

  const globalMap = await scanScope(globalRoot, "global", warnings, home);

  const realGlobal = tryRealpath(globalRoot);
  const realProject = tryRealpath(projectRoot);
  const sameRoot =
    resolve(projectRoot) === resolve(globalRoot) ||
    (realGlobal !== undefined && realProject !== undefined && foldPath(realGlobal) === foldPath(realProject)) ||
    resolve(cwd) === resolve(join(home, ".xlr"));
  const projectMap =
    sameRoot || opts.allowProject !== true
      ? new Map<string, Candidate>()
      : await scanScope(projectRoot, "project", warnings, cwd);

  const merged = new Map<string, SkillEntry>();
  for (const [name, candidate] of globalMap) merged.set(name, candidate.entry);
  for (const [name, candidate] of projectMap) {
    if (globalMap.has(name)) {
      warnings.push({ path: candidate.entry.entryPath, reason: `project skill "${name}" shadows global skill` });
    }
    merged.set(name, candidate.entry); // project overrides global (with warning) when project is trusted
  }

  const skills = [...merged.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { skills, warnings };
}

function formatSkillRow(skill: SkillEntry): string {
  const hint = skill.argumentHint ? ` ${skill.argumentHint}` : "";
  return `- ${skill.name}${hint} [${skill.scope}]: ${skill.description}`;
}

export function formatSkillsIndex(skills: readonly SkillEntry[]): string | undefined {
  if (!skills.length) return undefined;
  const rows = skills.map(formatSkillRow);
  const full = rows.join("\n");
  if (full.length <= MAX_SKILLS_INDEX_CHARS) return full;

  const trailerFor = (n: number) =>
    `\n... (${n} more ${n === 1 ? "skill" : "skills"}; use the skill tool with action "list")`;

  let out = "";
  let shown = 0;
  for (let i = 0; i < rows.length; i++) {
    const next = shown === 0 ? rows[i]! : `${out}\n${rows[i]!}`;
    const remainingIfAdded = rows.length - (i + 1);
    const trailer = remainingIfAdded > 0 ? trailerFor(remainingIfAdded) : "";
    if (next.length + trailer.length > MAX_SKILLS_INDEX_CHARS) break;
    out = next;
    shown = i + 1;
  }
  const remaining = rows.length - shown;
  if (remaining === 0) return out;
  if (!out) {
    // Degenerate case (very small cap): clip the first row on a character boundary and keep the count trailer.
    const trailer = trailerFor(rows.length);
    const room = Math.max(0, MAX_SKILLS_INDEX_CHARS - trailer.length);
    const head = room > 0 ? rows[0]!.slice(0, cutAt(rows[0]!, room)) : "";
    return `${head}${trailer}`;
  }
  return `${out}${trailerFor(remaining)}`;
}

// Reject any symlink component between baseDir and targetPath (inclusive) for project-scope skills.
function assertNoProjectSymlinkComponents(baseDir: string, targetPath: string, label: string): void {
  const rel = relative(baseDir, targetPath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return;
  let cur = baseDir;
  for (const seg of rel.split(/[/\\]/)) {
    if (!seg || seg === ".") continue;
    cur = join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if (isEnoent(e)) return;
      throw e;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`symlink is not allowed in project skills: ${label}`);
    }
  }
}

export async function readSkill(entry: SkillEntry): Promise<string> {
  // Re-resolve at read time: a skill file replaced by a symlink after discovery must not escape the skill directory.
  const real = tryRealpath(entry.entryPath);
  if (!real || !isInside(entry.dirPath, real)) {
    throw new Error(`cannot read skill "${entry.name}": path escapes the skill directory`);
  }
  if (entry.scope === "project") {
    try {
      if (lstatSync(entry.dirPath).isSymbolicLink()) {
        throw new Error(`symlink is not allowed in project skills: ${entry.name}`);
      }
    } catch (e) {
      if (!isEnoent(e)) throw e;
    }
    assertNoProjectSymlinkComponents(entry.dirPath, entry.entryPath, entry.name);
  }
  let text: string;
  try {
    text = await Bun.file(real).text();
  } catch (e) {
    throw new Error(`cannot read skill "${entry.name}": ${errText(e)}`);
  }
  const parsed = parseFrontmatter(text);
  if ("error" in parsed) throw new Error(parsed.error);
  return parsed.body.trim();
}

export async function readSkillFile(
  entry: SkillEntry,
  relPath: string,
  protectedPaths?: readonly string[],
): Promise<string> {
  if (entry.kind !== "dir") {
    throw new Error(`skill "${entry.name}" is a single-file skill and has no companion files`);
  }
  if (typeof relPath !== "string" || relPath.trim() === "") {
    throw new Error("skill file path is empty");
  }
  if (relPath.includes("\0")) throw new Error(`invalid skill file path: ${relPath}`);
  const posix = relPath.replace(/\\/g, "/");
  if (isAbsolute(relPath) || posix.startsWith("/") || /^[A-Za-z]:/.test(posix)) {
    throw new Error(`skill file path must be relative: ${relPath}`);
  }
  const segments = posix.split("/");
  if (segments.some((s) => s === "")) throw new Error(`invalid skill file path: ${relPath}`);
  if (segments.some((s) => s === "..")) {
    throw new Error(`skill file path escapes the skill directory: ${relPath}`);
  }
  const targetLex = resolve(entry.dirPath, ...segments);
  if (!isInside(entry.dirPath, targetLex)) {
    throw new Error(`skill file path escapes the skill directory: ${relPath}`);
  }
  let real: string;
  try {
    real = realTarget(targetLex);
  } catch (e) {
    throw new Error(`cannot resolve skill file "${relPath}": ${errText(e)}`);
  }
  if (!isInside(entry.dirPath, real)) {
    throw new Error(`skill file path escapes the skill directory: ${relPath}`);
  }
  if (entry.scope === "project") {
    try {
      if (lstatSync(entry.dirPath).isSymbolicLink()) {
        throw new Error(`symlink is not allowed in project skills: ${relPath}`);
      }
    } catch (e) {
      if (!isEnoent(e)) throw e;
    }
    assertNoProjectSymlinkComponents(entry.dirPath, targetLex, relPath);
  }
  if (isProtectedReal(real, protectedPaths)) {
    throw new Error(`path is protected (xlr config): ${relPath}`);
  }
  let st;
  try {
    st = await stat(real);
  } catch (e) {
    if (isEnoent(e)) throw new Error(`skill file not found: ${relPath}`);
    throw new Error(`cannot stat skill file "${relPath}": ${errText(e)}`);
  }
  if (!st.isFile()) throw new Error(`skill file is not a regular file: ${relPath}`);
  let buf: Uint8Array;
  try {
    buf = await readFile(real);
  } catch (e) {
    throw new Error(`cannot read skill file "${relPath}": ${errText(e)}`);
  }
  if (buf.includes(0)) throw new Error(`cannot read binary file: ${relPath}`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    throw new Error(`cannot read binary file: ${relPath}`);
  }
  return clip(text);
}

export function expandSkillPrompt(entry: SkillEntry, body: string, args: string): string {
  const trimmed = args.trim();
  let expanded: string;
  if (body.includes("$ARGUMENTS")) {
    expanded = body.replaceAll("$ARGUMENTS", () => trimmed); // callback form keeps $& / $$ in the user's text literal
  } else if (trimmed !== "") {
    expanded = `${body}\n\nUser request:\n${trimmed}`;
  } else {
    expanded = body;
  }
  return `[Skill: ${entry.name}]\n\n${expanded}`;
}

function skillsRoot(cwd: string, scope: SkillScope, home?: string): string {
  if (scope !== "project" && scope !== "global") {
    throw new Error(`invalid skill scope "${String(scope)}" (use "project" or "global")`);
  }
  return scope === "global" ? join(home ?? homedir(), ".xlr", "skills") : join(cwd, ".xlr", "skills");
}

function skillsBase(cwd: string, scope: SkillScope, home?: string): string {
  const base = scope === "global" ? (home ?? homedir()) : cwd;
  return tryRealpath(base) ?? resolve(base);
}

function assertSkillsRoot(root: string, base: string, scope: SkillScope): void {
  const checked = checkSkillsRootComponents(base, root);
  if (!checked.ok) throw new Error(`${checked.reason}: ${root}`);
  let realRoot: string;
  try {
    realRoot = realTarget(root);
  } catch (e) {
    throw new Error(`cannot resolve skills directory: ${errText(e)}`);
  }
  const expected = join(tryRealpath(base) ?? resolve(base), ".xlr", "skills");
  if (!isInside(base, realRoot) || foldPath(realRoot) !== foldPath(expected)) {
    throw new Error(`skills directory escapes the ${scope} base: ${root}`);
  }
}

async function writePrivate(real: string, data: string): Promise<void> {
  await mkdir(dirname(real), { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    const st = await stat(real).catch((e: unknown) => {
      if (isEnoent(e)) return undefined;
      throw e;
    });
    if (st?.isDirectory()) {
      throw Object.assign(new Error(`EISDIR: illegal operation on a directory, write '${real}'`), { code: "EISDIR" });
    }
    if (st) await chmod(real, 0o600);
    else {
      try {
        await writeFile(real, "", { mode: 0o600, flag: "wx" });
      } catch (e) {
        if (errCode(e) !== "EEXIST") throw e;
      }
    }
  }
  await replaceFile(real, data);
}

function validateName(name: string): void {
  if (typeof name !== "string" || !SKILL_NAME_RE.test(name)) {
    throw new Error(
      `invalid skill name "${String(name)}" (lowercase letters, digits, dashes, underscores; max 64 chars)`,
    );
  }
}

export async function saveSkill(cwd: string, input: SaveSkillInput, opts?: { home?: string }): Promise<SkillEntry>;
export async function saveSkill(
  cwd: string,
  name: string,
  content: string,
  opts?: SaveSkillOptions,
): Promise<SkillEntry>;
export async function saveSkill(
  cwd: string,
  inputOrName: SaveSkillInput | string,
  contentOrOpts?: string | { home?: string },
  maybeOpts?: SaveSkillOptions,
): Promise<SkillEntry> {
  let input: SaveSkillInput;
  let home: string | undefined;
  let positional = false;
  if (typeof inputOrName === "string") {
    positional = true;
    const opts = maybeOpts ?? {};
    home = opts.home;
    input = {
      name: inputOrName,
      content: typeof contentOrOpts === "string" ? contentOrOpts : "",
      description: opts.description ?? "",
      argumentHint: opts.argumentHint,
      scope: opts.scope,
    };
  } else {
    input = inputOrName;
    home = (contentOrOpts as { home?: string } | undefined)?.home;
  }

  validateName(input.name);
  if (typeof input.content !== "string") throw new Error("skill content is required and must be a string");
  if (input.argumentHint !== undefined && typeof input.argumentHint !== "string") {
    throw new Error("skill argumentHint must be a string");
  }
  if (input.description !== undefined && typeof input.description !== "string") {
    throw new Error("skill description is required");
  }
  let desc = normalizeLine(input.description ?? "");
  if (!desc && positional) desc = normalizeLine(firstNonEmptyLine(input.content));
  if (!desc) throw new Error("skill description is required");
  desc = clipText(desc, MAX_DESC_CHARS);
  const rawHint = normalizeLine(input.argumentHint ?? "");
  const hint = rawHint ? clipText(rawHint, MAX_ARG_HINT_CHARS) : undefined;
  const scope: SkillScope = input.scope ?? "project";
  const root = skillsRoot(cwd, scope, home);
  const base = skillsBase(cwd, scope, home);
  assertSkillsRoot(root, base, scope);

  await mkdir(root, { recursive: true, mode: 0o700 });
  const realRoot = tryRealpath(root);
  if (!realRoot || !isInside(base, realRoot)) throw new Error(`skills directory escapes the ${scope} base: ${root}`);

  let realDirTarget: string;
  try {
    realDirTarget = realTarget(join(root, input.name));
  } catch (e) {
    throw new Error(`cannot resolve skill directory: ${errText(e)}`);
  }
  if (!isInside(realRoot, realDirTarget)) {
    throw new Error(`skill path escapes the skills directory: ${input.name}`);
  }
  if (scope === "project") {
    assertNoProjectSymlinkComponents(realRoot, join(realRoot, input.name), input.name);
  }
  try {
    await mkdir(realDirTarget, { recursive: true, mode: 0o700 });
  } catch (e) {
    throw new Error(`cannot create skill directory for "${input.name}": ${errText(e)}`);
  }
  const realDir = tryRealpath(realDirTarget);
  if (!realDir || !isInside(realRoot, realDir)) {
    throw new Error(`skill path escapes the skills directory: ${input.name}`);
  }
  const entryPath = join(realDir, "SKILL.md");
  let realEntry: string;
  try {
    realEntry = realTarget(entryPath);
  } catch (e) {
    throw new Error(`cannot resolve SKILL.md: ${errText(e)}`);
  }
  if (!isInside(realDir, realEntry)) {
    throw new Error(`skill path escapes the skills directory: ${input.name}`);
  }
  if (scope === "project") {
    assertNoProjectSymlinkComponents(realDir, entryPath, input.name);
  }

  const fm = ["---", `name: ${input.name}`, `description: ${yamlScalar(desc)}`];
  if (hint) fm.push(`argument-hint: ${yamlScalar(hint)}`);
  fm.push("---", "");
  const body = input.content.replace(/\r\n?/g, "\n").trim();
  const fileText = `${fm.join("\n")}\n${body}\n`;
  await writePrivate(realEntry, fileText);

  const files = await collectCompanionFiles(realDir, [], scope);
  const entryFinal = tryRealpath(entryPath) ?? realEntry;
  return {
    name: input.name,
    description: desc,
    ...(hint ? { argumentHint: hint } : {}),
    scope,
    kind: "dir",
    entryPath: entryFinal,
    dirPath: realDir,
    files,
  };
}

export async function deleteSkill(
  cwd: string,
  name: string,
  opts: { home?: string; scope?: SkillScope } = {},
): Promise<void> {
  validateName(name);
  const scope: SkillScope = opts.scope ?? "project";
  const root = skillsRoot(cwd, scope, opts.home);
  const base = skillsBase(cwd, scope, opts.home);
  const checked = checkSkillsRootComponents(base, root);
  if (!checked.ok) throw new Error(`${checked.reason}: ${root}`);
  const realRoot = checked.realRoot;
  if (!realRoot) throw new Error(`no ${scope} skill "${name}" to delete`);

  const dirPath = join(realRoot, name);
  const filePath = join(realRoot, `${name}.md`);

  type Target = { path: string; kind: "dir" | "file" | "link" };
  const targets: Target[] = [];

  const dirStat = (() => {
    try {
      return lstatSync(dirPath);
    } catch (e) {
      if (isEnoent(e)) return undefined;
      throw e;
    }
  })();
  if (dirStat) {
    if (dirStat.isSymbolicLink()) {
      const real = tryRealpath(dirPath);
      if (!real || !isInside(realRoot, real)) {
        throw new Error(`skill path escapes the skills directory: ${name}`);
      }
      if (scope === "project") {
        throw new Error(`symlink is not allowed in project skills: ${name}`);
      }
      targets.push({ path: dirPath, kind: "link" });
    } else if (dirStat.isDirectory()) {
      const real = tryRealpath(dirPath);
      if (!real || !isInside(realRoot, real)) {
        throw new Error(`skill path escapes the skills directory: ${name}`);
      }
      targets.push({ path: dirPath, kind: "dir" });
    }
  }

  const fileStat = (() => {
    try {
      return lstatSync(filePath);
    } catch (e) {
      if (isEnoent(e)) return undefined;
      throw e;
    }
  })();
  if (fileStat) {
    if (fileStat.isSymbolicLink()) {
      const real = tryRealpath(filePath);
      if (!real || !isInside(realRoot, real)) {
        throw new Error(`skill path escapes the skills directory: ${name}`);
      }
      if (scope === "project") {
        throw new Error(`symlink is not allowed in project skills: ${name}`);
      }
      targets.push({ path: filePath, kind: "link" });
    } else if (fileStat.isFile()) {
      const real = tryRealpath(filePath);
      if (!real || !isInside(realRoot, real)) {
        throw new Error(`skill path escapes the skills directory: ${name}`);
      }
      targets.push({ path: filePath, kind: "file" });
    }
  }

  if (!targets.length) throw new Error(`no ${scope} skill "${name}" to delete`);

  for (const target of targets) {
    if (target.kind === "dir") await rm(target.path, { recursive: true, force: false });
    else await unlink(target.path);
  }
}
