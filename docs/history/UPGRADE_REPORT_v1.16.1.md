# Upgrade Report — v1.16.1 (base: uploaded ZIP v1.16.0)

## Done (verified)
- Chromium enabled: compose `ENGINEERING_TOOLKIT: "on"` + `shm_size`, Dockerfile fonts + `chromium --version`, entrypoint launch self-test, `npm run check:chromium` (PASS in this environment: render, click, screenshot).
- 18 missing `Dockerfile` files restored (fixed 7 failing tests in the uploaded ZIP).
- `src/projects` / `src/ai/providers` protection: anchored ignore rules, must-keep list, tests.
- `scripts/release-check.mjs`: BEFORE (what ships, what is excluded, must-keep) and AFTER (zip vs tree).
- Full test suite and syntax check on the extracted release ZIP.

## Not done / not verified
- Docker image build/GHCR publish and Chromium launch **inside the Alpine container** (apk chromium) — NOT_TESTED here; the entrypoint test and `check:chromium` will confirm on your device.
- Forcing `ENGINEERING_TOOLKIT: "on"` removes the low-RAM safety of `auto`; on a Pi with little free RAM Chromium may be slow (set back to `"auto"` if needed).

## Changed outside the request (explained)
- Compose tag 1.16.0 → 1.16.1; old reports moved to `docs/history/`; `tests/engineering-v111.test.js` now accepts `on` or `auto` because `on` is the requested default.
- The uploaded ZIP had NO Dockerfile at all — whichever tool creates your ZIP drops files named `Dockerfile`. Use `node scripts/release-check.mjs after <zip>` to catch it.
