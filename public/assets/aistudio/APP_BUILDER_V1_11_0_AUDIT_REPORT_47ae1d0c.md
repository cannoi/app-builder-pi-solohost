# APP BUILDER — PI SOLOHOST v1.11.0
## Báo cáo audit mã nguồn, kiểm thử và đề xuất kiến trúc AI Engineering

**Ngày kiểm tra:** 2026-11-30  
**Nguồn:** `app-builder-pi-solohost-v1_11_0-dockerfix.zip` và nhật ký phiên làm việc do người dùng cung cấp.  
**Chế độ:** Audit / inspect-only. Không sửa mã nguồn, không thay đổi project snapshot trong ZIP.

---

## 1. Kết luận điều hành

App Builder có nền tảng kỹ thuật đáng kể: Node.js 22, template library, project snapshots, DARE, route intelligence, static checks, unit tests, native preview, Playwright Browser Agent, acceptance criteria, task context, provider gateway và SoloHost release pipeline.

Tuy nhiên, các năng lực này hiện chưa được hợp nhất thành một chu trình engineering duy nhất. Luồng Improve thực tế vẫn có một vòng lặp riêng trong `src/jobs/pipeline.js` và `src/jobs/improve-ai-cycle.js`; `runVerifiedRepairLoop()` được export từ Engineering Toolkit nhưng không có call-site trong luồng thực thi chính. Evidence-to-AI bridge được gọi trực tiếp ở Upgrade, chưa được nối đồng đều vào Create/Improve.

**Đánh giá:** vấn đề cốt lõi không phải thiếu thêm một model AI hoặc tăng số lần retry. Vấn đề là chất lượng quan sát, phân loại bằng chứng, xác định nguyên nhân gốc, quản lý trạng thái tác vụ và xác minh hành vi chưa được điều khiển bởi một nguồn sự thật thống nhất.

## 2. Phạm vi và giới hạn kiểm thử

### Đã thực hiện

- Giải nén và kiểm kê archive.
- Đọc mã nguồn chính, các module engineering, browser QA, repair, task context, orchestration, preview và acceptance.
- Đọc project metadata, work history, runtime evidence và các checkpoint của `projects/so-ban-hang-nho`.
- Chạy `node --check` trên toàn bộ JavaScript trong `src/` và `public/`: **PASS, 0 lỗi cú pháp**.
- Chạy 7 nhóm test độc lập: **43/43 PASS**.
- Tái hiện bằng Node.js lỗi `ReferenceError: todayRevenue is not defined`.
- Tái hiện lỗi frontend `TypeError: Cannot read properties of undefined (reading 'length')`.
- Tạo browser mock phát đồng thời 404 asset và 500 API để kiểm tra thứ tự ưu tiên lỗi: E2E trả thông báo 404 trước dù bằng chứng 500 API cũng có trong cùng report.
- Kiểm tra hành vi acceptance với request lỗi.

### Chưa thể thực hiện trong sandbox này

- `npm ci` không hoàn tất trong thời gian chờ; `node_modules` thiếu `yaml`, `playwright` và các package cần thiết.
- `npm test` toàn bộ không hoàn tất; một số test thất bại do thiếu package, một số luồng bị timeout.
- `npm run sim` không khởi động được Builder vì thiếu package `yaml`; 13 scenario harness không thực sự chạy. Các lỗi `fetch failed` sau đó là hệ quả server không khởi động, không phải kết quả kiểm thử logic từng scenario.
- Không thể chạy Browser QA Chromium thật qua Playwright vì module npm `playwright` chưa được cài. Binary Chromium hệ thống có sẵn nhưng không thay thế được package Playwright.
- Không có API key/provider live hợp lệ để đánh giá chất lượng sửa mã của Gemini/DeepSeek. `docs/engineering/AI-REPAIR-EVAL.md` cũng ghi nhận live AI repair evaluation là `NOT_TESTED`.
- ZIP không chứa source code của ứng dụng quản lý bệnh viện trong transcript. Vì vậy không thể khẳng định đã tái hiện hoặc sửa lỗi `/made-by.png` và `reset()` trong chính ứng dụng bệnh viện đó.

**Kết quả kiểm thử không được diễn giải thành “toàn bộ test suite đạt”.**

## 3. Bằng chứng thực tế từ project session trong ZIP

Archive chứa metadata và snapshots của project `so-ban-hang-nho`, không phải source của app quản lý bệnh viện.

### 3.1 Lỗi backend xác định được

