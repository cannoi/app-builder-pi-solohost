# Báo cáo nâng cấp App Builder for Pi SoloHost — v1.42.5

- **Phiên bản trước:** `v1.42.4`
- **Phiên bản hiện tại:** `v1.42.5`
- **Nền gốc (base commit):** `c6b3d2591877ba621ae2b36010ea86e4781c91a0` (`cannoi/app-builder-pi-solohost`)
- **Mục tiêu giữ nguyên:** Ứng dụng quốc tế tinh gọn, hỗ trợ 14 ngôn ngữ, trả lời chat theo ngôn ngữ người dùng, dễ dùng cho người phổ thông.

---

## 1. Phần ĐÃ LÀM (v1.42.5)

### A. Bộ chọn Model AI chi tiết thay cho chọn Provider (`#aiModelPicker`)
- **`public/index.html`, `public/styles.css`, `public/app.js`:**
  - Thay `<select id="aiSelect">` (chỉ chọn Provider) bằng bộ chọn `#aiModelPicker` hiện đại, hỗ trợ bàn phím (`ArrowDown`/`ArrowUp`/`Enter`/`Escape`), ARIA (`role="listbox"`, `aria-expanded`), responsive sạch trên Desktop (1280×800) và Mobile (390×844).
  - Danh sách model lấy trực tiếp từ **API key đã kết nối** của người dùng (`hub.availableModels`).
  - **Xen kẽ các Provider** và sắp xếp **từ mạnh nhất → yếu nhất** (`S` → `A` → `B` → `C`), hiển thị chip cấp bậc + tên provider + trạng thái (`✓` đã xác minh, `●` sẵn sàng, `⏳` đang nghỉ quota).
  - **Tìm kiếm tức thì (1–2 ký tự):** nhập `gp`, `ge`, `cl`, `s`... lọc ngay theo mã model, tên hiển thị, provider hoặc cấp bậc.
  - Mục **Auto** giữ nguyên chế độ tự động định tuyến/chuyển dự phòng thông minh.
  - Nút trigger hiển thị gọn nhãn `Auto` / `Tự động` (không lặp tiền tố `AI:` cạnh chip `AI`) để không bị cắt chữ trên màn hình 390px.

### B. Khóa cứng 1 model duy nhất — Dừng an toàn & báo rõ khi hết lượt/lỗi
- **`src/ai/hub/model-strength.js`:** Thêm hàm `buildInterleavedRankedModels()` sắp xếp `S → A → B → C` và xen kẽ round-robin theo từng Provider, loại bỏ kết nối lỗi/không hợp lệ và model deprecated/non-chat.
- **`src/ai/hub/hub.js`:**
  - Trả thêm `availableModels` trong `publicState()` (chỉ từ các kết nối có API key thật).
  - Trong `execute()`: khi `lockPreferredModel: true` (hoặc `explicitModel: true` kèm `modelRef`), hệ thống **CHỈ gọi đúng 1 model đã chọn**. Loại bỏ hoàn toàn việc chèn `sameConnectionBackups`, `verifiedBackups`, `ladder`, hay `discover` fallback.
  - Khi model bị khóa hết quota/balance, rate limit (429), sai/thiếu key (401/403/NO_KEY), không khả dụng (404), không hỗ trợ tool, hoặc lỗi: **dừng ngay, không gọi model khác**, ném `AI_LOCKED_MODEL_EXHAUSTED` hoặc `AI_LOCKED_MODEL_FAILED` kèm `{ lockedModel, lockedModelName, provider, providerName, reasonCode, noFallback: true, retryAfterMs? }`.
- **`src/ai/gateway.js`:** Bỏ qua `legacySafetyNet` khi lỗi có `noFallback` hoặc mã `AI_LOCKED_MODEL_*`.
- **`src/ai/client.js`, `src/panel/provider-failure.js`, `src/jobs/repair-guard.js`, `src/jobs/improve-ai-cycle.js`, `src/jobs/pipeline.js`, `src/templates/init-loop.js`:** Giữ nguyên mã `AI_LOCKED_MODEL_EXHAUSTED` / `AI_LOCKED_MODEL_FAILED`, đưa vào `NO_RETRY` / `fatalAiCodes` / `PROVIDER_INFRA_CODES` để dừng an toàn, không tự retry hoặc đổi model ngầm.
- **`src/shared/everyday-copy.js`:** Thêm `formatLockedModelMessage(err, langOrLocale)` (`vi` / `id` / `en`).
- **`public/app.js`:** Thêm `formatLockedModelErrorUi()` hiển thị rõ tên model, nguyên nhân dừng, thông báo **không tự chuyển model khác**, và hướng dẫn bước tiếp theo bằng **14 ngôn ngữ**.

