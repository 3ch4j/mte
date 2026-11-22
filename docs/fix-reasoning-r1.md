# Fix sau review vòng 1: PR reasoning (`/thinking`)

> Nguồn: `docs/review-reasoning-r1.md` (review commit `ad7a87c`, vòng 1/3).
> Spec: `docs/plan-reasoning.md`, đã cập nhật theo quyết định của owner ngày 2026-11-23 (§7.4, §7.5, §9, §11).
> Người sửa: implementer trên `feat/reasoning-effort`. Coordinator viết fixture black-box cho mọi mục **important** trước khi implementer sửa.
> Vòng 2 chỉ review diff của lần sửa này (CLAUDE.md, Feature workflow, mục 4).

## 0. Quyết định của owner (2026-11-23)

| Mục | Câu chữ cũ | Câu chữ đã chốt |
|---|---|---|
| A1 (§7.5) | `reasoning.text` → `text` nếu có, ngược lại `signature` | `text` nếu là chuỗi **không rỗng**, ngược lại `signature`. Bám theo SDK OpenRouter. Chuỗi rỗng không bao giờ làm key, ở mọi type. |
| A2 (§7.5) | Bỏ string khi đã có `reasoning_details` (kể cả `[]`) mà sanitize hết | Chỉ bỏ `reasoning` khi mảng gốc **không rỗng** và sanitize lọc hết. Với `[]` gốc thì giữ mọi string. `reasoning_content` không bao giờ bị bỏ. |
| C1 (§7.4) | Placeholder khi `format=deepseek`, level khác `none` | Giữ nguyên câu đó và ghi rõ **bao gồm `default`/unset**. |

Hệ quả của A1: hai block khác signature mà cùng text **không rỗng** vẫn bị gộp, đúng như SDK làm. Đây là hành vi đã chấp nhận, không phải bug.

---

## 1. Danh sách bug và hướng sửa

### Nhóm A: Replay sanitize OpenRouter (`src/reasoning.ts`)

**A1. Dedupe theo `text: ""` làm mất block đã ký** (important)
- Chỗ: `src/reasoning.ts:88-90` (`canonicalKey`).
- Lỗi: `text: ""` (Claude ẩn thinking) và `summary: ""` vẫn được dùng làm key. Vì vậy các block của những lượt sau bị gộp vào block của lượt đầu.
- Sửa: dùng helper `str(v)`, chỉ trả về chuỗi khi chuỗi đó không rỗng:
  ```ts
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const id =
    d.type === "reasoning.summary" ? str(d.summary)
    : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : String(d.id))
    : d.type === "reasoning.text" ? (str(d.text) ?? str(d.signature))   // bám SDK: text trước
    : undefined;
  return id === undefined ? undefined : JSON.stringify([d.type, id]);    // sửa luôn A3
  ```
  Lưu ý: đoạn code trong review r1 (D4) đặt `signature` trước. Đoạn đó **đã bị thay** bằng thứ tự ở trên.

**A2. `reasoning_details: []` gốc vẫn kéo theo xoá string** (important)
- Chỗ: `src/reasoning.ts:117-122`.
- Lỗi: code xoá `reasoning` và `reasoning_content` mỗi khi `cleaned` rỗng, kể cả khi mảng gốc vốn đã là `[]`.
- Sửa:
  ```ts
  // An unsigned string would replay as an unsigned thinking block (Claude 400) once
  // its signed details were all filtered out. A router-sent [] filtered nothing.
  if (m.reasoning_details.length && !cleaned.length) delete out.reasoning;
  ```
  Không còn dòng `delete out.reasoning_content`. Comment cũ ở dòng 117-118 nêu lý do ngược với thực tế, nên thay bằng comment trên.

**A3. Key dạng chuỗi có prefix bị đụng nhau** (nit)
- Chỗ: `src/reasoning.ts:89-90`.
- Sửa: key là `JSON.stringify([d.type, id])`. Đã gộp vào đoạn sửa A1.

### Nhóm B: Merge stream

**B1. Encrypted cùng `id` nhưng không có `data` bị push thành detail mới; summary và encrypted không điền `id`/`format`** (important)
- Chỗ: `src/reasoning.ts:44-64` (`mergeReasoningDetails`).
- Sửa: tách việc "fragment có nối tiếp block cuối không" ra khỏi việc "nối field nào", rồi dùng một bảng chung cho mọi type:
  ```ts
  const BODY: Record<string, string> = { "reasoning.text": "text", "reasoning.summary": "summary", "reasoning.encrypted": "data" };
  function continues(last: Detail | undefined, frag: Detail): last is Detail {
    if (!last || last.type !== frag.type) return false;
    if (frag.type === "reasoning.text") return absent(last.signature);
    if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id;
    return frag.type === "reasoning.summary";
  }
  // vòng lặp
  const key = BODY[String(frag.type)];
  if (!key || !continues(last, frag)) { acc.push(frag); continue; }
  if (typeof frag[key] === "string") last[key] = (typeof last[key] === "string" ? last[key] : "") + frag[key];
  for (const k of ["signature", "format", "id"]) fill(last, frag, k);
  ```
  Bản này thay cả ba nhánh copy-paste (D4).

