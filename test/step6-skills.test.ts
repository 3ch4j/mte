// Offline unit tests for Step 6b Skills (docs/plan-step-6-capabilities.md §3.2, §4, §7).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  deleteSkill,
  discoverSkills,
  expandSkillPrompt,
  formatSkillsIndex,
  MAX_ARG_HINT_CHARS,
  MAX_COMPANION_FILES,
  MAX_DESC_CHARS,
  MAX_SKILLS_INDEX_CHARS,
  parseFrontmatter,
  readSkill,
  readSkillFile,
  SKILL_NAME_RE,
  type SkillEntry,
  saveSkill,
} from "../src/skills.ts";
import { MAX_RESULT } from "../src/tools/guard.ts";
import { skill as skillTool } from "../src/tools/skill.ts";
import { testOn } from "./platform.ts";

const POSIX = process.platform !== "win32";

let root: string;
let cwd: string;
let home: string;

const write = (path: string, content: string | Uint8Array) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
};
const skillsRoot = (scope: "project" | "global") =>
  scope === "global" ? join(home, ".xlr", "skills") : join(cwd, ".xlr", "skills");
const dirSkill = (scope: "project" | "global", name: string, fm: string, body = "Body") =>
  write(join(skillsRoot(scope), name, "SKILL.md"), fm);

const makeCtx = (onSkillsChanged?: () => void | Promise<void>) => ({
  cwd,
  env: { HOME: home, USERPROFILE: home },
  allowProjectSkills: true,
  signal: new AbortController().signal,
  ...(onSkillsChanged ? { onSkillsChanged } : {}),
});

const fakeEntry = (name: string): SkillEntry => ({
  name,
  description: "fake",
  scope: "project",
  kind: "file",
  entryPath: "",
  dirPath: "",
  files: [],
});

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "xlr-step6-skills-")));
  cwd = join(root, "project");
  home = join(root, "home");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(home, { recursive: true });
});

afterEach(() => {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {}
});

