# AGENTS.md

Quy ước cho agent (và người) làm việc trên repo này.

- Runtime: Bun. Dùng API của Bun (`Bun.file`, `Bun.write`, `Bun.spawn`, `$`) thay vì `fs`/`child_process` khi có.
- Không thêm dependency nếu vài dòng code là đủ.
- Provider chỉ nói OpenAI `/v1/chat/completions`; không thêm SDK.
- Loop (`agent.ts`) không in ra màn hình; mọi output đi qua `onEvent`.
- Mỗi `tool_call` phải có đúng một tool result.
- Test bằng `bun test`, dùng provider giả, không gọi router thật.
- Thiết kế: [docs/architecture.md](docs/architecture.md). Lộ trình: [docs/roadmap.md](docs/roadmap.md).
