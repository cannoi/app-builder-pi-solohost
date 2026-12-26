# PROMPT HỢP NHẤT — Nâng cấp App Builder for Pi SoloHost (từ 1.42.2)

Phiên bản brief: 2.0. Hợp nhất: (1) brief "Upgrade_Builder" 1.0, (2) báo cáo Agent & Preview 1.42.2, (3) yêu cầu UI đơn giản hóa, (4) ý tưởng mẫu theo ngôn ngữ giao diện.

---

## 0. Cách làm việc (bắt buộc)
1. Đọc code và chạy thử hiện trạng trước khi sửa. Không suy đoán. Mỗi kết luận phải ghi rõ ĐÃ CHẠY hay ĐỌC CODE.
2. Sửa nhỏ nhất có thể, chia thành nhiều bước nhỏ, mỗi bước có test. Không viết lại toàn bộ kiến trúc trong một lần.
3. Làm theo thứ tự P0 → P1 → P2. Chưa đạt tiêu chí nghiệm thu của nhóm trước thì không làm nhóm sau.
4. Trạng thái test chỉ gồm PASS / FAIL / BLOCKED / NOT_TESTED, kèm bằng chứng (lệnh chạy, kết quả).
5. Không mock để báo đạt. Không giấu lỗi bằng cách tắt thông báo hay báo "xong" giả.
6. Không xóa `src/projects/`, `src/ai/providers/`, `solohost/`. Không đổi `src/i18n/` trừ khi thật sự cần (xem mục 7.3 và giải thích rõ).
7. Giữ SoloHost an toàn: không privileged, không `docker.sock` trong app người dùng, cổng chỉ loopback.
8. Không thêm framework UI mới.

## 1. Mục tiêu sản phẩm (bất biến)
- Người dùng phổ thông, kể cả người lớn tuổi, tạo app cho Pi SoloHost bằng ngôn ngữ tự nhiên, chỉ qua một ô chat.
- Ý tưởng → app CHẠY ĐÚNG Ý, không chỉ "job xanh".
- Preview = chính source đang chạy (cả backend lẫn giao diện), mỗi app cô lập riêng.
- UI Builder, chat và app sinh ra đều đúng ngôn ngữ người dùng (14 ngôn ngữ hiện có).

## 2. Bằng chứng nền tảng (đã xác nhận)
| # | Phát hiện | Mức |
|---|---|---|
| E1 | Ý tưởng "portfolio nhiếp ảnh + gallery + form đặt lịch" ra template `std-business-crm` nguyên bản ("Contacts & pipeline", `/api/contacts`, `originalTemplateUntouched=true`); chỉ đổi tên. Create "thành công" nhưng SAI DOMAIN. | Case thật từ người dùng |
| E2 | Preview backend luôn "Xem trước giao diện tĩnh (backend đang tắt)": app khởi động, `health=true`, nhưng một phép thử nghiệp vụ rớt (PUT/DELETE `/api/records`) thì `native-preview.js` (~609–620) chỉ giữ phiên khi `pipelineStatus==='passed'`, ngược lại `stop()`. Nút Chạy lại lặp đúng quy trình này. | ĐÃ CHẠY |
| E3 | `pipeline.js` (~7496–7575): sau khi kiểm toán đậu trên bản sao cách ly, preview của bản sao bị dừng và có thể không khởi động lại, nhưng `runtime.json` vẫn ghi `status:'passed'`, `hostPort:null`, `url:null` → rơi về trang tĩnh. | ĐỌC CODE (cần tái hiện) |
| E4 | `public/app.js` (~1907) chỉ làm mới khung preview khi `job.status==='done'`; không làm mới ở `failed`, `needs_action`, `waiting_approval`, `paused`, `cancelled`. | ĐỌC CODE |
| E5 | Job Improve có thể báo `done` dù thay đổi bị loại (`[task-sandbox] changes discarded … status unknown`) và file không đổi. | ĐÃ CHẠY (AI giả lập; lỗi báo cáo thuộc Builder) |
| E6 | Bản 1.42.0: `write_file` từ chối file đã có (đã vá hướng ở 1.42.1) → bấm Tiếp tục trên dự án có file từng gây `0 agent writes`. Phải xác nhận còn tái hiện trên 1.42.2. | ĐÃ CHẠY trên 1.42.0 |
| E7 | Ý tưởng mẫu cố định trong `public/app.js` (~2577): mảng `SAMPLE_IDEAS_VI` (trong đó có 3/4 câu tiếng Anh) và `SAMPLE_IDEAS_EN`; chọn theo `uiLocale().startsWith('vi')`, mọi ngôn ngữ khác nhận tiếng Anh. | ĐỌC CODE |
| E8 | Môi trường Agent bị tách khỏi kết quả thật: chạy trong bản sao cách ly, bị chấm bằng phép thử định sẵn, không tự chạy app/xem preview, giới hạn vòng/lệnh cố định. | ĐỌC CODE + ĐÃ CHẠY một phần |

