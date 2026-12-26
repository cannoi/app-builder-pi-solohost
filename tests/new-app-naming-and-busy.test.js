import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { isPlaceholderName, nameFromIdea, pickProjectName } from '../src/projects/naming.js';
import { JobQueue } from '../src/jobs/queue.js';
import { matchTemplates } from '../src/templates/library.js';
import { evaluateProductDepth, domainTermsFromIdea } from '../src/jobs/product-checklist.js';
import os from 'node:os';
import path from 'node:path';

test('placeholder names never become project names', () => {
  for (const n of ['New app', 'new App', 'NEW PROJECT', 'Untitled', 'General', '', '  ', 'Ứng dụng mới']) assert.equal(isPlaceholderName(n), true, n);
  assert.equal(isPlaceholderName('Quản lý Bệnh viện Thú cưng'), false);
  assert.equal(pickProjectName({ preferred: 'New app', planName: 'Pet Clinic Manager' }), 'Pet Clinic Manager');
  assert.equal(pickProjectName({ preferred: 'New app', idea: 'Tạo app quản lý bệnh viện thú cưng' }), 'Quản lý bệnh viện thú cưng');
  assert.equal(pickProjectName({}), 'New App');
});

test('name is derived from the idea when the AI gives none', () => {
  assert.equal(nameFromIdea('Tạo app quản lý bệnh viện thú cưng'), 'Quản lý bệnh viện thú cưng');
  assert.equal(nameFromIdea('Build a habit tracker with reminders'), 'Habit tracker with reminders');
});

test('panel context never sends the "New app" selector label as a project name', async () => {
  const src = await fs.readFile(new URL('../public/ai-panel.js', import.meta.url), 'utf8');
  assert.match(src, /state\.activeProjectKey === '_general' \? '' : \(projectSelect/);
  assert.ok(!/makePlan: looksLikeRequest/.test(src), 'first message must not auto-start a plan');
  assert.match(src, /__CONFIRM_NEW_APP__/);
  const svc = await fs.readFile(new URL('../src/panel/service.js', import.meta.url), 'utf8');
  assert.match(svc, /planFlagAllowed = !isNewAppWorkspace \|\| context\?\.confirmNewApp === true/);
  assert.match(svc, /!isPlaceholderName\(context\.projectName\)/);
});

function fakeDb(rows, activeInfo = {}) {
  return {
    get: (_q, id) => activeInfo[id] || null,
    all: (q, projectId) => rows.filter((r) => (q.includes('project_id IS NULL') ? !r.project_id : r.project_id === projectId)),
  };
}

test('dispatcher busy check is scoped and ignores orphaned jobs without a heartbeat', () => {
  const prevParallel = process.env.AGENT_PARALLEL;
  process.env.AGENT_PARALLEL = '0';
  try {
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const fresh = new Date().toISOString();
    const q1 = new JobQueue({ db: fakeDb([{ id: 'j1', type: 'run', project_id: 'projA', status: 'running', created_at: old, updated_at: old }]), log: console });
    assert.equal(q1.isProjectBusy(null), false, 'another project must not block the General workspace');
    assert.equal(q1.isProjectBusy('projA'), false, 'orphaned job (no heartbeat) is ignored');
    const q2 = new JobQueue({ db: fakeDb([{ id: 'j2', type: 'run', project_id: 'projA', status: 'running', created_at: fresh, updated_at: fresh }]), log: console });
    assert.equal(q2.isProjectBusy('projA'), true);
    assert.equal(q2.activeSummary('projA').type, 'run');
    assert.equal(q2.isProjectBusy('projB'), false);
  } finally {
    if (prevParallel === undefined) delete process.env.AGENT_PARALLEL;
    else process.env.AGENT_PARALLEL = prevParallel;
  }
});

test('Vietnamese domain ideas no longer land on the AI-agents template', async () => {
  for (const idea of ['Tạo app quản lý bệnh viện thú cưng', 'Quản lý phòng khám thú y đặt lịch hẹn', 'Tạo sổ bán hàng nhỏ cho tạp hóa']) {
    const r = await matchTemplates(new URL('../templates', import.meta.url).pathname, idea, { limit: 8 });
    assert.notEqual(r.selected_template_id, 'std-ai-agents', idea);
    assert.ok(r.selected_template_id, `${idea} must match a domain template`);
  }
  const r2 = await matchTemplates(new URL('../templates', import.meta.url).pathname, 'Chai mail tài khoản', { limit: 8 });
  assert.equal(r2.selected_template_id, null, 'short keys like "ai" must not fire inside other words');
});

test('product gate: score is capped at 100 and a generic starter is reported as TEMPLATE_BASELINE_ONLY', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-'));
  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), '{"name":"x"}');
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22');
  await fs.writeFile(path.join(dir, 'public/index.html'), '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"><style>@media(max-width:600px){main{display:block}} body{font:16px sans-serif;margin:0;padding:8px}</style></head><body><header>Agents</header><main><form><label for="q">Prompt</label><input id="q"><button>Run agent</button></form></main></body></html>');
  const generic = await evaluateProductDepth(dir, { name: 'Pet', idea: 'Tạo app quản lý bệnh viện thú cưng' });
  assert.ok(generic.score <= 100);
  assert.equal(generic.tier, 'TEMPLATE_BASELINE_ONLY');
  assert.match(generic.summary, /TEMPLATE_BASELINE_ONLY/);
  await fs.writeFile(path.join(dir, 'public/index.html'), (await fs.readFile(path.join(dir, 'public/index.html'), 'utf8')).replace('Agents', 'Bệnh viện thú cưng').replace('Run agent', 'Thêm thú cưng'));
  const custom = await evaluateProductDepth(dir, { name: 'Pet', idea: 'Tạo app quản lý bệnh viện thú cưng' });
  assert.equal(custom.tier, 'CUSTOMIZED');
  assert.ok(domainTermsFromIdea('Tạo app quản lý bệnh viện thú cưng').includes('benh'));
  await fs.rm(dir, { recursive: true, force: true });
});
