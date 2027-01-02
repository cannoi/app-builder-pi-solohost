/**
 * Hybrid Full-stack Preview Engine 4.0 — public runtime surface.
 */
export {
  detectRuntimeProfile,
  detectAppProfile,
  detectDatabaseRequirements,
  SUPPORT_STATUS,
  commandExists,
} from './runtime-orchestrator.js';

export {
  GATE_STAGES,
  GATE_OUTCOMES,
  mandatoryStagesForProfile,
  evaluateAcceptanceGate,
} from './acceptance-gate.js';

export {
  verifySqlite,
  verifyPostgres,
  verifyMysql,
  verifyMongo,
  verifyRedis,
  verifyRequiredDatabases,
} from './database-adapters.js';

export {
  COMPOSE_STRATEGIES,
  parseComposeGraph,
} from './compose-analyzer.js';

export { validateSoloHostPackage } from './solohost-package-validator.js';
