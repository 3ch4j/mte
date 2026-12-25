import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { cutAt, isInside, isProtectedReal, spawnTool, str, type Tool } from "./guard.ts";

const MAX_SECS = 2_147_483; // setTimeout overflows above 2^31-1 ms and fires at once
const GRACE_MS = 1_000; // after a stop, how long to wait for the pipes to close
const ENV_GLOB = new Bun.Glob(".env*"); // one directory's candidates for the env files Bun auto-loads (links and dangling links included)
const MAX_OUT = 1_000_000; // chars collected from both pipes together before the command is stopped
const POSIX_BASH = process.platform !== "win32" ? Bun.which("bash") : null;

// ---- file-deletion guard (docs/plan-glob-and-delete-guard.md §3.3) ----
// `shell` may be marked [a]lways, but "never delete files" is absolute: the command is refused before it spawns.
// Only direct command words are judged; hiding deletion behind an interpreter (`python -c`, `make clean`) is
// deliberately out of scope for V1 (approval plus the system prompt still cover it).
const DELETERS: Readonly<Record<string, true>> = { rm: true, rmdir: true, unlink: true, shred: true, del: true, erase: true, rd: true };
const WRAPPERS: Readonly<Record<string, true>> = { sudo: true, env: true, command: true, nohup: true, time: true, nice: true, exec: true, builtin: true };
const POSIX_SHELLS: Readonly<Record<string, true>> = { sh: true, bash: true, zsh: true, dash: true, ksh: true, ash: true };
const FIND_EXEC_FLAGS: Readonly<Record<string, true>> = { "-exec": true, "-execdir": true, "-ok": true, "-okdir": true };
const NO_VALUE_FLAGS: Readonly<Record<string, true>> = {};
// A wrapper flag that takes the next token as its value, so `sudo -u root rm` judges `rm`, not `root`.
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, Readonly<Record<string, true>>>> = {
  sudo: {
    "-u": true, "--user": true, "-g": true, "--group": true, "-h": true, "--host": true, "-p": true, "--prompt": true,
    "-C": true, "--close-from": true, "-T": true, "--command-timeout": true, "-D": true, "--chdir": true,
    "-R": true, "--chroot": true, "-U": true, "--other-user": true, "-r": true, "--role": true, "-t": true, "--type": true,
  },
  env: { "-u": true, "--unset": true, "-C": true, "--chdir": true, "-S": true, "--split-string": true },
  time: { "-o": true, "--output": true, "-f": true, "--format": true },
  nice: { "-n": true, "--adjustment": true },
  exec: { "-a": true },
};
const XARGS_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "-I": true, "-n": true, "-L": true, "-P": true, "-s": true, "-d": true, "-E": true, "-a": true,
  "--arg-file": true, "--delimiter": true, "--max-args": true, "--max-chars": true, "--max-lines": true, "--max-procs": true, "--replace": true, "--eof": true,
};
const GIT_VALUE_FLAGS: Readonly<Record<string, true>> = {
  "-C": true, "--git-dir": true, "--work-tree": true, "-c": true, "--namespace": true, "--super-prefix": true, "--exec-path": true, "--config-env": true,
};
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// The executable word as it would run: quotes were already removed by the tokenizer; a Windows path keeps its
// backslashes there, so the basename is taken after either separator. Case-folded for `RM`/`Rm` and `DEL`,
// backslash-unescaped for `r\m`, and stripped of `.exe`/`.cmd`/`.bat`.
const executable = (token: string) => {
  const isWinPath = /^[A-Za-z]:\\|^\\\\/.test(token);
  const norm = !isWinPath && !token.includes("/") ? token.replaceAll("\\", "") : token;
  const base = norm.slice(Math.max(norm.lastIndexOf("/"), norm.lastIndexOf("\\")) + 1).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat)$/, "");
};

