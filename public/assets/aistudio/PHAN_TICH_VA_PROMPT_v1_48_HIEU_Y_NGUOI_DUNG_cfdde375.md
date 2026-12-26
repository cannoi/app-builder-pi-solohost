# Phân tích dự án "Quản lý chi tiêu gia đình" và prompt nâng cấp v1.48.0
Mục tiêu: App Builder hiểu đúng ý người dùng và biến nó thành thay đổi **thật, nhìn thấy được** trên app sản phẩm.

## 0. Phạm vi và giới hạn của phân tích
- Dữ liệu nhận được: bản export của cả App Builder (mã **v1.47.0**) kèm `chat.json` của 27 dự án. Dự án "Quản lý chi tiêu gia đình" chỉ có `metadata/chat.json` (29 tin nhắn); **không có mã nguồn app, không có nhật ký job, không có tên model, không có `data/factory.db`**.
- Mốc thời gian: cuộc chat diễn ra 01:05–01:34 UTC ngày 24/12; bản 1.47.0 được dựng lúc 01:49 UTC. Vì vậy toàn bộ cuộc chat do mã **trước 1.47.0** xử lý. Báo cáo 1.47.0 đã phân tích đúng dự án này và sửa 5 nguyên nhân; phần dưới đây xác minh lại từng điểm trên mã 1.47.0 và tìm những gì còn lại.
- Cách làm: đọc toàn bộ chat, thống kê chéo 27 dự án, đọc mã 1.47.0, chạy thử bộ phân loại nghiệm thu và bộ phân tích ý định bằng đúng những câu người dùng đã gõ.
- Chưa làm: chạy lại với model thật; xem việc Agent thật sự đã làm gì trong từng lượt (không có nhật ký). Mỗi kết luận ghi nhãn **ĐÃ CHỨNG MINH** (thấy trong dữ liệu hoặc tái hiện được), **ĐỌC CODE**, hoặc **SUY LUẬN**.

## 1. Diễn biến thực tế (ngày 24/12, giờ UTC)
| Giờ | Người dùng | Hệ thống trả lời | Vấn đề |
|---|---|---|---|
| 01:09–01:10 | "Thêm giao diện màu tím" (ghi **2 lần**) | "Agent made no file changes." ×2 rồi "Next: Files are ready. Tap Run…" | Không sửa gì nhưng khuyên bấm Chạy; tiếng Anh |
| 01:11 | "Tôi chưa thấy nút bấm chuyển chế độ giao diện sang màu tím" | (không trả lời, tạo plan mới tên là câu phàn nàn) | Lời phàn nàn bị coi là yêu cầu mới |
| 01:12 | "Hãy tìm hiểu vì sao … mà chưa thấy đâu" | "Tôi chỉ trả lời câu hỏi và **giữ nguyên** kế hoạch … 1. Cập nhật nhanh: Thêm giao diện màu tím" | Câu hỏi **không được trả lời**, chỉ đọc lại plan |
| 01:13 | "Hãy thêm giao diện màu tím giúp tôi" | Gộp thành "Tôi chưa thấy nút… [User revision/addition] Hãy thêm…" → "✓ Hoàn tất, nghiệm thu 4/4" | Yêu cầu mới bị nối vào lời phàn nàn; nghiệm thu không kiểm tra màu tím |
| 01:15–01:18 | "Thêm nút chọn 7 ngôn ngữ phổ biến" ×2, "Thêm 7 ngôn ngữ phổ biến" ×2 | "Agent made no file changes." ×4 + "Next: Open the test link… tap Publish" | 4 lần gõ lại cùng ý; không sửa gì; vẫn mời Xuất bản |
| 01:34 | (hỏi lại) | "giữ nguyên kế hoạch "Thêm 7 ngôn ngữ phổ biến": 1. Cập nhật nhanh: **Thêm giao diện màu tím**" | Tên plan mới nhưng nội dung task là của plan cũ |
| 01:34 | Chọn tiêu đề `<h1>` → "Chuyển thành chữ thư pháp" | (chưa có trả lời trong dữ liệu) | — |
Tổng kết: 6 yêu cầu thực chất khác nhau (màu tím, 7 ngôn ngữ, chữ thư pháp…); người dùng phải gõ lại 3–4 lần mỗi yêu cầu; **chỉ một lần duy nhất** hệ thống báo "đã áp dụng" và lần đó cũng không kiểm tra điều người dùng yêu cầu.
Mẫu lặp lại ở dự án khác: `the-ghi-nho-hoc-tap` ("Nâng cấp theme tone tím" ×3 → "Đã hoàn tác… Identical IN_SCOPE failure fingerprint"), `kanban-ca-nhan` (chẩn đoán "Where: UNKNOWN… Code changes: None yet" hai lần liên tiếp). Thống kê 27 dự án: 32 tin người dùng, 12 cặp tin nhắn trùng, 30 tin hệ thống tiếng Anh gửi cho người dùng Việt.

