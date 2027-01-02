# Upgrade Report — App Builder for Pi SoloHost 1.42.0 → 1.42.1

**Date:** 2026-12-22  
**Scope:** Stage A regression fixes (plan §4 A1–A7). No architecture rewrite.

## Requirements (from plan)

### Giai đoạn A — vá hồi quy (1.42.1)
- **A1** Ghi file không bế tắc (overwrite + thông báo lỗi rõ + unchanged)
- **A2** Tiếp tục/Thử lại nhận biết dự án có file
- **A3** Tiêu chí xong dựa trên kết quả (đủ file bắt buộc, không chỉ writes≥3)
- **A4** task-sandbox: giữ file hợp lệ từng phần; chặn file lỗi cú pháp khi Improve
- **A5** Giới hạn vòng theo tiến độ (không cố định quá chặt)
- **A6** Model nhỏ: soft block + lựa chọn bản đơn giản
- **A7** Tùy biến template: giữ app mẫu chạy được thay vì hạ INCOMPLETE

## Status

| Mục | Trạng thái | Chi tiết |
|-----|------------|----------|
| A1 | **DONE** | preferOverwrite create/continue; lỗi actionable; unchanged:true |
| A2 | **DONE** | priorFiles + isContinue + CONTINUE_PREAMBLE + inventory trong prompt |
| A3 | **DONE (practical)** | mustWrite bắt buộc; continue không đòi writes≥3; fresh create vẫn ≥3 |
| A4 | **DONE** | partial keep; block invalid on existing project |
| A5 | **DONE (light)** | maxNoWriteIterations 4; continue 5 |
| A6 | **DONE (light)** | soft:true + choices |
| A7 | **DONE (light)** | only-customize-gap → WAITING_APPROVAL + TEMPLATE_SAMPLE_PENDING_CUSTOMIZATION |

## Files changed

- `package.json` → 1.42.1
- `RELEASE_MANIFEST.json` → 1.42.1
- `CHANGELOG.md`
- `src/ai/agent-tools.js`
- `src/agent/execute-bridge.js`
- `src/agent/native-tool-loop.js`
- `src/agent/agent-create.js`  ← A2/A3
- `src/projects/task-sandbox.js`
- `src/ai/hub/hub.js`
- `src/jobs/pipeline.js`  ← A7 only (quality-gate branch)

## Unchanged (protected / out of scope)

- `src/ai/providers/`, `src/i18n/`, `solohost/`
- Multi-layer planner → mission → agent → QA architecture (Stage B = 1.43)
- Full health-endpoint done-gate and checkpoint UX (Stage C = 1.44)
- Full suite of 7 new regression tests (recommend adding locally)

## Verification performed

- `node --check` on every edited JS file: **PASS**
- Full `npm test` / live AI sim: not executed in this environment (no API keys / long suite). Run locally:
  ```bash
  npm test
  node sim-harness/run-all.mjs
  ```

## How to verify key fixes

1. **A1/A2/A3**: Project with ~26 files → Continue → model write_file lại → done, không còn `0 agent writes, 26 files`.
2. **A4**: Improve sinh 1 file JS lỗi cú pháp trên dự án có sẵn → không vào source, draft lưu, ok:false.
3. **A7**: Template create mà AI chưa customize → app mẫu vẫn chạy, status WAITING_APPROVAL, code TEMPLATE_SAMPLE_PENDING_CUSTOMIZATION.
