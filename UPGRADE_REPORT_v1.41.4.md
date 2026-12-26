# UPGRADE_REPORT v1.41.4 — Max code + test wave

## Done this wave
- `tests/v1414-upgrade-guards.test.js` — **8/8 PASS** (version, contracts, CSS layout/splitter, simple mode helpers, UI-error regex, pause incomplete, splitter HTML, shouldOfferAuth VI/EN)
- `src/design/simple-auth-scaffold.js` — `shouldOfferAuth` + route hints; fixed Vietnamese matching
- `ideaPlanPrompt` injects auth plan hint when login intent detected
- `CONTINUATION_PROMPT.md` — full handoff for remaining work

## Inherited (1.40–1.41.3)
P0/P1, Simple Mode, UI Kit/Backend/Auth contracts, desktop layout, splitter, incomplete banner, preview restart on promote, language rules in SYSTEM

## Not done / human verification
- Live P2 E2E with real AI — **NOT_TESTED**
- Full agent-path unification, post-generate CSS inject, AUTH_ERROR CTA matrix — see CONTINUATION_PROMPT.md
- Full `npm test` suite in this environment — **NOT_TESTED** (guards only)

## Protected dirs
Unchanged: `src/i18n/`, `src/ai/providers/`, `solohost/`
