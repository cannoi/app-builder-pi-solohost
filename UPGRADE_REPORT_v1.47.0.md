# Báo cáo nâng cấp App Builder — Pi SoloHost v1.47.0

## 1. Phân tích nguyên nhân gốc rễ từ phiên làm việc & SQLite (`data/factory.db` + `projects/quan-ly-chi-tieu-gia`)

Qua kiểm tra trực tiếp lịch sử phiên làm việc và dữ liệu SQLite của dự án `quan-ly-chi-tieu-gia`, các yêu cầu của người dùng phần lớn không hoàn thành hoặc Plan bị trộn nội dung cũ do **5 nguyên nhân kỹ thuật liên hoàn**:

1. **Plan sau bị trộn nội dung Plan trước & không thay thế task cũ:**
   - Trong `public/app.js`, mỗi khi `state.pendingApprovalPlan` vẫn còn, tin nhắn mới gửi lên lại bị tự động nối thêm `[Trước đó: ...]` và gắn cờ `isRevision: true` ngay cả khi người dùng hỏi một yêu cầu hoàn toàn mới.
   - Trong `src/panel/service.js`, hệ thống lại tự động chọn `latestDraftSummary` làm `pendingPlan` (chỉ vì bản nháp trước vẫn ở trạng thái `draft` chưa được đóng), rồi giữ nguyên tiêu đề và ghép nối tiếp.
   - Khi cập nhật Plan trong `src/panel/service.js` có gọi `this.store.replaceTasks(...)`, nhưng phương thức `replaceTasks` **chưa hề tồn tại** trên `MissionStore` (`src/panel/missions.js`), khiến task cũ không bị thay thế và `approved` đôi khi không đóng mission `draft` cũ trong `src/api/routes.js`.

2. **Nội dung Plan quá ngắn, khó hiểu ý AI đã nhận ra gì & thiếu nút Xem chi tiết:**
   - Nhắc trong câu chữ *"xem trong chi tiết"* nhưng card Plan trong chat (`renderPlanApprovalCard` tại `public/app.js`) hoàn toàn **không có nút Xem chi tiết / khung mở rộng chi tiết**.
   - Card ngắn chỉ hiện 1–2 dòng mục tiêu chung, không nêu rõ: AI hiểu người dùng muốn làm gì, các hạng mục cụ thể đã nhận diện, danh sách bước, file dự kiến chạm tới và tiêu chí kiểm tra sau build.

3. **Ngôn ngữ tự nhiên (NLU) chưa trích xuất rõ ràng ý định đa ngôn ngữ:**
   - Yêu cầu đời thường kiểu *"thêm nút chọn 7 ngôn ngữ phổ biến"*, *"đổi màu tím"*, *"sửa nút lưu chưa hoạt động"* không được tách trước thành danh sách ý chính/hạng mục/kỳ vọng để truyền vào Coordinator AI nên AI dễ tóm tắt chung chung.

4. **Vòng lặp Agent bị ngắt sớm ở bước 2 với `0 writes` (`no_progress`) trước khi tới lượt ép ghi code:**
   - `src/agent/native-tool-loop.js` ngắt vòng lặp với `stopReason = 'no_progress'` khi `writesChanged === 0 && zeroProgressTurns >= 2 && iteration >= L.maxNoWriteIterations`.
   - Trong `src/agent/agent-create.js`, `runAgentEdit` (chế độ đầy đủ) và `runAgentRepair` lại đặt `maxNoWriteIterations: 2`, khiến Agent bị dừng ngay ở lượt 2 sau 2 lượt đọc file kiểm tra mã nguồn — **trước cả lượt 3** nơi `maxReadOnlyConsecutive: 2` bật cờ `forceWriteTurn = true` để ép ghi file.

