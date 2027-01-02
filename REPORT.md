# App Builder for Pi SoloHost — Remediation Report

## Summary

Follow-up review gaps in P0 are now addressed with deterministic, provider-free tests: a persistent atomic per-job token ledger, complete and streaming preflight/reservation/accounting, restart settlement of orphaned reservations, mission/job usage-context propagation, idempotent reconciliation, and explicit internal-counter wording. P0 cancellation and rollback regressions remain green. No live or paid AI calls were made; provider-billed usage and cumulative spend remain unknown.

P0 is verified for internal token enforcement: requests reserve estimated input plus bounded output before provider invocation; measured provider usage replaces estimates after settlement; unknown usage is conservatively charged to the internal ledger. Provider tokenization or behavior can still differ from the estimate, so any measured overrun is recorded and blocks subsequent requests; this is not a guarantee of billed-dollar spend. The reported `565060/500000` is an internal counter, not an invoice.

Offline follow-up covered P1 routing/retry and execution-loop behavior, P2 restart/stream/preview/log/ZIP paths, and P3 locale/RTL, responsive QA, templates, import, SoloHost, and deployment workflow checks. Confirmed gaps were fixed with deterministic tests. The missing provider-catalog seed data was restored through the repository's documented importer from its attributed CC BY 4.0 source. No live or paid AI/provider API calls, external publishing, or real browser session were used. The referenced 361-line source plan was not available in this worktree or session Library; this report follows the detailed phase summary forwarded by the coordinator.

## Baseline

- Repository: `cannoi/app-builder-pi-solohost`
- Branch: `cannoi-builder-p0-remediation`
- Base revision: `5aa34623e24b014c13f4c8579fce667be502d4d7`
- Node.js: 24.19.0
- User-observed baseline: a mission reported `BUDGET_TOKENS: 565060/500000`; a cancelled build was still reported as possibly running, and a subsequent build remained at 2/5 for over 12 minutes. These live symptoms were not repeated.
- The new deterministic P0 regressions were confirmed failing against the pre-fix implementation in the preceding investigation.

## Confirmed defects and changes

