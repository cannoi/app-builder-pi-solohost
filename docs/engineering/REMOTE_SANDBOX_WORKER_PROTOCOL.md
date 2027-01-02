# Remote Sandbox Worker Protocol v1

## Delivery status

The repository now includes the worker HTTP service, a restricted outbound package-registry proxy, a Compose sidecar, and the App Builder client. In both `docker-compose.yml` and `SOLOHOST-docker-compose.yml`, the worker is enabled automatically: no URL or bearer token needs to be entered by the user. The worker generates a random token in a private named volume; App Builder reads it read-only. The worker has no published host port. Builder and worker do not share a network: App Builder reaches the worker only through the fixed `/worker` relay route on `sandbox-egress`; the worker is not attached to the Builder access network.

The SoloHost app configuration contract remains unchanged (`fields: []`), while `SOLOHOST-docker-compose.yml` now declares the same private worker and egress sidecars as the root Compose manifest. If a target SoloHost runtime imports only the primary service and ignores sidecars, `auto` mode visibly falls back to the always-on P1/P2 transactional task workspace and Native Preview, tagging the result as filesystem-only. It does not pretend that a remote worker exists.

## Request

`POST /v1/execute` with `Authorization: Bearer <token>` and JSON content type. The body contains:

- `protocol`: `pi-solohost-sandbox-worker/v1`.
- `job`: bounded timeout and capture flags.
- `limits`: source count/size metadata; the worker independently enforces hard limits.
- `acceptancePlan`: the current task's acceptance plan, or null.
- `env`: only bounded non-secret app settings. Client and worker both remove keys resembling API keys, tokens, secrets, passwords, auth credentials, provider credentials, DB URLs, and reserved runtime variables. Worker-owned paths/proxy settings override any client values.
- `files`: `{ path, mode, contentBase64 }[]` for staged product source files only.

The client omits `.env*`, `.git`, `node_modules`, `.ssh`, `.aws`, package-manager credential files, secret/credential-named paths, private-key/certificate/database files, symlinks, runtime uploads, generated build output, and nested Builder sandboxes. It does not send Builder source, persistent Builder data, provider credentials, GitHub tokens, Docker socket paths, or process environment variables. The worker independently validates paths, base64, file count, byte count, and output size.

## Worker execution boundary

- One request is executed at a time by each worker container; concurrent callers wait/retry on the explicit `429 worker_busy` response. Each job receives a new temporary directory under `/tmp`. Client disconnects propagate cancellation to dependency installers, preview processes and backend QA; the job directory is removed in the worker finalizer.
- The worker container has a read-only root filesystem, bounded tmpfs, memory/CPU/PID limits, dropped capabilities plus only the capabilities needed to drop privileges and terminate the task process tree, and `no-new-privileges`.
- The trusted worker service runs as container root with a narrow capability set. Generated app processes, dependency installers, backend QA subprocesses, and Chromium are run as UID/GID 10001 (`sandbox`). The `/app` Builder image tree is mode 0700, so generated app processes cannot read Builder source, node modules, or the worker token volume.
- The worker has no Builder data volume, provider keys, GitHub credentials, or Docker socket. Only the random worker-auth volume is shared with the App Builder container; the Builder mount is read-only.
- The worker joins a private internal Compose network that does not include App Builder. It has no direct external network route. App Builder reaches the worker through a fixed, authenticated relay path; the relay does not expose arbitrary upstream routing. Package downloads use a CONNECT-only egress proxy with exact host allow-list, port 443 only, DNS resolution checks, and private/reserved IP rejection.
- The worker returns a bounded patch plus structured evidence. The client applies it only to the active task workspace; P1/P2 conflict checks and promotion rules remain the final gate.

## Response

A successful response has protocol v1, `status: completed`, a passed `result`, a non-empty structured `evidence` object, a bounded `patch`, and `deletedPaths`. The worker response intentionally omits its temporary host paths, raw process logs, and Builder environment details. Failed or unverified worker execution returns no patch. In `auto` mode, only worker-unavailable conditions (missing sidecar/token or network/proxy unavailable) trigger a visible, tagged fallback to the P1/P2 transactional workspace and Native Preview. Authentication errors, malformed responses, worker verification failures, and timeouts do not fall back. Set `BUILDER_SANDBOX_MODE=required` (or `remote`) to fail closed whenever the worker is unavailable; set `local` (or `off`) to disable remote execution.

## Limits and remaining security boundary

The Compose worker currently caps each uploaded source/patch at 128 MiB and 20,000 files, request JSON at 192 MiB, worker memory at 1.5 GiB, CPU at 1 core, PIDs at 96, and temporary storage at 512 MiB. Runtime timeout is bounded by the client and Native Preview. Dependency install scripts are ignored for npm installs; Python package installation remains subject to the worker container and egress controls.

This is a dedicated container boundary, not a VM or a separate kernel. The worker and Builder still share the host kernel. The browser QA process uses Chromium through a root-owned wrapper that drops to UID/GID 10001 before launching Chromium; Chromium still uses the current no-sandbox launch flags. The allow-listed registry proxy reduces egress but is not a content-inspecting TLS proxy; approved registry hosts could still be abused as an exfiltration channel. Do not describe this as equivalent to gVisor, Kata Containers, Firecracker, or a separately hosted VM.

## Operator configuration

The root and SoloHost Compose deployments are zero-configuration. They start `sandbox-worker` and `sandbox-egress`, generates a private bearer token automatically, and sets the App Builder URL to the private relay path `http://sandbox-egress:3128/worker`. The default `auto` mode prefers the worker and visibly falls back only for worker-unavailable conditions. For a separately hosted worker, use HTTPS and configure `BUILDER_SANDBOX_WORKER_URL`, `BUILDER_SANDBOX_WORKER_TOKEN`, and the bounded timeout/file/MB options. A remote HTTP URL is rejected except the exact private Compose relay service name `sandbox-egress` and loopback development URLs.

The SoloHost single-container descriptor and `fields: []` remain unchanged. Do not add a public worker token or an exposed worker port to a user-facing app configuration screen.
