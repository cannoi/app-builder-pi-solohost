# UPGRADE REPORT — App Builder for Pi SoloHost v1.42.4

Base upstream commit: `c6b3d2591877ba621ae2b36010ea86e4781c91a0` (`v1.42.3`)

## ĐÃ LÀM (DONE)
- **P0-A (Domain routing & anti-false-done):**
  - Thêm domain `portfolio` trước `booking` và preset + `extractUserAcceptanceChecklist()` trong `src/panel/brief.js`.
  - Chặn `std-business-crm` / `std-erp-admin` khỏi ý tưởng portfolio/nhiếp ảnh/gallery (trừ khi yêu cầu CRM/clinic rõ ràng) tại `src/templates/library.js`, `src/templates/select-real.js`, và `src/templates/first-run-quality.js`.
  - Thêm `evaluateDomainAcceptance()` trong `src/quality/done-gate.js` kiểm tra: template chưa tùy biến (`originalTemplateUntouched`), sót copy CRM (`Contacts & pipeline` / `/api/contacts`), thiếu gallery/form liên hệ đặt lịch theo yêu cầu, token màu CSS.
  - Gắn `evaluateDomainAcceptance()` vào `src/jobs/pipeline.js` và tự retry 1 lượt `write_file` toàn phần nếu lượt tùy biến đầu ghi 0 file (không bị chặn bởi provider).
- **P0-B (Agent tools, loop, weak-model opt-in):**
  - `src/ai/agent-tools.js`: snapshot trước khi `write_file` ghi đè file có sẵn; thêm tool `set_theme_tokens` sửa an toàn biến `:root` CSS; làm rõ gợi ý lỗi `search_replace`.
  - `src/agent/tools/project-intel-tools.js`: thêm tool `preview_request` gọi loopback `127.0.0.1:<port>` (chặn path traversal).
  - `src/agent/tool-catalog.js` & `src/agent/tool-schemas.js`: đăng ký `set_theme_tokens` và `preview_request`.
  - `src/agent/native-tool-loop.js`: tách rõ `writesChanged`, `writesUnchanged`, `writesFailed`; gia hạn ngân sách lượt khi có tiến triển thực (tối đa +8 lượt); chỉ dừng `no_progress` sau 2 lượt không tiến triển liên tiếp.
  - `src/ai/hub/hub.js`: hỗ trợ `allowWeakModel` opt-in để người dùng chỉ có model nhẹ vẫn có thể chọn tạo ứng dụng đơn giản thay vì bị chặn cứng bởi `AI_WEAK_MODEL_BLOCKED`.
- **P0-C (`PreviewRuntimeManager`, honest jobs E3/E4/E5):**
  - Tạo `src/runtime/preview-runtime-manager.js` quản lý state, `sourceRevision`, `port`, `pid`, `lastExit`, `logsTail`, `verification.reasons`, và `formatBanner(slug, lang)`.
  - Đồng bộ `src/runtime/preview-gateway.js`, `src/runtime/native-preview.js`, và `src/preview.js` (ghi nhận `crashed` kèm mã thoát/lý do khi upstream không phản hồi).
  - Sửa **E3** tại `src/jobs/pipeline.js`: không còn ghi `runtime.json` `status: 'passed'` với `hostPort: null, url: null`.
  - Sửa **E5** tại `src/jobs/pipeline.js`: báo trung thực `changed: true|false`, `filesChanged`, và `discardReason` khi sandbox bị loại bỏ.
  - Sửa **E4** tại `public/app.js`: làm mới split preview trên mọi trạng thái kết thúc/tạm dừng (`done`, `failed`, `needs_action`, `waiting_approval`, `paused`, `cancelled`).
- **P1-A (Đơn giản hóa giao diện Welcome):**
  - Cập nhật thẻ chào chỉ còn tiêu đề thân thiện + mô tả không thuật ngữ kỹ thuật + **2 nút khởi đầu** (`welcome.idea` & `welcome.import`); chuyển "Connect AI" thành thẻ ngữ cảnh chỉ hiện khi chưa có AI khả dụng, giữ nguyên nội dung đang gõ.
  - Cập nhật placeholder ô chat thân thiện và nhãn bộ chọn AI theo đa ngôn ngữ (`ai.autoLabel`, `ai.manageLabel`).
- **P1-B (Đa ngôn ngữ 14 locale cho ý tưởng mẫu):**
  - Bổ sung `welcome.sample.1`..`welcome.sample.6` và các key `welcome.*`, `chat.placeholder`, `ai.*`, `st.noProviderConnected` trên đủ 14 file `public/locales/*.json` (`ar`, `de`, `en`, `es`, `fil`, `fr`, `hi`, `id`, `ja`, `ko`, `pt-BR`, `tr`, `vi`, `zh`) + `public/i18n.js` (fallback ngôn ngữ hiện tại → mã gốc → `en` → `welcome.ideaText`).
  - Loại bỏ mảng cứng `SAMPLE_IDEAS_VI` / `SAMPLE_IDEAS_EN` trong `public/app.js`.

## CHƯA LÀM (OUT OF SCOPE / PLAN ONLY)
- **P2 (1.43 / 1.44):** Hợp nhất một agent loop duy nhất (1.43) và probe tự động khả năng model (1.44) — giữ ở mức kế hoạch theo yêu cầu.
- Giữ nguyên không xóa `src/projects/`, `src/ai/providers/`, `solohost/`, và **không sửa** `src/i18n/`.

## KIỂM THỬ & BẰNG CHỨNG
- `node --test tests/v1424-regression.test.js`: **PASS (7/7)**.
- `node --check` trên toàn bộ file đã sửa/tạo: **PASS (ALL_SYNTAX_OK)**.
- Batch kiểm thử liên quan (185 tests): **176 PASS, 7 FAIL (pre-existing upstream baseline v1.42.3), 2 SKIPPED**.
  - 7 test lỗi sẵn từ upstream v1.42.3 (không do bản vá v1.42.4 gây ra):
    - `tests/hub.test.js:103` (kỳ vọng `data-tab="feedback"` cũ đã bỏ ở 1.40.3)
    - `tests/memory-i18n.test.js:42` (kỳ vọng `#panelAutonomyBanner` cũ đã bỏ)
    - `tests/v1416-orchestrator-hub-guards.test.js:11` (kỳ vọng catalog >= 60 provider thay vì 17 hiện tại)
    - `tests/v1416-orchestrator-hub-guards.test.js:25` (`.gitignore` upstream chưa neo `/data/`)
    - `tests/template-kit-domain.test.js:50`, `tests/v1395-domain-templates-and-sequential.test.js:40`, `tests/v1416-p1-templates-design.test.js:16` (thiếu `templates/**/data/seed.json` do `.gitignore` upstream).
- Kiểm thử ảnh chụp trình duyệt desktop & mobile 390×844: xem trạng thái môi trường bên dưới (BLOCKED/NOT_TESTED nếu không có Chromium).