describe("L1 contract basics", () => {
  test("parseFrontmatter handles no frontmatter, flat pairs, and empty frontmatter", () => {
    expect(parseFrontmatter("plain body")).toEqual({ data: {}, body: "plain body" });
    const fm = parseFrontmatter("---\nname: demo\ndescription: Demo skill\nargument-hint: <file>\n---\nUse it\n");
    expect("data" in fm && fm.data).toEqual({ name: "demo", description: "Demo skill", "argument-hint": "<file>" });
    expect("body" in fm && fm.body).toBe("Use it\n");
    const empty = parseFrontmatter("---\n---\nAfter\n");
    expect("data" in empty && empty.data).toEqual({});
    expect("body" in empty && empty.body).toBe("After\n");
  });

  test("discoverSkills finds dir and single-file skills in both scopes; project overrides global", async () => {
    dirSkill("global", "shared", "---\nname: shared\ndescription: Global shared\n---\nGlobal body\n");
    dirSkill("global", "global-only", "---\ndescription: Global only\n---\nG\n");
    dirSkill("project", "shared", "---\nname: shared\ndescription: Project shared\n---\nProject body\n");
    write(join(skillsRoot("project"), "single.md"), "\n# Single Skill\nMore details\n");
    write(join(skillsRoot("project"), "folder", "notes.txt"), "note");
    write(
      join(skillsRoot("project"), "folder", "SKILL.md"),
      "---\nname: folder\ndescription: Folder skill\nargument-hint: <arg>\n---\nFolder body\n",
    );
    write(join(skillsRoot("project"), "folder", "a.txt"), "a");

    const { skills, warnings } = await discoverSkills(cwd, { home, allowProject: true });
    expect(warnings.some((w) => /shadows global skill/.test(w.reason))).toBe(true);
    expect(warnings.filter((w) => !/shadows global skill/.test(w.reason))).toEqual([]);
    expect(skills.map((s) => s.name)).toEqual(["folder", "global-only", "shared", "single"]);

    const shared = skills.find((s) => s.name === "shared")!;
    expect(shared.scope).toBe("project");
    expect(shared.description).toBe("Project shared");

    const single = skills.find((s) => s.name === "single")!;
    expect(single.kind).toBe("file");
    expect(single.description).toBe("# Single Skill");
    expect(single.files).toEqual([]);

    const folder = skills.find((s) => s.name === "folder")!;
    expect(folder.kind).toBe("dir");
    expect(folder.argumentHint).toBe("<arg>");
    expect(folder.files).toEqual(["a.txt", "notes.txt"]);
    expect(folder.entryPath).toBe(join(folder.dirPath, "SKILL.md"));

    expect(await readSkill(folder)).toBe("Folder body");
    expect(await readSkill(single)).toBe("# Single Skill\nMore details");

    const index = formatSkillsIndex(skills)!;
    expect(index).toContain("- shared [project]: Project shared");
    expect(index).toContain("- global-only [global]: Global only");
    expect(index).toContain("- folder <arg> [project]: Folder skill");
    expect(formatSkillsIndex([])).toBeUndefined();
  });

  test("missing skill roots yield no skills and no warnings", async () => {
    const { skills, warnings } = await discoverSkills(cwd, { home, allowProject: true });
    expect(skills).toEqual([]);
    expect(warnings).toEqual([]);
  });

  test("expandSkillPrompt substitutes $ARGUMENTS or appends the user request", () => {
    const entry = fakeEntry("demo");
    expect(expandSkillPrompt(entry, "Do $ARGUMENTS now", "  the thing  ")).toBe("[Skill: demo]\n\nDo the thing now");
    expect(expandSkillPrompt(entry, "No placeholder", " extra ")).toBe(
      "[Skill: demo]\n\nNo placeholder\n\nUser request:\nextra",
    );
    expect(expandSkillPrompt(entry, "No placeholder", "   ")).toBe("[Skill: demo]\n\nNo placeholder");
  });

  test("saveSkill and deleteSkill work in project and global scopes", async () => {
    const projectEntry = await saveSkill(
      cwd,
      {
        name: "alpha",
        description: "Alpha skill",
        content: "Body of alpha\n",
        argumentHint: "<arg>",
      },
      { home },
    );
    expect(projectEntry.scope).toBe("project");
    expect(projectEntry.kind).toBe("dir");
    expect(projectEntry.argumentHint).toBe("<arg>");
    expect(projectEntry.entryPath).toBe(join(realpathSync.native(skillsRoot("project")), "alpha", "SKILL.md"));
    expect(await readSkill(projectEntry)).toBe("Body of alpha");
    if (POSIX) expect(statSync(projectEntry.entryPath).mode & 0o777).toBe(0o600);

    const globalEntry = await saveSkill(
      cwd,
      {
        name: "beta",
        description: "Beta skill",
        content: "Body of beta",
        scope: "global",
      },
      { home },
    );
    expect(globalEntry.scope).toBe("global");
    expect(globalEntry.entryPath).toContain(join(".xlr", "skills", "beta", "SKILL.md"));
    if (POSIX) expect(statSync(globalEntry.entryPath).mode & 0o777).toBe(0o600);

    const discovered = await discoverSkills(cwd, { home, allowProject: true });
    expect(discovered.skills.map((s) => `${s.scope}:${s.name}`)).toEqual(["project:alpha", "global:beta"]);

    await deleteSkill(cwd, "alpha", { home });
    expect((await discoverSkills(cwd, { home, allowProject: true })).skills.map((s) => s.name)).toEqual(["beta"]);
    await deleteSkill(cwd, "beta", { home, scope: "global" });
    expect((await discoverSkills(cwd, { home, allowProject: true })).skills).toEqual([]);
  });

  test("skill tool lists, reads, saves and deletes with onSkillsChanged", async () => {
    let changes = 0;
    let asyncDone = false;
    const ctx = makeCtx(async () => {
      await Promise.resolve();
      asyncDone = true;
      changes++;
    });

    expect(await skillTool.run({ action: "list" }, ctx)).toBe("no skills available");

    const saved = await skillTool.run(
      {
        action: "save",
        name: "triage",
        description: "Bug triage",
        content: "Use $ARGUMENTS carefully",
        argument_hint: "<issue>",
      },
      ctx,
    );
    expect(saved).toContain('saved project skill "triage"');
    expect(changes).toBe(1);
    expect(asyncDone).toBe(true);

    const listed = await skillTool.run({ action: "list" }, ctx);
    expect(listed).toContain("- triage <issue> [project]: Bug triage");

    expect(await skillTool.run({ action: "read", name: "triage" }, ctx)).toBe("Use $ARGUMENTS carefully");

    const deleted = await skillTool.run({ action: "delete", name: "triage" }, ctx);
    expect(deleted).toContain('deleted project skill "triage"');
    expect(changes).toBe(2);
    expect(await skillTool.run({ action: "list" }, ctx)).toBe("no skills available");
  });
});

