import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFile(path.join(ROOT, rel), 'utf8');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
    s.on('error', reject);
  });
}

test('E2E: approved Panel mission from the General workspace creates a real project from a template and continues to the next step', { timeout: 120000 }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-e2e-'));
  const port = await freePort();
  for (const d of ['data', 'ws', 'projects']) await fs.mkdir(path.join(tmp, d), { recursive: true });
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: ROOT,
    env: { ...process.env, GEMINI_API_KEY: '', DEEPSEEK_API_KEY: '', OPENAI_API_KEY: '', AI_API_KEY: '', npm_config_offline: 'true', PORT: String(port), BIND: '127.0.0.1', DATA_DIR: path.join(tmp, 'data'), WORKSPACE_DIR: path.join(tmp, 'ws'), PROJECTS_DIR: path.join(tmp, 'projects'), PANEL_MISSIONS: 'on' },
    stdio: 'ignore',
  });
  const B = `http://127.0.0.1:${port}`;
  const j = async (url, body) => (await fetch(B + url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)).json();
  try {
    for (let i = 0; i < 60; i++) { try { if ((await fetch(B + '/health')).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 300)); }
    // 1) DISCOVERY: a first message (even with makePlan) must NOT create a mission in the General workspace.
    await j('/api/panel/chat', { message: 'Tạo app quản lý bệnh viện thú cưng', projectKey: '_general', makePlan: true, context: { projectKey: '_general', projectName: 'New app' } });
    let list = await j('/api/panel/missions?projectKey=_general');
    assert.equal((list.missions || []).length, 0, 'no mission before the user confirms');
    // 2) CONFIRMED: only an explicit confirmation creates the plan.
    await j('/api/panel/chat', { message: 'Tôi xác nhận. Hãy lập kế hoạch.', projectKey: '_general', makePlan: true, context: { projectKey: '_general', projectName: 'New app', confirmNewApp: true } });
    list = await j('/api/panel/missions?projectKey=_general');
    assert.ok((list.missions || []).length >= 1, 'mission is created after confirmation');
    // 3) Build from an explicit mission (deterministic tasks) with the placeholder name that the old UI used to send.
    const created = await j('/api/panel/missions', {
      projectKey: '_general', title: 'Pet clinic', goal: 'Tạo app quản lý bệnh viện thú cưng',
      brief: { preferTemplate: true, projectName: 'New app' },
      tasks: [
        { id: 't1', title: 'Create the app', spec: { kind: 'code', goal: 'Create the habit tracker app' }, risk: 'low' },
        { id: 't2', title: 'Verify the app', depends_on: ['t1'], spec: { kind: 'verify', goal: 'Verify the app runs' }, risk: 'low' },
      ],
    });
    const id = created.mission.id;
    await j(`/api/panel/missions/${id}/approve`, { projectKey: '_general', autoRun: true, approvedByUser: true, planHash: created.mission.planHash });
    let m;
    for (let i = 0; i < 80; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const d = await j(`/api/panel/missions/${id}`);
      m = d.mission || d;
      if (['done', 'failed', 'paused'].includes(m.status)) break;
    }
    assert.equal(m.status, 'done', `mission status ${m.status}`);
    assert.notEqual(m.projectId, '_general', 'workspace must be attached to the created project');
    assert.deepEqual(m.tasks.map((x) => x.status), ['passed', 'passed'], 'step 2 must continue after step 1 created the project');
    const t = m.tasks[0];
        assert.ok(t.result.filesChanged.includes('src/server.js'));
    const allProjects = await j('/api/projects');
    const proj = allProjects.find((p) => p.id === m.projectId);
    assert.ok(proj && !/^new app$/i.test(proj.name), `project name must not be the placeholder, got ${proj?.name}`);
    const names = await fs.readdir(path.join(tmp, 'projects'));
    assert.equal(names.length, 1);
    await fs.access(path.join(tmp, 'projects', names[0], 'metadata', 'build-options.json'));
    await fs.access(path.join(tmp, 'projects', names[0], 'metadata', 'user-language.json'));
  } finally {
    child.kill('SIGKILL');
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
