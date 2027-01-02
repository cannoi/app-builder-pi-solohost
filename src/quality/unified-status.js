/**
 * Unified Verification Status SSOT (P2).
 * Reconciles AcceptanceState, DoneGate, and PreviewReadiness into one truthful summary
 * without duplicating or rewriting the underlying gate modules.
 */
import { AcceptanceState, deriveAcceptanceState } from '../projects/acceptance-status.js';
import { GATE_STATUS, evaluateDoneGate } from './done-gate.js';

export function buildUnifiedProjectStatus({
  projectStatus = '',
  missionStatus = '',
  jobStatus = '',
  isTemplateBaseline = false,
  workspaceSandbox = null,
  qa = null,
  acceptance = null,
  previewReadiness = null,
  doneGateInput = null,
} = {}) {
  const previewReady = previewReadiness ? Boolean(previewReadiness.previewReady) : undefined;
  const doneGate = doneGateInput ? evaluateDoneGate(doneGateInput) : null;

  const frontendHtmlOk = previewReadiness?.htmlChars === 0
    ? false
    : (acceptance?.frontendHtmlOk ?? undefined);
  const checklistOk = previewReadiness?.checklist?.ok === false
    ? false
    : (acceptance?.checklistOk ?? undefined);
  const runtimeOk = doneGate?.checks?.find?.((c) => c.id === 'server_boot')?.status === GATE_STATUS.FAIL
    ? false
    : (acceptance?.runtimeOk ?? undefined);

  const acceptanceState = deriveAcceptanceState({
    projectStatus,
    missionStatus,
    jobStatus,
    isTemplateBaseline,
    workspaceSandbox,
    qa,
    acceptance,
    frontendHtmlOk,
    checklistOk,
    runtimeOk,
  });

  const canClaimDone = (
    acceptanceState === AcceptanceState.PRODUCT_ACCEPTED
    && previewReady !== false
    && (!doneGate || doneGate.overall === GATE_STATUS.PASS)
  );

  return {
    acceptanceState,
    previewReady: previewReady ?? null,
    previewStatus: previewReadiness?.previewStatus || null,
    doneGate: doneGate ? { overall: doneGate.overall, checks: doneGate.checks } : null,
    canClaimDone,
  };
}