## 2. Nguyên nhân gốc (xếp theo mức ảnh hưởng)

**RC1 — Hai nơi "hiểu" yêu cầu, hai kết quả khác nhau.** (ĐÃ CHỨNG MINH, chạy trên mã 1.47.0)
- Bộ phân tích ý định của Panel (`analyzeNaturalRequest`) hiểu đúng: "Thêm giao diện màu tím" → hạng mục "giao diện màu tím", kỳ vọng "chủ đề màu có CSS variables".
- Nhưng bộ nghiệm thu của Builder (`jobs/acceptance.js: buildAcceptancePlan`) tự phân loại lại **chuỗi thô bằng regex**:
  | Câu | Phân loại | Tiêu chí được kiểm tra |
  |---|---|---|
  | "Thêm giao diện màu tím" | `fullstack_form` | boot, lỗi console, **nhập form mẫu**, cuộn |
  | "Thêm nút chọn 7 ngôn ngữ phổ biến" | `fullstack_form` | như trên |
  | "Đổi màu nền sang tím" / "Make the app purple" | `general` | boot, lỗi console, bấm thử, cuộn |
  | "Chuyển thành chữ thư pháp" | `general` | như trên |
  | "Add a dark mode toggle" | `theme_only` | có tiêu chí theme |
  Chữ "thêm" khớp `isFormOrInput`; chỉ các cụm "dark/light/toggle theme" mới vào nhánh theme. Hệ quả: lần duy nhất báo "Hoàn tất" thì 4/4 tiêu chí đều là kiểm tra chung (`changedFiles: []`, `styleChanged: false` trong dữ liệu), **không có tiêu chí nào nói về màu tím**. Nghiệm thu "đạt" không chứng minh yêu cầu được làm.

**RC2 — Yêu cầu sửa app đi qua Agent tool-calling, không qua lõi JSON bền với model yếu.** (ĐỌC CODE, `pipeline.js` ~6768–6803)
- Với hub AI thật, đường "sửa theo yêu cầu người dùng" luôn gọi `runAgentEdit`; lõi JSON (`requestImprovePatch`, có `need_files`, evidencePack, vòng sửa) chỉ chạy khi `!ai.hub` (môi trường mô phỏng). Lõi hybrid của 1.43 mới phủ nhánh **tạo** và **sửa lỗi tự động**, chưa phủ nhánh quan trọng nhất.
- Dữ liệu cho thấy đúng hậu quả: "Agent made no file changes." lặp lại (6 lần trên dự án này). Báo cáo 1.46.0 ghi nhận model tool-calling yếu (cohere) chạy 21+ lượt mà vẫn ghi JS bị cắt.
- 1.47.0 đã nâng `maxNoWriteIterations` và thêm retry; **chưa đổi engine**, nên với model yếu vẫn dựa vào việc "ép" Agent.

**RC3 — Yêu cầu đa bước bị coi là một "cập nhật nhanh" một task.** (ĐÃ CHỨNG MINH + ĐỌC CODE)
- Plan trong chat chỉ có một dòng "Cập nhật nhanh: <nguyên văn câu người dùng>" — không có file đích, không phương án hiểu, không tiêu chí, không phân rã.
- "Thêm 7 ngôn ngữ phổ biến" thực chất là 4 việc: tìm chữ cứng trong giao diện, tạo bộ từ điển, dịch 7 ngôn ngữ, gắn nút chọn + lưu lựa chọn. Một lượt Agent yếu không làm được, nên "không sửa gì".

