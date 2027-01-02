# AI Panel Repeat Failure Analysis Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Analyze one repeated failure deeply, persist that diagnosis across Plan revisions, and stop an unchanged loop without another evaluator or equivalent replan call.

**Architecture:** Extend the existing mission usage metadata with a bounded incident ledger keyed by task-independent failure and evidence fingerprints. The evaluator keeps the first-failure path, uses a distinct deep prompt on occurrence two, and returns a deterministic stop for a previously analyzed unchanged incident. Dispatcher records incidents and avoids replanning when the evaluator signals the stop. DARE is only invoked when a safe deterministic match can be verified and rolled back through existing APIs; otherwise the incident receives one targeted AI repair attempt.

**Tech Stack:** Node.js ES modules, built-in `node:test`, existing mission SQLite/JSON metadata and PanelEvaluator/Dispatcher.

**Spec:** `docs/superpowers/specs/2026-12-06-panel-repeat-failure-deep-analysis.md`

## Global Constraints

- Preserve the existing max attempts, replans, tasks, time, and AI-call budgets.
- Preserve English and Vietnamese language behavior.
- Keep credential, provider, network, preview-host, and GHCR failures out of source repair.
- Bound and redact persistent incident evidence; tolerate existing missions with no incident metadata.
- Keep unrelated app features and the existing AI-key/manual-model fixes intact.

## Review Focus

- Different task IDs with the same underlying failure must map to one incident; test cross-plan stable fingerprinting.
- Changed evidence/source epoch must permit one new analysis; test epoch key distinction.
- Provider quota/network errors must not route to source repair; test layer classification.
- Old mission records without incidents must preserve current behavior; test default hydration.
- A repeated incident must not also trigger generic evaluation or replan; test call counts and dispatcher outcome.

---

### Task 1: Durable incident identity and mission state

**Files:**
- Modify: `src/panel/budget.js`
- Modify: `src/panel/missions.js`
- Test: `tests/panel-budget.test.js`
- Test: `tests/panel-missions-store.test.js`

**Interfaces:**
- Produce `computeFailureIncidentKey({ errors, filesChanged, evidence = '' })`, independent of task ID/title.
- Persist bounded `usage.failureIncidents` entries with key, evidence hash, occurrence count, analysis state, diagnosis, and repair outcome.

- [x] Add tests for same failure across task IDs and distinct evidence epochs.
- [x] Run focused tests to verify the new expectations fail.
- [x] Implement bounded, redacted, backward-compatible incident hydration/update.
- [x] Run focused tests and confirm they pass.

### Task 2: One deep analysis on repeat

**Files:**
- Modify: `src/panel/evaluator.js`
- Test: `tests/panel-evaluator.test.js`

**Interfaces:**
- Consume the mission's prior incident entry and current source/evidence epoch.
- Return `analysisMode: 'deep'` for the second occurrence; return `decision: 'budget_blocked'`, `code: 'REPEATED_FAILURE_STOP'` and a localized evidence report if the same analyzed epoch recurs.

- [x] Add tests proving first occurrence stays standard, second uses one deep call, and analyzed repeats make zero AI calls.
- [x] Run focused tests to verify they fail.
- [x] Implement the focused deep prompt with prior attempts, check results, error layer, and source/evidence summary.
- [x] Run focused tests and confirm they pass.

### Task 3: Dispatcher persistence and safe recovery routing

**Files:**
- Modify: `src/panel/dispatcher.js`
- Test: `tests/panel-dispatcher.test.js`

**Interfaces:**
- Record the incident before applying its retry/replan/stop decision, keeping the existing AI call accounting and budget enforcement.
- A repeated analyzed epoch blocks the mission with an EN/VI report and never calls planner.replan.
- DARE source repair is gated by an explicit safe match and a verification/rollback path; non-source failure layers stop with their actionable diagnosis.

- [x] Add dispatcher regression tests for persisted repeat-stop and zero extra plan/evaluator calls.
- [x] Run the new test to verify it fails.
- [x] Implement the minimal dispatcher integration and localized report text.
- [x] Run evaluator, budget, mission-store, dispatcher tests plus build and lint.

### Task 4: Review and package

**Files:**
- Modify: `docs/superpowers/plans/2026-12-06-panel-repeat-failure-deep-analysis.md`
- Output: `outputs/app-builder-pi-solohost-v1_14_8-loop-fix.zip`

- [x] Review changed-file scope against the uploaded baseline and preserve the already fixed manual AI model ID behavior.
- [x] Run focused checks and the project suite; record any unrelated environment failures.
- [x] Package all original repository files plus approved changes, excluding runtime credentials, preview data, and dependencies.
- [x] Confirm archive file list matches the source package scope and refresh preview.

**Verification limitation:** Panel can safely ask the legacy DARE engine for a read-only dry-run candidate. It does not apply a DARE patch itself because AI Panel has no validation callback or checkpoint/restore handle at this boundary; applying here would bypass the verified repair loop. The deep diagnosis passes a matched safe rule forward for Builder and the existing verified repair workflow.
