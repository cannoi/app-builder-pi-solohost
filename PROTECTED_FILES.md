# Protected Files & Invariants (`v1.37.0`)

These paths and behaviors are protected during the `v1.36.2` → `v1.37.0` upgrade. None may be modified unless strictly required, minimal, and accompanied by a full 6-part justification (file path, exact reason, failed non-modifying alternatives, blast radius, verification result, rollback plan).

## 1. Strictly Protected Paths (Target: 0 Modifications)

| Path / Pattern | Purpose | Status |
|---|---|---|
| `src/i18n/**` | Backend localization for all 14 supported UI locales | Protected (do not modify) |
| `public/locales/**` | Frontend localization catalogs (14 locales) | Protected (do not modify) |
| `src/ai/language.js` | User language detection & multilingual chat reply instructions | Protected (do not modify) |
| `src/ai/providers/gemini.js` | Gemini provider integration | Protected (do not modify) |
| `src/ai/providers/deepseek.js` | DeepSeek provider integration | Protected (do not modify) |
| `src/ai/hub/**` | Multi-key AI provider hub & credential routing | Protected (do not modify) |
| `src/ai/gateway.js` & `src/ai/client.js` | Core AI gateway & HTTP client | Protected (do not modify) |
| `solohost/**` | Pi SoloHost packaging templates | Protected (do not modify) |
| `docker-compose.yml`, `Dockerfile`, `config_options.yml`, `SOLOHOST-*.yml` | SoloHost / GHCR deployment descriptors | Protected (do not modify) |
| `src/release/**` | SoloHost & GitHub/GHCR release generators | Protected (do not modify) |
| `public/index.html`, `public/app.js`, `public/styles.css`, `public/*.js` | Simple user-facing Builder UI | Protected (do not modify) |
| `metadata.json` (`name`) | Applet identity (`"App Builder — Pi SoloHost"`) | Protected (never rename) |
| `projects/**` | User-created and imported applications | Protected (never alter; excluded from release ZIP) |
| `data/**`, `.env` | Runtime state, SQLite DB, user credentials/secrets | Protected (never inspect secrets; excluded from release ZIP) |

## 2. Preserved Security & Data-Protection Guardrails
- `src/projects/protection.js` (project vault backup & verified restore) — read-only reuse via `isVaultPath` / `assertSafeProjectPath`.
- `src/panel/scope.js` (`FORBIDDEN` regexes for `.env*` secrets, `.git/`, `.ssh/`, `node_modules/`, keys/credentials, `workspace/`, `projects/`, outside-workspace paths) — never weakened.
- `src/engineering/executor/policy.js` (command denylist / named-command allowlist) — never weakened.
- `src/qa/browser/capabilities/screenshot.js` (secret-in-DOM omission) & `safety.js` (destructive-action guard) — reused by `session.js`.
- `tests/fixtures/bubbletea-express/**` — untouched so `scripts/benchmark-qa-v136.mjs` remains directly comparable.

## 3. Verification Rule
At Phase 6, every file in `src/i18n/`, `public/locales/`, `src/ai/providers/`, `src/ai/hub/`, `solohost/`, root SoloHost configs, `src/release/`, `src/runtime/app-data-inspector.js`, `public/` UI files, and `metadata.json` will be SHA-256 compared against `/tmp/baseline-v1.36.2.zip` to prove zero unintended modifications.


## Completed-work lock (v1.51.8)

After a plan step or improve cycle succeeds, App Builder records deliverables in:

`metadata/completed-work-lock.json`

Protected by default during later repairs:

- `public/images/**`, image assets (png/jpg/webp/svg)
- Gallery/seed patterns (`seedPhotos`, `imageUrl`, `/api/photos`)
- API routes and features listed in the lock file

Repair prompts receive a **COMPLETED-WORK LOCK** block and must apply surgical fixes only.
