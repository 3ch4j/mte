# Review vòng 1: PR reasoning (`/thinking`)

> Phạm vi: commit `ad7a87c` (`feat(reasoning): /thinking levels + reasoning round-trip in history`; sau rebase lên `main` là `d297547`), so với `feat/append-tool-web-access`; spec đối chiếu là `docs/plan-reasoning.md` (commit `53266c3`).
> File được review: `src/reasoning.ts`, `src/provider.ts`, `src/index.ts`, `src/ui.ts`, `test/reasoning.test.ts`, docs (`.env.example`, `README.md`, `docs/architecture.md`, `docs/roadmap.md`, `docs/plan-reasoning.md`).
> Trạng thái lúc review: `bun test test/reasoning.test.ts` 49 pass, `bun run typecheck` sạch.
> Đây là vòng 1/3 (CLAUDE.md, Feature workflow, mục 3). Vòng 2 chỉ review diff mới sau vòng này và không báo lại các mục ở đây.

## Tóm tắt

| # | Nhóm | Mức | Chỗ | Một dòng |
|---|---|---|---|---|
| A1 | Replay sanitize OpenRouter | important | `src/reasoning.ts:90` | Dedupe `reasoning.text` theo `text` làm mất block đã ký khác nhau mà trùng text (nhất là `text: ""`) |
| A2 | Replay sanitize OpenRouter | important | `src/reasoning.ts:119-122` | `reasoning_details: []` mà router gửi sẵn vẫn kéo theo việc xoá `reasoning`/`reasoning_content` |
| A3 | Replay sanitize OpenRouter | nit | `src/reasoning.ts:89-90` | Key dạng chuỗi có prefix nên đụng nhau (`text:sig:X` = text `"sig:X"`) |
| B1 | Merge stream | important | `src/reasoning.ts:57-61`, `52-56` | Fragment encrypted cùng `id` mà không có `data` bị push thành detail thứ hai; summary/encrypted không điền `id`/`format` |
| B2 | Merge stream | important | `src/provider.ts:180` | `extra_content` bị fragment sau ghi đè (kể cả `{}`/mảng), trái comment và §7.2 |
| C1 | DeepSeek placeholder | important | `src/provider.ts:87` | Level `default` không chèn placeholder, nhưng spec ghi "level khác `none`" |
| D1-D4 | Làm gọn code | nit | `provider.ts`, `index.ts`, `reasoning.ts` | Cast sai kiểu, logic level lặp, 3 nhánh print trùng nhau, merge copy-paste |
| E1 | Test | nit | `test/reasoning.test.ts` | Thiếu test cho handler `/thinking` ở `index.ts`, fake router không trả 400, có test chỉ tự kiểm chính nó |
| F1 | Docs/comment cũ | nit | `ui.ts:28`, `architecture.md:61,63,474`, `reasoning.ts:117` | Comment/docs chưa cập nhật hoặc nói ngược |
| G1-G4 | Quy ước CLAUDE.md | nit | nhánh, `provider.ts:97`, `roadmap.md`, `plan-reasoning.md:3` | Nhánh không tách từ `main`; luật "phần chung"; thứ tự roadmap; sign-off |

Các mục A2, C1 (và thứ tự key ở A1) là chỗ code làm **đúng một cách đọc của spec** nhưng có ca hỏng thật: cần owner chốt lại câu chữ trong plan trước khi sửa (CLAUDE.md: không vá khi spec chưa đồng ý).

---

## Nhóm A: Replay sanitize OpenRouter (`sanitizeReasoningForReplay` / `canonicalKey`)

### A1. Dedupe theo `text` xoá cả những thinking block đã ký nhưng là block khác — important

- **Chỗ**: `src/reasoning.ts:90`
  ```ts
  if (d.type === "reasoning.text") return typeof d.text === "string" ? `text:${d.text}` : typeof d.signature === "string" ? `text:sig:${d.signature}` : undefined;
  ```
