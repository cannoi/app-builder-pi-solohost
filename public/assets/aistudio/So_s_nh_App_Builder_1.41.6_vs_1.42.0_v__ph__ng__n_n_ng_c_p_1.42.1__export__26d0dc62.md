# So sánh App Builder bản cũ (main, 1.41.6) và bản mới (1.42.0) + phương án nâng cấp 1.42.1

## 1. Cách kiểm tra và giới hạn

- Chạy thật cả hai bản bằng bộ mô phỏng AI có sẵn (`sim-harness`, mock AI, không gọi API thật), cộng các kịch bản tôi bổ sung: tạo nối tiếp, bấm Tiếp tục, model hay đọc file trước khi ghi, chỉ có model nhỏ.
- CHƯA làm: chạy với model thật, chạy toàn bộ \~250 file test, kiểm tra giao diện bản 1.42.0.
- Mỗi kết luận bên dưới ghi rõ là ĐÃ CHẠY hay MỚI ĐỌC CODE.

## 2. Vì sao bản cũ "vẫn ghi file được" còn bản mới lỗi

### 2.1 Tái hiện được (ĐÃ CHẠY)

| Tình huống | Bản cũ | Bản mới |
| --- | --- | --- |
| Tạo app mới trên dự án trống, AI ngoan | done, 26 file | done, 26 file |
| Model hay đọc 4–6 lượt rồi mới ghi | FAILED, 0 file (`repeated_tool_batch`) | done, ghi đủ (nhờ "cổng bắt ghi" mới) |
| Dự án ĐÃ có file, bấm Tiếp tục/Thử lại, AI ghi lại các file | done (nhưng thực tế không ghi gì) | FAILED: `0 agent writes, 26 files` |

Nguyên nhân dòng cuối (đã in log từng lệnh gọi tool):

1. `write_file` từ chối file đã tồn tại: "File already exists… Use search_replace". Tham số `overwrite=true` có tồn tại nhưng thông báo lỗi không nhắc, nên model không biết.
2. Bản cũ đếm CẢ lần ghi thất bại là "đã ghi" (`writes += 1` vô điều kiện) nên báo thành công giả. Bản mới đếm đúng (`ok !== false`) nên lộ ra bế tắc.
3. Bản mới còn siết: `maxNoWriteIterations` 6→3, tạo app 12→10 vòng, và khóa mọi tool đọc sau 2 lượt chưa ghi. Gặp file đã tồn tại thì cả ba chặn nhau: không ghi được, không được đọc, hết vòng. => Bản mới trung thực hơn nhưng thiếu đường lui. Đây là điểm vỡ chính.

### 2.2 Mới đọc code, chưa chạy (cần xác minh)

- `src/projects/task-sandbox.js` bản mới đã bỏ hai thứ của bản cũ:
  - Khi run lỗi giữa chừng, bản cũ vẫn giữ lại TỪNG file hợp lệ; bản mới chỉ giữ khi TẤT CẢ file JS hợp lệ (hoặc không giữ gì, chỉ lưu bản nháp). Một file lỗi cú pháp có thể làm mất cả đợt.
  - Khi SỬA dự án đã có (`before.size > 0`), bản cũ chặn đưa file lỗi cú pháp vào dự án thật; bản mới thì bỏ qua kiểm tra này và vẫn đưa vào. Nguy cơ app đang chạy bị hỏng sau một lần Improve.
  - Khi file bị loại vì lỗi cú pháp ở lần tạo đầu, kết quả trả về không còn `ok:false`, có thể hiện "xong" dù chưa ghi gì.
- `src/ai/hub/model-strength.js`: bản mới chặn cứng model "yếu" cho mọi tác vụ tool-calling (mọi bước tạo/sửa app đều cần tool). Danh sách chặn đã đo: gemini-2.5-flash-lite, gpt-4o-mini, gpt-4.1-mini, claude-haiku-4.5, gemma-3-27b, qwen2.5-coder-14b, llama-3.1-8b. Bản cũ không có cơ chế chặn này. Thử với key Gemini chọn flash-lite: bản mới tự đổi sang gemini-2.5-flash (không chặn, ĐÃ CHẠY). Nếu key chỉ có model nhỏ (vd. chỉ gpt-4o-mini) thì lỗi `AI_WEAK_MODEL_BLOCKED` (MỚI ĐỌC CODE).
- Bước "tùy biến template": giảm 8→5 vòng, 28→14 lệnh; nếu AI không ghi gì thì dự án bị hạ xuống INCOMPLETE (điểm ≤48) thay vì chỉ cảnh báo. Template đã có file sẵn nên `write_file` lại gặp đúng lỗi "already exists".