Trong snapshot `projects/so-ban-hang-nho/snapshots/2026-11-29T08-47-49-671Z-before-ai-improve-fix3/server.js`:

```js
const totalRevenue = todayOrders.reduce((sum, o) => sum + (Number(o.total) || 0), 0);

res.json({
  todayRevenue,
  todayOrderCount: todayOrders.length,
  totalProducts: db.products.length,
  totalCustomers: db.customers.length,
  recentOrders
});
```

Biến khai báo là `totalRevenue`, nhưng response dùng `todayRevenue`. Đây là lỗi tham chiếu biến chưa khai báo. Tái hiện trực tiếp cho kết quả:

`ReferenceError: todayRevenue is not defined`

### 3.2 Lỗi frontend dây chuyền

Trong `public/index.html`, `loadDashboard()` gọi `fetch('/api/dashboard')`, đọc JSON nhưng không kiểm tra `res.ok` hoặc schema phản hồi. Sau đó truy cập `data.recentOrders.length`.

Khi backend trả 500, response chỉ có `{ error, message }`, nên frontend phát sinh:

`TypeError: Cannot read properties of undefined (reading 'length')`

Đây là hai lỗi liên kết theo chuỗi backend → API → frontend. Việc chỉ sửa schema database là chưa có bằng chứng; lỗi trực tiếp đã xác định trong source là tên biến không đồng nhất.

### 3.3 Checkpoint chứng minh AI chưa sửa được lỗi

Các snapshot trước những lần Improve khác nhau vẫn giữ biểu thức `const totalRevenue = ...` và response `todayRevenue`. `work-plan.json` và `orchestrator-plan.json` ghi nhận job thất bại, patch không được xác minh, Browser QA 2/4.

`runtime.json` ghi nhận:

- Root page: HTTP 200.
- `/api/dashboard`: HTTP 500.
- Console: `TypeError ... recentOrders ... length`.
- UI vẫn có nội dung và click mở phần quản lý sản phẩm làm DOM thay đổi.

Đây là minh họa rõ vì sao “trang mở được” và “DOM thay đổi” không chứng minh workflow nghiệp vụ hoạt động.

### 3.4 Asset 404 chưa được chứng minh trong project snapshot này

Snapshot có `public/made-by.png`, `server.js` dùng `express.static(path.join(__dirname, 'public'))`, và HTML tham chiếu `/made-by.png`. Vì vậy không thể kết luận asset này thực sự thiếu trong snapshot đã lưu. 404 trong transcript app bệnh viện cần kiểm tra source và URL Preview cụ thể của project bệnh viện.

---

## 4. Các lỗi và khoảng trống được xác nhận trong Builder

### P0 — Error prioritization chưa đúng

`src/testing/playwright.js`:

- Thu thập console errors và failed HTTP requests.
- Nếu có console error, trả về ngay `Console error in browser: ...` trước khi xem xét mức nghiêm trọng của các failed requests.
- Một asset 404 có thể xuất hiện trước API 500 và trở thành thông báo lỗi chính, dù API 500 mới là lỗi gây hỏng chức năng.

Tái hiện bằng browser mock: phát 404 `/made-by.png` và 500 `/api/dashboard`; E2E trả `Console error ... 404`, trong khi `evidence.failedRequests` vẫn chứa cả hai request.

`src/jobs/acceptance.js` còn tính mọi `failedRequests` như lỗi trong tiêu chí `no_errors`, không phân biệt request quan trọng và tài nguyên phụ.

`src/engineering/browser/agent.js` cũng đánh dấu same-origin HTTP 404 là error. Cần phân loại theo resource type và chức năng: API/Document/JS/CSS thiết yếu khác ảnh/icon tùy chọn.

### P0 — Evidence chưa có chuẩn chung xuyên pipeline

`src/engineering/evidence.js` có thể xây dựng evidence block, nhưng `evidenceBlockFor()` chỉ được gọi trực tiếp ở `src/upgrade/engine.js`. Luồng Improve chính đang tự dựng context bằng diagnosis, recent activity, baseline tests, acceptance và browser probe.

Kết quả là các đường đi AI không nhất thiết nhận cùng cấu trúc bằng chứng, cùng confidence và cùng lịch sử lỗi.

### P0 — Repair engine mới chưa được nối vào đường chạy chính

`runVerifiedRepairLoop()` trong `src/engineering/orchestrator/repair-loop.js` được export qua `src/engineering/index.js`, nhưng không có call-site trong `src/jobs/pipeline.js` hoặc các module job chính.

