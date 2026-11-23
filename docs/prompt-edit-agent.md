Bạn là **implementer** cho feature tool `edit` của repo này (xem vai trò trong CLAUDE.md).

Việc cần làm:
1. Đọc `CLAUDE.md`, rồi `docs/plan-edit.md` (spec duy nhất), rồi `docs/architecture.md` §3 và §7c, `src/tools/write.ts`, `src/tools/guard.ts`, `src/ui.ts`.
2. Làm đúng `docs/plan-edit.md` §6–§9 theo quy trình §10, trên branch hiện tại của worktree này. Không đổi branch, không đọc branch hay worktree khác (`feat/edit-tool`, `../agent-sdk-edit*`).
3. Coordinator test: `test/edit.test.ts` và `test/tools.test.ts`. Làm cho chúng xanh; **không sửa, không xoá** hai file này. Thấy test nào sai thì dừng lại và nói rõ lý do.
4. Xong khi: `bun test` xanh toàn bộ, `bun run typecheck` sạch, chạy tay `harness` một lần thấy khối duyệt `edit` đúng plan §8.3.
5. Commit, push branch, mở PR về `main` với tiêu đề `feat(tools): edit tool [agent <A|B>]`. Không merge.
6. Cuối cùng báo lại: những gì đã làm, những chỗ bạn thấy plan chưa rõ hoặc sai, và những chỗ bạn quyết định khác plan (kèm lý do).
