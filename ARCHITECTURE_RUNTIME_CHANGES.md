# ARCHITECTURE_RUNTIME_CHANGES — v1.58.6

## Kiến trúc thực thi sau nâng cấp
- **Không viết lại / không tạo pipeline song song.** Mọi luồng vẫn dùng chung lõi Node.js Vanilla ESM + SQLite.
- **6 ES Barrel Facades** đúng sơ đồ mục tiêu (chỉ re-export, zero duplicate logic):
  1. `src/ai/agent/index.js` (unified runtime, hooks, skills, loops, tools, **MCP client/registry**)
  2. `src/ai/intelligence/index.js` (project model, AST/deps/routes/env, context compaction)
  3. `src/ai/memory/index.js` (PanelMemory, working memory, task checkpoints, brain)
  4. `src/ai/engineering/index.js` (toolkit, sandboxed executor, repair loop, syntax, evidence)
  5. `src/verification/index.js` (static/node test engine, cheap gate, validation pipeline, security scanner)
  6. `src/workspace/index.js` (ProjectManager, SnapshotStore, generator, exporter, apply-edit)

## Thay đổi luồng runtime chính
1. **Unified Runtime Wrapping (`src/jobs/pipeline.js`)**: `withUnifiedJobRuntime` bọc `project_diagnose`, `upgrade_inspect`, `upgrade_request`, `upgrade_resume`, `upgrade_apply`, `create_app`, `continue_build`, `improve`, `apply_patch`, `mission_task`.
2. **Lifecycle Hooks (`src/agent/lifecycle-hooks.js`)**: Phát sự kiện `tool:before/after/error`, `file:before_write/after_write`, `recovery:start/complete` thực tế tại `agent-tools.js`, `apply-edit.js`, `generator.js`, `repair-loop.js`, `queue.js`.
3. **MCP Stdio Transport (`src/agent/mcp-client.js` + `src/agent/mcp-registry.js`)**: Bổ sung client JSON-RPC 2.0 thuần Node (`initialize` → `notifications/initialized` → `tools/list` → `tools/call`) nối vào shared engineering registry qua `connectMcpServer()`. Mặc định tắt (`trusted: false`).
4. **Live OpenRouter Quota Routing (`src/jobs/retry-policy.js`)**: Bắt `AI_QUOTA` và `FREE_DAILY_LIMIT` (kể cả HTTP 429 `free-models-per-day`) là non-recoverable fail-fast, chấm dứt việc đẩy job vào `WAITING_RETRY` vô ích.
5. **Event-loop Safety (`src/panel/dispatcher.js`)**: `sleep` trong `startAutoLoop` dùng `{ unref: true }` và bắt lỗi DB đã đóng, xử lý dứt điểm lỗi treo tiến trình test/shutdown.
6. **Sandbox Child Loopback (`src/engineering/executor/exec.js`, `src/testing/engine.js`)**: Hỗ trợ `PAF_NET_GUARD_PORTS_FILE` và truyền `NODE_OPTIONS` an toàn khi *host* chạy `npm.test`/`node.test` có `spawn('src/server.js')`; tool AI giữ nguyên `allowChildProcess: false`.

## Vùng bảo vệ giữ nguyên
- `src/i18n/**`, `public/locales/**` (14 locales), `src/ai/language.js`
- `src/ai/providers/**`, `src/ai/hub/**`
- `solohost/**`, root compose/Docker configs, `public/**` (ngoại trừ `public/download.html`), `metadata.json` (`"App Builder — Pi SoloHost"`).