**RC4 — Câu mơ hồ không được hỏi lại, và lời phàn nàn không được hiểu là phản hồi.** (ĐÃ CHỨNG MINH)
- "Thêm giao diện màu tím" có ít nhất hai cách hiểu: (a) đổi cả app sang tím; (b) thêm nút để chuyển sang giao diện tím. Người dùng thật muốn (b) ("nút bấm chuyển chế độ… sang màu tím") — chỉ lộ ra sau khi họ phàn nàn.
- Phàn nàn "Tôi chưa thấy…" bị coi là yêu cầu mới, không được gắn vào yêu cầu trước và kết quả lượt trước.

**RC5 — Câu hỏi "tại sao" không được trả lời.** (ĐÃ CHỨNG MINH + ĐỌC CODE, `everyday-copy.js: formatPendingPlanExplanation`)
- Khi có plan chờ duyệt, nhánh ASK trả về một **chuỗi mẫu cố định** (đọc lại tiêu đề + các task, "chưa chạy gì cả"), **không gọi AI, không đọc nhật ký/telemetry**. Câu "Hãy tìm hiểu vì sao tôi yêu cầu… mà chưa thấy" nhận lại đúng chuỗi đó. Đây là cách làm quá lời tới quy tắc "ASK chỉ trả lời, không đổi plan" của các bản trước: không đổi plan nhưng cũng không trả lời.
- Ở `kanban-ca-nhan`, nhánh chẩn đoán ra mẫu "Where: UNKNOWN / Need one more check / Code changes: None yet", rồi gợi ý người dùng "Show the error line"; người dùng gõ lại đúng gợi ý đó và nhận lại cùng mẫu — vòng lặp vô tận.

**RC6 — Thông báo kết quả không phản ánh kết quả và sai ngôn ngữ.** (ĐÃ CHỨNG MINH + ĐỌC CODE)
- Dòng "Next: …" lấy từ **trạng thái vòng đời dự án** (`scripts/ops.js`: "Files are ready. Tap Run…" / "Open the test link… tap Publish"), không phụ thuộc kết quả lượt vừa chạy; luôn tiếng Anh. Sau "không sửa gì" vẫn mời Xuất bản.
- Thông báo mặc định của pipeline ("Agent made no file changes.", "Agent read files without writing…") không dịch.
- 1.47.0 đánh dấu `NO_CHANGE` là failed trong `runBuilderChat`, nhưng chuỗi hiển thị và dòng "Next" vẫn như cũ.

**RC7 — Lịch sử chat bị ghi đôi và nhiễu.** (ĐÃ CHỨNG MINH + ĐỌC CODE)
- Giao diện gọi `/remember` mỗi lần `add()`; server `runBuilderChat` cũng `projects.chat()` cùng tin nhắn; `/remember` không khử trùng lặp. Mỗi yêu cầu xuất hiện hai lần (khác nhau chỉ ở `meta`), mỗi kết quả 2–3 bản (thân, bản lặp, dòng "Next:"). Lịch sử này được đưa lại cho AI làm ngữ cảnh: tốn token và làm AI thấy người dùng "nói lại" liên tục.

**RC8 — Không phát hiện người dùng đang lặp lại yêu cầu.** (ĐÃ CHỨNG MINH: 3–4 lần gõ lại; ĐỌC CODE: `loop-guard` chỉ bảo vệ vòng lặp AI)
- Cùng yêu cầu bị gõ lại 3–4 lần, mỗi lần chạy lại đúng đường cũ với cùng kết cục. Gõ lại là tín hiệu thất bại rõ nhất nhưng không kích hoạt đổi chiến lược.

**RC9 — Không đủ dữ liệu để chẩn đoán.** (ĐÃ CHỨNG MINH)
- `chat.json` không ghi model, engine, số lượt, `stopReason`, plan, file đã đọc/ghi. Không thể biết Agent đã làm gì. Bản export không chứa nhật ký job hay telemetry.

### Đã sửa ở 1.47.0 và còn hiệu lực (ĐỌC CODE, chưa chạy lại với model thật)
Trộn plan cũ/mới (`replaceTasks`, `supersedeDraftMissions`), phân biệt yêu cầu mới và sửa plan, nút Xem chi tiết, NLU trích hạng mục/kỳ vọng, nâng `maxNoWriteIterations`, retry khi không ghi, `NO_CHANGE` coi là thất bại. RC1–RC9 ở trên **vẫn tồn tại** trong mã 1.47.0 (RC1, RC5 tái hiện bằng mã; RC2, RC6, RC7 đọc trực tiếp).

