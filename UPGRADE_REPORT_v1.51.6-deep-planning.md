# UPGRADE REPORT — App Builder for Pi SoloHost v1.51.6-opt
## Deep Planning – Fast Execution

**Nguồn:** `app-builder-pi-solohost-v1.51.6-opt.zip`  
**Phạm vi:** AI Panel Coordinator, pre-plan investigation, planning quality, Builder handoff và mission auto-start.  
**Nguyên tắc:** Gia cố module hiện hữu; không tạo Pipeline/Coordinator mới.

## 1. Đã thực hiện

### A. Gỡ các giới hạn lập kế hoạch ngắn
- Bỏ cơ chế tự ép kế hoạch mặc định về 5/6 task.
- Bỏ ép quick-fix về tối đa 4 task trong PanelPlanner.
- Bỏ giới hạn parser Coordinator chỉ giữ 9 bước.
- Bỏ ưu tiên prompt 3–5 bước.
- Cho phép kế hoạch thích ứng đến **200 task trong một Mission** (gồm bước nghiệm thu cuối). Đây là trần vận hành an toàn hiện tại, không phải mục tiêu số bước; hệ thống không còn ép mọi yêu cầu vào kế hoạch ngắn.

### B. Điều tra trước khi lập kế hoạch
- Tăng pre-plan recon mặc định lên 16.000 ký tự, tối đa 18.000.
- Yêu cầu đọc 12 file liên quan cho yêu cầu thông thường và tối đa 16 file cho yêu cầu phức tạp.
- Tăng outline lên 12 file; mở rộng impact analysis và memory context.
- Mở rộng inventory hiển thị lên 160 đường dẫn.
- Tăng `read_file` tối đa 16 file/lượt và `outline` tối đa 12 file/lượt.
- Tăng template snapshot lên 32 file và 36.000 ký tự.
- Với lượt lập kế hoạch, tăng Read Tool budget lên 48 lệnh; khi hết budget, Coordinator phải tổng hợp từ bằng chứng đã có, không tiếp tục gọi tool vô hạn.
- Với app mới, Coordinator được dùng `web_search`/`web_read` để tra cứu tài liệu công khai khi cần; không cấp quyền đọc file dự án chưa tồn tại.

### C. Tăng năng lực suy nghĩ và kiểm định Plan
- `PANEL_PLANNING` được cấp tối đa 12.288 output tokens và 90 giây cho mỗi lượt gọi.
- Giữ trần timeout 90 giây/lượt; kế hoạch dài có thể dùng nhiều lượt điều tra/kiểm định thay vì kéo dài một request vô hạn.
- Thêm `reviewCoordinatorPlan()` để validate kế hoạch Coordinator theo schema hiện tại và kiểm tra dependency, target, phạm vi, tiêu chí nghiệm thu.
- Với kế hoạch phức tạp, rủi ro cao hoặc bằng chứng yếu, chạy một lượt Critic độc lập để phản biện tính đầy đủ. Không tạo Planner thứ hai.
- Prompt yêu cầu liệt kê mọi nhiệm vụ cần thiết, không gộp việc khác nhau chỉ để giảm số bước.
- Với app mới, target không nằm trong template inventory được đánh dấu là file cần tạo mới để không bị validator nhầm là file không tồn tại.

### D. Bỏ duyệt Plan thủ công, vẫn giữ an toàn
- Bỏ yêu cầu `requireBriefConfirmation` như một bước duyệt kế hoạch.
- Coordinator chỉ hỏi lại khi có `clarificationRequired` hoặc trả marker `<clarification>` cho quyết định thiết yếu chưa thể suy luận an toàn.
- Các Mission do Coordinator tạo cho luồng `coordinator_plan`, `create_app`, `quick_fix`, `full_plan` được Coordinator xác nhận nội bộ và tự động bắt đầu Builder.
- Không giả mạo `approvedByUser: true`: lưu riêng `approval.by = coordinator`, `approvedByCoordinator = true`, `approvedByUser = false`.
- Giữ xác minh `planHash`.
- Giữ yêu cầu xác nhận riêng cho task rủi ro cao / thao tác phá hủy; tự động chạy Plan không đồng nghĩa tự động cho phép xóa dữ liệu hoặc hành động nguy hiểm.

### E. Kiểm thử bổ sung
- Thêm `tests/v1516-deep-planning.test.js`.
- Cập nhật test v1.51.5 về template research tools và timeout lập kế hoạch theo hành vi mới.

## 2. File đã thay đổi