**B2. `extra_content` bị fragment sau ghi đè** (important)
- Chỗ: `src/provider.ts:179-180`.
- Sửa: export `isObj` từ `reasoning.ts`, rồi viết:
  ```ts
  if (isObj(t.extra_content)) call.extra_content ??= t.extra_content; // first value wins (Gemini 3+ thought signature)
  ```
  `isObj` phải loại mảng.

### Nhóm C: DeepSeek placeholder

**C1. Level `default`/unset không chèn `reasoning_content: " "`** (important)
- Chỗ: `src/provider.ts:87`.
- Sửa: điều kiện mới là `format === "deepseek" && hasTools && level !== "none"`, viết bên trong `outboundMessages` (xem D1). Sửa README: placeholder được chèn ở mọi level trừ `none`.

### Nhóm D: Làm gọn code (không đổi hành vi, ngoài các bug ở trên)

| # | Chỗ | Việc |
|---|---|---|
| D1 | `src/provider.ts:85-90` | Bỏ cast `as unknown as AssistantMessage[]` và bỏ `thinkingOn`. Thêm `outboundMessages(messages, format, level, hasTools)` vào `reasoning.ts`; provider gọi hàm này trong một dòng. |
| D2 | `src/provider.ts:125-126, 169-172, 199, 208` | Bỏ `sawDetails`. Khai báo `let details: Detail[] \| undefined`, merge vào `(details ??= [])` và emit `...(details && { reasoning_details: renumberDetails(details) })`. |
| D3 | `src/index.ts:51-60, 69, 511-528` | Export `EFFORTS` và `isEffort` từ `reasoning.ts`. Trong `loadConfig`, để type guard tự narrow và bỏ `as Format`. Handler `/thinking` gộp ba lần `print` trạng thái thành một. Giữ nguyên từng chữ của các thông báo lỗi. |
| D4 | `src/reasoning.ts:38-64, 87-92` | Merge dùng bảng như B1 và `canonicalKey` như A1. |

Đoạn code đầy đủ của D1-D3 nằm trong `docs/review-reasoning-r1.md`, nhóm D.

### Nhóm E: Test (coordinator)

Coordinator viết suite black-box `test/reasoning.coordinator.test.ts` từ plan, chia các level L1-L4. Suite phải có:
- Fixture cho A1, A2, B1, B2, C1. Bảng ở §2 ghi rõ fixture nào cho bug nào.
- Test handler `/thinking`, gồm: các chuỗi in ra; giá trị `hgih` bị từ chối và level cũ được giữ; `clean()` cho giá trị bị từ chối; lệnh chạy được khi đang busy.
- Fake router trả 400 khi thiếu echo hoặc signature bị đổi. Agent chạy tool loop thật (DeepSeek đủ 4 request) và mọi lượt phải được echo.
- Hai test cũ cần thay: test `content:null` ở `test/reasoning.test.ts:409` (test này không gọi `agent.ts`) và test abort ở `:486` (abort lúc 1ms nên rơi vào lúc fetch, chưa tới reasoning). Test abort mới phải abort sau khi đã nhận được ít nhất một chunk reasoning.

### Nhóm F: Docs và comment

- `src/ui.ts:28-30`: thêm `/thinking` vào comment.
- `docs/architecture.md:474`: đổi "Hai lệnh" thành "Ba lệnh".
- `docs/architecture.md:61`: chuyển invariant về pruning sang §6 Context.
- `docs/architecture.md:63` và `CLAUDE.md:17`: ghi ngoại lệ reasoning vào luật "phần chung mọi router hiểu" (G2).
- `src/reasoning.ts:117-118`: comment mới như ở A2.

### Nhóm G: Quy ước CLAUDE.md (owner quyết, không phải code)

- **G1 (đã xong 2026-11-23):** owner chọn rebase riêng reasoning lên `main`, không chờ nhánh web. Nhánh giờ chỉ có 4 commit reasoning (`9ab2db7`, `d297547`, `dcacd40`, `0c8f6a4`). Nhánh web (`e8f92c9`, `f8fbfad`) đi PR riêng từ `main`; `b02ad5a` (system prompt tĩnh) chờ owner chọn so với PR #11.
- **G2:** cập nhật luật trong CLAUDE.md và architecture §1 (nằm chung với F).
- **G3 (đã xong 2026-11-23):** owner chấp nhận 2b là ngoại lệ thứ tự; đã ghi dưới tiêu đề Bước 2b trong `docs/roadmap.md`. PR chỉ merge sau hand-test §10; chưa làm Bước 3 khi Bước 2 chưa tick đủ.
- **G4:** sign-off được ghi ở dòng trạng thái của `plan-reasoning.md` (đã ghi trong commit này).

