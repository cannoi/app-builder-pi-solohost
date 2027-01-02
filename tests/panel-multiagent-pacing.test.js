import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { AIProviderPacer, pacerKeyForConnection } from '../src/ai/hub/pacer.js';
import { PanelEvaluator, deterministicEvaluate } from '../src/panel/evaluator.js';
import { PanelService } from '../src/panel/service.js';
import { openDb } from '../src/storage/db.js';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/utils/logger.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { JobQueue } from '../src/jobs/queue.js';
import { BuildRunner } from '../src/docker/runner.js';
import { Sandbox } from '../src/sandbox/native.js';
import { registerPipeline } from '../src/jobs/pipeline.js';

function createStubJobs({ handler }) {
  const store = new Map();
  return {
    isBusy: () => false,
    enqueue: ({ type, projectId, payload }) => {
      const id = `j_${store.size + 1}`;
      const j = { id, project_id: projectId, type, status: 'queued', payload, events: [], result: null, error: null };
      store.set(id, j);
      return j;
    },
    kick: async (job) => {
      const rec = store.get(job.id);
      rec.status = 'running';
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
      const rec = store.get(id);
      if (rec) rec.status = 'cancelled';
    },
  };
}

test('AIProviderPacer serializes per provider+baseUrl, enforces minGapMs, applies 429 cooldowns, and aborts cleanly', async () => {
  const pacer = new AIProviderPacer({ minGapMs: 45, maxCooldownMs: 500 });
  const key = pacerKeyForConnection({ provider: 'openai', baseUrl: 'https://api.example.com/v1' });
  assert.equal(key, 'openai:https://api.example.com/v1');

  const starts = [];
  await Promise.all([
    (async () => {
      await pacer.waitTurn({ key });
      starts.push(Date.now());
      pacer.noteSuccess(key);
    })(),
    (async () => {
      await pacer.waitTurn({ key });
      starts.push(Date.now());
      pacer.noteSuccess(key);
    })(),
  ]);
  assert.equal(starts.length, 2);
  assert.ok(starts[1] - starts[0] >= 35, `Expected minGapMs pacing (>=35ms), got ${starts[1] - starts[0]}ms`);

  const cooldown = pacer.noteRateLimit(key, { status: 429, message: 'Rate limited' });
  assert.ok(cooldown >= 400 && cooldown <= 500);

  const ac = new AbortController();
  const waitPromise = pacer.waitTurn({ key, signal: ac.signal });
  setTimeout(() => ac.abort(new Error('user cancel')), 20);
  await assert.rejects(waitPromise, (err) => err?.code === 'AI_CANCELLED');

  pacer.resetAll();
});

