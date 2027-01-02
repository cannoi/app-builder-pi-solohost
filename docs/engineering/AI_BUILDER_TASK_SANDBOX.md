# AI Builder Task Workspace Sandbox (P1/P2)

## What changed

Existing-project code mutation jobs (`improve`, `improve_resume`, `upgrade_apply`, `upgrade_resume`, `continue_build`, `mission_task`, `apply_patch`, and `builder_chat`) now execute inside a per-job copy of the product `source/` tree. `ProjectManager.sourceDir(slug)` is task-context aware through `AsyncLocalStorage`, so the existing AI tools and pipeline continue to use their normal API while resolving to the isolated product copy.

The workspace is created under `<project>/.builder-sandboxes/<job-id>/source`. The Builder application's own `src/`, configuration, provider keys, database, and server files are not part of that product source tree and are not exposed through this workspace.

## Promotion rules

- A job result with `status=failed/error/blocked/cancelled/rolled_back` or `ok=false` is discarded.
- Successful/non-failure results are diffed against the initial source inventory and only changed product files are promoted.
- Promotion rejects traversal, sensitive paths, and symlink ancestors; writes use temporary files and rename.
- Existing `.env*`, `.git`, `node_modules`, and symlinks are not copied into the task workspace and are never promoted from it.
- The temporary workspace is removed after settlement. Existing project metadata and task history remain outside the staged source.

## Important security boundary

P1/P2 isolate AI edits transactionally. In the root and SoloHost Compose deployments, P3 now sends ephemeral verification to a separate worker container. Generated app processes, dependency installers, backend QA and Chromium run as UID/GID 10001; the worker root filesystem is read-only, temporary storage and resources are bounded, capabilities are dropped with only the worker-required set restored, and the worker has no Builder data/provider credentials or Docker socket. The worker receives only staged product source and returns a verified patch. This is a container boundary sharing the host kernel, not a VM or microVM. If a SoloHost runtime ignores sidecars, `auto` mode visibly falls back to P1/P2 and Native Preview and tags the result as filesystem-only; `required`/`remote` mode fails closed. These fallback runs must not be described as having P3 container isolation.

## Not yet covered

- New project creation jobs with no existing `projectId`.
- Read-only jobs, preview-only jobs, publish jobs, and direct administrative file operations.
- Per-job PostgreSQL/MySQL/MongoDB/Redis/queue service containers; current P4 only isolates per-job file/data directories and withholds Builder DB credentials.
- Crash-consistent multi-file promotion across power loss; current promotion has rollback on handled write errors, not a filesystem-wide atomic transaction.

## Phase coverage in this release

- P0 — source/workspace boundary audit: completed for the project manager, task queue handlers, Panel mission execution, snapshot store, and preview lifecycle paths used by the covered jobs.
- P1 — per-job product workspace: implemented for existing-project mutation handlers and for the shared Create/Continue Build stage after the new project record exists.
- P2 — promote/discard and snapshot routing: implemented with changed-file promotion, rollback on handled promotion errors, task-local snapshot create/restore, and persistent-preview restart onto the canonical project source.
- P3 — execution worker: implemented in root and SoloHost Compose manifests. The worker is a separate container and generated app processes run under UID/GID 10001. `auto` mode uses a visible P1/P2 local fallback only when the worker is unavailable; `required` mode fails closed.
- P4 — database/service isolation: partial. Job-local data/workspace/project directories are disposable and Builder database credentials are not forwarded; dedicated external DB/service instances are not yet provisioned.
- P5 — OS/resource/network controls: partial. Worker uses a read-only root, dropped capabilities with a minimal set for UID switching/cleanup, non-root app processes, CPU/RAM/PID/tmpfs limits, an internal network and allow-listed package proxy. `no-new-privileges` is not enabled in these manifests to preserve SoloHost compatibility. Shared host kernel, no VM boundary, no custom seccomp/AppArmor profile, and registry-domain exfiltration risk remain.
- P6 — full end-to-end acceptance: partially implemented through focused regression tests; full repository tests require dependencies to be installed.

## Mutating job coverage

The wrapper currently covers `improve`, `improve_resume`, `upgrade_request`, `upgrade_apply`, `upgrade_resume`, `build`, `test`, `analyze`, `import_app`, `mission_task`, `apply_patch`, and `builder_chat` when an existing project can be resolved. The Create/Continue Build generation stage is wrapped separately after the project source directory exists. The automatic DARE recovery performed by the Run handler is also staged and must pass a preview verification before promotion. Persistent previews started by a staged job are stopped and restarted against the canonical source before the temporary workspace is removed.

New-project creation before the project source directory exists, GitHub repository import, and administrative operations remain on their existing paths. They are not silently claimed as covered by the per-job wrapper.

Default per-task copy limits are 256 MB and 30,000 regular files. Operators can tune these with `BUILDER_TASK_SANDBOX_MAX_MB` (clamped to 32–2048 MB) and `BUILDER_TASK_SANDBOX_MAX_FILES` (clamped to 1,000–200,000 files). The task sandbox parent itself is also checked to ensure it is a real directory, not a symlink.
