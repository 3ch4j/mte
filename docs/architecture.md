# Kiến trúc

## Cấu trúc thư mục

```
src/
├── index.ts        # CLI: cấu hình, wizard --setup, REPL, kiểm tra git, /model /exit (sau này: /resume /compact /clear /undo)
├── agent.ts        # agent loop, tool execution, steering, follow-up, abort
├── provider.ts     # streaming OpenAI-compatible /v1/chat/completions
├── context.ts      # đếm token, prune, compact
├── session.ts      # ghi/đọc lịch sử phiên JSONL
├── prompt.ts       # buildSystem(): ghép system.md + phần động
├── system.md       # system prompt cố định
├── ui.ts           # hàm cho UI (định tuyến input, định dạng, clean()); không in, không màu; thuần, trừ formatApproval (đọc hệ thống file)
├── term.ts         # chế độ TTY: thanh prompt ghim đáy (đọc phím, sửa dòng, vẽ thanh); hàm thuần + một bộ điều khiển màn hình
└── tools/
    ├── index.ts    # registry (một mảng)
    ├── guard.ts    # kiểu Tool, resolveIn(), realTargetIn(), isInside(), clip(), cutAt(), str(), int(), childEnv(), spawnTool(): module lá, không import tool nào
    ├── read.ts
    ├── write.ts
    ├── shell.ts    # Bun Shell qua `bun exec`
    └── search.ts   # git grep
```

Nguyên tắc: mỗi file làm một việc, không class/abstraction thừa, không dependency ngoài Bun và git.

---

## 1. Provider (`provider.ts`)

Chỉ hỗ trợ **OpenAI `POST {OPENAI_BASE_URL}/chat/completions`** với `stream: true`.

> Không dùng `/v1/completions` (API cũ, không có `messages` và tool calling).

```ts
type Provider = (messages: Message[], tools: ToolSchema[], signal: AbortSignal)
  => AsyncGenerator<{ type: "text"; delta: string } | { type: "done"; message: AssistantMessage; finishReason: string | null }>;
```

**Hỗ trợ**

- Header `Authorization: Bearer <OPENAI_API_KEY>`
- Body: `model`, `messages`, `tools`, `stream: true`, `stream_options: { include_usage: true }`
- Đọc SSE: các dòng `data:`, kết thúc ở `[DONE]`
- `delta.content` → phát sự kiện `text` ngay
- `delta.tool_calls` đến theo mảnh, gom theo `index`: `arguments` **nối thêm**, `name` **gán đè** (một số router gửi lặp tên)
- Chunk có `{ error }` → ném lỗi
- `AbortSignal` để Ctrl+C dừng được
- `finishReason` của sự kiện `done` là `finish_reason` cuối cùng khác rỗng (`null` nếu router chỉ gửi `[DONE]`)
- `idleTimeoutMs` (mặc định 120s): không có byte nào trong chừng đó thời gian giữa luồng thì ném lỗi `idle`. `connectTimeoutMs` (mặc định bằng `idleTimeoutMs`) giới hạn thời gian chờ header (prefill chậm). Giá trị `<= 0` hoặc không hữu hạn nghĩa là không đặt timer; giá trị quá `2^31-1` ms bị kẹp lại (không thì `setTimeout` bắn ngay). Body lỗi HTTP không bao giờ kết thúc cũng bị giới hạn bởi `idleTimeoutMs`
- Sau `finish_reason`, chỉ đọc thêm một đoạn ngắn (`min(2s, idleTimeoutMs)`) để lấy chunk `usage` / `[DONE]`: một số router không gửi `[DONE]` và không đóng kết nối, nên coi như kết thúc bình thường thay vì chờ hết `idleTimeoutMs`. Dòng cuối bị cắt giữa chừng khi treo: dùng được nếu parse được, nếu không thì bỏ

**Không hỗ trợ (để sau)**: Responses API, API riêng Anthropic/Gemini, chế độ không stream, retry/backoff, hiển thị `reasoning_content`, input ảnh.

**Reasoning/thinking** (plan: `docs/plan-reasoning.md`). Hai lớp, cùng một chỗ:

- **Body**: `createProvider` đọc `cfg.reasoningFormat` và `cfg.reasoningEffort` ở **mỗi request** (không cache lúc tạo, nếu không `/model`, `/thinking` sẽ không có tác dụng). Format `openai` → `reasoning_effort`; `deepseek` → `thinking: { type: enabled|disabled }` + `reasoning_effort` (level `none` chỉ gửi toggle); `openrouter` → `reasoning: { effort }`. Level `default`/unset gửi **không** field nào. Fragment được merge SAU các key mặc định, nên nó thắng key của mình khi được set. Với `REASONING_FORMAT=deepseek` và request có `tools`, assistant message có `tool_calls` vẫn mang `reasoning_content: " "` ở mọi level trừ `none`.
- **Transport**: `delta.reasoning_content`/`delta.reasoning` được **nối vào** `done.message`, `delta.reasoning_details` được merge theo **type transition** rồi đánh lại `index` 0..n-1 (`reasoning.ts`), `delta.tool_calls[].extra_content` (Gemini 3+ thought signature) được giữ nguyên không parse. Reasoning **không bao giờ** phát thành `AgentEvent.text`: `content` chỉ đến từ `delta.content`. Agent push nguyên object `reply` vào history (`agent.ts`), nên các field này tự động được gửi lại ở request sau.
- **Outbound rules** (`src/reasoning.ts`, pure): OpenRouter sanitize replay (bỏ `reasoning.text` thiếu `signature` của Claude/Gemini, `format` nullish mặc định là `anthropic-claude-v1`; dedupe toàn history theo canonical key; giữ `reasoning_details: []` khi stream đã gửi field; bỏ string `reasoning` chỉ khi array `reasoning_details` GỐC khác rỗng và mọi detail đều bị lọc hết; `reasoning_content` không bao giờ bị bỏ; bỏ field nếu không phải array). DeepSeek chèn `reasoning_content: " "` cho assistant message **có `tool_calls`** mà thiếu field, ở mọi level trừ `none` (kể cả `default`/unset) khi request có `tools` — không sửa history.

**Chỉ dùng phần chung** mà mọi router đều hiểu: 4 role `system`/`user`/`assistant`/`tool`, `tools` dạng `{ type: "function", function }`, `max_tokens` (không dùng `max_completion_tokens`), không dùng `response_format` hay `parallel_tool_calls`. Ngoại lệ có chủ đích cho luật này: `reasoning`, `reasoning_content`, `reasoning_details` và `tool_calls[].extra_content` là dữ liệu vendor mờ (opaque); khi router gửi chúng thì được echo lại nguyên văn (xem các bullet reasoning ở trên).

---

## 2. Agent loop (`agent.ts`)

```
prompt(text)
 └ lặp (tối đa 50 lượt):
     prune/compact context nếu cần
     stream model → đẩy message assistant vào lịch sử
     có tool_calls → thực thi tool          → lặp tiếp
     có steering   → chèn tin nhắn user     → lặp tiếp
     có follow-up  → lấy 1 tin              → lặp tiếp
     không còn gì  → kết thúc
```

**API công khai**

| Hàm | Tác dụng |
|---|---|
| `prompt(text)` | Bắt đầu một lượt chạy |
| `steer(text)` | Chen ngang khi đang chạy |
| `followUp(text)` | Xếp hàng, chạy sau khi xong |
| `abort()` | Dừng lượt hiện tại (Ctrl+C) |
| `onEvent(e)` | Sự kiện cho UI |

```ts
createAgent({ provider, tools, cwd, system?, maxTurns? /* mặc định 50 */, approve, onEvent })
  // => { messages, prompt, steer, followUp, abort }
```

- `messages` là lịch sử đang chạy, không chứa system message; `system` (nếu có) đứng đầu mọi request.
- `prompt()` resolve sau sự kiện `end` duy nhất của lượt chạy và **không bao giờ reject vì lỗi của lượt chạy** (lỗi đi qua sự kiện `error`). Gọi khi đang có lượt chạy thì reject ("busy"), không chạy chen hai lượt.
- `steer()` và `followUp()` khi đang rảnh: không làm gì.
- **Rollback**: khi một lượt chạy kết thúc (xong, lỗi hay abort), mọi text của người dùng mà model chưa trả lời đều bị rút lại: prompt bị huỷ (Ctrl+C), steering hoặc follow-up mà lần gọi model của nó lỗi. Nhờ đó không lượt chạy nào kết thúc bằng một user turn, retry sau lỗi không bị gửi hai lần, và các reply cùng vòng tool đã có vẫn được giữ. Các sự kiện `user` đã được phát rồi nên UI vẫn hiện thứ vừa bị rút lại và người dùng gõ lại được. Khi một steering bị rút lại, các tool result của vòng đó đã ghi `skipped: user sent a new message` được viết lại thành `skipped: the run was cancelled` (không để result nào trích dẫn một tin nhắn không còn); steering đã được trả lời thì giữ nguyên. Khớp với "không lưu gì dở dang".
- **Quy tắc ghép user turn** (một chỗ duy nhất: `addUser`, dùng cho `prompt`, steering và follow-up): nếu message cuối của lịch sử là một user turn chưa được trả lời (reply rỗng giữa lượt chạy, hoặc nhiều steering đang chờ), text mới được **nối** vào đó bằng `"\n\n"` (thay object cuối bằng object mới, không sửa tại chỗ) thay vì thêm user turn thứ hai liền kề, vì chat template chặt (Mistral/Gemma trên vLLM, llama.cpp) từ chối hai user turn liên tiếp. Sự kiện `user` vẫn được phát cho từng text.
- `onEvent` ném lỗi (lỗi UI) không bao giờ làm hỏng loop: mọi sự kiện đi qua một `emit` nuốt exception, nên `prompt()` không reject kể cả khi `onEvent` ném ở `end` hay `error`.
- Khi `abort()`, tool chạy dở được chờ tối đa ~1s để tự dọn dẹp (ví dụ kill cây tiến trình) trước khi lượt chạy kết thúc, để lượt sau không chồng lên phần dọn dẹp; tool kẹt hẳn thì bị bỏ lại chạy ngầm.
- Text chỉ gồm khoảng trắng coi như rỗng: reply không có tool_call thì lỗi `empty` và không lưu; có tool_call thì lưu với `content: null`.
- `approve(call, tool, signal)` nhận signal của lượt chạy để UI huỷ prompt `[y/n/a]` khi Ctrl+C; nếu UI không bao giờ trả lời (hoặc tool bỏ qua signal), `abort()` vẫn kết thúc lượt chạy (tool bị bỏ lại chạy ngầm, kết quả `aborted`).
- Mọi `tool_call` của message assistant cuối luôn có đủ result: nếu giữa chừng có gì ném lỗi (UI `onEvent` lỗi, tool trả không phải string...), phần còn thiếu được điền bằng result lỗi để phiên không bị hỏng. Kết quả tool không phải string được ép thành string.
- `finish_reason` là `length` hoặc `content_filter`: phát sự kiện `error`, nhưng reply vẫn được xử lý (tool_call bị cắt vẫn nhận đúng một result).
- Reply rỗng (không text, không tool_call): phát sự kiện `error`, không bao giờ lưu message rỗng; steering/follow-up đang chờ vẫn được xử lý.
- Provider lỗi hoặc đủ `maxTurns`: sự kiện `error` rồi `end`; không lưu gì dở dang, lượt sau vẫn chạy được. Hàng đợi steering/follow-up bị bỏ khi lượt chạy kết thúc.

