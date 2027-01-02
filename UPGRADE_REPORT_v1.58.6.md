# App Builder for Pi SoloHost — Upgrade Report v1.58.6

Nâng cấp từ nền tảng `v1.58.5` (`https://github.com/cannoi/app-builder-pi-solohost.git`) theo định hướng **Autonomous AI Software Engineer**, giữ nguyên kiến trúc tinh gọn Node.js Vanilla ESM + SQLite và bảo toàn toàn bộ vùng bảo vệ.

## 1. Phần đã hoàn thành & kiểm chứng

### Bảo mật & Sandbox (Phase 1 — G01, G02, G14)
- **Sandbox Executor (`src/engineering/executor/exec.js`, `src/engineering/executor/policy.js`)**: Bật Node `--permission` (tự động dò qua `supportsNodePermission()`), cô lập môi trường, đặt `--experimental-test-isolation=none` đúng vị trí, chèn `paf-net-guard.cjs` chặn mạng ngoài (`ERR_SANDBOX_NETWORK_DENIED`).
- **Sửa lỗi tương thích test app con (`src/engineering/executor/exec.js`, `src/testing/engine.js`)**: Cho phép `allowChildProcess: true` *riêng* cho runner host (`node.start` / `node.test` / `npm.test`) kèm `PAF_NET_GUARD_PORTS_FILE` chia sẻ cổng loopback giữa tiến trình cha-con và truyền `NODE_OPTIONS` an toàn (idempotent `__PAF_NET_GUARD_INSTALLED__`) khi `tryUnwrapDirectNodeScript` chạy trực tiếp `node`. Tool AI (`src/ai/agent-tools.js`) luôn giữ `allowChildProcess: false`.
- **DNS-rebinding Host Guard & CSRF Guard (`src/security/access-auth.js`, `src/http.js`)**: Chặn header `Host` lạ (HTTP `403`, vẫn cho phép `localhost`, LAN IP, `.local`, `.ts.net`, `.run.app`) và chặn POST/PUT/PATCH/DELETE cross-site / sai `Origin` (HTTP `403`).
- **DNS-pinned SSRF Guard (`src/agent/tools/web-research.js`)**: Phân giải DNS một lần qua `resolvePinnedPublicAddress`, chặn IP loopback / RFC1918 / link-local / cloud IMDS (`169.254.169.254`).

### Progressive Agent Skills, Retry Policy & Resume (Phase 2 — G03, G04, G05)
- **Two-phase Skills Loader (`src/agent/skills-loader.js`, `src/agent/project-context.js`)**: Phase 1 chỉ đọc YAML frontmatter; Phase 2 khớp ranh giới từ tiếng Việt/Anh; chỉ nạp toàn bộ nội dung cho skill liên quan; bổ sung builtin skill `testing-verification`.
- **Retry Policy fail-fast (`src/jobs/retry-policy.js`, `src/agent/agent-create.js`, `src/jobs/pipeline.js`)**: Các mã không thể phục hồi (`INCOMPLETE_BUILD`, `NO_TOOL_CALL`, `REPEATED_TOOL_BATCH`, `401`, `402`) dừng nhanh và bảo toàn checkpoint; `429` có `Retry-After` chuyển `WAITING_RETRY` có kiểm soát.
- **Khôi phục an toàn (`src/jobs/queue.js`)**: `resumeInterrupted()` tạm dừng (`paused`) các job `create_app` / `improve` / `repair` / `continue_build` bị ngắt mà không xóa file hợp lệ đã tạo, đồng thời khôi phục `WAITING_RETRY`.

### Unified Runtime, Full Lifecycle Hooks & Target Architecture Facades (Phase 3 — G07, G08)
- **Lifecycle Hooks (`src/agent/lifecycle-hooks.js`)**: Bổ sung và nối dây các sự kiện `tool:before`, `tool:after`, `tool:error`, `file:before_write`, `file:after_write`, `recovery:start`, `recovery:complete` trên `agent-tools.js`, `apply-edit.js`, `generator.js`, `repair-loop.js`, `queue.js`.
- **Unified Runtime (`src/jobs/pipeline.js`)**: Bọc các luồng chính (`project_diagnose`, `upgrade_inspect`, `upgrade_request`, `upgrade_resume`, `upgrade_apply`, `create_app`, `continue_build`, `improve`, `apply_patch`, `mission_task`) trong `withUnifiedJobRuntime(...)`.
- **6 ES Barrel Facades** đúng kiến trúc mục tiêu (re-export sạch, không nhân bản logic):
  - `src/ai/agent/index.js`
  - `src/ai/intelligence/index.js`
  - `src/ai/memory/index.js`
  - `src/ai/engineering/index.js`
  - `src/verification/index.js`
  - `src/workspace/index.js`

