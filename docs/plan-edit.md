# Kế hoạch: tool `edit` (thay đúng một chỗ)

> Trạng thái: **đã chốt 2026-11-23** (owner duyệt các quyết định ở §12).
> Người đọc chính: **implementer**.
> **Thử nghiệm so sánh:** cùng task này giao cho hai coding agent độc lập, mỗi agent một branch và một worktree, cùng xuất phát từ `feat/edit-base` (plan + coordinator test, chưa có code). Chỉ một PR được merge; PR còn lại đóng. Xem §15.
> Không đọc branch `feat/edit-tool` / PR #12 hay worktree của agent khác: chúng không phải spec.
> Đọc trước: `docs/architecture.md` §3 (tools, `resolveIn`), §7c (khối duyệt), `src/tools/write.ts`, `src/tools/guard.ts`.

---

## 1. Bối cảnh: vì sao cần `edit`

Hiện model chỉ có `write` để sửa file. Muốn đổi một dòng, model phải gửi **cả file** trong `content`, dẫn tới ba vấn đề:

1. **Tốn token hai lần.** Một lần ở completion (model sinh cả file), rồi nội dung đó nằm lại trong lịch sử nên được gửi lại ở **mỗi lượt sau** dưới dạng prompt.
2. **Dễ phá file.** Model viết lại 400 dòng để đổi 1 dòng có thể bỏ sót, cắt cụt hoặc "tóm tắt" phần không định sửa.
3. **Người duyệt khó thấy thay đổi.** Approval của `write` chỉ hiện 5 dòng đầu, không hiện chỗ bị đổi.

`edit` giải quyết cả ba: model chỉ gửi đoạn cũ và đoạn mới, tool tự giữ nguyên phần còn lại, và approval hiện đúng các dòng `-`/`+`.

## 2. Làm gì (một câu)

Tool `edit(path, old_string, new_string)`: trong một file **đã tồn tại**, tìm `old_string`, đòi nó xuất hiện **đúng một lần**, thay bằng `new_string`; mọi byte còn lại của file giữ nguyên.

## 3. Hướng đi (nguyên tắc thiết kế)

| Nguyên tắc | Nghĩa cụ thể | Vì sao |
|---|---|---|
| Khớp chính xác hoặc báo lỗi | Không fuzzy, không regex, không `trim`, không chuẩn hoá `\r\n`, phân biệt hoa thường | Đoán sai chỗ sửa nguy hiểm hơn báo lỗi; lỗi rõ thì model tự sửa được ở lượt sau |
| Lỗi thì file y nguyên | Kiểm tra hết rồi mới ghi; mọi nhánh lỗi `throw` trước `Bun.write` | Không bao giờ để file sửa dở |
| Giữ nguyên từng byte | Đọc bằng bytes + `TextDecoder` nghiêm ngặt (§6.3), không dùng `.text()` | `.text()` bỏ BOM và thay byte hỏng bằng `�` (đã thử trên Bun 1.4.5) |
| Thay bằng cắt chuỗi | `slice` + nối, **không** `String.replace` | `replace` hiểu `$&`, `$1`, `$$` thành mẫu thay thế |
| Tái dùng thứ đã có | `resolveIn`, `str()` từ `guard.ts`; approval dùng `writeTarget` như `write` | Một đường kiểm tra an toàn cho mọi tool ghi file |
| Không thêm gì mới | Không config, không dependency, không class, không trạng thái phiên, không helper dùng chung mới | Quy ước repo (CLAUDE.md) |

## 4. Đạt được gì (tiêu chí xong)

- [ ] Model sửa được một chỗ trong file mà chỉ gửi đoạn cũ và đoạn mới.
- [ ] Mọi lỗi ở §7 trả đúng chuỗi, file không đổi.
- [ ] File CRLF, có BOM, có unicode được giữ nguyên từng byte ngoài đoạn sửa.
- [ ] Approval hiện đích thật và các dòng `-`/`+` (§8).
- [ ] Coordinator test `test/edit.test.ts` L1–L4 xanh, `test/tools.test.ts` xanh, mọi test cũ xanh, `bun run typecheck` sạch.
- [ ] Mutation score 100% (§11), artifact bằng chứng đã publish, CI xanh trên head commit.
- [ ] `docs/roadmap.md` có checkbox `edit` đã tick.

