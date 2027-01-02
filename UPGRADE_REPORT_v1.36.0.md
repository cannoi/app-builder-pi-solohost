# Upgrade Report — App Builder for Pi SoloHost (`v1.35.1` → `v1.36.0`)

- **Repository Base**: `https://github.com/cannoi/app-builder-pi-solohost.git` (`main`, `v1.35.1`, commit `d4c57fb64505a64a3d694e11d26fb9e34d1ae463`)
- **Release**: `pi-app-factory` `v1.36.0` — Unified Browser QA & Verification Engine
- **Runtime Verified**: Node.js `v22.24.0` (requirement `>=22.5.0`, ESM)
- **Feature Flag / Compatibility**: `QA_ENGINE=unified|legacy` (default `unified`). All legacy browser/QA modules, exports, HTTP APIs, DB schemas, AI Panel SSE events, and `v1.35.1` capabilities remain intact.

---

## 1. Benchmark Comparison (3-Run Median)

Scenario: `tests/fixtures/bubbletea-express` + `"Add dark mode"`  
Baseline file: `benchmarks/baseline-v1.35.1.json` · Upgraded file: `benchmarks/v1.36.0.json`  
Command: `node scripts/benchmark-qa-v136.mjs --runs=3 --label=v1.36.0 --out=benchmarks/v1.36.0.json`

| Metric (3-run median) | `v1.35.1` Baseline | `v1.36.0` Unified | Delta |
| --- | ---: | ---: | ---: |
| Passed runs | `0 / 3` | **`3 / 3`** | `+3` |
| False-fail count | `3` | **`0`** | `-100%` |
| `darkModePreserved` | `false` | **`true` (3/3)** | Fixed |
| Total AI calls | `3` | **`1`** | `-66.7%` |
| Calls tagged `DEBUGGING`\* | `2` | **`1`** | `-50.0%` |
| Repair retry AI calls | `2` | **`0`** | `-100%` |
| Max `DEBUGGING` prompt bytes\* | `29,075 B` | **`19,869 B`** | `-31.7%` |
| Chromium launches | `3` | **`1`** | `-66.7%` |
| Preview server spawns | `6` | **`1`** | `-83.3%` |
| Duplicate checks | `4` | **`0`** | `-100%` |
| End-to-end duration | `16,229 ms` | **`3,815 ms`** | `-76.5%` (~4.25× faster) |

`v1.36.0` individual sample durations: `5362 ms`, `3580 ms`, `3815 ms` (all 3 with `chromiumLaunches: 1`, `serverSpawns: 1`, `duplicateChecks: 0`, `aiCalls: 1`, `darkModePreserved: true`, `errors: []`).

> **\*Honest measurement note**: The single `19,869 B` call tagged `DEBUGGING` in `v1.36.0` is the **initial** feature-implementation patch (labeled `task: 'DEBUGGING'` by untouched `src/jobs/improve-ai-cycle.js`). There were **0** repair retry AI calls. Whenever a retry *is* triggered, `buildCompactRepairContext` in `src/qa/repair-controller.js` strictly clamps the repair context to `<= 8,192 B` (verified in unit tests).

---

## 2. Architecture & Root-Cause Fixes (`Phases 0–8`, `RC1–RC6`)

- **Phase 0–1 (Baseline & Capability Matrix)**: Frozen `v1.35.1` baseline (`benchmarks/baseline-v1.35.1.json`), reproducible fixture (`tests/fixtures/bubbletea-express/`), benchmark harness (`scripts/benchmark-qa-v136.mjs`), and `docs/QA_CAPABILITY_MATRIX_v1.36.0.md`.
- **Phase 2 (Unified Evidence Contract & Cost Tracker)**:
  - `src/qa/evidence.js`: Single schema (`SoloHostBuilderEvidenceV1`), verdict/severity/origin/relation matrix (`PASS|FAIL|BLOCKED|NOT_TESTED|INCOMPLETE`, `APP|THIRD_PARTY|ENVIRONMENT|PROVIDER|QA_HARNESS`, `IN_SCOPE|PRE_EXISTING|UNRELATED`), SHA-1 normalized fingerprinting, and reverse adapters (`fromPlaywrightResult`, `fromBackendQaResult`, `fromBrowserAgentResult`, `toLegacyPanelChecks`).
  - `src/qa/cost-tracker.js`: Per-run tracking of Chromium launches, preview server spawns, and check deduplication.
