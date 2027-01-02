import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  planVerificationScope,
  captureBaselineEvidence,
  runUnifiedVerification,
} from '../src/qa/orchestrator.js';
import {
  DEFAULT_REPAIR_BUDGET,
  createTaskBudget,
  canAttemptRepair,
  buildCompactRepairContext,
  inspectRepairDiffGuard,
  decideRollback,
} from '../src/qa/repair-controller.js';
import { createEvidenceCheck, createEvidenceEnvelope } from '../src/qa/evidence.js';
import { createCostCollector, withCostTracking, snapshotCost } from '../src/qa/cost-tracker.js';

test('Phase 4: planVerificationScope selects impact mode for CSS/theme changes and full mode for backend/release', () => {
  const themeScope = planVerificationScope({
    changedFiles: ['public/styles.css', 'public/index.html', 'public/app.js'],
    acceptancePlan: { scopeMode: 'theme_only', skipBackendQa: true },
    trigger: 'task',
  });
  assert.equal(themeScope.mode, 'impact');
  assert.equal(themeScope.runBackendQa, false);
  assert.equal(themeScope.runApiRoundTrip, false);
  assert.deepEqual(themeScope.viewports, ['desktop', 'mobile']);

  const backendScope = planVerificationScope({
    changedFiles: ['src/server.js', 'public/app.js'],
    acceptancePlan: { scopeMode: 'fullstack_form' },
    trigger: 'task',
  });
  assert.equal(backendScope.mode, 'full');
  assert.equal(backendScope.runBackendQa, true);

  const releaseScope = planVerificationScope({
    changedFiles: ['public/styles.css'],
    trigger: 'final_mission',
  });
  assert.equal(releaseScope.mode, 'full');
});

test('Phase 4: runUnifiedVerification freezes baseline PRE_EXISTING failures and runs 0 duplicate checks', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-orch-'));
  try {
    await fs.mkdir(path.join(tmp, 'public'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'public/index.html'), '<!doctype html><html><body><h1>Hi</h1></body></html>');
    await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'demo', version: '1.0.0' }));

    const collector = createCostCollector('orch-zero-dup');
    const out = await withCostTracking(collector, async () => {
      const baseline = await captureBaselineEvidence({ sourceDir: tmp });
      assert.equal(baseline.evidence.phase, 'baseline');
      return runUnifiedVerification({
        sourceDir: tmp,
        touchedFiles: ['public/index.html'],
        baselineEvidence: baseline,
        acceptancePlan: { scopeMode: 'theme_only', skipBackendQa: true, criteria: [] },
        trigger: 'task',
      });
    });

    const cost = snapshotCost(collector);
    assert.equal(cost.duplicateChecks, 0);
    assert.ok(out.qaEvidence);
    assert.equal(out.qaEvidence.scope.mode, 'impact');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Phase 5: TaskBudget bounds loops/AI calls and refunds on provider outage', () => {
  const budget = createTaskBudget({ maxLoops: 2, maxAiCalls: 3 });
  assert.equal(budget.canAttemptLoop(), true);
  budget.consumeAi(1);
  budget.refundAi(1);
  assert.equal(budget.remainingAiCalls(), 3);

  budget.consumeLoop();
  budget.consumeAi(1);
  assert.equal(budget.canAttemptLoop(), true);
  budget.consumeLoop();
  budget.consumeAi(1);
  assert.equal(budget.canAttemptLoop(), false);
  assert.equal(budget.remainingLoops(), 0);
});

