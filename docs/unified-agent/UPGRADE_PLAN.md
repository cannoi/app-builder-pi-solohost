# Upgrade Plan — Unified Autonomous Coding Agent (`v1.40.x`)

## Phase A — Core Strict Tool Calling Baseline (Completed)
- Enforce `requireTools: true` and `MODEL_TOOL_CALLING_UNSUPPORTED` error guards across `openai-compat.js`, `gemini.js`, `deepseek.js`, and `hub.js` probe scoring/rotation.
- Default `preferTemplate` to `false` (`TEMP OFF`) on UI, `/api/chat`, and `/api/projects`.
- Route Create (`runAgentCreate`), Improve (`runAgentEdit`), and Repair (`runAgentRepair`) solely through native `runNativeAgentSession`.
- Restore v1.40.3 Dark Glassmorphism Studio layout with Plan Mode (`#planModeBtn`), centered sample idea UX, desktop-right Split Preview (`#previewPane`), and UI element picker (`#previewInspectBtn`).

## Phase B — Full Tooling, Interactive Browser, & Unification (Completed)
1. **Expand Core Tool Catalog (`src/ai/agent-tools.js`, `src/agent/tool-catalog.js`, `src/agent/tool-schemas.js`)**:
   - Added `delete_file`, `move_file`, `install_dependency`, `inspect_diff` (with both `SnapshotStore` and local checkpoint fallback), `create_snapshot`, `restore_snapshot`.
2. **Project Intel, UI Selection, & DB Tools (`src/agent/tools/project-intel-tools.js`)**:
   - Added `semantic_search`, `inspect_import_graph`, `preview_status`, `preview_logs`, `inspect_selected_element`, `inspect_database`, `execute_readonly_query`.
3. **Interactive Playwright Automation**:
   - Added `browser_start`..`browser_close` + `browser_console_network` with loopback SSRF guard and guaranteed `finally` session cleanup inside `runNativeAgentSession`.
4. **Unify Plan, Chat Q&A, Ask, Diagnose, & Upgrade (`routes.js`, `pipeline.js`, `diagnose/project.js`, `upgrade/engine.js`)**:
   - Forwarded `planOnly` + `selectedElement` from API routes through `builder_chat`, `ask`, `improve`, and `upgrade_request`.
   - Upgraded `diagnoseProject`, `diagnoseUpgradeRequest`, `builder_chat` (`planOnly` + `reply`), and `ask` to run read-only `runNativeAgentSession` with `strictTools: true` and `requireTools: true`.
