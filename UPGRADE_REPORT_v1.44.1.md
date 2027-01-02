# Báo cáo nâng cấp — App Builder for Pi SoloHost v1.44.1

## 1. Đã hoàn thành (DONE)

### Sửa lỗi giao diện & luồng tạo app mới
1. **Nút chuyển nhanh `Mobile` / `Desktop` trên Preview (mặc định: `Mobile`)**
   - Thêm nút `#previewViewportBtn` ngắn gọn ngay trên thanh header của Preview (`📱 Mobile` ↔ `🖥 Desktop`).
   - Mặc định khi mở app lần đầu sẽ là **`Mobile`** (khung điện thoại `min(390px, 100%)` căn giữa gọn gàng trên màn hình lớn; vẫn full màn tự nhiên trên điện thoại dọc), ghi nhớ lựa chọn vào `localStorage` (`paf.previewViewport`).
   - Đổi nhãn nút toàn màn hình `#previewFullscreenBtn` thành `Full` / `Toàn màn` (`Exit` / `Thu nhỏ` khi đang bật) để không gây nhầm lẫn với nút chuyển kích thước `Mobile` / `Desktop`.

2. **Hiển thị bảng Plan nhúng (`#embeddedPlanHost`) ngay khi chạy tạo app mới**
   - Nguyên nhân gốc: trước đây `executeApprovedPlan()` gọi `POST /api/chat` (tạo **Builder job**) nhưng `#embeddedPlanHost` chỉ theo dõi **Panel mission** (`/api/panel/missions`), khiến bảng Plan nhúng luôn bị ẩn khi tạo ứng dụng mới.
   - Đã khắc phục:
     - Thêm `parsePlanStepsFromText()` trong `public/plan-view.js` để tách các bước từ nội dung kế hoạch thành danh sách tiến độ trong bảng Plan nhúng.
     - Thêm huy hiệu `.pvAutoBadge` (`⚡ Auto`) khi đang chạy chế độ tự động hoàn toàn.
     - Bổ sung cầu nối `pafSetSyntheticPlan` / `pafUpdateSyntheticPlan` / `pafFinalizeSyntheticPlan` trong `public/app.js` để bảng Plan nhúng xuất hiện ngay khi bấm duyệt / `Auto` tạo app mới, cập nhật trực tiếp theo `job.orchestratorPlan` và `events`, hỗ trợ `Cancel` gọi thẳng `/api/jobs/:id/cancel`, và chuyển thành thẻ tóm tắt gọn khi hoàn tất.
     - Sửa bộ lọc phạm vi `syncActiveMission()` để không bỏ sót mission `_general` khi chưa có `state.projectId`.
     - Ẩn các nút chỉ dành cho Panel mission (`Pause`, `Accept partial`) đối với Plan gắn với Builder job nhằm tránh nút không hoạt động.

### Nối hoàn chỉnh các thành phần nâng cấp từ `v1.44.0` chưa nối runtime
3. **Cache Recon theo `sourceHash`** (`src/panel/recon.js`)
   - Lưu cache LRU (tối đa 32 mục) theo khóa `projectKey::sourceHash::budget::query` để tránh quét lại toàn bộ dự án khi mã nguồn chưa thay đổi. Xuất thêm `clearReconCache(projectKey)`.
4. **Nối `Handoff Packet v2` và `Return Report Validator` vào luồng thực thi** (`src/panel/dispatcher.js`)
   - Gắn `evidencePack.handoffPacket = buildHandoffPacketV2(...)` trước khi giao nhiệm vụ cho Builder (đúng chữ ký hàm và giới hạn budget ký tự).
   - Gắn `structuredResult.returnReportValidation = validateReturnReport(structuredResult)` sau khi đồng bộ kết quả trả về.
