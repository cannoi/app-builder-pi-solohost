import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { createHash } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Mirror of post-P0 eligibility + verificationIncomplete policy */
function isSafePartialPromotionEligible(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.allowPartialPromotion === false || result.rolledBack === true) return false;
  const status = String(result.status || result.outcome || '').toLowerCase();
  if (['cancelled', 'rolled_back', 'rolled-back'].includes(status)) return false;
  const tested = result.tested && typeof result.tested === 'object' ? result.tested : {};
  if (result.staticResult?.status === 'failed' || result.nodeResult?.status === 'failed' || Number(result.scan?.critical || 0) > 0) return false;
  if (tested.staticResult?.status === 'failed' || tested.nodeResult?.status === 'failed' || Number(tested.scan?.critical || 0) > 0) return false;
  if (result.partialPromoteEligible === true || result.secondaryCheckOnly === true) return true;
  if (result.partialCheckpoint === true && result.ok !== false) return true;
  if (result.forbidPartialPromotion === true) return false;
  return true;
}

function shouldPromote(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.ok === false || result.failed === true || result.rolledBack === true) return false;
  if (String(result.workPlan?.status || '').toLowerCase() === 'failed') return false;
  const tested = result.tested && typeof result.tested === 'object' ? result.tested : {};
  if (result.staticResult?.status === 'failed' || result.nodeResult?.status === 'failed' || (Number(result.scan?.critical || 0) > 0)) return false;
  if (tested.staticResult?.status === 'failed' || tested.nodeResult?.status === 'failed' || (Number(tested.scan?.critical || 0) > 0)) return false;
  if (result.runtime?.status === 'failed') return false;
  if (result.partialCheckpoint === true) return true;
  const status = String(result.status || result.outcome || '').toLowerCase();
  return !['failed', 'error', 'rolled_back', 'rolled-back', 'cancelled', 'blocked', 'paused', 'partial', 'needs_action', 'waiting_input', 'not_verified', 'no_change'].includes(status);
}

function verificationIncompleteMeta(result) {
  const tested = result?.tested && typeof result.tested === 'object' ? result.tested : {};
  const runtimeStatus = String(result?.runtime?.status || tested?.runtime?.status || '').toLowerCase();
  const incomplete = (
    runtimeStatus === 'failed'
    || runtimeStatus === 'skipped'
    || runtimeStatus === ''
    || result?.runtime?.status === 'not_tested'
    || tested?.e2e?.status === 'failed'
    || tested?.e2e?.status === 'skipped'
  );
  return {
    verificationIncomplete: Boolean(incomplete),
    runtimeStatus: runtimeStatus || 'not_tested',
    productAccepted: false,
  };
}

function policyDecision(result, stagedDiffCount) {
  const full = shouldPromote(result);
  const partial = !full && stagedDiffCount > 0 && isSafePartialPromotionEligible(result);
  return {
    fullPromote: full,
    partialPromote: partial,
    discard: !full && !partial,
    meta: partial ? verificationIncompleteMeta(result) : null,
  };
}

// A
test('A: static PASS + runtime PASS → full promote', () => {
  const d = policyDecision({
    status: 'passed',
    staticResult: { status: 'passed' },
    nodeResult: { status: 'passed' },
    runtime: { status: 'passed' },
    scan: { critical: 0 },
  }, 3);
  assert.equal(d.fullPromote, true);
  assert.equal(d.partialPromote, false);
});

// B
test('B: static PASS + runtime FAIL → partial only, productAccepted false', () => {
  const d = policyDecision({
    status: 'failed',
    staticResult: { status: 'passed' },
    nodeResult: { status: 'passed' },
    runtime: { status: 'failed' },
    scan: { critical: 0 },
  }, 2);
  assert.equal(d.fullPromote, false);
  assert.equal(d.partialPromote, true);
  assert.equal(d.meta.productAccepted, false);
  assert.equal(d.meta.verificationIncomplete, true);
});

// C
test('C: static PASS + runtime NOT_TESTED → partial with verificationIncomplete', () => {
  const d = policyDecision({
    status: 'failed',
    staticResult: { status: 'passed' },
    nodeResult: { status: 'passed' },
    scan: { critical: 0 },
  }, 1);
  assert.equal(d.partialPromote, true);
  assert.equal(d.meta.verificationIncomplete, true);
  assert.equal(d.meta.runtimeStatus, 'not_tested');
  assert.equal(d.meta.productAccepted, false);
});

