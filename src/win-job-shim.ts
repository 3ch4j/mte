// Trusted XLR-owned Bun trampoline entrypoint for Windows Job Object supervision (#100).
// It never spawns anything until the parent assigns this process to a Job Object and sends GO.
import { spawnExactEnv } from "./tools/guard.ts";

type GoMessage = {
  type: "go";
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
};

type ShimOutbound =
  { type: "ready"; pid: number } | { type: "spawned"; pid: number } | { type: "spawn_error"; message: string };

const send = (message: ShimOutbound): void => {
  try {
    process.send?.(message);
  } catch {
    // control channel already closed
  }
};

const disconnect = (): void => {
  try {
    process.disconnect?.();
  } catch {
    // already disconnected
  }
};

let started = false;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const parseGo = (raw: unknown): GoMessage => {
  if (!isRecord(raw) || raw.type !== "go") throw new Error("expected go message");
  if (typeof raw.command !== "string" || raw.command.length === 0) {
    throw new Error("go.command must be a non-empty string");
  }
  if (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== "string")) {
    throw new Error("go.args must be an array of strings");
  }
  if (typeof raw.cwd !== "string" || raw.cwd.length === 0) {
    throw new Error("go.cwd must be a non-empty string");
  }
  if (!isRecord(raw.env) || Object.values(raw.env).some((value) => typeof value !== "string")) {
    throw new Error("go.env must be a string map");
  }
  return {
    type: "go",
    command: raw.command,
    args: raw.args as string[],
    cwd: raw.cwd,
    env: raw.env as Record<string, string>,
  };
};

const run = async (go: GoMessage): Promise<void> => {
  let child: ReturnType<typeof spawnExactEnv<"inherit", "inherit", "inherit">>;
  try {
    child = spawnExactEnv<"inherit", "inherit", "inherit">([go.command, ...go.args], {
      cwd: go.cwd,
      env: go.env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    send({ type: "spawn_error", message });
    disconnect();
    process.exit(1);
    return;
  }

  send({ type: "spawned", pid: child.pid });
  disconnect();
  await child.exited;
  process.exit(child.exitCode ?? 1);
};

process.on("message", (raw: unknown) => {
  if (started) return;
  if (!isRecord(raw) || raw.type !== "go") return;
  started = true;
  let go: GoMessage;
  try {
    go = parseGo(raw);
  } catch (e) {
    send({ type: "spawn_error", message: e instanceof Error ? e.message : String(e) });
    disconnect();
    process.exit(1);
    return;
  }
  void run(go);
});

process.on("disconnect", () => {
  if (!started) process.exit(0);
});

if (typeof process.send !== "function") {
  process.exit(0);
}

send({ type: "ready", pid: process.pid });
