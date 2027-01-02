# UPGRADE_REPORT_v1.53.0 — Python Engineering Intelligence Engine Integration

**Version:** `1.53.0`  
**Architecture:** Node.js Main Controller + zero-dependency Python 3.11 CLI Worker (`engineering_engine/`)  
**Execution Model:** Single Unified Agent, single execution pipeline, single Task Context/UPTC. Node.js retains exclusive file-write, commit, snapshot, and rollback ownership.

---

## 1. Architecture Decisions

- **CLI Worker over Sidecar Daemon:** Benchmarked Python 3.11 stdlib CLI worker achieves **4.0 ms – 39.7 ms** incremental latency and **31.7 – 38.9 MB peak RSS** with **0 MB idle RAM** — ideal for Raspberry Pi SoloHost without managing a second long-lived daemon.
- **Zero pip dependencies:** Pure Python 3.11 stdlib (`ast`, `sqlite3`, `json`, `re`, `difflib`, `urllib`, `hashlib`, `pathlib`, `os`, `resource`). Dockerfile adds only Alpine `python3` while keeping `USER node`, zero Docker socket, and zero privileged flags.
- **Safe Node.js Bridge (`src/engineering/python-engine.js`):**
  - Spawns with argument array (`shell: false`), minimal env, `PYTHONDONTWRITEBYTECODE=1`, `PYTHONNOUSERSITE=1`.
  - Versioned JSON envelope (`schemaVersion: "1.0.0"`, `engineVersion: "1.53.0"`).
  - Enforces timeout (`8s` default, max `30s`), `AbortSignal` cancellation (`SIGTERM` -> `SIGKILL`), stdout cap (`8MB`), and structured error codes (`PYTHON_DISABLED`, `PYTHON_UNAVAILABLE`, `PYTHON_TIMEOUT`, `PYTHON_CANCELLED`, `PYTHON_INVALID_OUTPUT`, `SCHEMA_VERSION_MISMATCH`).
  - External incremental cache directory only (`os.tmpdir()/paf-py-intel` or `cacheDir` override) — never writes cache files inside user app `source/`.
  - `buildFocusedAiContext()` ensures only relevant evidence/scope (`<= 1400 chars`) is forwarded to AI — never the full Project Map.
  - Controlled via `PYTHON_ENGINE=auto|on|off` (default `auto`). Every command gracefully falls back to existing Node.js implementations when Python is unavailable or disabled.

---

## 2. Modules Implemented & Real Production Callers (`B1`–`B7`)

| ID | Python Module | Node.js Bridge Wrapper | Real Production Caller(s) |
|---|---|---|---|
| **B1** | `engineering_engine/b1_ast_map.py` | `pyBuildProjectMap` | `src/engineering/intel/routes.js` (`inspectRoutes`), `src/agent/project-model.js` (`buildProjectModel`), `src/jobs/pipeline.js` (`CREATE` via B4/B5) |
| **B2** | `engineering_engine/b2_graph_trace.py` | `pyAnalyzeGraphAndTrace` | `src/agent/project-model.js` (`buildProjectModel`), `src/panel/diagnosis.js` (`enrichDiagnosisWithPython`) |
| **B5** | `engineering_engine/b5_diagnostics.py` | `pyRunStaticDiagnostics` | `src/engineering/diagnostics/imports.js` (`checkImports`), `src/jobs/pipeline.js` (`CREATE` post-create check) |
| **B3** | `engineering_engine/b3_root_cause.py` | `pyAnalyzeRootCause` | `src/panel/diagnosis.js` (`enrichDiagnosisWithPython`), `src/jobs/pipeline.js` (`FIX` repair prompt + `IMPROVE`/`UPGRADE` `taskCtx.pythonIntelContext`) |
| **B6** | `engineering_engine/b6_security.py` | `pyScanSecurity` | `src/security/scanner.js` (`scanProject` — non-bypassable; JS fallback active when `PYTHON_ENGINE=off`) |
| **B4** | `engineering_engine/b4_backend_contract.py` | `pyVerifyBackendContract` | `src/quality/backend-contract.js` (`verifyRealBackendContract`), `src/jobs/pipeline.js` (`CREATE` post-create check) |
| **B7** | `engineering_engine/b7_patch_validate.py` | `pyValidatePatch` | `src/agent/apply-edit.js` (`validateEditsWithPython`, `applyEdits` with `validateWithPython`/`forbidPaths`) |

All modules emit explicit evidence levels: `VERIFIED`, `INFERRED`, `UNVERIFIED`, or `UNKNOWN`.

---

## 3. JSON Contract (`schemaVersion: "1.0.0"`)