### 2.3 Điểm tốt của bản mới (giữ lại)

Cổng bắt ghi sau 2 lượt đọc; nén lịch sử tool theo ngữ nghĩa ("đừng đọc lại file đã đọc"); đếm ghi trung thực; Gemini hỗ trợ `toolChoice=required`; phân loại ý định hỏi/sửa (`panel/intent.js`); `done-gate.js`, `app-explainer.js`; mất `src/projects` đã được khắc phục (bản này có đủ 13 file).

### 2.4 Lỗ hổng kiểm thử

Kịch bản "AI quên Dockerfile…" trong `run-all.mjs` ghi PASS cả khi `status=failed` (chỉ kiểm tra file tồn tại). Không có test nào cho Tiếp tục/Thử lại trên dự án đã có file. Vì thế hồi quy lọt qua.

## 3. Nút thắt so với phần mềm AI code hiện đại

(Nhận định dựa trên cách các công cụ như Claude Code, Cursor, Aider, Cline, Replit Agent, Bolt/Lovable làm việc nói chung, không đo trực tiếp.)

| Hạng mục | Công cụ hiện đại | App Builder 1.42.0 |
| --- | --- | --- |
| Vòng lặp | Một vòng agent duy nhất: model tự lập todo, đọc → sửa → chạy → đọc lỗi → sửa tiếp | Nhiều tầng nối nhau: planner → mission → job → agent → QA → repair → gate; mỗi tầng có luật và ngưỡng riêng (`pipeline.js` \~8.000 dòng) |
| Ghi file | Công cụ sửa chịu được mọi trường hợp: ghi đè, diff, hoặc thay khối; lỗi trả về kèm cách sửa | `write_file` từ chối file có sẵn, lỗi gợi ý sai hướng, model phải đoán `overwrite` |
| Phản hồi lỗi | Chạy app/test thật rồi đưa lỗi thật cho model, không giới hạn cứng số vòng | Giới hạn vòng/lệnh nhỏ và cố định (5 vòng, 14 lệnh, 3 vòng không ghi) bất kể model |
| Tiêu chí xong | Chạy được, test qua, người dùng xem được bản chạy | Đếm số lần ghi (`writes ≥ 3`) + điểm chất lượng |
| Tiếp tục | Trạng thái nằm trong dự án (git/checkpoint), mở lại là làm tiếp | Tạo và Tiếp tục dùng chung một đường "create" không biết dự án đã có file |
| Chọn model | Cho người dùng chọn, cảnh báo khi yếu, thu hẹp bước nhỏ; hoặc dùng model cố định phía server | Chặn cứng theo regex tên model |
| An toàn | Checkpoint trước mỗi thay đổi lớn, khôi phục bằng một nút | Có snapshot nhưng cơ chế giữ file một phần đã bị đơn giản hóa |

Nút thắt cốt lõi: logic "đã xong chưa" nằm ở các heuristic bên ngoài vòng lặp (đếm ghi, regex model, ngưỡng vòng) thay vì ở kết quả thật (file có đủ không, app có chạy không). Mỗi lần siết một luật để chống "xong giả" lại tạo thêm một bế tắc ở chỗ khác.

## 4. Phương án nâng cấp tối ưu

### Giai đoạn A — vá hồi quy (1.42.1, làm ngay, rủi ro thấp)

A1. Ghi file không bao giờ bế tắc:

- Trong chế độ tạo/tiếp tục, `write_file` mặc định cho ghi đè các file chưa được người dùng chỉnh tay (hoặc luôn ghi đè sau khi tự tạo snapshot).
- Nếu vẫn từ chối, thông báo lỗi phải ghi rõ: "gọi lại write_file với overwrite=true, hoặc dùng search_replace".
- Ghi cùng nội dung hiện có trả `ok:true, unchanged:true`; đếm riêng `writesChanged`, `writesUnchanged`, `writesFailed`. A2. Tiếp tục/Thử lại nhận biết dự án có file: chuyển sang chế độ "hoàn thiện", đưa danh sách file hiện có và danh sách file còn thiếu vào prompt, không dùng prompt "tạo mới". A3. Tiêu chí xong dựa trên kết quả: đủ file bắt buộc + kiểm tra cú pháp + khởi động được + `/health`, thay cho `writes >= 3`. Không còn "xong giả" của bản cũ, không còn "thất bại giả" của bản mới. A4. `task-sandbox.js`: khôi phục giữ từng file hợp lệ khi run lỗi; chặn đưa file lỗi cú pháp vào dự án đang chạy khi Improve; luôn trả `ok:false` khi không đưa được gì vào dự án. A5. Giới hạn vòng theo model và theo tiến độ, không cố định: gia hạn khi mỗi vòng vẫn có tiến triển (file mới, lỗi giảm); chỉ dừng khi hai vòng liên tiếp không tiến triển. A6. Model nhỏ: bỏ chặn cứng. Hiện cảnh báo dễ hiểu và cho chọn "làm bản đơn giản" (ít file, bước nhỏ, template-first) hoặc thêm model mạnh. Chặn cứng chỉ khi model không hỗ trợ tool-calling. A7. Bước tùy biến template: khi AI không ghi được, giữ app mẫu chạy được với nhãn "bản mẫu, chưa tùy biến" thay vì hạ INCOMPLETE; tự thử lại một lần bằng ghi đè toàn file.

