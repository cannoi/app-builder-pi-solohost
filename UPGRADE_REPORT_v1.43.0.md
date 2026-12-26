# UPGRADE REPORT — App Builder for Pi SoloHost v1.43.0 (Hybrid)

- **Nền nâng cấp:** `1.42.9` (kèm các bản vá UI trước đó: natural portrait mobile cho người lớn tuổi, Desktop Fullscreen preview, fix dropdown chọn model ở màn hình ngang).
- **Tham chiếu pipeline:** `app-builder-pi-solohost-v1.39.6.zip` và kế hoạch `KE_HOACH_HYBRID_APP_BUILDER_v1_43.md` từ `https://github.com/cannoi/app-builder-pi-solohost.git`.
- **Phiên bản mới:** `1.43.0` (`BUILDER_ENGINE=hybrid|pipeline|agent`, mặc định `hybrid`).

---

## 1. Baseline & phân tích phiên tạo app thực tế (ĐÃ CHẠY)
- **Test suite nền `1.42.9`:** `node --test --test-concurrency=4 tests/*.test.js` → `1297` tests (`1258` pass, `35` fail sẵn có, `4` skipped; `220.96s`).
- **Số liệu phiên tạo app thật gần nhất (`projects/so-tay-lam-vuon-va/` & `data/factory.db`):**
  - `PANEL_CHAT`: 3 lượt (`gemini-3.5-flash`), `50.7s`, `22,062` tokens — thành công 100%.
  - **Hybrid L0 `CODE_GENERATION`:** **1 lượt duy nhất** (`gemini-flash-lite-latest`), `15.2s`, `11,685` tokens, ghi 4 file thật, `product-checklist` đạt **100/100** (`domainFidelity: 100`, `routes: 8`, `interactive: 4`).
  - **Điểm nghẽn lớn nhất — `AGENT_REPAIR` (98% tổng thời gian & ~90% token):** lặp **13 lượt AI** (`gemini-3.5-flash` / `3.6-flash` / `3.8-flash`), tốn **~735s (~12 phút 15 giây)** và **~108,000+ tokens**, ghi ròng **0 file**, kết thúc bằng lỗi `MAX_TOKENS` sau 240s và `ROLLED_BACK`. Ngoài ra bảng `builds` chưa ghi nhận job `create_app` (`builds = 0`).
  - **Lỗi backend app sản phẩm trên Preview (`503 HTML`):** `src/preview.js` không nhận `runner` nên sau khi server khởi động lại hoặc hết timeout nhàn rỗi, `/preview/<slug>/__app__/api/*` trả trang HTML `503` ("App chưa chạy") làm `fetch().json()` lỗi parse, không tự khởi động backend theo nhu cầu, và `proxy()` cắt header `content-length` trên request `POST`/`PUT`/`PATCH`.

---

## 2. ĐÃ LÀM (kèm bằng chứng)

| Hạng mục | Trạng thái | Thay đổi & bằng chứng |
|---|---|---|
| **H0 — Khôi phục seed template & neo `.dockerignore`/`.gitignore`** | PASS | Đã khôi phục 10 file `templates/domains/*/data/seed.json` (`clinic`, `cms`, `commerce`, `community`, `crm`, `education`, `finance`, `games`, `restaurant`, `tasks`) và `templates/hello-ai-app/.env.example` từ `v1.39.6`. Neo `/projects/`, `/artifacts/`, `/data/` ở `.dockerignore` (kèm `!.env.example`, `!templates/**/.env.example`) và `.gitignore`. Bổ sung `checkTemplateRefs()` vào `scripts/release-check.mjs`. |
| **H1 — Bộ chọn engine, Lõi JSON (L0/L1) & tối ưu `auto_repair`** | PASS | `src/agent/agent-mode.js` (`BUILDER_ENGINE=hybrid|pipeline|agent`, mặc định `hybrid`) + `src/agent/json-pipeline-core.js`. Đã cắm L0 tạo code **và L1 sửa lỗi JSON (`runJsonPipelineStep` với `evidence`)** vào `src/jobs/pipeline.js` (`testAndMaybeFix`) chạy trước tool-calling L2; siết trần `runAgentRepair()` trong `src/agent/agent-create.js` ở chế độ Hybrid (`maxIterations: 5, maxToolCalls: 16, maxNoWriteIterations: 2`) và ghi `app.db?.recordBuild?.(...)` cho `create_app`. |
| **Fix Backend Preview (tự khởi động & JSON 503)** | PASS | `src/server.js` truyền `{ projects, runner, log }` vào `createPreviewHandler()`. `src/preview.js` bổ sung `ensureBackendUpstream()` (khởi động nền khi mở `/preview/<slug>/` và đợi single-flight trên `/api/*`), trả JSON `503` hợp lệ thay cho HTML khi API offline/đang khởi động, giữ `content-length` khi forward `POST`/`PUT`/`PATCH` không chunked. **Kiểm chứng live:** `GET /preview/so-tay-lam-vuon-va/__app__/api/plants` tự bật backend trong `2.9s` → `200 application/json`; `POST` → `200 {"id":1,"success":true}` → verify row → `DELETE` → `200`. |
| **H2 — AI Panel điều phối có quan sát (đã nối `service.js`)** | PASS | `src/panel/engine-router.js` (cổng `CONTROL` → `ASK` → `AMBIGUOUS` → `ACTION`, allowlist `PANEL_READ_ONLY_TOOLS`, `verifyPlanTargets()`, `selectEscalationTier()`, `shouldFailoverModel()`). Đã nối `routePanelMessage()` trực tiếp vào `src/panel/service.js` (`handleChat`) để hỏi làm rõ bằng nút nhanh khi yêu cầu mơ hồ (`AMBIGUOUS`) và bảo toàn `ASK` khi có plan chờ. |
| **H3 — Task Contract v3 (đã nối `planner.js` & `dispatcher.js`)** | PASS | `src/panel/task-contract-v3.js`: `buildContextDigest()` (≤ 1.500 ký tự), `buildTaskContractV3()`, `validateTaskContractOutput()`, `recordPriorTaskResult()`. Đã nối vào `src/panel/planner.js` (gắn `contextDigest` + `spec.contractV3` cho từng task) và `src/panel/dispatcher.js` (lưu `usage.priorTaskResults` khi task `passed`). |
| **H4 — Thang leo thang L2 & `fix-N`** | PASS | `src/agent/micro-fix.js`: `insertMicroFixTask()` chèn task con `fix-N` vào sau task cha mà không xóa hay lập lại plan gốc; giới hạn `MAX_FIX_PER_TASK=2`, `MAX_FIX_PER_MISSION=6`; `runMicroFix()` snapshot & rollback nếu không cải thiện. Đã gắn vào `src/panel/dispatcher.js`. |
| **H5 — Nhúng Plan View vào chat duy nhất** | PASS | `public/plan-view.js`, `#embeddedPlanHost` trong `public/index.html`, CSS responsive/senior-friendly/`≥44px`/RTL trong `public/styles.css`, và `initEmbeddedPlanSync()` trong `public/app.js`. |
| **H6 — AI chọn template có kiểm chứng (đã nối `pipeline.js`)** | PASS | `src/panel/template-picker.js`: `aiPickTemplate()` kiểm chứng shortlist ≤ 5 ứng viên, chặn gán sai domain (ví dụ portfolio+đặt lịch ≠ CRM → khung tối giản), lưu `templateChoice.json`, fallback xác định khi không có AI. Đã nối vào cả 2 nhánh `selectRealTemplate()` trong `src/jobs/pipeline.js` (`create_app` và `mission_task`). |
| **H7 — Bump version, kiểm tra & báo cáo** | PASS | Version `1.43.0`, `tests/v1430-hybrid.test.js` bổ sung test preview backend JSON 503 + auto-start + forwarding `POST` + kiểm tra đấu nối H2/H3/H6/L1. |