## 5. Không nằm trong phạm vi

Không làm, và nếu thấy cần thì nói với coordinator trước, không tự thêm:

- Nhiều hunk, unified diff, patch, `replace_all`, tham số số dòng.
- Fuzzy match, regex, chuẩn hoá khoảng trắng hoặc xuống dòng.
- Tạo file mới (đó là việc của `write`).
- Bắt buộc `read` trước `edit` ở tầng tool (chỉ nhắc trong prompt; trạng thái phiên thuộc roadmap Bước 3).
- Khoá file, chống TOCTOU, giữ mode/owner/mtime.
- Trần kích thước file riêng cho `edit`.
- Sửa approval của `write`/`shell`; cho `edit` có `[a]lways`.
- Sửa `agent.ts` hay `provider.ts` (không cần: tool `throw` thì `agent.ts` tự biến thành tool result lỗi).

---

## 6. Hợp đồng tool (`src/tools/edit.ts`)

### 6.1 Khai báo

```ts
export const edit: Tool = {
  name: "edit",
  description:
    "Replace exactly one occurrence of old_string with new_string in an existing file inside the working directory. " +
    "old_string must match the file's text exactly (whitespace and line endings included) and appear exactly once; " +
    "include surrounding lines to make it unique. An empty new_string deletes the match. To create a file, use write.",
  dangerous: true,
  alwaysable: false, // như write: một link có thể làm hai lần sửa cùng path rơi vào hai file khác nhau
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path, relative to the working directory" },
      old_string: { type: "string", description: "Exact text to replace; must appear exactly once in the file" },
      new_string: { type: "string", description: "Replacement text; empty deletes old_string" },
    },
    required: ["path", "old_string", "new_string"],
  },
  async run(args, { cwd }) { /* §6.2 */ },
};
```

Description có thể chỉnh câu chữ, nhưng phải giữ đủ 4 ý: khớp chính xác kể cả xuống dòng, đúng một lần, rỗng là xoá, tạo file thì dùng `write`.

### 6.2 Thứ tự kiểm tra trong `run`

Thứ tự này là **hợp đồng**: test kiểm tra lỗi nào thắng khi một lần gọi sai nhiều chỗ.

| Bước | Việc | Lỗi nếu hỏng |
|---|---|---|
| 1 | `const path = str(args, "path")` | `argument "path" is required and must be a string` |
| 2 | `const oldS = str(args, "old_string")` | `argument "old_string" is required and must be a string` |
| 3 | `const newS = str(args, "new_string")` | `argument "new_string" is required and must be a string` |
| 4 | `oldS === ""` | `argument "old_string" must not be empty` |
| 5 | `oldS === newS` | `old_string and new_string are identical; nothing to change` |
| 6 | `const abs = resolveIn(cwd, path)` | `path is outside the working directory: <path>` (do `realTargetIn` ném) |
| 7 | `stat` đích (§6.4) | `file not found: <path>` hoặc `not a file: <path>` |
| 8 | Đọc và giải mã (§6.3) | `not a UTF-8 text file: <path>` |
| 9 | Đếm số lần khớp (§6.5) | `old_string not found in <path> (…)` hoặc `old_string matches more than once in <path>; …` |
| 10 | Ghi: `Bun.write(abs, text.slice(0, i) + newS + text.slice(i + oldS.length))` | (lỗi I/O để nguyên, xem §6.6) |
| 11 | `return \`edited ${path}\`` | |

Bước 4–5 đứng trước bước 6–8 để lỗi tham số không đụng tới hệ thống file. `<path>` trong mọi thông báo là **chuỗi model gửi**, không phải đường dẫn tuyệt đối (như `write` và `read`).

### 6.3 Đọc và giải mã: giữ từng byte

Không dùng `Bun.file(abs).text()`. Đã thử trên Bun 1.4.5:

- file `EF BB BF 68 69` (BOM + `hi`) → `.text()` trả `"hi"`, nên khi ghi lại BOM bị mất;
- file `61 FF 62` → `.text()` trả `"a�b"`, nên khi ghi lại file bị đổi ở chỗ không sửa.

Cách đúng:

```ts
const bytes = await Bun.file(abs).bytes();
let text: string;
try {
  text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
} catch {
  throw new Error(`not a UTF-8 text file: ${path}`);
}
```

