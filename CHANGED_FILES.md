# CHANGED_FILES — App Builder for Pi SoloHost `v1.52.0`

## Priority A — Stability & Technical Debt Closure (Node.js)

### Core Stability & Agent/AI Pipeline
- `/.gitignore` — Anchored `/artifacts/` and `/data/` so nested seed/catalog JSON files are never dropped (A1).
- `templates/domains/*/data/seed.json` (10 files) — Restored missing domain seed datasets (A1).
- `src/ai/hub/data/*.json` (3 files) — Restored full AI provider catalog (`92` providers / `442` models) (A1).
- `src/ai/prompts.js` — Compacted `SYSTEM_BUILD` (< 6000 chars) preserving SoloHost invariants (A2.2).
- `src/agent/agent-create.js` — Defaulted `enableFileBlockFallback = true`, handled `repeated_tool_batch` and `max_iterations` (0 writes), avoided redundant JSON tool-adapter loops, fell back to `ai.status()?.hub` (A2.4).
- `src/agent/file-block-fallback.js` — Added Format 1b (`=== END FILE ===`) parsing (A2.4).
- `src/agent/tools/web-research.js` — Added `safeFetchImageAsset` with SSRF, local URL, MIME, `<= 2MB`, and license/attribution checks (A13.6).

### Unified Panel, Planning, Diagnosis & Attachment Staging
- `src/panel/attachment-staging.js` *(new)* — Safe staged attachment persistence and transfer (`f.name || f.originalname`, `f.mime || f.mimetype || f.type`) (A6).
- `src/panel/diagnosis.js` — Evidence-gated `diagnosisToPlanContext` + `validateDiagnosisReport` + `hasSufficientDiagnosisEvidence` (A3).
- `src/panel/task-contract-v3.js` — Capability-level contract sizing (A8) and 7-category `validateReturnReport` classification before schema array checks (A12).
- `src/panel/planner.js` — Propagated `researchFindings`, `diagnosisContext`, `modelCapability`, `planningStrategy`, and `evidenceSummary` into planning prompt and `fallbackPlan()` (A3, A12, A13).
- `src/panel/dispatcher.js` — Exported `hasExecutionApproval` & `MAX_USER_RECOVERY_GRANTS = 3`, added idempotent mid-run/post-poll `#attachCreatedProject` with staged attachment transfer, optional evaluator guard, and preserved `returnCheck` assignment contract while merging `detailedReturnCheck` (A2, A4, A6, A12).
- `src/panel/routes.js` — `POST /api/panel/attachments/digest` stages raw files and returns `stagingId` (A6).
- `src/panel/service.js` — Repeated-request detection/escalation bypassing clarify loops (A9), coordinator research time/token budget with mutable `passTools` (A13), persisted `researchFindings` & `attachmentStagingId` (A6, A13).

### Projects, Jobs, API & Localization (14 Locales)
- `src/projects/manager.js` — Exported `STATES` including `'TEMPLATE_SAMPLE_PENDING'` (A7).
- `src/jobs/pipeline.js` — Set `TEMPLATE_SAMPLE_PENDING` on `onlyCustomizeGap`, transferred staged attachments on `create`, localized `briefRun`/`briefFail`/quality-gate messages (A6, A7, A11).
- `src/jobs/operation.js` — Localized `formatUserReport` via `t`/`localeFromLanguage` preserving exact English strings (A11).
- `src/api/routes.js` — Filtered ephemeral/transient status lines out of `POST /api/projects/:id/remember` (A10).
- `public/locales/*.json` (14 files) & `src/i18n/messages/*.json` (14 files) — Added full native translations for progress, waiting notice, template-sample banner, pipeline brief/fail/quality-gate, and `op.report.*` keys (A11).

### Frontend UI
- `public/plan-view.js` — Exported pure `computeMissionProgress` (A5).
- `public/app.js` — Wired `stagingId` & Dispatcher for new apps with files (A6), pure `computeMissionProgress` progress bar + watcher deduplication + live mid-run project attach + 20s waiting notice (A4, A5), distinct `TEMPLATE_SAMPLE_PENDING` banner (A7), `{ ephemeral: true }` transient status messages (A10), and `uiT` placeholder interpolation (A11).

### Tests
- `tests/v1520-stability-fixes.test.js` *(new)* — 12 unit/integration tests covering A2–A13 (all 12/12 PASS).

### Version Bump & Release Documentation
- `package.json`, `package-lock.json`, `public/index.html`, `docker-compose.yml`, `SOLOHOST-docker-compose.yml`, `solohost/docker-compose.yml` — Updated version references to `1.52.0`.
- `CHANGELOG.md`, `RELEASE_MANIFEST.json`, `UPGRADE_MANIFEST.sha256`, `public/download.html`.
- `FIX_REPORT_v1.52.0.md`, `PYTHON_MIGRATION_BACKLOG.md`, `REGRESSION_REPORT.md`, `TEST_RESULTS.md`, `CHANGED_FILES.md`, `RELEASE_CHECKLIST.md`.
- `public/downloads/app-builder-pi-solohost-v1_52_0.zip` *(clean release artifact)*.

## Protected Areas Untouched
- `src/i18n/` core engine, `src/ai/providers/`, `providers/`, `metadata.json` name, Gemini/DeepSeek integrations, Preview runtime, ZIP export, GitHub sync. (Only image tag in `solohost/docker-compose.yml` was synced to `1.52.0`.)