Luồng Improve thực tế chạy DARE legacy và `requestImprovePatch()` trong vòng lặp riêng ở `pipeline.js`.

Có hai cơ chế sửa và nhiều cơ chế điều phối, khiến policy sửa, evidence, retry và rollback có thể lệch nhau.

### P1 — Task Context chưa thực sự persistent theo từng bước

`src/agent/task-context.js` có `saveTaskCheckpoint()` và `loadTaskCheckpoint()`. Nhưng trong pipeline, `saveTaskCheckpoint()` chỉ được gọi lúc bắt đầu Improve; không thấy gọi `loadTaskCheckpoint()` trong luồng thực thi. Gateway thêm events vào AsyncLocalStorage nhưng không tự ghi lại checkpoint sau từng bước.

Metadata session thực tế trong ZIP vẫn ở trạng thái `analyze/active`, provider/model rỗng, repair history và verification results trống dù job đã thất bại.

### P1 — Retry ngân sách bị lồng tầng

- `requestImprovePatch()`: tối đa 3 vòng bổ sung file, tối đa 3 vòng sửa đề xuất/format.
- `pipeline.js`: tối đa 3 vòng correction ở tầng Improve.

Các giới hạn cục bộ có thể cộng dồn thành nhiều request AI trong một job. Điều này làm tăng latency và khả năng rate-limit.

### P1 — Repair-loop dormant có nhánh no-progress chưa rollback

Trong `src/engineering/orchestrator/repair-loop.js`, sau khi AI patch được áp dụng, `notWorse(before, after)` cho phép giữ patch nếu điểm validation không xấu hơn, kể cả khi các lỗi cũ vẫn y nguyên. Khi `keyOf(report)` trùng `seen`, vòng lặp đặt `stopReason = 'no progress (same failures repeated)'` nhưng không gọi `restore()` cho checkpoint vừa áp dụng. Vì vậy nếu sau này nối loop này vào pipeline chính, patch không tạo tiến bộ vẫn có thể nằm lại trong source. Cần yêu cầu strict progress hoặc rollback ngay khi finding fingerprint không đổi.

### P1 — Checklist Orchestrator không phải execution orchestrator duy nhất

`src/agent/orchestrator.js` chủ yếu tạo checklist và cập nhật trạng thái. Code execution, patching, validation và rollback lại nằm ở `pipeline.js`/`improve-ai-cycle.js` và một repair-loop riêng trong Engineering Toolkit.

UI có thể hiển thị tiến trình theo checklist nhưng checklist không phải nguồn sự thật duy nhất của execution state.

### P1 — Xác nhận hội thoại không giữ pending intent

`preflightPrompt()` nhận thông điệp hiện tại; `/api/chat` không cung cấp trạng thái pending idea hoặc câu hỏi trước đó cho bước xác nhận. Vì vậy “Ok” hoặc “Sẵn sàng” có thể bị định tuyến thành reply chung thay vì xác nhận build.

### P2 — Monolith lớn, chi phí thay đổi cao

Kích thước mã nguồn:

- 153 file JavaScript trong `src/`.
- 101 test files.
- Khoảng 30,397 dòng JavaScript trong `src/`.
- `src/jobs/pipeline.js`: khoảng 3,728 dòng.
- `src/api/routes.js`: khoảng 1,494 dòng.
- `src/release/solohost.js`: khoảng 905 dòng.
- `src/dare/engine.js`: khoảng 856 dòng.
- `src/runtime/native-preview.js`: khoảng 836 dòng.

Đây là rủi ro maintainability và coupling. Không nên viết lại toàn bộ; nên tách theo trách nhiệm, có regression suite trước mỗi đợt.

---

## 5. Vì sao AI có thể “sửa lụi” dù đã có nhiều tính năng

1. **Signal bị xem như root cause:** “Console error 404” là triệu chứng, không tự chỉ ra file sai hoặc vì sao server không phục vụ file.
2. **Không ưu tiên lỗi theo ảnh hưởng:** asset 404 có thể che khuất API 500.
3. **Không có bằng chứng về data contract:** UI và API không được kiểm tra đủ chặt về status code, schema và kiểu dữ liệu.
4. **Evidence bị phân tán:** runtime metadata, activity, task context, browser evidence, test plan và repair history không đồng bộ thành một report chuẩn.
5. **Retry lồng tầng:** nhiều lần yêu cầu AI sửa lại cùng một đề xuất, đặc biệt khi provider đang lỗi.
6. **Tiêu chí click quá nông:** DOM thay đổi có thể chỉ là modal mở hoặc tab đổi; không chứng minh lưu dữ liệu hay nghiệp vụ thành công.
7. **Không có regression fixture cho lỗi thực tế:** typo biến `todayRevenue` cần được bắt bằng no-undef/static analysis hoặc API contract test, nhưng session cho thấy nó vẫn lọt qua.
8. **Conversation router thiếu state:** xác nhận ngắn không được gắn với ý tưởng đang chờ.