**Sự kiện** (UI chỉ lắng nghe những sự kiện này, loop không gọi `console.log`):

```ts
type AgentEvent =
  | { type: "text"; delta: string }
  | { type: "tool_start"; call: ToolCall }
  | { type: "tool_end"; call: ToolCall; result: string; error: boolean }
  | { type: "user"; text: string; via: "prompt" | "steer" | "follow_up" }
  | { type: "error"; error: unknown }
  | { type: "end" };
```

### Steering và follow-up

| | Steering | Follow-up |
|---|---|---|
| Ý nghĩa | "Dừng, làm khác đi" | "Xong việc này rồi làm tiếp việc kia" |
| Chèn khi nào | Ngay sau tool đang chạy | Khi agent sắp dừng |
| Tool còn lại trong lượt | Bỏ qua, trả `skipped: user sent a new message` | Chạy hết |
| Nhiều tin đang chờ | Chèn tất cả một lần (gộp thành một user turn, xem quy tắc ghép user turn bên trên) | Lần lượt từng tin |

Trong UI: gõ khi agent đang chạy mặc định là **steering**; follow-up dùng tiền tố `>>` hoặc Alt+Enter.

### Abort

Mỗi lượt chạy có một `AbortController`, truyền xuống `fetch` và `spawnTool()` của shell nên tiến trình con bị kill thật. Tool chưa chạy nhận kết quả `aborted`.

---

## 3. Tool execution

```ts
type Tool = {
  name: string;
  description: string;
  parameters: object;          // JSON Schema
  dangerous?: boolean;         // cần approve() trước khi chạy
  run(args: any, ctx: { cwd: string; signal: AbortSignal }): Promise<string>;
};
```

**Quy tắc**

- `arguments` rỗng hoặc chỉ có khoảng trắng được coi là `{}` trước khi parse. Các trường hợp khác: `JSON.parse` trong try/catch; JSON lỗi → trả lỗi về model làm tool result để model tự sửa (tool không chạy). `arguments` phải parse ra một **object** JSON, mảng/`null`/số là lỗi.
- Các tool trong một lượt chạy **lần lượt, từng cái một, theo thứ tự call**.
- `tool_end.error` là `true` với mọi thứ không chạy bình thường (bị từ chối, bỏ qua, abort, arguments sai, tool không tồn tại, tool ném lỗi) và `false` chỉ khi có result bình thường. `tool_start` chỉ phát khi tool thật sự bắt đầu chạy.
- Tool `dangerous` (`write`, `shell`) gọi `approve()` → UI hiện `[y]es / [n]o / [a]lways`.
- Mọi tiến trình con đi qua `spawnTool()` (guard.ts); không nơi nào gọi `Bun.spawn` trực tiếp. Nó luôn đặt `env` từ `childEnv()` (bản sao env hiện tại; chỗ gọi thêm được biến của mình như `LC_ALL=C`), vì `Bun.spawn` mặc định dùng bản chụp env lúc khởi động, không thấy việc harness đã xoá API key khỏi `process.env`, nên một chỗ spawn tự viết là key lọt vào tiến trình con (xem §8 "Không rò key").
- Tool ném lỗi → thành tool result, vòng lặp không crash.
- Output của tool được cắt còn tối đa `MAX_RESULT` = 30000 ký tự (hằng số dùng chung của `clip()` và `read`, guard.ts). `clip()` giữ **đầu (~2/3) và đuôi (~1/3)**, marker `clipped` nằm giữa: phần cuối chứa exit code, lỗi, chỗ bị treo. Kết quả **tối đa `max`, tính cả marker**. Hai chỗ cắt ưu tiên ranh giới dòng (không để một mảnh dòng sau marker trông như dòng thật, ví dụ một hit của `search` mất đường dẫn); không có newline dùng được thì cắt theo ký tự, vẫn giữ nguyên phần cuối. Không bao giờ cắt giữa một cặp surrogate: mọi chỗ cắt qua `cutAt()` (và tail kiểm tra nửa sau của cặp), nên không để lại nửa emoji cho router.
- Riêng `shell` và `search` giữ tối đa ~1.000.000 ký tự trước khi `clip()` xử lý, và `search` đọc output theo từng chunk (stream), dừng git khi chạm hạn mức. `read` cắt theo `MAX_RESULT` và ranh giới dòng, tính cả dòng trailer "Use offset=": `read` phải tự cắt trước vì `clip()` sẽ bỏ phần giữa của khoảng đã đọc, nên lời nhắc ở cuối cần nằm gọn trong hạn mức để không bị cắt.
- **Mỗi `tool_call` luôn có đúng một tool result**, kể cả khi bị bỏ qua hay abort. Thiếu là API từ chối request tiếp theo.
- `read` đọc cả file vào bộ nhớ (`Bun.file().text()`) trước khi cắt: hạn mức chấp nhận được, vì file cực lớn là hiếm.

### 4 tools

| Tool | Cách làm | Ghi chú |
|---|---|---|
| `read` | `Bun.file(path).text()` + cắt theo dòng | Chặn đường dẫn ngoài `cwd`; `offset` (dòng đầu, 1-based, mặc định 1) và `limit` (số dòng, mặc định 2000), cả hai phải là số nguyên dương (`minimum: 1` trong schema để model biết trước); `null` được coi như không truyền (model hay gửi `null` cho tham số tuỳ chọn); khi hỏi cả file mà nó vừa (≤ 2000 dòng và ≤ 30000 ký tự) thì trả nguyên văn, không thêm gì; tương tự, range từ offset bất kỳ mà là trọn phần còn lại của file, vừa `limit` dòng và vừa 30000 ký tự thì cũng trả nguyên văn, không trailer; nếu không thì trả đúng các dòng đã chọn (giữ CRLF), cắt ở ranh giới dòng sao cho **cả body lẫn trailer ≤ 30000 ký tự** (chừa ~120 ký tự cho trailer), rồi thêm dòng `[showing lines A-B of N. Use offset=B+1 to read more.]` khi còn dòng sau B; dòng đầu tiên dài hơn hạn mức thì trả phần đầu kèm ghi chú "truncated", và nếu còn dòng sau thì ghi chú nói luôn `Use offset=<dòng kế> to read on.` (không phải lỗi); dòng chỉ vừa vượt ngưỡng body nhưng vẫn nằm gọn trong 30000 khi chia sẻ chỗ với ghi chú/trailer thì được trả nguyên văn, không dán nhãn "truncated" giả; `offset` vượt quá cuối file là lỗi, thông báo nêu số dòng của file; file rỗng trả `""` khi offset là 1 (hoặc không có), còn offset ≥ 2 là lỗi "file has 0 lines" |
| `write` | `Bun.write(path, content)` | `dangerous`; chặn ngoài `cwd`; lời nhắc approval hiện đích thật (`realTargetIn`, theo cả link) + 5 dòng đầu (chưa có diff đầy đủ); `alwaysable: false`: mỗi lần ghi đều hỏi, không có `[a]lways` |
| `shell` | `spawnTool([process.execPath, "exec", "--", command], ...)` | `dangerous`; spawn qua `spawnTool()` (không rò API key, xem §8); Bun Shell (cú pháp bash, chạy trên Windows không cần Git Bash); có `timeout`, kill qua `signal`; kill cả cây tiến trình (POSIX: process group + SIGKILL; Windows: `taskkill /T /F`); lệnh bắt đầu bằng `-` vẫn là lệnh (`bun exec -- <command>`); gom output tối đa ~1.000.000 ký tự, vượt thì huỷ reader, dừng lệnh (kill như timeout) và báo `output limit reached` kèm phần đầu output; nếu lệnh đã tự exit đúng lúc chạm hạn mức thì kết quả vẫn báo đã chạm hạn mức (không im lặng cắt); cắt bằng `cutAt()` nên không để lại nửa emoji |
| `search` | `git grep --no-index --no-color --exclude-standard -z -n -I -E -e <pattern> -- :(literal)<path>` | Spawn qua `spawnTool()` (như `shell`); chạy cả ngoài repo, vẫn tôn trọng `.gitignore`; `-z` để tên file không bị quote; git đi xuyên link/junction, nên chỉ giữ kết quả có realpath trùng đường dẫn thường (không đi qua link: loại cả đường ra ngoài `cwd` lẫn bản trùng); pathspec lấy từ realpath nên đúng chữ hoa/thường; stdout đọc theo từng chunk (như `shell.collect()`), giữ phần record dở giữa hai chunk, lọc và format từng hit ngay khi đến — không buffer cả output (một pattern rộng có thể ra hàng trăm MB); đủ ~1.000.000 ký tự thì huỷ reader, kill git (khi thoát sớm bất kỳ: chạm hạn mức, lỗi đọc, abort) và trả phần đã giữ; chỉ record đã trọn mới thành hit, không bao giờ thêm row dở dang ở cuối (khi chạm cap thì kill git ngay, không chờ pipe đóng), kèm ghi chú `truncated` nói output bị cắt tại hạn mức, nên thu hẹp path hoặc pattern (vì dừng sớm nên không biết tổng số hit); một record khổng lồ (một dòng bundle 40 MB) thì giữ prefix của record — bắt đầu bằng đường dẫn — làm hit rồi dừng, không buffer cả record; stderr được drain song song; abort (kể cả signal đã abort trước khi chạy) → "search aborted"; exit code > 1 là lỗi, trừ khi chính ta kill git vì chạm hạn mức |

`resolveIn(cwd, p)`: `path.resolve`, kiểm tra từng segment qua `path.relative` (không phải `..`, không tuyệt đối), rồi kiểm tra lại realpath của tổ tiên gần nhất còn tồn tại (đích của `write` có thể chưa có) nằm trong realpath của `cwd`. Symlink/junction trỏ ra ngoài và symlink treo bị từ chối. Phần "đích thật" (realpath của tổ tiên gần nhất còn tồn tại + các segment chưa có) nằm trong một hàm duy nhất `realTargetIn(cwd, p)` (guard.ts): `resolveIn` gọi nó để kiểm tra, và lời nhắc approval của `write` hiện chính đường dẫn đó, nên thứ người dùng đọc là thứ đã được kiểm tra. Giới hạn đã biết: lời nhắc hiện đích tại thời điểm hỏi, còn `write` kiểm tra lại và ghi lúc chạy (hệ điều hành resolve lại đường dẫn lúc ghi), nên một link trong cwd bị đổi hướng giữa hai thời điểm đó không bị bắt; tool mới cần đọc/ghi file phải đi qua `resolveIn`.

