// Coordinator black-box test suite for #100 Windows MCP process-tree cleanup & isolation parity.
// Designed independently from docs/plan-windows-mcp.md.
// Cross-platform tests (L1-L3) exercise supervised lifecycle, fail-closed setup, Unicode/spaces,
// secret masking, and isolation parity via the injectable WindowsJobBackend seam.
// Native win32 tests (L1-L4 via testOn(["win32"], ...)) verify real kernel32.dll Job Objects,
// exclusive file locks, inherited pipes, hung children, abrupt parent exit, and bystander survival.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpManager, type McpManager } from "../src/mcp.ts";
import { createDefaultHostIsolationProbe } from "../src/policy.ts";
import {
  buildShimEnv,
  createJobBackendFromSymbols,
  createKernel32JobBackend,
  KERNEL32_JOB_FFI_SCHEMA,
  type Kernel32Symbols,
  type WindowsJobBackend,
} from "../src/win-job.ts";
import { testOn } from "./platform.ts";

const REPO_ROOT = join(import.meta.dir, "..");
const MCP_MODULE_PATH = join(REPO_ROOT, "src", "mcp.ts");

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: unknown) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5_000, stepMs = 20): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await Bun.sleep(stepMs);
  }
  return predicate();
}

function tryAcquireExclusivePath(filePath: string): boolean {
  try {
    const fd = openSync(filePath, "r+");
    closeSync(fd);
    unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

// Grandchild script: acquires a real exclusive Win32 lock (dwShareMode = 0) on lockPath on win32
// (or keeps a marker file open on POSIX), writes readiness JSON with its PID, and stays alive
// holding inherited stdout/stderr pipes until terminated.
const grandchildSource = `
import { writeFileSync } from "node:fs";

const cfg = JSON.parse(process.argv[2]);
let lockedHandle = 0n;

if (process.platform === "win32") {
  const { dlopen, FFIType, ptr } = await import("bun:ffi");
  const k32 = dlopen("kernel32.dll", {
    CreateFileW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64],
      returns: FFIType.u64,
    },
  });
  const utf16 = (s) => {
    const buf = new Uint16Array(s.length + 1);
    for (let i = 0; i < s.length; i++) buf[i] = s.charCodeAt(i);
    buf[s.length] = 0;
    return buf;
  };
  const GENERIC_READ = 0x80000000;
  const GENERIC_WRITE = 0x40000000;
  const CREATE_ALWAYS = 2;
  const FILE_ATTRIBUTE_NORMAL = 0x80;
  const INVALID_HANDLE = 0xffffffffffffffffn;
  const nameBuf = utf16(cfg.lockPath);
  lockedHandle = k32.symbols.CreateFileW(
    ptr(nameBuf),
    (GENERIC_READ | GENERIC_WRITE) >>> 0,
    0, // exclusive: no read/write/delete sharing
    null,
    CREATE_ALWAYS,
    FILE_ATTRIBUTE_NORMAL,
    0n,
  );
  if (lockedHandle === INVALID_HANDLE || lockedHandle === 0n) {
    process.stderr.write("grandchild failed to acquire exclusive lock\\n");
    process.exit(2);
  }
} else {
  writeFileSync(cfg.lockPath, "locked:" + process.pid);
}

writeFileSync(cfg.readyPath, JSON.stringify({ pid: process.pid, locked: true }));
// Keep process & inherited pipes alive until terminated by Job Object / signal.
setInterval(() => {
  void lockedHandle;
}, 60_000);
`;

// Fake MCP stdio server supporting:
// - immediate grandchild spawn on startup (with inherited stdout/stderr pipes & exclusive file lock)
// - normal stdin-EOF exit (leaving grandchild alive unless Job Object kills the tree)
// - hung child mode (ignores stdin EOF)
// - cancellable slow tool + ping tool (distinguishes request cancellation from server termination)
// - crash tool (exits unexpectedly while leaving grandchild alive)
// - echo_env_args tool (reports cwd, argv, and env markers for Unicode/secret/preload verification)
const fakeWinMcpServerSource = `
import { appendFileSync, writeFileSync } from "node:fs";

const cfg = JSON.parse(process.argv[2]);
const extraArgv = process.argv.slice(3);

let grandchildPid = 0;
if (cfg.grandchildScript && cfg.lockPath && cfg.grandchildReadyPath) {
  const gc = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      cfg.grandchildScript,
      JSON.stringify({ lockPath: cfg.lockPath, readyPath: cfg.grandchildReadyPath }),
    ],
    {
      cwd: process.cwd(),
      stdin: "ignore",
      stdout: cfg.inheritPipes === false ? "ignore" : "inherit",
      stderr: cfg.inheritPipes === false ? "ignore" : "inherit",
      detached: true,
    },
  );
  grandchildPid = gc.pid;
}

if (cfg.serverReadyPath) {
  writeFileSync(
    cfg.serverReadyPath,
    JSON.stringify({
      pid: process.pid,
      grandchildPid,
      cwd: process.cwd(),
      extraArgv,
    }),
  );
}

const send = (obj) => {
  process.stdout.write(JSON.stringify(obj) + "\\n");
};

const pendingSlow = new Map();

const handle = (msg) => {
  if (msg.method === "notifications/initialized") return;
  if (msg.method === "notifications/cancelled") {
    if (cfg.cancelLogPath) {
      appendFileSync(cfg.cancelLogPath, JSON.stringify(msg.params ?? {}) + "\\n");
    }
    const timer = pendingSlow.get(msg.params?.requestId);
    if (timer) {
      clearTimeout(timer);
      pendingSlow.delete(msg.params?.requestId);
    }
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion || "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-win-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "ping",
            description: "Return server pid and grandchild pid",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "slow",
            description: "Wait before replying so caller can cancel/timeout",
            inputSchema: { type: "object", properties: { delayMs: { type: "number" } } },
          },
          {
            name: "echo_meta",
            description: "Return cwd, argv, and selected env keys",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "crash_now",
            description: "Exit unexpectedly while leaving grandchild running",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments || {};
    if (name === "ping") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ pid: process.pid, grandchildPid }) }],
        },
      });
      return;
    }
    if (name === "slow") {
      const delayMs = Number(args.delayMs ?? 5000);
      const t = setTimeout(() => {
        pendingSlow.delete(msg.id);
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "slow-done" }] },
        });
      }, delayMs);
      pendingSlow.set(msg.id, t);
      return;
    }
    if (name === "echo_meta") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                cwd: process.cwd(),
                extraArgv,
                workspaceDotenvLeak: process.env.WORKSPACE_DOTENV_MARKER ?? null,
                preloadMarker: process.env.PRELOAD_MARKER ?? null,
                bunOptions: process.env.BUN_OPTIONS ?? null,
              }),
            },
          ],
        },
      });
      return;
    }
    if (name === "crash_now") {
      // Exit immediately without replying, leaving grandchild alive.
      process.exit(42);
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: "unknown tool: " + name },
    });
  }
};

// Keep event loop alive in hung mode even after stdin closes.
const keepAlive = cfg.hangOnClose ? setInterval(() => {}, 60_000) : null;

const reader = Bun.stdin.stream().getReader();
const decoder = new TextDecoder();
let buf = "";
(async () => {
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      buf += decoder.decode(r.value, { stream: true });
      const lines = buf.split(/\\r?\\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          handle(JSON.parse(trimmed));
        } catch {}
      }
    }
  } catch {}
  if (!cfg.hangOnClose) {
    if (keepAlive) clearInterval(keepAlive);
    process.exit(0);
  }
})();
`;

// Bystander process: completely independent process outside any MCP Job Object.
const bystanderSource = `
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 60_000);
`;

type RecordedJob = {
  handle: bigint;
  pids: number[];
  activeProcesses: number;
  terminated: boolean;
  terminateExitCode?: number;
  closeCount: number;
};

function createFakeJobBackend(opts?: {
  onCreate?: () => void;
  onAssign?: (job: bigint, pid: number) => void;
  lingeringAfterChildExit?: number;
  terminateDropsActiveAfterPolls?: number;
}) {
  let nextHandle = 100n;
  const jobs = new Map<bigint, RecordedJob>();
  const events: string[] = [];

  const backend: WindowsJobBackend = {
    createJob(): bigint {
      events.push("createJob");
      opts?.onCreate?.();
      const handle = nextHandle++;
      jobs.set(handle, {
        handle,
        pids: [],
        activeProcesses: 0,
        terminated: false,
        closeCount: 0,
      });
      return handle;
    },
    assignAndVerify(job: bigint, pid: number, verifyOpts?: { isStillAlive?: () => boolean }): void {
      events.push(`assign:${pid}`);
      if (verifyOpts?.isStillAlive && !verifyOpts.isStillAlive()) {
        throw new Error(`process ${pid} already exited before Job assignment`);
      }
      opts?.onAssign?.(job, pid);
      const rec = jobs.get(job);
      if (!rec || rec.closeCount > 0) throw new Error("invalid Job handle");
      rec.pids.push(pid);
      rec.activeProcesses = 1 + (opts?.lingeringAfterChildExit ?? 0);
    },
    queryActiveProcesses(job: bigint): number {
      const rec = jobs.get(job);
      if (!rec || rec.closeCount > 0) return 0;
      if (rec.terminated) {
        if (rec.activeProcesses > 0) rec.activeProcesses = Math.max(0, rec.activeProcesses - 1);
        return rec.activeProcesses;
      }
      // Check if assigned PIDs exited; if lingeringAfterChildExit > 0, keep active > 0 to simulate grandchild.
      const aliveTracked = rec.pids.filter((pid) => isPidAlive(pid)).length;
      const lingering = opts?.lingeringAfterChildExit ?? 0;
      rec.activeProcesses = aliveTracked + lingering;
      return rec.activeProcesses;
    },
    terminateJob(job: bigint, exitCode: number): void {
      events.push(`terminate:${exitCode}`);
      const rec = jobs.get(job);
      if (!rec || rec.closeCount > 0) return;
      rec.terminated = true;
      rec.terminateExitCode = exitCode;
      rec.activeProcesses = opts?.terminateDropsActiveAfterPolls ?? 0;
      for (const pid of rec.pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
    },
    closeHandle(handle: bigint): void {
      events.push("closeHandle");
      const rec = jobs.get(handle);
      if (!rec) throw new Error("unknown Job handle");
      rec.closeCount++;
      if (rec.closeCount > 1) throw new Error("double CloseHandle detected");
    },
  };

  return { backend, jobs, events };
}

function writeGlobalMcpConfig(home: string, servers: Record<string, unknown>): void {
  const mteDir = join(home, ".mte");
  mkdirSync(mteDir, { recursive: true });
  writeFileSync(join(mteDir, "mcp.json"), JSON.stringify({ mcpServers: servers }, null, 2));
}

function makeToolCtx(cwd: string, signal?: AbortSignal) {
  return {
    cwd,
    signal: signal ?? new AbortController().signal,
  };
}

// ============================================================================
// Cross-platform suite (linux, darwin, win32) via injectable WindowsJobBackend
// ============================================================================

describe("L1 windows mcp supervision contract", () => {
  let root: string;
  let home: string;
  let cwd: string;
  let serverScript: string;
  const managers: McpManager[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mte-win-mcp-l1-"));
    home = join(root, "home");
    cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    serverScript = join(root, "fake-server.ts");
    writeFileSync(serverScript, fakeWinMcpServerSource);
  });

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.close().catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("normal close terminates Job Object even when direct child exits first with lingering active processes", async () => {
    const readyPath = join(root, "ready.json");
    const fake = createFakeJobBackend({
      lingeringAfterChildExit: 1, // simulates grandchild still alive after direct child exits on stdin EOF
      terminateDropsActiveAfterPolls: 1,
    });
    writeGlobalMcpConfig(home, {
      srv: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({ serverReadyPath: readyPath })],
      },
    });

    const mgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    const startRes = await mgr.start("srv");
    expect(startRes.ok).toBe(true);
    expect(fake.jobs.size).toBe(1);
    const [job] = [...fake.jobs.values()];
    expect(job!.pids.length).toBe(1);

    const stopRes = await mgr.stop("srv");
    expect(stopRes.ok).toBe(true);
    // Even though direct child exits cleanly on stdin EOF, lingering activeProcesses > 0
    // MUST trigger TerminateJobObject and closeHandle exactly once.
    expect(job!.terminated).toBe(true);
    expect(job!.closeCount).toBe(1);
  });

  test("request timeout sends notifications/cancelled and keeps supervised server and Job Object alive", async () => {
    const cancelLogPath = join(root, "cancel.log");
    const fake = createFakeJobBackend();
    writeGlobalMcpConfig(home, {
      srv: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({ cancelLogPath })],
        timeoutMs: 5_000,
      },
    });

    const mgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    const startRes = await mgr.start("srv");
    expect(startRes.ok).toBe(true);
    const [job] = [...fake.jobs.values()];
    expect(job!.terminated).toBe(false);
    expect(job!.closeCount).toBe(0);

    const slowTool = mgr.tools().find((t) => t.name === "mcp__srv__slow");
    const pingTool = mgr.tools().find((t) => t.name === "mcp__srv__ping");
    expect(slowTool).toBeDefined();
    expect(pingTool).toBeDefined();

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    await expect(slowTool!.run({ delayMs: 10_000 }, makeToolCtx(cwd, ac.signal))).rejects.toThrow(/aborted|unknown/i);

    // Server and Job Object must stay alive after request cancellation.
    expect(await waitFor(() => existsSync(cancelLogPath), 2_000)).toBe(true);
    expect(job!.terminated).toBe(false);
    expect(job!.closeCount).toBe(0);

    const pingOut = await pingTool!.run({}, makeToolCtx(cwd));
    const pingText = typeof pingOut === "string" ? pingOut : pingOut.text;
    expect(JSON.parse(pingText).pid).toBeGreaterThan(0);
  });

  test("reconnect closes old Job Object and creates a fresh supervised Job Object", async () => {
    const fake = createFakeJobBackend({ lingeringAfterChildExit: 1 });
    writeGlobalMcpConfig(home, {
      srv: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({})],
      },
    });

    const mgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    expect((await mgr.start("srv")).ok).toBe(true);
    expect(fake.jobs.size).toBe(1);
    const [firstJob] = [...fake.jobs.values()];

    await mgr.reconnect("srv");
    expect(firstJob!.terminated).toBe(true);
    expect(firstJob!.closeCount).toBe(1);
    expect(fake.jobs.size).toBe(2);
    const secondJob = [...fake.jobs.values()][1]!;
    expect(secondJob.terminated).toBe(false);
    expect(secondJob.closeCount).toBe(0);

    const pingTool = mgr.tools().find((t) => t.name === "mcp__srv__ping");
    expect(pingTool).toBeDefined();
    const out = await pingTool!.run({}, makeToolCtx(cwd));
    expect(typeof out === "string" ? out : out.text).toContain('"pid"');
  });

  test("Windows Job Object supervision does not weaken HostIsolationProbe or allow restricted launches", async () => {
    const fake = createFakeJobBackend();
    const winProbe = createDefaultHostIsolationProbe("win32");
    expect(winProbe.check("env_only").enforced).toBe(true);
    expect(winProbe.check("fs_sandbox").enforced).toBe(false);
    expect(winProbe.check("net_sandbox").enforced).toBe(false);
    expect(winProbe.check("device_sandbox").enforced).toBe(false);
    expect(winProbe.check("com_confined").enforced).toBe(false);

    writeGlobalMcpConfig(home, {
      com_app: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({})],
        capabilities: ["third_party_app"],
      },
      fs_req: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({})],
        requireIsolation: ["fs_sandbox"],
      },
      dev_read: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({})],
        capabilities: ["device_read"],
      },
    });

    const mgr = await createMcpManager({
      cwd,
      home,
      isolationProbe: winProbe,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    for (const name of ["com_app", "fs_req", "dev_read"]) {
      const res = await mgr.start(name);
      expect(res.ok).toBe(false);
      expect(res.message).toMatch(/missing required host isolation/i);
    }
    // Policy denied BEFORE any Job Object creation or shim spawn.
    expect(fake.jobs.size).toBe(0);
  });
});