// Skip a run of leading options; `values` names those whose value is the next token. `--` ends the options.
function skipFlags(tokens: string[], start: number, values: Readonly<Record<string, true>>): number {
  let i = start;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (t === "--") return i + 1;
    if (!t.startsWith("-") || t === "-") return i;
    i += values[t] === true ? 2 : 1;
  }
  return i;
}

// One command's words, judged for the executable and for the forms that hide it (`xargs`, git/find subcommands).
// Returns the blocked command as the model wrote it, or undefined when the command is unrelated to deletion.
function judgeSegment(tokens: string[]): string | undefined {
  let i = 0;
  const skipAssignments = () => {
    while (i < tokens.length && ASSIGNMENT.test(tokens[i]!)) i++;
  };
  skipAssignments();
  while (i < tokens.length) {
    const name = executable(tokens[i]!);
    if (name === "xargs") return judgeXargs(tokens.slice(i + 1));
    if (WRAPPERS[name] !== true) break;
    i++;
    i = skipFlags(tokens, i, WRAPPER_VALUE_FLAGS[name] ?? NO_VALUE_FLAGS);
    skipAssignments(); // `env FOO=1 rm` is still `rm`
  }
  if (i >= tokens.length) return undefined;
  const exe = executable(tokens[i]!);
  if (DELETERS[exe] === true) return exe;
  if (exe === "git") return judgeGit(tokens.slice(i + 1));
  if (exe === "find") return judgeFind(tokens.slice(i + 1));
  if (POSIX_SHELLS[exe] === true) return judgePosixShell(tokens.slice(i + 1));
  if (exe === "cmd") return judgeCmd(tokens.slice(i + 1));
  return undefined;
}

function judgeFind(tokens: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "-delete") return "find -delete";
    if (FIND_EXEC_FLAGS[t] === true) {
      const sub: string[] = [];
      let j = i + 1;
      for (; j < tokens.length; j++) {
        const arg = tokens[j]!;
        if (arg === "\\;" || arg === ";" || arg === "+") break;
        sub.push(arg);
      }
      if (sub.length) {
        const hit = judgeSegment(sub);
        if (hit) return `find -exec ${hit}`;
      }
      i = j;
    }
  }
  return undefined;
}

function judgePosixShell(tokens: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === "--") break;
    if (/^-[a-zA-Z]*c$/.test(t) && i + 1 < tokens.length) {
      return findDeleteCommand(tokens[i + 1]!);
    }
    if (!t.startsWith("-") || t === "-") break;
  }
  return undefined;
}

function judgeCmd(tokens: string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const lower = tokens[i]!.toLowerCase();
    if (lower === "/c" || lower === "/k") {
      const rest = tokens.slice(i + 1).join(" ");
      return rest ? findDeleteCommand(rest) : undefined;
    }
  }
  return undefined;
}

function judgeGit(tokens: string[]): string | undefined {
  const i = skipFlags(tokens, 0, GIT_VALUE_FLAGS); // -C <dir>, --git-dir=..., -c k=v, --no-pager, ...
  const sub = i < tokens.length ? executable(tokens[i]!) : "";
  return sub === "rm" ? "git rm" : sub === "clean" ? "git clean" : undefined;
}

// `... | xargs -0 rm` runs `rm`: judge the command xargs was given, after xargs' own options.
function judgeXargs(tokens: string[]): string | undefined {
  const i = skipFlags(tokens, 0, XARGS_VALUE_FLAGS);
  return i < tokens.length ? judgeSegment(tokens.slice(i)) : undefined;
}

// `$(...)` bodies execute too: find the matching `)` while respecting quotes, escapes and nesting.
function readDollarParen(s: string, start: number): [string, number] {
  let i = start + 2; // past "$("
  let depth = 1;
  let inner = "";
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\") {
      inner += c + (s[i + 1] ?? "");
      i += 2;
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      const stop = end === -1 ? s.length : end + 1;
      inner += s.slice(i, stop);
      i = stop;
      continue;
    }
    if (c === '"' || c === "`") {
      // The closing quote may be escaped; `${...}` and nested substitutions keep their own quotes, which the
      // recursive scan parses again.
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === "\\") j += 2;
        else if (s[j] === c) { j++; break; }
        else j++;
      }
      inner += s.slice(i, j);
      i = j;
      continue;
    }
    if (c === "(") depth++;
    if (c === ")") {
      depth--;
      if (depth === 0) return [inner, i + 1];
    }
    inner += c;
    i++;
  }
  return [inner, s.length];
}

