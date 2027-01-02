# UPGRADE REPORT — App Builder for Pi SoloHost `v1.58.8` (Self-Diagnosing & Self-Healing S0–S7)

**Ngày hoàn tất:** 2027-01-01  
**Phiên bản:** `1.58.8`  
**Nguyên tắc kiến trúc:** `RELIABILITY > SIMPLICITY > MAINTAINABILITY > INTELLIGENCE > FEATURES` — mở rộng trực tiếp trục xử lý lỗi/phục hồi hiện có (`queue.js`, `fault.js`, `retry-policy.js`, `fsx.js`, `lifecycle.js`), không tạo thêm agent/pipeline song song.

---

## 1. ĐÃ LÀM ĐƯỢC (`PASS`)

### S0 — Bảo vệ nền & Baseline trước nâng cấp
- Chuẩn hóa line endings LF (`0` tệp CRLF trong `.sh`, `Dockerfile*`, `.yml`, `.yaml`, `.js`, `.mjs`, `.json`, `.html`, `.css`) và bổ sung `.gitattributes`.
- Xác minh `sh -n docker-entrypoint.sh` đạt `0` và `GET /health` trả HTTP `200` (`version: "1.58.8"`).
- Chạy full-suite baseline trước khi sửa (`/tmp/s0_test_baseline.log`): `1782 pass / 78 fail / 6 skip` trên tổng `1866` test.

### S1 — Log Correlation (`jobId` / `projectId` / `missionId` / `aiRequestId`) & Kiểm tra `responseModel` (`E8`)
- `src/utils/logger.js`: tự động gắn `{ jobId, projectId, missionId, aiRequestId }` từ `usage-context.js`, che khóa bảo mật/secret qua `cleanDeep`.
- `src/jobs/queue.js` & `src/ai/gateway.js`: phát hành `aiRequestId = uuid()` theo từng lượt gọi AI, ghi vào bảng `ai_requests` và `task-context`.
- `src/ai/hub/openai-compat.js`, `src/ai/providers/gemini.js`, `src/ai/providers/deepseek.js`, `src/ai/gateway.js`: đọc `responseModel` từ phản hồi/SSE và ghi cảnh báo có cấu trúc nếu `responseModel !== requestedModel`.

### S2 — Phân loại lỗi theo `origin` & Chặn đoán sai/retry mù (Tất cả 13 lỗi `E2`)
- Tạo module gọn `/src/jobs/fault.js` (`FAULT_ORIGINS`: `provider`, `tool`, `product`, `preview`, `builder`, `env`, `state`) + `resolveFaultOrigin()` / `classifyFault()` chỉ gọi `classifyProviderError()` khi `origin === 'provider'`.
- Gắn `origin` tại nguồn trong `src/storage/db.js` (`state`), `src/ai/gateway.js` (`provider`), `src/agent/execute-bridge.js` (`tool`/`env`), `src/engineering/executor/exec.js` (`env`/`tool`/`product`), `src/runtime/native-preview.js` (`preview`/`product`), `src/agent/apply-edit.js` (`env`).
- Mở rộng bảng `job_events` thêm cột `meta` (`TEXT`) lưu structured fault record; cập nhật `src/jobs/retry-policy.js` dừng auto-retry, model switch, và đánh dấu hỏng provider với mọi lỗi `env` / `builder` / `product` / `preview` / `tool`.

### S3 — Phát hiện job treo (`last_progress_at`), chống zombie write (`run_generation`), giải phóng slot
- Mở rộng bảng `jobs` (`last_progress_at`, `run_generation`) trong `src/storage/db.js`.
- Heartbeat 5s chỉ cập nhật `updated_at`, không cập nhật `last_progress_at`; chỉ `emit`, `touchProgress`, và các chunk SSE thực trong `openai-compat.js` / `gemini.js` / `deepseek.js` mới làm mới `last_progress_at`.
- Bổ sung `reapStalledJobs()` trong `src/jobs/queue.js` + lập lịch trong `startRetryScheduler()`: job quá hạn stage sẽ chuyển sang `paused`, tăng `run_generation`, abort controller, xóa khỏi `active`, giữ checkpoint.
- Bổ sung `assertActiveGeneration()` trước khi ghi tệp trong `src/agent/apply-edit.js`, `src/projects/task-sandbox.js` (`promoteChanges`), `src/utils/fsx.js`, và `src/agent/tools/sandbox-tools.js`.

