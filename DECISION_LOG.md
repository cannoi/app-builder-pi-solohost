# Decision Log — AI Provider Center (`v1.39.0`)

1. **Extend existing `AIProviderHub` (no second gateway)**: Keeps migration simple, avoids breaking `PanelService`, `AIGateway`, or existing tests.
2. **Offline validated JSON seed instead of runtime GitHub fetching**: Works offline on Raspberry Pi, eliminates upstream breakage/tampering risk, and documents CC BY 4.0 attribution (`ATTRIBUTION.md` + `THIRD_PARTY_LICENSES`).
3. **Catalog is prior knowledge; live probe is truth**: Seed data includes `verified` dates and >45-day staleness warnings; `discover()` + `probeModel()` govern real availability.
4. **Preserve all 17 built-in provider IDs**: `PROVIDER_CATALOG` continues exporting the 17 built-in IDs for backward compatibility, while `FULL_PROVIDER_CATALOG` exposes all 92 entries.
5. **Mistral marked `tier: 'unknown'`**: Rather than guessing an unverified free quota, Mistral stays honest as `UNKNOWN` until the user checks Mistral's official page.
6. **DeepSeek allowed despite appearing in `ended.json`**: It appears in `ended.json` only for its discontinued *free* tier; as a built-in `PAID` provider it remains valid and never enters auto-fallback without explicit user consent.
7. **Header gating (`X-Personal-AI-Key`)**: Restricting `X-Personal-AI-Key` strictly to Personal AI Hub endpoints stops leaking credentials via extra headers to third-party APIs.
8. **Conservative backup separation**: Keeping `ai-provider-hub.key` backward-compatible avoids losing existing user credentials while surfacing an explicit warning and offering `AI_HUB_MASTER_KEY`, `AI_HUB_KEY_FILE`, and passphrase-encrypted backup/restore.
9. **Default Simple UI + Advanced toggle**: Ordinary users see a clean Connect/Catalog/Guide flow; power users toggle Advanced for Routing & Keys, Multi-key, and Encrypted Backup.
10. **Preserve all 14 locales**: Added 75 new keys with exact EN/VI parity (383/383) and clean EN fallback for the other 12 locales so no raw keys render.
