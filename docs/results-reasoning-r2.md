# Kết quả fix review vòng 2: PR reasoning (`/thinking`)

> Ngày: 2026-11-23. Branch `feat/reasoning-effort`.
> Base trước fix: `d0c8d51` (triage review vòng 2 + fixture coordinator).
> Fix commit hiện tại: `ad02464` (`fix(reasoning): address review round 2`), thay cho `7bb78d5` sau khi amend
> một comment (force-with-lease, branch chưa có PR/approval). Remote `origin/feat/reasoning-effort` khớp `ad02464`.
> Nguồn: `docs/review-reasoning-r2.md`, `docs/fix-reasoning-r2.md`, `docs/plan-reasoning.md` §7.3/§7.5,
> fixture `test/reasoning.coordinator.test.ts`.
> Trạng thái: Nhóm 1-3 đã sửa, commit và push. 13/13 fixture coordinator pass, `bun test` toàn bộ pass.
> `bun run typecheck` **còn đỏ ở một lỗi nằm trong fixture của coordinator** (xem §6); chưa có mutation grading,
> hand-test §10, pass-evidence hay review vòng 3.

## 1. Bối cảnh và phạm vi

Review vòng 2 (`dcacd40..63f79ec`) phân loại 5 finding; owner chốt:

| # | Mức | Quyết định | Nhóm sửa |
|---|---|---|---|
| H1 | important | Hợp lệ, phải sửa: chuỗi rỗng không bao giờ là key/identity, ở mọi type | Nhóm 1 |
| H2 | important | Hợp lệ, phải sửa: regression do `??=` của B2; `extra_content` phải giữ key đã có, điền key còn thiếu | Nhóm 2 |
| H3 | pre_existing | Sửa trong vòng này: luật `id` chung cho mọi type | Nhóm 1 |
| H4 | nit | Chỉ sửa docs; chuỗi in của `/thinking` giữ nguyên | Nhóm 3 |
| H5 | nit | Chỉ sửa comment; không đổi hành vi | Nhóm 3 |

Ràng buộc đã giữ:

- Không sửa, không xoá test nào trong `test/reasoning.coordinator.test.ts`.
- Không đổi expected value của bất kỳ test cũ nào. `test/reasoning.test.ts` chỉ đổi đúng một comment.
- Sửa từ gốc chung (`absent`, luật `id`, luật merge `extra_content`) thay vì vá riêng từng nhánh.

## 2. Tóm tắt bug đã sửa

| Bug | Cách sửa | Fixture bắt |
|---|---|---|
| H1 | `absent(v)` = `v == null \|\| v === ""`; dùng chung cho `continues`, `fill`, `canonicalKey`, `keepForReplay`, `withDeepSeekPlaceholders` | L2 H1 (3 test); L4 H1 (2 test + 1 control) |
| H2 | `extra_content` merge theo key cấp một, first-wins: `{ ...fragment, ...đã có }` | L4 H2 (2 test + 1 control) |
| H3 | Luật `id` chung trong `continues`, đặt trước mọi nhánh type: cả hai có `id` khác nhau → block mới | L2 H3 (2 test + 2 control) |
| H4 | Thêm nửa câu placeholder DeepSeek vào `.env.example` và `docs/architecture.md`; không đổi `/thinking` | — |
| H5 | Sửa comment `src/ui.ts`; sửa comment test implementer-owned | — |

Không finding nào mâu thuẫn quyết định thiết kế trước đó; không finding nào lặp vòng 1.

## 3. Chi tiết thay đổi

### 3.1. H1 + H3 — `src/reasoning.ts`

**Một định nghĩa "thiếu" duy nhất** (`src/reasoning.ts:20-21`):

```ts
// A missing field is absent, null or "": none is an identity or a signature, and none blocks a later real value.
const absent = (v: unknown) => v == null || v === "";
```

Hệ quả:

