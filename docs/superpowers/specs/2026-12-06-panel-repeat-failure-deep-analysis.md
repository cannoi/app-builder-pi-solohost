# AI Panel repeated failure: deep analysis design

## Intent

Stop AI Panel Plans from rebuilding the same repair workflow after the same error returns. On the second occurrence of an unchanged failure, reuse accumulated evidence for one focused root-cause analysis, route safe deterministic fixes through DARE, then stop if the same failure remains without new evidence.

## Evidence and cause

The supplied session contains 333 mentions of `toggleDarkMode is not defined`, repeated acceptance failures for the same theme change, repeated “identical failure fingerprint” stop notices, and provider rate-limit errors. The code already fingerprints failures and bounds task attempts, but the evaluator falls back to another retry/replan when a fingerprint is seen. The stop is local to an attempt/job; no durable per-fingerprint diagnosis state prevents a newly created job from repeating the same Plan. DARE also lacks an incident-level record that distinguishes a proposed/applied repair from one that actually removed the runtime failure.

## Goals

- Treat the second occurrence of an equivalent failure as a trigger for one deep analysis, not another generic evaluation and fresh Plan.
- Include prior attempts, relevant changed-file summaries, verification results, source hash, and error layer in that analysis.
- Classify source, dependency, runtime/preview, environment/provider, and GHCR failures before choosing an action.
- Run a matching safe DARE rule first when evidence supports one; validate the repair and roll it back if the same failure remains.
- Allow at most one deep-analysis call per fingerprint and evidence/source epoch. Reuse the recorded result across replan/job boundaries.
- If the same fingerprint returns after deep analysis with no new evidence or source progress, stop AI retries and show a concrete report and next action.
- Preserve the existing AI-call budget, language selection, and EN/VI response behavior.

## Non-goals

- No broad rewrite of the seven-step Plan UI or of providers, models, templates, or app-builder features unrelated to repeated-failure recovery.
- No automatic patching of provider quota, network, credential, preview-host, or GHCR access failures as source-code defects.
- No increase to existing mission or task budgets.

## Approaches

1. **Evaluator-only change:** low code cost, but state can be lost across jobs/replans and DARE still cannot know a patch failed verification.
2. **Durable failure-incident state shared by Panel and DARE (recommended):** record fingerprint, layer, source/evidence epoch, analysis status/result, attempted repair, and verification outcome on the mission/project; make the second occurrence consume one analysis call and route the result through deterministic repair or a clear stop. This addresses the observed cross-job loop and preserves budget accounting.
3. **Hard stop on the second occurrence:** minimizes calls but does not provide the requested deeper diagnosis or a chance to apply a newly identified safe DARE repair.

## Behavior

1. On the first failure, keep the current deterministic checks and bounded targeted repair behavior.
2. On the second occurrence of the same normalized fingerprint, compare source hash and evidence. If they are unchanged, invoke one deep analysis in place of a generic repeated evaluator/replan call. If evidence materially changed, include it and treat it as a new evidence epoch.
3. Persist the diagnosis before applying a repair so a restarted job cannot issue the same analysis again. The result must state the failure layer, supported root cause, safe action or reason no source patch applies, and the exact verification to rerun.
4. If a safe deterministic rule matches, DARE applies only its declared files, reruns the relevant failing check, keeps the patch only when the failure improves or clears, and records success/failure. A failed/rolled-back repair is not reported as fixed.
5. If no safe deterministic action matches, the analysis may supply one targeted AI repair attempt within the existing budget. Rate-limit/network/environment errors skip source repair and stop with the correct user action.
6. If the same fingerprint remains after the deep analysis/repair and no new evidence or source progress exists, stop the mission recovery path. Do not create another equivalent Plan or call the evaluator again. Report what was tried, what failed, and the next useful action in the mission language.

## State and compatibility

Store incident history in the existing mission/project metadata mechanisms with bounded retention. Include a schema version and tolerate old missions that have only a fingerprint list. Keep current retry/replan budgets authoritative. Do not alter translations or UI layout; only add EN/VI event text if new visible status wording is required.

## Acceptance and regression coverage

- First failure follows the existing path; no deep-analysis call is made.
- Second identical failure triggers exactly one deep analysis and does not also make a generic evaluator/replan call for the same evidence.
- A safe DARE repair that clears the failure is retained and recorded as verified.
- A DARE repair that leaves the same failure is rolled back, recorded as failed, and is not repeated on the next job.
- The same fingerprint after completed deep analysis with no new evidence is stopped without another AI call or equivalent replan.
- A changed source hash or materially new error evidence permits a new bounded analysis.
- Provider quota, invalid credentials, preview/environment, and GHCR errors are classified and not patched as application source defects.
- Existing budget, cancellation/pause, completed-task retention, and EN/VI behavior remain intact.

## Implementation scope

Expected touchpoints are `src/panel/budget.js`, `src/panel/evaluator.js`, `src/panel/dispatcher.js`, the project/mission metadata boundary, `src/dare/engine.js` or its verified repair wrapper, and focused tests for those contracts. Keep the patch limited to these paths unless implementation evidence requires another file.
