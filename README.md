# mte

A coding agent for Mechatronics and Robotics Engineers. It runs in the terminal, is built with TypeScript on [Bun](https://bun.com), and works with any **OpenAI-compatible `/v1/chat/completions`** endpoint (OmniRoute, 9router, OpenRouter, LiteLLM, Ollama...).

## Configuration

mte reads its own `.env`, the one next to `src/`. It never reads the `.env` of the project you work in. On the first run it asks three questions (base URL, API key, Tavily key) and writes that file; `MODEL` is optional, and `/model` loads every model from the endpoint so you can pick one and save it as the default. Run `mte --setup` to write it again, or `mte --config <file>` to use another file.

```env
OPENAI_BASE_URL=http://localhost:20128/v1
OPENAI_API_KEY=sk-...
MODEL=your-model-name
TAVILY_API_KEY=
# CONTEXT_WINDOW=128000
```

| Variable | Meaning |
|---|---|
| `OPENAI_BASE_URL` | Endpoint base URL, usually ending in `/v1` (mte adds `/chat/completions`) |
| `OPENAI_API_KEY` | API key for that endpoint |
| `MODEL` | Optional model name; the endpoint must support tool calling. `/model` lists every model the endpoint offers, and `/model <name>` sets one directly; the choice is saved here |
| `TAVILY_API_KEY` | Optional: [Tavily](https://app.tavily.com/home) key for `web` search. Empty: `web` still fetches URLs, search is off. Never put it in a project `.env` |
| `CONTEXT_WINDOW` | Optional: model context window in tokens. Unset: mte auto-detects it from the endpoint's `GET /models` metadata per model (fallback 128000 when the endpoint reports none). Set: a hard override for every model. Change it for the session with `/context 200k` or return to auto-detection with `/context auto` |
| `IDLE_TIMEOUT_MS` | Optional: max silence while a reply is streaming, in ms (default 120000; `0` turns the timer off) |
| `CONNECT_TIMEOUT_MS` | Optional: max wait for the response headers, in ms (defaults to `IDLE_TIMEOUT_MS`) |
| `REASONING_FORMAT` | Optional: request shape for reasoning models: `openai` (default, sends `reasoning_effort`), `deepseek` (adds the `thinking` toggle), `openrouter` (sends the `reasoning` object). Set only in this file |
| `REASONING_EFFORT` | Optional: starting reasoning level, `default`\|`none`\|`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max` (empty or `default` sends no field). Change it in a session with `/thinking` |

See [`.env.example`](.env.example) for a template.

## Context window

The endpoint reports each model's context window in its `GET /models` metadata, and mte uses that number for pruning (60%), compaction (80%), the chunked summary budget and the status-bar meter. Leaving `CONTEXT_WINDOW` unset enables this auto-detection; the fallback is 128000 for a model the endpoint does not describe. Setting `CONTEXT_WINDOW` pins one ceiling for every model instead.

In a session:

- `/context` shows the active limit and where it came from: `context: 12k/1M (1%) · limit: 1000000 (router)`, with source `env`, `manual`, `router` or `default`.
- `/context 200k` (also `1m`, `1.5m`, `131072`) pins the limit for the rest of the session; `/model` switches keep it.
- `/context auto` goes back to the endpoint's value (or 128000 when it reports none).

The command works while a turn runs, and it never edits `.env`.
