# PROMPT NÂNG CẤP — App Builder for Pi SoloHost (v1.16.0)
## Preview-aware AI điều phối · 9 ngôn ngữ cộng đồng Pi · Cửa sổ Builder tinh gọn

> Dán toàn bộ cho AI lập trình. **Gốc làm việc:** bản hiện tại của người dùng. Nếu prompt `PROMPT_UPGRADE_BUILDER_v1.15.0.md` (Native Shim, nút phục hồi, một nguồn trạng thái, yêu cầu sạch…) **chưa được áp dụng**, hãy dùng ZIP `app-builder-pi-solohost-v1_14_8-international-upgrade.zip` làm gốc và **không làm lại** những gì đã có (Resume + `grantRecovery`, khám phá→chốt→plan, đặt tên, template theo miền).

---

## 0. VAI TRÒ & MỤC TIÊU BẤT BIẾN

Bạn là kỹ sư trưởng nâng cấp **App Builder for Pi SoloHost** (Node ≥22, ESM, SQLite, Raspberry Pi/SoloHost).

Mục tiêu sản phẩm: **một app quốc tế tinh gọn + đa ngôn ngữ + chat trả lời theo ngôn ngữ người dùng + sức mạnh AI → app thực sự hữu ích cho người dùng phổ thông.**

Nguyên tắc cho người dùng không rành kỹ thuật: một màn hình – một việc – một nút chính; không lộ log/mã lỗi trừ khi người dùng mở "Chi tiết"; trung thực (chưa kiểm chứng thì nói chưa kiểm chứng); không để người dùng kẹt.

Luật làm việc: giữ nguyên mọi thứ ngoài phạm vi (nếu buộc đổi, ghi lý do); mỗi thay đổi hành vi có test; không ghi `PASSED` nếu chưa chạy (`NOT_TESTED`); cuối cùng chạy `node --check` toàn bộ, `npm run lint`, `npm test`, `npm run sim`, `npm run sim:panel`, khởi động server thật + E2E; đóng ZIP sạch (mục 6); báo cáo *đã làm / một phần / chưa làm / không kiểm chứng được*.

---

## 1. HIỆN TRẠNG ĐÃ XÁC MINH (từ mã nguồn ZIP v1.14.8-international)

### 1.1 AI điều phối chưa "nhìn thấy" Preview
- Công cụ Panel (`src/panel/tool-schemas.js`, `tools.js`): có `get_preview_state` (probe Playwright **trực tiếp**, hỏng khi không có Chromium), `get_runtime` (chỉ đọc `runtime.json`), `get_test_results`, `get_jobs`, `get_diagnosis`. **Không có** công cụ nào trả về: đuôi log stdout/stderr của Preview, lỗi console/lỗi trang, request mạng thất bại, kết quả từng thao tác click/scroll/nhập, ảnh chụp màn hình gần nhất.
- `GET /api/projects/:id/logs` (`src/api/routes.js`) thực chất trả **danh sách job**, không phải log Preview. `src/runtime/native-preview.js` giữ stdout/stderr trong bộ nhớ (`clip(...)`) nên mất khi khởi động lại.
- Hệ quả: khi người dùng nói "nút bấm không chạy", AI điều phối chẩn đoán từ mô tả + mã nguồn, không từ bằng chứng chạy thật ⇒ đoán sai, lặp vòng sửa.

### 1.2 Đa ngôn ngữ chưa đủ & chưa đều
- `public/i18n.js` và `src/ai/language.js` → `SUPPORTED_UI_LOCALES = [en, vi, zh, ja, ko, es, fr, de, pt]`; `src/i18n/index.js` có thêm catalog `id` nhưng không nằm trong danh sách giao diện.
- **Khuyết khoá dịch:** `en`/`vi` = 167 khoá; `zh`/`ja`/`ko` = 154; `es`/`fr`/`de`/`pt` = 141 ⇒ 13–26 khoá rơi về tiếng Anh âm thầm.
- Không có: Filipino/Tagalog (0 tham chiếu), Hindi/Arabic/Turkish/Indonesian trong danh sách giao diện; **chưa phát hiện cơ chế đổi `dir="rtl"`** theo ngôn ngữ (Arabic).
- **97 chỗ** trong 8 file server (`pipeline.js`, `orchestrator.js`, `dispatcher.js`, `evaluator.js`, `acceptance.js`, `outcomes.js`, `engineering/report.js`, `github/user-errors.js`) viết cứng `language === 'Vietnamese' ? … : …` ⇒ chỉ có 2 ngôn ngữ, ngôn ngữ khác nhận tiếng Anh.
- Từ lần phân tích trước: `user-language.json` có thể ghi `"Other"`; tác vụ ghi tiếng Hàn trong khi locale nghiệm thu là `en`.