## 3. Phương án tối ưu: chuỗi "Hiểu → Đặc tả → Thay đổi → Chứng minh"
Nguyên tắc: **một đặc tả duy nhất** do Panel tạo ra, mọi thành phần sau (Builder, nghiệm thu, thông báo) chỉ đọc đặc tả đó, không tự đoán lại từ câu thô.

### 3.1 Change Spec (đối tượng trung tâm)
`{ id, rawText, language, kind, subject, interpretations[], chosen, assumptions[], targets[], steps[], checks[], risk, source }`
- `kind`: theme | font | language | layout | feature | bugfix | data | content.
- `interpretations[]` + `chosen`: ví dụ màu tím → (a) đổi cả app, (b) thêm bộ chọn giao diện. Chọn mặc định theo ngữ cảnh ("nút", "chuyển", "chọn" → b).
- `targets[]`: file/phần tử **đã xác minh** trong dự án (Panel đọc `index.html`, `styles.css`, `app.js` trước khi lập spec; có thể có phần tử người dùng chọn).
- `checks[]`: kiểm tra **máy đọc được**, không do regex trên câu thô (xem 3.4).
- Quy tắc hỏi lại: chỉ hỏi **một** câu dạng nút bấm khi có ≥2 cách hiểu có kết quả nhìn thấy khác nhau; chế độ Auto thì chọn mặc định và nói rõ đã chọn gì.

### 3.2 Phân rã theo kích thước và theo năng lực model
- Yêu cầu một bước (màu, phông chữ, đổi chữ): một task, ≤2 file.
- Yêu cầu nhiều bước ("7 ngôn ngữ"): tự tách thành task nhỏ có thứ tự: quét chữ cứng → dựng module i18n → bổ sung bản dịch → gắn bộ chọn + lưu lựa chọn → kiểm tra. Mỗi task tự đủ ngữ cảnh (Handoff Packet), có thể do AI khác chạy.
- Model yếu: task nhỏ hơn, mẫu có sẵn; model mạnh: task lớn hơn.

### 3.3 Thực thi: JSON trước, Agent khi cần, "công thức" cho việc phổ biến
- Đường sửa theo yêu cầu người dùng dùng **lõi JSON patch (`requestImprovePatch`) làm L0**, Agent hẹp là L2 (như đã làm cho tạo/sửa lỗi), có khóa model theo task.
- **Công thức xác định (không tốn AI)** cho các yêu cầu hay gặp đã thất bại trong dữ liệu:
  - Đổi bảng màu/giao diện: sinh biến CSS, thêm bộ chọn giao diện (có tím) và lưu `localStorage`; chỉ nhờ AI chọn tên/màu.
  - Đổi phông chữ phần tử đã chọn: thêm quy tắc CSS theo `selector` đã chọn, nhúng phông qua stack an toàn (không tải CDN ngoài).
  - Thêm bộ chọn ngôn ngữ: khung i18n (từ điển + `data-i18n` + lưu lựa chọn); AI chỉ dịch nội dung.
  Công thức chạy như L0; thất bại thì chuyển sang L1/L2, không bỏ.
- Kết quả "không đổi file nào" **không bao giờ** là thành công (trừ khi Spec ghi `alreadySatisfied` có bằng chứng).

### 3.4 Chứng minh bằng kiểm tra theo yêu cầu (thay thế phân loại bằng regex)
Mỗi `kind` có bộ kiểm tra đã được trình duyệt chạy thật:
- theme: màu `background`/`color` của vài phần tử khóa **khác** trước/sau và gần màu đích (so tông HSL); có bộ chọn giao diện; chọn xong thì đổi; tải lại vẫn giữ.
- font: `getComputedStyle(selector).fontFamily` đã đổi.
- language: có bộ chọn; chọn từng ngôn ngữ thì ≥N phần tử đổi chữ; đủ 7 ngôn ngữ; lưu khi tải lại.
- feature/bugfix: luồng người dùng chính (đã có `fill_and_submit`) cộng kiểm tra riêng của tính năng mới.
- Mọi loại: `changedFiles ≥ 1` và danh sách file đổi khớp `targets`.
Không chứng minh được → trạng thái **"Chưa đạt"** kèm lý do, không bao giờ "Hoàn tất".

