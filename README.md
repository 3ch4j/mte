# mte

A coding agent for Mechatronics and Robotics Engineers. It runs in the terminal, is built with TypeScript on [Bun](https://bun.com), and works with any **OpenAI-compatible `/v1/chat/completions`** endpoint (OmniRoute, 9router, OpenRouter, LiteLLM, Ollama...).

## Configuration

mte reads its own `.env`, the one next to `src/`. It never reads the `.env` of the project you work in. On the first run it asks four questions and writes that file. Run `mte --setup` to write it again, or `mte --config <file>` to use another file.

```env
OPENAI_BASE_URL=http://localhost:20128/v1
OPENAI_API_KEY=sk-...
MODEL=your-model-name
TAVILY_API_KEY=
CONTEXT_WINDOW=128000
```

| Variable | Meaning |
|---|---|
| `OPENAI_BASE_URL` | Endpoint base URL, usually ending in `/v1` (mte adds `/chat/completions`) |
| `OPENAI_API_KEY` | API key for that endpoint |
| `MODEL` | Model name; the endpoint must support tool calling |
| `TAVILY_API_KEY` | Optional: [Tavily](https://app.tavily.com/home) key for `web` search. Empty: `web` still fetches URLs, search is off. Never put it in a project `.env` |
| `CONTEXT_WINDOW` | Model context size in tokens (default 128000) |
| `IDLE_TIMEOUT_MS` | Optional: max silence while a reply is streaming, in ms (default 120000; `0` turns the timer off) |
| `CONNECT_TIMEOUT_MS` | Optional: max wait for the response headers, in ms (defaults to `IDLE_TIMEOUT_MS`) |
| `REASONING_FORMAT` | Optional: request shape for reasoning models: `openai` (default, sends `reasoning_effort`), `deepseek` (adds the `thinking` toggle), `openrouter` (sends the `reasoning` object). Set only in this file |
| `REASONING_EFFORT` | Optional: starting reasoning level, `default`\|`none`\|`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max` (empty or `default` sends no field). Change it in a session with `/thinking` |

See [`.env.example`](.env.example) for a template.
