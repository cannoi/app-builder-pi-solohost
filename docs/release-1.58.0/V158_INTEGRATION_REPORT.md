# v1.58.0 Integration Report

## Phase 1 — Verify release
- SHA256 of v1.57.6 ZIP: **MATCH** `4b33c1fc…f0e`
- P0/P1 code markers present in task-sandbox, manager, retry-policy, hub, gateway, usage-context, dispatcher, server
- Re-ran unit suite: **35/35 PASS** (expanded from 23)

## Phase 2 — Real Builder integration
- **NOT_TESTED** end-to-end CREATE→PROMOTE on full host
- Reason: full source+deps extract/bootstrap repeatedly hit environment timeouts (28MB zip, node_modules/projects I/O); no paid API keys used
- Isolated coffee preview from prior phase remains the only live HTTP evidence (PASS)

## Phase 3 — Token accounting validation
- Expanded deterministic ledger tests: multi-request, multi-mission, null usage, context leak, crash/resume idempotency → **PASS**
- Production wire from v1.57.6 retained (usage-context, setMissionStore, accountedRequestIds)
- Live dual-write measurement vs factory.db: **NOT_TESTED**

## Phase 4 — Product acceptance
- New SSOT: `src/projects/acceptance-status.js` + tests
- PRODUCT_ACCEPTED never from template-only or partial promote

## Phase 5 — Performance
- No new orchestrator
- Inferred savings from non-recoverable promote-discard + AUTH sticky (code-level; not measured live)

## Phase 6 — Full regression
- Focused unit: 35 PASS
- `npm test` / `npm ci` full monorepo: **NOT_TESTED**
