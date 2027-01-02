/**
 * Autonomous AI Software Engineer — Intelligence Facade (`src/ai/intelligence/`).
 * Re-exports requirement intelligence, AST/dependency graph analysis, project model,
 * route/dependency/env inspectors, and semantic context compaction.
 */
export {
  MODEL_VERSION,
  INTELLIGENCE_VERSION,
  buildProjectModel,
  refreshProjectModel,
  isProjectModelStale,
  analyzeImpact,
  understandingGate,
  rankRelevantFiles,
  buildProjectIntelligenceBrief,
  detectBlueprintDrift,
} from '../../agent/project-model.js';
export {
  buildFunctionalMap,
  prepareProjectIntelligence,
  validateAdditiveFeatureSafety,
} from '../../agent/project-intelligence.js';
export {
  compactChatMessages,
  compactToolTranscript,
  compactToolTranscriptSemantic,
  buildCompactContextString,
  compactErrorAndStackDigest,
} from '../../agent/context-compaction.js';
export {
  PROJECT_RULE_FILES,
  BUILTIN_SKILLS,
  loadProjectRules,
  matchSkillsForTask,
  buildProjectContextSnapshot,
  formatContextHintsBlock,
} from '../../agent/project-context.js';
export { buildFingerprint } from '../../engineering/intel/fingerprint.js';
export { inspectDeps } from '../../engineering/intel/deps.js';
export { inspectRoutes } from '../../engineering/intel/routes.js';
export { inspectEnv } from '../../engineering/intel/env.js';
