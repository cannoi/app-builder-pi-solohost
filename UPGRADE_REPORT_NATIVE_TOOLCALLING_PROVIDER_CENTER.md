# UPGRADE REPORT — NATIVE TOOL-CALLING FIRST & SIMPLIFIED AI PROVIDER CENTER

Project: **App Builder for Pi SoloHost**  
Date: **2026-12-27**

---

## 1. ĐÃ TRIỂN KHAI (Phase 1 → Phase 3)

### Phase 1 — Khôi phục seed catalog, CREATE Native Tool-calling First & Khóa chi phí / Provider
- **Khôi phục `src/ai/hub/data/`** từ `public/app-builder-pi-solohost.zip`:
  - `providers-seed.json` (186,339 bytes — **92 provider**, 6 `unavailableProviders`, 26 `endedProviders`)
  - `models-seed.json` (113,716 bytes — **442 seed models** thuộc 79 provider)
  - `best-picks-seed.json` (3,499 bytes — **9 best picks**)
- **`src/agent/agent-mode.js`**:
  - Chuyển default CREATE sang **Native Tool-calling First** (`createEngine: 'tool-calling'`, `defaultPath: 'agent-tool-calling'`, `allowFallbackPipeline: false`).
  - Tách hàm `shouldRunToolFirstForCreate()` và `shouldRunJsonFirstForMaintenance()` để giữ nguyên deterministic recipes (`theme`, `font`, `language`) và L1 surgical patch cho `IMPROVE / UPGRADE / FIX`.
  - `shouldRunJsonPipelineFirst()` chỉ trả về `true` khi cấu hình rõ `BUILDER_ENGINE=pipeline`.
- **`src/agent/agent-create.js`**:
  - Đổi mặc định `enableFileBlockFallback = false` và sửa lỗi đảo cờ `allowNonNativeFallback: false` (trước đó vô tình bật `json_envelope_adapter` + `file-block` khi `enableFileBlockFallback` tắt!).
  - Sửa lỗi TDZ (`partialReady` được khai báo trước khi tham chiếu).
  - Khi provider/model không hỗ trợ native tool-calling, throw lỗi rõ ràng `MODEL_TOOL_CALLING_UNSUPPORTED` (`noFallback: true`) kèm `compatibleSuggestions` (chỉ gợi ý, không tự chuyển provider).
- **`src/jobs/pipeline.js`**:
  - CREATE không còn bật silent `enableFileBlockFallback: true` (chỉ bật nếu user chủ động đặt `BUILDER_ALLOW_FILE_BLOCK_FALLBACK=1`).
  - Chuyển các điểm `IMPROVE / UPGRADE / FIX` (dòng 5710, 5853, 7408, 7438) sang `shouldRunJsonFirstForMaintenance()` để giữ ổn định bảo trì.
- **`src/ai/hub/hub.js`**:
  - Đổi mặc định `allowPaidFallback: false` (state, `setRouting`, `candidates`, `normalizeHubState`).
  - Thêm mặc định `strictProvider: true`: khi user đã chọn `preferredProvider`, hệ thống chỉ xoay model bên trong provider đó (và các provider có trong cặp `preferredModels` mà user chủ động chọn), không tự nhảy sang provider khác.
  - Tài khoản chỉ có key trả phí hoặc user chủ động chọn `preferredProvider` trả phí vẫn hoạt động bình thường.

### Phase 2 — AI Usage Level & Capability Registry hợp nhất
- **`src/ai/hub/health-status.js`**: Thêm `mapBillingCategory()` phân biệt rõ `free`, `free-quota`, `trial`, `paid`, `local`, `unknown`.
- **`src/ai/hub/catalog.js`**:
  - Loại bỏ placeholder `'auto'` khỏi `fallbackModels` (kể cả khi xuất hiện trong seed JSON) mà vẫn giữ nguyên `preferAutoModel()` trong `openai-compat.js` cho Personal AI Hub thực sự công bố `'auto'`.
  - Bổ sung `billing`, `apiCompat` (`gemini-native`, `anthropic-native`, `openai-compat`, `custom`), `supportsToolCalling` trung thực (không giả mạo `verified`).
  - Khử trùng lặp `FULL_PROVIDER_CATALOG` theo `id`.
