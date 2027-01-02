import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  healthCheckPy,
  validateWorkflowPy,
  planMissionWavesPy,
  scheduleNextPy,
  propagateFailurePy,
  replanWorkflowPy,
  verifyTaskEvidencePy,
  verifyWorkflowCompletionPy,
  saveWorkflowCheckpointPy,
  loadWorkflowCheckpointPy,
  prepareResumeWorkflowPy,
  validateRootCausePy,
  shutdownPythonWorkflowWorker,
} from '../src/workflow/python-bridge.js';
import {
  runModelAgnosticAgentSession,
  runNativeAgentSession,
} from '../src/agent/execute-bridge.js';
import { runAgentEdit } from '../src/agent/agent-create.js';
import { MissionStore } from '../src/panel/missions.js';
import { openDb } from '../src/storage/db.js';
import { PanelDispatcher } from '../src/panel/dispatcher.js';
import { PanelEvaluator } from '../src/panel/evaluator.js';
import { PanelPlanner } from '../src/panel/planner.js';

async function makeTmp(prefix = 'py-wf-test-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function makeFakeProjects(rootDir, project) {
  return {
    get(id) {
      return id === project.id ? project : null;
    },
    projectDir(p) {
      return path.join(rootDir, 'meta', p.slug);
    },
    projectRoot(slug) {
      return path.join(rootDir, 'workspaces', slug);
    },
    sourceDir(slug) {
      return path.join(rootDir, 'workspaces', slug, 'source');
    },
    async sourceFiles(p) {
      const sdir = this.sourceDir(p.slug);
      try {
        const entries = await fs.readdir(sdir, { recursive: true });
        return entries.map((e) => String(e).replace(/\\/g, '/'));
      } catch {
        return [];
      }
    },
    readMetadata: async () => null,
  };
}

function makeMockJobs(handler) {
  const storeMap = new Map();
  let busy = false;
  return {
    setBusy(v) { busy = v; },
    isBusy: () => busy,
    maxParallelFor: () => 3,
    countActiveForProject: () => [...storeMap.values()].filter((j) => j.status === 'running').length,
    enqueue: ({ type, projectId, payload }) => {
      const id = `job_${storeMap.size + 1}`;
      const j = { id, project_id: projectId, type, status: 'queued', payload, events: [], result: null, error: null };
      storeMap.set(id, j);
      return j;
    },
    kick: async (job) => {
      const rec = storeMap.get(job.id);
      rec.status = 'running';
      rec.events.push({ stage: 'step', status: 'running', message: 'Executing builder task' });
      try {
        const result = await handler(rec, rec.payload);
        if (rec.status !== 'cancelled') {
          rec.status = result?.status === 'failed' ? 'failed' : 'done';
          rec.result = result;
          rec.events.push({ stage: 'verify', status: rec.status === 'done' ? 'ok' : 'failed', message: result?.summary || 'done' });
        }
      } catch (err) {
        rec.status = 'failed';
        rec.error = err.message;
      }
    },
    get: (id) => storeMap.get(id) || null,
    requestCancel: (id) => {
      const rec = storeMap.get(id);
      if (rec) rec.status = 'cancelled';
    },
  };
}

test('Python Workflow Bridge: health check, contract validation, cycles, and clean worker shutdown', async () => {
  const health = await healthCheckPy();
  assert.equal(health.ok, true);
  assert.equal(health.schema_version, '1.0');
  assert.match(String(health.python || ''), /^3\./);

  const cycleCheck = await validateWorkflowPy({
    workflow_id: 'wf_cycle',
    tasks: [
      { task_id: 't1', objective: 'A', action: 'edit', dependencies: ['t2'], verification_criteria: ['ok'] },
      { task_id: 't2', objective: 'B', action: 'edit', dependencies: ['t1'], verification_criteria: ['ok'] },
    ],
  });
  assert.equal(cycleCheck.ok, false);
  assert.ok(cycleCheck.cycles.length > 0);

  const missingDep = await validateWorkflowPy({
    workflow_id: 'wf_missing_dep',
    tasks: [
      { task_id: 't1', objective: 'A', action: 'edit', dependencies: ['ghost_task'], verification_criteria: ['ok'] },
    ],
  });
  assert.equal(missingDep.ok, false);
  assert.ok(missingDep.invalid_dependencies.length > 0);

  shutdownPythonWorkflowWorker();
});

