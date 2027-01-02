# UPGRADE_REPORT v1.41.2 — Desktop layout clarity

## Done
- Widen `#app` to ~1320–1440px on desktop (was capped ~900px → chat+preview cramped).
- Stable **chat | preview** columns when preview open (`minmax` so neither column collapses).
- Shorter hero/banner on desktop → more vertical room for workspace.
- Header/topRight wrap rules; brand subtitle hidden only on 1024–1199 to save space.
- Chat scroll isolated; preview iframe fills remaining height.
- Prevent horizontal page scroll; fix z-index stacking (chat above chrome).
- `syncDesktopPreviewLayout()` keeps `preview-open` class in sync on resize.
- Cache-bust CSS/JS to v1.41.2.

## Not done
- Full visual redesign of settings/template sheets
- Drag-to-resize chat/preview splitter
- P2 live E2E

## Protected
- No changes to `src/i18n/`, `src/ai/providers/`, `solohost/`.
