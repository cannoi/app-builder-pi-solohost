import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/http.js';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import { registerPanelRoutes } from '../src/panel/routes.js';
import {
  computePlanHash,
  buildTaskContract,
  validateTaskContract,
  validateBuilderResponse,
} from '../src/agent/task-contract.js';
import {
  assembleFromMission,
  persistUptc,
  restoreUptc,
} from '../src/agent/uptc.js';

function createMockJobs() {
  const map = new Map();
  return {
    isBusy: () => false,
    enqueue: ({ type, projectId, payload }) => {
      const id = `job_${map.size + 1}`;
      const j = { id, project_id: projectId, type, status: 'queued', payload, events: [] };
      map.set(id, j);
      return j;
    },
    kick: async (job) => {
      const rec = map.get(job.id);
      rec.status = 'done';
      rec.result = { status: 'passed', summary: 'ok', filesChanged: ['server.js'], checks: [{ name: 'static', pass: true }], errors: [] };
    },
    get: (id) => map.get(id) || null,
    list: () => [...map.values()],
  };
}

test('P0 manual approval gate: draft default, planHash validation, editPlan clears approval, legacy autonomy migration', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p0-gate-'));
  const db = openDb(dir);

  // Seed legacy pre-v1.17 settings and workspace autonomy before PanelMemory initializes
  db.setSetting('panelSettings', { defaultModelMode: 'auto', autonomyLevel: 'auto', fallbackAuto: true });
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO panel_workspaces(project_key,project_id,project_name,status,model_mode,model_ref,fallback_auto,autonomy_level,draft,ui_state,rolling_summary,digest,badges,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    'p1', 'p1', 'Proj One', 'active', 'auto', '', 1, 'balanced', '', '{}', '', null, '{}', now, now,
  );

  await fs.mkdir(path.join(dir, 'projects', 'p1'), { recursive: true });
  await fs.writeFile(path.join(dir, 'projects', 'p1', 'package.json'), '{"name":"p1"}', 'utf8');

  const projects = {
    list: () => [{ id: 'p1', slug: 'p1', name: 'Proj One', status: 'ready' }],
    get: (id) => (id === 'p1' ? { id: 'p1', slug: 'p1', name: 'Proj One', status: 'ready' } : null),
    sourceDir: (s) => path.join(dir, 'projects', s),
    projectDir: (p) => path.join(dir, 'meta', typeof p === 'string' ? p : p.slug),
    readMetadata: async () => null,
    saveMetadata: async () => {},
  };
  const ai = { status: () => ({ configured: false }) };

  const panel = new PanelService({ cfg: { dataDir: dir }, db, ai, projects, jobs: createMockJobs() });
  const app = createApp();
  registerPanelRoutes(app, panel);
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    await new Promise((r) => server.close(r));
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  // 1. Legacy balanced/auto migrated cleanly to ask with notice
  assert.equal(panel.memory.getGlobalSettings().autonomyLevel, 'ask');
  assert.equal(panel.memory.getGlobalSettings().autonomyMigratedFrom, 'auto');
  assert.ok(panel.memory.getGlobalSettings().autonomyMigratedNotice);
  assert.equal(panel.memory.getWorkspace('p1').autonomyLevel, 'ask');
  assert.equal(panel.memory.getSetting('autonomyMigratedV117', false), true);

  // 2. New Mission starts in 'draft' with computed planHash and NO auto-approval
  const createRes = await fetch(`${base}/api/panel/missions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectKey: 'p1',
      goal: 'Add dark mode',
      tasks: [{
        id: 't1',
        title: 'Update styles',
        goal: 'Update styles cleanly',
        kind: 'code',
        scope: { allowedPaths: ['public/style.css'], forbiddenPaths: ['.env*'] },
        acceptance: ['Toggle works'],
      }],
    }),
  }).then((r) => r.json());
  assert.equal(createRes.ok, true);
  assert.equal(createRes.mission.status, 'draft');
  assert.ok(createRes.mission.planHash);

  const mid = createRes.mission.id;
  const origHash = createRes.mission.planHash;

  // 3. Running next before approval must be blocked (400 APPROVAL_REQUIRED)
  const runBeforeApprove = await fetch(`${base}/api/panel/missions/${mid}/next`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1' }),
  });
  assert.equal(runBeforeApprove.status, 400);

  // 4. Approve without approvedByUser -> 400 PLAN_NOT_APPROVED
  const noFlag = await fetch(`${base}/api/panel/missions/${mid}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', planHash: origHash }),
  });
  assert.equal(noFlag.status, 400);
  assert.equal((await noFlag.json()).code, 'PLAN_NOT_APPROVED');

  // 5. Approve without planHash -> 400 PLAN_HASH_MISSING
  const noHash = await fetch(`${base}/api/panel/missions/${mid}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', approvedByUser: true }),
  });
  assert.equal(noHash.status, 400);
  assert.equal((await noHash.json()).code, 'PLAN_HASH_MISSING');

  // 6. Approve with wrong planHash -> 409 PLAN_HASH_MISMATCH
  const badHash = await fetch(`${base}/api/panel/missions/${mid}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', approvedByUser: true, planHash: '0000deadbeef0000' }),
  });
  assert.equal(badHash.status, 409);
  assert.equal((await badHash.json()).code, 'PLAN_HASH_MISMATCH');

  // 7. Approve with matching planHash + approvedByUser: true succeeds (200)
  const okApprove = await fetch(`${base}/api/panel/missions/${mid}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', approvedByUser: true, planHash: origHash, autoRun: false }),
  });
  assert.equal(okApprove.status, 200);
  const approvedMission = (await okApprove.json()).mission;
  assert.equal(approvedMission.status, 'approved');
  assert.equal(approvedMission.approval.approvedByUser, true);
  assert.equal(approvedMission.approval.planHash, origHash);

  // 8. Editing plan clears prior approval, updates planHash, and returns status to 'draft'
  const edited = await panel.dispatcher.editPlan(mid, {
    expectedProjectKey: 'p1',
    action: { type: 'rename', taskId: 't1', title: 'Update light and dark theme' },
  });
  assert.equal(edited.status, 'draft');
  assert.equal(edited.approval, null);
  assert.notEqual(edited.planHash, origHash);

  await assert.rejects(
    () => panel.dispatcher.runNextTask(mid, { expectedProjectKey: 'p1' }),
    (err) => err.code === 'APPROVAL_REQUIRED' || err.code === 'PLAN_NOT_APPROVED',
  );
});

test('Phase 1-2 UPTC, planHash sensitivity, deny-by-default TaskContract, and restart restore isolation', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-uptc-'));
  const metaStore = new Map();
  const projects = {
    async saveMetadata(proj, name, data) { metaStore.set(`${proj.id}:${name}`, JSON.parse(JSON.stringify(data))); },
    async readMetadata(proj, name, fb = null) { return metaStore.get(`${proj.id}:${name}`) ?? fb; },
  };
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });

  // planHash sensitivity across scope, dependencies, and acceptance
  const baseTasks = [{ id: 't1', title: 'Step 1', goal: 'Edit', kind: 'code', scope: { allowedPaths: ['a.js'] }, acceptance: ['pass'], dependsOn: [] }];
  const h1 = computePlanHash({ title: 'M', goal: 'G', planVersion: 1, tasks: baseTasks });
  const h2 = computePlanHash({ title: 'M', goal: 'G', planVersion: 1, tasks: [{ ...baseTasks[0], scope: { allowedPaths: ['b.js'] } }] });
  const h3 = computePlanHash({ title: 'M', goal: 'G', planVersion: 1, tasks: [{ ...baseTasks[0], acceptance: ['other check'] }] });
  assert.notEqual(h1, h2);
  assert.notEqual(h1, h3);

  // Deny-by-default on empty allowedPaths for code task
  const badContract = buildTaskContract({
    mission: { id: 'm1', projectId: 'p1', title: 'M', goal: 'G', tasks: [] },
    task: { id: 't1', title: 'Code step', spec: { kind: 'code', goal: 'Edit code', scope: { allowedPaths: [] }, acceptance: ['Pass'] } },
  });
  assert.equal(validateTaskContract(badContract).ok, false);

  // Builder response schema validation
  assert.equal(validateBuilderResponse({ status: 'invalid_state' }).ok, false);
  const validResp = validateBuilderResponse({ status: 'passed', summary: 'Edited', filesChanged: ['a.js'], checks: [] });
  assert.equal(validResp.ok, true);

  // UPTC persist & restore + workspace isolation check
  const mission = { id: 'm_u1', projectId: 'p1', title: 'M', goal: 'G', planVersion: 1, brief: { decisions: ['Use SQLite'] }, tasks: baseTasks };
  const assembled = assembleFromMission({ mission, task: baseTasks[0], jobId: 'job_99' });
  assert.equal(assembled.validation.ok, true);
  await persistUptc(projects, { id: 'p1' }, { mission, task: baseTasks[0], jobId: 'job_99', ctx: assembled.ctx, contract: assembled.contract });

  const restoredSame = await restoreUptc(projects, { id: 'p1' }, { expectedMissionId: 'm_u1' });
  assert.equal(restoredSame.missionId, 'm_u1');
  assert.deepEqual(restoredSame.technicalDecisions, ['Use SQLite']);

  // Wrong project cannot restore p1 snapshot
  await metaStore.set('p2:uptc-mission-context.json', metaStore.get('p1:uptc-mission-context.json'));
  const restoredCross = await restoreUptc(projects, { id: 'p2' });
  assert.equal(restoredCross, null);
});
