# agent-sdk

Một coding agent harness tối giản chạy trong terminal, viết bằng TypeScript trên [Bun](https://bun.com).
Kết nối với bất kỳ endpoint nào tương thích **OpenAI `/v1/chat/completions`**: OmniRoute, 9router, OpenRouter, LiteLLM, Ollama...

> Trạng thái: **đang xây dựng** theo [lộ trình](docs/roadmap.md). Lõi đã chạy được (provider, agent loop, 4 tool, REPL); system prompt, phiên làm việc và quản lý context chưa có.

## Mục tiêu

- **Gọn**: không framework, không dependency ngoài Bun và git.
- **Không khóa vào một nhà cung cấp**: đổi router chỉ bằng cách sửa file `.env` của harness.
- **Dễ dùng cho học sinh**: không cần cài Git Bash hay ripgrep; shell chạy giống nhau trên Windows, macOS, Linux.
- **An toàn mặc định**: hỏi trước khi ghi file hoặc chạy lệnh; các tool đọc/ghi/tìm file không động vào file ngoài thư mục làm việc (lệnh `shell` thì chỉ được chặn bằng bước hỏi trước, nên hãy đọc kỹ lệnh trước khi cho phép).

## Yêu cầu

- [Bun](https://bun.com) ≥ 1.4
- [git](https://git-scm.com/downloads) (bắt buộc: dùng cho tìm kiếm và hoàn tác)
- Một endpoint tương thích OpenAI chat completions, có hỗ trợ tool calling

## Cấu hình

Cấu hình nằm ở file `.env` **của harness** (cạnh thư mục `src/`, hoặc đường dẫn sau cờ `--config <file>`), không phải `.env` của dự án bạn đang làm việc. Lần chạy đầu, nếu chưa có file, harness hỏi 3 câu rồi tự tạo. Hoặc tạo tay từ [`.env.example`](.env.example):

```env
OPENAI_BASE_URL=http://localhost:20128/v1
OPENAI_API_KEY=sk-...
MODEL=your-model-name
CONTEXT_WINDOW=128000
# Không bắt buộc. REASONING_FORMAT quyết định shape body: openai | deepseek | openrouter (mặc định openai).
# REASONING_EFFORT là level khởi đầu: default | none | minimal | low | medium | high | xhigh | max
# (rỗng hay `default` = không gửi field; với `REASONING_FORMAT=deepseek` + tools, lượt tool-call vẫn mang placeholder `reasoning_content: " "` ở mọi level trừ `none`). Đổi trong phiên bằng `/thinking`; format chỉ đổi được trong file này.
# REASONING_FORMAT=openai
# REASONING_EFFORT=medium
```

`CONTEXT_WINDOW` hiện chỉ được kiểm tra hợp lệ, chưa dùng cho đến bước quản lý context.

`REASONING_EFFORT` và `REASONING_FORMAT` là tuỳ chọn, dùng cho model có thinking/reasoning:

- `REASONING_FORMAT` chọn **shape của body** và **chỉ đặt được trong file cấu hình** (không đổi giữa phiên): `openai` gửi `reasoning_effort` (OpenAI, vLLM, LiteLLM, Gemini OpenAI-compat và phần lớn gateway), `deepseek` gửi thêm toggle `thinking.type`, `openrouter` gửi object `reasoning` (đường tới Claude/Gemini qua OpenRouter). Mặc định `openai`.
- Với format `deepseek`, khi request có `tools` thì harness chèn `reasoning_content: " "` cho assistant message **có `tool_calls`** mà thiếu `reasoning_content`, ở mọi level trừ `none` (kể cả `default`/chưa set); history không bị sửa, chỉ body của request được đổi.
- `REASONING_EFFORT` là level **khởi đầu** cho phiên; đổi giữa phiên bằng `/thinking`. Để trống hay `default` nghĩa là không gửi field nào để model tự quyết; với `REASONING_FORMAT=deepseek` và request có `tools`, lượt tool-call vẫn mang placeholder `reasoning_content: " "` ở mọi level trừ `none` (kể cả `default`/chưa set).
- Level gửi nguyên cho mọi model, không có allowlist model: gateway không nhận (ví dụ OpenAI không nhận `max`) thì trả 400 và harness hiện lỗi đó. Nếu thế, `/thinking default` để bỏ field, hoặc sửa `REASONING_EFFORT` trong file.
- Đổi model giữa phiên (`/model`) **không** xoá level và **không** sửa lịch sử; model mới không nhận field có thể trả 400. Reasoning cũ trong history vẫn được gửi lại (DeepSeek và OpenRouter bắt buộc thế khi request còn `tools`), nên đổi sang model không hiểu field đó có thể hỏng lượt tiếp theo — `/thinking default` hoặc khởi động lại phiên là cách sạch nhất.
- Reasoning không bao giờ hiện ra màn hình; nó chỉ đi vòng trong history.

Tuỳ chọn (đơn vị ms, số nguyên >= 0, `0` = không đặt timer): `IDLE_TIMEOUT_MS` (im lặng tối đa giữa chừng khi stream, mặc định 120000) và `CONNECT_TIMEOUT_MS` (chờ header tối đa, mặc định bằng `IDLE_TIMEOUT_MS`; tăng lên khi model local mở đầu chậm).

## Chạy

```sh
bun install
bun link        # một lần: tạo lệnh `harness` trên máy
cd đường/dẫn/dự/án
harness         # hoặc: harness --config /đường/dẫn/file.env
```

`~/.bun/bin` phải nằm trong `PATH`. Không muốn `bun link` thì từ thư mục dự án chạy `bun --no-env-file /đường/dẫn/agent-sdk/src/index.ts`. Chạy harness ngay trong thư mục dự án cần làm việc: đó là `cwd` của agent (các tool đọc/ghi/tìm file chỉ làm việc trong đó; `shell` thì không bị giới hạn ngoài bước hỏi trước); `bun run start` trong thư mục harness thì `cwd` chính là repo harness. Nếu cờ `--config` trỏ tới file không có thì harness báo lỗi và thoát (không hỏi 3 câu, không tạo file): dùng `harness --config /đường/dẫn/file.env --setup` để tạo, hoặc `harness --setup` để (viết lại) cấu hình mặc định; file đã có thì harness hỏi `ghi đè <đường dẫn>? [y/N]` trước, và chỉ thay đúng 3 biến `OPENAI_BASE_URL`, `OPENAI_API_KEY`, `MODEL` (các dòng khác trong file, gồm biến tuỳ chọn và giá trị nhiều dòng, được giữ nguyên). Chỉ khi không có cờ nào và file mặc định chưa tồn tại thì bước hỏi lần đầu tự chạy. Bảng đầy đủ các tổ hợp `--config` / `--setup` nằm ở [docs/architecture.md](docs/architecture.md) §8. Đừng chạy harness trong repo không tin cậy (xem "Rủi ro đã biết" trong cùng tài liệu).

## Tính năng dự kiến

| Phần | Mô tả |
|---|---|
| Agent loop | Gọi model → chạy tool → lặp, tối đa 50 lượt |
| Streaming | In text ngay khi model trả về (SSE) |
| Tool calling | 4 tools: `read`, `write`, `shell`, `search` |
| Steering | Gõ khi agent đang chạy để chen ngang, đổi hướng |
| Follow-up | Xếp hàng việc tiếp theo, chạy khi việc hiện tại xong |
| Memory | `AGENTS.md` (dài hạn) + lịch sử phiên JSONL (`/resume`) |
| Context | Cắt output → rút gọn tool result cũ → nén bằng LLM |

Chi tiết: [docs/architecture.md](docs/architecture.md).

## Lệnh trong REPL

Đã có:

| Lệnh | Tác dụng |
|---|---|
| `/model <tên>` | Đổi model cho phần còn lại của phiên (giữ lịch sử, không ghi file); `/model` một mình in model hiện tại |
| `/thinking [level]` | Đặt mức reasoning cho các request sau (`default`\|`none`\|`minimal`\|`low`\|`medium`\|`high`\|`xhigh`\|`max`); `/thinking` một mình in format + level hiện tại. Không ghi file |
| `/exit` | Thoát |
| `Ctrl+C` | Đang chạy một lượt: dừng lượt. Đang rảnh: thoát |
| gõ khi agent đang chạy | Chen ngang (steering); tiền tố `>>` để xếp hàng làm tiếp (follow-up) |

Một lệnh là cả dòng và không gì khác: đúng `/exit`, đúng `/model`, đúng `/thinking`, hoặc một trong chúng kèm đúng MỘT token không có khoảng trắng (như `/model deepseek-chat`, `/model org/model:tag`, `/thinking high`). Mọi dòng khác bắt đầu bằng `/` (ví dụ `/tmp đầy rồi, dọn giúp`, `/model đang trả về 404, tại sao?`, `/thinking about it`, `/exit ngay nhé`) được gửi cho model như một prompt bình thường (hoặc steering lúc đang chạy).

Dự kiến: `/clear` (xóa lịch sử), `/compact` (nén context), `/resume` (mở lại phiên cũ), `/undo` (trả file về bản commit gần nhất).

## Giấy phép

Copyright 2026 Bach Vi.

Phát hành theo [Apache License 2.0](LICENSE). Xem thêm [NOTICE](NOTICE).
