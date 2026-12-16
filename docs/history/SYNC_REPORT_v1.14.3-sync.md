# Sync report — v1.14.3 vs running repo (cannoi/app-builder-pi-solohost)

Root cause of the preview crash: `src/preview-mime.js` was imported by `src/preview.js` and
`src/runtime/native-preview.js` but was missing from the package (ERR_MODULE_NOT_FOUND).

## Restored (copied unchanged from the repo snapshot bundled in public/downloads/*-p14-upgraded.zip)
- src/preview-mime.js  (PREVIEW_MIME map, 29 types)
- Dockerfile, docker-entrypoint.sh (required by .github workflows + tests/docker-image-smoke.test.js)
- templates/*/Dockerfile (17 templates)
- start-ollama.js, openai-compat.js (root; imported by root index.js)
- config_options.yml, solohost/ (APP_INFO, INSTALL, LOGO_PROMPT, README, config_options, docker-compose)
- fallback/ (GitHub-ZIP-Image-Publisher v4/v5, Publisher v2.6, run-docker-app.ps1) — served by /api/scripts/*
- rules/ (6 .rule files + RULE-SCHEMA.md)
- tests/fixtures/ + 55 test files that were absent
- OLLAMA_TROUBLESHOOTING.md, SOLOHOST_INTEGRATION.md, TEMPLATE_LIBRARY.md

## Necessary changes (explained)
- docker-compose.yml, SOLOHOST-docker-compose.yml, solohost/docker-compose.yml: image tag 1.12.2 -> 1.14.3
  (tests require tag == package.json version).
- tests/panel-chat-route.test.js: path src/lib/app-adapter.cjs -> lib/app-adapter.cjs (lib/ lives at repo root now;
  the older src/lib copy was NOT restored because its routes.cjs lacks the Panel integration).

## Not restored on purpose
- Old history reports (UPGRADE_REPORT_v1.x, CHANGE-REPORT-*), *.bak, bun.lock, debug.keystore, test.js
- Old src/lib/* (superseded by root lib/)
- tests/ui.test.js and tests/universal-ai-feedback.test.js (old versions fail against current UI / Feedback; Feedback Hub is deferred)
