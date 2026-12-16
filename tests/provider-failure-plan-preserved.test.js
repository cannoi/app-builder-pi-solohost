import test from 'node:test';
import assert from 'node:assert/strict';

import {
  classifyProviderFailure,
  providerCodeFromError,
  isProviderInfraText,
} from '../src/panel/provider-failure.js';
import { PanelEvaluator } from '../src/panel/evaluator.js';
import { MissionStore } from '../src/panel/missions.js';
import { PanelDispatcher } from '../src/panel/dispatcher.js';

test('classifyProviderFailure recognises quota / outage / timeout / auth, including the exact production log line', () => {
  const cases = [
    [{ status: 'failed', errors: [{ code: 'AI_UNAVAILABLE', message: 'x' }] }, 'AI_UNAVAILABLE'],
    [{ status: 'failed', errors: [{ code: 'TASK_ERROR', message: 'gemini/gemini-3.5-flash-lite: The provider is temporarily unavailable.' }] }, 'AI_UNAVAILABLE'],
    [{ status: 'failed', errors: [{ code: 'PROVIDER_TEMPORARY_ERROR', message: 'boom' }] }, 'AI_UNAVAILABLE'],
    [{ status: 'failed', errors: [{ code: 'QUOTA_EXHAUSTED', message: 'no credits' }] }, 'AI_QUOTA'],
    [{ status: 'failed', errors: [{ code: 'JOB_FAILED', message: 'AI quota/rate limit was reached. Builder will try another verified model when available.' }] }, 'AI_QUOTA'],
    [{ status: 'failed', errors: [{ code: 'RATE_LIMITED', message: 'slow down' }] }, 'AI_RATE_LIMIT'],
    [{ status: 'failed', errors: [{ code: 'AI_TIMEOUT', message: 'AI provider timed out' }] }, 'AI_TIMEOUT'],
    [{ status: 'failed', errors: [{ code: 'JOB_FAILED', message: 'No verified AI model is available.' }] }, 'AI_MODEL_UNAVAILABLE'],
    [{ status: 'failed', summary: 'AI provider is temporarily unavailable or overloaded.', errors: [] }, 'AI_UNAVAILABLE'],
  ];
  for (const [result, expected] of cases) {
    const c = classifyProviderFailure(result);
    assert.ok(c, `expected provider failure for ${JSON.stringify(result)}`);
    assert.equal(c.code, expected);
  }
});

test('classifyProviderFailure never hides a real code / test / security failure', () => {
  assert.equal(classifyProviderFailure({ status: 'failed', errors: [{ code: 'TEST_FAILED', message: 'provider route returned 500' }] }), null);
  assert.equal(classifyProviderFailure({ status: 'failed', errors: [{ code: 'SyntaxError', message: 'Unexpected token' }] }), null);
  assert.equal(classifyProviderFailure({ status: 'failed', errors: [{ code: 'AI_UNAVAILABLE', message: 'down' }], checks: [{ name: 'unit', pass: false }] }), null);
  assert.equal(classifyProviderFailure({ status: 'passed', checks: [{ name: 'unit', pass: true }], errors: [] }), null);
  assert.equal(classifyProviderFailure({ status: 'failed', errors: [{ code: 'MONITORED_BUILDER_ERROR', message: 'Trying another verified model after quota error' }] }), null);
  assert.equal(isProviderInfraText('Cannot find module express'), false);
});

test('providerCodeFromError maps thrown errors to stable provider codes', () => {
  assert.equal(providerCodeFromError(Object.assign(new Error('x'), { code: 'AI_UNAVAILABLE' })), 'AI_UNAVAILABLE');
  assert.equal(providerCodeFromError(new Error('The provider is temporarily unavailable.')), 'AI_UNAVAILABLE');
  assert.equal(providerCodeFromError(new Error('quota exceeded for this key')), 'AI_QUOTA');
  assert.equal(providerCodeFromError(new Error('ReferenceError: foo is not defined')), null);
});

test('PanelEvaluator: provider outage pauses with zero AI calls, never replan/split/retry', async () => {
  let aiCalls = 0;
  const evaluator = new PanelEvaluator({ async aiComplete() { aiCalls += 1; return { json: { decision: 'replan', reason: 'x' } }; } });
  const mission = { language: 'English', budget: { maxAttemptsPerTask: 2, maxReplans: 3 }, usage: { replans: 0 } };
  const task = { id: 't1', title: 'Build', attempts: 2, spec: { goal: 'Build' } };
  const res = await evaluator.evaluate({
    mission, task,
    result: { status: 'failed', errors: [{ code: 'AI_UNAVAILABLE', message: 'The provider is temporarily unavailable.' }] },
  });
  assert.equal(res.decision, 'provider_paused');
  assert.equal(aiCalls, 0);
});

test('PanelEvaluator: when the evaluator AI call itself dies on quota, it pauses (not budget_blocked)', async () => {
  const evaluator = new PanelEvaluator({
    async aiComplete() { throw Object.assign(new Error('AI quota/rate limit was reached'), { code: 'AI_QUOTA' }); },
  });
  const res = await evaluator.evaluate({
    mission: { language: 'English', budget: { maxAttemptsPerTask: 2, maxReplans: 3 }, usage: { replans: 0 } },
    task: { id: 't1', title: 'Build', attempts: 1, spec: { goal: 'Build' } },
    result: { status: 'failed', errors: [{ code: 'TEST_FAILED', message: 'assertion failed' }], checks: [{ name: 'unit', pass: false }] },
  });
  assert.equal(res.decision, 'provider_paused');
});