**Request (stdin):**
```json
{
  "schemaVersion": "1.0.0",
  "sourceDir": "/path/to/app",
  "cacheDir": "/tmp/paf-py-intel",
  "maxFiles": 400
}
```
**Response (stdout):**
```json
{
  "ok": true,
  "schemaVersion": "1.0.0",
  "engineVersion": "1.53.0",
  "command": "project_map",
  "durationMs": 4.04,
  "pythonPeakRssKb": 32468,
  "evidenceLevel": "VERIFIED",
  "data": { "...": "..." },
  "error": null
}
```

---

## 4. Security Guarantees

- **Non-root execution:** Runs as `node` (`uid 1000` in container), no `privileged`, no Docker socket.
- **No shell injection:** `spawn(bin, ['-m', 'engineering_engine', '--cmd', cmd], { shell: false })` with strict `ALLOWED_COMMANDS` allowlist.
- **Path containment:** Python `safe_resolve_child` blocks `..`, absolute paths, null bytes, and symlinks escaping `sourceDir`.
- **SSRF protection:** `B4` live HTTP probes allow ONLY loopback hosts (`127.0.0.1`, `localhost`, `::1`); non-loopback URLs return `BLOCKED_NON_LOOPBACK_PROBE_URL`.
- **Non-bypassable security gate:** When `PYTHON_ENGINE=off`, `scanProject()` still executes full JS security rules and blocks real secrets / `docker.sock` / `privileged: true`.
- **False-positive hardening:** Fixed `src/security/scanner.js` (`hasOperationalPrivileged`) and `b6_security.py` (`_has_operational_docker_sock`) so documentation disclaimers and linter regexes do not falsely trigger `BLOCK_PUBLIC_RELEASE`.

---

## 5. Benchmarks (Real Repository Directories, Python 3.11.2)

| Target | Files | Graph Edges | Cold Full Scan | Incremental Hit | Speedup | Peak RSS | B6 Security |
|---|---:|---:|---:|---:|---:|---:|---|
| `templates/domains/commerce` | 17 | 3 | 61.4 ms | **4.04 ms** (`17` reused) | **15.2×** | 31.7 MB | `WARNING` (`0` blocking, `1` warn) |
| `templates/domains` (all 10) | 179 | 30 | 367.7 ms | **20.8 ms** (`179` reused) | **17.7×** | 32.9 MB | `WARNING` (`0` blocking, `11` warn) |
| `src/` (entire Builder source) | 334 | 843 | 2,879.5 ms | **39.7 ms** (`334` reused) | **72.5×** | 37.4 MB | `WARNING` (`0` blocking, `8` warn) |

---

## 6. Test Results Summary

| Suite | Total | PASS | FAIL | SKIP | Status |
|---|---:|---:|---:|---:|---|
| `tests/v1530-python-engine.test.js` (Contracts, B1–B7, real templates, live HTTP probe, fallback) | 9 | 9 | 0 | 0 | **PASS** |
| `tests/security-classify.test.js` | 5 | 5 | 0 | 0 | **PASS** |
| `tests/v1520-stability-fixes.test.js` | 12 | 12 | 0 | 0 | **PASS** |
| `tests/i18n-key-parity.test.js` | 2 | 2 | 0 | 0 | **PASS** |
| `tests/release-hygiene.test.js` | 5 | 5 | 0 | 0 | **PASS** |
| `npm run test:engineering` | 71 | 71 | 0 | 0 | **PASS** |
| `npm run test:acceptance` | 48 | 48 | 0 | 0 | **PASS** |
| `compile_applet` + `lint_applet` (`no-undeclared-identifiers`) | 4 | 4 | 0 | 0 | **PASS** |
| `py_compile engineering_engine/*.py` | 1 | 1 | 0 | 0 | **PASS** |
| `scripts/release-check.mjs after` + clean unzip + `npm ci` + `GET /health` | 1 | 1 | 0 | 0 | **PASS** |

- **BLOCKED:** Live external AI provider calls (Gemini / DeepSeek / OpenAI) and live GitHub publish (no user API keys/tokens in verification container).
- **NOT_TESTED:** Full single-pass 1,551-test legacy suite (baseline took ~377s); physical Raspberry Pi ARM64 Docker image build & runtime deployment.
- **Note on `IMPROVE` prompt wiring:** `taskCtx.pythonIntelContext` is computed, logged via `appendTaskEvent`, and persisted on `taskCtx`; `FIX` (`errorText`) and `CREATE` (`multi.phases`) consume Python evidence directly. Deep wiring of `taskCtx.pythonIntelContext` into every sub-prompt inside `improveProjectInner` can be expanded further if needed without changing architecture.

---

## 7. Preserved Protected Modules

Unchanged in behavior: Gemini, DeepSeek, provider catalog & routing (`src/ai/providers/`), 14 locales (`src/i18n/`, `public/locales/`), SQLite persistence, Preview runtime, ZIP export, GitHub sync, `metadata.json` name, and SoloHost packaging contracts.
