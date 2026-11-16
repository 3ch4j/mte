import type { Tool } from "./index.ts";

export const shell: Tool = {
  name: "shell",
  description: "Run a shell command (bash syntax, also on Windows) in the working directory. Returns stdout and stderr; a non-zero exit appends 'exit code: N'.",
  dangerous: true,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Command line to run" },
      timeout: { type: "number", description: "Seconds before the command is killed (default 120)" },
    },
    required: ["command"],
  },
  async run({ command, timeout = 120 }, { cwd, signal }) {
    // POSIX: own process group so one kill reaches grandchildren. Windows: `bun exec` already takes its children down.
    const posix = process.platform !== "win32";
    const proc = Bun.spawn(["bun", "exec", command], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: posix });
    let why = "";
    const stop = (reason: string) => {
      why ||= reason;
      try { posix ? process.kill(-proc.pid, "SIGKILL") : proc.kill(); } catch {}
    };
    const timer = setTimeout(() => stop(`timed out after ${timeout}s`), timeout * 1000);
    const onAbort = () => stop("aborted");
    signal.aborted ? onAbort() : signal.addEventListener("abort", onAbort, { once: true });
    try {
      // Drain both pipes while waiting, or 64 KB of output on one of them deadlocks the child.
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      if (why) throw new Error(`command ${why}: ${command}`);
      return out + err + (code ? `\nexit code: ${code}` : "");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  },
};