1. `src/panel/planner.js`
2. `src/panel/service.js`
3. `src/panel/recon.js`
4. `src/panel/tools.js`
5. `src/panel/template-inspector.js`
6. `src/panel/dispatcher.js`
7. `src/panel/budget.js`
8. `src/ai/hub/hub.js`
9. `tests/v1515-planning-speed-and-anti-template.test.js`
10. `tests/v1516-deep-planning.test.js` (mới)
11. `UPGRADE_REPORT_v1.51.6-deep-planning.md` (mới)

## 3. Phần được giữ nguyên

Đối chiếu với ZIP gốc cho thấy không có thay đổi trong:
- `src/i18n/`
- `src/ai/providers/` (Gemini, DeepSeek và các provider)
- `providers/`
- `solohost/`
- `public/locales/`
- `package.json` và `package-lock.json`

Không thay đổi timeout của Builder, giao thức SoloHost, hay tạo Pipeline/Agent execution path mới.

## 4. Kết quả kiểm tra

| Kiểm tra | Kết quả |
|---|---|
| `node --check` tất cả file JS đã sửa | PASS |
| `npm run build` | PASS |
| `npm run lint` | PASS — 3/3 khi tạm dùng Acorn từ Node toolchain của môi trường; không phải clean npm install |
| `tests/v1516-deep-planning.test.js` | PASS — 6/6 |
| `tests/panel-planner-schema.test.js` | PASS — 2/2 |
| `tests/panel-budget.test.js` | PASS — 2/2 |
| `tests/v1416-hub-routing.test.js` | PASS — 5/5 |
| Nhóm test mục tiêu kết hợp | PASS — 15/15 |
| `npm ci --no-audit --no-fund` | NOT_COMPLETED — registry DNS trả `EAI_AGAIN`; môi trường không tải được dependency `yaml` |
| `npm test` toàn bộ | NOT_COMPLETED — thiếu dependency `yaml` do npm ci không hoàn tất; tiến trình test hết thời gian. Một số assertion không liên quan cũng xuất hiện, chưa đủ căn cứ quy kết cho thay đổi này hoặc cho bản gốc |
| `npm run test:engineering` | NOT_COMPLETED — một số test chạy được, nhưng nhóm cần `yaml` bị chặn và lệnh hết thời gian |
| Real API / real provider / browser QA | NOT_TESTED — không dùng API key thật và không giả lập kết quả PASS |

**Lưu ý:**
- `npm ci` không hoàn tất vì npm registry DNS trả `EAI_AGAIN`; thiếu package `yaml` và các dependency khác.
- Để chạy nhóm test mục tiêu, môi trường tạm dùng package Acorn có sẵn trong Node toolchain; không đưa `node_modules` vào ZIP.
- `npm test` đã được thử nhưng không hoàn tất do thiếu dependency và hết thời gian; có thêm một số assertion không thuộc file sửa đổi báo lỗi, chưa đủ cơ sở xác định đó là lỗi có sẵn hay do môi trường.
- Các test đơn vị có dùng stub AI để kiểm tra logic phản biện/định tuyến. Không coi đó là kiểm thử tích hợp với Gemini, DeepSeek hoặc nhà cung cấp thật.

## 5. Phần chưa hoàn tất / còn giới hạn

- Chưa thể chạy đầy đủ test suite vì môi trường không tải được dependency từ npm registry.
- Chưa kiểm thử luồng tự động chạy Mission với một Builder job thật; phần phân quyền Coordinator đã được kiểm tra bằng unit/static test, cần chạy integration test khi dependency được cài đầy đủ.
- Chưa thực hiện kiểm thử browser/UI thực tế.
- Trần vận hành hiện tại là 200 task/Mission; không còn giới hạn nhỏ 4/5/6/9 bước. Nếu một dự án vượt quy mô này, cần thiết kế chia Mission theo giai đoạn thay vì tăng trần vô hạn.
- Tra cứu web chỉ được gọi khi AI thấy thông tin bên ngoài cần thiết; không bắt buộc gọi web cho mọi yêu cầu.

## 6. Đánh giá cuối

Đã triển khai phần cốt lõi của hướng **Deep Planning – Fast Execution** trên kiến trúc hiện tại:
- Coordinator điều tra rộng hơn trước khi lập kế hoạch.
- Kế hoạch không còn bị ép ngắn.
- Có bước kiểm định độc lập cho kế hoạch phức tạp.
- Builder được giao nhiệm vụ tự động khi yêu cầu rõ.
- Người dùng chỉ cần trả lời khi thiếu quyết định thiết yếu.
- Ranh giới an toàn cho hành động rủi ro cao vẫn được giữ.

Không tuyên bố toàn bộ sản phẩm đã được kiểm thử hoàn chỉnh vì `npm ci`, full suite, real provider và browser QA chưa hoàn tất.
