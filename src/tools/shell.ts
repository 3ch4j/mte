import { str, type Tool } from "./guard.ts";

const MAX_SECS = 2_147_483; // setTimeout overflows above 2^31-1 ms and fires at once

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
  async run(args, { cwd, signal }) {
    const command = str(args, "command");
    // Models send 0 to mean "no limit"; anything but a positive number falls back to the default.
    const secs = typeof args.timeout === "number" && args.timeout > 0 ? Math.min(args.timeout, MAX_SECS) : 120;
    signal.throwIfAborted(); // a pre-aborted signal must never start the command
    // shortcut: a background child (`cmd &`, a dev server) inherits the pipes, so run() waits for it until the timeout; upgrade by reading output only until the main process exits.
    // POSIX: own process group so one SIGKILL reaches every descendant. Windows: `taskkill /T` walks the tree.
    const posix = process.platform !== "win32";
    const proc = Bun.spawn([process.execPath, "exec", command], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: posix });
    const kill = () => {
      try {
        if (posix) process.kill(-proc.pid, "SIGKILL");
        else Bun.spawnSync(["taskkill", "/T", "/F", "/PID", String(proc.pid)], { stdout: "ignore", stderr: "ignore" });
      } catch {}
    };
    let why = "";
    const stop = (reason: string) => {
      why ||= reason;
      kill();
    };
    const timer = setTimeout(() => stop(`timed out after ${secs}s`), secs * 1000);
    const onAbort = () => stop("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      // Drain both pipes while waiting, or 64 KB of output on one of them deadlocks the child.
      const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]).catch((e) => {
        kill(); // never leave the child running if reading failed
        throw e;
      });
      // Keep what was printed before the kill: it shows the model where the command hung.
      if (why) throw new Error(`command ${why}: ${command}\n${out}${err}`);
      return out + err + (code ? `\nexit code: ${code}` : "");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  },
};