### 3.5 Phản hồi trung thực, một giọng, đúng ngôn ngữ
- Một tin nhắn kết quả cho mỗi lượt: **đã đổi gì (tên file/nơi nhìn thấy), cách xem, cách hoàn tác**; hoặc **chưa làm được vì sao, mình sẽ thử gì tiếp** + 1–2 nút.
- Dòng "tiếp theo" sinh từ kết quả lượt vừa chạy, qua bảng dịch 14 ngôn ngữ; bỏ chuỗi cứng tiếng Anh của pipeline và `ops.js`.
- Chỉ ghi lịch sử chat ở **một** nơi (server); giao diện không gọi `/remember` cho tin nhắn do server đã ghi; khử trùng lặp theo (role, nội dung, thời gian).

### 3.6 Câu hỏi và phàn nàn
- ASK (kể cả khi có plan chờ): trả lời thật bằng AI với dữ kiện đã xác minh: plan hiện tại, kết quả lượt trước (`agent-telemetry.json`: số file ghi, `stopReason`, model), nghiệm thu, đọc file bằng công cụ chỉ đọc. Vẫn không đổi plan, không chạy job. Không còn chuỗi mẫu cố định.
- Phàn nàn ("tôi chưa thấy…") được nhận diện là **phản hồi về lượt trước**: gắn vào Change Spec trước đó, kèm bằng chứng lượt trước, rồi **đề xuất cách sửa cụ thể** (một nút "Làm ngay") thay vì tạo plan mới tên là câu phàn nàn.

### 3.7 Phát hiện lặp và đổi chiến lược
- Hai yêu cầu giống nhau (độ tương đồng văn bản cao hoặc cùng `kind`+`subject`) trong 30 phút → tăng bậc: đổi engine (L0→L1→L2), cắt nhỏ hơn, đổi model mạnh hơn nếu có, hoặc hỏi một câu làm rõ; nói rõ với người dùng "Mình đã thử 2 lần chưa được, lần này đổi cách…".
- Ghi sổ năng lực theo model (thành công/thất bại theo `kind`) để lần sau chọn đúng bậc.

### 3.8 Khả năng quan sát
- Mỗi lượt lưu `turn-report.json`: Change Spec, engine/bậc, model, số lượt AI, file đọc/ghi, `stopReason`, kết quả nghiệm thu từng tiêu chí, thời gian. Nút "Xuất nhật ký để chẩn đoán" gom các file này (ẩn bí mật) vào bản export.

## 4. PROMPT DÁN CHO AI CODE

Bạn nâng cấp **App Builder for Pi SoloHost từ 1.47.0 lên 1.48.0** để biến yêu cầu của người dùng phổ thông thành thay đổi thật, nhìn thấy được trên app sản phẩm. Dữ liệu gốc: dự án "Quản lý chi tiêu gia đình" (xem mục 1–2 của tài liệu phân tích).

### Quy tắc
1. Đọc mã và chạy hiện trạng trước khi sửa. Mỗi kết luận ghi ĐÃ CHẠY / ĐỌC CODE. Không mock để báo đạt.
2. Sửa nhỏ nhất, từng bước, **viết test thất bại trước rồi mới sửa**. Trạng thái test chỉ gồm PASS / FAIL / BLOCKED / NOT_TESTED kèm bằng chứng.
3. Giữ nguyên giao diện, Agent tool-calling, lõi hybrid, Plan trong chat, `src/ai/providers/`, `src/i18n/`, `src/projects/`, `solohost/`. Không thêm framework UI. Mọi chuỗi mới phải có khóa dịch đủ 14 ngôn ngữ (`public/locales/*.json`) và test đối chiếu khóa.
4. Chat trả lời theo ngôn ngữ người dùng; mọi thông báo cho người dùng đi qua bảng dịch.
5. Gói phát hành sạch (không `data/`, `node_modules/`, `.git`), manifest khớp, giải nén vào thư mục trống khởi động được.

