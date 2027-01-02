# QA & Browser Capability Matrix (v1.35.1 → v1.36.0)

This matrix maps every existing capability across the 3 browser engines and 7 orchestration layers in v1.35.1 to its proving test and its target module in the v1.36.0 **Unified QA Architecture**.
**Rule #2 compliance:** No legacy module or public export is removed until 100% parity is proven by tests and benchmark metrics.

## 1. Browser Engine Capabilities

| Capability | `testing/playwright.js` | `engineering/browser/agent.js` | `packages/browser-agent` | Target in `src/qa/browser/engine.js` | Parity Test Coverage |
|---|---|---|---|---|---|
| Chromium discovery (`detectChromium` / `existingChromiumPath`) | Yes (`existingChromiumPath`) | Yes (`detectChromium`) | Missing in v1.35.1 (uses bare `chromium.launch`) | `browser/engine.js#resolveChromiumExecutable` | `tests/qa-browser-parity.test.js` |
| Missing Chromium -> honest `NOT_TESTED` / `BLOCKED` | Returns `failed`/`skipped` | Returns `NOT_AVAILABLE` | Throws `PLAYWRIGHT_MISSING` | `verdict: 'BLOCKED'` / `'NOT_TESTED'`, `origin: 'ENVIRONMENT'` | `tests/qa-rc1-rc6.test.js`, `tests/qa-browser-parity.test.js` |
| Structured `navigation_failed` (no uncaught throw) | Partial | Yes (`ROUTE_NAV_ERROR`) | Yes (`failureClass: 'navigation_failed'`) | Structured `navigation_failed` check (`verdict: 'FAIL'`, `origin: 'APP'`) | `packages/browser-agent/tests/resilience.test.js`, `tests/qa-browser-parity.test.js` |
| Multi-viewport (`desktop` + `mobile` + `tablet`, single browser launch) | Partial (`runMultiViewportSuite`, separate pages) | Yes (1 browser, 2 contexts) | Single viewport only | 1 Chromium process, pooled multi-context + idle close | `tests/qa-browser-parity.test.js` |
| Console errors & uncaught `pageerror` capture | Yes (with benign/CORS filtering) | Yes (with third-party noise filter) | Yes (basic filter) | `capabilities/telemetry.js` + Severity Matrix (3.4) | `tests/qa-false-pass-fail.test.js` |
| Same-origin vs 3rd-party HTTP/network error classification | Yes (`isOptionalAssetRequest`) | Yes (`sameOrigin` + `THIRD_PARTY`) | Basic (`favicon.ico` only) | Severity Matrix (3.4): `THIRD_PARTY` -> `MINOR`/`INFO` (never FAIL) | `tests/qa-false-pass-fail.test.js` |
| Scripted verification actions (`click`, `fill_and_submit`, `theme_toggle`, `canvas_and_keys`, `scroll`) | Yes | Partial (`interact` + `fillAndSubmitForms` + `exerciseCanvasGames`) | Yes (`steps[]` + `resolveNaturalStep` + `AI Planner`) | `capabilities/actions.js` (deterministic first -> heuristic -> bounded AI) | `tests/qa-browser-parity.test.js` |
| Full-stack UI form + reload persistence | Yes (`executeFullStackOnPage`) | Partial (`fillAndSubmitForms`) | Via AI steps | `capabilities/form-probe.js` (only when task scope/contract requires it) | `tests/qa-browser-parity.test.js` |
| Layout & UI findings (`EMPTY_BODY`, `HORIZONTAL_OVERFLOW`, `SPINNER_VISIBLE`, `BLOCKING_OVERLAY`, `CLIPPED_TEXT`, `TAP_TARGET`) | Yes (`collectDomMetrics`) | Yes (`pageChecks` + `STUCK_SPINNER` wait) | Yes (`bodyEmpty`, `horizontalOverflow`, `spinnerVisible`) | `capabilities/layout.js` | `tests/qa-false-pass-fail.test.js`, `tests/qa-browser-parity.test.js` |
| Theme / Dark Mode verification (`data-theme`, `prefers-color-scheme`, `localStorage` + reload, contrast ≥ 4.5:1, visual delta) | Partial (`theme_toggle` computed style) | No | No | `capabilities/theme.js` (full deterministic Dark Mode contract) | `tests/qa-darkmode-contract.test.js` |
| Basic A11y (`lang`, `title`, single `h1`, `img[alt]`, input labels, button names, `<meta viewport>`, optional contrast) | Partial (`collectDomMetrics`) | Yes (`a11yFindings`) | Interactive scoring only | `capabilities/a11y.js` | `tests/qa-browser-parity.test.js` |
| Screenshots (desktop/mobile, light/dark, secret guard `looksLikeSecret`) | Yes (`before` / `after` PNG + dataUrl) | Yes (desktop/mobile + `looksLikeSecret`) | Yes (`step-0-initial`, `step-final`) | `capabilities/screenshot.js` | `tests/qa-browser-parity.test.js` |
| Destructive action guard (`allowDestructive=false`) | Yes (`DESTRUCTIVE_ACTION_RE`) | Yes (`DESTRUCTIVE`) | Yes (`DESTRUCTIVE_PATTERN` + `needs_confirmation`) | `capabilities/safety.js` (multilingual destructive regex + `BLOCKED`) | `tests/qa-browser-parity.test.js` |
| Optional AI Planner + provider degradation fallback | No | No | Yes (`planNextAction`, `plannerDegraded`) | `capabilities/planner-adapter.js` (single fallback to heuristic on provider error) | `packages/browser-agent/tests/resilience.test.js`, `tests/qa-browser-parity.test.js` |

## 2. Backend, Orchestration & Repair Consolidation

| Legacy Layer / File | Current Role in v1.35.1 | Target Role in v1.36.0 |
|---|---|---|
| `src/testing/backend-qa.js` | Reads `blueprint.json` before runtime; marks uncertain 400 as FAIL | Kept for backend probes; emits Evidence Contract; runtime > source > blueprint + `BLUEPRINT_STALE` + `BLOCKED(QA_HARNESS)` |
| `src/testing/payload-infer.js` | English-only 400 error hints; `entity` priority bug | Runtime > source > blueprint; language-agnostic `required`/body field adaptation |
| `src/runtime/native-preview.js` | Launches browser #1 (`playwright.js`) + `runBackendQa` + `evaluatePreviewGate` | Delegates to `QA Orchestrator` when `QA_ENGINE=unified` (reuses single Chromium context) |
| `src/jobs/pipeline.js` (`mission_verify`, `improveProject`) | Launches browser #2 (`agent.js`), own repair loop, ignores baseline scope | Uses `QA Orchestrator` + `Repair Controller` with single Task Budget + baseline tracking |
| `src/agent/verification-orchestrator.js` | Separate verification & `browser-repair-loop` entry | Thin adapter calling `src/qa/orchestrator.js` |
| `src/engineering/browser/agent.js` & `packages/browser-agent` | Independent Chromium launches | Legacy exports preserved as thin shims over `src/qa/browser/engine.js` until parity passes |
| `src/engineering/orchestrator/repair-loop.js`, `browser-repair-loop.js`, `jobs/repair-guard.js` | Overlapping retry counters & rollback rules | Coordinated by `src/qa/repair-controller.js` reading one unified `TaskBudget` |
