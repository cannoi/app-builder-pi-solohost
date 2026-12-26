# UPGRADE REPORT — App Builder for Pi SoloHost (v1.51.5 → v1.51.5-opt)

## 1. Tóm tắt mục tiêu & phân tích phiên thực tế (`data/factory.db`)
- Dự án phân tích: `Sổ Tay Làm Vườn Và` (`7f2626b2-722a-486c-a023-768ce94d7134`)
- Tổng thời gian AI: `964.8s` (~16.1 phút) qua `101` lượt gọi AI / `13` jobs / `215` sự kiện.
- Tỷ lệ lỗi AI: **42/101 lượt gọi thất bại (41.6%)**, lãng phí **`373.6s` (38.7%)**.
  - `INVALID_API_KEY_400`: **30 lượt (`124.6s`)** do kết nối Gemini `UNVERIFIED` trả HTTP 400 `"API key not valid"` bị retry lặp lại (`PANEL_CHAT`: 29/37 fail).
  - `TIMEOUT` / `AI_QUOTA`: `gemini-3.1-pro-preview-customtools` (`92.7s`), `gemini-4-helium` (`90.1s`, `0/3` ok), `gemini-helium` (TB `46.0s`).
  - `groq/openai/gpt-oss-120b`: `7/7` thành công, TB **`1.0s`**.
  - `agnes-3.0-flash`: `25/25` thành công, TB `9.1s`, nhưng **`DEBUGGING` 16 lượt tiêu tốn `415,915` token (~26k token/lượt)**.
  - Job `d319b339` / `7204f24a`: model yếu (`ministral-3b/8b/14b`) chạy `0 writes` → bị loại bỏ (`discarded`) nhưng job ngoài vẫn báo `✓ Job finished.`.
  - Job `3884b461`: qua 4/4 bước verify nhưng bị loại bỏ bởi `TASK_SANDBOX_CONFLICT` do 2 mission chạy chồng trên cùng `projectRoot`.

## 2. Trạng thái từng hạng mục nâng cấp

| Hạng mục | Trạng thái | Ghi chú |
| --- | --- | --- |
| Chặn retry key Gemini HTTP 400 `"API key not valid"`, lưu `INVALID` / `AUTH_ERROR` và cảnh báo gọn trên UI | **ĐÃ CHẠY** | `src/ai/hub/hub.js`, `public/app.js` + test hành vi `v1516` |
| Mặc định `autoTier = 'medium'` ("Trung bình") toàn hệ thống & giữ nguyên `strong`/`max` | **ĐÃ CHẠY** | `src/ai/hub/hub.js`, `src/ai/hub/model-strength.js`, `public/app.js`; đặt Tier `C` sau `B/A/S` để không tự chọn `flash-lite` trước `gemini-2.5-flash`/`gpt-oss-120b` |
| Giữ nguyên timeout 90s (không cắt xuống 30s) & ưu tiên mềm model phản hồi nhanh, ổn định (EWMA) | **ĐÃ CHẠY** | `src/ai/hub/model-strength.js` — không loại bỏ model free chậm, chỉ xếp peer nhanh khỏe (`<=15s`, `errorRate<0.35`) lên trước peer quá chậm (`>=25s`) |
| Ưu tiên sửa targeted (`search_replace`) & chặn model yếu ghi đè toàn bộ file quan trọng (`write_file` + `batch_write_files`) | **ĐÃ CHẠY** | `src/ai/agent-tools.js`, `src/agent/tools/sandbox-tools.js`, `src/agent/execute-bridge.js`, `src/agent/native-tool-loop.js`, `src/agent/agent-create.js` |
| Chặn L2 escalation (`preferredTier='strong'`) và planning rơi xuống model yếu qua probe/backup/global `allowWeakModel` | **ĐÃ CHẠY** | `src/ai/hub/hub.js` |
| Sửa mâu thuẫn `Isolated workspace discarded` + `✓ Job finished.` | **ĐÃ CHẠY** | `src/jobs/pipeline.js`, `src/jobs/queue.js` |
| Khóa tuần tự per-`projectRoot` mutex ngăn `TASK_SANDBOX_CONFLICT` | **ĐÃ CHẠY** | `src/projects/task-sandbox.js` |
| Giảm phình context `DEBUGGING` (`24k/12k` → `16k/8k`) | **ĐÃ CHẠY** | `src/jobs/improve-ai-cycle.js` |
| Bỏ lượt `critic` AI tuần tự dư thừa khi plan đã đạt `qualityScore >= 85` | **ĐÃ CHẠY** | `src/panel/planner.js` |
| Kiểm thử end-to-end với API key thật của Gemini / Groq / Mistral trực tiếp trên Windows 11 | **NOT_TESTED** | Đã kiểm thử bằng mock provider + SQLite/FS thật trong Node.js Linux; chưa gọi provider live do không dùng key thật trong môi trường test |
| Đánh giá hiệu năng token `DEBUGGING` trên phiên thực tế mới sau nâng cấp | **CHƯA CHẠY** | Cần người dùng chạy 1 phiên tạo/sửa app mới sau khi cập nhật |

