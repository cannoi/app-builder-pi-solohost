# UPGRADE REPORT v1.26.0 — Self-Tuning & Log-Audit Engine (hoàn thiện trên bản CompleteUpgrade-v2)

Nền: `App-Builder-Pi-SoloHost-v1_25_1-CompleteUpgrade-v2.zip` (đã có khung `src/selftune/*`, Fast Preview/Fast Agent, vendor-kit, payload-infer, template games-arcade).
Mục tiêu giữ nguyên: App quốc tế tinh gọn, đa ngôn ngữ (14), chat trả lời theo ngôn ngữ người dùng, AI hữu ích cho người dùng phổ thông.

## 1. Lỗi thật tìm thấy khi rà bản upload → đã sửa

| # | Lỗi | Hậu quả | Sửa |
|---|---|---|---|
| 1 | `pipeline.js` tự xóa `failedCriteria` và nâng `passedCount = totalCount` khi thấy chữ "scroll" | App lỗi bị báo ĐẠT nghiệm thu (kể cả shadow) | Gỡ hẳn. D3 chuyển vào `evaluateAcceptance`: shadow giữ "fail" (chỉ gắn nhãn `verifierWeak`); `on` đổi thành **unverified** (không bao giờ thành passed), chỉ khi không có lỗi JS/console/request |
| 2 | D3 đọc sai cấu trúc dữ liệu (`pass`/`type` thay vì `status`/`kind`) | Không bắt được ca "chỉ scroll" ngoài đời thật | Viết lại theo cấu trúc thật; có test |
| 3 | Dấu vân tay bằng chứng đọc sai trường preview (`port/stdoutTail` ↔ thực tế `hostPort/stdout/stderr/rootStatus`) | Stamp luôn rỗng | `stampInputsFromRuntime()` |
| 4 | Codemod: ladder phát tên `sqlite_memory_to_datafile` nhưng code chỉ hiểu tên khác; 3 codemod khác không tồn tại; mã sinh ra dùng `path` chưa import | Bước codemod không làm gì hoặc làm vỡ app | 3 codemod thật (sqlite `:memory:` → file dưới `DATA_DIR`, `PORT`+`0.0.0.0`, `express.json()`), idempotent, có sao lưu, test chạy thật mã đã vá; ladder chỉ quảng cáo codemod đã cài |
| 5 | `shadow` vẫn đổi hành vi (replan, ask_user, ghi đè hint, chạy codemod) | Trái cam kết "shadow = chỉ ghi lại" | Mọi thay đổi hành vi chỉ khi `SELF_TUNING=on`; shadow ghi sự kiện `[shadow]` |
| 6 | Replay "giả" (log tự soạn, số chẩn đoán gán cứng) | Test luôn đạt | Dùng **log thật 12/12**, số liệu tính từ log |
| 7 | Bộ kiểm thử không nhận nút "Thêm sản phẩm"/"Add product" (regex chỉ "+ add"/"add new"), hành động bị bỏ qua không ghi lý do | Nguồn gốc "Đã thử (scroll)" | Nhận diện Unicode rộng hơn; mọi hành động bị bỏ qua có `skippedReason`; thêm kiểm kê phần tử tương tác vào bằng chứng |
| 8 | Guard route cắt mất `:id`; D4 không bắt "thiếu PUT/DELETE" khi lỗi thật là POST; coi `.db` property là file sqlite; không biết router mount | Chẩn đoán sai lọt qua / chặn nhầm | Chuẩn hóa route, kiểm method/file/DB/cổng/mount prefix |
| 9 | Chuỗi UI tự kiểm có ở server nhưng **không có giao diện** | M5/M6 không dùng được | Thẻ "Tự kiểm / Báo cáo lỗi" trong AI Panel, 14 ngôn ngữ (cả `public/i18n.js` baseline) |
| 10 | 49 regex ý định dùng `\b` (ASCII) với từ tiếng Việt có dấu ("đăng nhập", "đơn hàng") | Không bao giờ khớp | Biên Unicode `(?<![\p{L}\p{N}_])` |
| 11 | `src/upgrade/engine.js` → `inspectUpgrade` dùng biến `sourceDir` chưa khai báo | **Upgrade Workshop sập ReferenceError** (lỗi có từ bản gốc) | Thêm `const sourceDir = projects.sourceDir(project.slug)`; 7 test upgrade đạt |
| 12 | Zip làm rơi file: **không có `Dockerfile` gốc và 29 `templates/**/Dockerfile`** | 10 test hygiene/template/docker lỗi; build ảnh thiếu file | Khôi phục `Dockerfile` từ `docker/Dockerfile.builder` (bản sao lưu trong zip); 29 Dockerfile template sinh lại bằng đúng hàm `dockerfile(entry)` của `scaffolds.js` — **hãy so với bản gốc của bạn** |
| 13 | Thiếu khóa i18n server: `dispatcher.safe_exit_*` (12 ngôn ngữ) và `panel.report_error_btn/self_audit_summary` (5 ngôn ngữ) | Safe Exit hiện khóa thô; test parity lỗi | Bổ sung bản dịch đủ 14 ngôn ngữ |

