# Token Accounting Validation

## Covered by deterministic tests
- Multi-request / multi-mission
- Duplicate requestId
- Null provider usage (no invention)
- Context isolation
- Resume idempotency via accountedRequestIds

## Not covered
- Streaming chunk aggregation live
- Tool-call token fields from real providers
- Post-restart DB reconciliation against production factory.db
- UI → request drill-down

**P1 not fully closed** without live request/mission SUM equality on a running host.
