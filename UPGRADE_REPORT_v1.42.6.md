# UPGRADE REPORT — App Builder for Pi SoloHost v1.42.6

## 1. Upstream GitHub Repository Check
- Checked: `https://github.com/cannoi/app-builder-pi-solohost.git`
- `git ls-remote`: HEAD is still `c6b3d2591877ba621ae2b36010ea86e4781c91a0` (same commit already synced in `v1.42.4`).
- Conclusion: No newer upstream commits exist; all `v1.42.4`, `v1.42.5`, and `v1.42.6` upgrades are preserved intact.

## 2. Root Causes Fixed (Incomplete AI Model Lists)
1. `src/ai/hub/hub.js` `discover()` hard-capped lists at `.slice(0, 48)` with no pre-slice deduplication → raised to **400** unique models with Gemini `generateContent` filtering and `displayName` preservation.
2. `src/ai/providers/gemini.js` `listModels()` lacked `pageSize=1000` and `nextPageToken` pagination (Google defaults to 50) → added pagination loop up to 5 pages with deduplication. *(Explained explicitly: required because live Gemini model discovery was silently truncated at 50.)*
3. `src/ai/hub/hub.js` `AnthropicAdapter.listModels()` lacked `limit=1000` and `after_id` pagination (Anthropic defaults to 20) → added pagination loop up to 5 pages with deduplication.
4. `src/ai/hub/registry.js` `mergeModelsWithSeed()` dropped/overwrote user-added/edited manual models on refresh → always preserves `manual: true` models and user-edited `displayName` across refreshes.
5. `src/ai/hub/model-strength.js` `buildInterleavedRankedModels()` now keeps `manual: true` models visible even if IDs do not match chat-model heuristics and exposes `manual` / `source` fields.
6. `src/api/routes.js` raised `/api/ai/hub/models/import` cap from `80` → `400` and stamped `manual: true, source: 'manual'`.

## 3. New Capabilities Added (v1.42.6)
- **Force Refresh All Keys:** `POST /api/ai/hub/refresh-all` + `#aiModelRefreshBtn` (`↻`) fetches latest live models from every connected API key and displays an honest count/error status bar (`#aiModelStatusBar`).
- **Manual Add / Edit / Delete Models:** `POST /api/ai/hub/models/upsert`, `POST /api/ai/hub/models/delete`, inline `#aiModelEditor`, `#aiModelAddBtn`, per-row edit button (`.aiModelEditBtn`), and search quick-add button (`.aiModelQuickAdd`).
  - Renaming the currently locked model migrates the lock seamlessly to the new ID.
  - Deleting the currently locked model cleanly unlocks back to Auto.
- **Model Count Indicator:** `#aiModelCount` shows total available models in the active language.
- **14 Locales:** Added 21 new `ai.*` keys to `public/i18n.js` and all 14 `public/locales/*.json` files (`en`, `vi`, `id`, `fil`, `es`, `pt-BR`, `hi`, `ar`, `tr`, `zh`, `ja`, `ko`, `fr`, `de`).

## 4. Verification Summary
- `node --check` (7 modified JS files): **PASS**
- `compile_applet` + `lint_applet`: **PASS** (3/3 lint checks)
- `node --test tests/v1426-model-discovery-edit.test.js tests/v1425-model-picker-lock.test.js tests/v1424-regression.test.js tests/v189-ai-resilience.test.js`: **64/64 PASS**
- Real Chromium/Playwright check (Desktop `1280×800` & Mobile `390×844`, Vietnamese locale, 68 mocked models): **PASS** (zero console/page errors, zero horizontal overflow, refresh + edit + quick-add save verified).
- **Pre-existing upstream baseline test failures (unchanged):** `tests/ai-provider-center.test.js`, `tests/settings-model-upload.test.js`, `tests/hub.test.js`, `tests/memory-i18n.test.js`, `tests/v1416-orchestrator-hub-guards.test.js`, `tests/template-kit-domain.test.js`, `tests/v1395-domain-templates-and-sequential.test.js`, `tests/v1416-p1-templates-design.test.js`.
- **Not verified:** Live external API calls against real paid user keys (no real user API keys exist in this sandbox).

## 5. Preserved Modules
- Untouched: `src/projects/`, `solohost/`, `src/i18n/`.