## 2. Đã làm được (Engine)

- **Ledger** JSONL theo ngày (xoay 5 MB, giữ 7 ngày, redact), dispatcher ghi sự kiện thật cho từng lỗi xác minh → KPI có dữ liệu.
- **Evidence Stamp**: hash mã, bảng route (acorn) + mount, kiểu DB, `express.json`, danh sách file, chẩn đoán boot, tail stdout/stderr, FlakyVerifyTracker (ghi ledger).
- **D1** hủy ≠ lỗi (luôn bật): không chẩn đoán AI, không auto-recovery, không monitor-error. **D2** thang NO_CODE_CHANGE (mở rộng ngữ cảnh → anchored edit → codemod → hỏi người dùng). **D3** verifier yếu. **D4** kiểm chứng claim (route/method/file/DB/cổng, giữ nguyên guard "validation_guard" của v2). **D5** progress meter (404→201 = tiến triển). **D6** trọng tài mâu thuẫn. **D7** biên Unicode.
- **Luật học được**: vòng đời candidate→shadow→active→retired, danh sách cấm; `verifier_strategy/open_modal_first` được tiêu thụ thật ở `buildAcceptancePlan`; `roundtrip_exclusion` đã có.
- **KPI + API**: `GET /api/panel/self-audit`, `GET /api/panel/report-error`, bật/tắt/xóa luật; AuditBrief ≤ 1,2 KB; dữ liệu dưới `DATA_DIR`, ghi nguyên tử.
- **Replay log thật** (tests/fixtures/logs/products-404-2026-12-12.txt): 4 chẩn đoán trong log → engine chắc chắn tránh 1 (sau khi hủy) + 1 auto-recovery + 1 monitor-error giả; phát hiện 1 chẩn đoán trùng bằng chứng; tiêu đề xác định "POST /api/products 404"; bác claim "thiếu PUT/DELETE" và "in-memory"; thang ladder bước 1→2; D3 bắt ca scroll-only; 404→201 là tiến triển.

## 3. CHƯA làm / hạn chế (nói thẳng)

