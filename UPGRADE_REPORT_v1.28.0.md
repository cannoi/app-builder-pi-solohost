# Upgrade Report — App Builder for Pi SoloHost v1.28.0

**Mission:** UPGRADE AUTONOMOUS AI CODING AGENT  
**Date:** 2026-12-15  
**Base:** v1.27.0 (ProjectModel foundation)

## Goals retained
International lean app · 14-locale i18n · chat replies in the user's language · useful AI for ordinary users.  
No Docker socket, no privileged mode, no expansion of host privileges.

## Architecture direction (this release)

```
Request → Task Context → ProjectModel (understand)
       → Governor (decide: research | act | verify | stop | wait_provider)
       → Action (existing improve / applySafeAiPatch path)
       → Cheap Gate (syntax/JSON only mid-plan)
       → [plan end] Completion Contract (evidence required)
```

Runtime switch: `AGENT_RUNTIME=legacy|shadow|unified` (default **legacy**).

| Mode | Behaviour |
|------|-----------|
| legacy | Unchanged sequential Panel+Builder path |
| shadow | Builds ProjectModel, runs Understanding Gate + Governor, logs decisions; still applies writes via legacy path |
| unified | Governor can stop early (quota / no-progress / budget); Understanding events recorded; cheap gate after patches; completion requires evidence |

## Implemented

### 1. Unified workflow foundation
- `src/agent/runtime-mode.js` — safe rollout flag and feature flags.
- `src/agent/governor.js` — deterministic decisions: research / act / verify / repair / wait_provider / stop_budget / stop_no_progress / change_strategy / complete.
- Wired into `improveProjectInner` (`src/jobs/pipeline.js`): loads ProjectModel, runs Understanding Gate, records Governor decision into Task Context events; in **unified** mode hard-stops on wait_provider / stop_budget / stop_no_progress.

### 2. Understanding before write (P1 progress)
- Reuses `src/agent/project-model.js` (v1.27).
- Understanding Gate coverage check before improve work when runtime is shadow/unified.
- Blueprint Drift Guard (v1.27) remains active.

### 3. Cheap Gate mid-plan (P4 start)
- `src/agent/verification-orchestrator.js` — `runCheapGate` (JSON + light brace balance on touched files only).
- Invoked after successful `applySafeAiPatch` when runtime is shadow/unified.
- `buildCompletionVerdict` enforces **no `completed` without evidence IDs**.

### 4. Task Context continuity
- Existing UPTC / task-context / checkpoints unchanged and still the persistence spine.
- New event types: `understanding`, `governor`, `cheap_gate`.

### 5. Constraints
- No rewrite of Panel dispatcher, providers, SoloHost, i18n, or sandbox worker.
- Parallel waves / file leases **not** enabled yet (`allowParallelWaves` flag reserved for unified only, default max parallel still 1 until P5).

## Verification
- `node --check` on: `runtime-mode.js`, `governor.js`, `verification-orchestrator.js`, `project-model.js`, `pipeline.js` — PASS.
- Module load smoke: runtime flags, governor research decision, completion verdict — PASS.
- Default runtime remains **legacy** → zero behaviour change for existing deployments until `AGENT_RUNTIME` is set.

## Not completed (honest)

| Item | Why |
|------|-----|
| Full multi-step parallel scheduler + file lease + 3-way merge (P5) | Requires deeper dispatcher/missions changes; risk of merge damage without AT-05b property tests |
| Full Action Loop with `apply_edit` / `run_command` + Exec Policy allowlist tests (≥25 payloads) | P3; existing path still one-shot `files[]` patches |
| Central full test suite only at plan end (disable per-task full_verify) | Needs verify-mode.js + mission dispatcher coordination |
| `waiting_provider` mission status UX strings in all 14 locales | P6 |
| Shadow comparison harness vs legacy outcomes over ≥20 missions | Needs extended sim-harness |
| E2E AT matrix AT-01…AT-16 with evidence folders | Environment limits (no full Chromium suite in this session) |

## How to try unified mode
```bash
AGENT_RUNTIME=shadow node src/server.js   # observe understanding/governor events
AGENT_RUNTIME=unified node src/server.js  # enable stop decisions + cheap gate
```

## Files touched
- **New:** `src/agent/runtime-mode.js`, `src/agent/governor.js`, `src/agent/verification-orchestrator.js`
- **Updated:** `src/jobs/pipeline.js` (imports + improveProjectInner + applySafeAiPatch)
- **Prior (1.27):** `src/agent/project-model.js`, `src/panel/service.js` Blueprint Drift Guard
- `package.json` → 1.28.0
- `UPGRADE_REPORT_v1.28.0.md`, `CHANGELOG.md`

## Recommended next increments
1. Property tests for Governor stop rules + sim quota scenarios under `AGENT_RUNTIME=unified`.
2. Wire `buildCompletionVerdict` into mission completion path (Panel evaluator).
3. P3: controlled `apply_edit` tool + Exec Policy allowlist.
4. P5: conflict graph + waves behind `allowParallelWaves`.