### C. Đa ngôn ngữ (14 locales)
- Cập nhật **đầy đủ 23 khóa `ai.*`** trên cả **14 file** `public/locales/*.json` (`ar`, `de`, `en`, `es`, `fil`, `fr`, `hi`, `id`, `ja`, `ko`, `pt-BR`, `tr`, `vi`, `zh`) và đồng bộ `enBaseline` trong `public/i18n.js`. Không để lọt tiếng Anh trong các bản dịch khác.

### D. Kiểm thử & Xác minh trình duyệt thật (Desktop + Mobile 390×844)
- **Chromium/Playwright thật** (`chromium_headless_shell-1247`) chạy trên `http://127.0.0.1:3000`:
  - **PASS** Desktop `1280×800`: không tràn ngang, welcome card có đúng 2 nút khởi đầu, popover hiển thị đúng thứ tự xen kẽ `S → A → B → C`, lọc 2 ký tự `gp`/`ge` chính xác, `Escape` đóng popover.
  - **PASS** Mobile `390×844`: không tràn ngang trước/sau khi mở popover, ô chat & nút Gửi nằm trên màn hình đầu (`bottom 830 ≤ 844`), chuyển tiếng Việt hiển thị đúng placeholder & cấp bậc.
  - **PASS** Zero uncaught `pageerror` / `console.error`.
- **Unit & Regression tests:**
  - `tests/v1425-model-picker-lock.test.js` + `tests/v1424-regression.test.js`: **14/14 PASS**.
  - `tests/v189-ai-resilience.test.js`: **44/44 PASS** (đã cập nhật test #42 khớp hành vi khóa cứng mới `v1.42.5`).
  - `compile_applet` & `lint_applet` (`tests/no-undeclared-identifiers.test.js`): **PASS (3/3)**.

---

## 2. Phần CHƯA LÀM / Giới hạn còn lại

1. **Test cũ thuộc baseline upstream `v1.42.3` chưa sửa (không thuộc phạm vi):**
   - `tests/ai-provider-center.test.js:67` (kỳ vọng `FULL_PROVIDER_CATALOG.length >= 90`; upstream đã tinh gọn).
   - `tests/settings-model-upload.test.js:5,34` (kỳ vọng `#hubModel` của giao diện Settings cũ trước khi upstream rút gọn 3 bước).
   - Các test template seed cũ (`template-kit-domain.test.js`, `v1395-domain-templates-and-sequential.test.js`, `v1416-p1-templates-design.test.js`) và `hub.test.js:103` / `memory-i18n.test.js:42` / `v1416-orchestrator-hub-guards.test.js` đã ghi nhận từ `v1.42.4`.
2. **Kiến trúc P2 dài hạn (unified single agent loop kiểu 1.43):** chưa viết lại lớn để tránh làm mất ổn định các phần đang chạy tốt.
3. **Chưa kiểm E2E với API key thật** (quota thật của người dùng) trong container này — logic khóa cứng và dừng an toàn đã được kiểm đầy đủ bằng unit test mô phỏng `402/429/401/404/503/400` và kiểm tra UI bằng Playwright mock `/api/ai/hub`.

---

## 3. Các phần được GIỮ NGUYÊN (không động chạm)
- `src/projects/`
- `src/ai/providers/`
- `solohost/`
- `src/i18n/`

### Giải thích các file ngoài UI phải sửa:
- `tests/v189-ai-resilience.test.js`: test cũ kiểm tra hành vi *cũ* ("locked model vẫn tự fallback sang model khác trên cùng provider khi gặp 503"). Theo yêu cầu mới bắt buộc không được tự fallback khi người dùng chọn model cụ thể, test này được cập nhật để kiểm đúng hợp đồng mới `v1.42.5`.
- `src/ai/gateway.js`, `src/ai/client.js`, `src/panel/provider-failure.js`, `src/jobs/repair-guard.js`, `src/jobs/improve-ai-cycle.js`, `src/jobs/pipeline.js`, `src/templates/init-loop.js`: bổ sung `AI_LOCKED_MODEL_EXHAUSTED` / `AI_LOCKED_MODEL_FAILED` để các tầng gọi AI/repair không vô tình retry hoặc đổi model ngầm khi model bị khóa dừng.