- **Lỗi**: key ưu tiên `text`, kể cả khi `text` là `""`. Hai block khác nhau (signature khác nhau) mà cùng text sẽ cùng key, nên block sau bị bỏ khỏi replay. Claude ở chế độ ẩn thinking trả `text: ""` + `signature` cho mọi lượt, nên mọi lượt sau lượt đầu đều mất block của mình. `reasoning.summary` có `summary: ""` (dòng 88) cũng bị gộp như vậy.
- **Kịch bản** (đã chạy thử): history có `[{text:"",signature:"S1"}]` rồi `[{text:"",signature:"S2"}]`, sanitize ra `[[S1], []]`. Lượt tool đang chạy bị thiếu thinking block đã ký, Anthropic qua OpenRouter trả 400 ở request kế tiếp.
- **Hướng sửa**: lấy `signature` làm key trước nếu có (mỗi block có signature riêng, và bản lặp thật thì có cùng signature), sau đó mới tới `text` **không rỗng**. Chuỗi rỗng không bao giờ được làm key. Plan §7.5 đang ghi "`text` nếu có, ngược lại `signature`", nên cần owner đồng ý đổi câu đó (hoặc ít nhất định nghĩa "có" là không rỗng). Thêm fixture: hai lượt cùng `text: ""`, signature khác nhau, sau sanitize phải còn cả hai.

### A2. `reasoning_details: []` từ router vẫn xoá chuỗi reasoning — important (spec tự mâu thuẫn)

- **Chỗ**: `src/reasoning.ts:119-122`
  ```ts
  if (!cleaned.length) {
    delete out.reasoning;
    delete out.reasoning_content;
  }
  ```
- **Lỗi**: luật này xoá chuỗi cả khi mảng **vốn đã rỗng từ stream**, tức là không có detail nào bị lọc, nên chẳng có gì đang "che bóng" cho chuỗi. Plan §7.2 nói DeepSeek V4 thinking trả `[]` và cần echo lại. Nếu đi qua OpenRouter (`REASONING_FORMAT=openrouter`), lượt đó bị mất `reasoning`, mà DeepSeek thinking + `tools` thì cần reasoning của lượt trước. Ngoài ra §7.5 kết thúc bằng "DeepSeek `reasoning_content` theo policy §7.4, không áp luật này", nhưng code vẫn xoá `reasoning_content`.
- **Kịch bản** (đã chạy thử): `{reasoning_content:"rc", reasoning_details:[]}` sau sanitize chỉ còn `{reasoning_details:[]}`.
- **Hướng sửa**: chỉ xoá chuỗi khi mảng gốc **khác rỗng** mà sanitize lọc hết: `if (m.reasoning_details.length && !cleaned.length)`. Giữ `reasoning_content` theo đúng câu cuối của §7.5. Vì §7.5 ghi "(kể cả `[]`)", cần owner chốt câu nào thắng; hand-test DeepSeek qua OpenRouter + tool round để quyết.
- **Comment liên quan** (`reasoning.ts:117-118`): "or the route sees the reasoning twice" nói ngược. Khi details đã mất thì không có gì bị gửi hai lần; lý do thật là chuỗi chưa ký sẽ thành thinking block không chữ ký, và Claude trả 400. Sửa comment cùng lúc.

### A3. Key dạng chuỗi có prefix đụng nhau — nit

- **Chỗ**: `src/reasoning.ts:89-90`: `` `text:${text}` `` và `` `text:sig:${signature}` `` dùng chung một không gian key.
- **Kịch bản** (đã chạy thử): một detail có text `"sig:X"` và một detail khác chỉ có signature `"X"` cho cùng key, nên detail sau bị dedupe mất.
- **Hướng sửa**: `JSON.stringify([d.type, value])` làm key. Gộp với A1 thành một hàm ngắn (xem D4).

---

## Nhóm B: Merge stream (`mergeReasoningDetails`, `extra_content`)

### B1. Encrypted cùng `id` mà không có `data` bị push thành detail mới; summary/encrypted không điền `id`/`format` — important

- **Chỗ**: `src/reasoning.ts:59-61`
  ```ts
  const sameBlob = last?.type === "reasoning.encrypted" && !absent(frag.id) && last.id === frag.id;
  if (sameBlob && typeof frag.data === "string") last.data = ... + frag.data;
  else acc.push(frag);
  ```
  và `src/reasoning.ts:52-56` (summary chỉ `fill` mỗi `format`, không `fill` `id`).
