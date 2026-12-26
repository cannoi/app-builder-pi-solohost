# UPGRADE_REPORT v1.51.5 — Strong-Model Repair Escalation

## Architecture before
- `selectEscalationTier` defaulted `modelTier='A'`; dispatcher never passed real tier → weak models misclassified.
- Weak models at attempt≥2 went straight to L3 stop without strong tool-calling.
- Micro-fix kept `lockModel: true` and targets limited to predicted paths.

## Architecture after
- Dispatcher resolves model tier via `modelTier()` and passes it into `selectEscalationTier`.
- Weak / repeated failures → L2 with `preferStrongModel`, `lockModel:false`, `expandWorkspace:true`, path `agent-tool-calling`.
- Micro-fix scope `allowedPaths: ['**/*']` (secrets still forbidden).
- `runAgentRepair` + native tool loop pass `preferredTier: 'strong'`.
- Job payload carries preferredTier / expandWorkspace for mission tasks.

## Files changed
- src/panel/engine-router.js
- src/panel/dispatcher.js
- src/agent/native-tool-loop.js
- src/agent/execute-bridge.js
- src/agent/agent-create.js
- tests/v1515-strong-repair-escalation.test.js

## Tests
- v1515 unit tests: ĐÃ CHẠY (PASS)
- Live provider tool-calling: NOT_TESTED (no API keys in sandbox)
- Full npm suite: NOT_TESTED

## Limits remaining
- Paid-model policy still respects user fallbackAuto / freeOnly hub rules.
- Snapshot/restore already in agent tools; not reworked.
