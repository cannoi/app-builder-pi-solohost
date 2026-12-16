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
    name: 'get_preview_state',
    description: 'Inspect the running app preview DOM, computed styles, light/dark theme toggle behavior, and console/network errors.',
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

];

export default PANEL_READ_TOOL_SCHEMAS;
