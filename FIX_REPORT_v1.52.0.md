# FIX_REPORT — App Builder for Pi SoloHost `v1.52.0`

**Scope:** Stability Fix & Technical Debt Closure (`A1`–`A13`) on existing Node.js architecture + Python migration survey (`B1`–`B7`).  
**Python Code Added in `v1.52.0`:** **0 files** (strictly survey/documentation only in `PYTHON_MIGRATION_BACKLOG.md`).  
**Priority Order Followed:** `STABILITY > CORRECTNESS > APPLICATION QUALITY > PERFORMANCE > CODE REFACTORING`.

---

## 1. ĐÃ SỬA (Fixed)

- **A1 — `.gitignore` & Missing Seed/Catalog Assets:** Anchored `/artifacts/` and `/data/` in `/.gitignore`; restored 10 missing `templates/domains/*/data/seed.json` files and 3 `src/ai/hub/data/*.json` files (`FULL_PROVIDER_CATALOG`: 92 providers / 442 models).
- **A2 — Compact `SYSTEM_BUILD` & Reliable Fallback:** Compacted `SYSTEM_BUILD` (< 6000 chars) keeping critical invariants (`0.0.0.0`, `PORT || 8080`, `/health`, `escapeHtml`, `node:sqlite`, `paf-made-by`, `batch_write_files`, `search_replace`). Defaulted `enableFileBlockFallback = true` in `src/agent/agent-create.js`, handled `repeated_tool_batch` and `max_iterations` (0 writes) in `isToolUnsupportedLock`, set `allowNonNativeFallback: !enableFileBlockFallback`, fell back to `ai.status()?.hub` for `hubState`, and added Format 1b (`=== END FILE ===`) to `src/agent/file-block-fallback.js`.
- **A3 — Evidence-Gated Diagnosis:** Hardened `diagnosisToPlanContext(report, { userRequirement, strictEvidence = true })` in `src/panel/diagnosis.js` with `validateDiagnosisReport`, `hasSufficientDiagnosisEvidence`, and `evidenceInsufficient` gate forcing `rootCauseRef: null` and `confidence: 'unverified'` when evidence is absent or unverified. Wired into `src/panel/planner.js` (prompt + `fallbackPlan()`).
- **A4 — Dispatcher Mid-Run Project Attach, Approval Guard & Evaluator Safety:** Exported `hasExecutionApproval(mission)` and `MAX_USER_RECOVERY_GRANTS = 3` in `src/panel/dispatcher.js`. Added idempotent `#attachCreatedProject(missionId, taskId, createdPid)` called both inside `#pollJobUntilDone` mid-run and after polling completes, transferring staged attachments. Added optional chaining guard for `this.evaluator?.evaluate` (`deterministic_no_evaluator` fallback). Preserved `const returnCheck = validateReturnReport(structuredResult)` while merging `detailedReturnCheck` into `structuredResult.returnReportValidation`.
- **A5 — Pure Live Mission Progress & Watcher Deduplication:** Exported pure `computeMissionProgress(mission, { now, startedAt, lastEventAt })` in `public/plan-view.js` (no stage-weight blending when tasks exist, `0.35` partial credit while running, capped `1..99` until all done, `isWaitingAi` after 20s silence). Deduplicated `watchMission` via `state._activeMissionWatchers = new Map()` in `public/app.js`, attached created project mid-run without triggering full `openProject(id, false)`, and rendered `[currentIndex/total] title · mm:ss` + `agent.waitingAiResponse`.
- **A6 — End-to-End Attachment Staging:** Added `src/panel/attachment-staging.js` (`sanitizeAttachmentFilename`, `sanitizeStagingId`, `stageUploadedFiles`, `transferStagedAttachments`) supporting `f.name || f.originalname` and `f.mime || f.mimetype || f.type`. Wired through `POST /api/panel/attachments/digest` (`src/panel/routes.js`), `PanelService`, `public/app.js` (`canUseDispatcher = Boolean(planData.missionId)` even when files are attached), `PanelDispatcher`, and `src/jobs/pipeline.js`.
- **A7 — Explicit `TEMPLATE_SAMPLE_PENDING` State:** Exported `STATES` including `'TEMPLATE_SAMPLE_PENDING'` in `src/projects/manager.js`; emitted on `onlyCustomizeGap` in `src/jobs/pipeline.js`; rendered distinctly with localized blue banner (`incomplete.templateSampleTitle`/`Body`) in `public/app.js`.
- **A8 — Capability-Driven Task Contract v3:** Governed `maxFiles`, `budgetChars`, and `toolGuidance` in `src/panel/task-contract-v3.js` via `capabilityProfile?.capabilityLevel` rather than model-name regexes.
- **A9 — Repeated-Request Escalation:** Tracked `recentRequests` in workspace `uiState` inside `src/panel/service.js`; ran `detectRepeatedRequest` + `formatRepeatEscalationNotice`; bypassed clarify loops (`changeSpec?.needsClarification` and `AMBIGUOUS`) when `repeatEscalation?.repeated` is true.
- **A10 — Ephemeral Status Filtering in Project Memory:** Updated `POST /api/projects/:id/remember` (`src/api/routes.js`) to skip `ephemeral === true` and transient UI status prefixes. Marked transient `add('system', ...)` calls in `public/app.js` with `{ ephemeral: true }`.
- **A11 — 14-Locale Runtime & Report Localization:** Added native translations across all 14 `public/locales/*.json` and `src/i18n/messages/*.json` for progress, template-sample, pipeline `brief_run`/`brief_fail`/`quality_gate`, and `op.report.*`. Updated `src/jobs/pipeline.js` (`briefRun`/`briefFail`), `src/jobs/operation.js` (`formatUserReport` with `t`/`localeFromLanguage`, preserving exact English output), and `public/app.js` (`uiT` placeholder interpolation + localized labels).
- **A12 — 7-Category Return Report Validation:** Updated `validateReturnReport(raw, context)` in `src/panel/task-contract-v3.js` to classify `provider_failure`, `timeout`, `infrastructure_failure`, `tool_execution_failure`, `verification_failure`, `invalid_output`, and `completed` before schema array checks.
- **A13 — Research Budget, Persistence & Safe Image Fetch:** Enforced `coordinatorResearchBudgetMs` (25s) and `coordinatorResearchTokenBudget` (32k tokens) in `src/panel/service.js` by making `passTools` mutable and setting `passTools = null` when exhausted (preserving exact `tools: toolSteps < toolCallLimit ? passTools : null` expression). Persisted `researchFindings` in `mission.brief`, `planDetails`, and response body, flowing into `PanelPlanner` and `fallbackPlan()`. Exported `safeFetchImageAsset` in `src/agent/tools/web-research.js` enforcing `BLOCKED_LOCAL_URL`, `LICENSE_OR_ATTRIBUTION_REQUIRED`, SSRF, MIME, and `<= 2MB` guards.
- **Version Bump & Release Hygiene:** Synced `1.52.0` across `package.json`, `package-lock.json`, `public/index.html`, `docker-compose.yml`, `SOLOHOST-docker-compose.yml`, `solohost/docker-compose.yml`, `CHANGELOG.md`, `RELEASE_MANIFEST.json`, and `public/download.html`.