---

## 6. Kiến trúc mục tiêu đề xuất: Evidence-First AI Engineering

Không thay toàn bộ Builder. Giữ nguyên Template Library, AI Gateway, DARE, Snapshot, Native Preview, Browser Agent, SoloHost Publisher và UI hiện tại. Tổ chức lại luồng điều khiển quanh một Job Orchestrator và một Evidence Contract.

### 6.1 Evidence Contract duy nhất

Mỗi phát hiện phải có cấu trúc tối thiểu:

```json
{
  "id": "finding-001",
  "stage": "browser",
  "severity": "critical|high|medium|low",
  "class": "app|environment|optional_asset|provider|unknown",
  "code": "API_HTTP_500",
  "file": "server.js",
  "line": 82,
  "url": "/api/dashboard",
  "method": "GET",
  "status": 500,
  "message": "HTTP 500",
  "reproduction": "GET /api/dashboard",
  "confidence": 0.99,
  "firstSeen": "...",
  "occurrences": 3
}
```

Không để AI tự suy ra file hoặc nguyên nhân chỉ từ một dòng Console. Root cause phải được hỗ trợ bởi stack trace, route mapping, source location, static finding hoặc reproduction.

### 6.2 Một vòng điều phối duy nhất

`REQUEST → UNDERSTAND → INSPECT → REPRODUCE → ROOT_CAUSE → PLAN → PATCH → VERIFY → ACCEPT/ROLLBACK → LEARN`

Mọi CREATE/IMPROVE/REPAIR/UPGRADE dùng chung trạng thái job, evidence store, budget, checkpoint và acceptance report.

### 6.3 Quy tắc cho AI trước khi sửa

AI phải trả về:

- Root cause và confidence.
- Evidence IDs hỗ trợ kết luận.
- File/line bị ảnh hưởng.
- Vì sao các giả thuyết khác ít khả năng hơn.
- Patch nhỏ nhất dự kiến.
- Test cụ thể có thể làm patch thất bại.

Nếu thiếu bằng chứng, hệ thống chỉ được yêu cầu thêm dữ liệu hoặc hỏi người dùng; không được sửa code.

### 6.4 Deterministic-first

Ưu tiên AST/ESLint `no-undef`, syntax, imports, dependency, route map, asset existence, env declarations, port/bind, API contract và schema validation trước AI.

Ví dụ lỗi `totalRevenue`/`todayRevenue` phải được phát hiện trước khi gọi model.

### 6.5 Browser QA theo mức độ quan trọng

- API 5xx, API 404 cho route được UI sử dụng, JS exception, document 404, JS/CSS thiết yếu thiếu: chặn.
- Ảnh/icon không thiết yếu, favicon, third-party thất bại: cảnh báo, trừ khi acceptance yêu cầu.
- Dedupe console message với network event để không báo hai lỗi cho một nguyên nhân.
- Ghi `resourceType`, initiator, URL, status, request method và feature liên quan.

### 6.6 Functional verification thay cho DOM-only

Với mỗi acceptance criterion, sinh test thao tác và kết quả nghiệp vụ:

- Click mở form: kiểm tra form xuất hiện.
- Submit form: kiểm tra API 2xx và response schema.
- Đọc lại danh sách: xác minh record đã lưu.
- Kiểm tra dữ liệu trong test DB/temp project.
- Xác minh không có console exception và không phát sinh request lỗi quan trọng.

Mọi form test phải chạy trên project copy/database fixture riêng để tránh ghi dữ liệu thật.

### 6.7 Unified repair budget

Đề xuất ban đầu:

- 1 lần chẩn đoán không sửa.
- Tối đa 1 deterministic patch cho mỗi finding fingerprint.
- Tối đa 2 AI patch attempts cho toàn job.
- Không retry AI khi provider trả 429, 401, model-not-found hoặc network timeout; chuyển trạng thái provider failure.
- Mỗi patch phải có checkpoint, diff, test targeted và full acceptance.
- Nếu không cải thiện hoặc lặp lại finding: rollback patch vừa áp dụng và dừng.

