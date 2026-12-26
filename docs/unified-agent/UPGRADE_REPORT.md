# Upgrade Implementation Report — Honest Status

## Implemented & Verified (`PASS`)

- **Core Tool Calling & Strict Model Guard (`src/ai/hub/**`, `src/ai/providers/**`, `src/agent/native-tool-loop.js`)**: Enforced `requireTools: true` so non-tool-capable models/endpoints throw `MODEL_TOOL_CALLING_UNSUPPORTED` instead of downgrading silently (`PASS`, unit verified).
- **Expanded Host Agent Tools (`src/ai/agent-tools.js`, `src/agent/tool-catalog.js`, `src/agent/tool-schemas.js`)**: Added `delete_file`, `move_file`, `install_dependency`, `inspect_diff`, `create_snapshot`, `restore_snapshot`, protected-file guards, and `invalidateProjectIndex` on mutations (`PASS`, tested on temp workspaces; note `install_dependency` npm network install itself not invoked against public registry in unit test).
- **Project Intel & SQLite Read-Only Probe (`src/agent/tools/project-intel-tools.js`)**: Verified `semantic_search`, `inspect_import_graph`, `preview_status`, `preview_logs`, `inspect_selected_element`, `inspect_database`, and `execute_readonly_query` against real `node:sqlite` DB with sensitive field redaction and mutation SQL rejection (`PASS`).
- **Interactive Browser Session Tools (`src/agent/execute-bridge.js`, `src/qa/browser/session.js`)**: Verified SSRF loopback rejection (`example.com` blocked), `allowBrowser: false` gating, `browser_console_network` schema/execution, and automatic cleanup in `runNativeAgentSession` `finally` (`PASS`, live headless Chromium test against `127.0.0.1` HTTP server).
- **Unified Workflows (`src/api/routes.js`, `src/jobs/pipeline.js`, `src/diagnose/project.js`, `src/upgrade/engine.js`)**: Verified `planOnly` + `selectedElement` routing on `POST /api/chat` and `POST /api/projects/:id/chat`, read-only native tool calling for `builder_chat` (`planOnly` / `reply`), `ask`, `diagnoseProject`, and `diagnoseUpgradeRequest` (`PASS`, mock `ai.complete` & HTTP integration tests).
- **UI Studio & Live Server (`http://127.0.0.1:3000`)**: Verified `/health` 200, `TEMP OFF` default (`aria-pressed="false"`), Plan Mode toggle, desktop Split Preview (`781px` width), mobile Preview hidden (`display: none`), Element Picker button (`#previewInspectBtn`), and 0 browser console/page errors via Playwright (`PASS`).
- **14-Locale Parity**: All 14 locales contain all 436 base keys (`PASS`).

## Not Tested in Offline Sandbox (`NOT TESTED`)

- **External Live AI Model API Calls (OpenAI, Gemini, DeepSeek, Anthropic)**: Real network round-trips with live paid provider API keys could not be executed in the isolated sandbox (`NOT TESTED`; provider protocol behavior verified via unit tests and mock gateway).
- **Full Generated App Cloud/Docker Publish to GitHub/GHCR**: Live `git push` + GitHub Actions workflow execution not executed (`NOT TESTED`).