test('Root-Cause Validator & Evidence Gate prevent shallow edits and fake DONE statuses', async () => {
  const badDiagnosis = await validateRootCausePy({
    system_structure: 'express',
    affected_files: [],
    root_cause: '',
  });
  assert.equal(badDiagnosis.ok, false);
  assert.ok(badDiagnosis.missing_steps.includes('root_cause_hypothesis'));

  const goodDiagnosis = await validateRootCausePy({
    project_structure: 'Node Express backend + HTML/JS UI',
    entrypoints: ['src/server.js', 'public/app.js'],
    execution_flow: ['POST /api/notes -> src/server.js handler -> JSON store'],
    affected_files: ['src/server.js'],
    root_cause_hypothesis: 'Missing body validation returns 500 on empty title',
    minimal_fix_plan: 'Validate title in POST /api/notes and return 400 JSON error',
    verification_criteria: ['POST /api/notes with empty title returns HTTP 400'],
    approval: true,
  }, { requireApproval: true });
  assert.equal(goodDiagnosis.ok, true);

  // Zero files modified -> NOT_DONE
  const emptyEdit = await verifyTaskEvidencePy(
    { task_id: 't_fix', action: 'fix', objective: 'Fix API', verification_criteria: ['API returns 400'] },
    { status: 'passed', filesChanged: [], checks: [] },
  );
  assert.equal(emptyEdit.status, 'NOT_DONE');
  assert.equal(emptyEdit.verified, false);

  // Changed files with unverified flag -> NOT_TESTED
  const unverifiedEdit = await verifyTaskEvidencePy(
    { task_id: 't_fix', action: 'fix', objective: 'Fix API', verification_criteria: ['API returns 400'] },
    { status: 'passed', filesChanged: ['src/server.js'], checks: [], unverified: true },
  );
  assert.equal(unverifiedEdit.status, 'NOT_TESTED');
  assert.equal(unverifiedEdit.verified, false);

  // Workflow completion gate rejects DONE when final verify is missing/unverified
  const workflowGate = await verifyWorkflowCompletionPy({
    workflow_id: 'wf_no_fake_done',
    tasks: [
      {
        task_id: 't1',
        action: 'edit',
        objective: 'Update API',
        status: 'DONE',
        verification_criteria: ['Passes syntax'],
        evidence: { verified: false, unverified: true, files_changed: ['src/server.js'], checks_passed: [] },
      },
    ],
  });
  assert.equal(workflowGate.status, 'NOT_TESTED');
  assert.equal(workflowGate.ok, false);
});

test('DAG Parallel Waves enforce max_concurrency, write/read conflicts, and cascade failure blocking', async () => {
  const plan = await planMissionWavesPy({
    workflow_id: 'wf_parallel',
    max_concurrency: 2,
    tasks: [
      { task_id: 't_ui', action: 'edit', objective: 'UI styles', writes: ['public/styles.css'], verification_criteria: ['CSS ok'] },
      { task_id: 't_api', action: 'edit', objective: 'API handler', writes: ['src/server.js'], reads: ['src/db.js'], verification_criteria: ['API ok'] },
      { task_id: 't_extra', action: 'edit', objective: 'Conflict with API write', reads: ['src/server.js'], writes: ['public/app.js'], verification_criteria: ['App ok'] },
      { task_id: 't_docs', action: 'edit', objective: 'README', writes: ['README.md'], verification_criteria: ['Docs ok'] },
      { task_id: 't_verify', action: 'verify', objective: 'Run checks', dependencies: ['t_ui', 't_api', 't_extra', 't_docs'], verification_criteria: ['All pass'] },
    ],
  }, { maxConcurrency: 2 });

  assert.equal(plan.ok, true);
  assert.ok(plan.waves[0].includes('t_ui'));
  assert.ok(plan.waves[0].includes('t_api'));
  assert.equal(plan.waves[0].length, 2);
  assert.equal(plan.waves[0].includes('t_extra'), false);

  // Failure on t_api cascade-blocks t_api_test while unrelated t_docs stays runnable
  const prop = await propagateFailurePy({
    workflow_id: 'wf_cascade',
    tasks: [
      { task_id: 't_api', action: 'edit', objective: 'API fix', status: 'FAILED', verification_criteria: ['API ok'] },
      { task_id: 't_api_test', action: 'verify', objective: 'Verify API', dependencies: ['t_api'], status: 'NOT_DONE', verification_criteria: ['HTTP 200'] },
      { task_id: 't_docs', action: 'edit', objective: 'Independent doc update', dependencies: [], status: 'NOT_DONE', verification_criteria: ['Docs ok'] },
    ],
  });
  assert.equal(prop.ok, true);
  assert.deepEqual(prop.cascade_blocked_ids, ['t_api_test']);
  const byId = Object.fromEntries(prop.workflow.tasks.map((t) => [t.task_id, t]));
  assert.equal(byId.t_api_test.status, 'BLOCKED');
  assert.equal(byId.t_docs.status, 'NOT_DONE');
});

