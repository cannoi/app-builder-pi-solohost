# Architecture: Old (`v1.38.0`) vs New (`v1.39.0` AI Provider Center)

| Dimension | `v1.38.0` (Before) | `v1.39.0` (After) |
|---|---|---|
| Provider Hub gateway | Single `AIProviderHub` (`src/ai/hub/hub.js`) | Extended in place — zero duplicate gateways |
| Catalog | 17 hardcoded providers in `src/ai/hub/catalog.js` | Data-driven JSON seed (`92` providers, `442` models, `9` quick picks) with Node validator + SHA-256 optional update verifier (OFF by default); all 17 built-in IDs preserved |
| Endpoint safety | Custom `baseUrl` accepted without checks; `X-Personal-AI-Key` sent to every host | `url-guard.js` enforces HTTPS default, localhost/LAN confirmation, blocks link-local/metadata/weird schemes/embedded creds, basic DNS check; `X-Personal-AI-Key` sent ONLY to Personal AI Hub / explicit opt-in |
| Credential vault | Single key per ref, key file co-located with ciphertext | External `AI_HUB_MASTER_KEY` / `AI_HUB_KEY_FILE` support with backward-compatible migration + warning banner, multi-key metadata & revocation tracking, passphrase-encrypted backup/restore (`scrypt` + AES-256-GCM), extended prefix redaction |
| Health states | Legacy `VERIFIED / READY / INVALID / ERROR / UNVERIFIED` | 7 standardized states (`CONNECTED`, `HEALTHY`, `DEGRADED`, `AUTH_ERROR`, `QUOTA_EXCEEDED`, `UNAVAILABLE`, `UNKNOWN`) + on-demand live check |
| Pricing tiers & privacy | None | 6 standardized tiers (`FREE FOREVER`, `FREE TIER`, `TRIAL`, `PAID`, `LOCAL AI`, `UNKNOWN`) + 3 privacy hints (`LOCAL_ONLY`, `STANDARD`, `MAY_LOG_OR_TRAIN`) |
| Model registry | Discovery list + regex caps | Unified live `discover()` + seed merge, per-capability provenance (`probed | api | catalog | name-heuristic`), deprecation detection, bounded daily-cached capability probe (≤3 calls) |
| Routing | Insertion-order bias + basic model score | Modes (`AUTO`, `MANUAL`, `TASK`, `COST_AWARE`, `QUALITY_AWARE`), EWMA latency/error scoring, sliding-window TPM/RPD/RPM tracker, context-window fit, privacy guard, explicit `allowPaidFallback` consent, shadow recommendation log |
| Fallback | Diversity-first ladder | Same-family-first across eligible providers, `Retry-After` cooldown (default 60s), `QUOTA_EXHAUSTED` excluded until reset, no silent PAID fallback |
| Council reviewer | Hardcoded legacy `gemini`/`deepseek` keys | `pickRoles(cfg, db, hub)` picks independent verified reviewer across all hub providers/families (`null` if only 1 provider) |
| Provider UI | Compact Settings dropdown | Simple (default) / Advanced toggle with Connect, Catalog, Routing & Keys, Usage & Health, and 8-step Guide tabs; local letter+color avatars; CC BY 4.0 attribution; zero heavy deps |
| Locales | 14 locales (308 EN / 308 VI keys) | 14 locales preserved (383 EN / 383 VI keys — 100% parity) |