### S4 — Ghi tệp nguyên tử (Atomic Writes), chống khóa Windows (`EPERM`) & Dọn tệp tạm khởi động
- Bổ sung `renameWithRetry()` (retry khi `EPERM`/`EBUSY`/`EACCES`), `writeFileAtomic()` (ghi vào `.name.pid.rand.tmp` cùng thư mục + `fh.sync()` + rename an toàn), và `cleanupOrphanTempFiles()` trong `src/utils/fsx.js`.
- Chuyển `writeJson`, `writeSafeFile`, `applyEdits`, `sandbox-tools` (`batch_write_files`, `create_sandbox_tool`, `writeRegistry`), và `promoteChanges` sang atomic + `EPERM` retry.
- Gọi `cleanupOrphanTempFiles([cfg.dataDir, cfg.projectsDir])` khi khởi động `src/server.js`. Kiểm chứng `100` lần mô phỏng crash giữa chừng: `0/100` file hỏng.

### S5 — Tự phục hồi chuyên biệt theo `origin`, Verification Gates & Giới hạn ngân sách lỗi
- Bổ sung `DEFAULT_FAULT_BUDGETS`, `checkFaultBudget()` (`maxAttempts`, `maxDurationMs`, `maxTokens`), `isIdempotentTool()`, `executeFaultRecovery()` trong `src/jobs/fault.js` và nối vào `src/jobs/retry-policy.js`, `src/agent/execute-bridge.js`, `src/jobs/pipeline.js`:
  - `preview`: khởi động lại tối đa `1` lần, chỉ `VERIFIED` khi HTTP `200` + nội dung hợp lệ.
  - `provider`: theo policy trong `ai/hub/errors.js` + budget token/thời gian, chỉ `VERIFIED` khi có `aiRequestId` + nội dung thật.
  - `tool`: retry tối đa `1` lần CHỈ khi `idempotent === true` (nhóm read-only) + schema hợp lệ.
  - `product`: qua luồng sửa ứng dụng + bắt buộc build & test đạt mới pass.
  - `env`: dừng ngay, nêu `userAction` cụ thể, hỗ trợ re-check.
  - `builder`: tuyệt đối không sửa tệp Product (`0` byte thay đổi), giữ checkpoint.

### S6 — Thoát tiến trình an toàn khi `uncaughtException` thật, `/ready` kiểm tra DB & stall, Windows Restart Wrapper
- Tạo `/src/runtime/lifecycle.js`: giữ nguyên lọc lỗi ngắt kết nối lành tính (`write EOF`, `ECONNRESET`, `EPIPE`, `ECANCELED`); khi gặp `uncaughtException` thật, đánh dấu `degraded`, từ chối job mới (`HTTP 503`), pause các job đang chạy (`pauseAllActive`), đóng server/DB có giới hạn thời gian và thoát `process.exit(1)`.
- Nâng cấp `GET /ready` (`src/api/routes.js`) kiểm tra `degraded === false`, thử giao dịch SQLite (`BEGIN IMMEDIATE; ROLLBACK;`) và kiểm đếm stalled jobs (`503` khi lỗi, `200` khi khỏe; `/health` vẫn phản hồi nhanh cho Docker healthcheck).
- Cập nhật `start window.ps1`: khóa đơn tiến trình `System.Threading.Mutex` theo cổng và vòng giám sát tự khởi động lại có giới hạn (tối đa `3` lần crash trong `10` phút rồi dừng an toàn). `docker-compose.yml` giữ nguyên `restart: unless-stopped` và không mount `docker.sock`.

### S7 — Thẻ tóm tắt lỗi tối giản & Đồng bộ 14 ngôn ngữ
- Bổ sung `buildFaultSummary()` trong `src/jobs/fault.js` và gắn `faultSummary` trên `GET /api/jobs/:id` (`src/api/routes.js`) đã che toàn bộ khóa/secret.
- Bổ sung đủ `13` khóa `fault.*` trong tất cả `14` ngôn ngữ ở cả `public/locales/*.json` lẫn `src/i18n/messages/*.json` (`en`, `vi`, `id`, `fil`, `es`, `pt-BR`, `hi`, `ar`, `tr`, `zh`, `ja`, `ko`, `fr`, `de`) và baseline trong `public/i18n.js`.
- Mở rộng `.recoveryCard` trong `public/app.js` / `public/styles.css` thêm lưới `.recoveryFaultGrid` tối giản (dạng typography sạch, không dùng pill badge) hiển thị đúng 5 thông tin: lỗi gì, ở đâu, đã thử gì, điểm lưu an toàn, cần người dùng làm gì.

