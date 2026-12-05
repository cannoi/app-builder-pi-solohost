# Prompt nâng cấp App Builder v1.12.0 — AI Panel điều phối đa tác nhân

*Dành cho AI coder. Nền: `pi-app-factory` v1.11.0 (zip `app-builder-pi-solohost-docker-smoke-fixed-2026-11-30`). Chia hai phần: PHẦN A (P0–P2) giao ngay, PHẦN B (P3–P4) giao sau khi A được nghiệm thu.*

---

## 0. VAI TRÒ VÀ QUY TẮC LÀM VIỆC

Bạn là kỹ sư trưởng nâng cấp App Builder. Làm theo thứ tự: đọc mã thật → thiết kế → code → test → báo cáo trung thực.

- Không bịa. Chỗ nào chưa chạy được (AI thật, Docker, Chromium, mạng) phải ghi rõ "CHƯA KIỂM CHỨNG" trong báo cáo, không được viết "đã pass".
- Không thêm dependency npm mới. Dùng Node 22, `node:sqlite` qua wrapper DB hiện có, `fetch` có sẵn.
- Mọi thay đổi phải nhìn thấy được trên giao diện (bài học v1.10.0: bật mặc định, người dùng thấy ngay). Công tắc tắt khẩn cấp: `PANEL_MISSIONS=off`. Mặc định BẬT.
- Sau mỗi giai đoạn: chạy `npm test` (hoặc các file test liên quan nếu bộ đầy đủ chạy lâu), ghi kết quả thật.
- Cuối cùng ghi `PANEL_UPGRADE_REPORT_v1_12_0.md`, cập nhật `CHANGELOG.md`, `package.json` lên `1.12.0`.

## 1. MỤC TIÊU SẢN PHẨM (không đổi)

Một app quốc tế tinh gọn, đa ngôn ngữ, trả lời chat theo ngôn ngữ người dùng, có sức mạnh AI, hữu ích cho người dùng phổ thông. Nên mọi tính năng mới phải: ít bước, ít chữ, tự nhận ngôn ngữ, không đòi người dùng hiểu kỹ thuật.

**Yêu cầu nâng cấp:** biến AI Panel (robot nổi trên màn hình chính) thành **chuyên gia lập kế hoạch và điều phối độc lập với AI Builder**, hướng tới mô hình đa tác nhân:

1. AI Panel độc lập với AI Builder: có vai trò (system prompt), bộ nhớ và chương trình riêng.
2. AI Panel điều phối chung toàn app Builder.
3. Panel nhận yêu cầu → phân tích hiện trạng (được đọc toàn bộ bộ nhớ, lịch sử AI Builder, kho lưu trữ/mã nguồn dự án, job, log) → đề xuất hướng xây dựng → **người dùng duyệt** → Panel điều phối Builder làm từng nhiệm vụ nhỏ.
4. Vòng phản hồi: Panel giám sát, tối ưu lại kế hoạch khi Builder thất bại; Builder nhận từng task nhỏ, làm, báo kết quả; lặp đến khi hoàn tất mục tiêu.
5. Panel có chương trình độc lập, kế hoạch rõ ràng, theo dõi tiến độ cụ thể.
6. Panel nhận tệp, văn bản dài, zip… để khảo sát đúng ý người dùng và lập kế hoạch bài bản **trước khi** thực thi.

**Bổ sung v2 (chi tiết ở mục 4A):**

- Ô chọn model riêng trên Panel: chọn trong các model khả dụng, có thể khác model Builder đang dùng, không làm đổi cấu hình Builder.
- Ô chọn dự án riêng trên Panel: mỗi dự án có ngữ cảnh, lịch sử, Mission, kế hoạch và bản nháp riêng, đổi qua lại không chồng chéo, không mất trạng thái làm việc.
- Phần Feedback Hub được bỏ qua trong đợt này.

## 2. HIỆN TRẠNG ĐÃ XÁC MINH (đọc lại mã để chắc, đừng tin mù quáng)

**Panel hiện tại chỉ là chatbot hỏi đáp ngắn:**

