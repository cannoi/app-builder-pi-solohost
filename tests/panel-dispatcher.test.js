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
  await svc.dispatcher.approve(m.id, { expectedProjectKey: 'p1', autoRun: true, approvedByUser: true, planHash: m.planHash });

  // Wait briefly for auto loop
  for (let i = 0; i < 200; i++) {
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
  await svc.dispatcher.approve(m.id, { autoRun: false, approvedByUser: true, planHash: m.planHash });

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
  await svc.dispatcher.approve(mCancel.id, { autoRun: true, approvedByUser: true, planHash: mCancel.planHash });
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
  await svc.dispatcher.approve(mBudget.id, { autoRun: false, approvedByUser: true, planHash: mBudget.planHash });
  const blockedRes = await svc.dispatcher.runNextTask(mBudget.id);
  assert.equal(blockedRes.blocked, true);
  assert.equal(blockedRes.mission.status, 'blocked');
});

test('PanelDispatcher deep-analyzes a repeated failure once and does not spend another call on replanning', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-repeat-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const jobs = createStubJobs({
    handler: async () => ({
      status: 'failed',
      filesChanged: ['src/app.js'],
      checks: [{ name: 'theme acceptance', pass: false, detail: 'toggleDarkMode is not defined' }],
      errors: [{ code: 'REFERENCE_ERROR', message: 'toggleDarkMode is not defined' }],
    }),
  });
  const prompts = [];
  const planningCalls = [];
  const ai = {
    status: () => ({ configured: true, primary: 'gemini' }),
    async complete({ task, prompt }) {
      if (task === 'PANEL_EVAL') prompts.push(prompt);
      if (task === 'PANEL_PLANNING') planningCalls.push(task);
      return { json: { decision: 'retry_with_hint', hint: 'Define toggleDarkMode and rerun acceptance.', reason: 'The referenced handler is missing.' }, provider: 'gemini', model: 'm1' };
    },
  };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, jobs });
  svc.dispatcher.pollIntervalMs = 10;
  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Fix theme toggle',
    tasks: [{ id: 'theme', title: 'Fix theme toggle', goal: 'Resolve runtime failure', risk: 'low', dependsOn: [] }],
  });
  await svc.dispatcher.approve(mission.id, { approvedByUser: true, planHash: mission.planHash });

  const first = await svc.dispatcher.runNextTask(mission.id);
  assert.equal(first.evaluation.analysisMode, 'standard');
  const second = await svc.dispatcher.runNextTask(mission.id);
  assert.equal(second.evaluation.analysisMode, 'deep');
  assert.match(prompts[1], /DEEP ROOT-CAUSE ANALYSIS/i);
  assert.equal(second.evaluation.decision, 'targeted_repair');
  assert.equal(prompts.length, 2);
  assert.equal(planningCalls.length, 0);
  assert.equal(svc.store.getMission(mission.id).usage.replans, 1);
  assert.ok(svc.store.getMission(mission.id).events.some((event) => event.kind === 'repeat_failure_analyzed'));
  const repairTask = svc.store.getMission(mission.id).tasks[0];
  assert.match(repairTask.title, /Apply analyzed repair/i);
  assert.match(repairTask.spec.hint, /Define toggleDarkMode/);
  const finalRepeat = await svc.dispatcher.runNextTask(mission.id);
  assert.equal(finalRepeat.evaluation.source, 'incident_guard');
  assert.equal(prompts.length, 2);
  assert.equal(planningCalls.length, 0);
});