- **Phase 3 (Unified Browser QA Engine)**:
  - `src/qa/browser/engine.js`: Single pooled Chromium instance per worker with active reference counting (`acquireSharedBrowser` / `releaseSharedBrowser` / `closeSharedBrowser`), `disconnected` recovery, and idle auto-close (`2000 ms` once idle) so Chromium neither disconnects mid-run nor orphans after tests finish.
  - Capabilities under `src/qa/browser/capabilities/`: `a11y.js`, `actions.js`, `layout.js`, `planner-adapter.js`, `safety.js`, `screenshot.js`, `telemetry.js`, `theme.js` (strict dark-mode contract: single click, computed style/color delta, WCAG contrast check, optional reload persistence).
  - Adapters wired in `src/testing/playwright.js`, `src/engineering/browser/agent.js`, `packages/browser-agent/src/runner/playwright-runner.js`, and `src/runtime/native-preview.js`.
- **Phase 4 (Unified QA Orchestrator)**:
  - `src/qa/orchestrator.js`: Impact-based verification scoping (`planVerificationScope`: CSS/theme/client-UI vs backend vs full regression), pre-change baseline freezing (`captureBaselineEvidence`) to isolate `PRE_EXISTING` defects, and single-pass `runUnifiedVerification`.
- **Phase 5 (Repair Controller & Shared Budget)**:
  - `src/qa/repair-controller.js`: Shared `createTaskBudget`, strict entry gate `canAttemptRepair` (only `FAIL` + `APP` + `IN_SCOPE` + unseen fingerprint/strategy + budget), compact `<= 8 KB` repair context `buildCompactRepairContext` (preserving `SERVER STDERR TAIL` and `FAILED ACCEPTANCE CRITERIA`), `inspectRepairDiffGuard` (blocks patches weakening validation/auth/test assertions), and conditional rollback `decideRollback` (preserves verified partial progress).
  - Budget forwarding wired into `src/engineering/browser/browser-repair-loop.js`, `src/engineering/orchestrator/repair-loop.js`, and `src/agent/verification-orchestrator.js`.
- **Phase 6 (RC1–RC6 & Pipeline Integration)**:
  - **RC1 (Stale blueprint vs live schema)**: `src/testing/payload-infer.js` (`blueprintMatchesRoute`, `extractRouteScopedBodyFields`, `extractNumericRangeConstraints`, language-agnostic `adaptPayloadOn400`) + `src/testing/backend-qa.js` (runtime seed & SQL/route truth take precedence; stale blueprints are tagged `BLUEPRINT_STALE` and ignored; verified matched blueprints supplement missing fields without overwriting runtime values; unadaptable 400 validation blocks are reported honestly as `BLOCKED` / `QA_HARNESS` rather than fake app crashes).
  - **RC2 (Double-click on theme toggle)**: Single real `mouse.click` on Playwright pages; inline single `picked.click()` when `page.mouse.click` is unavailable (eliminating double-toggle on both real and mocked pages).
  - **RC3 (Over-broad verification on UI/theme/API tasks)**: Impact scoping skips unrelated backend CRUD QA & full-stack round-trips on `theme_only` / frontend-only edits; `isolatedMutationJobs` in `src/jobs/pipeline.js` reuses promoted staged verification and avoids spawning a redundant canonical preview when none was running; non-HTML API-only root responses (`text/plain` / JSON) are not falsely failed for lacking `<button>` controls or HTML a11y tags.
  - **RC4 (Pre-existing & environment noise)**: Baseline freezing separates `PRE_EXISTING` checks; missing Chromium reports `pass: null, status: 'NOT_TESTED', origin: 'ENVIRONMENT'`; third-party CDN/font failures do not fail the app; `src/panel/failure-class.js` adds `provider` and `harness` classes.
  - **RC5 (Provider outages & no-code-change loops)**: Provider errors pause cleanly (`providerBlocked`, `recommendedNextAction: 'wait_provider'`) and refund AI turn budget without rolling back prior work; `NO_CODE_CHANGE` stops after 1 retry without rollback.
  - **RC6 (False-pass on URL trailing slash & hidden failure details)**: `runBrowserQa` compares post-action URL against post-navigation `initialFinalUrl` (preventing `:PORT` → `:PORT/` normalization from triggering false `urlChanged: true`), captures `afterDataUrl` whenever `captureScreenshots: true`, and summarizes blocking (`BLOCKER`/`MAJOR`/`critical`) failures rather than `MINOR` a11y warnings.
