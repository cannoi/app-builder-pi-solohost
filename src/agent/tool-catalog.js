/**
 * Unified Tool Catalog & Result Normalizer (single source of truth).
 *
 * Bridges native function-calling schemas (src/agent/tool-schemas.js) with
 * governance metadata required across autonomous agent execution:
 *   - permission: 'SAFE' | 'CONTROLLED' | 'SENSITIVE'
 *   - category:   'filesystem' | 'search' | 'intel' | 'exec' | 'web' | 'browser' | 'database' | 'snapshot' | 'mcp' | 'control'
 *   - environment:'host' | 'project' | 'network' | 'browser' | 'database' | 'mcp'
 *   - timeoutMs, supportsCancel, readOnly
 *   - structured result contract: { ok, status, data, error, meta }
 */
import { AGENT_EXEC_ALLOWED } from '../ai/agent-tools.js';
import { STATUS } from '../engineering/validation/status.js';
import { redactDeep, redactText } from '../engineering/redact.js';

export const TOOL_PERMISSIONS = Object.freeze({
  SAFE: 'SAFE',
  CONTROLLED: 'CONTROLLED',
  SENSITIVE: 'SENSITIVE',
});

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const bool = (description) => ({ type: 'boolean', description });

/**
 * Map legacy engineering-registry permissions onto the unified 3-tier model.
 */
export function normalizePermission(raw) {
  const s = String(raw || '').toUpperCase();
  if (s === 'SAFE' || s === 'READ') return TOOL_PERMISSIONS.SAFE;
  if (s === 'SENSITIVE' || s === 'DESTRUCTIVE') return TOOL_PERMISSIONS.SENSITIVE;
  return TOOL_PERMISSIONS.CONTROLLED;
}

/**
 * Canonical catalog entries for all built-in host-owned native tools.
 */
