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
      properties: { projectId: { type: 'string' }, path: { type: 'string' } },
      required: ['path'],
    },
  },
  {
    name: 'get_last_changes',
    description: 'Inspect added/removed/modified files and diffs compared to the latest project snapshot.',
    parameters: {
      type: 'object',
      properties: { projectId: { type: 'string' } },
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
];

export default PANEL_READ_TOOL_SCHEMAS;