Tham số bắt buộc phải là string (`str()`); sai kiểu thì tool ném lỗi nêu tên tham số, không bao giờ ghi đè file bằng giá trị ép kiểu.

---

## 4. System prompt (`system.md` + `prompt.ts`)

Phần **cố định trước**, phần **động sau**, để router chuyển tiếp sang Anthropic/OpenAI cache được phần đầu.

```
[system.md: cố định]
  vai trò, quy tắc tool, an toàn, phong cách
[phần động: tính một lần khi mở phiên]
  cwd, hệ điều hành, ngày, có phải git repo không
  nội dung ~/.harness/AGENTS.md và <cwd>/AGENTS.md
```

`buildSystem(cwd)` đọc `system.md` bằng `import system from "./system.md" with { type: "text" }`.

Không đưa thứ thay đổi theo từng lượt (giờ phút, `git status`) vào system prompt: mất cache.

---

## 5. Memory

**a) Dài hạn: `AGENTS.md`** (quy ước chung của Codex, opencode...)

- `~/.harness/AGENTS.md`: sở thích chung của người dùng
- `<cwd>/AGENTS.md`: quy ước của dự án
- Nạp vào phần động của system prompt.
- Không có tool memory riêng: model dùng `write` để sửa `AGENTS.md`; người dùng tự mở ra đọc/sửa được.

**b) Lịch sử phiên: JSONL** (`session.ts`)

- Mỗi message được ghi nối vào `~/.harness/sessions/<id>.jsonl` ngay khi phát sinh (crash không mất).
- `/resume` liệt kê phiên gần đây, đọc file, nạp lại `agent.messages`.

---

## 6. Context (`context.ts`)

Ba tầng, rẻ trước, đắt sau. Chạy trong loop **trước mỗi lần gọi model**.

| Tầng | Khi nào | Làm gì | Gọi LLM? |
|---|---|---|---|
| 1. Cắt output | Mỗi lần tool chạy | Giới hạn 30KB | Không |
| 2. Prune | Vượt ~60% context | Thay tool result cũ bằng `[đã rút gọn: read src/x.ts]` | Không |
| 3. Compact | Vượt ~80% hoặc `/compact` | LLM tóm tắt lượt cũ; giữ system + tóm tắt + vài lượt gần nhất | Có |

- **Đếm token**: ưu tiên `usage` từ API; router không trả thì ước lượng `ký tự / 4`.
- **Kích thước context**: `CONTEXT_WINDOW` trong `.env` của harness (mặc định 128000; xem §8); harness không tự biết model sau router.
- **Ranh giới cắt** chỉ ngay trước một message `user`, không bao giờ tách message assistant có `tool_calls` khỏi các tool result của nó.
- **Invariant cho context pruning (§6)**: khi request còn `tools`, không được bỏ reasoning field khỏi assistant message: DeepSeek trả 400, OpenRouter mất `signature`.
- **Bản tóm tắt giữ**: mục tiêu người dùng, file đã sửa, quyết định đã chốt, việc còn dở.

---

## 7. Terminal UI (`ui.ts`)

`readline` + `styleText` của `node:util` (cả hai nằm ở `index.ts`; `ui.ts` chỉ chứa hàm trả chuỗi thường, thuần trừ `formatApproval` vì nó hỏi hệ thống file lời nhắc `write` thật sự ghi vào đâu), không dependency. Loop và UI tách nhau qua `onEvent` / `approve`.

*(Mock-up dưới đây là bản PR 6–9; giao diện hiện hành theo §7c.)*

```
harness · model claude-sonnet · localhost:20128
cwd C:\project · /model · /exit · ctrl+c dừng lượt

› tìm chỗ khai báo hàm chat rồi thêm timeout

Để tôi tìm trước.
● search "function chat"
  └ src/provider.ts:12
● write src/provider.ts
    - const res = await fetch(url, { method: "POST", body })
    + const res = await fetch(url, { method: "POST", body, signal: AbortSignal.timeout(60_000) })
┌ shell muốn chạy: bun test
└ cho phép? [y]es / [n]o / [a]lways
● shell bun test
  └ 3 pass · 0 fail (+12 dòng ẩn)

Đã thêm timeout 60s vào chat(), test vẫn pass.

› nhập tin nhắn…
ctrl+c dừng lượt · /clear · /model · /exit            12.4k tokens · 3 lượt
```

Spinner động và thanh cố định dưới đáy được tự viết bằng chuỗi ANSI trong `term.ts` (xem §7b), không dùng Ink/OpenTUI: repo không có dependency ngoài Bun và git. *(Owner chốt ở PR 7.)*

**Đã làm (PR 6)**: banner, cảnh báo git, `[y/n/a]`, `/model`, `/exit`, steering/follow-up. Chưa làm: `/help`, `/clear`, `/resume`, `/undo`, thanh token, Alt+Enter, diff đầy đủ của `write` (hiện đường dẫn + 5 dòng đầu). Mock-up trên là đích; bản hiện tại khác ở chỗ: không có diff `-`/`+` của `write` (chỉ đường dẫn và các dòng `+`), không có thanh token và `/clear`, và `… (+N dòng ẩn)` nằm một dòng riêng; dòng `tool_start` không thêm dấu nháy quanh đối số (`● search function chat`); với `write`, hộp `┌ write muốn chạy: <đích thật>` kèm các dòng `+` hiện TRƯỚC khi duyệt, rồi sau khi duyệt mới có `● write <đường dẫn như model gửi>` và dòng kết quả; không có dòng gợi ý `nhập tin nhắn…`.

---

## 7b. Thanh prompt ghim đáy (`term.ts`, PR 7)

**Khi nào bật.** Khi `stdin.isTTY && stdout.isTTY` và `NO_TUI` không phải `1`. Mọi trường hợp khác (pipe, CI, toàn bộ test hiện có) dùng chế độ dòng ở §7/§8, không đổi một byte nào. `NO_TUI=1` là lối thoát khi một terminal vẽ sai. Terminal báo 0 cột hoặc 0 hàng (PTY chưa đặt kích thước: `docker exec -t`, `script`, một số CI) cũng dùng chế độ dòng: `isTui()` đòi `columns > 0` và `rows ≥ 4` (dưới 4 hàng thì thanh và vùng cuộn không cùng vừa, nên dùng chế độ dòng). Readline chỉ được tạo khi thật sự cần đọc một dòng (wizard, hoặc chế độ dòng) và được đóng khi thanh lên. Ở chế độ TUI với config có sẵn thì nó **không** tồn tại: readline nuốt mất nửa dòng đang gõ khi bị đóng, nên chữ gõ trong lúc config còn đang đọc phải để nguyên cho thanh đọc (console giữ lại, và byte đó tới thanh sau khi vào raw mode). Wizard có chạy thì các dòng đã xếp hàng được đưa tiếp vào thanh như submission (`Term.send`).

**Bố cục.** Màn hình `rows × cols` chia hai phần. Phía trên là vùng cuộn: hàng `1` tới `rows - h`, đặt bằng DECSTBM `ESC[1;{rows-h}r`. Phía dưới là thanh cao `h` hàng, gồm: viền trên, 1 tới 5 hàng nhập (giãn theo nội dung), viền dưới, dòng trạng thái. Kiểu viền, vị trí `running`, dòng trạng thái và thang kích thước theo §7c.

```
◆ … output cuộn ở đây (banner, câu trả lời, khối tool, box duyệt) …

───────────────────────────────── ⠋ running
› dừng lại, làm cách khác▌
────────────────────────────────────────────
C:\harness-try                    deepseek-flash
```

- **Một đường ghi duy nhất cho output.** Mọi thứ harness in ra (text stream, dòng tool, box duyệt, `↳`, lỗi, banner) đi qua một hàm. Hàm này lưu con trỏ, nhảy về cuối vùng cuộn, ghi, rồi trả con trỏ về đúng chỗ trong thanh. Không có đường nào khác ghi thẳng ra `stdout`, nên thanh không bao giờ bị output đè lên. Output của một lệnh (`/model`, dòng lỗi, box duyệt) đi qua `writeLine`: nó tự xuống dòng khi dòng trên còn dang dở, nên câu trả lời kết thúc giữa dòng rồi tới `/model` không dính thành `modelmodel: …`. Grapheme cuối của một delta mà delta sau còn nối vào được thì được giữ lại chờ delta sau: nó kết thúc bằng ZWJ hoặc VS16, là một chữ cờ (regional indicator) đứng lẻ, hoặc là một emoji hiện dạng emoji (`\p{Emoji_Presentation}`, như 😀 👨) mà một ZWJ ở đầu delta sau có thể ghép tiếp. Ký tự chữ như ©, ™, ✔, ▶ không bị giữ. `writeLine` coi phần đang giữ là dòng còn dang dở (xuống dòng trước khi in). Như vậy `col` đếm grapheme đã ghép đúng một lần, kể cả khi chỗ cắt nằm trước ZWJ (`👨` | `\u200d👩`) hay giữa hai nửa lá cờ. Delta sau không nối vào thì phần giữ được ghi ra trước nó; cuối lượt thì phần giữ được xả ra.
- **Đổi cỡ** (`stdout` phát `resize`; gom loạt và vùng xoá theo §7c): tính lại `h` và vùng cuộn, vẽ lại thanh ở hàng đáy mới. Cửa sổ thấp thì thanh co lại theo luật của `renderBar` bên dưới, vùng cuộn luôn còn ít nhất 2 hàng (xterm, VTE và tmux bỏ qua một DECSTBM chỉ có 1 hàng).
- **Lần vẽ đầu và lúc thanh đổi chiều cao.** Lần vẽ đầu đẩy màn hình cũ lên đúng `h` dòng trước khi vẽ thanh, nên những gì shell đã in vẫn còn trên màn hình (không dùng alt screen: output phải nằm lại trong scrollback). Thanh cao thêm thì dòng output cuối cùng được cuộn lên để nằm sát thanh; thanh thấp đi thì vùng cuộn được cuộn xuống (`ESC[nT`) cho output về sát thanh, không để lại khoảng trống. Thanh đổi chiều cao không làm mất cột của dòng output đang dở: dòng đó dời theo, và delta sau ghi tiếp ngay sau chữ cuối của nó, không đè lên đầu dòng. Chỉ đổi cỡ cửa sổ mới làm output bắt đầu dòng mới.
- **Trả terminal về như cũ.** Mọi đường thoát (`/exit`, Ctrl+C lúc rảnh, Ctrl+D, EOF, SIGTERM, SIGHUP, `crash`) đều: xoá các dòng của thanh (nên không còn "thanh chết" trên màn hình), đặt lại vùng cuộn `ESC[r`, tắt bracketed paste `ESC[?2004l`, hiện con trỏ, tắt raw mode, đưa con trỏ xuống dưới cùng. Mã thoát giữ đúng như §8. `crash` gọi `close()` TRƯỚC khi in stack, nếu không stack bị in đè lên thanh và đọc không được. Sau stack, những gì lượt đang chạy còn báo (lỗi, `crash: the running turn was aborted`) vẫn được in ra, xuống dưới stack; chỉ không có dấu nhắc `› ` thừa của chế độ dòng.

