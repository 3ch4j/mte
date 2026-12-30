// The synchronous subagent tool (Step 6d). See docs/plan-step-6-capabilities.md §3.4.
// Validates the call, then hands it to the session-owned runner on ToolCtx. No runner logic here (one file, one job).
import type { Tool } from "./guard.ts";

const PROFILES = ["research", "worker"] as const;
const DEFAULT_MAX_TURNS = 20;
const MAX_MAX_TURNS = 50;

const isProfile = (v: unknown): v is (typeof PROFILES)[number] =>
  typeof v === "string" && (PROFILES as readonly string[]).includes(v);

// Accept a number, floor it, and clamp it into 1..50 (default 20). Strings and non-finite numbers are rejected clearly.
function parseMaxTurns(raw: unknown): number {
  if (raw === undefined || raw === null) return DEFAULT_MAX_TURNS;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw new Error('argument "max_turns" must be a number');
  }
  return Math.min(MAX_MAX_TURNS, Math.max(1, Math.floor(raw)));
}

export const subagent: Tool<string> = {
  name: "subagent",
  description:
    "Run a synchronous subagent (research: read-only tools; worker: full tools excluding subagent) and return its final report.",
  // Conditional dangerous: worker is blocked in /plan mode, research is allowed. requiresApproval false avoids a second
  // upfront prompt for worker; each mutating tool inside the worker still asks the user through the parent approve hook.
  dangerous: (args: any) => args?.profile === "worker",
  requiresApproval: false,
  parameters: {
    type: "object",
    properties: {
      profile: {
        type: "string",
        enum: [...PROFILES],
        description: "research (read-only) or worker (full tools)",
      },
      task: {
        type: "string",
        description: "Clear, self-contained task description and expected output",
      },
      context: {
        type: "string",
        description: "Optional background context or file paths for the subagent",
      },
      model: {
        type: "string",
        description: "Optional model override (defaults to SUBAGENT_MODEL or active model)",
      },
      max_turns: {
        type: "number",
        description: "Max turns for the subagent (default 20, max 50)",
      },
    },
    required: ["task"],
  },
  async run(args, ctx) {
    const rawProfile = args?.profile ?? "research";
    if (!isProfile(rawProfile)) {
      throw new Error(`argument "profile" must be "research" or "worker" (got "${String(rawProfile)}")`);
    }
    const rawTask = args?.task;
    if (typeof rawTask !== "string" || !rawTask.trim()) {
      throw new Error('argument "task" is required and must be a non-empty string');
    }
    const task = rawTask.trim();

    let context: string | undefined;
    if (args.context !== undefined && args.context !== null) {
      if (typeof args.context !== "string") throw new Error('argument "context" must be a string');
      context = args.context;
    }

    let model: string | undefined;
    if (args.model !== undefined && args.model !== null) {
      if (typeof args.model !== "string") throw new Error('argument "model" must be a string');
      const trimmed = args.model.trim();
      if (trimmed) model = trimmed;
    }

    const max_turns = parseMaxTurns(args.max_turns);
    if (!ctx.runSubagent) throw new Error("subagent runner is not available in this context");
    return ctx.runSubagent(
      {
        profile: rawProfile,
        task,
        ...(context !== undefined && { context }),
        ...(model !== undefined && { model }),
        max_turns,
      },
      ctx,
    );
  },
};
