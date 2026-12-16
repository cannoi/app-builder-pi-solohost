# Upgrade Report — v1.32.1 (log-driven fixes)

## Fixed (with automated evidence)

### 1. Browser QA — third-party / CORS / demo media
- Soft classification: CORS, CDN/media load failures, optional static 404 → **warning**
- Hard errors reserved for same-origin API 5xx/404 and real page runtime errors
- `THIRD_PARTY` / `REQUEST_FAILED_SOFT` / `OPTIONAL_ASSET_404` do not fail the app alone
- **Test:** regression suite asserts classification strings present

### 2. Sandbox EEXIST
- `.builder-sandboxes` mkdir uses `recursive: true` + ignore `EEXIST`
- Concurrent `runInTaskSandbox` no longer throws
- **Test:** 3 parallel sandboxes PASS

### 3. Mission budget / Governor recovery loop
- `#blockForBudget` **no longer** grants Full-Auto recovery for `BUDGET_TIME|BUDGET_AI_CALLS|BUDGET_REPLANS`
- Recovery grants **preserve** original `startedAt` (no silent timer reset)
- **Test:** `checkMissionBudget` returns `BUDGET_TIME` after 61 minutes

### 4. Windows / cross-platform ZIP
- New `src/utils/unzip.js` pure-Node extract + list
- Wired: `importer.js`, `attachments.js`, `templates/fetch-upstream.js`
- System `unzip` optional fallback only

### 5. Snapshot / vault retention
- Protected reasons include `before-improve`, `before-improve-eng`, `pre-archive`, `pre-restore`, `safety`
- Vault prune keeps protected reason backups

## AI provider / Action Loop
- Prior unified path retained (quota → failed / wait_provider, no infinite retry)
- No code change required beyond budget hard-stop above

## Tests run
```
node --test tests/acceptance/regression-log-fixes.test.js  → 6/6 PASS
node --test tests/acceptance/*.test.js                   → full suite below
```

## Not fixed / not re-run here
- Live Browser QA against real Chromium with external video URLs (needs host Playwright)
- Live multi-provider failover with real API keys
- Full CREATE/BUILD/IMPROVE/UPGRADE E2E on user hardware

## Default
`AGENT_RUNTIME=unified`
