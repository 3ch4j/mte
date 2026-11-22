# Lộ trình

Build theo thứ tự, mỗi bước chạy được và test tay được trước khi sang bước sau.

## Bước 1: Lõi chạy được

- [x] `provider.ts`: streaming `/v1/chat/completions`, gom tool_calls theo mảnh
- [x] `agent.ts`: loop, tool execution, steering, follow-up, abort
- [x] `tools/`: `read`, `write`, `shell`, `search`
- [x] `index.ts` + `ui.ts`: REPL tối thiểu, kiểm tra git khi khởi động, xác nhận `[y/n/a]`
- [x] Test: provider giả theo kịch bản (loop, steering, follow-up, abort); server SSE giả (tool_calls chia mảnh)
- [x] `term.ts`: thanh prompt ghim đáy (vùng cuộn, sửa dòng, lịch sử, paste, dòng trạng thái); chế độ dòng giữ nguyên khi không phải TTY (PR 7)
- [x] Định dạng dễ đọc: header gọn, `◆` cho câu trả lời của model, khối tool cùng lề (PR 10)

## Bước 2: System prompt và memory dài hạn

- [ ] `system.md` + `prompt.ts` (`buildSystem`)
- [ ] Nạp `~/.harness/AGENTS.md` và `<cwd>/AGENTS.md`

## Bước 2b: Mức reasoning (`/thinking`)

> Ngoại lệ thứ tự: chen trước khi Bước 2 xong vì độc lập với Bước 2 (không dựa vào system prompt hay `AGENTS.md`); owner duyệt 2026-11-23. Ô đã tick trong PR nhưng PR chỉ merge sau hand-test (plan-reasoning §10). Chưa bắt đầu Bước 3 khi Bước 2 chưa tick đủ.

- [x] `reasoning.ts`: `bodyFor()` + merge `reasoning_details` + sanitize replay + DeepSeek placeholder
- [x] `provider.ts`: fragment mỗi request, gom reasoning + `extra_content`, echo lại trong history
- [x] `/thinking` + `REASONING_FORMAT`/`REASONING_EFFORT`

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