### 1.3 Cửa sổ AI Builder quá ồn
- `public/app.js` → `watch(jobId)` đẩy **mọi** sự kiện job vào khung chat qua `event(stage,status,message)`; nhiều sự kiện là khối nhiều dòng (`🎯 Mục tiêu & Tiêu chí…`, `📋 Nghiệm thu (0/4)`, kết quả sửa…).
- `event()` chỉ chặn bản text của kế hoạch có tiêu đề **Bug-Fix** (`/^(Kế hoạch sửa lỗi|Step-by-step Bug-Fix Plan)/`); **kế hoạch Feature Upgrade ("Step-by-step Feature Upgrade Plan (Agent Orchestrator) (0/7)…") không bị chặn** ⇒ checklist dạng text bị in lặp bên cạnh thẻ `renderOrchestratorCard`.
- `src/agent/orchestrator.js` → `startOrchestratorStep()` tự đổi bước đang chạy trước đó thành `done` khi bước khác bắt đầu ⇒ dấu ✓ có thể **sai** (bước thất bại/bỏ qua vẫn được tick).
- Thẻ checklist hiện có đã có ✓/⏳/✗/○ và %; thiếu: **một dòng trạng thái duy nhất** cho việc đang chạy, và **chi tiết ẩn mặc định bấm để xem**.

---

## 2. NÂNG CẤP

### P1 — AI điều phối đọc được Preview: Evidence thật, không đoán

**P1.1 Sổ bằng chứng Preview (bền, an toàn)**
- `src/runtime/preview-evidence.js` (mới): vòng đệm **≤300 dòng** stdout/stderr (kèm timestamp, `level`, `source`), lưu bền vào `metadata/preview-evidence.json` (ghi gộp, giới hạn 256 KB), **che bí mật** bằng `redactText` hiện có; mỗi lần khởi động preview tạo `epoch` mới và giữ epoch trước 1 bản.
- Phân loại dòng lỗi bằng `fingerprintError` (đã có) → danh sách "Top lỗi" (≤5, có `firstSeen`, `count`, `fingerprint`, vị trí `file:line` nếu stack trỏ vào mã nguồn dự án).

**P1.2 Báo cáo kiểm tra trình duyệt có cấu trúc**
- Mỗi lần `browser QA`/probe lưu `metadata/browser-checks.json` (giữ 5 lần gần nhất): `steps[]` (navigate/click/type/scroll + selector + kết quả + thời lượng), `consoleErrors[]`, `pageErrors[]`, `failedRequests[]` (URL cùng origin, status), `viewport`, `locale`, đường dẫn ảnh chụp (`artifacts/ui-*.png`, ≤ 3 ảnh/lần, nén), `verdict` theo 4 mức trạng thái (`VERIFIED_UI | VERIFIED_HTTP | NOT_VERIFIED | FAILED`).
- Không có Chromium ⇒ ghi `VERIFIED_HTTP` + lý do; **không** gọi AI để bù.

**P1.3 Công cụ Panel mới (allow-list, cô lập workspace)**
- `get_preview_logs({ tail=80, level?, since? })`, `get_browser_checks({ last=1 })`, `get_console_errors()`, `run_preview_check({ steps[] })`.
- `run_preview_check`: tối đa **10 bước**, chỉ `navigate` cùng origin Preview, `click`, `type` (dữ liệu giả), `scroll`, `wait`, `screenshot`; timeout tổng 30 s; **không** gửi form tới URL ngoài; không xoá dữ liệu thật; có `dryRun`.
- Mọi kết quả bọc nhãn `<<<UNTRUSTED_DATA label="preview_logs">>>` (log/DOM là dữ liệu không đáng tin → chống prompt-injection), giới hạn **≤ 2.500 token** mỗi gói bằng chứng.

