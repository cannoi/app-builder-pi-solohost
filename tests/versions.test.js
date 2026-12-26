import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SnapshotStore, isProtectedSnapshot } from '../src/projects/snapshots.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFile(path.join(ROOT, p), 'utf8');

function fakeDb() {
  const rows = [];
  return {
    rows,
    run(q, ...a) {
      if (/INSERT INTO snapshots/i.test(q)) rows.push({ id: a[0], project_id: a[1], reason: a[2], path: a[3], created_at: a[4] });
      else if (/DELETE FROM snapshots/i.test(q)) { const i = rows.findIndex((r) => r.id === a[0]); if (i >= 0) rows.splice(i, 1); }
    },
    get(q, ...a) { return rows.find((r) => r.id === a[0] && (a[1] === undefined || r.project_id === a[1])) || null; },
    all(q, ...a) { return rows.filter((r) => r.project_id === a[0]).sort((x, y) => String(y.created_at).localeCompare(String(x.created_at))); },
  };
}

async function setup() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ver-'));
  const project = { id: 'p1', slug: 'demo' };
  const src = path.join(dir, 'demo', 'source');
  await fs.mkdir(path.join(src, 'node_modules/x'), { recursive: true });
  await fs.writeFile(path.join(src, 'index.js'), 'v1');
  await fs.writeFile(path.join(src, 'node_modules/x/big.js'), 'junk');
  const store = new SnapshotStore({ cfg: { projectsDir: dir, snapshotsKeep: 2 }, db: fakeDb(), log: {} });
  return { dir, project, src, store };
}

test('version is a clean copy (no node_modules), stores the full prompt, and survives retention', async () => {
  const { dir, project, src, store } = await setup();
  const v1 = await store.createVersion(project, { trigger: 'plan', label: 'Add chat', prompt: 'Please add a chat page.\nIn Vietnamese.', missionId: 'm1', planOutline: ['Step A', 'Step B'] });
  assert.ok(isProtectedSnapshot({ reason: 'version-plan' }));
  await assert.rejects(fs.access(path.join(v1.path, 'node_modules')), 'node_modules must not be in a clean version');
  // lots of unrelated snapshots must never evict a version (retention keeps only 2)
  for (let i = 0; i < 6; i += 1) await store.create(project, `before-patch-${i}`);
  const list = await store.listVersions(project);
  assert.equal(list.length, 1);
  assert.equal(list[0].number, 1);
  assert.equal(list[0].trigger, 'plan');
  assert.equal(list[0].hasPrompt, true);
  assert.ok(!('prompt' in list[0]), 'list view must not expose the prompt (hidden until the user opens the version)');
  const detail = await store.getVersion(project, v1.id);
  assert.equal(detail.prompt, 'Please add a chat page.\nIn Vietnamese.');
  assert.deepEqual(detail.planOutline, ['Step A', 'Step B']);
  assert.equal(await store.hasVersionForMission(project, 'm1'), true);
  assert.equal(await store.hasVersionForMission(project, 'm2'), false);
  await fs.rm(dir, { recursive: true, force: true });
});

test('restore brings the old files back, and deleting a version only happens on explicit request', async () => {
  const { dir, project, src, store } = await setup();
  const v1 = await store.createVersion(project, { trigger: 'plan', prompt: 'p' });
  await fs.writeFile(path.join(src, 'index.js'), 'v2-bad-upgrade');
  await fs.writeFile(path.join(src, 'new.js'), 'added later');
  await store.createVersion(project, { trigger: 'restore', label: 'v1' }); // what the API does first
  await store.restore(project, v1.id);
  assert.equal(await fs.readFile(path.join(src, 'index.js'), 'utf8'), 'v1');
  await assert.rejects(fs.access(path.join(src, 'new.js')), 'files added after the version are removed on restore');
  assert.equal((await store.listVersions(project)).length, 2, 'the pre-restore state is kept as its own version');
  await store.deleteVersion(project, v1.id);
  const left = await store.listVersions(project);
  assert.equal(left.length, 1);
  assert.equal((await store.readVersionMeta(project))[v1.id], undefined);
  await assert.rejects(store.deleteVersion(project, 'nope'));
  await fs.rm(dir, { recursive: true, force: true });
});

test('Versions button replaces Donate; no donation UI, QR or account details remain', async () => {
  const html = await read('public/index.html');
  assert.match(html, /id="btnVersions"[^>]*data-action="versions"/);
  assert.match(html, /id="versionsModal"/);
  for (const gone of ['btnDonate', 'supportModal', 'fbDonate', 'MB Bank', 'GAQAZ5XLWREKQYMMN247A44PNPLAKRORZOPZNVG3CDPCSSFMEVFIYJJL', 'vietqr', 'support-pi-qr', 'data-more="support"']) {
    assert.ok(!html.includes(gone), `index.html must not contain ${gone}`);
  }
  await assert.rejects(fs.access(path.join(ROOT, 'public/support-pi-qr.jpg')));
  const app = await read('public/app.js');
  assert.ok(!/openSupport|bindSupport|supportModal/.test(app));
  assert.ok(!/renderDonate|fbDonate/.test(await read('public/ai-panel.js')));
  for (const loc of ['en', 'vi', 'ar', 'hi', 'id', 'fil', 'es', 'pt-BR', 'tr', 'zh', 'ja', 'ko', 'fr', 'de']) {
    const j = JSON.parse(await read(`public/locales/${loc}.json`));
    assert.ok(!Object.keys(j).some((k) => /^(qa\.donate|more\.support|support\.)/.test(k)), `${loc} still has support keys`);
    assert.ok(j['qa.versions'] && j['versions.restore'] && j['versions.requested'], `${loc} missing versions keys`);
  }
  assert.ok(!(await read('lib/feedback-module/feedback-service.cjs')).includes('donate'));
});

