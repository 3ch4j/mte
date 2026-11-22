# Review vòng 2: PR reasoning (`/thinking`)

> Phạm vi: chỉ diff mới sau vòng 1, `dcacd40..63f79ec` (`0c8f6a4` plan, `6a9c064` roadmap, `63f79ec` fix). Code: `src/reasoning.ts`, `src/provider.ts`, `src/index.ts`, `src/ui.ts`, `test/reasoning.test.ts`; docs: `CLAUDE.md`, `README.md`, `docs/architecture.md`, `docs/plan-reasoning.md`, `docs/roadmap.md`, `docs/fix-reasoning-r1.md`, `docs/results-reasoning-r1.md`.
> Spec đối chiếu: `docs/plan-reasoning.md` sau `0c8f6a4` và bảng quyết định owner ở `docs/fix-reasoning-r1.md` §0.
> Trạng thái lúc review: `bun test` 621 pass / 1 skip / 0 fail (622 test, 9 file), `bun test test/reasoning.test.ts` 61 pass, `bun run typecheck` sạch.
> Đây là vòng 2/3 (CLAUDE.md, Feature workflow, mục 3-5). Không báo lại mục nào của vòng 1. Cụ thể, các mục sau **không** nằm trong danh sách này: thứ tự key text-trước của A1 (owner đã chốt bám SDK), thiếu suite black-box của coordinator và test handler `/thinking` (E1), câu `/exit`/`/model` ở `architecture.md:463` (F1).

## Tóm tắt

| # | Nhóm | Mức | Chỗ | Một dòng |
|---|---|---|---|---|
| H1 | Chuỗi rỗng làm identity | important | `src/reasoning.ts:42`, `:88` | `id: ""` của `reasoning.encrypted` vẫn là identity: merge nối hai blob khác nhau, sanitize bỏ blob của lượt sau |
| H2 | `extra_content` first-wins | important | `src/provider.ts:171` | Fragment đầu mang `extra_content: {}` chặn mất thought signature đến ở fragment sau |
| H3 | Merge bỏ qua `id` | pre_existing | `src/reasoning.ts:41`, `:43` | Text chưa ký / summary nối tiếp cả khi `id` khác nhau; giờ thêm `fill("id")` nên block gộp mang `id` của block đầu |
| H4 | Docs/UI nói sai sau C1 | nit | `src/index.ts:498`, `.env.example:11`, `README.md:32,43`, `architecture.md:465` | "default = không gửi field / no field sent", nhưng với `deepseek` + tools thì body vẫn bị đổi (placeholder) |
| H5 | Comment cũ còn sót | nit | `test/reasoning.test.ts:448`, `src/ui.ts:28` | Test vẫn ghi lý do ngược ("reasoning twice") mà r1 đã sửa trong code; comment `routeInput` gắn ví dụ `org/m:tag` vào `/thinking` |

Chỉ H1 và H2 chặn merge. Cả hai đều do diff vòng này đưa vào hoặc làm lộ ra: H1 vi phạm câu owner vừa chốt ("chuỗi rỗng không bao giờ làm key, **ở mọi type**"), H2 là hệ quả của việc đổi `=` sang `??=` ở B2.

---

## H1. `id: ""` vẫn được coi là identity của `reasoning.encrypted` — important

- **Chỗ**:
  - `src/reasoning.ts:42` (`continues`):
    ```ts
    if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id; // same blob only
    ```
  - `src/reasoning.ts:88` (`canonicalKey`):
    ```ts
    : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : String(d.id))
    ```
- **Lỗi**: `absent()` chỉ coi `null`/`undefined` là thiếu, nên `id: ""` được coi là một id thật. Plan §7.5 (sau `0c8f6a4`) và fix doc §0 ghi rõ "chuỗi rỗng không bao giờ làm key, ở mọi type", nhưng `canonicalKey` chỉ áp `str()` cho `summary`, `data`, `text`, `signature`, còn nhánh `id` thì không. Ở bước merge, hai blob khác nhau cùng `id: ""` bị coi là một blob và `data` bị nối lại. Ngoài ra `String(d.id)` gộp `0` và `"0"` làm một (nit đi kèm).
- **Kịch bản** (đã chạy thử trên `63f79ec`):
  - Merge: `[{encrypted, id:"", data:"A"}]` rồi `[{encrypted, id:"", data:"B"}]` cho ra **một** detail `data:"AB"`. Blob này không giải mã được, nên request kế tiếp trả 400 hoặc model mất reasoning.
  - Sanitize: lượt 1 `[{encrypted, id:"", data:"A"}]`, lượt 2 `[{encrypted, id:"", data:"B"}]` cho ra `[[A], []]`. Lượt 2 mất blob Gemini/OpenAI cần cho multi-turn.
  - `id: 0` ở lượt 1 và `id: "0"` ở lượt 2: lượt 2 bị dedupe mất.
- **Cùng lỗi ở chỗ khác** (cùng gốc: `absent()` không coi `""` là thiếu):
  - `src/reasoning.ts:41`: một text fragment mang `signature: ""` làm `absent(last.signature)` sai. Block bị coi là đã đóng, nên text đến sau bị tách thành detail mới, và `keepForReplay` bỏ cả hai vì không có signature hợp lệ.
  - `src/reasoning.ts:33-34` (`fill`): `id: ""`/`signature: ""` ở fragment đầu chặn giá trị thật ở fragment sau.
