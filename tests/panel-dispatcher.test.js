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
  let retryPayload = null;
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
        retryPayload = payload;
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
  assert.deepEqual(retryPayload.previousFailureEvidence.errors, [
    { code: 'TEST_ERR', message: 'Assertion mismatch' },
  ]);
  assert.equal(retryPayload.previousFailureEvidence.failedChecks[0].name, 'unit');
  assert.ok(final.events.some((e) => e.kind === 'mission_done' && e.data?.browserUnavailable === true));
  const msgs = svc.memory.getMessages('p1', 10);
  assert.ok(msgs.some((msg) => /Chromium/i.test(msg.content)));
});

test('resuming a failed Mission creates one bounded recovery plan and releases old SoloHost guards', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-recover-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const svc = new PanelService({
    cfg: { dataDir: dir },
    db,
    ai: {
      status: () => ({ configured: false }),
      async complete() { throw new Error('AI unavailable; use local recovery plan'); },
    },
    jobs: createStubJobs({ handler: async () => ({ status: 'passed', checks: [{ name: 'ok', pass: true }], errors: [] }) }),
  });

  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Update the SoloHost deployment package',
    budget: { maxAttemptsPerTask: 2, maxReplans: 2 },
    tasks: [{
      id: 't1',
      title: 'Update package',
      goal: 'Update the SoloHost deployment package',
      scope: {
        allowedPaths: ['**/*'],
        forbiddenPaths: ['.env*', 'Dockerfile', 'docker-compose.yml', 'config_options.yml', 'solohost/**'],
      },
      dependsOn: [],
    }],
  });
  svc.store.updateTask(mission.id, 't1', {
    status: 'failed',
    attempts: 2,
    result: { status: 'failed', summary: 'A Builder runtime error was fixed.' },
  });
  svc.store.updateMission(mission.id, { status: 'failed' });

  const resumed = await svc.dispatcher.resume(mission.id, { autoRun: false });
  assert.equal(resumed.status, 'approved');
  assert.equal(resumed.planVersion, 2);
  assert.equal(resumed.usage.replans, 1);
  assert.ok(resumed.tasks.some((task) => task.status === 'ready'));
  assert.ok(resumed.tasks.every((task) => !task.spec.scope.forbiddenPaths.includes('solohost/**')));
  assert.ok(resumed.events.some((event) => event.kind === 'mission_replanned' && event.data?.recovery === true));
});

test('answering a blocked Plan task unlocks that same task and executes it', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-answer-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const jobs = createStubJobs({
    handler: async () => ({ status: 'passed', checks: [{ name: 'verify', pass: true }], errors: [] }),
  });
  const svc = new PanelService({ cfg: { dataDir: dir }, db, jobs });
  svc.dispatcher.pollIntervalMs = 10;

  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Choose the preview runtime',
    tasks: [{ id: 't1', title: 'Configure preview', goal: 'Configure the preview runtime', risk: 'low', dependsOn: [] }],
  });
  svc.store.updateTask(mission.id, 't1', {
    status: 'blocked',
    attempts: 1,
    result: { status: 'blocked', question: 'Which runtime should be used?' },
  });
  svc.store.updateMission(mission.id, { status: 'blocked' });
  svc.store.recordEvent(mission.id, 't1', 'needs_decision', 'Which runtime should be used?', {
    question: 'Which runtime should be used?',
    options: ['Native', 'Container'],
  });

  const out = await svc.dispatcher.runNextTask(mission.id, { userAnswer: 'Use Native preview.' });
  assert.equal(out.ok, true);
  assert.equal(out.mission.status, 'done');
  assert.match(jobs.list()[0].payload.spec.hint, /User decision: Use Native preview/);
  assert.ok(out.mission.events.some((event) => event.kind === 'user_answered'));
});

test('answering an exhausted task creates a bounded alternative plan instead of exceeding its retry limit', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-answer-split-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const jobs = createStubJobs({
    handler: async () => ({ status: 'passed', checks: [{ name: 'verify', pass: true }], errors: [] }),
  });
  const svc = new PanelService({ cfg: { dataDir: dir }, db, jobs });
  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Fix missing Express dependency in isolated tests',
    budget: { maxAttemptsPerTask: 2, maxReplans: 0, maxTasks: 3 },
    tasks: [{ id: 't1', title: 'Install and verify dependencies', goal: 'Fix test dependencies', risk: 'low', dependsOn: [] }],
  });
  svc.store.updateTask(mission.id, 't1', {
    status: 'blocked',
    attempts: 4,
    result: { status: 'failed', summary: "Cannot find module 'express'", errors: [{ code: 'TEST_FAILED', message: "Cannot find module 'express'" }] },
  });
  svc.store.updateMission(mission.id, { status: 'blocked' });
  svc.store.recordEvent(mission.id, 't1', 'needs_decision', "Cannot find module 'express'");

  const out = await svc.dispatcher.runNextTask(mission.id, { userAnswer: 'Split dependency diagnosis from verification.' });

  assert.equal(out.ok, true);
  assert.equal(out.replanned, true);
  assert.equal(out.mission.status, 'approved');
  assert.equal(out.mission.planVersion, 2);
  assert.equal(out.mission.usage.replans, 0);
  assert.equal(out.mission.tasks.length, 2);
  assert.ok(out.mission.tasks.some((task) => /diagnose/i.test(task.title)));
  assert.ok(out.mission.tasks.some((task) => task.spec.hint.includes('Split dependency diagnosis')));
  assert.equal(jobs.list().length, 0);
  assert.ok(out.mission.events.some((event) => event.kind === 'task_split'));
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
  assert.equal(step1.mission.status, 'approved');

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

