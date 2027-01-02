# Upgrade Report — App Builder for Pi SoloHost v1.29.0

**Date:** 2026-12-15  
**Base:** v1.28.0  
**Mission:** Unified Autonomous AI Coding Agent (continued)

## Implemented in 1.29.0

### 1. Completion Contract on mission finalize (P4)
- `PanelDispatcher.#finalizeIfComplete` now runs `buildCompletionVerdict` when `AGENT_RUNTIME=unified`.
- Collects evidence from task checks, cheapGate, browser probe, quality report, diffs.
- Can set status `completed_unverified` when all tasks passed but **no verification evidence** exists (no silent false success).
- Acceptance snapshot stores `completionVerdict` for UI/audit.

### 2. waiting_provider signal (P0/P6 prep)
- On `provider_paused`, mission usage records `waitingProvider`, `waitingProviderCode`, `waitingProviderUntil`.
- Emits explicit `waiting_provider` event alongside `provider_paused` for cleaner UX wiring.

### 3. Safer edit primitive (P3 foundation)
- New `src/agent/apply-edit.js`:
  - `applyEdits()` — search/replace preferred over full-file rewrite; path safety; protected `.env` / `node_modules`.
  - `preferSearchReplace()` — converts full rewrites into minimal search/replace when possible.
- Ready for Action Loop integration; existing `applySafeAiPatch` unchanged for compatibility.

### 4. Parallel scheduler foundation (P5 prep)
- New `src/agent/scheduler.js`:
  - `planWaves()` — dependency-aware waves + conflict graph (`writes ∩ (reads∪writes)`).
  - `inferReadsWrites()` — heuristic from task targets/title.
- `MissionStore` task materialization now stamps `spec.reads` / `spec.writes` (non-breaking).
- **Execution still sequential** (one job at a time); waves are planning-only until AT-05b lands.

### 5. Prior stack retained
- ProjectModel + Understanding Gate + Governor + Cheap Gate + `AGENT_RUNTIME` switch (v1.27–1.28).
- Blueprint Drift Guard.
- Default runtime **legacy** — production behaviour unchanged until flag is set.

## Verification
- `node --check`: dispatcher, missions, apply-edit, scheduler — PASS.
- Scheduler unit smoke: parallel-ready tasks form 2 waves; conflicts detected — PASS.
- apply-edit preferSearchReplace heuristic — PASS.

## Not completed
| Item | Status |
|------|--------|
| Execute waves in parallel with file leases + 3-way merge | Planning only |
| Full Action Loop (`run_command` + Exec Policy ≥25 payloads) | apply_edit ready; not wired as primary path |
| Disable per-task full_verify; only plan-end suite | Partial (cheap gate only) |
| i18n strings for waiting_provider / completed_unverified | Events exist; UI copy not fully localized |
| AT-01…AT-16 automated evidence packs | Not run in this environment |

## Try
```bash
AGENT_RUNTIME=unified node src/server.js
```

## Files
- **New:** `src/agent/apply-edit.js`, `src/agent/scheduler.js`
- **Updated:** `src/panel/dispatcher.js`, `src/panel/missions.js`
- `package.json` 1.29.0 · this report · CHANGELOG