- **Hướng sửa**: đặt một định nghĩa "có giá trị" duy nhất cho các field identity, rồi dùng nó ở cả merge lẫn dedupe. Không vá riêng từng chỗ.
- **Sửa đúng như sau** (`src/reasoning.ts`):
  ```ts
  // A missing field is absent, null, or "": none of them is an identity or a signature, and none may block a later real value.
  const absent = (v: unknown) => v == null || v === "";
  ```
  Cách này sửa luôn `continues` (dòng 41, 42) và `fill` mà không đổi chữ ký hàm nào. Với `canonicalKey`, bỏ `String()` để giữ kiểu của id:
  ```ts
  : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : d.id)
  ...
  const id: unknown = ...;
  return id === undefined ? undefined : JSON.stringify([d.type, id]); // 0 and "0" stay distinct
  ```
  Cần rà lại: `keepForReplay` (dòng 78) dùng `absent(d.format)`. Với định nghĩa mới, `format: ""` sẽ được coi như Claude, tức là text không chữ ký bị bỏ. Cách đọc này đúng với ý "format nullish mặc định là `anthropic-claude-v1`", nhưng phải ghi một dòng vào plan §7.5 ("`""` tính như thiếu") để coordinator có căn cứ viết test.
- **Fixture cần thêm** (suite coordinator):
  1. Merge `id:""` + `data:"A"`, rồi `id:""` + `data:"B"` → 2 detail, `data` nguyên vẹn.
  2. Sanitize hai lượt encrypted `id:""` khác `data` → mỗi lượt còn blob của nó (key rơi về `data`).
  3. Sanitize `id:0` và `id:"0"` → cả hai còn.
  4. Merge text `{text:"a", signature:""}` rồi `{text:"b"}` rồi `{signature:"S"}` → 1 detail `text:"ab", signature:"S"`.
- **Mutant phải bị bắt**: `absent` chỉ kiểm `== null`; `canonicalKey` dùng `String(d.id)`.

---

## H2. `extra_content` first-wins giữ một `{}` rỗng và làm mất thought signature — important

- **Chỗ**: `src/provider.ts:171`
  ```ts
  if (isObj(t.extra_content)) call.extra_content ??= t.extra_content; // first value wins (Gemini 3+ thought signature)
  ```
- **Lỗi**: B2 (vòng 1) đổi `=` sang `??=` để `{}` đến sau không xoá được giá trị thật. Nhưng ở chiều ngược lại, một `{}` (hoặc object chỉ có field khác) đến **trước** giờ lại chiếm chỗ vĩnh viễn, nên thought signature đến ở fragment sau bị bỏ. Plan §7.3 đòi "giữ giá trị đầu; nếu thiếu thì điền từ chunk sau", và `fill()` trong `reasoning.ts` làm đúng như vậy cho details. Còn `extra_content` thì chỉ "giữ giá trị đầu", không có "điền từ chunk sau". Kiểu này trước B2 vẫn chạy đúng (lúc đó object sau ghi đè), nên đây là regression do diff vòng này gây ra.
- **Kịch bản**: router (proxy LiteLLM/gateway chia tool call ra nhiều chunk) gửi chunk đầu `{index:0, id:"c1", function:{name:"read"}, extra_content:{}}`, chunk sau `{index:0, function:{arguments:"{}"}, extra_content:{google:{thought_signature:"ts"}}}`. `done.message.tool_calls[0].extra_content` là `{}`, request kế tiếp thiếu thought signature, Gemini 3+ trả 400. Test `a split tool call keeps the first extra_content…` chỉ khoá chiều ngược lại (giá trị thật trước, `{}` sau), nên không bắt được ca này.
- **Hướng sửa**: áp cùng luật "giữ cái đã có, điền cái còn thiếu" của `fill()` ở mức key cấp một. Không viết luật riêng cho `extra_content`.
- **Sửa đúng như sau** (`src/provider.ts:171`):
  ```ts
  // Same rule as the details' fill(): a key already set is never replaced, a key still missing is taken from a later fragment.
  if (isObj(t.extra_content)) call.extra_content = { ...t.extra_content, ...call.extra_content };
  ```
  `{}` đến sau thì không đổi gì; `{google:{…}}` đến sau `{}` thì được thêm vào; giá trị thật đến trước thì vẫn thắng. Giới hạn: object lồng (`{google:{}}` trước, `{google:{thought_signature}}` sau) vẫn giữ `google:{}`. Chưa thấy router nào gửi kiểu đó; nếu hand-test gặp thì đổi sang merge đệ quy và ghi vào plan. Sửa luôn comment cuối dòng cho khớp.
- **Fixture cần thêm**: hai chunk cùng call, chunk đầu `extra_content:{}`, chunk sau `{google:{thought_signature:"ts"}}` → `done.message` và request kế tiếp đều mang `ts`. Giữ nguyên hai test B2 hiện có.
- **Mutant phải bị bắt**: `??=` (first-wins thuần); `=` (last-wins, bản trước B2).

