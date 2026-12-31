// Antigravity lifecycle hooks for xlr (`.agents/hooks.json`).
// Designed for near-zero token overhead: silent `{}` on clean passes, concise output only on real errors.
//
// Usage (invoked by Antigravity via stdin JSON):
//   bun --no-env-file ../scripts/hooks/agent-hooks.ts pre-tool
//   bun --no-env-file ../scripts/hooks/agent-hooks.ts post-tool
//   bun --no-env-file ../scripts/hooks/agent-hooks.ts stop
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type PreToolPayload = {
  cwd?: string;
  toolCall?: {
    name?: string;
    args?: Record<string, unknown>;
  };
};

export type PostToolPayload = {
  cwd?: string;
  error?: string;
  toolCall?: {
    name?: string;
    args?: Record<string, unknown>;
  };
};

export type StopPayload = {
  cwd?: string;
  terminationReason?: string;
  continuationActive?: boolean;
};

export type PreToolResponse = {
  decision?: "allow" | "deny" | "ask" | "force_ask";
  reason?: string;
};

export type StopResponse = {
  decision?: "allow" | "continue";
  reason?: string;
};

const DIRECT_INDEX_RE = /\bbun\s+(?!.*--no-env-file)(?:\.\/)?(?:[^\s]*\/)?src\/index\.ts\b/;
const EVAL_CONTEXT_RE = /\b(?:bun\s+run\s+eval:context|scripts\/eval-context\.ts)\b/;
const READ_SECRET_ENV_RE =
  /\b(?:cat|head|tail|less|more|sed|awk|nl|bat|printenv|type)\b[^\n|;]*\s(?:\.\/)?\.env(?:\s|$|[;|&])/;
const FORCE_PUSH_MAIN_RE = /\bgit\s+push\b(?=[^\n|;]*\s(?:--force|-f|--force-with-lease)\b)(?=[^\n|;]*\bmain\b)/;

export function evaluatePreTool(payload: PreToolPayload): PreToolResponse {
  const name = payload.toolCall?.name;
  if (name !== "run_command") return {};

  const cmd = typeof payload.toolCall?.args?.CommandLine === "string" ? payload.toolCall.args.CommandLine : "";
  if (!cmd.trim()) return {};

  if (FORCE_PUSH_MAIN_RE.test(cmd)) {
    return {
      decision: "deny",
      reason: "Force-pushing to 'main' is blocked by workspace hook.",
    };
  }

  if (READ_SECRET_ENV_RE.test(cmd)) {
    return {
      decision: "deny",
      reason: "Reading the local '.env' secret file via shell is blocked by workspace hook (use '.env.example').",
    };
  }

  if (DIRECT_INDEX_RE.test(cmd)) {
    return {
      decision: "deny",
      reason: "Pass `--no-env-file` when invoking `src/index.ts` directly (see AGENTS.md).",
    };
  }

  if (EVAL_CONTEXT_RE.test(cmd) && !/\s--list(?:\s|$)/.test(cmd)) {
    return {
      decision: "ask",
      reason: "`eval:context` can send live router requests and spend API credits. Confirm before running.",
    };
  }

  return {};
}

