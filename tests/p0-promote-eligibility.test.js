import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * Mirror of isSafePartialPromotionEligible after soft-static partial promote policy.
 * Keep in sync with src/projects/task-sandbox.js
 */
function isSafePartialPromotionEligible(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.allowPartialPromotion === false || result.rolledBack === true) return false;
  const status = String(result.status || result.outcome || '').toLowerCase();
  if (['cancelled', 'rolled_back', 'rolled-back'].includes(status)) return false;
  const tested = result.tested && typeof result.tested === 'object' ? result.tested : {};
  const staticBlocking = result.staticResult?.blocking === true || tested.staticResult?.blocking === true
    || result.staticResult?.fatal === true || tested.staticResult?.fatal === true;
  if (staticBlocking || result.nodeResult?.status === 'failed' || tested.nodeResult?.status === 'failed' || Number(result.scan?.critical || 0) > 0 || Number(tested.scan?.critical || 0) > 0) return false;
  if (result.partialPromoteEligible === true || result.secondaryCheckOnly === true) return true;
  if (result.partialCheckpoint === true && result.ok !== false) return true;
  if (result.forbidPartialPromotion === true) return false;
  return true;
}

test('P0: failed task with clean static/node is partial-promote eligible', () => {
  assert.equal(isSafePartialPromotionEligible({
    status: 'failed',
    staticResult: { status: 'passed' },
    nodeResult: { status: 'passed' },
    scan: { critical: 0 },
    runtime: { status: 'failed' },
  }), true);
});

test('P0: cancelled task is not eligible', () => {
  assert.equal(isSafePartialPromotionEligible({ status: 'cancelled' }), false);
});

test('P0: soft static failure is still partial-eligible', () => {
  assert.equal(isSafePartialPromotionEligible({
    status: 'failed',
    staticResult: { status: 'failed' },
    nodeResult: { status: 'passed' },
    scan: { critical: 0 },
  }), true);
});

test('P0: blocking static failure blocks partial promote', () => {
  assert.equal(isSafePartialPromotionEligible({
    status: 'failed',
    staticResult: { status: 'failed', blocking: true },
  }), false);
});

test('P0: node failure blocks partial promote', () => {
  assert.equal(isSafePartialPromotionEligible({
    status: 'failed',
    nodeResult: { status: 'failed' },
  }), false);
});

test('P0: explicit forbidPartialPromotion blocks', () => {
  assert.equal(isSafePartialPromotionEligible({
    status: 'failed',
    forbidPartialPromotion: true,
  }), false);
});

test('P0: pre-P0 style (failed without flags) is now eligible', () => {
  assert.equal(isSafePartialPromotionEligible({ status: 'failed', ok: false }), true);
});
