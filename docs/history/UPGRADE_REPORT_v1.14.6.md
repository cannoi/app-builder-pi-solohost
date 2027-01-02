# Upgrade Report — App Builder Pi SoloHost v1.14.6

Base: **v1_14_4-panel-flow** (full tree). v1.14.5 (reduced tree, 459 files) was inspected only to port its fixes.

## Done (verified by tests in this environment)
| # | Item | Evidence |
|---|------|----------|
| 1 | Full source kept (632 → no feature/file removed except release junk below) | file diff vs base |
| 2 | Create crash fix: `ProjectManager.create` without `cfg.ai`; `updateMetadata` alias | tests/upe-wiring.test.js |
| 3 | UPE P1: Improve/Mission/Quality/Upgrade-via-Improve → `runUnifiedChange` + nested guard | pipeline.js, test |
| 4 | UPE P2: requirement matrix (MUST/SHOULD) → `plan.acceptance_checks`; chat-reply-language MUST (EN/VI) for Create + continue_build | tests EN/VI/non-chat |
| 5 | Panel decision-loop fix + single New-app path via AI Panel (kept from v1.14.4) | existing tests pass |
| 6 | ZIP hygiene: removed `data/` (credentials, key, log), 3 nested ZIPs (6 MB), node_modules, projects/ | zip listing |
| 7 | Version 1.14.6 consistent (package, compose x3, cache-bust) | builder.test.js |

## Test results (Node 22, offline)
`node --check src/server.js` OK · lint (no-undeclared-identifiers) 3/3 · full suite see FINAL_ACCEPTANCE_MATRIX · server boots and listens · `npm run sim:panel` scenarios pass.

## Not done / blocked (honest)
- UPE call-site unification is still PARTIAL: `create`, `upgrade_request` and `run` jobs keep their own task context (only Improve-family goes through UPE; Create gets the requirement matrix but not `runUnifiedTask`). Rewriting the 4,800-line pipeline blind was judged too risky.
- Repair Controller is not yet the single entry for DARE / AI / security repair.
- Quality Engine behavioural probes not run live (no browser/Docker/AI keys here).
- `npm run sim` (mock-AI harness): 13/13 scenarios fail **identically on the untouched base** — the harness predates Provider Hub verification ("No verified AI model is available") so create stops at WAITING_INPUT. Pre-existing, harness needs updating; not caused by this release.
- Live AI create→build E2E, Docker/GHCR image build, SoloHost device and mobile visual QA: NOT_TESTED.
- `@octokit/rest` not installable offline: 6 tests skipped (same as base).

## Changed outside the request (explained)
- Compose image tag bumped 1.14.3 → 1.14.6 (tests require tag == package version). Publish the 1.14.6 image before installing.
- Historical reports moved to `docs/history/`.
- `container_engine: 'podman-api'` label in new project manifests left untouched (cosmetic; preview is already Podman-independent).

## Security note
The uploaded base ZIP contained `data/ai-provider-hub.credentials.json` and `data/ai-provider-hub.key`. They are excluded from this ZIP. Treat those provider keys as exposed and rotate them.
