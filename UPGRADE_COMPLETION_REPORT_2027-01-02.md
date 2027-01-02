# App Builder for Pi SoloHost — Upgrade Completion Report

**Date:** 2027-01-02  
**Base / package version:** 1.59.1 (intentionally unchanged)  
**Scope:** close the previously identified blueprint/source-truth gap and reduce redundant provider retries after a transport-level network failure, while preserving the existing product architecture and unrelated modules.

## 1. Completed changes

### 1.1 Source code is authoritative over stale imported blueprints

- Expanded `detectBlueprintDrift()` to compare imported blueprint API routes with server routes discovered by Project Intelligence.
- Normalizes route parameters and supports generic `ANY` / `ALL` route declarations.
- Detects a material route-set mismatch and returns the missing blueprint routes plus actual source routes.
- Preserves the earlier safeguard for blueprints that declare entities/API but whose source has no server API routes.
- PanelService now checks an existing/imported blueprint before planning, not only when creating a new blueprint.
- When drift is detected, the planner receives an explicit source-of-truth warning and route evidence. Stale blueprint metadata is not used as the implementation blueprint for that mission; a deterministic fallback is used instead. The existing metadata file is not silently rewritten.
- The warning is stored with the mission brief for later diagnostics.

**PaiArt reproduction:** the original imported PaiArt blueprint described `/api/tasks`, while Project Intelligence detected `/api/photos`. The new detector returns `drifted: true`, lists the stale task endpoints and the live photo endpoints, and instructs planning to trust the source.

### 1.2 Network failure stops sibling-model retries on the same connection

- When a provider call is classified as `NETWORK_ERROR`, AUTO routing quarantines that connection for the remainder of the current request.
- Sibling models on that same connection are skipped; other configured connections can still be tried.
- This is request-local and does not mark the credential invalid, does not misclassify the error as quota exhaustion, and does not change user-paid fallback permissions.
- Explicit locked-model selection behavior remains strict and unchanged.

### 1.3 Previous fixes retained

The release retains the prior v1.59.1 work already present in the patched base:
- user-goal scope lock in planning;
- explicit-request repair eligibility for matching pre-existing APP failures;
- OpenRouter `:free` model identity normalization;
- restored bounded planning timeout;
- existing provider-outage pause/preserve behavior;
- PaiArt upload fix and regression test in the local acceptance workspace (the PaiArt project itself is not bundled into the Builder release ZIP).

## 2. Tests and evidence

| Check | Result |
|---|---:|
| `npm run lint` | PASS — 3/3 |
| `npm run build` | PASS |
| Focused regression set after final change | PASS — 92/92 |
| `npm run test:acceptance` | PASS — 48/48 |
| Blueprint source-truth regression | PASS — 3/3 (included in focused set) |
| Provider network quarantine regression | PASS — 1/1 (included in focused set) |
| PaiArt `node --check src/server.js` | PASS |
| PaiArt `node --check public/app.js` | PASS |
| PaiArt `npm test` | PASS — 2/2 |
| 14 locale JSON integrity test | PASS in Builder regression suite |

The original PaiArt source was separately confirmed to have stale `/api/tasks` metadata while the source scan finds `/api/photos`. The fixed PaiArt HTTP integration test verifies a valid upload, gallery listing, stored-image retrieval, rejected MIME/content, missing file, oversized file, no hanging response, and cleanup.

## 3. Tests not fully completed / known failures

The complete Builder `npm test` command was attempted but did **not** complete within the execution time limit. During the run, two unrelated existing checks failed in this environment:

1. `tests/agent-orchestrator-and-optimizations.test.js` — Playwright navigation to a local `127.0.0.1` preview was blocked by the environment with `ERR_BLOCKED_BY_ADMINISTRATOR`.
2. `tests/builder-optimization-upgrade.test.js` — the compact edit tool schema size assertion measured 8,678 bytes against a threshold below 40% of the 21,435-byte full schema. This assertion concerns existing tool-schema sizing and is outside the files changed for this upgrade.

`npm run test:engineering` also did not exit within the execution time limit after reporting its visible tests through test 45. It is therefore **NOT VERIFIED as a complete suite**. Do not interpret the partial output as a full pass.

No real AI provider API call was made as part of this code-only regression run. Network/provider credentials are private and no live provider billing, model availability, or real-AI task completion is claimed. Windows PowerShell, Docker Desktop, and SoloHost deployment were not available for end-to-end validation.

## 4. Files changed in this completion pass

- `src/agent/project-model.js` — route-aware blueprint drift detection.
- `src/panel/service.js` — pre-planning blueprint validation and source-truth context.
- `src/ai/hub/hub.js` — request-local network-failed connection quarantine.
- `tests/blueprint-source-truth.test.js` — new source/blueprint mismatch regression tests.
- `tests/provider-network-quarantine.test.js` — new provider network retry regression test.
- `UPGRADE_COMPLETION_REPORT_2027-01-02.md` — this report.

The earlier patched files remain as documented in `PAIART_BUILDER_RCA_AND_FIX_REPORT.md`.

## 5. Preservation and release notes

- Product version remains **1.59.1**; no version bump was made.
- No UI redesign, provider catalog rewrite, locale removal, i18n framework change, or SoloHost architecture rewrite was made.
- The existing 14 locale files were not modified.
- No unrelated template, app, or runtime project source was intentionally changed in this completion pass.
- Root runtime `data/`, project workspaces, `node_modules`, `.env`, databases, logs, and credential/vault material are excluded from the release ZIP. Keep the original private `data/` directory separately if existing provider connections and local history must be retained.
- No paid-provider fallback policy was loosened.

## 6. Honest completion status

**Done:** blueprint/source mismatch detection and planner warning; request-local network retry reduction; new regression coverage; lint/build; focused 92/92; acceptance 48/48; PaiArt fixed upload tests 2/2.

**Not done / not verified:** full Builder test suite completion; full engineering suite completion; real AI provider calls; Windows/PowerShell acceptance; Docker image build; SoloHost deployment. These are explicitly not marked PASS.