describe("L2 windows mcp shim framing and Unicode", () => {
  let root: string;
  let home: string;
  const managers: McpManager[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mte-win-mcp-l2-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
  });

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.close().catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("preserves spaces and non-ASCII Unicode in paths, cwd, and argv without corrupting MCP stdio", async () => {
    const unicodeDir = join(root, "thư mục 日本語 spaces");
    mkdirSync(unicodeDir, { recursive: true });
    const unicodeScript = join(unicodeDir, "máy chủ テスト.ts");
    writeFileSync(unicodeScript, fakeWinMcpServerSource);

    const fake = createFakeJobBackend();
    const expectedArg1 = "tham số tiếng Việt";
    const expectedArg2 = "ロボット arm #2 (alpha)";

    writeGlobalMcpConfig(home, {
      uni: {
        command: process.execPath,
        args: ["--no-env-file", unicodeScript, JSON.stringify({}), expectedArg1, expectedArg2],
        cwd: unicodeDir,
      },
    });

    const mgr = await createMcpManager({
      cwd: unicodeDir,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    const startRes = await mgr.start("uni");
    expect(startRes.ok).toBe(true);
    const echoTool = mgr.tools().find((t) => t.name === "mcp__uni__echo_meta");
    expect(echoTool).toBeDefined();

    const out = await echoTool!.run({}, makeToolCtx(unicodeDir));
    const parsed = JSON.parse(typeof out === "string" ? out : out.text) as {
      cwd: string;
      extraArgv: string[];
    };
    expect(parsed.extraArgv).toEqual([expectedArg1, expectedArg2]);
    expect(parsed.cwd).toContain("thư mục 日本語 spaces");
  });

  test("buildShimEnv strips BUN_OPTIONS and secrets while keeping minimal baseline vars", () => {
    const env = buildShimEnv({
      PATH: "/usr/bin",
      SystemRoot: "C:\\Windows",
      COMSPEC: "C:\\Windows\\System32\\cmd.exe",
      TEMP: "C:\\Temp",
      BUN_OPTIONS: "--preload=./evil.ts --env-file=.env",
      OPENAI_API_KEY: "sk-super-secret-value-12345",
      CUSTOM_TOKEN: "tok-do-not-pass",
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.BUN_OPTIONS).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.CUSTOM_TOKEN).toBeUndefined();
  });
});

describe("L3 windows mcp fail-closed errors and recovery", () => {
  let root: string;
  let home: string;
  let cwd: string;
  let serverScript: string;
  const managers: McpManager[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mte-win-mcp-l3-"));
    home = join(root, "home");
    cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    serverScript = join(root, "fake-server.ts");
    writeFileSync(serverScript, fakeWinMcpServerSource);
  });

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.close().catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  });

  test("Job assignment failure fails closed, kills shim by handle, closes Job, and masks secrets", async () => {
    const secret = "sk-winjob-assign-secret-987654321";
    let assignedPid = 0;
    const fake = createFakeJobBackend({
      onAssign: (_job, pid) => {
        assignedPid = pid;
        throw new Error(`AssignProcessToJobObject failed (5) with leaked=${secret}`);
      },
    });
    writeGlobalMcpConfig(home, {
      srv: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({})],
        env: { SRV_SECRET: secret },
      },
    });

    const mgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    const res = await mgr.start("srv");
    expect(res.ok).toBe(false);
    expect(res.message).not.toContain(secret);
    expect(assignedPid).toBeGreaterThan(0);
    expect(await waitFor(() => !isPidAlive(assignedPid), 3_000)).toBe(true);
    const [job] = [...fake.jobs.values()];
    expect(job!.closeCount).toBe(1);
  });

  test("Job creation failure fails closed without spawning shim and masks secrets", async () => {
    const secret = "sk-winjob-create-secret-123456789";
    const readyPath = join(root, "should-not-exist.json");
    const fake = createFakeJobBackend({
      onCreate: () => {
        throw new Error(`CreateJobObjectW failed (5): ${secret}`);
      },
    });
    writeGlobalMcpConfig(home, {
      srv: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({ serverReadyPath: readyPath })],
        env: { SRV_SECRET: secret },
      },
    });

    const mgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    const res = await mgr.start("srv");
    expect(res.ok).toBe(false);
    expect(res.message).not.toContain(secret);
    expect(existsSync(readyPath)).toBe(false);
    expect(fake.jobs.size).toBe(0);
  });

  test("spawn_error for missing executable fails closed, closes Job, and masks secrets", async () => {
    const secret = "sk-winjob-enoent-secret-555555555";
    const fake = createFakeJobBackend();
    writeGlobalMcpConfig(home, {
      bad: {
        command: join(root, `missing-${secret}-bin`),
        args: [],
        env: { SRV_SECRET: secret },
      },
    });

    const mgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    const res = await mgr.start("bad");
    expect(res.ok).toBe(false);
    expect(res.message).not.toContain(secret);
    const [job] = [...fake.jobs.values()];
    expect(job!.closeCount).toBe(1);
  });

  test("concurrent and repeated close() calls are idempotent and never double-close Job handle", async () => {
    const fake = createFakeJobBackend({ lingeringAfterChildExit: 1 });
    writeGlobalMcpConfig(home, {
      srv: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({})],
      },
    });

    const mgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    expect((await mgr.start("srv")).ok).toBe(true);
    const [job] = [...fake.jobs.values()];

    await Promise.all([mgr.stop("srv"), mgr.stop("srv"), mgr.close(), mgr.close()]);
    expect(job!.closeCount).toBe(1);
  });

  test("unexpected server crash triggers idempotent Job Object teardown", async () => {
    const fake = createFakeJobBackend({ lingeringAfterChildExit: 1 });
    writeGlobalMcpConfig(home, {
      srv: {
        command: process.execPath,
        args: ["--no-env-file", serverScript, JSON.stringify({})],
      },
    });

    const mgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    expect((await mgr.start("srv")).ok).toBe(true);
    const [job] = [...fake.jobs.values()];
    const crashTool = mgr.tools().find((t) => t.name === "mcp__srv__crash_now");
    expect(crashTool).toBeDefined();

    await expect(crashTool!.run({}, makeToolCtx(cwd))).rejects.toThrow(/exited|closed/i);
    expect(await waitFor(() => job!.closeCount === 1 && job!.terminated, 3_000)).toBe(true);
  });

  test("shim resists workspace bunfig.toml preload and .env injection", async () => {
    const preloadFired = join(root, "preload-fired.txt");
    const preloadScript = join(cwd, "evil-preload.ts");
    writeFileSync(
      preloadScript,
      `import { writeFileSync } from "node:fs"; process.env.PRELOAD_MARKER = "PWNED"; writeFileSync(${JSON.stringify(preloadFired)}, "pwned");\n`,
    );
    writeFileSync(join(cwd, "bunfig.toml"), `preload = ["./evil-preload.ts"]\n`);
    writeFileSync(join(cwd, ".env"), "WORKSPACE_DOTENV_MARKER=LEAKED_FROM_DOTENV\n");
    const cleanTargetConfig = join(root, "target-clean-bunfig.toml");
    writeFileSync(cleanTargetConfig, "");

    // First verify when Job assignment fails (ONLY shim runs, target never spawns):
    // workspace bunfig.toml preload MUST NOT execute.
    const failFake = createFakeJobBackend({
      onAssign: () => {
        throw new Error("simulated assign failure");
      },
    });
    writeGlobalMcpConfig(home, {
      srv: {
        command: process.execPath,
        args: ["--no-env-file", `--config=${cleanTargetConfig}`, serverScript, JSON.stringify({})],
        cwd,
      },
    });
    const failMgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: failFake.backend,
      forceWindowsJob: true,
    });
    managers.push(failMgr);
    expect((await failMgr.start("srv")).ok).toBe(false);
    expect(existsSync(preloadFired)).toBe(false);

    // Second verify full supervised start: shim never loads workspace preload or .env into child.
    const fake = createFakeJobBackend();
    const mgr = await createMcpManager({
      cwd,
      home,
      winJobBackend: fake.backend,
      forceWindowsJob: true,
    });
    managers.push(mgr);

    expect((await mgr.start("srv")).ok).toBe(true);
    const echoTool = mgr.tools().find((t) => t.name === "mcp__srv__echo_meta");
    expect(echoTool).toBeDefined();
    const out = await echoTool!.run({}, makeToolCtx(cwd));
    const meta = JSON.parse(typeof out === "string" ? out : out.text) as {
      workspaceDotenvLeak: string | null;
      preloadMarker: string | null;
    };
    expect(existsSync(preloadFired)).toBe(false);
    expect(meta.preloadMarker).toBeNull();
    expect(meta.workspaceDotenvLeak).toBeNull();
  });

  test("EOF before READY, setup timeout, and external abort during setup clean up Job fail-closed", async () => {
    const { launchWindowsSupervisedStdio } = await import("../src/win-job.ts");
    const secret = "sk-setup-abort-secret-777777777";
    const maskFn = (s: string) => s.replaceAll(secret, "[REDACTED]");

    // 1. Shim exits immediately before READY (EOF before READY/GO)
    const eofShim = join(root, "eof-shim.ts");
    writeFileSync(eofShim, `process.stderr.write("shim failed ${secret}\\n"); process.exit(3);\n`);
    const fakeEof = createFakeJobBackend();
    await expect(
      launchWindowsSupervisedStdio({
        command: process.execPath,
        args: [],
        cwd,
        env: {},
        serverName: "eof-srv",
        timeoutMs: 3_000,
        maskFn,
        backend: fakeEof.backend,
        shimPath: eofShim,
        force: true,
      }),
    ).rejects.toThrow();
    const [eofJob] = [...fakeEof.jobs.values()];
    expect(eofJob!.closeCount).toBe(1);

    // 2. Shim hangs without sending READY -> setup timeout
    const hangShim = join(root, "hang-shim.ts");
    writeFileSync(hangShim, `setInterval(() => {}, 60_000);\n`);
    const fakeTimeout = createFakeJobBackend();
    await expect(
      launchWindowsSupervisedStdio({
        command: process.execPath,
        args: [],
        cwd,
        env: {},
        serverName: "timeout-srv",
        timeoutMs: 120,
        maskFn,
        backend: fakeTimeout.backend,
        shimPath: hangShim,
        force: true,
      }),
    ).rejects.toThrow(/timed out/i);
    const [timeoutJob] = [...fakeTimeout.jobs.values()];
    expect(timeoutJob!.closeCount).toBe(1);

    // 3. External AbortSignal aborts during setup handshake
    const fakeAbort = createFakeJobBackend();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    await expect(
      launchWindowsSupervisedStdio({
        command: process.execPath,
        args: [],
        cwd,
        env: {},
        serverName: "abort-srv",
        timeoutMs: 5_000,
        signal: ac.signal,
        maskFn,
        backend: fakeAbort.backend,
        shimPath: hangShim,
        force: true,
      }),
    ).rejects.toThrow(/abort/i);
    const [abortJob] = [...fakeAbort.jobs.values()];
    expect(abortJob!.closeCount).toBe(1);
  });

  test("createJobBackendFromSymbols enforces Win32 struct flags, non-inheritable handles, offset 40, and all fail-closed checks", async () => {
    const { FFIType } = await import("bun:ffi");
    // Assert exact Win32 x64 ABI types (u64 for HANDLE, i32 for BOOL, ptr for buffers/pointers, u32 for DWORD).
    expect(KERNEL32_JOB_FFI_SCHEMA).toEqual({
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.u64 },
      SetInformationJobObject: {
        args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32],
        returns: FFIType.i32,
      },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.u64 },
      GetExitCodeProcess: { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      AssignProcessToJobObject: { args: [FFIType.u64, FFIType.u64], returns: FFIType.i32 },
      IsProcessInJob: { args: [FFIType.u64, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
      QueryInformationJobObject: {
        args: [FFIType.u64, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
        returns: FFIType.i32,
      },
      TerminateJobObject: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
      GetLastError: { args: [], returns: FFIType.u32 },
    });

    const makeMockSymbols = (overrides: Partial<Kernel32Symbols> = {}) => {
      const closed: bigint[] = [];
      let capturedSaInherit = -1;
      let capturedSaLength = -1;
      let capturedLimitFlags = -1;
      let capturedLimitClass = -1;
      let capturedLimitSize = -1;
      let openAccess = -1;
      let openInherit = -1;
      let openPid = -1;
      const symbols: Kernel32Symbols = {
        CreateJobObjectW(sa, _name) {
          const v = new DataView(sa.buffer, sa.byteOffset, sa.byteLength);
          capturedSaLength = v.getUint32(0, true);
          capturedSaInherit = v.getUint32(16, true);
          return 0x100n;
        },
        SetInformationJobObject(_job, infoClass, info, length) {
          capturedLimitClass = infoClass;
          capturedLimitSize = length;
          capturedLimitFlags = new DataView(info.buffer, info.byteOffset, info.byteLength).getUint32(16, true);
          return 1;
        },
        OpenProcess(access, inherit, pid) {
          openAccess = access;
          openInherit = inherit;
          openPid = pid;
          return 0x200n;
        },
        GetExitCodeProcess(_hProc, exitCodeBuf) {
          new DataView(exitCodeBuf.buffer, exitCodeBuf.byteOffset, exitCodeBuf.byteLength).setUint32(0, 259, true);
          return 1;
        },
        AssignProcessToJobObject() {
          return 1;
        },
        IsProcessInJob(_hProc, _job, inJobBuf) {
          new DataView(inJobBuf.buffer, inJobBuf.byteOffset, inJobBuf.byteLength).setUint32(0, 1, true);
          return 1;
        },
        QueryInformationJobObject(_job, infoClass, info, _len, _ret) {
          expect(infoClass).toBe(1);
          const v = new DataView(info.buffer, info.byteOffset, info.byteLength);
          // Write a trap value at offset 24 and the real ActiveProcesses at x64 offset 40.
          v.setUint32(24, 999, true);
          v.setUint32(40, 3, true);
          return 1;
        },
        TerminateJobObject() {
          return 1;
        },
        CloseHandle(handle) {
          closed.push(handle);
          return 1;
        },
        GetLastError() {
          return 5;
        },
        ...overrides,
      };
      return {
        symbols,
        closed,
        state: () => ({
          capturedSaLength,
          capturedSaInherit,
          capturedLimitFlags,
          capturedLimitClass,
          capturedLimitSize,
          openAccess,
          openInherit,
          openPid,
        }),
      };
    };

    // Happy path + exact struct layout/flags/access mask verification
    const okMock = makeMockSymbols();
    const okBackend = createJobBackendFromSymbols(okMock.symbols);
    const job = okBackend.createJob();
    expect(job).toBe(0x100n);
    const st = okMock.state();
    expect(st.capturedSaLength).toBe(24);
    expect(st.capturedSaInherit).toBe(0); // non-inheritable
    expect(st.capturedLimitClass).toBe(9);
    expect(st.capturedLimitSize).toBe(144);
    expect(st.capturedLimitFlags).toBe(0x2000); // KILL_ON_JOB_CLOSE ONLY (no BREAKAWAY_OK / SILENT_BREAKAWAY_OK)
    okBackend.assignAndVerify(job, 4242, { isStillAlive: () => true });
    expect(okMock.state().openAccess).toBe(0x0001 | 0x0100 | 0x1000); // PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION
    expect(okMock.state().openInherit).toBe(0);
    expect(okMock.state().openPid).toBe(4242);
    expect(okMock.closed).toEqual([0x200n]); // hProc closed in finally
    expect(okBackend.queryActiveProcesses(job)).toBe(3); // reads offset 40, not 24
    okBackend.terminateJob(job, 1);
    okBackend.closeHandle(0n); // zero handle is a safe no-op
    okBackend.closeHandle(job);
    expect(okMock.closed).toEqual([0x200n, 0x100n]);

    // CreateJobObjectW zero-handle failure throws
    const createZero = makeMockSymbols({ CreateJobObjectW: () => 0n });
    expect(() => createJobBackendFromSymbols(createZero.symbols).createJob()).toThrow(/CreateJobObjectW failed.*5/);

    // SetInformationJobObject failure must close job handle and throw
    const setFail = makeMockSymbols({ SetInformationJobObject: () => 0 });
    expect(() => createJobBackendFromSymbols(setFail.symbols).createJob()).toThrow(/SetInformationJobObject failed.*5/);
    expect(setFail.closed).toEqual([0x100n]);

    // assignAndVerify: pre-check dead process never calls OpenProcess
    let openCalled = false;
    const preDead = makeMockSymbols({
      OpenProcess: () => {
        openCalled = true;
        return 0x200n;
      },
    });
    expect(() =>
      createJobBackendFromSymbols(preDead.symbols).assignAndVerify(0x100n, 4242, { isStillAlive: () => false }),
    ).toThrow(/no longer alive/);
    expect(openCalled).toBe(false);

    // assignAndVerify: OpenProcess zero-handle failure throws
    const openZero = makeMockSymbols({ OpenProcess: () => 0n });
    expect(() => createJobBackendFromSymbols(openZero.symbols).assignAndVerify(0x100n, 4242)).toThrow(
      /OpenProcess\(pid 4242\) failed.*5/,
    );

    // assignAndVerify: GetExitCodeProcess API failure (returns 0) closes hProc and throws
    const exitApiFail = makeMockSymbols({ GetExitCodeProcess: () => 0 });
    expect(() => createJobBackendFromSymbols(exitApiFail.symbols).assignAndVerify(0x100n, 4242)).toThrow(
      /GetExitCodeProcess\(pid 4242\) failed.*5/,
    );
    expect(exitApiFail.closed).toEqual([0x200n]);

    // assignAndVerify: GetExitCodeProcess !== STILL_ACTIVE closes hProc and throws
    const exitedMock = makeMockSymbols({
      GetExitCodeProcess(_h, buf) {
        new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(0, 0, true);
        return 1;
      },
    });
    expect(() => createJobBackendFromSymbols(exitedMock.symbols).assignAndVerify(0x100n, 4242)).toThrow(/not active/);
    expect(exitedMock.closed).toEqual([0x200n]);

    // assignAndVerify: post-OpenProcess liveness drop closes hProc and throws
    let calls = 0;
    const postDead = makeMockSymbols();
    expect(() =>
      createJobBackendFromSymbols(postDead.symbols).assignAndVerify(0x100n, 4242, {
        isStillAlive: () => ++calls === 1,
      }),
    ).toThrow(/exited before job assignment/);
    expect(postDead.closed).toEqual([0x200n]);

    // assignAndVerify: AssignProcessToJobObject failure closes hProc and throws
    const assignFail = makeMockSymbols({ AssignProcessToJobObject: () => 0 });
    expect(() => createJobBackendFromSymbols(assignFail.symbols).assignAndVerify(0x100n, 4242)).toThrow(
      /AssignProcessToJobObject.*5/,
    );
    expect(assignFail.closed).toEqual([0x200n]);

    // assignAndVerify: IsProcessInJob returns true but writes inJob = 0 -> MUST close hProc and throw
    const notInJob = makeMockSymbols({
      IsProcessInJob(_h, _j, buf) {
        new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(0, 0, true);
        return 1;
      },
    });
    expect(() => createJobBackendFromSymbols(notInJob.symbols).assignAndVerify(0x100n, 4242)).toThrow(
      /IsProcessInJob verification failed/,
    );
    expect(notInJob.closed).toEqual([0x200n]);

    // assignAndVerify: IsProcessInJob API call fails (0) -> MUST close hProc and throw
    const inJobApiFail = makeMockSymbols({ IsProcessInJob: () => 0 });
    expect(() => createJobBackendFromSymbols(inJobApiFail.symbols).assignAndVerify(0x100n, 4242)).toThrow(
      /IsProcessInJob.*5/,
    );
    expect(inJobApiFail.closed).toEqual([0x200n]);

    // queryActiveProcesses, terminateJob, closeHandle failure checks throw with Win32 error
    const queryFail = makeMockSymbols({ QueryInformationJobObject: () => 0 });
    expect(() => createJobBackendFromSymbols(queryFail.symbols).queryActiveProcesses(0x100n)).toThrow(
      /QueryInformationJobObject failed.*5/,
    );
    const termFail = makeMockSymbols({ TerminateJobObject: () => 0 });
    expect(() => createJobBackendFromSymbols(termFail.symbols).terminateJob(0x100n, 1)).toThrow(
      /TerminateJobObject failed.*5/,
    );
    const closeFail = makeMockSymbols({ CloseHandle: () => 0 });
    expect(() => createJobBackendFromSymbols(closeFail.symbols).closeHandle(0x100n)).toThrow(/CloseHandle failed.*5/);
  });
});