### Bộ test hồi quy bắt buộc (dùng đúng câu thật của người dùng)
Viết trước, chạy để thấy thất bại, rồi sửa. Mọi test phải assert trạng thái, không chỉ "không ném lỗi".
- T1 (RC1): `buildAcceptancePlan`/bộ kiểm tra mới trả tiêu chí **đúng loại** cho: "Thêm giao diện màu tím" (theme, có kiểm tra màu và bộ chọn), "Thêm nút chọn 7 ngôn ngữ phổ biến" (language, đủ 7 ngôn ngữ), "Chuyển thành chữ thư pháp" (font, theo selector đã chọn), "Đổi màu nền sang tím", "Make the app purple", "Add a dark mode toggle". Không câu nào được rơi vào `fullstack_form`/`general` chỉ vì chữ "thêm".
- T2 (RC1): một lượt sửa có `changedFiles = 0` **không** được báo "Hoàn tất" và không được có nghiệm thu "đạt".
- T3 (RC2): với hub AI thật (mô phỏng model không gọi tool/ghi JSON), yêu cầu sửa theo người dùng chạy qua lõi JSON L0 và ghi được file; Agent chỉ được gọi khi L0/L1 không tạo thay đổi; bản mô phỏng "chỉ đọc 4 lượt rồi dừng" vẫn ra thay đổi.
- T4 (RC3): "Thêm 7 ngôn ngữ phổ biến" sinh plan nhiều task có thứ tự, mỗi task có file đích đã xác minh và tiêu chí kiểm tra; task chạy riêng lẻ bởi hai model khác nhau vẫn ra app nhất quán.
- T5 (RC4): "Thêm giao diện màu tím" cho Change Spec có ≥2 cách hiểu và hỏi **một** câu dạng nút khi không ở chế độ Auto; ở chế độ Auto chọn mặc định và ghi rõ trong thông báo. "Tôi chưa thấy nút bấm chuyển…" sau lượt trước được gắn vào Spec cũ kèm bằng chứng lượt đó, không tạo plan mới có tiêu đề là câu phàn nàn.
- T6 (RC5): "Hãy tìm hiểu vì sao tôi yêu cầu… mà chưa thấy đâu" khi có plan chờ → trả lời có nội dung thật (nêu lượt trước ghi mấy file, vì sao, hướng tiếp theo), plan giữ nguyên, không tạo job. Không còn chuỗi cố định `formatPendingPlanExplanation` cho nhánh ASK.
- T7 (RC6): thông báo kết quả đúng ngôn ngữ ở mẫu 5 ngôn ngữ; "tiếp theo" phụ thuộc kết quả (sau "chưa đạt" không có "bấm Xuất bản"); không còn chuỗi cứng "Agent made no file changes." hay "Files are ready…" trong chat.
- T8 (RC7): gửi một yêu cầu → `chat.json` có đúng **một** tin người dùng và **một** tin kết quả (khử trùng lặp, không còn dòng "Next:" riêng).
- T9 (RC8): gửi cùng yêu cầu lần 2 trong 30 phút → bậc xử lý khác lần 1 (đổi engine/cắt nhỏ/hỏi làm rõ) và thông báo nói rõ; lần 3 không chạy lại đúng đường cũ.
- T10 (RC9): mỗi lượt sinh `turn-report.json` đủ trường (spec, engine, model, lượt AI, file đọc/ghi, stopReason, kết quả từng tiêu chí); xuất nhật ký không lộ bí mật.
- T11 (công thức): theme/font/language chạy bằng công thức xác định (không cần AI) trên app mẫu và qua kiểm tra trình duyệt thật: màu đổi, bộ chọn hoạt động, lưu sau tải lại; phông đổi trên đúng selector; đổi ngôn ngữ làm ≥N phần tử đổi chữ.
- T12: toàn bộ test hiện có không giảm so với baseline 1.47.0.

### Nhiệm vụ (làm lần lượt, mỗi bước có cổng nghiệm thu)
**B0 — Chuẩn bị.** Chạy `npm test` và `sim-harness/run-all` trên 1.47.0 lưu baseline. Thêm `turn-report.json` (T10) trước tiên để mọi bước sau đo được.

