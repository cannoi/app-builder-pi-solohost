import test from 'node:test';
import assert from 'node:assert/strict';
import {
  AcceptanceState,
  deriveAcceptanceState,
  isUserFacingSuccess,
  successMessageAllowed,
} from '../src/projects/acceptance-status.js';

test('template baseline is never product accepted', () => {
  const s = deriveAcceptanceState({ isTemplateBaseline: true, missionStatus: 'completed', projectStatus: 'READY' });
  assert.equal(s, AcceptanceState.TEMPLATE_BASELINE_ONLY);
  assert.equal(isUserFacingSuccess(s), false);
});

test('partial promote is not product accepted', () => {
  const s = deriveAcceptanceState({
    workspaceSandbox: { promoted: true, partialPromote: true, productAccepted: false },
    qa: { passed: true, static: 'passed', runtime: 'passed' },
  });
  assert.equal(s, AcceptanceState.PARTIAL_PROMOTED);
  assert.equal(successMessageAllowed(s), false);
});

test('verification incomplete when promoted without QA pass', () => {
  const s = deriveAcceptanceState({
    workspaceSandbox: { promoted: true, verificationIncomplete: true },
  });
  assert.equal(s, AcceptanceState.VERIFICATION_INCOMPLETE);
});

test('PRODUCT_ACCEPTED requires explicit flag + QA pass + not partial', () => {
  const s = deriveAcceptanceState({
    acceptance: { productAccepted: true },
    qa: { passed: true, static: 'passed', runtime: 'passed' },
    workspaceSandbox: { promoted: true, partialPromote: false },
    isTemplateBaseline: false,
  });
  assert.equal(s, AcceptanceState.PRODUCT_ACCEPTED);
  assert.equal(isUserFacingSuccess(s), true);
});

test('building while mission running', () => {
  assert.equal(deriveAcceptanceState({ missionStatus: 'running' }), AcceptanceState.BUILDING);
});

test('failed when QA fails', () => {
  assert.equal(
    deriveAcceptanceState({ qa: { passed: false, runtime: 'failed', static: 'passed' } }),
    AcceptanceState.FAILED,
  );
});
