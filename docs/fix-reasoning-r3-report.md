# Báo cáo sửa review vòng 3: PR reasoning (`/thinking`)

> Ngày: 2026-11-23. Branch: `feat/reasoning-effort`.
> Nguồn: `docs/fix-reasoning-r3.md` (review vòng 3/3, không có vòng 4).
> Commit sửa code/docs: `897841f8554ddb6c1ddb9a2b90f8b664923f9b41`.
> Commit bổ sung fixture: `b6c94e52607c5b9601dd0331ee0cb39b0d596710` (sau advisory về mutation gap; đã push).
> Đã push cả hai lên `origin/feat/reasoning-effort`.
> Phạm vi: cả phần implementer (§1 Nhóm 1–4) và phần coordinator (§2), theo yêu cầu của owner trong phiên này.

## 1. Kết quả theo 9 finding

| # | Mức | Nội dung | Trạng thái | Bằng chứng |
|---|---|---|---|---|
| 1 | important | `typecheck` đỏ do fixture coordinator (TS2322) | Đã sửa | thêm `as const`; `bun run typecheck` sạch |
| 2 | nit | Miễn signature-only khỏi luật tách `id` (D2) | Đã sửa | L2 D2: một detail khi signature-only khác `id`, cộng hai control pin hai vế của `closesOpenText` |
| 3 | nit | `extra_content` merge đệ quy (D3) | Đã sửa | L4 D3: `{google:{}}` + `{google:{thought_signature}}` |
| 4 | nit | Thiếu fixture `format: ""` | Đã sửa | 3 test L2: không signature bị bỏ, có signature giữ, `"unknown"` giữ |
| 5 | nit | `serve()` làm rò server | Đã sửa | mảng `servers`, `afterEach` dừng hết |
| 6 | nit | Plan §7.3 mâu thuẫn nhánh encrypted | Đã sửa | §7.3 nêu ngoại lệ encrypted + signature-only |
| 7 | nit | Docs thiếu ngoại lệ `none` | Đã sửa | `.env.example`, `README.md`, `src/index.ts`, `docs/architecture.md` |
| 8 | pre_existing | Dòng trạng thái `/thinking` nói `no field sent` | Không sửa code (D4) | ghi known gap ở §7.6 của plan |
| 9 | nit | So sánh `id` cùng dạng canonical với `canonicalKey` | Đã sửa | `sameId` dùng `JSON.stringify`; fixture object `id` |

## 2. Thay đổi chính

### Code

- `src/reasoning.ts`
  - `sameId(a, b)` so `JSON.stringify`; dùng ở luật `id` chung và nhánh `reasoning.encrypted`.
  - `continues`: thêm `closesOpenText`; fragment chỉ có `signature` đóng block text đang mở bất kể `id`, block giữ `id` đầu tiên.
  - `mergeExtraContent(first, later)`: merge đệ quy ở mọi độ sâu, first-wins, mảng là lá, không mutate input.
- `src/provider.ts`
  - Dùng `mergeExtraContent` cho `tool_calls[].extra_content`; bỏ merge một cấp.
- `test/reasoning.coordinator.test.ts`
  - Sửa `type: "function" as const`.
  - `serve()` đẩy server vào mảng; `afterEach` dừng tất cả.
  - Thêm 16 fixture (13 test cũ giữ nguyên → 29 test): D2 (gồm hai control cho từng vế `closesOpenText`), D3, finding 9, `format: ""`.
- Docs
  - `docs/plan-reasoning.md`: §7.3 (D2, encrypted, object `id`, merge đệ quy) và §7.6 known gap.
  - `.env.example`, `README.md`, `src/index.ts:53`, `docs/architecture.md`: placeholder DeepSeek ở mọi level trừ `none`.
  - Không đổi chuỗi in `/thinking` tại `src/index.ts` (D4).

### Hành vi được khoá

- Text + fragment signature-only mang `id` khác → **một** detail có signature, `id` của block đầu.
- Fragment `reasoning.encrypted` không `id` đến sau blob có `id` → block mới.
- `extra_content` lồng nhau được điền ở mọi độ sâu; giá trị đã có không bị thay; mảng không merge theo phần tử.
- `reasoning.text` có `format: ""` được coi là Claude mặc định: không signature thì bị lọc, có signature thì giữ.
- Hai `id` object/array cùng nội dung JSON được coi là cùng `id` ở cả merge và dedupe.

## 3. Bằng chứng

### Typecheck

```
$ bun run typecheck
$ bun check
✓ No type errors in 22 files [57.92ms]
```

### Toàn bộ test, 3 lần

| Lần | Pass | Skip | Fail | Expect calls | Files | Thời gian |
|---|---|---|---|---|---|---|
| 1 | 650 | 1 | 0 | 192349 | 10 | 136.11s |
| 2 | 650 | 1 | 0 | 192349 | 10 | 136.27s |
| 3 | 650 | 1 | 0 | 192349 | 10 | 136.01s |

Lệnh: `bun test` (exit 0 cả ba lần). Tổng: 651 test, 10 file.

### Theo level (lọc `^L1 `…`^L4 ` trên hai file reasoning)

