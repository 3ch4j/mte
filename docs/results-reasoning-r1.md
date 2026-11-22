# Kết quả fix review vòng 1: PR reasoning (`/thinking`)

> Ngày: 2026-11-23. Branch `feat/reasoning-effort`, base trước fix `6a9c064`. G1 đã chốt: rebase riêng reasoning
> lên `main`, nhánh không còn diff web.
> Review đích: `ad7a87c`. Sau rebase, mốc fixture black-box là `d297547` (bản rebased của `ad7a87c`).
> Nguồn: `docs/fix-reasoning-r1.md` (owner đã chốt A1/A2/C1), đối chiếu `docs/plan-reasoning.md`.
> Trạng thái: implementer đã xong code, docs và regression test. Chưa có suite black-box của coordinator,
> mutation score, hand-test §10, pass-evidence hay review vòng 2.

## 1. Tóm tắt bug đã sửa

| Bug | Mức | Cách sửa | Test bắt |
|---|---|---|---|
| A1 | important | `canonicalKey` dùng `text` khi là chuỗi **không rỗng**, ngược lại `signature`; chuỗi rỗng không bao giờ làm key, ở mọi type | `keeps each empty-text signed block in its own turn`; `dedupes two turns by text first…`; `drops a summary whose summary is the empty string` |
| A2 | important | Chỉ xoá `reasoning` khi mảng `reasoning_details` **gốc** khác rỗng và sanitize lọc hết. `reasoning_content` không bao giờ bị xoá. Mảng `[]` gốc giữ nguyên mọi string | `keeps both strings when the original reasoning_details was []`; `drops reasoning but never reasoning_content when all details were filtered` |
| A3 | nit | Key là `JSON.stringify([type, id])` thay cho chuỗi có prefix | `never confuses a text prefix with a signature` |
| B1 | important | Merge table-driven (`BODY` + `continues`): encrypted cùng `id` không có `data` vẫn nối tiếp; `signature`/`format`/`id` được fill cho mọi type | `an encrypted fragment with the same id but no data continues the blob…`; `a later summary fragment fills the id…` |
| B2 | important | `isObj(extra_content)` rồi `??=`; giá trị đầu thắng, mảng bị loại | `a split tool call keeps the first extra_content…`; `extra_content: [] is not an object…` |
| C1 | important | `outboundMessages`: placeholder DeepSeek khi `format === "deepseek" && hasTools && level !== "none"`, gồm cả `default`/unset | `DeepSeek placeholder covers default and unset effort…` |
| D1-D4 | nit | Bỏ `thinkingOn`, `sawDetails`, `as unknown as AssistantMessage[]`, `as Format`; thêm `outboundMessages`, `EFFORTS`, `isEffort`; handler `/thinking` gộp một lần in trạng thái | `isEffort accepts every allowlisted level…`; typecheck |
| F | nit | Comment `ui.ts`, `architecture.md` (Ba lệnh, invariant sang §6, ngoại lệ reasoning), `CLAUDE.md`, `README.md`, comment A2 trong `reasoning.ts` | — |

Không sửa expected value của bất kỳ test cũ nào.

## 2. File thay đổi

- `src/reasoning.ts`: `isObj` export; `EFFORTS`/`isEffort`; `mergeReasoningDetails` table-driven; `canonicalKey` mới; `sanitizeReasoningForReplay` theo A2; `outboundMessages`.
- `src/provider.ts`: dùng `outboundMessages`; `extra_content` first-wins; `details: Detail[] | undefined` thay `sawDetails`; emit `reasoning_details` qua `details &&`.
- `src/index.ts`: `loadConfig` narrow bằng type guard, bỏ `as Format`; handler `/thinking` dùng `isEffort`/`EFFORTS`.
- `src/ui.ts`: comment `routeInput` thêm `/thinking`.
- `README.md`: luật placeholder DeepSeek “mọi level trừ `none`”.
- `docs/architecture.md`: “Ba lệnh”; outbound rules mới; invariant pruning chuyển sang §6; ngoại lệ reasoning cho luật “phần chung”.
- `CLAUDE.md`: ngoại lệ reasoning cho luật provider subset.
- `test/reasoning.test.ts`: 12 regression test implementer-owned cho A1/A2/A3/B1/B2/C1 và `isEffort`.

