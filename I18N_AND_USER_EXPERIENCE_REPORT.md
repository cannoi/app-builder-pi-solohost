# i18n and User Experience Report (`v1.58.8`)

## 14-Locale Parity Status
All 14 supported locales (`ar, de, en, es, fil, fr, hi, id, ja, ko, pt-BR, tr, vi, zh`) verified:

| Layer | Locales | Keys | Missing vs `en` | Status |
|---|---|---|---|---|
| Client UI (`public/locales/*.json`) | 14/14 | 660 (`ar`: 664 incl. 4 plural forms) | **0** | **PASS** |
| Server Messages (`src/i18n/messages/*.json`) | 14/14 | 392 | **0** | **PASS** |

- `tests/i18n*.test.js`: **8/8 PASS** (100% key parity & placeholder parity across all 14 locales, RTL CSS logical properties + icon flip, fallback to English).
- `node scripts/lint-language-neutrality.mjs`: **PASS** (`ok: true`, `totalMatches: 100`, `baselineTotal: 100`, `regressions: []`).

## Bugs Found & Fixed
1. **Hardcoded English Error Reply in Panel Chat (`src/panel/service.js:2883`):**
   - Added 4 localized keys across all 14 `src/i18n/messages/*.json` files:
     - `panel.ai_auth_error`
     - `panel.ai_quota_error`
     - `panel.ai_rate_limit_error`
     - `panel.ai_unavailable`
   - Verified live on `http://127.0.0.1:3000/api/panel/chat` for `vi`, `ja`, `ar`, and `en`: each returns localized actionable guidance instructing the user to check Settings -> AI, while keeping technical `error` field for diagnostics.
2. **4 Upstream Missing Server Translations (`v1.58.8` Regression):**
   - Upstream `v1.58.8` added `gate.rebuilding_from_idea`, `pipeline.create_paused_missing`, `pipeline.create_paused_none`, and `pipeline.create_paused_saved` only to `en.json` and `vi.json`, breaking `tests/i18n-key-parity.test.js`.
   - Translated all 4 keys into the remaining 12 locales (`ar, de, es, fil, fr, hi, id, ja, ko, pt-BR, tr, zh`) with strict placeholder parity.
3. **Language-Neutral Guard in `src/testing/intent-test-generator.js`:**
   - Replaced English-only goal regexes with objective `changedFiles` extension checks so backend-only/non-packaging edits behave identically in every user language.

## Live Playwright UX Checks
- Desktop (`1440x900`): Load time `1,013 ms`, Settings modal opens cleanly (`#settingsBtn` -> `#settings`), `0` page errors, `0` console errors.
- Arabic RTL (`#langSelect -> ar`): `document.documentElement.dir === "rtl"`, `lang === "ar"`.
- Mobile (`390x844`): `scrollWidth: 390`, `innerWidth: 390`, `overflow: false`.