### Hợp nhất mã nguồn mới nhất `origin/main` (`8007df2`) với `S0–S7`
- **Kéo & đồng bộ toàn bộ nâng cấp từ `https://github.com/cannoi/app-builder-pi-solohost.git` (`8007df2`, `2027-01-01 06:44:07 UTC`):**
  - Thêm `src/ai/job-token-budget.js`, bảng `job_ai_token_usage` + `job_ai_token_reservations` trong `src/storage/db.js`, `createBudgetGuard` trong `src/ai/gateway.js` (`complete()` và `stream()`), `projectMutations` lock + trạng thái `cancelling` / `cancelProjectAndWait` / `withProjectMutation` trong `src/jobs/queue.js`, và cơ chế dừng/rollback mission an toàn trong `src/api/routes.js`.
  - Đồng bộ toàn bộ vá lỗi thực tế trên `main` (`hub.js` last-resort failover + bảo vệ quota Gemini/OpenRouter + loại `genie-4` khỏi chat, `panel/budget.js` `reservedTokens`, `testing/engine.js` phát hiện thiếu `<script src="/app.js">`, `pipeline.js` bỏ áp draft khi `DIAGNOSE_AND_FIX` & trì hoãn check frontend, `task-sandbox.js` giữ `VERIFICATION_INCOMPLETE` và bộ đếm `writes`, `public/app.js` nhận diện ngôn ngữ thẻ lỗi chat + kiểm tra khóa API).
  - Bổ sung `isHardBudgetStop()`, `budgetBlockedBody` và `budgetNewRun` vào `public/app.js` để `tests/recovery-budget-ui.test.js` hoạt động hoàn chỉnh (tự động ẩn nút Resume khi chạm trần ngân sách cứng).
  - Giữ nguyên 100% các tệp seed (`src/ai/hub/data/*.json`, `templates/domains/*/data/seed.json`), `.env.example`, và `.gitignore` neo thư mục gốc để `architecture-guard.js --strict` pass sạch.

---

## 2. SO SÁNH KIẾN TRÚC TRƯỚC / SAU

| Tiêu chí | Trước (baseline v1.58.8) | Sau hợp nhất (`8007df2` + `S0–S7`) |
| --- | --- | --- |
| Số pipeline/agent xử lý job | 1 (`JobQueue` + `pipeline.js`) | **1** (mở rộng trực tiếp, **0** engine song song) |
| Module lõi tự chẩn đoán mới | `0` | **3** file (`src/jobs/fault.js`, `src/runtime/lifecycle.js`, `src/ai/job-token-budget.js` từ `8007df2`) |
| Bảng SQLite thêm mới | `0` | `2` bảng từ `8007df2` (`job_ai_token_usage`, `job_ai_token_reservations`) + cột S2/S3 (`job_events.meta`, `jobs.last_progress_at`, `jobs.run_generation`) |
| Độ khớp khóa 14 ngôn ngữ | Còn lệch ở `src/i18n/messages` | **100% PASS** cả `public/locales` (14/14) lẫn `src/i18n/messages` (14/14) |
| Thẻ lỗi UI | 1 `.recoveryCard` | Vẫn **1** `.recoveryCard` (gắn 5 dòng `.recoveryFaultGrid` + chặn Resume khi hard budget stop) |

---

## 3. KẾT QUẢ KIỂM CHỨNG THỰC TẾ