5. **Nối Originality & Security Phase 2 vào `personalizeApp()`** (`src/jobs/originality.js`)
   - Ghi `APP_STORAGE_PREFIX` từ `appScopedKeyPrefix(project)` vào `secretsFile` / `.env` để các app sinh ra không đụng khóa lưu trữ.
   - Xóa dấu vết template trong `README.md` và `INSTALL.md` bằng `stripTemplateOriginHints()`.
   - Chạy `autoFixSafeSecurityIssues()` cho lỗi `permissive-cors-credentials` (an toàn, không đổi logic nghiệp vụ).
6. **Helper cache mô tả ảnh Vision theo SHA-256** (`src/panel/attachment-digest.js`)
   - Bổ sung `hashImageBuffer`, `getCachedVisionDescription`, `setCachedVisionDescription`, `clearVisionDescriptionCache` (LRU 64 mục). Không tự gọi AI trả phí ngầm.
7. **Đồng bộ 14 ngôn ngữ** (`public/locales/*.json`)
   - Bổ sung 9 khóa i18n mới (`preview.modeMobile`, `preview.modeDesktop`, `preview.switchToDesktop`, `preview.switchToMobile`, `preview.fullscreen`, `preview.exitFullscreen`, `plan.newAppTitle`, `plan.updateTitle`, `plan.autoBadge`) trên toàn bộ 14 file ngôn ngữ (`ar`, `de`, `en`, `es`, `fil`, `fr`, `hi`, `id`, `ja`, `ko`, `pt-BR`, `tr`, `vi`, `zh`).

---

## 2. Chưa làm / Chưa kiểm thử (NOT DONE / NOT TESTED)

- **Gọi AI Vision thực tế cho ảnh đính kèm**: Đã có tầng cache SHA-256, nhưng chưa gọi kiểm thử live provider Vision vì không có API key live trong môi trường kiểm thử (**`NOT_TESTED`**).
- **`templates/domains/*/data/seed.json`**: Vẫn thiếu ở repo gốc `14439d7` (do `.gitignore` bỏ qua `data/`), không tự bịa dữ liệu mẫu để giữ nguyên tính toàn vẹn repo (**`NOT DONE`** — thuộc repo gốc).
- **Danh mục 90+ provider catalog (`tests/ai-provider-center.test.js`)**: File seed catalog đầy đủ không có trong repo gốc `14439d7`, chỉ có 17 provider tích hợp sẵn (**baseline upstream**).
- **Đóng gói thử project bằng lệnh `zip` CLI trong test `v1431`**: Container không cài CLI `zip` (`SKIP`, đóng gói `.zip` phát hành thực hiện bằng Python `zipfile`).
- **Tách nhánh template originality riêng cho mọi nhánh `mission_task` trong `src/jobs/pipeline.js`**: Chưa chỉnh sửa sâu `pipeline.js` để tránh hồi quy luồng chính; các cải tiến originality/security hiện đã chạy qua `personalizeApp()` được `pipeline.js` gọi trực tiếp.

---

## 3. Các phần giữ nguyên & giải thích file ngoài phạm vi trực tiếp

- **Giữ nguyên hoàn toàn**: `src/ai/providers/`, `src/i18n/`, `src/projects/`, `solohost/`, `data/`, `projects/`, `.env`, `metadata.json`.
- **Các file chỉnh sửa để phục vụ đúng yêu cầu**:
  - `public/index.html`, `public/styles.css`, `public/app.js`, `public/plan-view.js` (sửa 2 lỗi UI Preview & bảng Plan nhúng + bump `?v=1.44.1`).
  - `src/panel/recon.js`, `src/panel/dispatcher.js`, `src/jobs/originality.js`, `src/panel/attachment-digest.js` (nối hoàn chỉnh các mục nâng cấp `v1.44.0` chưa nối runtime).
  - `public/locales/*.json` (đồng bộ 14 ngôn ngữ cho các nút/nhãn mới).
  - `package.json` (nâng version `1.44.1`).
  - `tests/v1441-fixes.test.js`, `UPGRADE_REPORT_v1.44.1.md`.