Với E3, E4, E6: viết test tái hiện trước khi sửa; nếu không tái hiện được thì ghi rõ và bỏ qua phần sửa tương ứng.

---

## 3. P0-A — Chống "done giả": đúng domain, đúng ý người dùng

### 3.1 Điều kiện DONE (thay cho heuristic đếm số lần ghi / điểm chung chung)
Một Create/Improve chỉ DONE khi đủ:
- A. Domain đúng ý (portfolio ≠ CRM; shop ≠ blog…).
- B. UI có đủ màn/khối người dùng nêu (gallery, form đặt lịch…).
- C. API khớp domain (photos/bookings…), không còn API của template lệch domain.
- D. Health + trang chủ tải được trên preview chạy thật (không chỉ trang tĩnh khi app có backend).
- E. Checklist rút từ lời người dùng (màu, ngôn ngữ, tính năng): thiếu một mục = chưa done.
- F. Metadata: `originalTemplateUntouched=false` nếu ý tưởng khác starter; hoặc đánh dấu `TEMPLATE_SAMPLE_PENDING` với thông báo rõ "bản mẫu, chưa đúng ý".
Cấm: done chỉ vì `writes>=N`, health OK, hoặc template còn nguyên khi ý tưởng khác domain.

### 3.2 Định tuyến template và customize
1. Chọn template theo DOMAIN (portfolio/media, booking, shop, CRM…), không chỉ từ khóa mỏng.
2. Cấm kết thúc Create với `originalTemplateUntouched=true` khi ý tưởng không phải CRM contacts.
3. Bắt buộc ít nhất một pass customize: đổi nhãn UI, entity, API path, seed data theo domain; đặt theme tokens (`--color-primary`/`--accent`) theo yêu cầu màu.
4. Simple mode (mặc định): template-first + 1–2 pass customize + preview chạy thật. Pro mode (agent sâu, nhiều file) không là mặc định.
5. Không có template khớp thì vẫn tạo được từ khung tối giản; không gán nhầm template gần nhất.
6. Khi pass customize không ghi được gì: không hạ xuống "thất bại" nếu app mẫu vẫn chạy; giữ nhãn `TEMPLATE_SAMPLE_PENDING` và thử lại một lần bằng ghi đè toàn file.

### 3.3 Acceptance sinh từ lời người dùng
Parser ý người dùng → checklist máy đọc được. Ví dụ portfolio:
- [ ] Không còn copy CRM "Contacts & pipeline" / stage pipeline trên UI chính
- [ ] Có gallery ảnh (seed ≥ 4 mục hoặc placeholder có chủ đích)
- [ ] Form liên hệ/đặt lịch (tên, liên hệ, ngày/ghi chú) → API booking/contacts đúng nghĩa
- [ ] API không còn mô tả category business-crm khi sản phẩm là portfolio
- [ ] `--accent`/`--primary` theo màu người dùng nêu (vd. tím)
- [ ] Nhãn chính theo ngôn ngữ người dùng
Thiếu mục nào → job ghi "pending customization" rõ ràng, không im lặng pass.

## 4. P0-B — Công cụ ghi/sửa và vòng agent

### 4.1 Ghi/sửa file không bế tắc
1. Create/Continue: `write_file` cho phép ghi đè (tự tạo snapshot trước khi ghi đè file đã có). Thông báo lỗi, nếu còn, phải nêu rõ cách dùng `overwrite=true` hoặc `search_replace`.
2. Ghi cùng nội dung cũ trả `ok:true, unchanged:true`. Đếm riêng `writesChanged`, `writesUnchanged`, `writesFailed`.
3. Continue/Thử lại trên dự án có file: dùng chế độ "hoàn thiện" với danh sách file hiện có và danh sách file còn thiếu; không dùng prompt "tạo mới".
4. Thêm công cụ đổi theme an toàn: đặt CSS variables trên `:root` (primary/accent) bằng một lệnh, không phụ thuộc `search_replace` khớp đúng một lần.
5. `search_replace`: báo rõ khi không khớp; hỗ trợ thay cả khối trong `styles` hoặc `<style>` nội tuyến của `index.html`.
6. Cấm báo thành công khi diff rỗng với yêu cầu UI/API cụ thể.

