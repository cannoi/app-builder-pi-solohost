# Upgrade Report — v1.25.1

## File audit vs v1.24.9 upload
- Restored **84** missing non-upgrade files (mainly `templates/` domains, plus sim-harness/rules/solohost/fallback already present).
- `src/` had **0** missing files vs upload.
- Protected upgrade files were not overwritten.

## Preview analysis
Existing NativePreview + Playwright + backend-qa remain the execution core.
v1.25.0 added Hybrid gate modules; v1.25.1 wires `evaluatePreviewGate` → `evaluateAcceptanceGate` so each preview emits:
- `support_status`
- `hybrid_gate` stage map
- `production_deployment_verified: false` unless a real deploy proof exists (never claimed from preview alone)

## Done
1. Restore missing templates/docs/tooling files from v1.24.9
2. Hybrid Engine 4.0 modules (support_status, acceptance gate, DB adapters, SoloHost static validator)
3. NativePreview gate integration with hybrid evidence
4. Prior quality fixes retained (clean idea, AbortController, watch guard, template safety)
5. Tests: 13/13 PASS (hybrid + guards)

## Not done
- Real Postgres/MySQL/Redis in Builder container
- Live multi-service compose execution
- Full fixtures A–F benchmark run (NOT_TESTED)
- Deep AI Panel UI for every hybrid stage

## Product goals unchanged
Lean international app, multi-language, chat in user language, useful AI apps.
