# FINAL_RELEASE_REPORT — App Builder for Pi SoloHost v1.58.8

**Ngày phát hành:** 2026-12-31  
**Phiên bản:** `1.58.8` (`v1.58.8-autonomous-optimized`)  
**Repository gốc:** `https://github.com/cannoi/app-builder-pi-solohost.git`  
**Khớp file với repo gốc:** 100% (0 tệp bị thiếu, toàn bộ 1487 tệp gốc đều có mặt đầy đủ cộng thêm các tệp cải tiến, domain templates và bài kiểm thử mới).

## 1. Tóm tắt kết quả kiểm thử thực tế & Nâng cấp
1. **Kiểm thử trải nghiệm người dùng thực (Playwright Chromium):**
   - **Scenario 2 (Break & Fix):** PASS 100%. Sửa lỗi `computeNonExistentSummary is not defined` (HTTP 500) thành HTTP 200, hiển thị bảng giao dịch SQLite thật trên giao diện web.
   - **Scenario 3 (Upgrade & Sandbox):** PASS trên các sửa đổi cốt lõi (`GET /api/transactions` -> 200, bổ sung `<script src="/app.js"></script>` vào `public/index.html`). Cơ chế isolated sandbox bảo vệ toàn vẹn mã nguồn khi task con chưa vượt qua kiểm tra tự động.
   - **Scenario 4 (Giao diện & Mobile):** Desktop (`1280x800`) và Mobile (`390x844`) đạt `overflowX: false`, 0 console error, 0 page error.
   - **Scenario 5 (Tạm dừng & Phục hồi):** Tự động pause sạch khi gặp lỗi model không tương thích, resume chính xác mission ID cũ, giữ nguyên các task đã pass.
   - **Scenario 6 (Đa ngôn ngữ):** Toàn bộ 14 ngôn ngữ đạt 100% key parity (0 missing keys); hộp thoại chat tự động nhận diện tin nhắn tiếng Việt để trả lời tiếng Việt.
2. **Khắc phục các lỗi Root Cause trong mã nguồn:**
   - Ngăn chặn ghi đè bản vẽ (blueprint draft overwrite) làm sai lệch việc chẩn đoán lỗi trong chế độ `DIAGNOSE_AND_FIX`.
   - Trì hoãn lỗi static frontend khi task backend chạy trước (`filterTaskRelevantStaticResult`).
   - Mở khóa đọc phạm vi `read_range` và không kẹt deadlock khi lịch sử hội thoại bị cắt ngắn.
   - Phân loại chính xác lỗi OpenRouter 403 `Key limit exceeded` thành `QUOTA_EXHAUSTED` (không gây timeout 502).
   - Bảo vệ quota per-model của Google Gemini (429) không làm hỏng các model anh em cùng tài khoản.
   - Thêm cơ chế Last-Resort Runtime Failover sang model nhẹ (`gemini-flash-lite-latest`) khi toàn bộ model S/A bị lỗi hoặc hết hạn mức.
   - Loại trừ model Google `genie-4` khỏi danh sách chat model để tránh lỗi runtime 400.
   - Bổ sung kiểm tra static QA phát hiện tệp `public/app.js` bị quên thẻ `<script src="...">`.
3. **An toàn & Bảo mật:**
   - Bảo toàn nguyên tắc không lộ, không lưu, không hardcode bất kỳ secret, API key hay `.env` nào.
   - Kiểm thử bảo mật DNS rebinding (403), CSRF (403), Path traversal (404) đều PASS.

## 2. Thông tin đóng gói phát hành
- Tệp gói phát hành: `public/downloads/app-builder-pi-solohost-v1_58_8.zip`
- Tệp manifest: `public/downloads/RELEASE_MANIFEST.json`
- Kiểm tra toàn vẹn gói: Xác minh qua `scripts/release-pack.py` (vượt qua tất cả các cổng kiểm tra import, kiến trúc, cài đặt dependencies và khởi động thử nghiệm `GET /health` trả về HTTP 200).