export const UNIFIED_TOOL_CATALOG = Object.freeze([
  // --- Core read/intel (SAFE) ---
  {
    name: 'list_files',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'List project source files. Optional path prefix filter.',
    parameters: { type: 'object', properties: { prefix: str('Only files under this relative path') } },
    outputSchema: { type: 'object', properties: { count: { type: 'integer' }, files: { type: 'array' }, truncated: { type: 'boolean' } } },
  },
  {
    name: 'list_directory',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'List the entries of one directory.',
    parameters: { type: 'object', properties: { path: str('Relative directory, "." for root') } },
    outputSchema: { type: 'object', properties: { path: { type: 'string' }, items: { type: 'array' } } },
  },
  {
    name: 'search_text',
    category: 'search',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 20_000,
    supportsCancel: false,
    description: 'Search source text (case-insensitive unless caseSensitive). Returns path:line matches.',
    parameters: {
      type: 'object',
      properties: {
        query: str('Text to find'),
        pathPrefix: str('Limit to this path prefix'),
        caseSensitive: bool('Match exact letter casing'),
        maxMatches: int('Max matches (<=120)', { minimum: 1, maximum: 120 }),
      },
      required: ['query'],
    },
    outputSchema: { type: 'object', properties: { query: { type: 'string' }, matches: { type: 'array' }, truncated: { type: 'boolean' } } },
  },
  {
    name: 'read_file',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Read a file, optionally a 1-indexed inclusive line range. Always read before editing.',
    parameters: {
      type: 'object',
      properties: {
        path: str('Relative file path'),
        startLine: int('First line (1-indexed)', { minimum: 1 }),
        endLine: int('Last line (inclusive)', { minimum: 1 }),
      },
      required: ['path'],
    },
    outputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' }, totalLines: { type: 'integer' } } },
  },
  {
    name: 'inspect_package',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Summarize package.json (scripts, deps, type).',
    parameters: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { package: { type: 'object' } } },
  },
  {
    name: 'inspect_compose',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Read the SoloHost docker-compose file.',
    parameters: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { compose: { type: ['object', 'null'] } } },
  },
  {
    name: 'inspect_config_options',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Read config_options.yml.',
    parameters: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { config: { type: ['object', 'null'] } } },
  },
  {
    name: 'inspect_diff',
    category: 'snapshot',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Inspect changed, added, and removed files relative to the latest project snapshot or workspace manifest.',
    parameters: {
      type: 'object',
      properties: {
        snapshotId: str('Optional snapshot ID to diff against (defaults to latest snapshot)'),
      },
    },
    outputSchema: { type: 'object', properties: { added: { type: 'array' }, modified: { type: 'array' }, removed: { type: 'array' } } },
  },
  // --- Extended project intelligence (SAFE, opt-in via includeIntel) ---
  {
    name: 'inspect_project',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Inspect project index (stack, entry point, served HTML/CSS/JS graph, theme, rules files).',
    parameters: { type: 'object', properties: { query: str('Optional focus task for on-demand skill hints') } },
    outputSchema: { type: 'object', properties: { stack: { type: 'object' }, served: { type: 'object' }, rules: { type: 'array' } } },
  },
  {
    name: 'semantic_search',
    category: 'search',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 20_000,
    supportsCancel: false,
    description: 'Multi-token symbol, filename, outline, and content relevance search across project files.',
    parameters: {
      type: 'object',
      properties: {
        query: str('Natural language or identifier query'),
        pathPrefix: str('Optional relative directory prefix'),
        limit: int('Max ranked files (1-20)', { minimum: 1, maximum: 20 }),
      },
      required: ['query'],
    },
    outputSchema: { type: 'object', properties: { results: { type: 'array' } } },
  },
  {
    name: 'inspect_import_graph',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Inspect JS/TS local import/require dependency graph, external packages, and broken local imports.',
    parameters: {
      type: 'object',
      properties: {
        path: str('Optional relative file path to focus incoming/outgoing edges'),
      },
    },
    outputSchema: { type: 'object', properties: { edges: { type: 'array' }, brokenLocalImports: { type: 'array' } } },
  },
  {
    name: 'inspect_routes',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Inspect server HTTP routes, client fetch/form calls, and unmatched broken references.',
    parameters: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { routes: { type: 'array' }, unmatchedClientCalls: { type: 'array' }, hasHealth: { type: 'boolean' } } },
  },
  {
    name: 'inspect_env',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Audit process.env references versus .env.example / compose declarations (never reveals secret values).',
    parameters: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { used: { type: 'array' }, declared: { type: 'array' }, missing: { type: 'array' } } },
  },
  {
    name: 'inspect_deps',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 12_000,
    supportsCancel: false,
    description: 'Detect package manager from lockfile, list dependencies, and find undeclared imported packages.',
    parameters: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { packageManager: { type: 'string' }, lockfile: { type: 'string' }, missing: { type: 'array' } } },
  },
  {
    name: 'syntax_check',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 30_000,
    supportsCancel: true,
    description: 'Run syntax validation (node --check) across project JS/MJS/CJS files.',
    parameters: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { status: { type: 'string' }, checked: { type: 'integer' }, errors: { type: 'array' } } },
  },
  {
    name: 'start_preview',
    category: 'intel',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 60_000,
    supportsCancel: true,
    description: 'Start, reuse, or restart the local project preview server (loopback only). Automatically restarts if source files changed after startup or restart=true. Call before preview_request.',
    parameters: {
      type: 'object',
      properties: {
        restart: bool('Force restart the preview server even if source files appear unchanged'),
      },
    },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, port: { type: ['integer', 'null'] }, url: { type: ['string', 'null'] }, reused: { type: 'boolean' } } },
  },
  {
    name: 'preview_status',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Read latest live preview status, port, health check, and browser verification state.',
    parameters: {
      type: 'object',
      properties: {
        checkHttp: bool('Optionally probe local preview /health endpoint if running'),
      },
    },
    outputSchema: { type: 'object', properties: { runtimeStatus: { type: 'string' }, port: { type: ['integer', 'null'] } } },
  },
  {
    name: 'preview_logs',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Read redacted server runtime logs, last startup error, and browser console/page errors.',
    parameters: {
      type: 'object',
      properties: {
        maxChars: int('Max characters to return (<=10000)', { minimum: 300, maximum: 10000 }),
      },
    },
    outputSchema: { type: 'object', properties: { logs: { type: 'string' }, error: { type: ['string', 'null'] } } },
  },
  {
    name: 'preview_request',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: false,
    timeoutMs: 15_000,
    supportsCancel: true,
    description: 'Send a loopback-only HTTP request to the project preview (GET/POST/PUT/PATCH/DELETE/HEAD). Supports JSON body, multipart file upload (base64), headers, and an automatic per-session cookie jar (Set-Cookie persisted across calls). Use after writes to verify routes, login cookies, upload, and persistence.',
    parameters: {
      type: 'object',
      properties: {
        path: str('Relative path starting with "/", e.g. "/health" or "/api/photos"'),
        method: str('HTTP method', { enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] }),
        body: { type: 'object', description: 'Optional JSON body for POST/PUT/PATCH' },
        headers: { type: 'object', description: 'Optional extra HTTP headers (string values only)' },
        cookies: { type: 'object', description: 'Optional cookie name/value map for this request' },
        multipart: {
          type: 'object',
          description: 'Optional multipart form upload (loopback only)',
          properties: {
            fieldName: str('Form field name, default file'),
            fileName: str('File name, e.g. photo.png'),
            contentBase64: str('File bytes as base64'),
            contentType: str('MIME type, e.g. image/png'),
            fields: { type: 'object', description: 'Additional text fields' },
          },
        },
        timeoutMs: int('Request timeout ms (1000-15000)', { minimum: 1000, maximum: 15000 }),
      },
      required: ['path'],
    },
    outputSchema: { type: 'object', properties: { httpStatus: { type: 'integer' }, contentType: { type: 'string' }, bodySnippet: { type: 'string' } } },
  },
  {
    name: 'inspect_selected_element',
    category: 'intel',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 12_000,
    supportsCancel: false,
    description: 'Inspect the UI element selected in Preview and locate matching source template/CSS/JS files.',
    parameters: {
      type: 'object',
      properties: {
        selector: str('Optional CSS selector override'),
        text: str('Optional element visible text override'),
        tag: str('Optional HTML tag name override'),
      },
    },
    outputSchema: { type: 'object', properties: { selectedElement: { type: 'object' }, sourceMatches: { type: 'array' } } },
  },
  // --- File write & snapshot tools (CONTROLLED / SENSITIVE) ---
  {
    name: 'search_replace',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Replace text in an EXISTING file. `search` must match exactly once (include enough surrounding lines). Prefer this over rewriting whole files.',
    parameters: {
      type: 'object',
      properties: {
        path: str('Relative file path'),
        search: str('Exact text to find (must be unique)'),
        replace: str('Replacement text'),
      },
      required: ['path', 'search', 'replace'],
    },
    outputSchema: { type: 'object', properties: { path: { type: 'string' }, bytes: { type: 'integer' }, changed: { type: 'boolean' } } },
  },
  {
    name: 'set_theme_tokens',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Safely update or insert :root CSS variables (such as --primary, --accent, --bg) in public/styles.css or public/index.html without fragile text matching.',
    parameters: {
      type: 'object',
      properties: {
        path: str('Optional target CSS or HTML file path (defaults to public/styles.css then public/index.html)'),
        tokens: { type: 'object', description: 'Key/value CSS custom properties, e.g. {"--primary":"#15803d","--accent":"#f59e0b"}' },
      },
      required: ['tokens'],
    },
    outputSchema: { type: 'object', properties: { path: { type: 'string' }, updated: { type: 'array' }, changed: { type: 'boolean' } } },
  },
  {
    name: 'write_file',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Create a new file, or overwrite when overwrite=true. Use for new files and for rewrites that touch most of a file.',
    parameters: {
      type: 'object',
      properties: {
        path: str('Relative file path'),
        content: str('Full file content'),
        overwrite: bool('Allow overwriting an existing file'),
      },
      required: ['path', 'content'],
    },
    outputSchema: { type: 'object', properties: { path: { type: 'string' }, bytes: { type: 'integer' }, created: { type: 'boolean' } } },
  },
  {
    name: 'delete_file',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.SENSITIVE,
    environment: 'project',
    readOnly: false,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Safely delete a non-sensitive workspace file inside the project root.',
    parameters: {
      type: 'object',
      properties: {
        path: str('Relative file path to remove'),
        force: bool('Required true when removing package.json'),
      },
      required: ['path'],
    },
    outputSchema: { type: 'object', properties: { path: { type: 'string' }, deleted: { type: 'boolean' } } },
  },
  {
    name: 'move_file',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Rename or move a workspace file within the project root.',
    parameters: {
      type: 'object',
      properties: {
        from: str('Current relative file path'),
        to: str('New relative file path'),
        overwrite: bool('Allow overwriting destination file if it exists'),
      },
      required: ['from', 'to'],
    },
    outputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' }, moved: { type: 'boolean' } } },
  },
  {
    name: 'create_snapshot',
    category: 'snapshot',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 30_000,
    supportsCancel: false,
    description: 'Create a restore checkpoint snapshot of the project before risky multi-file edits.',
    parameters: {
      type: 'object',
      properties: {
        reason: str('Short label explaining why the checkpoint is taken'),
      },
    },
    outputSchema: { type: 'object', properties: { snapshotId: { type: 'string' } } },
  },
  {
    name: 'restore_snapshot',
    category: 'snapshot',
    permission: TOOL_PERMISSIONS.SENSITIVE,
    environment: 'project',
    readOnly: false,
    timeoutMs: 30_000,
    supportsCancel: false,
    description: 'Restore workspace files back to an earlier checkpoint snapshot ID.',
    parameters: {
      type: 'object',
      properties: {
        snapshotId: str('Snapshot ID returned by create_snapshot or inspect_diff'),
      },
      required: ['snapshotId'],
    },
    outputSchema: { type: 'object', properties: { snapshotId: { type: 'string' } } },
  },
  // --- Controlled execution ---
  {
    name: 'run_command',
    category: 'exec',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 120_000,
    supportsCancel: true,
    description: `Run a named sandboxed command to verify your work. Allowed: ${AGENT_EXEC_ALLOWED.join(', ')}. No installs, no network, no shell syntax.`,
    parameters: {
      type: 'object',
      properties: {
        name: str('Named command', { enum: [...AGENT_EXEC_ALLOWED] }),
        args: { type: 'array', items: { type: 'string' }, description: 'Arguments, e.g. ["server.js"] for node.check or ["build"] for npm.run' },
      },
      required: ['name'],
    },
    outputSchema: { type: 'object', properties: { command: { type: 'string' }, exitCode: { type: ['integer', 'null'] }, stdout: { type: 'string' }, stderr: { type: 'string' } } },
  },
  {
    name: 'install_dependency',
    category: 'exec',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 120_000,
    supportsCancel: true,
    description: 'Safely install validated npm packages in the project root using the detected package manager (--ignore-scripts, no shell).',
    parameters: {
      type: 'object',
      properties: {
        packages: { type: 'array', items: { type: 'string' }, description: 'Package specs, e.g. ["zod@^3.23.8"]' },
        dev: bool('Install into devDependencies'),
      },
      required: ['packages'],
    },
    outputSchema: { type: 'object', properties: { packageManager: { type: 'string' }, installed: { type: 'array' } } },
  },
  // --- Web research tools (SAFE read-only external, SSRF-guarded, opt-in via allowWeb) ---
  {
    name: 'web_search',
    category: 'web',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'network',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: true,
    description: 'Search public web documentation and technical references. Returns untrusted-data wrapped snippets.',
    parameters: {
      type: 'object',
      properties: {
        query: str('Search query'),
        limit: int('Max results (1-10)', { minimum: 1, maximum: 10 }),
      },
      required: ['query'],
    },
    outputSchema: { type: 'object', properties: { results: { type: 'array' }, untrusted: { type: 'boolean' } } },
  },
  {
    name: 'web_read',
    category: 'web',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'network',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: true,
    description: 'Fetch and extract plain text from a safe public http(s) URL (SSRF-guarded, untrusted-data framed).',
    parameters: {
      type: 'object',
      properties: {
        url: str('Public http(s) URL'),
        maxChars: int('Max text characters (<=12000)', { minimum: 200, maximum: 12000 }),
      },
      required: ['url'],
    },
    outputSchema: { type: 'object', properties: { url: { type: 'string' }, content: { type: 'string' }, untrusted: { type: 'boolean' } } },
  },
  {
    name: 'search_package',
    category: 'web',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'network',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: true,
    description: 'Search the npm registry for real packages, versions, descriptions, and homepages.',
    parameters: {
      type: 'object',
      properties: {
        query: str('Package name or keyword'),
        limit: int('Max results (1-10)', { minimum: 1, maximum: 10 }),
      },
      required: ['query'],
    },
    outputSchema: { type: 'object', properties: { packages: { type: 'array' } } },
  },
  {
    name: 'search_documentation',
    category: 'web',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'network',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: true,
    description: 'Search official web developer documentation (MDN / public docs).',
    parameters: {
      type: 'object',
      properties: {
        query: str('Documentation query'),
        stack: str('Optional stack hint, e.g. html, css, javascript, node'),
      },
      required: ['query'],
    },
    outputSchema: { type: 'object', properties: { results: { type: 'array' } } },
  },
  {
    name: 'search_github',
    category: 'web',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'network',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: true,
    description: 'Search public GitHub repositories (read-only metadata, stars, license).',
    parameters: {
      type: 'object',
      properties: {
        query: str('Repository search query'),
        limit: int('Max results (1-10)', { minimum: 1, maximum: 10 }),
      },
      required: ['query'],
    },
    outputSchema: { type: 'object', properties: { repositories: { type: 'array' } } },
  },
  // --- Browser / DB (opt-in scopes) ---
  {
    name: 'browser_check',
    category: 'browser',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'browser',
    readOnly: true,
    timeoutMs: 60_000,
    supportsCancel: true,
    description: 'One-shot smoke inspection of a local loopback preview URL with Chromium/Playwright (returns NOT_AVAILABLE when Chromium is absent).',
    parameters: {
      type: 'object',
      properties: {
        baseUrl: str('Local http://127.0.0.1:... or http://localhost:... URL'),
        mobile: bool('Test mobile viewport (390x844)'),
      },
      required: ['baseUrl'],
    },
    outputSchema: { type: 'object', properties: { status: { type: 'string' }, findings: { type: 'array' } } },
  },
  {
    name: 'browser_start',
    category: 'browser',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'browser',
    readOnly: false,
    timeoutMs: 45_000,
    supportsCancel: true,
    description: 'Start an interactive Playwright browser session on a local loopback preview URL.',
    parameters: {
      type: 'object',
      properties: {
        url: str('Local loopback preview URL (http://127.0.0.1:... or http://localhost:...)'),
        viewport: str('desktop | tablet | mobile', { enum: ['desktop', 'tablet', 'mobile'] }),
      },
    },
    outputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, url: { type: 'string' } } },
  },
  {
    name: 'browser_navigate',
    category: 'browser',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'browser',
    readOnly: false,
    timeoutMs: 30_000,
    supportsCancel: true,
    description: 'Navigate an active browser session to a local loopback URL or reload the page.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Session ID from browser_start'),
        url: str('Target loopback URL'),
        reload: bool('Reload current page instead of navigating'),
      },
      required: ['sessionId'],
    },
    outputSchema: { type: 'object', properties: { url: { type: 'string' }, title: { type: 'string' } } },
  },
  {
    name: 'browser_click',
    category: 'browser',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'browser',
    readOnly: false,
    timeoutMs: 20_000,
    supportsCancel: true,
    description: 'Click an element inside an active browser session by CSS selector or visible text.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        selector: str('CSS selector'),
        text: str('Visible button/link text'),
      },
      required: ['sessionId'],
    },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, url: { type: 'string' } } },
  },
  {
    name: 'browser_fill',
    category: 'browser',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'browser',
    readOnly: false,
    timeoutMs: 20_000,
    supportsCancel: true,
    description: 'Fill a form input or textarea in an active browser session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        selector: str('Input CSS selector'),
        label: str('Accessible label text'),
        value: str('Value to enter'),
      },
      required: ['sessionId', 'value'],
    },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  },
  {
    name: 'browser_select',
    category: 'browser',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'browser',
    readOnly: false,
    timeoutMs: 20_000,
    supportsCancel: true,
    description: 'Select an option in a <select> control inside an active browser session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        selector: str('Select CSS selector'),
        value: str('Option value'),
        optionLabel: str('Option visible label'),
      },
      required: ['sessionId', 'selector'],
    },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  },
  {
    name: 'browser_submit',
    category: 'browser',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'browser',
    readOnly: false,
    timeoutMs: 20_000,
    supportsCancel: true,
    description: 'Submit a form inside an active browser session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        selector: str('Optional form or submit button selector'),
        buttonText: str('Optional submit button text'),
      },
      required: ['sessionId'],
    },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, url: { type: 'string' } } },
  },
  {
    name: 'browser_scroll',
    category: 'browser',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'browser',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Scroll the page or bring a target element into view in an active browser session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        selector: str('Optional selector to scroll into view'),
        deltaY: int('Vertical scroll offset in pixels'),
      },
      required: ['sessionId'],
    },
    outputSchema: { type: 'object', properties: { scrollX: { type: 'integer' }, scrollY: { type: 'integer' } } },
  },
  {
    name: 'browser_screenshot',
    category: 'browser',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'browser',
    readOnly: true,
    timeoutMs: 20_000,
    supportsCancel: true,
    description: 'Capture a screenshot PNG for an active browser session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        label: str('Short label for the screenshot artifact'),
        fullPage: bool('Capture full scrollable page'),
      },
      required: ['sessionId'],
    },
    outputSchema: { type: 'object', properties: { path: { type: 'string' }, bytes: { type: 'integer' } } },
  },
  {
    name: 'browser_console',
    category: 'browser',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'browser',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Read console errors, warnings, and uncaught pageErrors in an active browser session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        includeInfo: bool('Include recent info logs'),
      },
      required: ['sessionId'],
    },
    outputSchema: { type: 'object', properties: { consoleErrors: { type: 'array' }, pageErrors: { type: 'array' } } },
  },
  {
    name: 'browser_network',
    category: 'browser',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'browser',
    readOnly: true,
    timeoutMs: 10_000,
    supportsCancel: false,
    description: 'Inspect network requests and HTTP/network failures in an active browser session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        failedOnly: bool('Only return failed requests'),
        apiOnly: bool('Only return /api/* calls'),
      },
      required: ['sessionId'],
    },
    outputSchema: { type: 'object', properties: { failedRequests: { type: 'array' }, criticalRequests: { type: 'array' } } },
  },
  {
    name: 'browser_console_network',
    category: 'browser',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'browser',
    readOnly: true,
    timeoutMs: 12_000,
    supportsCancel: false,
    description: 'Read both console errors/pageErrors and network requests/failures for an active browser session in one call.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        failedOnly: bool('Only include failed requests'),
      },
      required: ['sessionId'],
    },
    outputSchema: { type: 'object', properties: { consoleErrors: { type: 'array' }, failedRequests: { type: 'array' } } },
  },
  {
    name: 'browser_assert',
    category: 'browser',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'browser',
    readOnly: true,
    timeoutMs: 20_000,
    supportsCancel: true,
    description: 'Run deterministic UI assertions (text_contains, selector_exists, no_console_errors, no_failed_requests) in an active browser session.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
        assertions: { type: 'array', items: { type: 'object' }, description: 'Assertions to evaluate' },
      },
      required: ['sessionId', 'assertions'],
    },
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, verdict: { type: 'string' }, results: { type: 'array' } } },
  },
  {
    name: 'browser_close',
    category: 'browser',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'browser',
    readOnly: false,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Close an active browser session and return final QA evidence summary.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: str('Active browser sessionId'),
      },
      required: ['sessionId'],
    },
    outputSchema: { type: 'object', properties: { closed: { type: 'boolean' }, verdict: { type: 'string' } } },
  },
  {
    name: 'db_probe',
    category: 'database',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'database',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Verify real database adapter availability (sqlite, postgresql, mysql, mongodb, redis). Never mocks.',
    parameters: {
      type: 'object',
      properties: {
        adapter: str('Database adapter id', { enum: ['sqlite', 'postgresql', 'mysql', 'mongodb', 'redis'] }),
      },
      required: ['adapter'],
    },
    outputSchema: { type: 'object', properties: { adapter: { type: 'string' }, mode: { type: 'string' }, ok: { type: 'boolean' } } },
  },
  {
    name: 'inspect_database',
    category: 'database',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'database',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: false,
    description: 'Inspect local SQLite database files, tables, columns, views, and indexes (read-only).',
    parameters: {
      type: 'object',
      properties: {
        dbPath: str('Optional relative path to .db/.sqlite file'),
      },
    },
    outputSchema: { type: 'object', properties: { sqliteFiles: { type: 'array' }, databases: { type: 'array' } } },
  },
  {
    name: 'execute_readonly_query',
    category: 'database',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'database',
    readOnly: true,
    timeoutMs: 15_000,
    supportsCancel: true,
    description: 'Run a read-only SELECT / WITH / EXPLAIN / read-only PRAGMA SQL query against a project SQLite database (writes/DDL blocked).',
    parameters: {
      type: 'object',
      properties: {
        sql: str('Read-only SQL statement (SELECT / WITH / EXPLAIN / metadata PRAGMA)'),
        dbPath: str('Optional relative path to .db/.sqlite file'),
        limit: int('Max returned rows (1-50)', { minimum: 1, maximum: 50 }),
      },
      required: ['sql'],
    },
    outputSchema: { type: 'object', properties: { columns: { type: 'array' }, rows: { type: 'array' }, rowCount: { type: 'integer' } } },
  },
  // --- Workspace Visibility, Batch Write & Sandboxed Custom Tools (v1.42.7) ---
  {
    name: 'get_workspace_status',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 12_000,
    supportsCancel: false,
    description: 'Return a live snapshot of the workspace: file count, recent files, package.json scripts/deps, /health status, frontend files present, and custom sandbox tools.',
    parameters: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { fileCount: { type: 'integer' }, totalBytes: { type: 'integer' }, recentFiles: { type: 'array' }, customSandboxTools: { type: 'array' } } },
  },
  {
    name: 'batch_write_files',
    category: 'filesystem',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 25_000,
    supportsCancel: false,
    description: 'Write up to 8 small project files in one tool call. For large full files (HTML/JS/CSS/server), keep to 1-2 files per call to avoid output token truncation. Returns written[] and failed[] per file.',
    parameters: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          description: 'Up to 8 { path, content, overwrite? } entries to write (1-2 max for large full files)',
          items: {
            type: 'object',
            properties: {
              path: str('Relative file path inside project source'),
              content: str('Complete file contents'),
              overwrite: bool('Overwrite existing file if true'),
            },
            required: ['path', 'content'],
          },
        },
        overwrite: bool('Default overwrite flag for all entries'),
      },
      required: ['files'],
    },
    outputSchema: { type: 'object', properties: { writtenCount: { type: 'integer' }, written: { type: 'array' }, failed: { type: 'array' } } },
  },
  {
    name: 'create_sandbox_tool',
    category: 'exec',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 12_000,
    supportsCancel: false,
    description: 'Create or update a reusable Node.js ESM helper tool inside the isolated .agent-tools sandbox directory (outside exported app source). Export default async function({ input, workspaceDir }) returning JSON.',
    parameters: {
      type: 'object',
      properties: {
        name: str('Tool name (lowercase letters, digits, underscores, 2-41 chars)'),
        description: str('Short description of what this helper tool does'),
        code: str('ESM JavaScript code exporting default async function({ input, workspaceDir })'),
      },
      required: ['name', 'description', 'code'],
    },
    outputSchema: { type: 'object', properties: { toolName: { type: 'string' }, created: { type: 'boolean' }, bytes: { type: 'integer' } } },
  },
  {
    name: 'list_sandbox_tools',
    category: 'exec',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'project',
    readOnly: true,
    timeoutMs: 8_000,
    supportsCancel: false,
    description: 'List custom helper tools already created in this project sandbox.',
    parameters: { type: 'object', properties: {} },
    outputSchema: { type: 'object', properties: { count: { type: 'integer' }, tools: { type: 'array' } } },
  },
  {
    name: 'run_sandbox_tool',
    category: 'exec',
    permission: TOOL_PERMISSIONS.CONTROLLED,
    environment: 'project',
    readOnly: false,
    timeoutMs: 25_000,
    supportsCancel: false,
    description: 'Execute a previously created sandbox helper tool by name inside a restricted child process with scrubbed env and timeout.',
    parameters: {
      type: 'object',
      properties: {
        name: str('Name of the custom sandbox tool to run'),
        input: { type: 'object', description: 'Optional JSON input object passed to the tool' },
        timeoutMs: int('Execution timeout in ms (1000-20000)', { minimum: 1000, maximum: 20000 }),
      },
      required: ['name'],
    },
    outputSchema: { type: 'object', properties: { toolName: { type: 'string' }, exitCode: { type: 'integer' }, result: {}, stdout: { type: 'string' } } },
  },
  // --- Control ---
  {
    name: 'finish',
    category: 'control',
    permission: TOOL_PERMISSIONS.SAFE,
    environment: 'host',
    readOnly: true,
    timeoutMs: 5_000,
    supportsCancel: false,
    description: 'Call when the task is complete (or cannot be completed). `summary` is shown to the user — write it in the user\'s language, plain words, no jargon.',
    parameters: {
      type: 'object',
      properties: {
        summary: str('Short plain-language summary of what was done / found'),
        status: str('done | blocked', { enum: ['done', 'blocked'] }),
      },
      required: ['summary'],
    },
    outputSchema: { type: 'object', properties: { summary: { type: 'string' }, status: { type: 'string' } } },
  },
]);

