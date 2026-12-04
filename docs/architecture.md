# Architecture

## Directory structure

```
src/
├── index.ts        # CLI: config, --setup wizard, REPL, git check, /model /thinking /exit (later: /resume /compact /clear /undo)
├── agent.ts        # agent loop, tool execution, steering, follow-up, abort
├── provider.ts     # streaming OpenAI-compatible /v1/chat/completions
├── context.ts      # token counting, prune, compact
├── session.ts      # write/read session history as JSONL
├── prompt.ts       # buildSystem(): system.md + dynamic environment & AGENTS.md
├── system.md       # fixed system prompt
├── ui.ts           # functions for the UI (input routing, formatting, clean()); no printing, no colour; pure except formatApproval (reads the file system)
├── term.ts         # TTY mode: bottom-pinned prompt bar (read keys, edit the line, draw the bar); pure functions + one screen controller
└── tools/
    ├── index.ts    # registry (one array)
    ├── guard.ts    # Tool type, resolveIn(), realTargetIn() (which also enforces the protected paths), replaceFile(), isInside(), isProtectedReal(), clip(), cutAt(), str(), int(), childEnv(), spawnTool(): leaf module, imports no tool
    ├── read.ts
    ├── edit.ts     # replace exactly one place (exact, unique match)
    ├── write.ts
    ├── shell.ts    # Bun Shell via `bun exec`
    ├── search.ts   # git grep
    └── web.ts      # fetch a URL + Tavily search; SSRF guard, HTML → text
```

Principle: one file does one job, no needless classes/abstractions, no dependencies beyond Bun and git.

---

## 1. Provider (`provider.ts`)

Supports only **OpenAI `POST {OPENAI_BASE_URL}/chat/completions`** with `stream: true`.

> Do not use `/v1/completions` (old API, no `messages` and no tool calling).

```ts
type Provider = (messages: Message[], tools: ToolSchema[], signal: AbortSignal)
  => AsyncGenerator<{ type: "text"; delta: string } | { type: "done"; message: AssistantMessage; finishReason: string | null }>;
```

**Supported**

- Header `Authorization: Bearer <OPENAI_API_KEY>`
- Body: `model`, `messages`, `tools`, `stream: true`, `stream_options: { include_usage: true }`
- Read SSE: `data:` lines, ending at `[DONE]`
- `delta.content` → emit a `text` event immediately
- `delta.tool_calls` arrive in pieces, grouped by `index`: `arguments` are **appended**, `name` is **overwritten** (some routers send the name repeatedly). An `index` that is not an integer (omitted, or `null` as some routers send) counts as missing. Without an `index`, a non-empty `id` starts a new call when it differs from the latest call's id, or when the latest call has no id but already has a name and the chunk carries one too; every other chunk extends the latest call
- An HTTP 400 appends a hint after the clipped error body when the request carried reasoning data mte itself added: a level other than `default`, at least one inserted DeepSeek placeholder, or both (any 400 can also be context overflow or a bad tool schema, so the hint names what was sent as a possible cause instead of guessing). Level: ` (the reasoning level may be the cause: sent format <format>, level <level>; levels: default|none|minimal|low|medium|high|xhigh|max; a route may accept fewer. Try /thinking default to send no field)`; with `deepseek` and `tools` it ends `Try /thinking default to drop the level field; the reasoning_content placeholder is then sent on tool-call turns` instead, because `default` still inserts the placeholder. Placeholder only: ` (the reasoning_content placeholder may be the cause: sent format <format> with the placeholder on tool-call turns; … Try /thinking none to stop the placeholder)`. Both: the hint names both and offers `/thinking none` for the placeholder while saying `/thinking default` drops only the level field, because `default` still sends the placeholder. No hint when nothing was added or for non-400 statuses
- A chunk with `{ error }` → throw
- `AbortSignal` so Ctrl+C can stop it
- The `done` event's `finishReason` is the last non-empty `finish_reason` (`null` if the router only sends `[DONE]`)
- `idleTimeoutMs` (default 120s): no byte for that long in the middle of the stream throws an `idle` error. `connectTimeoutMs` (defaults to `idleTimeoutMs`) bounds the wait for headers (slow prefill). A value `<= 0` or non-finite means no timer is set; a value above `2^31-1` ms is clamped (otherwise `setTimeout` fires immediately). An HTTP error body that never ends is also bounded by `idleTimeoutMs`
- After `finish_reason`, read only a short stretch more (`min(2s, idleTimeoutMs)`) to get the `usage` / `[DONE]` chunk: some routers send no `[DONE]` and never close the connection, so treat that as a normal end instead of waiting out `idleTimeoutMs`. A last line cut off mid-way when it hangs: usable if it parses, otherwise dropped

**Not supported (for later)**: Responses API, Anthropic/Gemini-specific APIs, non-streaming mode, retry/backoff, displaying `reasoning_content`, image input.

**Reasoning/thinking** (plan: `docs/plan-reasoning.md`). Two layers, one place:

- **Body**: `createProvider` reads `cfg.reasoningFormat` and `cfg.reasoningEffort` on **every request** (not cached at creation, otherwise `/model` and `/thinking` would have no effect). Format `openai` → `reasoning_effort`; `deepseek` → `thinking: { type: enabled|disabled }` + `reasoning_effort` (level `none` sends only the toggle); `openrouter` → `reasoning: { effort }`. Level `default`/unset sends **no** field. The fragment is merged AFTER the default keys, so it wins its own key when set. With `REASONING_FORMAT=deepseek` and a request that has `tools`, an assistant message with `tool_calls` still carries `reasoning_content: " "` at every level except `none`.
- **Transport**: `delta.reasoning_content`/`delta.reasoning` are **appended** to `done.message`, `delta.reasoning_details` are merged by **type transition** and then re-indexed 0..n-1 (`reasoning.ts`), `delta.tool_calls[].extra_content` (Gemini 3+ thought signature) is kept as-is without parsing. Reasoning is **never** emitted as `AgentEvent.text`: `content` comes only from `delta.content`. The agent pushes the whole `reply` object into history (`agent.ts`), so these fields are automatically sent again on the next request.
- **Outbound rules** (`src/reasoning.ts`, pure): the replay is sanitized in **every** format (`openai`, `deepseek`, `openrouter`), not only `openrouter` (drop Claude/Gemini `reasoning.text` that lacks a `signature`, nullish `format` defaults to `anthropic-claude-v1`; dedupe across the whole history by canonical key; keep `reasoning_details: []` when the stream sent the field; drop the `reasoning` string only when the ORIGINAL `reasoning_details` array is non-empty and every detail was filtered out; `reasoning_content` is never dropped; drop the field if it is not an array). DeepSeek inserts `reasoning_content: " "` for an assistant message **with `tool_calls`** that lacks the field, at every level except `none` (including `default`/unset) when the request has `tools` — without mutating history.

**Use only the common part** that every router understands: the 4 roles `system`/`user`/`assistant`/`tool`, `tools` as `{ type: "function", function }`, `max_tokens` (not `max_completion_tokens`), no `response_format` or `parallel_tool_calls`. A deliberate exception to this rule: `reasoning`, `reasoning_content`, `reasoning_details` and `tool_calls[].extra_content` are opaque vendor data; when a router sends them they are echoed back, and `reasoning_details` first goes through the replay sanitize in every format (see the Outbound rules bullet above). The opt-in reasoning request keys are the other exception: `reasoning_effort`, `thinking` and `reasoning: { effort }` are sent by `bodyFor()` only when a level other than `default` is set, and only in the format's documented shape (see the Body bullet above).

---

## 2. Agent loop (`agent.ts`)

```
prompt(text)
 └ loop (at most 50 turns):
     prune/compact context if needed
     stream model → push the assistant message into history
     has tool_calls → run tool              → loop again
     has steering   → insert a user message → loop again
     has follow-up  → take 1 message        → loop again
     nothing left   → end
```

**Public API**

| Function | Effect |
|---|---|
| `prompt(text)` | Start a run |
| `steer(text)` | Cut in while running |
| `followUp(text)` | Queue, run after the current one finishes |
| `abort()` | Stop the current run (Ctrl+C) |
| `onEvent(e)` | Events for the UI |

```ts
createAgent({ provider, tools, cwd, system?, maxTurns? /* default 50 */, approve, onEvent })
  // => { messages, prompt, steer, followUp, abort }
```

- `messages` is the live history and does not contain the system message; `system` (if present) leads every request.
- `prompt()` resolves after the run's single `end` event and **never rejects because of a run error** (errors go through the `error` event). Calling it while a run is in progress rejects ("busy"); two runs never overlap.
- `steer()` and `followUp()` while idle: do nothing.
- **Rollback**: when a run ends (finished, error or abort), every user text the model has not answered is withdrawn: the prompt (cancelled with Ctrl+C), the steering or follow-up whose model call failed. That way no run ends with a user turn, a retry after an error sends nothing twice, and replies and tool rounds already produced are kept. `user` events were already emitted, so the UI still shows what was just withdrawn and the user can type it again. When a steering is withdrawn, that round's tool results already written as `skipped: user sent a new message` are rewritten to `skipped: the run was cancelled` (no result cites a message that no longer exists); a steering that was answered stays as it is. Consistent with "never save anything half-done".
- **User turn merge rule** (one place only: `addUser`, used by `prompt`, steering and follow-up): if the last message in history is an unanswered user turn (empty reply mid-run, or several steering messages waiting), the new text is **appended** to it with `"\n\n"` (replace the last object with a new one, no in-place mutation) instead of adding a second adjacent user turn, because strict chat templates (Mistral/Gemma on vLLM, llama.cpp) reject two consecutive user turns. The `user` event is still emitted for each text.
- An `onEvent` that throws (a UI bug) never breaks the loop: every event goes through an `emit` that swallows exceptions, so `prompt()` does not reject even when `onEvent` throws at `end` or `error`.
- On `abort()`, a tool in progress gets at most ~1s to clean up after itself (for example kill its process tree) before the run ends, so the next run does not overlap the cleanup; a fully stuck tool is left running in the background.
- Text that is only whitespace counts as empty: a reply with no tool_call is an `empty` error and is not saved; with a tool_call it is saved with `content: null`.
- `approve(call, tool, signal)` receives the run's signal so the UI can cancel the approval prompt (`[y/n]`, or `[y/n/a]` for a tool that can be remembered) on Ctrl+C; if the UI never answers (or the tool ignores the signal), `abort()` still ends the run (the tool is left running in the background, result `aborted`).
- Every `tool_call` of the last assistant message always has a result: if anything throws along the way (a UI `onEvent` error, a tool returning a non-string...), the missing part is filled with an error result so the session is not corrupted. Non-string tool results are coerced to string.
- `finish_reason` is `length` or `content_filter`: emit an `error` event, but the reply is still processed (a truncated tool_call still gets exactly one result).
- Empty reply (no text, no tool_call): emit an `error` event, never save an empty message; pending steering/follow-up is still handled.
- Provider error or `maxTurns` reached: `error` event then `end`; nothing half-done is saved, and the next run still works. The steering/follow-up queue is dropped when the run ends.

