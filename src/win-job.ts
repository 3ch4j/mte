// Leaf module: Windows Job Object process-tree supervision for stdio MCP servers (#100).
// Implements the Win32 kernel32 FFI backend and a trusted Bun trampoline shim launcher.
import { dlopen, FFIType } from "bun:ffi";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnExactEnv } from "./tools/guard.ts";

export type WindowsJobHandle = {
  activeProcesses(): number;
  terminate(exitCode?: number): void;
  close(opts?: { waitMs?: number }): Promise<void>;
  closeSync(): void;
  readonly closed: boolean;
};

export type WindowsJobBackend = {
  createJob(): bigint;
  assignAndVerify(job: bigint, pid: number, opts?: { isStillAlive?: () => boolean }): void;
  queryActiveProcesses(job: bigint): number;
  terminateJob(job: bigint, exitCode: number): void;
  closeHandle(handle: bigint): void;
};

export type WindowsSupervisedSpawnOpts = {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  serverName: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maskFn?: (text: string) => string;
  backend?: WindowsJobBackend;
  shimPath?: string;
  bunPath?: string;
  force?: boolean;
};

export type WindowsSupervisedProcess = {
  proc: Bun.PipedSubprocess;
  job: WindowsJobHandle;
  closeTree(opts?: { graceMs?: number; terminateWaitMs?: number }): Promise<void>;
};

// ---------- Win32 constants ----------

const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const STILL_ACTIVE = 259;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS = 1;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
// x64 sizeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION), with LimitFlags at offset 16.
const EXTENDED_LIMIT_INFO_SIZE = 144;
const LIMIT_FLAGS_OFFSET = 16;
// x64 sizeof(JOBOBJECT_BASIC_ACCOUNTING_INFORMATION), with ActiveProcesses at offset 40.
const BASIC_ACCOUNTING_INFO_SIZE = 48;
const ACTIVE_PROCESSES_OFFSET = 40;
const SECURITY_ATTRIBUTES_SIZE = 24;
const SECURITY_ATTRIBUTES_INHERIT_OFFSET = 16;

// ---------- kernel32 FFI backend ----------

export type Kernel32Symbols = {
  CreateJobObjectW(sa: Uint8Array, name: null): bigint;
  SetInformationJobObject(job: bigint, infoClass: number, info: Uint8Array, length: number): number;
  OpenProcess(access: number, inherit: number, pid: number): bigint;
  GetExitCodeProcess(processHandle: bigint, exitCode: Uint8Array): number;
  AssignProcessToJobObject(job: bigint, processHandle: bigint): number;
  IsProcessInJob(processHandle: bigint, job: bigint, inJob: Uint8Array): number;
  QueryInformationJobObject(
    job: bigint,
    infoClass: number,
    info: Uint8Array,
    length: number,
    returnLength: null,
  ): number;
  TerminateJobObject(job: bigint, exitCode: number): number;
  CloseHandle(handle: bigint): number;
  GetLastError(): number;
};

export const KERNEL32_JOB_FFI_SCHEMA = {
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
} as const;

let kernel32Symbols: Kernel32Symbols | undefined;

function getKernel32Symbols(): Kernel32Symbols {
  if (process.platform !== "win32") {
    throw new Error("Windows Job Object backend is only available on win32");
  }
  if (kernel32Symbols) return kernel32Symbols;
  const lib = dlopen("kernel32.dll", KERNEL32_JOB_FFI_SCHEMA);
  const symbols = lib.symbols as unknown as Kernel32Symbols;
  kernel32Symbols = symbols;
  return symbols;
}

function toHandle(value: bigint | number | null): bigint {
  if (value === null) return 0n;
  if (typeof value === "bigint") return value;
  return BigInt(value);
}

function lastError(symbols: Kernel32Symbols): number {
  return symbols.GetLastError() >>> 0;
}

function win32Failure(api: string, code: number): Error {
  return new Error(`${api} failed (Win32 error ${code})`);
}