**B1 — Một đặc tả duy nhất.** Tạo `src/panel/change-spec.js`: từ câu người dùng + bằng chứng dự án (recon, phần tử đã chọn, kết quả lượt trước) sinh Change Spec (mục 3.1). Dùng lại `analyzeNaturalRequest` làm nền, mở rộng `kind`/`interpretations`/`checks`. Bỏ việc `buildAcceptancePlan` tự phân loại chuỗi thô: nó nhận `checks` từ Spec (giữ regex chỉ làm phương án dự phòng khi không có Spec, ghi cảnh báo).

**B2 — Nghiệm thu theo yêu cầu.** Thêm kiểm tra theo `kind` (mục 3.4) vào bộ QA trình duyệt hiện có (`src/qa/browser/capabilities/`) và `done-gate`. Chặn "Hoàn tất" khi `changedFiles=0` hoặc không có kiểm tra theo yêu cầu đạt.

**B3 — Đường sửa dùng lõi JSON trước.** Trong `improveProjectInner`, thay điều kiện `!ai?.hub` bằng bộ chọn engine theo `agentMode()`: hybrid/pipeline chạy `requestImprovePatch` (L0) với evidencePack và `need_files`, leo thang L1 rồi Agent hẹp L2; `BUILDER_ENGINE=agent` giữ hành vi cũ. Khóa một model theo task.

**B4 — Công thức xác định.** `src/agent/recipes/` gồm `theme`, `font`, `i18n`: nhận Spec, đọc cấu trúc app thật, tạo thay đổi xác định (có snapshot trước), AI chỉ đóng góp nội dung (tên giao diện, bản dịch). Tích hợp như bước L0 cho các `kind` tương ứng; thất bại thì rơi về L1/L2.

**B5 — Phân rã và bàn giao.** Spec nhiều bước → plan nhiều task có thứ tự; mỗi task có Handoff Packet tự đủ ngữ cảnh (facts đã xác minh, quyết định đã chốt, `checks`, phạm vi cho phép/cấm, `outputSchema`) và Return Report bắt buộc (file đã đổi, giả định, điều chưa xác minh). Thay "Cập nhật nhanh" một task bằng phân rã theo `kind`. Kích thước task theo năng lực model.

**B6 — Hội thoại.** (a) Nhánh ASK trả lời thật có dẫn chứng từ telemetry/plan/nghiệm thu; (b) nhận diện phàn nàn là phản hồi lượt trước và đề xuất sửa; (c) câu hỏi làm rõ một câu có nút; (d) chế độ Auto chọn mặc định và nói rõ.

**B7 — Phát hiện lặp.** Tương đồng yêu cầu trong 30 phút → tăng bậc và nói rõ; sổ năng lực model.

**B8 — Phản hồi và lịch sử.** Một tin kết quả/lượt theo mục 3.5; dòng tiếp theo theo kết quả; dịch đủ 14 ngôn ngữ; bỏ `/remember` cho tin nhắn server đã ghi và khử trùng lặp ở `/remember` (role + nội dung + khoảng thời gian).

**B9 — Quan sát.** Nút "Xuất nhật ký để chẩn đoán" gom `turn-report.json`, telemetry, plan, acceptance (che bí mật).

### Tiêu chí hoàn thành
- Với cuộc chat gốc phát lại bằng mô phỏng (model yếu: không gọi tool/ghi JSON hay bị cắt): "Thêm giao diện màu tím" ra thay đổi thật và nghiệm thu theo màu/bộ chọn trong **lần gõ đầu tiên**; "Thêm 7 ngôn ngữ phổ biến" ra bộ chọn đủ 7 ngôn ngữ; "Chuyển thành chữ thư pháp" đổi phông đúng phần tử; không yêu cầu nào phải gõ lại.
- Không còn trường hợp báo "Hoàn tất" mà `changedFiles=0` hoặc không có kiểm tra theo yêu cầu đạt.
- Mọi thông báo đúng ngôn ngữ người dùng; chat không còn tin trùng.
- Test baseline không giảm; có `turn-report.json` cho mọi lượt.

### Bàn giao
Zip sạch, `UPGRADE_REPORT_v1.48.0.md` (ĐÃ LÀM / CHƯA LÀM / CHƯA KIỂM kèm bằng chứng), danh sách chính xác file đổi và hàm đã giữ nguyên, kết quả test trước/sau, bản ghi mô phỏng cuộc chat gốc trước/sau, ảnh chụp giao diện desktop và 390×844. Mọi thay đổi ngoài phạm vi phải nêu lý do.