## 3. Danh sách tệp đã sửa đổi & lý do
- **Core nâng cấp:**
  - `src/ai/hub/hub.js`: default `autoTier: 'medium'`; lưu `INVALID`/`AUTH_ERROR` cho HTTP 400 invalid key & `PERMISSION_DENIED`; chặn weak fallback trong `execute()`, `pickLowerTierQuotaFallbacks`, và `sameConnectionBackups` khi `preferredTier === 'strong'` hoặc planning.
  - `src/ai/hub/model-strength.js`: default `medium`; ưu tiên mềm EWMA nhanh-khỏe trước model chậm (`>=25s`) mà không cắt/loại model free; xếp `medium` thành `B -> A -> S -> C` (execution) và `A -> S -> B -> C` (planning) để model yếu Tier C đứng cuối.
  - `src/projects/task-sandbox.js`: thêm `withProjectSandboxLock()` tuần tự hóa theo `projectRoot` tránh `TASK_SANDBOX_CONFLICT`.
  - `src/jobs/pipeline.js`: điền `discardReason` rõ ràng (`AI made 0 file edits before stopping.`), gắn `discarded: true` và `failed: true` đúng thực tế.
  - `src/jobs/queue.js`: fail job khi `result.discarded === true && result.status === 'failed'` thay vì `Job finished.`.
  - `src/ai/agent-tools.js` & `src/agent/tools/sandbox-tools.js`: chặn model yếu ghi đè toàn bộ (`write_file` / `batch_write_files`) file quan trọng có sẵn (>=400B: `package.json`, `(src/)?server.js`, `public/(app.js|index.html|styles.css)`, `Dockerfile`, `docker-compose.yml`, `config_options.yml`, `solohost/*`); vẫn cho tạo file mới và vẫn cho `search_replace`.
  - `src/agent/execute-bridge.js` & `src/agent/native-tool-loop.js`: truyền `isWeakModel` (tính từ `isWeakCodingModel(lastModel)`) vào tool executor và nhấn mạnh chế độ `search_replace` trước.
  - `src/agent/agent-create.js`: cập nhật `CONTINUE_PREAMBLE` ưu tiên `search_replace` trên file quan trọng có sẵn.
  - `src/panel/planner.js`: bỏ lượt `critic` AI khi `qualityScore >= 85`.
  - `src/jobs/improve-ai-cycle.js`: giảm mặc định `loadNeedFileSnippets` (`maxFiles: 6, maxChars: 16000, perFile: 8000`).
  - `public/app.js`: default `autoTier: 'medium'`; cảnh báo gọn trên `#aiModelStatusBar` khi có kết nối `INVALID` / `AUTH_ERROR`.
- **Tệp test thay đổi (kèm giải thích bắt buộc):**
  - `tests/v1440-upgrade.test.js`: cập nhật kỳ vọng `normalizeAutoTier('invalid')` và `setRouting({ autoTier: 'bogus' })` từ `'max'` sang `'medium'` theo yêu cầu mặc định mới, và cập nhật `autoTierOrder('medium', ...)` từ `['B','C','A','S']`/`['A','B','C','S']` sang `['B','A','S','C']`/`['A','S','B','C']` để tránh `flash-lite` vượt `gemini-2.5-flash`.
  - `tests/v1416-hub-routing.test.js`: thêm `hub.setRouting({ autoTier: 'max' })` trong helper `makeHub()` để các test định tuyến chế độ `max` giữ nguyên ý nghĩa ban đầu sau khi mặc định toàn cục chuyển sang `medium`.
  - `tests/v1516-perf-and-safety.test.js` (mới): 7 test hành vi cho toàn bộ thay đổi trên.

