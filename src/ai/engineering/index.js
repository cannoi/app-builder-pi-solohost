/**
 * Autonomous AI Software Engineer — Engineering Facade (`src/ai/engineering/`).
 * Re-exports the sandboxed executor, verified repair loop, syntax diagnostics, and toolkit.
 */
export {
  createEngineeringToolkit,
  getEngineeringMode,
  isEngineeringEnabled,
  resolveEngineeringState,
  STATUS,
} from '../../engineering/index.js';
export {
  execNamed,
  execControlled,
  startControlled,
  supportsNodePermission,
  buildNodePermissionArgs,
  stopAllApps,
} from '../../engineering/executor/exec.js';
export { runVerifiedRepairLoop, notWorse } from '../../engineering/orchestrator/repair-loop.js';
export { syntaxCheckProject, parseNodeCheckError } from '../../engineering/diagnostics/syntax.js';
export { buildEvidence, evidenceBlockFor } from '../../engineering/evidence.js';
