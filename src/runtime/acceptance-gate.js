/**
 * Hybrid Full-stack Preview Engine 4.0 — Standardized Acceptance Gate.
 * Evidence-based pipeline. Mandatory failures cannot be overridden by a weighted score.
 *
 * Stages: SOURCE_VALIDATED → BUILD_PASSED → RUNTIME_PASSED → HTTP_VERIFIED →
 * UI_VERIFIED → API_VERIFIED → DATABASE_VERIFIED → INTEGRATION_VERIFIED →
 * PERSISTENCE_VERIFIED → SECURITY_VERIFIED → DEPLOYMENT_VERIFIED
 *
 * Final outcomes: VERIFIED | PARTIALLY_VERIFIED | FAILED | NOT_VERIFIED
 *
 * PREVIEW_VERIFIED and PRODUCTION_DEPLOYMENT_VERIFIED are kept distinct.
 */
const SUPPORT_STATUS = Object.freeze({ FULLY_SUPPORTED: 'FULLY_SUPPORTED', PARTIALLY_SUPPORTED: 'PARTIALLY_SUPPORTED' });

export const GATE_STAGES = Object.freeze([
  'SOURCE_VALIDATED',
  'BUILD_PASSED',
  'RUNTIME_PASSED',
  'HTTP_VERIFIED',
  'UI_VERIFIED',
  'API_VERIFIED',
  'DATABASE_VERIFIED',
  'INTEGRATION_VERIFIED',
  'PERSISTENCE_VERIFIED',
  'SECURITY_VERIFIED',
  'DEPLOYMENT_VERIFIED',
]);

export const GATE_OUTCOMES = Object.freeze({
  VERIFIED: 'VERIFIED',
  PARTIALLY_VERIFIED: 'PARTIALLY_VERIFIED',
  FAILED: 'FAILED',
  NOT_VERIFIED: 'NOT_VERIFIED',
});

/**
 * Derive which stages are mandatory from a Runtime Profile.
 * Frontend-only apps are not forced through DATABASE_VERIFIED.
 */
export function mandatoryStagesForProfile(profile = {}) {
  const id = String(profile.runtime_id || profile.runtimeId || '');
  const dbReqs = Array.isArray(profile.database_requirements) ? profile.database_requirements : [];
  const support = profile.support_status || SUPPORT_STATUS.PARTIALLY_SUPPORTED;
  const stages = new Set(['SOURCE_VALIDATED', 'RUNTIME_PASSED', 'HTTP_VERIFIED']);

  if (profile.build_command) {
    stages.add('BUILD_PASSED');
  }
  if (['vite-frontend', 'ssr-framework', 'nodejs', 'static-web'].includes(id) || profile.preview_supported) {
    stages.add('UI_VERIFIED');
  }
  if (['nodejs', 'python', 'php', 'go', 'java'].includes(id) && (profile.has_api_routes || profile.preview_capabilities?.api || dbReqs.length > 0)) {
    stages.add('API_VERIFIED');
  }
  if (dbReqs.some((d) => d.required)) {
    stages.add('DATABASE_VERIFIED');
    stages.add('PERSISTENCE_VERIFIED');
  }
  if ((profile.preview_capabilities?.api || profile.has_api_routes) && dbReqs.length) {
    stages.add('INTEGRATION_VERIFIED');
  }
  stages.add('SECURITY_VERIFIED');
  if (support === SUPPORT_STATUS.FULLY_SUPPORTED) {
    /* deployment remains optional for preview gate */
  }
  return [...stages];
}

/**
 * @param {object} evidence - map of stage → { status, summary, evidence, evidencePath, mandatory? }
 *   status: PASS | FAIL | SKIP | NOT_TESTED | PARTIAL
 * @param {object} profile - runtime profile
 */
export function evaluateAcceptanceGate(evidence = {}, profile = {}) {
  const mandatory = new Set(mandatoryStagesForProfile(profile));
  const stages = {};
  const failures = [];
  const partials = [];
  const notTested = [];

  for (const stage of GATE_STAGES) {
    const raw = evidence[stage] || evidence[stage.toLowerCase()] || null;
    const status = String(raw?.status || (mandatory.has(stage) ? 'NOT_TESTED' : 'SKIP')).toUpperCase();
    // A failure is evidence, not a policy decision. Only the runtime profile or
    // an explicit stage contract may make a stage blocking. This prevents an
    // optional / inapplicable QA stage from silently becoming mandatory.
    const isMandatory = mandatory.has(stage) || raw?.mandatory === true;
    stages[stage] = {
      status,
      mandatory: isMandatory,
      applicability: raw?.applicability || (isMandatory ? 'required' : (status === 'SKIP' ? 'not_applicable' : 'optional')),
      summary: raw?.summary || '',
      evidence: raw?.evidence || null,
      evidencePath: raw?.evidencePath || null,
    };
    if (isMandatory && (status === 'FAIL' || status === 'FAILED')) {
      failures.push(stage);
    } else if (isMandatory && (status === 'NOT_TESTED' || status === 'SKIP')) {
      notTested.push(stage);
    } else if (status === 'PARTIAL' || status === 'PARTIALLY_VERIFIED' || ((status === 'FAIL' || status === 'FAILED') && !isMandatory)) {
      partials.push(stage);
    }
  }

  let outcome = GATE_OUTCOMES.VERIFIED;
  if (failures.length) outcome = GATE_OUTCOMES.FAILED;
  else if (notTested.length) outcome = GATE_OUTCOMES.NOT_VERIFIED;
  else if (partials.length) outcome = GATE_OUTCOMES.PARTIALLY_VERIFIED;

  // Weighted score must never override a mandatory failure
  const scoreHint = typeof evidence.score === 'number' ? evidence.score : null;
  if (failures.length && scoreHint != null && scoreHint >= 0.9) {
    /* ignore high score */
  }

  return {
    outcome,
    preview_verified: outcome === GATE_OUTCOMES.VERIFIED || outcome === GATE_OUTCOMES.PARTIALLY_VERIFIED,
    http_verified: stages.HTTP_VERIFIED?.status === 'PASS',
    ui_verified: stages.UI_VERIFIED?.status === 'PASS',
    production_deployment_verified: Boolean(evidence.DEPLOYMENT_VERIFIED?.status === 'PASS'),
    stages,
    mandatory_failures: failures,
    mandatory_not_tested: notTested,
    partial_stages: partials,
    profile_support_status: profile.support_status || null,
    at: new Date().toISOString(),
  };
}

export default {
  GATE_STAGES,
  GATE_OUTCOMES,
  mandatoryStagesForProfile,
  evaluateAcceptanceGate,
};