function buildHarness(jobResult) {
  const store = new MissionStore();
  const mission = store.createMission({
    projectId: 'proj_provider_test',
    title: 'Provider outage test',
    goal: 'Build the app',
    tasks: [
      { id: 't1', title: 'Step A', goal: 'Step A', spec: { goal: 'Step A', kind: 'code' }, status: 'pending' },
      { id: 't2', title: 'Step B', goal: 'Step B', spec: { goal: 'Step B', kind: 'code' }, dependsOn: ['t1'], status: 'pending' },
    ],
  });
  let seq = 0;
  const jobsMap = new Map();
  const jobs = {
    isProjectBusy: () => false,
    enqueue: ({ type, projectId, payload }) => {
      const job = { id: `job_${++seq}`, type, projectId, payload, status: 'done', result: structuredClone(jobResult), events: [] };
      jobsMap.set(job.id, job);
      return job;
    },
    kick: async () => {},
    get: (id) => jobsMap.get(id),
    requestCancel: () => {},
  };
  let replanCalls = 0;
  const planner = { async replan() { replanCalls += 1; throw new Error('replan must not be called on provider failure'); } };
  const dispatcher = new PanelDispatcher({
    store, planner, evaluator: new PanelEvaluator({}), jobs,
    pollIntervalMs: 5, transientBackoffBaseMs: 1, maxTransientRetries: 1,
    interTaskDelayMs: 0, postFailurePauseMs: 0,
  });
  return { store, mission, dispatcher, getReplanCalls: () => replanCalls };
}

test('PanelDispatcher: provider outage after transient retries PAUSES, keeps plan version, refunds attempt, no replan', async () => {
  const h = buildHarness({
    status: 'failed',
    summary: 'gemini/gemini-3.5-flash-lite: The provider is temporarily unavailable.',
    filesChanged: [], checks: [],
    errors: [{ code: 'TASK_ERROR', message: 'gemini/gemini-3.5-flash-lite: The provider is temporarily unavailable.' }],
  });
  const approved = await h.dispatcher.approve(h.mission.id, { autoRun: false, approvedByUser: true, planHash: h.mission.planHash });
  const planVersionBefore = approved.planVersion;
  let last = null;
  for (let i = 0; i < 6; i++) {
    last = await h.dispatcher.runNextTask(h.mission.id, { autoLoop: false });
    if (h.store.getMission(h.mission.id).status === 'paused') break;
  }
  const m = h.store.getMission(h.mission.id);
  assert.equal(m.status, 'paused', 'mission must pause on provider outage');
  assert.equal(m.usage.waitingProvider, true);
  assert.equal(m.planVersion, planVersionBefore, 'plan version must be unchanged');
  assert.equal(Number(m.usage.replans || 0), 0, 'no replan consumed');
  assert.equal(h.getReplanCalls(), 0);
  const t1 = m.tasks.find((t) => t.id === 't1');
  assert.equal(t1.status, 'ready', 'same task stays ready to resume');
  assert.equal(Number(t1.attempts || 0), 0, 'provider outage must not consume a task attempt');
  assert.equal(m.tasks.length, 2, 'no tasks added/split');
  const kinds = h.store.getEvents(h.mission.id).map((e) => e.kind);
  assert.ok(kinds.includes('provider_paused'));
  assert.ok(!kinds.includes('mission_replanned'));
  assert.ok(last);
});

test('PanelDispatcher: quota exhausted (non-transient) also pauses immediately without replan', async () => {
  const h = buildHarness({
    status: 'failed', summary: 'AI quota/rate limit was reached.', filesChanged: [], checks: [],
    errors: [{ code: 'AI_QUOTA', message: 'This provider has no remaining quota or balance.' }],
  });
  await h.dispatcher.approve(h.mission.id, { autoRun: false, approvedByUser: true, planHash: h.mission.planHash });
  await h.dispatcher.runNextTask(h.mission.id, { autoLoop: false });
  const m = h.store.getMission(h.mission.id);
  assert.equal(m.status, 'paused');
  assert.equal(h.getReplanCalls(), 0);
  assert.equal(Number(m.usage.replans || 0), 0);
  assert.equal(Number(m.tasks.find((t) => t.id === 't1').attempts || 0), 0);
});

test('PanelDispatcher: a REAL code failure is still handled by the normal retry path (not treated as provider outage)', async () => {
  const h = buildHarness({
    status: 'failed', summary: 'unit tests failed', filesChanged: ['src/a.js'],
    checks: [{ name: 'unit', pass: false, detail: 'expected 1 got 2' }],
    errors: [{ code: 'TEST_FAILED', message: 'expected 1 got 2' }],
  });
  await h.dispatcher.approve(h.mission.id, { autoRun: false, approvedByUser: true, planHash: h.mission.planHash });
  await h.dispatcher.runNextTask(h.mission.id, { autoLoop: false });
  const kinds = h.store.getEvents(h.mission.id).map((e) => e.kind);
  assert.ok(!kinds.includes('provider_paused'), 'code failure must not be reported as a provider pause');
  assert.ok(!h.store.getMission(h.mission.id).usage?.waitingProvider);
});
