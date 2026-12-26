import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeBudget, checkMissionBudget, checkTaskAttemptAllowed, computeFailureFingerprint, computeFailureIncidentKey, computeFailureEvidenceKey } from '../src/panel/budget.js';

test('PanelBudget enforces AI call, replan, time, task attempt, and fingerprint loop limits', () => {
  const b = normalizeBudget({ maxAttemptsPerTask: 2, maxReplans: 2, maxTasks: 10, maxMinutes: 15, maxAiCalls: 20 });
  assert.equal(b.maxAiCalls, 20);

  assert.equal(checkMissionBudget({ budget: b, usage: { aiCalls: 20, replans: 0 } }).code, 'BUDGET_AI_CALLS');
  assert.equal(checkMissionBudget({ budget: b, usage: { aiCalls: 5, replans: 3 } }).code, 'BUDGET_REPLANS');

  const oldStart = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  assert.equal(checkMissionBudget({ budget: b, usage: { aiCalls: 1, replans: 0, startedAt: oldStart } }).code, 'BUDGET_TIME');
  assert.equal(checkMissionBudget({ budget: b, usage: { aiCalls: 1, replans: 0, startedAt: new Date().toISOString() } }).ok, true);

  const fp = computeFailureFingerprint({ taskId: 't1', goal: 'Fix port', errors: ['EADDRINUSE'], filesChanged: ['server.js'] });
  assert.equal(checkTaskAttemptAllowed({ budget: b, usage: { fingerprints: [fp] } }, { attempts: 1 }, fp).code, 'LOOP_DETECTED');
  assert.equal(checkTaskAttemptAllowed({ budget: b, usage: { fingerprints: [] } }, { attempts: 2 }, 'other').code, 'TASK_ATTEMPTS_EXCEEDED');
});

test('Panel failure incidents are stable across replan task IDs and change when evidence changes', () => {
  const first = computeFailureIncidentKey({
    errors: [{ code: 'TEST_FAIL', message: 'ReferenceError: toggleDarkMode is not defined' }],
    filesChanged: ['src/app.js'],
    evidence: { checks: [{ name: 'unit', pass: false, detail: 'line 12' }] },
  });
  const afterReplan = computeFailureIncidentKey({
    errors: [{ code: 'TEST_FAIL', message: 'ReferenceError: toggleDarkMode is not defined' }],
    filesChanged: ['src/app.js'],
    evidence: { checks: [{ name: 'unit', pass: false, detail: 'line 12' }] },
  });
  const changed = computeFailureIncidentKey({
    errors: [{ code: 'TEST_FAIL', message: 'ReferenceError: toggleDarkMode is not defined' }],
    filesChanged: ['src/theme.js'],
    evidence: { checks: [{ name: 'unit', pass: false, detail: 'line 44' }] },
  });
  assert.equal(first, afterReplan);
  assert.equal(first, changed);
  const evidenceOne = computeFailureEvidenceKey({ evidence: { check: 'line 12' } });
  const evidenceTwo = computeFailureEvidenceKey({ evidence: { check: 'line 44' } });
  assert.notEqual(evidenceOne, evidenceTwo);
});