test('Checkpoint isolation, crash recovery, Replan preservation, and Gemini <-> DeepSeek model switch handoff', async () => {
  const ckptDir = await makeTmp('wf-ckpt-');
  const missionState = {
    workflow_id: 'mission_switch_1',
    project_id: 'proj_alpha',
    goal: 'Upgrade Flashcards app with spaced repetition',
    current_model: { provider: 'gemini', model: 'gemini-2.5-flash', locked: true },
    tasks: [
      {
        task_id: 't1_schema',
        action: 'edit',
        objective: 'Add review_due column',
        status: 'DONE',
        writes: ['src/db.js'],
        verification_criteria: ['Syntax ok'],
        evidence: { verified: true, checks_passed: ['node_check'], files_changed: ['src/db.js'] },
      },
      {
        task_id: 't2_ui',
        action: 'edit',
        objective: 'Render due counter in UI',
        dependencies: ['t1_schema'],
        status: 'NOT_DONE',
        writes: ['public/app.js'],
        verification_criteria: ['UI counter works'],
      },
    ],
  };

  const saved = await saveWorkflowCheckpointPy(ckptDir, missionState, {
    context: { rootCause: 'Need due timestamps per card' },
  });
  assert.equal(saved.ok, true);

  // Project isolation blocks cross-project contamination
  const wrongProj = await loadWorkflowCheckpointPy(ckptDir, 'mission_switch_1', { expectedProjectId: 'proj_beta' });
  assert.equal(wrongProj.ok, false);
  assert.equal(wrongProj.error, 'PROJECT_ISOLATION_MISMATCH');

  const loaded = await loadWorkflowCheckpointPy(ckptDir, 'mission_switch_1', { expectedProjectId: 'proj_alpha' });
  assert.equal(loaded.ok, true);

  // Model switch: Gemini -> DeepSeek preserves DONE t1_schema and yields compact handoff
  const resumed = await prepareResumeWorkflowPy(loaded.checkpoint, {
    newModel: { provider: 'deepseek', model: 'deepseek-chat', locked: true },
  });
  assert.equal(resumed.ok, true);
  assert.equal(resumed.model_switched, true);
  assert.deepEqual(resumed.skip_done_ids, ['t1_schema']);
  assert.ok(resumed.resume_candidate_ids.includes('t2_ui'));
  assert.equal(resumed.workflow.current_model.provider, 'deepseek');

  // Replan preserves already-DONE task & validates new DAG
  const replanned = await replanWorkflowPy(loaded.checkpoint, [
    { task_id: 't2_ui_v2', action: 'fix', objective: 'Render safe due badge', dependencies: ['t1_schema'], writes: ['public/app.js'], verification_criteria: ['Badge renders'] },
  ]);
  assert.equal(replanned.ok, true);
  assert.deepEqual(replanned.preserved_done_ids, ['t1_schema']);
});