- `fill()` không đổi code nhưng tự nhận luật mới: `id: ""`/`format: ""` ở fragment đầu được điền từ fragment sau.
- `signature: ""` không còn đóng text block; signature thật đến sau vẫn điền được.
- `canonicalKey` coi `id: ""` là thiếu và fallback sang `data` (encrypted) hoặc `signature` (text).
- `keepForReplay` coi `format: ""` là thiếu → mặc định `anthropic-claude-v1` (comment đã sửa thành
  "null/undefined/empty", `src/reasoning.ts:77`).
- `withDeepSeekPlaceholders` rút gọn còn `if (!absent(m.reasoning_content)) return m;`
  (`src/reasoning.ts:129-133`). Hành vi giữ nguyên: `null`/`undefined`/`""` đều nhận placeholder `" "`.

**Luật `id` chung** (`src/reasoning.ts:39-45`), đặt sau check type và trước mọi nhánh:

```ts
function continues(last: Detail | undefined, frag: Detail): last is Detail {
  if (!last || last.type !== frag.type) return false;
  if (!absent(last.id) && !absent(frag.id) && last.id !== frag.id) return false; // a new id is a new block, for every type
  if (frag.type === "reasoning.text") return absent(last.signature); // open until a signature closes it
  if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id; // same blob only
  return frag.type === "reasoning.summary";
}
```

- Summary/text khác `id` → hai block (trước đây text chỉ tách theo signature).
- Fragment không có `id` (hoặc `id: ""`) không kích hoạt luật tách, nên vẫn nối block đang mở.
- Encrypted vẫn giữ luật riêng: chỉ nối khi fragment có `id` thật và trùng `id` của blob đang mở. Vì vậy comment
  `mergeReasoningDetails` được viết rõ lại (`src/reasoning.ts:47-51`): `id` thiếu/rỗng không kích hoạt luật tách,
  nhưng encrypted vẫn cần cùng `id` thật.

**`canonicalKey` giữ kiểu gốc của `id`** (`src/reasoning.ts:87-93`):

```ts
function canonicalKey(d: Detail): string | undefined {
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const id: unknown =
    d.type === "reasoning.summary" ? str(d.summary)
    : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : d.id)
    : d.type === "reasoning.text" ? (str(d.text) ?? str(d.signature)) // signed-hidden thinking has text "" and only a signature
    : undefined;
  return id === undefined ? undefined : JSON.stringify([d.type, id]); // an unknown type has no identity, so it is dropped
}
```

- `0` và `"0"` cho hai key khác nhau (`["reasoning.encrypted",0]` vs `["reasoning.encrypted","0"]`).
- `id: ""` không phải key: encrypted fallback sang `data`, nên hai blob khác data đều được giữ.
- Chuỗi rỗng không bao giờ làm key ở mọi type (`str()` vẫn là chốt chặn cho summary/text).

### 3.2. H2 — `src/provider.ts:171`

```ts
if (isObj(t.extra_content)) call.extra_content = { ...t.extra_content, ...call.extra_content }; // a key already set is never replaced; a missing key is taken from a later fragment
```

- Key đã có trong `call.extra_content` thắng; key còn thiếu được điền từ fragment sau.
- `{}` ở fragment đầu không chặn signature đến sau (fixture "`{}` first, thought signature later").
- Key không liên quan (`trace`) và key `google` cùng tồn tại.
- Cùng key `google` xuất hiện hai lần: giá trị đầu giữ nguyên.
- `extra_content: []` vẫn bị loại bởi `isObj` (test cũ vẫn pass).

**Giới hạn đã biết (theo đúng fix doc, không tự đổi):** merge chỉ ở key cấp một. Chuỗi
`{ google: {} }` rồi `{ google: { thought_signature: "..." } }` sẽ giữ `{ google: {} }` và làm mất signature bên
trong. Nếu hand-test gặp trường hợp này, báo coordinator; không tự chuyển sang merge đệ quy trong PR này.

### 3.3. H4 + H5 — docs và comment

