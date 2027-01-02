# Upgrade Report — v1.35.1 Provider-failure plan preservation + Browser Agent hardening

## Root cause (coordinator changed the plan when the AI model ran out of quota)
1. `pipeline.js` mission-task catch mapped provider outages (`AI_UNAVAILABLE`, "The provider is temporarily unavailable.") to `TASK_ERROR`.
2. `dispatcher.js` retried transiently, then fell through to the evaluator once retries were used up.
3. `evaluator.js` only treated `AI_NO_KEY/AUTH/QUOTA/MODEL_UNAVAILABLE/RATE_LIMIT` as provider problems; outage/timeout/network codes were judged as code failures -> retry / split / **replan**. When the evaluator's own AI call also failed, it ended in `budget_blocked`, consuming recovery budget.

## Files changed
| File | Change |
|------|--------|
| `src/panel/provider-failure.js` (new) | Shared provider-failure classifier |
| `src/panel/evaluator.js` | Uses shared classifier; provider failure -> `provider_paused`; evaluator-AI failure -> `provider_paused` |
| `src/panel/dispatcher.js` | Pause after transient retries; safety net in `#applyEvaluation`; `#pauseForProvider` refunds attempt + resets transient counter |
| `src/jobs/pipeline.js` | Keeps provider error code/retryAfter/providerFailures instead of `TASK_ERROR` |
| `packages/browser-agent/src/runner/playwright-runner.js` | `navigation_failed` structured result; planner degradation (`plannerDegraded`) |
| `packages/browser-agent/src/planner/planner.js` | Surfaces provider errors swallowed by adapters |
| `src/engineering/browser/browser-repair-loop.js` | Stops with `navigation_failed` / `provider_unavailable`; no AI repair when page cannot open |
| `src/engineering/browser/browser-agent-integration.js` | Evidence keeps `failureClass`, `needsConfirmation`, `plannerDegraded`, `NAVIGATION_FAILED` |
| `tests/provider-failure-plan-preserved.test.js` (new), `packages/browser-agent/tests/resilience.test.js` (new) | Regression tests |
| `tests/panel-evaluator.test.js` | Stale quota test updated to new behavior |
| `package.json`, `CHANGELOG.md`, `UPGRADE_MANIFEST.sha256` | Version / docs / manifest |