5. **Báo cáo hoàn thành giả xanh (`DONE` / `1 changed file(s) promoted`) dù 0 dòng code tính năng được sửa:**
   - Khi Agent dừng `NO_CHANGE` vì `no_progress` trên một ứng dụng vốn đang chạy khỏe mạnh (`baselineScore === 0`, `problemNote === ''`), `improveProjectInner` (`src/jobs/pipeline.js`) bỏ qua retry và trả về `OUTCOMES.NO_CHANGE`.
   - Tiếp đó `runBuilderChat` (`src/jobs/pipeline.js`) chỉ coi `ROLLED_BACK` và `NEEDS_ACTION` là `failed`, nên vô tình đánh dấu `improve` là `done` và để sandbox promote file phụ/telemetry báo hoàn thành giả dù tính năng yêu cầu chưa được làm.

---

## 2. Những gì đã hoàn thành trong bản `v1.47.0`

- **Chống trộn Plan cũ & đóng sạch bản nháp (`src/panel/missions.js`, `src/panel/service.js`, `src/api/routes.js`, `public/app.js`):**
  - Bổ sung `MissionStore.replaceTasks(missionId, tasks, planVersion)` và `MissionStore.supersedeDraftMissions(projectId, ...)`.
  - Tách rạch ròi **yêu cầu mới độc lập** (`isRevision: false`) với **lệnh sửa lại kế hoạch đang chờ** (`isRevision: true` hoặc từ khóa sửa kế hoạch). Yêu cầu mới tự động hủy (`cancelled`) bản nháp cũ chưa duyệt, không nối chuỗi ngữ cảnh cũ.
  - Khi duyệt Plan (`approvedPlan === true`) qua `/api/chat` hoặc `/api/projects/:id/chat`, `closeApprovedDraftMission` chuyển trạng thái `draft` sang `done`/`approved` để không làm nhiễu các lượt yêu cầu tiếp theo.
- **Nâng cấp NLU đa ngôn ngữ & chất lượng nội dung Plan (`src/panel/intent.js`, `src/panel/service.js`):**
  - Thêm `looksLikePlanRevision(message)` và `analyzeNaturalRequest(message, opts)` để trích xuất `actionKind`, số lượng/thành phần cụ thể (`extractedItems` như *"7 ngôn ngữ"*, *"màu tím"*, nút thao tác), và kỳ vọng hiển thị (`expectations`).
  - Tiêm trực tiếp `PARSED NATURAL LANGUAGE INTENT` vào prompt Coordinator AI kèm cơ chế chống câu trả lời quá ngắn (`< 130` ký tự) và trả về nội dung dễ hiểu cho người dùng phổ thông theo ngôn ngữ của họ.
- **Nút `🔎 Xem chi tiết` / `Details` hoạt động thật ngay trên thẻ Plan trong chat (`public/app.js`, `public/styles.css`, `src/panel/service.js`, 14 file `public/locales/*.json`):**
  - Bổ sung payload `planDetails` từ backend và component `buildPlanDetailsDom` cùng nút `.orchDetailsBtn` mở/đóng `.orchPlanDetailsPanel` (hiển thị ý AI hiểu, hạng mục nhận diện, các bước kỹ thuật, file phạm vi, tiêu chí kiểm tra, công cụ đã đọc kiểm tra).
  - Nút `✎ Sửa lại` bật trạng thái `reviseMode` rõ ràng (`.orchReviseBtn.is-revising`) để người dùng chủ động chỉnh kế hoạch hiện tại mà không lẫn với lệnh mới.
  - Bổ sung đủ 7 khóa dịch mới (`plan.details`, `plan.hideDetails`, `plan.detailsUnderstood`, `plan.detailsSteps`, `plan.detailsFiles`, `plan.detailsChecks`, `plan.detailsInspected`) vào toàn bộ **14 ngôn ngữ** trong `public/locales/*.json`.
