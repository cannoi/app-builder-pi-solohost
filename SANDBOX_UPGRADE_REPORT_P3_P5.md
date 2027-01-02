# App Builder for Pi SoloHost — Sandbox Upgrade P3–P5 Report

## Executive result

P3 has been implemented in both the root and SoloHost Docker Compose manifests. The deployment starts an isolated worker container and restricted egress proxy automatically. Users do not need to create a worker URL or bearer token. The worker generates a random token in a private named volume, and App Builder mounts that token read-only.

P4 and P5 are improved but not complete. The worker gives each task disposable data/workspace/project directories and does not forward Builder DB credentials. The worker has container-level filesystem, identity, network, and resource controls, but it still shares the host kernel and does not yet provision dedicated database service instances per job.

## Implemented

### P3 — dedicated execution worker

- Added `src/runtime/sandbox-worker-server.js`, a protocol-v1 HTTP worker that accepts only bounded product source files, runs ephemeral Native Preview verification, returns structured evidence and an explicit patch/deletion manifest, and destroys the temporary job directory.
- Added a private worker token generated automatically at startup. The token is stored in `builder_sandbox_auth`, readable by the Builder's `node` group, never exposed through the health endpoint, and never sent inside the JSON source payload.
- Updated `RemoteSandboxWorker` to read the shared token file, retry briefly during sidecar startup, permit HTTP only for the private Compose relay service `sandbox-egress` (and loopback development URLs), and retain HTTPS requirements for external worker URLs.
- Added automatic routing for ephemeral verification only. Persistent interactive preview remains Native Preview. In `auto` mode, only worker-unavailable conditions trigger a visible, tagged fallback to P1/P2/Native Preview. Authentication failures, malformed responses, verification failures and timeouts remain failures. `BUILDER_SANDBOX_MODE=required`/`remote` disables fallback and fails closed; `local`/`off` disables remote execution.
- Worker output paths and temporary absolute paths are not returned. The worker returns only bounded result/evidence summaries and explicit file changes.

### P4 — job-local data isolation (partial)

- Each worker request gets a fresh temporary root with separate source, data, upload, workspace, project, metadata and artifact directories.
- Runtime `DATA_DIR`, `UPLOAD_DIR`, `WORKSPACE_DIR`, and `PROJECTS_DIR` are redirected into that job root.
- Builder DB credentials and provider secrets are not forwarded. `.env*`, DB files, private keys, package-manager credentials, uploads and runtime output are excluded from source transfer/promotion.
- PostgreSQL/MySQL/MongoDB/Redis/queue services are not provisioned per job. Apps requiring those services may report database verification failure until P4 service provisioning is implemented.

### P5 — container and network hardening (partial)

- Added a separate worker container using a read-only root filesystem, bounded `/tmp` tmpfs, 1.5 GiB memory, 1 CPU, 96 PID limit, and dropped capabilities with only those needed for UID switching, file access, and process cleanup. `no-new-privileges` is not enabled in the manifests to preserve SoloHost compatibility.
- The trusted worker service is isolated from product app processes. Generated application processes, dependency installers, backend QA subprocesses, and Chromium run as UID/GID 10001. The image's `/app` tree is mode 0700, preventing generated app processes from reading Builder source, node modules, or the worker token.
- Worker container has no Builder data volume, provider keys, GitHub credentials, Docker socket, published host port, or privileged mode.
- Worker is attached to an internal network that does not include App Builder; App Builder reaches it through a fixed authenticated relay route. Outbound package downloads pass through a CONNECT-only proxy restricted to exact registry hostnames and port 443; DNS results resolving to private/reserved addresses are rejected.
- Added hard limits for source/patch file count, raw bytes, request JSON, and runtime deadlines.

## Files added

- `src/runtime/remote-sandbox-worker.js`
- `src/runtime/sandbox-worker-server.js`
- `src/runtime/sandbox-egress-proxy.js`
- `tests/remote-sandbox-worker.test.js`
- `tests/sandbox-worker-server.test.js`
- `tests/sandbox-egress-proxy.test.js`
- `docs/engineering/REMOTE_SANDBOX_WORKER_PROTOCOL.md`
- `SANDBOX_UPGRADE_REPORT_P3_P5.md`