---

## 3. CHƯA LÀM / HẠN CHẾ THỰC TẾ & CHƯA KIỂM (NOT_TESTED)
- **`templates/_core/data/seed.json`:** không có cả trong `v1.39.6` lẫn `v1.42.9` (chỉ có 10 domain con có `seed.json`). Test `P1.1: every template that references data/seed.json` vẫn FAIL ở dòng đọc `_core/data/seed.json` — giữ nguyên trung thực, không bịa file giả.
- **Đa ngôn ngữ 14 locale cho nhãn mới trong `public/plan-view.js`:** dùng `uiT(key, fallback)` để tôn trọng bất biến không sửa `src/i18n/` và `public/locales/`. Người dùng hiện thấy nhãn fallback tiếng Anh gọn rõ; bổ sung key vào 14 file JSON sẽ thực hiện khi chủ dự án cho phép sửa thư mục locale.
- **Kiểm thử trên trình duyệt thật / ảnh chụp màn hình desktop & `390×844`:** `NOT_TESTED` (container không có Chromium cài sẵn).
- **Chạy lại end-to-end job `create_app` mới bằng Gemini API key thật sau nâng cấp `auto_repair`:** `NOT_TESTED` trong lượt này (đã kiểm chứng cơ chế L1-first + giới hạn L2 bằng test đơn vị và kiểm chứng live HTTP trên app `so-tay-lam-vuon-va`).
- **32 test FAIL có sẵn từ baseline `1.42.9` (không liên quan nâng cấp hybrid):** giữ nguyên trung thực, không tắt hay sửa giả.

---

## 4. Hàm/tài nguyên tham chiếu từ `v1.39.6`
- `templates/domains/*/data/seed.json` (10 file) và `templates/hello-ai-app/.env.example`: khôi phục nguyên vẹn để giải quyết lỗi đóng gói làm mất dữ liệu mẫu.
- Giao thức pipeline JSON (`files` / `edits` / `need_files` + vòng lặp kiểm tra ledger): hiện thực gọn lại trong `src/agent/json-pipeline-core.js`, tái sử dụng trực tiếp `applyEdits()`, `writeGeneratedFiles()`, và `attempt-ledger.js` của `v1.42.9` thay vì chép nguyên file `pipeline.js` cũ.

---

## 5. Phần GIỮ NGUYÊN (không sửa)
- Toàn bộ thư mục bảo vệ: `src/i18n/`, `public/locales/`, `src/ai/providers/`, `src/ai/hub/`, `src/projects/`, `solohost/`, `metadata.json`.
- Toàn bộ mã Agent tool-calling (`native-tool-loop`, `tool-catalog`, `tool-schemas`, `agent-tools`, `context-compaction`, `execute-bridge`, `subagents`, `mcp-registry`).
- Các bản vá UI trước đó: bố cục dọc tự nhiên thân thiện người lớn tuổi, Desktop Fullscreen preview kèm nút Back, và lỗi dropdown chọn model ở màn hình ngang (`position: fixed`, `z-index: 1500`).