**Đọc phím** (`parseKeys(text) → { events, rest }`, thuần). Đầu vào là chuỗi đã giải mã: phía gọi dùng `TextDecoder` với `stream: true`, nên UTF-8 bị cắt giữa hai chunk không tới được đây. Một chuỗi escape chưa trọn ở cuối chunk được trả trong `rest`, và phía gọi nối nó vào đầu chunk sau. Các event:

| Phím | Byte vào | Event |
|---|---|---|
| chữ in được (kể cả tiếng Việt, emoji) | — | `{ kind: "text", text }` (gộp một dãy liên tiếp) |
| Enter | `\r` (hoặc `\n`) | `enter` |
| Backspace | `\x7f` hoặc `\b` | `backspace` |
| Delete | `ESC[3~` | `delete` |
| ← → ↑ ↓ | `ESC[D/C/A/B` hoặc `ESCOD/C/A/B` | `left`, `right`, `up`, `down` |
| Home / End | `ESC[H`, `ESC[1~`, `ESC[7~`, `ESCOH`, `\x01` / `ESC[F`, `ESC[4~`, `ESC[8~`, `ESCOF`, `\x05` | `home`, `end` |
| Tab | `\t` | nằm trong `text` (giống Tab trong paste, không bị bỏ) |
| Ctrl+C / Ctrl+D | `\x03` / `\x04` | `ctrlC`, `ctrlD` |
| Paste | giữa `ESC[200~` và `ESC[201~` | `{ kind: "paste", text }`: một event, CRLF và CR đổi thành LF, ký tự điều khiển bên trong là văn bản, không phải phím |

