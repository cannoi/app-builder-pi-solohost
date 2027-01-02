# Báo cáo nâng cấp — App Builder for Pi SoloHost v1.56.0

**Ngày:** 2026-12-27  
**Nguồn nền tảng:** `https://github.com/cannoi/app-builder-pi-solohost.git` (đồng bộ mới nhất, nâng lên `v1.56.0`)  
**Phạm vi:** Provider Hub SSOT & danh mục miễn phí tháng 12/2026 (`BUILDER  (1).txt`) + định tuyến thông minh + bảo mật bí mật + sửa lỗi thực tế trong `provider-center.js` + tối ưu giao diện chọn Model tinh gọn, phản hồi đa màn hình.

---

## 1. Đã hoàn thành

- **SSOT & Danh mục Provider tháng 12/2026 (20 built-in providers):**
  - Bổ sung và đồng bộ `openrouter`, `gemini`, `groq`, `cloudflare-workers-ai` (`accountId` + secret `apiToken`, tự thay `{accountId}` vào URL), `nvidia-nim`, `cohere`, `cerebras`, `sambanova` (`limited/conditional`), `ollama`, `lmstudio`.
  - Xếp loại chính xác `permanent_free`, `trial`, `limited`, `local`, kèm `rateLimitHint`, `trainsOnPrompts`, `dataTrainingWarning`.
  - Loại trừ khỏi `free_pool` mặc định: **GitHub Models** (ngừng hoạt động 2026-07-30), **Mistral** (Free mode/402 API), **Together AI**, **DeepSeek**, **Hugging Face**.
- **Định tuyến thông minh & Quản lý cooldown (`free-pool.js`, `auto-paid.js`, `routing/index.js`, `hub.js`):**
  - Chặn vượt TPM của Groq (`GROQ_MAX_SAFE_INPUT_TOKENS = 6000`).
  - Prompt ngắn ưu tiên Groq nhanh (đã chỉnh điểm nền context để không bị model 1M context lấn át); prompt dài ưu tiên Gemini Flash free / OpenRouter `:free` (>= 32K); hỗ trợ router `openrouter/free`.
  - `sensitiveData: true` ưu tiên model cục bộ không huấn luyện dữ liệu (`ollama`, `lmstudio`).
  - Tự động bỏ qua provider sắp chạm hạn mức qua `rateTracker.canFit()` trước khi dính 429.
  - Đọc `retry-after` / `x-ratelimit-remaining-*`; lỗi tạm thời (`429/502/503/504/404/timeout`) cooldown ngắn 2–5 phút; lỗi `401/403/402` gán `auth_or_billing_error` (không retry spam, cooldown 60 phút).
  - Gắn cảnh báo quyền riêng tư (`trainsOnPrompts` + `dataTrainingWarning`) vào candidate, `last-route-selection` và giao diện.
- **Bảo mật & Sửa lỗi thực tế:**
  - Sửa lỗi nhân tỷ lệ trong `estimateCostPerTurn` (`* scale`).
  - Bổ sung `scrubPublicPayload()` trong `src/ai/hub/provider-settings.js` và che khóa bí mật ở `src/ai/hub/errors.js` + `src/api/routes.js`.
  - **Phát hiện và sửa lỗi crash JS thực tế trên trình duyệt** trong `public/provider-center.js`: hàm `loadProviderDefinitions` và `window.PafProviderSchema` trước đây nằm ngoài IIFE closure gây `ReferenceError: openSchemaConnectModal is not defined` trên mọi lần tải trang và khiến `loadProviderDefinitions()` luôn trả về `[]`.
  - Sửa `openSchemaConnectModal` dùng đúng `.pc-ov-body` (giữ nguyên tiêu đề và nút đóng) và hiển thị thông tin hạn mức / cảnh báo quyền riêng tư.
- **Giao diện chọn Model tinh gọn (`#aiModelPopover`):**
  - Đổi từ các thẻ trắng quá cỡ sang thanh tab tối đồng bộ 1 hàng (`Auto | Free | Pick one`), danh sách cuộn gọn `flex: 1 1 auto; min-height: 0; overflow-y: auto`, footer 1 hàng mảnh.
  - Đã kiểm chứng thật bằng **Playwright Chromium headless** trên 3 kích thước: Desktop (`1280×800`), điện thoại ngang (`844×390`), điện thoại dọc (`390×844`) — **9/9 UI_OK, ZERO page/console errors**, mở modal Cloudflare Workers AI & NVIDIA NIM thành công.
- **Giữ nguyên các phần cốt lõi:** 14 ngôn ngữ (key parity 100%), trả lời theo ngôn ngữ người dùng, SQLite, Preview, Export ZIP, GitHub sync, SoloHost packaging, `metadata.json`.

---

## 2. Chưa làm được / Lỗi tồn đọng từ upstream (ghi nhận trung thực)

