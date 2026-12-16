# Upgrade Report — Hybrid Full-stack Preview Engine 4.0 (v1.25.0)

## Phase 0 — Baseline (verified in source)

Existing assets reused (not rebuilt):
- `src/runtime/native-preview.js` (~1120 lines) — process lifecycle, health, ports
- `src/runtime/runtime-orchestrator.js` — multi-language detection
- `src/runtime/preview-env.js`, `preview-evidence.js`, `preview-gateway.js`
- `src/testing/playwright.js`, `src/testing/backend-qa.js` (CRUD/API engine already present)
- `src/quality/*` contract & product scores

Gaps addressed this release:
- No explicit FULLY_SUPPORTED / PARTIALLY_SUPPORTED / UNSUPPORTED / RUNTIME_UNAVAILABLE
- No structured mandatory acceptance gate separating preview vs production deploy
- No honest database adapter façade (real vs unavailable)
- No dedicated SoloHost static package validator module

## Implemented (v1.25.0)

| Area | Status |
|------|--------|
| Runtime support_status + DB requirement detection | DONE |
| Acceptance gate (11 stages, 4 outcomes, no score override) | DONE |
| Database adapters (sqlite real probe; others honest unavailable) | DONE |
| SoloHost package validator (static_config only) | DONE |
| `src/runtime/index.js` public surface | DONE |
| Tests `hybrid-preview-engine-4.test.js` | 8/8 PASS |

## Not done / partial (honest)

| Area | Status |
|------|--------|
| Full modular adapters for React/Vue/Next native containers | PARTIAL (orchestrator already detects; no new heavy runtimes) |
| Real PostgreSQL/MySQL/Mongo/Redis in Builder image | NOT DONE (correctly reports unavailable) |
| Playwright full-stack scenario generator expansion | NOT DONE (existing playwright kept) |
| Multi-service real compose execution | NOT DONE (no Docker socket by design) |
| Fixtures A–F live benchmark suite | NOT_TESTED |
| AI Panel deep wiring of new evidence types | PARTIAL (modules exported for integration) |

## Engineering rules honored
- No Docker socket / privileged
- No fake “compose executed” claims
- No silent in-memory DB substitution for required postgres/mysql
- Existing Create/Improve/Upgrade/Publish paths untouched
- Prior v1.24.10 quality fixes retained (clean idea, abort, watch guard, template safety)

## Product goals
Unchanged: lean international app, multi-language, chat in user language, useful AI apps.