---

## 2. ĐÃ KIỂM THỬ (Tested & Verified)

- `tests/v1520-stability-fixes.test.js`: **12/12 PASS** (covering A2–A13).
- `tests/v1429-ai-build-reliability.test.js`: **10/10 PASS**.
- `tests/v1441-fixes.test.js`: **7/7 PASS** (including `returnCheck` wiring).
- `tests/i18n-key-parity.test.js`, `tests/i18n-no-language-ternary.test.js`, `tests/i18n-rtl.test.js`, `tests/i18n.test.js`, `tests/release-hygiene.test.js`, `tests/security-classify.test.js`, `tests/v1516-deep-planning.test.js`, `tests/v1516-perf-and-safety.test.js`, `tests/v1513-chat-progress-memory.test.js`: **61/61 PASS** combined with `v1520` & `v1429`.
- `npm run test:engineering`: **71/71 PASS**.
- `npm run test:acceptance`: **48/48 PASS**.
- `compile_applet` + `lint_applet` (`tests/no-undeclared-identifiers.test.js`): **PASS (3/3)**.
- Real headless Chromium Playwright smoke test (`/ms-playwright/chromium_headless_shell-1247/...`): **PASS** (`window.__APP_VERSION__ === '1.52.0'`, `computeMissionProgress` strictly advancing `18 -> 68 -> 100`, `isWaitingAi: true` after 25s silence, `#chatPlanProgressBar[aria-valuenow]` synced, Vietnamese locale keys present).
- `node scripts/release-check.mjs after public/downloads/app-builder-pi-solohost-v1_52_0.zip` + clean unzip/`npm ci`/`GET /health`: verified in final packaging step (see `TEST_RESULTS.md`).

