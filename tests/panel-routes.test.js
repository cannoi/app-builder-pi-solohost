import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../src/http.js';
import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import { registerPanelRoutes } from '../src/panel/routes.js';

async function startPanelServer(t, { projectList = [{ id: 'p1', slug: 'p1', name: 'Project One', status: 'ready' }], jobsBusy = false } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-routes-'));
  const db = openDb(dir);
  await fs.mkdir(path.join(dir, 'projects', 'p1'), { recursive: true });
  await fs.writeFile(path.join(dir, 'projects', 'p1', 'package.json'), '{"name":"p1"}', 'utf8');

  const projects = {
    list: () => projectList,
    get: (id) => projectList.find((p) => p.id === id) || null,
    sourceDir: (slug) => path.join(dir, 'projects', slug),
    readMetadata: async () => null,
    chatHistory: async () => [],
  };
  const jobStore = new Map();
  const jobs = {
    isBusy: () => jobsBusy,
    enqueue: ({ type, projectId, payload }) => {
      const id = `job_${jobStore.size + 1}`;
      const j = { id, project_id: projectId, type, status: 'queued', payload, events: [] };
      jobStore.set(id, j);
      return j;
    },
    kick: async (job) => {
      const rec = jobStore.get(job.id);
      rec.status = 'done';
      rec.result = { status: 'passed', checks: [{ name: 'unit', pass: true }], errors: [], summary: 'OK' };
    },
    get: (id) => jobStore.get(id) || null,
    list: () => [...jobStore.values()],
    requestCancel: () => {},
  };
  const ai = {
    status: () => ({
      configured: true,
      primary: 'gemini',
      hub: {
        preferredProvider: 'gemini',
        preferredModels: ['gemini:gemini-2.5-flash'],
        connections: [
          { id: 'c1', provider: 'gemini', status: 'VERIFIED', models: [{ id: 'gemini-2.5-flash', verified: true }] },
          { id: 'c2', provider: 'deepseek', status: 'VERIFIED', models: [{ id: 'deepseek-chat', verified: true }] },
        ],
      },
    }),
    async complete({ task }) {
      if (task === 'PANEL_PLANNING') {
        return {
          json: {
            title: 'Plan HTTP',
            tasks: [{ id: 't1', title: 'High Risk Step', goal: 'Modify schema', risk: 'high', dependsOn: [], acceptance: ['OK'] }],
          },
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        };
      }
      return { text: 'HTTP reply ok', provider: 'gemini', model: 'gemini-2.5-flash' };
    },
  };

  const panel = new PanelService({ cfg: { dataDir: dir }, db, ai, projects, jobs });
  const app = createApp();
  registerPanelRoutes(app, panel);
  const server = http.createServer((req, res) => app.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  t.after(async () => {
    delete process.env.PANEL_MISSIONS;
    await new Promise((r) => server.close(r));
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  return { base: `http://127.0.0.1:${port}`, jobs, panel };
}

test('Panel HTTP routes handle models, settings, workspaces, clear confirm gate, missions lifecycle, 202/409/403/503', async (t) => {
  const { base } = await startPanelServer(t);

  // Models & settings
  const mRes = await fetch(`${base}/api/panel/models?projectKey=p1`).then((r) => r.json());
  assert.equal(mRes.ok, true);
  assert.equal(mRes.models.length, 2);

  await fetch(`${base}/api/panel/workspaces/p1/model`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'specific', ref: 'deepseek:deepseek-chat', probe: false }),
  });

  // Draft save + clear confirm gate
  await fetch(`${base}/api/panel/workspaces/p1/draft`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ draft: 'unsent note', uiState: { activeTab: 'plan' } }),
  });
  const clearDenied = await fetch(`${base}/api/panel/workspaces/p1/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: false }),
  });
  assert.equal(clearDenied.status, 400);

  // Chat & Intake
  const chatRes = await fetch(`${base}/api/panel/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', message: 'Hello coordinator' }),
  }).then((r) => r.json());
  assert.equal(chatRes.ok, true);
  assert.equal(chatRes.projectKey, 'p1');

  const intakeRes = await fetch(`${base}/api/panel/intake`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', text: 'Add analytics chart widget' }),
  }).then((r) => r.json());
  assert.equal(intakeRes.ok, true);

  const upload = new FormData();
  upload.set('projectKey', 'p1');
  upload.set('uiLocale', 'en');
  upload.append('files', new Blob(['Add an analytics chart to the dashboard.'], { type: 'text/plain' }), 'requirements.txt');
  const uploadResponse = await fetch(`${base}/api/panel/intake`, { method: 'POST', body: upload });
  const uploadResult = await uploadResponse.json();
  assert.equal(uploadResponse.status, 200, uploadResult.error);
  assert.equal(uploadResult.intake.files[0].name, 'requirements.txt');

  const malformedUpload = await fetch(`${base}/api/panel/intake`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', files: [{ name: 'bad.txt', size: 1, base64: '!' }] }),
  });
  assert.equal(malformedUpload.status, 400);
  assert.match((await malformedUpload.json()).error, /invalid upload format/i);

  // Create Mission -> 201, Cross-workspace get -> 403, Missing -> 404
  const created = await fetch(`${base}/api/panel/missions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', goal: 'Add chart widget' }),
  });
  assert.equal(created.status, 201);
  const { mission } = await created.json();

  const wrongWs = await fetch(`${base}/api/panel/missions/${mission.id}?projectKey=p_other`);
  assert.equal(wrongWs.status, 403);
  const notFound = await fetch(`${base}/api/panel/missions/mis_does_not_exist`);
  assert.equal(notFound.status, 404);

  // Approve & try next on high-risk -> 409 needsConfirmation
  await fetch(`${base}/api/panel/missions/${mission.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', autoRun: false }),
  });
  const riskWait = await fetch(`${base}/api/panel/missions/${mission.id}/next`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', confirmHighRisk: false }),
  });
  assert.equal(riskWait.status, 409);

  // Confirm high-risk -> passes cleanly
  const riskGo = await fetch(`${base}/api/panel/missions/${mission.id}/next`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', confirmHighRisk: true }),
  }).then((r) => r.json());
  assert.equal(riskGo.ok, true);

  // Kill switch PANEL_MISSIONS=off -> 503 on missions endpoints while chat stays alive
  process.env.PANEL_MISSIONS = 'off';
  const killRes = await fetch(`${base}/api/panel/missions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', goal: 'Blocked mission' }),
  });
  assert.equal(killRes.status, 503);
  const chatStillWorks = await fetch(`${base}/api/panel/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', message: 'Chat still alive' }),
  });
  assert.equal(chatStillWorks.status, 200);
});

