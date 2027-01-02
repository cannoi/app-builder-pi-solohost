# Unified Agent Loop — P0 Call-Graph Audit

**Audited baseline:** `app-builder-pi-solohost-v1_59_1-stability-upgraded.zip` (package version 1.59.1)
**Scope:** read-first source audit only. No production source files were changed in this P0 checkpoint.

## Executive finding

`runUnifiedAgentTask()` is already a wrapper around several job entry points, but it is not yet the single source of execution planning or a guaranteed end-to-end stage implementation. The current wrapper delegates the entire legacy job handler to `CODE_EXECUTION`; discovery, planning, verification, and feedback are mostly not supplied as independent stage handlers. As a result, the loop can record skipped stages while legacy code continues to perform planning/execution/verification internally.

## Current main path

### Panel planning

`src/panel/service.js` calls `this.planner.createPlan(...)` (`PanelPlanner.createPlan` in `src/panel/planner.js`). The planner performs its own AI plan creation/critique/schema validation and returns mission tasks. This happens before the job runtime is entered. The plan is then persisted/approved and dispatched as mission tasks.

### Job entry facade

`src/jobs/pipeline.js:withUnifiedJobRuntime()` calls `runUnifiedAgentTask()` and wraps the complete legacy job handler in one `CODE_EXECUTION` handler. This wrapper is applied to:

- `project_diagnose` — DEBUG
- `upgrade_inspect`, `upgrade_request`, `upgrade_resume`, `upgrade_apply` — UPGRADE
- `create_app`, `continue_build` — CREATE
- `improve`, `apply_patch` — IMPROVE
- `mission_task` — DEBUG or IMPROVE depending on builderMode

This is meaningful coverage, but not full unification: the loop is a job envelope around the old workflow rather than the owner of all mission stages.

### Inner native execution paths

`src/agent/agent-create.js` directly calls `runNativeAgentSession()` from:

- `runAgentCreate()`
- `runAgentEdit()`
- `runAgentRepair()`
- `runAgentReview()` (reviewer session and then repair pass)

`src/jobs/pipeline.js` also directly calls `runNativeAgentSession()` in planning/QA/repair-specific sections and calls `runAgentEdit`, `runAgentRepair`, and `generateCode` at multiple locations. These calls are normally nested inside a wrapped job handler, but they are not individually governed by the unified stage contract.

Other direct native callers include `src/diagnose/project.js` and `src/agent/subagents.js`; they are supporting diagnosis/review helpers rather than the primary user mission facade, but must be classified during later migration.

## Unified runtime stage audit

`src/agent/unified-runtime.js` defines these nine stages:

1. REQUEST_UNDERSTANDING
2. PROJECT_DISCOVERY
3. ARCHITECTURE_UNDERSTANDING
4. TASK_PLANNING
5. TOOL_SELECTION
6. CODE_EXECUTION
7. VERIFICATION
8. FEEDBACK_REASONING
9. COMPLETION

Current behavior is conditional on supplied handlers:

| Stage | Current implementation | Gap |
|---|---|---|
| REQUEST_UNDERSTANDING | Handler optional | `no_handler` is recorded as successful skip |
| PROJECT_DISCOVERY | Handler optional | No guaranteed filesystem/API/package discovery |
| ARCHITECTURE_UNDERSTANDING | Handler optional | No guaranteed architecture evidence |
| TASK_PLANNING | Handler optional; reuses checkpoint plan on resume | No handler means skip; resume reuses plan without evidence-sensitive replan |
| TOOL_SELECTION | Handler optional | Can be skipped; native tool loop may choose tools internally |
| CODE_EXECUTION | Handler optional | Can be skipped; in pipeline wrapper this runs the entire legacy job handler |
| VERIFICATION | Handler optional; may skip when evidence deemed sufficient | `no_handler` is a successful skip; legacy wrapper adapts inline results rather than always running a live check |
| FEEDBACK_REASONING | Handler optional | Missing handler can end loop even after verification failure; no mandatory reasoning checkpoint |
| COMPLETION | Handler optional | Missing handler is recorded as skipped; completion semantics depend on prior loop status |

`runUnifiedAgentTask()` does contain checkpointing, stage events, abort handling, bounded feedback rounds, and verification evidence tracking. These should be retained and strengthened, not replaced.

## Paths that still perform planning outside the loop

- `src/panel/service.js` → `this.planner.createPlan(...)`
- `src/panel/planner.js` → AI planning, critic pass, `validatePlanSchema`, `buildPlanSpec`
- Pipeline sections that construct or enrich plans (`localPlan`, `enrichPlan`, `generateProjectTestPlan`, `generateCode`) remain part of the legacy execution flow.

Panel's user-facing approval/persistence role is valid; the execution plan's source of truth should move to the loop checkpoint in a later phase.

## Target path

`Panel/UI goal + constraints + user approval policy`
→ `runUnifiedAgentTask({ mode, request, project, constraints, priorPlan, evidence })`
→ REQUEST_UNDERSTANDING
→ real PROJECT_DISCOVERY / ARCHITECTURE_UNDERSTANDING evidence
→ TASK_PLANNING with measurable checks
→ TOOL_SELECTION
→ CODE_EXECUTION
→ VERIFICATION using command/preview/HTTP/log evidence
→ mandatory FEEDBACK_REASONING on failure
→ bounded patch or narrow replan
→ COMPLETION with PASS or explicit UNVERIFIED outcome
→ existing sandbox Verify-then-Promote policy.

Pipeline should become a lifecycle/persistence/sandbox/preview host around this facade, not a second planner or repair brain.

## Recommended migration order (no broad rewrite)

1. P1: strengthen a single facade contract and add caller coverage tests. Preserve existing user approval and mission persistence.
2. P2: add real default stage handlers (discovery, architecture, planning checks, verification, feedback). Make missing required handlers fail closed or return explicit UNVERIFIED, not successful skip.
3. P3: move one caller at a time (CREATE, then mission_task/repair, then IMPROVE/UPGRADE) and remove duplicate execution paths only after regression evidence.
4. P4: have Panel render the loop's plan/checkpoint/events while retaining its UX and language behavior.

Do not delete the existing pipeline/native agent code before each caller has a tested replacement. Do not infer repair class from user-language regex; use structured mode, actual diagnostics and verification evidence.

## P0 completion status

- **DONE:** source-level caller map and stage behavior inventory.
- **DONE:** current-vs-target architecture documented.
- **DONE:** migration sequence and risks documented.
- **DONE:** 14 locale JSON files preserved in the audited source.
- **DONE:** syntax checks for `unified-runtime.js`, `jobs/pipeline.js`, `panel/service.js`, and `panel/planner.js` passed; ZIP integrity check passed.
- **NOT DONE:** P1–P4 implementation. No production code was changed in this P0 audit, by design, because the requested process explicitly requires a read-first map before major changes.
- **NOT TESTED:** full `npm test`, runtime AI-provider calls, live preview/HTTP scenario, Windows/Pi/SoloHost deployment. P0 was a static source audit.
