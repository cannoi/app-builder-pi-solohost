# UPGRADE_REPORT v1.51.8 — Completed-work lock + surgical repair

## Product failure analyzed (solohost-app-project.zip)
- Photographer portfolio: gallery + booking; seeds use Unsplash imageUrl; `/api/photos` exists.
- After multi-round AI fix: images gone; error `Unexpected token '<', "<!DOCTYPE..."` (API returned HTML).
- Acceptance still 4/4 PASS while gallery broken — improve cycles rewrote UI/seeds instead of fixing route/fetch only.
- Project memory had almost no locked requirements/decisions.

## App Builder changes
1. **src/jobs/completed-work-lock.js** (new)
   - `metadata/completed-work-lock.json` records locked steps, paths, API routes, features.
   - Prompt block COMPLETED-WORK LOCK; audit helpers for asset deletion.

2. **src/jobs/improve-ai-cycle.js**
   - Loads lock into improve prompts.
   - Surgical rules: fix route/JSON only; never blank gallery/seeds/images.

3. **src/panel/prompts.js**
   - Softened rigid “always 4-line brief + 3–5 steps” → clarify only when needed; adaptive plan length.
   - Gallery preserve in anti-hallucination guidance; consistent language switcher (no mixed language tags).

4. **src/ai/prompts.js**
   - `SURGICAL_REGRESSION_CONTRACT` injected into SYSTEM / SYSTEM_BUILD.

5. **PROTECTED_FILES.md** — documents lock file.

## Unchanged
- Deep Planning, Approve-plan fix (1.51.7), progress bar/name (1.51.6), providers, SoloHost, i18n locales, Docker.

## Verification
- node --check on new/changed JS: PASS
- Full npm test / live AI: NOT run in sandbox

## Limits
- Auto-write lock after every acceptance pass is prompted + file schema ready; full pipeline auto-append on every green acceptance still incremental (improve prompt always reads lock when present).
- Product ZIP itself not rewritten; use Builder improve with this version to repair without wiping gallery.
