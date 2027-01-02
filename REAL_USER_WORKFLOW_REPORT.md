# Real-User Workflow Report (App Builder for Pi SoloHost v1.58.8)

Environment: `http://127.0.0.1:3000/` via headless Playwright Chromium (`1280x800` desktop & `390x844` mobile), isolated test project `7f01821b-cd7e-41bc-8974-9ab80ff37faa` (`quan-ly-chi-tieu-gia-dinh`).

| Scenario | Status | Evidence |
|---|---|---|
| Scenario 1: Create new app | BLOCKED (OpenRouter credit `$0` remaining) | OpenRouter key reached `$1.0268 / $1.00` (`free_model_daily_requests: 53/50`). Did not auto-top-up or purchase credits. Template-backed project `quan-ly-chi-tieu-gia-dinh` was used for Scenarios 2–6. |
| Scenario 2: Break & Fix via Preview UI | PASS | Mission `mis_ff154f8a-0f4` ran end-to-end via UI (`#message` + `#sendBtn` -> Approve -> `t1` fixed `src/server.js`, `t2` fixed `public/app.js`, `t3_verify` passed static/unit/security/preview/browser QA). `GET /api/transactions` flipped from HTTP 500 (`computeNonExistentSummary is not defined`) to HTTP 200 with persisted SQLite items. |
| Scenario 3: Upgrade existing app (`/api/transactions` 500 + `<script src="/app.js">` + `/api/budget`) | PARTIAL | Mission `mis_df0d95b9-a35` auto-started on Gemini after Coordinator analysis. `v1_t1` (fixed `GET /api/transactions` -> HTTP 200 returning real SQLite items) and `v1_t2` (added `<script src="/app.js"></script>` to `public/index.html:126`) **PASSED**. `v1_t3`/`v2_t3_deepfix1` (3-file SQLite budget feature) failed verification on lightweight fallback model (`gemini-flash-lite-latest`); isolated sandbox discarded the incomplete edit so live preview stayed HTTP 200. |
| Scenario 4: UI/UX & Mobile responsiveness | PASS (Builder UI) / PARTIAL (Generated App) | Builder UI: `1280x800` `overflowX: false`, `390x844` `overflowX: false`, `0` console/page errors. Generated preview shell: `overflowX: false` on both `1280x800` and `390x844`; inner generated `public/app.js` threw `Cannot set properties of null (setting 'innerHTML')` after failed budget edit rollback baseline. |
| Scenario 5: Pause & Resume recovery | PASS | `mis_df0d95b9-a35` paused cleanly on `v1_t3` when Gemini tried `models/genie-4` (Interactions-API-only HTTP 400). After fixing `registry.js` + `errors.js` + `hub.js`, `POST /api/panel/missions/mis_df0d95b9-a35/resume` returned HTTP 200, resumed the **same mission ID**, preserved `v1_t1: passed` & `v1_t2: passed`, replanned to `v2`, and halted cleanly on repeated failure without corrupting `source/`. |
| Scenario 6: Multilingual UI chat (`vi`, `en`, `ja`, `ar`) | PASS (Shell & Error Cards) | `#langSelect` switched `vi`, `en`, `ja`, `ar` cleanly (`ar` sets `dir="rtl"`), zero horizontal overflow, localized placeholders. Vietnamese message sent in an English UI session now renders Vietnamese quota/failure cards (`cardIsVi` fix in `public/app.js:3828`). |

## Observed Real-User Friction (Honest Findings)
- Paused mission lacked a visible `"Tiếp tục"` / `"Resume"` button directly in the main chat view after page reload (required `POST /api/panel/missions/:id/resume`).
- Vietnamese mission title extraction truncated from the tail when the prompt contained parenthesized `+` syntax (`"thanh tiến độ và cảnh báo vượt mức trên Dashboard)."`).