**Events** (the UI listens only to these events; the loop never calls `console.log`):

```ts
type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: string; error: boolean }
  | { type: "user"; text: string; via: "prompt" | "steer" | "follow_up" }
  | { type: "error"; error: unknown }
  | { type: "end" };
```

### Steering and follow-up

| | Steering | Follow-up |
|---|---|---|
| Meaning | "Stop, do it differently" | "Once this job is done, do the other one" |
| When inserted | Right after the tool that is running | When the agent is about to stop |
| Remaining tools in the turn | Skipped, returns `skipped: user sent a new message` | Run to completion |
| Several messages waiting | Insert all at once (merged into one user turn, see the user turn merge rule above) | One message at a time |

In the UI: typing while the agent is running is **steering** by default; follow-up uses the `>>` prefix or Alt+Enter.

### Abort

Each run has an `AbortController`, passed down to `fetch` and to the shell's `spawnTool()`, so the child process is really killed. A tool that has not run yet gets the result `aborted`.

---

## 3. Tool execution

```ts
type Tool = {
  name: string;
  description: string;
  parameters: object;          // JSON Schema
  dangerous?: boolean;         // needs approve() before running
  alwaysable?: boolean;        // false: `[a]lways` is neither offered nor remembered
  run(args: any, ctx: {
    cwd: string;               // the agent's working directory; file tools never leave it (shell is only gated by approval)
    signal: AbortSignal;       // abort cancels fetches and child processes
    env?: Record<string, string | undefined>; // mte's own secrets (e.g. TAVILY_API_KEY), never put in process.env
    protectedPaths?: string[]; // real path of mte's config: read/write/edit/search refuse it; shell does not auto-load env files when it lives in cwd (or a link points at it)
  }): Promise<string>;
};
```

**Rules**

- Empty `arguments`, or ones that are only whitespace, are treated as `{}` before parsing. Other cases: `JSON.parse` inside try/catch; invalid JSON → return the error to the model as the tool result so the model can fix it itself (the tool does not run). `arguments` must parse to a JSON **object**; an array/`null`/number is an error.
- The tools in one run run **one at a time, in call order**.
- `tool_end.error` is `true` for anything that did not run normally (denied, skipped, aborted, bad arguments, unknown tool, tool threw) and `false` only for a normal result. `tool_start` is emitted only when the tool really starts.
- `dangerous` tools (`write`, `edit`, `shell`) call `approve()` → the UI shows `[y]es / [n]o / [a]lways`, except tools with `alwaysable: false` (`write`, `edit`): only `[y]es / [n]o`.
- Every child process goes through `spawnTool()` (guard.ts); nothing calls `Bun.spawn` directly. It always sets `env` from `childEnv()` (a copy of the current env; the caller may add its own variables such as `LC_ALL=C`), because `Bun.spawn` by default uses the env snapshot taken at startup and does not see that mte removed the API key from `process.env`, so a hand-written spawn site would leak the key into the child process (see §8 "No key leak").
- A tool that throws → becomes a tool result; the loop does not crash.
- Tool output is clipped to at most `MAX_RESULT` = 30000 characters (a constant shared by `clip()` and `read`, guard.ts). `clip()` keeps **head (~2/3) and tail (~1/3)**, with the `clipped` marker in between: the tail holds the exit code, errors, and where it hung. The result is **at most `max`, marker included**. Both cut points prefer a line boundary (so a partial line after the marker does not look like a real line, for example a `search` hit losing its path); when no usable newline exists it cuts by character, still preserving the tail. It never cuts inside a surrogate pair: every cut goes through `cutAt()` (and the tail checks for the second half of a pair), so no half an emoji is left for the router.
- `shell` and `search` separately keep at most ~1,000,000 characters before `clip()` handles it, and `search` reads output chunk by chunk (stream), stopping git when it hits the limit. `read` clips by `MAX_RESULT` and line boundaries, including the "Use offset=" trailer line: `read` must clip itself first because `clip()` would drop the middle of the range it read, so the hint at the end must fit inside the limit to avoid being cut.
- **Every `tool_call` always has exactly one tool result**, even when skipped or aborted. A missing one makes the API reject the next request.
- `read` reads the whole file into memory (`Bun.file().text()`) before clipping: an acceptable limit, since enormous files are rare.

### 6 tools

| Tool | How | Notes |
|---|---|---|
| `read` | `Bun.file(path).text()` + clip by line | Blocks paths outside `cwd`; `offset` (first line, 1-based, default 1) and `limit` (number of lines, default 2000), both must be positive integers (`minimum: 1` in the schema so the model knows up front); `null` is treated as not passed (models often send `null` for optional parameters); when asked for the whole file and it fits (≤ 2000 lines and ≤ 30000 characters) it returns the text verbatim, adding nothing; likewise, a range from any offset that is the whole rest of the file, fits `limit` lines and fits 30000 characters is also returned verbatim, without a trailer; otherwise it returns exactly the selected lines (keeping CRLF), clipped at a line boundary so that **both body and trailer are ≤ 30000 characters** (reserving ~120 characters for the trailer), then adds the line `[showing lines A-B of N. Use offset=B+1 to read more.]` when there are lines after B; if the first line is longer than the limit, it returns the head with a "truncated" note, and if there are lines after it the note also says `Use offset=<next line> to read on.` (not an error); a line that only just crosses the body threshold but still fits within 30000 when sharing space with the note/trailer is returned verbatim, instead of getting a fake "truncated" label; an `offset` past the end of the file is an error, with a message stating the file's line count; an empty file returns `""` when offset is 1 (or absent), while offset ≥ 2 is an error "file has 0 lines" |
| `write` | `replaceFile(realTargetIn(cwd, path, protectedPaths), content)` | `dangerous`; blocks paths outside `cwd` and the mte config; writes the one checked real target (links followed once, never re-resolved by the OS) through `replaceFile` like `edit`, which also creates missing parent directories; the approval prompt shows the real target (`realTargetIn`, following links too) + the first 5 lines (no full diff yet), and a non-string `content` shows as `+ (not a string: the tool will refuse)`; `alwaysable: false`: every write asks, there is no `[a]lways` |
| `edit` | replace `old_string` with `new_string` by `slice` at the single match | `dangerous`; `alwaysable: false` (like `write`: a link can make two edits to the same path land in two different files); blocks paths outside `cwd` and the mte config via `realTargetIn(cwd, path, protectedPaths)`, and then reads and writes exactly that real target (not the lexical path); check order: arguments → valid UTF-16 (no lone surrogate) → empty `old_string` → both strings equal → path → `stat` → read/decode → match; `stat` instead of `exists()` to tell `file not found` from `not a file` (directory/FIFO, never opens a FIFO); reads with `bytes()` + `TextDecoder("utf-8", { fatal: true, ignoreBOM: true })`, not `.text()` (keeps the BOM, bad bytes → `not a UTF-8 text file`); exact match, exactly once, overlaps counted (`aa` in `aaa`) → `signal.throwIfAborted()` (stat/read can run past an abort; a cancelled edit never writes); every error branch `throw`s before `replaceFile`, the file stays byte-for-byte unchanged; empty `new_string` deletes; result `edited <path>` |
| `shell` | `spawnTool([process.execPath, "exec", "--", command], ...)` | `dangerous`; spawns through `spawnTool()` (no API key leak, see §8); Bun Shell (bash syntax, runs on Windows without Git Bash); has `timeout`, killed via `signal`; kills the whole process tree (POSIX: process group + SIGKILL; Windows: `taskkill /T /F`); a command starting with `-` is still a command (`bun exec -- <command>`); collects at most ~1,000,000 characters of output, beyond which it cancels the reader, stops the command (kill as on timeout) and reports `output limit reached` with the head of the output; if the command exited by itself right at the limit, the result still reports that the limit was reached (no silent clipping); clips with `cutAt()` so it never leaves half an emoji |
| `search` | `git grep --no-index --no-color --exclude-standard -z -n -I -E -e <pattern> -- :(literal)<path>` | Spawns through `spawnTool()` (like `shell`); works outside a repo too, still respecting `.gitignore`; `-z` so file names are not quoted; git walks through links/junctions, so only results whose realpath equals the ordinary path are kept (no linking: it drops both paths out of `cwd` and duplicates); the pathspec comes from the realpath so letter case is correct; stdout is read chunk by chunk (like `shell.collect()`), keeping the partial record between two chunks, filtering and formatting each hit as it arrives — it does not buffer the whole output (a broad pattern can produce hundreds of MB); once it reaches ~1,000,000 characters it cancels the reader, kills git (on any early exit: limit hit, read error, abort) and returns what it kept; only a complete record becomes a hit, never a dangling row at the end (when the cap is hit it kills git at once, without waiting for the pipe to close), plus a `truncated` note saying the output was cut at the limit, so narrow the path or the pattern (because of the early stop the total hit count is unknown); an enormous record (a 40 MB bundle line) keeps the record's prefix — starting with the path — as a hit and stops, without buffering the whole record; stderr is drained in parallel; abort (including a signal already aborted before starting) → "search aborted"; exit code > 1 is an error, unless we ourselves killed git because the limit was hit |
| `web` | `fetch` GET + `HTMLRewriter` (`url` mode); `POST https://api.tavily.com/search` with `Authorization: Bearer` (`query` mode) | Not `dangerous`: no approval, the agent calls it on its own (web content is untrusted data, not instructions). Schema `required: []`; exactly one of `url`/`query` is checked at run time. `url`: `http`/`https` only, at most 2048 chars once serialized, no credentials (`null` for `url`/`query`/`offset` means absent; `offset: 0` is accepted beside `query`); IP literals and every non-public DNS address are refused, and every redirect is checked again (`redirect: "manual"`, at most 5 hops, `https` → `http` refused); 30s timeout including DNS, 2 MiB body cap, result at most 30k chars (head kept), `offset` in 0-based chars. `HTMLRewriter` drops script/style/noscript/template/svg/iframe (an unclosed `<svg>` ends at the first HTML breakout tag), separates table cells with a space, takes only the first non-SVG `<title>`, and keeps `<pre>` (CRLF → LF, the leading newline dropped); only ASCII whitespace collapses (`&nbsp;` stays as a space); the charset comes only from the header. A network failure is `fetch failed: <host>: <message>` / `search failed: <message>`. `query` needs `TAVILY_API_KEY` and returns title/URL/snippet (at most 5); it never fetches results itself, the model calls `url` to read a page |

