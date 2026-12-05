import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';

function createStubJobs({ handler }) {
  const store = new Map();
  let busy = false;
  const cancelledIds = [];
  return {
    cancelledIds,
    setBusy(v) { busy = v; },
    isBusy: () => busy,
    enqueue: ({ type, projectId, payload }) => {
      const id = `j_${store.size + 1}`;
      const j = { id, project_id: projectId, type, status: 'queued', payload, events: [], result: null, error: null };
      store.set(id, j);
      return j;
    },
    kick: async (job) => {
      const rec = store.get(job.id);
      rec.status = 'running';
      rec.events.push({ stage: 'step', status: 'running', message: 'Executing builder task' });
      try {
        const result = await handler(rec, rec.payload);
        if (rec.status !== 'cancelled') {
          rec.status = 'done';
          rec.result = result;
        }
      } catch (err) {
        rec.status = 'failed';
        rec.error = err.message;
      }
    },
    get: (id) => store.get(id) || null,
    list: () => [...store.values()],
    requestCancel: (id) => {
      cancelledIds.push(id);
      const rec = store.get(id);
      if (rec) rec.status = 'cancelled';
    },
  };
}

test('PanelDispatcher completes auto loop, reports Browser QA unavailable cleanly, and handles retry->pass', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-disp1-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const projects = {
    list: () => [{ id: 'p1', slug: 'p1', name: 'Demo', status: 'ready' }],
    get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'Demo', status: 'ready' } : null),
    sourceDir: (slug) => path.join(dir, slug),
    readMetadata: async () => null,
  };

  let t1Calls = 0;
  const jobs = createStubJobs({
    handler: async (_job, payload) => {
      if (payload.taskId === 't1') {
        t1Calls += 1;
        if (t1Calls === 1) {
          return {
            status: 'failed',
            filesChanged: ['a.js'],
            checks: [{ name: 'unit', pass: false }],
            errors: [{ code: 'TEST_ERR', message: 'Assertion mismatch' }],
          };
        }
        return {
          status: 'passed',
          filesChanged: ['a.js'],
          checks: [{ name: 'unit', pass: true }],
          errors: [],
        };
      }
      return {
        status: 'passed',
        filesChanged: [],
        checks: [{ name: 'static', pass: true }, { name: 'browserQa', pass: false, skipped: true }],
        errors: [],
        browserQaUnavailable: true,
      };
    },
  });

  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: ['m1'] }] } }),
    async complete({ task }) {
      if (task === 'PANEL_EVAL') {
        return { json: { decision: 'retry_with_hint', hint: 'Fix export syntax in a.js', reason: 'Unit failed' }, provider: 'gemini', model: 'm1' };
      }
      return { text: 'ok', provider: 'gemini', model: 'm1' };
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, projects, jobs });
  svc.dispatcher.pollIntervalMs = 10;

  const m = await svc.createMission({
    projectKey: 'p1',
    goal: 'Build and verify',
    tasks: [
      { id: 't1', title: 'Update logic', goal: 'Fix a.js', risk: 'low', dependsOn: [], acceptance: ['unit pass'] },
      { id: 't2', title: 'Verify app', goal: 'Run verify', kind: 'verify', risk: 'low', dependsOn: ['t1'], acceptance: ['verify'] },
    ],
  });
  await svc.dispatcher.approve(m.id, { expectedProjectKey: 'p1', autoRun: true });

  // Wait briefly for auto loop
  for (let i = 0; i < 40; i++) {
    const cur = svc.store.getMission(m.id);
    if (cur.status === 'done') break;
    await new Promise((r) => setTimeout(r, 25));
  }

  const final = svc.store.getMission(m.id);
  assert.equal(final.status, 'done');
  assert.equal(t1Calls, 2);
  assert.ok(final.events.some((e) => e.kind === 'mission_done' && e.data?.browserUnavailable === true));
  const msgs = svc.memory.getMessages('p1', 10);
  assert.ok(msgs.some((msg) => /Chromium/i.test(msg.content)));
});