## 4. Các phần giữ nguyên tuyệt đối (không chỉnh sửa)
- `src/i18n/` (toàn bộ 14 ngôn ngữ)
- `src/ai/providers/`, `solohost/`, `providers/`
- Timeout gọi AI gốc (không giảm 90s → 30s)
- Dữ liệu DB người dùng & cấu trúc API hiện hữu
- Không tạo pipeline AI song song hay AI Designer mới

## 5. Kết quả kiểm thử thực tế
- `compile_applet`: **PASS** (build thành công)
- `lint_applet` (`tests/no-undeclared-identifiers.test.js`): **3/3 pass**
- `node --check public/app.js`: **PASS**
- `tests/v1516-perf-and-safety.test.js`: **7/7 pass**
- `v1440 + v1515 + v1416 + p1-implementation-blueprint + unified-agent-core-phase-b + ai-provider-center`: **44/44 pass**
- `v1511 + v1512 + v1513 + v1514`: **18/18 pass**
- `npm run test:acceptance`: **48/48 pass**

## 6. Kiểm chứng trên Windows / Provider thật (NOT_TESTED)
- Việc đổi API key thật, tốc độ phản hồi thực tế của Gemini/Groq/Mistral free tier, và hành vi file lock trên NTFS Windows 11 chưa chạy trực tiếp trong container Linux này (`NOT_TESTED`).

## 7. Hướng dẫn kiểm chứng nhanh sau khi cập nhật
1. Mở Cài đặt AI → xác nhận **Chế độ tự động mặc định** là **Trung bình (`medium`)**, kiểm tra nếu có cảnh báo key `INVALID` / `AUTH_ERROR` thì cập nhật hoặc xóa key Gemini hỏng.
2. Chạy tạo hoặc sửa một app nhỏ bằng model free + model mạnh → xác nhận model yếu không ghi đè toàn bộ `src/server.js` / `public/app.js` mà dùng `search_replace`.
3. Chạy 2 yêu cầu sửa gần nhau trên cùng dự án → xác nhận không còn `TASK_SANDBOX_CONFLICT` và job bị discard sẽ hiện trạng thái `failed` trung thực thay vì `Job finished.`.

## 8. Đóng gói bản phát hành
- Được đóng gói bằng `scripts/release-pack.py --skip-npm-ci` (không chứa `data/`, `.env`, `node_modules/`, secrets).

## 9. Phân tích 2 phiên tạo app gần nhất & nâng cấp cơ chế đánh giá tinh gọn (v1.51.7)
- **Portfolio Nhiếp Ảnh Gia Có** (`84cf1733`, `FAILED`, 48 lượt AI, `626.6s`, `642,806` token, 5/6 job fail, 1 job huỷ sau `600.2s`):
  - Nguyên nhân gốc: `src/server.js` gọi `db.prepare(...).all().rows` (trả `undefined`) → `GET /api/images` trả `HTTP 200 application/json` với body rỗng `0 bytes`.
  - Lỗi chẩn đoán cũ trong `src/testing/backend-qa.js`: chỉ báo `"GET /api/images returned HTTP 200 (expected 200 JSON, got application/json)"` gây mơ hồ → AI sửa vòng lặp 10 phút, viết lại cả UI rồi bị `Pre-QA` rollback toàn bộ.
  - `acceptance-last.json` ghi `4/4 đạt`, `failedCriteria: []`, nhưng `passed: false` vì thiếu dòng giải thích `blockedByRuntime`.
