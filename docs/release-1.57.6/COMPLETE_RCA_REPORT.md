# Complete RCA Report (v1.57.6)

## Verified root causes
1. Partial promote required rare flags → valid diffs discarded → promote-discard retry loops.
2. Project FAILED while mission still running (no active-work guard / stale awareness).
3. AUTH payment-card failures retried like transient errors.
4. Token gap: ai_requests written without consistent missionId rollup; reconcile depended on project_id windows only.

## Fixes applied
See P0_CLOSURE_REPORT.md and TOKEN_ACCOUNTING_REPORT.md.
