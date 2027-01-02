# Full Codebase Audit & Deep Architecture Simplification Report — App Builder for Pi SoloHost (`v1.56.0`)

**Baseline:** Fresh sync from `https://github.com/cannoi/app-builder-pi-solohost.git` (`v1.56.0`, commit `efbc5f7`), with 3 missing seed JSON files (`src/ai/hub/data/providers-seed.json`, `models-seed.json`, `best-picks-seed.json`) restored from the release archive after discovering unanchored `data/` in `.gitignore` had excluded them on GitHub.

---

## 1. Target Simplified Architecture (Aligned with Reference Diagram)

```
USER REQUEST (create / improve / upgrade / fix)
  ↓
PROJECT INTELLIGENCE (single pass: project model, dependency graph, shared context)
  ↓
ONE UNIFIED AGENT — Native Tool-calling (one control loop, one state source, budget limit)
  ↓
Workspace Tools (Read / Patch / Rollback) + Automation (Python / Node / Lint)
  ↓
ONE VERIFICATION ENGINE (Runtime + API + UI + Evidence — executed ONLY at the final step)
  ↓
PASS / FAIL / NOT_TESTED
```

---

## 2. Critical Findings Across All 7 Audit Dimensions

### A. Execution Flow & Verification Duplication (Primary Bottleneck)
1. **Unintended Heavy Verification on Intermediate Coding Steps (`src/panel/dispatcher.js:1180`):**
   - `hasPendingDownstreamCodingTasks` ignored `kind === 'verify'` tasks. On `[t1_code, t2_verify]` (the default 2-task mission) or the final coding task before `t2_verify`, `hasPendingDownstreamCodingTasks` evaluated to `false`, triggering full baseline suites, pre-patch live browser probes, Playwright runs, `runApiRoundTrip`, AI intent functional test generation (`generateAndRunIntentTest`), Vision screenshot inspection (`inspectScreenshotsWithVision`), `runIndependentProductQa`, AND post-step `run_preview_check` on the coding step — then repeating them all again in `t2_verify`.
2. **Repeated CREATE Verification & Customization Loops (`src/jobs/pipeline.js`, `src/templates/init-loop.js`):**
   - Mission CREATE called `runInitQualityLoop` (which ran `improveProject` + `testAndMaybeFix` per round), then `testAndMaybeFix` at `L4171`, `L4223`, `L4305`, and inside `generateCode()` at `L5621`, before the final `verify` task even ran.
   - Inside `improveProjectInner` (`L7116–8548`) and the `runActionLoop` branch (`L6675–6695`), per-step execution ran pre-edit full unit/security suites, baseline evidence capture, live server boots, AI intent functional tests, and Vision checks even when a downstream `verify` or coding step remained.
3. **Redundant Repair Loops Inside `testAndMaybeFix` (`src/jobs/pipeline.js:5693–5947`):**
   - Invoked `runVerifiedRepairLoop` and then immediately entered a legacy `while` loop (`runRepairController` + `runDare` + `runAgentRepair`) even after `runVerifiedRepairLoop` had already run and exhausted its budget.

### B. Dead Code & Extraneous Files (Verified 0 Runtime References)
| Artifact | Classification | Evidence / Action |
|---|---|---|
| `src/ai/reply-language.js`, `src/docker/compose.js`, `src/jobs/activity-log.js`, `src/remote/info.js` | **REMOVE** | Zero imports/references across `src/`, `tests/`, `scripts/`, `public/` |
| `index.js`, `start-ollama.js`, `openai-compat.js` (root), `ai-app-kernel/` | **REMOVE** | Leftover files from separate `Personal AI Hub` app; `app-builder-pi-solohost` boots via `src/server.js` |
| `start-windows.sp1`, `BUILDER  (1).txt`, `PYTHON ENGINEERING INTELLIGENCE INTEGRATION.txt`, `STABILITY FIX & TECHNICAL DEBT CLOSURE_.txt`, `RELEASE_MANIFEST_v1.41.*.json`, `fallback/GitHub-ZIP-Image-Publisher-v4.0.ps1`, `fallback/GitHub-ZIP-Publisher-v2.6.ps1` | **REMOVE** | Typo duplicates, prompt dumps, superseded manifests/publishers with 0 active callers |
| Historical root `UPGRADE_REPORT_v1.16.2..v1.55.0.md` & superseded root audit drafts | **PRUNE** | Unreferenced by tests/scripts; retain `README.md`, `INSTALL.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`, `SOLOHOST_INTEGRATION.md`, `OLLAMA_TROUBLESHOOTING.md`, `ATTRIBUTION.md`, `TEMPLATE_LIBRARY.md`, `UPGRADE_REPORT_v1.56.0.md`, `UPGRADE_AUDIT_REPORT.md` |
| Obsolete `.zip` archives in `public/downloads/` (`v1.38.0`..`v1.42.9`, duplicates) | **PRUNE** | Reclaim ~180 MB while keeping `RELEASE_MANIFEST.json` and active current release archives |
| `src/ai/hub/openrouter-free.js` | **KEEP (SHIM)** | Explicitly asserted as deprecated re-export shim in `tests/single-source-of-truth.test.js` |
| `engineering_engine/`, `workflow_engine/`, `packages/browser-agent/`, `modules/github-upload/`, `fallback/GitHub-ZIP-Image-Publisher-v5.0.ps1`, `fallback/run-docker-app.ps1` | **KEEP** | Actively imported/executed by runtime & test suites |

