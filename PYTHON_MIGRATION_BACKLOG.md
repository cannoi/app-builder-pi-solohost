# PYTHON_MIGRATION_BACKLOG — App Builder for Pi SoloHost (`v1.53.0` Survey)

**Status:** Survey & Architecture Contract Only (**ZERO Python code added in `v1.52.0`**).  
**Target release for implementation:** `v1.53.0` (Hybrid Node.js Orchestrator + Python Engineering Intelligence Sidecar/Worker).  
**Guiding rule:** Keep one Unified Agent, one execution pipeline, and one Task Context/UPTC owned by Node.js. Python executes stateless, deterministic engineering intelligence workloads behind versioned JSON contracts.

---

## Executive Architecture Summary

In `v1.52.0`, Node.js remains responsible for HTTP/UI serving, SQLite/project persistence, AI Provider Hub routing, Unified Agent execution, Preview lifecycle, GitHub publishing, ZIP export, and SoloHost packaging.  
The modules below (`B1`–`B7`) are best moved to Python in `v1.53.0` because regex/heuristic Node.js parsing hits precision ceilings on AST analysis, call-graph tracing, multi-file dependency resolution, semantic security scanning, and deep root-cause diagnosis.

---

## B1 — AST Code Parsing & Project Intelligence Map

- **Current Node.js implementation:**
  - `src/engineering/intel/routes.js` (`extractServerRoutes`, `pageBaseFor`, `extractClientRefs`, `inspectRoutes`)
  - `src/engineering/intel/deps.js` (`inspectDeps`)
  - `src/engineering/intel/env.js` (`inspectEnv`)
  - `src/engineering/intel/fingerprint.js` (`buildFingerprint`)
  - `src/panel/diagnosis.js` (`extractRuntimeArchitectureSignals`, `buildProjectIntelligenceMap`, `updateProjectIntelligenceMapIncremental`, `formatIntelligenceMapSummary`)
- **Why not hack further in Node.js:** Regex extraction misses dynamic Express routers, destructured handlers, nested template mounts, aliased imports, and JS/TS/Python/Go polyglot files.
- **Expected Python capability:** Tree-sitter / `ast`-based incremental syntax & symbol indexing yielding exact routes, DB schemas, UI-to-API bindings, and exported symbol tables with line/column spans.
- **Contract / I/O Schema:**
  - Input: `{ projectRoot: string, changedFiles?: string[], prevMapPath?: string, maxFiles?: number }`
  - Output: `{ schemaVersion: 1, sourceHash: string, files: Record<string, FileIndex>, routes: RouteDef[], clientRefs: ClientRef[], tables: TableDef[], diagnostics: ParseDiag[] }`
- **Current Callers:** `src/agent/project-model.js`, `src/agent/tools/project-intel-tools.js`, `src/testing/test-plan-generator.js`, `src/panel/service.js`.
- **Dependencies:** `tree-sitter` (JS/TS/HTML/CSS/Python/SQL grammars), optional `pydantic` schema validation.
- **Error Handling:** Parse failures on a single file must return partial file diagnostics (`parseError`) without aborting project-wide indexing; Node.js falls back cleanly to existing JS intel if Python worker is unreachable.
- **Migration Risks:** Extra container memory on Raspberry Pi SoloHost; cold-start grammar load latency. Mitigate with persistent local Unix-socket/HTTP sidecar + lazy grammar loading.
- **Compatibility Tests:** Snapshot parity tests comparing `inspectRoutes` / `buildFingerprint` output against existing fixtures across all 10 `templates/domains/*`.

## B2 — Symbol Call-Graph & Execution Flow Tracing

- **Current Node.js implementation:** `src/panel/diagnosis.js` (`findSymbolCallers`, `traceExecutionFlow`).
- **Why not hack further in Node.js:** Token/regex scanning produces false-positive callers across shadowed variable names, string literals, comments, and dynamic method dispatch.
- **Expected Python capability:** Scope-aware reference graph and shortest-path execution trace from UI event / HTTP route down to DB query / response serializer.
- **Contract / I/O Schema:**
  - Input: `{ projectRoot: string, symbol?: string, entryPoint?: { kind: 'route'|'selector'|'function', value: string }, maxDepth?: number, limit?: number }`
  - Output: `{ schemaVersion: 1, callers: CallerSite[], trace: TraceHop[], truncated: boolean, confidence: 'verified'|'partial'|'unverified' }`