- **`src/ai/hub/registry.js`**: Thêm `resolveToolSupportMeta()` phân biệt 4 trạng thái trung thực: `verified` (đã probe hoặc API metadata trả về rõ) / `inferred` (suy luận từ family/catalog) / `unsupported` / `unknown`, kèm `toolsVerifiedAt`.
- **`src/ai/hub/hub.js` & `src/api/routes.js`**:
  - Hỗ trợ `aiUsageLevel: 'free' | 'paid'` trong `POST /api/ai/hub/routing` và `publicState()` (tương thích ngược với `freeOnly` / `autoTier`; `paid` vẫn giữ `allowPaidFallback: false`).
  - Bổ sung `bestToolModel`, `toolCallingStatus`, `billing`, `apiCompat`, `streaming`, `contextWindow` trong `publicState()`.
  - Mở rộng `GET /api/ai/catalog/full` hỗ trợ `filter` (`cloud`, `free-tier`, `paid`, `local`, `openai-compat`), `createOnly`, và gắn `connectionStatus` 4 mức (`connected`, `not_connected`, `unverified`, `unavailable`).

### Phase 3 — Tinh gọn AI Key Settings UI & 14 ngôn ngữ
- **`public/index.html` & `public/styles.css`**:
  - Thêm selector **AI Usage Level** (`#aiUsageLevelSelect`: Free / Economy vs Paid / High Quality) kèm ghi chú chính sách rõ ràng.
  - Thêm khu vực **Popular Providers** (`#pcPopularGrid` — 8 provider phổ biến: Gemini, DeepSeek, OpenAI, Anthropic, OpenRouter, Groq, Mistral, Ollama).
  - Thêm nút **Discover More Providers (90+)** (`#pcDiscoverMoreBtn`) mở `#aiCatalogModal` sẵn có.
  - Giữ nguyên toàn bộ ID cũ (`#hubProvider`, `#hubKey`, `#hubBaseWrap`, `#hubBase`, `#hubAdd`, `#hubList`, `#aiModelPicker`, `#aiModelSearch`).
  - Đưa tùy chọn `Allow cross-provider fallback` (`#stCrossProviderToggle`, mặc định tắt) vào mục `More options`.
  - Đổi nhãn trigger mặc định của model picker từ `"Auto"` sang tên provider đang dùng.
  - Bump cache-bust `provider-center.js?v=1.53.1`.
- **`public/provider-center.js`**:
  - Render 8 thẻ **Popular Providers** với logo/avatar, trạng thái `Connected / Not connected / Unverified / Key error`, badge `Tool-calling`, `bestToolModel`, nút `Add Key / Update Key` và nút `Use`.
  - Nâng cấp `#aiCatalogModal`: thêm nút `Custom provider`, checkbox `CREATE-compatible (tool-calling)`, bộ lọc `All / Cloud / Free tier / Paid / Local / OpenAI-compatible / No card / Protocol / Ended`, hiển thị endpoint + website chính thức + trạng thái 4 mức.
  - Bổ sung checkbox `strictProvider` & `allowPaidFallback` (đều opt-in) trong modal `Advanced Routing`.
- **`public/app.js`**: Hiển thị `{ProviderName}` trên trigger và `{ProviderName} · Best model` trong popover thay cho nhãn `"AI: Auto"`.
- **`public/locales/*.json` (14/14 locale)**: Bổ sung các key mới và cập nhật `st.autoModelNote` đồng bộ trên `ar, de, en, es, fil, fr, hi, id, ja, ko, pt-BR, tr, vi, zh`; giữ nguyên toàn bộ key cũ.

---

## 2. FILE THAY ĐỔI & THÊM MỚI

- **Khôi phục:** `src/ai/hub/data/best-picks-seed.json`, `src/ai/hub/data/models-seed.json`, `src/ai/hub/data/providers-seed.json`
- **Chỉnh sửa:**
  - `src/agent/agent-mode.js`
  - `src/agent/agent-create.js`
  - `src/jobs/pipeline.js`
  - `src/ai/hub/health-status.js`
  - `src/ai/hub/catalog.js`
  - `src/ai/hub/registry.js`
  - `src/ai/hub/hub.js`
  - `src/api/routes.js`
  - `public/index.html`
  - `public/provider-center.js`
  - `public/app.js`
  - `public/styles.css`
  - `public/locales/*.json` (14 files)
