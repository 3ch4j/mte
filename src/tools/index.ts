// Tool registry. Errors THROW; turning them into a tool result is agent.ts's job. See docs/architecture.md §3.
import { edit } from "./edit.ts";
import { glob } from "./glob.ts";
import type { Tool } from "./guard.ts";
import { memory } from "./memory.ts";
import { read } from "./read.ts";
import { search } from "./search.ts";
import { shell } from "./shell.ts";
import { skill } from "./skill.ts";
import { subagent } from "./subagent.ts";
import { task } from "./task.ts";
import { web } from "./web.ts";
import { write } from "./write.ts";

export { clip, isToolDangerous, MAX_RESULT, resolveIn, type Tool } from "./guard.ts";
export const tools: Tool<string>[] = [read, edit, write, shell, search, glob, web, memory, task, skill, subagent];
export const BUILTIN_TOOL_NAMES: readonly string[] = tools.map((t) => t.name);