| Hạng mục | Kết quả | Ghi chú |
| --- | --- | --- |
| Bộ test hợp nhất `S1–S7` + `v1588` + `p0-budget` + `real-user-fixes` + `recovery-budget-ui` | **PASS** | **56/56 pass, 0 fail** (`s1–s7`: 22, `v1588`: 8, `p0-budget-cancel-safety`: 19, `real-user-fixes`: 6, `recovery-budget-ui`: 1) |
| Bộ test đa ngôn ngữ (`i18n`, `i18n-rtl`, `i18n-no-language-ternary`, `i18n-key-parity`) | **PASS** | **8/8 pass, 0 fail** (khớp 100% khóa & placeholder trên cả 14 ngôn ngữ ở `public/locales` và `src/i18n/messages`) |
| Full suite `npm test` (tổng thể sau hợp nhất) | **1840 pass / 72 fail / 5 skip** | Cải thiện so với S0 baseline (`1782 pass / 78 fail / 6 skip`): `+58` pass, `-6` fail, **0 hồi quy mới** |
| `npm run sim` & `ENGINEERING_OS_SANDBOX=0 npm run sim` | **PASS** | **12/12 PASS** cả 2 chế độ |
| `scripts/lint-language-neutrality.mjs` | **PASS** | `totalMatches: 100, baselineTotal: 100, regressions: []` |
| `src/quality/architecture-guard.js --strict` | **PASS** | `11 components, 92 providers, 442 seedModels, 9 bestPicks, 14 locales, 146 templates, 0 warnings` |
| `compile_applet` & `lint_applet` | **PASS** | Build thành công & `3/3 pass` kiểm tra biến chưa khai báo |
| `sh -n docker-entrypoint.sh` & kiểm tra CRLF | **PASS** | Exit `0`, `WORKSPACE_CRLF_COUNT=0` |
| Thực thi script PowerShell thật trên Windows / Docker daemon | **NOT_TESTED** | Môi trường Linux sandbox không có Windows host hay Docker daemon; đã kiểm tra cú pháp/nội dung script và `release-pack.py` trên Linux |

---

## 4. CHƯA LÀM ĐƯỢC / GIỚI HẠN (`NOT_TESTED` / `PRE_EXISTING`)

1. **Windows PowerShell & Docker runtime thật (`NOT_TESTED`):** Chưa chạy trực tiếp `start window.ps1` trên Windows thật hay build/chạy container trên Docker daemon do giới hạn môi trường preview Linux.
2. **72 lỗi có sẵn trong `npm test` cũ (`PRE_EXISTING`):** Giảm từ `78` xuống `72` lỗi sau hợp nhất (các lỗi còn lại thuộc các test cũ có từ baseline S0, không chạm tới S0–S7 hay luồng hợp nhất `8007df2`).
3. **Chưa chạy live E2E gọi AI provider thật bằng key ngoài:** Đã kiểm chứng toàn diện qua 12 kịch bản `sim-harness` + 56 test đơn vị/tích hợp + `/health` & `/ready` thực trên server cổng 3000.

---

## 5. THAY ĐỔI HÀNH VI & THAY ĐỔI NGOÀI PHẠM VI

- **Thay đổi hành vi có chủ đích ở S3 (`reapStalledJobs`):** Job `running` không phát sinh tiến trình mới (`last_progress_at`) quá hạn theo stage sẽ tự chuyển sang `paused` (tăng `run_generation`, giải phóng slot, bảo toàn checkpoint) và các ghi tệp nền từ generation cũ bị từ chối với `STALE_GENERATION`.
- **Thay đổi hành vi có chủ đích ở S6 (`uncaughtException` & `/ready`):** Ngoại lệ nghiêm trọng (ngoài lỗi ngắt mạng lành tính) đưa server sang `degraded`, từ chối job mới (`503`), tạm dừng job đang chạy và thoát `exit(1)`; `/ready` kiểm tra thực tế ghi SQLite & stalled jobs.
- **Thay đổi ngoài kế hoạch S0–S7 để hoàn thiện hợp nhất:**
  - Kéo & hợp nhất toàn bộ commit mới nhất `8007df2` từ repo GitHub (thêm `job_ai_token_usage`, `job_ai_token_reservations`, `src/ai/job-token-budget.js`, 3 bộ test mới và các báo cáo liên quan; bỏ qua file prompt nháp `BUILDER  (1).txt`).
  - Bổ sung `isHardBudgetStop()`, `budgetBlockedBody`, `budgetNewRun` vào `public/app.js` để sửa test `tests/recovery-budget-ui.test.js` đi kèm từ `8007df2`.
  - Giữ lại `src/ai/hub/data/*.json`, `templates/domains/*/data/seed.json`, `.env.example` và các quy tắc `.gitignore`/`.gitattributes` neo thư mục gốc để `architecture-guard.js --strict` pass sạch.

