# Upgrade Report — App Builder for Pi SoloHost v1.31.0

**Date:** 2026-12-15  
**Base:** v1.30.0  
**Focus:** Production stability — parallel jobs, real AI Action Loop, Exec Policy corpus, reliability

## Default
`AGENT_RUNTIME=unified` (unchanged). Rollback: `AGENT_RUNTIME=legacy`.  
Parallel slots: `AGENT_MAX_PARALLEL` (default 2), disable multi-slot busy logic with `AGENT_PARALLEL=0`.

## 1. Parallel Execution (real)
- `JobQueue.maxParallelFor` / `countActiveForProject` / `isAtParallelCapacity`
- `isProjectBusy` = at capacity (not “any job”) when `AGENT_PARALLEL≠0`
- Dispatcher `#kickParallelWave`: starts additional non-conflicting ready tasks while slots free
- File leases still serialize writers; conflicts → sequential
- 3-way merge helper unchanged for promotion conflicts

## 2. Real AI Action Loop (no silent missing-callback skip)
- Unified improve **always** builds `actionLoopModel` from live `requestImprovePatch` + AI gateway
- Maps `files[]` / `edits[]` → `apply_edit` + `syntax_check`
- Provider fatal codes (`AI_QUOTA`, `AI_RATE_LIMIT`, `AI_AUTH`, `AI_NO_KEY`) return failed (no fake success)
- Empty write → continue standard improve (explicit event `action_loop_empty`), not hidden failure
- `forceLegacyImprove: true` opt-out only

## 3. Exec Policy corpus
- `tests/acceptance/exec-policy-25.test.js`: **34 deny payloads** + named resolve + empty/unknown
- All against real `validateCommand` / `resolveNamedCommand` (not mocks)

## 4. Acceptance / reliability tests run here
| Suite | Result |
|-------|--------|
| exec-policy-25 | PASS (34 denials) |
| reliability-parallel | PASS (capacity, leases, merge, waves, governor) |
| unified-agent-at | PASS (14) |
| **Total** | **23/23 PASS** |

### Not run in this environment (honest)
- Live AI provider end-to-end mission CREATE/BUILD/IMPROVE/UPGRADE
- Chromium / Playwright UI interaction & preview screenshots
- Full AT-01…AT-16 evidence folders with real network AI

Those require configured provider keys + browser binary on the host. Code paths are wired; offline gates and policy tests are green.

## 5. Reliability behaviours covered in code + tests
- Quota / repeat fingerprint → Governor stop (no infinite retry)
- Parallel capacity accounting
- Lease block + release
- Merge conflict detection
- Action loop provider errors surface as failed results

## Residual risks
1. Parallel secondary `runNextTask` is fire-and-forget; extreme race on shared mission status still possible under high load — leases mitigate file corruption.
2. Live AI quality of Action Loop depends on model returning `edits[]`/`files[]`; poor models may take empty-write fallthrough more often.
3. Browser E2E not certified in this session.

## Files touched
- `src/jobs/queue.js` — parallel capacity
- `src/panel/dispatcher.js` — `#kickParallelWave`, capacity busy messaging
- `src/jobs/pipeline.js` — real AI Action Loop default for unified
- `tests/acceptance/exec-policy-25.test.js`, `reliability-parallel.test.js`
- Version **1.31.0**
