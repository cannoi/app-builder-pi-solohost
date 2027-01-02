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

/**
 * Connect a trusted stdio MCP server, discover tools via JSON-RPC `tools/list`,
 * and register them into the shared engineering registry. Disabled unless `trusted: true`.
 */
export async function connectMcpServer(registry, {
  serverName = 'external',
  command,
  args = [],
  cwd = undefined,
  env = {},
  trusted = false,
  allowedCommands = undefined,
  defaultTimeoutMs = 15_000,
  framing = 'jsonl',
} = {}) {
  const { createMcpStdioClient } = await import('./mcp-client.js');
  const client = createMcpStdioClient({
    serverName,
    command,
    args,
    cwd,
    env,
    trusted,
    ...(allowedCommands ? { allowedCommands } : {}),
    defaultTimeoutMs,
    framing,
  });
  const init = await client.connect({ timeoutMs: defaultTimeoutMs });
  const tools = await client.listTools({ timeoutMs: defaultTimeoutMs });
  const result = registerMcpTools(registry, {
    serverName,
    trusted,
    tools,
    defaultTimeoutMs,
    executor: (name, toolArgs, ctx) => client.callTool(name, toolArgs, { timeoutMs: ctx?.timeoutMs || defaultTimeoutMs }),
  });
  return { client, init, tools, ...result };
}

/**
 * Load and connect explicitly allowlisted MCP servers from config/env.
 * Strictly DISABLED by default unless enabled === true (or MCP_ENABLED === '1').
 * Every server entry must explicitly specify `trusted: true` and a non-empty `allowedCommands`.
 */
export async function loadConfiguredMcpServers(registry, {
  enabled = process.env.MCP_ENABLED === '1',
  serversJson = process.env.MCP_SERVERS_JSON || '',
  servers = null,
  log = null,
} = {}) {
  if (!enabled) {
    return { enabled: false, connected: [], skipped: [], errors: [] };
  }
  let list = Array.isArray(servers) ? servers : [];
  if (!Array.isArray(servers) && serversJson) {
    try {
      const parsed = JSON.parse(serversJson);
      list = Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      return { enabled: true, connected: [], skipped: [], errors: [{ server: 'config', error: `Invalid MCP_SERVERS_JSON: ${err.message}` }] };
    }
  }
  const connected = [];
  const skipped = [];
  const errors = [];
  for (const cfg of list) {
    const serverName = String(cfg?.serverName || cfg?.name || '').trim();
    if (!serverName || !cfg?.command) {
      skipped.push({ server: serverName || 'unnamed', reason: 'missing_name_or_command' });
      continue;
    }
    if (cfg.trusted !== true) {
      skipped.push({ server: serverName, reason: 'not_marked_trusted' });
      continue;
    }
    const allowedCommands = Array.isArray(cfg.allowedCommands)
      ? cfg.allowedCommands.map((c) => String(c || '').trim()).filter(Boolean)
      : [];
    if (allowedCommands.length === 0 || !allowedCommands.includes(String(cfg.command))) {
      skipped.push({ server: serverName, reason: 'command_not_in_allowlist' });
      continue;
    }
    try {
      const res = await connectMcpServer(registry, {
        serverName,
        command: cfg.command,
        args: Array.isArray(cfg.args) ? cfg.args : [],
        cwd: cfg.cwd,
        env: (cfg.env && typeof cfg.env === 'object') ? cfg.env : {},
        trusted: true,
        allowedCommands,
        defaultTimeoutMs: Number(cfg.defaultTimeoutMs) || 15_000,
        framing: cfg.framing === 'content-length' ? 'content-length' : 'jsonl',
      });
      connected.push({ server: serverName, tools: res.registered.length, client: res.client });
    } catch (err) {
      errors.push({ server: serverName, error: String(err?.message || err).slice(0, 200) });
      log?.warn?.('MCP server failed to connect', { server: serverName, error: String(err?.message || err) });
    }
  }
  return { enabled: true, connected, skipped, errors };
}

