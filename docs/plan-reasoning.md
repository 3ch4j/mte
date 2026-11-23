# Kế hoạch: mức reasoning + lệnh `/thinking`

> Trạng thái: đã chốt hướng 2026-11-23 (1.A, 2.A, 3.A, 4.A); owner chốt bổ sung 2026-11-23 sau review vòng 1 (A1, A2, C1 — xem `docs/fix-reasoning-r1.md`); owner chốt H3 sau review vòng 2 (xem `docs/fix-reasoning-r2.md`); **đã implement** trên branch `feat/reasoning-effort` (slices 1-6). Bằng chứng: chưa có — xem §10.
> Branch: `feat/reasoning-effort`.
> Ghi chú: `origin/feat/provider-flex` (EXTRA_BODY/EXTRA_HEADERS) **không** vào main, nên PR này **không** thêm `EXTRA_BODY`; khi level unset thì không gửi field nào.

## 1. Mục tiêu

- Thêm mức reasoning/thinking cho model qua endpoint OpenAI-compatible hiện có.
- Điều khiển bằng lệnh `/thinking` trong REPL (session-only, giống `/model`), và bằng `REASONING_EFFORT` trong `.env` làm giá trị khởi đầu.
- Không phá loop tool: reasoning mà router trả về phải được giữ đúng sequence và gửi lại theo luật của provider (sanitize outbound khi cần).
- Không hiển thị reasoning ra UI. "Hiển thị reasoning" vẫn nằm ở mục "Để sau" của roadmap.

## 2. Không nằm trong phạm vi

- API riêng của Anthropic/Gemini (Responses API, Messages API): architecture đã defer. Anthropic/Gemini đi qua OpenRouter hoặc router khác.
- Hiển thị `reasoning_content`/`reasoning_details` cho người dùng.
- Token budget chính xác (`budget_tokens`) cho Anthropic. V1 chỉ có level; gateway tự map. Gateway cần JSON khác thì dùng `EXTRA_BODY`.
- `max_tokens`/`max_completion_tokens` config.
- `/clear`, `/resume`, `/undo`, context pruning.
- Tự xoá level khi `/model` đổi model. **Không làm.** Người dùng giữ level; gateway không nhận thì trả 400 và lỗi hiện ra bình thường.
- Retry/backoff khi 400.

## 3. Vì sao không chỉ là "thêm một field JSON"

Request thì đúng là chỉ thêm vài field. Nhưng harness luôn gửi `tools` trong mọi request, nên:

