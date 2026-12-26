/**
 * Weighted Product Quality Score (v1.24.2).
 * High score cannot override a failed mandatory requirement.
 */

export const SCORE_WEIGHTS = Object.freeze({
  business: 0.30,
  backend: 0.20,
  frontend: 0.20,
  security: 0.10,
  reliability: 0.10,
  solohost: 0.10,
});

export const RELEASE_LEVELS = Object.freeze([
  { min: 0, max: 49, id: 'INCOMPLETE_DEMO', label: 'Incomplete / Demo' },
  { min: 50, max: 69, id: 'BASIC_FUNCTIONAL', label: 'Basic functional' },
  { min: 70, max: 84, id: 'GOOD_PRODUCT', label: 'Good product' },
  { min: 85, max: 94, id: 'PRODUCTION_CANDIDATE', label: 'Production candidate' },
  { min: 95, max: 100, id: 'HIGH_QUALITY', label: 'High quality' },
]);

function clamp(n, lo = 0, hi = 100) {
  return Math.max(lo, Math.min(hi, Math.round(Number(n) || 0)));
}

export function releaseLevelForScore(score) {
  const s = clamp(score);
  return RELEASE_LEVELS.find((l) => s >= l.min && s <= l.max) || RELEASE_LEVELS[0];
}

/**
 * @param {object} axes scores 0–100 for each weight key
 * @param {object} mandatory { coreFailed, demoShell, criticalSecurity, depthOk }
 */
export function computeProductQualityScore(axes = {}, mandatory = {}) {
  const business = clamp(axes.business ?? axes.product ?? 0);
  const backend = clamp(axes.backend ?? 0);
  const frontend = clamp(axes.frontend ?? axes.visual ?? 0);
  const security = clamp(axes.security ?? 100);
  const reliability = clamp(axes.reliability ?? axes.runtime ?? 0);
  const solohost = clamp(axes.solohost ?? 0);

  let weighted = business * SCORE_WEIGHTS.business
    + backend * SCORE_WEIGHTS.backend
    + frontend * SCORE_WEIGHTS.frontend
    + security * SCORE_WEIGHTS.security
    + reliability * SCORE_WEIGHTS.reliability
    + solohost * SCORE_WEIGHTS.solohost;

  weighted = clamp(weighted);

  const blockers = [];
  if (mandatory.demoShell) blockers.push('demo_shell');
  if (Number(mandatory.coreFailed || 0) > 0) blockers.push('core_requirements_failed');
  if (Number(mandatory.criticalSecurity || 0) > 0) blockers.push('critical_security');
  if (mandatory.depthOk === false) blockers.push('product_depth');

  // Score cannot compensate for mandatory failure
  let effective = weighted;
  let level = releaseLevelForScore(weighted);
  if (blockers.length) {
    effective = Math.min(effective, 49);
    level = releaseLevelForScore(effective);
  }

  return {
    score: weighted,
    effectiveScore: effective,
    axes: { business, backend, frontend, security, reliability, solohost },
    weights: SCORE_WEIGHTS,
    blockers,
    level,
    /** Never auto-label production-ready from score alone when blockers exist */
    mayClaimFinishedProduct: blockers.length === 0 && effective >= 70,
    summary: blockers.length
      ? `Score ${weighted}/100 capped to ${effective} (${level.label}) due to: ${blockers.join(', ')}`
      : `Score ${weighted}/100 — ${level.label}`,
  };
}

/**
 * Build axes heuristically from existing checklist + trace + solohost flags.
 */
export function axesFromEvidence({
  depth = null,
  trace = null,
  solohostOk = false,
  runtimeOk = null,
  criticalSecurity = 0,
} = {}) {
  const depthScore = Number(depth?.score || 0);
  const coreTotal = Math.max(1, Number(trace?.coreTotal || 1));
  const coreImpl = Number(trace?.coreImplemented || 0);
  const business = clamp((coreImpl / coreTotal) * 100);
  const backend = depth?.issues?.includes('data_in_memory_only') ? 25
    : depth?.issues?.includes('commerce_no_persistence') ? 30
      : runtimeOk === true ? 80 : runtimeOk === false ? 20 : 50;
  const frontend = clamp(depthScore);
  const security = Number(criticalSecurity || 0) > 0 ? 20 : 90;
  const reliability = runtimeOk === true ? 85 : runtimeOk === false ? 15 : 40;
  const solohost = solohostOk ? 100 : 40;

  return { business, backend, frontend, security, reliability, solohost };
}
