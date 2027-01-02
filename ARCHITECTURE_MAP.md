# Architecture Map — App Builder for Pi SoloHost (`v1.36.2` → `v1.37.0`)

> Audit baseline: `v1.36.2` (built directly on top of `v1.36.1` + `v1.36.2` anti-hallucination/grounding fixes; no `.git` history in workspace, baseline archived at `/tmp/baseline-v1.36.2.zip`).

## 1. High-Level System Topology

```text
Browser UI (public/ — 14 locales, vanilla JS)
   │
   ▼ HTTP / SSE / WS
src/server.js (Express-style src/http.js + src/api/routes.js + src/preview.js)
   ├── src/panel/          AI Panel chat, missions, planner, dispatcher, read/browser tools
   ├── src/jobs/           SQLite-backed JobQueue + pipeline.js (28 job handlers)
   ├── src/agent/          Unified Agent primitives (runtime-mode, governor, task-context,
   │                       uptc, task-contract, project-model, action-loop, tool-loop,
   │                       apply-edit, file-lease, scheduler, scope-guard,
   │                       verification-orchestrator, orchestrator, working-memory)
   ├── src/upe/            Universal Pipeline Engine adapters (runtime, engines, change-engine,
   │                       task-state, repair-controller, quality-engine, create-engine)
   ├── src/upgrade/        Upgrade engine (engine.js, session.js, rule upgrades)
   ├── src/qa/             Unified QA v1.36.0 (orchestrator, evidence, repair-controller,
   │                       cost-tracker, browser/engine.js + capabilities/*)
   ├── packages/browser-agent/  Standalone Playwright runner & App Builder bridge
   ├── src/engineering/    Intel (fingerprint, routes, deps, env), executor (policy, exec),
   │                       browser integration, repair-loop, redact
   ├── src/runtime/        Native preview, app-profile, app-data-inspector (v1.36.2),
   │                       acceptance-gate, preview-evidence
   ├── src/testing/        Static/node engine, playwright.js, backend-qa.js, classify-failure
   ├── src/ai/             AIGateway, client, language, prompts, providers (gemini, deepseek),
   │                       hub/ (multi-key credentials & routing)
   ├── src/projects/       ProjectManager, snapshots, protection.js (vault), importer, exporter
   ├── src/security/       Static scanner
   ├── src/release/        SoloHost packaging (docker-compose, config_options, ports) & GitHub
   └── src/i18n/           14-locale backend strings + public/locales/
```

## 2. Current Execution Entrypoints & Fragmentation (Pre-v1.37.0)