### Sửa lỗi thực tế phát hiện trong kiểm thử (Phase 4)
- Export `STATES` (`TEMPLATE_SAMPLE_PENDING`, `INCOMPLETE`) trong `src/projects/manager.js` (`v1520-stability-fixes.test.js` 12/12 PASS).
- Sửa treo event loop trong `PanelDispatcher.startAutoLoop` (`src/panel/dispatcher.js`): unref timer `sleep` và bắt lỗi DB đã đóng (`v1501` 4/4 PASS trong ~1s, `engineering-v110` 38/38 PASS không còn timeout).
- Mở rộng `sim-harness` từ 6 lên **11 kịch bản E2E** (thêm `security`, `improve`, `repair`, `upgrade/inspect`, `resume`) và bổ sung đầy đủ CRUD (`PUT`/`PATCH`/`DELETE /api/records/:id`) trong `sim-harness/mockai.mjs`.
- Tạo bộ test hồi quy `tests/autonomous-upgrade-v1586.test.js` (8/8 PASS).

## 2. Vùng bảo vệ giữ nguyên
Không chỉnh sửa các thư mục/file bảo vệ: `src/i18n/**`, `public/locales/**`, `src/ai/language.js`, `src/ai/providers/**`, `src/ai/hub/**`, `solohost/**`, cấu hình Docker/compose gốc, giao diện `public/**` (chỉ cập nhật `public/download.html`), và `metadata.json` (`"App Builder — Pi SoloHost"`).

*Lưu ý*: Do `public/index.html` và `docker-compose.yml` nằm trong vùng bảo vệ nên chuỗi hiển thị phiên bản tĩnh tại đó vẫn giữ `1.58.5`; `package.json`, `RELEASE_MANIFEST.json` và gói ZIP được gắn phiên bản `1.58.6`.

## 3. Kết quả kiểm thử đã xác minh
- `npm run lint` (`tests/no-undeclared-identifiers.test.js`): **3/3 PASS** (0 undeclared identifiers).
- `npm run sim` (mock AI, môi trường tạm sạch API key): **11/11 PASS**.
- `tests/autonomous-upgrade-v1586.test.js` + `v1520-stability-fixes` + `v1501-coordinator-template-grounding` + `intelligent-test-engine` + `db` + `access-and-publish-gate` + `http-preview`: **56/56 PASS**.
- `tests/v1610-*.test.js` + `tests/unified-agent-*.test.js`: **30/30 PASS**.
- `tests/engineering-v110.test.js`: **38/38 PASS**.

## 4. Hạn chế & chưa thể xác minh tại môi trường hiện tại
- **LLM API thực**: Toàn bộ `sim` và test chạy với mock/offline (không xác thực chất lượng sinh mã từ key trả phí thật của Gemini/DeepSeek/OpenAI/Anthropic).
- **Docker daemon & build image ARM64**: Môi trường sandbox không có Docker daemon để kiểm thử build container thực tế.
- **Thiết bị Raspberry Pi SoloHost vật lý**: Chưa đo benchmark RAM/CPU/I/O trực tiếp trên phần cứng Pi 4/5.
- **Một số test cũ thượng nguồn v1.58.5**: Vẫn còn lệch kỳ vọng ở các file bảo vệ / chữ ký cũ (`versions.test.js`, `hardening.test.js`, `release-hygiene.test.js` `.gitignore`, `continuous-evolution.test.js`, `master-upgrade-suite.test.js` #4/#9, `upgrade-p0-p1-regression.test.js` #6, `v1416-phase123-architecture.test.js` #2, `v1515-p0-p1-coordinator-upgrade.test.js` #12). Đây là sai khác có sẵn từ upstream v1.58.5 hoặc thuộc vùng bảo vệ, không phải hồi quy do nâng cấp này.
