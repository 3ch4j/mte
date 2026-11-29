# mte

Coding agent cho kỹ sư Cơ điện tử và Robotics, chạy trong terminal, viết bằng TypeScript trên [Bun](https://bun.com).
Dùng được với mọi endpoint tương thích **OpenAI `/v1/chat/completions`** (OmniRoute, 9router, OpenRouter, LiteLLM, Ollama...).

> **Đang xây dựng** theo [lộ trình](docs/roadmap.md): lõi đã chạy (provider, agent loop, 4 tool, REPL); system prompt, phiên làm việc và quản lý context chưa có.

- **Gọn**: không framework, không dependency ngoài Bun và git.
- **Chạy giống nhau** trên Windows, macOS, Linux; không cần Git Bash hay ripgrep.
- **An toàn mặc định**: hỏi trước khi ghi file hoặc chạy lệnh; tool đọc/ghi/tìm file chỉ làm việc trong thư mục hiện tại.

## Cài đặt

Cần [Bun](https://bun.com) ≥ 1.4, [git](https://git-scm.com/downloads) và một endpoint có hỗ trợ tool calling.

```sh
bun install
bun link            # một lần: tạo lệnh `mte`
cd đường/dẫn/dự/án
mte                 # hoặc: mte --config /đường/dẫn/file.env
```

Lần chạy đầu, mte hỏi 3 câu rồi tạo file `.env` của chính nó (cạnh thư mục `src/`, không phải `.env` của dự án). `mte --setup` để viết lại. Mẫu: [`.env.example`](.env.example).

```env
OPENAI_BASE_URL=http://localhost:20128/v1
OPENAI_API_KEY=sk-...
MODEL=your-model-name
```

Đừng chạy mte trong repo không tin cậy (xem "Rủi ro đã biết" trong [docs/architecture.md](docs/architecture.md)).

## Lệnh

| Lệnh | Tác dụng |
|---|---|
| `/model <tên>` | Đổi model cho phiên này; `/model` một mình in model hiện tại |
| `/exit` | Thoát |
| `Ctrl+C` | Dừng lượt đang chạy; lúc rảnh thì thoát |
| gõ khi agent đang chạy | Chen ngang (steering); tiền tố `>>` để xếp hàng (follow-up) |

Sắp có: `/clear`, `/compact`, `/resume`, `/undo`, memory `AGENTS.md`, nén context. Chi tiết thiết kế: [docs/architecture.md](docs/architecture.md).