`ignoreBOM: true` giữ BOM thành ký tự `﻿` ở đầu chuỗi; `Bun.write` mã hoá lại nó thành `EF BB BF`. `fatal: true` làm byte hỏng ném lỗi thay vì bị thay thế. File rỗng giải mã thành `""` và rơi vào lỗi "not found" ở bước 9.

### 6.4 Phân biệt "không tồn tại" và "không phải file"

Không dùng `Bun.file(abs).exists()`: nó trả `false` cho **cả** thư mục lẫn file không có (đã thử). Dùng `stat`:

```ts
let st;
try {
  st = await Bun.file(abs).stat();
} catch (e: any) {
  if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw new Error(`file not found: ${path}`);
  throw e; // EACCES và các lỗi khác: để nguyên thông báo hệ thống
}
if (!st.isFile()) throw new Error(`not a file: ${path}`);
```

- `ENOTDIR`: `path` đi xuyên qua một file (`a.txt/b`), coi là không tồn tại.
- `!isFile()` bắt thư mục, FIFO, socket, device. Không đọc FIFO vì sẽ treo.
- Symlink **trong** `cwd` trỏ tới một file **trong** `cwd`: `stat` theo link, nên hợp lệ; `Bun.write` ghi vào file đích, link giữ nguyên. Link trỏ ra ngoài đã bị `resolveIn` chặn ở bước 6.

### 6.5 Đếm khớp, kể cả chồng lấn

```ts
const i = text.indexOf(oldS);
if (i < 0) throw new Error(`old_string not found in ${path} (read the file and match its exact text, line endings included)`);
if (text.indexOf(oldS, i + 1) >= 0) throw new Error(`old_string matches more than once in ${path}; include more surrounding text to make it unique`);
```

Tìm lần thứ hai từ `i + 1`, **không** từ `i + oldS.length`: `aa` trong `aaa` khớp ở vị trí 0 và 1, nên là hai lần và báo lỗi. Chỉ cần biết có lần thứ hai hay không, không cần đếm hết.

### 6.6 Ghi và kết quả

- `Bun.write(abs, newText)` ghi UTF-8. Không thêm, không bỏ newline cuối file; không đổi `\r\n`.
- `Bun.write` có tự tạo thư mục cha, nhưng bước 7 đã bảo đảm file tồn tại, nên `edit` không bao giờ tạo file mới.
- Lỗi I/O lúc ghi (đĩa đầy, read-only) thì `throw` lên nguyên trạng; `agent.ts` biến nó thành tool result lỗi.
- Kết quả: `edited <path>` với `<path>` là chuỗi model gửi. Không kèm nội dung file, số byte hay diff.

## 7. Bảng thông báo lỗi (nguyên văn, test khớp từng ký tự)

| Trường hợp | Chuỗi |
|---|---|
| thiếu / sai kiểu tham số | `argument "<tên>" is required and must be a string` |
| `old_string` rỗng | `argument "old_string" must not be empty` |
| hai chuỗi giống nhau | `old_string and new_string are identical; nothing to change` |
| ngoài `cwd` / link ra ngoài | `path is outside the working directory: <path>` |
| không tồn tại | `file not found: <path>` |
| thư mục / FIFO / không phải file thường | `not a file: <path>` |
| không phải UTF-8 hợp lệ | `not a UTF-8 text file: <path>` |
| không khớp | `old_string not found in <path> (read the file and match its exact text, line endings included)` |
| khớp nhiều lần | `old_string matches more than once in <path>; include more surrounding text to make it unique` |

Quy tắc chung: tiếng Anh, một dòng, chỉ chứa đường dẫn, **không bao giờ** chứa nội dung file hay `old_string`.

---

## 8. UI và approval (`src/ui.ts`)

Làm theo đúng mẫu `write` đang có. Không đổi hành vi của tool khác.

### 8.1 Những chỗ phải sửa

| Hàm | Thay đổi |
|---|---|
| `KEY_ARG` | thêm `edit: "path"` |
| `argText` | `edit` hiện **đích thật** (`writeTarget(path, cwd)`) như `write`; nhờ vậy `formatToolStart`, `formatToolHead`, `formatAsk` tự đúng |
| `formatApprovalBlock` | nhánh `edit` khi `typeof a?.path === "string"` |
| `formatApproval` | nhánh `edit` tương tự, lề 4 cột |
| helper mới (ví dụ `editLines`) | sinh các dòng `-`/`+`; đặt trong `ui.ts`, không tạo file mới |

