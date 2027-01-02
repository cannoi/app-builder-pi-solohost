# Phase 1 Audit — AI Provider Center Upgrade (`v1.38.0` → `v1.39.0`)

## 1. Scope & Deployment Model
- **Product**: App Builder for Pi SoloHost (`pi-app-factory`, current `v1.38.0`).
- **Tenancy model**: Single-device / single-operator Pi SoloHost web app (`src/server.js`, `src/storage/db.js`, SQLite `factory.db` with `settings` table). No multi-user login or tenant isolation layer is present, so we do **not** invent unnecessary multi-tenancy.
- **Personal AI Hub**: Optional SoloHost companion service (`public/ai-hub-sdk.js`) communicating via OpenAI-compatible `/v1` or `/api/v1/*` with `X-Personal-AI-Key` and `X-SoloHost-App-ID` headers. It is treated as a connection type managed by `AIProviderHub`, **not** a second competing gateway.
- **I18n**: 14 UI locales (`ar, de, en, es, fil, fr, hi, id, ja, ko, pt-BR, tr, vi, zh`), currently 308 keys in `en.json` and 308 keys in `vi.json`. All 14 locales are preserved; EN/VI maintain 100% parity for all added keys.

## 2. Reference Repository Audit (`awesome-free-ai-apis`)
- **Source**: `https://github.com/RitOnchain/awesome-free-ai-apis` (shallow clone analyzed locally, removed before packaging).
- **Dual license**: Code = MIT; written content & `data/*.json` = **CC BY 4.0** (attribution required with link back + modification note).
- **Dataset counts**:
  - `data/providers.json`: **89** providers (`permanent`: 32, `renewable`: 29, `trial`: 28; `openai_compatible`: 84 true / 5 false; `card`: 7 true / 82 false).
  - `data/models.json`: **504** models.
  - `data/best-picks.json`: **9** quick-pick recommendations.
  - `data/ended.json`: **26** ended free offerings (used to exclude stale entries during import validation).
  - `data/changes.json`: **259** historical changes (shows rapid decay — catalog is *prior knowledge*, truth is `discover()` + `probeModel()`).
- **Validation script (`scripts/validate.py`)**: Enforces kebab-case ID, valid HTTP/HTTPS URLs, `YYYY-MM-DD` `verified` date, tier enum, required `free_offer`/`quota`, OpenAI-compatible `base_url`, and blocks closed models (`claude`, `gpt-[4-9]`, `gpt-4o`, `grok`, `o1-/o3-/o4-`) outside owner platforms.

## 3. Existing Codebase Integration Points
| Area | File | Current State | Action |
|---|---|---|---|
| Provider Hub core | `src/ai/hub/hub.js` | Single-state connection list, insertion-order tie-break, diversity-first fallback, no paid consent, no TPM/RPD window | Extend in place |
| Provider catalog | `src/ai/hub/catalog.js` | 17 hardcoded providers | Extend to load validated JSON seed + preserve all 17 IDs |
| OpenAI-compat client | `src/ai/hub/openai-compat.js` | Sends `X-Personal-AI-Key` to every host; no baseUrl guard; ignores response rate-limit headers | Harden header gating + URL guard + return headers/usage |
| Credential vault | `src/ai/hub/credentials.js` | AES-256-GCM with key file beside ciphertext; single key per ref; no backup/restore | Add external key env/file option, backup warning, passphrase backup/restore |
| Error classification | `src/ai/hub/errors.js` | `classifyProviderError`, `parseRetryAfterMs` | Extend to accept response headers + map to 7 health states |
| Pacer | `src/ai/hub/pacer.js` | Serialized per-provider queue + 429 exponential cooldown | Keep intact |
| Council | `src/ai/council.js` | Hardcoded to legacy `gemini`/`deepseek` keys | Extend `pickRoles(cfg, db, hub)` to use verified hub connections |
| Gateway | `src/ai/gateway.js` | Wraps `AIProviderHub`, logs usage into `ai_requests` | Minor pass-through for routing options & usage breakdown |
| API routes | `src/api/routes.js` | `/api/ai/hub`, `/discover`, `/connect`, `/refresh`, `/remove`, `/models/import`, `/routing` | Extend existing routes (no second gateway) |
| Cost tracker | `src/qa/cost-tracker.js` | AsyncLocalStorage call/byte/launch tracker | Keep intact; integrate hub usage summary |
| Redaction | `src/engineering/redact.js`, `src/panel/redact.js` | Covers `AIza`, `sk-`, `ghp_`, `xox`, `npm_`, URL creds | Add hub key redaction helper covering additional provider prefixes |
| Provider Center UI | `public/index.html`, `public/app.js`, `public/styles.css` | Compact Settings modal with provider dropdown, key input, model input, list | Upgrade into tabbed Simple/Advanced AI Provider Center (zero heavy deps) |
| Locales | `public/locales/*.json` | 14 locales (308 EN / 308 VI keys) | Additive keys only; EN/VI 100% parity |

## 4. Protected Files (Untouched)
- `src/ai/providers/*` (Gemini, DeepSeek adapters)
- `solohost/*`
- `Dockerfile`, `config_options.yml`, `SOLOHOST-config_options.yml`
- `src/panel/provider-failure.js` and `provider_paused` contract
- `src/qa/cost-tracker.js`
- Persistent Task Context & Evidence Contract modules

## 5. High-Priority Risks Identified
1. **Unintended header forwarding**: `X-Personal-AI-Key` was sent to every OpenAI-compatible endpoint instead of only Personal AI Hub / explicit opt-in connections.
2. **Unvalidated custom endpoint URL**: `custom.baseUrl` accepted arbitrary schemes/hosts without checking protocol, embedded credentials, link-local, or cloud metadata addresses.
3. **Co-located encryption key**: `ai-provider-hub.key` lives in the same `data/` directory as ciphertext; users backing up `data/` copy both together.
4. **Silent routing / fallback surprises**: No explicit paid-tier consent flag, no sliding-window TPM/RPD exclusion, and insertion-order bias when EWMA latency/error data could guide selection.
5. **Rapid free-tier churn**: 26 ended providers recorded in the reference repo prove the catalog cannot be treated as live availability without `discover()` + `probeModel()`.