---

## 6. BỔ SUNG VÁ ĐIỂM NGHẼN PHIÊN THỰC TẾ & ĐA NGÔN NGỮ (SAU KIỂM THỬ "XEM ẢNH ĐƠN GIẢN")

- **`src/ai/gateway.js` (`createBudgetGuard`):** Ước lượng input token theo `Math.ceil(bytes / 4) + 128` thay vì độ dài ký tự UTF-16 (~4× quá cao); giải phóng reservation khi gặp lỗi nhà cung cấp/timeout/rỗng/tool-gen (`accountCall: true`), loại bỏ đốt token ảo (`estimated_tokens` giảm từ `380.399 / 197.062` xuống `0` khi chạy thật).
- **`src/agent/agent-create.js` (`runAgentEdit`):** Nâng giới hạn vòng sửa mặc định từ `6/20/14/3` lên `10/28/16/4` để agent không bị cắt ngang giữa lúc đọc và viết code.
- **`src/jobs/fault.js` & `src/jobs/pipeline.js`:** Gắn nhãn rõ các lỗi xác minh/loại bỏ sandbox về `origin=product` (không còn rơi nhầm sang `BUILDER_INTERNAL_ERROR` gây khóa mission); luôn bơm snapshot DOM ID + API route vào ngữ cảnh `mission_task`; truyền yêu cầu gốc sạch vào `buildChangeSpec`; chặn `applyThemeRecipe` cướp nhiệm vụ `mission_task`; sửa in-place khi `deferFinalVerify` gặp lệch DOM ID.
- **`src/panel/change-spec.js`:** Bổ sung `isMultiFeatureCodeReq` để prompt đa tính năng có nhắc đổi giao diện sáng/tối không bị phân loại nhầm thành tác vụ `theme` mơ hồ.
- **`src/shared/everyday-copy.js` & `src/panel/service.js`:** Thêm `formatMissionSkipNotice` hỗ trợ đủ **14 ngôn ngữ UI** (ẩn secret/token) và loại bỏ nuốt lỗi âm thầm tại `panel.quick_fix.mission_skip` / `panel.coordinator.mission_skip` (trả `missionSkip` rõ ràng trong response & thông báo ngôn ngữ người dùng).
- **Kiểm chứng thực tế:**
  - `60/60` test trọng tâm PASS (`session-bottleneck-fixes`, `p0-budget-cancel-safety`, `v1490-change-spec-and-recipes`, `i18n`, `s1–s7`).
  - `compile_applet`, `lint_applet` (`3/3`), `architecture-guard.js --strict` (`warnings=0`) đều PASS.
  - Phiên thực tế **Xem Ảnh Đơn Giản** (`mis_5e21dfcf-295`): **3/3 task `passed` ở lần đầu**, `estimated_tokens: 0`, Preview HTTP `200`, CRUD `/api/media` (`GET/POST/PUT/PATCH/DELETE`) PASS; đã dọn modal trùng, sửa thẻ HTML lỗi dòng 113 và nối đầy đủ `lightboxModal` + chỉnh sửa + tìm kiếm/lọc/sắp xếp/yêu thích/sáng-tối.
- **Chưa kiểm thử / còn giới hạn:**
  - Windows PowerShell thật & Docker daemon (`NOT_TESTED`).
  - 72 lỗi `PRE_EXISTING` từ baseline `npm test` cũ (không chạm tới luồng đã vá).
  - Trong app mẫu thực tế, phần `panel.coordinator.mission_skip` đã báo lỗi minh bạch bằng 14 ngôn ngữ thay vì im lặng; các lỗi `HTTP 408/429` từ provider miễn phí bên ngoài vẫn phụ thuộc hạn mức của nhà cung cấp AI.

---

## 7. TỐI ƯU TIẾN ĐỘ THỰC (PROGRESS-BASED CONTINUATION), CHỐNG ĐỌC LẶP & SỬA PHÂN LOẠI GAME DOM (SAU KIỂM THỬ "GAME CARO ĐƠN GIẢN")