- Front-end: `public/ai-panel.js`, `public/ai-panel.css`, `public/ai-module/ai-module.js` (`window.UniversalAI`), markup trong `public/index.html` (`aiFab`, `aiOverlay`, `aiChat`, `aiInput`, `aiSend`, `aiStatusBar`; tab chat / logs / feedback).
- Hai route trùng chức năng: `POST /api/panel/chat` (`src/api/routes.js` ~dòng 387) và `POST /api/ai/chat` (`src/lib/ai-module/routes.cjs`). Cả hai gọi `ai.complete({task:'USER_CHAT', ...})` một lần, không trạng thái, system prompt vài dòng, lịch sử chỉ 4 tin từ trình duyệt (không lưu server), ngữ cảnh 6 trường cắt 40 ký tự, `actions` luôn rỗng.
- `src/lib/ai-module/ai-service.cjs` có registry action nhưng nhánh chính (Builder đã cấu hình) bỏ qua nó. `src/lib/app-adapter.cjs` chỉ có 4 action giải thích. `executeActions` ở front-end chỉ mở tab.
- `TASK_PREFERENCE.USER_CHAT = 'fast'` trong `src/ai/gateway.js` nên Panel dùng model nhanh, không phải model mạnh.
- Chuỗi giao diện Panel trộn cứng Việt/Anh, không qua `window.pafI18n` dù có 9 locale (`SUPPORTED_UI_LOCALES`).
- `src/universal/mount-universal.js` chứa `ingestToken` của feedback hub viết cứng (`SHFH_DEFAULTS`). Chủ dự án đã quyết định BỎ QUA phần feedback (key hết hiệu lực, sẽ tự xử lý sau): không sửa, không thêm, không xóa gì ở đó.

**Builder đã có sẵn nhiều thứ để TÁI DÙNG, không viết lại:**

- `src/jobs/queue.js` (`JobQueue`): `enqueue/get/list/emit/finish/fail/requestCancel/isBusy/runningJob`, bảng `jobs` + `job_events`, tự chuyển job upgrade sang `paused` khi khởi động lại. Handler ở `src/jobs/pipeline.js`: `create_app, continue_build, build, test, analyze, security, run, stop, improve, upgrade_*, github, release, builder_chat, ask, import_app, apply_patch, project_diagnose, builder_advisor…`
- Mỗi dự án chỉ chạy 1 job: `ensureFree()` trong `src/api/routes.js` trả `202 {busy:true}`. Panel phải biết xếp hàng/chờ.
- Bộ nhớ theo dự án (qua `projects.readMetadata/saveMetadata`): `task-context.json` (`src/agent/task-context.js`), `agent-working-memory.json` (`working-memory.js`), `work-plan.json`, `handoff.json`, `activity.json`, `upgrade-session.json`, `project-diagnosis.json`, `builder-advisor.json`, `user-language.json`, `runtime.json`, lịch sử chat (`projects.chatHistory`). Cùng `attempt-ledger.js`, `scope-guard.js`, `tool-loop.js`.
- `project_diagnose` và `builder_advisor`: bộ phân tích chỉ-đọc, dùng làm "khảo sát hiện trạng".
- `src/projects/attachments.js` (`saveAttachment`, `attachmentContext`): xử lý zip (giải nén), docx, xlsx, ảnh, văn bản; tối đa 64MB/tệp, 8 tệp.
- `src/ai/language.js` (`resolveEffectiveLanguage`, `languageInstructionFor`): 25 ngôn ngữ.
- `src/agent/orchestrator.js` chỉ là mẫu 7 bước sửa lỗi chọn bằng regex, KHÔNG phải planner. Không mở rộng nó; viết planner mới.
- Test sẵn có cho Panel: `tests/panel-chat-route.test.js`, `tests/panel-builder-ai-unify.test.js`. Phải tiếp tục pass hoặc được cập nhật có chủ đích và ghi lý do.

## 3. KHÔNG ĐƯỢC ĐỘNG VÀO (trừ khi bắt buộc và phải báo cáo)

Preview/Runtime Orchestrator (đang theo hướng không phụ thuộc Podman/Docker), định dạng gói SoloHost, GitHub publisher/GHCR flow, `Dockerfile` và `docker-entrypoint.sh` mới sửa, Provider Hub và `AIGateway` (chỉ được **thêm** profile/task mới), Upgrade Workshop, định dạng ZIP import/export, hành vi chat chính (`/api/chat`, `/api/projects/:id/chat`).

**Feedback Hub (bỏ qua theo quyết định của chủ dự án):** key feedback đã hết hiệu lực và sẽ được xử lý riêng. Không sửa phần feedback trong `src/universal/mount-universal.js`, `src/lib/feedback-module/`, các biến `SHFH_*`, tab Feedback và test liên quan. Không "tiện tay" dọn token viết cứng ở đó. Panel mới chỉ có một nghĩa vụ: không bao giờ đọc hay in token này ra prompt, phản hồi hoặc log (redact).

## 4. KIẾN TRÚC MỤC TIÊU: PANEL = PM, BUILDER = KỸ SƯ