function closeHandleRaw(symbols: Kernel32Symbols, handle: bigint): boolean {
  if (handle === 0n) return true;
  return symbols.CloseHandle(handle) !== 0;
}

export function createJobBackendFromSymbols(symbols: Kernel32Symbols): WindowsJobBackend {
  const createJob = (): bigint => {
    const sa = new Uint8Array(SECURITY_ATTRIBUTES_SIZE);
    const saView = new DataView(sa.buffer);
    saView.setUint32(0, SECURITY_ATTRIBUTES_SIZE, true); // nLength
    // bInheritHandle = 0 (offset 16 on x64; the rest stays zeroed).
    saView.setUint32(SECURITY_ATTRIBUTES_INHERIT_OFFSET, 0, true);
    const job = toHandle(symbols.CreateJobObjectW(sa, null));
    if (job === 0n) {
      throw win32Failure("CreateJobObjectW", lastError(symbols));
    }

    const info = new Uint8Array(EXTENDED_LIMIT_INFO_SIZE);
    const infoView = new DataView(info.buffer);
    infoView.setUint32(LIMIT_FLAGS_OFFSET, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, true);
    const ok =
      symbols.SetInformationJobObject(job, JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS, info, info.byteLength) !== 0;
    if (!ok) {
      const code = lastError(symbols);
      closeHandleRaw(symbols, job);
      throw win32Failure("SetInformationJobObject", code);
    }
    return job;
  };

  const assignAndVerify = (job: bigint, pid: number, opts?: { isStillAlive?: () => boolean }): void => {
    if (typeof opts?.isStillAlive === "function" && opts.isStillAlive() === false) {
      throw new Error(`OpenProcess skipped for pid ${pid}: process is no longer alive`);
    }
    if (!Number.isInteger(pid) || pid <= 0) {
      throw new Error(`OpenProcess failed: invalid pid ${pid}`);
    }
    const desiredAccess = PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION;
    const hProc = toHandle(symbols.OpenProcess(desiredAccess, 0, pid));
    if (hProc === 0n) {
      throw win32Failure(`OpenProcess(pid ${pid})`, lastError(symbols));
    }
    try {
      const exitCodeBuf = new Uint8Array(4);
      if (symbols.GetExitCodeProcess(hProc, exitCodeBuf) === 0) {
        throw win32Failure(`GetExitCodeProcess(pid ${pid})`, lastError(symbols));
      }
      const exitCode = new DataView(exitCodeBuf.buffer).getUint32(0, true);
      if (exitCode !== STILL_ACTIVE) {
        throw new Error(`process ${pid} is not active (exit code ${exitCode}, expected STILL_ACTIVE ${STILL_ACTIVE})`);
      }
      if (typeof opts?.isStillAlive === "function" && opts.isStillAlive() === false) {
        throw new Error(`process ${pid} exited before job assignment`);
      }
      if (symbols.AssignProcessToJobObject(job, hProc) === 0) {
        throw win32Failure(`AssignProcessToJobObject(pid ${pid})`, lastError(symbols));
      }
      const inJobBuf = new Uint8Array(4);
      if (symbols.IsProcessInJob(hProc, job, inJobBuf) === 0) {
        throw win32Failure(`IsProcessInJob(pid ${pid})`, lastError(symbols));
      }
      const inJob = new DataView(inJobBuf.buffer).getUint32(0, true);
      if (inJob === 0) {
        const code = lastError(symbols);
        throw new Error(
          `IsProcessInJob verification failed for pid ${pid}: process is not in the job object (Win32 error ${code})`,
        );
      }
    } finally {
      closeHandleRaw(symbols, hProc);
    }
  };

  const queryActiveProcesses = (job: bigint): number => {
    const info = new Uint8Array(BASIC_ACCOUNTING_INFO_SIZE);
    const ok =
      symbols.QueryInformationJobObject(
        job,
        JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION_CLASS,
        info,
        info.byteLength,
        null,
      ) !== 0;
    if (!ok) {
      throw win32Failure("QueryInformationJobObject", lastError(symbols));
    }
    return new DataView(info.buffer).getUint32(ACTIVE_PROCESSES_OFFSET, true);
  };

  const terminateJob = (job: bigint, exitCode: number): void => {
    if (symbols.TerminateJobObject(job, exitCode >>> 0) === 0) {
      throw win32Failure("TerminateJobObject", lastError(symbols));
    }
  };

  const closeHandle = (handle: bigint): void => {
    if (handle === 0n) return;
    if (symbols.CloseHandle(handle) === 0) {
      throw win32Failure("CloseHandle", lastError(symbols));
    }
  };

  return { createJob, assignAndVerify, queryActiveProcesses, terminateJob, closeHandle };
}

