# Preview Sandbox

App Builder supports two preview engines without a host Docker socket:

1. **Automatic Container Sandbox (Podman API)** — the Builder detects container-only apps and uses the protected `PODMAN_API_URL` supplied by the platform when available. No user installation or manual Docker setup is required. The Builder creates a temporary preview container with memory/CPU limits and a loopback-only published port, waits for `/health`, then runs Playwright against the live UI.
2. **Native Preview fallback** — used for ordinary Node/static apps, or when `PREVIEW_MODE=auto` has no usable protected Container Sandbox. It runs the generated app in a temporary Builder workspace and still performs health + Playwright checks.

`PREVIEW_MODE` values: `auto` (recommended), `container`, or `native`.

The Builder never mounts `/var/run/docker.sock`, does not invoke the host Docker CLI, and does not report preview success without a health check and browser test. Raw shell/container commands remain blocked.

The Container Sandbox endpoint, when present, must be a protected Podman service supplied by the hosting platform. The Builder does not expose or create a host Docker daemon connection.


## Windows desktop launcher (zero-configuration worker)

From the extracted project root, run `start window.ps1` in Windows PowerShell 5.1 or newer. The launcher checks Node.js 22.5+, installs dependencies when missing, imports non-placeholder values from an existing `.env` without overwriting it, and starts the Builder on `127.0.0.1`.

When Docker Desktop is installed and its engine is running, the launcher automatically starts only the `sandbox-worker` and `sandbox-egress` services using `docker-compose.windows-worker.yml`. It creates `.sandbox-auth/` locally; the worker generates its own random bearer token there. The relay is published only on `127.0.0.1` (default port 3128), and the launcher passes the token to the local Builder process without asking the user to enter a URL or token. The worker is isolated from Builder source, persistent data, provider keys, and the Docker socket.

Docker Desktop is optional for native Windows use. If the engine is unavailable or worker startup/health checks fail, the launcher reports that fact and starts the Builder in `auto` mode with its existing local transactional sandbox fallback. It does not claim remote isolation is active. Use `-SkipSandboxWorker` to explicitly skip the sidecars or `-SandboxPort 3129` to change the loopback relay port. The old `start-windows.ps1` filename remains as a compatibility wrapper.

The Windows host-mount mode skips POSIX `chown`/`chmod` on the token directory because Windows bind mounts may not support those operations; access is controlled by the Windows filesystem ACLs. Keep `.sandbox-auth/` private and do not share or commit it.
