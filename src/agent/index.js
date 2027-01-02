/**
 * Agent surface barrel — prefer these imports from jobs/panel/upgrade.
 */
export { runToolAgentLoop, DEFAULT_AGENT_LIMITS } from './tool-loop.js';
export {
  executeAgentTools,
  runAgentSession,
  runResearchThenEditSession,
  runNativeAgentSession,
  runModelAgnosticAgentSession,
  parseUnifiedToolResponse,
  buildJsonToolEnvelopePrompt,
  READ_ONLY_TOOLS,
  filterReadOnlyActions,
  AGENT_TOOL_CATALOG,
} from './execute-bridge.js';
export {
  compactChatMessages,
  compactToolTranscript,
  buildCompactContextString,
} from './context-compaction.js';
export {
  loadWorkingMemory,
  saveWorkingMemory,
  emptyMemory,
  appendEvidence,
  markResumePoint,
} from './working-memory.js';
export { runNativeToolLoop, NATIVE_LOOP_LIMITS } from './native-tool-loop.js';
export { toolsFor, allowedToolNames, CONCURRENT_READ_TOOL_NAMES } from './tool-schemas.js';
export {
  TOOL_PERMISSIONS,
  UNIFIED_TOOL_CATALOG,
  getToolDescriptor,
  listToolMetadata,
  normalizePermission,
  normalizeToolResult,
} from './tool-catalog.js';
export {
  PROJECT_RULE_FILES,
  BUILTIN_SKILLS,
  loadProjectRules,
  matchSkillsForTask,
  buildProjectContextSnapshot,
  formatContextHintsBlock,
} from './project-context.js';
export {
  WEB_TOOL_NAMES,
  wrapUntrustedContent,
  validatePublicUrl,
  runWebResearchTool,
} from './tools/web-research.js';
export {
  INTEL_TOOL_NAMES,
  BROWSER_TOOL_NAMES,
  DB_TOOL_NAMES,
  runIntelTool,
  runBrowserTool,
  runDbProbeTool,
} from './tools/project-intel-tools.js';
export { registerMcpTools } from './mcp-registry.js';
export { runSubagents, runParallelExplorers, runLeasedImplementers } from './subagents.js';
export { pushDiff, listDiffs, subscribeDiffs, diffRecorder, makeUnifiedDiff } from './diff-stream.js';

export { loadAgentSkillsForTask, parseAgentSkillFrontmatter } from './skills-loader.js';
export { createAgentLifecycleHooks, agentLifecycleHooks, AGENT_LIFECYCLE_EVENTS } from './lifecycle-hooks.js';
