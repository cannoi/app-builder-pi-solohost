# Upgrade Plan — Unified Engineering Agent V2 (`v1.36.2` → `v1.37.0`)

## Version Baseline & Scope
- Live workspace is **`v1.36.2`** (already contains `v1.36.1` + `v1.36.2` live DB inspection, seed-drift detection, preview `no-store`, and `backend-qa` DB restore).
- Upgrade incrementally from **`v1.36.2` → `v1.37.0`**, keeping **all** `v1.36.2` fixes and all protected files intact.
- Strategy: **compatibility-adapter first** — no legacy engines deleted in this release; every new capability builds on existing `src/agent/*`, `src/qa/*`, `src/panel/*`, and `src/runtime/*` primitives.

## Phased Plan

### Phase 0 — Source Audit & Architecture Map
- Archive immutable baseline `v1.36.2` ZIP to `/tmp/baseline-v1.36.2.zip` for exact diff verification (no `.git` directory).
- Audit `src/agent/`, `src/qa/`, `src/upe/`, `src/upgrade/`, `src/jobs/pipeline.js`, `src/panel/`, `src/engineering/`, `packages/browser-agent/`, and `src/runtime/`.
- Deliver `ARCHITECTURE_MAP.md`, `MODULE_DEPENDENCY_MAP.md`, `UPGRADE_PLAN.md`, `PROTECTED_FILES.md`.

### Phase 1 — Unified Agent Runtime
- Add `src/agent/unified-runtime.js`:
  - 9 canonical stages: `REQUEST_UNDERSTANDING`, `PROJECT_DISCOVERY`, `ARCHITECTURE_UNDERSTANDING`, `TASK_PLANNING`, `TOOL_SELECTION`, `CODE_EXECUTION`, `VERIFICATION`, `FEEDBACK_REASONING`, `COMPLETION`.
  - 4 task modes: `CREATE`, `IMPROVE`, `UPGRADE`, `DEBUG` via compatibility adapters.
  - Checkpoint/resume without replanning when an active resumable plan exists; timeout & `AbortSignal` cancellation; skip redundant AI calls when verification evidence already proves a fact.
  - Parallel execution waves for independent steps and sequential execution for dependent/conflicting steps via `scheduler.js` + `file-lease.js`.
- Extend `src/agent/task-context.js` and `src/agent/uptc.js` to persist `taskMode`, `stageHistory`, `resumedFrom`, `browserEvidence`, `scopeExpansions`, `strategyHistory`, `acceptanceCriteria`, `commandsExecuted`, and `taskEvidence`.
- Harden `src/agent/file-lease.js` (glob/prefix overlap + optional namespace), `src/agent/scheduler.js` (`depends_on` + glob conflict), and `src/panel/missions.js` (`depends_on` alias).
- Expand `src/agent/action-loop.js` with controlled `delete_file`, `inspect_app_db`, `fetch_preview_api`, `request_scope_expansion`, `forbiddenPaths` guard, `commandsExecuted` tracking, and all 12 interactive `browser_*` tools (auto-closing sessions in `finally`).
- Fix `src/jobs/pipeline.js` (`L5069–5195`): fix the broken `requestImprovePatch` call args, take a snapshot before `runActionLoop` writes, and never skip unified verification/grounding/acceptance when `runActionLoop` edits files (route standard `improveProject` cleanly through the unified loop and stage tracking).
- Deliver `UNIFIED_AGENT_DESIGN.md`.

### Phase 2 — Project Intelligence Engine
- Upgrade `src/agent/project-model.js`:
  - Fix `sourceHash` (real fingerprint of walked files + `fingerprint?.data?.hash`, never static `hashStr(abs)`).
  - Support `opts.cacheDir` so user app `source/` is not polluted with `metadata/project-model.json` when called from pipeline.
  - Rich `inventory` (language, kind, size, mtimeMs, hash), normalized relative-path `SKIP_DIRS` (`public/downloads`, `node_modules`, `data`, `.builder-sandboxes`, etc.), `.sql`/`.prisma`/`.vue`/`.svelte`/`.py`/`.sh`/`tsconfig.json`/`jsconfig.json`/`.env.example`, and explicit `truncation` / `completeness` report (no silent drops).
  - Dependency edges with `kind` (`static`, `dynamic`, `reexport`, `require`, `asset`, `package`), TS/JS `tsconfig.json`/`jsconfig.json` path-alias resolution, stored `resolved` path, `confidence` (`confirmed` | `inferred`), HTML/CSS refs, `package.json` deps/scripts, DB schemas/migrations/tables, and frontend↔API↔DB `connections`.
  - `knowledge` summary, `analyzeImpact(model, changedFiles)`, `isProjectModelStale(sourceDir, model)`, `refreshProjectModel(sourceDir, prevModel, opts)`.
  - Fix `understandingGate` 1-hop expansion using `edge.resolved` + relative fallback.
- Fix `src/qa/orchestrator.js:62` (`projectModel?.routes?.server?.length || projectModel?.routes?.hasApiRoutes`).

