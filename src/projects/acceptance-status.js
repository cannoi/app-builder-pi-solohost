/**
 * Single source of truth for product acceptance labels.
 * Prevents false DONE / productAccepted from template or partial promote.
 */

export const AcceptanceState = Object.freeze({
  TEMPLATE_BASELINE_ONLY: 'TEMPLATE_BASELINE_ONLY',
  PARTIAL_PROMOTED: 'PARTIAL_PROMOTED',
  VERIFICATION_INCOMPLETE: 'VERIFICATION_INCOMPLETE',
  PRODUCT_ACCEPTED: 'PRODUCT_ACCEPTED',
  FAILED: 'FAILED',
  BUILDING: 'BUILDING',
  REPAIRING: 'REPAIRING',
  DRAFT: 'DRAFT',
  UNKNOWN: 'UNKNOWN',
});

/**
 * Derive acceptance state from mission/project/job/sandbox evidence.
 * Never returns PRODUCT_ACCEPTED for template-only or partial-only outcomes.
 */
export function deriveAcceptanceState(input = {}) {
  const {
    projectStatus,
    missionStatus,
    jobStatus,
    isTemplateBaseline = false,
    workspaceSandbox = null,
    qa = null,
    acceptance = null,
    frontendHtmlOk,
    checklistOk,
    apiOk,
    dbOk,
    runtimeOk,
  } = input;

  const ps = String(projectStatus || '').toUpperCase();
  const ms = String(missionStatus || '').toLowerCase();
  const js = String(jobStatus || '').toLowerCase();

  if (ps === 'BUILDING' || ms === 'running' || ms === 'approved' || js === 'running' || js === 'queued') {
    return AcceptanceState.BUILDING;
  }
  if (ps === 'REPAIRING' || ms === 'repairing') {
    return AcceptanceState.REPAIRING;
  }

  const sand = workspaceSandbox || {};
  const gateVerdict = String(sand.gateVerdict || '').toUpperCase();
  const hasDomParityWarnings = Array.isArray(sand.domParityWarnings) && sand.domParityWarnings.length > 0;
  if (gateVerdict === 'BLOCKING_ERROR') {
    return AcceptanceState.FAILED;
  }
  if (sand.partialPromote === true || (sand.promoted === true && sand.productAccepted === false)) {
    return AcceptanceState.PARTIAL_PROMOTED;
  }
  if (
    sand.verificationIncomplete === true
    || hasDomParityWarnings
    || gateVerdict === 'NON_BLOCKING_WARNING'
    || gateVerdict === 'VERIFICATION_INCOMPLETE'
  ) {
    return AcceptanceState.VERIFICATION_INCOMPLETE;
  }

  if (isTemplateBaseline === true || acceptance?.templateBaselineOnly === true) {
    return AcceptanceState.TEMPLATE_BASELINE_ONLY;
  }

  const requiredLayerFailed = (
    frontendHtmlOk === false
    || checklistOk === false
    || apiOk === false
    || dbOk === false
    || runtimeOk === false
    || acceptance?.frontendHtmlOk === false
    || acceptance?.checklistOk === false
    || acceptance?.apiOk === false
    || acceptance?.dbOk === false
    || acceptance?.runtimeOk === false
  );

  const qaFailed = qa && (qa.runtime === 'failed' || qa.static === 'failed' || qa.passed === false);
  const qaPassed = qa && qa.passed === true && qa.runtime === 'passed' && qa.static === 'passed';

  if (qaFailed || ms === 'failed' || ps === 'FAILED' || js === 'failed') {
    return AcceptanceState.FAILED;
  }

  if (requiredLayerFailed) {
    return AcceptanceState.VERIFICATION_INCOMPLETE;
  }

  if (
    acceptance?.productAccepted === true
    && qaPassed
    && sand.partialPromote !== true
    && isTemplateBaseline !== true
  ) {
    return AcceptanceState.PRODUCT_ACCEPTED;
  }

  if (sand.promoted === true && !qaPassed) {
    return AcceptanceState.VERIFICATION_INCOMPLETE;
  }

  if (ms === 'draft' || ps === 'DRAFT') return AcceptanceState.DRAFT;
  return AcceptanceState.UNKNOWN;
}

export function isUserFacingSuccess(state) {
  return state === AcceptanceState.PRODUCT_ACCEPTED;
}

export function successMessageAllowed(state) {
  return isUserFacingSuccess(state);
}