export function extractEditedFilePath(payload: PostToolPayload): string | undefined {
  const args = payload.toolCall?.args;
  if (!args) return undefined;
  const candidate = args.Path ?? args.path ?? args.TargetFile;
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

export function isAutoFormattableRepoFile(root: string, filePath: string): boolean {
  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
  const rel = relative(resolve(root), abs).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  if (rel === "biome.json" || rel === "package.json" || rel === "tsconfig.json") return true;
  return (rel.startsWith("src/") || rel.startsWith("scripts/") || rel.startsWith("test/")) && rel.endsWith(".ts");
}

const SCRIPT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export function resolveBiomeCommand(
  root: string,
  opts?: {
    platform?: NodeJS.Platform;
    arch?: string;
    extraRoots?: string[];
    env?: Record<string, string | undefined>;
  },
): string[] {
  const platform = opts?.platform ?? process.platform;
  const arch = opts?.arch ?? process.arch;
  const extraRoots = opts?.extraRoots ?? [SCRIPT_REPO_ROOT];
  const env = opts?.env ?? process.env;

  const envBin = env.BIOME_BINARY?.trim();
  if (envBin) return [envBin];

  const roots: string[] = [];
  for (const candidate of [root, ...extraRoots]) {
    const resolved = resolve(candidate);
    if (!roots.includes(resolved)) roots.push(resolved);
  }

  for (const base of roots) {
    if (platform === "win32" || platform === "darwin") {
      const nativeBin = join(
        base,
        "node_modules",
        "@biomejs",
        `cli-${platform}-${arch}`,
        platform === "win32" ? "biome.exe" : "biome",
      );
      if (existsSync(nativeBin)) return [nativeBin];
    }

    const jsEntry = join(base, "node_modules", "@biomejs", "biome", "bin", "biome");
    if (existsSync(jsEntry)) return [process.execPath, "--no-env-file", jsEntry];

    const binNames = platform === "win32" ? ["biome.exe", "biome.cmd", "biome"] : ["biome"];
    for (const binName of binNames) {
      const bin = join(base, "node_modules", ".bin", binName);
      if (existsSync(bin)) {
        if (platform === "win32" && binName.endsWith(".cmd")) {
          return [env.ComSpec ?? "cmd.exe", "/d", "/s", "/c", bin];
        }
        return [bin];
      }
    }
  }
  return ["biome"];
}

function handlePostTool(payload: PostToolPayload): Record<string, never> {
  if (payload.error) return {};
  const root = resolve(payload.cwd ?? process.cwd());
  const filePath = extractEditedFilePath(payload);
  if (!filePath || !isAutoFormattableRepoFile(root, filePath)) return {};

  const abs = isAbsolute(filePath) ? resolve(filePath) : resolve(root, filePath);
  if (!existsSync(abs)) return {};

  // Silent auto-format only: returns `{}` so zero extra tokens are injected into context.
  Bun.spawnSync([...resolveBiomeCommand(root), "format", "--write", abs], {
    cwd: root,
    stdout: "ignore",
    stderr: "ignore",
  });
  return {};
}

function trimLines(text: string, maxLines: number): string {
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.length > 0);
  if (lines.length <= maxLines) return lines.join("\n");
  return `${lines.slice(0, maxLines).join("\n")}\n... (${lines.length - maxLines} more lines)`;
}

function handleStop(payload: StopPayload): StopResponse {
  // Never loop: only verify on normal completion and never when already inside a Stop continuation.
  if (payload.continuationActive) return { decision: "allow" };
  if (payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") {
    return { decision: "allow" };
  }

  const root = resolve(payload.cwd ?? process.cwd());
  const status = Bun.spawnSync(["git", "-C", root, "status", "--porcelain"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (status.exitCode !== 0) return { decision: "allow" };

  const dirtyFiles = new TextDecoder()
    .decode(status.stdout)
    .split(/\r?\n/)
    .map((l) => l.slice(3).trim().replace(/\\/g, "/"))
    .filter(Boolean);

  const touchedCode = dirtyFiles.some(
    (f) =>
      f.endsWith(".ts") ||
      f === "package.json" ||
      f === "tsconfig.json" ||
      f === "biome.json" ||
      f === "test/platform-manifest.json",
  );
  if (!touchedCode) return { decision: "allow" };

  const verify = Bun.spawnSync([process.execPath, "run", "verify:fast"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (verify.exitCode === 0) return { decision: "allow" };

  const output = `${new TextDecoder().decode(verify.stdout)}\n${new TextDecoder().decode(verify.stderr)}`;
  return {
    decision: "continue",
    reason: `Workspace stop-hook check (\`bun run verify:fast\`) failed. Please fix before finishing:\n${trimLines(output, 20)}`,
  };
}

async function readStdinJson(): Promise<Record<string, unknown>> {
  const raw = await new Response(Bun.stdin.stream()).text();
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

if (import.meta.main) {
  const mode = process.argv[2];
  const payload = await readStdinJson();
  let result: unknown = {};
  if (mode === "pre-tool") {
    result = evaluatePreTool(payload as PreToolPayload);
  } else if (mode === "post-tool") {
    result = handlePostTool(payload as PostToolPayload);
  } else if (mode === "stop") {
    result = handleStop(payload as StopPayload);
  }
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}
