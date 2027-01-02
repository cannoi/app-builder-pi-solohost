# CHUẨN HÓA v1.59.0 — Báo cáo

## Mục tiêu
Vòng lặp coding: model thấy app chạy → sửa → chứng minh → mới giữ thành quả. Không vá theo log.

## ĐÃ LÀM

### P1 — Mắt và tay (một phần)
- **CREATE** và **EDIT** profile dùng chung tool xác minh: `preview_status`, `preview_logs`, `preview_request` (+ read/write/run_command).
- `preview_request`: multipart (base64), headers, cookies, timeout rõ, `NO_RESPONSE` có cấu trúc; chỉ loopback 127.0.0.1 port preview.
- Browser signal: không còn phụ thuộc regex UI tiếng Anh; ưu tiên `hasWebUi` / có `index.html`.

### P3 — TaskOutcome (nền)
- Module mới `src/agent/task-outcome.js`: checks, errors[layer], promotedFiles, draftOnlyFiles, complete chỉ khi verified.

### P4 — Playbook gallery-upload (khởi đầu)
- `templates/domains/gallery-upload/` PLAYBOOK.md + playbook.json (skeleton expectations + acceptance).

### Tests
- `tests/v159-standardization.test.js` **7/7 PASS**

## CHƯA LÀM / NOT_TESTED

| Hạng mục | Status |
|----------|--------|
| P0 sandbox `ip` / simulation 12/12 trong Docker default | NOT_TESTED |
| P0 benchmark 10 app lỗi + 5 create + bộ ẩn | CHƯA LÀM |
| P1 start_preview tool riêng + wire hasWebUi từ disk mọi path | CHƯA ĐỦ |
| P2 messages[] history chuẩn provider + so token | CHƯA LÀM |
| P3 wire TaskOutcome vào pipeline/promote/UI end-to-end | CHƯA LÀM (schema only) |
| P4 contract test chạy app gallery thật | NOT_TESTED |
| P5 xóa heuristic trùng sau benchmark | CHƯA LÀM |
| E2E Windows / full npm test | NOT_TESTED |

## File đã đổi
- src/agent/tool-schemas.js
- src/agent/tool-catalog.js
- src/agent/tools/project-intel-tools.js
- src/agent/agent-create.js
- src/agent/task-outcome.js (mới)
- templates/domains/gallery-upload/*
- tests/v159-standardization.test.js
- package.json → 1.59.0

## Giữ nguyên
- 14 ngôn ngữ, SoloHost, không nới sandbox, không agent/pipeline song song.