| Priority | Issue | Root Cause | Fix | Test Before | Test After | Status |
|---|---|---|---|---|---|---|
| P0.1 | Mission/job token limits could be bypassed by requests without mission IDs; stream calls had no token reservation/accounting. | The gateway only built a mission guard, and streaming bypassed it; queued jobs had no independent persistent ledger. Input estimates also treated UTF-8 bytes as tokens. | Added atomic persistent per-job usage/reservation tables with a 500,000-token default; composed mission and job reservations before complete or stream provider attempts; cap provider output from remaining budget; settle measured usage separately from estimates; release known no-usage failures; conservatively settle unknown/orphaned reservations after restart. Input estimation is conservative across Unicode text. | Earlier deterministic mission-boundary and concurrency tests failed before the initial fix; follow-up review identified the mission-less and streaming bypasses. | Exact-fit, concurrent reservation, mission-less job cap, persistence/restart, stream success/exhaustion/early close/quota-failure, and reconciliation tests pass in the focused P0 run. | Verified for internal token counters |
| P0.2 | Cancel could make the job appear finished before its handler/provider/tool stopped. | Queue cancellation did not reliably wait for the active handler, and cancellation context was not consistently propagated to provider and tool work. | Keep active jobs `cancelling` until handler exit; propagate the queue `AbortSignal` through async job context, gateway/provider requests, streaming, and tool execution; settle and discard late provider results; prevent delayed kicks and late writes. | Queue, provider, and tool cancellation regressions failed before the fix. | P0 suite: queue, provider, and tool cancellation cases passed; cancellation remains pending until work exits. | Complete |
| P0.3 | Rollback could leave resumable mission/task state pointing at files that had been restored. | Filesystem restore and job/mission eligibility were not serialized or invalidated together. | Add a project mutation lock; cancel and await active work before restore; reject concurrent job creation/retry; mark affected mission tasks rolled back and clear stale job/resume references. Interrupted cancellation is terminalized during recovery. | Rollback integration and resume-eligibility regressions failed before the fix. | Rollback API, lock, restart-interrupted cancellation, and resume-guard tests passed. | Complete |
| P0.4 | Deterministic safety coverage was missing for job-only, stream, restart, and duplicate-accounting paths. | Earlier tests covered mission guards but not the newly reviewed paths. | Added local provider-free tests for per-job persistence, stream preflight/output caps/failure/early-close cleanup, HTTP stream/chat IDs, restart settlement, idempotent mission reconciliation, and surfaced wording. | Follow-up review confirmed uncovered paths by code trace; no provider calls were made. | Focused P0 + dispatcher + approval/recovery suites: 33/33 passed. | Verified |
| P0.5 | The verified provider catalog silently fell back to the small built-in set because its required seed datasets were absent. | The importer-generated provider, model, and best-pick JSON files were missing; the architecture guard already classified the missing files as a P0 data-integrity failure. | Restored the three datasets using `scripts/import-awesome-free-ai-apis.mjs` and its attributed CC BY 4.0 source; the generated source contains provider/model metadata and the importer preserves attribution. Tightened count expectations to accept the current 92-provider seed catalog and 20 built-ins. | Missing-file behavior was reported by the provider-seed census; architectural validation treats the missing P0 data as a failure. | Census, SSOT, architecture, provider-center, model-picker, and routing suites pass with 92+ seed providers, 442 models, 9 best picks, and 26 ended providers excluded. | Verified offline; no provider API calls |
| P1 | Provider error classification/fallback, free-only routing, retry bounds, usage attribution, and deterministic execution loops. | Mocked routing coverage exercises 404/429/5xx, auth, capability, locked-model, fallback, and fresh-signal retry paths; no live provider evidence was collected. | No router change was needed. Existing bounded transient retry/backoff with jitter, free-only candidate filtering, request-scoped usage accounting, tool-batch deduplication, and blueprint hash guards were verified offline. | Not re-run as a new baseline; these suites had prior mocked coverage. | Provider/routing set: 83 passed. Deterministic loop/blueprint/optimization set: 19 passed. | Verified offline; live routing and billed usage unverified |
| P2 | Restart/resume, streaming parser/cancellation, preview freshness/readiness, ZIP handling, and secret-redacted logs. | Existing deterministic tests cover restart recovery, interrupted jobs, parser boundary cases, preview epochs/readiness, stale-preview signaling, bounded evidence, and redaction. Symlink setup is unavailable on this Windows host. | Made the symlink-escape test skip with an explicit platform reason when Windows denies symlink creation; no runtime behavior change was needed. | The symlink case failed during fixture setup with `EPERM`; the other focused cases passed. | Streaming/parser: 15 passed, 1 skipped. Recovery/preview/redaction: 18 passed, 3 skipped. Preview integration matrix: 8 passed. | Verified locally; Chromium and symlink-specific execution unavailable |
| P3 | EN/VI/Arabic RTL, responsive/accessibility checks, templates/import/export, SoloHost, and Docker/deploy/publish workflow generation. | All ten domain templates referenced seed data but shipped none; generic `data/` ignore rules also hid source fixtures and the Docker build context excluded nested template data. Two legacy UI test files assert surfaces that conflict with the current active UI and its tests. | Added bilingual sample seed data for all ten domains (six commerce products per locale); anchored Git/Docker runtime-data exclusions and preserved `.env.example`; aligned an obsolete design-prompt assertion with the current token prompt. No external publication was attempted. | The domain seed test failed on missing `clinic/data/seed.json`; the design-prompt test expected obsolete wording. | Locale/template/import/ZIP set: 26 passed. Contrast/responsive visual QA: 6 passed. SoloHost/publish-gate: 45 passed. Root ignore-policy regression: 1 passed. | Scoped P3 checks verified; legacy UI assertions classified as stale, not silently weakened |

