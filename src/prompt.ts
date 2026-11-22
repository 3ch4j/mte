// System prompt: the fixed system.md first, then the dynamic part (cwd, OS, date, git, AGENTS.md). The fixed part stays
// byte-identical across sessions, so a router can cache it; the dynamic part is computed ONCE when the session opens
// (docs/architecture.md §4). Nothing here may depend on a single turn (time of day, git status): that would break the cache.
import { existsSync } from "node:fs";
import { arch, homedir, platform } from "node:os";
import { dirname, join } from "node:path";
import system from "./system.md" with { type: "text" };

// A `.git` entry at or above cwd: true for a repo, its subdirectories, a worktree (a `.git` file) and a submodule.
// It needs no git binary and no spawn, so the agent can be created before the checkout health check finishes.
export function isGitRepo(cwd: string): boolean {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return true;
    if (dirname(dir) === dir) return false;
  }
}

// A memory file is optional (missing is normal); any other failure is real and must name the file, not be swallowed.
async function memory(path: string): Promise<string | undefined> {
  const text = await Bun.file(path).text().catch((e) => {
    if (e?.code === "ENOENT") return undefined;
    throw new Error(`cannot read ${path}: ${e?.message ?? e}`);
  });
  const body = text?.trim(); // all-blank is the same as absent; blank edges only waste tokens
  return body ? body : undefined;
}

export async function buildSystem(cwd: string, opts: { home?: string; now?: Date } = {}): Promise<string> {
  const [global, project] = await Promise.all([
    memory(join(opts.home ?? homedir(), ".harness", "AGENTS.md")),
    memory(join(cwd, "AGENTS.md")),
  ]);
  // The user's date, not UTC: "today" in the system prompt must match the day the user is in.
  const d = opts.now ?? new Date();
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const parts = [
    system.trimEnd(),
    `# Environment\n\n- cwd: ${cwd}\n- os: ${platform()} ${arch()}\n- date: ${date}\n- git repo: ${isGitRepo(cwd) ? "yes" : "no"}`,
  ];
  if (global) parts.push(`# AGENTS.md (global)\n\n${global}`);
  if (project) parts.push(`# AGENTS.md (project)\n\n${project}`);
  return parts.join("\n\n") + "\n";
}
