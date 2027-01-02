# REMAINING GAP CLOSURE REPORT

## App Builder for Pi SoloHost — ZIP baseline package metadata 1.53.0

**Execution date:** 2026-12-28  
**Source:** uploaded `app-builder-pi-solohost.zip`  
**Work mode:** extracted copy; original ZIP was not modified  
**Package version:** kept at `1.53.0`; no release version bump was made  
**Overall status:** P0 fixes and selected P1 integration gaps completed; full release certification is BLOCKED by missing network dependencies and unavailable Docker/Podman runtime.

---

## 1. Baseline and evidence rules

- Original ZIP integrity check: PASS.
- ZIP entries at extraction: 1,371.
- `package.json` and `package-lock.json` identify package `pi-app-factory` version `1.53.0`.
- The archive also contains later-dated upgrade documentation and asset cache-bust references (`UPGRADE_REPORT_v1.55.0.md`, `public/app.js?v=1.55.1`). These do not change the package metadata version. No version bump was inferred or applied.
- Node.js runtime used for local checks: 22.16.0.
- `npm ci` did not complete: DNS/network access to `registry.npmjs.org` failed and the install timed out. Dependencies such as `yaml` and Playwright were therefore not fully installed. No full `npm test` result is claimed.
- Docker and Podman executables were not available. Compose runtime/build and Raspberry Pi ARM64 deployment are NOT_TESTED.

Evidence labels used below:
- **VERIFIED:** executed test or runtime result in this workspace.
- **CODE-VERIFIED:** traced through implementation and source references, but no live external service was used.
- **BLOCKED:** the required tool/dependency/environment was unavailable.
- **NOT_TESTED:** no runtime evidence was collected.

## 2. Confirmed gaps and fixes applied

### P0-A — Locked model repeated after HTTP 429

**Finding:** `AIProviderHub.execute()` had a special short-rate-limit retry path for an explicitly locked model. This could silently send a second request to the same model after a 429, even though the user had selected and locked that model.

**Fix:** removed the hidden same-model retry. The locked selection now returns the classified failure/cooldown information to the caller; the user can decide when to retry or select another model. Auto-mode failover for unlocked selections remains unchanged.

**Files:**
- `src/ai/hub/hub.js`

**VERIFIED:** `tests/v1425-model-picker-lock.test.js` — 7/7 PASS, including locked-model no-fallback behavior and Auto-mode failover preservation.

### P0-B — Python B3 evidence not consumed by IMPROVE prompts

**Finding:** `taskCtx.pythonIntelContext` was computed and recorded, but the focused B3 evidence was not included in both the standard IMPROVE prompt context and the Unified Action Loop context.

**Fix:** passed the bounded evidence block into:
- the unified action-loop `contextBits`; and
- the standard IMPROVE `intelParts` / `effectiveFeedback` path used by edit prompts.

The inserted context is capped at 1,000 characters and labeled as evidence, not instructions. The existing Python engine remains the producer; no new sidecar or package was added.

**Files:**
- `src/jobs/pipeline.js`
- `tests/gap-closure-integration.test.js`

**VERIFIED:** source-wiring regression test passes. The Python Engineering Intelligence B1–B7 suite also passes in the focused test run. Live Gemini/DeepSeek consumption of this prompt was not tested without provider credentials.

### P0-C — Ten domain templates lacked their expected starter seed files

**Finding:** the domain server already reads `data/seed.json` and calls `seedIfEmpty()` for each blueprint entity, and the existing H0 test expected seed files for all ten domains. The files were absent in the uploaded archive.

**Fix:** added schema-aligned English starter records for every entity in:
- `clinic`
- `cms`
- `commerce`
- `community`
- `crm`
- `education`
- `finance`
- `games`
- `restaurant`
- `tasks`

Seed rows use example/test data and are inserted only when the corresponding entity table is empty, using the existing idempotent `seedIfEmpty()` implementation.

**Files:** ten new `templates/domains/*/data/seed.json` files; `tests/gap-closure-integration.test.js`.

**VERIFIED:** all ten templates were instantiated with isolated temporary SQLite data directories; all expected entity tables received seed rows. Existing H0 test passes.