### C. Pre-existing Upstream Hygiene & Catalog Issues Observed on `v1.56.0`
1. **`.gitignore` unanchored paths (`artifacts/`, `data/`)**: Caused `tests/release-hygiene.test.js` failure (`artifacts/`) and caused GitHub `v1.56.0` push to drop `src/ai/hub/data/*.json` (dropping `FULL_PROVIDER_CATALOG` from 94 to 20 and `SEED_MODELS` from 442 to 0, failing `tests/ai-provider-center.test.js`).
   - **Action:** Anchor `/artifacts/` and `/data/` in `.gitignore` and restore all 3 seed JSON files in `src/ai/hub/data/`.

### D. Preserved Non-Negotiable Subsystems (Untouched Behavior)
- 14 UI languages (`public/locales/`, `src/i18n/`) and user-language chat replies (`src/ai/language.js`).
- AI Provider Hub (`src/ai/hub/`), 20 built-in + 94 full catalog providers, CredentialVault encryption, Auto model routing (`free-pool.js`, `auto-paid.js`).
- Unified Agent Native Tool-calling loop (`src/agent/native-tool-loop.js`, `agent-create.js`, `tools-v2.js`), SoloHost packaging, Preview, Export ZIP, GitHub sync, SQLite storage, and `metadata.json`.

---

## 3. Executed Changes & Verification Summary (`PASS / FAIL / NOT_TESTED`)
- **Agent & Final-Step Verification Streamlining:**
  - `src/panel/dispatcher.js`, `src/jobs/pipeline.js`, `src/jobs/verify-mode.js`, `src/qa/orchestrator.js`, `src/templates/init-loop.js`: deferred full verification suites, live runtime boot, `runApiRoundTrip`, Playwright checks, AI intent functional tests, and Vision checks from intermediate coding/CREATE steps until the single final `verify` step (`deferFinalVerify` / `trigger: 'final_mission'`). Eliminated double repair controller execution after `runVerifiedRepairLoop`.
- **Restored & Hardened Hygiene:**
  - `.gitignore` & `.dockerignore`: anchored `/artifacts/`, `/data/`, `/projects/`, and added `.sandbox-auth` so `src/ai/hub/data/*.json` (94 catalog providers / 442 seed models) is tracked and included in Docker builds.
  - Restored `src/ai/hub/data/providers-seed.json`, `models-seed.json`, and `best-picks-seed.json`.
  - Removed verified 0-reference dead files (`src/ai/reply-language.js`, `src/docker/compose.js`, `src/jobs/activity-log.js`, `src/remote/info.js`, root `index.js`, `start-ollama.js`, `openai-compat.js`, `ai-app-kernel/`, `start-windows.sp1`, obsolete `.txt` prompt dumps, `RELEASE_MANIFEST_v1.41.*.json`, older publisher scripts, unreferenced historical root reports, and stale archives in `public/downloads/`).
- **Executed Checks:**
  - `compile_applet` (`node --check src/server.js` + build): **PASS**
  - `tests/no-undeclared-identifiers.test.js` (`lint_applet`): **PASS (3/3)**
  - `tests/final-step-verification.test.js`: **PASS**
  - `tests/release-hygiene.test.js`, `tests/ai-provider-center.test.js`, `tests/v1560-provider-hub-upgrade.test.js`, `tests/single-source-of-truth.test.js`, `tests/routing-auto-paid.test.js`, `tests/i18n-key-parity.test.js`, `tests/i18n.test.js`, `tests/windows-launcher-sandbox.test.js`, `tests/unified-agent-capabilities.test.js`, `tests/unified-agent-v2.test.js`, `tests/zip.test.js`: **PASS (83/83 across 12 suites)**
  - `npm run test:engineering`: **PASS (71/71)**
  - Pre-existing upstream test mismatches (untouched tests): `tests/seed-catalog-ssot.test.js` (expects >=96 providers vs 94 after v1.56.0 pruning), `tests/v1511-strong-template-windows.test.js` (checks refactored `start-windows.ps1`), `tests/upe-acceptance-p5.test.js` / `tests/panel-multiagent-pacing.test.js` / `tests/qa-rc1-rc6.test.js` (legacy mocks incompatible with v1.55+ native tool-calling strict mode / `AI_QUOTA`).
  - Live AI end-to-end build with real API key in browser: **NOT_TESTED** (requires active user provider API key).