- **Lỗi**: điều kiện "cùng blob" bị trộn với "có `data`". Một fragment cùng `id` chỉ mang `format`/`index` rơi vào `else` và bị push thành detail thứ hai, không có `data`. Plan §7.3 đòi "id/format: giữ giá trị đầu; nếu thiếu thì điền từ chunk sau" cho mọi loại, nhưng encrypted không điền gì và summary không điền `id`.
- **Kịch bản** (đã chạy thử): `[{encrypted,id:e1,data:AAA}]` rồi `[{encrypted,id:e1,format:"anthropic-claude-v1"}]` cho ra 2 detail (`index` 0 và 1). Như vậy không khớp với message non-streaming (đúng 1 blob có `format`). Với format `openai`/`deepseek` thì mảng này được echo thô, không qua dedupe.
- **Hướng sửa**: tách "fragment này có nối tiếp block cuối không" (`continues(last, frag)`) ra khỏi "nối field nào". Khi nối tiếp thì append field thân (`text`/`summary`/`data`) nếu là chuỗi, rồi `fill` `signature`/`format`/`id` cho mọi loại. Bản table-driven ở D4 sửa luôn lỗi này. Thêm fixture "encrypted cùng id, fragment sau chỉ có format".

### B2. `extra_content` bị fragment sau ghi đè — important

- **Chỗ**: `src/provider.ts:179-180`
  ```ts
  // Kept verbatim (Gemini 3+ thought signature): an existing value is never cleared by a later fragment.
  if (typeof t.extra_content === "object" && t.extra_content !== null) call.extra_content = t.extra_content;
  ```
- **Lỗi**: comment nói giá trị cũ không bao giờ bị xoá, nhưng code gán đè mỗi lần thấy object. Một fragment sau với `extra_content: {}` (hoặc chỉ có field khác) sẽ thay `{ google: { thought_signature } }`. Mảng cũng lọt qua vì `typeof [] === "object"`. Plan §7.2: "giữ nguyên… không xoá giá trị đã có".
- **Kịch bản**: router chia một tool call ra nhiều chunk và gắn `extra_content` vào chunk đầu, chunk sau gửi `extra_content: {}`. Request kế tiếp mất thought signature, Gemini 3+ trả 400.
- **Hướng sửa**: `call.extra_content ??= t.extra_content`, và loại mảng (`!Array.isArray(...)`, hoặc export `isObj` từ `reasoning.ts` rồi dùng). Thêm fixture hai chunk cho cùng một call.

---

## Nhóm C: Điều kiện chèn DeepSeek placeholder

### C1. Level `default` (unset) không chèn `reasoning_content: " "` — important (cần chốt spec)

- **Chỗ**: `src/provider.ts:87`
  ```ts
  const thinkingOn = format === "deepseek" && !!level && level !== "none" && level !== "default";
  ```
- **Lỗi**: plan §7.4 ghi điều kiện là "`format=deepseek`, level khác `none`", và L3 chỉ đòi "`/thinking none` → không chèn". Code loại thêm `default`. Nhưng `default` nghĩa là "không gửi field, model tự quyết", và `deepseek-reasoner` thì luôn suy nghĩ.
- **Kịch bản**: `REASONING_FORMAT=deepseek`, `MODEL=deepseek-reasoner`, `/thinking none`, chạy vài lượt tool (các lượt này không có `reasoning_content`), rồi `/thinking default`. Model vẫn thinking, các assistant message có `tool_calls` thiếu `reasoning_content`, không được chèn placeholder, DeepSeek trả 400. Ca zero-reasoning với level unset cũng hỏng theo cùng cách.
- **Hướng sửa**: chèn khi `format === "deepseek" && hasTools && level !== "none"` (đúng câu chữ spec). Nếu owner muốn giữ cách đọc hiện tại thì phải sửa §7.4 và README cho rõ "default = không chèn". Hand-test `deepseek-chat` + `default` để chắc `" "` không gây lỗi khi thinking tắt.

---

