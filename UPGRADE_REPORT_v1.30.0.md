# Upgrade Report — App Builder for Pi SoloHost v1.30.0

**Date:** 2026-12-15  
**Mission:** Complete Unified Autonomous AI Coding Agent (P3→P6)  
**Base:** v1.29.0  

## Production default
`AGENT_RUNTIME` **defaults to `unified`**. Set `AGENT_RUNTIME=legacy` to roll back.

## Completed by phase

### P3 — Action Loop (real integration)
- New `src/agent/action-loop.js`: multi-step loop with `read_file`, `apply_edit`, `create_file`, `run_command` (Exec Policy named + validated argv), `syntax_check`.
- Integrates existing `engineering/executor/policy.js` + `exec.js` — no Docker socket, no sudo, no `node -e`.
- Wired into `improveProjectInner` when runtime is `unified` and `opts.actionLoopModel` is provided; otherwise falls back to legacy improve (safe).
- `apply-edit.js` search/replace preferred over full-file rewrite.

### P4 — Verification
- `runFullPlanVerify()` — cheap gate + static + node tests + completion verdict.
- Mission `#finalizeIfComplete` attaches `completionVerdict`; can set `completed_unverified`.
- Cheap gate after every safe patch (unified/shadow).

### P5 — Scheduler / leases / merge
- `planWaves()` + task `reads`/`writes` stamping (missions).
- `file-lease.js`: acquire/release/heartbeat; **3-way merge** helper.
- Dispatcher acquires write leases before enqueue; releases after job settles; logs wave plan events.
- **Parallel job execution** still limited by one-active-job-per-project queue; conflict prevention is active via leases + wave planning.

### P6 — UX / i18n
- New keys on all **14 locales** (both `src/i18n/messages` and `public/locales`):
  - `agent.waiting_provider`, `agent.retry_now`, `agent.change_provider`, `agent.resume_when_ready`
  - `agent.completed_unverified`, `agent.understanding`, `agent.planning`, `agent.verifying`, …
  - `dispatcher.waiting_provider`, `dispatcher.completed_unverified`
- Provider pause records `waitingProvider` usage flags + events.

### Governor / Task Context
- Stop on repeated fingerprints, quota, budget.
- Understanding + governor events in Task Context.
- Nested improve depth guard retained.

## Tests run

| Suite | Result |
|-------|--------|
| `tests/acceptance/unified-agent-at.test.js` (14 cases: AT-01/03/05/05b/09/11/12, P3 edit, cheap gate, understanding) | **14/14 PASS** |
| `sim-harness/shadow-benchmark.mjs` (20 synthetic missions) | **PASS** (unifiedStops=8, falseSuccessBlocked=4, parallelWavesOk=4) |
| `node --check` on all new/changed agent + panel modules | **PASS** |

## Not fully completed / residual risk

| Item | Notes |
|------|-------|
| Live parallel Builder jobs (2 coding tasks writing at once) | Queue still serializes per project; leases prevent overlap; true multi-job parallel needs JobQueue multi-slot work |
| AT-01…AT-16 with live AI + Chromium preview | Offline subset only; browser E2E not run in this environment |
| Wiring `actionLoopModel` from Panel AI every mission | Hook is ready; callers can pass model callback; default improve still uses proven one-shot path when callback absent |
| Exec Policy payload corpus ≥25 automated cases | AT-09 covers critical denials; expand list in follow-up |
| Full i18n review for RTL layout of new buttons | Keys present for `ar`; UI button wiring is via existing meta.options patterns |

## Rollback
```bash
AGENT_RUNTIME=legacy node src/server.js
```

## Files (high level)
- **New:** `action-loop.js`, `file-lease.js`, extended `verification-orchestrator.js`, `tests/acceptance/unified-agent-at.test.js`, `sim-harness/shadow-benchmark.mjs`
- **Updated:** `pipeline.js`, `dispatcher.js`, `missions.js`, `runtime-mode.js` (default unified), 28 locale files
- Version **1.30.0**