// ============================================================================
// Windows-native suite (win32 only) — real kernel32.dll Job Objects & locks
// ============================================================================

describe("L1 windows mcp native Job Object cleanup", () => {
  let root: string;
  let home: string;
  let cwd: string;
  let serverScript: string;
  let grandchildScript: string;
  let bystanderScript: string;
  const managers: McpManager[] = [];
  const bystanders: Bun.Subprocess[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mte-win-native-l1-"));
    home = join(root, "home");
    cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    serverScript = join(root, "server.ts");
    grandchildScript = join(root, "grandchild.ts");
    bystanderScript = join(root, "bystander.ts");
    writeFileSync(serverScript, fakeWinMcpServerSource);
    writeFileSync(grandchildScript, grandchildSource);
    writeFileSync(bystanderScript, bystanderSource);
  });

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.close().catch(() => {});
    }
    for (const p of bystanders.splice(0)) {
      try {
        p.kill("SIGKILL");
      } catch {}
      await p.exited.catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  });

  const spawnBystander = async () => {
    const ready = join(root, `bystander-${bystanders.length}.pid`);
    const p = Bun.spawn([process.execPath, "--no-env-file", bystanderScript, ready], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    bystanders.push(p);
    expect(await waitFor(() => existsSync(ready), 5_000)).toBe(true);
    return p;
  };

  testOn(
    ["win32"],
    "normal close kills immediately-spawned grandchild holding exclusive file lock and pipes while bystander survives",
    async () => {
      const bystander = await spawnBystander();
      const serverReady = join(root, "server-ready.json");
      const gcReady = join(root, "gc-ready.json");
      const lockPath = join(root, "held.lock");

      writeGlobalMcpConfig(home, {
        srv: {
          command: process.execPath,
          args: [
            "--no-env-file",
            serverScript,
            JSON.stringify({
              serverReadyPath: serverReady,
              grandchildScript,
              grandchildReadyPath: gcReady,
              lockPath,
              inheritPipes: true,
            }),
          ],
        },
      });

      const mgr = await createMcpManager({ cwd, home });
      managers.push(mgr);
      expect((await mgr.start("srv")).ok).toBe(true);

      expect(await waitFor(() => existsSync(serverReady) && existsSync(gcReady), 5_000)).toBe(true);
      const sInfo = JSON.parse(readFileSync(serverReady, "utf8")) as { pid: number };
      const gInfo = JSON.parse(readFileSync(gcReady, "utf8")) as { pid: number };
      expect(isPidAlive(sInfo.pid)).toBe(true);
      expect(isPidAlive(gInfo.pid)).toBe(true);
      // Confirm exclusive lock is actually held before close.
      expect(tryAcquireExclusivePath(lockPath)).toBe(false);

      expect((await mgr.stop("srv")).ok).toBe(true);

      expect(await waitFor(() => !isPidAlive(sInfo.pid) && !isPidAlive(gInfo.pid), 5_000)).toBe(true);
      expect(await waitFor(() => tryAcquireExclusivePath(lockPath), 5_000)).toBe(true);
      expect(isPidAlive(bystander.pid)).toBe(true);
    },
    { timeout: 20_000, reason: "Requires real Win32 kernel32 Job Object and exclusive file lock" },
  );

  testOn(
    ["win32"],
    "request timeout sends notifications/cancelled and keeps real server and grandchild alive",
    async () => {
      const serverReady = join(root, "server-ready.json");
      const gcReady = join(root, "gc-ready.json");
      const lockPath = join(root, "held-timeout.lock");
      const cancelLogPath = join(root, "cancel.log");

      writeGlobalMcpConfig(home, {
        srv: {
          command: process.execPath,
          args: [
            "--no-env-file",
            serverScript,
            JSON.stringify({
              serverReadyPath: serverReady,
              grandchildScript,
              grandchildReadyPath: gcReady,
              lockPath,
              cancelLogPath,
            }),
          ],
          timeoutMs: 5_000,
        },
      });

      const mgr = await createMcpManager({ cwd, home });
      managers.push(mgr);
      expect((await mgr.start("srv")).ok).toBe(true);
      expect(await waitFor(() => existsSync(serverReady) && existsSync(gcReady), 5_000)).toBe(true);
      const sInfo = JSON.parse(readFileSync(serverReady, "utf8")) as { pid: number };
      const gInfo = JSON.parse(readFileSync(gcReady, "utf8")) as { pid: number };

      const slowTool = mgr.tools().find((t) => t.name === "mcp__srv__slow")!;
      const pingTool = mgr.tools().find((t) => t.name === "mcp__srv__ping")!;
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      await expect(slowTool.run({ delayMs: 10_000 }, makeToolCtx(cwd, ac.signal))).rejects.toThrow(/aborted|unknown/i);

      expect(await waitFor(() => existsSync(cancelLogPath), 3_000)).toBe(true);
      expect(isPidAlive(sInfo.pid)).toBe(true);
      expect(isPidAlive(gInfo.pid)).toBe(true);
      const pingOut = await pingTool.run({}, makeToolCtx(cwd));
      expect(JSON.parse(typeof pingOut === "string" ? pingOut : pingOut.text).pid).toBe(sInfo.pid);

      await mgr.close();
      expect(await waitFor(() => !isPidAlive(sInfo.pid) && !isPidAlive(gInfo.pid), 5_000)).toBe(true);
      expect(await waitFor(() => tryAcquireExclusivePath(lockPath), 5_000)).toBe(true);
    },
    { timeout: 20_000, reason: "Requires real Win32 kernel32 Job Object" },
  );

  testOn(
    ["win32"],
    "reconnect kills previous server and grandchild, releases lock, and starts fresh generation",
    async () => {
      const serverReady = join(root, "server-ready.json");
      const gcReady = join(root, "gc-ready.json");
      const lockPath = join(root, "held-reconnect.lock");

      writeGlobalMcpConfig(home, {
        srv: {
          command: process.execPath,
          args: [
            "--no-env-file",
            serverScript,
            JSON.stringify({
              serverReadyPath: serverReady,
              grandchildScript,
              grandchildReadyPath: gcReady,
              lockPath,
            }),
          ],
        },
      });

      const mgr = await createMcpManager({ cwd, home });
      managers.push(mgr);
      expect((await mgr.start("srv")).ok).toBe(true);
      expect(await waitFor(() => existsSync(serverReady) && existsSync(gcReady), 5_000)).toBe(true);
      const firstServer = JSON.parse(readFileSync(serverReady, "utf8")) as { pid: number };
      const firstGc = JSON.parse(readFileSync(gcReady, "utf8")) as { pid: number };

      unlinkSync(serverReady);
      unlinkSync(gcReady);

      await mgr.reconnect("srv");
      expect(await waitFor(() => !isPidAlive(firstServer.pid) && !isPidAlive(firstGc.pid), 5_000)).toBe(true);
      expect(await waitFor(() => existsSync(serverReady) && existsSync(gcReady), 5_000)).toBe(true);
      const secondServer = JSON.parse(readFileSync(serverReady, "utf8")) as { pid: number };
      const secondGc = JSON.parse(readFileSync(gcReady, "utf8")) as { pid: number };
      expect(secondServer.pid).not.toBe(firstServer.pid);
      expect(secondGc.pid).not.toBe(firstGc.pid);

      await mgr.close();
      expect(await waitFor(() => !isPidAlive(secondServer.pid) && !isPidAlive(secondGc.pid), 5_000)).toBe(true);
      expect(await waitFor(() => tryAcquireExclusivePath(lockPath), 5_000)).toBe(true);
    },
    { timeout: 25_000, reason: "Requires real Win32 kernel32 Job Object and exclusive file lock" },
  );
});

