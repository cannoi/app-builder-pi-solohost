# Module Dependency Map — Unified Engineering Agent (`v1.37.0`)

## 1. Core Dependency Graph (Authoritative Layers)

```text
src/server.js
 ├── src/jobs/pipeline.js
 │    ├── src/agent/unified-runtime.js        [NEW — 9-stage canonical runtime]
 │    │    ├── src/agent/task-context.js      [UPGRADED — ALS + checkpoint]
 │    │    ├── src/agent/uptc.js              [UPGRADED — mission/task bridge]
 │    │    ├── src/agent/scheduler.js         [UPGRADED — depends_on + glob conflict]
 │    │    ├── src/agent/file-lease.js        [UPGRADED — glob/prefix + namespace]
 │    │    └── src/agent/budget-planner.js    [NEW — adaptive execution budget]
 │    ├── src/agent/project-model.js          [UPGRADED — v2 intelligence & impact]
 │    │    └── src/engineering/intel/{fingerprint,routes,deps,env}.js
 │    ├── src/agent/action-loop.js            [UPGRADED — delete, db/api, scope, browser_*]
 │    │    ├── src/agent/apply-edit.js
 │    │    ├── src/agent/governor.js
 │    │    ├── src/agent/verification-orchestrator.js [FIXED — acorn, no fake PASS]
 │    │    ├── src/agent/scope-guard.js       [UPGRADED — proposeAndApplyScopeExpansion]
 │    │    ├── src/panel/scope.js
 │    │    ├── src/runtime/app-data-inspector.js
 │    │    ├── src/qa/browser/session.js      [NEW — 12 interactive Playwright tools]
 │    │    └── src/engineering/executor/{policy,exec}.js
 │    ├── src/qa/orchestrator.js              [FIXED — projectModel.routes object check]
 │    ├── src/qa/repair-controller.js         [UPGRADED — REPAIR_STRATEGIES + planRepairStrategy]
 │    ├── src/qa/evidence.js                  [UPGRADED — TaskEvidenceRecord + CompletionGate]
 │    ├── src/qa/user-journey.js              [NEW — multi-layer UI/API/DB journey runner]
 │    └── src/upe/* & src/upgrade/*           [PRESERVED — wrapped via adapters]
 ├── src/panel/service.js & src/panel/dispatcher.js
 │    ├── src/panel/tools.js                  [UPGRADED — 12 interactive browser_* tools]
 │    ├── src/panel/tool-schemas.js           [UPGRADED — 12 browser_* schemas]
 │    ├── src/panel/prompts.js                [UPGRADED — documents browser_* session tools]
 │    ├── src/panel/missions.js               [FIXED — depends_on alias normalization]
 │    ├── src/panel/budget.js                 [UPGRADED — delegates adaptive helper]
 │    └── src/panel/scope.js                  [PRESERVED — reused by scope-guard & action-loop]
 └── src/qa/browser/session.js + engine.js    [shutdown hook: closeAllBrowserSessions + closeSharedBrowser]
```

## 2. Browser QA Subsystem Coupling

```text
src/qa/browser/session.js (12 interactive session tools)
 ├── acquires/releases shared Chromium via src/qa/browser/engine.js
 │    └── singleton pool (max 1 Chromium per worker, idle close, resolveChromiumExecutable)
 ├── telemetry via src/qa/browser/capabilities/telemetry.js (attachTelemetryCollectors)
 ├── layout metrics via src/qa/browser/capabilities/layout.js
 ├── secret-guarded screenshots via src/qa/browser/capabilities/screenshot.js
 ├── destructive-action guard via src/qa/browser/capabilities/safety.js
 ├── natural-language assertions via src/qa/browser/capabilities/planner-adapter.js
 ├── structured evidence checks via src/qa/evidence.js (classifyIssueSeverity, createEvidenceCheck)
 └── records evidence into active task via src/agent/task-context.js (updateTaskProgress)
```

## 3. Existing Caller Contracts Preserved (Zero Breaking Exports)

| Module | Key Callers | Preserved Exports |
|---|---|---|
| `src/agent/project-model.js` | `pipeline.js`, `panel/service.js`, `tests/acceptance/unified-agent-at.test.js` | `buildProjectModel`, `understandingGate`, `detectBlueprintDrift` (+ new `refreshProjectModel`, `isProjectModelStale`, `analyzeImpact`, `loadTsPathAliases`) |
| `src/agent/task-context.js` | `pipeline.js`, `uptc.js`, `ai/client.js`, `panel/*`, `qa/browser/session.js` | `emptyTaskContext`, `createTaskContext`, `getActiveTaskContext`, `runWithTaskContext`, `enterTaskContext`, `appendTaskEvent`, `updateTaskProgress`, `compactTaskContext`, `buildTaskContextBlock`, `saveTaskCheckpoint`, `loadTaskCheckpoint`, `closeTaskContext`, `applyTaskContextToSystem` |
| `src/agent/task-contract.js` | `uptc.js`, `pipeline.js`, `tests/*` | `CONTRACT_VERSION`, `computePlanHash`, `buildTaskContract`, `validateTaskContract`, `legacyContractAdapter`, `validateBuilderResponse`, `taskIdempotencyKey` (+ new `applyScopeExpansionToContract`) |
| `src/agent/scope-guard.js` | `upgrade/*`, `tests/*` | `PHASE`, `assertPhaseAllows`, `isUpgradeOrigin`, `guardBuildOperation` (+ new `proposeAndApplyScopeExpansion`) |
| `src/agent/file-lease.js` | `panel/dispatcher.js`, `tests/acceptance/*` | `acquireLeases`, `heartbeatLeases`, `releaseLeases`, `heldBy`, `merge3Way`, `resetAllLeases` |
| `src/agent/scheduler.js` | `panel/dispatcher.js`, `panel/missions.js`, `tests/acceptance/*` | `planWaves`, `inferReadsWrites` |
| `src/agent/action-loop.js` | `pipeline.js`, `tests/*` | `runActionLoop` |
| `src/agent/verification-orchestrator.js` | `pipeline.js`, `action-loop.js`, `tests/acceptance/*` | `runCheapGate`, `buildCompletionVerdict`, `runFullPlanVerify` |
| `src/qa/evidence.js` | `qa/orchestrator.js`, `qa/repair-controller.js`, `qa/browser/engine.js`, `pipeline.js`, `tests/qa-*.test.js` | All existing constants/functions (`VERDICTS` unchanged in base enum or safely extended without breaking tests) + new `createTaskEvidenceRecord`, `evaluateCompletionGate`, `TASK_GATE_STATUSES` |
| `src/qa/repair-controller.js` | `pipeline.js`, `browser-repair-loop.js`, `tests/qa-*.test.js` | `DEFAULT_REPAIR_BUDGET`, `createTaskBudget`, `canAttemptRepair`, `buildCompactRepairContext`, `inspectRepairDiffGuard`, `decideRollback` (+ new `REPAIR_STRATEGIES`, `planRepairStrategy`) |
