# Unified Agent Loop — P1→P4 Implementation Checkpoint

**Baseline:** `app-builder-pi-solohost-v1_59_1-unified-p0-audit.zip` (package version 1.59.1)
**Scope:** P1 facade contract and P2 stage behavior foundations. P3/P4 were not declared complete.

## Summary

The implementation strengthens the existing `runUnifiedAgentTask()`; it does not add a second loop, orchestrator, agent, or classifier. Native execution and the existing Panel planner/pipeline are retained for a safe incremental migration.

## P1 — Facade contract: DONE for the current job facade; Panel migration remains pending

- Extended `runUnifiedAgentTask()` arguments with `priorPlan`, `constraints`, and `evidence`.
- Exported `REQUIRED_STAGES_BY_MODE` and `CONDITIONAL_REQUIRED_STAGES`.
- CREATE requires REQUEST_UNDERSTANDING, TASK_PLANNING, CODE_EXECUTION, VERIFICATION, COMPLETION.
- DEBUG / IMPROVE / UPGRADE additionally require PROJECT_DISCOVERY.
- FEEDBACK_REASONING is conditionally required after failed or unverified verification.
- Missing CODE_EXECUTION / VERIFICATION does not become a successful skip. Missing handlers are surfaced as `MISSING_STAGE_HANDLER` and NOT_TESTED/UNVERIFIED outcomes.
- Pipeline wrapper now propagates the unified outcome to the job result. A legacy success cannot override missing or failed verification.
- Added static regression guard for primary job callers remaining wrapped by `withUnifiedJobRuntime`.

## P2 — Default stage behavior: PARTIAL

Implemented in `src/agent/unified-runtime.js`:
- REQUEST_UNDERSTANDING records mode and request in TaskContext.
- PROJECT_DISCOVERY inventories project files (bounded), scans route declarations and upload-related source surfaces, and records package-file digests into TaskContext evidence.
- ARCHITECTURE_UNDERSTANDING provides a bounded discovery-derived summary.
- TASK_PLANNING accepts prior plans as arrays or `{ tasks }`, preserves plan data, and supplies machine-readable checks when absent; otherwise it creates a minimal bounded plan.
- TOOL_SELECTION records a capability envelope. It is not yet a granular native-tool allowlist.
- CODE_EXECUTION still delegates to the existing native/pipeline executor inside the unified stage.
- VERIFICATION requires explicit passing evidence; no evidence becomes NOT_TESTED, not PASS.
- FEEDBACK_REASONING missing after failed/unverified verification becomes UNVERIFIED.
- COMPLETION's default gate only accepts explicit passing verification.

Not yet implemented in P2: direct default execution of preview/HTTP/command checks from `checks[]`; AI-backed narrow replanning based on changed discovery evidence; granular tool capability enforcement. These are not claimed as complete.

## P3 — Caller migration: NOT DONE

- Primary job registrations remain wrapped by `withUnifiedJobRuntime` (static regression test).
- The legacy job handler still executes as a unit within CODE_EXECUTION. `runNativeAgentSession`, `runAgentCreate/Edit/Repair`, and pipeline-internal planning/repair paths have not yet been split and migrated individually.
- Upgrade inspect/request/resume/apply and mission_task remain compatibility-wrapped, not fully stage-native.
- This preserves the no-big-bang rule, but does not yet meet the final single-source execution target.

## P4 — Panel SSOT: NOT DONE

- `src/panel/service.js` and `src/panel/planner.js` were not modified.
- PanelPlanner still creates plans before job runtime. The pipeline can pass `priorPlan`, `constraints`, and `evidence` from job payload into the unified runtime, but Panel is not yet sourcing its live checklist from unified checkpoints/events.
- User-language UX and locale files were left untouched.

## Changed files

1. `src/agent/unified-runtime.js`
2. `src/jobs/pipeline.js`
3. `tests/unified-agent-p1-contract.test.js` (new)
4. `UNIFIED_AGENT_P1_P2_CONTRACT.md` (new)
5. `UNIFIED_AGENT_P1_P4_IMPLEMENTATION_REPORT.md` (new)

No other production files were changed. Package version remains 1.59.1; no dependency or locale changes were made.

## Tests and checks

- New P1/P2 contract test: **PASS 4/4**.
  - Missing VERIFICATION cannot complete successfully.
  - Verification failure invokes FEEDBACK_REASONING; missing feedback is UNVERIFIED.
  - Primary job caller registrations remain wrapped by `withUnifiedJobRuntime`.
  - Default discovery captures route/package evidence and planning attaches measurable checks.
- `npm run build`: **PASS** (`node --check src/server.js`).
- `node --check` over all 369 JS files under `src` plus the new test: **PASS 369/369**.
- Locale JSON parse: **PASS 14/14**.
- ZIP CRC/integrity: **PASS** (see SHA-256 file).

## NOT_TESTED / environment limitations

- `npm ci --ignore-scripts --no-audit --no-fund` timed out; the environment did not have a complete `acorn` installation.
- `npm run lint` could not complete: its third test needs `acorn`, missing after the timed-out install. First two lint checks passed before dependency resolution failed.
- Existing `tests/unified-agent-v2.test.js`, full `npm test`, and `npm run test:engineering` could not run for the same missing dependency. No claim is made that baseline failure count did not increase.
- No live AI provider call, Windows PowerShell, Raspberry Pi, SoloHost deployment, browser preview, or real multipart HTTP scenario was run in this checkpoint.

## Next safe phase

Complete P2 by wiring plan checks to existing preview/command/HTTP tools and recording evidence, then add focused scenario tests. Only after that migrate CREATE callers individually for P3. P4 follows once caller checkpoints/events are stable. Do not delete the legacy executor or Panel planner before each migration has regression coverage.