- **Cập nhật test theo contract mới (giải trình rõ, không làm suy yếu):**
  - `tests/v1416-hub-routing.test.js` (Combo 3: xác minh default `allowPaidFallback=false` + opt-in `allowPaidFallback=true` + `preferredProvider` trả phí)
  - `tests/v1430-hybrid.test.js` (H1: xác minh CREATE tool-calling first + maintenance recipes + explicit `pipeline`/`agent`)
  - `tests/v1520-stability-fixes.test.js` (A2: truyền rõ `enableFileBlockFallback: true` để kiểm tra opt-in fallback)
  - `tests/custom-provider-auto.test.js` (bỏ kỳ vọng synthetic `'auto'` trong static `fallbackModels` của `custom`)
- **Thêm mới test:**
  - `tests/phase1-tool-calling-first.test.js`
  - `tests/phase2-usage-and-registry.test.js`
  - `tests/phase3-settings-ui.test.js`

---

## 3. ĐÃ KIỂM THỬ THỰC TẾ (PASS / FAIL)

| Kiểm tra | Kết quả | Chi tiết |
|---|---|---|
| `node --check` (10 file JS backend & client) | **PASS** | 0 lỗi cú pháp |
| `compile_applet` | **PASS** | Build succeeded |
| `lint_applet` (`no-undeclared-identifiers`) | **PASS** | 3/3 pass |
| Phase 1 test suite (`phase1-tool-calling-first.test.js`) | **PASS** | 4/4 pass (seed 92/442/9/6/26, tool-first CREATE, no silent fallback, strict provider + paid lock) |
| Phase 2 test suite (`phase2-usage-and-registry.test.js`) | **PASS** | 4/4 pass (billing, dedup, 4-state toolSupport, aiUsageLevel, catalog filters) |
| Phase 3 test suite (`phase3-settings-ui.test.js`) | **PASS** | 3/3 pass (UI IDs, 8 Popular Providers, filters, 14/14 locales) |
| Regression suite (12 file, 91 test) | **89 PASS / 2 FAIL** | 2 lỗi có sẵn trước đợt nâng cấp (xem mục 5) |

---

## 4. NOT_TESTED (Trung thực)
- **Live API calls tới 92 provider bằng API key thật:** Chưa chạy kiểm thử mạng thực tế (không giả lập kết quả). Mọi năng lực tool-calling chưa probe thực tế đều được gắn nhãn trung thực là `inferred` hoặc `unknown` thay vì `verified`.
- **Kiểm tra trực quan (browser screenshot) toàn bộ flow click trong Settings trên thiết bị di động/desktop:** Chưa chạy automation trình duyệt trong lượt này.
- **Tạo app end-to-end thật với key live trên môi trường Pi SoloHost:** Chưa chạy.

---

## 5. CÒN TỒN TẠI / RỦI RO (Lỗi có sẵn từ trước)
1. `tests/v1425-model-picker-lock.test.js:102` (`case=rate`): gọi model bị khóa 2 lần do cơ chế single transient 429 retry đã thêm ở đợt tối ưu trước (`quan-ly-chi-tieu-gia-9h3j`). Không sửa tự ý để tránh thay đổi ngoài phạm vi.
2. `tests/v1520-stability-fixes.test.js:294` (`A7: TEMPLATE_SAMPLE_PENDING`): lỗi có sẵn từ trước.
3. Các lỗi cũ ở các file không liên quan (đã ghi nhận từ baseline): `tests/v1400-unified-agent-studio.test.js` (#1, #4, #7), `tests/v1416-error-recovery.test.js` (old regex checks), `tests/v1430-hybrid.test.js` (H0 thiếu `templates/domains/clinic/data/seed.json`, H3 `task-contract`).
4. **Lưu ý gói ZIP tải về:** `public/app-builder-pi-solohost.zip` **chưa được đóng gói lại** sau các thay đổi Phase 1–3 này — nếu bạn cần tải bản ZIP mới nhất hãy báo mình đóng gói lại.
