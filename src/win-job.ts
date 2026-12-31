// Leaf module: Windows Job Object process-tree supervision for stdio MCP servers (#100).
// Contract stub — Slice A implements the Win32 kernel32 FFI backend and trusted Bun shim.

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

export function createKernel32JobBackend(): WindowsJobBackend {
  throw new Error("Windows Job Object backend is not yet implemented");
}

export function buildShimEnv(_parentEnv: Record<string, string | undefined>): Record<string, string> {
  return {};
}

export async function launchWindowsSupervisedStdio(
  _opts: WindowsSupervisedSpawnOpts,
): Promise<WindowsSupervisedProcess> {
  throw new Error("Windows supervised stdio launcher is not yet implemented");
}
