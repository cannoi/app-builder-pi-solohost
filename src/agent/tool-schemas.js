/**
 * Native (function-calling) schemas for the host-owned agent tools.
 * Derived directly from src/agent/tool-catalog.js (single source of truth for
 * schemas, permissions, categories, timeouts, and structured result envelopes).
 */
import { UNIFIED_TOOL_CATALOG, toProviderSchema } from './tool-catalog.js';
import { WEB_TOOL_NAMES } from './tools/web-research.js';
import { INTEL_TOOL_NAMES, BROWSER_TOOL_NAMES, DB_TOOL_NAMES } from './tools/project-intel-tools.js';
import {
  SANDBOX_READ_TOOL_NAMES,
  SANDBOX_WRITE_TOOL_NAMES,
  SANDBOX_EXEC_TOOL_NAMES,
} from './tools/sandbox-tools.js';

export const READ_TOOL_NAMES = Object.freeze([
  'list_files',
  'list_directory',
  'search_text',
  'read_file',
  'inspect_package',
  'inspect_compose',
  'inspect_config_options',
  'inspect_diff',
  ...SANDBOX_READ_TOOL_NAMES,
]);
export const WRITE_TOOL_NAMES = Object.freeze([
  'search_replace',
  'set_theme_tokens',
  'write_file',
  'delete_file',
  'move_file',
  'create_snapshot',
  'restore_snapshot',
  ...SANDBOX_WRITE_TOOL_NAMES,
]);
export const EXEC_TOOL_NAMES = Object.freeze(['run_command', 'install_dependency', ...SANDBOX_EXEC_TOOL_NAMES]);
export const CONTROL_TOOL_NAMES = Object.freeze(['finish']);
export { INTEL_TOOL_NAMES, WEB_TOOL_NAMES, BROWSER_TOOL_NAMES, DB_TOOL_NAMES, SANDBOX_READ_TOOL_NAMES, SANDBOX_WRITE_TOOL_NAMES, SANDBOX_EXEC_TOOL_NAMES };

const NON_CONCURRENT_INTEL = new Set(['start_preview', 'preview_request']);
export const CONCURRENT_READ_TOOL_NAMES = Object.freeze([
  ...READ_TOOL_NAMES,
  ...INTEL_TOOL_NAMES.filter((n) => !NON_CONCURRENT_INTEL.has(n)),
  ...WEB_TOOL_NAMES,
]);

export const CREATE_PROFILE_TOOL_NAMES = Object.freeze([
  // Core read / write / exec (v1.59 unified loop)
  'get_workspace_status',
  'list_files',
  'list_directory',
  'read_file',
  'search_text',
  'syntax_check',
  'batch_write_files',
  'write_file',
  'search_replace',
  'delete_file',
  'create_sandbox_tool',
  'list_sandbox_tools',
  'run_sandbox_tool',
  'run_command',
  // Eyes: verify running app before finish
  'start_preview',
  'preview_status',
  'preview_logs',
  'preview_request',
  'finish',
]);
const CREATE_PROFILE_SET = new Set(CREATE_PROFILE_TOOL_NAMES);

export const EDIT_PROFILE_TOOL_NAMES = Object.freeze([
  'list_files',
  'list_directory',
  'search_text',
  'read_file',
  'get_workspace_status',
  'syntax_check',
  'inspect_routes',
  'inspect_selected_element',
  'search_replace',
  'set_theme_tokens',
  'write_file',
  'batch_write_files',
  'delete_file',
  'move_file',
  'run_command',
  // Eyes + hands for verification
  'start_preview',
  'preview_status',
  'preview_logs',
  'preview_request',
  'finish',
]);
const EDIT_PROFILE_SET = new Set(EDIT_PROFILE_TOOL_NAMES);

const ALL = UNIFIED_TOOL_CATALOG.map(toProviderSchema);

/** Tool schemas for a scope. Plan-only / read scopes never see write or exec tools. */
export function toolsFor({
  allowWrite = false,
  allowExec = false,
  planOnly = false,
  includeIntel = false,
  allowWeb = false,
  allowBrowser = false,
  allowDbProbe = false,
  profile = 'full',
} = {}) {
  const allowed = new Set([...READ_TOOL_NAMES, ...CONTROL_TOOL_NAMES]);
  if (includeIntel) INTEL_TOOL_NAMES.forEach((n) => allowed.add(n));
  if (profile === 'edit' || profile === 'create') {
    ['syntax_check', 'inspect_routes', 'start_preview', 'preview_status', 'preview_logs', 'preview_request', 'inspect_selected_element'].forEach((n) => allowed.add(n));
  }
  if (allowWeb) WEB_TOOL_NAMES.forEach((n) => allowed.add(n));
  if (allowBrowser) BROWSER_TOOL_NAMES.forEach((n) => allowed.add(n));
  if (allowDbProbe) DB_TOOL_NAMES.forEach((n) => allowed.add(n));
  if (allowWrite && !planOnly) WRITE_TOOL_NAMES.forEach((n) => allowed.add(n));
  if (allowExec && !planOnly) EXEC_TOOL_NAMES.forEach((n) => allowed.add(n));
  return ALL.filter((t) => {
    if (!allowed.has(t.name)) return false;
    if (profile === 'create') return CREATE_PROFILE_SET.has(t.name);
    if (profile === 'edit') {
      return EDIT_PROFILE_SET.has(t.name)
        || (allowBrowser && BROWSER_TOOL_NAMES.includes(t.name))
        || (allowDbProbe && DB_TOOL_NAMES.includes(t.name))
        || (allowWeb && WEB_TOOL_NAMES.includes(t.name));
    }
    return true;
  });
}

export function allowedToolNames(scope) {
  return new Set(toolsFor(scope).map((t) => t.name));
}
