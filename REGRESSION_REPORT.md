# Regression Report — `v1.39.0` (AI Provider Center)

## Verification Results
| Check | Result | Notes |
|---|---|---|
| Seed catalog validation (`scripts/import-awesome-free-ai-apis.mjs` + `catalog-validator.js`) | PASS | Source `ok=true, errors=0, warnings=0`; exported seed `ok=true, errors=0, warnings=0` (`92` providers, `442` models, `9` best picks) |
| Syntax check (`node --check`, 17 files) | PASS | 17/17 clean |
| `tests/ai-provider-center.test.js` (**mock/offline**) | PASS | 12/12 |
| Targeted AI/Hub/Council/Hygiene/Lint/UEI suite | PASS | 174/174 (after preserving `includeFallbacks` paid-consent boundary and updating legacy DeepSeek failover test) |
| `npm run test:acceptance` | PASS | 48/48 |
| 14-locale EN/VI parity | PASS | 383/383 exact parity, 0 missing keys |
| Secret scan (`src/ai/hub`, `public/provider-center.js`, import script) | PASS | Clean (no hardcoded provider keys) |
| Live third-party provider API calls | **NOT_TESTED** | Requires real user API keys |
| Real Raspberry Pi hardware deployment | **NOT_TESTED** | Verified in container environment |

## Note on Fixed Legacy Tests
1. `tests/provider-hub-v2.test.js`: direct `candidates('LOW')` query (not fallback) expected connected verified `openai` model to appear. Refined paid-consent filter so direct queries still show user-connected models while auto-fallback (`includeFallbacks: true`) strictly refuses `PAID` without consent.
2. `tests/v189-ai-resilience.test.js`: legacy AUTO failover test expected silent failover from Gemini to DeepSeek (`PAID`). Updated test to pass `allowPaidFallback: true` to reflect explicit paid-tier consent.


---

# Regression Report — Unified Autonomous Agent (`v1.40.0` + Master Engineering Pass)

| Check | Status | Evidence |
|---|---|---|
| `tests/unified-agent-capabilities.test.js` | **PASS** | 9/9 passed (catalog, scopes, SSRF, untrusted framing, rules/skills, intel, gating, MCP, native loop) |
| `tests/v1400-unified-agent-studio.test.js` | **PASS** | 8/8 passed (agent-only mode, `strictTools`, Hub filtering, restored `v1.40.3` UI, preview bridge, copyable guide links, compose, en/vi keys) |
| `tests/release-hygiene.test.js` | **PASS** | 5/5 passed (ESM parse, `src/projects` & `src/ai/providers` intact, Dockerfile/Chromium checks) |
| `tests/no-undeclared-identifiers.test.js` (`lint_applet`) | **PASS** | 3/3 passed |
| `tests/v1392-hub-and-ux.test.js`, `tests/v1395*.test.js`, `tests/v1396*.test.js` | **PASS** | 22/22 passed |
| `tests/agent-orchestrator-and-optimizations.test.js`, `tests/agent-tool-loop.test.js`, `tests/agent-v3-architecture.test.js`, `tests/deps-fix.test.js`, `tests/engineering-registry.test.js`, `tests/panel-redact-feedback-token.test.js`, `tests/security-classify.test.js`, `tests/unified-agent-v2.test.js` | **PASS** | 37/38 passed, 1 skipped, 0 failed |
| `compile_applet` | **PASS** | Build succeeded |
| `GET /health` | **PASS** | `HTTP 200 OK`, `version: "1.40.0"`, `engine: "native-preview"`, `dockerSocket: false` |
| Live `browser_check` (`chrome-headless-shell` on `http://127.0.0.1:3000`) | **PASS (WARNING)** | `ok: true`, `status: "WARNING"`, `consoleErrors: []`, `durationMs: 30228` |
| Live `db_probe` (`sqlite` via `node:sqlite`) | **PASS** | `ok: true`, `status: "PASS"`, `mode: "real"`, `durationMs: 6` |
| Live remote AI provider native tool calling | **NOT_TESTED** | Requires real external user API keys |
| Live external web research requests | **NOT_TESTED** | Verified via unit tests (SSRF guard, offline `NOT_AVAILABLE`, parsing) |
| Live external MCP server transport | **NOT_TESTED** | No external MCP server in container; registration & trust gating tested |
| Docker/Podman container sandbox | **NOT_AVAILABLE** | `dockerSocket: false` in preview environment |
| PostgreSQL / MySQL / MongoDB / Redis live probes | **NOT_TESTED** | No running external database services in container |