// The body of a backtick substitution, up to the next unescaped backtick.
function readBacktick(s: string, start: number): [string, number] {
  let i = start + 1;
  let inner = "";
  while (i < s.length) {
    const c = s[i]!;
    if (c === "\\") {
      inner += s[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (c === "`") return [inner, i + 1];
    inner += c;
    i++;
  }
  return [inner, s.length];
}

// The deletion commands in a shell line, as written (e.g. "rm", "git rm", "find -delete"), or undefined.
// Segments split on unquoted `; && || | & \n ( ) { }`; quotes hide words, but `$(...)` and backticks still run.
export function findDeleteCommand(command: string): string | undefined {
  let tokens: string[] = [];
  let word = "";
  let hasWord = false;
  const endWord = () => {
    if (!hasWord) return;
    tokens.push(word);
    word = "";
    hasWord = false;
  };
  const endSegment = (): string | undefined => {
    endWord();
    if (!tokens.length) return undefined;
    const hit = judgeSegment(tokens);
    tokens = [];
    return hit;
  };
  for (let i = 0; i < command.length; ) {
    const c = command[i]!;
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      const stop = end === -1 ? command.length : end;
      word += command.slice(i + 1, stop); // single quotes: every character literal, no substitutions
      hasWord = true;
      i = stop + 1;
    } else if (c === '"') {
      hasWord = true;
      i++;
      while (i < command.length) {
        const d = command[i]!;
        if (d === '"') {
          i++;
          break;
        }
        if (d === "\\" && i + 1 < command.length) {
          const n = command[i + 1]!;
          word += n === "$" || n === "`" || n === '"' || n === "\\" || n === "\n" ? n : d + n; // keep Windows path separators
          i += 2;
          continue;
        }
        if (d === "$" && command[i + 1] === "(") {
          const [inner, next] = readDollarParen(command, i);
          const hit = findDeleteCommand(inner); // a substitution runs even inside double quotes
          if (hit) return hit;
          word += "$()"; // unknown until run; only the subcommand itself is judged
          i = next;
          continue;
        }
        if (d === "`") {
          const [inner, next] = readBacktick(command, i);
          const hit = findDeleteCommand(inner);
          if (hit) return hit;
          word += "``";
          i = next;
          continue;
        }
        word += d;
        i++;
      }
    } else if (c === "\\") {
      word += c + (command[i + 1] ?? ""); // `\rm` reaches the basename check, `C:\bin\rm` keeps its separators
      hasWord = true;
      i += 2;
    } else if (c === "$" && command[i + 1] === "(") {
      const [inner, next] = readDollarParen(command, i);
      const hit = findDeleteCommand(inner);
      if (hit) return hit;
      word += "$()";
      hasWord = true;
      i = next;
    } else if (c === "`") {
      const [inner, next] = readBacktick(command, i);
      const hit = findDeleteCommand(inner);
      if (hit) return hit;
      word += "``";
      hasWord = true;
      i = next;
    } else if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else if (!hasWord && c === "#") {
      const nl = command.indexOf("\n", i + 1);
      i = nl === -1 ? command.length : nl;
    } else if (c === ";" || c === "&" || c === "|" || c === "\n" || c === "(" || c === ")" || c === "{" || c === "}") {
      const hit = endSegment();
      if (hit) return hit;
      i++;
    } else {
      word += c;
      hasWord = true;
      i++;
    }
  }
  return endSegment();
}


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
  description: POSIX_BASH
    ? "Run a shell command (bash) in the working directory. Returns stdout and stderr; a non-zero exit appends 'exit code: N'."
    : "Run a shell command (Bun Shell, a bash-like subset: pipes, &&, $(), 2>&1, if/then work; avoid for loops, heredocs, $(( )), >&2, and '> file 2>&1') in the working directory. Returns stdout and stderr; a non-zero exit appends 'exit code: N'.",
  dangerous: true,
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Command line to run" },
      timeout: { type: "number", description: "Seconds before the command is killed (default 120)" },
    },
    required: ["command"],
  },
  async run(args, { cwd, signal, protectedPaths }) {
    const command = str(args, "command");
    if (!command.trim()) throw new Error("command is empty");
    // Refused before any spawn: a deletion command must never run, even if the user picked [a]lways for shell.
    const hit = findDeleteCommand(command);
    if (hit) throw new Error(`blocked: file deletion is forbidden in mte (${hit}). Ask the user to delete files manually.`);
    // Models send 0 to mean "no limit"; anything but a positive number falls back to the default.
    const secs = typeof args.timeout === "number" && args.timeout > 0 ? Math.min(args.timeout, MAX_SECS) : 120;
    signal.throwIfAborted(); // a pre-aborted signal must never start the command
    // shortcut: a descendant that escapes the tree (`start /b`, `server &`, setsid) keeps running and may hold the pipes; run() then waits GRACE_MS and returns what it has (a success if the command itself exited). Upgrade by tracking such children (job object / cgroup).
    // POSIX: own process group so one SIGKILL reaches every descendant. Windows: `taskkill /T` walks the tree.
    const posix = process.platform !== "win32";
    // If the mte config lives inside cwd, Bun would auto-load it (and any cwd `.env`) into the child, exposing the
    // key. Disable env-file loading in that case only: a config elsewhere leaves the project's own `.env` behavior alone.
    const root = (() => { try { return realpathSync.native(cwd); } catch { return cwd; } })();
    // `bun run <script>` also loads the `.env` files next to the nearest package.json above cwd, so an env file in cwd
    // or any ancestor counts. It can be the config itself or a link to a config kept outside (dotfile managers,
    // `--config` through a link): Bun loads the linked file just the same, so a Bun env-file name that resolves to a
    // protected real path counts too.
    const envFileAbove = () => {
      if (!protectedPaths?.length) return false;
      for (let dir = root, up = ""; dir !== up; up = dir, dir = dirname(dir)) {
        let names: string[];
        try { names = [...ENV_GLOB.scanSync({ cwd: dir, dot: true, onlyFiles: false })]; } catch { continue; } // absent or unreadable dir: nothing to load from it
        const hit = names.some((n) => {
          if (n !== ".env" && !n.startsWith(".env.")) return false;
          try { return isProtectedReal(realpathSync.native(join(dir, n)), protectedPaths); } catch { return false; } // a dangling link loads nothing
        });
        if (hit) return true;
      }
      return false;
    };
    const configInside = (protectedPaths ?? []).some((p) => isInside(root, p)) || envFileAbove();
    const noEnv = configInside ? { BUN_OPTIONS: ["--no-env-file", process.env.BUN_OPTIONS].filter(Boolean).join(" ") } : undefined;
    const argv = POSIX_BASH
      ? [POSIX_BASH, "-c", "--", command]
      : [process.execPath, ...(configInside ? ["--no-env-file"] : []), "exec", "--", command];
    const proc = spawnTool(argv, { cwd, env: noEnv, stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: posix });
    let killed: Promise<unknown> = Promise.resolve();
    const kill = () => {
      if (proc.exitCode !== null) return; // its PID may belong to someone else by now, and the tree is orphaned anyway
      try {
        if (posix) process.kill(-proc.pid, "SIGKILL");
        else killed = spawnTool(["taskkill", "/T", "/F", "/PID", String(proc.pid)], { stdout: "ignore", stderr: "ignore" }).exited.then((c) => { if (c && proc.exitCode === null) proc.kill(); });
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