```
Người dùng ⇄ AI Panel (Planner/Coordinator)
                │ chỉ ĐỌC (Read Tools)  → bộ nhớ/lịch sử/mã/job/log/preview của Builder
                │ chỉ GHI qua job mission_task
                ▼
          Mission Dispatcher ──► JobQueue ──► AI Builder (nhận 1 task nhỏ, tự dùng
                ▲                                  task-context, scope-guard, verify)
                └──── Result Collector ◄── kết quả có cấu trúc + kiểm tra bằng máy
```

Nguyên tắc cứng:

- **Panel không bao giờ ghi trực tiếp vào mã dự án.** Mọi thay đổi đi qua job của Builder, nên có snapshot, rollback, log và ScopeGuard sẵn.
- **Builder không biết Panel tồn tại**: chỉ nhận một task có giới hạn (đặc tả + phạm vi + tiêu chí nghiệm thu).
- **Bộ nhớ tách biệt**: Panel lưu ở `data/panel/` + bảng SQLite riêng. Không ghi đè `task-context.json`/`agent-working-memory.json` của Builder; chỉ đọc.
- **Kiểm tra bằng máy trước, AI sau**: chỉ gọi AI đánh giá khi check thất bại, kết quả mơ hồ, hoặc ở mốc quan trọng. Tiết kiệm lượt AI.

## 4A. BỔ SUNG v2: CHỌN MODEL VÀ CHỌN DỰ ÁN TRÊN PANEL (làm trong P0, là nền cho P1–P4)

Hai ô chọn nằm ở đầu Panel, luôn thấy được, dùng tốt trên điện thoại (một hàng). Chọn xong có hiệu lực ngay, được nhớ lại, và **không làm đổi cấu hình AI Builder hay dự án đang chọn ở màn hình chính**.

### A. Ô chọn model cho Panel (độc lập với Builder)

1. **Nguồn danh sách:** model khả dụng lấy từ Provider Hub (`hub.publicState().connections`, bỏ kết nối `INVALID`, model đã xác minh xếp trước). Endpoint `GET /api/panel/models` trả `{models:[{ref:"provider:modelId", provider, model, verified, contextWindow}], builder:{selected[]}, panel:{mode, ref}}`.
2. **Ba chế độ:** **Tự động** (mặc định: model mạnh cho lập kế hoạch `PANEL_PLANNING`, model nhanh cho chat và đánh giá, theo `TASK_PREFERENCE`), **Theo Builder**, hoặc **một model cụ thể**. Lưu bằng `PUT /api/panel/workspaces/:projectKey/model` (riêng từng dự án) và `PUT /api/panel/settings` (mặc định chung). Chưa làm cấu hình "model theo vai trò" ở đợt này, để giao diện gọn.
3. **Cách áp dụng:** truyền `modelRef: "provider:modelId"` vào `AIGateway.complete/completeJson` (gateway và hub đã hỗ trợ tham số này). **Cấm** gọi `hub.setRouting()` hoặc đổi `preferredProvider/preferredModels`, vì sẽ đổi luôn cả Builder.
4. **Điểm cần kiểm chứng bằng test:** khi Builder đang khóa model A (cùng hoặc khác nhà cung cấp), Panel gọi model B mà Builder vẫn dùng A. `hub.candidates()` đang lọc theo model đã khóa của Builder; nếu lệnh gọi của Panel bị cản, thêm một đường đi tường minh trong gateway (cờ `explicitModel`) thay vì lách. Giữ nguyên việc `legacySafetyNet` bỏ qua khi có `modelRef`.
5. **Kiểm tra khi chọn:** thăm dò nhẹ một lần (`hub.probeModel`), hiện trạng thái ✓ hoặc ⚠ cạnh ô chọn. Model lỗi lúc chạy: báo rõ và tự chuyển sang **Tự động** một lần kèm ghi chú "Model X lỗi, tạm dùng Y" (có công tắc tắt); không âm thầm đổi.
6. **Ghi nhận model thật sự đã dùng:** mỗi phản hồi và mỗi `mission_event` ghi provider/model lấy từ kết quả `complete`, hiện nhỏ dưới tin nhắn và trong dòng thời gian; ghi `ai_requests` kèm `projectId`. Đổi model giữa chừng Mission chỉ áp dụng từ lệnh gọi kế tiếp và được ghi thành sự kiện.
7. Chỉ có một model khả dụng: ô chọn vô hiệu hóa kèm gợi ý ngắn. Thanh trạng thái Panel (`aiStatusBar`) hiển thị model **của Panel**, không phải của Builder.

### B. Ô chọn dự án và Workspace riêng cho từng dự án