describe("L2 format, framing and bounds", () => {
  test("parseFrontmatter handles CRLF, matching quotes, comments and unterminated blocks", () => {
    const text = [
      "---",
      "# leading comment",
      'name: "quoted-name"',
      "description: 'It''s fine' # trailing comment",
      "argument-hint: <path> # hint",
      "plain: value#notcomment",
      "---",
      "Body line 1",
      "Body line 2",
      "",
    ].join("\r\n");
    const parsed = parseFrontmatter(text);
    expect("error" in parsed).toBe(false);
    if ("data" in parsed) {
      expect(parsed.data).toEqual({
        name: "quoted-name",
        description: "It's fine",
        "argument-hint": "<path>",
        plain: "value#notcomment",
      });
      expect(parsed.body).toBe("Body line 1\r\nBody line 2\r\n");
    }

    expect(parseFrontmatter("---\ndescription: never closed\n")).toEqual({
      error: "unterminated YAML frontmatter",
    });
    expect(parseFrontmatter("---\nnot a pair\n---\nbody")).toEqual({
      error: "invalid YAML frontmatter line: not a pair",
    });
  });

  test("$& and $$ in skill arguments stay verbatim", () => {
    const entry = fakeEntry("demo");
    const out = expandSkillPrompt(entry, "First $ARGUMENTS / second $ARGUMENTS", "  price is $& and $$100  ");
    expect(out).toBe("[Skill: demo]\n\nFirst price is $& and $$100 / second price is $& and $$100");
  });

  test("formatSkillsIndex clips on line boundaries within MAX_SKILLS_INDEX_CHARS and counts remaining skills", () => {
    const skills: SkillEntry[] = [];
    for (let i = 0; i < 16; i++) {
      skills.push({
        name: `skill-${String(i).padStart(2, "0")}`,
        description: "d".repeat(MAX_DESC_CHARS),
        argumentHint: "h".repeat(MAX_ARG_HINT_CHARS),
        scope: i % 2 === 0 ? "project" : "global",
        kind: "dir",
        entryPath: `/tmp/${i}/SKILL.md`,
        dirPath: `/tmp/${i}`,
        files: [],
      });
    }
    const full = skills.map((s) => `- ${s.name} ${s.argumentHint} [${s.scope}]: ${s.description}`).join("\n");
    expect(full.length).toBeGreaterThan(MAX_SKILLS_INDEX_CHARS);

    const clipped = formatSkillsIndex(skills)!;
    expect(clipped.length).toBeLessThanOrEqual(MAX_SKILLS_INDEX_CHARS);
    const lines = clipped.split("\n");
    const trailer = lines.at(-1)!;
    expect(trailer).toMatch(/^\.\.\. \(\d+ more skills; use the skill tool with action "list"\)$/);
    const shown = lines.slice(0, -1);
    const remaining = Number(trailer.match(/\((\d+) more/)?.[1]);
    expect(shown.length).toBeGreaterThan(0);
    expect(shown.length + remaining).toBe(skills.length);
    // Every retained line is a complete formatted row, never a partial one.
    expect(shown).toEqual(
      skills.slice(0, shown.length).map((s) => `- ${s.name} ${s.argumentHint} [${s.scope}]: ${s.description}`),
    );
  });

  test("cwd === ~/.xlr and cwd === home dedup the skills roots", async () => {
    const xlrDir = join(home, ".xlr");
    dirSkill("global", "solo", "---\ndescription: Solo skill\n---\nBody\n");

    const fromXlr = await discoverSkills(xlrDir, { home });
    expect(fromXlr.skills.map((s) => s.name)).toEqual(["solo"]);
    expect(fromXlr.warnings).toEqual([]);

    const fromHome = await discoverSkills(home, { home });
    expect(fromHome.skills.map((s) => s.name)).toEqual(["solo"]);
    expect(fromHome.warnings).toEqual([]);
  });

  test("within one scope <name>/SKILL.md beats <name>.md and warns", async () => {
    dirSkill("project", "dup", "---\ndescription: Dir wins\n---\nDir body\n");
    write(join(skillsRoot("project"), "dup.md"), "File copy\n");
    const { skills, warnings } = await discoverSkills(cwd, { home, allowProject: true });
    expect(skills.map((s) => `${s.name}:${s.kind}`)).toEqual(["dup:dir"]);
    expect(skills[0]!.description).toBe("Dir wins");
    expect(warnings.some((w) => /duplicate skill "dup"/.test(w.reason))).toBe(true);
  });

  test("description and argument hint are clipped to their caps", async () => {
    dirSkill("project", "long", `---\ndescription: ${"x".repeat(300)}\nargument-hint: ${"y".repeat(150)}\n---\nBody\n`);
    const entry = (await discoverSkills(cwd, { home, allowProject: true })).skills[0]!;
    expect(entry.description.length).toBe(MAX_DESC_CHARS);
    expect(entry.argumentHint!.length).toBe(MAX_ARG_HINT_CHARS);
  });
});

describe("L3 errors, security and recovery", () => {
  test("malformed, unterminated, missing-description and invalid-name skills warn and are skipped", async () => {
    dirSkill("project", "unterminated", "---\ndescription: x\n");
    dirSkill("project", "nodesc", "---\nname: nodesc\n---\nBody\n");
    write(join(skillsRoot("project"), "BadName.md"), "hello\n");
    write(join(skillsRoot("project"), "valid.md"), "Valid single\n");
    const { skills, warnings } = await discoverSkills(cwd, { home, allowProject: true });
    expect(skills.map((s) => s.name)).toEqual(["valid"]);
    expect(warnings.some((w) => w.reason === "unterminated YAML frontmatter")).toBe(true);
    expect(warnings.some((w) => /missing description/.test(w.reason))).toBe(true);
    expect(warnings.some((w) => /invalid skill name "BadName"/.test(w.reason))).toBe(true);
  });

  testOn(
    ["linux", "darwin"],
    "symlink-escaping skill files and directories are skipped with warnings",
    async () => {
      const outside = join(root, "outside");
      write(join(outside, "SKILL.md"), "---\ndescription: Evil\n---\nBody\n");
      mkdirSync(skillsRoot("project"), { recursive: true });
      symlinkSync(outside, join(skillsRoot("project"), "escape"));
      write(join(outside, "secret.md"), "---\ndescription: Secret\n---\nBody\n");
      symlinkSync(join(outside, "secret.md"), join(skillsRoot("project"), "leak.md"));
      dirSkill("project", "good", "---\ndescription: Good\n---\nBody\n");

      const { skills, warnings } = await discoverSkills(cwd, { home, allowProject: true });
      expect(skills.map((s) => s.name)).toEqual(["good"]);
      expect(warnings.length).toBeGreaterThanOrEqual(2);
      expect(warnings.every((w) => /escapes the skills directory/.test(w.reason))).toBe(true);
    },
    { reason: "file and directory symlink escapes; Windows file symlinks may need privilege" },
  );

  test("readSkillFile blocks traversal, absolute paths, escapes, symlinks, protected paths and binaries", async () => {
    dirSkill("project", "docs", "---\ndescription: Docs\n---\nBody $ARGUMENTS\n");
    const dir = join(skillsRoot("project"), "docs");
    write(join(dir, "guide", "intro.txt"), "intro text");
    write(join(root, "outside.txt"), "outside secret");

    const entry = (await discoverSkills(cwd, { home, allowProject: true })).skills.find((s) => s.name === "docs")!;
    expect(await readSkillFile(entry, "guide/intro.txt")).toBe("intro text");

    await expect(readSkillFile(entry, "../SKILL.md")).rejects.toThrow(/escapes the skill directory/);
    await expect(readSkillFile(entry, "guide/../../outside.txt")).rejects.toThrow(/escapes the skill directory/);
    await expect(readSkillFile(entry, "/etc/passwd")).rejects.toThrow(/must be relative/);
    await expect(readSkillFile(entry, "")).rejects.toThrow(/empty/);
    await expect(readSkillFile(entry, "a//b")).rejects.toThrow(/invalid skill file path/);
    await expect(readSkillFile(entry, "missing.txt")).rejects.toThrow(/skill file not found/);

    if (POSIX) {
      symlinkSync(join(root, "outside.txt"), join(dir, "link.txt"));
      await expect(readSkillFile(entry, "link.txt")).rejects.toThrow(/escapes the skill directory/);
    }

    const protectedFile = join(dir, "guide", "intro.txt");
    await expect(readSkillFile(entry, "guide/intro.txt", [protectedFile])).rejects.toThrow(/protected/);

    write(join(dir, "bin.dat"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    await expect(readSkillFile(entry, "bin.dat")).rejects.toThrow("cannot read binary file: bin.dat");
    write(join(dir, "bad-utf8.dat"), new Uint8Array([0xff, 0xfe, 0xfd]));
    await expect(readSkillFile(entry, "bad-utf8.dat")).rejects.toThrow("cannot read binary file: bad-utf8.dat");

    write(join(skillsRoot("project"), "solo.md"), "Single file\n");
    const solo = (await discoverSkills(cwd, { home, allowProject: true })).skills.find((s) => s.name === "solo")!;
    await expect(readSkillFile(solo, "anything.txt")).rejects.toThrow(
      'skill "solo" is a single-file skill and has no companion files',
    );
  });

  test("saveSkill refuses invalid names, missing descriptions and symlink escapes", async () => {
    expect(SKILL_NAME_RE.test("good-name")).toBe(true);
    await expect(saveSkill(cwd, { name: "Bad_Name", description: "x", content: "x" }, { home })).rejects.toThrow(
      /invalid skill name/,
    );
    await expect(saveSkill(cwd, { name: "ok", description: "  ", content: "x" }, { home })).rejects.toThrow(
      /description is required/,
    );

    if (POSIX) {
      const outside = join(root, "outside-save");
      mkdirSync(outside, { recursive: true });
      mkdirSync(skillsRoot("project"), { recursive: true });
      symlinkSync(outside, join(skillsRoot("project"), "evil"));
      await expect(saveSkill(cwd, { name: "evil", description: "Evil", content: "Body" }, { home })).rejects.toThrow(
        /escapes the skills directory/,
      );
      expect(() => statSync(join(outside, "SKILL.md"))).toThrow();
    }
  });

  test("deleteSkill refuses invalid names, symlink escapes and unknown skills", async () => {
    await expect(deleteSkill(cwd, "Bad", { home })).rejects.toThrow(/invalid skill name/);
    await expect(deleteSkill(cwd, "missing", { home })).rejects.toThrow(/no project skill "missing" to delete/);

    if (POSIX) {
      const outside = join(root, "outside-del");
      write(join(outside, "SKILL.md"), "---\ndescription: Keep\n---\nKeep\n");
      write(join(root, "outside.md"), "keep me");
      mkdirSync(skillsRoot("project"), { recursive: true });
      symlinkSync(outside, join(skillsRoot("project"), "evil"));
      symlinkSync(join(root, "outside.md"), join(skillsRoot("project"), "leak.md"));

      await expect(deleteSkill(cwd, "evil", { home })).rejects.toThrow(/escapes the skills directory/);
      expect(readFileSync(join(outside, "SKILL.md"), "utf8")).toContain("Keep");
      await expect(deleteSkill(cwd, "leak", { home })).rejects.toThrow(/escapes the skills directory/);
      expect(readFileSync(join(root, "outside.md"), "utf8")).toBe("keep me");
    }
  });

  test("skill tool reports clear argument and lookup errors", async () => {
    const ctx = makeCtx();
    await expect(skillTool.run({ action: "bogus" }, ctx)).rejects.toThrow(/argument "action" must be one of/);
    await expect(skillTool.run({ action: "read" }, ctx)).rejects.toThrow(/argument "name" is required/);
    await expect(skillTool.run({ action: "read", name: "nope" }, ctx)).rejects.toThrow('unknown skill "nope"');
    await expect(skillTool.run({ action: "save", name: "a", description: "d" }, ctx)).rejects.toThrow(
      /argument "content" is required/,
    );
    await expect(
      skillTool.run({ action: "save", name: "a", description: "d", content: "c", scope: "all" }, ctx),
    ).rejects.toThrow(/argument "scope" must be "project" or "global"/);
    await expect(skillTool.run({ action: "delete", name: "nope" }, ctx)).rejects.toThrow(/to delete/);
  });
});

describe("L4 real-world edges", () => {
  test("companion discovery skips .git, node_modules and dotfiles", async () => {
    dirSkill("project", "clean", "---\ndescription: Clean\n---\nBody\n");
    const dir = join(skillsRoot("project"), "clean");
    write(join(dir, ".git", "config"), "git config");
    write(join(dir, ".git", "objects", "aa"), "blob");
    write(join(dir, "node_modules", "pkg", "index.js"), "module");
    write(join(dir, ".env"), "SECRET=x");
    write(join(dir, ".hidden"), "hidden");
    write(join(dir, "sub", ".secret"), "secret");
    write(join(dir, "sub", ".git"), "nested git");
    write(join(dir, "sub", "node_modules", "x.js"), "nested module");
    write(join(dir, "sub", "visible.txt"), "visible");

    const entry = (await discoverSkills(cwd, { home, allowProject: true })).skills.find((s) => s.name === "clean")!;
    expect(entry.files).toEqual(["sub/visible.txt"]);
  });

  test("skill tool read appends the companion file list for directory skills", async () => {
    dirSkill("project", "docs", "---\ndescription: Docs\n---\nMain body\n");
    const dir = join(skillsRoot("project"), "docs");
    write(join(dir, "ref.txt"), "reference");
    write(join(dir, "guide", "intro.txt"), "intro");
    write(join(dir, ".git", "config"), "ignored");

    const out = await skillTool.run({ action: "read", name: "docs" }, makeCtx());
    expect(out).toBe("Main body\n\n---\nCompanion files:\n- guide/intro.txt\n- ref.txt");
    expect(out).not.toContain(".git");
  });

  test("saveSkill positional form works and overwriting keeps companion files", async () => {
    const entry = await saveSkill(cwd, "notes", "First body", { description: "Notes skill", home });
    expect(entry.name).toBe("notes");
    expect(entry.scope).toBe("project");
    expect(await readSkill(entry)).toBe("First body");

    const dir = join(skillsRoot("project"), "notes");
    write(join(dir, "ref.txt"), "reference");
    const updated = await saveSkill(cwd, { name: "notes", description: "Notes v2", content: "Second body" }, { home });
    expect(updated.files).toEqual(["ref.txt"]);
    expect(await readSkill(updated)).toBe("Second body");
    expect(await readSkillFile(updated, "ref.txt")).toBe("reference");
  });

  test("files lists at most MAX_COMPANION_FILES sorted POSIX paths", async () => {
    const dir = join(skillsRoot("project"), "many");
    dirSkill("project", "many", "---\ndescription: Many files\n---\nBody\n");
    for (let i = 0; i < MAX_COMPANION_FILES + 5; i++) {
      write(join(dir, "z", `f-${String(i).padStart(2, "0")}.txt`), `${i}`);
    }
    const entry = (await discoverSkills(cwd, { home, allowProject: true })).skills.find((s) => s.name === "many")!;
    expect(entry.files.length).toBe(MAX_COMPANION_FILES);
    expect(entry.files[0]).toBe("z/f-00.txt");
    expect([...entry.files].sort()).toEqual(entry.files);
    expect(entry.files.includes("SKILL.md")).toBe(false);
  });

  test("readSkillFile clips large companion files through clip()", async () => {
    dirSkill("project", "big", "---\ndescription: Big\n---\nBody\n");
    const dir = join(skillsRoot("project"), "big");
    write(join(dir, "huge.txt"), "line\n".repeat(MAX_RESULT));
    const entry = (await discoverSkills(cwd, { home, allowProject: true })).skills.find((s) => s.name === "big")!;
    const out = await readSkillFile(entry, "huge.txt");
    expect(out.length).toBeLessThanOrEqual(MAX_RESULT);
    expect(out).toContain("[clipped");
  });

  test("skill tool supports global save/read/delete and companion reads with ctx.protectedPaths", async () => {
    let changes = 0;
    const ctx = makeCtx(() => {
      changes++;
    });
    await skillTool.run(
      { action: "save", name: "global-skill", description: "Global one", content: "Global body", scope: "global" },
      ctx,
    );
    await skillTool.run({ action: "save", name: "with-file", description: "Has companion", content: "Main body" }, ctx);
    expect(changes).toBe(2);

    const dir = join(skillsRoot("project"), "with-file");
    write(join(dir, "ref.txt"), "companion body");
    write(join(dir, "bin.dat"), new Uint8Array([0, 1, 2]));

    expect(await skillTool.run({ action: "read", name: "global-skill" }, ctx)).toBe("Global body");
    expect(await skillTool.run({ action: "read", name: "with-file", file: "ref.txt" }, ctx)).toBe("companion body");
    await expect(skillTool.run({ action: "read", name: "with-file", file: "bin.dat" }, ctx)).rejects.toThrow(
      "cannot read binary file: bin.dat",
    );

    const protectedCtx = { ...ctx, protectedPaths: [join(dir, "ref.txt")] };
    await expect(skillTool.run({ action: "read", name: "with-file", file: "ref.txt" }, protectedCtx)).rejects.toThrow(
      /protected/,
    );

    const listed = await skillTool.run({ action: "list" }, ctx);
    expect(listed).toContain("- global-skill [global]: Global one");
    expect(listed).toContain("- with-file [project]: Has companion");

    await skillTool.run({ action: "delete", name: "global-skill", scope: "global" }, ctx);
    expect(changes).toBe(3);
    expect(await skillTool.run({ action: "list" }, ctx)).not.toContain("global-skill");
  });

  test("skill tool list includes warnings alongside valid skills", async () => {
    dirSkill("project", "ok", "---\ndescription: OK\n---\nBody\n");
    dirSkill("project", "broken", "---\ndescription: Broken\n");
    const listed = await skillTool.run({ action: "list" }, makeCtx());
    expect(listed).toContain("- ok [project]: OK");
    expect(listed).toContain("warnings:");
    expect(listed).toContain("unterminated YAML frontmatter");
  });
});