test('PanelDispatcher refuses to resume rolled-back or hard-budget-exhausted missions', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-rollback-resume-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const jobs = createStubJobs({ handler: async () => ({ status: 'passed' }) });
  const ai = { status: () => ({ configured: false }), async complete() { throw new Error('AI should not be called'); } };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, jobs });

  const rolledBack = await svc.createMission({
    projectKey: '_general',
    goal: 'Do not resume after rollback',
    tasks: [{ id: 't1', title: 'Update app', goal: 'Update app', risk: 'low', dependsOn: [] }],
  });
  svc.store.updateMission(rolledBack.id, { status: 'rolled_back' });
  await assert.rejects(
    () => svc.dispatcher.resume(rolledBack.id, { autoRun: false }),
    (error) => error.code === 'MISSION_ROLLED_BACK',
  );

  const exhausted = await svc.createMission({
    projectKey: '_general',
    goal: 'Do not exceed tokens',
    budget: { maxTokens: 20_000 },
    tasks: [{ id: 't1', title: 'Update app', goal: 'Update app', risk: 'low', dependsOn: [] }],
  });
  svc.store.updateMission(exhausted.id, {
    status: 'paused',
    usage: { tokens: 20_000, totalTokens: 20_000 },
  });
  await assert.rejects(
    () => svc.dispatcher.resume(exhausted.id, { autoRun: false }),
    (error) => error.code === 'BUDGET_TOKENS',
  );

  const timedOut = await svc.createMission({
    projectKey: '_general',
    goal: 'Do not resume after time budget',
    budget: { maxMinutes: 1 },
    tasks: [{ id: 't1', title: 'Update app', goal: 'Update app', risk: 'low', dependsOn: [] }],
  });
  svc.store.updateMission(timedOut.id, {
    status: 'paused',
    usage: { startedAt: new Date(Date.now() - 61_000).toISOString() },
  });
  await assert.rejects(
    () => svc.dispatcher.resume(timedOut.id, { autoRun: false }),
    (error) => error.code === 'BUDGET_TIME',
  );

  const replannedOut = await svc.createMission({
    projectKey: '_general',
    goal: 'Do not resume after replan budget',
    budget: { maxReplans: 1 },
    tasks: [{ id: 't1', title: 'Update app', goal: 'Update app', risk: 'low', dependsOn: [] }],
  });
  svc.store.updateMission(replannedOut.id, {
    status: 'paused',
    usage: { replans: 2 },
  });
  await assert.rejects(
    () => svc.dispatcher.resume(replannedOut.id, { autoRun: false }),
    (error) => error.code === 'BUDGET_REPLANS',
  );
});

test('Full Auto treats BUDGET_TOKENS as terminal and preserves the task and usage ledger', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-token-hard-stop-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const jobs = createStubJobs({
    handler: async () => ({
      status: 'failed',
      errors: [{ code: 'TEST_ERR', message: 'Simulated task failure before budget exhaustion' }],
    }),
  });
  const ai = {
    status: () => ({ configured: false }),
    async complete() { throw new Error('No AI call is expected in this test'); },
  };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, jobs });
  svc.memory.updateWorkspace('_general', { autonomyLevel: 'auto' });

  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Stop safely when the hard token limit is reached',
    budget: { maxTokens: 20_000 },
    tasks: [{ id: 't1', title: 'Finish the app', goal: 'Finish the app', risk: 'low', dependsOn: [] }],
  });
  await svc.dispatcher.approve(mission.id, { autoRun: false, approvedByUser: true, planHash: mission.planHash });
  svc.dispatcher.evaluator.evaluate = async () => {
    svc.store.updateMission(mission.id, { usage: { tokens: 20_000, totalTokens: 20_000, recoveryGrants: 0 } });
    return {
      decision: 'budget_blocked',
      code: 'BUDGET_TOKENS',
      reason: 'AI token budget reached (internal token-enforcement count: 20000/20000; not provider billing).',
    };
  };

  const result = await svc.dispatcher.runNextTask(mission.id, { autoLoop: true });
  const finalMission = svc.store.getMission(mission.id);
  assert.ok(result?.blocked || finalMission.status === 'blocked');
  assert.equal(finalMission.status, 'blocked');
  assert.equal(finalMission.usage.tokens, 20_000);
  assert.equal(finalMission.usage.totalTokens, 20_000);
  assert.equal(finalMission.usage.recoveryGrants, 0);
  assert.equal(finalMission.tasks[0].status, 'blocked');
  assert.equal(finalMission.events.some((event) => event.kind === 'auto_recovery_granted'), false);
  assert.match(finalMission.events.find((event) => event.kind === 'budget_blocked').message, /Task "Finish the app"/);
});

test('auto loop marks unresolved no-runnable plans blocked with actionable task evidence', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-no-runnable-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const jobs = createStubJobs({ handler: async () => { throw new Error('No job should be queued'); } });
  const ai = {
    status: () => ({ configured: false }),
    async complete() { throw new Error('No AI call should be made'); },
  };
  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, jobs });
  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Report blocked work instead of silently pausing',
    tasks: [{ id: 't1', title: 'Unresolved prerequisite', goal: 'Wait for dependency', risk: 'low', dependsOn: [] }],
  });
  svc.store.updateTask(mission.id, 't1', { status: 'blocked' });
  await svc.dispatcher.approve(mission.id, { autoRun: false, approvedByUser: true, planHash: mission.planHash });

  const result = await svc.dispatcher.runNextTask(mission.id, { autoLoop: true });
  const finalMission = svc.store.getMission(mission.id);
  assert.equal(result.blocked, true);
  assert.equal(result.paused, false);
  assert.equal(finalMission.status, 'blocked');
  const event = finalMission.events.find((entry) => entry.kind === 'mission_blocked_no_runnable_tasks');
  assert.match(event.message, /blocked or failed/);
  assert.match(event.message, /Unresolved prerequisite/);
});
