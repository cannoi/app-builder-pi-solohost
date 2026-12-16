# Upgrade Report — App Builder for Pi SoloHost v1.26.5

## 1. Scope and integrity

- Base archive: `app-builder-pi-solohost-v1.26.4-sustainable-pipeline (1).zip`.
- The archive was extracted and source inspected. No original project files were intentionally deleted.
- Product direction retained: lean international app, multi-language UI, AI responses aligned to the user's message language, and an approachable workflow for non-technical users.
- Release version set to `1.26.5` because the uploaded archive label was v1.26.4 while its internal metadata was inconsistent (`package.json` 1.26.0, `package-lock.json` root 1.15.0, `metadata.json` 1.16.0).

## 2. Implemented changes

### P0 — Preview acceptance and backend contract

1. `src/runtime/acceptance-gate.js`
   - Removed the rule that silently promoted every optional `FAIL` to mandatory.
   - A stage is blocking only when the runtime profile makes it mandatory or the stage explicitly declares `mandatory: true`.
   - Optional failures are retained as partial evidence; `NOT_TESTED` is never rewritten as `PASS`.
   - Decoupled the gate's support-status constants from the runtime orchestrator so the gate can be unit-tested without loading YAML/runtime dependencies.

2. `src/runtime/backend-signals.js` (new)
   - Added executable-source API signal detection.
   - Blueprint existence is still recorded, but blueprint text is not treated as proof that an API route exists.
   - Added `shouldRunBackendQa()` so Backend QA runs only when explicitly required or when executable API evidence and an applicable contract are present.

3. `src/runtime/native-preview.js`
   - Uses the separated backend signal and QA applicability logic.
   - A blueprint alone no longer activates Backend QA.
   - Security scanner exceptions now produce explicit failed security evidence instead of a clean/zero-critical result.

4. Password Manager regression fixture
   - Ran backend signal detection against the uploaded `password-manager-1kh9-project` ZIP after extraction.
   - Observed: blueprint present; executable API routes absent; CRUD routes absent; Backend QA not triggered by blueprint-only metadata.
   - The uploaded blueprint describes a task/SQLite API while the actual application is a browser-side password vault with an Express static/health server. The mismatch is therefore no longer used as an API test contract by default.
   - `src/preview.js` already strips upstream `X-Frame-Options` and CSP response headers in its local Preview proxy path; this existing behavior was inspected and preserved so iframe Preview can embed applications with restrictive origin headers. No change was needed there.

### P0 — AI quota and provider recovery

5. `src/ai/hub/errors.js`
   - Added a distinct `QUOTA_EXHAUSTED` classification for exhausted quota/balance/billing signals, separate from temporary rate limiting.

6. `src/ai/client.js`
   - Recognizes `AI_QUOTA` and `AI_RATE_LIMIT` directly.
   - Passes `preferredTier` and `cooldownProviders` to the gateway.
   - Stops the outer client from replaying the same request after the provider hub has exhausted its own provider/model fallback ladder.

7. `src/ai/gateway.js`
   - Carries routing preferences and cooldown exclusions to the Provider Hub.
   - Legacy fallback skips providers already exhausted or explicitly cooling down.

8. `src/ai/hub/hub.js`
   - Filters cooldown providers before model selection.
   - Honors `preferredTier` in model scoring.
   - Returns structured `providerFailures` containing provider, connection, model, status, code, and message.
   - Persists a bounded 30-minute quota cooldown per connection after confirmed exhaustion.
   - Returns `AI_QUOTA` with retry guidance when all configured connections are still in quota cooldown.
   - Clears quota cooldown after a successful model verification/completion.

9. `src/panel/service.js`, `src/panel/evaluator.js`, `src/panel/failure-class.js`
   - Panel cooldowns now use structured provider failures and use a longer cooldown for quota exhaustion.
   - `AI_RATE_LIMIT` is treated as a provider-environment blocker rather than a code-repair incident, preventing evaluator/repair loops for provider-side failures.

