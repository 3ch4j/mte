# Lộ trình

Build theo thứ tự, mỗi bước chạy được và test tay được trước khi sang bước sau.

## Bước 1: Lõi chạy được

- [ ] `provider.ts`: streaming `/v1/chat/completions`, gom tool_calls theo mảnh
- [ ] `agent.ts`: loop, tool execution, steering, follow-up, abort
- [ ] `tools/`: `read`, `write`, `shell`, `search`
- [ ] `index.ts` + `ui.ts`: REPL tối thiểu, kiểm tra git khi khởi động, xác nhận `[y/n/a]`
- [ ] Test: provider giả theo kịch bản (loop, steering, follow-up, abort); server SSE giả (tool_calls chia mảnh)

## Bước 2: System prompt và memory dài hạn

- [ ] `system.md` + `prompt.ts` (`buildSystem`)
- [ ] Nạp `~/.harness/AGENTS.md` và `<cwd>/AGENTS.md`

## Bước 3: Phiên làm việc

- [ ] `session.ts`: ghi JSONL theo từng message
- [ ] `/resume`, `/clear`, `/undo`

## Bước 4: Context

- [ ] Đếm token (`usage` hoặc ước lượng)
- [ ] Prune tool result cũ
- [ ] Compact bằng LLM + `/compact`

## Để sau (chỉ làm khi thật sự cần)

- Responses API / API riêng của Anthropic, Gemini
- Retry/backoff
- Hiển thị reasoning
- Ink hoặc OpenTUI
- Plugin tools nạp từ thư mục
