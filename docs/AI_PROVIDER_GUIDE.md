# Hướng dẫn kết nối nhà cung cấp AI (`v1.39.0`)

Mở nút **Settings (⚙)** để dùng **AI Provider Center**.

## 1. Chế độ Cơ bản (mặc định)
1. **Tab Kết nối (`Connect`)**: Chọn nhà cung cấp (17 nhà cung cấp tích hợp sẵn + danh mục mở rộng), dán API key, nhấn **↻ Load models** hoặc **＋ Add**. App sẽ tự kiểm tra kết nối và dò mô hình thật.
2. **Tab Danh mục (`Catalog`)**: Tìm kiếm theo tên, lọc theo gói (`FREE FOREVER`, `FREE TIER`, `TRIAL`, `PAID`, `LOCAL AI`, `UNKNOWN`), lọc **Không cần thẻ** hoặc chọn từ **Gợi ý nhanh**. Nhấn **Kết nối** để chuyển thẳng về form (app không tự bật nhà cung cấp).
3. **Tab Hướng dẫn (`Guide`)**: Xem quy trình 8 bước bằng chữ kèm đường dẫn chính thức tới trang tạo khóa và ngày `verified`.
4. **Tab Sử dụng & Sức khỏe (`Usage & Health`)**: Xem 7 trạng thái kết nối thực tế (`Healthy`, `Connected`, `Degraded`, `Auth error`, `Quota exceeded`, `Unavailable`, `Unknown`), kiểm tra sức khỏe tất cả kết nối, và xem số lượng token (`measured` / `mixed` / `unknown`).

## 2. Chế độ Nâng cao (`Advanced`)
Bật nút **Advanced** để mở tab **Routing & Keys**:
- **Chính sách điều phối**: Chọn `AUTO`, `MANUAL`, `TASK`, `COST_AWARE`, hoặc `QUALITY_AWARE`.
- **Bảo vệ chi phí**: Mặc định app **không** tự động chuyển sang nhà cung cấp `PAID` khi hết hạn mức trừ khi bạn chủ động tích cho phép.
- **Bảo vệ quyền riêng tư**: Có thể chặn gửi dữ liệu nhạy cảm tới nhà cung cấp có nhãn **Có thể lưu/huấn luyện**.
- **Quản lý nhiều khóa**: Thêm khóa dự phòng có nhãn, chuyển đổi khóa hoạt động, xóa khóa, theo dõi khóa bị thu hồi.
- **Sao lưu & khôi phục mã hóa**: Xuất/nhập file sao lưu được bảo vệ bằng mật khẩu (tối thiểu 8 ký tự). Không bao giờ xuất khóa dạng rõ.

## 3. Chạy AI nội bộ (Ollama / Personal AI Hub)
- Với **Ollama**: chọn `Ollama (Local)`, dùng `http://127.0.0.1:11434/v1`.
- Với thiết bị khác trong mạng LAN dùng HTTP: tích **Tin cậy mạng nội bộ (HTTP/LAN)** trước khi kết nối.
- Với **Personal AI Hub**: tích **Personal AI Hub** để chỉ gửi header `X-Personal-AI-Key` tới hub của bạn.

## 4. Tách khóa mã hóa chủ (tùy chọn nâng cao trên Pi)
Để tách khóa mã hóa khỏi thư mục dữ liệu `data/`, cấu hình một trong hai biến môi trường:
- `AI_HUB_MASTER_KEY` (khóa chủ 32-byte hex/base64 hoặc passphrase mạnh)
- `AI_HUB_KEY_FILE` (đường dẫn file khóa nằm ngoài `data/`)

Dữ liệu danh mục gốc được trích dẫn từ **Awesome Free AI APIs by @RitOnchain** (CC BY 4.0). Xem `ATTRIBUTION.md`.