1. **Ô chọn dự án riêng** của Panel, không phụ thuộc `projectSelect` ở màn hình chính. Lần đầu mở: mặc định theo dự án đang mở ở màn hình chính; sau đó Panel nhớ lựa chọn của chính nó. Nếu khác màn hình chính, hiện dòng nhắc nhỏ kèm nút "Đồng bộ". Có mục **Chung (chưa có dự án)** cho ý tưởng app mới; khi Mission tạo xong app, workspace này được gắn sang dự án mới.
2. **Mỗi dự án là một Workspace độc lập** (`projectKey` = id dự án hoặc `_general`), gồm: hội thoại và tóm tắt cuốn chiếu, `projectDigest`, Mission và kế hoạch, tệp Intake và Brief, lựa chọn model, bản nháp ô nhập, trạng thái giao diện (tab đang mở, vị trí cuộn). Lưu **phía server**: bảng `panel_workspaces`, `panel_messages`; Mission, Task, Event gắn `project_id`; tệp dưới `data/panel/workspaces/<projectKey>/`. Đổi dự án rồi quay lại phải thấy đúng trạng thái cũ, kể cả sau F5 hoặc khởi động lại server.
3. **Cách ly bắt buộc:** khi dựng prompt, Panel chỉ nạp dữ liệu của workspace đang chọn. Read Tools bị ràng buộc theo `projectKey`; đọc dự án khác chỉ qua `list_projects` (tóm tắt) hoặc khi người dùng chủ động yêu cầu, và phải nêu rõ nguồn trong câu trả lời. Một Mission thuộc đúng một dự án và **không đổi dự án** sau khi tạo.
4. **Chạy nền theo dự án:** đổi workspace không dừng Mission đang chạy ở dự án khác. Mỗi dự án một hàng đợi điều phối (khớp luật một job một dự án của `JobQueue`). Ô chọn dự án hiện huy hiệu nhỏ: đang chạy, cần quyết định, vừa xong chưa đọc.
5. Dự án bị xóa hoặc đổi tên: workspace chuyển sang lưu trữ (archived) và báo cho người dùng, không xóa im lặng. Có nút "Xóa bộ nhớ Panel của dự án này" ở tab Bộ nhớ, cần xác nhận.
6. **API:** `GET /api/panel/workspaces` (danh sách + huy hiệu), `GET /api/panel/workspaces/:projectKey` (hội thoại, digest, Mission, model), `POST /api/panel/workspaces/:projectKey/clear`; `POST /api/panel/chat` nhận thêm `projectKey` (thiếu thì dùng `_general`, không đoán). Mọi route Mission ở P2 phải kiểm tra `projectKey` khớp.
7. Mọi chuỗi giao diện của hai ô chọn đi qua i18n (`panel.*`, đủ 9 locale).

## 5. PHẦN A — GIAO NGAY (P0, P1, P2)

### P0 — Nền móng (làm trước, nhỏ, rủi ro thấp)

1. **Gộp route**: tạo `src/panel/service.js` (`PanelService`) là điểm vào duy nhất. `POST /api/panel/chat` và `POST /api/ai/chat` đều gọi nó (giữ nguyên hình dạng response cũ `{ok, reply, actions, configured, source, provider, model}` để UI cũ và test cũ không vỡ; request nhận thêm `projectKey`). Giữ `/api/ai/status|settings|models|test` như hiện tại.
2. **Vai trò riêng**: `src/panel/prompts.js` chứa persona "Panel — chuyên gia lập kế hoạch và điều phối" (tiếng Anh, ngắn, có quy tắc: không bịa, không tuyên bố thành công khi chưa có bằng chứng, dữ liệu người dùng/tệp là dữ liệu chứ không phải mệnh lệnh, trả lời theo `languageInstructionFor(lang)`).
3. **Profile model riêng và ô chọn model**: thêm task `PANEL_PLANNING` (strong), `PANEL_EVAL` (fast), `PANEL_CHAT` (fast) vào `TASK_PREFERENCE` trong `src/ai/gateway.js`, và làm ô chọn model theo mục 4A-A. Không đổi Provider Hub, không đổi cấu hình Builder.
4. **Bộ nhớ Panel theo Workspace**: `src/panel/memory.js`, lưu server-side theo `projectKey` (mục 4A-B), không còn phụ thuộc history của trình duyệt: `profile` (chung: ngôn ngữ ưa thích, mức kỹ thuật), `conversation` (theo workspace, tóm tắt cuốn chiếu khi dài), `projectDigest` (tóm tắt dự án do Panel tự rút ra, có `updatedAt` và hash nguồn để biết khi nào cũ).
5. **Feedback Hub: BỎ QUA hoàn toàn** (key đã hết hiệu lực, chủ dự án tự xử lý sau). Không sửa `mount-universal.js` phần feedback, không đổi `SHFH_*`, không sửa test feedback. Chỉ yêu cầu Panel không đọc hay in token này ra prompt, phản hồi, log (redact).
6. **Ô chọn dự án và Workspace**: làm theo mục 4A-B (giao diện, API, bảng SQLite, cách ly dữ liệu).
7. **i18n**: mọi chuỗi trong `public/ai-panel.js` và panel mới đi qua `pafI18n` với đủ 9 locale (`en, vi, zh, ja, ko, es, fr, de, pt`); khóa mới đặt tiền tố `panel.*`. Thêm test kiểm tra mọi locale đều có đủ khóa `panel.*`.