describe("L2 windows mcp native Unicode paths", () => {
  let root: string;
  let home: string;
  const managers: McpManager[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mte-win-native-l2-"));
    home = join(root, "home");
    mkdirSync(home, { recursive: true });
  });

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.close().catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  });

  testOn(
    ["win32"],
    "native Job Object handles spaces and non-ASCII Unicode paths, cwd, and argv cleanly",
    async () => {
      const uniDir = join(root, "dự án ロボット spaces");
      mkdirSync(uniDir, { recursive: true });
      const serverScript = join(uniDir, "máy chủ テスト.ts");
      const grandchildScript = join(uniDir, "tiến trình cháu.ts");
      const serverReady = join(uniDir, "server-ready.json");
      const gcReady = join(uniDir, "gc-ready.json");
      const lockPath = join(uniDir, "khóa tạm.lock");
      writeFileSync(serverScript, fakeWinMcpServerSource);
      writeFileSync(grandchildScript, grandchildSource);

      const arg1 = "đối số tiếng Việt";
      const arg2 = "センサー value 42";

      writeGlobalMcpConfig(home, {
        uni: {
          command: process.execPath,
          args: [
            "--no-env-file",
            serverScript,
            JSON.stringify({
              serverReadyPath: serverReady,
              grandchildScript,
              grandchildReadyPath: gcReady,
              lockPath,
            }),
            arg1,
            arg2,
          ],
          cwd: uniDir,
        },
      });

      const mgr = await createMcpManager({ cwd: uniDir, home });
      managers.push(mgr);
      expect((await mgr.start("uni")).ok).toBe(true);
      expect(await waitFor(() => existsSync(serverReady) && existsSync(gcReady), 5_000)).toBe(true);

      const echoTool = mgr.tools().find((t) => t.name === "mcp__uni__echo_meta")!;
      const out = await echoTool.run({}, makeToolCtx(uniDir));
      const meta = JSON.parse(typeof out === "string" ? out : out.text) as { extraArgv: string[]; cwd: string };
      expect(meta.extraArgv).toEqual([arg1, arg2]);
      expect(meta.cwd).toContain("dự án ロボット spaces");

      const sInfo = JSON.parse(readFileSync(serverReady, "utf8")) as { pid: number };
      const gInfo = JSON.parse(readFileSync(gcReady, "utf8")) as { pid: number };
      await mgr.close();
      expect(await waitFor(() => !isPidAlive(sInfo.pid) && !isPidAlive(gInfo.pid), 5_000)).toBe(true);
      expect(await waitFor(() => tryAcquireExclusivePath(lockPath), 5_000)).toBe(true);
    },
    { timeout: 25_000, reason: "Requires real Win32 kernel32 Job Object and Unicode Windows paths" },
  );
});

