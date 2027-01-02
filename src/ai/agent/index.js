/**
 * Autonomous AI Software Engineer — Agent Facade (`src/ai/agent/`).
 * Re-exports the canonical Unified Agent Runtime, lifecycle hooks, skills loader,
 * execution loops, and sandboxed tool adapters without duplicating logic.
 */
export {
  AGENT_STAGES,
  TASK_MODES,
  normalizeTaskMode,
  stageIndex,
  hasSufficientEvidence,
  executePlanWaves,
  runUnifiedAgentTask,
  createModeAdapter,
} from '../../agent/unified-runtime.js';
export {
  createAgentLifecycleHooks,
  agentLifecycleHooks,
  AGENT_LIFECYCLE_EVENTS,
} from '../../agent/lifecycle-hooks.js';
export {
  loadAgentSkillsForTask,
  parseAgentSkillFrontmatter,
  listSkillCatalog,
  readSkillResource,
} from '../../agent/skills-loader.js';
export { installHooksAuditLogger } from '../../agent/hooks-audit-logger.js';
export {
  interpretUserIntent,
  validateIntentResult,
  computeIntentCacheKey,
  INTENT_SCHEMA_VERSION,
} from '../intent-interpreter.js';
export { runActionLoop } from '../../agent/action-loop.js';
export { computeAdaptiveBudget, BUDGET_HARD_CAPS } from '../../agent/budget-planner.js';
export { decide as decideGovernorAction } from '../../agent/governor.js';
export { runToolAgentLoop, DEFAULT_AGENT_LIMITS } from '../../agent/tool-loop.js';
export { runNativeToolLoop, NATIVE_LOOP_LIMITS } from '../../agent/native-tool-loop.js';
export { runAgentTools, AGENT_EXEC_ALLOWED, AGENT_TOOL_CATALOG } from '../agent-tools.js';
export { createMcpStdioClient } from '../../agent/mcp-client.js';
export { registerMcpTools, connectMcpServer, loadConfiguredMcpServers } from '../../agent/mcp-registry.js';
