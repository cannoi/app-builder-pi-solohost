# Windows Zero-Configuration Startup — Implementation Report

**Base package:** App Builder for Pi SoloHost v1.53.0 gap-closure ZIP  
**Package version:** remains `1.53.0` (no version bump requested)  
**Scope:** default Sandbox Worker startup and Windows root launcher.

## Implemented

1. **Root Windows launcher — `start window.ps1`**
   - Supports Windows PowerShell 5.1+.
   - Validates Node.js 22.5+ and npm.
   - Creates `.env` from `.env.example` only when `.env` does not exist; does not overwrite existing user settings.
   - Imports non-placeholder `.env` values into the app process because the native server reads process environment variables directly.
   - Installs dependencies only when the expected Express dependency is missing.
   - Starts the Builder bound to `127.0.0.1` by default and opens the browser after `/health` is healthy.
   - Supports `-Port`, `-SandboxPort`, `-NoBrowser`, and `-SkipSandboxWorker`.

2. **Automatic Sandbox Worker on Windows**
   - Added `docker-compose.windows-worker.yml` as a Windows-specific Compose override.
   - If Docker Desktop is installed and its engine is running, the launcher automatically starts only `sandbox-worker` and `sandbox-egress` (the Builder itself remains native on Windows).
   - Creates `.sandbox-auth/`; the worker generates a random bearer token. The launcher reads it and supplies the local Builder process with the token and `http://127.0.0.1:<port>/worker` URL. Users do not type or configure either value.
   - The relay is published on loopback only, not on the LAN/public interfaces.
   - Windows bind-mount mode skips POSIX ownership changes that can fail on Windows filesystems; Windows ACLs control access to the host token directory.
   - `.sandbox-auth/` is excluded from Git, Docker build context, release ZIPs, and release manifests.

3. **Honest fallback behavior**
   - When Docker Desktop is unavailable or the sidecars fail health/token readiness, the launcher reports that remote worker isolation is not active.
   - The Builder starts in `auto` mode and uses the existing local transactional sandbox fallback. It does not claim that the remote worker is running.

4. **Compatibility and documentation**
   - `start-windows.ps1` remains as a compatibility wrapper for the new launcher.
   - Added Windows startup instructions to `docs/sandbox.md`.
   - Updated release notes/checklist and regression tests.

## Verification performed

- `npm run build`: PASS.
- `npm run lint`: PASS (3/3).
- Focused regression set including Windows launcher, remote worker, egress proxy, sandbox worker, Compose wiring, i18n parity, release hygiene, model locking, planning, Python engine, and acceptance contracts: **92/92 PASS**.
- Windows-specific static regression tests: 3/3 PASS.
- YAML parse of root Compose, SoloHost Compose, and Windows Compose override: PASS.
- Release source tree audit: no missing must-keep files; template references valid.
- Packaged ZIP: integrity PASS; 1,388 entries; 1,386 source-file hashes validated; release audit reports no missing, forbidden, or unexpected files.
- Protected directories compared byte-for-byte against the original uploaded ZIP:
  - `src/projects/`: 13/13 unchanged
  - `src/ai/providers/`: 2/2 unchanged
  - `src/i18n/`: 15/15 unchanged
  - `public/locales/`: 14/14 unchanged
  - `solohost/`: 6/6 unchanged
- Original uploaded ZIP was not modified.

## Not completed / not certified

- This environment does not contain Windows PowerShell, Docker Desktop, or Podman. Therefore actual PowerShell execution, `docker compose config` merge validation, Windows bind-mount ACL behavior, sidecar image pull/start, worker token handoff on Windows, and an end-to-end remote sandbox job are **NOT_TESTED**.
- `npm ci` previously failed because this environment could not resolve `registry.npmjs.org`; full `npm test`, full engineering suite, and full acceptance suite remain **NOT_CERTIFIED**. The 92 tests listed above are the selected focused regression set, not the entire repository suite.
- Docker Desktop is required for the remote isolated Worker on Windows. Without it, the application still starts and uses the local transactional fallback; no script can create an isolated Docker worker without a functioning container runtime.
- No AI provider credentials were supplied, so live Gemini/DeepSeek chat, model tool-calling, and real user-language response quality were not retested in this packaging task. Provider and localization source files were preserved unchanged.

## Files added or changed in this follow-up

- Added: `start window.ps1`
- Added: `docker-compose.windows-worker.yml`
- Added: `tests/windows-launcher-sandbox.test.js`
- Added: `WINDOWS_ZERO_CONFIG_STARTUP_REPORT.md`
- Updated: `start-windows.ps1`, `src/runtime/sandbox-worker-server.js`, `docs/sandbox.md`, `.gitignore`, `.dockerignore`, `scripts/release-check.mjs`, `scripts/release-pack.py`, `tests/release-hygiene.test.js`, `CHANGELOG.md`, `RELEASE_NOTES.md`, `RELEASE_CHECKLIST.md`, `REMAINING_GAP_CLOSURE_REPORT.md`, `UPGRADE_MANIFEST.sha256`, `RELEASE_MANIFEST.json`.

No other protected source directories were changed.