test('Model-Agnostic Tool Adapter supports Non-Native Tool-Calling / Weak models without switching locked models', async () => {
  const dir = await makeTmp('non-native-agent-');
  await fs.writeFile(path.join(dir, 'index.js'), 'export const msg = "old";\n', 'utf8');

  let nativeAttempted = false;
  let calls = 0;
  let seenRequireTools = [];
  const lockedModel = { provider: 'openai_compat', model: 'local-gemma-no-tools', locked: true };

  // Simulates a strict provider that throws MODEL_TOOL_CALLING_UNSUPPORTED when native tools are requested,
  // but answers clean JSON toolCalls envelope when tools are omitted on the SAME locked model.
  const aiProxy = {
    hub: {
      state: () => ({
        lockPreferredModel: true,
        preferredModel: 'openai_compat:local-gemma-no-tools',
        preferredModels: ['openai_compat:local-gemma-no-tools'],
      }),
    },
    async complete(req = {}) {
      calls += 1;
      seenRequireTools.push(Boolean(req.requireTools));
      if (req.requireTools || (Array.isArray(req.tools) && req.tools.length > 0)) {
        nativeAttempted = true;
        throw Object.assign(new Error('Provider does not support native tool calling'), {
          code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
          model: lockedModel.model,
        });
      }
      return {
        provider: lockedModel.provider,
        model: lockedModel.model,
        text: JSON.stringify({
          toolCalls: [
            {
              name: 'write_file',
              args: { path: 'index.js', content: 'export const msg = "upgraded-via-adapter";\n', overwrite: true },
            },
            {
              name: 'finish',
              args: { summary: 'Updated index.js using unified JSON tool adapter.' },
            },
          ],
        }),
      };
    },
  };

  const sessionRes = await runNativeAgentSession({
    ai: aiProxy,
    sourceDir: dir,
    prompt: 'Update index.js msg to upgraded-via-adapter',
    allowWrite: true,
    allowExec: false,
    allowNonNativeFallback: true,
    lockModel: lockedModel.model,
    allowModelEscalation: false,
  });

  assert.equal(nativeAttempted, true);
  assert.equal(sessionRes.ok, true);
  assert.equal(sessionRes.nonNativeAdapterUsed, true);
  assert.equal(sessionRes.protocol, 'json_envelope_adapter');
  assert.deepEqual(seenRequireTools, [true, false]);
  const updated = await fs.readFile(path.join(dir, 'index.js'), 'utf8');
  assert.match(updated, /upgraded-via-adapter/);

  // Verify runAgentEdit also succeeds cleanly with non-native fallback on same locked model
  await fs.writeFile(path.join(dir, 'notes.txt'), 'before\n', 'utf8');
  const editRes = await runAgentEdit({
    ai: {
      hub: aiProxy.hub,
      async complete(req = {}) {
        if (req.requireTools || (Array.isArray(req.tools) && req.tools.length > 0)) {
          throw Object.assign(new Error('No native tools'), { code: 'MODEL_TOOL_CALLING_UNSUPPORTED' });
        }
        return {
          provider: lockedModel.provider,
          model: lockedModel.model,
          text: JSON.stringify({
            toolCalls: [
              { name: 'write_file', args: { path: 'notes.txt', content: 'after\n', overwrite: true } },
              { name: 'finish', args: { summary: 'Edited notes.txt cleanly' } },
            ],
          }),
        };
      },
    },
    project: { id: 'p_non_native', name: 'Test App' },
    sourceDir: dir,
    feedback: 'Update notes.txt cleanly',
    lockModel: true,
    allowModelEscalation: false,
  });
  assert.equal(editRes.ok, true);
  assert.equal(await fs.readFile(path.join(dir, 'notes.txt'), 'utf8'), 'after\n');

  // Verify runModelAgnosticAgentSession direct call
  const directDir = await makeTmp('non-native-direct-');
  const directRes = await runModelAgnosticAgentSession({
    ai: {
      hub: aiProxy.hub,
      async complete(req = {}) {
        if (req.requireTools || (Array.isArray(req.tools) && req.tools.length > 0)) {
          return { provider: 'openai_compat', model: 'weak-text-model', text: 'I cannot call native tools.' };
        }
        return {
          provider: 'openai_compat',
          model: 'weak-text-model',
          text: '=== FILE: hello.txt ===\n```txt\nhi unified\n```',
        };
      },
    },
    sourceDir: directDir,
    prompt: 'Create hello.txt',
    allowWrite: true,
    allowExec: false,
  });
  assert.equal(directRes.ok, true);
  assert.equal(directRes.nonNativeAdapterUsed, true);
  assert.equal((await fs.readFile(path.join(directDir, 'hello.txt'), 'utf8')).trim(), 'hi unified');
  assert.ok(calls >= 2);
});