test('Plan monitor pauses on Builder failure, records root-cause guidance, and leaves a bounded retry ready', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-monitor-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const jobs = createStubJobs({
    handler: async (job) => {
      job.events.push({
        stage: 'test',
        status: 'failed',
        message: "Cannot find module 'express' in isolated test copy",
      });
      return {
        status: 'failed',
        summary: 'The isolated test could not resolve Express.',
        checks: [{ name: 'unit', pass: false }],
        errors: [],
      };
    },
  });
  let evaluationPrompt = '';
  const svc = new PanelService({
    cfg: { dataDir: dir },
    db,
    ai: {
      status: () => ({ configured: true }),
      async complete({ task, prompt }) {
        if (task === 'PANEL_EVAL') {
          evaluationPrompt = prompt;
          return {
            json: {
              decision: 'retry_with_hint',
              reason: 'The isolated run copy is missing the project dependency link.',
              hint: 'Expose the project node_modules in the isolated copy, then rerun the unit test.',
            },
          };
        }
        return { text: 'ok' };
      },
    },
    jobs,
  });
  svc.dispatcher.pollIntervalMs = 10;

  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Fix and verify the isolated test environment',
    tasks: [{ id: 't1', title: 'Run unit tests', goal: 'Run the unit tests', risk: 'low', dependsOn: [] }],
  });
  await svc.dispatcher.approve(mission.id, { autoRun: false });

  const result = await svc.dispatcher.runNextTask(mission.id);
  assert.equal(result.paused, true);
  assert.match(evaluationPrompt, /Cannot find module 'express' in isolated test copy/);
  assert.equal(result.mission.status, 'paused');
  assert.equal(result.mission.tasks[0].status, 'ready');
  assert.match(result.mission.tasks[0].spec.hint, /Expose the project node_modules/);
  assert.ok(result.mission.events.some((event) => event.kind === 'monitor_error_detected'));
  assert.ok(result.mission.events.some((event) => event.kind === 'mission_error_paused'));
  assert.ok(result.mission.events.some((event) => event.kind === 'mission_error_diagnosed' && /dependency link/.test(event.message)));
  const chat = svc.memory.getMessages('_general', 10);
  assert.ok(chat.some((message) => /AI Panel detected an error/.test(message.content) && /Expose the project node_modules/.test(message.content)));
});

test('auto Plan resumes only after bounded Builder repair guidance is prepared', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-monitor-auto-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  let attempts = 0;
  const builderModes = [];
  const jobs = createStubJobs({
    handler: async (job, payload) => {
      attempts += 1;
      builderModes.push(payload.builderMode);
      if (attempts === 1) {
        job.events.push({ stage: 'build', status: 'failed', message: 'Build failed: missing export.' });
        return {
          status: 'failed',
          summary: 'Build verification failed.',
          checks: [{ name: 'build', pass: false }],
          errors: [{ code: 'BUILD_FAILED', message: 'Missing export from module.' }],
        };
      }
      return { status: 'passed', checks: [{ name: 'build', pass: true }], errors: [] };
    },
  });
  const svc = new PanelService({
    cfg: { dataDir: dir },
    db,
    ai: {
      status: () => ({ configured: true }),
      async complete({ task }) {
        if (task === 'PANEL_EVAL') {
          return { json: { decision: 'retry_with_hint', reason: 'The module export is missing.', hint: 'Add the required export and rerun the build check.' } };
        }
        return { text: 'ok' };
      },
    },
    jobs,
  });
  svc.dispatcher.pollIntervalMs = 10;

  const mission = await svc.createMission({
    projectKey: '_general',
    goal: 'Create and verify app',
    tasks: [{ id: 't1', title: 'Build app', goal: 'Build and verify app', risk: 'low', dependsOn: [] }],
  });
  await svc.dispatcher.approve(mission.id, { autoRun: true });

  for (let i = 0; i < 80; i++) {
    if (svc.store.getMission(mission.id).status === 'done') break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  const finalMission = svc.store.getMission(mission.id);
  assert.equal(finalMission.status, 'done');
  assert.equal(attempts, 2);
  assert.deepEqual(builderModes, ['IMPLEMENT', 'DIAGNOSE_AND_FIX']);
  assert.ok(finalMission.events.some((event) => event.kind === 'mission_error_paused'));
  assert.ok(finalMission.events.some((event) => event.kind === 'mission_error_diagnosed'));
  assert.ok(finalMission.events.some((event) => event.kind === 'mission_recovery_resumed'));
});