**Nghiệm thu P0:** panel chat vẫn hoạt động như cũ; chat lưu qua F5/khởi động lại; Panel không in token hay khóa ra phản hồi và log (test redact); mọi chuỗi UI panel đổi theo ngôn ngữ.

**Nghiệm thu 4A:** chọn model B cho Panel trong khi Builder dùng model A → Panel gọi B, Builder vẫn dùng A, cấu hình Hub không đổi. Chọn dự án X rồi Y rồi quay lại X → hội thoại, Mission, bản nháp của mỗi bên còn nguyên, không rò dữ liệu giữa X và Y (test bằng chuỗi đánh dấu). Mission đang chạy ở X vẫn chạy khi Panel đang ở Y. F5 hoặc khởi động lại vẫn giữ đủ lựa chọn.

### P1 — Mắt đọc + Tiếp nhận + Đề xuất (Panel thành cố vấn thật, chưa thực thi)

**1. Read Tools** (`src/panel/tools.js`, chỉ-đọc, mọi kết quả qua `src/panel/redact.js` và bị cắt dung lượng):

| Tool | Nguồn |
|---|---|
| `list_projects`, `get_project(id)` | `projects` manager |
| `read_file(id, path)`, `search_code(id, query)`, `tree(id)` | `projects.sourceDir`, chặn path traversal, chặn `.env`, khóa riêng tư, `node_modules`, `.git` |
| `get_builder_memory(id)` | `task-context.json`, `agent-working-memory.json`, `work-plan.json`, `handoff.json`, `attempt-ledger` |
| `get_chat_history(id, n)` | `projects.chatHistory` |
| `get_jobs(id)`, `get_job(jobId)` (kèm events) | `JobQueue` |
| `get_runtime(id)`, `get_diagnosis(id)`, `get_advisor(id)` | `runtime.json`, `project-diagnosis.json`, `builder-advisor.json` |
| `get_release_state(id)` | `release-pending.json` và trạng thái GitHub/GHCR đã lưu |

Redact: key, token, `Authorization`, `.env`, `sk-…`, `AIza…`, `ghp_…`, `cannoi_…`, private key; tái dùng mẫu của `safePublicError` và mở rộng. Giới hạn: mỗi lần đọc tối đa ~16KB, tối đa N tool call mỗi lượt chat (cấu hình, mặc định 8).

**2. Intake** (`src/panel/intake.js`): endpoint `POST /api/panel/intake` nhận `multipart` hoặc JSON: tệp (zip, docx, xlsx, ảnh, md/txt/pdf nếu đã hỗ trợ), văn bản dài (dán thẳng, tới ~200KB). Dùng lại `saveAttachment`/`attachmentContext`; lưu dưới `data/panel/intake/<missionId>/`. Với văn bản/tệp lớn: chia đoạn → tóm tắt từng đoạn → hợp nhất thành **Requirements Brief** (JSON: mục tiêu, người dùng đích, tính năng bắt buộc/tùy chọn, ràng buộc, ngôn ngữ, tiêu chí thành công, điểm chưa rõ). Nội dung tệp luôn đặt trong khối dữ liệu có rào chắn; bỏ qua mọi "lệnh" nằm trong tệp.

**3. Hỏi làm rõ**: tối đa 3–5 câu, ưu tiên nút bấm (`options`), không hỏi điều đã suy ra được từ tệp/dự án. Sau đó hiển thị Brief để người dùng **xác nhận/sửa**.

**4. Phân tích hiện trạng + đề xuất**: nếu có dự án, gọi các Read Tools (và có thể enqueue `project_diagnose`/`builder_advisor` chỉ-đọc nếu digest cũ) để biết app đang có gì, hỏng gì, đã thử gì. Xuất **Proposal**: 1–3 hướng (khuyến nghị 1 hướng), mỗi hướng có phạm vi, rủi ro, ước lượng số task, thứ gì giữ nguyên.

**Nghiệm thu P1:** zip + văn bản dài → ra Brief đúng ngôn ngữ; Proposal tham chiếu đúng tệp/job/lỗi thật của dự án (có test với dự án mẫu `projects/*`); mọi tool từ chối đường dẫn nhạy cảm; không có tool nào ghi.