### 4.2 Vòng agent và model
1. Mỗi job Create/Improve khóa một model; chỉ failover khi auth/quota/tool chết hẳn.
2. Không đổi model chỉ vì `no_tool_call` lần đầu nếu transcript đã có tiến triển.
3. Bộ nhớ phiên (metadata): mục tiêu người dùng, checklist, việc chưa xong của lần trước; đưa vào mỗi lượt.
4. Continue/Improve luôn kèm inventory file + "yêu cầu lần này" + "chưa xong lần trước".
5. Ngân sách vòng theo tiến triển (file đổi, checklist tăng), không chỉ `maxNoWrite` cố định; chỉ dừng khi hai vòng liên tiếp không tiến triển.
6. Giữ cổng bắt ghi và nén lịch sử tool của 1.42.
7. Model nhỏ: không chặn cứng chỉ theo regex tên model; cảnh báo dễ hiểu và cho chọn "làm bản đơn giản" hoặc thêm model mạnh. Ưu tiên model mạnh nhất có thể dùng (trả phí: mạnh nhất; miễn phí: mạnh nhất hiện có). Không tự tụt xuống model yếu mà không báo, không tự chuyển sang model trả phí.
8. Kết nối nhà cung cấp tự động: hết số dư nhà cung cấp A thì chuyển B; không kẹt ở nhà cung cấp chưa cấu hình.
9. Cho Agent công cụ `preview_status`, `preview_logs`, `preview_request(path)` để tự chạy app, đọc lỗi thật và sửa tiếp.

## 5. P0-C — Preview chạy thật, mỗi app cô lập

### 5.1 Nguyên tắc
1. Tách "phục vụ" (serving) khỏi "kiểm toán" (verification). Tiến trình khởi động và `health` OK → luôn giữ phiên preview; kết quả kiểm toán chỉ gắn nhãn đậu/rớt/chưa kiểm. Bỏ nhánh `pipelineStatus !== 'passed' → stop()` cho trường hợp health OK; chỉ dừng khi tiến trình thoát, hết hạn khởi động, hoặc người dùng bấm Dừng.
2. Sau mọi lần đưa file vào dự án thật (create/improve/fix/rollback) → khởi động lại preview trên thư mục chạy của app; giao diện báo "Đã áp dụng — preview đang chạy lại".
3. Không bao giờ ghi `runtime.json` `status:'passed'` khi `port/url` rỗng; trạng thái lấy từ bộ quản lý runtime.
4. Upstream chết → hủy đăng ký phiên; biểu ngữ nói thật (backend không chạy / ngừng phản hồi).
5. Tuyệt đối không có cơ chế ẩn thông báo để che lỗi. Biểu ngữ vẫn hiện khi thật sự chỉ có giao diện tĩnh, nhưng phải nêu đúng lý do (chưa khởi động / khởi động lỗi kèm mã / kiểm toán rớt nhưng app đang chạy) và có nút hành động (Chạy lại, Tự sửa lỗi, Xem nhật ký). Biểu ngữ chỉ biến mất khi `state=running` và không có lỗi kiểm toán.

### 5.2 `PreviewRuntimeManager` (đối tượng quản lý duy nhất, thay sổ đăng ký rời rạc)
Mỗi app một bản ghi: `{ slug, state: stopped|starting|running|unhealthy|crashed, sourceRevision, port, pid, startedAt, lastHealthAt, lastExit, logsTail, verification: { status, reasons[] } }`.
- Thư mục chạy riêng `runtime/<slug>/`, dữ liệu riêng, `HOME`/`TMPDIR` riêng, cổng cấp từ bộ cấp cổng, không dùng chung biến môi trường giữa các app; giới hạn tài nguyên và thời gian rảnh theo từng app.
- API idempotent: `ensureRunning`, `restart(reason)`, `stop`, `status`.
- Kiểm toán chạy trên bản sao riêng, không dùng chung tiến trình với preview.
- Hai app chạy đồng thời không ảnh hưởng nhau (kể cả chế độ HMR của Vite).