## Modified files

- `public/app.js`
- `src/agent/execute-bridge.js`
- `src/ai/agent-tools.js`
- `src/ai/gateway.js`
- `src/ai/hub/hub.js`
- `src/ai/job-token-budget.js` (new)
- `src/api/routes.js`
- `src/http.js`
- `src/jobs/pipeline.js`
- `src/jobs/queue.js`
- `src/panel/budget.js`
- `src/panel/dispatcher.js`
- `src/panel/missions.js`
- `src/panel/service.js`
- `src/projects/manager.js`
- `src/storage/db.js`
- `.gitignore`
- `.dockerignore`
- `templates/domains/clinic/data/seed.json`
- `templates/domains/cms/data/seed.json`
- `templates/domains/commerce/data/seed.json`
- `templates/domains/community/data/seed.json`
- `templates/domains/crm/data/seed.json`
- `templates/domains/education/data/seed.json`
- `templates/domains/finance/data/seed.json`
- `templates/domains/games/data/seed.json`
- `templates/domains/restaurant/data/seed.json`
- `templates/domains/tasks/data/seed.json`
- `tests/local-first-streaming.test.js`
- `tests/v1416-p1-templates-design.test.js`
- `tests/panel-dispatcher.test.js`
- `tests/p0-budget-cancel-safety.test.js` (new)
- `src/ai/hub/data/providers-seed.json` (restored via documented importer)
- `src/ai/hub/data/models-seed.json` (restored via documented importer)
- `src/ai/hub/data/best-picks-seed.json` (restored via documented importer)
- `tests/phase1-tool-calling-first.test.js`
- `tests/tool-thinking-and-restore.test.js`

## Verification

- Final `npm run lint` — 3/3 passed; `npm run build` — passed; `git diff --check` — passed.
- Final focused P0 budget/cancellation/rollback, dispatcher, approval-gate, and recovery suites — 33 passed.
- P0 coverage includes exact-fit and atomic reservations, job-only hard cap and persistence, stream success/exhaustion/early-close/429 cleanup, HTTP stream/chat identity, restart settlement, mission/job accounting idempotency, cancellation, rollback, and resume eligibility.
- Six focused existing stream-routing/parser tests passed. A separate full `local-first-streaming.test.js` run had 13 passing cases and one symlink-escape test blocked by Windows `EPERM`; no symlink test was run successfully.
- P1 mocked router/resilience/token-ledger suites — 83 passed; tool-loop, blueprint, import, resume, and local optimization suites — 19 passed.
- P2 stream/parser suite — 15 passed, 1 skipped because Windows returned `EPERM` creating a symlink; preview/restart/redaction suite — 18 passed, 3 skipped for absent project workspace or Chromium; local preview integration matrix — 8 passed.
- P3 locale/RTL, bilingual seed, template, import-diff, ZIP, and generated workflow suite — 26 passed; responsive/contrast visual QA — 6 passed; SoloHost/publish-gate set — 45 passed.
- `v1587-p0-p2.test.js` ignore-policy case — 1 passed after anchoring runtime `data` exclusions and allowing source fixtures. The provider-seed census now passes with the restored catalog.
- After restoring the catalog and updating obsolete exact-count assertions, the combined provider-center, architecture, phase-1, seed-SSOT, model-picker-lock, and tool-thinking/routing run passed: 36/36. It verified the 92+ seed-provider census, 20 active built-ins, 442 models, 9 picks, and locked-model single-attempt behavior with mocks.
- Provider import validation reported zero source-record errors or warnings; importer output was 92 providers, 442 models, 9 best picks, and 26 ended providers. The data came from the documented public catalog source; no provider endpoint or API key was used.
- Re-ran `memory-i18n.test.js` and `phase3-settings-ui.test.js`: 4/4 tests fail on superseded UI expectations. The active `public/index.html`/`public/app.js` does not load `public/ai-panel.js`; the missing autonomy/memory panel IDs are in that unused legacy panel. `phase3-settings-ui.test.js` expects AI Usage Level/Popular Providers controls and locale keys that `tool-thinking-and-restore.test.js` explicitly verifies are absent from the current UI. Current model-picker UI, provider-catalog UI, and all-14-locale parity tests pass. These assertions were preserved, not weakened or deleted.
- No full `npm test`, paid/live provider run, billed-cost audit, or real browser/device smoke test was performed.