### P0-D — Independent plan critic lost template and change-contract context

**Finding:** the first planning prompt received `templateBlueprintBrief` and `changeSpecBrief`, but the independent plan-critic prompt received only the plan and generic recon. The critic could therefore revise tasks without the selected template's real files/routes or the KEEP/MODIFY/ADD contract.

**Fix:** passed a bounded template blueprint and change specification into the critic prompt, preserving the same evidence and task constraints across planning and review.

**Files:**
- `src/panel/planner.js`

**VERIFIED:** `tests/v1500-hybrid-adaptive-planning.test.js` — 9/9 PASS in the focused run.

### P1-A — Root `.gitignore` patterns could exclude nested runtime/source data

**Finding:** unanchored `artifacts/` and `data/` patterns in the root `.gitignore` were broader than the root runtime folders they were intended to exclude. The release-hygiene test detected this.

**Fix:** changed them to `/artifacts/` and `/data/`, preserving nested source/template data directories.

**Files:**
- `.gitignore`

**VERIFIED:** `tests/release-hygiene.test.js` — 5/5 PASS; release-tree audit reports no missing must-keep paths or template references.

### P1-B — Remote sandbox worker existed in code but was absent from deployment Compose manifests

**Finding:** `RemoteSandboxWorker`, `sandbox-worker-server.js`, and `sandbox-egress-proxy.js` existed, and the engineering roadmap described Compose sidecars. However, the uploaded root `docker-compose.yml` and `SOLOHOST-docker-compose.yml` contained only `app-builder`. Therefore the worker was not configured by default and `BUILDER_SANDBOX_WORKER_URL` was unset.

**Fix:** added the worker and egress relay services to the root and SoloHost Compose manifests:
- `sandbox-worker` runs the existing worker server from the App Builder image;
- `sandbox-egress` exposes only the fixed authenticated relay route and allow-listed CONNECT proxy internally;
- a private `sandbox_internal` network isolates the worker from the Builder's default network;
- the Builder mounts the generated token volume read-only;
- worker/relay ports are not published to the host;
- worker root filesystem is read-only, temporary workspace uses bounded tmpfs, CPU/RAM/PID limits are declared, and capabilities are dropped with only the worker-required set restored;
- `BUILDER_SANDBOX_MODE=auto` preserves the existing visible local fallback when the remote worker is unavailable.

The worker token parent directory is now group-traversable only by the Builder node group (0750); the token file is group-readable only (0640). This closes the case where a readable token file remained inaccessible because its parent directory was mode 0700.

**Files:**
- `docker-compose.yml`
- `SOLOHOST-docker-compose.yml`
- `src/runtime/sandbox-worker-server.js`
- `docker/Dockerfile.builder` (adds Python 3 to the backup Builder image for Python app verification)
- `tests/sandbox-worker-server.test.js`
- `tests/sandbox-compose.test.js`

**VERIFIED:** both modified Compose manifests parse with PyYAML; focused worker/client/proxy/Compose/task-sandbox/scope tests pass 31/31. Token directory/file permissions are tested when running as root.

**NOT_TESTED:** Docker/Podman `compose config`, image build, service startup, actual network path, Chromium-in-worker execution, and SoloHost sidecar import. PyYAML parsing and unit tests are not a substitute for live Compose verification.

**Protection:** `solohost/` was restored from the original ZIP and left unchanged. Only the root and top-level `SOLOHOST-docker-compose.yml` deployment manifests were updated.

## 3. Existing components verified as present (not rebuilt)

- Unified runtime defaults to `unified` in `src/agent/runtime-mode.js`.
- Project Model v2 includes deterministic inventory, dependency graph, route/database relationships, impact analysis, incremental refresh and stale detection.
- Python Engineering Intelligence B1–B7 is present and its focused contract/behavior tests pass.
- Tool-calling-first CREATE behavior and maintenance JSON/recipe tiers are covered by existing hybrid tests.
- Transactional per-task source workspace and patch promotion/discard logic are present; task-sandbox tests pass.
- Remote worker client/server and egress proxy code is present; focused tests cover authentication, path validation, secret filtering, timeout, cancellation, patch evidence and allow-listed egress.
- Smart Continue/recovery-card and repeated `need_files` deduplication tests pass in `tests/v1550-smart-continue.test.js` (5/5).
- Provider pause classification and recovery grant reset are present in the current code paths; no new change was made to those already-implemented areas.