- **Kiểm tra trực tiếp API thật bằng key người dùng:** `NOT_TESTED` (không có API key thật của Cloudflare/NVIDIA/Groq/Gemini/OpenRouter trong môi trường build).
- **Các test cũ upstream bị lệch từ trước (không đụng tới để giữ nguyên phần còn lại):**
  - `tests/v1426-model-discovery-edit.test.js`: vẫn regex cố định `__APP_VERSION__ = '1.42.x'`.
  - `tests/v14210-session-fixes.test.js`: lệch nội dung cũ trong `pipeline.js` / `buildCustomizePrompt`.
  - `tests/phase3-settings-ui.test.js`: lệch selector/key cũ (`#aiUsageLevelSelect`, `pc.discoverMore`).
  - `tests/release-hygiene.test.js`: `.gitignore` upstream dùng `artifacts/` chưa neo `/artifacts/`.
- **Các thay đổi bắt buộc đối với test/file hiện có (đã giải thích):**
  - `tests/ai-provider-center.test.js`: cập nhật assertion số built-in providers từ `17` -> `20` do bổ sung có chủ đích `cloudflare-workers-ai`, `sambanova`, `lmstudio` (vẫn giữ nguyên đủ 17 provider cũ).
  - `docker-compose.yml`: đồng bộ image tag từ `1.53.0` lên `1.56.0` (đồng thời sửa fail của `tests/engineering-v111.test.js`).

---

## 3. File đã thêm / chỉnh sửa chính

| File | Mục đích |
|---|---|
| `src/shared/ai/providerDefinitions.js` | Danh mục Dec 2026, alias `github-models`, `assertNoPlaintextSecrets` |
| `src/ai/hub/routing/free-pool.js` | Loại trừ provider không đủ điều kiện, TPM guard Groq, ưu tiên ngữ cảnh/local, sửa fallback `pick.provider` |
| `src/ai/hub/routing/auto-paid.js` | Sửa `estimateCostPerTurn`, nâng cấp `classifyCooldown` theo `retry-after` / `auth_or_billing_error` |
| `src/ai/hub/routing/index.js` | Truyền ngữ cảnh định tuyến thống nhất qua SSOT `routeCandidates` |
| `src/ai/hub/provider-settings.js` | Bổ sung `scrubPublicPayload()` chặn rò rỉ khóa bí mật |
| `src/ai/hub/hub.js` | Kết nối metadata, `rateTracker`, redaction log & `_lastRouteSelection` |
| `src/ai/hub/catalog.js` & `providers-seed.json` | Đồng bộ 20 built-in providers (thêm `cloudflare-workers-ai`, `sambanova`, `lmstudio` + validator fields) |
| `src/ai/hub/errors.js` & `src/api/routes.js` | Hỗ trợ `apiToken`/`{accountId}` và che khóa trong thông báo lỗi |
| `public/index.html`, `public/styles.css`, `public/app.js` | Thiết kế lại `#aiModelPopover` gọn đẹp, dark-slate, responsive + cảnh báo quyền riêng tư |
| `public/provider-center.js` | Sửa lỗi IIFE closure (`ReferenceError`), sửa `.pc-ov-body`, thêm metadata & Cloudflare `accountId`/`apiToken` |
| `tests/v1560-provider-hub-upgrade.test.js` | 9 unit tests mới cho catalog, routing, cooldown, scrubbing, SSOT, incremental chunking |
| `tests/ai-provider-center.test.js` | Cập nhật assertion 17 -> 20 built-in providers |

---

## 4. Kết quả kiểm thử chính

- **Unit & SSOT & i18n & Lint (`91` test):** `91/91 PASS` (bao gồm `tests/v1560-provider-hub-upgrade.test.js`, `tests/ai-provider-center.test.js`, `tests/single-source-of-truth.test.js`, `tests/routing-auto-paid.test.js`, `tests/provider-definitions.test.js`, `tests/openrouter-free-and-security.test.js`, `tests/provider-hub-v2.test.js`, `tests/v1425-model-picker-lock.test.js`, `tests/v1440-upgrade.test.js`, `tests/i18n-key-parity.test.js`, `tests/v1540-perf-token-recovery.test.js`, `tests/v1550-smart-continue.test.js`, `tests/no-undeclared-identifiers.test.js`).
- **Engineering suite (`npm run test:engineering`):** `70/71 PASS` (1 fail duy nhất trước khi bump tag `docker-compose.yml` -> đã đồng bộ lên `1.56.0`).
- **Playwright Chromium headless:** `TOTAL_UI_FAILURES=0` trên `1280×800`, `844×390`, `390×844` + xác nhận modal Cloudflare & NVIDIA NIM + `ZERO_ERRORS`.

---

## 5. Cách kiểm tra nhanh sau khi tải ZIP

1. Giải nén, chạy `npm ci --omit=dev && npm start`, mở `GET /health` xác nhận HTTP 200.
2. Bấm nút chọn **AI** trên thanh tiêu đề, chuyển qua 3 tab **Auto / Free / Pick one** trên màn hình máy tính và điện thoại (ngang/dọc).
3. Vào **Cài đặt → Thêm / quản lý AI**, mở **Cloudflare Workers AI** để xác nhận có đủ ô `Account ID`, `API Token`, hạn mức `10,000 Neurons/day`, và mở **NVIDIA NIM** để xác nhận hiện cảnh báo quyền riêng tư màu hổ phách.
