# UPGRADE REPORT — App Builder for Pi SoloHost v1.43.1
Nền: 1.43.0 (hybrid). Mục tiêu giữ nguyên: app quốc tế tinh gọn, đa ngôn ngữ, trả lời chat theo ngôn ngữ người dùng, AI tạo app thực sự hữu ích cho người dùng phổ thông.

## 1. Phân tích bản 1.43.0 (trước khi sửa)
| Điểm | Thực trạng (ĐỌC CODE / ĐÃ CHẠY) |
|---|---|
| Tài liệu đính kèm → Panel | Giao diện chỉ gửi **tên file** cho AI Panel (`attachmentNames`), không gửi nội dung; `PanelIntake` (đọc tài liệu) chỉ nối với panel cũ. Panel lập plan khi chưa đọc tài liệu. |
| Hiển thị tin nhắn kèm file | Bong bóng người dùng chỉ có chữ; gửi file không kèm chữ thì **không có bong bóng nào** (`add()` bỏ qua tin rỗng). |
| Độc bản/bảo mật | `runUniquenessAndSecurityGate` chỉ báo cáo, ở nhánh tạo từ đầu còn chạy **không có template** nên không so sánh; không có bước bắt buộc đổi bí mật/DB/định danh/bảng màu. Template `commerce` mang theo `ADMIN_PASSWORD \|\| 'admin1234'`, tên DB `app.db`, không có bí mật riêng. |
| Quy tắc `sql-string-interpolation` | Báo nhầm trên văn bản thường (chữ "update/delete" gần `${...}` trong chuỗi cookie của `auth.js`) → mọi app từ template commerce bị gắn cờ "high". |
| Cổng bảo mật phát hành | `.env` trong thư mục source bị chặn (`secret-env-file`, BLOCK_PUBLIC_RELEASE). Vì vậy bí mật riêng của app **không được đặt trong source**. |
| Giao tiếp Panel→Builder | Đã khá hoàn chỉnh: UPTC, Task Contract v3, evidencePack (excerpt + hash + drift check), scope reconcile, `codeAround` cho sửa lỗi. Khoảng trống: không mang nội dung tài liệu người dùng; `contextDigest` ≤1500 ký tự chưa có mục "Docs". |
| Test nền 1.43.0 | 1307 test: 1265 pass, 34 fail, 8 skip. |

## 2. ĐÃ LÀM (v1.43.1)
**A. Tài liệu đính kèm — Panel đọc thật, tin nhắn hiển thị kèm tài liệu**
- `src/panel/attachment-digest.js` (mới): đọc hiểu không tốn token AI cho ZIP (stack, scripts, deps, entrypoint, cây file, README), ảnh (định dạng + kích thước), txt/md (tiêu đề, danh sách), json (khóa), csv/tsv (cột, số dòng), pdf/docx/xlsx (qua bộ trích sẵn có). Che bí mật (`redactText`), không mở file thực thi, giới hạn 8 file và 7.000 ký tự.
- `POST /api/panel/attachments/digest` (mới, `panel/routes.js`): dùng lại kiểm tra an toàn ZIP của intake (zip-slip, bom, symlink).
- `panel/service.js`: đưa bản tóm tắt vào prompt lập kế hoạch (khung `UNTRUSTED_DATA`, là dữ liệu chứ không phải lệnh); lưu 30 phút theo dự án; `createMission` gắn vào brief mission; `planner.js` + `task-contract-v3.js` đưa mục `Docs:` vào `contextDigest` để mọi task, mọi lần gọi AI rời rạc đều mang thông tin tài liệu.
- `public/app.js` + `styles.css`: bong bóng người dùng hiện thẻ tài liệu (biểu tượng/ảnh thu nhỏ, tên, dung lượng, chạm ≥44px, RTL), kể cả khi chỉ gửi file (hiện câu mặc định theo ngôn ngữ). Trước khi gọi Panel hiện "Đang đọc tệp của bạn…"; đọc lỗi thì thông báo nhẹ nhàng và vẫn gửi tiếp.
- `public/locales/*.json` (14 ngôn ngữ): thêm `attach.reading`, `attach.defaultRequest`, `attach.readPartial`.

**B. Độc bản và bảo mật bắt buộc**
- `src/jobs/originality.js` (mới) — Originality & Security Contract:
  1. `personalizeApp()` luôn chạy, không tốn token, idempotent, xác định theo dự án: bí mật riêng (SESSION/JWT/COOKIE/CSRF/ENCRYPTION/ADMIN_PASSWORD… và `INSTANCE_ID`), thay mọi `process.env.X || 'literal'` cho bí mật nội bộ bằng giá trị ngẫu nhiên theo tiến trình, đổi tên file SQLite theo app, tên package riêng + `private:true`, `.env` vào `.gitignore`, làm sạch `.env.example`, xoay bảng màu thương hiệu **chỉ khi vẫn là bảng màu của template** (màu người dùng/AI đã chọn không bị đụng). Không bao giờ tạo khóa của nhà cung cấp ngoài (OpenAI, Stripe…).
  2. `evaluateOriginality()`: độ giống template từng file giao diện (≥72%), tỉ lệ tiêu đề/nút còn nguyên chữ template, bí mật còn mặc định, tên DB chung, tên package chung, bảng màu chưa đổi, quét bảo mật tĩnh.
  3. `originalityRewriteInstruction()`: danh sách bắt buộc AI viết lại (giao diện, nội dung, màu, chữ theo ngôn ngữ người dùng) nhưng giữ nguyên API/DB/đóng gói.
