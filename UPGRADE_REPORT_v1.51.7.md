# UPGRADE_REPORT v1.51.7 — Fix Approve Plan button after Deep Planning auto-start

## Root cause
Deep Planning (v1.51.6-deep) Coordinator auto-approves missions (`approvedByCoordinator` + `autoRun: true` → status `running`).
The UI still rendered **Plan awaiting approval** with **Duyệt & Triển khai**.
Clicking Approve called `/approve` again → `INVALID_STATE: Cannot approve mission in status running`.

## Fixes
### public/app.js
- `isMissionAlreadyStarted()` / `resolveMissionPlanHash()`
- After panel chat: if mission already running/approved → show reply, **skip Approve card**, `watchMission()` immediately
- `executeApprovedPlan`: resolve planHash from multiple fields; if already started or INVALID_STATE → watch instead of error
- Adaptive card title/button when card still shown defensively

### src/panel/dispatcher.js
- `approve()` is **idempotent** for status `running` / `approved` (returns mission; if approved+autoRun kicks `runNextTask`)
- Still rejects `cancelled` / `done`

### package.json
- Version **1.51.7**

## Kept from prior
- v1.51.6 progress bar step ratio + project name fixes
- Deep Planning (longer plans, recon, critic, no requireBriefConfirmation for normal flows)

## Unchanged
- Multi-language / reply language, providers, SoloHost, templates, i18n locales, Docker paths

## Verification
- `node --check` public/app.js + dispatcher.js → PASS
- Full npm suite / real AI not run in this sandbox (no registry/API keys)

## Not completed
- Live create/improve/fix with real providers
- Full browser UI QA
