# Upgrade Report 1.42.3 — Preview backend

## Problems
1. Preview did not show latest changes after improve/upgrade.
2. Backend preview always static: "backend đang tắt" even after Run again.

## Root cause
NativePreview only registered & kept the process when `pipelineStatus === 'passed'`. Any soft QA failure stopped the server → static fallback forever.

## Fixes
| File | Change |
|------|--------|
| `src/runtime/native-preview.js` | Keep + register healthy process when `keepRunning`; stop only if unhealthy or ephemeral run |
| `src/preview.js` | Unregister dead upstream; clearer offline/stopped banners |
| `src/jobs/pipeline.js` | Restart canonical preview after promote when not already live on new source |

## Verify
1. Create Node/Express app → Run → API routes work in preview (not static-only banner).
2. Improve a page → after job, reload preview → new content visible.
3. Two apps open → each has its own port/session.
