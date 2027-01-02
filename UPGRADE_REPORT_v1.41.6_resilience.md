# UPGRADE REPORT — App Builder for Pi SoloHost (v1.41.6 Session Resilience)

## 1. Real Forensic Findings (`data/factory.db` + `projects/`)
- **Total AI calls:** 82 (`73` ok, `9` failed) · `944,976` tokens · `894.9s` total (`565.5s` / **63.2%** wasted on 9 failed/timed-out calls).
- **`du-lich-pro`:** 62 calls, `843,783` tokens (89.3%). Root cause: `[APPROVED PLAN ...]` embedded inside `idea` caused `template-match` to clone **`gitea`** (`score = 41`, 75 Go/Fomantic files), `repair-ledger.json` patched `NODE_MODULE_MISSING:imagemin-zopfli` 5×, `chat.json` bloated to `1.77 MB` (2× 685 KB Go SSH-key dumps), `source/` ended with `0` files.
- **`phong-kham-xanh`:** 10 calls (`4` ok / `6` failed), `464.5s` wasted on timeouts, matched wrong template (`std-business-crm`), `14` files trapped in `metadata/drafts/` while `source/` had `0` files.
- **Hanging calls:** 7/9 failed calls were `gemini-3.5-flash` averaging `78.7s` (max `144.5s`) with no per-attempt cap for non-interactive agent calls.
- **Routing:** `50/82` calls (61%) hit `flash-lite` models.

## 2. Fixes Applied
- **Clean idea vs. approved plan (`public/app.js`, `src/api/routes.js`, `src/jobs/pipeline.js`):** Stopped concatenating `[APPROVED PLAN ...]` into `message`. Sent `approvedPlanText` separately; skipped redundant `USER_CHAT` preflight when `approvedPlan === true`.
- **Safe template matching (`src/templates/library.js`):** Added `NON_AUTO_MATCH_TEMPLATES` (`gitea`, `vaultwarden`, `uptime-kuma`, `filebrowser`, `changedetection`, `homepage`, `hello-ai-app`, `sandbox-benchmark`), stripped `[APPROVED PLAN ...]` before scoring, raised confidence threshold to `score >= 55 && relevance >= 16`.
- **Fast failover timeouts (`src/ai/hub/hub.js`):** Added non-interactive `perAttemptCap` (`30s` default, capped `<= 35s`) and `totalBudget` (`95s` default) so stalled models fail over instead of hanging 78–144s.
- **Bounded `chat.json` (`src/projects/manager.js`):** Capped stored `chat.json` message length to `4000` chars with truncation notice.
- **Context-aware continuation (`src/api/routes.js`, `src/jobs/post-gen-normalizer.js`, `public/app.js`):** Added `POST /api/projects/:id/resume`, natural continuation intent routing (`"tiếp tục tạo app"`, `"tiếp tục"`, `"làm tiếp"`, `"chạy tiếp"`, `"resume"`, `"continue"`), and `recoverDraftFilesIfEmpty()` (restores newest valid draft into empty `source/`, skips `.gitea`/`.air.toml` dumps, never overwrites non-empty `source/`).
- **Deterministic post-generation normalizer (`src/jobs/post-gen-normalizer.js`, `src/jobs/pipeline.js`):** Pins wildcard deps (`express: "*"` → `"^4.21.2"`), ensures non-empty `public/index.html`, injects baseline UI-kit `:root` CSS vars when missing, warns if `/api/health` or `/health` missing, marks incomplete on `create_failed`, and tightens `repairLedger` budget (`maxDeterministicAttempts: 1`, `maxAiAttemptsPerFingerprint: 1`).
- **UI polish (`public/app.js`, `public/styles.css`, `public/index.html`):** Hidden `#btnPublish` in Simple Mode until `body.has-live-preview` is set (synced inside `setLive()`), added keyboard arrow/`Home`/`End` support and ARIA value attributes to `#workspaceSplitter`, bumped cache-busting to `?v=1.41.6d`.

## 3. Protected Invariants
- Preserved: `src/i18n/`, `public/locales/`, `src/ai/providers/`, `solohost/`, `src/ai/hub/data/*` (96 providers, 441 models, 9 best picks).
- Did NOT recreate deleted `templates/domains/commerce/data/seed.json`.
- Did NOT leak `GEMINI_API_KEY` or root `data/` into the release ZIP.

## 4. Verification
- `node --check` on all 7 modified JS modules: **PASS (`SYNTAX_OK`)**.
- `npm run lint`: **PASS (`3/3`)**.
- Guard & unit test suite (`v1414-upgrade-guards`, `v1416-session-resilience`, `v1416-orchestrator-hub-guards`, `ai-provider-center`, `no-undeclared-identifiers`, `v1392-hub-and-ux`, `v1416-hub-routing`, `v1416-phase0-f2-f6`): **PASS (`50/50`)** after fixing constructor arg in new test.
- Live server HTTP checks (`/`, `/styles.css?v=1.41.6d`, `/app.js?v=1.41.6d`, `/api/status`, `/api/ai/catalog/full`): **PASS (`200 OK`)**.
- Live multi-turn AI E2E generation (real provider quota): **NOT_TESTED** (requires user's live API quota).
- Windows PowerShell launcher execution (`start-windows.ps1`): **NOT_TESTED** (`pwsh` not installed locally).
