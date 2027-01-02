# App Builder for Pi SoloHost — AI Builder Sandbox Upgrade Report

## Delivered in this ZIP

Implemented a transactional per-task product source workspace for the following existing-project code mutation paths: `improve`, `improve_resume`, `upgrade_request`, `upgrade_apply`, `upgrade_resume`, `build`, `test`, `analyze`, `import_app`, `mission_task`, `apply_patch`, and `builder_chat`. The shared Create/Continue Build generation stage is separately staged after the product project has been created. Run-time DARE recovery now edits and verifies an isolated copy before promotion.

`ProjectManager.sourceDir()` resolves to the task workspace while a covered job is running. The Builder source tree and Builder runtime settings are not copied into the product workspace. Snapshot creation and restore are task-context aware. If a covered task starts a persistent preview from the temporary copy, the wrapper stops it and restarts the canonical product source before removing the task workspace.

Promotion rules discard failed, cancelled, blocked, paused, partial, no-change, not-verified, and explicitly unverified outcomes. The sandbox rejects symlink traversal, excludes `.env*`, `.git`, `node_modules`, and symlinks, applies size/file-count limits, checks for concurrent edits to the canonical source, and restores backups if a promotion write fails.

## Files changed

- `src/projects/task-sandbox.js` — transactional task workspace engine.
- `docker-compose.yml` and `SOLOHOST-docker-compose.yml` — private worker and egress relay services, token volume, network separation, and resource limits.
- `src/runtime/sandbox-worker-server.js` — shared token directory/file permissions for read-only Builder access.
- `src/projects/manager.js` — task-scoped `sourceDir()` and `withTaskSandbox()`.
- `src/projects/snapshots.js` — snapshot create/restore now use the active task source resolver.
- `src/jobs/pipeline.js` — wraps code-changing job handlers, stages Create/Continue Build and Run DARE recovery, and performs preview handoff.
- `src/runtime/native-preview.js` — records the preview source internally and exposes a source-identity check.
- `src/docker/runner.js` — exposes the preview source-identity check to the job wrapper.
- `tests/task-sandbox.test.js` — isolation, promotion, discard, symlink, snapshot, partial-result, and concurrent-edit tests.
- `docs/engineering/AI_BUILDER_TASK_SANDBOX.md` — implementation and security-boundary notes.
- `docs/engineering/AI_BUILDER_SANDBOX_ROADMAP.md` — phased architecture and status.
- `SANDBOX_UPGRADE_REPORT.md` — this report.

## Phase status

- P0 audit: completed for project source routing, relevant queue handlers, snapshots, and preview lifecycle.
- P1 per-job product workspace: implemented for the covered handlers and shared Create/Continue Build stage.
- P2 promotion/discard: implemented with rollback on handled promotion errors, snapshot routing, concurrent-edit detection, and preview handoff.
- P3 OS/container execution sandbox: worker and egress relay are now wired into the root and SoloHost Compose manifests. The worker uses a private internal network, an authenticated relay, a read-only root filesystem, bounded tmpfs/resources, dropped capabilities, and a shared token volume readable only by the Builder node group. Runtime deployment still requires Docker/Podman verification.
- P4 isolated database/service workers: partial. Per-job file/data/workspace isolation exists; dedicated PostgreSQL/MySQL/MongoDB/Redis services are not provisioned.
- P5 kernel/network/resource/secret hardening: partial. Container boundary shares the host kernel; custom seccomp/AppArmor, hard per-job disk quota, TLS inspection, and registry-domain exfiltration mitigation remain outstanding. `no-new-privileges` is not enabled in these manifests to preserve SoloHost compatibility.
- P6 full end-to-end benchmark/regression: partial; focused tests are present, full suite could not be executed because dependency installation timed out.

## Verification

- JavaScript syntax check: 424 `.js` / `.mjs` files under `src`, `tests`, `sim-harness`, and `scripts` passed `node --check`.
- `node --check src/server.js`: passed.
- `node --test tests/task-sandbox.test.js tests/mission-scope-reconciliation.test.js`: 11/11 passed.
- `tests/task-contract-uptc.test.js` and `tests/path-remap.test.js` also passed in the broader focused run.
- `tests/plan-approval-gate.test.js` and preview/workspace integration tests could not load because `npm ci --ignore-scripts --no-audit --no-fund` timed out and left incomplete dependencies (`acorn`, `yaml`). No full `npm test` pass is claimed.
- ZIP integrity and entry count must be verified after packaging.

## Important limitations

P1/P2 isolate AI edits at the product-source workspace level. P3 now routes ephemeral verification through a separate worker container when the Compose sidecars are actually started. If SoloHost imports only the primary service, auto mode visibly falls back to transactional local execution; this fallback is not container isolation. The worker still shares the host kernel and is not a VM or microVM. Multi-file promotion is rollback-safe for handled errors but is not crash-atomic across power loss. New-project GitHub import and other non-AI administrative/import paths retain their existing lifecycle.

## Preservation

No UI, language selector, AI response-language behavior, provider configuration, SoloHost deployment contract, publishing workflow, or existing template library was intentionally changed. No privileged mode or Docker socket was added.


## Follow-up gap-closure verification (2026-12-28)

- Root `docker-compose.yml` and `SOLOHOST-docker-compose.yml` parse successfully with PyYAML and declare `app-builder`, `sandbox-worker`, and `sandbox-egress`; worker and relay ports are not published. The protected `solohost/` directory was preserved unchanged.
- Focused worker/client/proxy/task-sandbox/compose tests: 31/31 PASS.
- Actual Docker/Podman Compose build/up was not run because neither runtime is installed in the verification environment.
- `npm ci` was blocked by DNS/network errors reaching `registry.npmjs.org`; full repository test certification remains BLOCKED.
