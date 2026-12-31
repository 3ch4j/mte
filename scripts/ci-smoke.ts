// Out-of-repo CLI smoke test for CI across Linux, macOS, and Windows.
// Verifies entrypoint execution, `providers presets`, `-p` print mode against a
// local fake SSE server, and strict isolation from a target project's `.env`.
//
// Usage:
//   bun --no-env-file scripts/ci-smoke.ts [--entry <path>]
//
// Exit codes: 0 pass, 1 smoke failure, 2 invalid arguments.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type SmokeCheck = {
  name: string;
  ok: boolean;
  detail?: string;
};

export type SmokeResult = {
  ok: boolean;
  checks: SmokeCheck[];
};

export type SmokeOptions = {
  entry?: string;
  timeoutMs?: number;
};

const DEFAULT_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");
const DEFAULT_TIMEOUT_MS = 30_000;
const DECOY_SECRET = "decoy-target-project-secret-must-not-leak";
const SMOKE_KEY = "smoke-test-key-local-only";
const SMOKE_MODEL = "smoke-model";

function buildCleanEnv(homeDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (
      upper === "OPENAI_API_KEY" ||
      upper === "OPENAI_BASE_URL" ||
      upper === "API_KEY" ||
      upper === "BASE_URL" ||
      upper === "MODEL" ||
      upper === "SUBAGENT_MODEL" ||
      upper === "TAVILY_API_KEY" ||
      upper === "API_PROTOCOL" ||
      upper === "EXTRA_HEADERS" ||
      upper === "EXTRA_BODY" ||
      upper === "REASONING_FORMAT" ||
      upper === "REASONING_EFFORT" ||
      upper === "NO_COLOR"
    ) {
      continue;
    }
    env[k] = v;
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.XDG_CONFIG_HOME = join(homeDir, ".config");
  return env;
}

