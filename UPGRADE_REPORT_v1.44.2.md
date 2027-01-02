# Báo cáo nâng cấp — App Builder for Pi SoloHost v1.44.2

## 1. Đã hoàn thành (DONE)

### 1. Sửa thanh menu trên cùng của Preview bị khuất trên mobile & nút chuyển `Mobile ↔ Desktop`
- **Nguyên nhân thanh menu bị khuất trên mobile (`<= 639px`):** Trước đây `.previewHead` bị khóa `flex-wrap: nowrap` trong khi chứa cùng lúc `← Trở về Builder` + tiêu đề + nút viewport + `⌖ Chọn phần tử` + `↻` + `↗` (tổng > 450px trên màn 390px) → đẩy các nút tràn/khuất khỏi màn hình.
- **Khắc phục:**
  - Chuyển header Preview trên mobile thành **2 hàng gọn gàng không cắt chữ**:
    - Hàng 1: `← Trở về` (bên trái) và các nút icon gọn `[⌖]` `[↻]` `[↗]` (bên phải, ẩn nhãn dài `#previewInspectLabel` trên màn hẹp).
    - Hàng 2: Thanh chọn 2 nút đối xứng **`[ 📱 Mobile | 🖥 Desktop ]`** chiếm trọn bề ngang, rất dễ bấm và không bao giờ bị khuất.
- **Sửa nút chuyển `Mobile ↔ Desktop` dễ hiểu & hoạt động thực sự:**
  - Thay nút đơn gây mơ hồ (`📱 Mobile`) bằng **thanh chọn 2 chế độ rõ ràng** `[ 📱 Mobile | 🖥 Desktop ]` (`#previewModeMobileBtn` / `#previewModeDesktopBtn`) — nút đang chọn sáng màu tím nổi bật (`aria-pressed="true"`).
  - Thêm khung `.previewFrameStage` + hàm `applyPreviewFrameScale()` (tự động cập nhật bằng `ResizeObserver` và `resize`):
    - **Mobile (mặc định):** Căn giữa khung `min(390px, 100%)` trên desktop/landscape; full 100% chiều ngang tự nhiên trên điện thoại dọc.
    - **Desktop:** Khi khung xem hẹp hơn `1280px` (ví dụ đang mở trên điện thoại 390px hoặc chia đôi màn hình), iframe được đặt đúng chiều rộng **Desktop thực `1280px`** và thu nhỏ tỷ lệ đều (`transform: scale(...)`) để web bên trong thực sự chuyển sang bố cục Desktop mà không bị cắt ngang.
  - Dọn bỏ chữ cứng `'Live · Desktop'` / `'Desktop'` còn sót trong `previewMeta`.
  - Sửa và kiểm tra tự động cân bằng dấu ngoặc `{}` toàn bộ file `public/styles.css`.

### 2. Kiểm tra & sửa nút `Auto` trên Plan hoạt động thực sự và hiển thị rõ ràng ON/OFF
- **Lỗi thực tế đã phát hiện khi rà soát code:**
  - `executeApprovedPlan()` trong `public/app.js` trước đây **không gửi** `autoRun` lên `/api/chat` và `/api/projects/:id/chat`, và backend không lưu cờ này vào payload job.
  - `PanelDispatcher.approve()` và `resume()` **không lưu** `autoRun` vào `mission.usage`, nên mỗi lần poll lại giao diện bị mất trạng thái Auto đang bật hay tắt.
  - Nút `auto_run` khi mission đang `running` trước đây chỉ gọi cập nhật workspace `autonomyLevel` mà **không kích hoạt lại vòng lặp `startAutoLoop`**, đồng thời không có nút tắt Auto.