## Nhóm D: Làm gọn code (giữ nguyên hành vi, trừ khi ghi rõ)

Bản dưới đã được áp thử vào một bản sao của `src/`: `bun run typecheck` sạch, `bun test test/reasoning.test.ts test/provider.test.ts test/agent.test.ts` 157 pass. Bản này cũng chứa luôn sửa B1, B2, A1/A3 (key) và C1 (đánh dấu ở từng mục). Chưa áp A2 vì còn chờ owner chốt spec.

### D1. `provider.ts:85-90`: cast sai kiểu + logic level lặp lại

- `messages as unknown as AssistantMessage[]` (dòng 88) là kiểu sai: mảng còn có message `system`/`user`/`tool`. Hai hàm generic đã nhận được `Message[]` mà không cần cast.
- `thinkingOn` (dòng 87) lặp lại logic "level có hiệu lực" của `bodyFor`, và đặt tên như cờ chung trong khi chỉ là của DeepSeek.
- Hướng: đưa toàn bộ phần chuẩn bị history ra một hàm thuần trong `reasoning.ts`, provider chỉ còn một dòng:
  ```ts
  // reasoning.ts
  export function outboundMessages<M extends { role: string; tool_calls?: object[]; reasoning?: string; reasoning_content?: string; reasoning_details?: object[] }>(
    messages: M[], format: Format, level: Effort | undefined, hasTools: boolean,
  ): M[] {
    let out = format === "openrouter" ? sanitizeReasoningForReplay(messages) : messages;
    if (format === "deepseek" && hasTools && level !== "none") out = withDeepSeekPlaceholders(out); // C1: chờ chốt
    return out;
  }
  // provider.ts
  messages: outboundMessages(messages, format, level, tools.length > 0),
  ```
  (Nếu giữ cách đọc hiện tại của C1 thì thêm `&& !!level && level !== "default"` vào điều kiện.)

### D2. `provider.ts:125-126, 169-172, 199, 208`: cờ `sawDetails` thừa

- `let details` không bao giờ bị gán lại; `sawDetails` chỉ để phân biệt "chưa thấy mảng" với "mảng rỗng". `undefined` đã nói được điều đó:
  ```ts
  let details: Detail[] | undefined; // set once the stream SENDS the array, so [] is echoed
  if (Array.isArray(delta.reasoning_details)) mergeReasoningDetails((details ??= []), delta.reasoning_details);
  ...(details && { reasoning_details: renumberDetails(details) }),
  ```
  Bỏ được dòng 199 `if (sawDetails) renumberDetails(details);`.

### D3. `index.ts:51-60, 69, 511-528`: allowlist effort viết hai lần, cast `as Format`, ba nhánh print trùng nhau

- Thêm vào `reasoning.ts`: `export const EFFORTS: readonly Effort[] = ["default", ...LEVELS]` và `isEffort`. Sau đó:
  ```ts
  const reasoningFormat = env.REASONING_FORMAT?.trim().toLowerCase() || "openai";
  if (!isFormat(reasoningFormat)) throw new Error(`REASONING_FORMAT must be one of ${FORMATS.join(", ")} (got "${reasoningFormat}")`);
  const reasoningEffort = env.REASONING_EFFORT?.trim().toLowerCase() || "default";
  if (!isEffort(reasoningEffort)) throw new Error(`REASONING_EFFORT must be one of ${EFFORTS.join(", ")} (got "${reasoningEffort}")`);
  // return { ..., reasoningFormat, reasoningEffort }  — type guard đã narrow, bỏ được `as Format`
  ```
  Thông báo lỗi giữ đúng từng chữ như hiện tại.
- Handler `/thinking`: `m.args` đã là đúng một token `\S+` (`routeInput`), nên `.trim()` thừa. Ba nhánh in cùng một chuỗi trạng thái:
  ```ts
  case "thinking": { // session-only, like /model: the file is never rewritten and a bad argument keeps the old level
    const level = m.args.toLowerCase();
    if (isEffort(level)) cfg.reasoningEffort = level;
    else if (level) {
      print(`thinking: unknown level "${clean(m.args)}" (use ${EFFORTS.join("|")})\n`);
      break;
    }
    print(`thinking: ${cfg.reasoningFormat} · ${cfg.reasoningEffort === "default" ? "default (no field sent)" : cfg.reasoningEffort}\n`);
    break;
  }
  ```
  (Viết `if (level && !isEffort(level)) …; if (level) cfg.reasoningEffort = level` sẽ không typecheck được, vì TS không narrow qua `break`.)

