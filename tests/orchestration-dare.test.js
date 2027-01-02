import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyTaskDifficulty,
  shouldSkipAiEvaluator,
  suggestModelTier,
  canReuseAnalysis,
} from '../src/panel/orchestration-intel.js';
import { validateTaskContract, buildTaskContract } from '../src/agent/task-contract.js';

describe('Phase 4 orchestration intel', () => {
  it('classifies difficulty', () => {
    assert.equal(classifyTaskDifficulty({ kind: 'verify' }), 'low');
    assert.equal(classifyTaskDifficulty({ title: 'auth migration', spec: { goal: 'security auth migration' } }), 'high');
  });

  it('skips AI when checks all pass', () => {
    assert.equal(shouldSkipAiEvaluator({
      result: { status: 'passed', checks: [{ pass: true }], errors: [] },
    }), true);
  });

  it('skips AI when DARE just applied', () => {
    assert.equal(shouldSkipAiEvaluator({ result: { dareApplied: { ruleId: 'x' } } }), true);
  });

  it('suggests model tiers', () => {
    assert.equal(suggestModelTier('high'), 'strong');
    assert.equal(suggestModelTier('low'), 'fast');
    assert.equal(suggestModelTier('medium', { rateLimited: true }), 'fast');
  });

  it('reuses analysis only when hash matches', () => {
    assert.equal(canReuseAnalysis({ sourceHash: 'a', priorSourceHash: 'a', priorAnalysis: {} }), true);
    assert.equal(canReuseAnalysis({ sourceHash: 'a', priorSourceHash: 'b', priorAnalysis: {} }), false);
  });
});

describe('Phase 3 contract still valid', () => {
  it('builds contract', () => {
    const c = buildTaskContract({
      mission: { id: 'm', projectId: 'p', title: 't', goal: 'g', tasks: [] },
      task: { id: 't1', title: 'x', kind: 'code', spec: { goal: 'g', scope: { allowedPaths: ['src/**'] }, acceptance: ['ok'] } },
    });
    assert.equal(validateTaskContract(c).ok, true);
  });
});
