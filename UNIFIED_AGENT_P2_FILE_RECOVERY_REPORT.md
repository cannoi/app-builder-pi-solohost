# Unified Agent P2 + File Recovery Report

**Product:** App Builder for Pi SoloHost  
**Baseline:** v1.59.1 Unified P1/P2 checkpoint  
**Package version:** kept at 1.59.1; no version bump  
**Execution date:** 2027-01-02  
**Release status:** P2 implementation checkpoint; P3/P4 not complete; full certification blocked by dependency installation timeout.

## 1. Scope and preservation rules

- Continued from the audited P0 and P1/P2 checkpoint; did not restart the architecture audit.
- Did not add a second agent, pipeline, orchestrator, or natural-language repair classifier.
- Kept `runNativeAgentSession()` and legacy create/edit/repair handlers as the executor inside `CODE_EXECUTION`.
- Kept PanelPlanner and the current Panel UI unchanged; P4 is not claimed complete.
- Kept version 1.59.1 and preserved all files in the P1/P2 checkpoint.
- No provider implementations, 14 locales, SoloHost configuration, or protected i18n paths were changed.

## 2. File recovery findings

### Restored byte-for-byte from the originally supplied v1.59.1 source ZIP

| File | Restored bytes | Verification |
|---|---:|---|
| `data/ai-provider-hub.credentials.json` | 3,141 | SHA-256 parity with original ZIP; valid JSON |
| `data/ai-provider-hub.key` | 44 | SHA-256 parity with original ZIP |
| `data/factory.db` | 1,503,232 | SHA-256 parity with original ZIP; SQLite `PRAGMA integrity_check = ok` |

These files are included in the final ZIP because the user explicitly requested their recovery. The credential vault and its key are sensitive: the ZIP contains both and must not be shared or uploaded to a public repository.

### Recreated because exact historical bytes were unavailable

- Root `.env.example` was absent from the supplied v1.59.1 ZIP and the P1/P2 checkpoint. It has been recreated from environment variables actually used by the current source. All credential/password placeholders are blank; no `.env` file is included.
- Ten `templates/domains/*/data/seed.json` files were absent from the supplied v1.59.1 ZIP and the P1/P2 checkpoint. The older v1.53.0 gap-closure report confirms these ten files had previously been added and tested, but the actual old file bytes were not available in the supplied archives. They have therefore been reconstructed from each current domain blueprint, not represented as byte-identical recovery.
- Reconstructed seeds include `en` and `vi` sample rows for every entity. The existing server `seedIfEmpty()` behavior is reused; no new seeding pipeline was introduced.

## 3. Unified Agent changes

### P2 implementation added

1. Added `src/agent/stages/verification.js` as a stage helper that reuses existing `runIntelTool` preview tools and the existing controlled `runNodeTests` runner through lazy imports.
2. Unified default `VERIFICATION` now runs syntax checks, starts/reuses preview, and sends a local HTTP request. It can run only the bounded `npm test` command when a plan explicitly asks for it.
3. Plan normalization always adds measurable syntax and HTTP/preview checks if absent. It preserves approved goals and rejects malformed supplied/resumed plans with `INVALID_PRIOR_PLAN`.
4. Unsupported planned verification checks remain `NOT_TESTED`; they are not silently dropped or counted as PASS.
5. `NOT_AVAILABLE`, `NOT_TESTED`, skipped checks, or missing preview remain unverified. HTTP errors remain FAIL. Evidence IDs alone cannot override a failed verdict.
6. Verification results, checks, and evidence IDs are written to task context.
7. Existing-project DEBUG/IMPROVE/UPGRADE is blocked before code execution when discovery finds no source/entrypoint/package evidence (`DISCOVERY_INSUFFICIENT_EVIDENCE`).
8. The pipeline wrapper resolves the project created by the legacy execution handler, then invokes the same verification stage helper. Feedback reasoning returns a structured stop decision after failed/unverified checks; it does not infer repair intent from user-language regexes.

### P2 still partial

- The existing project-intel tool module could not be imported in this workspace because `npm ci` timed out and dependencies (`acorn`, `yaml`) were incomplete. The verification helper was tested through injected tool adapters and a real local HTTP server, but the full `runIntelTool` + actual Builder preview-manager integration is NOT_TESTED.
- TOOL_SELECTION currently produces a bounded capability envelope from the plan. Native tool-loop enforcement and scope transfer have not yet been moved fully into the loop.
- TASK_PLANNING performs structural validation and adds executable checks, but it does not yet invoke the PanelPlanner AI planning library as a pure library. This remains a P2 gap.

