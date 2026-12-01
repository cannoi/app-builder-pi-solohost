import test from 'node:test';
import assert from 'node:assert/strict';
import { PanelEvaluator, deterministicEvaluate } from '../src/panel/evaluator.js';

test('PanelEvaluator resolves passed/blocked deterministically with 0 AI calls, calls AI on fail, and stops loops', async () => {
  let aiCalls = 0;
  const evaluator = new PanelEvaluator({
    async aiComplete({ task }) {
      aiCalls += 1;
      assert.equal(task, 'PANEL_EVAL');
      return {
        json: {
          decision: 'retry_with_hint',
          hint: 'Export router cleanly before calling listen()',
          reason: 'Server test failed with missing export',
        },
        provider: 'gemini',
        model: 'm-eval',
      };
    },
  });

  // 1. Clean pass -> deterministic, 0 AI calls
  const passRes = await evaluator.evaluate({
    mission: { language: 'English', budget: { maxAttemptsPerTask: 2, maxReplans: 3 }, usage: { replans: 0, fingerprints: [] } },
    task: { id: 't1', title: 'Step 1', attempts: 1, spec: { goal: 'Build API' } },
    result: { status: 'passed', checks: [{ name: 'unitTest', pass: true }], errors: [] },
  });
  assert.equal(passRes.decision, 'passed');
  assert.equal(passRes.source, 'deterministic');
  assert.equal(aiCalls, 0);

  // 2. Blocker with question -> ask_user, 0 AI calls
  const detAsk = deterministicEvaluate({ id: 't1' }, { status: 'blocked', question: 'Use SQLite or JSON?', options: ['SQLite', 'JSON'] });
  assert.equal(detAsk.decision, 'ask_user');
  assert.equal(detAsk.options.length, 2);

  // 3. Failure -> invokes AI evaluator
  const failRes = await evaluator.evaluate({
    mission: { language: 'English', budget: { maxAttemptsPerTask: 2, maxReplans: 3 }, usage: { replans: 0, fingerprints: [] } },
    task: { id: 't1', title: 'Step 1', attempts: 1, spec: { goal: 'Build API' } },
    result: { status: 'failed', checks: [{ name: 'unitTest', pass: false }], errors: [{ code: 'TEST_FAIL', message: 'missing export' }] },
  });
  assert.equal(failRes.decision, 'retry_with_hint');
  assert.equal(aiCalls, 1);
  assert.ok(failRes.fingerprint);

  // 4. Same fingerprint seen -> retry is converted to replan automatically
  const loopRes = await evaluator.evaluate({
    mission: {
      language: 'English',
      budget: { maxAttemptsPerTask: 3, maxReplans: 3 },
      usage: { replans: 0, fingerprints: [failRes.fingerprint] },
    },
    task: { id: 't1', title: 'Step 1', attempts: 1, spec: { goal: 'Build API' } },
    result: { status: 'failed', checks: [{ name: 'unitTest', pass: false }], errors: [{ code: 'TEST_FAIL', message: 'missing export' }] },
  });
  assert.equal(loopRes.decision, 'replan');
});

test('exhausted task attempts automatically replan technical failures while replan budget remains', async () => {
  const evaluator = new PanelEvaluator({
    async aiComplete() {
      return { json: { decision: 'abort', reason: 'Builder job failed unexpectedly.' } };
    },
  });
  const result = await evaluator.evaluate({
    mission: {
      language: 'Vietnamese',
      budget: { maxAttemptsPerTask: 2, maxReplans: 3 },
      usage: { replans: 0, fingerprints: [] },
    },
    task: { id: 't1', title: 'Update app', attempts: 2, spec: { goal: 'Fix app startup' } },
    result: { status: 'failed', errors: [{ code: 'JOB_FAILED', message: 'Unexpected Builder exception' }] },
  });

  assert.equal(result.decision, 'replan');
  assert.equal(result.source, 'ai_eval');

  const exhausted = await evaluator.evaluate({
    mission: {
      language: 'Vietnamese',
      budget: { maxAttemptsPerTask: 2, maxReplans: 1, maxTasks: 5 },
      usage: { replans: 1, fingerprints: [] },
      tasks: [{ id: 't1' }, { id: 't2' }],
    },
    task: { id: 't1', title: 'Update app', attempts: 2, spec: { goal: 'Fix app startup' } },
    result: { status: 'failed', errors: [{ code: 'TEST_FAILED', message: "Cannot find module 'express' in isolated test copy" }] },
  });
  assert.equal(exhausted.decision, 'split_task');
  assert.equal(exhausted.subTasks.length, 2);
  assert.match(exhausted.subTasks[0].goal, /root cause|nguyên nhân gốc/i);

  const noTaskBudget = await evaluator.evaluate({
    mission: {
      language: 'English',
      budget: { maxAttemptsPerTask: 2, maxReplans: 0, maxTasks: 1 },
      usage: { replans: 0, fingerprints: [] },
      tasks: [{ id: 't1' }],
    },
    task: { id: 't1', title: 'Update app', attempts: 4, spec: { goal: 'Fix app startup' } },
    result: { status: 'failed', errors: [{ code: 'TEST_FAILED', message: "Cannot find module 'express'" }] },
  });
  assert.equal(noTaskBudget.decision, 'budget_blocked');
  assert.equal(noTaskBudget.question, '');
});

test('deterministic recovery guidance preserves failure evidence and requires root-cause verification', async () => {
  const evaluator = new PanelEvaluator({
    async aiComplete() {
      throw new Error('AI provider unavailable');
    },
  });
  const result = await evaluator.evaluate({
    mission: {
      language: 'English',
      budget: { maxAttemptsPerTask: 2, maxReplans: 2 },
      usage: { replans: 0, fingerprints: [] },
    },
    task: { id: 't1', title: 'Run isolated tests', attempts: 1, spec: { goal: 'Run the unit tests' } },
    result: {
      status: 'failed',
      errors: [{ code: 'MODULE_NOT_FOUND', message: "Cannot find module 'express'" }],
      checks: [{ name: 'unit', pass: false }],
    },
  });

  assert.equal(result.source, 'deterministic_fallback');
  assert.equal(result.decision, 'retry_with_hint');
  assert.match(result.hint, /Cannot find module 'express'/);
  assert.match(result.hint, /identify the root cause/i);
  assert.match(result.hint, /rerun the failing check/i);
  assert.match(result.hint, /Do not suppress or weaken checks/i);
});