test('POST /api/panel/missions/:id/next returns 202 when project job queue is busy', async (t) => {
  const { base } = await startPanelServer(t, { jobsBusy: true });
  const { mission } = await fetch(`${base}/api/panel/missions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectKey: 'p1',
      goal: 'Safe change',
      tasks: [{ id: 't1', title: 'Low risk step', goal: 'Add helper', risk: 'low', dependsOn: [], acceptance: ['OK'] }],
    }),
  }).then((r) => r.json());

  await fetch(`${base}/api/panel/missions/${mission.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', autoRun: false }),
  });

  const next = await fetch(`${base}/api/panel/missions/${mission.id}/next`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1' }),
  });
  assert.equal(next.status, 202);
  const body = await next.json();
  assert.equal(body.waiting, true);
  assert.equal(body.busy, true);
});

test('Panel Chat makePlan creates Mission in user language and edited intake brief overrides intake goal', async (t) => {
  const { base } = await startPanelServer(t);

  // 1. Chat with makePlan: true creates Mission in Vietnamese + returns __START_MISSION__ option
  const planChat = await fetch(`${base}/api/panel/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectKey: 'p1',
      message: 'Tạo trang giỏ hàng và thanh toán đơn giản',
      uiLocale: 'vi',
      makePlan: true,
    }),
  }).then((r) => r.json());
  assert.equal(planChat.ok, true);
  assert.ok(planChat.mission?.id);
  assert.equal(planChat.mission.status, 'awaiting_approval');
  assert.ok(Array.isArray(planChat.options) && planChat.options.some((o) => o.value === '__START_MISSION__'));
  assert.ok(Array.isArray(planChat.actions) && planChat.actions.some((a) => a.action === 'open_tab' && a.value === 'plan'));

  // 2. Intake brief edits supplied directly to POST /api/panel/missions override intake.brief
  const intakeRes = await fetch(`${base}/api/panel/intake`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectKey: 'p1', text: 'Initial intake spec' }),
  }).then((r) => r.json());
  const intakeId = intakeRes.intake.id;

  const misRes = await fetch(`${base}/api/panel/missions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      projectKey: 'p1',
      intakeId,
      brief: { goal: 'Edited goal directly in UI' },
      goal: 'Edited goal directly in UI',
      uiLocale: 'en',
    }),
  }).then((r) => r.json());
  assert.equal(misRes.ok, true);
  assert.equal(misRes.mission.brief.goal, 'Edited goal directly in UI');
});