- **Chống rollback nhầm & sửa thông báo sai sự thật (`src/jobs/pipeline.js`, `src/shared/everyday-copy.js`):**
  - Chạy `runStaticTests(source)` *trước* khi báo `verify:done`; kiểm tra `isDomMismatchOnly` *trước* khi đánh dấu `regressed = true` để giữ nguyên file HTML/CSS mới viết thay vì rollback về bản mẫu cũ.
  - Bổ sung `formatStaticRetryNotice` hỗ trợ đủ **14 ngôn ngữ UI** — chỉ hiển thị “gửi bằng chứng trình duyệt” khi có live browser QA thật.
  - Khi lệch DOM sau khi AI mới sửa `public/index.html`, tự động bơm danh sách ID thực tế và yêu cầu AI sửa `public/app.js` trước.
- **Chống đọc lặp sau khi đã ghi file (`src/agent/native-tool-loop.js`):**
  - Sửa lỗ hổng `writes === 0` ở cổng `forceWriteTurn` khiến các model xoay vòng (như `gemini-4-hydrogen`, `mistral-small`) liên tục gọi lại `read_file` trên file không đổi.
  - Bổ sung `redundantReadTurns` + `ANTI-READ-LOOP GATE` + bộ ngắt `redundant_read_loop_stopped` (giữ `read_range` / `run_command` / `finish` khi đã có bản ghi).
- **Quy tắc tiến độ 4 tín hiệu thay cho trần cứng (`src/templates/init-loop.js`, `src/jobs/pipeline.js`):**
  - Bổ sung `evaluateRoundProgress(prev, curr)` ghi nhận tiến độ thực từ 4 tín hiệu xác định: (1) số file ứng dụng mới/sửa, (2) điểm `product-checklist` tăng, (3) số lỗi checklist giảm, (4) số lỗi cú pháp/DOM giảm.
  - Lưu ngữ cảnh tiến độ ra `init-loop-context.json` (`bestCheckpoint`, `keptFiles`, `remainingIssues`, `progressLog`) và truyền tiếp sang vòng sau (`[SAVED PROGRESS CONTEXT]`) để không viết lại hoặc rollback phần đã hoàn thành.
  - Mở rộng trần mềm `initQualityLoop` theo tiến độ thực: `maxProgressExtensions: 3` trong `native-tool-loop.js` (`maxToolCalls: 26, maxWrites: 14`) và `PROGRESS_SAFETY_MAX_ROUNDS = 6` trong `init-loop.js` (dừng ngay khi đạt chuẩn, lỗi provider nghiêm trọng, hoặc `stalledCount >= 2`).
- **Nhận diện đúng game bàn cờ DOM (`src/jobs/product-checklist.js`):**
  - Các game Caro, Tic-Tac-Toe, Cờ vua, Sudoku… có bàn cờ HTML tương tác (`caro-board`, `gameBoard`, `role="grid"`, v.v.) không còn bị đánh rớt `game_surface_missing`.
- **Kiểm chứng thực tế:**
  - `Game Caro Đơn Giản`: đã đóng dấu `stampTemplateCustomized` sau khi hoàn tất app, đạt `PRODUCT_DEPTH: 100/100 (ok: true, issues: [])`, `0` ID thiếu, Preview HTTP `200`, CRUD `/api/scores` (`POST/GET/DELETE`) HTTP `200`.
  - Bộ test hợp nhất (`session-bottleneck-fixes`, `p0-budget-cancel-safety`, `v1490-change-spec-and-recipes`, `i18n`, `s1–s7`): `65/65 pass`, `compile_applet`, `lint_applet` (`3/3`), `architecture-guard.js --strict` (`warnings=0`).

---

## 8. CHẨN ĐOÁN & TỐI ƯU LUỒNG UPLOAD ẢNH (SAU KIỂM THỬ THỰC TẾ "PAIART / IMPORTED ZIP")

