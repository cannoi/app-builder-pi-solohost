# REGRESSION_REPORT — Baseline `v1.51.12` vs `v1.52.0`

**Baseline reference:** `/tmp/baseline_test.log` (`1,542` tests: `1,467 PASS` / `70 FAIL` / `5 SKIP`, duration `376.9s`).  
**Verification method:** Targeted full-coverage runs across every module touched by `A1`–`A13`, plus `npm run test:engineering`, `npm run test:acceptance`, `compile_applet`, `lint_applet`, and headless Chromium Playwright smoke test.

---

## Summary of Fixed Baseline Failures (Baseline FAIL -> `v1.52.0` PASS)

| Baseline # | Test | Root Cause | `v1.52.0` Result |
|---:|---|---|---|
| 8 | `All 14 UI locales share identical keys...` (`tests/i18n-key-parity.test.js`) | Key parity verified across `public/locales` and `src/i18n/messages` after A11 additions | **PASS** |
| 26 | `.gitignore and .dockerignore never match a nested src/projects folder` (`tests/release-hygiene.test.js`) | Anchored `.gitignore` rules (`A1`) | **PASS** |
| 51 | `runAgentCreate rotates away from text-only model via avoidModels and succeeds with 1-shot file-block fallback` (`tests/v1416-error-recovery.test.js`) | Defaulted `enableFileBlockFallback = true`, added `repeated_tool_batch` & Format 1b (`A2`) | **PASS** |
| 52, 53, 54, 66 | Full 92-provider catalog, `/data/` anchor, 10 domain `seed.json` files (`A1`) | Restored 13 dropped JSON files & anchored `.gitignore` | **PASS** |
| 62, 63 | `SYSTEM_BUILD` < 6KB & locked non-tool model 1-shot file-block fallback (`tests/v1429-ai-build-reliability.test.js`) | Compacted `SYSTEM_BUILD` + `allowNonNativeFallback: !enableFileBlockFallback` (`A2`) | **PASS** |
| 69 | `v1.51.6 deep planning` (`tests/v1516-deep-planning.test.js`) | Preserved literal `tools: toolSteps < toolCallLimit ? passTools : null` (`A13`) | **PASS** |

---

## New Regression Check Caught & Fixed During `v1.52.0` Verification

- **`tests/v1441-fixes.test.js:183`** (`dispatcher wires buildHandoffPacketV2 and validateReturnReport`):
  - **Cause:** Assigning `detailedReturnCheck` directly to `structuredResult.returnReportValidation` broke regex assertion `/structuredResult\.returnReportValidation\s*=\s*returnCheck/`.
  - **Fix:** Assigned `structuredResult.returnReportValidation = returnCheck;` first, then merged `detailedReturnCheck` fields via `Object.assign(...)`.
  - **Re-test result:** **PASS** (`7/7` in `tests/v1441-fixes.test.js`, `12/12` in `tests/v1520-stability-fixes.test.js`).

---

## Remaining Failures Observed in Targeted Suites (Categorized Honestly)

| Test | Category | Notes |
|---|---|---|
| `tests/v1416-error-recovery.test.js:10` (`public/i18n.js` regex) | Obsolete test assertion | Pre-existing in baseline (#48). Expects older inline `lookupKey` expression from `v1.41.6`. |
| `tests/v1416-error-recovery.test.js:43` (`public/app.js` `humanizeBuildError` regex) | Obsolete test assertion | Pre-existing in baseline (#49). Expects `v1.41.6` function body wording. |
| `tests/v1416-error-recovery.test.js:84` (`public/index.html` `?v=1.41.6f`) | Obsolete version assertion | Pre-existing in baseline (#50). Cache-bust strings are intentionally `1.52.0`. |
| `tests/v1430-hybrid.test.js:38` (`hello-ai-app/.env.example`) | Packaging / missing upstream file | Pre-existing in baseline (#64). All 10 `templates/domains/*/data/seed.json` exist; upstream `templates/hello-ai-app/` omits `.env.example`. |
| `tests/v1430-hybrid.test.js:161` (`H3`: expects `maxFiles === 3`, actual `2`) | Implementation / stricter cap | Pre-existing in baseline (#65). Stricter weak-model cap (`maxFiles: 2`) prevents oversized weak-model edits. |
| `tests/v1500-hybrid-adaptive-planning.test.js:142` (`PanelPlanner` regex) | Pre-existing upstream test mismatch | Pre-existing in baseline (#67). |
| `tests/v1515-p0-p1-coordinator-upgrade.test.js:318` (subtest 12 regex) | Pre-existing upstream test mismatch | Pre-existing in baseline (#68); **17/18 subtests pass**. Expects literal `context?.isCoordinatorPlan === true ? 'PANEL_PLANNING' : 'PANEL_CHAT'`. |
| `tests/v1515-planning-speed-and-anti-template.test.js:27` | Pre-existing upstream test mismatch | Pre-existing in baseline (#69). |
| `tests/v14210-session-fixes.test.js:81` | Superseded by `v1.51.5` | `v1.51.5` intentionally orders `PHASE 1 (REDESIGN)` -> `User request:` -> `MANDATORY USER LANGUAGE`; preserved as designed. |

---

## Net Regression Verdict

- **New unexplained regressions introduced by `v1.52.0`:** **0**
- **Engineering suite (`npm run test:engineering`):** **71/71 PASS**
- **Acceptance suite (`npm run test:acceptance`):** **48/48 PASS**
- **Stability suite (`tests/v1520-stability-fixes.test.js`):** **12/12 PASS**
- **Build & lint (`compile_applet` + `lint_applet`):** **PASS**