## 4. P3/P4 status

| Phase | Status | Remaining work |
|---|---|---|
| P1 facade contract | Implemented in prior checkpoint | Keep regression tests; full repo suite blocked |
| P2 real stage behavior | PARTIAL | Live project-intel integration, PanelPlanner library reuse, native tool capability enforcement |
| P3 caller migration | NOT DONE | Split CREATE first, then mission_task/DEBUG, then IMPROVE/UPGRADE; remove duplicate pipeline planning only after tests |
| P4 Panel SSOT | NOT DONE | Panel checklist/events must read Unified checkpoints; PanelPlanner must become preview/constraints only |

The legacy handler is still executed as a unit inside `CODE_EXECUTION`; this package does not claim single-source execution/planning is complete.

## 5. Tests and evidence

| Check | Result |
|---|---:|
| Focused Unified + file recovery + seed integration tests | PASS 17/17 |
| Local HTTP verification harness | PASS (real local HTTP server; adapter injected) |
| SQLite seeding | PASS 10/10 domain templates, both `en` and `vi`, every blueprint entity |
| SQLite factory DB integrity | PASS (`ok`) |
| `node --check` | PASS 827/827 JS/MJS/CJS files |
| `npm run build` | PASS |
| JSON parse audit | PASS 153/153 |
| Locale JSON files | PASS 14/14 |
| P1/P2 checkpoint inventory | PASS: 1,551 baseline files, 0 missing; 3 modified, 18 added (17 implementation/recovery files plus this report) |
| Protected path parity vs P1/P2 checkpoint | PASS: `src/i18n` (15), `public/locales` (14), `src/ai/providers` (2), `solohost` (6) |
| Exact runtime file recovery | PASS: all three restored data files byte-identical to original v1.59.1 ZIP |
| `npm ci` | BLOCKED: timed out |
| `npm run lint` | BLOCKED: incomplete `acorn` install |
| Full `npm test` / `test:engineering` | NOT_TESTED: dependencies incomplete |
| Real `runIntelTool` + Builder preview manager integration | NOT_TESTED: import blocked by incomplete dependencies |
| Real AI provider calls / Windows / Docker / Pi / SoloHost deployment | NOT_TESTED |

## 6. Files changed

### Modified (3)
- `src/agent/unified-runtime.js`
- `src/jobs/pipeline.js`
- `tests/unified-agent-p1-contract.test.js`

### Added (18; 17 implementation/recovery files plus this report)
- `.env.example`
- `data/ai-provider-hub.credentials.json` (restored)
- `data/ai-provider-hub.key` (restored)
- `data/factory.db` (restored)
- `src/agent/stages/verification.js`
- `templates/domains/clinic/data/seed.json`
- `templates/domains/cms/data/seed.json`
- `templates/domains/commerce/data/seed.json`
- `templates/domains/community/data/seed.json`
- `templates/domains/crm/data/seed.json`
- `templates/domains/education/data/seed.json`
- `templates/domains/finance/data/seed.json`
- `templates/domains/games/data/seed.json`
- `templates/domains/restaurant/data/seed.json`
- `templates/domains/tasks/data/seed.json`
- `tests/template-seed-restoration.test.js`
- `tests/unified-agent-verification.test.js`
- `UNIFIED_AGENT_P2_FILE_RECOVERY_REPORT.md`

## 7. Packaging exclusions

- `node_modules/` is excluded; the partial failed npm installation was removed.
- Real `.env` is excluded; only safe `.env.example` is included.
- Top-level `projects/` runtime workspaces/snapshots are excluded as user project data, not Builder application source. Preserve the existing `projects/` folder separately if those imported projects and task histories are needed.
- `.git/`, build artifacts, and temporary test folders are excluded.
- The root `data/` directory is included because the user explicitly requested recovery; protect this ZIP as a private backup.

## 8. Release decision

This is a **P2 + file-recovery checkpoint**, not the final v1.60 architecture. P1/P2 contracts and verification gates are strengthened; P3 caller migration and P4 Panel SSOT remain open. Full release certification is blocked by the dependency install timeout and untested Windows/AI-provider/host runtime integrations.
