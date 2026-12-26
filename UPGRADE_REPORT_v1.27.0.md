# Upgrade Report — App Builder for Pi SoloHost v1.27.0

**Date:** 2026-12-15  
**Base:** v1.26.5 (uploaded archive)  
**Plan reference:** Unified Autonomous AI Coding Agent + Acceptance Plan (HTML)

## Goal retained
International, lean App Builder + multi-language UI (14 locales) + chat replies in the user's language + useful AI for non-technical users. No change to SoloHost contract, Docker socket policy, or privileged mode.

## What was implemented in this release

### P0 — Foundation (plan priority)
1. **Blueprint Drift Guard** (`src/panel/service.js` + `src/agent/project-model.js`)
   - Before persisting a deterministic blueprint, build a lightweight ProjectModel and run `detectBlueprintDrift`.
   - If the blueprint demands API/CRUD but the real project has no server API routes (classic password-manager / SPA case), **do not write** `metadata/blueprint.json`.
   - Prevents the regression described in plan §3.2 / AT-03 where a generic goal such as "fix lỗi" poisoned the project with a tasks/CRUD blueprint and caused NativePreview Backend QA to fail.

2. **ProjectModel foundation** (new `src/agent/project-model.js`)
   - Static, zero-AI scan: file inventory, bounded import graph, route intel (reuses `engineering/intel/*`), deps, env keys, traits (`hasApiRoutes`, `likelySpaOnly`, …).
   - Cached under `metadata/project-model.json` keyed by `sourceHash`.
   - Exports `understandingGate()` (coverage ≥ 95% of affected + 1-hop, forbid write to unread files) and `detectBlueprintDrift()` ready for P1/P2 wiring.

3. **Quota / provider health**
   - Confirmed already present in v1.26.5 and left intact:
     - Unified classification: `QUOTA_EXHAUSTED` (402 / billing / no credits) vs `RATE_LIMIT` (429 with Retry-After).
     - `provider_paused` mission path in dispatcher + evaluator (no tight `evidence_refreshed` loop).
     - Idempotency guard already refuses to treat a settled `done` job as deduplicated while task is `ready`.
   - No further change required for the infinite-loop failure modes in plan §3.1; they are already closed.

4. **Package hygiene**
   - No user `projects/`, `data/`, or credential files were introduced.
   - Version set to **1.27.0**.

### Unchanged (intentionally)
- Multi-language / i18n 14 locales and language-following chat replies.
- SoloHost integration, Docker policy, sandbox worker (P3/P5 from 1.26.5 reports).
- Panel read-only tools, Builder one-shot improve path, Task Context / UPTC structures.
- All existing tests and sim-harness.

## What was NOT completed (honest gap vs full plan)

| Phase | Status | Notes |
|-------|--------|-------|
| P0 full AT matrix | Partial | AT-03 direction addressed by Drift Guard; full sim-harness re-run of Q1–Q4 and NativePreview on password-manager fixture not executed in this environment (no Chromium / full npm install). |
| P1 Understanding Gate enforcement | Foundation only | Module + gate function exist; not yet a hard pre-write gate inside Action Loop / Builder pipeline. |
| P2 Governor + Completion Contract | Not started | Task Context remains source of truth candidate; no new `agent/governor.js`. |
| P3 Action Loop (apply_edit, run_command with Exec Policy) | Not started | Still one-shot files[] patch model. |
| P4 Centralized Verification Orchestrator | Not started | Per-task verify profile still used. |
| P5 Parallel waves + file lease + 3-way merge | Not started | Sandbox remains single-task transactional. |
| P6 UX status language + AGENT_RUNTIME flag | Not started | No `AGENT_RUNTIME=legacy\|shadow\|unified` switch yet. |

## Verification performed
- `node --check` on new `project-model.js` and patched `service.js`: PASS.
- No other source files modified except version bump and the two files above.
- Product constraints preserved: no Docker socket, no privileged, i18n untouched.

## Recommended next steps (same plan order)
1. Wire `understandingGate` into the Builder improve path before the first `applySafeAiPatch`.
2. Introduce `AGENT_RUNTIME` flag and shadow mode.
3. Finish AT-01…AT-04 automated sim assertions.
4. Then P2 Governor → P3 Action Loop → P4 Verify → P5 Parallel.

## Files touched
- `package.json` — version 1.27.0
- `src/agent/project-model.js` — **new**
- `src/panel/service.js` — Blueprint Drift Guard + import
- `UPGRADE_REPORT_v1.27.0.md` — this file