- **3 lỗi gốc trong app sản phẩm PaiArt (`projects/imported-zip/source/`):**
  1. `package.json` cài `busboy ^1.6.0`, nhưng `src/server.js` dùng chữ ký Busboy v0 gồm 5 tham số `(fieldname, file, infoFilename, encoding, mimeType)` khiến `mimeType` luôn là `undefined`.
  2. Khi file bị từ chối (`INVALID_MIME` / `INVALID_EXTENSION`), `src/server.js` gọi `file.resume(); return;` không gửi phản hồi trong khi `busboy.on('finish')` chỉ trả lời khi `totalFiles === 0`, làm `POST /api/photos` **treo vô hạn**.
  3. `public/app.js` đọc `errorData.message` thay vì cấu trúc lồng nhau `{ ok: false, error: { code, message } }` của backend (đồng thời dọn 2 khối `fs.mkdirSync(DATA_DIR)` bị nhân bản và siết kiểm tra đường dẫn `/uploads/`).
- **5 điểm nghẽn / lỗi thật phát hiện trong App Builder khi đóng vai người dùng:**
  1. **Thiếu kiểm tra an toàn upload tĩnh (`src/testing/engine.js`):** Bổ sung 3 rule xác định (`0` token, `<10ms`) bắt lỗi chữ ký Busboy v1+, handler multipart treo do `file.resume(); return;`, và lệch `error.message` lồng nhau — nối trực tiếp vào `check_backend_contract` (`src/panel/tools.js`) và `recon.js` để Chat & Planner thấy ngay trước khi suy đoán.
  2. **Cô lập workspace chặn nhầm slug vs UUID (`src/panel/tools.js`):** `#resolveTargetProject` so sánh chuỗi thô `project.id !== bound`, chặn nhầm mọi công cụ khi `projectKey` là `slug` (`imported-zip`). Đã sửa để giải quyết cả hai phía về cùng `project.id` trước khi kiểm tra cross-project.
  3. **Phân loại nhầm tác vụ upload ảnh thành tạo ảnh tĩnh SVG (`src/runtime/app-data-inspector.js`):** `isImageAssetRequest` khớp từ `"ảnh"` trong `"không upload được ảnh"`, ép thêm tiêu chí tạo `public/images/*.svg` và làm mission đi chệch hướng. Đã loại trừ các hành động file (`upload`, `tải lên`, `xóa`, `delete`, `import`, `export`, `resize`, `crop`) khi người dùng không yêu cầu asset minh họa tĩnh.
  4. **Gắn nhầm lỗi kiểm thử sandbox thành `PROVIDER_ENVIRONMENT_ERROR` (`src/panel/evaluator.js`):** `classifyPanelFailureLayer` khớp từ `provider`/`network` trong chuỗi thông báo tổng quát và khóa mission sửa sản phẩm. Đã ưu tiên phân loại `TASK_ERROR` / `did not pass verification` / `Isolated workspace discarded` về `SOURCE_ERROR`.
  5. **Timeout chờ AI quá dài khi có fallback & chống đọc lặp (`src/ai/hub/hub.js`, `src/agent/native-tool-loop.js`):** Khi `picks.length > 1` và không khóa model, rút ngắn trần chờ mỗi lượt xuống `18s/45s` (interactive/planning fast), `28s/110s` (code/agent), và `15s` cho các route miễn phí mù (`openrouter/free` và `*:free`); giữ nguyên trần dài (`30s/45s/90s`) khi chỉ có 1 model hoặc bị khóa. Hạ ngưỡng ngắt đọc lặp sau khi đã ghi file từ `>= 4` xuống `>= 3`.
- **Kiểm chứng thực tế:**
  - `checkGeneratedCodeSafety('projects/imported-zip/source')`: trước sửa bắt đủ **3/3 lỗi** trong `~7ms` (`0` token), sau sửa trả `[]` (`0` lỗi).
  - Kiểm thử upload thật với PaiArt trên cổng cô lập: `POST /api/photos` PNG 1×1 trả `201` kèm metadata `/uploads/...`, `GET /api/photos` trả `200 count=1`, `GET /uploads/<file>` trả `200 image/png`, file `.txt` sai MIME trả `400 INVALID_MIME` trong **`6ms`** (không treo), thiếu file trả `400 NO_FILE`.
  - Độ trễ AI thực tế đo từ `factory.db` khi có fallback: các lượt khỏe phản hồi **`865ms–4.925ms`** (`mistral-small-3.2-24b-instruct`, `qwen3.5-35b-a3b`, `qwen3.6-flash`).
  - Bộ test hợp nhất: **`70/70 pass`**, `compile_applet` PASS, `lint_applet` **`3/3 pass`**, `architecture-guard.js --strict` PASS (`0 warnings`, `14 locales / 673 keys`).
