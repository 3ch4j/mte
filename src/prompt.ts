// The system prompt for every request: read once at startup, before the agent is created.
// Fixed text first (a cacheable prefix), then the session's environment and AGENTS.md memory (docs/architecture.md §4).
import { existsSync } from "node:fs";
import { arch, homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { errText } from "./agent.ts";
import { readCombinedMemoryIndex } from "./memory.ts";
import { discoverSkills, formatSkillsIndex, type SkillEntry } from "./skills.ts";

export function isGitRepo(cwd: string): boolean {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, ".git"))) return true; // a directory (normal repo) or a file (worktree, submodule)
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// Missing memory is normal (ENOENT); anything else must fail startup, never be silently skipped.
async function readMemory(path: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch (e) {
    const code = e !== null && typeof e === "object" && "code" in e ? e.code : undefined;
    if (code === "ENOENT") return undefined;
    throw new Error(`cannot read ${path}: ${errText(e)}`);
  }
  const body = text.trim();
  return body === "" ? undefined : body; // whitespace-only memory adds no heading
}

export async function buildSystem(cwd: string, opts: { home?: string; now?: Date; skills?: readonly SkillEntry[] } = {}): Promise<string> {
  const home = opts.home ?? homedir();
  const globalPath = join(home, ".mte", "AGENTS.md");
  const projectPath = join(cwd, "AGENTS.md");
  const sameMemory = resolve(globalPath) === resolve(projectPath); // running inside ~/.mte must not load the file twice
  const [fixed, globalMem, projectMem] = await Promise.all([
    Bun.file(join(import.meta.dir, "system.md")).text(),
    readMemory(globalPath),
    sameMemory ? Promise.resolve(undefined) : readMemory(projectPath),
  ]);
  // The shard index is read only after AGENTS: when ~/.mte itself is unreadable (a regular file, EACCES), the AGENTS
  // error must surface first with its own path, as it did before memory existed.
  const memoryIndex = await readCombinedMemoryIndex(cwd, { home });
  let skills = opts.skills;
  if (skills === undefined) {
    try {
      skills = (await discoverSkills(cwd, { home })).skills;
    } catch {
      skills = []; // a broken skills dir must never prevent startup
    }
  }
  const skillsIndex = formatSkillsIndex(skills);
  const d = opts.now ?? new Date();
  // Local calendar date, not toISOString(): UTC can be a day off for the user.
  const date = `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const parts: string[] = [
    fixed.trimEnd(),
    [
      "# Environment",
      "",
      `- cwd: ${cwd}`,
      `- os: ${platform()} ${arch()}`,
      `- date: ${date}`,
      `- git repo: ${isGitRepo(cwd) ? "yes" : "no"}`,
    ].join("\n"),
  ];
  if (globalMem) parts.push(`# AGENTS.md (global)\n\n${globalMem}`);
  if (projectMem) parts.push(`# AGENTS.md (project)\n\n${projectMem}`);
  if (memoryIndex) {
    parts.push(
      `# Project Memory Index\n\nUse the \`memory\` tool to load/search/recall shards or save durable notes.\n\n${memoryIndex}`,
    );
  }
  if (skillsIndex) {
    parts.push(`# Available Skills\n\nUse the \`skill\` tool to read a skill's full instructions, or /<skill-name> [args].\n\n${skillsIndex}`);
  }
  return parts.join("\n\n") + "\n";
}
