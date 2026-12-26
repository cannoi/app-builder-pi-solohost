import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskContractV3, DEFAULT_MAX_FILES_WEAK, DEFAULT_MAX_FILES_STRONG } from '../src/panel/task-contract-v3.js';
import { MAX_INSPECT_FILES, MAX_INSPECT_TOOL_CALLS } from '../src/panel/template-inspector.js';
import { deterministicEvaluate } from '../src/panel/evaluator.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { isPlanningTask } from '../src/ai/hub/model-strength.js';

test('Criteria 1 & 2: Planning tasks enforce strong models; weak models receive granular 2-file cap', () => {
  // Criterion 1: Planning tasks check
  assert.equal(isPlanningTask('PANEL_PLANNING'), true);
  assert.equal(isPlanningTask('PANEL_PROPOSAL'), true);
  assert.equal(isPlanningTask('PANEL_BRIEF'), true);

  // Criterion 2: Task Contract granularity for weak vs strong models
  assert.equal(DEFAULT_MAX_FILES_WEAK, 2, 'Weak models must be capped at 2 files max per task');
  assert.equal(DEFAULT_MAX_FILES_STRONG, 6, 'Strong models can touch up to 6 files per task');

  const weakContract = buildTaskContractV3({
    task: { id: 't1', title: 'Update routes and models', targets: ['a.js', 'b.js', 'c.js', 'd.js'] },
    modelTier: 'C',
  });
  assert.equal(weakContract.targets.length, 2, 'Weak model contract must truncate targets to max 2 files');
  assert.equal(weakContract.maxFiles, 2);

  const strongContract = buildTaskContractV3({
    task: { id: 't1', title: 'Update routes and models', targets: ['a.js', 'b.js', 'c.js', 'd.js'] },
    modelTier: 'S',
  });
  assert.equal(strongContract.targets.length, 4, 'Strong model contract keeps all 4 targets');
  assert.equal(strongContract.maxFiles, 6);
});

test('Criterion 3: Template inspector cap elevated to >= 1200 files', () => {
  assert.ok(MAX_INSPECT_FILES >= 1200, 'MAX_INSPECT_FILES must be at least 1200');
  assert.ok(MAX_INSPECT_TOOL_CALLS >= 10, 'MAX_INSPECT_TOOL_CALLS must be at least 10');
});

test('Criterion 5: Real verification enforcement — skipped/unverified checks never report PASS', () => {
  const verifyTask = { id: 'v1', spec: { kind: 'verify' } };

  // Case A: all checks skipped
  const skippedResult = {
    status: 'passed',
    checks: [{ name: 'curl_health', pass: true, skipped: true }],
  };
  const evalSkipped = deterministicEvaluate(verifyTask, skippedResult);
  assert.equal(evalSkipped.resolved, false);
  assert.equal(evalSkipped.verificationStatus, 'NOT_VERIFIED');

  // Case B: result flagged unverified
  const unverifiedResult = {
    status: 'passed',
    unverified: true,
    checks: [{ name: 'unit_test', pass: true }],
  };
  const evalUnverified = deterministicEvaluate(verifyTask, unverifiedResult);
  assert.equal(evalUnverified.resolved, false);
  assert.equal(evalUnverified.verificationStatus, 'NOT_VERIFIED');
});
