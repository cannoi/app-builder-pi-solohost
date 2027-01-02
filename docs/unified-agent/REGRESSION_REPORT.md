# Regression & Verification Report

## Build & Lint (`PASS`)

- `compile_applet` (`npm run build` / `node --check src/server.js`): **PASS**
- `lint_applet` (`node --test tests/no-undeclared-identifiers.test.js`): **PASS (3/3)**

## Targeted Phase A + Phase B + Core Contract Suites (`PASS`)

Command:
`node --test tests/unified-agent-core-phase-b.test.js tests/strict-tool-calling-core.test.js tests/unified-agent-capabilities.test.js tests/unified-agent-v2.test.js tests/upgrade-contract.test.js tests/upgrade-rules.test.js tests/upgrade-no-change.test.js tests/project-diagnoser.test.js tests/v1400-unified-agent-studio.test.js tests/release-hygiene.test.js`

- **Result**: **69 passed, 0 failed, 0 skipped**
  - `tests/unified-agent-core-phase-b.test.js`: 8/8 PASS (filesystem/snapshot tools, `install_dependency` spec guard, project intel + element tracer, real `node:sqlite` read-only DB probe, SSRF + browser auto-close cleanup, native `diagnoseProject`/`diagnoseUpgradeRequest`, HTTP `planOnly` + `selectedElement` + `ask`)
  - `tests/strict-tool-calling-core.test.js`: PASS
  - `tests/unified-agent-capabilities.test.js`: PASS
  - `tests/unified-agent-v2.test.js`: PASS (including `BROWSER_TOOL_NAMES.length === 12` in `src/qa/browser/session.js`)
  - `tests/upgrade-contract.test.js`, `tests/upgrade-rules.test.js`, `tests/upgrade-no-change.test.js`: PASS
  - `tests/project-diagnoser.test.js`, `tests/v1400-unified-agent-studio.test.js`, `tests/release-hygiene.test.js`: PASS

## Pipeline & Locale Subset (`PASS`)

Command:
`node --test tests/agent-loop.test.js tests/agent-orchestrator-and-optimizations.test.js tests/improve-ai-cycle.test.js tests/chat-workplan-truth.test.js tests/language-parity.test.js tests/outcomes-schema-path.test.js`

- **Result**: **13 passed, 0 failed, 1 skipped** (`bobashop` / `shop-sales-mini` external project fixtures not present)

## Full Workspace Suite Snapshot

Command:
`node --test --test-concurrency=4 tests/*.test.js`

- **Result**: **1,159 tests — 1,123 passed, 4 skipped, 32 failed** (pre-existing baseline failures in environment/LAN-HTTP SSRF fixtures such as `custom-provider-auto.test.js` and legacy settings tab markup check in `hub.test.js`, unchanged by Phase B edits).

## Live Playwright Desktop + Mobile Check (`PASS`)

- Endpoint: `http://127.0.0.1:3000/health` → HTTP `200` (`version: 1.40.0`, `engine: native-preview`)
- Desktop `1440×900`: `#templatesBtn` = `TEMP OFF` (`aria-pressed="false"`), `#planModeBtn` toggles `"false"` → `"true"`, `#previewPane` visible (`781px`), `#previewInspectBtn` present, `0` console/page errors, no horizontal overflow.
- Mobile `390×844`: `#previewPane` hidden (`display: none`, width `0`), `0` console/page errors, no horizontal overflow.