`resolveIn(cwd, p)`: `path.resolve`, check each segment via `path.relative` (not `..`, not absolute), then check again that the realpath of the nearest existing ancestor (a `write` target may not exist yet) lies inside the realpath of `cwd`. Symlinks/junctions pointing outside and dangling symlinks are rejected. The "real target" part (realpath of the nearest existing ancestor + the segments that do not exist yet) lives in a single function `realTargetIn(cwd, p, protectedPaths)` (guard.ts): `resolveIn` calls it to check, the tools that write (`write`, `edit`) call it themselves and then read and write exactly that path, and the approval prompt shows exactly it, so what the user reads is what was checked. It is also where `protectedPaths` (the mte config) is enforced, for reads and writes alike: the real target is judged once, so no caller can hold one that skipped the config check (`assertNotProtected` is gone as a separate step). A new tool that needs to read or write files goes through `resolveIn` or `realTargetIn(cwd, p, protectedPaths)` and uses the path it returns.

`replaceFile(real, data)` (guard.ts) is the one way a tool writes a file: it takes the REAL path from `realTargetIn` (so the OS never follows links again at write time), writes the data to a temp file next to it and then `rename`s it over the target, so a failed write (disk full, killed process) leaves the old file whole instead of empty or half-written; on error the temp file is removed. The temp file is named `.mte-<8 random hex>.tmp`, a fixed short name, so a 255-byte target name does not fail with `ENAMETOOLONG`. A target that is a directory is refused with `EISDIR` right after `stat`, before any temp file is created, and an existing file must be writable (`access W_OK`): a read-only file is still refused, as before, even though `rename` alone would replace it. An existing file keeps its permission bits but never `setuid`, `setgid` or the sticky bit (`mode & 0o777`); the temp file is created `0o600` and written under that mode, and only after the data is in is it `chmod`ed to its final mode (the old file's `mode & 0o777`, or for a new file the usual create mode `0o666 & ~umask`, as `Bun.write` would have given it), so a private file is never briefly world-readable and never acquires a special bit. Before `mkdir` (which creates missing parent directories), again before the temp file is created, and again before the `rename`, `realTarget(dir)` must still be `dir`: a link swapped in for an ancestor after the check makes that comparison fail and the write is refused, with nothing created outside `cwd`. Known limits: owner and hard links are not kept (`rename` makes a new inode), and a swap in the instant between the last check and the `rename` is not caught.

Parameters that must be strings go through `str()`; on a wrong type the tool throws an error naming the parameter, and never overwrites a file with a coerced value.

---

## 4. System prompt (`system.md` + `prompt.ts`)

The **fixed part comes first**, the **dynamic part last**, so a router forwarding to Anthropic/OpenAI can cache the beginning.

```
[system.md: fixed]
  role, tool rules, safety, style
[dynamic part: computed once when the session opens]
  cwd, operating system, date, whether it is a git repo
  the contents of ~/.mte/AGENTS.md and <cwd>/AGENTS.md
```

`buildSystem(cwd, opts?)` reads `system.md` with `Bun.file(...).text()` (not a text import: its type is not reliable under `bun check`) and builds the whole prompt once at startup. It appends `# Environment` (`cwd`, `os`, local `date`, and whether `cwd` is inside a git repo, detected by walking up for a `.git` directory or file without spawning `git`), then the non-blank contents of `~/.mte/AGENTS.md` (global) and `<cwd>/AGENTS.md` (project), in that order. `index.ts` passes the string to `createAgent({ system })`; the agent keeps its own history (without the system message) and puts it first in **every** request. Switching models or reasoning levels does not rebuild it.

Do not put anything that changes per turn (time of day, `git status`) into the system prompt: it loses the cache.

---

## 5. Memory

**a) Long-term: `AGENTS.md`** (the common convention of Codex, opencode...)

- `~/.mte/AGENTS.md`: the user's general preferences
- `<cwd>/AGENTS.md`: the project's conventions
- Loaded into the dynamic part of the system prompt.
- There is no separate memory tool: the model uses `write` to edit `AGENTS.md`; the user can open it and read or edit it.

**b) Session history: JSONL** (`session.ts`)

- Each message is appended to `~/.mte/sessions/<id>.jsonl` as soon as it is produced (a crash loses nothing).
- `/resume` lists recent sessions, reads the file, and reloads `agent.messages`.

---

## 6. Context (`context.ts`)

Three layers, cheap first, expensive last. They run in the loop **before every model call**.

| Layer | When | What it does | Calls the LLM? |
|---|---|---|---|
| 1. Clip output | Every tool run | Limit to 30KB | No |
| 2. Prune | Past ~60% of context | Replace old tool results with `[pruned: read src/x.ts]` | No |
| 3. Compact | Past ~80% or `/compact` | LLM summarises older turns; keeps system + summary + a few recent turns | Yes |

- **Token counting**: prefer `usage` from the API; if the router does not return it, estimate as `characters / 4`.
- **Context size**: `CONTEXT_WINDOW` in mte's `.env` (default 128000; see §8); mte cannot know the model behind the router.
- **Cut boundary** only right before a `user` message, and never separates an assistant message with `tool_calls` from its tool results.
- **Invariant for context pruning (§6)**: while the request still has `tools`, reasoning fields must not be dropped from an assistant message: DeepSeek returns 400, OpenRouter loses the `signature`.
- **What the summary keeps**: the user's goal, files changed, decisions made, work still in progress.

---

## 7. Terminal UI (`ui.ts`)

`readline` + `styleText` from `node:util` (both live in `index.ts`; `ui.ts` contains only functions that return plain strings, pure except `formatApproval` because it asks the file system where the `write` prompt would really write), no dependencies. The loop and the UI are separated by `onEvent` / `approve`.

*(The mock-up below is the PR 6–9 version; the current interface follows §7c.)*

```
mte · model claude-sonnet · localhost:20128
cwd C:\project · /model · /exit · ctrl+c stops the turn

› find the chat function declaration, then add a timeout

Let me look first.
● search "function chat"
  └ src/provider.ts:12
● write src/provider.ts
    - const res = await fetch(url, { method: "POST", body })
    + const res = await fetch(url, { method: "POST", body, signal: AbortSignal.timeout(60_000) })
┌ shell wants to run: bun test
└ allow? [y]es / [n]o / [a]lways
● shell bun test
  └ 3 pass · 0 fail (+12 hidden lines)

Added a 60s timeout to chat(), tests still pass.

› type a message…
ctrl+c stops the turn · /clear · /model · /exit            12.4k tokens · 3 turns
```

The animated spinner and the fixed bottom bar are hand-written with ANSI strings in `term.ts` (see §7b), not Ink/OpenTUI: the repo has no dependencies beyond Bun and git. *(The owner decided this in PR 7.)*

**Done (PR 6)**: banner, git warning, `[y/n/a]`, `/model`, `/exit`, steering/follow-up. Not done: `/help`, `/clear`, `/resume`, `/undo`, the token bar, Alt+Enter, the full `write` diff (it shows the path + first 5 lines). The mock-up above is the target; the current version differs in that: there is no `-`/`+` diff for `write` (only the path and the `+` lines), there is no token bar and no `/clear`, and `… (+N hidden lines)` sits on its own line; the `tool_start` line does not add quotes around the arguments (`● search function chat`); for `write`, the box `┌ write wants to run: <real target>` with the `+` lines appears BEFORE approval, and only after approval comes `● write <path as the model sent>` and the result line; there is no `type a message…` hint line.

---

## 7b. Bottom-pinned prompt bar (`term.ts`, PR 7)