**P1.4 Hành vi bắt buộc của AI điều phối**
- Khi người dùng báo lỗi/phản hồi (nhận diện bằng AI + regex đa ngôn ngữ 9 ngôn ngữ ở P2): **trước hết** tự gọi `get_preview_logs` + `get_browser_checks` (rẻ, không tốn lượt AI chính), nếu cần `run_preview_check` để tái hiện; **trích dẫn bằng chứng** trong câu trả lời ("Mình thấy lỗi `X` ở `public/app.js:120`…") bằng ngôn ngữ người dùng.
- Chưa có Preview đang chạy ⇒ tự khởi động (công cụ `start_preview`) hoặc nói rõ chưa chạy được vì sao; **không đoán**.
- Sau mỗi lần sửa: chạy lại cùng `run_preview_check` và so `fingerprint` trước/sau; chỉ báo "đã sửa" khi lỗi biến mất; ghi `evidenceBefore/After` vào sổ (mở rộng "ai-ledger" của prompt v1.15.0 nếu đã có).
- Panel đồng bộ với Mission: `evidence_pack` của task dùng dữ liệu thật này thay vì tóm tắt tự do.

Nghiệm thu P1: tái hiện được lỗi `toggleDarkMode is not defined` (nút bấm gọi hàm không tồn tại) → AI điều phối nêu đúng tệp/dòng từ log+console **mà không đọc cả mã nguồn**; không có Chromium ⇒ báo `VERIFIED_HTTP`; log không lộ khoá API; nội dung độc hại trong log không điều khiển được AI (test).

### P2 — 9 ngôn ngữ cộng đồng Pi (UI, Panel, Builder, app tạo ra, chat)

**Danh sách 9 ngôn ngữ đề xuất (người dùng xác nhận lại; không có số liệu chính thức trong môi trường này):**
`en` English · `vi` Tiếng Việt · `id` Bahasa Indonesia · `fil` Filipino · `es` Español · `pt-BR` Português (Brasil) · `hi` हिन्दी · `ar` العربية (RTL) · `tr` Türkçe.
Các ngôn ngữ đang có (`zh`, `ja`, `ko`, `fr`, `de`) **không xoá**: giữ làm "Ngôn ngữ khác" (ẩn dưới mục *Thêm ngôn ngữ*), nhưng **9 ngôn ngữ trên là bộ chính** thấy ngay trong bộ chọn, có đủ 100% khoá và được kiểm thử. (Nếu người dùng muốn đổi bộ 9, chỉ sửa một hằng `PRIMARY_LOCALES`.)

**P2.1 Giao diện Builder**
- Tách `public/i18n.js` (1.492 dòng, một file) thành `public/locales/<locale>.json` **nạp lười** theo ngôn ngữ đang dùng (giảm tải Raspberry Pi); `en` là nguồn chuẩn.
- **Kiểm thử đủ khoá:** test CI so khoá `en` với 9 ngôn ngữ chính — thiếu là **fail**; báo cáo khoá thừa/thiếu. Bổ sung 26 khoá đang thiếu của `es/fr/de/pt`, 13 khoá của `zh/ja/ko`.
- Định dạng ngày/giờ/số/tiền bằng `Intl`; số nhiều (plural) bằng `Intl.PluralRules`; font dự phòng cho Devanagari/Arabic; **RTL**: tự đặt `<html lang dir>`, dùng thuộc tính CSS logical (`margin-inline`, `inset-inline`), lật biểu tượng định hướng; kiểm thử ảnh chụp ở `ar`.
- `src/ai/language.js`: thêm `fil` (và ánh xạ `tl`→`fil`), `pt`→`pt-BR`; nhận diện theo **chữ viết** cho Arabic/Devanagari và theo từ dừng (stopword) cho `id/fil/tr/es/pt`; không bao giờ ghi `Other`/rỗng.

**P2.2 Thông báo server (Panel/Builder)**
- Thay **97** biểu thức `language === 'Vietnamese' ? … : …` bằng danh mục khoá `src/i18n/messages/<locale>.json` + hàm `t(locale, key, vars)`; di trú dần theo từng file (bắt đầu từ `orchestrator.js`, `dispatcher.js`, `pipeline.js`), có test tự động quét **cấm** thêm ternary ngôn ngữ mới. Mọi sự kiện/nhật ký/checklist hiển thị cho người dùng theo ngôn ngữ đã khoá.