- **DeepSeek thinking + tools**: phải gửi lại `reasoning_content` của *mọi* assistant turn trước đó, kể cả turn không gọi tool. Thiếu → `400`. ([docs](https://api-docs.deepseek.com/guides/thinking_mode/))
- **OpenRouter + Claude/Gemini**: phải gửi lại `reasoning_details` đúng sequence gốc và giữ `signature`; trước khi gửi, sanitize theo SDK OpenRouter (bỏ text thiếu signature, dedupe, giữ `[]` — §7.5). Streaming phải merge fragment đúng; sai → `Invalid signature in thinking block`/`Corrupted thought signature`. ([docs](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens), [issue](https://github.com/OpenRouterTeam/ai-sdk-provider/issues/423))
- Các SDK đã từng sai đúng chỗ merge này: ([1](https://github.com/OpenRouterTeam/ai-sdk-provider/issues/519), [2](https://github.com/agno-agi/agno/issues/8794)).

Vì vậy PR này gồm **hai lớp**:

1. Request knob: `/thinking` + `REASONING_EFFORT`/`REASONING_FORMAT`.
2. Transport: nhận reasoning từ SSE, gắn vào assistant message, gửi lại trong history.

Lớp 2 độc lập với `/thinking`: kể cả `/thinking default`, reasoning cũ trong history vẫn phải được echo — đó là luật của provider khi có `tools`.

## 4. Hợp đồng cấu hình

| Biến | Giá trị | Mặc định | Ghi chú |
|---|---|---|---|
| `REASONING_FORMAT` | `openai`, `deepseek`, `openrouter` | `openai` | Shape của body. Env-only, không đổi bằng lệnh. |
| `REASONING_EFFORT` | `default`, `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | unset | Giá trị khởi đầu cho session; `/thinking` override. `default` = không gửi field. |

Quy tắc parse:

- Trim + lowercase. Không có khoảng trắng bên trong.
- `REASONING_EFFORT` rỗng hoặc `default` → coi như unset.
- `REASONING_FORMAT` lạ → lỗi khởi động, nêu tên biến và giá trị.
- `REASONING_EFFORT` lạ → lỗi khởi động, nêu tên biến và giá trị.
- `REASONING_FORMAT` set mà `REASONING_EFFORT` chưa set: **hợp lệ**. Chưa gửi field nào cho đến khi `/thinking <level>`.
- Level hợp lệ nhưng gateway không hỗ trợ: harness gửi nguyên; gateway có thể trả 400 hoặc tự map sang mức gần nhất (OpenRouter/vLLM), harness không tự đoán và không phát hiện remap. Không dùng một ví dụ model cụ thể làm hợp đồng.

## 5. Lệnh `/thinking`

Là command của REPL, cùng luật strict với `/model`: **cả dòng** mới là lệnh.

| Lệnh | Hành vi |
|---|---|
| `/thinking` | In `thinking: <format> · <level>`, hoặc `thinking: <format> · default (no field sent)` |
| `/thinking high` | Đặt level cho các request sau; không ghi `.env` |
| `/thinking default` | Bỏ field; model tự quyết |
| `/thinking none` | Tắt tường minh, map theo format (xem §6) |
| `/thinking hgih` | In lỗi, giữ level cũ |
| `/thinking about it` | Là prompt gửi model, không phải lệnh |
| `/thinking high now` | Là prompt (chỉ nhận đúng một token) |
| `/thinking` khi đang chạy | Được; request kế tiếp trong cùng lượt dùng level mới, giống `/model` |

`/thinking` áp cho **mọi model**, không auto-detect theo tên model. `REASONING_FORMAT` quyết định shape body: provider nhận `reasoning_effort` (OpenAI/vLLM/LiteLLM/Gemini OpenAI-compat) dùng `openai`, DeepSeek dùng `deepseek`, OpenRouter dùng `openrouter`.

Chi tiết:

- `routeInput` thêm regex `^\/thinking(?:\s+(\S+))?$`; `Input.name` thêm `"thinking"`.
- Paste nhiều dòng không bao giờ là lệnh (luật `routeBlock` giữ nguyên).
- Level đã validate in ra qua `clean()`; level chưa validate chỉ được xuất hiện trong thông báo lỗi, và cũng qua `clean()` (chặn ESC/Cf).
- Lệnh không đổi history, không xoá reasoning cũ, không đổi `REASONING_FORMAT`, không ghi file.
- `/model` giữ nguyên `cfg.reasoningEffort`.
- `REASONING_FORMAT` là env-only: `/thinking` dùng cho mọi model, nhưng đổi sang provider cần shape khác (DeepSeek ↔ OpenRouter ↔ openai) phải khởi động lại với format đó. Không auto-detect theo tên model; nếu provider nhận `reasoning_effort`, format `openai` là đường chung.
- Level là thuộc tính của model; đổi model sang model không nhận field có thể 400. README ghi rõ: dùng `/thinking default` hoặc khởi động lại nếu gặp.

Chuỗi UI đề xuất (tiếng Anh, theo convention hiện tại):

```
thinking: openai · high
thinking: openai · default (no field sent)
thinking: unknown level "hgih" (use default|none|minimal|low|medium|high|xhigh|max)
```

## 6. Mapping body

Level đã set:

| Format | Body thêm vào |
|---|---|
| `openai` | `{ "reasoning_effort": "<level>" }` |
| `deepseek` | `{ "reasoning_effort": "<level>", "thinking": { "type": "enabled" } }` |
| `openrouter` | `{ "reasoning": { "effort": "<level>" } }` |

Level `none`:

| Format | Body thêm vào |
|---|---|
| `openai` | `{ "reasoning_effort": "none" }` |
| `deepseek` | `{ "thinking": { "type": "disabled" } }` |
| `openrouter` | `{ "reasoning": { "effort": "none" } }` |

Level `default`/unset: không thêm field nào.

- `openai` cũng phủ vLLM, LiteLLM và phần lớn gateway (vLLM nhận `reasoning_effort` top-level). Gemini OpenAI-compat nhận `reasoning_effort`, nhưng Gemini 3+ trả thought signature trong `tool_calls[].extra_content` và bắt buộc echo lại; `ToolCall` giữ field này (đã chốt 4.A), nên tool loop trực tiếp với Gemini 3+ dùng được.
- `deepseek` dùng toggle `thinking.type`: DeepSeek cũng nhận `reasoning_effort: "none"`, nhưng khi có `thinking` thì `type` thắng; `none` gửi `thinking.disabled`, các level khác gửi `thinking.enabled` + `reasoning_effort`.
- `openrouter` dùng object `reasoning`; đây là đường tới Claude/Gemini sau OpenRouter.
- Không có allowlist model: level gửi cho mọi model; provider không nhận thì 400 hoặc remap (không tự đoán).
- Ollama native `think` và các knob lạ khác: dùng `EXTRA_BODY`; không thêm format nếu chưa cần.
- **Thứ tự merge body**: defaults → `EXTRA_BODY` (nếu có) → reasoning fragment. Khi level được set, reasoning thắng các key của nó; khi level unset, `EXTRA_BODY` được tự do set. `OWNED_BODY` (`model`, `messages`, `tools`, `stream`) vẫn bất khả xâm phạm.
- **Đọc cfg mỗi request**, không cache fragment lúc `createProvider`. `createProvider(cfg)` đã đọc `cfg.model` mỗi request; `/thinking` phải hoạt động cùng cơ chế. Đây là invariant có test riêng.

## 7. Transport reasoning

### 7.1 Kiểu dữ liệu

Thêm optional vào `AssistantMessage`:

```ts
reasoning_content?: string;       // DeepSeek
reasoning?: string;               // OpenRouter, vLLM
reasoning_details?: object[];     // OpenRouter, opaque; không định nghĩa type vendor
```

`ToolCall` thêm optional `extra_content?: object` (Gemini 3+ thought signature; giữ nguyên vendor field, không parse). Không đổi `Message`/`Provider` signature. Agent đã push nguyên object `reply` vào history (`agent.ts`), nên các field này tự động được gửi lại ở request sau.

### 7.2 Gom từ SSE

- `delta.reasoning_content` (string) → nối vào `reasoning_content`.
- `delta.reasoning` (string) → nối vào `reasoning`.
- `delta.reasoning_details` (array) → merge theo §7.3.
- `delta.tool_calls[].extra_content` (object) → giữ nguyên trên `ToolCall` tương ứng; không parse/đổi; không xoá giá trị đã có.
- Giá trị không phải string/array/object: bỏ qua, không crash.
- Reasoning **không bao giờ** phát thành `AgentEvent.text`; `content` chỉ đến từ `delta.content`.
- `done.message` chỉ chứa field khi có nội dung (string khác rỗng); riêng `reasoning_details` phải giữ `[]` nếu stream đã gửi field (DeepSeek V4 thinking trả `[]` và cần echo lại), chỉ bỏ khi stream không gửi. `delta.reasoning_details` không phải array → bỏ qua hoàn toàn, không lưu/echo (OpenRouter providers có thể trả 500 nếu assistant message mang string `reasoning_details`).
- Nếu router gửi cả `reasoning` và `reasoning_content`, giữ cả hai đúng như nhận; không tự chọn một.
- DeepSeek: `reasoning_content` rỗng/không có vẫn không lưu; khi gửi request với `tools` và thinking đang bật, provider chèn placeholder `" "` theo §7.4.

### 7.3 Merge `reasoning_details`

OpenRouter stream mỗi chunk một phần của array; phải dựng lại đúng sequence mà non-streaming sẽ trả. Không dùng `index` làm key: trong stream `index` thường luôn `0`, và fragment chỉ có `signature` có thể không có `index`/`id`.

Thuật toán (theo SDK OpenRouter):

- Duyệt từng detail trong từng chunk theo thứ tự xuất hiện.
- `reasoning.text`:
  - Nếu detail cuối là `reasoning.text` và **chưa có** `signature` → nối `text`, điền `signature`/`format`/`id` nếu thiếu.
  - Nếu detail cuối đã có `signature` → push detail mới (một thinking block mới).
  - Fragment chỉ có `signature` (không `text`) đi theo nhánh trên: nó đóng block text đang mở **kể cả khi fragment mang `id` khác**; block giữ `id` đầu tiên của nó; nếu không có text detail chưa sign thì push.
- `reasoning.summary`: nếu detail cuối là `reasoning.summary` → nối `summary`, điền `format`; nếu không → push.
- `reasoning.encrypted`: push nguyên blob; chỉ nối `data` khi cùng `id` (fragment của cùng blob); không nối khác `id`.
- Type khác: push nguyên.
- Không dùng `index` làm key; không sắp xếp lại; không dedupe trong lúc merge.
- **Luật `id` chung (owner chốt 2026-11-23, review r2 H3):** hai fragment cùng type mà **cả hai** có `id` và `id` khác nhau thì là hai block, ở mọi type, trước mọi luật nối ở trên. Fragment không có `id` thì vẫn nối vào block đang mở. Ngoại lệ: `reasoning.encrypted` chỉ nối khi cả hai cùng `id` thật, nên fragment không `id` đến sau blob có `id` mở block mới; fragment chỉ có `signature` luôn đóng block text đang mở bất kể `id` (việc tách theo `id` không áp cho nó); hai `id` dạng object/array là cùng `id` khi nội dung JSON giống nhau (cùng dạng canonical với dedupe §7.5), không so tham chiếu.
- **Field thiếu (review r2 H1):** `null`, `undefined` và `""` đều tính là thiếu. Chuỗi rỗng không phải `id`, không đóng text block như một `signature`, và không chặn giá trị thật đến ở chunk sau.
- Sau merge, đánh lại `index` tuần tự `0..n-1` để khớp sequence non-streaming; nếu §7.5 lọc/dedupe, đánh lại lần cuối sau sanitize; giữ nguyên thứ tự.
- `id`/`format`: giữ giá trị đầu; nếu thiếu thì điền từ chunk sau. Cùng luật cho `tool_calls[].extra_content` **đệ quy ở mọi độ sâu**: key đã có không bị thay, key còn thiếu được lấy từ chunk sau; mảng là lá (không merge theo phần tử); input của cả hai phía không bị sửa, kết quả là object mới (review r2 H2, r3 D3).
- Test phải so sequence đã merge với message non-streaming tương ứng; fixture bắt buộc: all-zero `index`, signature-only không `index`, text/encrypted/text, nhiều encrypted khác `id`.

### 7.4 History và các nhánh đặc biệt

- **DeepSeek placeholder (đã chốt 2.A):** khi request đang bật thinking (`format=deepseek`, level khác `none`, **bao gồm `default`/unset**) và có `tools`, với assistant message **có `tool_calls`** và thiếu `reasoning_content` (zero-reasoning, hoặc turn tool-call sinh ra khi `/thinking none`), provider chèn `reasoning_content: " "` khi gửi request. Không sửa history; agent.ts không đổi. Khi `/thinking none`, không chèn. Turn trả lời bình thường (không `tool_calls`) không chèn; hand-test nếu DeepSeek vẫn 400 thì mở lại quyết định. Empty string bị route OpenRouter/DeepSeek từ chối; hand-test cả direct và OpenRouter.
- Assistant message có `content: null` + `tool_calls`: vẫn mang reasoning field.
- Nhánh blank-content của agent (`{ ...reply, content: null }`) giữ nguyên reasoning field.
- Backfill tool result / rollback user turn không đụng reasoning field.
- Reply chỉ có reasoning, `content` rỗng, không tool_call: vẫn là lỗi `empty` hiện có, không lưu.
- `finish_reason` `length`/`content_filter`: giữ hành vi hiện tại.
- Abort giữa stream: không lưu gì, như hiện tại.
- Context pruning (bước 4, sau này) **không được** bỏ reasoning field khỏi assistant message khi request còn `tools`: DeepSeek 400, OpenRouter mất signature. Ghi invariant này vào architecture §6 khi implement.
- `/model` không xoá reason field trong history. Đổi model giữa session với history reasoning có thể 400; README cảnh báo, không tự sửa history.
- OpenRouter có thể trả `reasoning.encrypted` đã `[REDACTED]` khi streaming. Ta gửi lại nguyên trạng, **không strip blob**; nếu gateway thật từ chối thì đó là giới hạn đã biết, ghi trong docs. Hand-test với router thật trước khi merge.
- OpenRouter + Gemini: `reasoning.encrypted` là thought signature gắn với upstream provider. OpenRouter đổi upstream giữa các lượt tool có thể trả 400 (`Thought signature is not valid`); đây là giới hạn phía OpenRouter, harness không tự sửa được. Ghi docs; hand-test cả cùng upstream và đổi upstream. Nếu cần pin upstream thì phải có `EXTRA_BODY` (§11). Không strip `reasoning.encrypted`; strip sẽ mất continuity.

### 7.5 Replay sanitize (OpenRouter)

Không echo thô `reasoning_details`; SDK OpenRouter lọc và dedupe để tránh 400. Áp dụng khi format `openrouter`:

- `reasoning_details` không phải array → bỏ field.
- Bỏ `reasoning.text` có `format` `anthropic-claude-v1` hoặc `google-gemini-v1` mà thiếu `signature`; `format` null/undefined mặc định là `anthropic-claude-v1` (`DEFAULT_REASONING_FORMAT`), nên cũng bị bỏ; `format: "unknown"` giữ nguyên. Gemini dựa vào `reasoning.encrypted` cho multi-turn.
- Dedupe toàn bộ history theo canonical key: `reasoning.summary` → `summary`; `reasoning.encrypted` → `id` nếu có, ngược lại `data`; `reasoning.text` → `text` nếu là chuỗi **không rỗng**, ngược lại `signature` (bám SDK; chuỗi rỗng không bao giờ làm key, ở mọi type); entry không có key → bỏ. `id`/`format` bằng `""` tính như thiếu (`""` của `format` → mặc định Claude); `id` giữ nguyên kiểu, nên `0` và `"0"` là hai key khác nhau (review r2 H1).
- Giữ `reasoning_details: []` nếu stream đã gửi field, kể cả sau khi lọc hết.
- Sau khi lọc/dedupe, đánh lại `index` tuần tự trên danh sách còn lại (không để lỗ hổng index).
- Chỉ bỏ `reasoning` string khi `reasoning_details` gốc **không rỗng** và sanitize lọc hết. `reasoning_details: []` do router gửi sẵn → giữ nguyên mọi string. Message chỉ có string, không có `reasoning_details` (vLLM/OpenRouter string-only) → giữ string. `reasoning_content` **không bao giờ** bị bỏ, ở mọi format.
- Không strip `reasoning.encrypted` của Gemini khi replay; nó là blob cần thiết (xem giới hạn upstream §7.4).

Đây là luật outbound của SDK OpenRouter (`convert-to-openrouter-chat-messages.ts`, `ReasoningDetailsDuplicateTracker`); test L2/L4 phải khóa.

### 7.6 Known gaps

- `/thinking` in `default (no field sent)` kể cả khi `REASONING_FORMAT=deepseek` gửi placeholder `reasoning_content`; chuỗi bị plan và test khoá, đổi cùng lúc cả hai nếu cần.

## 8. File và slice

| Slice | File | Nội dung |
|---|---|---|
| 1 | `src/reasoning.ts` (mới) | `bodyFor(format, level)`; `mergeReasoningDetails()`; `sanitizeReasoningForReplay(messages)`; `withDeepSeekPlaceholders(messages)`; pure, không I/O |
| 2 | `src/provider.ts` | Áp fragment mỗi request; gom reasoning + `extra_content`; sanitize history + DeepSeek placeholder trước khi gửi; `done.message` mang field; không emit text |
| 3 | `src/ui.ts` | `Input.name` thêm `thinking`; `routeInput` regex strict |
| 4 | `src/index.ts` | `loadConfig` đọc/validate; case `thinking`; in trạng thái; không ghi file |
| 5 | `src/agent.ts` | Không cần sửa logic; kiểm tra `AssistantMessage`/`ToolCall.extra_content` chảy qua đúng; placeholder ở provider, không lưu marker |
| 6 | docs | `.env.example`, `README.md`, `docs/architecture.md` §1 + §6, `docs/roadmap.md` |

Thứ tự: 1 → 2 → 3/4 → docs. Slice 2 là chỗ dễ hỏng loop tool nhất; test e2e phải khóa.

## 9. Test plan (coordinator viết, L1–L4)

Fake router phải **enforce luật thật**, không chỉ trả data. Nếu fake router không 400 khi thiếu echo, suite sẽ pass dù code sai.

### L1 — hợp đồng cơ bản

- Unset effort → body không có `reasoning_effort`/`reasoning`/`thinking`.
- 3 format × (`high`, `none`) map đúng body.
- `default` không gửi field.
- Provider đọc cfg mỗi request: gọi 2 lần, đổi `cfg.reasoningEffort` ở giữa, body khác nhau.
- `delta.reasoning_content` không lọt vào `text`; `delta.content` vẫn stream đúng thứ tự.
- Stream chỉ có `delta.reasoning` (vLLM/OpenRouter) vẫn tạo `done.message.reasoning`; field này không lọt vào `text`.
- `done.message` mang `reasoning_content`; request kế tiếp có field đó trong assistant message.
- `/thinking`, `/thinking high`, `/thinking default` route đúng; `/thinking` in đúng chuỗi.

### L2 — format và framing

> Các test `reasoning_details` khóa §7.3 + §7.5.

- SSE cắt giữa JSON/UTF-8; nhiều delta reasoning nối đúng thứ tự; delta rỗng/null bỏ qua.
- `reasoning_details` merge theo shape stream thật: text fragments cùng `index: 0`, rồi fragment chỉ có `signature` không `index`/`id` → một text detail đủ text + signature; text/encrypted/text tách đúng theo type transition; nhiều `reasoning.summary` cùng `index: 0` → một summary; hai `reasoning.encrypted` khác `id` → hai blob nguyên vẹn, không nối `data`; nhiều object trong một chunk; `signature` có giá trị rồi `null` (mutant overwrite); `index` đánh lại tuần tự sau merge; thứ tự giữ nguyên.
- DeepSeek e2e: 3 lượt model + thêm một user prompt sau lượt trả lời cuối (4 request) để test cả turn không gọi tool. Fake server 400 nếu một turn **đã sinh ra** `reasoning_content` mà request sau thiếu nó, hoặc nếu một assistant message **có `tool_calls`** trong history gửi `""`/thiếu field khi request bật thinking + `tools`; turn trả lời bình thường thiếu field không bị 400. Zero-reasoning tool-call turn → provider gửi `reasoning_content: " "`; `/thinking none` → không chèn placeholder; hand-test direct + OpenRouter.
- OpenRouter e2e: fake server 400 nếu một detail đã có `signature` mà replay thiếu/đổi signature, hoặc sequence bị đổi thứ tự/thiếu detail. Không bắt buộc signature cho `reasoning.encrypted` hoặc model không trả signature (Gemini/GLM); so từng fixture với message non-streaming tương ứng.
- OpenRouter replay sanitize (§7.5): Gemini text+encrypted → text thiếu signature bị bỏ, encrypted còn; Anthropic unsigned text bị bỏ, signed còn; text không `format` + không signature bị bỏ; `format: "unknown"` + không signature giữ nguyên; duplicate id/text/summary across messages → chỉ một; details gốc khác rỗng bị lọc hết → bỏ `reasoning` string, giữ `reasoning_content`; `reasoning_details: []` gốc → giữ cả hai string; hai lượt `text: ""` khác signature → còn cả hai; message chỉ có `reasoning` (không details, string-only) → giữ; `reasoning_details: []` giữ; string `reasoning_details` bị bỏ.
- Gemini 3+ direct: `tool_calls[].extra_content.google.thought_signature` đi từ stream vào `done.message.tool_calls` và request sau; fake server 400 nếu thiếu/đổi; test cả `content: null` + `tool_calls`.
- Fixture bắt buộc cho mutation: summary nhiều fragment; hai encrypted blob khác `id`; signature value → null; stream toàn `index: 0`; assistant `content: null` + `tool_calls`; `reasoning`-only; DeepSeek request thứ 4; zero-reasoning tool-call turn.
- Tool loop: reasoning của **mọi** assistant turn được echo, không chỉ lượt cuối.
- `/thinking` strict: `/thinking about it`, `/thinking high now`, block nhiều dòng là prompt; lệnh chạy được khi busy.
- Env: trim/case; format lạ lỗi; effort lạ lỗi; format không kèm effort hợp lệ.

### L3 — lỗi và phục hồi

- Lỗi giữa stream sau khi đã có reasoning → error event, không lưu assistant, prompt sau chạy được.
- Abort giữa reasoning → không lưu gì; prompt sau chạy được.
- Reply chỉ có reasoning, content rỗng → `empty` error, không lưu.
- HTTP 400 khi echo → error text có status + body (clipped).
- `/thinking hgih` → in lỗi, level cũ giữ nguyên; request sau không đổi.
- `/thinking` khi format `deepseek` + `none` → `thinking: { type: "disabled" }`.
- `/thinking none` sau một lượt thinking (history còn `reasoning_content`/`reasoning_details`) + request sau có `tools`: body đúng level mới; ghi nhận hành vi thật; theo quyết định §11, không tự strip history khi chưa chốt.
- DeepSeek zero-reasoning tool-call turn: history có `tool_calls` nhưng không `reasoning_content`; request sau có `tools` + thinking bật → body có `reasoning_content: " "`; `/thinking none` → không chèn; không gửi `""`.
- DeepSeek turn trả lời bình thường (không `tool_calls`) thiếu `reasoning_content` → **không** chèn placeholder; body giữ nguyên.
- `finish_reason=length` với reasoning → error event như hiện tại, reply vẫn xử lý theo luật hiện có.

### L4 — edge thực tế

- Usage-only chunk; router không gửi `[DONE]`; reasoning đến sau `finish_reason` trong cửa sổ drain.
- `reasoning_content` và `content` trong cùng một chunk; thứ tự text giữ nguyên.
- `reasoning_details` thiếu `id`/`format`; signature-only không `index`; nhiều object/chunk.
- `reasoning_details` là string/object (không phải array) → bỏ, không lưu/echo; request sau không 500.
- `extra_content` của Gemini còn nguyên qua nhánh `content: null` + `tool_calls` và request sau.
- Reasoning rất lớn (vài trăm KB) không bị clip, không crash; chỉ tốn context.
- `/model` giữ level; history cũ vẫn echo (pin hành vi, kể cả khi đó là ca xấu).
- `/thinking` nhiều lần liên tiếp; body cuối khớp level cuối.
- Cả `reasoning` và `reasoning_content` cùng có → echo cả hai, không tự chọn.
- Model trả `reasoning: null`/`reasoning_content: null` → bỏ qua.

### Mutation tối thiểu phải bắt

- Bỏ echo reasoning; chỉ echo lượt cuối; bỏ field ở nhánh blank-content.
- Đổi tên field (`reasoning_content` ↔ `reasoning`).
- Map sai format; gửi field khi unset; cache fragment lúc `createProvider`.
- Merge details sai key; merge theo `index` thay vì type transition; signature-only không index tạo detail mới; overwrite `signature` bằng null (value → null); không nối `summary`; nối `data` của encrypted khác `id`; không đánh lại `index`.
- Không filter text thiếu signature; không default `format` nullish thành `anthropic-claude-v1`; không dedupe; giữ `reasoning` khi details gốc khác rỗng bị lọc hết; bỏ string khi `[]` gốc; bỏ `reasoning_content`; dedupe theo `text: ""`; bỏ `[]`; echo string `reasoning_details`; bỏ `reasoning` string khi message không có `reasoning_details` (string-only).
- Không chèn DeepSeek placeholder; không chèn khi level `default`/unset; chèn khi `/thinking none`; dùng `""`; chèn vào turn không có `tool_calls`.
- Bỏ `extra_content` của tool_calls; đổi/parse field.
- Emit reasoning thành `text`.
- Tự xoá level khi `/model`.
- Allowlist level sai (nhận `hgih`).

## 10. Bằng chứng trước khi merge

- `bun test` 3 lần, `bun run typecheck`, CI log của head commit.
- Screenshot test + CI.
- Bảng pass/fail + duration từng level, mutation score.
- Bảng chi tiết từng mutant: test nào bắt.
- Hand-test (không đưa vào CI, không gọi router thật trong test):
  - DeepSeek thinking + ít nhất 2 vòng tool.
  - DeepSeek zero-reasoning tool-call turn + `/thinking none` → `/thinking high`, cả direct và OpenRouter (placeholder `" "`).
  - OpenRouter Claude + tool round (signature-only fragment không index).
  - OpenRouter Gemini + tool round, cùng upstream và đổi upstream.
  - Gemini 3+ direct OpenAI-compat + tool round (`extra_content` thought signature).
  - `/thinking high` → `/thinking default` → request kế tiếp.
  - Đổi `/model` khi đang bật level.

## 11. Đã chốt / còn mở

**Đã chốt**

- `/thinking` là command session-only, áp cho **mọi model**; không ghi `.env`. Không auto-detect theo tên model.
- `REASONING_FORMAT` env-only quyết định shape body: `openai` (`reasoning_effort`), `deepseek` (`thinking` + `reasoning_effort`), `openrouter` (`reasoning.effort`). Provider nhận `reasoning_effort` (OpenAI/vLLM/LiteLLM/Gemini OpenAI-compat) dùng `openai`; DeepSeek dùng `deepseek`; OpenRouter dùng `openrouter`.
- `/model` **không** xoá level, không sửa history.
- 3 format: `openai`, `deepseek`, `openrouter`; giữ `deepseek` vì `thinking.type` nói rõ mode (dù `reasoning_effort: "none"` cũng tắt được).
- Round-trip reasoning nằm trong cùng PR, gồm OpenRouter.
- Không hiển thị reasoning.
- Provider đọc cfg mỗi request.
- **OpenRouter (1.A):** §7.3 merge type-transition + renumber `index` + encrypted cùng `id`; §7.5 replay sanitize (filter unsigned Anthropic/Gemini text, dedupe canonical key, giữ `[]`, bỏ `reasoning` chỉ khi details gốc khác rỗng bị lọc hết, không bao giờ bỏ `reasoning_content`).
- **DeepSeek zero-reasoning (2.A):** provider chèn placeholder `" "` khi request bật thinking + `tools` và assistant message **có `tool_calls`** thiếu `reasoning_content`; turn trả lời bình thường không chèn; không sửa history; `agent.ts` không đổi.
- **CLAUDE.md item 7 (3.A):** giữ wording head-commit pinning; approval chỉ valid cho head commit hiện tại, push mới phải xin lại.
- **Gemini 3+ direct OpenAI-compat (4.A):** `ToolCall.extra_content` passthrough + test.
- `xhigh`/`max` nằm trong allowlist; gateway có thể 400 hoặc remap.
- Không thêm alias `off` cho `none`.
- Không in level `/thinking` trên status bar.
- `[REDACTED]` của OpenRouter: gửi nguyên + ghi docs; nếu hand-test fail thì PR riêng.

**Còn mở (bàn lượt sau)**

- `/thinking none` khi history còn reasoning: hand-test; nếu 400 thì chọn strip history khi tắt hẳn, hoặc yêu cầu restart/`/clear` và ghi docs. Hiện tại: **không** tự sửa history (theo quyết định trên).
- `feat/provider-flex` **đã quyết**: không vào main trong PR này, nên không thêm `EXTRA_BODY`; muốn pin upstream Gemini thì phải mở PR riêng có `EXTRA_BODY`.

## 12. Tham chiếu

- DeepSeek Thinking Mode: https://api-docs.deepseek.com/guides/thinking_mode/
- OpenRouter Reasoning Tokens: https://openrouter.ai/docs/guides/best-practices/reasoning-tokens
- OpenRouter SDK merge/sanitize: https://github.com/OpenRouterTeam/ai-sdk-provider/blob/main/src/chat/convert-to-openrouter-chat-messages.ts
- Gemini thought signatures: https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures
- vLLM Reasoning Outputs: https://docs.vllm.ai/en/latest/features/reasoning_outputs
- Repo: `docs/architecture.md` §1 (provider), §6 (context), `docs/roadmap.md`.
