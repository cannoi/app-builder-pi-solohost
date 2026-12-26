# Báo cáo nâng cấp App Builder for Pi SoloHost — v1.46.0

Phiên bản **v1.46.0** được xây dựng từ phân tích thực tế log và mã nguồn phiên tạo app **`projects/the-ghi-nho-hoc-tap`** (*Thẻ Ghi Nhớ Học Tập*, không chỉnh sửa/xóa dữ liệu dự án đó) và 4 quyết định đã xác nhận của người dùng.

## Nguyên nhân gốc phát hiện từ phiên *Thẻ Ghi Nhớ Học Tập*
- **Lặp AI quá dài:** `cohere command-a-03-2025` thực hiện **21+ lượt gọi `AGENT_EDIT`** liên tiếp (~2,5 phút) nhưng vẫn ghi ra JS bị cắt (`Unexpected end of input`).
- **Lệch DOM ID nghiêm trọng giữa HTML và JS:** `public/index.html` có 24 ID, `public/app.js` gọi `document.getElementById(...)` trên 27 ID và **25/27 ID không tồn tại** trong HTML → Browser QA lỗi `Cannot read properties of null (reading 'addEventListener')` / `Cannot set properties of null (setting 'textContent')`.
- **Thông báo mâu thuẫn:** Khi Browser QA thất bại, pipeline vẫn có nhánh in `"No code changes needed; main project source unchanged."`.
- **Preview Desktop bị thu nhỏ:** `applyPreviewFrameScale()` dùng `transform: scale(...)` nên trên điện thoại trang 1280px bị co thành ảnh thumbnail ~30%.

## Các thay đổi đã hoàn tất (v1.46.0)
1. **Chuyển hẳn về thẻ Plan trong luồng chat, bỏ khung nhúng `#embeddedPlanHost`:**
   - Gỡ chuyển hướng `#embeddedPlanHost` trong `public/app.js` (`renderPlanApprovalCard`, `renderOrchestratorCard`, `initEmbeddedPlanSync`).
   - Ẩn hoàn toàn `#embeddedPlanHost` trong `public/index.html` và `public/styles.css` (`display: none !important`), giữ hook cũ dạng no-op an toàn để không phát sinh lỗi runtime.
   - Thẻ chờ duyệt (`.orchPlanCard`) có đủ **Duyệt & Triển khai / Auto: Bật-Tắt / Bổ sung / Hủy**.
   - Thẻ tiến độ đang chạy (`.orch-plan-card`) gắn thanh `.orchLiveControls` với **Auto: Bật-Tắt / Tạm dừng / Hủy** ngay trong khung chat.
2. **Thẻ khôi phục 3 nút (`.recoveryCard`) khi lỗi hoặc dừng kế hoạch giữa chừng:**
   - Hiển thị thông báo ngắn gọn dễ hiểu, xác nhận mã nguồn hiện tại vẫn an toàn, kèm mục **Chi tiết kỹ thuật** dạng thu gọn (`<details>`).
   - 3 nút thao tác trực tiếp: **`▶ Tiếp tục`** (gọi `/resume` hoặc chạy lại kế hoạch), **`🛠 Tự sửa lỗi`** (gọi `triggerQuickAiRepair`), **`↩ Hoàn tác`** (gọi `rollbackLast`).
   - Kích hoạt tự động khi job `failed`, `cancelled`, `ROLLED_BACK`, hoặc `runtime.status === 'failed'` (có chống trùng theo `jobId`).
3. **Sửa Preview Desktop thật 1280px ở tỉ lệ 100%:**
   - Loại bỏ `transform: scale(...)` trong `applyPreviewFrameScale()` (`public/app.js`).
   - Thiết lập `width: 1280px; min-width: 1280px; min-height: 720px; transform: none !important` kèm `overflow: auto !important; -webkit-overflow-scrolling: touch;` để cuộn ngang/dọc tự nhiên trên điện thoại trong chế độ toàn màn hình.
4. **Cổng kiểm tra cú pháp JS + khớp DOM ID HTML/JS & giảm vòng lặp retry:**
   - Bổ sung `checkHtmlJsIdParity()` và `describeIdParityErrors()` vào `src/jobs/syntax-check.js` (bỏ qua ID tạo động trong JS template / `.id = ...`).
   - Tích hợp `checkHtmlJsIdParity()` vào `partitionStagedSyntax()` trong `src/projects/task-sandbox.js` để chặn ghi JS lệch ID nghiêm trọng.
   - Giảm giới hạn mặc định trong `src/agent/agent-create.js`:
     - `runAgentEdit` compact: `5 / 14 / 10`, non-compact: `8 / 28 / 14` (từ `14 / 65 / 25`).
     - `runAgentRepair` hybrid: `4 / 14 / 6`, default: `6 / 20 / 8` (từ `8 / 28 / 12`).
   - Sửa `src/jobs/pipeline.js` thêm điều kiện `runtimeFailed` để không bao giờ in `"No code changes needed..."` khi QA/runtime lỗi.
5. **Đa ngôn ngữ & phiên bản:**
   - Đồng bộ bộ khóa `recovery.*` và `plan.pause`/`plan.resume`/`plan.cancel` cho toàn bộ **14 tệp `public/locales/*.json`**.
   - Nâng phiên bản lên `1.46.0` (`package.json`, `public/index.html`).
   - Giữ nguyên 92 AI providers / 442 models / 9 best picks, 10 `seed.json` domain templates, nút `👆 Chọn` / `👆 Pick`, `data/`, và `projects/the-ghi-nho-hoc-tap/`.

## Chưa kiểm thử (NOT_TESTED)
- Chưa chụp kiểm thử trực tiếp trên điện thoại vật lý (iOS Safari / Android Chrome).
- Chưa chạy tạo app live end-to-end bằng khóa Cohere/API trả phí trong phiên kiểm thử này.
- Kiểm thử nén bằng `zip` CLI hệ thống không khả dụng trong container (gói `.zip` được nén và kiểm tra `testzip()` bằng Python `zipfile`).