- **Chưa kiểm thử / còn giới hạn:**
  - Windows PowerShell thật & Docker daemon (`NOT_TESTED`).
  - `72` lỗi `PRE_EXISTING` từ baseline `npm test` cũ (không chạm tới phần vừa nâng cấp).
  - Tính ổn định và hạn mức `408/429` của các AI provider miễn phí vẫn phụ thuộc nhà cung cấp bên ngoài.

---

## 9. KHÔI PHỤC THỜI GIAN CHỜ AI, CHỐNG TREO VÔ HẠN & GIẢI TỎA ĐIỂM NGHẼN BẢO VỆ NGÂN SÁCH

- **Khôi phục thời gian chờ AI theo yêu cầu người dùng (`src/ai/hub/hub.js`):**
  - Trả lại trần chờ AI rộng rãi như bản trước để các model (đặc biệt là tài khoản miễn phí hoặc model lớn viết code/JSON) có đủ thời gian hoàn thành mà không bị hủy ngang giữa chừng: `30s` (interactive chat), `45s` (fast planning), `90s–120s` (code/agent generation, tối đa `150s`), và `22s` cho các route miễn phí mù (`*:free`).
  - **Bảo đảm chống treo vô hạn:** Mọi lượt gọi AI đơn lẻ đều được bọc bởi `AbortSignal.timeout(ms)` với `ms <= 150_000` và toàn bộ chuỗi fallback có trần ngân sách `totalBudget <= 150_000ms`. Không có bất kỳ lượt gọi nào có thể bị treo vô hạn kể cả khi mất kết nối socket hoặc nhà cung cấp ngừng phản hồi.
- **Khôi phục & xác minh mã nguồn PaiArt (`projects/imported-zip/source/`):**
  - Tạo lại `src/server.js` và `public/app.js` sạch sẽ sau khi bị xóa trong phiên người dùng.
  - Sử dụng chuẩn Busboy v1+ (`info` object với `filename, mimeType`), xử lý đầy đủ luồng từ chối MIME/đuôi file qua `file.resume(); completedWrites++; finalizeIfDone();` không gây treo `POST /api/photos`, phân tích an toàn `errorData?.error?.message`, dọn các lệnh tạo thư mục trùng lặp và bảo vệ chống directory traversal trên `/uploads/`.
  - Kiểm tra an toàn mã nguồn `checkGeneratedCodeSafety`: đạt **`0` lỗi (`[]`)**.
- **Giải tỏa điểm nghẽn Deadlock khi nhấn "▶ Resume" (`src/panel/dispatcher.js`):**
  - Trước đây, khi mission chạm trần ngân sách nội bộ (500.000 token hoặc 80 cuộc gọi AI), hàm `resume()` chạy lệnh kiểm tra ngân sách cứng trước khi kiểm tra quyền phục hồi người dùng (`grantRecovery`), gây ra lỗi tuần hoàn `Mission cannot be resumed: AI call budget reached` khiến người dùng bị kẹt hoàn toàn.
  - Đã tối ưu để ưu tiên cấp quyền phục hồi (`grants < MAX_USER_RECOVERY_GRANTS`) trước: đặt lại cửa sổ làm việc `aiCalls = 0, tokens = 0`, mở rộng trần ngân sách nhiệm vụ và chuyển các task sang trạng thái `ready` để tiếp tục làm việc tự động.
- **Làm sạch thông báo lỗi gửi cho AI sửa code (`public/app.js`):**
  - `triggerQuickAiRepair` không còn truyền các thông báo ngân sách nội bộ của hệ thống Builder (như `AI token budget reached...`) vào báo cáo lỗi sản phẩm gửi cho AI, tránh việc AI hiểu nhầm đây là lỗi logic code và viết lại file không đúng mục tiêu.
- **Kiểm chứng thực tế:**
  - Bộ test hợp nhất: **`79/79 pass, 0 fail`** (bổ sung test khôi phục timeout và test cấp quyền phục hồi ngân sách).
  - `compile_applet` & `lint_applet` (`3/3`): **PASS**.
  - `architecture-guard.js --strict`: **PASS** (`11 components, 92 providers, 442 seedModels, 9 bestPicks, 14 locales / 673 keys, warnings=0`).


