// Tool registry. Errors THROW; turning them into a tool result is agent.ts's job. See docs/architecture.md §3.
import type { Tool } from "./guard.ts";
import { read } from "./read.ts";
import { search } from "./search.ts";
import { shell } from "./shell.ts";
import { write } from "./write.ts";

export { clip, resolveIn, type Tool } from "./guard.ts";
export const tools: Tool[] = [read, write, shell, search];