- **Current Callers:** `src/panel/diagnosis.js`, `src/panel/service.js` Coordinator read tools.
- **Dependencies:** Builds directly on `B1` Tree-sitter index.
- **Error Handling:** Enforce depth/time budget (`maxDepth <= 6`, `timeoutMs <= 5000`); return `truncated: true` rather than hanging.
- **Migration Risks:** Cross-module CommonJS/ESM barrel re-exports may produce partial traces if resolution misses `package.json` `exports`.
- **Compatibility Tests:** Regression cases from `tests/v1512-diagnosis-root-cause.test.js` and `tests/v1512-xemtv-session-root-causes.test.js`.

## B3 — Evidence-Gated Root-Cause Diagnosis Engine

- **Current Node.js implementation:**
  - `src/panel/diagnosis.js` (`selectDiagnosisStrategy`, `hasSufficientDiagnosisEvidence`, `createDiagnosisReport`, `validateDiagnosisReport`, `diagnosisToPlanContext`, `synthesizeDiagnosisReport`, `assessDiagnosisStopping`)
  - `src/diagnose/brain.js` (`refreshProjectBrain`, `rememberFailedRepair`, `wasRepairTried`)
  - `src/diagnose/findings.js` (`normalizeFinding`, `collectNormalizedFindings`)
  - `src/diagnose/project.js` (`diagnoseProject`, `buildAdvisorReport`)
  - `src/testing/classify-failure.js` (`FAILURE_CLASS`, `classifyFailure`, `shouldTriggerAiRepair`)
- **Why not hack further in Node.js:** `v1.52.0` (`A3`) enforces strict `evidenceInsufficient` gating in Node.js, but correlating stack traces, SQL errors, HTTP status bodies, DOM selectors, and AST call graphs into ranked root-cause hypotheses benefits from graph scoring and structured rule engines in Python.
- **Expected Python capability:** Deterministic multi-signal root-cause ranker combining runtime stderr/HTTP traces (`B4`), static import/syntax diagnostics (`B5`), and call graph (`B2`) with reproducible evidence pointers (`file:line` + hash).
- **Contract / I/O Schema:**
  - Input: `{ projectRoot: string, userRequirement: string, logs?: string, httpFailures?: HttpFailure[], priorAttempts?: AttemptDigest[] }`
  - Output: `{ schemaVersion: 1, rootCauseRef: string|null, layer: DiagnosisLayer, confidence: 'verified'|'likely'|'unverified', evidence: EvidenceItem[], hypotheses: Hypothesis[], recommendedScope: string[] }`
- **Current Callers:** `src/jobs/pipeline.js`, `src/panel/planner.js`, `src/panel/service.js`.
- **Dependencies:** `B1`, `B2`, `B4`, `B5`.
- **Error Handling:** Must never emit `rootCauseRef` without verifiable `evidence` items (preserving `v1.52.0` A3 contract). Timeout falls back to Node.js `diagnosisToPlanContext`.
- **Migration Risks:** Drift between Node.js `DIAGNOSIS_LAYERS` enum and Python enums; mitigate with a shared JSON schema fixture checked in CI.
- **Compatibility Tests:** All tests in `tests/v1520-stability-fixes.test.js` (A3), `tests/v1512-diagnosis-root-cause.test.js`, and `tests/v1512-xemtv-session-root-causes.test.js`.

## B4 — Backend Contract Verification & Payload Inference

- **Current Node.js implementation:**
  - `src/testing/backend-qa.js` (`analyzeUiApiCoherence`, `analyzeDeclaredApiRoutes`, `discoverCandidateApiRoutes`, `diagnoseApiContractFailure`, `diagnosePostCreateFailure`, `runBackendQa`)
  - `src/quality/backend-contract.js` (`verifyRealBackendContract`)
  - `src/testing/payload-infer.js`