### Phase 3 — Browser QA Feedback Loop
- Add `src/qa/browser/session.js` implementing 12 real Playwright-backed interactive session tools reusing pooled Chromium (`src/qa/browser/engine.js`) and `src/qa/browser/capabilities/*`:
  - `browser_start`, `browser_navigate`, `browser_click`, `browser_fill`, `browser_select`, `browser_submit`, `browser_scroll`, `browser_screenshot`, `browser_console`, `browser_network`, `browser_assert`, `browser_close` (+ `closeAllBrowserSessions`).
  - Loopback/preview SSRF safety guard by default, TTL idle cleanup, secret redaction, destructive-action guard, structured `SoloHostBuilderEvidenceV1` checks (distinguishing `IN_SCOPE` app vs `PRE_EXISTING` vs `ENVIRONMENT` vs `PROVIDER` vs `THIRD_PARTY` vs insufficient evidence), and automatic recording into active `taskContext`.
- Wire the 12 tools into `src/agent/action-loop.js`, `src/panel/tool-schemas.js`, `src/panel/tools.js`, `src/panel/prompts.js`, and add `closeAllBrowserSessions` + `closeSharedBrowser` to `src/server.js` shutdown.

### Phase 4 — Dynamic Scope & Adaptive Execution
- Dynamic File Scope: add `proposeAndApplyScopeExpansion` in `src/agent/scope-guard.js` and `applyScopeExpansionToContract` in `src/agent/task-contract.js`; enable evidence expansion in `src/panel/dispatcher.js:859` on `DIAGNOSE_AND_FIX` / `prevFail` with audit trail; strictly refuse secrets, credentials, vault, and outside-workspace paths.
- Adaptive Budget: add `src/agent/budget-planner.js` (`computeAdaptiveBudget`) factoring related files, dependency count, change magnitude, regression risk, acceptance criteria count, failing tests, prior repairs, and provider/time limits; wire into `src/panel/budget.js`, `src/qa/repair-controller.js`, `src/agent/action-loop.js`, and `src/jobs/pipeline.js`.
- Repair Strategy: add `REPAIR_STRATEGIES` and `planRepairStrategy` in `src/qa/repair-controller.js` (diagnose → probable cause → verify evidence → select unused named strategy → `BLOCKED` if insufficient evidence or exhausted); wire into `src/jobs/pipeline.js`.

### Phase 5 — Unified Evidence & Completion Gate + User Journey Testing
- Upgrade `src/qa/evidence.js` with `createTaskEvidenceRecord` and `evaluateCompletionGate` (statuses `PASS`, `FAIL`, `BLOCKED`, `SKIPPED`, `NOT_TESTED`; rejects `SKIPPED`-as-`PASS`, HTTP 200 alone as complete, and UI click alone as DB save; evaluates every acceptance criterion against matching layer evidence).
- Fix `src/agent/verification-orchestrator.js`: `acorn.parse` in `runCheapGate`, no `ok: true` on skipped/errored `node_tests`, fix `br.ok !== false` → `br.ok === true`, remove fake `id('empty')`.
- Fix `src/jobs/pipeline.js:5919` severity `'HIGH'` → `'MAJOR'` and persist `task-evidence.json`.
- Add `src/qa/user-journey.js` (multi-layer UI/API/DB/journey runner).
- Add `tests/unified-agent-v2.test.js`, `tests/user-journey-milktea.test.js` (full 13-step MilkTea E2E + negative DB-save test), and `scripts/acceptance-v137.mjs` (6 acceptance scenarios from Section XI, honestly labeled offline/deterministic vs live AI).

### Phase 6 — Regression, Verification & Release
- Run full test suites, new tests, `test:acceptance`, `test:browser-agent`, `benchmark-qa-v136.mjs`, `acceptance-v137.mjs`, `node --check`, import/export integrity check, and diff against `/tmp/baseline-v1.36.2.zip` confirming 0 edits to protected files.
- Bump `package.json` to `1.37.0`; generate `UPGRADE_REPORT.md`, `REGRESSION_REPORT.md`, `RELEASE_MANIFEST.json`.
- Package `/public/downloads/app-builder-pi-solohost-v1.37.0.zip` excluding secrets/runtime data/node_modules/projects/zips; run `unzip -tq`, `scripts/release-check.mjs after`, secret scan, and clean-temp extraction syntax check.
- Co-execute `compile_applet` and `lint_applet`, restart dev server, and verify live HTTP 200 on `/`, `/health` (`1.37.0`), and the ZIP download.


## Unified Autonomous Agent Tooling Upgrade Plan (Completed Items)

1. Audit existing agent runtime, tool registries, executor policy, intel modules, SSRF guard, browser QA, and DB adapters (**DONE**).
2. Unify native tool schemas + 3-tier permissions + structured output envelope in `src/agent/tool-catalog.js` (**DONE**).
3. Add SSRF-guarded, untrusted-data-framed Web Research tools in `src/agent/tools/web-research.js` (**DONE**).
4. Add Project Rules loader (`AI_RULES.md`/`AGENTS.md`) & on-demand skill matcher in `src/agent/project-context.js` (**DONE**).
5. Export `detectPackageManager` from `src/projects/deps-fix.js` and expose existing intel, loopback browser QA, and DB probes via `src/agent/tools/project-intel-tools.js` (**DONE**).
6. Add `src/agent/mcp-registry.js` integrating MCP descriptors into the shared `src/engineering/registry/registry.js` (**DONE**).
7. Preserve protected files (`src/ai/providers/gemini.js`, `src/ai/providers/deepseek.js`, `src/i18n/**`, `public/locales/**`, `solohost/**`, restored `v1.40.3` UI) (**DONE**).
8. Verify with automated tests, live Chromium `browser_check`, real `node:sqlite` `db_probe`, `compile_applet`, `lint_applet`, and package `public/downloads/app-builder-pi-solohost-unified-agent.zip` (**IN PROGRESS**).
