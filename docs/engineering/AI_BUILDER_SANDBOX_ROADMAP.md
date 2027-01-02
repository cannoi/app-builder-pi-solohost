# AI Builder Independent Sandbox — Phased Roadmap and Delivery Status

## Architectural target

AI Panel remains the coordinator. AI Builder receives a project-bound task contract and edits only an isolated product workspace. Build/test/runtime executes in a separate constrained worker container where available. Evidence is collected there, and a verified diff is promoted back to product source. Builder application source, persistent Builder data, secrets, and configuration are not mounted into the product workspace or worker job directory.

## Delivery status

| Phase | Scope | Status | Notes |
|---|---|---|---|
| P0 | Audit source roots, job handlers, snapshots, preview lifecycle | Done | Product source is rooted at `projects/<slug>/source`; prior Native Preview was not an OS boundary. |
| P1 | Per-job isolated source workspace | Implemented for covered jobs | AsyncLocalStorage redirects `ProjectManager.sourceDir()` during covered task execution. |
| P2 | Diff promotion, discard, rollback, snapshot and preview handoff | Implemented with limits | Only changed files are promoted; concurrent edits block promotion. Multi-file promotion is not crash-atomic. |
| P3 | Dedicated execution worker/container | Implemented in root and SoloHost Compose manifests | Worker HTTP service and egress relay are wired in root and SoloHost Compose manifests; token volume, private worker network, ephemeral job directory, patch/evidence protocol, bounded resources, and visible fallback only for worker-unavailable conditions in auto mode. Real Docker deployment E2E remains unrun here. |
| P4 | Real DB/service isolation | Partial | Each worker job gets disposable file/data/workspace directories; DB credentials are not forwarded. Dedicated PostgreSQL/MySQL/MongoDB/Redis/queue services and per-job database provisioning remain outstanding. |
| P5 | OS/network/resource controls | Partial | Read-only worker root, non-root generated app process, minimal capabilities, CPU/RAM/PID/tmpfs limits, internal network, allow-listed CONNECT proxy. `no-new-privileges` is not enabled in the current SoloHost-compatible manifests. Shared host kernel, no VM isolation, and no TLS content inspection remain limitations. |
| P6 | Full E2E/benchmark suite | Partial | Focused worker/client/proxy/task-sandbox tests pass. Docker Compose runtime E2E and full repository test suite are not certified in this environment. |

## Default behavior

- P1/P2 transactional task workspace is always enabled for covered mutation jobs.
- Root `docker-compose.yml` and `SOLOHOST-docker-compose.yml` default `BUILDER_SANDBOX_MODE=auto` and declare the private worker and egress proxy without requiring the user to enter a URL or token.
- The worker creates a high-entropy token in a named volume. App Builder mounts it read-only; no public port is published.
- The SoloHost app configuration remains `fields: []`; its Compose manifest now includes the worker and egress sidecars automatically. If a hosting platform imports only the primary service and ignores sidecars, `auto` mode visibly falls back to P1/P2 and Native Preview and tags the result as filesystem-only. `required`/`remote` mode fails closed; `local`/`off` disables remote execution. It does not silently claim container isolation.

## P3 worker contract

- One ephemeral job directory per request; one active job per worker instance.
- Only staged product source is uploaded; secrets, Builder source/data, provider keys, GitHub tokens and Docker socket are excluded.
- Worker validates path, symlink, base64, file-count and byte limits independently.
- App processes/installers run as UID/GID 10001; the trusted worker service has a restricted capability set to drop privileges and clean up the process tree.
- Worker root filesystem is read-only; writable job state is on bounded tmpfs; CPU, memory and PID limits are declared.
- Worker egress is routed through a CONNECT-only package registry allow-list proxy; private/reserved IP destinations are rejected after DNS resolution.
- Structured verification evidence and explicit patch/deletion lists return to the task workspace. Non-secret app environment values are filtered twice; secrets and DB URLs never cross. Concurrent tasks queue on the single worker slot, and disconnects trigger cancellation and cleanup. P1/P2 alone decides whether to promote.

## Remaining P4/P5 work

- Provision disposable PostgreSQL/MySQL/MongoDB/Redis/queue services per job or per isolated worker lease; create/drop credentials and databases automatically.
- Move to a separate worker host or stronger runtime such as gVisor/Kata/Firecracker when available.
- Apply an audited seccomp/AppArmor profile and per-job disk quota; validate cgroup enforcement on each supported SoloHost runtime.
- Consider a TLS-inspecting egress proxy or registry mirror to prevent data exfiltration through allowed registry domains.
- Run actual Compose worker E2E with Chromium, package installs, cancellation, OOM, timeout, and host-kernel failure scenarios.

## Compatibility and preservation

No product UI, language selector, AI response-language behavior, provider settings, template library, SoloHost `config_options.yml`, or publishing workflow was changed. Root `docker-compose.yml` and `SOLOHOST-docker-compose.yml` were changed only to add the private worker services; `docker/Dockerfile.builder` was hardened for the worker execution identity. No privileged mode or Docker socket was added.
