# UPGRADE REPORT — App Builder for Pi SoloHost v1.42.7

## 1. Forensic Findings (Latest Session: "Quán Cà Phê Và Cửa")

### Why 2 duplicate apps were created
- `09:10:17.400Z`: Job `8d6b8206` created `quan-ca-phe-va-cua` (`a9a6d674`) for `"Tạo ứng dụng quán cà phê và cửa hàng nhỏ có thực đơn, giỏ hàng và tổng doanh thu ngày"`. Server restarted at `09:11:20.889Z` (63s later).
- `09:11:36.361Z`: Re-submitting the identical idea 79s later bypassed `ProjectManager.create()`'s old 30-second dedupe window, cloning the exact same template (`std-ecommerce-marketplace`) into duplicate slug **`quan-ca-phe-va-cua-ijzd`** (`3d0f483b`).
- Both sessions crashed on restarts / model errors (`originalTemplateUntouched: true`, QA score `48/100`).

### Why ~22 AI calls (~233K+ tokens) produced 0 writes
1. `runAgentEdit()` did not expose `error` or `errorCode`, so `pipeline.js`'s retry guard regex never caught `stopReason: "model_error"` and blindly launched extra retry passes.
2. `compactWriteFirst` only preloaded `index.html` and `server.js` (missing `styles.css` and `app.js`).
3. `compactToolTranscriptSemantic()` truncated `forceWrite` tool outputs to 700 chars and dropped per-file write outcomes.
4. `runNativeToolLoop()` aborted immediately on the very first `repeated_tool_batch` instead of redirecting once, and lacked a live `WORKSPACE STATE` header.
5. `run_command` was restricted to 5 static aliases, with no `batch_write_files`, no `get_workspace_status`, and no ability for the Agent to create/run reusable sandboxed helper scripts.

## 2. Changes in v1.42.7

- **Duplicate-app prevention (`src/projects/manager.js`, `src/jobs/queue.js`, `src/api/routes.js`, `src/jobs/pipeline.js`):**
  - `ProjectManager.create()` now normalizes ideas, extends dedupe window from 30s to 30m, and reuses unfinished/failed/interrupted projects for the same idea unless `forceNew: true`. *(Core module modified explicitly to prevent duplicate apps after server restarts.)*
  - `JobQueue.findActiveCreateJob()` blocks duplicate queued/running `create_app` requests in both `POST /api/chat` and `POST /api/projects` (returning HTTP 202 `deduplicated: true`).
- **Agent visibility & loop recovery (`src/agent/context-compaction.js`, `src/agent/native-tool-loop.js`, `src/agent/agent-create.js`, `src/jobs/pipeline.js`):**
  - Live `WORKSPACE STATE` header injected each turn (`iteration`, `toolCalls`, `writesChanged`, `writesUnchanged`, `writesFailed`, `alreadyInspected`, `alreadyWritten`, `customSandboxTools`, `recentErrors`).
  - Exact per-file `writeOutcomes` (`created`/`modified`/`unchanged`/`failed`, including `batch_write_files` items).
  - Raised `forceWrite` result cap from 700 to 1,800 chars; preloaded `public/styles.css` and `public/app.js` in `compactWriteFirst`.
  - Softened `repeated_tool_batch`: redirects once with actionable guidance before stopping on the second repeat.
  - Surfaced `error` and `errorCode` from `runNativeToolLoop()` and `runAgentEdit()`, preventing blind retry loops in both initial customization and `improve` passes while preserving strict v1.42.5 zero-fallback locked-model behavior.
- **Batch writing & sandboxed custom Agent tools (`src/agent/tools/sandbox-tools.js`, `src/agent/tool-catalog.js`, `src/agent/tool-schemas.js`, `src/agent/execute-bridge.js`):**
  - Added `get_workspace_status`, `batch_write_files` (max 8 files/call), `create_sandbox_tool` (max 16 tools, 32 KB/tool), `list_sandbox_tools`, `run_sandbox_tool`.
  - Custom tools are stored in `<projectDir>/.agent-tools/` (outside `source/` so never leaked into exported app ZIPs).
  - Security: static policy blocks dangerous modules/APIs (`child_process`, `process.env`, `fetch`, `eval`, `new Function`, protected paths), path confinement rejects `../`/symlinks/`.env*`, execution uses `execFile` (`shell: false`), scrubbed environment (`buildChildEnv`), 128 MB heap limit, 1–20s timeout, and Node 22 `--permission` (read-only runs cannot write to workspace).
- **Version bump:** `1.42.6` → `1.42.7` in `package.json` and `public/index.html`.
- **Tests:** Added `tests/v1427-dedupe-and-sandbox-tools.test.js` (6/6 passing) and updated `tests/v1426-model-discovery-edit.test.js` version assertion to `1.42.\d+`.

## 3. Preserved Areas
- `solohost/`, `src/i18n/`, existing user data in `data/` and `projects/`, strict v1.42.5 locked-model zero-fallback stop contract, and v1.42.6 live model discovery/editing UI.

## 4. Verification
- `node --check` on all modified/created files: **PASS**
- `node --test tests/v1427-dedupe-and-sandbox-tools.test.js tests/v1426-model-discovery-edit.test.js tests/v1425-model-picker-lock.test.js tests/v1424-regression.test.js tests/v189-ai-resilience.test.js`: **PASS (70/70)**
- `compile_applet` & `lint_applet`: **PASS**
- Pre-existing upstream baseline failures (unchanged by v1.42.7): `tests/ai-provider-center.test.js`, `tests/settings-model-upload.test.js`, `tests/hub.test.js`, `tests/memory-i18n.test.js`, `tests/v1416-orchestrator-hub-guards.test.js`, `tests/template-kit-domain.test.js`, `tests/v1395-domain-templates-and-sequential.test.js`, `tests/v1416-p1-templates-design.test.js`.
- Live AI provider end-to-end generation run against real API key: **NOT_TESTED** (unit/integration mocks verified).
