import { str, type Tool } from "./guard.ts";

const MAX_SECS = 2_147_483; // setTimeout overflows above 2^31-1 ms and fires at once
const GRACE_MS = 1_000; // after a stop, how long to wait for the pipes to close

// Accumulates a pipe as text; `text` holds whatever arrived so far, so a stuck pipe can still be reported.
function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const done = (async () => {
    for (let r = await reader.read(); !r.done; r = await reader.read()) text += decoder.decode(r.value, { stream: true });
    text += decoder.decode();
  })();
  return { done, get text() { return text; }, cancel: () => reader.cancel().catch(() => {}) };
}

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
    if (!command.trim()) throw new Error("command is empty");
    // Models send 0 to mean "no limit"; anything but a positive number falls back to the default.
    const secs = typeof args.timeout === "number" && args.timeout > 0 ? Math.min(args.timeout, MAX_SECS) : 120;
    signal.throwIfAborted(); // a pre-aborted signal must never start the command
    // shortcut: a descendant that escapes the tree (`start /b`, setsid) keeps running; a stop only waits GRACE_MS for the pipes, then returns what it has. Upgrade by tracking such children (job object / cgroup).
    // POSIX: own process group so one SIGKILL reaches every descendant. Windows: `taskkill /T` walks the tree.
    // `--` so a command starting with "-" is a command, not a bun flag.
    const posix = process.platform !== "win32";
    const proc = Bun.spawn([process.execPath, "exec", "--", command], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: posix });
    let killed: Promise<unknown> = Promise.resolve();
    const kill = () => {
      try {
        if (posix) process.kill(-proc.pid, "SIGKILL");
        // once the main process has exited its PID may belong to someone else, and the tree is orphaned anyway
        else if (proc.exitCode === null) killed = Bun.spawn(["taskkill", "/T", "/F", "/PID", String(proc.pid)], { stdout: "ignore", stderr: "ignore" }).exited;
      } catch {}
    };
    let why = "";
    let stopped!: () => void;
    const stopP = new Promise<void>((r) => (stopped = r));
    const stop = (reason: string) => {
      why ||= reason;
      kill();
      stopped();
    };
    const timer = setTimeout(() => stop(`timed out after ${secs}s`), secs * 1000);
    const onAbort = () => stop("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    const out = collect(proc.stdout);
    const err = collect(proc.stderr);
    try {
      // Drain both pipes while waiting, or 64 KB of output on one of them deadlocks the child.
      const code = await Promise.race([
        Promise.all([out.done, err.done, proc.exited]).then(([, , c]) => c),
        stopP.then(() => Bun.sleep(GRACE_MS)).then(() => null), // escaped descendants may hold the pipes open forever
      ]);
      await killed;
      if (code === null) await Promise.all([out.cancel(), err.cancel()]);
      // Keep what was printed before the kill: it shows the model where the command hung.
      if (why) throw new Error(`command ${why}: ${command}\n${out.text}${err.text}`);
      return out.text + err.text + (code ? `\nexit code: ${code}` : "");
    } catch (e) {
      kill(); // never leave the child running if reading failed
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  },
};