---

## 3. ĐỌC CODE (Code-Inspected Only / Not Modified)

- `src/engineering/intel/*.js`, `src/engineering/diagnostics/*.js`, `src/security/*.js`, `src/diagnose/*.js`, `src/testing/backend-qa.js`, `src/testing/classify-failure.js`, `src/agent/project-context.js`, `src/agent/apply-edit.js`, `src/quality/backend-contract.js` — audited exports & callers for `PYTHON_MIGRATION_BACKLOG.md`.
- `src/templates/first-run-quality.js` — inspected ordering conflict between legacy `v1.42.10` test and `v1.51.5` rule (`PHASE 1 (REDESIGN)` -> `User request:` -> `MANDATORY USER LANGUAGE`); intentionally preserved `v1.51.5`.
- `src/i18n/` core engine, `src/ai/providers/`, `providers/` — inspected boundaries only; untouched.

---

## 4. CHƯA SỬA (Pre-Existing / Intentionally Deferred Out of Scope)

- `templates/hello-ai-app/.env.example`: upstream repo does not include this file; flagged by `tests/v1430-hybrid.test.js` (`H0`). Left untouched rather than inventing unrequested template secrets/env config.
- `tests/v1416-error-recovery.test.js` (3 obsolete `v1.41.6` string/version regex assertions, including `?v=1.41.6f`). Note: the behavioral `runAgentCreate` fallback test (#6) **PASSES**.
- `tests/v1430-hybrid.test.js` (`H3`: expects `maxFiles === 3` for weak model tier C; `v1.52.0` intentionally returns `2` or stricter cap — see `REGRESSION_REPORT.md`).
- `tests/v1500-hybrid-adaptive-planning.test.js:142` & `tests/v1515-p0-p1-coordinator-upgrade.test.js:318` & `tests/v1515-planning-speed-and-anti-template.test.js:27` — pre-existing upstream failures identical to `/tmp/baseline_test.log` (left untouched to avoid speculative refactors).
- `tests/v14210-session-fixes.test.js:81` — superseded by `v1.51.5` prompt ordering.

---

## 5. ĐỂ LẠI CHO PYTHON (Deferred to `v1.53.0`)

Documented in full with migration contracts in `PYTHON_MIGRATION_BACKLOG.md`:
- `B1` — AST Code Parsing & Project Intelligence Map (Tree-sitter)
- `B2` — Symbol Call-Graph & Execution Flow Tracing
- `B3` — Evidence-Gated Root-Cause Diagnosis Engine
- `B4` — Backend Contract Verification & Payload Inference
- `B5` — Multi-Language Static Diagnostics (Imports, Syntax, SQL)
- `B6` — Security & Secret/SSRF Policy Scanner
- `B7` — Safe Multi-File Patch / Diff Validation & Edit Planning

---

## 6. BLOCKED

- Live external AI provider calls (Gemini / DeepSeek / OpenAI) and GitHub remote push/sync — no real user API keys or GitHub token present in this offline verification container.
- Automated `chromium.launch()` without explicit `executablePath` — Playwright expects revision `1255`, while container ships revision `1247`; passing `executablePath` works cleanly (verified).

---

## 7. NOT_TESTED

- Full 1,542-test legacy suite re-run end-to-end in one single invocation (baseline took ~377s; targeted suites covering all modified areas, `test:engineering`, `test:acceptance`, `lint`, and Chromium smoke test were run instead — see `TEST_RESULTS.md`).
- Physical Raspberry Pi ARM64 SoloHost hardware Docker build & deployment.
- Live multi-turn browser sessions against paid/free external LLM endpoints.
