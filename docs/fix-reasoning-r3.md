# Fix sau review vòng 3: PR reasoning (`/thinking`)

> Nguồn: kết quả `/code-review xhigh` trên head `d2c7fed` (diff `63f79ec..ad02464` cộng fixture coordinator ở `d0c8d51`), 9 finding.
> Spec: `docs/plan-reasoning.md`. Người sửa: implementer trên `feat/reasoning-effort`.
> **Đây là vòng review cuối (3/3).** Theo CLAUDE.md không có vòng 4. Cách đóng PR nằm ở §3.

## 0. Quyết định của owner (2026-11-23)

Owner đã đồng ý cả ba đề xuất của coordinator:

| # | Câu hỏi | Quyết định |
|---|---|---|
| D1 | Sửa tiếp trên PR này, kiểm chứng thế nào khi không có vòng 4? | Sửa tiếp. Kiểm chứng bằng bằng chứng của coordinator (§3) và owner duyệt tay, không review lại bằng `/code-review`. |
| D2 | Luật tách block khi `id` khác nhau (`reasoning.ts:41`) | **Giữ luật**, nhưng fragment chỉ có `signature` (không có `text`) **được miễn**: nó luôn đóng block text đang mở, kể cả khi `id` khác. |
| D3 | `extra_content` chỉ merge một cấp (`provider.ts:171`) | **Merge đệ quy**, lá "thiếu" theo cùng luật `absent()`. Bỏ câu "giới hạn đã biết" ở plan và code. |
| D4 | Dòng trạng thái `/thinking` in "no field sent" | **Không đổi** `src/index.ts`. Ghi nhận là khoảng hở đã biết (§1, nhóm 4). |

Phân loại 9 finding:

| # | Mức | File | Ai xử lý | Việc |
|---|---|---|---|---|
| 1 | important | `test/reasoning.coordinator.test.ts:39` | **Coordinator** | `typecheck` đỏ (TS2322) |
| 2 | nit | `src/reasoning.ts:41` | Implementer | Miễn signature-only khỏi luật tách `id` (D2) |
| 3 | nit | `src/provider.ts:171` | Implementer | Merge `extra_content` đệ quy (D3) |
| 4 | nit | `src/reasoning.ts:81` | **Coordinator** | Thiếu test `format: ""` |
| 5 | nit | `test/reasoning.coordinator.test.ts:139` | **Coordinator** | `serve()` làm rò server |
| 6 | nit | `docs/plan-reasoning.md:159` | **Coordinator** (plan) | §7.3 mâu thuẫn với nhánh encrypted |
| 7 | nit | `.env.example:13`, README, architecture | Implementer | Docs thiếu ngoại lệ `none` |
| 8 | pre_existing | `src/index.ts:498` | Không sửa code | Ghi nhận khoảng hở (D4) |
| 9 | nit | `src/reasoning.ts:41` | Implementer | So sánh `id` theo cùng dạng canonical với `canonicalKey` |

Các finding 2, 3, 9 cùng một gốc với r2: **luật "identity của một block" phải được áp đồng nhất ở merge và ở replay dedupe**. Sửa từ `continues` và `canonicalKey` ra ngoài, không vá riêng từng chỗ.

## 0.1 Trạng thái hiện tại: implementer cần biết trước khi bắt đầu

- **`bun run typecheck` đang đỏ trên head `d2c7fed`, và lỗi này không phải của implementer.** Nó nằm ở fixture của coordinator (`test/reasoning.coordinator.test.ts:39`, TS2322). Đừng sửa file đó. Hãy làm Nhóm 1 đến 4 như bình thường, rồi báo coordinator; đừng coi typecheck đỏ là do code của mình. Sau khi coordinator sửa, typecheck phải sạch.
- **Phần của coordinator (§2) chưa làm tại thời điểm viết file này.** Các fixture cho D2, D3 và finding 9 cũng chưa có. Vì vậy test của implementer chưa bắt được các hành vi mới. Hãy bám vào mô tả hành vi trong §1 và hand-test ở §4, không chờ test đỏ để dẫn đường.
- **Các test L2 "a new id is a new block" hiện có (dòng 81 đến 104 của file coordinator) không xung đột với D2.** Cả bốn test đều dùng fragment có `text` hoặc `summary`, nên ngoại lệ chỉ-signature không đụng tới chúng. Chúng phải vẫn xanh sau khi sửa. Nếu một test trong số đó đỏ, đó là dấu hiệu ngoại lệ đã mở rộng quá mức (xem Nhóm 1 mục 2), hãy thu hẹp lại thay vì báo test sai.
- **Chưa có commit nào cho file này.** Coordinator sẽ commit nó cùng các fixture mới.