Chuỗi escape không nhận ra thì bỏ qua và không sinh chữ rác. `ESC O` đọc byte tham số (`0x20`-`0x3f`) rồi một byte kết thúc y như CSI, nên `ESC O 2 P` (Shift+F1 trên Konsole, xterm cũ) hay `ESC O 1;5A` là một chuỗi lạ: bỏ nguyên chuỗi, không thành chữ `2P`. `ESC x` lạ bỏ đúng một cụm grapheme (`Intl.Segmenter`), không phải một code point: `ESC` + emoji có skin tone, một lá cờ, một gia đình ZWJ hay một chữ với dấu tổ hợp không để lại nửa cụm thành chữ gõ; một cụm bị terminal cắt qua hai chunk là giới hạn đã biết (nửa sau tới riêng thì thành chữ). `ESC [ [` + một byte kết thúc là F1-F5 của Linux console: một chuỗi lạ, bỏ nguyên chuỗi, không lấy `[` thứ hai làm byte kết thúc rồi gõ chữ cái phía sau thành chữ. Một paste chưa có `ESC[201~` thì toàn bộ phần đó nằm trong `rest`; quá 1 MiB mà vẫn chưa có `ESC[201~` thì phần đã nhận được trả thành một event `paste` (với hàm thuần `parseKeys`, đó là toàn bộ phần còn lại của chuỗi), để terminal hỏng không làm thanh đứng im và giữ bộ nhớ vô hạn. Sau đó `createTerm` vẫn coi các byte tới tiếp là thuộc paste vượt trần: chúng bị bỏ và không bao giờ thành phím (một CR trong đó không phải Enter, một dòng `/exit` không phải lệnh), cho tới khi gặp `ESC[201~` hoặc input im lặng 100 ms. Lúc đó mới đọc phím trở lại, nên Ctrl+C bấm sau đó vẫn có tác dụng. Lần đầu bỏ byte, harness in một dòng vào vùng cuộn: `paste quá 1 MiB: phần sau bị bỏ`. Paste đang mở mà im lặng 2 giây (`PASTE_STALE`) cũng là paste hỏng, nhưng theo luật khác: phần đã nhận được vào bản nháp như văn bản, và mọi byte tới sau đó cũng vào bản nháp như văn bản — CR/LF là xuống dòng, CRLF và CR chuẩn hoá như thân paste — nên chúng không bao giờ thành phím: không gửi, không chạy lệnh, không trả lời câu hỏi duyệt. Trạng thái "paste chưa đóng" đó kết thúc khi gặp `ESC[201~` (bị bỏ, không gõ) hoặc khi người dùng bấm một phím mà paste không thể chứa — Ctrl+C, Ctrl+D, Esc một mình, hoặc một phím mũi tên / Home / End / Delete (một chuỗi escape trọn thành phím) — phím đó chạy như bình thường; chữ in được và Enter không kết thúc nó (Enter là xuống dòng). Trong lúc đó dòng trạng thái ghi `paste chưa đóng: Enter là xuống dòng · Esc để thoát`; không có dòng báo "đã bỏ" vì không có gì bị bỏ. Tối đa 5 byte cuối còn có thể là đầu của `ESC[201~` thì được giữ lại chờ dấu kết thúc ở lần chuyển sang trạng thái đó (`markerTail`). `ESC ESC` thì ESC thứ nhất là phím Esc đơn, ESC thứ hai mở đầu một chuỗi mới. Tương tự, ESC theo sau bởi một byte điều khiển (dưới `0x20` hoặc `0x7f`: Ctrl+C, Enter, Backspace, Ctrl+D, Tab…) thì ESC là phím Esc đơn và byte đó vẫn là phím của chính nó: terminal hay gom nhiều phím vào một chunk, và Ctrl+C bấm ngay sau Esc không được mất. Riêng `ESC CR` (và `ESC LF`) là Alt+Enter: một lần xuống dòng trong ô nhập (`{ kind: "text", text: "\n" }`), không bao giờ gửi (owner chốt ở PR 8, để lỡ tay không gửi một prompt viết dở). Một chuỗi escape chưa trọn ở cuối `rest` (ESC đơn, hoặc `ESC [`, `ESC O` chưa có byte kết thúc; không tính paste đang mở) chờ thêm 50 ms: nếu không có gì tới thì nó bị bỏ, để phím gõ ngay sau đó không bị nuốt mất làm byte kết thúc. `createTerm` làm việc này (hàm `parseKeys` thuần thì không có đồng hồ), và khi một paste đang mở nó chỉ quét phần mới của paste chứ không quét lại từ đầu. Kết quả không phụ thuộc chỗ terminal cắt chunk: cùng một dãy byte, cắt ở đâu cũng cho cùng chuỗi phím và cùng nội dung gửi đi. Phần dở dang của chunk trước (một chuỗi escape chưa trọn) không bao giờ bị dán vào thân một paste; chữ gõ trước `ESC[200~` trong cùng chunk không bao giờ mất, kể cả khi paste đó vượt trần. (fix(term): a stale paste's tail is pasted text, never keys (review r4 R1))

**Sửa dòng** (`edit(state, event) → { state, submit? }`, thuần). `state` gồm `text`, `cursor`, `history` và vị trí trong lịch sử. Con trỏ và việc xoá đi theo **cụm grapheme** (`Intl.Segmenter`): một emoji ghép hay một chữ có dấu tổ hợp là một bước. `enter` trả `submit` bằng toàn bộ `text` rồi làm rỗng ô nhập. Văn bản có ít nhất một ký tự khác khoảng trắng và khác mục cuối được thêm vào lịch sử. ↑ và ↓ duyệt lịch sử trong phiên; ↓ qua mục mới nhất thì trả lại bản nháp đang gõ dở. Sửa một mục gọi lại từ lịch sử không làm đổi lịch sử. `paste` chèn nguyên khối tại con trỏ. Chèn chữ có thể làm hai grapheme nhập thành một (chữ gốc gặp dấu tổ hợp, một nửa của emoji ZWJ), và xoá một grapheme nằm giữa hai grapheme khác cũng có thể làm chúng nhập lại (hai nửa lá cờ hai bên một chữ), nên sau mỗi lần chèn hoặc xoá con trỏ nhảy tới ranh giới grapheme gần nhất về phía trước: con trỏ nằm giữa một grapheme thì không còn bước nào để đi, mọi phím mũi tên và xoá đều thành vô hiệu. Mỗi phím chỉ phân đoạn grapheme quanh con trỏ, không phải cả bản nháp, và cửa sổ đó bắt đầu ở một ranh giới grapheme thật (không bắt đầu giữa một dãy cờ hay một cụm dài hơn cửa sổ), nên kết quả trùng với khi phân đoạn cả chuỗi: với bản nháp 1 MB, một lần `edit` bằng phím mũi tên hay xoá tốn dưới 20 ms.

**Vẽ thanh** (`renderBar(state, { cols, rows, busy, frame, model, cwd, ask? }, memo?) → { lines, cursor: { row, col }, memo }`, thuần: `memo` là layout của lần vẽ trước, do `createTerm` giữ và truyền vào, không có state ở module, và bị bỏ khi thanh đóng). Mọi dòng có độ rộng `Bun.stringWidth(line) ≤ cols` (độ rộng hiển thị, không phải `.length`). Số hàng nhập bằng số hàng văn bản cần sau khi xuống dòng theo `cols`, tối đa 5. Quá 5 thì chỉ hiện 5 hàng chứa con trỏ, và chỉ phần quanh các hàng đó được dựng: `renderBar` với bản nháp 1 MB chữ Latin hay tiếng Việt dựng sẵn tốn dưới 50 ms; với 1 MB toàn emoji, CJK, tab hay dấu tổ hợp thì dưới 250 ms (owner chốt ở PR 8: loại bản nháp này hiếm, và đạt 50 ms phải cache theo hàng). Xuống dòng luôn là xuống dòng, ở mọi loại chữ. Mọi văn bản trong thanh đi qua `clean()`. Dòng trạng thái *(bản PR 7–9; bản hiện hành ở §7c)*: lúc chạy là `{spinner} đang chạy`, lúc rảnh là `rảnh`, khi một paste đã quá 2 giây chưa có dấu kết thúc là `paste chưa đóng: Enter là xuống dòng · Esc để thoát`, sau đó là `· model · cwd`; cwd bị cắt từ bên trái bằng `…` để vừa `cols`, và `\t`/`\n` trong model hay cwd đổi thành dấu cách trước khi đo độ rộng (một dòng, không phá bố cục). Con trỏ được đặt SAU khi biết grapheme có xuống dòng hay không, nên con trỏ đứng đúng chỗ ngắt dòng nằm ở hàng dưới chứ không phải cột cuối hàng trên. Khi `ask` có giá trị (đang chờ duyệt tool), hàng nhập đầu tiên mở đầu bằng câu hỏi duyệt thay cho `› `. Spinner chỉ đổi khung lúc đang chạy, tối đa 10 lần mỗi giây; lúc rảnh không có timer nào chạy. Mỗi khung spinner chỉ ghi lại **dòng trạng thái** (đặt con trỏ vào hàng đó, `ESC[2K`, dòng trạng thái, rồi trả con trỏ về thanh), không vẽ lại cả thanh (bản nháp lớn sẽ nháy, và qua SSH mỗi hàng là một lần repaint). `draw()` đầy đủ chỉ chạy khi ô nhập, con trỏ, `ask`, kích thước hoặc `busy` đổi; các hàng nhập đã render được cache theo đúng các thứ đó.

**Ngữ nghĩa giữ nguyên §8.** Một `paste` chỉ chèn khối vào thanh, không gửi ngay: người dùng xem lại hoặc sửa rồi mới bấm Enter. Enter gửi toàn bộ nội dung thanh qua `routeBlock(text.split("\n"), busy)`: một dòng thì xử lý như `routeInput`, nhiều dòng thì không bao giờ là lệnh. Trong chế độ TTY, cơ chế này thay cho việc gom dòng bằng `setImmediate`. Terminal không hỗ trợ bracketed paste gửi một paste thành chữ xen Enter, nên một Enter mà ngay sau nó còn phím khác tới (trong cùng chunk, hoặc trong vòng 15 ms) là xuống dòng trong ô nhập, không phải gửi; CRLF là một lần xuống dòng. Chỉ Enter mà sau đó 15 ms không còn gì tới mới gửi, và hạn đó tính từ lúc chunk chứa Enter đã xử lý xong (sau lần vẽ thanh của chính chunk đó, nên thời gian vẽ một bản nháp lớn không bị tính là không có gì tới), không dời đi khi một chunk hoá ra chẳng có gì. "Còn gì tới" tính một paste đang mở (cùng chunk hay không); một chuỗi escape đang mở thì phải chờ nó trọn: trọn thành một phím thì đó là gì tới (xuống dòng, trước phím đó), trọn thành không phím nào thì không tính, và Enter vẫn gửi ngay khi biết điều đó. Lần xuống dòng đó luôn nằm đúng thứ tự, trước những gì tới sau nó. Một LF chỉ là nửa sau của CRLF (bị bỏ) thì không tính là có gì tới, và chỉ được bỏ khi nó tới trong 15 ms đó: một Ctrl+J bấm sau đó vẫn là Enter. Một Enter đang chờ được áp ngay (gửi bản nháp lúc Enter được gõ) khi stdin kết thúc, và khi một câu hỏi duyệt bật lên, nên Enter của một steer không bao giờ thành câu trả lời rỗng cho câu hỏi duyệt. Lúc rảnh, câu đã gửi được in lại vào vùng cuộn dạng `› <câu>` (đã qua `clean()`), vì raw mode không tự hiện lại chữ đã gõ. Lúc đang chạy, câu gửi đi là steer và vẫn in dòng `↳` như cũ. Duyệt tool: box nội dung in ở vùng cuộn, câu hỏi nằm trong thanh, câu trả lời gõ trong thanh với đúng các luật ở §8 (Enter rỗng là "no", `a` ở `write` thì hỏi lại, câu trả lời không rõ thì hỏi lại). Khi câu hỏi bật, bản nháp đang gõ dở được cất đi và hàng nhập bắt đầu trống (một bản nháp `y` không bao giờ tự duyệt tool); khi trả lời xong, bản nháp được trả lại. Câu trả lời duyệt không vào lịch sử, nên ↑ không gọi lại `y`. Khi stdin kết thúc, những submission đã xếp hàng vẫn được xử lý hết rồi `read()` mới trả `undefined`. Ctrl+C: đang chạy thì dừng lượt, rảnh thì thoát mã 0. Ctrl+D: chỉ có tác dụng khi ô nhập rỗng; lúc rảnh thì thoát mã 0, **lúc đang chạy thì bỏ qua** (dừng lượt là việc của Ctrl+C). *(Khác chế độ dòng, nơi EOF giữa lượt là thoát mã 1: owner chốt ở PR 7 để lỡ tay không giết mất lượt dài.)*

**Chữ ký chính xác** (test bám theo đúng các kiểu này):

```ts
type Key = { kind: "text" | "paste"; text: string }
  | { kind: "enter" | "backspace" | "delete" | "left" | "right" | "up" | "down" | "home" | "end" | "ctrlC" | "ctrlD" };
type Editor = { text: string; cursor: number /* vị trí UTF-16 trong text, luôn ở ranh giới grapheme */; history: string[] /* cũ trước, mới sau */ };
type BarMemo = { text: string; cols: number; prefix: string; pad: string;  // layout của lần vẽ trước: đúng bản nháp, đúng cols/prefix/pad này
  g: { rows: string[] /* chữ từng hàng */; starts: number[] /* offset văn bản mỗi hàng bắt đầu */; total: number /* số hàng */; cur: { row: number; col: number } } };  // `Layout` nội bộ của term.ts, không export
export function initEditor(): Editor;                                   // text "", cursor 0, history []
export function parseKeys(text: string): { events: Key[]; rest: string };
export function edit(s: Editor, k: Key): { state: Editor; submit?: string };   // không đổi s (trả state mới)
export function renderBar(s: Editor, o: { cols: number; rows: number; busy: boolean; frame: number; model: string; cwd: string; ask?: string }, memo?: BarMemo)
  : { lines: string[]; cursor: { row: number; col: number }; memo: BarMemo };   // row: chỉ số trong lines; col: cột hiển thị, đều từ 0; memo: truyền lại ở lần vẽ sau
```

`lines` theo thứ tự từ trên xuống: `lines[0]` là viền trên, sau đó là các hàng nhập, rồi viền dưới, cuối cùng là dòng trạng thái. Viền trên là chuỗi `─`, viền dưới là chuỗi `─` (§7c). Hàng nhập đầu tiên mở đầu bằng `› ` (hoặc bằng `ask` khi đang chờ duyệt); các hàng nối tiếp thụt 2 cột. `lines` có thể chứa mã màu SGR; độ rộng được đo bằng `Bun.stringWidth`, hàm này bỏ qua mã màu. `rows` là chiều cao màn hình: `lines.length` không bao giờ vượt `rows - 2`, để vùng cuộn luôn còn ít nhất 2 hàng. Số hàng nhập bị giới hạn bởi chỗ còn lại, và luôn có ít nhất 1. Khi `rows < 6` thì bỏ cả hai viền: thanh chỉ còn các hàng nhập và dòng trạng thái; số hàng nhập tối đa theo thang ở §7c. Màn hình thấp hơn 4 hàng không được hỗ trợ.

**Test.** Phần thuần có test đơn vị. E2E chạy trong PTY thật (`Bun.spawn({ terminal: { cols, rows, data } })`, có cả trên Windows qua ConPTY) với router giả: thanh nằm ở các hàng đáy; stream dài không đè lên thanh; chữ gõ trong lúc stream chỉ xuất hiện trong thanh và tới model dưới dạng steer; paste nhiều dòng là một prompt; duyệt `y`/`n` gõ trong thanh; đổi cỡ PTY thì thanh vẽ lại ở đáy mới; khi thoát, output cuối có `ESC[r` và mã thoát đúng; `NO_TUI=1` trong PTY thì chạy chế độ dòng.

---

## 7c. Giao diện gọn (PR 10)

Owner chốt ngày 2026-11-19/20. Mục này **thắng** mọi câu ở §7, §7b, §8 nói khác về bố cục, chuỗi hiển thị, approval và kết quả tool. Logic không nêu ở đây (đọc phím, sửa dòng, paste, routing, approval fail-closed, `clean()`, exit code) giữ nguyên.

### Màn hình đích

```
hello guys !

◆ Checking the tree first.

  $ git status                                           ← khối tool: nền xám tới mép phải, chữ màu mặc định
  └ On branch main
    nothing to commit, working tree clean

  read src/term.ts                                       ← khối thứ hai, cách khối trước một hàng trống
  └ 997 lines

───────────────────────────────────────────────────────── ⠋ running
› also run the tests▌
────────────────────────────────────────────────────────────────────
~/agent-sdk                                                  deepseek-flash
```

Lúc đang hỏi duyệt, hàng nhập là `Allow shell: bun test?  [y]es [n]o [a]lways▌`; lệnh đầy đủ nằm trong khối xám phía trên, hiện đúng một lần.

### Header

Dòng đầu tiên harness in ra (cả TUI lẫn chế độ dòng) là đúng `hello guys !`, rồi một dòng trống. Không còn dòng `harness · model …`, host của base URL, dòng `cwd … · /model · /exit …`. Cảnh báo git (nếu có) in ngay sau, như cũ.

### Thanh (`renderBar`)

Chữ ký mở rộng một trường tuỳ chọn: `renderBar(s, { cols, rows, busy, frame, model, cwd, ask?, home? }, memo?)`, kết quả như cũ. `lines` từ trên xuống: [viền trên], hàng nhập (≥ 1), [viền dưới], dòng trạng thái. `lines` có thể chứa SGR; mọi phép đo dưới đây là trên chữ đã bỏ SGR, độ rộng bằng `Bun.stringWidth`.

- **Viền.** Cả hai viền là `─` (U+2500, nét mảnh giữa ô), như bản PR 7–9; mỗi viền rộng đúng `cols` cột, vẽ mờ (dim). Owner đã thử `▁`/`▔` (sát quá) và `⎼`/`⎻` (2026-11-20) rồi chốt giữ khoảng cách rộng ban đầu.
- **`running`.** Lúc `busy`, viền trên kết thúc bằng `" " + FRAMES[frame % 10] + " running"` sát mép phải (`─` lấp phần còn lại, tổng vẫn đúng `cols`); spinner là `⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`. Khi `cols < 12` (chữ không vừa mà vẫn còn ít nhất 2 cột `─`), chỉ còn `" " + spinner` sát mép phải, không có chữ `running`. Lúc rảnh viền trên chỉ có `─`, không có chữ nào (`rảnh`/`idle` bị bỏ). Bật/tắt `busy` không đổi số hàng của thanh. Mỗi khung spinner chỉ ghi lại hàng chứa `running` (viền trên, hoặc dòng trạng thái khi không có viền).
- **Thang kích thước** (theo `rows`, là chiều cao cả màn hình):
  - Có viền khi và chỉ khi `rows ≥ 6`.
  - Số hàng nhập tối đa `maxIn = clamp(⌊rows / 4⌋, 1, 5)` (24 hàng → 5, 10 → 2, 6–7 → 1, 4–5 → 1). Vùng cuộn luôn còn ít nhất `rows − (maxIn + 3)` ≥ 2 hàng.
  - Không có viền (`rows` 4–5): thanh là 1 hàng nhập + dòng trạng thái, và `running` chuyển về dòng trạng thái (xem dưới).
- **Dòng trạng thái.** Trái là cwd, phải là model, cả hai mờ, độ rộng ≤ `cols`, không bao giờ xuống dòng. Khi có cả hai, model nằm sát mép phải (dòng rộng đúng `cols`) và cách cwd ít nhất 1 cột.
  - cwd hiển thị: nếu `home` có giá trị và cwd bằng `home` hoặc bắt đầu bằng `home` + dấu phân cách (`/` hoặc `\`) thì phần đó thành `~` (`/home/a` → `~`, `/home/a/x` → `~/x`, nhưng `/home/ab` giữ nguyên). Không đủ chỗ thì cắt từ bên trái bằng `…` (giữ đuôi, chỗ có tên thư mục).
  - Model rộng hơn chỗ của nó thì bị cắt từ bên trái bằng `…` (giữ đuôi, như cwd); phần phải không bao giờ làm dòng vượt `cols`.
  - `cols < 40`: bỏ cwd, chỉ còn phần phải. `cols < 20`: bỏ luôn model.
  - Không có viền và `busy`: phần phải là `⠋ running · model` (hoặc chỉ `⠋ running` khi `cols < 20`).
  - Thông báo paste chưa đóng (`paste not closed: Enter adds a line · Esc to leave`) thay cho cwd ở bên trái.
  - `\t`/`\n` trong model hay cwd thành dấu cách; mọi chữ đi qua `clean()`.
- **Hàng nhập.** Như §7b (bọc theo `cols`, hàng nối thụt 2 cột, cửa sổ ≤ `maxIn` hàng luôn chứa con trỏ). Thêm:
  - **Hàng chờ xuống dòng**: một hàng nhập trống chỉ để đặt con trỏ sau một hàng vừa đầy chỉ được hiện khi con trỏ đang ở đó; nó không bao giờ đẩy chữ hay câu hỏi ra khỏi cửa sổ khi con trỏ không ở đó.
  - **Con trỏ trước `\n` ở hàng đầy**: hai vị trí con trỏ khác nhau không bao giờ vẽ vào cùng một ô (cols 6, `"abcd\nef"`: con trỏ 4 và 5 ở hai ô khác nhau).
- **Câu hỏi duyệt (`ask`).** Hàng nhập đầu tiên mở bằng câu hỏi, bị cắt còn tối đa `cols − 4` cột để chữ trả lời có chỗ trên cùng hàng. Với câu trả lời tới 3 ký tự (`yes`), câu hỏi luôn nằm trong cửa sổ ở mọi cỡ `cols ≥ 10`, `rows ≥ 4`.
- **Một memo.** Layout của lần vẽ trước chỉ nằm ở một chỗ; đóng thanh (`restore`) bỏ nó.

### Đổi cỡ

- Các sự kiện `resize` dồn dập (IDE bắn liên tục khi kéo panel) được gom: thanh chỉ vẽ lại sau khi không có `resize` mới trong 50 ms, và vẽ đúng một lần cho cả loạt.
- Vẽ lại sau đổi cỡ: đặt lại DECSTBM theo kích thước mới; xoá từ hàng `top = max(1, rows_mới − min(rows_mới, h_cũ × k) + 1)` tới đáy (`ESC[top;1H` + `ESC[J`), với `h_cũ` là số hàng thanh cũ và `k = ⌈cols_cũ / cols_mới⌉` khi hẹp lại (terminal reflow làm mỗi hàng đầy thành `k` hàng), `k = 1` khi rộng ra. Khi hàng đầu của thanh cũ vẫn còn trên màn hình mới và nằm cao hơn `top` (cửa sổ cao thêm: thanh cũ nằm lại ở hàng cũ, phía trên đáy mới), vùng xoá bắt đầu từ hàng đó thay cho `top`; khi thu nhỏ thì luật này trùng với công thức. Rồi vẽ thanh mới. Sau mọi chuỗi đổi cỡ, màn hình chỉ có một thanh, ở đáy, bản nháp và câu hỏi duyệt còn nguyên.
- Output đã ở vùng cuộn không vẽ lại. Khối tool dùng `ESC[K` (dưới) nên reflow không đẻ thêm hàng xám.

### Câu trả lời của model

Mỗi đoạn text của model (đầu lượt, hoặc đoạn đầu tiên sau một khối tool) mở bằng `◆ ` ở đầu một dòng mới, với một hàng trống phía trên. Delta rỗng không mở đoạn. Text vẫn stream như cũ, `clean()` như cũ.

### Khối tool

Mọi dòng của một tool (đầu khối, chi tiết duyệt, kết quả) nằm trong một khối:

- Mỗi hàng của khối: đặt nền `ESC[48;5;236m`, `ESC[K` (xoá cả hàng bằng màu nền đó, nên nền phủ tới mép phải mà không có dấu cách đệm), rồi mới ghi `"  " + chữ`, rồi `ESC[0m` trước khi xuống dòng. Xoá TRƯỚC chữ, vì một hàng rộng đúng `cols` để con trỏ ở ô chờ xuống dòng và `ESC[K` sau chữ sẽ xoá mất ký tự cuối (pi tìm ra ở bước 6). Chữ màu mặc định, không cyan/dim/red. Chữ dài được bọc ở `cols − 2` lúc ghi, mỗi hàng bọc cũng có nền và thụt 2.
- **Đầu khối** (`formatToolHead(call, cwd)` trong ui.ts, một dòng, cắt ở 160 cột như `formatToolStart` cũ): `shell` → `$ <lệnh>`; `read` → `read <path>`; `write` → `write <đích thật>`; `search` → `search <pattern>`; tool khác → `<tên> <đối số>`. Gộp khoảng trắng, `clean()`.
- **Kết quả**: như `formatToolEnd` cũ (3 dòng đầu, `… (+N hidden lines)`, dòng cuối; `✗` cho lỗi thay cho `└`), các hàng trong cùng khối với đầu khối, không có hàng trống ở giữa.
- **Khoảng cách**: một hàng trống (không nền) trước mỗi khối và sau mỗi khối; ba tool liên tiếp là ba khối tách nhau.
- **Mỗi đầu khối hiện đúng một lần**: UI nhớ các `call.id` đã hiện đầu. `tool_start` của một call đã hiện đầu (qua approval) không in gì; `tool_end` của call chưa hiện đầu (bị skip vì steer, bị abort, JSON hỏng, bị từ chối trước khi hỏi) in đầu khối trước rồi tới kết quả.
- `Term.block(text: string): void` ghi `text` (nhiều dòng) thành các hàng khối ở vùng cuộn, bắt đầu ở đầu dòng (như `writeLine`). Chế độ dòng và `NO_COLOR` khác TTY ở chỗ không có SGR/`ESC[K`: cùng chữ, cùng thụt 2 cột, cùng hàng trống.

### Approval

- **Trong vùng cuộn**: một khối tool, và đối số chỉ hiện **một lần**. `shell`: đầu khối là `$ ` + cả lệnh, bọc theo độ rộng tối đa 20 dòng + `… (+N hidden lines: command too long, deny if unsure)` (không có thêm dòng `$ …` cắt ngắn rồi lặp lại lệnh); `write`: đầu khối `write <đích thật>` (bọc, không cắt), rồi 5 dòng `+` + `(+N more lines)`; tool khác: đầu khối `<tên> <đối số>`, đối số cắt 500. Với tool nhớ được thì thêm một hàng cuối `[a]lways = every <tool> call, for the rest of the session`. Không còn `┌`/`└ cho phép?`.
- **Câu hỏi** (`formatAsk(call, alwaysable, cwd)` trong ui.ts): `Allow <tool>: <arg>?  [y]es [n]o [a]lways`, bỏ ` [a]lways` khi `alwaysable === false`. `<arg>` là đối số chính (giống đầu khối nhưng không có `$`/tên tool), gộp khoảng trắng, `clean()`, cắt còn 40 cột bằng `…`; `write` dùng đích thật.
- TUI: câu hỏi nằm ở hàng nhập (`term.ask`). Chế độ dòng: câu hỏi in trên một dòng riêng ngay sau khối, theo sau là một dấu cách, câu trả lời gõ tiếp trên dòng đó.
- Khối duyệt và câu hỏi không bao giờ đè lên thanh hay bị thanh che: khối nằm trọn trong vùng cuộn, câu hỏi chỉ ở hàng nhập.
- Trả lời không rõ thì hỏi lại đúng câu đó, ở đúng chỗ đó; mọi luật fail-closed ở §8 giữ nguyên.

### Chuỗi tiếng Anh

Mọi chuỗi chương trình in ra là tiếng Anh (tài liệu thiết kế vẫn tiếng Việt). Bảng chuỗi chính xác:

| Chỗ | Chuỗi |
|---|---|
| đang chạy | `⠋ running` |
| paste quá cỡ | `paste over 1 MiB: the rest was dropped` |
| paste chưa đóng | `paste not closed: Enter adds a line · Esc to leave` |
| dòng ẩn của kết quả | `… (+N hidden lines)` |
| lệnh quá dài | `… (+N hidden lines: command too long, deny if unsure)` |
| write còn dòng | `(+N more lines)` |
| write ngoài cwd | `(outside the working directory or invalid: the tool will refuse)` |
| always | `[a]lways = every <tool> call, for the rest of the session` |
| git: trong `.git` | `inside the .git directory, not a working tree` |
| git: không phải repo | ``⚠ This folder is not a git repo (git is used for undo). Run `git init` to enable it.`` |
| git: mã thoát | `git exited with code N` |
| git: lỗi khác | `⚠ Could not check git: <why>` |
| wizard: mở đầu | `Config will be written to <file>` |
| wizard: base URL | `OPENAI_BASE_URL (e.g. http://localhost:20128/v1): ` |
| wizard: key | `OPENAI_API_KEY (leave empty for a local router): ` |
| wizard: model | `MODEL (model name on the router): ` |
| wizard: giá trị sai | `invalid value, try again` |
| wizard: không lưu được | `this value cannot be saved correctly in a .env file, change it and try again` |
| wizard: cặp giá trị | `  these values cannot be written together to the .env file (their quotes interfere), start again` |
| wizard: file cũ | `the old file has a multi-line value containing a wizard variable name; fix it by hand or delete the file, then run --setup again` |
| `--setup` ghi đè | `overwrite <file>? [y/N] ` |
| `--config` không có | `config file not found; use --setup to create it` |

Các chuỗi vốn đã là tiếng Anh (`model: …`, `Error: …`, `stdin closed: the running turn was aborted`, `↳ steer: …`) giữ nguyên.

---

## 8. Entry point (`index.ts`): cấu hình, wizard, REPL

- **Cấu hình thuộc về harness, không thuộc cwd.** Nguồn duy nhất là một file, đọc bằng `parseEnv` của `node:util`: đường dẫn lấy từ argv `--config <file>` hoặc `--config=<file>` (`util.parseArgs` strict: cờ lạ hay thiếu giá trị thì in một dòng nêu tên cờ rồi exit khác 0, không bao giờ rơi về cấu hình mặc định hay wizard), mặc định `<repo harness>/.env`. Không đọc biến cấu hình nào từ `process.env` (kể cả đường dẫn file): Bun tự nạp `.env` của cwd vào `process.env`, nên một dự án mà đặt được đường dẫn cấu hình là chuyển hướng được model và key của harness. Để `.env` của dự án (`HTTP(S)_PROXY`, `NODE_TLS_*`...) cũng không lọt vào `fetch` của chính harness, shebang là `#!/usr/bin/env -S bun --no-env-file` và script `start` là `bun --no-env-file src/index.ts` (đã kiểm chứng: shim `bun link` trên Windows giữ nguyên cờ của shebang).
- **Biến**: `OPENAI_BASE_URL` (bắt buộc, phải là URL `http:` hoặc `https:`), `MODEL` (bắt buộc); `OPENAI_API_KEY` (mặc định rỗng, router local không cần); `CONTEXT_WINDOW` (mặc định 128000; hiện chỉ được kiểm tra hợp lệ, chưa dùng cho đến context.ts); `IDLE_TIMEOUT_MS`, `CONNECT_TIMEOUT_MS` (tuỳ chọn, số nguyên >= 0, 0 = không đặt timer); `REASONING_FORMAT` (tuỳ chọn, một trong `openai`/`deepseek`/`openrouter`, mặc định `openai`: shape của body, env-only nên một phiên không đổi được); `REASONING_EFFORT` (tuỳ chọn, level khởi đầu: `default`/`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`; rỗng hay `default` = không gửi field; `/thinking` override trong phiên). Cả hai được trim + lowercase; giá trị lạ là lỗi khởi động nêu tên biến và giá trị; `REASONING_FORMAT` mà không có `REASONING_EFFORT` là hợp lệ (chưa gửi gì cho đến khi `/thinking`). Lỗi cấu hình: một dòng `Error: ... (đường dẫn file)` nêu tên biến, ra stderr, exit 1, không stack.
- **`--config` tường minh**: nếu người dùng truyền `--config` mà đường dẫn không có thì in một lỗi nêu đường dẫn kèm gợi ý `dùng --setup để tạo` rồi exit 1, không hỏi 3 câu và không tạo file (gõ nhầm đường dẫn không được lặng lẽ mở wizard). Đường dẫn là thư mục (không phải file) thì lỗi `config path is not a file`, kể cả khi có `--setup`. Không có cờ nào và đường dẫn mặc định chưa có file thì wizard tự chạy. Chỉ lỗi ENOENT mới nghĩa là file chưa có; lỗi khác (EACCES, ENOTDIR, ELOOP...) thoát ngay với đúng lỗi đó, không mở wizard.
- **`--setup`** (`parseArgs`: `setup` kiểu boolean): luôn chạy wizard và ghi vào `--config <file>` hoặc đường dẫn mặc định. Trước khi hỏi bất cứ gì (`ensureWritable`), đích phải ghi được: tổ tiên GẦN NHẤT đang tồn tại phải là thư mục ghi được (thư mục còn thiếu thì lần ghi tự tạo, nên `--config <thư mục mới>/.env` vẫn chạy), file đích nếu đã có thì không được read-only; không thì in `config file is not writable: <đường dẫn>` ra stderr, exit 1, chưa hỏi key (Windows không đọc được quyền của thư mục theo cách này, nhưng file read-only vẫn bắt được). File đã có thì hỏi `ghi đè <đường dẫn>? [y/N]` trước; chỉ `y`/`yes` mới ghi, trả lời khác thì exit 0 và không đụng file. Wizard chỉ thay đúng 3 khoá `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `MODEL` (kể cả dạng `export X=`); mọi dòng khác (`CONTEXT_WINDOW`, timeout, comment, dòng trống, giá trị nhiều dòng trong nháy) được giữ nguyên từng byte, không chuẩn hoá CRLF. Việc ghi nguyên tử (cách ghi duy nhất, cả lần chạy đầu): `<file>.tmp` cũ bị xoá trước để file tạm luôn được tạo mới, rồi `Bun.write` ghi nội dung với `mode: 0o600` VÀ trên POSIX `chmodSync(tmp, 0o600)` ngay trước khi đổi tên (Bun.write không bảo đảm áp mode lúc tạo — CI đã thấy file ra 0644; Windows không có mode nên file giữ ACL của thư mục), nội dung mới được viết vào đó rồi đổi tên đè lên file cũ, nên lỗi giữa chừng không làm mất cấu hình; nếu ghi hay đổi tên lỗi thì `.tmp` bị xoá (không để API key lại trong file tạm; `.env.tmp` cũng nằm trong `.gitignore`). Đổi tên thay file nên một `--config` là symlink sẽ thành file thường (đích của link giữ bản cũ) và một file nằm trong thư mục không ghi được sẽ lỗi (chấp nhận được). Nếu một giá trị nhiều dòng trong file cũ chứa tên một trong ba khoá thì dừng trước khi hỏi, không ghi gì.

  Kết quả theo ba đầu vào (`--config` có truyền?, `--setup`?, file có sẵn?):

  | `--config` | `--setup` | file có sẵn | kết quả |
  |---|---|---|---|
  | không | không | không | wizard chạy |
  | không | không | có | đọc file |
  | không | có | không | wizard chạy |
  | không | có | có | hỏi `ghi đè <đường dẫn>? [y/N]`, rồi wizard |
  | có | không | không | lỗi, exit 1 (gợi ý `dùng --setup để tạo`) |
  | có | không | có | đọc file |
  | có | có | không | wizard tạo file |
  | có | có | có | hỏi `ghi đè <đường dẫn>? [y/N]`, rồi wizard |
  | bất kỳ | bất kỳ | là thư mục | lỗi `config path is not a file`, exit 1 |

- **Lần chạy đầu** (chưa có file, đường dẫn mặc định): hỏi `OPENAI_BASE_URL`, `OPENAI_API_KEY` (được để trống), `MODEL`, ghi file rồi vào phiên luôn (ghi như `--setup`, xem bullet trên: qua `<file>.tmp` ở mode 0600 rồi đổi tên). Lần sau không hỏi gì. URL sai hoặc MODEL rỗng thì hỏi lại; một giá trị không thể lưu đúng vào file `.env` cũng chỉ hỏi lại riêng giá trị đó. Cả file được ghi bằng tổ hợp kiểu nháy đầu tiên (không nháy, `"`, `'`, `` ` ``) mà `parseEnv(cả file)` đọc ngược ra đúng cả ba giá trị (kiểm tra cả file, vì một dòng có thể đổi cách đọc dòng kế, ví dụ nháy không đóng); không tổ hợp nào đúng (ví dụ giá trị có đủ cả ba loại nháy) thì hỏi lại từ đầu.
- **`/model <tên>`** đổi model cho phần còn lại của phiên, giữ lịch sử, không ghi file. `createProvider(cfg)` đọc `cfg.model` ở mỗi request, nên `/model` chỉ gán `cfg.model` (agent và lịch sử giữ nguyên); một provider mới mà cache `model` lúc tạo sẽ làm hỏng `/model`. `/model` không đối số in model hiện tại. Một lệnh là cả dòng và không gì khác (`routeInput`): đúng `/exit`, đúng `/model`, hoặc `/model` kèm đúng một token không có khoảng trắng (`/model org/model:tag`). Mọi dòng khác bắt đầu bằng `/` (như `/tmp đầy rồi`, `/model đang trả về 404, tại sao?`, `/exit ngay nhé`, hay `/help` khi chưa có) là prompt (hoặc steer lúc đang chạy) bình thường gửi cho model: một câu văn không được đổi tên model hay thoát phiên. Ba lệnh này chạy cả lúc đang có lượt (chúng được xét trước bước steer): `/exit` giữa lượt dừng lượt rồi thoát với mã 0; `/model` có hiệu lực từ request kế tiếp. Dòng trống lúc rảnh chỉ vẽ lại `› `. **Dán nhiều dòng**: các dòng đến trong cùng một lượt (cùng chunk, trước khi event loop rảnh — gom bằng `setImmediate`) được nối bằng `
` thành MỘT lượt gom (`routeBlock`), rồi mới phân loại: lúc rảnh là một prompt, lúc đang chạy là một steer. Một lượt gom nhiều dòng không bao giờ là lệnh, kể cả khi dòng đầu là `/exit` hay `/model`: cả khối là text gửi model. Lượt đọc đang chờ được giữ lại khi hết lượt gom (không có dòng nào bị mất).
- **`/thinking [level]`** là lệnh session-only thứ ba, cùng luật strict với `/model`: cả dòng, và đúng **một** token không khoảng trắng (`routeInput`), nên `/thinking about it` hay `/thinking high now` là prompt gửi model. Không đối số in `thinking: <format> · <level>` (hoặc `· default (no field sent)`); `default` bỏ field cho các request sau; một level trong allowlist gán `cfg.reasoningEffort`, có hiệu lực từ request kế tiếp (provider đọc cfg mỗi request, cùng cơ chế `/model`); giá trị lạ in `thinking: unknown level "<x>" (use default|none|minimal|low|medium|high|xhigh|max)` và **giữ level cũ**. Lệnh không đổi history (reasoning cũ vẫn được echo), không đổi `REASONING_FORMAT`, không ghi file; `/model` không xoá level. Level gửi cho mọi model, không có allowlist model: gateway không nhận thì trả 400 và lỗi hiện ra bình thường. Chạy được cả lúc đang có lượt. Với `REASONING_FORMAT=deepseek` và request có `tools`, lượt tool-call vẫn mang placeholder `reasoning_content: " "` ở mọi level trừ `none`, kể cả `default`/chưa set.
- **Approval** (khối duyệt, câu hỏi gọn và chuỗi theo §7c): khi đang chờ `[y/n/a]`, dòng stdin kế tiếp là câu trả lời (không bao giờ là steer); trả lời không rõ thì hỏi lại; signal abort trả "no"; câu trả lời rỗng (chỉ Enter) cũng là "no": Enter không bao giờ chạy tool. Lời nhắc: `shell` hiện cả lệnh (xuống dòng theo độ rộng, không cắt) tối đa 20 dòng hiển thị, quá thì thêm `… (+N dòng ẩn: lệnh quá dài, hãy từ chối nếu không chắc)` với N là số dòng NGUỒN (ngăn bởi newline) chưa hiện hết, dòng chỉ hiện một phần cũng tính là ẩn; công việc bị chặn theo phần hiện ra (chỉ một tiền tố đủ lấp 20 dòng được `clean()`, phần còn lại chỉ được quét đếm newline; `write` chỉ lấy 5 dòng đầu và đếm tổng bằng cách quét newline); `write` hiện đích thật tương đối với cwd thật (symlink/junction được theo, xem "Kết quả tool" bên dưới) và các dòng `+`. `a` (always) áp cho cả TÊN tool trong phần còn lại của phiên, và lời nhắc nói rõ phạm vi: `[a]lways: mọi lần gọi <tool> từ giờ, cả phiên`. Riêng `write` (`alwaysable: false`) không bao giờ hiện `[a]lways` và không bao giờ được nhớ: gõ `a` ở đó không phải câu trả lời, UI hỏi lại đúng prompt đó và không gửi gì cho agent (agent cũng phòng thủ, fail-closed: chỉ `yes`/`always` mới chạy tool, `always` cho tool không nhớ được là một `yes`, mọi giá trị khác — kể cả `undefined` do UI lỗi — là từ chối), nên lần ghi sau vẫn hỏi — vì một link có thể làm hai lần ghi cùng một đường dẫn ra hai đích khác nhau. Một dòng cuối bằng `
` không phải thêm một dòng: đúng 20 dòng mà kết thúc bằng newline thì không có dòng ẩn nào (trước đây báo `+1 dòng ẩn`); `write` đếm như vậy từ đầu. Tool `dangerous` mới phải thêm nhánh trong `formatApproval` (ui.ts), không thì rơi vào nhánh cắt 500 ký tự và mất phần đuôi.
- **Không rò key**: sau khi đọc cấu hình, mọi mục `process.env` có giá trị bằng `OPENAI_API_KEY` bị xoá, nhưng chỉ khi key dài từ 8 ký tự (key giữ chỗ như `true`, `ollama` mà xoá theo giá trị thì xoá nhầm biến không liên quan, ví dụ `CI=true`). `Bun.spawn` mặc định dùng bản chụp env lúc khởi động (xoá `process.env` không tới được tiến trình con), nên mọi tiến trình con đều spawn qua `spawnTool()` (guard.ts), thứ luôn truyền `env: childEnv()`, một bản sao của env hiện tại.
- **Không để lệnh mồ côi**: stdin EOF, SIGTERM, SIGHUP, `uncaughtException` và `unhandledRejection` (cùng một handler `crash`) gọi `abort()`, đợi lượt chạy (agent chờ ~1s cho tool dọn dẹp) rồi mới thoát. EOF, SIGTERM hoặc SIGHUP lúc đang chạy một lượt là thất bại: in `stdin closed: the running turn was aborted` (hoặc `SIGTERM: ...`, `SIGHUP: ...`) và exit 1; lúc rảnh exit 0. Một lý do thoát nhẹ hơn đến sau không hạ mã thoát đã khác 0. `crash` in cả stack (chỉ lỗi cấu hình mới không có stack). Ctrl+C: đang chạy thì dừng lượt, rảnh thì thoát (trừ lúc đang hỏi cấu hình: handler chỉ được đăng ký sau bước đó, nên Ctrl+C ở đó dừng tiến trình theo mặc định của hệ điều hành, không phải mã 0/1 liệt kê dưới đây). Mã thoát: 0 cho `/exit`, Ctrl+C lúc rảnh, EOF/SIGTERM/SIGHUP lúc rảnh và từ chối ghi đè `--setup`; 1 cho lỗi khởi động, EOF/SIGTERM/SIGHUP giữa lượt và crash.
- **Ký tự điều khiển**: mọi thứ do model hay tool tạo ra mà UI in (dòng `tool_start`, kết quả tool, lời nhắc approval, text stream, dòng lỗi, `die()`, thông báo git, dòng `↳`, banner) đi qua `clean()` của ui.ts: luật theo thuộc tính Unicode, không phải danh sách: mọi ký tự điều khiển (Cc), định dạng (Cf), ngăn cách dòng/đoạn (Zl/Zp) và `Default_Ignorable_Code_Point` (gồm bidi, zero-width, soft hyphen, hangul filler U+3164/115F/1160/FFA0, variation selector, CGJ U+034F, khối tag) thành dạng nhìn thấy được (`\x1b`, `\u{202e}`), CR thành `␍`, thêm U+2800 (ô braille trống: vẽ ra như không có gì nhưng không phải default-ignorable). Giữ nguyên: tab, xuống dòng, ZWJ (U+200D), ZWNJ (U+200C) và VS16 (U+FE0F, chỉ chọn kiểu hiển thị emoji như `❤️`): đều không đổi thứ tự hay giấu chữ; và unicode thường (việt, 🚀). Các variation selector khác (U+FE00-FE0E, U+E0100-E01EF) vẫn bị thoát. Không thì `rm -rf ~ #<ESC>[2K<CR>bun test` có thể vẽ đè lên dòng lệnh mà người dùng sắp duyệt.
- **Kết quả tool** (vẽ thành khối theo §7c; chuỗi tiếng Anh theo bảng ở §7c): dòng `tool_start` (`formatToolStart`) chỉ xử lý phần đầu của đối số khi nó rất dài (và với `write` thì hiện đích thật, xem cuối bullet; `cwd` là tham số thứ hai, mặc định `process.cwd()` — chính là cwd của agent, vì harness không bao giờ đổi cwd) (mở rộng phần đầu nếu gộp khoảng trắng làm nó ngắn lại), kết quả vẫn bằng xử lý cả chuỗi. Kết quả tool hiện 3 dòng đầu và dòng cuối (đuôi chứa exit code/lỗi, xem `clip()`), giữa là `(+N dòng ẩn)`; chỉ ẩn khi ẩn được từ 2 dòng trở lên (một dòng ẩn chiếm chỗ bằng chính dòng đánh dấu), nên từ 5 dòng trở xuống thì hiện hết. Chỉ các dòng được hiện mới đi qua `clean()` (kết quả có thể dài 30 KB). Lời nhắc approval của `write` hiện ĐÍCH THẬT tương đối với cwd (`realTargetIn`, theo cả symlink/junction: `innocent/pre-commit` với `innocent -> .git/hooks` hiện là `.git/hooks/pre-commit`; không phải chuỗi model gửi, vì một tiền tố dài rồi `/../../.git/hooks/x` sẽ bị cắt mất phần quan trọng), xuống dòng chứ không cắt như lệnh `shell`; ngoài cwd (tool sẽ từ chối) thì hiện đường dẫn gốc kèm ghi chú; rồi 5 dòng đầu và `(+N dòng)` nếu còn nữa; mọi dòng ở đó được `clean()` rồi mới cắt về độ rộng tối đa (thoát ký tự làm văn bản dài ra, nên độ rộng phải chặn SAU khi thoát). Banner (model, cwd) và dòng `/model` cũng qua `clean()`. Steer và follow-up được nhận thì UI in lại một dòng `↳`; sau mỗi lệnh `/...` lúc rảnh in lại `› `.
- **CRLF trong text stream**: `\r\n` được chuẩn hoá thành `\n` trước `clean()`, và phần đuôi cuối delta mà cặp của nó có thể đến ở delta sau được giữ lại: một CR (CRLF bị cắt đôi giữa hai delta vẫn đúng) hoặc một high surrogate lẻ (emoji bị cắt đôi vẫn nguyên); đuôi không bao giờ có cặp được `clean()` rồi in trước đầu ra kế tiếp (CR lẻ thành `␍`). Kết quả tool tách dòng bằng `\r?\n`; lệnh `shell` có CRLF vẫn hiện `␍`. Phần xem trước nội dung của `write` bỏ một CR ở cuối mỗi dòng, nên nội dung CRLF hiện như LF ở các dòng `+`.
- **Thoát có hạn**: sau `abort()` harness chờ lượt chạy tối đa ~2s rồi thoát, để một lượt kẹt không treo việc thoát.
- **Kiểm tra git** (`checkGit`): ok chỉ khi `git rev-parse --is-inside-work-tree` thoát 0 và in `true` (trong thư mục `.git/` nó in `false`). "Không phải repo" nhắc `git init`; lỗi khác (`safe.directory`, thiếu git...) thì hiện dòng lỗi của chính git, không nhắc `git init`. Chạy song song với việc đọc cấu hình và với `LC_ALL=C` (đoạn `not a git repository` được khớp bằng tiếng Anh); chờ tối đa 2s trước dòng nhắc đầu tiên, quá hạn thì bỏ qua, không cảnh báo (tiến trình git không bị kill).
- `main` chỉ chạy khi `import.meta.main`, nên test import được `loadConfig` / `checkGit`.

---

## Rủi ro đã biết

- Router fallback sang model không hỗ trợ tool calling, hoặc trả `tool_calls` sai định dạng.
- Router không trả `usage` khi stream → đếm token chỉ là ước lượng, compact có thể chạy muộn.
- Kill cây tiến trình của `shell` đã kiểm chứng trên Windows (`taskkill /T`) và Linux (process group). Descendant thoát khỏi cây (`start /b`, `server &`, `setsid`) vẫn chạy tiếp và có thể giữ pipe: sau khi lệnh thoát hoặc bị dừng (timeout/abort), `run()` chỉ đợi thêm ~1s rồi trả output đã có (thành công nếu lệnh tự thoát, lỗi `timed out` nếu bị timeout). Cách nâng cấp: job object / cgroup.
- `bunfig.toml` trong cwd: harness chạy dưới `bun` ngay trong thư mục dự án, nên `preload` trong `bunfig.toml` của dự án chạy trước `main()`, y như với mọi lệnh `bun` chạy trong repo đó (cờ `--no-env-file` chỉ chặn `.env`). Không có giá trị `--config=` nào dùng được trên cả ba hệ điều hành để chặn nó: `/dev/null` chỉ chạy trên POSIX (Windows báo `EINVAL`, harness không khởi động), `NUL` chỉ chạy trên Windows; đã kiểm chứng cả khi chạy trực tiếp lẫn qua shim `bun link`. Đừng chạy harness trong repo không tin cậy. Cách nâng cấp khi đóng gói cho người khác: launcher theo hệ điều hành (`sh` với `/dev/null`, `.cmd` với `NUL`).