**When it is on.** When `stdin.isTTY && stdout.isTTY` and `NO_TUI` is not `1`. Every other case (pipe, CI, the whole existing test suite) uses the line mode in §7/§8, without changing a single byte. `NO_TUI=1` is the escape hatch when a terminal draws the bar wrongly. A terminal that reports 0 columns or 0 rows (a PTY with no size set: `docker exec -t`, `script`, some CI) also uses line mode: `isTui()` requires `columns > 0` and `rows ≥ 4` (below 4 rows the bar and the scroll region cannot both fit, so line mode it is). Readline is created only when a line really needs reading (the wizard, or line mode) and is closed when the bar comes up. In TUI mode with an existing config it does **not** exist: readline swallows half a typed line when it is closed, so characters typed while the config is still being read must be left for the bar to read (the console keeps them, and those bytes reach the bar after entering raw mode). If the wizard does run, the queued lines are handed to the bar as submissions (`Term.send`).

**Layout.** The `rows × cols` screen splits into two parts. On top is the scroll region: rows `1` to `rows - h`, set with DECSTBM `ESC[1;{rows-h}r`. Below is the bar, `h` rows high, made of: top border, 1 to 5 input rows (growing with content), bottom border, status line. Border style, `running` position, status line and size scale follow §7c.

```
◆ … output scrolls here (banner, answers, tool blocks, approval box) …

───────────────────────────────── ⠋ running
› stop, do it differently▌
────────────────────────────────────────────
C:\mte-try                    deepseek-flash
```

- **A single write path for output.** Everything mte prints (streamed text, tool lines, approval box, `↳`, errors, banner) goes through one function. That function saves the cursor, jumps to the end of the scroll region, writes, then puts the cursor back where it belongs in the bar. No other path writes straight to `stdout`, so output never draws over the bar. Command output (`/model`, error lines, the approval box) goes through `writeLine`: it emits a newline first when the line above is unfinished, so an answer that ends mid-line followed by `/model` does not glue together as `modelmodel: …`. The last grapheme of a delta that the next delta can still join is held back for that delta: it ends with ZWJ or VS16, is a lone flag character (regional indicator), or is an emoji presented as emoji (`\p{Emoji_Presentation}`, like 😀 👨) that a ZWJ at the start of the next delta could join. Letter-like characters such as ©, ™, ✔, ▶ are not held. `writeLine` treats the held part as an unfinished line (a newline before printing). Thus `col` counts a joined grapheme exactly once, even when the split is before a ZWJ (`👨` | `\u200d👩`) or between the two halves of a flag. If the next delta does not join, the held part is written before it; at the end of the turn the held part is flushed.
- **Resize** (`stdout` emits `resize`; batching and the clear region follow §7c): recompute `h` and the scroll region, redraw the bar at the new bottom row. In a short window the bar shrinks by the rule of `renderBar` below, and the scroll region always keeps at least 2 rows (xterm, VTE and tmux ignore a 1-row DECSTBM).
- **First draw and when the bar changes height.** The first draw pushes the old screen up by exactly `h` lines before drawing the bar, so whatever the shell printed stays on screen (no alt screen: output must stay in the scrollback). When the bar grows, the last output line scrolls up to sit against the bar; when the bar shrinks, the scroll region scrolls down (`ESC[nT`) so output sits against the bar, leaving no gap. A bar height change does not lose the column of an unfinished output line: that line moves with it, and the next delta continues right after its last character instead of overwriting the start of the line. Only a window resize makes output start a new line.
- **Restore the terminal.** Every exit path (`/exit`, Ctrl+C while idle, Ctrl+D, EOF, SIGTERM, SIGHUP, `crash`) does: erase the bar's rows (so no "dead bar" is left on screen), reset the scroll region `ESC[r`, turn off bracketed paste `ESC[?2004l`, show the cursor, turn off raw mode, move the cursor to the very bottom. The exit code is as in §8. `crash` calls `close()` BEFORE printing the stack; otherwise the stack is printed over the bar and is unreadable. After the stack, whatever the running turn still reports (errors, `crash: the running turn was aborted`) is still printed, below the stack; only the redundant `› ` prompt of line mode is gone.

**Reading keys** (`parseKeys(text) → { events, rest }`, pure). Input is an already decoded string: the caller uses `TextDecoder` with `stream: true`, so UTF-8 cut between two chunks never reaches here. An incomplete escape sequence at the end of a chunk is returned in `rest`, and the caller prepends it to the next chunk. The events:

| Key | Input bytes | Event |
|---|---|---|
| printable character (including Vietnamese, emoji) | — | `{ kind: "text", text }` (a run of consecutive characters merged) |
| Enter | `\r` (or `\n`) | `enter` |
| Backspace | `\x7f` or `\b` | `backspace` |
| Delete | `ESC[3~` | `delete` |
| ← → ↑ ↓ | `ESC[D/C/A/B` or `ESCOD/C/A/B` | `left`, `right`, `up`, `down` |
| Home / End | `ESC[H`, `ESC[1~`, `ESC[7~`, `ESCOH`, `\x01` / `ESC[F`, `ESC[4~`, `ESC[8~`, `ESCOF`, `\x05` | `home`, `end` |
| Tab | `\t` | part of `text` (like Tab in a paste, not dropped) |
| Ctrl+C / Ctrl+D | `\x03` / `\x04` | `ctrlC`, `ctrlD` |
| Paste | between `ESC[200~` and `ESC[201~` | `{ kind: "paste", text }`: one event, CRLF and CR become LF, control characters inside are text, not keys |

