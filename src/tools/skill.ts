// The auto-approved skill tool (Step 6b): list, read, save or delete skills in project and global scopes.
// See docs/plan-step-6-capabilities.md §3.2.
import { homedir } from "node:os";
import { PrivacySafeError } from "../privacy.ts";
import {
  deleteSkill,
  discoverSkills,
  formatSkillsIndex,
  readSkill,
  readSkillFile,
  type SkillScope,
  saveSkill,
} from "../skills.ts";
import { str, type Tool } from "./guard.ts";

const ACTIONS = ["list", "read", "save", "delete"] as const;
const SCOPES = ["project", "global"] as const;

function optStr(args: any, key: string): string | undefined {
  const v = args?.[key];
  if (v == null) return undefined;
  if (typeof v !== "string") throw new Error(`argument "${key}" must be a string`);
  return v;
}

function optScope(args: any): SkillScope | undefined {
  const v = args?.scope;
  if (v == null) return undefined;
  if (typeof v !== "string" || !(SCOPES as readonly string[]).includes(v)) {
    throw new Error('argument "scope" must be "project" or "global"');
  }
  return v as SkillScope;
}

export const skill: Tool<string> = {
  name: "skill",
  description:
    "Discover, read, save or delete reusable skills (project or global scope). Skills wrap instructions and companion files, and can be invoked with /<name>.",
  dangerous: (args) => args?.action === "save" || args?.action === "delete",
  alwaysable: false,
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: [...ACTIONS], description: "list | read | save | delete" },
      name: { type: "string", description: "Skill name (lowercase letters, digits, dashes, underscores)" },
      file: { type: "string", description: "Companion file path relative to the skill directory (read)" },
      scope: { type: "string", enum: [...SCOPES], description: "Skill scope: project (default) or global" },
      description: { type: "string", description: "Short single-line skill description (save)" },
      argument_hint: { type: "string", description: "Optional argument hint shown in the skills index (save)" },
      content: { type: "string", description: "Skill markdown body (save)" },
    },
    required: ["action"],
  },
  async run(args, ctx) {
    const action = args?.action;
    if (typeof action !== "string" || !(ACTIONS as readonly string[]).includes(action)) {
      throw new Error(`argument "action" must be one of: ${ACTIONS.join(", ")}`);
    }
    if (ctx.privacy && (action === "save" || action === "delete") && !ctx.privacy.canPersist("skill")) {
      throw new PrivacySafeError(
        "PRIVACY_PERSISTENCE_DENIED",
        "skill writes are blocked while persistence is not granted",
      );
    }
    const home = ctx.env?.HOME ?? ctx.env?.USERPROFILE ?? homedir();
    const scope = optScope(args);

    const allowProject = ctx.allowProjectSkills ?? false;
    if (action === "list") {
      const { skills, warnings } = await discoverSkills(ctx.cwd, { home, allowProject });
      const index = skills.length ? formatSkillsIndex(skills)! : "no skills available";
      if (!warnings.length) return index;
      return `${index}\n\nwarnings:\n${warnings.map((w) => `- ${w.path}: ${w.reason}`).join("\n")}`;
    }

    if (action === "read") {
      const name = str(args, "name");
      const { skills } = await discoverSkills(ctx.cwd, { home, allowProject });
      const entry = skills.find((s) => s.name === name);
      if (!entry) throw new Error(`unknown skill "${name}"`);
      const file = optStr(args, "file");
      if (file !== undefined) return await readSkillFile(entry, file, ctx.protectedPaths);
      const body = await readSkill(entry);
      if (entry.files.length === 0) return body;
      return `${body}\n\n---\nCompanion files:\n${entry.files.map((f) => `- ${f}`).join("\n")}`;
    }

    if (action === "save") {
      const name = str(args, "name");
      const description = str(args, "description");
      const content = str(args, "content");
      const argumentHint = optStr(args, "argument_hint");
      const saved = await saveSkill(
        ctx.cwd,
        {
          name,
          description,
          content,
          ...(argumentHint !== undefined ? { argumentHint } : {}),
          scope: scope ?? "project",
        },
        { home },
      );
      await ctx.onSkillsChanged?.({ action: "save", scope: saved.scope });
      return `saved ${saved.scope} skill "${saved.name}" (${saved.entryPath})`;
    }

    // delete
    const name = str(args, "name");
    const targetScope: SkillScope = scope ?? "project";
    await deleteSkill(ctx.cwd, name, { home, scope: targetScope });
    await ctx.onSkillsChanged?.({ action: "delete", scope: targetScope });
    return `deleted ${targetScope} skill "${name}"`;
  },
};
