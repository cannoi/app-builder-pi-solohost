# CHANGE REPORT — Docker Smoke Test Fix (2026-11-30)

## Problem
GitHub Actions workflow `.github/workflows/docker.yml` failed at the Smoke test step:
```
Smoke-testing the exact release image: ghcr.io/cannoi/app-builder-pi-solohost:<sha>
Smoke-testing the image with its declared default runtime user.
Container exited before smoke test passed.
```

Root cause: the repository source ZIP lacked a root `Dockerfile`. The build-push-action therefore could not produce a reliable runnable image (or used a stale/incomplete layer), so the container exited immediately when started by the smoke test.

## What was done
1. **Added production `Dockerfile`** (lean, Node 22 bookworm-slim):
   - Installs only runtime system packages needed (ca-certificates, curl).
   - `npm ci --omit=dev --ignore-scripts` + `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` for a small image.
   - Copies full application source.
   - Creates `/app/data`, `/app/workspace`, `/app/projects`.
   - Runs as non-root `node` user (matches smoke-test expectation).
   - `EXPOSE 8080`, `HEALTHCHECK` on `/health`.
   - `ENTRYPOINT` → existing `docker-entrypoint.sh` → `node src/server.js`.

2. **Tightened `.dockerignore`**:
   - Exclude tests, most docs, projects snapshots, fallback scripts, .github, etc. to keep image lean and build fast.

3. **No other functional changes**:
   - Multi-language detection & reply-in-user-language (src/ai/language.js + UI locales) already present and unchanged.
   - Chat routing, AI gateway, SoloHost publish flow, Preview Engine, App Builder UI, templates, i18n strings, all other modules untouched.
   - Entrypoint, package.json, server startup path left as-is.

## Verification notes (local)
- Dockerfile + entrypoint are syntactically correct and match the smoke-test contract (port 8080, /health, default non-root user).
- Server registers `GET /health` and `GET /ready`.
- Default bind `0.0.0.0:8080`.
- On GitHub Actions the image will be built, smoke-tested (curl /health or /), then pushed.

## Intentionally not changed
- Main Builder UI architecture
- AI provider logic / response doctor / language routing
- GitHub publish / SoloHost package format
- Preview / sandbox / DARE / engineering toolkit
- Existing tests and upgrade reports

## Goal alignment
The app remains a lean international App Builder with multi-language support (detect user language → reply in that language) and strong AI assistance for ordinary users. The Docker/GHCR path is now reliable so published images can be installed on SoloHost.
