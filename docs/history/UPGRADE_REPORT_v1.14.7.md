# App Builder — Pi SoloHost Upgrade Report (v1.14.7)

## Scope & Architecture Completed (P0 -> P5)

1. **P0 — Safety, Packaging & CI Integrity**
   - Hardened `.dockerignore` (excludes `projects/`, runtime `data/`, secrets, build artifacts, archives).
   - Restored full smoke verification & container teardown (`cleanup_smoke`) in `.github/workflows/docker.yml`.
   - Added `.env.example` inside `templates/hello-ai-app/` so template static checks pass cleanly.

2. **P1 — Unified Pipeline Engine (UPE) Core Wiring**
   - Wrapped remaining job handlers (`project_diagnose`, `upgrade_request`, `upgrade_resume`, `upgrade_apply`, `create_app`, `continue_build`, `run`, `release`, `import_app`, `mission_task`, `testAndMaybeFix`) inside `runUPEEngine` / `runUnifiedTask` in `src/jobs/pipeline.js`.
   - Wired `PanelReadTools` (`src/panel/tools.js`) with `createProjectContext` (`getProjectContext()`) and `recordUnifiedToolOperation` telemetry inside `run()`.
   - Wired `runRepairController` + `createRepairLedger` into `testAndMaybeFix`, persisting `repair-ledger.json`, enforcing `ENV_*` failure blocking, deterministic-first ordering (`runDare`), AI fingerprint deduplication, and checkpoint rollback on verification regression.

3. **P2 & P3 — Generated App Quality & Truthful Quality Reporting**
   - Added shared `persistUpeQualityReport` using `buildQualityReport` + `buildRequirementCoverage` (`quality-report.json`) across `run`, `testAndMaybeFix`, `improveProjectInner` (completion and rollback), and all `mission_task` outcomes (`!project`, verification, and code tasks).
   - Strictly enforces `'NOT TESTED'` (never `'PASSED'`) when Chromium browser QA or unit test execution is unavailable.
   - Upgraded `mission_task` (`!project`) to run AI `IDEA_ANALYSIS` + `PRODUCT_PLANNING` (with safe local fallback), apply `applyRequirementMatrixToPlan` (saving `requirement-matrix.json`), and honor `preferTemplate` / `templateId` / `projectName`.

4. **P4 — Preview Reliability & Unified AI Panel Creation Flow**
   - Preview proxy/header/compression fixes (`src/http.js`, `src/preview.js`) verified cleanly across 28 HTTP/Preview acceptance tests.
   - Forwarded `TEMP ON/OFF` preference (`preferTemplate`, `templateId`, `projectName`) end-to-end from `public/ai-panel.js` -> `src/panel/service.js` -> `src/panel/dispatcher.js` -> `src/jobs/pipeline.js`.

5. **P5 — Simulation Harness, Regression Tests & Release**
   - Fixed `sim-harness/mockai.mjs` prompt regex matchers, forwarded `skipQuestions` in `POST /api/projects` (`src/api/routes.js`), and updated `sim-harness/run-all.mjs` so all 13/13 simulation scenarios pass.
   - Added `tests/upe-acceptance-p5.test.js` covering UPE telemetry, `runRepairController` rollback & `ENV_*` blocking, quality report `NOT TESTED` enforcement, Dispatcher `preferTemplate` forwarding, and `mission_task` (`!project`) AI/matrix creation.
   - Bumped version from `1.14.6` to `1.14.7` across `package.json`, all compose manifests, and `public/index.html`.