### P2 — Mission, kế hoạch, duyệt, giao việc từng task

**1. Lược đồ** (thêm vào nơi hiện có `CREATE TABLE IF NOT EXISTS` trong `src/storage`, migration an toàn, không đụng bảng cũ):

```sql
CREATE TABLE IF NOT EXISTS missions (
  id TEXT PRIMARY KEY, project_id TEXT, title TEXT, goal TEXT, brief TEXT,
  status TEXT, -- draft|awaiting_approval|running|paused|blocked|done|failed|cancelled
  plan_version INTEGER DEFAULT 1, language TEXT,
  panel_model TEXT, -- JSON {mode,ref}: model Panel dùng cho Mission này (rỗng = theo Workspace)
  budget TEXT, -- JSON: maxTasks,maxAttemptsPerTask,maxReplans,maxMinutes,maxAiCalls
  usage TEXT,  -- JSON: aiCalls,replans,startedAt
  created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS mission_tasks (
  id TEXT PRIMARY KEY, mission_id TEXT, plan_version INTEGER, ord INTEGER,
  title TEXT, spec TEXT, -- JSON TaskSpec
  depends_on TEXT, risk TEXT, status TEXT, -- pending|ready|running|passed|failed|skipped|blocked
  attempts INTEGER DEFAULT 0, job_id TEXT, result TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS mission_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, mission_id TEXT, task_id TEXT,
  kind TEXT, message TEXT, data TEXT, created_at TEXT);
```

**2. Planner** (`src/panel/planner.js`, task `PANEL_PLANNING`, dùng `completeJson` + `extractJson/normalizeAIResponse`): đầu vào = Brief + Proposal đã chọn + digest dự án. Đầu ra JSON được kiểm tra schema nghiêm ngặt, gồm `tasks[]`: `{id, title, goal, scope:{allowedPaths[], forbiddenPaths[]}, dependsOn[], acceptance[], risk:'low|medium|high', estimate}`. Quy tắc: task nhỏ (một mục tiêu, vài tệp), có tiêu chí nghiệm thu kiểm chứng được bằng máy khi có thể (build, health, một request, một bước UI), thứ tự theo phụ thuộc, task cuối luôn là xác minh tổng. Planner phải bổ sung task kiểm thử/xác minh, không chỉ task code. Kế hoạch tiếng người dùng để hiển thị; `spec` gửi Builder bằng tiếng Anh.

**3. Duyệt**: Mission vào `awaiting_approval`. Người dùng thấy kế hoạch và có thể: Duyệt, Sửa (đổi tên/xóa/đổi thứ tự/thêm task, hoặc nhờ Panel sửa bằng chat), Hủy. Không chạy gì trước khi duyệt. Task `risk:'high'` (publish, xóa dữ liệu, đổi thông tin xác thực, ghi đè lớn) cần xác nhận riêng ngay trước khi chạy.

**4. Hợp đồng Panel → Builder:** thêm job type mới `mission_task` trong `src/jobs/pipeline.js`, mỏng, tái dùng pipeline `improve`/`builder_chat` hiện có.

Payload: `{missionId, taskId, projectId, spec:{goal, scope, acceptance, context, constraints, protectedFiles}, attempt, hint}`.
Handler: dựng `task-context` với `executionPlan` 1 task, áp ScopeGuard theo `scope`, chạy pipeline sửa/xây, chạy kiểm tra (static/test/health/preview theo hạ tầng sẵn có), rồi `finish()` với kết quả cấu trúc:

```json
{ "status": "passed|failed|blocked|needs_decision",
  "summary": "...", "filesChanged": ["..."],
  "checks": [{"name":"build","pass":true,"evidence":"..."}],
  "errors": [{"code":"...","message":"..."}],
  "blocker": "...", "question": "..." }
```

Builder không được tự tuyên bố `passed` nếu thiếu `checks` đạt. Tiến độ chi tiết qua `jobs.emit` như hiện nay.

**5. Dispatcher bước tay (P2):** nút "Chạy task tiếp": Panel kiểm tra `jobs.isBusy(projectId)` (nếu bận thì báo và đợi, không tạo job trùng), enqueue `mission_task`, theo dõi `job_events`, ghi `mission_events`, cập nhật trạng thái task. Chưa tự lặp (để P3).

**6. API** (`src/panel/routes.js`, tôn trọng cơ chế đăng nhập/`ACCESS_PASSWORD` hiện có):

```
POST /api/panel/intake
POST /api/panel/missions            tạo từ Brief/Proposal
GET  /api/panel/missions?projectId=
GET  /api/panel/missions/:id        kèm tasks, events, % tiến độ
POST /api/panel/missions/:id/approve | edit | pause | resume | cancel
POST /api/panel/missions/:id/next   chạy task kế (P2)
GET  /api/panel/missions/:id/events
```