## 1. Việc của implementer

**Không sửa, không xoá file `test/reasoning.coordinator.test.ts`.** Nếu một test của coordinator có vẻ sai hoặc mâu thuẫn với mục dưới đây, báo coordinator, đừng làm cho test pass bằng cách lệch khỏi plan.

### Nhóm 1: Identity của block (`src/reasoning.ts`): finding 2 + 9

1. Thêm một hàm so sánh `id` dùng đúng dạng canonical mà `canonicalKey` đang dùng (`JSON.stringify`), rồi dùng nó ở **cả hai chỗ** trong `continues`: luật `id` chung và nhánh `reasoning.encrypted`. Hai `id` là object/array có cùng nội dung phải được coi là cùng `id`.
   ```ts
   // Two ids are the same when their JSON is the same, which is also how canonicalKey identifies them.
   const sameId = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
   ```
2. Miễn fragment chỉ có `signature` khỏi luật tách `id` (D2). Fragment đó đóng block text đang mở dù `id` khác; `id` của block giữ giá trị đầu (đã đúng nhờ `fill`):
   ```ts
   // A signature-only fragment closes the open text block; it never starts a new one, whatever id it carries.
   const closesOpenText = frag.type === "reasoning.text" && absent(frag.text) && !absent(frag.signature);
   if (!closesOpenText && !absent(last.id) && !absent(frag.id) && !sameId(last.id, frag.id)) return false;
   ```
   Chỉ miễn đúng trường hợp này. `reasoning.summary` và fragment text **có** `text` vẫn tách theo `id`. Đừng mở rộng sang type khác.
3. Cập nhật comment của `mergeReasoningDetails` (đoạn "A fragment with a different `id`…") để nêu ngoại lệ signature-only.

### Nhóm 2: `extra_content` đệ quy (`src/provider.ts`, `src/reasoning.ts`): finding 3

1. Export `absent` từ `reasoning.ts`, hoặc (ưu tiên) thêm một hàm export trong `reasoning.ts` và gọi nó từ `provider.ts`, để luật "thiếu" chỉ định nghĩa ở một chỗ:
   ```ts
   // Same rule as fill(), applied at every depth: a value already set is never replaced, a missing one is taken from `later`.
   export function mergeExtraContent(first: Record<string, unknown>, later: Record<string, unknown>): Record<string, unknown> {
     const out: Record<string, unknown> = { ...first };
     for (const [k, v] of Object.entries(later)) {
       if (isObj(out[k]) && isObj(v)) out[k] = mergeExtraContent(out[k], v);
       else if (absent(out[k]) && !absent(v)) out[k] = v;
     }
     return out;
   }
   ```
2. Trong `provider.ts:171`: nếu chưa có `call.extra_content` thì gán bản sao của `t.extra_content`; nếu đã có thì `call.extra_content = mergeExtraContent(call.extra_content, t.extra_content)`.
3. Yêu cầu hành vi:
   - Không mutate input của cả hai phía.
   - Mảng được coi là lá (không merge theo phần tử).
   - `{google:{}}` rồi `{google:{thought_signature:"ts"}}` phải ra `{google:{thought_signature:"ts"}}`.
   - `{google:{thought_signature:"a"}}` rồi `{google:{thought_signature:"b"}}` giữ `"a"`.
   - Một phía không phải object (chuỗi, `null`) không làm vỡ merge: giá trị đã có thắng, trừ khi nó thiếu.
4. Sửa comment tại `provider.ts:171` cho khớp hành vi mới (bỏ ý "first-level").

### Nhóm 3: Docs đã sai (finding 7)