- **Sửa lỗi Agent dừng sớm `0 writes` & chặn báo xanh giả (`src/agent/agent-create.js`, `src/jobs/pipeline.js`):**
  - Nâng `maxNoWriteIterations: 4, maxReadOnlyConsecutive: 2` cho `runAgentEdit` (chế độ đọc file đầy đủ) và `runAgentRepair` để lượt 3 kích hoạt `forceWriteTurn = true` trước khi kiểm tra dừng `no_progress` (vẫn giữ `maxNoWriteIterations: 2` ở nhánh `compactWriteFirst` đã preload sẵn code).
  - Bổ sung cờ `noProgressStop` & `actionableNoChange` trong `improveProjectInner` để ép 1 lượt retry nhắc AI bắt buộc sửa file hoặc báo `OUTCOMES.NEEDS_ACTION` rõ ràng thay vì im lặng trả `NO_CHANGE`.
  - Cập nhật `runBuilderChat` đánh dấu `failed` khi `stepAction === 'improve'` trả `NO_CHANGE` mà `alreadySatisfied !== true`, kích hoạt thẻ Khôi phục 3 nút thay vì báo hoàn thành giả.
- **Giữ nguyên toàn bộ tính năng đang ổn định ở `v1.46.0`:**
  - Giữ nguyên danh mục 92+ AI Provider / 442 model / 9 Best Picks, 10 `seed.json` mẫu domain, nút `👆 Chọn` / `👆 Pick`, thẻ Plan trong chat, thẻ Khôi phục 3 nút, Preview Desktop 1280px 100% + cuộn 2 chiều, bộ kiểm tra cú pháp & ID DOM trước khi lưu.
  - Không đụng chạm dữ liệu dự án người dùng trong `projects/` hay `data/factory.db`.

---

## 3. Các file đã thay đổi & giải thích nếu có điều chỉnh file cũ

- Sửa/nâng cấp theo yêu cầu:
  - `src/panel/missions.js`
  - `src/panel/intent.js`
  - `src/panel/service.js`
  - `src/api/routes.js`
  - `src/agent/agent-create.js`
  - `src/jobs/pipeline.js`
  - `public/app.js`
  - `public/styles.css`
  - `public/index.html` (nâng version cache `?v=1.47.0` và `window.__APP_VERSION__ = '1.47.0'`)
  - `package.json` (nâng `"version": "1.47.0"`)
  - 14 file `public/locales/*.json` (thêm 7 khóa dịch cho phần Xem chi tiết kế hoạch)
- File test cũ buộc phải nới nhẹ để khớp nâng cấp phiên bản (giữ nguyên toàn bộ logic kiểm tra):
  - `tests/v1460-fixes.test.js` (dòng 13–14): trước đây khóa cứng chuỗi `'1.46.0'` trong `public/index.html`; đã đổi thành `/1\.4[6-9]\.\d+/` để phản ánh đúng phiên bản `1.47.0` mà vẫn giữ toàn bộ các kiểm thử hồi quy của v1.46.0.
- Bổ sung mới:
  - `tests/v1470-fixes.test.js`
  - `UPGRADE_REPORT_v1.47.0.md`

---

## 4. Phần chưa làm được / chưa thể kiểm thử trực tiếp trong môi trường offline

1. **Chưa gọi trực tiếp API LLM bên ngoài (OpenAI / Gemini / Groq / Cohere thật):** môi trường sandbox kiểm thử không có API key live của người dùng nên các bài test luồng chat & lập kế hoạch dùng mock AI response; hành vi sinh code thực tế trên dự án phức tạp phụ thuộc chất lượng và quota model người dùng kết nối.
2. **Chưa chụp ảnh và thao tác cảm ứng trực tiếp trên điện thoại vật lý (iOS Safari / Android Chrome):** chưa thực hiện kiểm thử chạm/vuốt trên thiết bị cầm tay thật trong đợt chạy này; giao diện được xác minh qua cấu trúc DOM/CSS, server `/health`, `compile_applet`, `lint_applet` và bộ test Node.