- **Why not hack further in Node.js:** Inferring valid POST/PUT payloads from SQLite schemas + route handlers + client forms currently uses string regexes that miss nested objects, enum checks, and foreign-key ordering.
- **Expected Python capability:** Schema-aware contract fuzzer & CRUD lifecycle verifier (SQLite DDL + Express route AST -> dependency-ordered seed/create/read/update/delete probes + clean JSON error assertions).
- **Contract / I/O Schema:**
  - Input: `{ baseUrl: string, sourceDir: string, routes?: RouteDef[], strict?: boolean, timeoutMs?: number }`
  - Output: `{ ok: boolean, checkedRoutes: RouteProbeResult[], schemaMismatches: SchemaMismatch[], blockedByRuntime: boolean, summary: string }`
- **Current Callers:** `src/runtime/native-preview.js`, `src/panel/dispatcher.js`, `src/qa/orchestrator.js`.
- **Dependencies:** `httpx`, `sqlglot` or `sqlite3` introspection, `B1`.
- **Error Handling:** Distinguish `PORT_CONFLICT`, `SCHEMA_MISMATCH`, `EMPTY_DB_ROWS_BUG`, `HTTP_500`, and `TIMEOUT`; never mutate user production `data/` (operate on ephemeral sandbox DB copy).
- **Migration Risks:** Running HTTP probes against the live preview app must respect CSRF/rate-limits and clean up synthetic probe rows.
- **Compatibility Tests:** `tests/v1516-perf-and-safety.test.js` (v1.51.7 backend-qa cases) and all 10 domain template CRUD smoke tests.

## B5 — Multi-Language Static Diagnostics (Imports, Syntax, SQL)

- **Current Node.js implementation:**
  - `src/engineering/diagnostics/imports.js` (`checkImports`)
  - `src/engineering/diagnostics/syntax.js` (`parseNodeCheckError`, `syntaxCheckProject`)
  - `src/engineering/diagnostics/dare-bridge.js` (`runDareCheck`)
- **Why not hack further in Node.js:** Spawning `node --check` per file scales poorly on large apps and misses unused/broken cross-file ESM exports, CSS brace mismatches, malformed HTML tags, and invalid SQL queries embedded in template strings.
- **Expected Python capability:** Single-pass batch static verifier (Tree-sitter + `sqlglot` + package.json export resolver) returning structured diagnostics in one RPC call.
- **Contract / I/O Schema:**
  - Input: `{ sourceDir: string, files?: string[], checks?: Array<'syntax'|'imports'|'sql'|'html'> }`
  - Output: `{ ok: boolean, errors: StaticDiag[], warnings: StaticDiag[], durationMs: number }`
- **Current Callers:** `src/agent/tools/project-intel-tools.js`, `src/jobs/pipeline.js`.
- **Dependencies:** `B1`, `sqlglot`.
- **Error Handling:** Timeout/unavailable Python worker falls back transparently to existing `syntaxCheckProject` and `checkImports`.
- **Migration Risks:** Python syntax checker must match Node.js v22 ESM semantics (e.g. `node:sqlite`, top-level `await`, import attributes).
- **Compatibility Tests:** `npm run test:engineering` (71/71 baseline) fixture parity.

## B6 — Security & Secret/SSRF Policy Scanner

- **Current Node.js implementation:**
  - `src/security/scanner.js` (`scanProject`)
  - `src/security/classify.js` (`classifyCredentialSnippet`, `isBlockingSecurityFinding`)
  - `src/security/policy.js` (`classifyAction`, `evaluateCommand`)
  - `src/engineering/diagnostics/secrets.js` (`secretScanProject`)
  - `src/testing/backend-qa.js` (`scanSourceSecurity`)
- **Why not hack further in Node.js:** Regex secret scanning suffers false positives on docs/placeholders/public Hub IDs and false negatives on obfuscated SQLi, path traversal, and unsafe `innerHTML`/`dangerouslySetInnerHTML` data flows.
- **Expected Python capability:** Entropy + taint-light AST security analyzer (preserving exact public-vs-secret classification rules from `src/security/classify.js`) plus SSRF/command-injection dataflow checks.
- **Contract / I/O Schema:**
  - Input: `{ sourceDir: string, mode?: 'release'|'preview'|'diff', files?: string[] }`
  - Output: `{ ok: boolean, blocking: SecurityFinding[], warnings: SecurityFinding[], policyVersion: string }`
