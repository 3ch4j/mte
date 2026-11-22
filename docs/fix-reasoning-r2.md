# Fix sau review vòng 2: PR reasoning (`/thinking`)

> Nguồn: `docs/review-reasoning-r2.md` (diff `dcacd40..63f79ec`, vòng 2/3).
> Spec: `docs/plan-reasoning.md`, đã sửa §7.3 và §7.5 theo quyết định của owner ở §0.
> Người sửa: implementer trên `feat/reasoning-effort`. Fixture của coordinator: `test/reasoning.coordinator.test.ts` (đã viết, đang đỏ).
> Vòng 3 là vòng cuối và chỉ review diff của lần sửa này. Nếu còn lỗi important sau vòng 3 thì dừng lại và báo owner.

## 0. Phân loại của coordinator và quyết định của owner (2026-11-23)

| # | Mức | Phân loại | Lý do |
|---|---|---|---|
| H1 | important | **Hợp lệ, phải sửa** | Vi phạm câu owner đã chốt ở r1 ("chuỗi rỗng không bao giờ làm key, ở mọi type"). Đã tái hiện. |
| H2 | important | **Hợp lệ, phải sửa** | Regression do `??=` của B2 gây ra. Đi ngược §7.3 ("giữ giá trị đầu, thiếu thì điền từ chunk sau"). |
| H3 | pre_existing | **Hợp lệ, sửa trong vòng này** | Owner chọn luật `id` chung, áp cho mọi type. §7.3 đã được ghi lại (xem plan). |
| H4 | nit | Hợp lệ, chỉ sửa docs | Chuỗi in của `/thinking` giữ nguyên vì plan và test đã khoá nó. Chỉ thêm nửa câu vào docs. |
| H5 | nit | Hợp lệ, chỉ sửa comment | Không đổi hành vi. |

Không finding nào mâu thuẫn với quyết định thiết kế trước đó. Không finding nào lặp lại vòng 1.

Cả ba bug code (H1, H2, H3) có cùng một gốc: **luật "field thiếu" và luật "nối block" không được áp đồng nhất**. Vì vậy sửa từ một chỗ (`absent` và `continues`) ra ngoài, không vá riêng từng nhánh.

## 1. Việc của implementer

### Nhóm 1: Field thiếu và identity (`src/reasoning.ts`): H1 + H3

1. Định nghĩa "thiếu" ở một chỗ duy nhất:
   ```ts
   // A missing field is absent, null or "": none is an identity or a signature, and none blocks a later real value.
   const absent = (v: unknown) => v == null || v === "";
   ```
   Dòng này sửa luôn `continues` (text, encrypted) và `fill`. Sau khi đổi, `withDeepSeekPlaceholders` có thể rút gọn điều kiện thành `!absent(m.reasoning_content)`. Hành vi giữ nguyên, vì test placeholder hiện có vẫn phải pass.
2. Luật `id` chung trong `continues`, đặt trước các nhánh theo type:
   ```ts
   if (!absent(last.id) && !absent(frag.id) && last.id !== frag.id) return false; // a new id is a new block, for every type
   ```
3. `canonicalKey`: bỏ `String(d.id)` và giữ kiểu gốc (`: d.id`), khai báo `const id: unknown`. `JSON.stringify([d.type, id])` sẽ phân biệt `0` với `"0"`.
4. Cập nhật comment của `mergeReasoningDetails` (đoạn "a summary keeps appending…") để có thêm luật `id`.

### Nhóm 2: `extra_content` (`src/provider.ts:171`): H2

```ts
// Same rule as the details' fill(): a key already set is never replaced, a missing key is taken from a later fragment.
if (isObj(t.extra_content)) call.extra_content = { ...t.extra_content, ...call.extra_content };
```
Giới hạn đã biết: merge chỉ ở key cấp một. Nếu hand-test gặp `{google:{}}` rồi mới tới `{google:{thought_signature}}` thì báo lại coordinator, đừng tự đổi sang merge đệ quy.

### Nhóm 3: Docs và comment: H4 + H5

- `.env.example:11` và `docs/architecture.md:465`: thêm "(with `REASONING_FORMAT=deepseek` and tools, tool-call turns still get the `reasoning_content: \" \"` placeholder)". Không đổi `src/index.ts:498`.
- `test/reasoning.test.ts:448`: sửa comment thành `// an unsigned string would replay as an unsigned thinking block (Claude 400)`. Đây là test của implementer nên được tự sửa.
- `src/ui.ts:28`: chuyển ví dụ `org/m:tag` lên ngay sau `"/model <one token>"`.

## 2. Điều kiện đóng bug

| Bug | Fixture trong `test/reasoning.coordinator.test.ts` | Mutant phải bị bắt |
|---|---|---|
| H1 | L2 "an empty string counts as missing" (3 test); L4 "replay dedupe keys" (2 test đỏ, cộng 1 test đối chứng) | `absent` chỉ kiểm `== null`; `canonicalKey` dùng `String(d.id)`; `fill` không coi `""` là thiếu |
| H2 | L4 "split tool call extra_content" (2 test đỏ, cộng 1 test "key đã có không bị thay") | `??=` (first-wins); `=` (last-wins); spread ngược thứ tự `{...call, ...t}` |
| H3 | L2 "a new id is a new block" (2 test đỏ, cộng 2 test đối chứng: không tách khi thiếu `id`, encrypted cùng `id` vẫn nối) | Luật `id` chỉ áp cho summary; tách cả khi fragment không có `id`; bỏ luật `id` |

Trạng thái trên `63f79ec`: **9 fail / 4 pass**. Các test pass là test đối chứng, khoá lại hành vi không được đổi.

PR sạch lỗi vòng 2 khi:
- [ ] Toàn bộ 13 test trong `test/reasoning.coordinator.test.ts` pass. Không sửa và không xoá test nào của coordinator; nếu thấy test sai thì báo coordinator.
- [ ] `bun test` toàn bộ pass, không đổi expected value của test cũ. Riêng test `a split tool call keeps the first extra_content…` vẫn phải pass.
- [ ] `bun run typecheck` sạch.
- [ ] Một commit `fix(reasoning): address review round 2` cho Nhóm 1-3, push lên `feat/reasoning-effort`, rồi báo coordinator. Owner chạy `/simplify` và `/code-review` vòng 3 trên diff mới.

Ghi chú của coordinator: suite black-box đầy đủ theo r1 E1 (test handler `/thinking`, fake router trả 400, test abort sau chunk reasoning) **vẫn còn nợ** và sẽ được bổ sung vào cùng file này trước khi làm pass evidence. Fixture r2 được viết sau khi coordinator đã đọc `src/reasoning.ts` để phân loại, nên không hoàn toàn black-box. Các expected value lấy từ plan §7.3/§7.5 đã sửa, không lấy từ code.
