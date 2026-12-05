#!/bin/sh
set -eu
export DATA_DIR="${DATA_DIR:-/app/data}"
mkdir -p "$DATA_DIR" /app/workspace /app/projects

# Prefer system Chromium when present (Alpine apk / host install) so Browser QA works
# without downloading Playwright browser packs (~300MB+).
if [ -z "${PLAYWRIGHT_CHROMIUM_EXECUTABLE:-}" ]; then
  for c in /usr/bin/chromium /usr/bin/chromium-browser /usr/bin/google-chrome /usr/bin/google-chrome-stable; do
    if [ -x "$c" ]; then
      export PLAYWRIGHT_CHROMIUM_EXECUTABLE="$c"
      break
    fi
  done
fi
export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-1}"

echo "[builder] App Builder — Pi SoloHost starting"
if [ -n "${PLAYWRIGHT_CHROMIUM_EXECUTABLE:-}" ]; then
  echo "[builder] Browser QA: Chromium at $PLAYWRIGHT_CHROMIUM_EXECUTABLE"
else
  echo "[builder] Browser QA: Chromium not found — HTTP checks only (optional: install chromium)"
fi
if [ "$#" -gt 0 ]; then exec "$@"; fi
exec node src/server.js