### 8.2 Quy tắc hiển thị

- Dòng đầu: `edit <đích thật>` (block), hoặc `wrap(<đích thật>)` (approval). Đích ngoài `cwd` hiện đúng chuỗi `writeTarget` đang hiện cho `write`.
- Tối đa **3** dòng nguồn đầu của `old_string`, mỗi dòng bắt đầu bằng `- `; còn dư thì thêm một dòng `(-N more lines)`.
- Tối đa **3** dòng nguồn đầu của `new_string`, mỗi dòng bắt đầu bằng `+ `; còn dư thì thêm một dòng `(+N more lines)`.
- `N` = tổng số dòng nguồn − 3. Đếm dòng bằng `firstLines` sẵn có (newline cuối không tạo thêm dòng rỗng).
- `old_string === ""` → thay khối `-` bằng một dòng `- (empty: the tool will refuse)`.
- `new_string === ""` → thay khối `+` bằng một dòng `+ (deletes the matched text)`.
- Mỗi dòng đi qua `shortLine` (cắt dòng dài, `clean()` ký tự điều khiển) như dòng `+` của `write`.
- `old_string`/`new_string` không phải string → coi như rỗng khi hiển thị (tool sẽ từ chối ở bước 2–3).
- `path` không phải string (hoặc JSON hỏng) → rơi về nhánh mặc định (tham số thô cắt 500), như mọi tool.
- Không có hàng `[a]lways` (`alwaysable: false`).

### 8.3 Ví dụ

Model gọi `edit` với `path: "src/app.ts"`, `old_string` 5 dòng, `new_string` 1 dòng. Khối duyệt trong vùng cuộn:

```
edit src/app.ts
  - function old() {
  -   const a = 1;
  -   const b = 2;
  (-2 more lines)
  + function neu() { return 3; }
```

Câu hỏi: `Allow edit: src/app.ts?  [y]es [n]o`

Xoá một đoạn (`new_string: ""`):

```
edit src/app.ts
  - // TODO remove
  + (deletes the matched text)
```

`innocent/x` với `innocent` là link tới `.git/hooks` → dòng đầu là `edit .git/hooks/x`, không phải `edit innocent/x`.

---

## 9. Các file khác

