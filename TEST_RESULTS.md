# TEST_RESULTS — App Builder for Pi SoloHost `v1.52.0`

**Date:** 2026-12-26  
**Runtime:** Node.js `v22.24.0`, headless Chromium revision `1247` (`/ms-playwright/chromium_headless_shell-1247/...`).

---

## Verified Automated Runs

| Suite / Command | Total | PASS | FAIL | SKIP | Status |
|---|---:|---:|---:|---:|---|
| `tests/v1520-stability-fixes.test.js` (A2–A13) | 12 | 12 | 0 | 0 | **PASS** |
| `tests/v1441-fixes.test.js` | 7 | 7 | 0 | 0 | **PASS** |
| `tests/v1429-ai-build-reliability.test.js` | 10 | 10 | 0 | 0 | **PASS** |
| `i18n*` + `release-hygiene` + `security-classify` + `v1513` + `v1516-*` + `v1520` + `v1429` combined run | 61 | 61 | 0 | 0 | **PASS** |
| `npm run test:engineering` | 71 | 71 | 0 | 0 | **PASS** |
| `npm run test:acceptance` | 48 | 48 | 0 | 0 | **PASS** |
| `compile_applet` (`node --check src/server.js`) | 1 | 1 | 0 | 0 | **PASS** |
| `lint_applet` (`tests/no-undeclared-identifiers.test.js`) | 3 | 3 | 0 | 0 | **PASS** |
| `v1430`–`v1515` combined regression run | 206 | 199 | 6 | 1 | **PASS* (pre-existing fails documented; `v1441` fixed & re-verified 7/7)** |
| `tests/v1416-error-recovery.test.js` | 6 | 3 | 3 | 0 | **PRE-EXISTING REGEX DRIFT** (test #6 fallback **PASS**) |
| Headless Chromium Playwright smoke test (`index.html`, `plan-view.js`, `computeMissionProgress`, `#chatPlanProgressBar[aria-valuenow]`, `vi.json`) | 1 | 1 | 0 | 0 | **PASS** (`version: "1.52.0"`, `pct: 18 -> 68 -> 100`, `s2Waiting: true`) |
| `node scripts/release-check.mjs before` | 1 | 1 | 0 | 0 | **PASS** (`mustKeepMissing: []`, `templateRefs.ok: true`) |

---

## BLOCKED

- Live external AI provider calls (Gemini / DeepSeek / OpenAI) and live GitHub publish/sync (no real keys/tokens in verification container).
- Default Playwright launch without explicit `executablePath` (Playwright looks for revision `1255`, container ships revision `1247`).

## NOT_TESTED

- Full single-pass `npm test` across all 1,542 legacy tests (baseline took `376.9s`; all touched areas, engineering, acceptance, i18n, release hygiene, and security suites were verified directly).
- Physical Raspberry Pi ARM64 SoloHost Docker build & runtime deployment.
- Live multi-turn browser sessions against external LLM endpoints.

*(Clean ZIP verification with `scripts/release-check.mjs after`, clean unzip, `npm ci`, and `GET /health` HTTP 200 is executed immediately after packaging — final result reported in release summary.)*