test('PanelDispatcher handles fail 2x->replan keeping passed tasks, high-risk confirmation, busy wait, budget stop, and cancel without orphans', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-disp2-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  let stepErrCount = 0;
  const jobs = createStubJobs({
    handler: async (job, payload) => {
      if (payload.taskId === 't1') {
        return { status: 'passed', checks: [{ name: 'unit', pass: true }], errors: [] };
      }
      if (payload.taskId === 't2') {
        stepErrCount += 1;
        return {
          status: 'failed',
          filesChanged: [`f${stepErrCount}.js`],
          checks: [{ name: 'build', pass: false }],
          errors: [{ code: `E_${stepErrCount}`, message: `Error variant ${stepErrCount}` }],
        };
      }
      if (payload.taskId === 't_slow') {
        await new Promise((r) => setTimeout(r, 400));
        return { status: 'passed', checks: [{ name: 'ok', pass: true }], errors: [] };
      }
      return { status: 'passed', checks: [{ name: 'ok', pass: true }], errors: [] };
    },
  });

  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: ['m1'] }] } }),
    async complete({ task }) {
      if (task === 'PANEL_EVAL') {
        return { json: { decision: 'retry_with_hint', hint: 'Try another file layout', reason: 'Build error' }, provider: 'gemini', model: 'm1' };
      }
      if (task === 'PANEL_PLANNING') {
        return {
          json: {
            tasks: [{ id: 't2_fix', title: 'Clean fix', goal: 'Refactor module', risk: 'high', dependsOn: [], acceptance: ['passes'] }],
          },
          provider: 'gemini',
          model: 'm1',
        };
      }
      return { text: 'ok', provider: 'gemini', model: 'm1' };
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, jobs });
  svc.dispatcher.pollIntervalMs = 10;

  const m = await svc.createMission({
    projectKey: '_general',
    goal: 'Replan test',
    budget: { maxAttemptsPerTask: 2, maxReplans: 2, maxAiCalls: 20 },
    tasks: [
      { id: 't1', title: 'Step 1', goal: 'Pass cleanly', risk: 'low', dependsOn: [] },
      { id: 't2', title: 'Step 2', goal: 'Fail twice then replan', risk: 'low', dependsOn: ['t1'] },
    ],
  });
  await svc.dispatcher.approve(m.id, { autoRun: false });

  // Busy wait check
  jobs.setBusy(true);
  const busyRes = await svc.dispatcher.runNextTask(m.id);
  assert.equal(busyRes.busy, true);
  jobs.setBusy(false);

  // Run t1 -> passed
  const step1 = await svc.dispatcher.runNextTask(m.id);
  assert.equal(step1.ok, true);

  // Run t2 attempt 1 -> retry_with_hint
  const step2a = await svc.dispatcher.runNextTask(m.id);
  assert.equal(step2a.evaluation.decision, 'retry_with_hint');

  // Run t2 attempt 2 -> maxAttempts reached -> evaluator converts retry to replan keeping t1 passed
  const step2b = await svc.dispatcher.runNextTask(m.id);
  assert.equal(step2b.evaluation.decision, 'replan');
  const afterReplan = svc.store.getMission(m.id);
  assert.equal(afterReplan.tasks.find((x) => x.id === 't1').status, 'passed');
  assert.ok(afterReplan.tasks.some((x) => x.id === 't2_fix'));

  // High-risk gate on t2_fix
  const needRisk = await svc.dispatcher.runNextTask(m.id, { confirmHighRisk: false });
  assert.equal(needRisk.needsConfirmation, true);

  // Confirm high-risk -> completes
  const riskDone = await svc.dispatcher.runNextTask(m.id, { confirmHighRisk: true });
  assert.equal(riskDone.ok, true);

  // Cancel test calls jobs.requestCancel with no orphan running job
  const mCancel = await svc.createMission({
    projectKey: '_general',
    goal: 'Cancel slow job',
    tasks: [{ id: 't_slow', title: 'Slow step', goal: 'Wait', risk: 'low', dependsOn: [] }],
  });
  await svc.dispatcher.approve(mCancel.id, { autoRun: true });
  await new Promise((r) => setTimeout(r, 30));
  const cancelled = await svc.dispatcher.cancel(mCancel.id);
  assert.equal(cancelled.status, 'cancelled');
  assert.ok(jobs.cancelledIds.length >= 1);

  // Budget exceeded -> blocked cleanly
  const mBudget = await svc.createMission({
    projectKey: '_general',
    goal: 'Budget test',
    budget: { maxAiCalls: 2 },
    tasks: [{ id: 't_b', title: 'Over budget step', goal: 'Run', risk: 'low', dependsOn: [] }],
  });
  svc.store.bumpAiCall(mBudget.id, 2);
  await svc.dispatcher.approve(mBudget.id, { autoRun: false });
  const blockedRes = await svc.dispatcher.runNextTask(mBudget.id);
  assert.equal(blockedRes.blocked, true);
  assert.equal(blockedRes.mission.status, 'blocked');
});