| Concern | Existing Overlapping Modules | Gap / Risk Found | v1.37.0 Consolidation Strategy |
|---|---|---|---|
| **Orchestration & Loops** | `src/jobs/pipeline.js` (`create_app`, `improve`, `upgrade_*`, `mission_task`, `repair`), `src/panel/dispatcher.js`, `src/agent/action-loop.js`, `src/agent/tool-loop.js`, `src/upgrade/engine.js`, `src/upe/{runtime,engines,change-engine}.js`, `src/agent/orchestrator.js` (UI checklist), `src/engineering/orchestrator/` (shadow) | `pipeline.js:5069–5195` invoked `runActionLoop` with wrong `requestImprovePatch` signature (missing `SYSTEM`, `patchPrompt`, `contextText`, `sourceDir`), causing silent catch/fallback to legacy loop. When `actionLoopModel` was supplied, it returned early bypassing snapshots, `runUnifiedVerification`, `evaluatePostEditGrounding`, `evaluateAcceptance`, and `persistUpeQualityReport`. | Add canonical `src/agent/unified-runtime.js` (9 stages, 4 task modes `CREATE`/`IMPROVE`/`UPGRADE`/`DEBUG`) wrapping existing engines via compatibility adapters. Fix `pipeline.js:5069–5195` so `runActionLoop` snapshots first and never bypasses unified verification/grounding. Keep legacy engines intact for rollback/compatibility. |
| **Task Context** | `src/agent/task-context.js` (`task-context.json`), `src/agent/uptc.js` (`uptc-mission-context.json`), `src/upe/task-state.js`, `src/agent/working-memory.js`, `src/engineering/context/` | `task-context.js` did not persist `taskMode`, `stageHistory`, `browserEvidence`, `scopeExpansions`, `strategyHistory`, `commandsExecuted`, or `taskEvidence`. | Extend `task-context.js` + `uptc.js` backward-compatibly as the single persistent Task Context owner. |
| **Project Intelligence** | `src/agent/project-model.js`, `src/engineering/intel/{fingerprint,routes,deps,env}.js`, `src/services/project-index.js` | `project-model.js:104` read `fingerprint?.sourceHash` instead of `fingerprint?.data?.hash`, falling back to `hashStr(abs)` (permanent stale cache). Discarded resolved import paths in `edges` (breaking `understandingGate` 1-hop expansion). Checked `SKIP_DIRS` `'public/downloads'` against basename only. Silently truncated at 400 files / 220 nodes / 800 edges. No dynamic/reexport/alias/DB/impact/incremental refresh. | Upgrade `src/agent/project-model.js` to v2 with real content-hash fingerprinting, `cacheDir` option (avoiding polluting user `source/`), full inventory + truncation/completeness report, static/dynamic/reexport/package/TS-alias edges with `resolved` + `confidence`, DB schema/migration/frontend↔API↔DB links, `analyzeImpact`, `isProjectModelStale`, and `refreshProjectModel`. |
| **Browser QA** | `src/qa/browser/engine.js` (pooled Chromium), `src/qa/browser/capabilities/*`, `src/testing/playwright.js`, `packages/browser-agent/`, `src/engineering/browser/agent.js` | Only one-shot autonomous runs existed; neither Unified Agent nor AI Panel had persistent step-by-step interactive session tools (`browser_start`..`browser_close`). | Add `src/qa/browser/session.js` implementing all 12 real Playwright-backed tools reusing `acquireSharedBrowser`/`releaseSharedBrowser` and existing capabilities, with loopback SSRF guard, TTL cleanup, and automatic `taskContext.browserEvidence` recording. Expose in `action-loop.js` and `panel/tools.js`. |
| **Scope & Concurrency** | `src/panel/scope.js`, `src/agent/scope-guard.js`, `src/agent/task-contract.js`, `src/agent/file-lease.js`, `src/agent/scheduler.js`, `src/panel/missions.js`, `src/projects/protection.js` | `dispatcher.js:859` called `expandAllowedPaths` without `allowEvidenceExpand: true` and without dependency-linked audit logging. `file-lease.js` lacked glob/prefix overlap & namespace isolation. `scheduler.js` and `missions.js:159` ignored `depends_on` alias and glob overlaps. | Add `proposeAndApplyScopeExpansion` (with dependency check, forbidden/secret/vault rejection, and immutable `TaskContract` + `taskContext` audit log). Add glob/prefix overlap + optional namespace to `file-lease.js`, and `depends_on` + glob overlap to `scheduler.js` / `missions.js`. |
| **Budgets & Repair** | `src/panel/budget.js`, `src/qa/repair-controller.js`, `src/agent/action-loop.js`, `src/upe/repair-controller.js`, `src/jobs/repair-guard.js`, `src/agent/attempt-ledger.js` | Static uniform budgets across tiny and large tasks; `pipeline.js:5996` used generic `improve:${correction}` instead of named distinct repair strategies. | Add `src/agent/budget-planner.js` (`computeAdaptiveBudget`) and `REPAIR_STRATEGIES` + `planRepairStrategy` in `src/qa/repair-controller.js` (no repeating failed strategy on same fingerprint; `BLOCKED` on insufficient evidence). |
| **Evidence & Completion Gate** | `src/qa/evidence.js`, `src/agent/verification-orchestrator.js`, `src/qa/orchestrator.js`, `src/runtime/acceptance-gate.js`, `src/jobs/acceptance.js` | `verification-orchestrator.js` used brace-delta `> 2` instead of a real JS parser; marked skipped/errored `node_tests` as `ok: true` with fake `node_skip`; treated `br.ok === null` as `true`; fabricated `id('empty')` so zero checks produced `passed: true`. `qa/orchestrator.js:62` checked `projectModel?.routes?.length` on an object. `pipeline.js:5919` passed severity `'HIGH'` instead of `'MAJOR'`. | Fix all false-PASS bugs using `acorn` for real JS parsing. Add `createTaskEvidenceRecord` and `evaluateCompletionGate` (per-criterion layered verification separating UI, API, DB, and journey; `PASS`/`FAIL`/`BLOCKED`/`SKIPPED`/`NOT_TESTED`) in `src/qa/evidence.js`. |

## 3. Preserved `v1.36.2` Invariants

All `v1.36.2` anti-hallucination fixes remain active and untouched in semantics:
- Read-only SQLite/JSON inspection & `if (count === 0)` seed-drift detection (`src/runtime/app-data-inspector.js`).
- `inspect_app_db` & loopback-only `fetch_preview_api` in `src/panel/tools.js`.
- `evaluatePostEditGrounding` in `src/jobs/pipeline.js` (severity normalized from `'HIGH'` → `'MAJOR'` so checks are never coerced to `'INFO'`).
- Preview `Cache-Control: no-store` (`src/preview.js`) and `backend-qa.js` DB snapshot/restore.
- Multilingual AI chat response and all 14 UI locales (`src/i18n/`, `public/locales/`).

## 4. `v1.38.0` — Universal Adaptive Engineering Intelligence