| File | Sửa gì, nguyên văn ý |
|---|---|
| `src/tools/index.ts` | `import { edit } from "./edit.ts"`; `tools = [read, edit, write, shell, search]` (thứ tự này) |
| `src/system.md` | Trong danh sách tool, ngay sau dòng `read`: `` - `edit`: replace one exact, unique piece of text in an existing file. Prefer it over `write` for changes to existing files. `` Dòng `The user approves \`write\` and \`shell\` calls` → `` `write`, `edit` and `shell` ``. Không đổi dòng khác (PR #11 không đụng file này, đã kiểm tra) |
| `README.md` | Chỗ liệt kê tool: 4 → 5, thêm `edit` |
| `docs/architecture.md` §3 | Hàng `edit` trong bảng tool khớp §6–§7 (thêm ý đọc bytes + `TextDecoder` nghiêm ngặt, `not a file`, `not a UTF-8 text file`); câu "tool mới cần đọc/ghi file phải đi qua `resolveIn`" giữ nguyên |
| `docs/architecture.md` §7c | Đầu khối và approval: thêm `edit` → `edit <đích thật>` + `-`/`+` như §8 |
| `docs/roadmap.md` | Bước 1, ngay sau dòng `tools/`: `- [x] tools/edit.ts: thay đúng một chỗ (khớp chính xác, duy nhất)` |
| `test/edit.test.ts` | **Không sửa.** Coordinator test, đã có sẵn trên `feat/edit-base` |
| `test/tools.test.ts` | **Không sửa.** Coordinator đã sửa (5 tool, `dangerous`/`alwaysable` của `edit`) |
| test riêng của implementer (tuỳ chọn) | Đặt trong `test/edit-impl.test.ts` |

## 10. Quy trình cho implementer

1. Làm trên branch được giao (`feat/edit-a` hoặc `feat/edit-b`), trong worktree của mình. Lúc bắt đầu, `test/edit.test.ts` và `test/tools.test.ts` đỏ vì chưa có tool `edit`: đó là điểm xuất phát.
2. Làm theo thứ tự: `edit.ts` → `index.ts` → `ui.ts` → `system.md` / README / architecture / roadmap.
3. Sau mỗi bước: `bun test` và `bun run typecheck`. Test cũ (ngoài hai file trên) không được đỏ.
4. Chạy tay một lần: `harness` trong một thư mục tạm, bảo model sửa một dòng, và xem khối duyệt hiện đúng như §8.3.
5. Commit theo slice (`feat(tools): …`, `feat(ui): …`, `docs: …`), hoặc gộp một commit nếu nhỏ. Kết thúc commit message bằng dòng `Co-Authored-By` theo hướng dẫn hiện hành.
6. Push branch, mở PR về `main` với tiêu đề `feat(tools): edit tool [agent A]` hoặc `[agent B]`, rồi báo coordinator. Owner chạy `/simplify` và `/code-review`.
7. Thấy plan, test hay finding nào sai thì **nói với coordinator**, không lặng lẽ làm khác. Không tự sửa hay xoá coordinator test.

## 11. Test plan (coordinator viết, hộp đen)

Coordinator viết `test/edit.test.ts` chỉ từ §6–§8, không đọc `src/tools/edit.ts`. Test chỉ đi qua registry `tools` và các hàm export của `ui.ts`. Mỗi test dùng một thư mục tạm riêng; mọi test lỗi đều so **file không đổi từng byte** (so `bytes()` trước và sau).

- **L1 hợp đồng cơ bản:** có trong registry đúng thứ tự; schema 3 tham số string và đủ `required`; `dangerous === true`, `alwaysable === false`; thay một chỗ một dòng; thay một khối nhiều dòng; kết quả `edited <path>`.
- **L2 định dạng:** file CRLF khớp đúng byte và giữ `\r\n` ở phần còn lại; `old_string` dùng `\n` trên file CRLF thì không khớp; file có BOM giữ BOM; unicode, emoji, tiếng Việt có dấu; `$&`, `$1`, `$$`, `` $` `` trong `new_string` là chữ; giữ và không thêm newline cuối; file không có newline cuối; `new_string` thêm hoặc bớt dòng.
- **L3 lỗi:** từng dòng bảng §7 với chuỗi nguyên văn; thứ tự §6.2 (ví dụ `old_string` rỗng + file không có → lỗi rỗng; giống nhau + ngoài `cwd` → lỗi giống nhau); chồng lấn `aa` trong `aaa`; hai lần khớp cách xa nhau; sai hoa thường; link trỏ ra ngoài `cwd`; đích là thư mục; `a.txt/b`; byte không phải UTF-8; file rỗng.
- **L4 thực tế:** nhiều lần sửa liên tiếp trên một file; `write` rồi `edit`; xoá bằng `new_string` rỗng; `old_string` là cả file; khớp ở byte đầu và byte cuối; file 200 KB chỉ đổi đúng đoạn khớp; `path` dạng `./x` và `sub/../x`; link nội bộ ghi vào đích và giữ link; approval với đích thật qua link, số dòng ẩn đúng, dòng xoá, dòng `old_string` rỗng, `path` không phải string, không có `[a]lways`.

### Mutant dự kiến (rút từ spec và hành vi model thật, không từ code)

| # | Mutant | Test dự kiến bắt |
|---|---|---|
| 1 | `String.replace` thay cho `slice` | L2 `$&` |
| 2 | Thay mọi lần khớp thay vì đòi duy nhất | L3 hai lần khớp |
| 3 | Tìm lần hai từ `i + old.length` (bỏ chồng lấn) | L3 `aa`/`aaa` |
| 4 | Bỏ kiểm tra `old_string` rỗng | L3 rỗng |
| 5 | Bỏ kiểm tra giống nhau | L3 giống nhau |
| 6 | Chuẩn hoá `\r\n` trước khi khớp | L2 CRLF |
| 7 | Không phân biệt hoa thường / `trim()` | L3 hoa thường |
| 8 | Ghi file trước khi kiểm tra khớp | L3 so bytes không đổi |
| 9 | `resolve` thay cho `resolveIn` | L3 link ra ngoài |
| 10 | Tạo file khi không tồn tại | L3 not found |
| 11 | Đọc bằng `.text()` | L2 BOM, L3 UTF-8 |
| 12 | `exists()` thay cho `stat` | L3 thư mục |
| 13 | Thêm hoặc bỏ newline cuối | L2 newline cuối |
| 14 | Đổi thứ tự kiểm tra | L3 thứ tự |
| 15 | `alwaysable: true` / `dangerous: false` | L1 khai báo |
| 16 | Approval hiện chuỗi model gửi | L4 link |
| 17 | Approval không ẩn dòng hoặc sai số đếm | L4 số dòng ẩn |
| 18 | Lỗi in nội dung `old_string` | L3 nguyên văn |

## 12. Quyết định đã chốt

| # | Câu hỏi | Chốt |
|---|---|---|
| 1 | `old_string === new_string` | Lỗi |
| 2 | Khớp chồng lấn | Tính là nhiều lần, lỗi |
| 3 | Trần kích thước | Không ở V1 (như `write`/`read`) |
| 4 | Chuỗi trả về | `edited <path>` |
| 5 | CRLF | Chỉ khớp chính xác |
| 6 | Đọc trước khi sửa | Chỉ nhắc trong prompt |
| 7 | Xung đột với PR #11 | Không |
| 8 | Đích là thư mục / không phải file thường | `not a file: <path>` |
| 9 | BOM và byte không phải UTF-8 | Giữ BOM; byte hỏng → `not a UTF-8 text file: <path>` |

Mục 9 là bổ sung khi viết bản chi tiết: nó cần để giữ đúng lời hứa "giữ từng byte" mà owner đã duyệt ở mục 5.

## 13. Bằng chứng và merge

- `bun test` ×3, `bun run typecheck`, log CI của head commit, screenshot test + CI.
- Pass/fail + duration từng level, mutation score, bảng từng mutant với test đã bắt nó.
- Publish artifact bằng chứng, rồi coordinator merge PR được chọn (`gh pr merge <n> --squash`).
- **Đang chặn:** GitHub Actions bị chặn vì billing từ 2026-11-23. Chưa có CI xanh thì không merge.

## 14. Rủi ro đã biết

- Model hay bỏ `\r` khi gửi chuỗi → không khớp trên file CRLF. Chấp nhận; lỗi đã nhắc "line endings included".
- File rất lớn được đọc cả vào bộ nhớ. Chấp nhận như `write`.
- File đổi giữa lúc đọc và ghi (TOCTOU), hoặc link đổi hướng giữa lúc duyệt và lúc chạy. Chấp nhận như `write` (architecture §3 đã ghi).
- File không phải UTF-8 (Latin-1, UTF-16) không sửa được bằng `edit`. Model dùng `write` hoặc `shell`.

## 15. Thử nghiệm so sánh hai agent

| | Agent A | Agent B |
|---|---|---|
| Branch | `feat/edit-a` | `feat/edit-b` |
| Worktree | `../agent-sdk-edit-a` | `../agent-sdk-edit-b` |
| Gốc | `feat/edit-base` | `feat/edit-base` |

Luật chung cho cả hai:

- Cùng prompt giao việc, cùng plan, cùng coordinator test. Không agent nào thấy code của agent kia, của `feat/edit-tool` hay bộ test ẩn.
- Coordinator giữ một **bộ test ẩn** (ngoài mọi repo), chạy trên cả hai bản sau khi nộp bằng `HARNESS_ROOT=<worktree> bun test <file>`.
- Owner review cả hai PR theo luật thường (tối đa 3 vòng mỗi PR).

Chấm điểm:

| Tiêu chí | Đo bằng |
|---|---|
| Đúng spec | Coordinator test xanh ở lần nộp đầu; số lần phải sửa |
| Hiểu spec | Số test ẩn pass |
| Chất lượng code | Số finding `/simplify` và `/code-review`; số vòng review |
| Độ sạch | Kích thước diff; làm thừa ngoài §5; có đụng coordinator test không |
| Chi phí | Thời gian, token (nếu đo được) |
| Cách làm việc | Có báo lại khi thấy plan/test sai không |

Bản thắng được merge; bản còn lại đóng PR, không merge. Kết quả so sánh nằm trong artifact bằng chứng.