- **Current Callers:** `src/api/routes.js`, `src/github/git-publisher.js`, `src/github/manager.js`, `src/jobs/pipeline.js`, `src/qa/orchestrator.js`, `src/runtime/native-preview.js`.
- **Dependencies:** `B1`, optional `detect-secrets` entropy helper.
- **Error Handling:** Fail-closed on release blocking errors; if Python scanner fails to launch, Node.js `scanProject` runs as mandatory fallback (never skip security gate!).
- **Migration Risks:** Must preserve `tests/security-classify.test.js` guarantee that Hub IDs / public URLs do NOT block operation while real Google API keys DO block public release.
- **Compatibility Tests:** `tests/security-classify.test.js` (5/5) + SSRF tests in `tests/v1520-stability-fixes.test.js` (A13).

## B7 — Safe Multi-File Patch / Diff Validation & Edit Planning

- **Current Node.js implementation:**
  - `src/agent/apply-edit.js` (`applyEdits`, `preferSearchReplace`)
  - `src/agent/blueprint-reuse.js`
  - `src/agent/project-context.js` (`loadProjectRules`, `matchSkillsForTask`, `buildProjectContextSnapshot`, `formatContextHintsBlock`)
- **Why not hack further in Node.js:** Exact-string search/replace breaks on minor whitespace drift or duplicate snippets, risking partial writes or unintended symbol deletion.
- **Expected Python capability:** AST-aware fuzzy patch matcher + pre-write syntax/bracket sanity gate + deterministic unified-diff generator with atomic rollback preview.
- **Contract / I/O Schema:**
  - Input: `{ sourceDir: string, edits: PatchEdit[], dryRun?: boolean, forbidPaths?: string[] }`
  - Output: `{ ok: boolean, applied: AppliedPatch[], rejected: RejectedPatch[], diff: string, syntaxVerified: boolean }`
- **Current Callers:** `src/agent/blueprint-reuse.js`, `src/diagnose/project.js`, `src/agent/tools/*`.
- **Dependencies:** `B1`, `B5`, standard library `difflib`.
- **Error Handling:** Atomic reject-all on path escape, forbidden path (`public/**` during backend-only UI freeze), or syntax regression.
- **Migration Risks:** Keep Node.js `task-sandbox.js` as the single lock/commit owner; Python proposes/validates patches only inside sandbox path.
- **Compatibility Tests:** `tests/v1516-perf-and-safety.test.js` (UI freeze & sandbox serialization) and `tests/v1429-ai-build-reliability.test.js`.

---

## Non-Goals (Stay in Node.js)

Do **NOT** migrate the following to Python:
- HTTP server, SSE/polling, static UI serving (`src/server.js`, `public/`)
- AI Provider Hub, key vault, model ranking, circuit breakers (`src/ai/providers/`, `src/ai/hub/`)
- i18n catalogs and 14-locale parity (`src/i18n/`, `public/locales/`)
- Project lifecycle, SQLite storage, backups (`src/projects/`, `src/storage/`)
- SoloHost packaging, Docker Compose, GitHub publishing (`solohost/`, `src/github/`)
- Unified Agent loop, Mission Dispatcher, Task Context/UPTC ownership (`src/panel/dispatcher.js`, `src/agent/uptc.js`)

## Future `v1.53.0` Acceptance Criteria

1. Single optional Python sidecar (`docker-compose.yml` profile or bundled venv) exposing versioned JSON-RPC/HTTP `/v1/*` endpoints bound to `127.0.0.1` only.
2. Node.js automatically falls back to existing JS modules (`B1`–`B7`) when Python sidecar is disabled or unavailable — zero hard outage on low-RAM Pi hosts.
3. Shared golden contract test suite validates identical JSON schema between Node.js callers and Python worker responses.
4. No duplicate Agent loop, no second Task Context, and no duplicate build pipeline.
