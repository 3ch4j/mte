// The auto-approved task-tracking tool (Step 6a). See docs/plan-step-6-capabilities.md §3.1.
import { countTasks, formatTaskList, setTasks, type TaskPatch, updateTask } from "../tasks.ts";
import type { Tool } from "./guard.ts";

const ACTIONS = ["set", "update", "clear"] as const;

export const task: Tool<string> = {
  name: "task",
  description:
    "Track the current multi-step plan as a structured task list (set, update, clear). Survives compaction and /resume.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...ACTIONS], description: "set | update | clear" },
      tasks: {
        type: "array",
        description: "Full task list for action set",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "Optional task id (auto-assigned t1..tN when omitted)" },
            title: { type: "string", description: "Short task title" },
            status: { type: "string", enum: ["pending", "in_progress", "done", "blocked"], description: "Task status" },
            note: { type: "string", description: "Optional short note" },
          },
          required: ["title"],
        },
      },
      id: { type: "string", description: "Task id to update (update)" },
      title: { type: "string", description: "New title (update)" },
      status: {
        type: "string",
        enum: ["pending", "in_progress", "done", "blocked"],
        description: "New status (update)",
      },
      note: { type: ["string", "null"], description: "New note, or null/empty to clear (update)" },
    },
    required: ["action"],
  },
  async run(args, ctx) {
    const action = args?.action;
    if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
      throw new Error('argument "action" must be one of: set, update, clear');
    }
    if (!ctx.tasks) throw new Error("task store is not available in this context");
    if (action === "set") {
      if (!Array.isArray(args.tasks)) throw new Error('argument "tasks" is required and must be an array');
      const next = setTasks(args.tasks);
      await ctx.tasks.set(next);
      const counts = countTasks(next);
      return `tasks updated (${counts.total} total, ${counts.done} done)\n${formatTaskList(next)}`;
    }
    if (action === "update") {
      if (typeof args.id !== "string") throw new Error('argument "id" is required and must be a string');
      const patch: TaskPatch = { id: args.id };
      if ("status" in args && args.status !== undefined) patch.status = args.status;
      if ("title" in args && args.title !== undefined) patch.title = args.title;
      if ("note" in args && args.note !== undefined) patch.note = args.note;
      const next = updateTask(ctx.tasks.get(), patch);
      await ctx.tasks.set(next);
      return `task ${args.id} updated\n${formatTaskList(next)}`;
    }
    await ctx.tasks.set([]);
    return "tasks cleared";
  },
};
