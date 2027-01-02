# Unified Engineering Agent Design (`v1.37.0`)

## 1. Design Principles
1. **Single Canonical Lifecycle**: All engineering tasks (`CREATE`, `IMPROVE`, `UPGRADE`, `DEBUG`) are **task modes** of one 9-stage runtime (`src/agent/unified-runtime.js`), not separate disconnected pipelines.
2. **Compatibility-Adapter First**: Existing `pipeline.js`, `upe/*`, `upgrade/*`, `qa/*`, and `panel/*` modules remain intact and are wrapped/upgraded rather than deleted prematurely.
3. **Deterministic Grounding Before AI**: Project indexing, dependency/impact analysis, syntax checking (`acorn`), scope enforcement, browser assertions, and SQLite persistence checks run deterministically without burning AI calls.
4. **Honest Evidence Over Optimism**: Never equate `SKIPPED` or `NOT_TESTED` with `PASS`, HTTP 200 with working features, preview boot with a complete app, or a UI click with a saved database row.
5. **Preserve Simplicity & Invariants**: The 14-locale UI, multilingual chat responses, AI providers (`gemini`, `deepseek`, `hub/`), SoloHost packaging, and `v1.36.2` anti-hallucination fixes remain untouched.

## 2. Canonical 9-Stage Runtime (`src/agent/unified-runtime.js`)

```text
1. REQUEST_UNDERSTANDING      -> normalize mode (CREATE|IMPROVE|UPGRADE|DEBUG), acceptance criteria
2. PROJECT_DISCOVERY          -> buildProjectModel / refreshProjectModel (external cacheDir)
3. ARCHITECTURE_UNDERSTANDING -> entrypoints, routes, DB schemas, frontend<->API<->DB connections, understandingGate
4. TASK_PLANNING              -> create executionPlan (reused automatically on checkpoint resume — never replanned blindly)
5. TOOL_SELECTION             -> pick read/edit/delete/exec/db/api/scope/browser_* tools + adaptive budget
6. CODE_EXECUTION             -> executePlanWaves (parallel independent waves, sequential conflicting steps + file leases)
                                 and runActionLoop (scoped, policy-checked, snapshot-backed)
7. VERIFICATION               -> runCheapGate (acorn), static/unit/security, runUnifiedVerification, Browser QA session,
                                 user-journey assertions (UI/API/DB); skip redundant AI confirmation when evidenced
8. FEEDBACK_REASONING         -> planRepairStrategy (named distinct strategies, never repeat same failed strategy on same
                                 fingerprint; BLOCKED on insufficient evidence or env/provider failure); bounded retry -> stage 5
9. COMPLETION                 -> createTaskEvidenceRecord + evaluateCompletionGate -> PASS | FAIL | BLOCKED | SKIPPED | NOT_TESTED
```

### Continuity, Checkpointing & Cancellation
- Bound via `AsyncLocalStorage` in `src/agent/task-context.js` and persisted via `saveTaskCheckpoint` / `loadTaskCheckpoint` (`task-context.json`) and `persistUptc` (`uptc-mission-context.json`).
- Persists `taskMode`, `executionPlan`, `acceptanceCriteria`, `stageHistory`, `resumedFrom`, `modifiedFiles`, `commandsExecuted`, `browserEvidence`, `scopeExpansions`, `strategyHistory`, `repairHistory`, `verificationResults`, and `taskEvidence`.
- Supports `timeoutMs` and `AbortSignal`; pausing on cancellation or provider outage saves a resumable checkpoint without corrupting files.

### Parallel Waves & File Leases
- `src/agent/scheduler.js` normalizes both `dependsOn` and `depends_on` and detects read/write conflicts across exact paths, globs (`src/**`, `public/*`), and shared hotspots (`package.json`, `src/server.js`).
- `src/agent/file-lease.js` provides exclusive TTL leases with glob/prefix overlap detection (`pathsOverlap`) and optional project namespace isolation.
- `executePlanWaves` runs independent steps concurrently up to `maxParallel` and serializes dependent/conflicting steps.

## 3. Project Intelligence Engine v2 (`src/agent/project-model.js`)
- **Real Fingerprinting**: SHA-256 over sorted `path|size|contentHash` entries (never static directory path hash).
- **No Silent Drops**: Tiered priority ordering + explicit `truncation` and `completeness` objects reporting omitted files, graph/edge caps, oversized files, and depth-skipped folders.
- **Ignore Hygiene**: Evaluates both basename (`node_modules`, `data`, `.git`, `.builder-sandboxes`, etc.) and normalized relative prefixes (`public/downloads`, `public/assets/aistudio`).
- **Dependency Graph**: Classifies `static`, `dynamic`, `reexport`, `require`, `asset` (HTML/CSS), and `package` edges; resolves TS/JS path aliases (`tsconfig.json`/`jsconfig.json`) and `.js`→`.ts` ESM imports; stores `resolved` path and `confidence` (`confirmed` | `inferred`).
- **Cross-Layer Knowledge**: Extracts `entrypoints`, `frontendComponents`, `backendFiles`, `backendRoutes`, `dbSchemas`, `migrations`, `dbTables`, `configs`, `tests`, and `connections` (frontend call ↔ server route ↔ DB tables).
- **Impact & Incremental Refresh**: `analyzeImpact` computes transitive reverse importers, 1-hop dependencies, cross-layer routes/tables, coarse user journeys, suggested tests, and `riskLevel`. `isProjectModelStale` and `refreshProjectModel` update only changed files (falling back to full rebuild on `package.json`/`tsconfig.json`/`jsconfig.json` changes, truncation, or >40% churn).

