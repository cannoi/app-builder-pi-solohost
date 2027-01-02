# Architecture Map — App Builder for Pi SoloHost

## High-Level Runtime Flow

```
UI (public/index.html + public/app.js + public/preview-bridge.js)
  ├─ Desktop: Split Preview Pane (#previewPane) + Element Picker (#previewInspectBtn)
  ├─ Mobile:  Chat-first viewport (#previewPane hidden below desktop breakpoint)
  └─ Toolbar: Plan Mode (#planModeBtn) + Templates Toggle (#templatesBtn, default TEMP OFF)
        │
        ▼ HTTP API (src/api/routes.js)
        │  - POST /api/chat            (forwards planOnly, selectedElement, autoBuild: !planOnly)
        │  - POST /api/projects/:id/chat (forwards planOnly, selectedElement)
        │  - POST /api/projects/:id/ask  (project Q&A)
        │  - POST /api/projects/:id/upgrade/request
        ▼
Job Pipeline (src/jobs/pipeline.js)
  ├─ create_app       → runAgentCreate() (src/agent/agent-create.js)
  ├─ improve          → improveProject() → runAgentEdit()
  ├─ testAndMaybeFix  → runAgentRepair() (unit/static, security, live E2E)
  ├─ builder_chat     → planOnly ? runNativeAgentSession(planOnly:true) : route → runNativeAgentSession / improveProject
  ├─ ask              → runNativeAgentSession(task:'AGENT_EXPLORER', planOnly:true)
  └─ upgrade_request  → diagnoseUpgradeRequest() (src/upgrade/engine.js → runNativeAgentSession)
        │
        ▼ Agent Execution & Host Tooling
Native Loop (src/agent/native-tool-loop.js)
  └─ Calls ai.complete({ tools, toolChoice:'auto', requireTools:true })
     └─ Hub (src/ai/hub/hub.js) → Providers (openai-compat, gemini, deepseek, anthropic)
     └─ Enforces MODEL_TOOL_CALLING_UNSUPPORTED (no text-only downgrade when requireTools=true)
        │
        ▼ Host Executor (src/agent/execute-bridge.js)
        ├─ Core FS/Exec/Snapshot Tools  (src/ai/agent-tools.js)
        ├─ Project Intel & SQLite DB    (src/agent/tools/project-intel-tools.js)
        ├─ Web Research (SSRF-guarded)  (src/agent/tools/web-research.js)
        └─ Interactive Browser Session  (src/qa/browser/session.js via project-intel-tools.js)
```

## Key Invariants Preserved

1. **Single Native Tool-Calling Loop**: Code create/edit/repair runs exclusively through `runNativeAgentSession` with `strictTools: true` and `requireTools: true`.
2. **SoloHost Packaging Contract**: Generated apps maintain `Dockerfile`, `docker-compose.yml` (`127.0.0.1` loopback binds, `pi.ui.primary`), `config_options.yml`, `.env.example`, and `/health` endpoint.
3. **14-Locale i18n Parity**: All 14 JSON locale bundles in `public/locales/` preserve all 436 base keys.
4. **Workspace Isolation**: Path resolution (`resolveSafePath`) blocks escapes, symlinks outside workspace, `.env*`, `.git/`, and `node_modules/`.