test('PanelDispatcher enforces inter-task gap, post-failure calm cooldown, completedTasksSummary handoff, and diffStats summary', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-multiagent-pacing-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const timestamps = [];
  const evalTimestamps = [];
  const payloads = [];
  let t2Attempts = 0;

  const jobs = createStubJobs({
    handler: async (_job, payload) => {
      timestamps.push({ taskId: payload.taskId, at: Date.now() });
      payloads.push(payload);
      if (payload.taskId === 't1') {
        return {
          status: 'passed',
          summary: 'Added items route',
          filesChanged: ['server.js'],
          fileDiffs: [{ path: 'server.js', action: 'modified', addedLines: 14, removedLines: 2, sizeBytes: 400 }],
          checks: [{ name: 'unit', pass: true }],
          errors: [],
        };
      }
      if (payload.taskId === 't2') {
        t2Attempts += 1;
        if (t2Attempts === 1) {
          return {
            status: 'failed',
            summary: 'Missing frontend wiring',
            filesChanged: ['public/app.js'],
            checks: [{ name: 'unit', pass: false }],
            errors: [{ code: 'TEST_FAILED', message: 'Expected submit handler' }],
          };
        }
        return {
          status: 'passed',
          summary: 'Fixed submit handler',
          filesChanged: ['public/app.js'],
          fileDiffs: [{ path: 'public/app.js', action: 'added', addedLines: 22, removedLines: 0, sizeBytes: 620 }],
          checks: [{ name: 'unit', pass: true }],
          errors: [],
        };
      }
      return {
        status: 'passed',
        summary: 'All verification checks passed.',
        filesChanged: [],
        checks: [{ name: 'static', pass: true }],
        errors: [],
      };
    },
  });

  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: ['m1'] }] } }),
    async complete({ task, prompt }) {
      if (task === 'PANEL_EVAL') {
        evalTimestamps.push(Date.now());
        assert.match(prompt, /FILE DIFF SUMMARY:|missing/i);
        return { json: { decision: 'retry_with_hint', hint: 'Wire #submitBtn click event in public/app.js', reason: 'Missing handler' } };
      }
      return { text: 'ok' };
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, jobs });
  svc.dispatcher.pollIntervalMs = 10;
  svc.dispatcher._interTaskDelayMs = 60;
  svc.dispatcher._postFailurePauseMs = 70;

  const m = await svc.createMission({
    projectKey: '_general',
    goal: 'Build multi-step feature',
    tasks: [
      { id: 't1', title: 'Add server route', goal: 'Add /api/items route', risk: 'low', dependsOn: [], acceptance: ['GET /api/items returns 200'] },
      { id: 't2', title: 'Wire UI form', goal: 'Wire form in public/app.js', risk: 'low', dependsOn: ['t1'], acceptance: ['Form submits item'] },
      { id: 't3', title: 'Final verify', goal: 'Run checks', kind: 'verify', risk: 'low', dependsOn: ['t2'], acceptance: ['Checks pass'] },
    ],
  });

  await svc.dispatcher.approve(m.id, { autoRun: true, approvedByUser: true, planHash: m.planHash });
  for (let i = 0; i < 60; i++) {
    if (svc.store.getMission(m.id).status === 'done') break;
    await new Promise((r) => setTimeout(r, 25));
  }

  const final = svc.store.getMission(m.id);
  assert.equal(final.status, 'done');
  assert.ok(timestamps[1].at - timestamps[0].at >= 50, `Expected >=50ms inter-task delay, got ${timestamps[1].at - timestamps[0].at}ms`);

  const failPauseIdx = final.events.findIndex((e) => e.kind === 'mission_error_paused');
  assert.ok(failPauseIdx >= 0);
  const pauseTs = Date.parse(final.events[failPauseIdx].createdAt);
  assert.ok(evalTimestamps[0] - pauseTs >= 55, `Expected calm post-failure cooldown before eval, got ${evalTimestamps[0] - pauseTs}ms`);

  const t2FirstPayload = payloads.find((p) => p.taskId === 't2' && p.attempt === 1);
  assert.deepEqual(t2FirstPayload.acceptance, ['Form submits item']);
  assert.equal(t2FirstPayload.completedTasksSummary.length, 1);
  assert.equal(t2FirstPayload.completedTasksSummary[0].id, 't1');
  assert.equal(t2FirstPayload.completedTasksSummary[0].fileDiffs[0].addedLines, 14);

  const doneEv = final.events.find((e) => e.kind === 'mission_done');
  assert.deepEqual(doneEv.data.changedFiles, ['server.js', 'public/app.js']);
  assert.deepEqual(doneEv.data.diffStats, { files: 2, addedLines: 36, removedLines: 2 });
});