- **Khắc phục đầy đủ Frontend + Backend:**
  - Thêm phương thức `PanelDispatcher.setAutoRun(missionId, { enabled })` và endpoint mới `POST /api/panel/missions/:id/auto` để lưu `mission.usage.autoRun`, đồng bộ `autonomyLevel` (`auto` / `balanced`), ghi sự kiện `auto_enabled` / `auto_disabled`, và tự gọi `startAutoLoop()` nếu đang `running` mà vòng lặp chưa chạy.
  - Lưu `autoRun` vào `mission.usage` trong `approve()` và `resume()`.
  - Đọc và truyền `autoRun` qua `POST /api/chat` và `POST /api/projects/:id/chat`.
  - Gộp bỏ badge thừa và nút trùng lặp thành **1 nút bật/tắt gọn gàng duy nhất có đèn trạng thái**:
    - Đang bật: nền xanh ngọc + chấm sáng `●` — **`⚡ Auto: Bật`** (`Auto: ON`)
    - Đang tắt: nền mờ trung tính — **`⚡ Auto: Tắt`** (`Auto: OFF`)
  - Áp dụng thống nhất cả trên **thẻ duyệt kế hoạch** (`renderPlanApprovalCard`) lẫn **bảng Plan nhúng** (`public/plan-view.js`).

### 3. Đưa ô Plan nhúng nằm gọn bên trong ô chat (không nổi/ghim đè lên trên)
- **Nguyên nhân:** `#embeddedPlanHost` trước đây nằm **bên ngoài** `<section id="chat">`, ghim cố định ngay trên ô nhập liệu với `max-height: 44vh; overflow-y: auto;`.
- **Khắc phục:**
  - Di chuyển `<div id="embeddedPlanHost" class="embeddedPlanHost">` **vào bên trong `<section id="chat" class="chat">`** (`position: static`, bỏ giới hạn `max-height: 44vh` gây cuộn kép).
  - Thêm `ensureInlineInChat()` trong `public/app.js` để Plan mới luôn nối gọn ở cuối dòng hội thoại và cuộn tự nhiên cùng tin nhắn chat.

### 4. Đồng bộ 14 ngôn ngữ & phiên bản
- Bổ sung 4 khóa i18n mới (`plan.autoOn`, `plan.autoOff`, `plan.autoOnHint`, `plan.autoOffHint`) trên toàn bộ 14 file ngôn ngữ (`ar`, `de`, `en`, `es`, `fil`, `fr`, `hi`, `id`, `ja`, `ko`, `pt-BR`, `tr`, `vi`, `zh`).
- Nâng `package.json` và cache stylesheet lên **`v1.44.2`**.

---

## 2. Chưa làm / Chưa kiểm thử (NOT DONE / NOT TESTED)

- **Kiểm thử trực tiếp trên trình duyệt thật / điện thoại vật lý (iOS Safari, Android Chrome)**: Chưa chạy chụp ảnh màn hình tương tác thật trong môi trường này (`NOT_TESTED`); đã kiểm tra kỹ HTML, CSS (bao gồm cân bằng `{}`), JS syntax, unit test và health check server.
- **Gọi AI Vision live / danh mục 90+ provider / `templates/domains/*/data/seed.json`**: Giữ nguyên trạng thái như `v1.44.1` (thiếu key live và thiếu file seed trong repo gốc).
- **Test nén project bằng lệnh `zip` CLI (`v1431`)**: Container không cài `zip` CLI (`SKIP`, bản ZIP phát hành tạo bằng Python `zipfile`).

---

## 3. Các phần giữ nguyên & giải thích file thay đổi

- **Giữ nguyên hoàn toàn:** `src/ai/providers/`, `src/i18n/`, `src/projects/`, `solohost/`, `data/`, `projects/`, `.env`, `metadata.json`.
- **File thay đổi:**
  - `public/index.html`, `public/styles.css`, `public/app.js`, `public/plan-view.js` (sửa header preview mobile, nút chuyển Mobile/Desktop thật, Auto ON/OFF gọn rõ, đưa Plan nhúng vào trong `#chat`).
  - `src/panel/dispatcher.js`, `src/panel/routes.js`, `src/api/routes.js` (bổ sung `setAutoRun`, `POST /api/panel/missions/:id/auto`, lưu và truyền `autoRun` xuyên suốt).
  - `public/locales/*.json`, `package.json`, `tests/v1441-fixes.test.js`, `tests/v1442-fixes.test.js`, `UPGRADE_REPORT_v1.44.2.md`.
