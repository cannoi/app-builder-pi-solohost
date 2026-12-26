/**
 * Product lifecycle states — BUILD success is never the same as PRODUCT accepted.
 * v1.24.2
 */

export const PRODUCT_LIFECYCLE = Object.freeze([
  'REQUIREMENTS_ANALYZED',
  'BLUEPRINT_APPROVED',
  'PLAN_READY',
  'CODE_GENERATED',
  'BUILD_SUCCESS',
  'RUNTIME_VALIDATED',
  'FUNCTIONALITY_VERIFIED',
  'PRODUCT_QA_PASSED',
  'SOLOHOST_COMPLIANT',
  'PRODUCT_ACCEPTED',
]);

const ORDER = new Map(PRODUCT_LIFECYCLE.map((s, i) => [s, i]));

export function lifecycleIndex(state) {
  return ORDER.has(state) ? ORDER.get(state) : -1;
}

export function canAdvance(from, to) {
  const a = lifecycleIndex(from);
  const b = lifecycleIndex(to);
  if (b < 0) return false;
  if (a < 0) return true;
  return b >= a;
}

/**
 * Map existing Builder signals into a lifecycle snapshot.
 * Missing evidence → NOT reached (never invent PASS).
 */
export function deriveLifecycle({
  hasRequirements = false,
  hasBlueprint = false,
  hasPlan = false,
  codeGenerated = false,
  buildOk = false,
  runtimeOk = false,
  functionalOk = false,
  productQaOk = false,
  solohostOk = false,
  productAccepted = false,
} = {}) {
  const reached = [];
  if (hasRequirements) reached.push('REQUIREMENTS_ANALYZED');
  if (hasBlueprint) reached.push('BLUEPRINT_APPROVED');
  if (hasPlan) reached.push('PLAN_READY');
  if (codeGenerated) reached.push('CODE_GENERATED');
  if (buildOk) reached.push('BUILD_SUCCESS');
  if (runtimeOk) reached.push('RUNTIME_VALIDATED');
  if (functionalOk) reached.push('FUNCTIONALITY_VERIFIED');
  if (productQaOk) reached.push('PRODUCT_QA_PASSED');
  if (solohostOk) reached.push('SOLOHOST_COMPLIANT');
  if (productAccepted) reached.push('PRODUCT_ACCEPTED');

  const current = reached.length ? reached[reached.length - 1] : null;
  return {
    current,
    reached,
    buildSuccess: Boolean(buildOk),
    productAccepted: Boolean(productAccepted),
    /** True only when product is accepted — never when only build succeeded */
    finishedProduct: Boolean(productAccepted),
  };
}

/**
 * Strict product acceptance: every mandatory gate must be true.
 * NOT_TESTED / missing evidence blocks acceptance.
 */
export function evaluateProductAcceptance({
  depthOk = false,
  demoShell = false,
  coreRequirementsCovered = false,
  runtimeValidated = null, // true | false | null (null = NOT TESTED)
  solohostOk = false,
  criticalSecurity = 0,
} = {}) {
  const gates = {
    depthOk: Boolean(depthOk),
    notDemoShell: !demoShell,
    coreRequirementsCovered: Boolean(coreRequirementsCovered),
    runtimeValidated: runtimeValidated === true,
    runtimeNotTested: runtimeValidated == null,
    solohostOk: Boolean(solohostOk),
    noCriticalSecurity: Number(criticalSecurity || 0) <= 0,
  };

  const failed = [];
  if (!gates.depthOk) failed.push('product_depth');
  if (!gates.notDemoShell) failed.push('demo_shell');
  if (!gates.coreRequirementsCovered) failed.push('core_requirements');
  if (gates.runtimeNotTested) failed.push('runtime_not_tested');
  else if (!gates.runtimeValidated) failed.push('runtime_failed');
  if (!gates.solohostOk) failed.push('solohost');
  if (!gates.noCriticalSecurity) failed.push('security');

  // Runtime NOT TESTED cannot become PASS
  const accepted = failed.length === 0;

  return {
    accepted,
    status: accepted ? 'PRODUCT_ACCEPTED' : (gates.runtimeNotTested ? 'NOT_TESTED' : 'FAILED'),
    gates,
    failed,
    summary: accepted
      ? 'Product acceptance passed: mandatory gates verified.'
      : `Product not accepted (${failed.join(', ')}). Build success alone is not enough.`,
  };
}