const CATALOG_BY_NAME = new Map(UNIFIED_TOOL_CATALOG.map((t) => [t.name, t]));

export function getToolDescriptor(name) {
  return CATALOG_BY_NAME.get(String(name || '')) || null;
}

export function listToolMetadata() {
  return UNIFIED_TOOL_CATALOG.map(({ name, category, permission, environment, readOnly, timeoutMs, supportsCancel, description }) => ({
    name,
    category,
    permission,
    environment,
    readOnly,
    timeoutMs,
    supportsCancel,
    description,
  }));
}

/** Convert a catalog descriptor into the minimal function-calling schema expected by AI providers. */
export function toProviderSchema(entry) {
  return {
    name: entry.name,
    description: entry.description,
    parameters: entry.parameters,
  };
}

/**
 * Normalize any tool result into the canonical structured envelope:
 *   { tool, ok, status, data, error, meta }
 * Preserves top-level legacy fields alongside structured fields for backward compatibility.
 */
export function normalizeToolResult(tool, raw = {}, meta = {}) {
  const desc = getToolDescriptor(tool);
  const ok = raw?.ok !== false;
  const status = raw?.status || (ok ? STATUS.PASS : STATUS.FAIL);
  const safeError = raw?.error ? redactText(String(raw.error)).slice(0, 600) : undefined;
  const data = raw?.data !== undefined ? redactDeep(raw.data) : undefined;
  return {
    ...raw,
    tool: String(tool || raw?.tool || 'unknown'),
    ok,
    status,
    ...(data !== undefined ? { data } : {}),
    ...(safeError !== undefined ? { error: safeError } : {}),
    meta: {
      permission: desc?.permission || meta.permission || TOOL_PERMISSIONS.CONTROLLED,
      category: desc?.category || meta.category || 'unknown',
      environment: desc?.environment || meta.environment || 'host',
      ...(meta.durationMs != null ? { durationMs: meta.durationMs } : {}),
      ...(raw?.untrusted ? { untrusted: true } : {}),
    },
  };
}