| File | Thay đổi |
|---|---|
| `.env.example:13` | Thêm dòng: `# With REASONING_FORMAT=deepseek and tools, tool-call turns still get the reasoning_content: " " placeholder.` |
| `docs/architecture.md:465` | Cuối bullet `/thinking`: thêm `(with REASONING_FORMAT=deepseek and tools, tool-call turns still get the reasoning_content: " " placeholder)`. Không đổi `src/index.ts`. |
| `src/ui.ts:28` | Chuyển ví dụ `org/m:tag` lên ngay sau `"/model <one token>"`, giữ nguyên phần còn lại của comment. |
| `test/reasoning.test.ts:448` | Comment thành `// an unsigned string would replay as an unsigned thinking block (Claude 400)`. Không đổi `expect`. |

## 4. File thay đổi trong fix commit

`git show --stat ad02464`:

| File | +/− | Nội dung |
|---|---|---|
| `src/reasoning.ts` | +9 −6 | H1 + H3 + comment |
| `src/provider.ts` | +1 −1 | H2 |
| `.env.example` | +1 | H4 |
| `docs/architecture.md` | +1 −1 | H4 |
| `src/ui.ts` | +1 −1 | H5 |
| `test/reasoning.test.ts` | +1 −1 | H5, chỉ comment |

Tổng: 6 file, 14 insertion, 10 deletion.

## 5. Bằng chứng chạy

### 5.1. Trước fix (`d0c8d51`)

```text
bun test test/reasoning.coordinator.test.ts
4 pass
9 fail
14 expect() calls
Ran 13 tests across 1 file. [24.00ms]

bun test
625 pass
1 skip
9 fail
192321 expect() calls
Ran 635 tests across 10 files. [136.44s]

bun run typecheck
<error file="test/reasoning.coordinator.test.ts" line="45" column="38" code="TS2322">
Found 1 error in 1 file, checked 22 files
```

9 fail đều nằm trong `test/reasoning.coordinator.test.ts`; 4 pass là các test đối chứng.

### 5.2. Sau fix (`ad02464`)

```text
bun test test/reasoning.coordinator.test.ts
13 pass
0 fail
16 expect() calls
Ran 13 tests across 1 file. [26.00ms]
```

`bun test` toàn bộ trên `ad02464`:

```text
 634 pass
 1 skip
 0 fail
 192323 expect() calls
Ran 635 tests across 10 files. [135.89s]
```

`bun run typecheck` trên `ad02464`:

```text
$ bun check
<error file="test/reasoning.coordinator.test.ts" line="45" column="38" code="TS2322">
Type '{ type: string; function: { name: string; description: string; parameters: {}; }; }' is not assignable to type 'ToolSchema'.
  Types of property 'type' are incompatible.
    Type 'string' is not assignable to type '"function"'.
45 |   for await (const e of p(messages, [tool], new AbortController().signal)) if (e.type === "done") done = e.message;
                                          ^^^^
Found 1 error in 1 file, checked 22 files [64.14ms]
error: script "typecheck" exited with code 1
```

### 5.3. 13 fixture của coordinator

| # | Level | Test | Bug |
|---|---|---|---|
| 1 | L2 | two encrypted blobs with id "" stay two blobs, data untouched | H1 |
| 2 | L2 | signature "" does not close an open text block; the real signature later does | H1 |
| 3 | L2 | an empty id or format on the first fragment is filled by a later real value | H1 |
| 4 | L2 | two summaries with different ids are two details, each with its own id | H3 |
| 5 | L2 | two unsigned text blocks (format unknown) with different ids are two details | H3 |
| 6 | L2 | a fragment with no id still continues the open block (no over-splitting) | H3 control |
| 7 | L2 | encrypted fragments of the same id still join (unchanged rule) | control |
| 8 | L4 | two turns of encrypted id "" with different data each keep their blob | H1 |
| 9 | L4 | id 0 and id "0" are different keys | H1 |
| 10 | L4 | a real repeated id across turns is still deduped (control) | control |
| 11 | L4 | {} first, thought signature later: the signature is kept and replayed | H2 |
| 12 | L4 | an unrelated key first does not block a later signature; both are kept | H2 |
| 13 | L4 | a key already set is never replaced by a later fragment | H2 control |

## 6. Blocker: `bun run typecheck` đỏ ở fixture coordinator

- File: `test/reasoning.coordinator.test.ts`, dòng 41 khai báo `const tool = { type: "function", ... }`; lỗi
  surface ở dòng 45 khi truyền `[tool]` vào `createProvider`.
