// The system prompt for every request: read once at startup, before the agent is created.
// Fixed text only, for now: the dynamic parts (cwd, OS, date, AGENTS.md) are appended here later (docs/architecture.md §4).
import { join } from "node:path";

export async function buildSystem(): Promise<string> {
  return Bun.file(join(import.meta.dir, "system.md")).text();
}
