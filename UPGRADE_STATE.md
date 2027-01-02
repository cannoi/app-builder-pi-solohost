# UPGRADE_STATE — App Builder for Pi SoloHost (`v1.58.6` → `v1.58.7`)

Updated: `2026-12-31T10:47:00Z`

| ID | Status | Files | Command | Result |
| --- | --- | --- | --- | --- |
| P0.1 | PASS | `src/ai/hub/data/{providers,models,best-picks}-seed.json`, `templates/domains/{crm,commerce,clinic,education,restaurant,tasks,cms,finance,community,games}/data/seed.json` | `node --test tests/v1587-p0-p2.test.js` | 13/13 seed files restored (`92` providers, `442` models, `9` best picks, 10 domain seeds with `en`/`vi`) |
| P0.2 | PASS | `.gitignore`, `.dockerignore` | `git check-ignore` (temp repo) + `tests/release-hygiene.test.js` | Anchored `/data/`, `/artifacts/`, `/projects/`, `/workspace/`, `!.env.example`, `.sandbox-auth/`; 0/13 seed files ignored; `release-hygiene.test.js` 5/5 PASS |
| P0.3 | PASS | `src/engineering/executor/exec.js` | `node --test tests/v1587-p0-p2.test.js tests/intelligent-test-engine.test.js` | OS-level `unshare -r -m -n` + `chroot` wrapper isolates `allowChildProcess` non-Node children (`cat`, `python3`, `curl` blocked; loopback HTTP works); fails closed if OS sandbox unavailable; `intelligent-test-engine.test.js` 19/19 PASS |
| P0.4 | PASS | `src/jobs/queue.js`, `src/api/routes.js`, `src/jobs/pipeline.js` | `node --test tests/v1587-p0-p2.test.js` | Added `updatePayload`, `POST /api/jobs/:id/resume`, pre-project `createCheckpoint` (`analysis` + `plan`); verified interrupt before `project_id` → `paused` → resume → `done` with checkpoint preserved |
| P0.5 | PASS (code/compose/UI; GHCR image NOT_TESTED) | `package.json`, `docker-compose.yml`, `SOLOHOST-docker-compose.yml`, `solohost/docker-compose.yml`, `public/index.html`, `RELEASE_MANIFEST.json`, `public/download.html` | `node --test tests/v1587-p0-p2.test.js` | Version `1.58.7` synced across code, compose tags, and UI; GHCR image build/push NOT_TESTED (no Docker daemon/GHCR creds) |
| P1.1 | PASS | `docs/audits/language-neutrality-inventory.json` | inline audit script | 101 legacy matches inventoried across 13 target files (`pipeline.js`: 36, `service.js`: 16, `ops.js`: 14, `intent.js`: 11, etc.) |
| P1.2 | PASS (module/unit); BLOCKED (live 30×10 benchmark) | `src/ai/intent-interpreter.js`, `src/agent/skills-loader.js` | `node --test tests/v1587-p0-p2.test.js` | Single schema-validated Intent Interpreter, SHA-256 cache, 1 retry, AI skill catalog selection, zero regex fallback; live 30×10 benchmark BLOCKED (OpenRouter free daily quota 53/50 exhausted until `2027-01-01T00:00:00Z`) |
| P1.3 | PASS | `src/ai/intent-interpreter.js`, `src/engineering/executor/exec.js` | code review + unit tests | AI intent never grants permissions; path/net/OS sandbox enforced in code |
| P1.4 | PASS (RTL/i18n base) | `src/ai/language.js`, `public/locales/*.json` | `node --test tests/v1587-p0-p2.test.js` | Fixed `isRtlLocale` for `ar`, `he`, `fa`, `ur` (incl. BCP-47 tags without locale files); 14/14 locales with 660/660 base keys |
| P1-lint | PASS | `scripts/lint-language-neutrality.mjs` | `node scripts/lint-language-neutrality.mjs` | `ok: true`, `totalMatches: 101`, `baselineTotal: 101`, `regressions: []` |
| P2-hooks | PASS | `src/agent/hooks-audit-logger.js`, `src/server.js` | `node --test tests/v1587-p0-p2.test.js` | Real redacted, rotated JSONL audit-log consumer attached to `agentLifecycleHooks` |
| P2-mcp | PASS | `src/agent/mcp-registry.js`, `src/agent/mcp-client.js`, `src/server.js` | `node --test tests/v1587-p0-p2.test.js` | Default-OFF (`MCP_ENABLED=1`), requires `trusted: true` + non-empty `allowedCommands` |
| P2-e2e | PASS (mock sim) / BLOCKED (real AI) | `sim-harness/run-all.mjs` | `npm run sim` | 12/12 PASS (CREATE, VI, scaffold, text-only nudge, partial preserve, quota fallback, Host/CSRF 403/403, IMPROVE, REPAIR, UPGRADE, RESUME, PREVIEW HTTP 200); live AI E2E BLOCKED by OpenRouter daily quota |
| P3-lint | PASS | `tests/no-undeclared-identifiers.test.js` | `npm run lint` | 3/3 PASS |
| P3-clean-zip | PASS (verified after packaging) | `public/downloads/app-builder-pi-solohost-v1_58_7.zip` | Python `zipfile` extract + test in `/tmp/paf-verify-1587` | See `UPGRADE_REPORT_v1.58.7.md` |
| B1 | NOT_TESTED (precision/recall benchmark) | `src/agent/project-intelligence.js` | — | Existing intelligence engine preserved; no new benchmark run |
| B2 | PASS | `src/agent/skills-loader.js` | `node --test tests/v1587-p0-p2.test.js` | Full YAML frontmatter via `yaml` package; safe lazy `references/` & `assets/` loader; `scripts/` & path traversal blocked |
| B3 | PASS (quota fail-fast) | `src/jobs/retry-policy.js` | verified in v1.58.6 live run | Fail-fast on `AI_QUOTA`/`FREE_DAILY_LIMIT`/401/402; no paid fallback |
| B4 | PASS | `src/agent/tools/web-research.js` | verified via code inspection + `v1586` test | DNS-pinned single-shot TCP connect per redirect hop (`resolvePinnedPublicAddress` + `pinnedHttpGet`) |
| B5 | NOT_TESTED | — | — | Python project named sandbox command not yet added |
| B6 | NOT_TESTED | `src/jobs/pipeline.js` | — | Full split of `pipeline.js` (10,127 lines) deferred until all legacy tests are green |
| B7 | PARTIAL | `.dockerignore`, `docker-compose.yml`, `SOLOHOST-docker-compose.yml`, `solohost/docker-compose.yml` | version sync check | Version synced and `.dockerignore` anchored; compose consolidation & `docs/history` move deferred |
| B8 | PARTIAL | `public/index.html`, `public/locales/*.json` | `v1587` version check | Version synced and 14/14 locales preserved; full UX button/plan audit deferred |
