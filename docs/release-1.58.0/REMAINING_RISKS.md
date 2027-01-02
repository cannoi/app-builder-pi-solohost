# Remaining Risks

1. Full host E2E promote unproven in this CI-like environment
2. Dual accounting (request bump + job bump) can double-count if both fire for same work — callers must use one path or reconcile via max/request-sum
3. UI may still show success copy offline of acceptance-status in some paths
4. Monorepo npm test not executed here