- **Quản Lý Chi Tiêu Gia** (`c3e7c4c8`, `WAITING_APPROVAL`, 39 lượt AI, `365.1s`, `624,162` token, 3/7 job fail):
  - Lỗi SQL thật: `POST /api/transactions` → `table transactions has no column named description`; giao diện đã đạt 4/4 nhưng vòng sửa vẫn đụng vào `public/styles.css`.
  - `cohere:command-a-03-25` treo `92.0s` (rate limit), `mistral:ministral-8b-2512` tốn `71.0s`, và 16/39 lượt gọi vẫn rơi vào model yếu (do server đang chạy bản cũ trước khi khởi động lại với thứ tự `medium: B → A → S → C`).
- **Thay đổi tinh gọn đã triển khai (`ĐÃ CHẠY`)**:
  - `src/testing/backend-qa.js`: thêm `diagnoseApiContractFailure` (chỉ rõ body rỗng `0 bytes` / `.all().rows` và JSON lỗi) và `diagnosePostCreateFailure` (nhắc sửa schema backend, không đụng `public/*`).
  - `src/jobs/pipeline.js`:
    - **UI Freeze khi sửa backend**: khi `layeredAcc.uiLayersPass && layeredAcc.backendOrDbFailed`, tự động khóa `forbiddenPaths: ['public/**']` + `preferSurgicalReplace = true` để vòng sửa backend không thể làm biến dạng giao diện đã đạt.
    - **Nới lỏng `Pre-QA Fast Gate`**: chỉ rollback khi có lỗi cú pháp / khai báo JS cứng; các heuristic tĩnh (`checkHtmlJsIdParity({ strict: false })`, `checkMultiLangAntiStub`) chuyển sang cảnh báo mềm không rollback, giữ nguyên code để trình duyệt thật đánh giá.
    - **AI Vision advisory không chặn build**: sau khi runtime đạt, nếu có ảnh chụp màn hình và có model hỗ trợ vision, chạy `inspectScreenshotsWithVision` ở chế độ advisory (`metadata/visual-advisory.json`, tự chuyển `NOT_TESTED` khi không có vision model).
  - `src/jobs/acceptance.js`: bổ sung `blockedByRuntime` và dòng giải thích rõ ràng khi mọi tiêu chí UI đã đạt nhưng backend/runtime còn lỗi.
- **Chưa kiểm chứng trực tiếp (`NOT_TESTED`)**: chạy lại 2 app này với API key thật và model vision live trên Windows 11.

## 10. Nâng cấp P0 + P1 Coordinator-led Engineering, Model Escalation & Dynamic Workspace (`v1.51.5`)
- **Bối cảnh phân tích (`projects/shop-tra-sua/`)**:
  - Sửa tận gốc các điểm nghẽn: rớt bản nháp thô từ Coordinator xuống Implementation Blueprint, lệch intent khi kế hoạch nhắc từ khóa theme/đa ngôn ngữ rộng hơn yêu cầu hẹp, model yếu lặp thất bại không leo thang lên model mạnh + tool-calling ở tầng L2 (`micro_fix`), phạm vi file hẹp gây vấp chéo FE/BE, báo cáo lẫn file nội bộ `.builder-template.json` / `-wal` / `-shm`, và `inspectOnly` / `ROLLED_BACK` có nguy cơ không gắn cờ lỗi rõ.
