import { cutAt, str, type Tool } from "./guard.ts";

const MAX_SECS = 2_147_483; // setTimeout overflows above 2^31-1 ms and fires at once
const GRACE_MS = 1_000; // after a stop, how long to wait for the pipes to close
const MAX_OUT = 1_000_000; // chars collected from both pipes together before the command is stopped

// Accumulates a pipe as text; `text` holds whatever arrived so far, so a stuck pipe can still be reported.
// `budget` is shared by both pipes; `over` fires once per pipe when the command has written more than we want to keep.
// At the cap the reader is cancelled and the pipe left unread: the kill takes a moment, and a flood writes hundreds of MB in it.
function collect(stream: ReadableStream<Uint8Array>, budget: { chars: number }, over: () => void) {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let hit = false;
  const done = (async () => {
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      const s = decoder.decode(r.value, { stream: true });
      const room = Math.max(0, MAX_OUT - budget.chars);
      text += s.slice(0, cutAt(s, room)); // keep the start, drop the flood, never half an emoji
      budget.chars += s.length;
      if (!hit && room < s.length) {
        hit = true;
        over();
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (!hit) text += decoder.decode(); // a multi-byte char split across the last chunks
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
    // shortcut: a descendant that escapes the tree (`start /b`, `server &`, setsid) keeps running and may hold the pipes; run() then waits GRACE_MS and returns what it has (a success if the command itself exited). Upgrade by tracking such children (job object / cgroup).
    // POSIX: own process group so one SIGKILL reaches every descendant. Windows: `taskkill /T` walks the tree.
    // `--` so a command starting with "-" is a command, not a bun flag.
    const posix = process.platform !== "win32";
    // env: a copy, because Bun.spawn's default is a startup snapshot that ignores `delete process.env.X` (index.ts removes the API key)
    const proc = Bun.spawn([process.execPath, "exec", "--", command], { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: posix, env: { ...process.env } });
    let killed: Promise<unknown> = Promise.resolve();
    const kill = () => {
      if (proc.exitCode !== null) return; // its PID may belong to someone else by now, and the tree is orphaned anyway
      try {
        if (posix) process.kill(-proc.pid, "SIGKILL");
        else killed = Bun.spawn(["taskkill", "/T", "/F", "/PID", String(proc.pid)], { stdout: "ignore", stderr: "ignore" }).exited.then((c) => { if (c && proc.exitCode === null) proc.kill(); });
      } catch {
        proc.kill("SIGKILL"); // group kill or taskkill unavailable: at least take down the main process
      }
    };
    let why = "";
    let stopped!: () => void;
    const stopP = new Promise<void>((r) => (stopped = r));
    const stop = (reason: string, evenIfExited = false) => {
      if (why) return; // a second stop (the other pipe's cap, a late abort) must not kill again
      if (proc.exitCode !== null && !evenIfExited) return; // finished: a late timer or abort must not turn a success into a failure
      why = reason;
      if (proc.exitCode !== null) return; // a cut output still has to be reported, but there is nothing left to kill
      kill();
      stopped();
    };
    const timer = setTimeout(() => stop(`timed out after ${secs}s`), secs * 1000);
    const onAbort = () => stop("aborted");
    signal.addEventListener("abort", onAbort, { once: true });
    const budget = { chars: 0 };
    const over = () => stop(`output limit reached (${MAX_OUT} chars)`, true); // the text is cut: never silent
    const out = collect(proc.stdout, budget, over);
    const err = collect(proc.stderr, budget, over);
    try {
      // Drain both pipes while waiting, or 64 KB of output on one of them deadlocks the child.
      // An escaped descendant can hold them open forever, so after an exit or a stop wait only GRACE_MS more.
      await Promise.race([
        Promise.all([out.done, err.done, proc.exited]),
        proc.exited.then(() => Bun.sleep(GRACE_MS)),
        stopP.then(() => Bun.sleep(GRACE_MS)),
      ]).catch((e) => {
        kill(); // never leave the child running if reading failed
        throw e;
      });
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      await Promise.race([killed, Bun.sleep(GRACE_MS)]);
      await Promise.all([out.cancel(), err.cancel()]); // no-op on a closed pipe; frees one an escaped descendant holds
      // Keep what was printed before the kill: it shows the model where the command hung.
      const text = out.text + err.text; // already capped at MAX_OUT by the shared budget in collect()
      if (why) throw new Error(`command ${why}: ${command}
${text}`);
      return text + (proc.exitCode ? `
exit code: ${proc.exitCode}` : "");
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  },
};