test('Versions button uses icon + name like the Run and Publish buttons', async () => {
  const html = await read('public/index.html');
  const qa = html.match(/<div class="quickActions"[\s\S]*?<\/div>/)[0];
  const labels = [...qa.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1].trim());
  assert.equal(labels.length, 3);
  for (const l of labels) assert.match(l, /^\p{Extended_Pictographic}\S*\s+\S+/u, `"${l}" must be icon + name`);
});

function freePort() {
  return new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); s.on('error', reject); });
}

test('E2E: a plan saves a hidden version with the user prompt; restore and delete work through the API', { timeout: 180000 }, async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ver-e2e-'));
  const port = await freePort();
  for (const d of ['data', 'ws', 'projects']) await fs.mkdir(path.join(tmp, d), { recursive: true });
  const child = spawn(process.execPath, ['src/server.js'], { cwd: ROOT, env: { ...process.env, npm_config_offline: 'true', PORT: String(port), BIND: '127.0.0.1', DATA_DIR: path.join(tmp, 'data'), WORKSPACE_DIR: path.join(tmp, 'ws'), PROJECTS_DIR: path.join(tmp, 'projects'), PANEL_MISSIONS: 'on' }, stdio: 'ignore' });
  const B = `http://127.0.0.1:${port}`;
  const j = async (url, body) => (await fetch(B + url, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined)).json();
  try {
    for (let i = 0; i < 60; i += 1) { try { if ((await fetch(B + '/health')).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 300)); }
    // 1) create the app through a mission from the General workspace
    const created = await j('/api/panel/missions', { projectKey: '_general', title: 'Habit tracker', goal: 'A simple habit tracker where users add habits', brief: { preferTemplate: true }, tasks: [{ id: 't1', title: 'Create the app', spec: { kind: 'code', goal: 'Create the habit tracker app' }, risk: 'low' }] });
    await j(`/api/panel/missions/${created.mission.id}/approve`, { projectKey: '_general', autoRun: true, approvedByUser: true, planHash: created.mission.planHash });
    let m;
    for (let i = 0; i < 80; i += 1) { await new Promise((r) => setTimeout(r, 1500)); const d = await j(`/api/panel/missions/${created.mission.id}`); m = d.mission || d; if (['done', 'failed', 'paused'].includes(m.status)) break; }
    assert.equal(m.status, 'done');
    const pid = m.projectId;
    // 2) a second plan on the existing app must save a version first, with the full prompt
    const PROMPT = 'Hãy thêm màn hình thống kê theo tuần cho app này.';
    const second = await j('/api/panel/missions', { projectKey: pid, title: 'Weekly stats', goal: PROMPT, tasks: [{ id: 't1', title: 'Add weekly stats', spec: { kind: 'code', goal: PROMPT }, risk: 'low' }] });
    await j(`/api/panel/missions/${second.mission.id}/approve`, { projectKey: pid, autoRun: true, approvedByUser: true, planHash: second.mission.planHash });
    let planVersion = null;
    for (let i = 0; i < 40 && !planVersion; i += 1) {
      await new Promise((r) => setTimeout(r, 1000));
      planVersion = (await j(`/api/projects/${pid}/versions`)).versions.find((x) => x.trigger === 'plan');
    }
    assert.ok(planVersion, 'starting a plan on an existing app must save a version first');
    const planDetail = await j(`/api/projects/${pid}/versions/${planVersion.id}`);
    assert.match(planDetail.version.prompt, /thống kê theo tuần/, 'full user prompt is stored (hidden until opened)');
    await new Promise((r) => setTimeout(r, 4000));
    for (let i = 0; i < 60; i += 1) {
      const md = await j(`/api/panel/missions/${second.mission.id}`);
      const ms = (md.mission || md).status;
      if (['done', 'failed', 'paused', 'blocked', 'cancelled'].includes(ms)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    assert.equal((await j(`/api/projects/${pid}/versions`)).versions.filter((x) => x.trigger === 'plan').length, 1, 'only one plan version per mission, even with retries');
    const manual = await j(`/api/projects/${pid}/versions`, { label: 'Saved by you', note: PROMPT });
    assert.ok(manual.ok);
    const list = await j(`/api/projects/${pid}/versions`);
    assert.ok(list.versions.length >= 2, 'initial + manual version');
    assert.ok(list.versions.every((v) => !('prompt' in v)), 'prompt hidden in list');
    const v = list.versions.find((x) => x.trigger === 'manual');
    const detail = await j(`/api/projects/${pid}/versions/${v.id}`);
    assert.equal(detail.version.prompt, PROMPT);
    // 3) restore creates an extra "before restore" version, delete needs explicit confirmation
    const rest = await j(`/api/projects/${pid}/versions/${v.id}/restore`, {});
    assert.ok(rest.ok, JSON.stringify(rest));
    const after = await j(`/api/projects/${pid}/versions`);
    assert.ok(after.versions.some((x) => x.trigger === 'restore'));
    const noConfirm = await fetch(`${B}/api/projects/${pid}/versions/${v.id}/delete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(noConfirm.status, 400);
    const del = await j(`/api/projects/${pid}/versions/${v.id}/delete`, { confirm: true });
    assert.ok(del.ok);
    assert.ok(!(await j(`/api/projects/${pid}/versions`)).versions.some((x) => x.id === v.id));
  } finally {
    child.kill('SIGKILL');
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});