### 5.3 Làm mới phía giao diện
1. Làm mới khung preview ở MỌI trạng thái kết thúc job (`done`, `failed`, `needs_action`, `waiting_approval`, `paused`, `cancelled`) và khi nhận sự kiện `preview_ready` (kèm `rev`).
2. Gắn `sourceRevision` (hash file) vào URL khung (`?rev=`) và phản hồi; client so sánh để biết preview đã cũ.
3. Biểu ngữ hiển thị trạng thái thật: "Đang khởi động", "Đang chạy", "App dừng đột ngột (mã …)", "Chỉ có giao diện tĩnh vì …".

### 5.4 Job trung thực
Kết quả job có `changed: true|false`, danh sách file đổi, và lý do khi thay đổi bị loại (cú pháp, cổng chất lượng, không có bản sửa). Không có thay đổi → hiển thị "Chưa có thay đổi nào" kèm lý do, không báo hoàn tất.

### 5.5 Giữ file hợp lệ, chặn file hỏng
- Khi run lỗi giữa chừng, giữ lại từng file hợp lệ (không mất cả đợt vì một file hỏng).
- Khi Improve dự án đang chạy, chặn đưa file lỗi cú pháp vào dự án thật; trả `ok:false` và lưu bản nháp.

---

## 6. P1-A — Đơn giản hóa giao diện (UI SIMPLIFICATION)
Thiết kế lại giao diện chính để người dùng phổ thông, người mới và người lớn tuổi dùng được ngay.

**Nguyên tắc chính:** một ô chat trung tâm, một hướng dẫn rõ ràng; công cụ nâng cao chỉ hiện khi cần.

### 6.1 Khu vực chào mừng
- Tiêu đề: "What would you like to build?"
- Mô tả: "Describe your idea in your own words. AI will help you turn it into a working app. No coding experience needed."
- Placeholder ô chat: "Describe the app you want to create or the changes you need..."
- Cả ba chuỗi là khóa dịch trong kho locale, dịch đủ 14 ngôn ngữ (xem mục 7).

### 6.2 Hai gợi ý khởi đầu (không thêm nút nhập môn khác)
- "Try a sample idea" (điền ý tưởng mẫu vào ô chat, không tự gửi; hành vi hiện tại giữ nguyên).
- "Import an existing project (ZIP or GitHub)".
Việc "Kết nối AI" không còn là nút thứ ba trên màn chào. Nó xuất hiện như thẻ theo ngữ cảnh khi chưa có model dùng được (xem 6.5 mục 3).

### 6.3 Ba tầng hành động (giữ nguyên chức năng, sắp lại)
- Chính: Chat, Đính kèm, Gửi.
- Dự án: Improve/Edit, Run/Preview, Publish, Export ZIP.
- Nâng cao: GitHub, Import/Run ZIP, Sandbox, Plan, Memory, Feedback, Logs, Settings.
Hiển thị hành động dự án theo ngữ cảnh (chỉ khi đã mở/tạo dự án và phù hợp trạng thái), không bày hết cùng lúc. Nâng cao gom vào một mục "Nâng cao".

### 6.4 Màn hình đầu trên điện thoại (390×844)
Ô chat và nút gửi phải thấy ngay, không cuộn. Banner lớn thu gọn hoặc bỏ khỏi màn đầu. Chọn model, "TEMP", sandbox, script PC, đẩy GitHub nằm trong "Nâng cao". Không còn chuỗi tiếng Anh cứng.

### 6.5 Tương tác
1. Tự nhận diện từ ngôn ngữ tự nhiên: tạo app mới, nhập dự án, sửa, nâng cấp. Không bắt người dùng chọn chế độ hay quy trình agent.
2. Câu hỏi/giải thích chỉ được trả lời, không tạo hay đổi plan, kể cả khi đang có plan chờ duyệt. Sửa plan thì cập nhật đúng plan đó, không nối nội dung plan cũ vào tiêu đề.
3. Chưa có model dùng được: không lập plan giả, không cho duyệt; hiện thẻ "Kết nối AI để bắt đầu" bằng ngôn ngữ người dùng, giữ nguyên ý tưởng đã gõ, tự tiếp tục sau khi kết nối.
4. Lỗi hiển thị cho người dùng bằng ngôn ngữ của họ, mỗi lỗi một câu "chuyện gì + có mất dữ liệu không + một nút nên bấm"; lỗi thô nằm trong "Chi tiết kỹ thuật".

### 6.6 Chất lượng
Thiết kế tối giản, gọn; đáp ứng desktop và điện thoại; nhãn truy cập được (aria) và chữ dễ đọc; dùng đúng hệ thiết kế hiện có; không nút trang trí không có hành động; không trùng lặp chức năng.