- **Trạng thái các hạng mục (`ĐÃ CHẠY` trên kiểm thử cục bộ / `NOT_TESTED` trên API key & trình duyệt live)**:
  - **P0.1 Handoff bản nháp thô (`ĐÃ CHẠY`)**: `src/panel/service.js` giữ `anchorHint`, `contractsHint`, `stripPlanJsonFromReply`, chuẩn hóa `dependsOn` dạng chỉ số; `src/blueprint/implementation-blueprint.js` giữ `anchorHint` & `contractsHint`; `src/jobs/pipeline.js` áp dụng per-file partial blueprint reuse (`partitionBlueprintWork`) + `handoffDrafts`.
  - **P0.2 Khóa Intent & Nhãn tiêu chí (`ĐÃ CHẠY`)**: `src/panel/change-spec.js` & `src/jobs/acceptance.js` khóa phạm vi theo yêu cầu người dùng thực tế thay vì bị `approvedPlanText` chi phối sai.
  - **P0.3 Hub Free-Only Strict & Fail-Fast (`ĐÃ CHẠY`)**: `src/ai/hub/hub.js` chặn paid fallback ở cả vòng chính và vòng dự phòng khi `freeOnly: true` (vẫn cho tài khoản chỉ có key trả phí chạy khi `allowPaidFallback: false`); `src/panel/dispatcher.js` & `src/panel/provider-failure.js` tạm dừng phiên khi AI timeout/hết quota trước khi nhiễu hóa log lỗi.
  - **P1.1 Chống PASS giả (`ĐÃ CHẠY`)**: `src/projects/task-sandbox.js` lọc `.builder-template.json` / `-wal` / `-shm` / `tmp/` khỏi `filesChanged` báo cáo (không xóa khỏi ổ đĩa); `src/jobs/pipeline.js` gắn `ok` tường minh ở `inspectOnly`, gắn `rolledBack: true` + đẩy lỗi `ROLLED_BACK` khi bị hoàn tác, và tránh đọc lặp context khi trùng `failureFingerprint` ở chế độ `DEBUGGING`.
  - **Escalation & Dynamic Workspace (`ĐÃ CHẠY`)**:
    - `src/panel/engine-router.js`, `src/panel/evaluator.js`, `src/panel/missions.js`, `src/panel/builder-mode.js`, `src/panel/dispatcher.js`, `src/ai/gateway.js`, `src/ai/hub/hub.js`: hỗ trợ quyết định `'micro_fix'`, lưu `fix-1` vào SQLite qua `savePlanTasks()`, truyền `preferStrongModel`, `allowModelEscalation`, `lockModel`, `expandWorkspace`, `escalationReason` (tôn trọng khóa model thủ công khi `panelModel.locked = true`).
    - `src/panel/scope.js`, `src/ai/agent-tools.js`, `src/agent/tools/sandbox-tools.js`: cho phép tạo/sửa file hợp lệ xuyên FE/BE trong workspace, đồng thời chặn tuyệt đối `.env*` (trừ `.env.example`/`.sample`/`.template`), `.git`, `.ssh`, `secrets*`, `credentials*`, `service-account*.json`, `docker.sock`, khóa/chứng chỉ, `node_modules`, path traversal và symlink ra ngoài workspace.
  - **Gọi API key thật (Gemini/Groq/Mistral live) & Chromium live trên Windows 11 (`NOT_TESTED`)**: chưa thực thi do môi trường container không chứa secret key người dùng.
- **Kết quả kiểm chứng kỹ thuật sau khi hoàn tất chỉnh sửa**:
  - `compile_applet` (build frontend/applet): **PASS**.
  - `lint_applet` (`tests/no-undeclared-identifiers.test.js`): **3/3 PASS**.
  - `tests/v1515-p0-p1-coordinator-upgrade.test.js`: **18/18 PASS**.
  - `tests/v1515-escalation-dynamic-workspace.test.js`: **14/14 PASS**.
  - Bộ kiểm thử liên quan (`v1515-strong-repair-escalation`, `dynamic-workspace-permissions`, `v1516-perf-and-safety`, `p1-implementation-blueprint`, `p2-unified-agent-blueprint-verification`, `p3-strong-model-and-task-granularity`, `panel-service`, `panel-chat-route`, `panel-dispatcher`, `v1392-hub-and-ux`, `v1416-hub-routing`, `v1490-change-spec-and-recipes`, `no-undeclared-identifiers`): toàn bộ **PASS** (`tests/v1430-hybrid.test.js` còn 2 lỗi baseline có sẵn: thiếu `templates/domains/clinic/data/seed.json` và hằng số `DEFAULT_MAX_FILES_WEAK = 2` vs kỳ vọng cũ `3`).
  - `npm run test:engineering`: **70/71 PASS** (1 lỗi baseline có sẵn tại `tests/engineering-v111.test.js:194` kiểm tra tag ảnh `docker-compose.yml`).
- **Biên giới bảo toàn đã kiểm tra**: không chỉnh sửa `src/i18n/`, `src/ai/providers/`, `providers/`, `solohost/`, và giữ nguyên timeout mặc định `90_000ms`.


