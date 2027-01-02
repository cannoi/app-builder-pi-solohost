# Unified Agent Loop — P1/P2 Contract (v1.59.1 baseline)

## Scope
This checkpoint strengthens the existing `runUnifiedAgentTask()` runtime. It does not replace the legacy native executor or migrate Panel's planning source of truth yet.

## Public contract
`runUnifiedAgentTask({ mode, request, project, projects, constraints, priorPlan, evidence, handlers, ... })`

Required stages are exported as `REQUIRED_STAGES_BY_MODE`:
- CREATE: REQUEST_UNDERSTANDING, TASK_PLANNING, CODE_EXECUTION, VERIFICATION, COMPLETION.
- DEBUG: REQUEST_UNDERSTANDING, PROJECT_DISCOVERY, TASK_PLANNING, CODE_EXECUTION, VERIFICATION, COMPLETION.
- IMPROVE / UPGRADE: same as DEBUG.
- FEEDBACK_REASONING is conditionally required after failed or unverified VERIFICATION.

Missing CODE_EXECUTION / VERIFICATION handlers do not produce successful skips. They return a failed or explicit UNVERIFIED outcome with `MISSING_STAGE_HANDLER`.

## P2 default stage behavior in this checkpoint
- REQUEST_UNDERSTANDING: captures the structured mode and request in TaskContext.
- PROJECT_DISCOVERY: bounded file inventory, route declaration scan, upload surface scan, package-file digest; evidence is stored in TaskContext.
- ARCHITECTURE_UNDERSTANDING: bounded summary from discovery; skips only when no existing project surface is present.
- TASK_PLANNING: accepts `priorPlan` (array or `{tasks}`), preserves task data and supplies machine-readable `checks[]` when absent; otherwise creates a minimal bounded plan.
- TOOL_SELECTION: emits the current mode/plan capability envelope. It is not yet wired to a granular tool allowlist.
- CODE_EXECUTION: remains delegated to the existing native/pipeline executor for migration safety.
- VERIFICATION: requires explicit PASS evidence (`verified`, PASS verdict/status, passed flag, passing checks, or evidence IDs). Missing evidence is NOT_TESTED, never PASS.
- FEEDBACK_REASONING: caller-supplied handler is required after verification failure; absent handler returns UNVERIFIED.
- COMPLETION: default gate only reports PASS when verification evidence passes.

## Remaining migration work
- P3: migrate the legacy job handler internals out of the CODE_EXECUTION envelope one caller at a time; add live preview/HTTP/command checks and route execution through stage-selected tools.
- P4: move Panel checklist/plan source of truth to unified checkpoint/events; keep Panel's UX, approval, and persistence.
- `runNativeAgentSession`, `runAgentCreate/Edit/Repair`, PanelPlanner, and the existing pipeline remain in place until their replacements are tested.

## Verification limits
This checkpoint has focused runtime contract tests and static source checks. Full npm test/lint could not be completed because `npm ci` timed out and `acorn` was unavailable in the environment. Real AI-provider, browser preview, Windows, Raspberry Pi, and SoloHost tests are NOT_TESTED.