| Level | Pass | Fail | Thời gian |
|---|---|---|---|
| L1 contract basics | 8 | 0 | 85ms |
| L2 format and framing | 49 | 0 | 344ms |
| L3 errors and recovery | 8 | 0 | 26ms |
| L4 real-world edges | 25 | 0 | 119ms |

Đây là thời gian của filtered run trên `test/reasoning.test.ts` + `test/reasoning.coordinator.test.ts`, không phải toàn bộ suite.

### Mutation check

Tám mutant rút từ spec; chạy trên bản copy ở `/tmp/mut-r3` và `/tmp/mut-r3b` để không chạm worktree. Hai mutant M7/M8 sống sót ở suite 27 test đầu tiên; sau khi thêm hai fixture control, mỗi mutant fail đúng một test.

| Mã | Mutant | Test bắt được | Kết quả |
|---|---|---|---|
| M1 | Bỏ miễn signature-only: `closesOpenText = false` | L2 D2 "a signature-only fragment with a different id signs the open block…" | Bắt (1 fail) |
| M2 | `sameId` dùng `===` thay vì `JSON.stringify` | L4 finding 9 "two encrypted fragments with structurally equal object ids are one blob" | Bắt (1 fail) |
| M3 | `mergeExtraContent` chỉ merge một cấp | L4 D3 "an empty nested object…", "a nested missing key is filled", "inputs are not mutated…" | Bắt (3 fail) |
| M4 | first-wins → last-wins | L4 H2 "a key already set…", L4 D3 "a nested value already set…", "arrays are leaves", hai test non-object, "inputs are not mutated…" | Bắt (6 fail) |
| M5 | `mergeExtraContent` mutate input (`out = first`) | L4 D3 "inputs are not mutated and the result is a new object" | Bắt (1 fail) |
| M6 | `keepForReplay` quay về `d.format == null` | L2 finding 4 "a text block with format \"\" and no signature is dropped" | Bắt (1 fail) |
| M7 | Bỏ `!absent(frag.signature)` khỏi `closesOpenText` | L2 D2 "a text-less, signature-less fragment with a different id does not close the open block" | Bắt (1 fail; sống sót trước fixture) |
| M8 | Bỏ `absent(frag.text)` khỏi `closesOpenText` | L2 D2 "a text fragment with a signature and a different id starts a new block…" | Bắt (1 fail; sống sót trước fixture) |

**Mutation score: 8/8 = 100%.** Không mutant tương đương nào bị tính là sót.

### Hand-test (§4)

1. Stream text rồi signature-only khác `id`: được khoá ở mức merge bằng fixture L2 D2 (chưa chạy lại qua SSE; fixture merge là đúng chỗ xử lý).
2. Hai chunk tool-call `{google:{}}` rồi `{google:{thought_signature:"ts"}}`: có test provider chạy SSE thật, kiểm cả `done.message` và body request lượt sau.
3. `REASONING_FORMAT=deepseek` + `/thinking default`/`none`: hành vi placeholder đã có test provider; docs đã sửa khớp. Không có router/API key thật trong phiên nên không hand-test live.

## 4. Điều kiện đóng PR

- [x] Implementer xong Nhóm 1–4.
- [x] Coordinator xong §2 (fixture, typecheck, plan).
- [x] `bun test` 3 lần: 0 fail.
- [x] `bun run typecheck`: sạch.
- [x] Mutation check: 8/8.
- [x] Đã push head `b6c94e5` lên `origin/feat/reasoning-effort`.
- [ ] **CI xanh trên head commit: không có run nào.** Repo có `.github/workflows/ci.yml` nhưng chỉ chạy khi có `pull_request` hoặc push lên `main`; branch hiện không có PR (`gh pr list --head feat/reasoning-effort --state all` trả `[]`). Vì vậy không thể tuyên bố CI xanh; đây là bằng chứng còn thiếu theo CLAUDE.md.
- [ ] Owner duyệt tay head cuối cùng (commit báo cáo cập nhật là head kế tiếp của `b6c94e5`). Chưa merge; không có vòng 4.

## 5. Known gap (D4)

`/thinking` in `default (no field sent)` kể cả khi `REASONING_FORMAT=deepseek` gửi placeholder `reasoning_content`; chuỗi bị plan và test khoá, đổi cùng lúc cả hai nếu cần.

Ghi tại `docs/plan-reasoning.md` §7.6; không đổi `src/index.ts` hay test.

## 6. Ghi chú

- Ảnh chụp màn hình không tạo được từ phiên terminal này; log test/typecheck ở trên là bản text thay thế. Pass evidence theo CLAUDE.md vì thế **chưa đầy đủ** (thiếu CI log + ảnh).
- PR chưa tồn tại trên GitHub, nên bước "CI xanh" và "GitHub approval trên head commit" chưa thực hiện được; owner cần mở PR hoặc duyệt trực tiếp theo quy trình hiện tại.
- Không sửa test nào của coordinator ngoài việc thêm fixture/sửa lỗi hạ tầng; 13 test cũ giữ nguyên expected value.
- Sau advisory của reviewer, đã xác nhận hai mutant conjunct của `closesOpenText` sống sót ở suite cũ (27/27 pass), thêm hai fixture và chạy lại toàn bộ; bảng 6/6 cũ đã được thay bằng 8/8.