### 6.7 Bảo toàn hành vi hiện có
Giữ toàn bộ logic AI Agent và tool-calling, quy trình và API dự án, cấu hình nhà cung cấp AI và chọn dự án, đủ 14 ngôn ngữ và độ đồng nhất bản dịch, mặc định tiếng Việt và tiếng Anh. Không xóa hay làm hỏng tính năng nào. Khi kết thúc phải liệt kê rõ các hàm đã được giữ nguyên.

## 7. P1-B — Ý tưởng mẫu theo ngôn ngữ giao diện, và i18n

### 7.1 Yêu cầu
Ý tưởng mẫu phải theo NGÔN NGỮ ĐÃ CHỌN TRÊN UI, không cố định tiếng Anh và tiếng Việt. Hiện trạng (E7): `SAMPLE_IDEAS_VI`/`SAMPLE_IDEAS_EN` cứng trong `public/app.js`, mảng "VI" còn lẫn câu tiếng Anh, 12 ngôn ngữ còn lại nhận tiếng Anh.

### 7.2 Thiết kế
1. Đưa ý tưởng mẫu vào kho locale (`public/locales/<ngôn ngữ>.json`), dạng khóa `welcome.sample.1 … welcome.sample.N` (N ≥ 6), đủ cho cả 14 ngôn ngữ.
2. Bộ ý tưởng đa dạng domain: ít nhất quản lý chi tiêu, nhật ký/nông trại, sự kiện/đám cưới, portfolio nhiếp ảnh có gallery + form đặt lịch, quán ăn/bán hàng nhỏ, học tập/lịch học. Mỗi câu 1–2 mệnh đề, người dùng phổ thông hiểu được.
3. Bản dịch tự nhiên theo ngôn ngữ, không dịch máy theo từng chữ; không nhãn hiệu; không thuật ngữ kỹ thuật.
4. `pickRandomSampleIdea()` lấy từ bộ của ngôn ngữ hiện tại; thứ tự dự phòng: ngôn ngữ chọn → khóa cùng ngôn ngữ gốc (vd. `pt-BR` → `pt` nếu có) → tiếng Anh; không bao giờ hiện khóa thô. Giữ chống lặp liên tiếp.
5. Đổi ngôn ngữ giao diện → lần chọn kế tiếp dùng ngôn ngữ mới, không cần tải lại trang.
6. Ý tưởng mẫu được điền vào ô chat bằng ngôn ngữ đó; app sinh ra phải dùng nhãn chính theo ngôn ngữ của ý tưởng/người dùng (không để "Add contact" cứng khi người dùng nói tiếng Việt, tương tự mọi ngôn ngữ khác).
7. Xóa mảng cứng `SAMPLE_IDEAS_VI`/`SAMPLE_IDEAS_EN` sau khi chuyển sang khóa dịch; giữ `welcome.ideaText` làm dự phòng cuối.

### 7.3 Giới hạn thay đổi kho dịch
Chuỗi giao diện hiện nằm ở `public/locales/*.json`; `src/i18n/messages/*.json` là kho riêng. Chỉ thêm khóa vào `public/locales`. Nếu thấy buộc phải đổi `src/i18n/`, nêu lý do cụ thể trước khi sửa. Mọi khóa mới phải có đủ 14 ngôn ngữ (test đối chiếu độ đồng nhất khóa).

### 7.4 i18n chung
- Mọi chuỗi Settings/Wizard của Builder có khóa dịch đủ, không hiện khóa thô (vd. `st.wizardStep*`).
- Chat agent và lỗi cho người dùng đúng ngôn ngữ người dùng.
- Không còn chuỗi cứng: "New app", "idea in, app out", "Paste key", "No AI provider connected yet.", `RESULT/NEXT`, `create_app`.

## 8. P2 — Dài hạn (chỉ lập kế hoạch, KHÔNG làm cùng đợt P0/P1)
- 1.43: gom về một vòng agent (read/search/edit/write/run + todo trong vòng lặp), kiểm tra bằng chạy thật (khởi động app, gọi API, mở trang bằng trình duyệt, chụp màn hình), ngân sách theo tiến triển; checkpoint tự động trước mỗi lần sửa lớn kèm nút hoàn tác.
- 1.44: nhận diện năng lực model bằng thử nghiệm ngắn thay cho regex tên; mở rộng test mô phỏng (assert trạng thái, kịch bản preview, nhiều app đồng thời).

