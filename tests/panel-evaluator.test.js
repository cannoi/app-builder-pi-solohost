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

test('PanelEvaluator performs one deep analysis for a repeated incident and stops an unchanged analyzed incident', async () => {
  const prompts = [];
  const evaluator = new PanelEvaluator({
    async aiComplete({ prompt }) {
      prompts.push(prompt);
      return { json: { decision: 'retry_with_hint', hint: 'Fix the undefined handler and rerun the failing check.', reason: 'The handler is missing from the source.' } };
    },
  });
  const task = { id: 'replanned-task-id', title: 'Update theme', attempts: 1, spec: { goal: 'Keep theme toggle working' } };
  const result = {
    status: 'failed',
    filesChanged: ['src/app.js'],
    checks: [{ name: 'theme acceptance', pass: false, detail: 'toggleDarkMode is not defined' }],
    errors: [{ code: 'REFERENCE_ERROR', message: 'toggleDarkMode is not defined' }],
  };
  const mission = (failureIncidents = []) => ({
    language: 'English',
    budget: { maxAttemptsPerTask: 2, maxReplans: 3 },
    usage: { replans: 0, fingerprints: [], failureIncidents },
  });

  const first = await evaluator.evaluate({ mission: mission(), task, result });
  assert.equal(first.analysisMode, 'standard');
  const repeated = await evaluator.evaluate({
    mission: mission([{ key: first.incident.key, epochs: [{ ...first.incident, occurrences: 2 }] }]), task, result,
  });
  assert.equal(repeated.analysisMode, 'deep');
  assert.match(prompts[1], /DEEP ROOT-CAUSE ANALYSIS/i);
  assert.equal(prompts.length, 2);

  const stopped = await evaluator.evaluate({
    mission: mission([{ key: repeated.incident.key, epochs: [{ ...repeated.incident, occurrences: 3, analysisStatus: 'completed', diagnosis: repeated.reason }] }]),
    task,
    result,
  });
  assert.equal(stopped.decision, 'budget_blocked');
  assert.equal(stopped.code, 'REPEATED_FAILURE_STOP');
  assert.equal(stopped.source, 'incident_guard');
  assert.equal(prompts.length, 2);
});

test('PanelEvaluator classifies repeated provider quota errors without proposing source repair', async () => {
  let calls = 0;
  const evaluator = new PanelEvaluator({
    async aiComplete() {
      calls += 1;
      return { json: { decision: 'retry_with_hint', hint: 'retry', reason: 'provider failure' } };
    },
  });
  const task = { id: 'provider-task', title: 'Build', attempts: 1, spec: { goal: 'Build the app' } };
  const result = { status: 'failed', filesChanged: [], errors: [{ code: 'AI_PROVIDER_QUOTA', message: 'Gemini provider rate limit 429 quota exceeded' }] };
  const first = await evaluator.evaluate({
    mission: { language: 'English', budget: { maxAttemptsPerTask: 2, maxReplans: 3 }, usage: { replans: 0 } },
    task, result,
  });
  const stopped = await evaluator.evaluate({
    mission: {
      language: 'English',
      budget: { maxAttemptsPerTask: 2, maxReplans: 3 },
      usage: { replans: 0, failureIncidents: [{ key: first.incident.key, epochs: [{ ...first.incident, occurrences: 2 }] }] },
    },
    task,
    result,
  });
  assert.equal(stopped.source, 'incident_guard');
  assert.equal(stopped.code, 'NON_SOURCE_FAILURE');
  assert.match(stopped.reason, /API key, quota, or network/i);
  assert.equal(calls, 1);
});