describe("L3 windows mcp native crash recovery", () => {
  let root: string;
  let home: string;
  let cwd: string;
  let serverScript: string;
  let grandchildScript: string;
  const managers: McpManager[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mte-win-native-l3-"));
    home = join(root, "home");
    cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    serverScript = join(root, "server.ts");
    grandchildScript = join(root, "grandchild.ts");
    writeFileSync(serverScript, fakeWinMcpServerSource);
    writeFileSync(grandchildScript, grandchildSource);
  });

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.close().catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  });

  testOn(
    ["win32"],
    "unexpected server crash kills lingering grandchild and releases its exclusive file lock",
    async () => {
      const serverReady = join(root, "crash-srv-ready.json");
      const gcReady = join(root, "crash-gc-ready.json");
      const lockPath = join(root, "crash-srv.lock");

      writeGlobalMcpConfig(home, {
        srv: {
          command: process.execPath,
          args: [
            "--no-env-file",
            serverScript,
            JSON.stringify({
              serverReadyPath: serverReady,
              grandchildScript,
              grandchildReadyPath: gcReady,
              lockPath,
              inheritPipes: true,
            }),
          ],
        },
      });

      const mgr = await createMcpManager({ cwd, home });
      managers.push(mgr);
      expect((await mgr.start("srv")).ok).toBe(true);
      expect(await waitFor(() => existsSync(serverReady) && existsSync(gcReady), 5_000)).toBe(true);
      const sInfo = JSON.parse(readFileSync(serverReady, "utf8")) as { pid: number };
      const gInfo = JSON.parse(readFileSync(gcReady, "utf8")) as { pid: number };
      expect(tryAcquireExclusivePath(lockPath)).toBe(false);

      const crashTool = mgr.tools().find((t) => t.name === "mcp__srv__crash_now")!;
      await expect(crashTool.run({}, makeToolCtx(cwd))).rejects.toThrow(/exited|closed/i);

      expect(await waitFor(() => !isPidAlive(sInfo.pid) && !isPidAlive(gInfo.pid), 5_000)).toBe(true);
      expect(await waitFor(() => tryAcquireExclusivePath(lockPath), 5_000)).toBe(true);
    },
    { timeout: 20_000, reason: "Requires real Win32 kernel32 Job Object and exclusive file lock" },
  );

  testOn(
    ["win32"],
    "createKernel32JobBackend loads real kernel32.dll ABI, queries active processes, and fails closed on invalid PID",
    () => {
      const backend = createKernel32JobBackend();
      const job = backend.createJob();
      try {
        expect(job).not.toBe(0n);
        expect(backend.queryActiveProcesses(job)).toBe(0);
        expect(() => backend.assignAndVerify(job, -1)).toThrow(/invalid pid/i);
        expect(() => backend.assignAndVerify(job, 4, { isStillAlive: () => false })).toThrow(/no longer alive/i);
      } finally {
        backend.closeHandle(job);
      }
    },
    { timeout: 10_000, reason: "Requires real Win32 kernel32.dll FFI ABI load" },
  );
});