### D4. `reasoning.ts:38-64, 87-92`: ba nhánh merge copy-paste, key dedupe dạng chuỗi

- Ba nhánh lặp cùng một mẫu `(typeof last.x === "string" ? last.x : "") + frag.x` và mỗi nhánh `fill` một bộ field khác nhau, nên mới sinh ra B1. Hướng table-driven (sửa luôn B1):
  ```ts
  const BODY: Record<string, string> = { "reasoning.text": "text", "reasoning.summary": "summary", "reasoning.encrypted": "data" };
  function continues(last: Detail | undefined, frag: Detail): last is Detail {
    if (!last || last.type !== frag.type) return false;
    if (frag.type === "reasoning.text") return absent(last.signature); // open until a signature closes it
    if (frag.type === "reasoning.encrypted") return !absent(frag.id) && last.id === frag.id; // same blob only
    return frag.type === "reasoning.summary";
  }
  // trong vòng lặp:
  const key = BODY[String(frag.type)];
  if (!key || !continues(last, frag)) { acc.push(frag); continue; } // new block, or unknown type untouched
  if (typeof frag[key] === "string") last[key] = (typeof last[key] === "string" ? last[key] : "") + frag[key];
  for (const k of ["signature", "format", "id"]) fill(last, frag, k);
  ```
- `canonicalKey` (sửa A1 + A3):
  ```ts
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const id =
    d.type === "reasoning.summary" ? str(d.summary)
    : d.type === "reasoning.encrypted" ? (absent(d.id) ? str(d.data) : String(d.id))
    : d.type === "reasoning.text" ? (str(d.signature) ?? str(d.text))
    : undefined;
  return id === undefined ? undefined : JSON.stringify([d.type, id]);
  ```

---

## Nhóm E: Test

### E1. Thiếu test theo test plan §9 — nit

- Handler `/thinking` ở `src/index.ts:511-528` chưa có test nào: chuỗi in ra, giữ level cũ khi gặp `hgih`, `clean()` cho giá trị bị từ chối, chạy được khi busy, block nhiều dòng không phải lệnh. `test/reasoning.test.ts:136-141` mới chỉ test `routeInput`, và chỉ với `running=false`.
- §9 đòi "Fake router phải enforce luật thật" (trả 400 khi thiếu echo hoặc signature bị đổi). Các test e2e hiện chỉ đọc `captured.body`; chưa có agent tool loop nào kiểm tra reasoning của **mọi** lượt được echo, hay DeepSeek đủ 4 request.
- `test/reasoning.test.ts:409-413` ("survives the agent's content:null branch shape") không gọi `agent.ts`; nó chỉ spread một object rồi kiểm tra chính object đó, nên không bắt được mutant nào.
- `test/reasoning.test.ts:486-502` abort sau 1ms, nên thường abort trước khi kết nối xong. Test này kiểm tra abort lúc fetch, không phải "abort giữa reasoning".
- Header file ghi đây là test của implementer, còn suite black-box của coordinator chưa có (CLAUDE.md, mục "Independent tests"). Cần suite đó trước khi làm evidence. Fixture mới từ A1, A2, B1, B2, C1 nên vào suite đó.

---

## Nhóm F: Docs / comment chưa cập nhật

### F1. — nit

- `src/ui.ts:28-30`: comment vẫn liệt kê `"/exit", "/model" or "/model <one token>"`, chưa có `/thinking`.
- `docs/architecture.md:474`: "Hai lệnh này chạy cả lúc đang có lượt" giờ là ba lệnh. Bullet `/thinking` ở dòng 476 có nói, nhưng câu ở 474 sai.
- `docs/architecture.md:61`: plan §7.4 ghi "Ghi invariant này vào architecture **§6**", nhưng invariant đang nằm ở §1. §6 (`Context`, dòng 219-233) là chỗ người làm pruning sẽ đọc, và ở đó chưa có invariant này.
- `docs/architecture.md:63`: câu "**Chỉ dùng phần chung** mà mọi router đều hiểu" ngay dưới các bullet reasoning, nên mâu thuẫn với chúng (xem G2).
- `src/reasoning.ts:117-118`: comment nói ngược lý do (xem A2).