async function runCli(
  entry: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }> {
  const proc = Bun.spawn([process.execPath, "--no-env-file", entry, ...args], {
    cwd,
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore if already exited
    }
  }, timeoutMs);

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export async function runCliSmoke(options: SmokeOptions = {}): Promise<SmokeResult> {
  const entry = resolve(options.entry ?? DEFAULT_ENTRY);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const checks: SmokeCheck[] = [];

  if (!existsSync(entry)) {
    return {
      ok: false,
      checks: [{ name: "entrypoint", ok: false, detail: `entrypoint not found: ${entry}` }],
    };
  }

  const workRoot = mkdtempSync(join(tmpdir(), "xlr-ci-smoke-"));
  const homeDir = join(workRoot, "home");
  const projectDir = join(workRoot, "project");
  const cfgPath = join(workRoot, "xlr-smoke.env");

  mkdirSync(homeDir, { recursive: true });
  mkdirSync(projectDir, { recursive: true });

  // Decoy target project `.env` — must NEVER be loaded or leaked by `xlr`.
  writeFileSync(
    join(projectDir, ".env"),
    `OPENAI_API_KEY=${DECOY_SECRET}\nOPENAI_BASE_URL=http://127.0.0.1:1/v1\nMODEL=decoy-model\n`,
    "utf8",
  );

  const env = buildCleanEnv(homeDir);
  let server: ReturnType<typeof Bun.serve> | undefined;

  try {
    // 1. `--help`
    const helpRes = await runCli(entry, ["--help"], projectDir, env, timeoutMs);
    const helpOk =
      !helpRes.timedOut &&
      helpRes.exitCode === 0 &&
      helpRes.stdout.includes("usage: xlr") &&
      !helpRes.stdout.includes(DECOY_SECRET) &&
      !helpRes.stderr.includes(DECOY_SECRET);
    checks.push({
      name: "cli-help",
      ok: helpOk,
      detail: helpOk
        ? undefined
        : `exit=${helpRes.exitCode} timedOut=${helpRes.timedOut} stderr=${helpRes.stderr.trim().slice(0, 200)}`,
    });

    // 2. `providers presets`
    const presetsRes = await runCli(entry, ["providers", "presets"], projectDir, env, timeoutMs);
    const presetsOk =
      !presetsRes.timedOut &&
      presetsRes.exitCode === 0 &&
      presetsRes.stdout.toLowerCase().includes("openai") &&
      !presetsRes.stdout.includes(DECOY_SECRET) &&
      !presetsRes.stderr.includes(DECOY_SECRET);
    checks.push({
      name: "providers-presets",
      ok: presetsOk,
      detail: presetsOk
        ? undefined
        : `exit=${presetsRes.exitCode} timedOut=${presetsRes.timedOut} stderr=${presetsRes.stderr.trim().slice(0, 200)}`,
    });

    // 3. `-p` print mode against a local fake SSE server + target `.env` isolation
    let seenAuth = "";
    let seenModel = "";
    let requestCount = 0;

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        requestCount += 1;
        seenAuth = req.headers.get("authorization") ?? "";
        try {
          const body = (await req.json()) as { model?: string };
          seenModel = typeof body.model === "string" ? body.model : "";
        } catch {
          seenModel = "";
        }
        const sse = [
          `data: ${JSON.stringify({
            id: "chatcmpl-smoke",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content: "SMOKE_OK" }, finish_reason: null }],
          })}`,
          "",
          `data: ${JSON.stringify({
            id: "chatcmpl-smoke",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
          })}`,
          "",
          "data: [DONE]",
          "",
        ].join("\n");
        return new Response(sse, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      },
    });

    writeFileSync(
      cfgPath,
      `OPENAI_API_KEY=${SMOKE_KEY}\nOPENAI_BASE_URL=http://127.0.0.1:${server.port}/v1\nMODEL=${SMOKE_MODEL}\n`,
      "utf8",
    );

    const printRes = await runCli(
      entry,
      ["--config", cfgPath, "-p", "--no-session", "ping"],
      projectDir,
      env,
      timeoutMs,
    );
    const leaked =
      printRes.stdout.includes(DECOY_SECRET) ||
      printRes.stderr.includes(DECOY_SECRET) ||
      printRes.stdout.includes(SMOKE_KEY) ||
      printRes.stderr.includes(SMOKE_KEY);
    const printOk =
      !printRes.timedOut &&
      printRes.exitCode === 0 &&
      printRes.stdout.includes("SMOKE_OK") &&
      requestCount === 1 &&
      seenAuth === `Bearer ${SMOKE_KEY}` &&
      seenModel === SMOKE_MODEL &&
      !leaked;

    checks.push({
      name: "print-mode-and-env-isolation",
      ok: printOk,
      detail: printOk
        ? undefined
        : `exit=${printRes.exitCode} timedOut=${printRes.timedOut} reqs=${requestCount} model=${seenModel} authOk=${seenAuth === `Bearer ${SMOKE_KEY}`} leaked=${leaked} stderr=${printRes.stderr.trim().slice(0, 200)}`,
    });
  } finally {
    if (server) {
      try {
        server.stop(true);
      } catch {
        // ignore cleanup errors
      }
    }
    try {
      rmSync(workRoot, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

export function parseSmokeArgs(argv: string[]): { ok: true; options: SmokeOptions } | { ok: false; error: string } {
  const options: SmokeOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--entry") {
      const next = argv[++i];
      if (!next || next.startsWith("-")) {
        return { ok: false, error: "--entry requires a file path" };
      }
      options.entry = next;
    } else {
      return { ok: false, error: `unknown argument: ${arg}` };
    }
  }
  return { ok: true, options };
}

if (import.meta.main) {
  const parsed = parseSmokeArgs(process.argv.slice(2));
  if (!parsed.ok) {
    console.error(`smoke: invalid arguments: ${parsed.error}`);
    process.exit(2);
  }
  const result = await runCliSmoke(parsed.options);
  for (const c of result.checks) {
    if (c.ok) {
      console.log(`smoke: pass [${c.name}]`);
    } else {
      console.error(`smoke: fail [${c.name}] ${c.detail ?? "unknown error"}`);
    }
  }
  process.exit(result.ok ? 0 : 1);
}