### Release consistency

10. Updated active release metadata and cache/image tags to `1.26.5` in:
    - `package.json`
    - `package-lock.json`
    - `metadata.json`
    - `docker-compose.yml`
    - `SOLOHOST-docker-compose.yml`
    - `solohost/docker-compose.yml`
    - `public/index.html`

11. Aligned package-lock root dependency declarations with `package.json`. `acorn` and `acorn-walk` are runtime dependencies in the lockfile, matching the package manifest.

12. Added `CHANGELOG.md`, `RELEASE_NOTES.md`, this report, and `tests/production-hardening-regression.test.js`.

## 3. Test evidence

### Passed

- Syntax check: 456 JavaScript/MJS/CJS files checked across `src`, `tests`, `scripts`, and `sim-harness`; 0 syntax failures.
- `npm run build`: PASS (`node --check src/server.js`).
- Targeted regression + language + Panel evaluator + provider hub tests: 21/21 PASS.
- New P0 regression suite: 5/5 PASS.
- `npm ci --ignore-scripts --dry-run --offline --no-audit --no-fund`: PASS after lockfile alignment (dry-run only; no packages installed).
- Static secret scan: Builder 0 findings; Password Manager fixture 0 findings. This scanner checks likely hardcoded credentials only and is not a full security audit.
- Password Manager backend signal probe: blueprint present, API/CRUD executable-source signals absent, blueprint-only Backend QA decision false.

### Blocked / not completed

- Full `npm test` did not complete. Test files that import runtime modules requiring `yaml` (and source paths requiring `acorn`) fail to load because dependencies are not installed in this environment.
- Actual `npm ci` could not download packages: npm registry requests returned DNS `EAI_AGAIN`; npm then reported an internal exit-handler error. This is an environment/network blocker, not evidence that the source tests pass.
- Password Manager Express server was not started because `express` is not installed in the environment.
- Browser E2E was not run: a system Chromium executable exists, but the Playwright package is unavailable.
- WebCrypto, IndexedDB, vault creation/lock/unlock, and persistence-after-reload were not browser-verified.
- Docker build, GHCR publish, SoloHost installation, and remote worker integration were not run because Docker/Podman CLI and publish credentials are unavailable.
- No real provider credentials were supplied; quota recovery was tested with deterministic mocked provider adapters, not live Gemini/DeepSeek accounts.

## 4. Existing internationalization retained

- The existing UI locale system contains 14 locale dictionaries and RTL switching support.
- Existing chat language resolution prioritizes the user's message language, then selected UI locale, then browser language, then English.
- The relevant language/chat tests passed. No locale dictionary or user-facing language behavior was removed or rewritten.

## 5. Remaining work before a production-grade sign-off

1. Install dependencies in a network-enabled environment and run the complete test suite.
2. Run the Password Manager through Native Preview with Express installed and verify HTTP, iframe rendering, WebCrypto, IndexedDB, vault lifecycle, and reload persistence using Playwright.
3. Run full Preview matrix across static, Vite, Node, SSR, Python, and database-backed fixtures.
4. Run live provider integration with controlled quota/rate-limit responses and verify mission pause/resume from a real persisted task context.
5. Run dependency vulnerability audit, sandbox isolation tests, ZIP traversal/bomb tests, SSRF and process/resource isolation tests.
6. Run Docker build, SoloHost manifest validation, and deployment smoke tests in the target release environment.
7. Benchmark Create/Improve/Upgrade end-to-end with real provider calls and compare AI call count, wall-clock time, and repair-loop progress.

## 6. Compatibility and preservation

- No existing feature directories were intentionally removed.
- No Docker socket, privileged mode, host networking, or host filesystem mount was added.
- No provider credentials or user data were added to the archive.
- The changes are focused on Preview applicability, quota handling, regression tests, and release metadata. Full production readiness is not claimed until the blocked checks above pass.