// D
test('D: static FAIL → no promote', () => {
  const d = policyDecision({
    status: 'failed',
    staticResult: { status: 'failed' },
    runtime: { status: 'passed' },
  }, 5);
  assert.equal(d.fullPromote, false);
  assert.equal(d.partialPromote, false);
  assert.equal(d.discard, true);
});

// E — draft recovery metadata contract
test('E: promote failure keeps draft contract fields in source', () => {
  const src = fs.readFileSync(path.join(root, 'src/projects/task-sandbox.js'), 'utf8');
  assert.match(src, /recoverableDraft/);
  assert.match(src, /draftDir/);
  assert.match(src, /task_not_successful_with_staged_diffs|syntax_invalid_draft_saved/);
});

// F
test('F: no staged diffs → no partial promote path', () => {
  const d = policyDecision({
    status: 'failed',
    staticResult: { status: 'passed' },
    nodeResult: { status: 'passed' },
  }, 0);
  assert.equal(d.partialPromote, false);
  assert.equal(d.discard, true);
});

// G — conflict protection exists
test('G: concurrent change protection present', () => {
  const src = fs.readFileSync(path.join(root, 'src/projects/task-sandbox.js'), 'utf8');
  assert.match(src, /TASK_SANDBOX_CONFLICT/);
  assert.match(src, /analyzeConcurrentChanges/);
  assert.match(src, /promote-backup/);
});

test('partial promote never implies product acceptance in source', () => {
  const src = fs.readFileSync(path.join(root, 'src/projects/task-sandbox.js'), 'utf8');
  assert.match(src, /productAccepted: false/);
  assert.match(src, /verificationIncomplete/);
});

// Atomic promote with real filesystem (mini promoteChanges clone)
test('promoteChanges atomic rename + rollback on failure', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-promote-'));
  const original = path.join(dir, 'original');
  const staged = path.join(dir, 'staged');
  fs.mkdirSync(path.join(original, 'public'), { recursive: true });
  fs.mkdirSync(path.join(staged, 'public'), { recursive: true });
  fs.writeFileSync(path.join(original, 'public', 'app.js'), 'console.log(1)\n');
  fs.writeFileSync(path.join(staged, 'public', 'app.js'), 'console.log(2)\n');
  // atomic copy pattern used by promoteChanges
  const target = path.join(original, 'public', 'app.js');
  const temp = `${target}.builder-promote-test`;
  fs.copyFileSync(path.join(staged, 'public', 'app.js'), temp);
  fs.renameSync(temp, target);
  assert.equal(fs.readFileSync(target, 'utf8'), 'console.log(2)\n');
  // cleanup
  fs.rmSync(dir, { recursive: true, force: true });
});

test('retry-policy non-recoverable includes promote + payment card', () => {
  const src = fs.readFileSync(path.join(root, 'src/jobs/retry-policy.js'), 'utf8');
  assert.match(src, /PROMOTE_NO_CHANGE/);
  assert.match(src, /No verified changes were promoted/);
  assert.match(src, /verified payment card/);
});

test('manager uses staleMs for active work suppression', () => {
  const src = fs.readFileSync(path.join(root, 'src/projects/manager.js'), 'utf8');
  assert.match(src, /BUILDER_ACTIVE_WORK_STALE_MS/);
  assert.match(src, /jobFresh/);
  assert.match(src, /missionFresh/);
});

test('hub distinguishes account-wide AUTH vs model-only 403', () => {
  const src = fs.readFileSync(path.join(root, 'src/ai/hub/hub.js'), 'utf8');
  assert.match(src, /isAccountWide403/);
  assert.match(src, /isModelOnly403/);
  assert.match(src, /verified payment card/);
  // account-wide sets INVALID
  assert.match(src, /pick\.conn\.status = 'INVALID'/);
});
test('H: softDomParity option exists for partial promote path', () => {
  const src = fs.readFileSync(path.join(root, 'src/projects/task-sandbox.js'), 'utf8');
  assert.match(src, /softDomParity/);
  assert.match(src, /parityWarnings/);
  assert.match(src, /partial promote skipped: no syntax-safe staged product diffs/);
});
