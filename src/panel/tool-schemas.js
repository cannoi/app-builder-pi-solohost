/**
 * Normalized JSON-schema read-only tool definitions for AI Panel tool calling (P3).
 * Used for both native provider tool-calling APIs and JSON fallback prompts.
 */
export const PANEL_READ_TOOL_SCHEMAS = [
  {
    name: 'project_stats',
    description: 'Get full project file count, total lines/bytes, stack, theme/CSS strategy, entry point, served assets, and largest files.',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' }, force: { type: 'boolean' } },
    },
  },
  {
    name: 'find_relevant_files',
    description: 'Rank all project files by relevance to a request or topic using content + path scoring.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        query: { type: 'string', description: 'User request or topic keywords' },
        mode: { type: 'string', enum: ['improve', 'diagnose', 'upgrade', 'chat'] },
        limit: { type: 'number' },
        force: { type: 'boolean', description: 'Bypass cached project-index and scan disk live' },
      },
      required: ['query'],
    },
  },
  {
    name: 'tree',
    description: 'List project file paths with sizes and line counts; explicitly flags truncated=true and total count when limited.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        prefix: { type: 'string' },
        glob: { type: 'string' },
        limit: { type: 'number' },
        force: { type: 'boolean', description: 'Bypass cached project-index and scan disk live' },
      },
    },
  },
  {
    name: 'read_file',
    description: 'Read one or multiple files by path/paths, optional line ranges (startLine/endLine), or windowed outline+keyword slices.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        path: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        startLine: { type: 'number' },
        endLine: { type: 'number' },
        windowed: { type: 'boolean' },
        query: { type: 'string' },
      },
    },
  },
  {
    name: 'search_code',
    description: 'Search across ALL non-generated project source files with optional regex, glob filter, and context lines.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        query: { type: 'string' },
        regex: { type: 'boolean' },
        glob: { type: 'string' },
        contextLines: { type: 'number' },
        limit: { type: 'number' },
        force: { type: 'boolean', description: 'Bypass cached project-index and scan disk live' },
      },
      required: ['query'],
    },
  },
  {
    name: 'outline',
    description: 'Get function/route/CSS rule/HTML section outline with line numbers for one or more files.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        path: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'who_serves',
    description: 'Check whether a CSS/JS/HTML file is actually served by the server entry point or HTML files, and find duplicate basename files.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        path: { type: 'string' },
        force: { type: 'boolean', description: 'Bypass cached project-index and scan disk live' },
      },
      required: ['path'],
    },
  },
  {
    name: 'get_last_changes',
    description: 'Inspect added/removed/modified files and diffs compared to the latest project snapshot.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        force: { type: 'boolean', description: 'Bypass cached project-index and scan disk live' },
      },
    },
  },
  {
    name: 'inspect_import_graph',
    description: 'Inspect static import/export dependency edges, high fan-in hotspots, and broken/unresolved imports across the project.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        file: { type: 'string', description: 'Optional focus file path' },
      },
    },
  },
  {
    name: 'inspect_routes',
    description: 'Inspect all static backend API/Express routes and client fetch/API references detected directly from source code.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
      },
    },
  },
  {
    name: 'analyze_impact',
    description: 'Compute blast radius, directly/indirectly impacted modules, dependent callers, affected APIs/tables, and suggested regression tests for changed files.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        files: { type: 'array', items: { type: 'string' }, description: 'Target or changed file paths' },
        maxDepth: { type: 'number', description: 'Dependency traversal depth (default 4)' },
      },
      required: ['files'],
    },
  },
  {
    name: 'find_callers',
    description: 'Locate definitions and call-sites/references of a function, symbol, API route, table name, or DOM id across all non-sensitive project files.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        symbol: { type: 'string', description: 'Symbol name, API route path (e.g. /api/orders), or identifier' },
        limit: { type: 'number', description: 'Max references (default 40)' },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'trace_execution_flow',
    description: 'Trace execution flow from UI/client call -> API route -> validation/middleware -> business logic/service -> database/side effects, flagging unverified/dynamic branches.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        entry: { type: 'string', description: 'Route path (/api/...), file path, or symbol name' },
        query: { type: 'string', description: 'Alternative search seed if entry is omitted' },
        maxDepth: { type: 'number', description: 'Max dependency traversal depth (default 4)' },
      },
    },
  },
  {
    name: 'get_intelligence_map',
    description: 'Return the unified 9-submap Project Intelligence Map (architecture, dependency, executionFlow, dataFlow, businessLogic, api, database, evidence, impact) with sourceHash and verifiedAt.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        force: { type: 'boolean', description: 'Force refresh from disk even if cached' },
        summaryOnly: { type: 'boolean', description: 'Return compact text summary instead of full structured map' },
      },
    },
  },
  {
    name: 'check_backend_contract',
    description: 'Verify statically that frontend forms/actions call real backend /api/... endpoints and server persists data to SQLite or atomic data/*.json (never localStorage/RAM-only mocks).',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        strict: { type: 'boolean' },
      },
    },
  },
  {
    name: 'inspect_app_db',
    description: 'Inspect the project live SQLite databases (data/*.db, *.sqlite) and data/*.json files strictly read-only: returns real table names, exact row counts, sample rows (secrets redacted), and guarded if(count === 0) seed-drift warnings compared against server code.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        sampleLimit: { type: 'number', description: 'Sample rows per table (default 5, max 20)' },
        includeSeedDrift: { type: 'boolean', description: 'Compare live row counts against guarded if(count===0) seed blocks (default true)' },
      },
    },
  },
  {
    name: 'fetch_preview_api',
    description: 'Send a read-only GET request to a same-origin /api/... path on the running local preview server (returns HTTP status, item count, and bounded redacted JSON sample) to verify what the live app actually serves.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        path: { type: 'string', description: 'Same-origin path starting with / (e.g. "/api/menu" or "/api/products")' },
        timeoutMs: { type: 'number', description: 'Request timeout in ms (default 5000, max 10000)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'get_preview_state',
    description: 'Inspect the running app preview DOM, computed styles, image/list counts, visible text sample, light/dark theme toggle behavior, and console/network errors.',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' }, checkThemeToggle: { type: 'boolean' } },
    },
  },
  {
    name: 'get_test_results',
    description: 'Read latest test_results, E2E verification, and test reports for the active project.',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' }, limit: { type: 'number' } },
    },
  },
  {
    name: 'get_runtime',
    description: 'Get live preview runtime status and URL.',
    parameters: { type: 'object', properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'get_jobs',
    description: 'List recent Builder jobs for the project.',
    parameters: { type: 'object', properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'get_diagnosis',
    description: 'Read saved Builder diagnosis metadata.',
    parameters: { type: 'object', properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'get_advisor',
    description: 'Read saved Builder advisor metadata.',
    parameters: { type: 'object', properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'get_preview_logs',
    description: 'Read recent bounded stdout/stderr runtime logs and top fingerprinted errors with file:line locations from the live or last Preview run.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        tail: { type: 'number', description: 'Tail line count (default 80, max 300)' },
        level: { type: 'string', enum: ['error', 'warn', 'info'] },
        since: { type: 'string', description: 'ISO timestamp filter' },
      },
    },
  },
  {
    name: 'get_browser_checks',
    description: 'Read structured Browser QA / interactive check reports (steps, console/page errors, failed same-origin requests, screenshots, verdict).',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        last: { type: 'number', description: 'Number of recent reports to return (default 1, max 5)' },
      },
    },
  },
  {
    name: 'get_console_errors',
    description: 'Read browser console errors, uncaught pageErrors, failed same-origin requests, and top preview runtime errors together.',
    parameters: { type: 'object', properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'run_preview_check',
    description: 'Run safe interactive browser reproduction steps (max 10 steps: navigate same-origin, click, type, scroll, wait, screenshot; 30s timeout; supports dryRun).',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        dryRun: { type: 'boolean' },
        steps: {
          type: 'array',
          description: 'Allowed step objects: { kind: "navigate"|"click"|"type"|"scroll"|"wait"|"screenshot", selector?, url?, value?, text?, deltaY?, ms?, label? }',
          items: { type: 'object' },
        },
      },
      required: ['steps'],
    },
  },
  {
    name: 'start_preview',
    description: 'Start or restart the native Preview runtime for the active project so live logs and UI checks can run.',
    parameters: { type: 'object', properties: { projectId: { type: 'string' } } },
  },
  {
    name: 'memory_search',
    description: 'Search archived and recent chat messages in this workspace using SQLite FTS5 before answering questions about past discussions.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        query: { type: 'string', description: 'Keywords or phrase to search in past messages' },
        limit: { type: 'number', description: 'Max matching messages (default 8, max 20)' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memory_open_topics',
    description: 'Read the workspace discussion ledger of open topics, pending questions, resolved decisions, and deferred items.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        includeResolved: { type: 'boolean', description: 'Include resolved/superseded topics in addition to open/deferred ones' },
      },
    },
  },
  {
    name: 'memory_upsert_decision',
    description: 'Record or update a discussion topic status or project architectural decision (ADR) in persistent Project Memory.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        topic: { type: 'string', description: 'Topic key or decision title' },
        decision: { type: 'string', description: 'Concrete agreed decision or rationale' },
        reason: { type: 'string', description: 'Why this decision was chosen or alternatives rejected' },
        status: { type: 'string', enum: ['open', 'resolved', 'approved', 'rejected', 'deferred'] },
        missionId: { type: 'string' },
      },
      required: ['topic', 'decision'],
    },
  },
  {
    name: 'preferences_get',
    description: 'Read saved Tier-3 global user preferences (only whitelisted language/conciseness/layout preferences, never secrets).',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'preferences_set',
    description: 'Update whitelisted Tier-3 user preferences only after explicit user confirmation.',
    parameters: {
      type: 'object',
      properties: {
        patch: { type: 'object', description: 'Preference fields (enabled, responseStyle, preferredLanguage, confirmBeforeEdit, defaultTheme, summaryVerbosity)' },
      },
      required: ['patch'],
    },
  },
  {
    name: 'browser_agent',
    description: 'Control a real Chromium browser on a preview/staging/local URL. Modes: verify-error (console/page/network), test-app (UI journey + assertions), action (user-requested browser ops). Returns structured evidence (consoleErrors, pageErrors, failedRequests, domSummary, screenshots).',
    parameters: {
      type: 'object',
      required: ['url', 'mode', 'goal'],
      properties: {
        projectId: { type: 'string' },
        url: { type: 'string', description: 'Target HTTP/HTTPS URL of the running app (preview/local/staging).' },
        mode: { type: 'string', enum: ['verify-error', 'test-app', 'action'] },
        goal: { type: 'string', description: 'Specific objective to accomplish or verify.' },
        steps: { type: 'array', items: { type: 'string' }, description: 'Optional ordered steps or hints.' },
        assertions: { type: 'array', items: { type: 'string' }, description: 'Expected outcomes for test-app mode.' },
        maxSteps: { type: 'number' },
        timeoutMs: { type: 'number' },
        captureScreenshot: { type: 'boolean' },
        allowDestructive: { type: 'boolean', description: 'When true, allow sensitive actions (delete/payment/logout) after explicit user confirmation. Default false.' },
      },
    },
  },

  {
    name: 'browser_start',
    description: 'Start a Playwright Chromium Browser QA session (loopback preview URLs only by default). Always finish with browser_close.',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        url: { type: 'string', description: 'Optional initial loopback URL (defaults to active project live preview URL).' },
        viewport: { type: 'string', enum: ['desktop', 'tablet', 'mobile'] },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_navigate',
    description: 'Navigate an active browser session to a same-origin/loopback URL or reload the current page.',
    parameters: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        url: { type: 'string' },
        reload: { type: 'boolean' },
        waitUntil: { type: 'string', enum: ['load', 'domcontentloaded', 'networkidle', 'commit'] },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_click',
    description: 'Click an element by CSS selector or visible text inside an active browser session.',
    parameters: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        selector: { type: 'string' },
        text: { type: 'string' },
        allowDestructive: { type: 'boolean' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_fill',
    description: 'Fill an input/textarea by selector or label/placeholder inside an active browser session.',
    parameters: {
      type: 'object',
      required: ['sessionId', 'value'],
      properties: {
        sessionId: { type: 'string' },
        selector: { type: 'string' },
        label: { type: 'string' },
        value: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_select',
    description: 'Select an option in a <select> element by value or label.',
    parameters: {
      type: 'object',
      required: ['sessionId', 'selector'],
      properties: {
        sessionId: { type: 'string' },
        selector: { type: 'string' },
        value: { type: 'string' },
        label: { type: 'string' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_submit',
    description: 'Submit a form by clicking its submit button or pressing Enter.',
    parameters: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        selector: { type: 'string' },
        allowDestructive: { type: 'boolean' },
        timeoutMs: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_scroll',
    description: 'Scroll the page or scroll a selector into view.',
    parameters: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        selector: { type: 'string' },
        deltaX: { type: 'number' },
        deltaY: { type: 'number' },
        to: { type: 'string', enum: ['top', 'bottom'] },
      },
    },
  },
  {
    name: 'browser_screenshot',
    description: 'Capture a screenshot PNG for the active browser session and save it to the evidence directory.',
    parameters: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        label: { type: 'string' },
        fullPage: { type: 'boolean' },
      },
    },
  },
  {
    name: 'browser_console',
    description: 'Read collected console messages, consoleErrors, and uncaught pageErrors for an active browser session.',
    parameters: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        level: { type: 'string', enum: ['all', 'error', 'warn', 'warning', 'info', 'log'] },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_network',
    description: 'Read captured network requests and failedRequests (HTTP >= 400 or network error) for an active browser session.',
    parameters: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
        failedOnly: { type: 'boolean' },
        pathContains: { type: 'string' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'browser_assert',
    description: 'Evaluate deterministic assertions against the live page (text_contains, text_not_contains, selector_exists, selector_not_exists, selector_visible, selector_count_gte, selector_count_eq, url_contains, title_contains, no_console_errors, no_page_errors, no_failed_requests, attribute_equals, input_value_equals, img_loaded).',
    parameters: {
      type: 'object',
      required: ['sessionId', 'assertions'],
      properties: {
        sessionId: { type: 'string' },
        assertions: { type: 'array', items: { type: 'object' } },
      },
    },
  },
  {
    name: 'browser_close',
    description: 'Close an active browser session, flush SoloHostBuilderEvidenceV1 evidence into TaskContext, and return the session summary.',
    parameters: {
      type: 'object',
      required: ['sessionId'],
      properties: {
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'web_search',
    description: 'Search the public internet for documentation, web APIs, SVG icons, or image asset URLs.',
    parameters: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: 'Search keywords or topic' },
        limit: { type: 'number', description: 'Maximum results to return (1-10)' },
      },
    },
  },
  {
    name: 'web_read',
    description: 'Read safe, plain-text content from a public web URL for research, documentation, or reference.',
    parameters: {
      type: 'object',
      required: ['url'],
      properties: {
        url: { type: 'string', description: 'Public HTTP/HTTPS URL' },
        maxChars: { type: 'number', description: 'Maximum characters to return (default 8000)' },
      },
    },
  },
];

export default PANEL_READ_TOOL_SCHEMAS;