---

## 2. Mục tiêu hoàn thành: khi nào một bug được coi là hết

Mỗi bug **important** chỉ được đóng khi đủ cả ba điều kiện:
1. Fixture tương ứng trong bảng dưới **fail trên `d297547`** (bản rebase của `ad7a87c`) và **pass sau khi sửa**.
2. Mutant tương ứng (đưa bug trở lại) bị chính fixture đó bắt.
3. Toàn bộ test cũ vẫn pass mà không phải sửa expected value. Nếu bắt buộc phải sửa expected value, coordinator và implementer phải đồng ý và ghi lý do trong PR.

| Bug | Fixture (input → kết quả phải có) | Mutant phải bị bắt |
|---|---|---|
| A1 | OpenRouter: lượt 1 `[{type:text, text:"", signature:"S1"}]`, lượt 2 `[{type:text, text:"", signature:"S2"}]` → sau sanitize **mỗi lượt còn đúng block của nó**. Thêm: hai lượt cùng `text:"abc"` khác signature → chỉ còn lượt đầu (pin hành vi SDK). Thêm: `summary:""` → bị bỏ. | Key dùng `text` kể cả khi là `""`; đặt `signature` trước `text`. |
| A2 | `{reasoning:"r", reasoning_content:"rc", reasoning_details:[]}` → giữ nguyên cả hai string và `[]`. `{reasoning:"r", reasoning_content:"rc", reasoning_details:[unsigned claude text]}` → bỏ `reasoning`, **giữ** `reasoning_content`, còn `[]`. | Xoá string khi `[]` gốc; xoá `reasoning_content`; không xoá `reasoning` khi đã lọc hết. |
| A3 | Lượt 1 `[{text:"sig:X", signature:"Q"}]`, lượt 2 `[{signature:"X"}]` (Anthropic) → cả hai còn. | Key dạng `prefix:value`. |
| B1 | Stream `[{encrypted, id:"e1", data:"AAA"}]` rồi `[{encrypted, id:"e1", format:"anthropic-claude-v1"}]` → **1** detail `{data:"AAA", format:"anthropic-claude-v1", index:0}`. Summary: chunk sau mang `id` → được điền vào. | Push khi fragment không có `data`; không `fill` `id`/`format` cho summary hoặc encrypted. |
| B2 | Một tool call trải qua hai chunk: chunk đầu `extra_content:{google:{thought_signature:"ts"}}`, chunk sau `extra_content:{}` → `done.message` và request kế tiếp mang `ts`. Một chunk `extra_content:[]` → không được gán. | Gán đè (`=`); chấp nhận mảng. |
| C1 | `format=deepseek`, level `default` và level unset, có `tools`, history có message `tool_calls` thiếu `reasoning_content` → body gửi đi có `reasoning_content:" "`. Level `none` → không chèn. Không có `tools` → không chèn. | `thinkingOn` loại `default`; chèn khi `none`; chèn khi không có tools. |

**PR được coi là sạch lỗi của vòng 1 khi đủ cả các điều kiện sau:**
- [ ] Mọi fixture ở bảng trên nằm trong suite coordinator và đều pass.
- [ ] Mutation score bằng 100% trên các mutant ở bảng trên và các mutant trong plan §9. Mutant nào sống sót thì phải thêm test rồi chạy lại.
- [ ] `bun test` pass 3 lần liên tiếp, `bun run typecheck` sạch, CI xanh trên head commit.
- [ ] Nhóm D đã xong: không còn `as unknown as`, `sawDetails`, `thinkingOn`, và không còn allowlist effort thứ hai trong `index.ts`.
- [ ] Nhóm F đã xong. (G1 và G3 owner đã quyết.)
- [ ] Hand-test §10 với router thật, ít nhất gồm: OpenRouter + Claude, một tool round với thinking ẩn (A1); DeepSeek direct, chuỗi `/thinking none` → tool → `/thinking default` → tool (C1); DeepSeek qua OpenRouter + tool round (A2). Không request nào được trả 400.
- [ ] Review vòng 2, chỉ trên diff mới, không còn finding mức important. Nếu vẫn còn lỗi sau vòng 3, dừng lại và báo owner (không có vòng 4).
- [ ] Có artifact pass evidence theo CLAUDE.md, sau đó owner approve trên head commit.

## 3. Thứ tự làm

1. Coordinator viết fixture §2 vào suite black-box và xác nhận chúng **fail** trên `d297547`.
2. Implementer sửa A1, A3, B1 và D4 trong `reasoning.ts` (merge dùng bảng và `canonicalKey`), rồi sửa A2.
3. Implementer sửa B2, C1, D1 và D2 trong `provider.ts`, D3 trong `index.ts`.
4. Implementer sửa F (docs và comment).
5. Chạy hand-test, rồi review vòng 2.
