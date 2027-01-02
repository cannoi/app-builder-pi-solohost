# Unified Tool Catalog (`src/agent/tool-catalog.js`)

## Permission Tiers

- **SAFE**: Read-only inspection, search, import graph, runtime status/logs, read-only SQLite DB queries, read-only Playwright diagnostics, SSRF-guarded web research. Allowed in `planOnly` mode.
- **CONTROLLED**: Workspace file mutations (`write_file`, `search_replace`, `move_file`), checkpoints (`create_snapshot`), interactive Playwright session state changes (`browser_start`, `browser_click`, `browser_fill`, `browser_navigate`, etc.). Requires explicit scope (`allowWrite` / `allowBrowser`) and never runs in `planOnly`.
- **SENSITIVE**: Destructive or process-executing operations (`delete_file`, `restore_snapshot`, `install_dependency`, `run_command`). Disabled in `planOnly`; requires `allowWrite` + `allowExec` where applicable.

## Tool Inventory

| Category | Tools | Permission Scope |
|---|---|---|
| Filesystem Read | `list_files`, `list_directory`, `read_file`, `read_range`, `search_text`, `grep`, `inspect_package`, `inspect_compose`, `inspect_config_options`, `inspect_diff` | `SAFE` |
| Filesystem Write | `write_file`, `search_replace`, `move_file` | `CONTROLLED` (`allowWrite && !planOnly`) |
| Sensitive FS & Snapshot | `delete_file`, `create_snapshot` (`CONTROLLED`), `restore_snapshot` (`SENSITIVE`) | Requires `allowWrite && !planOnly` |
| Package & Command Exec | `install_dependency`, `run_command` (allowlisted `AGENT_EXEC_ALLOWED`) | `SENSITIVE` (requires `allowWrite`/`allowExec && !planOnly`) |
| Project Intel | `inspect_project`, `inspect_routes`, `inspect_env`, `inspect_deps`, `inspect_tests`, `inspect_rules`, `inspect_skill`, `semantic_search`, `inspect_import_graph`, `preview_status`, `preview_logs`, `inspect_selected_element` | `SAFE` (`includeIntel`) |
| SQLite Database Probe | `inspect_database`, `execute_readonly_query` | `SAFE` (`allowDbProbe`, `node:sqlite` `{ readOnly: true }`, secret column redaction) |
| Web Research | `web_search`, `web_fetch` | `SAFE` (`allowWeb`, SSRF-guarded) |
| Browser Automation | `browser_check`, `browser_start`, `browser_navigate`, `browser_click`, `browser_fill`, `browser_select`, `browser_submit`, `browser_scroll`, `browser_screenshot`, `browser_console`, `browser_network`, `browser_console_network`, `browser_assert`, `browser_close` | `SAFE` / `CONTROLLED` (`allowBrowser`, loopback-only SSRF rules) |
| Loop Control | `finish` | `SAFE` (always enabled) |