## 4. Interactive Browser QA Feedback Loop (`src/qa/browser/session.js`)
- 12 real Playwright tools backed by the pooled singleton Chromium instance (`src/qa/browser/engine.js`):
  `browser_start`, `browser_navigate`, `browser_click`, `browser_fill`, `browser_select`, `browser_submit`, `browser_scroll`, `browser_screenshot`, `browser_console`, `browser_network`, `browser_assert`, `browser_close`.
- Loopback-only URL validation by default (blocks SSRF, cloud metadata IPs, RFC1918, `file://`, `javascript:`).
- Reuses `attachTelemetryCollectors`, `safeCaptureScreenshot` (secret-in-DOM omission), `guardActionSafety`, and `classifyIssueSeverity` to distinguish `APP`/`IN_SCOPE` vs `PRE_EXISTING` vs `ENVIRONMENT` vs `PROVIDER` vs `THIRD_PARTY` vs `QA_HARNESS`.
- Automatically closes leaked sessions in `runActionLoop` `finally`, on idle TTL, and on `src/server.js` `SIGTERM`/`SIGINT`.

## 5. Dynamic Scope, Adaptive Budget & Repair Strategy
- **Dynamic Scope (`src/agent/scope-guard.js` + `src/agent/task-contract.js`)**: `proposeAndApplyScopeExpansion` links requested paths to `projectModel` dependencies, strictly rejects forbidden/secret/vault/outside-workspace paths via `validateWorkspaceWriteAccess`, `isForbiddenWorkspacePath`, and `isVaultPath`, and appends an immutable audit entry to `contract.scope.expansions` and `taskContext.scopeExpansions`.
- **Adaptive Budget (`src/agent/budget-planner.js`)**: `computeAdaptiveBudget` maps related files, dependencies, change magnitude, regression risk, acceptance criteria count, failing tests, prior repairs, and provider/time caps into bounded `tiny | small | medium | large` budgets (honoring `IMPROVE_MAX_CORRECTIONS` and `TASK_MAX_AI_CALLS`).
- **Repair Strategy (`src/qa/repair-controller.js`)**: `REPAIR_STRATEGIES` = `targeted_patch`, `dependency_and_contract_sync`, `schema_or_route_alignment`, `minimal_rollback_rewrite`. `planRepairStrategy` diagnoses error + probable cause, verifies sufficient evidence, skips strategies already tried for the same failure fingerprint, and returns `BLOCKED` if evidence is insufficient or all strategies are exhausted.

## 6. Unified Evidence & Completion Gate (`src/qa/evidence.js`)
- `createTaskEvidenceRecord` unifies the request, plan, acceptance criteria, files changed, commands executed, build/test/browser QA results, screenshots, errors, repair history, final diff, and unresolved issues.
- `evaluateCompletionGate` evaluates every acceptance criterion against matching layer evidence (`ui`, `api`, `db`, `build`, `test`, `browser`, `journey`) and outputs `PASS | FAIL | BLOCKED | SKIPPED | NOT_TESTED`.


## 7. Unified Native Tool Catalog, Web Research, Project Context & MCP Integration

- **Single Agent Loop**: `mode: 'agent-only'`, `allowFallbackPipeline: false` (`src/agent/agent-mode.js`). `runAgentCreate` and `runAgentRepair` enforce `strictTools: true` and `includeIntel: true`.
- **Unified Tool Governance**: `src/agent/tool-catalog.js` defines 23 built-in tools across `SAFE` / `CONTROLLED` / `SENSITIVE` tiers with structured `{ tool, ok, status, data, error, meta }` output and secret redaction.
- **On-Demand Context**: `src/agent/project-context.js` loads repo rules (`AI_RULES.md`, `AGENTS.md`, `.ai-rules.md`) safely and selects up to 3 relevant skills. `src/agent/skills-loader.js` supports Agent Skills-style `SKILL.md` metadata discovery from package `skills/` and project `.agents/skills/`, then loads only selected instructions. Project-local skills are explicitly framed as untrusted; skill scripts are never auto-executed.
- **Web Research**: `src/agent/tools/web-research.js` provides SSRF-guarded, untrusted-data-framed public web, npm, MDN, and GitHub read-only research tools behind `allowWeb: true`.
- **MCP Extensibility**: `src/agent/mcp-registry.js` adapts external MCP tool descriptors into the existing shared engineering registry (`src/engineering/registry/registry.js`) with trust gating and untrusted framing. This is a registry adapter only; an official MCP client transport is not yet implemented and must not be presented as connected-server support.
- **Design Companion Docs**: `TOOL_CATALOG.md`, `WEB_RESEARCH_DESIGN.md`, `BROWSER_AUTOMATION_DESIGN.md`, `PROJECT_CONTEXT_DESIGN.md`.

## 8. Deterministic Agent Lifecycle Hooks

`src/agent/lifecycle-hooks.js` provides a shared, typed event bus for task start/completion/pause/error, stage start/completion/error, verification completion, and checkpoint saves. Listeners are priority ordered, bounded by timeout and count, can be unsubscribed, and failures are isolated and recorded. The bus is wired into `runUnifiedAgentTask()`; hooks are lifecycle extensions and observability/validation points, never a substitute for permission checks in the actual tool executor.