### 6.8 Persistent Task Context thực sự

Lưu checkpoint sau từng stage: requirements, architecture, files inspected, decisions, evidence, patch diff, provider/model, test output, remaining issues và acceptance results. Khi resume phải load checkpoint, kiểm tra source hash và tiếp tục đúng stage; không khởi động lại từ đầu.

### 6.9 Conversation state

Lưu `pendingIntent`, `pendingIdea`, `awaitingConfirmation`, `lastQuestion`, `lastOptions` và trạng thái job. “Ok/Yes/Đồng ý/Sẵn sàng” chỉ được xem là xác nhận khi có một pending action hợp lệ.

---

## 7. Lộ trình triển khai an toàn

### Phase 0 — Baseline và test fixtures

- Bổ sung fixtures tái hiện lỗi `undefined variable`, API 500, API schema mismatch, missing optional image, missing critical script, provider 429.
- Chạy full test suite trong môi trường cài đủ dependencies.
- Ghi baseline test count, duration, memory và AI calls.

### Phase 1 — Observability và Error Classification

- Chuẩn hóa Evidence Contract.
- Ưu tiên API/JS errors trước asset warnings.
- Dedupe console/network events.
- Thêm route + asset manifest mapping.
- Chưa thay đổi hành vi tự sửa.

### Phase 2 — Evidence-First Diagnosis

- Nối evidence vào CREATE/IMPROVE/REPAIR/UPGRADE.
- Root cause bắt buộc trỏ về evidence ID và file/line hoặc reproduction.
- Chế độ diagnose-only không ghi mã.

### Phase 3 — Unified Repair Orchestrator

- Nối repair-loop vào đường chạy chính.
- Hợp nhất retry budget và provider error policy.
- Rollback khi no-progress, regression hoặc finding fingerprint lặp lại.

### Phase 4 — Functional QA

- API contract tests và schema tests.
- Form submit + persisted data verification.
- Mobile/desktop browser workflows.
- Test isolation và cleanup.

### Phase 5 — Persistent Context và Conversation State

- Persist/resume task context theo stage.
- Giữ pending idea và confirmation state.
- AI nhận cùng một lịch sử bằng chứng giữa các lượt gọi.

### Phase 6 — Refactor có kiểm soát

- Tách `pipeline.js` thành job handlers và service orchestration theo trách nhiệm.
- Không viết lại toàn bộ, không đổi SoloHost contract, không thêm Docker socket hoặc privileged mode.

---

## 8. Tiêu chí nghiệm thu cho bản nâng cấp AI Engineering

1. Lỗi undefined variable trong API được phát hiện bằng deterministic analysis trước AI.
2. API 500 không bị che bởi asset 404.
3. Optional asset 404 không chặn build nếu không ảnh hưởng acceptance.
4. API route 404/500 được UI sử dụng phải chặn nghiệm thu.
5. Click mở modal không được tính là hoàn thành workflow CRUD.
6. Submit phải kiểm tra status, schema và dữ liệu lưu thật.
7. Mỗi patch có diff, evidence, checkpoint và test report.
8. Lỗi không cải thiện phải rollback, không giữ patch ngẫu nhiên.
9. Không lặp cùng fingerprint hoặc gọi AI vô hạn khi provider lỗi.
10. Task resume giữ được provider/model, quyết định, lỗi, file đã sửa và kết quả kiểm thử.
11. “Ok” sau câu hỏi xác nhận build phải tiếp tục đúng ý tưởng đang chờ.
12. Không được báo PASS khi Browser QA hoặc functional verification chưa chạy; phải dùng `NOT_TESTED`/`NOT_AVAILABLE`.

## 9. Khuyến nghị cuối cùng

Ưu tiên sửa P0 trước: **error prioritization, evidence contract, và nối repair loop thực sự vào pipeline chính**. Tiếp theo mới cải thiện task memory, functional QA và chia nhỏ monolith.

Không nên tăng số lần gọi AI hoặc đổi model để xử lý vấn đề này. Một AI mạnh hơn vẫn có thể sửa sai nếu Builder đưa cho nó bằng chứng sai, thiếu thứ tự ưu tiên hoặc không có tiêu chí kiểm chứng đúng.

**Trạng thái audit:** Source untouched. Có các phát hiện đã tái hiện trực tiếp; full live create/build/Browser QA chưa được xác minh do dependencies/provider không khả dụng trong sandbox.