An unrecognised escape sequence is skipped and produces no garbage text. `ESC O` reads parameter bytes (`0x20`-`0x3f`) and then a final byte just like CSI, so `ESC O 2 P` (Shift+F1 on Konsole, old xterm) or `ESC O 1;5A` is an unknown sequence: the whole sequence is dropped, it does not become the text `2P`. An unknown `ESC x` drops exactly one grapheme cluster (`Intl.Segmenter`), not one code point: `ESC` + a skin-tone emoji, a flag, a ZWJ family or a letter with a combining mark does not leave half a cluster as typed text; a cluster split across two chunks by the terminal is a known limitation (if the second half arrives on its own it becomes text). `ESC [ [` + one final byte is F1-F5 on the Linux console: an unknown sequence, the whole sequence is dropped, it does not take the second `[` as the final byte and then type the following letter as text. A paste without `ESC[201~` yet has all of that part in `rest`; past 1 MiB with still no `ESC[201~`, the part received so far is returned as one `paste` event (with the pure `parseKeys`, that is the entire remainder of the string), so a broken terminal cannot leave the bar frozen and hold unbounded memory. After that `createTerm` still treats the bytes that follow as belonging to the over-cap paste: they are dropped and never become keys (a CR in there is not Enter, an `/exit` line is not a command), until `ESC[201~` arrives or input goes silent for 100 ms. Only then are keys read again, so a Ctrl+C pressed afterwards still works. The first time bytes are dropped, mte prints one line into the scroll region: `paste over 1 MiB: the rest was dropped`. An open paste that goes silent for 2 seconds (`PASTE_STALE`) is also a broken paste, but under a different rule: the part received goes into the draft as text, and every byte that arrives afterwards also goes into the draft as text — CR/LF is a newline, CRLF and CR normalised as in a paste body — so they never become keys: no sending, no command, no answer to an approval question. That "paste not closed" state ends when `ESC[201~` arrives (dropped, not typed) or when the user presses a key a paste cannot contain — Ctrl+C, Ctrl+D, Esc on its own, or an arrow / Home / End / Delete key (a complete escape sequence that forms a key) — that key works as usual; printable characters and Enter do not end it (Enter is a newline). Meanwhile the status line says `paste not closed: Enter adds a line · Esc to leave`; there is no "dropped" notice line because nothing was dropped. At most the last 5 bytes that could still be the start of `ESC[201~` are kept waiting for the terminator when switching into that state (`markerTail`). `ESC ESC`: the first ESC is a lone Esc key, the second ESC starts a new sequence. Likewise, `ESC` followed by a control byte (below `0x20` or `0x7f`: Ctrl+C, Enter, Backspace, Ctrl+D, Tab…) makes ESC a lone Esc key and that byte still its own key: terminals often pack several keys into one chunk, and a Ctrl+C pressed right after Esc must not be lost. `ESC CR` (and `ESC LF`) is an exception: it is Alt+Enter — one newline in the input box (`{ kind: "text", text: "\n" }`), never sent (the owner decided this in PR 8, so a slip does not send a half-written prompt). An incomplete escape sequence at the end of `rest` (a lone ESC, or `ESC [`, `ESC O` without a final byte; an open paste does not count) waits another 50 ms: if nothing arrives it is dropped, so a key typed right after it is not swallowed as its final byte. `createTerm` does this (the pure `parseKeys` has no clock), and while a paste is open it scans only the new part of the paste, not from the start again. The result does not depend on where the terminal cuts chunks: the same byte sequence cut anywhere gives the same key sequence and the same content sent. A dangling part of the previous chunk (an incomplete escape sequence) is never pasted into a paste body; text typed before `ESC[200~` in the same chunk is never lost, even when that paste exceeds the cap. (fix(term): a stale paste's tail is pasted text, never keys (review r4 R1))

**Line editing** (`edit(state, event) → { state, submit? }`, pure). `state` holds `text`, `cursor`, `history` and the position in history. The cursor and deletion follow **grapheme clusters** (`Intl.Segmenter`): a joined emoji or a letter with a combining mark is one step. `enter` returns `submit` with the whole `text` and then empties the input box. Text with at least one non-whitespace character and different from the last entry is added to history. ↑ and ↓ walk the session history; ↓ past the newest entry returns the draft being typed. Editing an entry recalled from history does not change history. `paste` inserts the whole block at the cursor. Inserting text can merge two graphemes into one (a base letter meets a combining mark, one half of a ZWJ emoji), and deleting a grapheme between two others can also merge them (the two halves of a flag either side of a character), so after every insert or delete the cursor jumps to the nearest grapheme boundary forward: a cursor inside a grapheme has nowhere to step, and every arrow and delete key becomes a no-op. Each key segments graphemes only around the cursor, not the whole draft, and that window starts at a real grapheme boundary (not in the middle of a flag run or a cluster longer than the window), so the result matches segmenting the whole string: with a 1 MB draft, one `edit` with an arrow or delete key takes under 20 ms.

**Drawing the bar** (`renderBar(state, { cols, rows, busy, frame, model, cwd, ask? }, memo?) → { lines, cursor: { row, col }, memo }`, pure: `memo` is the previous draw's layout, kept and passed in by `createTerm`; there is no module state, and it is dropped when the bar closes). Every line has width `Bun.stringWidth(line) ≤ cols` (display width, not `.length`). The number of input rows is the number of text rows needed after wrapping by `cols`, at most 5. Past 5, only the 5 rows containing the cursor are shown, and only the part around those rows is built: `renderBar` with a 1 MB draft of Latin or Vietnamese text builds in under 50 ms; with 1 MB of all emoji, CJK, tabs or combining marks, under 250 ms (the owner decided this in PR 8: this kind of draft is rare, and reaching 50 ms would require per-row caching). A newline is always a newline, in every script. All text in the bar goes through `clean()`. Status line *(PR 7–9 version; the current version is in §7c)*: while running it is `{spinner} running`, while idle it is `idle`, when a paste has gone 2 seconds without a terminator `paste not closed: Enter adds a line · Esc to leave`, then `· model · cwd`; cwd is clipped from the left with `…` to fit `cols`, and `\t`/`\n` in model or cwd become spaces before width measurement (one line, no broken layout). The cursor is placed AFTER knowing whether the grapheme wraps, so the cursor sits at the right spot when the break is on the next row instead of the last column of the row above. When `ask` has a value (waiting for tool approval), the first input row starts with the approval question instead of `› `. The spinner changes frame only while running, at most 10 times per second; while idle no timer runs. Each spinner frame rewrites only the **status line** (place the cursor on that row, `ESC[2K`, the status line, then return the cursor to the bar), not the whole bar (a large draft would flicker, and over SSH every row is a repaint). The full `draw()` runs only when the input box, cursor, `ask`, size or `busy` changes; the rendered input rows are cached by exactly those.

**Semantics unchanged from §8.** A `paste` only inserts a block into the bar, it does not send immediately: the user reviews or edits it and then presses Enter. Enter sends the whole bar content through `routeBlock(text.split("\n"), busy)`: one line is handled like `routeInput`, several lines are never a command. In TTY mode this mechanism replaces line gathering with `setImmediate`. A terminal without bracketed paste support sends a paste as characters with Enter mixed in, so an Enter followed immediately by another key (in the same chunk, or within 15 ms) is a newline in the input box, not a send; CRLF is one newline. Only an Enter after which nothing arrives for 15 ms sends, and that deadline counts from when the chunk containing the Enter was fully processed (after that chunk's own bar draw, so the time to draw a large draft does not count as nothing arriving), and it does not move when a chunk turns out to contain nothing. "Something arriving" counts an open paste (same chunk or not); an open escape sequence must be waited for: if it completes into a key, that is something arriving (a newline, before that key), if it completes into no key it does not count, and Enter sends as soon as that is known. That newline always stays in the right order, before whatever comes after it. An LF that is only the second half of a CRLF (dropped) does not count as something arriving, and is dropped only if it arrives within those 15 ms: a Ctrl+J pressed later is still Enter. A pending Enter is applied immediately (sending the draft as it was when Enter was typed) when stdin ends, and when an approval question comes up, so an Enter meant as a steer never becomes an empty answer to the approval question. While idle, the sent sentence is printed back into the scroll region as `› <sentence>` (through `clean()`), because raw mode does not echo typed characters. While running, the sentence sent is a steer and still prints the `↳` line as before. Tool approval: the content box is printed in the scroll region, the question lives in the bar, and the answer is typed in the bar under exactly the rules in §8 (empty Enter is "no", `a` on `write` asks again, an unclear answer asks again). When the question comes up, the draft being typed is put aside and the input row starts empty (a `y` draft never approves a tool by itself); when the answer is done, the draft comes back. Approval answers do not go into history, so ↑ does not recall `y`. When stdin ends, queued submissions are still processed to completion before `read()` returns `undefined`. Ctrl+C: while running, stop the turn; while idle, exit with code 0. Ctrl+D: only works when the input box is empty; while idle it exits with code 0, **while running it is ignored** (stopping a run is Ctrl+C's job). *(Unlike line mode, where EOF mid-turn exits with code 1: the owner decided this in PR 7 so a slip does not kill a long turn.)*

**Exact signatures** (tests follow exactly these types):

```ts
type Key = { kind: "text" | "paste"; text: string }
  | { kind: "enter" | "backspace" | "delete" | "left" | "right" | "up" | "down" | "home" | "end" | "ctrlC" | "ctrlD" };
type Editor = { text: string; cursor: number /* UTF-16 position in text, always on a grapheme boundary */; history: string[] /* oldest first, newest last */ };
type BarMemo = { text: string; cols: number; prefix: string; pad: string;  // the previous draw's layout: this exact draft, this exact cols/prefix/pad
  g: { rows: string[] /* text of each row */; starts: number[] /* text offset each row starts at */; total: number /* row count */; cur: { row: number; col: number } } };  // internal `Layout` of term.ts, not exported
export function initEditor(): Editor;                                   // text "", cursor 0, history []
export function parseKeys(text: string): { events: Key[]; rest: string };
export function edit(s: Editor, k: Key): { state: Editor; submit?: string };   // does not mutate s (returns a new state)
export function renderBar(s: Editor, o: { cols: number; rows: number; busy: boolean; frame: number; model: string; cwd: string; ask?: string }, memo?: BarMemo)
  : { lines: string[]; cursor: { row: number; col: number }; memo: BarMemo };   // row: index into lines; col: display column, both from 0; memo: pass back on the next draw
```

`lines` from top to bottom: `lines[0]` is the top border, then the input rows, then the bottom border, and finally the status line. The top border is a `─` string, the bottom border is a `─` string (§7c). The first input row starts with `› ` (or with `ask` while waiting for approval); continuation rows indent 2 columns. `lines` may contain SGR colour codes; width is measured with `Bun.stringWidth`, which ignores colour codes. `rows` is the screen height: `lines.length` never exceeds `rows - 2`, so the scroll region always keeps at least 2 rows. The number of input rows is limited by the remaining room, and there is always at least 1. When `rows < 6` both borders are dropped: the bar is just the input rows and the status line; the maximum number of input rows follows the scale in §7c. A screen shorter than 4 rows is not supported.

**Tests.** The pure part has unit tests. E2E runs in a real PTY (`Bun.spawn({ terminal: { cols, rows, data } })`, also on Windows via ConPTY) with a fake router: the bar sits on the bottom rows; a long stream does not draw over the bar; text typed during the stream appears only in the bar and reaches the model as a steer; a multi-line paste is one prompt; approval `y`/`n` typed in the bar; a PTY resize redraws the bar at the new bottom; on exit, the final output has `ESC[r` and the right exit code; `NO_TUI=1` in a PTY runs line mode.

---

## 7c. Compact interface (PR 10)

The owner decided on 2026-11-19/20. This section **wins** over anything in §7, §7b, §8 that says otherwise about layout, displayed strings, approval and tool results. Logic not stated here (reading keys, line editing, paste, routing, fail-closed approval, `clean()`, exit code) stays as it is.

### Target screen

```
hello guys !

◆ Checking the tree first.

  $ git status                                           ← tool block: grey background to the right edge, default text colour
  └ On branch main
    nothing to commit, working tree clean

  read src/term.ts                                       ← second block, one blank row after the previous block
  └ 997 lines

───────────────────────────────────────────────────────── ⠋ running
› also run the tests▌
────────────────────────────────────────────────────────────────────
~/mte                                                  deepseek-flash
```

While asking for approval, the input row is `Allow shell: bun test?  [y]es [n]o [a]lways▌`; the full command sits in the grey block above, shown exactly once.

### Header

The first line mte prints (both TUI and line mode) is exactly `hello guys !`, then one blank line. There is no more `mte · model …` line, no base URL host, no `cwd … · /model · /exit …` line. The git warning (if any) is printed right after, as before.

### Bar (`renderBar`)

The signature grows one optional field: `renderBar(s, { cols, rows, busy, frame, model, cwd, ask?, home? }, memo?)`, with the same result as before. `lines` from top to bottom: [top border], input rows (≥ 1), [bottom border], status line. `lines` may contain SGR; every measurement below is on text with SGR removed, width by `Bun.stringWidth`.

- **Borders.** Both borders are `─` (U+2500, thin mid-cell line), as in the PR 7–9 version; each border is exactly `cols` columns wide, drawn dim. The owner tried `▁`/`▔` (too tight) and `⎼`/`⎻` (2026-11-20) and then settled on keeping the original wide spacing.
- **`running`.** While `busy`, the top border ends with `" " + FRAMES[frame % 10] + " running"` against the right edge (`─` fills the rest, the total is still exactly `cols`); the spinner is `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`. When `cols < 12` (the text does not fit but at least 2 `─` columns remain), only `" " + spinner` sits against the right edge, without the word `running`. While idle the top border is only `─`, with no text (the old idle labels are gone). Toggling `busy` does not change the bar's row count. Each spinner frame rewrites only the row containing `running` (the top border, or the status line when there is no border).
- **Size scale** (`rows` is the whole screen height):
  - Borders exist if and only if `rows ≥ 6`.
  - Maximum input rows `maxIn = clamp(⌊rows / 4⌋, 1, 5)` (24 rows → 5, 10 → 2, 6–7 → 1, 4–5 → 1). The scroll region always keeps at least `rows − (maxIn + 3)` ≥ 2 rows.
  - No borders (`rows` 4–5): the bar is 1 input row + the status line, and `running` moves to the status line (see below).
- **Status line.** cwd on the left, model on the right, both dim, width ≤ `cols`, never wrapped. When both are present, the model sits against the right edge (the line is exactly `cols` wide) and is at least 1 column away from cwd.
  - displayed cwd: if `home` has a value and cwd equals `home` or starts with `home` + a separator (`/` or `\`), that part becomes `~` (`/home/a` → `~`, `/home/a/x` → `~/x`, but `/home/ab` stays as it is). If there is not enough room it is clipped from the left with `…` (keeping the tail, where the directory name is).
  - A model wider than its space is clipped from the left with `…` (keeping the tail, like cwd); the right part never makes the line exceed `cols`.
  - `cols < 40`: drop cwd, keep only the right part. `cols < 20`: drop the model too.
  - No border and `busy`: the right part is `⠋ running · model` (or just `⠋ running` when `cols < 20`).
  - The unclosed-paste notice (`paste not closed: Enter adds a line · Esc to leave`) replaces cwd on the left.
  - `\t`/`\n` in model or cwd become spaces; all text goes through `clean()`.
- **Input rows.** As in §7b (wrap by `cols`, continuation rows indent 2 columns, a window of ≤ `maxIn` rows always containing the cursor). Plus:
  - **Pending-wrap row**: an empty input row that exists only to place the cursor after a just-filled row is shown only when the cursor is there; it never pushes text or the question out of the window when the cursor is not there.
  - **Cursor before `\n` on a full row**: two different cursor positions never draw into the same cell (cols 6, `"abcd\nef"`: cursors 4 and 5 are in two different cells).
- **Approval question (`ask`).** The first input row starts with the question, clipped to at most `cols − 4` columns so the answer has room on the same row. With an answer up to 3 characters (`yes`), the question is always inside the window at every size `cols ≥ 10`, `rows ≥ 4`.
- **One memo.** The previous draw's layout lives in one place only; closing the bar (`restore`) drops it.

### Resize

- Bursty `resize` events (an IDE firing continuously while a panel is dragged) are batched: the bar is redrawn only after no new `resize` for 50 ms, and drawn exactly once for the whole burst.
- Redraw after resize: set DECSTBM again for the new size; clear from row `top = max(1, rows_new − min(rows_new, h_old × k) + 1)` to the bottom (`ESC[top;1H` + `ESC[J`), where `h_old` is the old bar height and `k = ⌈cols_old / cols_new⌉` when narrowing (terminal reflow turns each full row into `k` rows), `k = 1` when widening. When the old bar's first row is still on the new screen and sits above `top` (the window grew taller: the old bar stayed at its old row, above the new bottom), the clear region starts at that row instead of `top`; when shrinking, this rule coincides with the formula. Then draw the new bar. After any sequence of resizes, the screen has only one bar, at the bottom, with the draft and the approval question intact.
- Output already in the scroll region is not redrawn. The tool block uses `ESC[K` (down), so reflow does not create extra grey rows.

### Model answers

Each text segment from the model (turn start, or the first segment after a tool block) opens with `◆ ` at the start of a new line, with one blank row above. An empty delta does not open a segment. Text still streams as before, `clean()` as before.

### Tool blocks

Every line of a tool (block head, approval details, result) is part of one block:

- Each row of the block: set the background `ESC[48;5;236m`, `ESC[K` (erase the whole row with that background colour, so the background covers to the right edge without padding spaces), then write `"  " + text`, then `ESC[0m` before the newline. Erase BEFORE the text, because a row exactly `cols` wide leaves the cursor in the pending-wrap cell and an `ESC[K` after the text would erase the last character (pi found this in step 6). Default text colour, no cyan/dim/red. Long text wraps at `cols − 2` when writing, each wrapped row also has the background and indents 2.
- **Block head** (`formatToolHead(call, cwd)` in ui.ts, one line, clipped at 160 columns like the old `formatToolStart`): `shell` → `$ <command>`; `read` → `read <path>`; `write` → `write <real target>`; `edit` → `edit <real target>`; `search` → `search <pattern>`; `web` → `web <url>` (or `web search "<query>"` when only `query` is given, so it never reads like the local `search` tool); other tools → `<name> <arguments>`. Collapse whitespace, `clean()`.
- **Result**: as the old `formatToolEnd` (first 3 lines, `… (+N hidden lines)`, last line; `✗` for errors instead of `└`), rows in the same block as the head, with no blank row in between.
- **Spacing**: one blank row (no background) before each block and after each block; three tools in a row are three separate blocks.
- **Each block head appears exactly once**: the UI remembers the `call.id`s whose head was shown. `tool_start` for a call whose head was already shown (through approval) prints nothing; `tool_end` for a call whose head was not shown (skipped because of a steer, aborted, bad JSON, denied before asking) prints the block head first and then the result.
- `Term.block(text: string): void` writes `text` (several lines) as block rows in the scroll region, starting at the beginning of a line (like `writeLine`). Line mode and `NO_COLOR` differ from a TTY in having no SGR/`ESC[K`: same text, same 2-column indent, same blank rows.

### Approval

- **In the scroll region**: one tool block, and the argument is shown **once**. `shell`: the block head is `$ ` + the whole command, wrapped at a maximum of 20 lines + `… (+N hidden lines: command too long, deny if unsure)` (no extra `$ …` shortened line repeating the command); `write`: block head `write <real target>` (wrapped, not clipped), then 5 `+` lines + `(+N more lines)`; `edit`: block head `edit <real target>` (wrapped, not clipped), then the lines that really change: the lines both sides share at the top and bottom (models pad `old_string`/`new_string` with context) are left out and counted in one `(N same lines above)` / `(N same lines below)` row (`line` when N = 1), then at most 3 `-` lines + `(-N more lines)` and at most 3 `+` lines + `(+N more lines)`, with `- (no lines removed)` / `+ (no lines added)` for a pure insertion/removal, an empty `old_string` shown as `- (empty: the tool will refuse)` and an empty `new_string` as `+ (deletes the matched text)`, and a non-string side as `- / + (not a string: the tool will refuse)`; when trimming leaves nothing (only a final newline differs), both sides are shown whole; a `\r` ending a line is not printed; other tools: block head `<name> <argument>`, argument clipped at 500. For a tool that can be remembered, add a final row `[a]lways = every <tool> call, for the rest of the session`. No more `┌`/`└ allow?`.
- **Question** (`formatAsk(call, alwaysable, cwd)` in ui.ts): `Allow <tool>: <arg>?  [y]es [n]o [a]lways`, dropping ` [a]lways` when `alwaysable === false`. `<arg>` is the main argument (like the block head but without `$`/the tool name), whitespace collapsed, `clean()`, clipped to 40 columns with `…`; `write` and `edit` use the real target.
- TUI: the question lives in the input row (`term.ask`). Line mode: the question is printed on its own line right after the block, followed by a space, and the answer is typed on that line.
- The approval block and the question never draw over the bar or get hidden by it: the block fits entirely in the scroll region, the question only in the input row.
- An unclear answer asks the same question again, in the same place; all fail-closed rules in §8 are unchanged.

### English strings

Every string the program prints is English (the design docs are in English too). Table of exact strings:

| Where | String |
|---|---|
| running | `⠋ running` |
| paste over the cap | `paste over 1 MiB: the rest was dropped` |
| paste not closed | `paste not closed: Enter adds a line · Esc to leave` |
| result's hidden lines | `… (+N hidden lines)` |
| command too long | `… (+N hidden lines: command too long, deny if unsure)` |
| write has more lines | `(+N more lines)` |
| edit: unchanged context | `(N same lines above)` / `(N same lines below)`, `line` when N = 1 |
| edit: one side unchanged | `- (no lines removed)` / `+ (no lines added)` |
| edit: empty or non-string side | `(empty: the tool will refuse)`, `(deletes the matched text)`, `(not a string: the tool will refuse)` |
| write outside cwd | `(outside the working directory or invalid: the tool will refuse)` |
| always | `[a]lways = every <tool> call, for the rest of the session` |
| git: inside `.git` | `inside the .git directory, not a working tree` |
| git: not a repo | ``⚠ This folder is not a git repo (git is used for undo). Run `git init` to enable it.`` |
| git: exit code | `git exited with code N` |
| git: other error | `⚠ Could not check git: <why>` |
| wizard: opening | `Config will be written to <file>` |
| wizard: base URL | `OPENAI_BASE_URL (e.g. http://localhost:20128/v1): ` |
| wizard: key | `OPENAI_API_KEY (leave empty for a local router): ` |
| wizard: model | `MODEL (model name on the router): ` |
| wizard: Tavily key (first run) | `TAVILY_API_KEY (Tavily Search key — create one at https://app.tavily.com/home, paste it here; Enter to skip, web search will be off): ` |
| wizard: Tavily key (`--setup`) | `TAVILY_API_KEY (Tavily Search key — https://app.tavily.com/home; Enter keeps the old key): ` |
| wizard: Tavily left empty | `web search off: TAVILY_API_KEY is not set (URL fetch still works). Create a key at https://app.tavily.com/home to enable web search.` |
| wizard: invalid value | `invalid value, try again` |
| wizard: cannot save | `this value cannot be saved correctly in a .env file, change it and try again` |
| wizard: value pair | `  these values cannot be written together to the .env file (their quotes interfere), start again` |
| wizard: old file | `the old file has a multi-line value containing a wizard variable name; fix it by hand or delete the file, then run --setup again` |
| `--setup` overwrite | `overwrite <file>? [y/N] ` |
| `--config` missing | `config file not found; use --setup to create it` |

Strings that were already English (`model: …`, `Error: …`, `stdin closed: the running turn was aborted`, `↳ steer: …`) stay as they are.

---

## 8. Entry point (`index.ts`): config, wizard, REPL

- **Config belongs to mte, not to cwd.** The single source is one file, read with `parseEnv` from `node:util`: the path comes from argv `--config <file>` or `--config=<file>` (`util.parseArgs` strict: an unknown flag or a missing value prints one line naming the flag and then exits non-zero, never falling back to the default config or the wizard), defaulting to `<mte repo>/.env`. No config variable is read from `process.env` (not even the file path): Bun loads the cwd's `.env` into `process.env` by itself, so a project that can set the config path can redirect mte's model and key. So that the project's `.env` (`HTTP(S)_PROXY`, `NODE_TLS_*`...) also does not leak into mte's own `fetch`, the shebang is `#!/usr/bin/env -S bun --no-env-file` and the `start` script is `bun --no-env-file src/index.ts` (verified: the `bun link` shim on Windows keeps the shebang's flag).
- **Variables**: `OPENAI_BASE_URL` (required, must be an `http:` or `https:` URL), `MODEL` (required); `OPENAI_API_KEY` (default empty, a local router needs none); `TAVILY_API_KEY` (optional; without it `web` `url` mode still works and `query` mode is a configuration error; read only from mte's config file, never `process.env`, see "Key protection" below); `CONTEXT_WINDOW` (default 128000; currently only validated, not used until context.ts); `IDLE_TIMEOUT_MS`, `CONNECT_TIMEOUT_MS` (optional, integer >= 0, 0 = no timer); `REASONING_FORMAT` (optional, one of `openai`/`deepseek`/`openrouter`, default `openai`: the body shape, env-only so a session cannot change it); `REASONING_EFFORT` (optional, the starting level: `default`/`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`; empty or `default` = send no field; `/thinking` overrides it within the session). Both are trimmed + lowercased; an unknown value is a startup error naming the variable and the value; `REASONING_FORMAT` without `REASONING_EFFORT` is valid (nothing sent until `/thinking`). Config errors: one line `Error: ... (file path)` naming the variable, on stderr, exit 1, no stack.
- **Explicit `--config`**: if the user passes `--config` and the path does not exist, print an error naming the path with the hint `use --setup to create it` and exit 1, without asking the 3 questions and without creating a file (a mistyped path must not silently open the wizard). If the path is a directory (not a file), the error is `config path is not a file`, even with `--setup`. With no flag and no file at the default path, the wizard runs by itself. Only an ENOENT error means the file does not exist yet; other errors (EACCES, ENOTDIR, ELOOP...) exit at once with that exact error, without opening the wizard.
- **`--setup`** (`parseArgs`: `setup` is a boolean): always runs the wizard and writes to `--config <file>` or the default path. Before asking anything (`ensureWritable`), the target must be writable: the NEAREST existing ancestor must be a writable directory (a missing directory is created by the write itself, so `--config <new directory>/.env` still works), and the target file, if it exists, must not be read-only; otherwise print `config file is not writable: <path>` to stderr, exit 1, without asking for the key (Windows cannot read directory permissions this way, but a read-only file is still caught). If the file exists, first ask `overwrite <path>? [y/N]`; only `y`/`yes` writes, any other answer exits 0 without touching the file. The wizard replaces exactly 3 keys `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `MODEL` (including the `export X=` form); every other line (`CONTEXT_WINDOW`, timeouts, comments, blank lines, multi-line quoted values) is kept byte for byte, without CRLF normalisation. The write is atomic (the only way to write, including the first run): an old `<file>.tmp` is deleted first so the temp file is always created fresh, then `Bun.write` writes the content with `mode: 0o600` AND on POSIX `chmodSync(tmp, 0o600)` right before the rename (Bun.write does not guarantee applying the mode at creation — CI saw a 0644 file; Windows has no mode, so the file keeps the directory's ACL), the new content is written there and renamed over the old file, so an error halfway does not lose the config; if the write or rename fails, the `.tmp` is deleted (never leave the API key behind in a temp file; `.env.tmp` is also in `.gitignore`). Renaming replaces the file, so a `--config` that is a symlink becomes a regular file (the link target keeps the old version) and a file in an unwritable directory errors out (acceptable). If a multi-line value in the old file contains the name of one of the three keys, it stops before asking and writes nothing.

  Result for the three inputs (`--config` passed?, `--setup`?, file exists?):

  | `--config` | `--setup` | file exists | result |
  |---|---|---|---|
  | no | no | no | wizard runs |
  | no | no | yes | read the file |
  | no | yes | no | wizard runs |
  | no | yes | yes | asks `overwrite <path>? [y/N]`, then the wizard |
  | yes | no | no | error, exit 1 (hint `use --setup to create it`) |
  | yes | no | yes | read the file |
  | yes | yes | no | wizard creates the file |
  | yes | yes | yes | asks `overwrite <path>? [y/N]`, then the wizard |
  | any | any | is a directory | error `config path is not a file`, exit 1 |

- **First run** (no file, default path): asks `OPENAI_BASE_URL`, `OPENAI_API_KEY` (may be left empty), `MODEL`, writes the file and enters the session right away (written like `--setup`, see the bullet above: through `<file>.tmp` at mode 0600, then renamed). Later runs ask nothing. A bad URL or an empty MODEL asks again; a value that cannot be saved correctly into the `.env` file also only makes that value be asked again. The whole file is written using the first quote style (no quotes, `"`, `'`, `` ` ``) under which `parseEnv(whole file)` reads back exactly all three values (it checks the whole file, because one line can change how the next line is read, for example an unclosed quote); if no style works (for example a value containing all three quote types), it asks again from the start.
- **`/model <name>`** changes the model for the rest of the session, keeps history, and does not write the file. `createProvider(cfg)` reads `cfg.model` on every request, so `/model` only assigns `cfg.model` (agent and history stay as they are); a new provider that caches `model` at creation would break `/model`. `/model` with no argument prints the current model. A command is the whole line and nothing else (`routeInput`): exactly `/exit` (it takes no argument), exactly `/model` or `/thinking`, or one of those two plus exactly one whitespace-free token (`/model org/model:tag`, `/thinking high`). Every other line starting with `/` (such as `/tmp is full`, `/model is returning 404, why?`, `/exit right now`, or `/help` when it does not exist yet) is a normal prompt (or a steer while running) sent to the model: a sentence never changes the model name or exits the session. These three commands also work while a run is in progress (they are checked before the steer step): `/exit` mid-run stops the run and then exits with code 0; `/model` takes effect from the next request. An empty line while idle just redraws `› `. **Pasting several lines**: lines arriving in the same turn (same chunk, before the event loop goes idle — gathered with `setImmediate`) are joined with `
` into ONE batch (`routeBlock`), and only then classified: a prompt while idle, a steer while running. A multi-line batch is never a command, even when the first line is `/exit` or `/model`: the whole block is text sent to the model. The pending read is kept when the batch ends (no line is lost).
- **`/thinking [level]`** is the third session-only command, with the same strict rule as `/model`: the whole line, and **no** token or exactly **one** whitespace-free token (`routeInput`), so `/thinking about it` or `/thinking high now` is a prompt sent to the model. With no argument it prints `thinking: <format> · <level>` (or `· default (no field sent)`; under `REASONING_FORMAT=deepseek`, `· default (no level field; reasoning_content placeholder still sent on tool-call turns — /thinking none to stop it)`, see the last sentence of this bullet) followed by `levels: <allowlist> (the route may accept fewer)`; the allowlist is `default|none|minimal|low|medium|high|xhigh|max`. `default` removes the field for later requests; an allowlisted level assigns `cfg.reasoningEffort`, effective from the next request (the provider reads cfg per request, the same mechanism as `/model`); an unknown value prints `thinking: unknown level "<x>" (use default|none|minimal|low|medium|high|xhigh|max)` and **keeps the old level**. The command does not change history (old reasoning is still echoed), does not change `REASONING_FORMAT`, does not write the file; `/model` does not clear the level. The level is sent to every model, with no model allowlist: if the gateway does not accept it, it returns 400 and the error shows as usual, with the hint above naming the level and/or the inserted placeholder. It works while a run is in progress too. With `REASONING_FORMAT=deepseek` and a request that has `tools`, the tool-call turn still carries the placeholder `reasoning_content: " "` at every level except `none`, including `default`/unset.
- **Approval** (approval block, compact question and strings per §7c): while waiting for the approval answer, the next stdin line is the answer (never a steer); an unclear answer asks again; an abort signal returns "no"; an empty answer (only Enter) is also "no": Enter never runs a tool. Prompt: `shell` shows the whole command (wrapped by width, not clipped) up to 20 displayed lines, beyond which it adds `… (+N hidden lines: command too long, deny if unsure)` with N being the number of SOURCE lines (separated by newline) not fully shown, and a line shown only in part also counts as hidden; the work is bounded by the shown part (only a prefix enough to fill 20 lines goes through `clean()`, the rest is only scanned to count newlines; `write` takes only the first 5 lines and counts the total by scanning newlines); `write` shows the real target relative to the real cwd (symlinks/junctions are followed, see "Tool results" below) and the `+` lines; `edit` shows the same real target, then the `-` lines (`old_string`) and the `+` lines (`new_string`), at most 3 of each, as in §7c. `a` (always) applies to the whole TOOL NAME for the rest of the session, and the prompt states the scope: `[a]lways: every <tool> call from now on, for the rest of the session`. For `write` and `edit` (`alwaysable: false`) `[a]lways` is never shown and never remembered: typing `a` there is not an answer, the UI asks the same prompt again and sends nothing to the agent (the agent is also defensive, fail-closed: only `yes`/`always` runs a tool, `always` for a tool that cannot be remembered counts as a `yes`, every other value — including `undefined` from a broken UI — is a refusal), so the next write still asks — because a link can make two writes to the same path land in two different targets. A final line ending with `
` is not an extra line: exactly 20 lines ending with a newline have no hidden lines (it used to report `+1 hidden line`); `write` has counted this way from the start. A new `dangerous` tool must add a branch in `formatApproval` (ui.ts), otherwise it falls into the 500-character clip branch and loses its tail.
- **No key leak**: after reading the config, every `process.env` entry whose value equals `OPENAI_API_KEY` is deleted, but only when the key is at least 8 characters long (for a placeholder key such as `true`, `ollama`, deleting by value would delete an unrelated variable, for example `CI=true`). `Bun.spawn` by default uses the env snapshot taken at startup (deleting from `process.env` never reaches a child process), so every child process is spawned through `spawnTool()` (guard.ts), which always passes `env: childEnv()`, a copy of the current env. `TAVILY_API_KEY` is deleted from `process.env` by name before the tools are created, and `childEnv()` drops that name too, so `shell printenv` never sees it.
- **No orphan commands**: stdin EOF, SIGTERM, SIGHUP, `uncaughtException` and `unhandledRejection` (the same `crash` handler) call `abort()`, wait for the run (the agent waits ~1s for tools to clean up), and only then exit. EOF, SIGTERM or SIGHUP while a run is in progress is a failure: print `stdin closed: the running turn was aborted` (or `SIGTERM: ...`, `SIGHUP: ...`) and exit 1; while idle exit 0. A milder exit reason arriving later does not lower an exit code that is already non-zero. `crash` prints the whole stack (only config errors have no stack). Ctrl+C: while running, stop the run; while idle, exit (except while asking for config: the handler is registered only after that step, so Ctrl+C there stops the process with the OS default, not the 0/1 codes listed below). Exit codes: 0 for `/exit`, Ctrl+C while idle, EOF/SIGTERM/SIGHUP while idle, and declining the `--setup` overwrite; 1 for startup errors, EOF/SIGTERM/SIGHUP mid-run, and a crash.
- **Control characters**: everything the model or a tool produces that the UI prints (`tool_start` lines, tool results, the approval prompt, streamed text, error lines, `die()`, git warnings, `↳` lines, the banner) goes through `clean()` from ui.ts: the rule is by Unicode property, not a list: every control (Cc), format (Cf), line/paragraph separator (Zl/Zp) and `Default_Ignorable_Code_Point` character (including bidi, zero-width, soft hyphen, hangul filler U+3164/115F/1160/FFA0, variation selectors, CGJ U+034F, the tag block) becomes a visible form (`\x1b`, `\u{202e}`), CR becomes `␍`, with U+2800 appended (an empty braille cell: draws as nothing but is not default-ignorable). Kept as is: tab, newline, ZWJ (U+200D), ZWNJ (U+200C) and VS16 (U+FE0F, only selects the emoji presentation such as `❤️`): none of them changes order or hides text; and ordinary unicode (Vietnamese, 🚀). Other variation selectors (U+FE00-FE0E, U+E0100-E01EF) are still escaped. Otherwise `rm -rf ~ #<ESC>[2K<CR>bun test` could draw over the command line the user is about to approve.
- **Tool results** (drawn as blocks per §7c; English strings per the table in §7c): the `tool_start` line (`formatToolStart`) only handles the head of the arguments when they are very long (and for `write` and `edit` it shows the real target, see the end of the bullet; `cwd` is the second parameter, defaulting to `process.cwd()` — the agent's cwd, because mte never changes cwd) (it shows more of the head when collapsing whitespace shortens the text), while the result is still produced by processing the whole string. The tool result shows the first 3 lines and the last line (the tail holds the exit code/error, see `clip()`), with `(+N hidden lines)` in between; it only collapses when at least 2 lines would be hidden (one hidden line takes the same space as the marker line itself), so from 5 lines down everything is shown. Only the lines that are shown go through `clean()` (a result can be 30 KB long). The `write` and `edit` approval prompts show the REAL TARGET relative to cwd (`realTargetIn`, following symlinks/junctions too: `innocent/pre-commit` with `innocent -> .git/hooks` shows as `.git/hooks/pre-commit`; not the string the model sent, because a long prefix followed by `/../../.git/hooks/x` would have the important part cut off), wrapped rather than clipped like the `shell` command; outside cwd (the tool will refuse) it shows the original path with a note; then, for `write`, the first 5 lines and `(+N lines)` if there are more, and a non-string `content` as `+ (not a string: the tool will refuse)`; for `edit`, the shared context trimmed into a `same lines` row, then at most 3 `-` lines (`old_string`) + `(-N more lines)` and at most 3 `+` lines (`new_string`) + `(+N more lines)`, with the empty-string and non-string rows of §7c; every line there goes through `clean()` before being clipped to the maximum width (escaping characters makes text longer, so the width must be bounded AFTER escaping). The banner (model, cwd) and the `/model` line also go through `clean()`. A steer or follow-up that is accepted makes the UI print a `↳` line again; after every `/...` command while idle it prints `› ` again.
- **CRLF in streamed text**: `\r\n` is normalised to `\n` before `clean()`, and the final tail of a delta whose pair may arrive in the next delta is held back: a CR (CRLF split across two deltas is still correct) or a lone high surrogate (an emoji split in two stays whole); a tail that never gets a pair goes through `clean()` and is printed before the next output (a lone CR becomes `␍`). Tool output splits lines on `\r?\n`; a `shell` command with CRLF still shows `␍`. The `write` content preview drops a trailing CR on each line, so CRLF content shows like LF in the `+` lines.
- **Bounded exit**: after `abort()` mte waits at most ~2s for the run and then exits, so a stuck run does not hang the exit.
- **Git check** (`checkGit`): ok only when `git rev-parse --is-inside-work-tree` exits 0 and prints `true` (inside a `.git/` directory it prints `false`). "Not a repo" suggests `git init`; other errors (`safe.directory`, missing git...) show git's own error line, without suggesting `git init`. It runs in parallel with reading the config and with `LC_ALL=C` (the `not a git repository` message is matched in English); wait at most 2s before the first prompt line, and if the deadline passes, skip it without a warning (the git process is not killed).
- `main` only runs when `import.meta.main`, so tests can import `loadConfig` / `checkGit`.

### Key protection and deployment (V1)

`TAVILY_API_KEY` is read only from mte's config file (`--config <file>` or the `.env` next to `src/`), never from `process.env` or the project's `.env`. The wizard writes the file with mode `0600` (Windows uses the directory's ACL); on POSIX a config readable by group/other only gets a startup warning `config file is readable by other users; chmod 600 <file>`, it is not fixed silently. The key only travels `loadConfig → ctx.env → Authorization` to the fixed `https://api.tavily.com` (no variable changes the endpoint) and never reaches a model message, a child process, output, a log or an error. Every search redirect is refused, so the key never goes to another host. When the config lives in `cwd`, `read`/`write`/`edit`/`search` refuse its path (through links too); `shell` can still read it if the user approves the command — a known limit. For `shell`: if the config lives in `cwd` (running mte inside its own repo), or a `.env`/`.env.*` in `cwd` or any ancestor of it is the config or a link to it (`bun run` walks up to the nearest `package.json` and loads the `.env` files there, so mte run in `<mte>/src` must still block `<mte>/.env`), `bun exec` and child Bun processes run with `--no-env-file`/`BUN_OPTIONS`, so neither the config nor a project `.env` is auto-loaded; otherwise a project `.env` still loads as usual. **Never put `TAVILY_API_KEY` in a project `.env`**: mte ignores it, but when the config is outside `cwd`, a shell child may load the project `.env` and see the key.

mte is local-first: each person runs their own instance with their own key. A hosted deployment runs one user per instance, mounts a `0600` config and runs `mte --config /run/secrets/mte.env`; never bake the key into an image, CI or repo. V1 supports neither env-only platforms nor several users sharing one key/container.

Known limits: the SSRF guard checks DNS before fetching, but Bun's fetch resolves DNS again, so DNS rebinding is still possible (closing it means speaking HTTP/TLS ourselves — out of V1). Later: `Bun.secrets` keychain, a `TAVILY_BASE_URL` for a search proxy, `TAVILY_API_KEY_FILE`.

---

## Known risks

- Router falls back to a model that does not support tool calling, or returns `tool_calls` in the wrong format.
- Router does not return `usage` while streaming → token counting is only an estimate, so compaction may run late.
- Killing `shell`'s process tree is verified on Windows (`taskkill /T`) and Linux (process group). A descendant that escapes the tree (`start /b`, `server &`, `setsid`) keeps running and may hold the pipe: after the command exits or is stopped (timeout/abort), `run()` only waits ~1s more and then returns the output it has (a success if the command exited by itself, a `timed out` error if it was timed out). Upgrade path: job object / cgroup.
- `bunfig.toml` in cwd: mte runs under `bun` right inside the project directory, so `preload` in the project's `bunfig.toml` runs before `main()`, just like every `bun` command run in that repo (the `--no-env-file` flag only blocks `.env`). No `--config=` value works on all three operating systems to block it: `/dev/null` works only on POSIX (Windows reports `EINVAL`, mte does not start), `NUL` works only on Windows; verified both when run directly and through the `bun link` shim. Do not run mte in an untrusted repo. Upgrade path when packaging for others: a per-OS launcher (`sh` with `/dev/null`, `.cmd` with `NUL`).
- **Signature-only `reasoning.text` closes the open unsigned text block even on a different `id`.** A standalone signed-hidden block (`text: ""`, signature only) that directly follows an unsigned text block therefore folds into it and loses its own `id` and `format`; accepted because real Claude streams close a block with its signature before the next block starts (plan §7.3).
