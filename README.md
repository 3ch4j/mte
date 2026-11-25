# agent-sdk

A minimal terminal coding agent harness, written in TypeScript on [Bun](https://bun.com).
Connects to any **OpenAI `/v1/chat/completions`**-compatible endpoint: OmniRoute, 9router, OpenRouter, LiteLLM, Ollama...

> Status: **under construction** according to the [roadmap](docs/roadmap.md). The core runs already (provider, agent loop, 4 tools, REPL); the system prompt, sessions and context management are not there yet.

## Goals

- **Small**: no framework, no dependencies beyond Bun and git.
- **No vendor lock-in**: changing routers only means editing the harness's `.env` file.
- **Easy for students**: no need to install Git Bash or ripgrep; the shell runs the same on Windows, macOS, Linux.
- **Safe by default**: asks before writing a file or running a command; the file read/write/search tools never touch files outside the working directory (the `shell` command is only gated by the approval step, so read the command carefully before allowing it).

## Requirements

- [Bun](https://bun.com) ≥ 1.4
- [git](https://git-scm.com/downloads) (required: used for searching and undo)
- An endpoint compatible with OpenAI chat completions, with tool calling support

## Configuration

Configuration lives in the **harness's** `.env` file (next to the `src/` directory, or the path after the `--config <file>` flag), not the `.env` of the project you are working in. On the first run, if the file does not exist, the harness asks 3 questions and creates it itself. Or create it by hand from [`.env.example`](.env.example):

```env
OPENAI_BASE_URL=http://localhost:20128/v1
OPENAI_API_KEY=sk-...
MODEL=your-model-name
CONTEXT_WINDOW=128000
# Optional. REASONING_FORMAT decides the body shape: openai | deepseek | openrouter (default openai).
# REASONING_EFFORT is the starting level: default | none | minimal | low | medium | high | xhigh | max
# (empty or `default` = no field sent; with `REASONING_FORMAT=deepseek` + tools, the tool-call turn still carries the `reasoning_content: " "` placeholder at every level except `none`). Change it during the session with `/thinking`; the format can only be changed in this file.
# REASONING_FORMAT=openai
# REASONING_EFFORT=medium
```

`CONTEXT_WINDOW` is currently only validated, not used until the context management step.

`REASONING_EFFORT` and `REASONING_FORMAT` are optional, for models with thinking/reasoning:

- `REASONING_FORMAT` picks the **shape of the body** and **can only be set in the config file** (cannot be changed mid-session): `openai` sends `reasoning_effort` (OpenAI, vLLM, LiteLLM, Gemini OpenAI-compat and most gateways), `deepseek` additionally sends the `thinking.type` toggle, `openrouter` sends the `reasoning` object (the path to Claude/Gemini through OpenRouter). Defaults to `openai`. The format does not change the replay rules: replayed `reasoning_details` are cleaned in every format (unsigned Claude/Gemini text dropped, duplicates removed), and only the body shape and the `deepseek` placeholder depend on it.
- With the `deepseek` format, when the request has `tools` the harness inserts `reasoning_content: " "` for an assistant message **that has `tool_calls`** and lacks `reasoning_content`, at every level except `none` (including `default`/unset); history is not modified, only the body of the request is changed.
- `REASONING_EFFORT` is the **starting** level for the session; change it mid-session with `/thinking`. Leaving it empty or `default` means no field is sent so the model decides; with `REASONING_FORMAT=deepseek` and a request that has `tools`, the tool-call turn still carries the `reasoning_content: " "` placeholder at every level except `none` (including `default`/unset).
- The level is sent as-is to every model, there is no model allowlist: a gateway that does not accept it (for example OpenAI does not accept `max`) returns 400, and the harness appends a hint naming the active format and level plus the harness allowlist (`default|none|minimal|low|medium|high|xhigh|max`; a route may accept fewer) and suggesting `/thinking default`. With the `deepseek` format and a request that has `tools` but no placeholder inserted (for example at level `none`, or `max` before any tool-call turn), the hint says that `/thinking default` drops only the level field and that the `reasoning_content` placeholder is then sent on tool-call turns. When the `deepseek` format inserted the `reasoning_content: " "` placeholder into that request, the hint names the placeholder too and suggests `/thinking none`, the only level that stops it; when both were sent it says so instead of offering `/thinking default` alone as the way out. The hint says what may be the cause, not that it is: a 400 can also mean context overflow or a bad tool schema. A rejected level is identifiable that way; `/thinking default` drops the field, or edit `REASONING_EFFORT` in the file.
- Changing the model mid-session (`/model`) does **not** clear the level and does **not** modify history; the new model may return 400 if it does not accept the field. Old reasoning in history is still sent back (DeepSeek and OpenRouter require that when the request still has `tools`), so switching to a model that does not understand that field may break the next turn. `/thinking default` does **not** fix that: it only stops the request-level field, while the history fields (`reasoning_content`, `reasoning`, `reasoning_details`) are still echoed, and with `REASONING_FORMAT=deepseek` the `reasoning_content: " "` placeholder is still sent at every level except `none`. Restarting the session, so that history starts empty, is the way out.
- Reasoning never appears on screen; it only travels around inside history.

Options (unit ms, integer >= 0, `0` = do not set a timer): `IDLE_TIMEOUT_MS` (maximum silence mid-stream, default 120000) and `CONNECT_TIMEOUT_MS` (maximum wait for headers, default equal to `IDLE_TIMEOUT_MS`; raise it when a local model starts slowly).

## Running

```sh
bun install
bun link        # once: creates the `harness` command on the machine
cd path/to/project
harness         # or: harness --config /path/to/file.env
```

`~/.bun/bin` must be in `PATH`. If you do not want `bun link`, then from the project directory run `bun --no-env-file /path/to/agent-sdk/src/index.ts`. Run the harness right inside the project directory you need to work in: that is the agent's `cwd` (the file read/write/search tools only work there; `shell` is not limited beyond the approval step); `bun run start` in the harness directory makes the `cwd` the harness repo itself. If the `--config` flag points to a file that does not exist, the harness reports an error and exits (does not ask 3 questions, does not create a file): use `harness --config /path/to/file.env --setup` to create it, or `harness --setup` to (re)write the default configuration; if the file already exists the harness asks `overwrite <path>? [y/N]` first, and replaces exactly the 3 variables `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `MODEL` (other lines in the file, including optional variables and multi-line values, are kept as-is). Only when there is no flag and the default file does not exist does the first-run question step run by itself. The full table of `--config` / `--setup` combinations is in [docs/architecture.md](docs/architecture.md) §8. Do not run the harness in an untrusted repo (see "Known risks" in the same document).

## Planned features

| Part | Description |
|---|---|
| Agent loop | Call the model → run tools → repeat, up to 50 turns |
| Streaming | Print text as soon as the model returns it (SSE) |
| Tool calling | 4 tools: `read`, `write`, `shell`, `search` |
| Steering | Type while the agent is running to cut in and change direction |
| Follow-up | Queue the next piece of work, run it when the current one is done |
| Memory | `AGENTS.md` (long-term) + JSONL session history (`/resume`) |
| Context | Truncate output → prune old tool results → compact with an LLM |

Details: [docs/architecture.md](docs/architecture.md).

## REPL commands

Available:

| Command | Effect |
|---|---|
| `/model <name>` | Change the model for the rest of the session (keeps history, writes no file); `/model` alone prints the current model |
| `/thinking [level]` | Set the reasoning level for subsequent requests (`default`\|`none`\|`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`); `/thinking` alone prints the current format, level and level allowlist. Does not write a file |
| `/exit` | Quit |
| `Ctrl+C` | During a turn: stop the turn. Idle: quit |
| typing while the agent is running | Cut in (steering); prefix `>>` to queue it for later (follow-up) |

A command is the whole line and nothing else: exactly `/exit` (it takes no argument), or exactly `/model` or `/thinking`, each with no argument or with exactly ONE token with no whitespace (such as `/model deepseek-chat`, `/model org/model:tag`, `/thinking high`). Every other line starting with `/` (for example `/tmp is full, help me clean it up`, `/model is returning 404, why?`, `/thinking about it`, `/exit right now`) is sent to the model as an ordinary prompt (or as steering while running).

Planned: `/clear` (clear history), `/compact` (compact context), `/resume` (reopen an old session), `/undo` (revert files to the nearest commit).

## License

Copyright 2026 Bach Vi.

Released under the [Apache License 2.0](LICENSE). See also [NOTICE](NOTICE).
