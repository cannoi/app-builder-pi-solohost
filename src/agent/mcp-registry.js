/**
 * Unified MCP Tool Registry Integration.
 *
 * Adapts external MCP tool descriptors into the EXISTING engineering registry
 * (src/engineering/registry/registry.js) — zero duplicate agent runtime or catalog.
 *
 * Security invariants:
 *   - Every MCP tool defaults to CONTROLLED (or SENSITIVE when marked write/exec/destructive).
 *   - Execution requires explicit `trusted: true` on the registered server/descriptor.
 *   - All returned text/data is secret-redacted and wrapped with untrusted-data markers.
 *   - Timeouts and schema validation are enforced by the shared registry.
 */
import { normalizePermission, TOOL_PERMISSIONS } from './tool-catalog.js';
import { wrapUntrustedContent } from './tools/web-research.js';
import { redactDeep } from '../engineering/redact.js';
import { STATUS } from '../engineering/validation/status.js';

const SAFE_ID_PART = /[^a-z0-9_]/g;

function normalizeMcpId(serverName, toolName) {
  const srv = String(serverName || 'external').toLowerCase().replace(SAFE_ID_PART, '_').replace(/^_+|_+$/g, '') || 'external';
  const tool = String(toolName || 'tool').toLowerCase().replace(SAFE_ID_PART, '_').replace(/^_+|_+$/g, '') || 'tool';
  return `mcp.${srv}.${tool}`;
}

function registryPermissionFromTier(tier) {
  if (tier === TOOL_PERMISSIONS.SENSITIVE) return 'DESTRUCTIVE';
  if (tier === TOOL_PERMISSIONS.SAFE) return 'READ';
  return 'EXEC_SAFE';
}

/**
 * Register a list of MCP tools from a server into the shared engineering registry.
 * Does NOT execute anything unless `trusted: true` and `executor(name, args, ctx)` are supplied.
 */
export function registerMcpTools(registry, {
  serverName = 'external',
  trusted = false,
  tools = [],
  executor = null,
  defaultTimeoutMs = 20_000,
} = {}) {
  if (!registry || typeof registry.register !== 'function') {
    throw new TypeError('registerMcpTools requires a shared registry instance');
  }
  const registered = [];
  const rejected = [];

  for (const t of Array.isArray(tools) ? tools : []) {
    const rawName = String(t?.name || '').trim();
    if (!rawName) {
      rejected.push({ name: rawName, reason: 'missing tool name' });
      continue;
    }
    const id = normalizeMcpId(serverName, rawName);
    const tier = t?.destructive || t?.permission === 'SENSITIVE'
      ? TOOL_PERMISSIONS.SENSITIVE
      : (t?.readOnly && t?.permission === 'SAFE' ? TOOL_PERMISSIONS.SAFE : normalizePermission(t?.permission || 'CONTROLLED'));
    const inputSchema = (t?.inputSchema && typeof t.inputSchema === 'object')
      ? t.inputSchema
      : { type: 'object', properties: {}, additionalProperties: true };

    try {
      registry.register({
        id,
        name: t?.title || rawName,
        description: `[MCP:${serverName}] ${String(t?.description || rawName).slice(0, 240)}`,
        category: 'mcp',
        permission: registryPermissionFromTier(tier),
        mode: 'mcp',
        timeoutMs: Math.min(Math.max(Number(t?.timeoutMs) || defaultTimeoutMs, 1000), 60_000),
        input: inputSchema,
        security: {
          pathScope: 'none',
          redactOutput: true,
          maxOutputBytes: 65_536,
          requiresConfirmation: tier === TOOL_PERMISSIONS.SENSITIVE,
          trusted: Boolean(trusted),
          permissionTier: tier,
        },
        availability: async () => {
          if (!trusted) return { status: 'unavailable', reason: `MCP server "${serverName}" is not marked trusted.` };
          if (typeof executor !== 'function') return { status: 'unavailable', reason: `MCP server "${serverName}" has no connected transport.` };
          return { status: 'available' };
        },
        handler: async (args, ctx) => {
          if (!trusted) {
            return { ok: false, status: STATUS.NOT_AVAILABLE, error: `MCP server "${serverName}" is untrusted.` };
          }
          if (typeof executor !== 'function') {
            return { ok: false, status: STATUS.NOT_AVAILABLE, error: `MCP server "${serverName}" transport unavailable.` };
          }
          const raw = await executor(rawName, args, ctx);
          const safeData = redactDeep(raw);
          return {
            ok: raw?.ok !== false,
            status: raw?.ok === false ? STATUS.FAIL : STATUS.PASS,
            data: {
              untrusted: true,
              wrapped: wrapUntrustedContent(`mcp:${serverName}/${rawName}`, JSON.stringify(safeData), 12_000),
              raw: safeData,
            },
            evidence: { source: 'mcp', server: serverName, tool: rawName, permissionTier: tier },
          };
        },
      });
      registered.push({ id, name: rawName, permissionTier: tier, trusted: Boolean(trusted) });
    } catch (err) {
      rejected.push({ name: rawName, reason: String(err?.message || err).slice(0, 200) });
    }
  }

  return { registered, rejected };
}
