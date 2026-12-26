# Project Context & Intelligence Design

## Workspace Indexing & On-Demand Inspection (`src/agent/tools/project-intel-tools.js` + `src/services/project-index.js`)

1. **Cached Project Index & Cache Invalidation**:
   - `getProjectIndex(sourceDir)` indexes files, classes (`frontend`/`backend`/`config`/`test`), and exports/outlines (`buildFileOutline`).
   - All mutating filesystem operations in `src/ai/agent-tools.js` (`write_file`, `search_replace`, `delete_file`, `move_file`, `install_dependency`, `restore_snapshot`) call `invalidateProjectIndex(sourceDir)` immediately so subsequent intel queries reflect on-disk truth.
2. **Semantic Search & Import Graph**:
   - `semantic_search`: Multi-token relevance scoring across paths, file outlines, and source lines, returning top scored snippets (`results`).
   - `inspect_import_graph`: Parses ESM/CJS imports (`import ... from`, dynamic `import()`, `require()`), maps workspace edges, separates external packages, and flags broken local imports (`brokenLocalImports`).
3. **Preview & Visual Element Mapping**:
   - `preview_status` & `preview_logs`: Reads live `runtime.json` telemetry and optionally checks `/health` on local loopback.
   - `inspect_selected_element`: Accepts Preview element picker data (`selectedElement` passed via `/api/chat` or `/api/projects/:id/chat`) and locates matching HTML/JSX/CSS/JS source lines.
4. **Read-Only SQLite Inspection (`node:sqlite`)**:
   - `inspect_database`: Lists `.db`/`.sqlite`/`.sqlite3` tables, columns, and sample row counts.
   - `execute_readonly_query`: Opens the SQLite file via `DatabaseSync(absPath, { readOnly: true })`, enforces single-statement `SELECT`/`PRAGMA table_info`/`EXPLAIN` validation, and redacts sensitive column values (`password`, `secret`, `token`, `key`, `hash`).