test('Phase 5: canAttemptRepair strictly allows only FAIL + APP + IN_SCOPE and blocks PRE_EXISTING/PROVIDER/ENV/QA_HARNESS', () => {
  const makeEnv = (checks) => createEvidenceEnvelope({ checks });
  const seen = new Set();

  // PRE_EXISTING -> blocked
  const gPre = canAttemptRepair({
    qaEvidence: makeEnv([createEvidenceCheck({ id: 's1', verdict: 'FAIL', origin: 'APP', relation: 'PRE_EXISTING', detail: 'old' })]),
    budget: createTaskBudget(),
    seenFingerprints: seen,
  });
  assert.equal(gPre.allow, false);
  assert.equal(gPre.reasonCode, 'PRE_EXISTING_ONLY');

  // A baseline defect explicitly named by the user's repair request is in scope.
  const targetedPre = canAttemptRepair({
    qaEvidence: makeEnv([createEvidenceCheck({
      id: 'upload-baseline', verdict: 'FAIL', origin: 'APP', relation: 'PRE_EXISTING',
      detail: 'src/server.js: Multipart upload handler hangs when rejected files are drained.',
    })]),
    requestedGoal: 'Fix lỗi upload ảnh',
    budget: createTaskBudget(),
    seenFingerprints: new Set(),
  });
  assert.equal(targetedPre.allow, true);
  assert.equal(targetedPre.reasonCode, 'ELIGIBLE');

  // Unrelated baseline defects remain excluded from the repair scope.
  const unrelatedPre = canAttemptRepair({
    qaEvidence: makeEnv([createEvidenceCheck({
      id: 'auth-baseline', verdict: 'FAIL', origin: 'APP', relation: 'PRE_EXISTING', detail: 'Login session cookie warning.',
    })]),
    requestedGoal: 'Fix lỗi upload ảnh',
    budget: createTaskBudget(),
  });
  assert.equal(unrelatedPre.allow, false);
  assert.equal(unrelatedPre.reasonCode, 'PRE_EXISTING_ONLY');

  // PROVIDER -> paused + refundTurn
  const gProv = canAttemptRepair({
    qaEvidence: makeEnv([createEvidenceCheck({ id: 'p1', verdict: 'BLOCKED', origin: 'PROVIDER', relation: 'IN_SCOPE', detail: 'quota' })]),
    budget: createTaskBudget(),
  });
  assert.equal(gProv.allow, false);
  assert.equal(gProv.providerPaused, true);
  assert.equal(gProv.refundTurn, true);

  // QA_HARNESS -> blocked
  const gHarness = canAttemptRepair({
    qaEvidence: makeEnv([createEvidenceCheck({ id: 'h1', verdict: 'BLOCKED', origin: 'QA_HARNESS', relation: 'IN_SCOPE', detail: '400 validation' })]),
    budget: createTaskBudget(),
  });
  assert.equal(gHarness.allow, false);
  assert.equal(gHarness.reasonCode, 'QA_HARNESS_BLOCKED');

  // APP + IN_SCOPE -> allowed first time, duplicate second time
  const appFailEnv = makeEnv([createEvidenceCheck({ id: 'b1', verdict: 'FAIL', origin: 'APP', relation: 'IN_SCOPE', detail: 'Uncaught ReferenceError: foo is not defined' })]);
  const gOk = canAttemptRepair({ qaEvidence: appFailEnv, budget: createTaskBudget(), seenFingerprints: seen, strategy: 'incremental_fix' });
  assert.equal(gOk.allow, true);
  seen.add(gOk.fingerprint);

  const gDup = canAttemptRepair({ qaEvidence: appFailEnv, budget: createTaskBudget(), seenFingerprints: seen, strategy: 'incremental_fix' });
  assert.equal(gDup.allow, false);
  assert.equal(gDup.reasonCode, 'DUPLICATE_FINGERPRINT');
});

test('Phase 5: buildCompactRepairContext enforces strict <= 8 KB prompt budget', async () => {
  const hugeLog = 'Error: stack trace line\n'.repeat(2000);
  const ev = createEvidenceEnvelope({
    checks: [
      createEvidenceCheck({ id: 'b1', layer: 'browser', verdict: 'FAIL', severity: 'BLOCKER', origin: 'APP', relation: 'IN_SCOPE', detail: hugeLog }),
    ],
  });
  const compact = await buildCompactRepairContext({
    qaEvidence: ev,
    failureEvidence: hugeLog,
    changedFiles: ['public/app.js', 'public/styles.css'],
  });
  assert.ok(Buffer.byteLength(compact, 'utf8') <= DEFAULT_REPAIR_BUDGET.maxRepairPromptBytes);
  assert.match(compact, /IN-SCOPE APP FAILURES/);
});

test('Phase 5: inspectRepairDiffGuard flags stripped validation/auth/test assertions', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'diff-guard-'));
  try {
    await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(tmp, 'src/validate.js'),
      'export function validateOrder(body) { if (!body.name) throw new Error("required"); return true; }\n',
    );
    const blocked = await inspectRepairDiffGuard([
      { path: 'src/validate.js', content: 'export function checkOrder() { return true; }\n' },
    ], { sourceDir: tmp });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.flagged, true);
    assert.equal(blocked.violations[0].code, 'DIFF_GUARD_WEAKENED_RULES');

    const allowed = await inspectRepairDiffGuard([
      { path: 'src/validate.js', content: 'export function validateOrder(body) { if (!body?.name) throw new Error("required"); return true; }\n' },
    ], { sourceDir: tmp });
    assert.equal(allowed.ok, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Phase 5: decideRollback preserves passing partial progress over baseline', () => {
  const plan = decideRollback({
    baselineScore: 60,
    currentScore: 55,
    bestCheckpoint: { snapshotId: 'snap-dark-pass', score: 85, files: ['public/styles.css', 'public/app.js'] },
    initialCheckpoint: { id: 'snap-init' },
    regressed: false,
  });
  assert.equal(plan.action, 'preserve_best');
  assert.equal(plan.preservePartial, true);
  assert.equal(plan.rollbackTargetId, 'snap-dark-pass');
  assert.deepEqual(plan.preservedFiles, ['public/styles.css', 'public/app.js']);
});