**P2.3 App do Builder tạo ra**
- Chuỗi ngôn ngữ duy nhất: **tin nhắn người dùng → locale UI → locale trình duyệt → English**; lưu 1 lần `user-language.json`; kế thừa cho Panel, Builder, nghiệm thu, chat của app.
- Mặc định app tinh gọn: **2 ngôn ngữ** (ngôn ngữ người dùng + English) với nền tảng i18n chuẩn (`i18n/<locale>.json`, bộ chọn ngôn ngữ, `lang`/`dir`, lưu lựa chọn); nút "Thêm ngôn ngữ → 9 ngôn ngữ Pi" tạo thêm file dịch **có nhãn dịch máy**, không phình mặc định.
- **Chat của app trả lời theo ngôn ngữ người dùng:** system prompt có chỉ thị rõ + phát hiện ngôn ngữ từng tin; test mỗi trong 9 ngôn ngữ (chat vi → trả lời vi; chat ar → trả lời ar RTL).
- Cổng chất lượng (đã có `hasLanguageFoundation`): kiểm tra thêm không lẫn ngôn ngữ trên cùng màn hình và không còn khoá trống.

Nghiệm thu P2: đổi giữa 9 ngôn ngữ không còn chuỗi tiếng Anh sót (trừ tên riêng); `ar` hiển thị RTL đúng; tạo app bằng câu tiếng Indonesia/Filipino/Hindi → UI, chat và thông báo Builder đều theo ngôn ngữ đó.

### P3 — Cửa sổ AI Builder tinh gọn: chỉ Kế hoạch + Checklist, tiến trình thu thành 1 dòng

Hành vi mong muốn (chế độ mặc định, không phải chế độ "kỹ thuật"):
1. Khi chạy Plan, khung Builder chỉ hiển thị **một thẻ**: tiêu đề kế hoạch + `done/total` + thanh tiến độ + **checklist** (✓ xong · ⏳ đang chạy · ✗ lỗi · − bỏ qua · ○ chờ), mỗi bước chỉ **tiêu đề** (mô tả 1 dòng ở trạng thái thu gọn).
2. Dưới bước đang chạy: **đúng 1 dòng trạng thái đơn giản** bằng ngôn ngữ người dùng, ≤ 80 ký tự, kèm spinner + thời gian đã chạy. Ví dụ: "⏳ Đang chạy ứng dụng để kiểm tra… 0:42". Không ID, hash, stack, JSON.
3. **Bấm dòng trạng thái (hoặc bước) → mở "Chi tiết"**: dòng thời gian sự kiện của bước đó (cuộn, ≤200 dòng), log, ảnh chụp, nút Sao chép. Mặc định **đóng**; nhớ lựa chọn người dùng (tuỳ chọn "Luôn hiện chi tiết").
4. **Làm đến đâu tick đến đó, và tick phải đúng:** bước chỉ ✓ khi có sự kiện hoàn thành **kèm bằng chứng** (`completeOrchestratorStep`); sửa `startOrchestratorStep` **không** tự chuyển bước trước thành `done`; bước thất bại ⇒ ✗ kèm 1 dòng lý do; bước chưa xác minh (ví dụ thiếu Chromium) ⇒ ✓ "một phần" (`VERIFIED_HTTP`) chứ không phải ✓ đầy đủ.
5. **Không in sự kiện lẻ vào chat nữa:** `event()` trong `watch()` chỉ in (a) thông báo cuối cùng thành công/thất bại, (b) banner lỗi **một dòng + một nút hành động**. Mọi sự kiện khác gom vào chi tiết của bước tương ứng. **Chặn cả bản text của kế hoạch Feature Upgrade** (tổng quát hoá regex hiện chỉ chặn Bug-Fix thành "mọi tiêu đề `Step-by-step … Plan (Agent Orchestrator)`" hoặc dựa vào `plan.kind`, không dựa vào văn bản).
6. **Ánh xạ sự kiện → bước:** bảng cố định `stage → stepKey` (`inspect|diagnose → reproduce_inspect`, `plan → acceptance_criteria`, `deterministic|dare → deterministic_check`, `repair|ai|patch → apply_patch`, `test|security → verify_checks`, `verify|run|browser → live_browser_qa`, `rollback|done → finalize_or_rollback`) và **bảng cụm từ thân thiện** theo `stage/status` (9 ngôn ngữ, qua danh mục khoá của P2.2). Sự kiện không khớp ⇒ gắn vào bước đang chạy.
7. **Một component dùng chung** `progress-checklist` cho cả khung Builder và tab Kế hoạch của AI Panel (không nhân đôi giao diện); trạng thái lấy từ `job.orchestratorPlan` + trường mới `currentAction { stepKey, phraseKey, startedAt }` do server phát; mở lại trang vẫn dựng lại đúng từ `job.events`.
8. Khả năng truy cập/di động: `aria-live="polite"` **chỉ** cho dòng trạng thái; `aria-expanded` cho phần chi tiết; chạm ≥ 40 px; cuộn không giật (không `scrollIntoView` mỗi sự kiện; chỉ dính đáy khi người dùng đang ở đáy — tận dụng `chat-scroll.js` hiện có).