test('PanelDispatcher end-to-end Create -> Pause -> Switch Model -> Resume -> Verified Completion & Anti-Fake-DONE Gate', async (t) => {
  const rootDir = await makeTmp('panel-py-wf-');
  const project = { id: 'p_demo', slug: 'demo-app', name: 'Demo App' };
  await fs.mkdir(path.join(rootDir, 'workspaces', 'demo-app', 'source'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'meta', 'demo-app'), { recursive: true });

  const db = openDb(rootDir);
  t.after(async () => {
    db.close();
    shutdownPythonWorkflowWorker();
    await fs.rm(rootDir, { recursive: true, force: true });
  });
  const store = new MissionStore(db);
  const projects = makeFakeProjects(rootDir, project);
  const evaluator = new PanelEvaluator({});
  const planner = new PanelPlanner({});

  let executed = [];
  const jobs = makeMockJobs(async (_job, payload) => {
    const tid = payload.taskId;
    executed.push(tid);
    if (tid === 't1_build') {
      return {
        status: 'passed',
        summary: 'Created backend endpoint cleanly',
        filesChanged: ['src/server.js'],
        checks: [{ name: 'syntax_check', pass: true }],
      };
    }
    return {
      status: 'passed',
      summary: 'Verified endpoint and UI flow',
      filesChanged: [],
      checks: [{ name: 'e2e_smoke', pass: true }],
    };
  });

  const dispatcher = new PanelDispatcher({
    store,
    planner,
    evaluator,
    projects,
    jobs,
    pollIntervalMs: 10,
    interTaskDelayMs: 0,
    postFailurePauseMs: 0,
  });

  const mission = store.createMission({
    projectId: project.id,
    title: 'Create Demo App',
    goal: 'Create backend and verify',
    language: 'English',
    panelModel: { provider: 'gemini', model: 'gemini-2.5-flash', locked: true },
    tasks: [
      {
        id: 't1_build',
        title: 'Create backend',
        kind: 'code',
        spec: { goal: 'Write src/server.js', kind: 'code', writes: ['src/server.js'], acceptance: ['Syntax passes'] },
        dependsOn: [],
        risk: 'low',
      },
      {
        id: 't2_verify',
        title: 'Verify app',
        kind: 'verify',
        spec: { goal: 'Verify backend', kind: 'verify', acceptance: ['E2E smoke passes'] },
        dependsOn: ['t1_build'],
        risk: 'low',
      },
    ],
  });

  await dispatcher.approve(mission.id, {
    expectedProjectKey: project.id,
    autoRun: false,
    approvedByUser: true,
    planHash: mission.planHash,
  });

  // Execute t1_build under Gemini
  const step1 = await dispatcher.runNextTask(mission.id, { expectedProjectKey: project.id, autoLoop: false });
  assert.equal(step1.ok, true);
  assert.equal(step1.taskId, 't1_build');

  // Pause and verify checkpoint was saved
  await dispatcher.pause(mission.id, { expectedProjectKey: project.id });
  const ckptDir = path.join(projects.projectDir(project), 'metadata', 'wf-checkpoints');
  const loadedCkpt = await loadWorkflowCheckpointPy(ckptDir, mission.id, { expectedProjectId: project.id });
  assert.equal(loadedCkpt.ok, true);
  assert.equal(loadedCkpt.checkpoint.workflow.tasks.find((t) => t.task_id === 't1_build').status, 'DONE');

  // Switch model mid-mission to DeepSeek and Resume (must skip t1_build and run t2_verify)
  store.updateMission(mission.id, { panelModel: { provider: 'deepseek', model: 'deepseek-chat', locked: true } });
  const resumed = await dispatcher.resume(mission.id, { expectedProjectKey: project.id, autoRun: false });
  assert.ok(resumed.brief?.handoffDigest);
  assert.equal(resumed.brief.handoffDigest.skip_done_ids.includes('t1_build'), true);

  const step2 = await dispatcher.runNextTask(mission.id, { expectedProjectKey: project.id, autoLoop: false });
  assert.equal(step2.ok, true);
  assert.equal(step2.taskId, 't2_verify');
  assert.equal(step2.finished, true);
  assert.equal(step2.mission.status, 'done');
  assert.deepEqual(executed, ['t1_build', 't2_verify']);
  assert.equal(step2.mission.acceptance?.pythonWorkflowVerdict?.status, 'DONE');

  // Verify Anti-Fake-DONE gate blocks unverified mission completion inside PanelDispatcher
  const mUnverified = store.createMission({
    projectId: project.id,
    title: 'Unverified Fix Mission',
    goal: 'Edit without checks',
    language: 'English',
    tasks: [
      {
        id: 't_edit_only',
        title: 'Edit index.html',
        kind: 'code',
        spec: { goal: 'Edit HTML', kind: 'code', writes: ['public/index.html'], acceptance: ['Renders'] },
        dependsOn: [],
        risk: 'low',
      },
    ],
  });
  const jobsUnverified = makeMockJobs(async () => ({
    status: 'passed',
    summary: 'Edited HTML without running tests',
    filesChanged: ['public/index.html'],
    checks: [],
    unverified: true,
  }));
  const dispUnverified = new PanelDispatcher({
    store,
    planner,
    evaluator,
    projects,
    jobs: jobsUnverified,
    pollIntervalMs: 10,
    interTaskDelayMs: 0,
    postFailurePauseMs: 0,
  });
  await dispUnverified.approve(mUnverified.id, {
    expectedProjectKey: project.id,
    autoRun: false,
    approvedByUser: true,
    planHash: mUnverified.planHash,
  });
  const unvStep = await dispUnverified.runNextTask(mUnverified.id, { expectedProjectKey: project.id, autoLoop: false });
  assert.equal(unvStep.finished, true);
  assert.equal(unvStep.mission.status, 'completed_unverified');
  assert.equal(unvStep.mission.acceptance?.pythonWorkflowVerdict?.status, 'NOT_TESTED');
});