export function createKernel32JobBackend(): WindowsJobBackend {
  if (process.platform !== "win32") {
    throw new Error("Windows Job Object backend is only available on win32");
  }
  return createJobBackendFromSymbols(getKernel32Symbols());
}

// ---------- shim environment ----------

const SHIM_ENV_ALLOWLIST = ["SystemRoot", "WINDIR", "COMSPEC", "TEMP", "TMP", "PATH"] as const;

export function buildShimEnv(parentEnv: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  const entries = Object.entries(parentEnv);
  for (const key of SHIM_ENV_ALLOWLIST) {
    const wanted = key.toLowerCase();
    for (const [parentKey, parentValue] of entries) {
      if (typeof parentValue !== "string") continue;
      if (parentKey.toLowerCase() === wanted) {
        out[key] = parentValue;
        break;
      }
    }
  }
  return out;
}

// ---------- job handle ----------

function createJobHandle(backend: WindowsJobBackend, rawHandle: bigint): WindowsJobHandle {
  let jobHandle = rawHandle;

  const activeProcesses = (): number => {
    if (jobHandle === 0n) return 0;
    return backend.queryActiveProcesses(jobHandle);
  };

  const terminate = (exitCode = 1): void => {
    if (jobHandle === 0n) return;
    backend.terminateJob(jobHandle, exitCode);
  };

  const closeSync = (): void => {
    const handle = jobHandle;
    if (handle === 0n) return;
    jobHandle = 0n;
    backend.closeHandle(handle);
  };

  const close = async (opts?: { waitMs?: number }): Promise<void> => {
    const waitMs = Math.max(0, Math.floor(opts?.waitMs ?? 0));
    const deadline = Date.now() + waitMs;
    while (jobHandle !== 0n && Date.now() < deadline) {
      let active: number;
      try {
        active = backend.queryActiveProcesses(jobHandle);
      } catch {
        break;
      }
      if (active === 0) break;
      const left = deadline - Date.now();
      if (left <= 0) break;
      await Bun.sleep(Math.min(25, left));
    }
    closeSync();
  };

  return {
    activeProcesses,
    terminate,
    close,
    closeSync,
    get closed() {
      return jobHandle === 0n;
    },
  };
}

// ---------- shim launcher ----------

type ShimMessage = { type?: unknown; pid?: unknown; message?: unknown };

const errMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function createEmptyBunfig(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "xlr-win-job-"));
  const path = join(dir, "bunfig.toml");
  writeFileSync(path, "", { mode: 0o600 });
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup of temp config dir
    }
  };
  return { path, cleanup };
}

function isShimMessage(value: unknown): value is ShimMessage {
  return typeof value === "object" && value !== null;
}

