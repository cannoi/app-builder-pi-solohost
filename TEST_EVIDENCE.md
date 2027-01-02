# TEST_EVIDENCE — App Builder for Pi SoloHost v1.58.8

**Thời gian:** 2026-12-31  
**Môi trường:** Linux container, Node.js `v22.24.0`, Playwright Chromium `155.0.8059.12`.

## Bảng tổng hợp kiểm thử

| Hạng mục | Phương thức / Lệnh | Kết quả | Chi tiết bằng chứng |
|---|---|---|---|
| Playwright Scenario 2 (Break & Fix) | UI `#message` + `#sendBtn` + Approve | **PASS** | Mission `mis_ff154f8a-0f4` hoàn thành 100% trong 145s, sửa lỗi `computeNonExistentSummary` trong `src/server.js`, hoàn thiện UI `public/app.js`. `GET /api/transactions` đổi từ HTTP 500 thành HTTP 200 có dữ liệu SQLite thật. |
| Playwright Scenario 3 (Upgrade & Sandbox) | UI `#message` + `#sendBtn` | **PASS / PARTIAL** | `v1_t1` (HTTP 500 fix) và `v1_t2` (`<script src="/app.js">` in `public/index.html`) PASSED. Tính năng ngân sách `v1_t3` bị fail verify trên lite model -> sandbox tự động huỷ bỏ thay đổi dở dang, bảo vệ `source/` giữ nguyên HTTP 200. |
| Playwright Scenario 5 (Pause & Resume) | API `/api/panel/missions/:id/resume` | **PASS** | `mis_df0d95b9-a35` tạm dừng sạch khi gặp lỗi `genie-4`, sau đó resume thành công đúng ID mission, giữ nguyên 2 task đã passed, replan sang `v2` và dừng an toàn khi gặp lỗi lặp. |
| Playwright UI & Viewport (Scenario 4) | Playwright Chromium (Desktop + Mobile) | **PASS** | `1280x800`: `overflowX: false`, 0 console/page error. `390x844`: `overflowX: false`, 0 console/page error. |
| Đa ngôn ngữ 14 Locale (Scenario 6) | `#langSelect` + Chat UI | **PASS** | Kiểm tra 14 locale Client (`660` keys) và Server (`392` keys) đạt 100% không thiếu key nào. UI hiển thị RTL chuẩn xác cho `ar`. Chat error card tự động chuyển tiếng Việt khi user gửi tin tiếng Việt. |
| Regression test v1.58.8 mới | `node --test tests/real-user-fixes-v1588.test.js` | **PASS (6/6)** | Đã test: OpenRouter 403 key limit, Gemini 429 per-model, genie-4 exclusion, last-resort runtime failover, cooldownProviders rate limit, unlinked script static check. |
| Core Hub & Stability suites | `node --test` (v1520, v1392, v1416, v1515, openrouter-live) | **PASS (61/61)** | Toàn bộ các bộ test trọng yếu cho routing, cooldown, AST guard, tool loop và error taxonomy đều PASS. |
| Cú pháp & Undeclared Identifiers | `compile_applet` + `lint_applet` | **PASS** | `build succeeded`, `linting completed successfully` (0 lỗi undeclared identifiers across `src/`). |
| Release Pack Gate | `python3 scripts/release-pack.py` | **PASS** | Vượt qua toàn bộ 4 cổng: `GATE_IMPORTS`, `GATE_ARCHITECTURE`, `GATE_NPM_CI`, `GATE_HEALTH` (HTTP 200 trên server test độc lập). |