---

## H3. Text chưa ký và summary nối tiếp nhau cả khi khác `id` — pre_existing

- **Chỗ**: `src/reasoning.ts:41` (text chỉ xét `absent(last.signature)`), `:43` (summary luôn nối tiếp); `:59` (`fill(last, frag, "id")` là dòng mới của vòng này).
- **Lỗi**: `continues` chỉ kiểm `id` cho encrypted. Hai text block của một model không ký (format `unknown`, ví dụ GLM/Qwen qua OpenRouter), hoặc hai summary khác `id` (OpenAI qua OpenRouter, mỗi reasoning item `rs_…` một summary), bị nối thành một. Trước vòng này lỗi đã có. Diff vòng này thêm `fill("id")` cho mọi type, nên block gộp còn mang `id` của block đầu trong khi chứa text của cả hai. Block đó không khớp với message non-streaming.
- **Kịch bản** (đã chạy thử): `[{summary:"a", id:"s1"}]` rồi `[{summary:"b", id:"s2"}]` cho ra `[{summary:"ab", id:"s1"}]`; text `format:"unknown"` cũng vậy với `id:"t1"`/`"t2"`.
- **Hướng sửa**: thêm luật chung vào `continues`, áp cho mọi type: hai fragment cùng có `id` mà khác nhau thì là hai block.
  ```ts
  function continues(last: Detail | undefined, frag: Detail): last is Detail {
    if (!last || last.type !== frag.type) return false;
    if (!absent(last.id) && !absent(frag.id) && last.id !== frag.id) return false; // a new id is a new block, for every type
    if (frag.type === "reasoning.text") return absent(last.signature);
    if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id;
    return frag.type === "reasoning.summary";
  }
  ```
  Đây là thay đổi hành vi của §7.3. Cần owner/coordinator đồng ý và ghi vào plan trước khi sửa, có fixture "hai summary khác `id` → hai detail" so với message non-streaming thật. Nếu chưa muốn đổi thì ít nhất bỏ `"id"` khỏi vòng `fill` cho text/summary, để block gộp không nhận sai `id`.

---

## H4. "default = không gửi field" không còn đúng với `deepseek` + tools — nit

- **Chỗ**: `src/index.ts:498` (`default (no field sent)`), `.env.example:11` ("Empty or `default` sends no field (the model decides)"), `README.md:32` và `:43`, `docs/architecture.md:465`.
- **Lỗi**: sau C1, `outboundMessages` chèn `reasoning_content: " "` ở level `default`/unset khi format `deepseek` và có tools. Body vẫn không có field reasoning ở top-level, nhưng `messages` đã bị đổi. Bullet mới ở `README.md` (dòng placeholder) có nói đúng, nhưng `.env.example`, dòng in của `/thinking` và architecture §8 vẫn nói như cũ. Người debug một 400 từ `deepseek-chat` (thinking tắt) sẽ không nghĩ tới placeholder.
- **Hướng sửa**: giữ chuỗi in của `/thinking` (đã có trong plan và test). Thêm nửa câu vào `.env.example:11` và `architecture.md:465`: "(with `REASONING_FORMAT=deepseek` and tools, tool-call turns still get the `reasoning_content: \" \"` placeholder)". Hand-test `deepseek-chat` + `default` + tool round (đã có trong fix doc §2) chính là bằng chứng cho câu này.

---

## H5. Comment cũ còn sót — nit

- `test/reasoning.test.ts:448`: `// replaying the shadow would put the reasoning in the request twice`. Đây là lý do ngược mà r1 (A2) đã chỉ ra, và comment trong `reasoning.ts:117-118` đã được sửa. Test mới lại chép lý do cũ. Sửa thành: `// an unsigned string would replay as an unsigned thinking block (Claude 400)`.
- `src/ui.ts:28`: ví dụ `(a model name like \`org/m:tag\`)` giờ đứng ngay sau `"/thinking <one token>"`, nên đọc như token của `/thinking` là tên model. Chuyển ví dụ lên ngay sau `"/model <one token>"`.

---

## Thứ tự sửa đề xuất

1. **H1**: đổi `absent` (một dòng) và bỏ `String()` trong `canonicalKey`, thêm một dòng vào plan §7.5 về `""`. Coordinator viết 4 fixture H1 vào suite black-box trước khi implementer sửa (fix doc §3 bước 1).
2. **H2**: một dòng ở `provider.ts:171` cùng comment, thêm fixture "`{}` trước, signature sau".
3. **H3**: chỉ sửa sau khi owner/coordinator chốt câu chữ §7.3. Nếu chưa chốt, bỏ `"id"` khỏi vòng `fill` cho text/summary.
4. **H4, H5**: docs/comment, sửa cùng commit với H1/H2.
5. Chạy lại toàn bộ test hiện có: không test nào được đổi expected value. Riêng test `a split tool call keeps the first extra_content…` vẫn phải pass với bản sửa H2.

Nếu sau vòng 3 vẫn còn lỗi important thì dừng lại và báo owner (không có vòng 4).
