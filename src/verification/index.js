/**
 * Autonomous AI Software Engineer — Verification Facade (`src/verification/`).
 * Re-exports static analysis, test runners, cheap gates, acceptance evaluation, and quality reports.
 */
export {
  runStaticTests,
  checkGeneratedCodeSafety,
  checkBackendSqlAndTestScriptIntegrity,
  runNodeTests,
} from '../testing/engine.js';
export {
  VERIFICATION_LAYERS,
  runCheapGate,
  buildVerificationPlan,
  evaluateImpactVerification,
  buildCompletionVerdict,
  runFullPlanVerify,
} from '../agent/verification-orchestrator.js';
export { runValidationPipeline, validationScore, collectFindings } from '../engineering/validation/pipeline.js';
export { evaluateAcceptanceCriteria } from '../engineering/validation/acceptance.js';
export { formatQualityReport, canClaimWorking } from '../engineering/report.js';
export { scanProject } from '../security/scanner.js';
