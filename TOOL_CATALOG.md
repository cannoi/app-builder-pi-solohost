# TOOL_CATALOG.md — Unified Native Tool Catalog

Single source of truth: `src/agent/tool-catalog.js` (schemas derived by `src/agent/tool-schemas.js`; routed by `src/agent/execute-bridge.js`; MCP descriptors integrated into the shared `src/engineering/registry/registry.js` via `src/agent/mcp-registry.js`).

## Permission Tiers

- **`SAFE`**: Read-only inspection or SSRF-guarded public read-only research. No file mutation, no shell execution.
- **`CONTROLLED`**: Project-scoped writes (`search_replace`, `write_file`), named allowlisted commands (`run_command`), or local loopback browser QA (`browser_check`).
- **`SENSITIVE`**: External destructive/high-impact tools (e.g., MCP tools marked `destructive: true`). Require explicit confirmation/trust before execution.

## Structured Result Contract

Every result passing through `executeAgentTools()` is normalized via `normalizeToolResult()`:

```json
{
  "tool": "inspect_routes",
  "ok": true,
  "status": "PASS",
  "data": { "...": "optional redacted payload" },
  "error": "optional redacted error string",
  "meta": {
    "permission": "SAFE",
    "category": "intel",
    "environment": "project",
    "durationMs": 12
  }
}
```

## Tool Inventory

| Tool | Category | Permission | Environment | Read-Only | Timeout | Cancel | Backing Implementation |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `list_files` | `filesystem` | `SAFE` | `project` | yes | 15s | no | `src/ai/agent-tools.js` |
| `list_directory` | `filesystem` | `SAFE` | `project` | yes | 10s | no | `src/ai/agent-tools.js` |
| `search_text` | `search` | `SAFE` | `project` | yes | 20s | no | `src/ai/agent-tools.js` |
| `read_file` | `filesystem` | `SAFE` | `project` | yes | 10s | no | `src/ai/agent-tools.js` |
| `inspect_package` | `intel` | `SAFE` | `project` | yes | 10s | no | `src/ai/agent-tools.js` |
| `inspect_compose` | `intel` | `SAFE` | `project` | yes | 10s | no | `src/ai/agent-tools.js` |
| `inspect_config_options` | `intel` | `SAFE` | `project` | yes | 10s | no | `src/ai/agent-tools.js` |
| `inspect_project` | `intel` | `SAFE` | `project` | yes | 15s | no | `src/agent/project-context.js` → `src/services/project-index.js` |
| `inspect_routes` | `intel` | `SAFE` | `project` | yes | 15s | no | `src/engineering/intel/routes.js` |
| `inspect_env` | `intel` | `SAFE` | `project` | yes | 10s | no | `src/engineering/intel/env.js` |
| `inspect_deps` | `intel` | `SAFE` | `project` | yes | 12s | no | `src/engineering/intel/deps.js` + `src/projects/deps-fix.js` |
| `syntax_check` | `intel` | `SAFE` | `project` | yes | 30s | yes | `src/engineering/diagnostics/syntax.js` |
| `search_replace` | `filesystem` | `CONTROLLED` | `project` | no | 15s | no | `src/ai/agent-tools.js` |
| `write_file` | `filesystem` | `CONTROLLED` | `project` | no | 15s | no | `src/ai/agent-tools.js` |
| `run_command` | `exec` | `CONTROLLED` | `project` | no | 120s | yes | `src/engineering/executor/exec.js` + `policy.js` |
| `web_search` | `web` | `SAFE` | `network` | yes | 15s | yes | `src/agent/tools/web-research.js` |
| `web_read` | `web` | `SAFE` | `network` | yes | 15s | yes | `src/agent/tools/web-research.js` |
| `search_package` | `web` | `SAFE` | `network` | yes | 15s | yes | `src/agent/tools/web-research.js` |
| `search_documentation` | `web` | `SAFE` | `network` | yes | 15s | yes | `src/agent/tools/web-research.js` |
| `search_github` | `web` | `SAFE` | `network` | yes | 15s | yes | `src/agent/tools/web-research.js` |
| `browser_check` | `browser` | `CONTROLLED` | `browser` | yes | 60s | yes | `src/engineering/browser/agent.js` |
| `db_probe` | `database` | `SAFE` | `database` | yes | 15s | no | `src/runtime/database-adapters.js` |
| `finish` | `control` | `SAFE` | `host` | yes | 5s | no | `src/agent/native-tool-loop.js` |

## Scope Gating

- `planOnly: true` always strips `search_replace`, `write_file`, and `run_command`.
- `allowWeb` defaults to `false`.
- `allowBrowser` defaults to `false`.
- `allowDbProbe` defaults to `false`.
- `includeIntel` enables read-only `inspect_project`, `inspect_routes`, `inspect_env`, `inspect_deps`, and `syntax_check` (enabled automatically for `runAgentCreate` and `runAgentRepair`).

## MCP Extension

External MCP tools register through `registerMcpTools(registry, ...)` in `src/agent/mcp-registry.js` under IDs `mcp.<server>.<tool>`. They default to `CONTROLLED` (or `SENSITIVE` if destructive), require `trusted: true`, redact output, and wrap responses in `[UNTRUSTED_EXTERNAL_DATA]`.