## 4. Tests and verification results

| Check | Result | Evidence |
|---|---:|---|
| `node --check` modified JS modules | PASS | `hub.js`, `pipeline.js`, `planner.js`, `sandbox-worker-server.js` |
| `npm run build` | PASS | `node --check src/server.js` |
| `npm run lint` | PASS | 3/3 |
| Combined focused regression set (model lock, hybrid planning, Python engine, planner, sandbox, locales, release hygiene, acceptance subset, Smart Continue) | PASS | 89/89 tests (7 suites) |
| Sandbox worker/client/egress/Compose/task-sandbox/scope/gap-closure suites | PASS | 31/31 |
| 14-locale client/server key and placeholder parity | PASS | 2/2 |
| Release hygiene | PASS | 5/5 |
| Acceptance project-protection / regression-log-fixes / exec-policy subset | PASS | 13/13 |
| Smart Continue / recovery / need_files dedupe | PASS | 5/5 |
| Actual SQLite starter seeding for 10 domain templates | PASS | 10/10 templates |
| Compose YAML parse (root + SoloHost manifest) | PASS | PyYAML |
| Release ZIP integrity and source-vs-ZIP audit | PASS | 1,384/1,384 entries; no missing/forbidden/unexpected files |
| SHA-256 upgrade manifest and protected-path parity | PASS | 1,382 file hashes; protected directories byte-identical to original ZIP |
| Full `npm ci` | BLOCKED | DNS/network error and timeout |
| Full `npm test` / full `test:engineering` / full `test:acceptance` | BLOCKED | incomplete dependency install (`yaml`, Playwright, other packages) |
| Docker/Podman build/up | NOT_TESTED | neither runtime installed |
| Pi ARM64 physical deployment | NOT_TESTED | no target device/runtime |
| Live Gemini/DeepSeek/provider calls and GitHub publish | NOT_TESTED | no user credentials supplied |

### Legacy tests intentionally not rewritten to force PASS

Some older tests still assert contracts that no longer match the current code, including old UI/i18n regexes and old cache-bust version strings in `tests/v1416-error-recovery.test.js`, old Agent-only/old model-picker assumptions in `tests/v1400-unified-agent-studio.test.js`, and old prompt wording/weak-model file-budget expectations. Where current behavior is covered by newer tests and the mismatch is an obsolete assertion, it is reported rather than weakened or hidden. `tests/v1430-hybrid.test.js` weak-model budget expectation was updated from 3 to 2 because the current Task Contract explicitly declares `DEFAULT_MAX_FILES_WEAK = 2` and the runtime returned 2.

## 5. Remaining gaps

### P0 / P1 still requiring external verification

- Full clean `npm ci` and complete repository test suites.
- Live AI-provider tool-calling with real Gemini and DeepSeek API accounts.
- Real Docker Compose build/up for both manifests and worker/relay networking.
- SoloHost import behavior: verify whether the host starts all declared sidecars. If it imports only the primary service, `auto` mode must continue to report a visible filesystem-only fallback.
- Chromium-in-worker and full generated-app browser journeys.

### P4 / P5 incomplete by design

- Dedicated per-job PostgreSQL/MySQL/MongoDB/Redis/queue services and automatic database provisioning.
- Hard per-job disk quota enforcement across supported SoloHost runtimes.
- Audited custom seccomp/AppArmor profile.
- Separate worker host or stronger isolation (gVisor/Kata/Firecracker); current worker shares the host kernel.
- TLS content inspection or registry mirror to mitigate data exfiltration through otherwise allowed registry domains.
- `no-new-privileges` is not enabled in these Compose manifests to preserve the user's SoloHost compatibility constraint; review this only with a tested deployment path.