- Bí mật riêng lưu **ngoài source** tại `metadata/app-secrets.env` (quyền 600); `runtime/native-preview.js` nạp khi chạy (`loadAppSecretsEnv`, envOverrides vẫn ưu tiên). Lý do: `.env` trong source bị cổng phát hành chặn.
- `jobs/pipeline.js`: gọi `personalizeApp` sau khi điền template (create_app và hai nhánh template của mission_task) và sau khi Agent tạo từ đầu; thêm bước cưỡng chế sau pass tùy biến: nếu còn giống template thì chạy **một** lượt AI viết lại các file được chỉ định, đánh giá lại, lưu `originality-report.json`; còn không đạt thì đánh dấu `originality_pending` và hạ điểm chất lượng (≤55) như khi template còn nguyên.
- `jobs/uniqueness-security-gate.js`: thu hẹp quy tắc `sql-string-interpolation` để chỉ khớp câu SQL thật (`SELECT … FROM`, `INSERT INTO`, `UPDATE … SET`, `DELETE FROM`).

**C. Hoàn thiện phần còn lại từ 1.43.0**
- Test P1.1: `_core` là scaffold không có seed theo thiết kế (đã xác minh server đọc `readJsonSafe(…, {})` và không có nơi nào sinh `_core/data/seed.json`); test được sửa cho đúng nghĩa và thêm P1.1b khẳng định không có seed giả. Không tạo file giả.

## 3. KIỂM THỬ
| Hạng mục | Kết quả |
|---|---|
| Bộ test mới `v1431-attachments-originality` | 15/15 PASS |
| Toàn bộ test 1.43.1 | 1323 test: 1281 pass, 34 fail, 8 skip |
| Toàn bộ test 1.43.0 (baseline, cùng máy) | 1307 test: 1265 pass, 34 fail, 8 skip |
| So sánh tập test fail | P1.1 từ FAIL → PASS; `PanelDispatcher completes auto loop…` fail ngẫu nhiên ở **cả hai bản** (đo 14 lần: 1.43.0 fail 5, 1.43.1 fail 4) → không do thay đổi này |
| Mô phỏng end-to-end (`sim-harness/run-all`) | Giống hệt baseline: 4 PASS, 2 FAIL cũ (kịch bản viết cho chế độ agent-only, nay lõi JSON hoàn thành nên không còn "non-done") |
| Trình duyệt thật 390×844 | Đính kèm 3 file + chữ → 3 thẻ trong bong bóng (1 ảnh thu nhỏ), `POST /api/panel/attachments/digest` 200 trước `POST /api/panel/chat`; chỉ gửi file → có bong bóng với câu mặc định tiếng Việt |
| Tạo app từ template `domain-commerce` (AI giả lập) | Bí mật nằm ngoài source, không có `.env` trong source, đổi tên DB/package, bỏ mặc định `admin1234`; khi AI giả lập không viết lại được giao diện thì cổng báo đúng `quality gate did not pass` |

## 4. CHƯA LÀM / CHƯA KIỂM (NOT_TESTED)
- Chưa chạy với model AI thật: chất lượng bản viết lại giao diện độc bản và chất lượng lập plan từ tài liệu mới được kiểm bằng giả lập.
- Ảnh: Panel chỉ biết loại/kích thước; chưa mô tả nội dung ảnh bằng vision. Chưa có OCR cho PDF quét.
- `.docx/.xlsx` có bộ đọc nhưng ô chọn file chưa cho chọn hai định dạng này (accept hiện: zip, pdf, txt, md, json, csv, ảnh, mã nguồn…).
- Khi chưa có AI (thẻ "Kết nối AI"): ý tưởng được giữ, nhưng chưa xác nhận tài liệu đã chọn có được giữ lại qua bước kết nối (ĐỌC CODE: danh sách file được làm trống khi gửi).
- Bí mật riêng mới được nạp ở chạy thử/sandbox. Khi **xuất ZIP / xuất bản lên SoloHost** chưa sinh bí mật riêng cho môi trường triển khai (mã không còn mặc định cứng, dùng giá trị ngẫu nhiên theo tiến trình nên phiên đăng nhập mất sau khi khởi động lại).
- Cổng bảo mật tĩnh (`security-static-scan`) vẫn chỉ cảnh báo, chưa chặn.
- Nhãn mới của Plan View vẫn dùng `uiT(key, fallback)` (chưa đưa vào locale).
- 34 test fail nền từ trước (xem mục 3) chưa được xử lý.

## 5. Thay đổi ngoài phạm vi và lý do
- `uniqueness-security-gate.js` (quy tắc SQL): sửa báo nhầm, nếu không mọi app từ template commerce bị gắn cờ high.
- `native-preview.js`: một điểm nạp bí mật; cần để bí mật không nằm trong source.
- `public/locales/*.json`: thêm 3 khóa dịch cho đủ 14 ngôn ngữ (không đụng `src/i18n/`).
- Giữ nguyên: `src/projects/`, `src/ai/providers/`, `src/i18n/`, `solohost/`, toàn bộ Agent tool-calling, giao diện hiện có.
