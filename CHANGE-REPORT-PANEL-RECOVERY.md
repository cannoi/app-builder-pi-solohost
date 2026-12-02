# CHANGE REPORT — AI Panel planning / re-planning / error recovery (v1.12.2)

See RELEASE_NOTES.md for the summary. Reproduce:

- `npm run sim:panel` — in-process scenarios (replan keeps downstream work, transient errors, unchecked code task, volatile errors).
- `npm run sim:panel-live` — starts the REAL server with a scripted mock AI and runs a Mission through the HTTP API.
  `LIVE_SCENARIO='{"patch":{...broken file...}}' npm run sim:panel-live` injects a failing Builder.
- `node --test tests/panel-recovery-v1122.test.js` — regression tests for every fix.

Files changed: src/panel/{planner,evaluator,dispatcher,budget,missions}.js, new src/panel/failure-class.js,
tests/panel-recovery-v1122.test.js, tests/engineering-v111.test.js (stale hard-coded 1.11.0 tag -> package version),
sim-harness/{panel-sim,panel-live,mockai-panel}.mjs, package.json (2 scripts), Dockerfile (restored),
docker-compose.yml + SOLOHOST-docker-compose.yml + solohost/docker-compose.yml (image tag 1.12.2),
templates/hello-ai-app + templates/std-*/Dockerfile (added), RELEASE_NOTES.md.
