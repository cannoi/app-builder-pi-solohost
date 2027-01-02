# UPGRADE_REPORT v1.51.12

## Root causes (from 1.51.11 logs)
1. Failed verification always discarded staged files (shouldPromote=false) even when JS was valid -> endless draft-only path.
2. detectPreviewLang only returned vi|en and preferred Vietnamese from Accept-Language / idea diacritics -> offline banner always Vietnamese for many users.

## Fixes
### task-sandbox.js
- Salvage promote: on failed/unknown task, still promote syntax-valid staged files (soft concurrent merge). Log salvage-promoted.

### preview.js
- detectPreviewLang: query lang, x-ui-locale, cookie paf_ui_locale, project language, full Accept-Language, then script heuristics (ko/ja/zh/vi).
- chromePage multi-lang labels.

### public/app.js
- Preview iframe/open links pass ?lang= from uiLocale(); set cookie paf_ui_locale.

## Verification
node --check PASS