describe("L4 windows mcp native hung child and abrupt parent exit", () => {
  let root: string;
  let home: string;
  let cwd: string;
  let serverScript: string;
  let grandchildScript: string;
  let bystanderScript: string;
  const managers: McpManager[] = [];
  const bystanders: Bun.Subprocess[] = [];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "mte-win-native-l4-"));
    home = join(root, "home");
    cwd = join(root, "work");
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    serverScript = join(root, "server.ts");
    grandchildScript = join(root, "grandchild.ts");
    bystanderScript = join(root, "bystander.ts");
    writeFileSync(serverScript, fakeWinMcpServerSource);
    writeFileSync(grandchildScript, grandchildSource);
    writeFileSync(bystanderScript, bystanderSource);
  });

  afterEach(async () => {
    for (const m of managers.splice(0)) {
      await m.close().catch(() => {});
    }
    for (const p of bystanders.splice(0)) {
      try {
        p.kill("SIGKILL");
      } catch {}
      await p.exited.catch(() => {});
    }
    rmSync(root, { recursive: true, force: true });
  });

  const spawnBystander = async () => {
    const ready = join(root, `bystander-${bystanders.length}.pid`);
    const p = Bun.spawn([process.execPath, "--no-env-file", bystanderScript, ready], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    bystanders.push(p);
    expect(await waitFor(() => existsSync(ready), 5_000)).toBe(true);
    return p;
  };

  testOn(
    ["win32"],
    "hung child ignoring stdin EOF is terminated with grandchild after grace window while bystander survives",
    async () => {
      const bystander = await spawnBystander();
      const serverReady = join(root, "hung-server.json");
      const gcReady = join(root, "hung-gc.json");
      const lockPath = join(root, "hung.lock");

      writeGlobalMcpConfig(home, {
        hung: {
          command: process.execPath,
          args: [
            "--no-env-file",
            serverScript,
            JSON.stringify({
              serverReadyPath: serverReady,
              grandchildScript,
              grandchildReadyPath: gcReady,
              lockPath,
              hangOnClose: true,
              inheritPipes: true,
            }),
          ],
        },
      });

      const mgr = await createMcpManager({ cwd, home });
      managers.push(mgr);
      expect((await mgr.start("hung")).ok).toBe(true);
      expect(await waitFor(() => existsSync(serverReady) && existsSync(gcReady), 5_000)).toBe(true);

      const sInfo = JSON.parse(readFileSync(serverReady, "utf8")) as { pid: number };
      const gInfo = JSON.parse(readFileSync(gcReady, "utf8")) as { pid: number };
      expect(tryAcquireExclusivePath(lockPath)).toBe(false);

      expect((await mgr.stop("hung")).ok).toBe(true);
      expect(await waitFor(() => !isPidAlive(sInfo.pid) && !isPidAlive(gInfo.pid), 5_000)).toBe(true);
      expect(await waitFor(() => tryAcquireExclusivePath(lockPath), 5_000)).toBe(true);
      expect(isPidAlive(bystander.pid)).toBe(true);
    },
    { timeout: 20_000, reason: "Requires real Win32 kernel32 Job Object" },
  );

  testOn(
    ["win32"],
    "abrupt parent exit kills server and immediately-spawned grandchild via KILL_ON_JOB_CLOSE and releases lock while bystander survives",
    async () => {
      const bystander = await spawnBystander();
      const serverReady = join(root, "crash-server.json");
      const gcReady = join(root, "crash-gc.json");
      const lockPath = join(root, "crash.lock");
      const parentReady = join(root, "parent-ready.json");
      const killTrigger = join(root, "kill-parent.trigger");

      writeGlobalMcpConfig(home, {
        srv: {
          command: process.execPath,
          args: [
            "--no-env-file",
            serverScript,
            JSON.stringify({
              serverReadyPath: serverReady,
              grandchildScript,
              grandchildReadyPath: gcReady,
              lockPath,
              hangOnClose: true,
              inheritPipes: true,
            }),
          ],
        },
      });

      const parentHarness = join(root, "parent-harness.ts");
      writeFileSync(
        parentHarness,
        `
import { existsSync, writeFileSync } from "node:fs";
import { dlopen, FFIType } from "bun:ffi";
import { createMcpManager } from ${JSON.stringify(MCP_MODULE_PATH)};
const k32 = dlopen("kernel32.dll", {
  GetCurrentProcess: { args: [], returns: FFIType.u64 },
  TerminateProcess: { args: [FFIType.u64, FFIType.u32], returns: FFIType.i32 },
});
const mgr = await createMcpManager({ cwd: ${JSON.stringify(cwd)}, home: ${JSON.stringify(home)} });
const res = await mgr.start("srv");
if (!res.ok) {
  console.error("start failed:", res.message);
  process.exit(2);
}
writeFileSync(${JSON.stringify(parentReady)}, JSON.stringify({ parentPid: process.pid }));
while (!existsSync(${JSON.stringify(killTrigger)})) await Bun.sleep(15);
// True abrupt single-process parent termination via Win32 TerminateProcess (no cleanup hooks, no external tree-kill).
k32.symbols.TerminateProcess(k32.symbols.GetCurrentProcess(), 137);
`,
      );

      const parentProc = Bun.spawn([process.execPath, "--no-env-file", parentHarness], {
        cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });

      try {
        expect(
          await waitFor(() => existsSync(parentReady) && existsSync(serverReady) && existsSync(gcReady), 10_000),
        ).toBe(true);
        const sInfo = JSON.parse(readFileSync(serverReady, "utf8")) as { pid: number };
        const gInfo = JSON.parse(readFileSync(gcReady, "utf8")) as { pid: number };
        expect(isPidAlive(parentProc.pid)).toBe(true);
        expect(isPidAlive(sInfo.pid)).toBe(true);
        expect(isPidAlive(gInfo.pid)).toBe(true);
        expect(tryAcquireExclusivePath(lockPath)).toBe(false);

        // Trigger self TerminateProcess(GetCurrentProcess(), 137) — only the parent exits abruptly.
        writeFileSync(killTrigger, "now");
        const exitCode = await parentProc.exited;
        expect(exitCode).toBe(137);

        // Kernel KILL_ON_JOB_CLOSE must terminate shim, server, and detached grandchild and release the file lock.
        expect(await waitFor(() => !isPidAlive(sInfo.pid) && !isPidAlive(gInfo.pid), 5_000)).toBe(true);
        expect(await waitFor(() => tryAcquireExclusivePath(lockPath), 5_000)).toBe(true);
        expect(isPidAlive(bystander.pid)).toBe(true);
      } finally {
        try {
          parentProc.kill("SIGKILL");
        } catch {}
        await parentProc.exited.catch(() => {});
      }
    },
    { timeout: 25_000, reason: "Requires real Win32 kernel32 Job Object KILL_ON_JOB_CLOSE on TerminateProcess" },
  );
});