test('deterministicEvaluate and PanelEvaluator reject NO_CHANGE coding passes and surface diagnosis context', async () => {
  const noChange = deterministicEvaluate(
    { spec: { kind: 'code' } },
    { status: 'passed', noChange: true, filesChanged: [], checks: [{ name: 'static', pass: true }], errors: [] },
  );
  assert.equal(noChange.resolved, false);

  const alreadyOk = deterministicEvaluate(
    { spec: { kind: 'code' } },
    { status: 'passed', alreadySatisfied: true, filesChanged: [], checks: [{ name: 'static', pass: true }], errors: [] },
  );
  assert.equal(alreadyOk.decision, 'passed');

  let seenPrompt = '';
  const evaluator = new PanelEvaluator({
    async aiComplete({ prompt }) {
      seenPrompt = prompt;
      return { json: { decision: 'retry_with_hint', hint: 'Edit server.js', reason: 'No code edits made' } };
    },
  });
  const res = await evaluator.evaluate({
    mission: { language: 'English', budget: { maxAttemptsPerTask: 2, maxReplans: 2 }, usage: { replans: 0, fingerprints: [] } },
    task: { id: 't1', title: 'Add endpoint', attempts: 1, spec: { goal: 'Add /api/ping', kind: 'code' } },
    result: {
      status: 'failed',
      filesChanged: [],
      fileDiffs: [{ path: 'server.js', action: 'modified', addedLines: 0, removedLines: 0 }],
      diagnosis: { status: 'WARN', summary: 'Route /api/ping missing' },
      checks: [],
      errors: [{ code: 'NO_CODE_CHANGE', message: 'Builder produced no changes' }],
    },
  });
  assert.equal(res.decision, 'retry_with_hint');
  assert.match(seenPrompt, /PROJECT DIAGNOSIS:/);
  assert.match(seenPrompt, /FILE DIFF SUMMARY:/);
});