### Giai đoạn B — gom một vòng agent (1.43)

- Một vòng lặp duy nhất giống công cụ code hiện đại: tools `list/read/search/edit(diff hoặc replace)/write/run`, todo nằm trong vòng lặp, model tự quyết khi nào đọc, khi nào ghi.
- Planner/mission/QA/repair trở thành tool hoặc bước kiểm tra sau cùng, không phải tầng điều phối riêng.
- Kiểm tra bằng chạy thật (khởi động app, gọi API, mở trang bằng trình duyệt, chụp màn hình) và đưa kết quả thật cho model sửa tiếp; ngân sách theo token/thời gian chứ không theo số vòng cứng.
- Giữ hai điểm mạnh của 1.42.0: cổng bắt ghi và nén lịch sử theo ngữ nghĩa.

### Giai đoạn C — độ bền và trải nghiệm (1.44)

- Checkpoint tự động trước mỗi lượt sửa lớn; nút "Hoàn tác" luôn hoạt động; Tiếp tục đọc từ checkpoint.
- Nhận diện năng lực model bằng thử nghiệm ngắn (có gọi được tool không, có làm theo định dạng không) thay vì regex tên.
- Sửa bộ test: assert đúng trạng thái; thêm test hồi quy dưới đây.

## 5. Test hồi quy bắt buộc thêm

1. Tạo trên dự án đã có 26 file, AI ghi lại cả 26 file → kết quả `done`, nội dung mới được áp dụng.
2. Tạo dang dở (2 file) → Tiếp tục → đủ file, `done`.
3. Dự án trống, model đọc 6 lượt rồi ghi → `done`.
4. Improve sinh file lỗi cú pháp trên dự án có sẵn → KHÔNG vào dự án, trả `ok:false`, bản nháp được lưu.
5. Run ném lỗi sau khi đã ghi 15 file, 1 file hỏng → 14 file hợp lệ được giữ.
6. Key chỉ có model nhỏ → cảnh báo và chế độ đơn giản, không lỗi `AI_WEAK_MODEL_BLOCKED`.
7. Mọi kịch bản `run-all` phải assert trạng thái mong đợi, không chỉ "PASS nếu không ném lỗi".

## 6. Prompt dán cho agent code (giai đoạn A)

Bạn nâng cấp App Builder for Pi SoloHost từ 1.42.0 lên 1.42.1. Chỉ sửa hồi quy ở luồng ghi file; không viết lại kiến trúc; không xóa `src/projects/`, `src/ai/providers/`, `src/i18n/`, `solohost/`.

Làm lần lượt A1→A7 theo mục 4. Với mỗi mục:

1. Viết test thất bại trước (mục 5), chạy để thấy nó thất bại.
2. Sửa tối thiểu: chủ yếu `src/ai/agent-tools.js`, `src/agent/native-tool-loop.js`, `src/agent/agent-create.js`, `src/projects/task-sandbox.js`, `src/ai/hub/model-strength.js` + `hub.js`, `src/jobs/pipeline.js` (bước tùy biến).
3. Chạy lại test; trạng thái chỉ gồm PASS / FAIL / BLOCKED / NOT_TESTED kèm bằng chứng.

Bất biến phải giữ: không báo xong khi chưa có file; không giữ file lỗi cú pháp trong dự án đang chạy; mọi lỗi cho người dùng phải bằng ngôn ngữ của họ và có một nút việc nên làm tiếp.

Bàn giao: zip đầy đủ, `package.json` và mọi nơi ghi phiên bản đều là 1.42.1, báo cáo ĐÃ LÀM / CHƯA LÀM / CHƯA KIỂM, kết quả `npm test` đầy đủ.