## 3. Test mới

1. `isEffort accepts every allowlisted level plus default, and EFFORTS lists them all`
2. `an encrypted fragment with the same id but no data continues the blob and only fills its format`
3. `a later summary fragment fills the id the earlier one did not carry`
4. `DeepSeek placeholder covers default and unset effort, but never none and never a run without tools`
5. `OpenRouter replay sanitize keeps each empty-text signed block in its own turn`
6. `OpenRouter replay sanitize dedupes two turns by text first, as the SDK does, even with different signatures`
7. `OpenRouter replay sanitize drops a summary whose summary is the empty string`
8. `OpenRouter replay sanitize keeps both strings when the original reasoning_details was []`
9. `OpenRouter replay sanitize drops reasoning but never reasoning_content when all details were filtered`
10. `OpenRouter replay sanitize never confuses a text prefix with a signature`
11. `a split tool call keeps the first extra_content when a later fragment sends {}`
12. `extra_content: [] is not an object and is never attached to a tool call`

## 4. Bằng chứng chạy

`bun run typecheck`:

```text
$ bun check
✓ No type errors in 21 files [60.82ms]
```

`bun test` (toàn bộ suite), 3 lần liên tiếp:

| Lần | Pass | Skip | Fail | `expect()` | Thời gian |
|---|---|---|---|---|---|
| 1 | 621 | 1 | 0 | 192307 | 136.69s |
| 2 | 621 | 1 | 0 | 192307 | 136.47s |
| 3 | 621 | 1 | 0 | 192307 | 136.54s |

622 test trên 9 file mỗi lần.

Hand-test `/thinking` ở line mode (config `REASONING_FORMAT=deepseek`, `REASONING_EFFORT=low`, stdin là pipe,
mỗi dòng cách nhau 0.5s để không bị gộp thành một block):

```text
thinking: deepseek · low
thinking: deepseek · high
thinking: unknown level "hgih" (use default|none|minimal|low|medium|high|xhigh|max)
thinking: deepseek · none
thinking: deepseek · none
exit=0
```

Giá trị `hgih` bị từ chối và level cũ vẫn giữ; không có request model nào được gọi.

## 5. Kiểm tra tĩnh

- `sawDetails`, `thinkingOn`, `as Format` không còn trong `src`.
- `as unknown as AssistantMessage[]` không còn trong `provider.ts` (`src/term.ts` có `as unknown as` cũ, ngoài phạm vi).
- Không còn allowlist effort thứ hai trong `index.ts`: chỉ `EFFORTS`/`isEffort` từ `reasoning.ts`.
- Invariant pruning chỉ còn ở `docs/architecture.md` §6.
- `README.md` ghi placeholder ở “mọi level trừ `none` (kể cả `default`/chưa set)”.

## 6. Chưa xong / bàn giao

- **Coordinator:** suite black-box `test/reasoning.coordinator.test.ts`; xác nhận từng fixture §2 fail trên `d297547`
  (bản rebased của `ad7a87c`) và pass sau fix; mutation score 100% trên mutant của fix doc và plan §9.
- **Merge gate:** G1 đã chốt (rebase riêng reasoning lên `main`; nhánh không còn diff web). G3 đã ghi ở `6a9c064`:
  Bước 2b đã tick; PR chỉ merge sau hand-test §10.
- **Hand-test §10** với router thật: OpenRouter + Claude (A1), DeepSeek direct `/thinking none` → tool →
  `/thinking default` → tool (C1), DeepSeek qua OpenRouter + tool round (A2). Không request nào được trả 400.
- **Review vòng 2** chỉ trên diff mới; nếu còn important sau vòng 3 thì dừng và báo owner.
- **Pass-evidence artifact** theo CLAUDE.md, sau đó owner approve trên head commit.