test('registerPipeline mission_task rejects silent NO_CHANGE, runs orchestrator+diagnose+workingMemory, persists metadata, and sets WAITING_APPROVAL', async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-mission-pipeline-'));
  const cfg = loadConfig();
  cfg.dataDir = path.join(tmpRoot, 'data');
  cfg.projectsDir = path.join(tmpRoot, 'projects');
  cfg.ai.geminiKey = 'test-key';
  const log = createLogger('error');
  const db = openDb(cfg.dataDir);
  const snapshots = new SnapshotStore({ cfg, db, log });
  const projects = new ProjectManager({ cfg, db, log, snapshots });
  const jobs = new JobQueue({ db, log });
  const runner = new BuildRunner({ cfg, log });
  const sandbox = new Sandbox({ runner });
  let project = null;

  t.after(async () => {
    if (project) await runner.stopApp({ projectSlug: project.slug }).catch(() => {});
    db.close();
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  let aiMode = 'no_change';
  const aiCalls = [];
  const ai = {
    status: () => ({ configured: true, gemini: true, primary: 'gemini' }),
    async completeJson({ task, prompt }) {
      aiCalls.push({ task, prompt });
      if (aiMode === 'no_change') {
        return {
          provider: 'mock-gemini',
          model: 'gemini-2.5-flash',
          json: { root_cause: 'Nothing changed', risk: 'low', explanation: 'Looks fine.', files: [] },
        };
      }
      return {
        provider: 'mock-gemini',
        model: 'gemini-2.5-flash',
        json: {
          root_cause: 'Missing /api/ping handler',
          risk: 'low',
          explanation: 'Added /api/ping route in server.js.',
          files: [{
            path: 'server.js',
            content: [
              "import http from 'node:http';",
              "const server = http.createServer((req, res) => {",
              "  if (req.url === '/health') { res.end('ok'); return; }",
              "  if (req.url === '/api/ping') { res.end('pong'); return; }",
              "  res.end('ok');",
              "});",
              "server.listen(Number(process.env.PORT || 8080));",
              "export default server;",
              '',
            ].join('\n'),
          }],
        },
      };
    },
  };

  registerPipeline({
    cfg, db, log, ai, projects, snapshots, jobs,
    github: { configured: () => false },
    releases: {},
    runner,
    sandbox,
  });

  project = await projects.create({ name: 'Ping App', idea: 'Simple node app' });
  const src = projects.sourceDir(project.slug);
  await fs.writeFile(path.join(src, 'package.json'), JSON.stringify({ name: 'ping-app', type: 'module', scripts: { start: 'node server.js', test: 'node --test test.js' } }));
  await fs.writeFile(path.join(src, 'server.js'), "import http from 'node:http';\nconst server = http.createServer((req, res) => { if (req.url === '/health') { res.end('ok'); return; } res.end('ok'); });\nserver.listen(Number(process.env.PORT || 8080));\nexport default server;\n");
  await fs.writeFile(path.join(src, 'test.js'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.ok(true));\n");
  await fs.writeFile(path.join(src, 'README.md'), '# Ping App\n');
  await fs.writeFile(path.join(src, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\nCMD ["node","server.js"]\n');
  await fs.writeFile(path.join(src, '.env.example'), 'PORT=8080\n');
  await projects.saveMetadata(project, 'release-pending.json', { status: 'published', sha: 'abc123' });

  // 1. Empty-change coding task must fail with NO_CODE_CHANGE (not silent pass)
  const j1 = jobs.enqueue({
    type: 'mission_task',
    projectId: project.id,
    payload: {
      missionId: 'm1',
      taskId: 't1',
      projectId: project.id,
      builderMode: 'IMPLEMENT',
      spec: { kind: 'code', title: 'Implement /api/ping', goal: 'Implement /api/ping HTTP route' },
      attempt: 1,
      language: 'English',
    },
  });
  await jobs.kick(j1);
  const done1 = jobs.get(j1.id);
  assert.equal(done1.status, 'done');
  assert.equal(done1.result.status, 'failed');
  assert.equal(done1.result.errors[0].code, 'NO_CODE_CHANGE');

  // 2. DIAGNOSE_AND_FIX task injects diagnosis + prior completed context, computes fileDiffs, and persists metadata
  aiMode = 'apply_fix';
  const j2 = jobs.enqueue({
    type: 'mission_task',
    projectId: project.id,
    payload: {
      missionId: 'm1',
      taskId: 't1',
      projectId: project.id,
      builderMode: 'DIAGNOSE_AND_FIX',
      spec: { kind: 'code', title: 'Implement /api/ping', goal: 'Implement /api/ping HTTP route', acceptance: ['Returns pong on /api/ping'] },
      completedTasksSummary: [{ id: 't0', title: 'Setup package', summary: 'Initialized files', filesChanged: ['package.json'] }],
      previousFailureEvidence: { status: 'failed', errors: [{ code: 'NO_CODE_CHANGE', message: 'Empty patch' }] },
      attempt: 2,
      language: 'English',
    },
  });
  await jobs.kick(j2);
  const done2 = jobs.get(j2.id);
  assert.equal(done2.status, 'done');
  assert.equal(done2.result.status, 'passed');
  assert.deepEqual(done2.result.filesChanged, ['server.js']);
  assert.equal(done2.result.fileDiffs[0].path, 'server.js');
  assert.equal(done2.result.fileDiffs[0].action, 'modified');
  assert.ok(done2.result.fileDiffs[0].addedLines >= 2);
  assert.ok(done2.result.diagnosis);
  assert.ok(done2.result.orchestrator && done2.result.orchestrator.totalCount >= 5);

  const promptSent = aiCalls.at(-1).prompt;
  assert.match(promptSent, /COMPLETED PRIOR STEPS IN THIS MISSION/);
  assert.match(promptSent, /SHARED MULTI-AGENT WORKING MEMORY/);
  assert.match(promptSent, /DETERMINISTIC DIAGNOSIS/);

  const mem = await projects.readMetadata(project, 'agent-working-memory.json', null);
  assert.ok(mem.filesChanged.includes('server.js'));
  const pending = await projects.readMetadata(project, 'release-pending.json', null);
  assert.equal(pending.status, 'needs_republish');
  const sec = await projects.readMetadata(project, 'security.json', null);
  assert.ok(sec && typeof sec.critical === 'number');
  const orchSaved = await projects.readMetadata(project, 'orchestrator-plan.json', null);
  assert.ok(orchSaved && orchSaved.id);

  // 3. Verify mission_task sets valid WAITING_APPROVAL status (never READY)
  const j3 = jobs.enqueue({
    type: 'mission_task',
    projectId: project.id,
    payload: {
      missionId: 'm1',
      taskId: 't_verify',
      projectId: project.id,
      builderMode: 'VERIFY',
      spec: { kind: 'verify', title: 'Final verify', goal: 'Verify app' },
      attempt: 1,
      language: 'English',
    },
  });
  await jobs.kick(j3);
  const updatedProj = projects.get(project.id);
  assert.notEqual(updatedProj.status, 'READY');
  assert.ok(['WAITING_APPROVAL', 'FAILED'].includes(updatedProj.status));
});