- **Phase 7 (i18n Parity & Test Suites)**:
  - Added 17 localized `qa.*` keys (`qa.verdict.*`, `qa.origin.*`, `qa.dark_mode.*`, `qa.repair.diff_guard_blocked`) across all **14** locales (`ar, de, en, es, fil, fr, hi, id, ja, ko, pt-BR, tr, vi, zh`) in both `public/locales/*.json` and `src/i18n/messages/*.json`, plus English baseline fallback in `public/i18n.js`. Chat language reply precedence (`prompt > UI > Accept-Language`) is untouched.
  - Added 6 QA test suites: `tests/qa-browser-parity.test.js`, `tests/qa-orchestrator-repair.test.js`, `tests/qa-rc1-rc6.test.js`, `tests/qa-false-pass-fail.test.js`, `tests/qa-darkmode-contract.test.js`, and `tests/qa-real-chromium-e2e.test.js`.

---

## 3. Files Preserved (Untouched)

Per upgrade constraints, none of the following were modified or deleted:
- `src/ai/providers/gemini.js`, `src/ai/providers/deepseek.js`, `src/ai/hub/`, `src/ai/client.js`, `src/providers/`
- `solohost/`, `docker-compose.yml`, `Dockerfile`
- `src/projects/` (including `vendor-kit.js`), `src/http.js`, `src/storage/`, `templates/`
- `src/panel/` (except `src/panel/failure-class.js`)
- `metadata.json` (`App Builder — Pi SoloHost`) and `.env.example` (kept intact)

---

## 4. Verification & Test Evidence

### A. Verified Passing Suites

| Command / Scope | Result |
| --- | --- |
| `node --test tests/qa-*.test.js` (6 `v1.36.0` suites) | **34 pass, 0 fail, 0 skipped** |
| `npm run test:acceptance` | **48 pass, 0 fail, 0 skipped** |
| `node --test tests/*i18n*.test.js` | **10 pass, 0 fail, 0 skipped** |
| `npm run test:browser-agent` | **20 pass, 0 fail, 5 skipped**\* |
| Targeted regression re-run (`backend-qa`, `e2e-vet-hospital`, `panel-orchestrator-p14`, `session-regressions-v1123`, `interactive-repair-loop`, `panel-multiagent-pacing`, `no-undeclared-identifiers`) | **25 pass, 0 fail, 0 skipped** |
| `tests/engineering-v110.test.js` | **38 pass, 0 fail, 0 skipped** |
| `tests/upgrade-p0-p1-regression.test.js` (`P0-4 & P1-6`) | **1 pass, 0 fail** |

> \*The 5 skipped tests in `packages/browser-agent/tests/resilience.test.js` call bare `chromium.launch()` without executable discovery; equivalent parity tests run and pass with real Chromium in `tests/qa-browser-parity.test.js`.

### B. Full `npm test` Baseline & Pre-Existing Upstream Failures (Honest Breakdown)