---

## Nhóm G: Quy ước CLAUDE.md

### G1. Nhánh không tách từ `main` — nit

- Luật (`CLAUDE.md:33`): "**Branch**: every new feature starts on its own branch off `main`."
- `feat/reasoning-effort` nằm trên 6 commit chưa merge (và chưa push) của `feat/append-tool-web-access`/system prompt (`e8f92c9..53266c3`). `git diff origin/main...HEAD` ra 29 file, gồm cả `src/tools/web.ts` và `test/web.test.ts`. PR mở vào `main` sẽ kéo theo cả diff web, nên review và evidence bị trộn.
- Hướng: merge PR web trước rồi rebase `feat/reasoning-effort` lên `main`; hoặc mở PR này với base là `feat/append-tool-web-access` và ghi rõ trong PR.

### G2. Luật "chỉ phần chung mọi router hiểu" — nit

- Luật (`CLAUDE.md:17`): "Provider speaks only `/v1/chat/completions` with `stream: true`, and only the subset every router understands: …"
- `src/provider.ts:97` (`...bodyFor(format, level)`) thêm `reasoning_effort`/`thinking`/`reasoning`. `src/provider.ts:206-208` echo field của vendor vào mọi assistant message, **với mọi format, kể cả khi `REASONING_*` không đặt**. Một router stream `reasoning`/`reasoning_content` mà lại từ chối field đó ở input sẽ bắt đầu trả 400 từ lượt thứ hai, trong khi người dùng không bật gì.
- Plan đã chốt "Lớp 2 độc lập với `/thinking`", nên đây là sai lệch có chủ ý. Nhưng CLAUDE.md và `architecture.md:63` chưa được sửa. Hướng: cập nhật luật trong CLAUDE.md và architecture §1 (ghi ngoại lệ reasoning và lý do). Hoặc, nếu owner muốn, chỉ echo các field mà format đang chọn cần.

### G3. Thứ tự roadmap — nit

- Luật (`CLAUDE.md:7`): "Build in roadmap order: each step must run and be hand-testable before the next."
- `docs/roadmap.md` thêm "Bước 2b" và tick đủ cả ba ô, trong khi Bước 2 còn hai ô chưa tick (`buildSystem()` phần động, nạp `AGENTS.md`). Hand-test §10 cũng chưa có ("Bằng chứng: chưa có"). Hướng: owner xác nhận việc chen 2b là chấp nhận được; chỉ tick ô sau khi hand-test xong.

### G4. Sign-off của plan không được ghi lại — nit (cần xác nhận)

- Luật (`CLAUDE.md:24`): "No implementation starts until a written plan/spec is agreed… The owner signs off on it; only then does the implementer start coding."
- `docs/plan-reasoning.md:3` ở `53266c3` ghi "chờ sign-off cuối trước khi implement. Chưa sửa code." Commit implement `ad7a87c` tự đổi dòng đó thành "đã implement" mà không ghi sign-off ở đâu. Nếu owner đã duyệt trong chat thì ghi ngày/commit duyệt vào dòng trạng thái.

---

## Thứ tự sửa đề xuất

1. Owner chốt câu chữ spec cho A1 (thứ tự key), A2 (`[]` gốc), C1 (`default`), rồi coordinator thêm fixture vào suite black-box.
2. Sửa nhóm B + A3 + D4 cùng lúc trong `reasoning.ts`: một hàm merge table-driven và một `canonicalKey`.
3. D1/D2 (`provider.ts`) và D3 (`index.ts`, `EFFORTS`/`isEffort`): chỉ làm gọn, test hiện có vẫn phải pass nguyên.
4. F1 docs, rồi G1 (rebase/base PR) trước khi làm evidence.
