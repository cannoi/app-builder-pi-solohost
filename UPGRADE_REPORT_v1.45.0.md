# Báo cáo nâng cấp — App Builder for Pi SoloHost v1.45.0

## 1. Đã hoàn thành & đạt kiểm thử (DONE)

1. **Tab `🖥 Desktop` mở Preview toàn màn hình thật**
   - Bấm **`Desktop`** trên Preview sẽ tự động kích hoạt chế độ toàn màn hình (`setDesktopFullscreen(true)`) ở độ rộng desktop thật, phủ gọn App Builder kèm nút **`← Trở về`** rõ ràng (và phím `Esc`).
   - Bấm **`Mobile`** hoặc **`← Trở về`** thoát chế độ toàn màn hình và quay lại khung di động gọn gàng.
   - Thanh đầu Preview trong chế độ toàn màn hình được cho phép xuống dòng (`flex-wrap: wrap`) để không bị khuất nút trên màn hình điện thoại hẹp.

2. **Thay nút chọn phần tử: bỏ hẳn `⌖`, dùng `👆 Chọn` / `👆 Pick`**
   - Đã loại bỏ hoàn toàn ký hiệu `⌖` khỏi `public/index.html` và `public/app.js`, thay bằng biểu tượng **`👆`** kèm nhãn ngắn gọn hiển thị rõ trên cả Mobile và Desktop (bỏ quy tắc ẩn `#previewInspectLabel` trên mobile).
   - Đã đồng bộ nhãn ngắn `preview.pickElement` trên đầy đủ **14 ngôn ngữ** (vi: `Chọn`, en: `Pick`, id: `Pilih`, fil: `Piliin`, es: `Elegir`, pt-BR: `Escolher`, hi: `चुनें`, ar: `اختيار`, tr: `Seç`, zh: `选择`, ja: `選択`, ko: `선택`, fr: `Choisir`, de: `Wählen`).

3. **Chỉ giữ 1 bảng Plan nhúng duy nhất trong ô chat**
   - Hợp nhất cả hai trạng thái **duyệt kế hoạch** (`builder_plan`, `waiting_user`) lẫn **theo dõi tiến độ thực thi** (`builder_job`, `running`/`paused`/`blocked`) vào duy nhất `#embeddedPlanHost` bên trong `#chat` (kèm công tắc Auto Bật/Tắt gọn gàng).
   - Ẩn/chặn thẻ Plan cũ trùng lặp (`renderPlanApprovalCard` và `renderOrchestratorCard`) khi `#embeddedPlanHost` đang hoạt động. Khi hoàn tất/hủy, bảng nhúng chuyển gọn thành thẻ tóm tắt kết quả.

4. **Khắc phục lỗi Plan nâng cấp/fix quá ngắn và báo xong nhưng không đổi file**
   - `src/upgrade/engine.js` (`resolveEmptyUpgradePlan`): sửa 2 lỗi gốc nghiêm trọng:
     - Trước đây chỉ kiểm tra `plan.files`, bỏ sót hoàn toàn `plan.edits` → nay tính cả `files` và `edits` là thay đổi thật.
     - Regex `claimsChangeNeeded` trước đây chỉ nhận tiếng Anh → nay nhận cả tiếng Việt/đa ngôn ngữ (`sửa`, `cần`, `lỗi`, `thiếu`, `nâng cấp`, `thêm`, `đổi`, `xóa`, `khắc phục`, `không hoạt động`, ...), ngăn chặn việc trả về `COMPLETED_NO_CHANGE` giả khi kế hoạch cần sửa code.
   - `src/jobs/pipeline.js`: sửa lỗi gán lại biến `const replanned` thành `let replanned` ở nhánh replan, và trích xuất các bước thực tế từ nội dung kế hoạch AI trả về trong chế độ `planOnly`.
   - `src/panel/service.js`: tăng cường yêu cầu khi lập kế hoạch cho app hiện có (`isCoordinatorPlan`) phải khảo sát file thật và trả ít nhất 3 bước hành động cụ thể kèm đường dẫn file đích & tiêu chí kiểm chứng (không trả tóm tắt 1–2 dòng mơ hồ).

5. **Khắc phục nguyên nhân gốc `.gitignore` & khôi phục trọn bộ 92 AI Provider + 10 domain seed**
   - Nguyên nhân gốc: dòng `data/` không neo gốc trong `.gitignore` đã vô tình loại bỏ cả `src/ai/hub/data/` lẫn `templates/domains/*/data/` khỏi kho mã nguồn.
   - Đã đổi `data/` thành `/data/` trong `.gitignore` (vẫn bảo vệ dữ liệu runtime ở thư mục gốc).
   - Khôi phục đầy đủ bằng script chuẩn của dự án (`scripts/import-awesome-free-ai-apis.mjs` từ nguồn `RitOnchain/awesome-free-ai-apis`, CC BY 4.0):
     - **92 nhà cung cấp AI** (`17` tích hợp sẵn + `75` nguồn mở tương thích OpenAI)
     - **442 model**
     - **9 lựa chọn đề xuất tối ưu**
     - Kiểm định `validateCatalogData`: `ok=true`, `0` lỗi, `0` cảnh báo.
   - Khôi phục đầy đủ **10 file `templates/domains/*/data/seed.json`** (`clinic`, `cms`, `commerce`, `community`, `crm`, `education`, `finance`, `games`, `restaurant`, `tasks`).

## 2. Phân tích tối ưu quy trình làm việc cho người dùng phổ thông

1. **Một dòng chat, 3 bước rõ ràng**: `Mô tả ý tưởng / chọn phần tử (👆 Chọn)` → `Duyệt & theo dõi trên 1 bảng Plan nhúng (Auto Bật/Tắt)` → `Xem thật (Mobile / Desktop toàn màn) & Xuất bản`.
2. **Loại bỏ điểm gây nhầm lẫn**: Không còn 2 bảng Plan lặp nhau, không còn ký hiệu `⌖` ẩn chữ, không còn tab Desktop thu nhỏ khó nhìn, và không còn báo "hoàn tất" rỗng khi chưa đổi file.
3. **Sẵn sàng đa nhà cung cấp miễn phí**: Danh mục 92 provider + 442 model được khôi phục giúp người dùng phổ thông có nhiều lựa chọn khóa API miễn phí/tương thích OpenAI ngay khi mở Trung tâm AI Provider.

## 3. Chưa làm / chưa kiểm thử (NOT_TESTED / LIMITATIONS)

- **Kiểm thử trên điện thoại vật lý (iOS Safari / Android Chrome)**: `NOT_TESTED` (chỉ kiểm thử mã nguồn/unit test/HTTP trên container).
- **Gọi Vision live & gọi AI thực bằng key trả phí**: `NOT_TESTED` (không dùng khóa bí mật ngoài).
- **Test nén ZIP bằng lệnh `zip` CLI của hệ điều hành**: `SKIP` nếu môi trường container không cài sẵn binary `zip` (đóng gói ZIP tải về của dự án dùng script/Node ZIP sạch).

## 4. Các thay đổi ngoài phạm vi trực tiếp & lý do

- `.gitignore`: chỉ sửa 1 ký tự (`data/` → `/data/`) để ngăn việc bỏ sót `src/ai/hub/data/` và `templates/domains/*/data/` khi đưa mã nguồn lên repo/đóng gói.
- Toàn bộ `src/ai/providers/`, `src/i18n/`, `src/projects/`, `solohost/`, `/data/`, `projects/`, `.env`, `metadata.json` được giữ nguyên.
