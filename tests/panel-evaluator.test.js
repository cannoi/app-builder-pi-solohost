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