## Existing files modified and why

- `src/docker/runner.js` — auto mode/status and ephemeral verification routing to the worker.
- `src/runtime/native-preview.js` — generated app processes and npm/Python installers can be spawned as the restricted sandbox UID; task cancellation stops the preview process tree.
- `src/testing/backend-qa.js` — backend QA subprocesses and offline audit use the restricted sandbox UID and accept task cancellation in worker mode.
- `docker/Dockerfile.builder` — installs `su-exec`, creates the sandbox user, prepares the auth-volume mount point, and restricts `/app` to its owner.
- `docker-compose.yml` and `SOLOHOST-docker-compose.yml` — auto-start worker and egress proxy, separate private networks, shared token volume, read-only worker root, resource caps and no exposed worker port.
- `docker-entrypoint.sh` — allows worker/proxy services to skip the unrelated Chromium startup probe; app Builder startup behavior remains unchanged.
- `docs/engineering/AI_BUILDER_TASK_SANDBOX.md` and `docs/engineering/AI_BUILDER_SANDBOX_ROADMAP.md` — updated phase status and security boundary.

`config_options.yml`, `SOLOHOST-config_options.yml`, package version, UI, provider settings, language support, template library, and publish workflow remain unchanged. `SOLOHOST-docker-compose.yml` was updated to add the default worker sidecars; this is required for zero-configuration P3 deployment. This is deliberate: no user-facing configuration fields were added. The SoloHost Compose manifest declares the sidecars, but actual activation depends on the SoloHost runtime importing all Compose services. If it deploys only the primary service, `auto` mode visibly uses P1/P2 and Native Preview with a filesystem-only warning; `required` mode fails closed.

## Not completed

- P4: disposable PostgreSQL/MySQL/MongoDB/Redis/queue services, per-job credentials and automated database create/drop lifecycle.
- P5: separate worker host/VM or microVM (gVisor/Kata/Firecracker), audited custom seccomp/AppArmor profile, hard per-job disk quota, and TLS-inspecting egress proxy. The registry allow-list still has an exfiltration risk through allowed destinations.
- P6: actual Docker Compose deployment E2E, real Chromium-in-worker integration, OOM/host-failure tests, and full repository test suite. Unit-level timeout and disconnect/cancellation tests are included.
- SoloHost sidecar runtime: the SoloHost Compose manifest includes the sidecars, but a real deployment test is still needed to confirm the target SoloHost runtime starts all declared services.

## Verification

- `npm run build`: PASS.
- `npm run lint`: PASS (3/3).
- Focused tests at the earlier P3/P5 checkpoint: 28/28 PASS. Follow-up gap-closure worker/client/proxy/task-sandbox/Compose tests: 31/31 PASS.
- Compose YAML parsed successfully with PyYAML for the root and SoloHost deployment manifests; services found: `app-builder`, `sandbox-worker`, `sandbox-egress`. Network separation, no published worker ports, read-only worker root, and `fields: []` were asserted. The `solohost/` directory remains protected and unchanged.
- JavaScript syntax check: 536 `.js`/`.mjs`/`.cjs` files, 0 syntax errors. `docker-entrypoint.sh` shell syntax: PASS.
- Worker and egress process startup smoke test: PASS; both health endpoints responded and the worker auto-generated its token.
- `npm ci` was blocked by DNS/network failures reaching `registry.npmjs.org` (the earlier `npm ci --ignore-scripts --no-audit --no-fund` attempt also timed out). A full `npm test` attempt also timed out with dependency-loading failures in the incomplete install (including missing `yaml`); the full suite is therefore NOT certified.
- Docker/Podman runtime validation is not available in this environment; YAML parsing and process smoke tests are not a substitute for a real Compose build/up test.

## Security statement

This upgrade materially improves isolation compared with running generated code inside the Builder container. It is still a container sandbox sharing the host kernel, not a VM or microVM. The trusted worker service itself runs as container root with a narrowly added capability set; the untrusted generated app and installer processes run as UID/GID 10001. No Docker socket or privileged mode is used.