1. **Chưa chạy E2E với Chromium/Docker/Raspberry Pi thật** (môi trường kiểm thử không có Playwright/Docker/mạng). 3 test cần `playwright` không chạy được ở đây.
2. **Không có mã app "products" lỗi trong zip** nên nguyên nhân gốc thật của "POST 404 → 201 id=null" chưa xác minh. Giả thuyết "server cũ chưa restart" **bị loại** (`NativePreview.run` luôn stop rồi start). Mỗi lần chạy nay có Evidence Stamp để lần sau kết luận bằng dữ liệu.
3. **Thiếu dữ liệu mẫu `templates/**/data/seed.json`** (11 template: `_core` và `domains/clinic, cms, commerce, community, crm, education, finance, games, restaurant, tasks`). Chúng **không có trong cả 3 zip bạn gửi** (công cụ nén của bạn bỏ mọi thư mục `data/`). Server đọc an toàn nên app vẫn chạy nhưng **không có bản ghi mẫu**; không thể tự dựng lại đúng nội dung → hãy chép từ repo gốc. Gây ra 3 test template lỗi.
4. Thang NO_CODE_CHANGE chỉ **thêm** gợi ý/codemod; **chưa bỏ qua cuộc gọi AI chẩn đoán** khi bằng chứng trùng (bộ đánh giá cũ + Fast Agent của v2 có cơ chế riêng).
5. Tên task do Planner AI đặt không bị ghi đè; tiêu đề xác định chỉ đưa vào AuditBrief khi có claim bị loại.
6. FlakyVerify mới ghi nhận, chưa tự chạy lại sạch; D8 có hàm nhưng chưa gắn (preview luôn restart).
7. Verifier "khám phá" mới ở mức: nhận diện nút mở modal rộng hơn + kiểm kê phần tử + luật `open_modal_first`.
8. Luật `timeout_threshold`, `ladder_order`, `context_width` lưu được nhưng chưa có nơi tiêu thụ; `helped/hurt` chưa đo tự động.
9. Codemod `insert_return_id`, `ensure_crud_route`, commit-persistence chưa làm (đã gỡ khỏi thang).
10. Regex dựng bằng `new RegExp(...)`/chuỗi chưa rà; thẻ UI mới chưa thử trên trình duyệt thật (chỉ kiểm cú pháp + cấu trúc + khóa i18n).

## 4. Lỗi có sẵn trong bản v2, KHÔNG thuộc phạm vi và đã giữ nguyên

Các test sau lỗi **y hệt** trên v2 gốc (không do nâng cấp này): `SoloHost compose ... no forbidden security_opt` (service sandbox-worker dùng `security_opt: no-new-privileges` — chính sách bảo mật, không đổi); test catalog đếm "10 domain packs" nhưng v2 thêm `games-arcade` (=11) và `selectRealTemplate ... /canvas-game/`; test chuỗi `CRITICAL FAILED NETWORK REQUESTS` (mã nay in `APP HTTP REQUESTS`); `Never claim an issue is fixed` trong prompt; cooldown `NaNms` của PanelDispatcher; `E2E plan saves hidden version`. Cần chủ dự án quyết định sửa mã hay sửa test.

## 5. Thay đổi hành vi buộc phải có (giải thích)

- D1 luôn bật mọi chế độ: sửa lỗi thuần, không phải "học".
- Nhận diện nút mở modal + `skippedReason` áp dụng cho mọi người: chỉ giúp kiểm thử tìm được nhiều form hơn, không hạ chuẩn.
- 49 regex Unicode: từ khóa tiếng Việt có dấu nay khớp thật → kế hoạch nghiệm thu/định tuyến ý định với câu tiếng Việt có thể khác trước.
- Gỡ đoạn nâng điểm nghiệm thu trong `pipeline.js`.
- Khôi phục Dockerfile (mục 12) và sửa `inspectUpgrade` (mục 11).
- Loại `public/downloads/app-builder-pi-solohost-v1.25.1-optimized.zip` (3,3 MB, bản nén cũ lọt vào cây mã, không được mã nào tham chiếu; `release-check` của dự án coi `.zip` là file cấm).
- Phiên bản **1.26.0** (package.json, tham số cache `?v=` của giao diện, tag ảnh trong compose) và `SELF_TUNING: "shadow"` trong compose.

## 6. Cách dùng

`SELF_TUNING=shadow` (mặc định): chỉ ghi "sẽ làm gì" (sự kiện `[shadow]` ở Plan → Technical details, thẻ Tự kiểm).
`SELF_TUNING=on`: áp dụng thang NO_CODE_CHANGE (kể cả codemod, sao lưu ở `DATA_DIR/self-tuning/backups`), hạ "interaction" fail → unverified khi checker không thao tác được, loại claim vô căn cứ khỏi hint, áp dụng luật active.
`SELF_TUNING=off`: tắt ledger/bộ dò (trừ D1). Khuyến nghị: chạy shadow vài ngày rồi bật `on`.

**Đóng gói:** công cụ nén của bạn đã làm rơi `Dockerfile` và `templates/**/data/`. Dùng `node scripts/release-check.mjs after <file.zip>` để kiểm tra zip trước khi phát hành.