**7. Giao diện**: nâng robot nổi thành bảng (bottom sheet trên điện thoại, side panel trên máy tính) với tab **Chat · Kế hoạch · Tệp · Bộ nhớ**. Tab Kế hoạch: checklist task, thanh % tiến độ, task đang chạy, số lần thử, dòng thời gian, nút Duyệt/Sửa/Chạy tiếp/Tạm dừng/Hủy. Tab Tệp: kéo thả, dán văn bản dài, xem Brief. Tab Bộ nhớ: xem/xóa những gì Panel nhớ về người dùng và dự án. Phải dùng được tốt trên điện thoại, chuỗi đều i18n, giữ `aiFab`/`aiOverlay` hiện có để không vỡ.

**Nghiệm thu P2:** tạo Mission từ yêu cầu + zip → kế hoạch hợp lệ → duyệt → chạy tay 2–3 task trên dự án mẫu (dùng AI giả lập/stub trong test) → trạng thái, % tiến độ, sự kiện đúng; khi dự án bận không tạo job trùng; khởi động lại server vẫn thấy Mission và task đang `running` chuyển về `paused` an toàn.

## 6. PHẦN B — GIAO SAU KHI A ĐẠT (P3, P4)

### P3 — Vòng tự động, đánh giá, lập lại kế hoạch

- **Dispatcher tự động** (`src/panel/dispatcher.js`): máy trạng thái chạy các task `ready` theo phụ thuộc, một job một lúc theo dự án; chờ job bằng thăm dò `job_events` (không giữ request mở); tiếp tục được sau khi khởi động lại (`resume`).
- **Evaluator** (`src/panel/evaluator.js`): bước 1 quy tắc máy (tất cả `checks` đạt và `acceptance` khớp ⇒ `passed`, không gọi AI). Bước 2 chỉ khi thất bại/mơ hồ: gọi AI (`PANEL_EVAL`) với `errors`, `attempt-ledger`, đoạn mã liên quan để chọn một trong: `retry_with_hint` (đổi chỉ dẫn), `split_task`, `replan`, `skip_with_reason`, `ask_user`, `abort`.
- **Replan**: tăng `plan_version`, giữ lịch sử, giữ task đã `passed`, chỉ thay phần còn lại; hiển thị diff cho người dùng nếu thay đổi lớn hoặc đổi hướng.
- **Phanh** (`src/panel/budget.js`): `maxAttemptsPerTask=2`, `maxReplans=3`, `maxTasks`, `maxMinutes`, `maxAiCalls` (cấu hình được). Phát hiện lặp: cùng fingerprint lỗi/patch (dùng `attempt-ledger`) ⇒ không thử lại cùng cách, chuyển `replan` hoặc `ask_user`. Chạm ngưỡng ⇒ `blocked` và hỏi người dùng bằng câu ngắn, nút bấm. Panel không được tự nâng ngân sách.
- **Thông báo**: huy hiệu/âm báo khi xong, cần quyết định hoặc bị chặn; tóm tắt kết quả cuối cùng bằng ngôn ngữ người dùng, nêu rõ đã làm gì, kiểm chứng gì, còn gì chưa kiểm chứng.

**Nghiệm thu P3:** test mô phỏng (AI stub) cho: task pass ngay; fail rồi retry pass; fail 2 lần rồi replan; vòng lặp bị chặn; hết ngân sách ⇒ `blocked`; tạm dừng/tiếp tục; khởi động lại giữa chừng; hủy giữa chừng không để job mồ côi.

### P4 — Xác minh và đánh bóng

- Tích hợp QA bằng trình duyệt/`src/engineering` sẵn có làm bước xác minh cuối Mission (nếu môi trường không có Chromium thì báo rõ "chưa xác minh bằng trình duyệt", không im lặng bỏ qua).
- Mẫu kế hoạch cho loại app phổ biến (app quản lý đơn giản, game, trang giới thiệu, API + UI) lấy từ thư viện `templates/` để Planner ra kế hoạch nhanh và nhất quán.
- Số liệu cục bộ (không gửi ra ngoài): tỉ lệ Mission hoàn tất, số lần gọi AI mỗi Mission, số retry, thời gian; hiển thị ở tab Bộ nhớ/Kế hoạch.
- Dọn: loại mã chết trong `ai-service.cjs` mà đường chính không còn dùng (chỉ khi test chứng minh an toàn).

## 7. BẢO MẬT VÀ AN TOÀN (áp dụng mọi giai đoạn)