## 6. Files changed / added

### Modified

- `.gitignore`
- `src/ai/hub/hub.js`
- `src/jobs/pipeline.js`
- `src/panel/planner.js`
- `src/runtime/sandbox-worker-server.js`
- `docker-compose.yml`
- `SOLOHOST-docker-compose.yml`
- `docker/Dockerfile.builder`
- `tests/v1430-hybrid.test.js`
- `tests/sandbox-worker-server.test.js`
- `SANDBOX_UPGRADE_REPORT.md`
- `SANDBOX_UPGRADE_REPORT_P3_P5.md`
- `docs/engineering/AI_BUILDER_TASK_SANDBOX.md`
- `docs/engineering/AI_BUILDER_SANDBOX_ROADMAP.md`
- `CHANGELOG.md`
- `RELEASE_NOTES.md`
- `RELEASE_CHECKLIST.md`
- `RELEASE_MANIFEST.json`
- `UPGRADE_MANIFEST.sha256`

### Added

- `templates/domains/clinic/data/seed.json`
- `templates/domains/cms/data/seed.json`
- `templates/domains/commerce/data/seed.json`
- `templates/domains/community/data/seed.json`
- `templates/domains/crm/data/seed.json`
- `templates/domains/education/data/seed.json`
- `templates/domains/finance/data/seed.json`
- `templates/domains/games/data/seed.json`
- `templates/domains/restaurant/data/seed.json`
- `templates/domains/tasks/data/seed.json`
- `tests/sandbox-compose.test.js`
- `tests/gap-closure-integration.test.js`
- `REMAINING_GAP_CLOSURE_REPORT.md`

### Protected paths

The following were preserved byte-for-byte from the uploaded ZIP: `src/i18n/`, `public/locales/`, `src/ai/providers/` (including Gemini and DeepSeek), and the entire `solohost/` directory. The uploaded ZIP has no top-level `providers/` directory; its provider implementation is under `src/ai/providers/`. No provider API keys or user secrets were added.

## 7. Release decision

The packaged output `app-builder-pi-solohost-v1.53.0-gap-closure.zip` passed ZIP integrity, release-tree comparison, SHA-256 manifest validation, and protected-path byte parity. It is a **tested gap-closure build, not a fully certified release**. Package metadata remains `1.53.0` because no release version bump was authorized. Do not mark all P0–P2 work complete: the local code fixes and static/focused checks are complete, but live provider, complete dependency, Docker, SoloHost, and ARM64 checks remain BLOCKED or NOT_TESTED.


## Follow-up: Windows zero-configuration startup

### Implemented
- Added root `start window.ps1`: validates Node.js 22.5+, imports existing non-placeholder `.env` values without overwriting the file, installs missing dependencies, binds the native Builder to localhost by default, and opens the browser after `/health` responds.
- Added `docker-compose.windows-worker.yml`: runs only the isolated `sandbox-worker` and `sandbox-egress` sidecars for a native Windows Builder process; the relay is exposed only on `127.0.0.1`.
- The launcher creates `.sandbox-auth/`; the worker creates its random token. The launcher reads it and supplies the token and loopback relay URL to the Builder process automatically. Users do not enter worker settings.
- If Docker Desktop or the worker is unavailable, the launcher reports that remote worker isolation is inactive and uses the existing `auto` local transactional fallback.
- Kept `start-windows.ps1` as a compatibility wrapper; `.sandbox-auth/` is ignored by Git.
- Added a host-mount compatibility switch so the worker does not attempt unsupported POSIX ownership changes on Windows bind mounts; host ACLs govern the token directory.

### Verification and limitations
- Windows launcher static regression tests: 3/3 PASS.
- Both Windows Compose override and base Compose parse with PyYAML: PASS.
- PowerShell execution, Docker Compose merge/config validation, actual Docker Desktop worker startup, Windows filesystem ACL behavior, and end-to-end remote task execution: NOT_TESTED because this environment has no PowerShell or Docker/Podman runtime.
- The existing 14-language files, AI provider implementation, templates, project source, and SoloHost directory remain protected and unchanged by this follow-up.