## 9. Test hồi quy bắt buộc
Viết test trước, chạy để thấy thất bại, rồi sửa. Mọi kịch bản phải assert đúng trạng thái mong đợi (không chỉ "không ném lỗi").
1. Ý tưởng portfolio + gallery + đặt lịch → không ra `std-business-crm` nguyên bản; UI/API/domain đúng; `originalTemplateUntouched=false`.
2. Improve "tone tím" trên app có `:root --accent` → accent đổi, diff không rỗng, preview thấy sau khi chạy lại.
3. Continue/Thử lại trên dự án đã có file → không `0 writes`, không bế tắc; nội dung mới được áp dụng.
4. Backend health OK nhưng một phép thử nghiệp vụ rớt → preview vẫn chạy backend, biểu ngữ nêu đúng lý do, API qua `/preview/<slug>/__app__/api/...` trả dữ liệu thật.
5. Kiểm toán đậu → preview chạy backend; `runtime.json` có `port/url`.
6. Sửa app (đổi tiêu đề) → trong ≤ 10 giây preview hiện nội dung mới, kể cả khi job kết thúc `failed` hoặc `waiting_approval`.
7. Yêu cầu không tạo thay đổi → "Chưa có thay đổi nào", không báo hoàn tất.
8. Hai app chạy đồng thời: dừng/sập một app không ảnh hưởng app kia; cổng, dữ liệu, biến môi trường không lẫn.
9. Bấm Chạy lại trên app `unhealthy` → chỉ khởi động lại tiến trình, không chạy lại toàn bộ kiểm toán.
10. Không có tùy chọn nào ẩn biểu ngữ trạng thái preview.
11. Improve sinh file lỗi cú pháp trên dự án đang chạy → không vào dự án, trả `ok:false`, lưu bản nháp.
12. Run lỗi sau khi đã ghi 15 file, 1 file hỏng → 14 file hợp lệ được giữ.
13. Key chỉ có model nhỏ → cảnh báo và chế độ đơn giản, không lỗi chặn cứng.
14. Nhà cung cấp A hết số dư → chuyển B; không kẹt ở nhà cung cấp chưa cấu hình.
15. Câu hỏi khi đang có plan chờ duyệt → chỉ trả lời, plan giữ nguyên. Chưa có model → không lập plan giả, hiện thẻ kết nối AI, ý tưởng đã gõ không mất.
16. i18n: với mỗi trong 14 ngôn ngữ, ý tưởng mẫu tồn tại (≥ 6), không rỗng, không là khóa thô, không trùng bản tiếng Anh (trừ `en`); đổi ngôn ngữ thì ý tưởng kế tiếp đổi theo; khóa mới đồng nhất giữa 14 locale; Settings/Wizard không hiện khóa thô.
17. UI điện thoại 390×844: ô chat và nút gửi thấy ngay không cuộn; màn chào chỉ có hai gợi ý khởi đầu; hành động Nâng cao gom đúng mục; mọi nút có tên truy cập (aria) và có hành động thật.
18. Bảo toàn: các API dự án và luồng tool-calling hiện có vẫn chạy (`npm test` đầy đủ, không giảm số test đạt).

## 10. Tiêu chí hoàn thành
- Case portfolio không còn ra CRM nguyên bản; yêu cầu UI cụ thể (màu, gallery) tạo diff thật và preview phản ánh.
- Người dùng phổ thông: một ý tưởng → app đúng loại, chạy trên SoloHost, chữ đúng ngôn ngữ.
- Preview backend chạy khi app khỏe; biểu ngữ luôn nói thật; mỗi app cô lập.
- Màn đầu gọn: một ô chat, hai gợi ý khởi đầu; ý tưởng mẫu theo đúng ngôn ngữ UI ở cả 14 ngôn ngữ.
- Tăng phiên bản đúng ở mọi nơi (`package.json`, manifest, báo cáo, giao diện).

## 11. Bàn giao
1. Zip đầy đủ, đã kiểm tra giải nén vào thư mục trống → cài → khởi động → `/health` OK, và mọi import tương đối đều tồn tại.
2. Danh sách CHÍNH XÁC các file đã đổi và lý do; danh sách các hàm hiện có đã được giữ nguyên.
3. Báo cáo ĐÃ LÀM / CHƯA LÀM / CHƯA KIỂM kèm bằng chứng test; kết quả `npm test` đầy đủ; ảnh chụp UI desktop và 390×844.
4. Nêu rõ mọi thay đổi bắt buộc ngoài phạm vi (đặc biệt `src/i18n/`, `src/projects/`, `src/ai/providers/`, `solohost/`) và lý do.