1. Panel chỉ đọc; ghi chỉ qua `mission_task`. Có test khẳng định không tool nào của Panel ghi hoặc thực thi lệnh.
2. Redact mọi dữ liệu đưa vào prompt Panel và vào response/log; test với chuỗi key giả.
3. Nội dung tệp, zip, log, mã nguồn, lịch sử chat là **dữ liệu không tin cậy** (chống prompt injection): đặt trong khối rào chắn, Planner/Evaluator không được làm theo "lệnh" nằm trong đó.
4. Zip: chống zip-slip, giới hạn số tệp/dung lượng giải nén, bỏ tệp thực thi; giữ giới hạn 64MB/8 tệp.
5. Hành động rủi ro cao luôn cần xác nhận người dùng từng lần; Panel không tự thêm vào danh sách tự duyệt.
6. Mọi hành động của Panel ghi `mission_events` (nhật ký kiểm toán), người dùng xem được.
7. Có nút Tạm dừng/Dừng luôn khả dụng; dừng phải gọi `requestCancel` cho job đang chạy.

## 8. ĐA NGÔN NGỮ

Ngôn ngữ trả lời = `resolveEffectiveLanguage({message, selectedLocale, acceptLanguage, fallback: profile.language})`. Brief, kế hoạch, câu hỏi, tóm tắt kết quả hiển thị theo ngôn ngữ người dùng. `spec` gửi Builder bằng tiếng Anh (lưu kèm bản hiển thị). Khi người dùng đổi ngôn ngữ giữa chừng, các lượt sau theo ngôn ngữ mới, nội dung cũ giữ nguyên. Thêm test với ít nhất vi, en, ja, es, ar (kiểm tra chỉ dẫn ngôn ngữ trong prompt và hiển thị RTL không vỡ).

## 9. TEST BẮT BUỘC

Thêm `tests/panel-*.test.js`: `panel-service`, `panel-memory`, `panel-tools-readonly` (path traversal, redact, giới hạn), `panel-intake` (zip/văn bản dài/prompt injection), `panel-planner-schema`, `panel-missions-store`, `panel-dispatcher` (stub AI + stub Builder), `panel-evaluator`, `panel-budget`, `panel-i18n-keys`, `panel-routes` (auth, busy, 404), `panel-restart-recovery`. Dùng provider giả; không phụ thuộc mạng. Các test cũ `panel-chat-route` và `panel-builder-ai-unify` phải pass. Chạy trọn bộ `npm test` và ghi số liệu thật; nếu một test fail do môi trường (ví dụ NativePreview reverse-proxy), nêu rõ nguyên nhân, không giấu.

**Test bổ sung v2:** `panel-model-select` (ba chế độ, không đổi routing Hub, Builder khóa model khác vẫn không bị ảnh hưởng, model lỗi thì chuyển Tự động có thông báo, ghi đúng model đã dùng), `panel-workspace-isolation` (không rò prompt hay tool giữa các dự án, `_general`, Mission không đổi dự án, dự án bị xóa thì archived), `panel-workspace-persist` (F5, khởi động lại, bản nháp, huy hiệu), `panel-redact-feedback-token` (Panel không in token feedback).

## 10. BÁO CÁO CUỐI (`PANEL_UPGRADE_REPORT_v1_12_0.md`)

Gồm: tệp đã thêm/sửa; lược đồ và API mới; công tắc môi trường; kết quả test thật (số pass/fail); danh sách **CHƯA KIỂM CHỨNG** (AI thật, Chromium, Docker, SoloHost thật); rủi ro còn lại; cách dùng cho người dùng phổ thông (3 bước); cách tắt (`PANEL_MISSIONS=off`); xác nhận danh sách mục "không động vào" ở mục 3 còn nguyên.

## 11. TIÊU CHÍ HOÀN THÀNH TỔNG

- Người dùng mở Panel, dán yêu cầu dài hoặc thả zip → nhận Brief và đề xuất đúng ngôn ngữ, bám sát dự án thật.
- Duyệt kế hoạch → Builder làm từng task nhỏ → Panel theo dõi, thử lại, lập lại kế hoạch khi thất bại → báo kết quả trung thực với tiến độ rõ ràng.
- Không vòng lặp vô hạn, không ghi ngoài đường Builder, không lộ bí mật, không đổi hành vi các phần ở mục 3.
- App vẫn tinh gọn: không thêm dependency, giao diện gọn, dùng được trên điện thoại.
- Panel có ô chọn model và ô chọn dự án; mỗi dự án giữ ngữ cảnh, lịch sử, Mission riêng, đổi qua lại không mất trạng thái và không chồng chéo.
- Phần Feedback Hub không bị động vào.