Nghiệm thu P3: chạy kế hoạch 7 bước → khung chat **không** xuất hiện khối text lặp; chỉ có 1 thẻ checklist + 1 dòng trạng thái; mở chi tiết thấy đủ sự kiện; bước lỗi không bị tick ✓; kế hoạch Feature Upgrade và Bug-Fix hiển thị giống nhau; 9 ngôn ngữ đều có cụm từ trạng thái.

---

## 3. KHÔNG ĐƯỢC ĐỔI
API công khai (chỉ **thêm** endpoint/trường), schema DB hiện có (chỉ thêm có migration), AI Provider Hub, bảo mật/redact, chính sách cài đặt `--ignore-scripts`, SoloHost manifests (chỉ đổi tag version), Preview không phụ thuộc Podman, Upgrade Workshop/Import/Publish/GitHub, `grantRecovery`/`chat-scroll.js`, các tính năng khám phá→chốt→plan và cổng chất lượng miền. Mọi ngoại lệ phải ghi trong báo cáo.

---

## 4. KIỂM THỬ BẮT BUỘC
`tests/preview-evidence.test.js` (vòng đệm, che bí mật, epoch, top lỗi, giới hạn token) · `tests/panel-preview-tools.test.js` (4 công cụ mới, allow-list, cô lập workspace, UNTRUSTED_DATA, injection trong log) · `tests/panel-evidence-first.test.js` (báo lỗi → gọi công cụ bằng chứng trước; so trước/sau sửa) · `tests/i18n-key-parity.test.js` (9 ngôn ngữ đủ khoá; thiếu = fail) · `tests/i18n-no-language-ternary.test.js` · `tests/i18n-rtl.test.js` · `tests/language-detect-pi9.test.js` · `tests/app-language-chat.test.js` (chat theo từng ngôn ngữ) · `tests/progress-checklist.test.js` (không in sự kiện lẻ, tick đúng, chặn plan text mọi loại, dòng trạng thái ≤80 ký tự, mở/đóng chi tiết, lưu tuỳ chọn) · E2E server thật: tạo app → chạy Plan → quan sát chỉ 1 thẻ + 1 dòng; báo lỗi giả → AI điều phối trích dẫn log/console.

---

## 5. THỨ TỰ ĐỀ XUẤT
P1.1–P1.3 → P3 (UI quiet mode, vì cần cùng bảng sự kiện) → P2.1/P2.2 (di trú khoá, đồng thời cung cấp cụm từ cho P3) → P1.4 → P2.3. Chạy toàn bộ test sau **mỗi** bước; không viết lại `pipeline.js` một lần.

## 6. ĐÓNG GÓI ZIP
Loại: `projects/`, `data/*` (đặc biệt `ai-provider-hub.credentials.json`, `ai-provider-hub.key`, `*.log`), `node_modules/`, `.env*` (trừ `.env.example`), mọi `*.zip` lồng nhau, `.git`. Đồng bộ version = `1.16.0` (package.json, 3 file compose, cache-bust `public/index.html`); nhắc publish image GHCR cùng tag. Giải nén ZIP vừa tạo ở thư mục mới, chạy lại toàn bộ test + boot server; so danh sách file với gốc; tính SHA256.

## 7. BÁO CÁO CUỐI (bắt buộc)
Bảng: hạng mục → Đã làm / Một phần / Chưa làm / Không kiểm chứng được + bằng chứng; danh sách file thêm/sửa/xoá so với bản gốc; thay đổi ngoài phạm vi + lý do; rủi ro còn lại + việc người dùng cần làm (xác nhận 9 ngôn ngữ, publish image, đổi key AI nếu từng nằm trong ZIP); link ZIP + SHA256.
