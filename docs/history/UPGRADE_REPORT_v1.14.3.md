# Upgrade Report — App Builder Pi SoloHost v1.14.3

Date: 2026-12-04

## Executive status
**RESTORED COMPLETE SOURCE + UI/QA from v1.14.2 + UPE foundation enhancements.**

Fixed critical Preview failure (`ERR_MODULE_NOT_FOUND` for `src/projects/manager.js`) by merging the complete stable tree with v1.14.2 upgrades.

## Done in this release

### Critical restore
- Full `src/projects/*` including **manager.js** (root cause of Preview PROCESS_EXITED)
- Complete `src/` import graph for `server.js`
- templates/, public/, lib/, modules/, ai-app-kernel/

### From v1.14.2 (applied)
- `src/testing/playwright.js` — benign 404/403 resource console errors (favicon/manifest)
- `public/index.html`, `app.js`, `templates.js`, `styles.css` — hide Live·Stop for ordinary users; TEMP ON/OFF; Send becomes Stop while busy
- `public/ai-panel.js`, `ai-panel.css` — Plan+Files, busy lock, mobile layout

### UPE enhancements
- `detectRequestLanguage` + `enrichMatrixForI18nAndChat` (MUST chat language matching)
- `buildRequirementCoverage` in quality-engine
- `PERMISSION_PROFILES` on Project Context
- UPE modules present: runtime, task-state, change, create, repair, quality, engines, project-context

### Version
- package.json → **1.14.3**

## Not done / blocked
| Item | Status |
|------|--------|
| Wire every Create/Improve call-site to full UPE lifecycle | PARTIAL |
| Nested-loop depth guard in runtime (full) | PARTIAL (helpers ready, call-site migration pending) |
| Live browser / Docker / Pi acceptance | BLOCKED (environment) |
| Live AI Create benchmarks | NOT_TESTED (no credentials) |
| Full npm test suite in this session | NOT_TESTED |
| Complete PanelReadTools → Project Context unification | PARTIAL |

## Preserve
- UX core, provider settings, Panel storage, SoloHost contracts, bilingual architecture
- No new mandatory local AI

## Rollback
Use previous stable ZIP or v1.14.2; no user-data migration.

## Next
Use `PROMPT_MASTER_UPE_COMPLETION_v1.14.3.md` for remaining UPE wiring + tests on a full dev host.