- `.env.example` (dưới `REASONING_EFFORT`): sửa thành "tool-call turns get the `reasoning_content: \" \"` placeholder at every level **except `none`**".
- `README.md` dòng 32 và 43: các câu "default = send no field" thêm nửa câu cùng nội dung (với `REASONING_FORMAT=deepseek` và có tools thì lượt tool-call vẫn mang placeholder, trừ `none`).
- `src/index.ts:53`: comment/help nào còn nói "default = send no field" thì thêm cùng nửa câu. **Không đổi chuỗi in ở `src/index.ts:498`** (D4).
- `docs/architecture.md` (câu ở mục §1 đã thêm trong r2): bỏ cái ngoặc tiếng Anh dính vào câu tiếng Việt không liên quan; viết lại thành câu tiếng Việt riêng, nêu cùng ngoại lệ `none`.

### Nhóm 4: Khoảng hở đã biết (finding 8, không sửa code)

Không đổi `src/index.ts:498`. Thêm đúng một dòng vào mục "known gaps"/"shortcuts" của docs hiện có (nếu chưa có mục nào thì đặt cuối `docs/plan-reasoning.md` §7.6): "`/thinking` in `default (no field sent)` kể cả khi `REASONING_FORMAT=deepseek` gửi placeholder `reasoning_content`; chuỗi bị plan và test khoá, đổi cùng lúc cả hai nếu cần."

## 2. Việc của coordinator (implementer không làm)

Ghi ở đây để implementer biết không phải việc của mình và không chờ.

1. **Finding 1 (chặn merge):** `const tool = { type: "function", … }` trong `test/reasoning.coordinator.test.ts:39` đổi thành `type: "function" as const` (hoặc khai báo `: ToolSchema`). Sau đó `bun run typecheck` phải sạch.
2. **Finding 5:** `serve()` đẩy server vào một mảng, `afterEach` dừng hết mảng đó (hoặc dừng `server` cũ trước khi thay).
3. **Finding 4:** thêm fixture L2 cho `format: ""`: text không signature bị bỏ, text có signature được giữ, `format: "unknown"` được giữ.
4. **Finding 6:** sửa `docs/plan-reasoning.md` §7.3 theo D2, finding 9 và ngoại lệ encrypted: "fragment không có `id` thì vẫn nối vào block đang mở, **trừ `reasoning.encrypted`, chỉ nối khi cùng `id` thật**". Thêm một test đối chứng L2: encrypted không `id` đến sau encrypted có `id` thì thành block mới.
5. Thêm fixture cho D2 (signature-only khác `id` vẫn đóng block đang mở; summary và text-có-`text` khác `id` vẫn tách), D3 (các ca ở Nhóm 2 mục 3), finding 9 (object `id` giống nhau được nối, và dedupe cùng kết quả với merge).
6. Cập nhật plan §7.3 chỗ "ở mức key cấp một" thành merge đệ quy, và bỏ phần "giới hạn đã biết".

## 3. Điều kiện đóng PR (không có vòng 4)

Làm theo thứ tự, mỗi bước xong mới sang bước sau:

1. Implementer xong Nhóm 1 đến 4, push, báo coordinator.
2. Coordinator làm mục §2, chạy: `bun test` 3 lần (0 fail), `bun run typecheck` (sạch), CI xanh trên head commit.
3. Coordinator chạy lại mutation check với các mutant mới rút từ spec, tối thiểu:
   - bỏ ngoại lệ signature-only (D2);
   - `sameId` dùng `===` thay vì JSON;
   - `mergeExtraContent` chỉ merge một cấp / first-wins thành last-wins / mutate input;
   - `keepForReplay` quay về `d.format == null` (finding 4).
   Mọi mutant không tương đương phải bị bắt. Sót thì thêm test rồi chạy lại.
4. Coordinator publish artifact bằng chứng theo "Pass evidence" trong CLAUDE.md.
5. **Owner duyệt tay diff của lần sửa này** (không chạy lại `/code-review`). Merge chỉ sau khi owner phê duyệt nêu rõ head commit hiện tại.

Nếu ở bước 2 hoặc 3 lòi ra bug mới: dừng, báo owner, không mở vòng 4.

## 4. Hand-test của implementer

- Stream OpenRouter-style có `reasoning_details` text rồi chunk signature-only mang `id` khác: ra **một** detail có signature, không phải hai.
- Hai chunk tool-call: `extra_content:{google:{}}` rồi `extra_content:{google:{thought_signature:"ts"}}`: request lượt sau mang `thought_signature`.
- `REASONING_FORMAT=deepseek` ở `/thinking none` và `/thinking default`: kiểm tra nội dung docs mới khớp với những gì request thật gửi.