export async function launchWindowsSupervisedStdio(
  opts: WindowsSupervisedSpawnOpts,
): Promise<WindowsSupervisedProcess> {
  if (process.platform !== "win32" && !opts.force) {
    throw new Error("Windows Job Object supervision is only available on win32");
  }
  const mask = opts.maskFn ?? ((text: string) => text);
  const backend = opts.backend ?? createKernel32JobBackend();
  const shimPath = opts.shimPath ?? fileURLToPath(new URL("./win-job-shim.ts", import.meta.url));
  const bunPath = opts.bunPath ?? process.execPath;

  let proc: Bun.PipedSubprocess | undefined;
  let job: WindowsJobHandle | undefined;
  let assigned = false;
  let cleanupConfig: () => void = () => {};
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let abortHandler: (() => void) | undefined;
  let handshakeDone = false;

  const messageQueue: unknown[] = [];
  const messageWaiters: Array<{ resolve: (value: unknown) => void; reject: (err: Error) => void }> = [];
  let disconnectError: Error | undefined;

  const failWaiters = (err: Error) => {
    disconnectError = err;
    for (const waiter of messageWaiters.splice(0)) waiter.reject(err);
  };

  const pushMessage = (msg: unknown) => {
    if (handshakeDone) return;
    const waiter = messageWaiters.shift();
    if (waiter) waiter.resolve(msg);
    else messageQueue.push(msg);
  };

  const nextMessage = (): Promise<unknown> => {
    if (messageQueue.length > 0) return Promise.resolve(messageQueue.shift());
    if (disconnectError) return Promise.reject(disconnectError);
    return new Promise((resolve, reject) => {
      messageWaiters.push({ resolve, reject });
    });
  };

  const clearGuards = () => {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
      timeoutTimer = undefined;
    }
    if (abortHandler && opts.signal) {
      opts.signal.removeEventListener("abort", abortHandler);
      abortHandler = undefined;
    }
  };

  try {
    if (opts.signal?.aborted) throw new Error("Windows Job shim handshake aborted");
    const rawJob = backend.createJob();
    if (rawJob === 0n) throw new Error("createJob returned a null Job Object handle");
    job = createJobHandle(backend, rawJob);

    const emptyConfig = createEmptyBunfig();
    cleanupConfig = emptyConfig.cleanup;
    const shimCwd = dirname(shimPath);
    const shimEnv = buildShimEnv(process.env);
    // Bun's `--config <path>` space-separated form silently skips the entrypoint on 1.4.x;
    // the `--config=<path>` form neutralizes bunfig discovery reliably.
    const argv = [bunPath, "--no-env-file", `--config=${emptyConfig.path}`, shimPath];

    proc = spawnExactEnv<"pipe", "pipe", "pipe">(argv, {
      cwd: shimCwd,
      env: shimEnv,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      ipc: (message: unknown) => {
        pushMessage(message);
      },
      onDisconnect: () => {
        if (!handshakeDone) {
          failWaiters(new Error("shim control channel closed before handshake completed"));
        }
      },
    });
    const spawnedProc = proc;
    spawnedProc.exited.then(
      () => cleanupConfig(),
      () => cleanupConfig(),
    );

    const timeoutMs = Number.isFinite(opts.timeoutMs) ? Math.max(1, Math.floor(opts.timeoutMs)) : 30000;
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        reject(new Error(`Windows Job shim handshake timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const abortPromise = new Promise<never>((_, reject) => {
      const signal = opts.signal;
      if (!signal) return;
      if (signal.aborted) {
        reject(new Error("Windows Job shim handshake aborted"));
        return;
      }
      abortHandler = () => reject(new Error("Windows Job shim handshake aborted"));
      signal.addEventListener("abort", abortHandler, { once: true });
    });
    const exitPromise = spawnedProc.exited.then((code) => {
      throw new Error(`shim exited before handshake completed (code ${code})`);
    });

    const race = <T>(promise: Promise<T>): Promise<T> =>
      Promise.race([promise, timeoutPromise, abortPromise, exitPromise]);

    // 1. READY
    const readyRaw = await race(nextMessage());
    cleanupConfig(); // Bun has already loaded --config before entering the shim; clean temp dir early
    if (!isShimMessage(readyRaw) || readyRaw.type !== "ready") {
      throw new Error("expected shim ready message");
    }
    if (typeof readyRaw.pid !== "number" || readyRaw.pid !== spawnedProc.pid) {
      throw new Error(`shim ready pid mismatch: expected ${spawnedProc.pid}, got ${String(readyRaw.pid)}`);
    }
    if (opts.signal?.aborted) throw new Error("Windows Job shim handshake aborted");

    // 2. Assign the verified shim process to the Job Object before any target spawn.
    backend.assignAndVerify(rawJob, spawnedProc.pid, {
      isStillAlive: () => spawnedProc.exitCode === null,
    });
    assigned = true;

    // 3. GO
    spawnedProc.send({
      type: "go",
      command: opts.command,
      args: [...opts.args],
      cwd: opts.cwd,
      env: opts.env,
    });

    // 4. SPAWNED or SPAWN_ERROR
    const spawnedRaw = await race(nextMessage());
    if (!isShimMessage(spawnedRaw)) {
      throw new Error("invalid shim response after go");
    }
    if (spawnedRaw.type === "spawn_error") {
      const detail = typeof spawnedRaw.message === "string" ? spawnedRaw.message : "unknown error";
      throw new Error(`shim failed to spawn server command: ${detail}`);
    }
    if (spawnedRaw.type !== "spawned") {
      throw new Error(`expected shim spawned message, got ${String(spawnedRaw.type)}`);
    }
    if (typeof spawnedRaw.pid !== "number" || !Number.isInteger(spawnedRaw.pid) || spawnedRaw.pid <= 0) {
      throw new Error(`invalid spawned pid from shim: ${String(spawnedRaw.pid)}`);
    }

    handshakeDone = true;
    clearGuards();
    const activeJob = job;

    let closeTreePromise: Promise<void> | undefined;
    const closeTree = (closeOpts?: { graceMs?: number; terminateWaitMs?: number }): Promise<void> => {
      if (closeTreePromise) return closeTreePromise;
      const graceMs = Math.max(0, Math.floor(closeOpts?.graceMs ?? 300));
      const terminateWaitMs = Math.max(0, Math.floor(closeOpts?.terminateWaitMs ?? 1500));
      closeTreePromise = (async () => {
        try {
          const ended = spawnedProc.stdin.end();
          if (ended && typeof (ended as { catch?: unknown }).catch === "function") {
            (ended as Promise<unknown>).catch(() => {});
          }
        } catch {
          // stdin already closed
        }

        const readActive = (): number => {
          try {
            return activeJob.activeProcesses();
          } catch {
            return 1;
          }
        };

        const graceDeadline = Date.now() + graceMs;
        while (true) {
          if (spawnedProc.exitCode !== null && readActive() === 0) break;
          const left = graceDeadline - Date.now();
          if (left <= 0) break;
          await Bun.sleep(Math.min(20, left));
        }

        if (readActive() > 0) {
          try {
            activeJob.terminate(1);
          } catch {
            // closing the Job handle still triggers KILL_ON_JOB_CLOSE
          }
          const terminateDeadline = Date.now() + terminateWaitMs;
          while (true) {
            if (readActive() === 0) break;
            const left = terminateDeadline - Date.now();
            if (left <= 0) break;
            await Bun.sleep(Math.min(20, left));
          }
        }

        try {
          activeJob.closeSync();
        } catch {
          // handle is already idempotently marked closed before CloseHandle
        }
      })();
      return closeTreePromise;
    };

    return { proc: spawnedProc, job: activeJob, closeTree };
  } catch (e) {
    const message = errMessage(e);
    handshakeDone = true;
    clearGuards();
    if (proc) {
      if (assigned && job) {
        try {
          job.terminate(1);
        } catch {
          // fall through to handle-level kill below
        }
        await Promise.race([proc.exited.catch(() => 0), Bun.sleep(50)]);
        if (proc.exitCode === null) {
          try {
            proc.kill();
          } catch {
            // already gone
          }
        }
      } else {
        try {
          proc.kill();
        } catch {
          // already gone
        }
      }
      await Promise.race([proc.exited.catch(() => 0), Bun.sleep(250)]);
    }
    if (job) {
      try {
        job.closeSync();
      } catch {
        // best-effort cleanup
      }
    }
    cleanupConfig();
    let masked: string;
    try {
      masked = mask(message);
    } catch {
      masked = message;
    }
    throw new Error(masked);
  } finally {
    handshakeDone = true;
    clearGuards();
  }
}