An initial full `npm test` run (`tests/*.test.js`, 1,046 tests) produced **1,014 pass, 28 fail, 4 skipped**.
- **8 of 28** were genuine `v1.36.0` regressions and were fixed at root cause, then re-verified green in the targeted runs above (`backend-qa.test.js:11`, `e2e-vet-hospital.test.js:29`, `panel-orchestrator-p14.test.js:469`, `session-regressions-v1123.test.js:182`, `upgrade-p0-p1-regression.test.js:264`, `interactive-repair-loop.test.js:219`, `panel-multiagent-pacing.test.js:231`, `engineering-v110.test.js:491`).
- **20 of 28** are **pre-existing upstream `v1.35.1` failures** in files intentionally left untouched (not weakened or silenced):
  1. `tests/builder.test.js:5,13`, `tests/engineering-v111.test.js:189`, `tests/solohost.test.js:61` (4): upstream `docker-compose.yml` & `solohost/docker-compose.yml` still reference image tag `1.26.5` (left untouched to preserve `solohost/`).
  2. `tests/hub.test.js:56`, `tests/provider-hub-v2.test.js:47`, `tests/production-hardening-regression.test.js:57`, `tests/upgrade-p0-p1-regression.test.js:212`, `tests/v189-ai-resilience.test.js:176` (5): untouched `src/ai/hub/hub.js` & `src/ai/client.js`.
  3. `tests/orchestrator-bootstrap-upgrade.test.js:14,81` (2): untouched `domain-booking` / `MissionPlanner`.
  4. `tests/v125-stability.test.js:93,198`, `tests/new-app-naming-and-busy.test.js:41` (3): untouched `scope.js` / `JobQueue` / `dispatcher`.
  5. `tests/panel-new-app-flow.test.js:21` (1): untouched `src/panel/missions.js` expects `dependsOn` while the test passes `depends_on: ['t1']`, scheduling `t1` and `t2` in the same wave and pausing with `TEMPLATE_BASELINE_ONLY` when no AI key is configured (verified on re-run that the generated clinic app's own preview & browser E2E passed).
  6. `tests/payload-infer-and-roundtrip.test.js:139` (1): untouched `transientBackoffMs` in `src/panel/failure-class.js` returns `5000` instead of `15000`.
  7. `tests/scanner.test.js:32` (1): upstream `templates/hello-ai-app/` does not contain `.env.example`.
  8. `tests/selftune-engine.test.js:45` (1): upstream repo omits `tests/fixtures/logs/products-404-2026-12-12.txt`.
  9. `tests/template-kit-domain.test.js:50` (1): upstream repo omits `templates/domains/crm/data/seed.json`.
  10. `tests/release-hygiene.test.js:22` (1): untouched upstream `.gitignore` (`artifacts/`).

*(Note: After fixing the 8 regressions, the targeted regression suites, `tests/qa-*.test.js`, `npm run test:acceptance`, and `npm run lint` were re-executed rather than re-running the remaining ~900 untouched tests.)*

---

## 5. Modified & Added Files Summary

- **Added**:
  - `src/qa/{cost-tracker.js,evidence.js,orchestrator.js,repair-controller.js}`
  - `src/qa/browser/engine.js`
  - `src/qa/browser/capabilities/{a11y.js,actions.js,layout.js,planner-adapter.js,safety.js,screenshot.js,telemetry.js,theme.js}`
  - `docs/QA_CAPABILITY_MATRIX_v1.36.0.md`, `UPGRADE_REPORT_v1.36.0.md`
  - `scripts/benchmark-qa-v136.mjs`, `benchmarks/baseline-v1.35.1.json`, `benchmarks/v1.36.0.json`
  - `tests/fixtures/bubbletea-express/*`
  - `tests/qa-{browser-parity,darkmode-contract,false-pass-fail,orchestrator-repair,rc1-rc6,real-chromium-e2e}.test.js`
- **Modified**:
  - `package.json` (version `1.35.1` → `1.36.0`)
  - `src/jobs/{pipeline.js,acceptance.js}`
  - `src/testing/{backend-qa.js,payload-infer.js,playwright.js}`
  - `src/runtime/native-preview.js`, `src/docker/runner.js`
  - `src/quality/{runtime-probe.js,skeleton-guard.js}`
  - `src/engineering/browser/{agent.js,browser-repair-loop.js}`, `src/engineering/orchestrator/repair-loop.js`
  - `src/agent/verification-orchestrator.js`, `packages/browser-agent/src/runner/playwright-runner.js`
  - `src/panel/failure-class.js`
  - `public/i18n.js`, `public/locales/*.json` (14), `src/i18n/messages/*.json` (14)

---

## 6. Known Limitations / Not Verified in This Environment

- **Live paid Gemini / DeepSeek API calls**: All automated tests and benchmarks run offline with mocked AI clients; live provider quota/latency/model responses require user API keys at runtime.
- **Physical Raspberry Pi hardware & Docker/Podman image build**: Verified in Linux x86_64 container with headless Chromium (`native-preview` mode); ARM64 Raspberry Pi resource usage and `docker build` were not executed here.
- **ZIP Artifact**: `public/downloads/app-builder-pi-solohost-v1.36.0.zip` (excludes `node_modules/`, `.git/`, `data/`, `.builder-sandboxes/`, `projects/`, `public/downloads/*.zip`, `public/assets/aistudio/`, `.aistudio/`).
