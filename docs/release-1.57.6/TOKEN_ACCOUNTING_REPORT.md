# Token Accounting Report (P1)

## Implementation
- `src/ai/usage-context.js` — AsyncLocalStorage mission/job/project binding
- `AIGateway.record` — requestId idempotency, usageSource, mission bump via accountedRequestIds
- `AIGateway.setMissionStore` — wired from server after PanelService
- Dispatcher — runWithUsageContext around job poll; stronger reconcile (project window + missionId-tagged rows)
- Existing `MissionStore.recordJobAiUsage` jobId idempotency retained

## Historical gap
SUM(ai_requests)=1,118,088 vs mission.usage≈310k — explained by missing mission rollup + project_id null/window mismatch.

## Forward-looking
New calls with mission context should keep ledgers aligned. Historical rows not rewritten.

## Tests
p1-token-ledger.test.js PASS