Built directly on top of `v1.37.0` with **0 new npm packages** and **0 redundant agent layers**:
- **Project Intelligence (`src/agent/project-model.js`, `MODEL_VERSION = 2`, `INTELLIGENCE_VERSION = 3`):** Framework-agnostic indexing & edge resolution (JS/TS + `package.json` `#subpath` imports, HTML/templates, CSS, Python, Go via `go.mod`, Rust, Ruby, PHP), multi-ecosystem route extraction, 9 semantic layers (`ui|api|domain|data|config|test|infra|docs|other`), fan-in/fan-out hub metrics, JSON datastore + ORM/SQL detection (including safe code-level `data/<datastore>.json` reference detection without scanning skipped runtime `data/`), and multi-hop BFS (depth 4) `connections`.
- **Dependency & Impact Reasoning (`analyzeImpact`):** Forward/reverse multi-hop deps, `shared_table_consumer` cross-layer links, 3-bucket classification (`mustModify`, `likelyModify`, `mustInspect`), `mustProtect` / `touchedProtected`, `blastRadius` (`local|module|cross_layer|core_wide`), generic `route_group:<seg>` journeys, 7-layer `mustVerify`, Unicode/Vietnamese diacritic folding in `tokenizeQuery` / `rankRelevantFiles`, and strictly budgeted `buildProjectIntelligenceBrief`.
- **Selective Verified Project Memory (`src/panel/memory.js`):** Extends existing Layer 2 `project-memory.json` + `.md` with `verifiedLessons` gated by `admitVerifiedLesson` (requires `verified === true` and real `evidenceIds` unless `source === 'user_confirmed'`), deduplication, secret redaction, 50-entry eviction, `reconcileMemoryWithModel` (marks deleted-file lessons `stale: true`), and budgeted `selectRelevantMemoryFromData`.
- **Closed-Loop Wiring:** Connected `understandingGate`, `governor.js` (real `readFiles`, `toolBudgetRemaining`, 2× `change_strategy`, 3× `stop_no_progress`, missing required verification layers, anti-blanket-read streak cap), `task-context.js` (explicit `targetCtx` outside ALS), `scope-guard.js` (no double-append + `protectedWarnings`), `scheduler.js` (dynamic hotspots with read-read parallelism, `dependency_coupled` write serialization, ecosystem manifest inference), `action-loop.js` (`.env` & symlink guards, line slicing, `readCache`, 5 discovery tools `list_files`/`search_code`/`project_overview`/`analyze_impact`/`query_memory`, model-only transcript compaction, incremental `refreshProjectModel`), `panel/{recon,service,planner,dispatcher}.js`, `jobs/pipeline.js`, `agent/unified-runtime.js`, and 7-layer impact-driven QA (`verification-orchestrator.js`, `qa/evidence.js`, `qa/orchestrator.js`, `qa/repair-controller.js`).



## 5. Unified Autonomous Agent Upgrade (`v1.40.0` + Master Engineering Pass)

Built strictly on top of existing modules (zero duplicate runtimes, zero duplicate registries, zero text-only JSON fallback in `strictTools: true` mode, restored `v1.40.3` UI preserved):

- **`src/agent/tool-catalog.js`** — Single canonical catalog for 23 native tools (`SAFE` / `CONTROLLED` / `SENSITIVE` permission tiers, category, environment, JSON Schema, timeout, cancel flag, structured `normalizeToolResult()` envelope with secret redaction).
- **`src/agent/tool-schemas.js`** — Derives provider function-calling schemas directly from `UNIFIED_TOOL_CATALOG` with explicit scope gating (`includeIntel`, `allowWeb`, `allowBrowser`, `allowDbProbe`, `planOnly`).
- **`src/agent/tools/web-research.js`** — SSRF-guarded (`assertSafeEndpointHost`), redirect-revalidated, untrusted-data-framed (`[UNTRUSTED_EXTERNAL_DATA]`) read-only tools: `web_search`, `web_read`, `search_package`, `search_documentation`, `search_github`. Zero fabricated results on network failure (`NOT_AVAILABLE`).
- **`src/agent/project-context.js`** — Safe project rules loader (`AI_RULES.md`, `AGENTS.md`, `.ai-rules.md`), on-demand stack/task skill matcher (`matchSkillsForTask`), and `buildProjectContextSnapshot()` reusing `src/services/project-index.js`.
- **`src/agent/tools/project-intel-tools.js`** — Native tool adapters reusing existing `inspectRoutes`, `inspectEnv`, `inspectDeps`, `detectPackageManager`, `findMissingNodeModules`, `syntaxCheckProject`, `runBrowserAgent` (loopback-only), and `database-adapters.js`.
- **`src/agent/mcp-registry.js`** — Registers external MCP tools into the existing shared `src/engineering/registry/registry.js` with `trusted: true` enforcement, default `CONTROLLED`/`SENSITIVE` gating, secret redaction, and untrusted output framing.
- **`src/agent/execute-bridge.js` / `native-tool-loop.js` / `agent-create.js` / `index.js`** — Unified routing, concurrent execution for read-only intel/web tools, project rules & skill hint injection into `runAgentCreate` and `runAgentRepair`.