- Nguyên nhân: TypeScript widen `type` thành `string`; `ToolSchema` yêu cầu literal `"function"`.
- Lỗi có từ `d0c8d51` (commit fixture), không do fix này và không nằm trong code PR.
- Tối thiểu cần coordinator sửa trong fixture (implementer không tự sửa test coordinator):
  `type: "function" as const`, hoặc annotate `const tool: ToolSchema`.
- Sau khi sửa fixture, cần chạy lại `bun run typecheck`; hiện không còn lỗi type nào khác trong 22 file được check.
- Vì lỗi này, điều kiện "typecheck sạch" của fix doc **chưa đạt**; pass-evidence chưa thể chốt.

## 7. Feedback sau báo cáo lần đầu

1. **Comment `mergeReasoningDetails` sai cho encrypted** (nit): hợp lệ. Câu cũ nói chung "missing/empty `id` never
   splits a block", trong khi nhánh encrypted vẫn push blob mới khi `frag.id` thiếu/rỗng. Đã sửa thành hai câu rõ
   nghĩa (`src/reasoning.ts:50-51`) và amend vào commit `ad02464`; `7bb78d5` không còn trên remote.
2. **Comment `keepForReplay` còn "null/undefined"**: phản hồi cũ. Comment đã thành
   "A null/undefined/empty `format`..." ngay trong commit đầu; không cần sửa thêm.

Amend chỉ đổi comment, không đổi logic; suite coordinator được chạy lại trên `ad02464` và vẫn 13/13.

## 8. Hạn chế và rủi ro đã biết

- **H2 chỉ merge key cấp một** (mục 3.2). Không đệ quy theo quyết định của fix doc.
- **H3 so sánh `id` bằng `!==`**: `0` và `"0"` tách đúng; hai object `id` cùng nội dung nhưng khác reference sẽ bị
  coi là khác id. Router thực tế dùng string/số nguyên; chưa có fixture cho object id.
- **`canonicalKey` dùng `JSON.stringify`**: `NaN`/`Infinity` đều thành `null` trong array, nên hai id không hữu hạn
  khác nhau có thể đụng key; `null`/`undefined`/`""` đã được `absent` xử lý trước đó. Chưa có fixture; rủi ro lý
  thuyết với dữ liệu router thật.
- **Chưa hand-test §10**: OpenRouter + Claude, DeepSeek direct, DeepSeek qua OpenRouter, Gemini 3+ thought signature.
- **Chưa có mutation grading, screenshots hay pass-evidence**: coordinator sở hữu; phải chạy lại sau khi fixture
  typecheck được sửa (head sẽ đổi).

## 9. Bàn giao

- **Coordinator:**
  - Sửa typecheck trong `test/reasoning.coordinator.test.ts` (`as const`/`ToolSchema`).
  - Bổ sung suite black-box còn nợ theo ghi chú cuối `docs/fix-reasoning-r2.md`: handler `/thinking`, fake router
    trả 400, abort sau chunk reasoning.
  - Chấm mutation theo bảng §2 của fix doc; chạy lại 3 lần `bun test`, typecheck và CI trên head mới; chụp log.
  - Hand-test §10.
- **Owner:** `/simplify` rồi `/code-review` vòng 3 trên diff mới (tối đa 3 vòng; nếu còn important sau vòng 3 thì
  dừng và báo owner).
- **Chưa merge.** Không có approval nào; mọi push mới đều cần evidence và approval mới trên đúng head commit.

## 10. Lịch sử commit

| Commit | Nội dung | Ghi chú |
|---|---|---|
| `d0c8d51` | docs(reasoning): triage review round 2 + coordinator fixtures | base trước fix; fixture đang đỏ 9/13, typecheck đỏ |
| `7bb78d5` | fix(reasoning): address review round 2 | bản push đầu; bị thay bởi amend |
| `ad02464` | fix(reasoning): address review round 2 | head hiện tại; remote khớp; amend chỉ đổi comment H3 |
| báo cáo này | docs(reasoning): report review round 2 results | commit tài liệu tách riêng sau `ad02464` |