## Known gaps and tests not green

- `autonomous-upgrade-v1586.test.js` reports the loopback child-process check as failed because the executor returns `NOT_TESTED` when an OS namespace sandbox is unavailable on this host. The executor records `os_sandbox_unavailable_for_child_process`; no child test ran.
- `local-first-streaming.test.js` could not create a symlink (`EPERM`), so that symlink-specific case did not run.
- `solohost.test.js` ZIP-content assertion requires the external `unzip` executable, which is not installed. The repository’s own ZIP round-trip test passed.
- `http-preview.test.js` expects port 8080 to be rejected as the Builder port, while the implementation uses the configured `PORT` or 3000 by default. This assertion was not changed because the port is configuration-dependent and the preview module was not part of this fix.
- `memory-i18n.test.js` and `phase3-settings-ui.test.js` remain red (4 tests) because they assert retired panel/settings surfaces. The active HTML does not load `public/ai-panel.js`, while the current settings regression suite explicitly checks the Phase 3 controls/keys are absent. They were not changed to hide these conflicts, and no unsupported UI was reintroduced.
- The provider-seed census gap is resolved: the three importer-generated datasets now exist and catalog census, SSOT, and architecture tests pass. Their source is attributed in the generated metadata; no provider API was called.
- A prior validation run also reported a stale UI button-count assertion (`2 !== 3`) and an AI-dependent mission integration result of `paused` instead of `done`; these were not rerun because they may invoke live AI and billed usage is unknown.
- No complete `npm test` run, real browser/360px smoke test, provider live build, or provider billing check was performed. No API key material was read or logged.

## Operational notes

- Mission and job token totals are conservative control counters. Provider-reported tokens are tracked separately from estimated tokens; neither should be represented as billed cost.
- On providers that do not return usage, the reservation is conservatively counted to avoid permitting an unbounded retry after a successful but unmeasured request.
- The existing overall paid-spend authorization could not be verified against actual cumulative billing, so paid requests remain unused.

## Exhausted-budget recovery and local launch follow-up

- Confirmed the incident path: Full Auto did not treat `BUDGET_TOKENS` as terminal, the no-runnable branch could describe unresolved tasks as a clean pause, and the recovery card still offered Resume/automatic retry. Resume itself correctly rejected an exhausted mission, which is why the UI repeated the same budget error.
- Added terminal handling for hard budget codes, blocked-state evidence for unresolved no-runnable plans, and Vietnamese/English hard-budget copy. Exhausted-budget cards omit Resume and automatic retries; Undo remains available and the alternate action only prepares a smaller prompt for a new, explicit user submission.
- Added a browser-script regression that verifies the hard-budget card has no Resume action, distinguishes the internal budget stop, and exposes only the explicit new-run and Undo actions.
- Targeted budget/cancellation/rollback/dispatcher/recovery run: 28/28 passed. `npm run lint`: 3/3 passed. `npm run build`: passed. `node --check public/app.js` and `git diff --check`: passed.
- Launched the Builder at `http://127.0.0.1:43157/`, bound to localhost with isolated temporary data/workspace/project directories and provider credentials explicitly empty. UI returned HTTP 200; `/health` returned `status: ok` with `ai: missing`; `/ready` returned `ready: true`. No AI/provider call was made.
- This launch verified the Builder service/UI only. No user project was imported, so project preview, generated-app acceptance, browser QA, and app-level verification remain `NOT TESTED`; these statuses were not promoted to passed.
