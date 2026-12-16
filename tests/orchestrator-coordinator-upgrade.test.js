import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { classifyFailure, FAILURE_CLASS } from '../src/testing/classify-failure.js';
import { buildAcceptancePlan, evaluateAcceptance } from '../src/jobs/acceptance.js';
import { runStaticTests } from '../src/testing/engine.js';
import { runApiRoundTrip } from '../src/quality/skeleton-guard.js';
import { validateBuilderResponse } from '../src/agent/task-contract.js';
import { createBugFixPlan, finalizeOrchestratorPlan } from '../src/agent/orchestrator.js';
import { PanelPlanner, validatePlanSchema } from '../src/panel/planner.js';
import { MissionStore } from '../src/panel/missions.js';
import { PanelDispatcher } from '../src/panel/dispatcher.js';

async function makeTemp(files = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-orch-coord-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return dir;
}

test('classifyFailure treats browser-observed localhost HTTP 4xx/5xx failures as CODE_RUNTIME, never ENV_NETWORK', () => {
  const appHttpErr = classifyFailure(
    'CRITICAL FAILED APP HTTP REQUESTS (FIX THESE FIRST):\n- 400 POST http://127.0.0.1:4123/api/scores ',
  );
  assert.equal(appHttpErr.class, FAILURE_CLASS.CODE_RUNTIME);
  assert.equal(appHttpErr.aiRepair, true);

  const legacyHeader = classifyFailure(
    'CRITICAL FAILED NETWORK REQUESTS (FIX THESE FIRST):\n- 500 POST http://localhost:3000/api/orders',
  );
  assert.equal(legacyHeader.class, FAILURE_CLASS.CODE_RUNTIME);
  assert.equal(legacyHeader.aiRepair, true);

  const realOffline = classifyFailure('npm error network request to https://registry.npmjs.org/express failed: ENOTFOUND');
  assert.equal(realOffline.class, FAILURE_CLASS.ENV_NETWORK);
  assert.equal(realOffline.aiRepair, false);
});

test('buildAcceptancePlan strips score/telemetry wrappers and does not classify POS/shop apps as games', () => {
  const posPlan = buildAcceptancePlan({
    feedback: '[MISSION TASK t1]\nGoal: Implement order checkout and stock update\nGuidance from Evaluator/User: Product depth score 49/100; score 49/100 in quality check\nAllowed paths: src/server.js, public/app.js',
    project: { idea: 'MiniPOS - Ứng dụng quản lý bán hàng và tồn kho cửa hàng nhỏ' },
    language: 'Vietnamese',
  });
  const ids = (posPlan.criteria || []).map((c) => c.id);
  assert.ok(!ids.includes('interactive_start'), `Unexpected interactive_start on POS app: ${ids.join(', ')}`);

  const gamePlan = buildAcceptancePlan({
    feedback: 'Bấm Play now không bắt đầu game',
    project: { idea: '2D space shooter arcade canvas game' },
    language: 'Vietnamese',
  });
  assert.ok((gamePlan.criteria || []).some((c) => c.id === 'interactive_start'));
});

test('runStaticTests catches backend JS SyntaxError cleanly before live runtime Step 6', async () => {
  const dir = await makeTemp({
    'package.json': JSON.stringify({ name: 'syntax-fail-demo', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }),
    'README.md': '# Demo\n',
    'Dockerfile': 'FROM node:22-alpine\nEXPOSE 8080\n',
    '.env.example': 'PORT=8080\n',
    'src/server.js': `import http from 'node:http';
const s = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('ok');
}));
s.listen(8080);
`,
  });
  try {
    const res = await runStaticTests(dir);
    assert.equal(res.status, 'failed');
    const syntaxCheck = res.checks.find((c) => c.name === 'Backend JS syntax valid');
    assert.ok(syntaxCheck);
    assert.equal(syntaxCheck.ok, false);
    assert.match(syntaxCheck.detail || '', /src\/server\.js|SyntaxError|Unexpected/i);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('runApiRoundTrip orders catalog collections first and sends seeded items to POST /api/orders', async () => {
  const dir = await makeTemp({
    'package.json': JSON.stringify({ name: 'pos-rt-demo', version: '1.0.0', type: 'module', scripts: { start: 'node server.js' } }),
    'public/index.html': '<!doctype html><html><body><button id="add">Add</button><form id="f"><input name="name"></form></body></html>',
    'server.js': `
      import http from 'node:http';
      const port = Number(process.env.PORT || 3000);
      const products = [{ id: 1, name: 'Tra sua', price: 30000, stock: 10 }];
      const orders = [];
      http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }
        if (req.url === '/api/products' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(products));
        }
        if (req.url === '/api/products' && req.method === 'POST') {
          let b = '';
          req.on('data', (c) => { b += c; });
          req.on('end', () => {
            const p = JSON.parse(b || '{}');
            const item = { id: products.length + 1, name: p.name || 'Item', price: Number(p.price || 10000), stock: 5 };
            products.push(item);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(item));
          });
          return;
        }
        if (req.url === '/api/orders' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(orders));
        }
        if (req.url === '/api/orders' && req.method === 'POST') {
          let b = '';
          req.on('data', (c) => { b += c; });
          req.on('end', () => {
            const o = JSON.parse(b || '{}');
            if (!Array.isArray(o.items) || o.items.length === 0) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              return res.end(JSON.stringify({ error: 'Cart empty' }));
            }
            const rec = { id: orders.length + 1, customerName: o.customerName || 'rt', items: o.items, total: Number(o.total || 10000) };
            orders.push(rec);
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(rec));
          });
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      }).listen(port, '127.0.0.1');
    `,
  });
  try {
    const rt = await runApiRoundTrip(dir);
    assert.equal(rt.ok, true, `Expected API round-trip passed, got: ${rt.summary} (${JSON.stringify(rt.steps)})`);
    assert.equal(rt.steps[0]?.step, 'POST /api/products');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('PanelPlanner keeps repair tasks containing "kiểm tra" as kind=code and ensures acyclic replans', async () => {
  const schemaRes = validatePlanSchema({
    tasks: [
      { id: 't_fix_static_errors', title: 'Sửa lỗi kiểm tra tĩnh trong server.js', goal: 'Fix syntax error in src/server.js', kind: 'code', dependsOn: [] },
      { id: 't2_verify', title: 'Kiểm thử & QA trình duyệt', goal: 'Run full verify', kind: 'verify', dependsOn: ['t_fix_static_errors'] },
    ],
  });
  assert.equal(schemaRes.ok, true, schemaRes.reason);
  assert.equal(schemaRes.tasks[0].kind, 'code');
  assert.equal(schemaRes.tasks[1].kind, 'verify');

  const planner = new PanelPlanner({
    aiComplete: async () => ({
      json: {
        tasks: [
          {
            id: 't_fix_static_errors',
            title: 'Sửa lỗi kiểm tra tĩnh',
            goal: 'Fix SyntaxError at src/server.js:100',
            kind: 'repair',
            dependsOn: ['t2'],
          },
        ],
        obsoleteTaskIds: [],
      },
    }),
  });
  const mission = { id: 'mis_1', planVersion: 1, budget: { maxTasks: 8 } };
  const t1 = { id: 't1', title: 'Tạo cấu trúc & database', status: 'failed', spec: { goal: 'Create DB', kind: 'code' }, dependsOn: [] };
  const t2 = { id: 't2', title: 'Xây API & UI', status: 'pending', spec: { goal: 'Build API & UI', kind: 'code' }, dependsOn: ['t1'] };
  const tVerify = { id: 't3_verify', title: 'Kiểm thử cuối', status: 'pending', spec: { goal: 'Verify', kind: 'verify' }, dependsOn: ['t2'] };
  const replanned = await planner.replan({
    mission,
    failedTask: t1,
    evaluation: { decision: 'replan', reason: 'SyntaxError' },
    completedTasks: [],
    remainingTasks: [t1, t2, tVerify],
    language: 'Vietnamese',
  });
  const ids = replanned.tasks.map((t) => t.id);
  const fixIdx = ids.indexOf('t_fix_static_errors');
  const t2Idx = ids.indexOf('t2');
  const verIdx = ids.findIndex((id) => id.includes('verify'));
  assert.ok(fixIdx >= 0 && t2Idx > fixIdx && verIdx > t2Idx, `Unexpected order: ${ids.join(' -> ')}`);
  assert.ok(!replanned.tasks[fixIdx].dependsOn.includes('t2'), 'Fix task must not depend on downstream t2');
  assert.ok(validatePlanSchema({ tasks: replanned.tasks }).ok, 'Replanned task graph must pass acyclic schema check');
});

test('PanelDispatcher auto-heals cyclic/deadlocked pending tasks instead of immediately pausing', async () => {
  const store = new MissionStore();
  const mission = store.createMission({
    projectId: 'proj_deadlock_test',
    title: 'Deadlock recovery test',
    goal: 'Remove startup modal',
    tasks: [
      { id: 't1', title: 'Task A', goal: 'Step A', spec: { goal: 'Step A', kind: 'code' }, dependsOn: ['t2'], status: 'pending' },
      { id: 't2', title: 'Task B', goal: 'Step B', spec: { goal: 'Step B', kind: 'verify' }, dependsOn: ['t1'], status: 'pending' },
    ],
  });
  const dispatcher = new PanelDispatcher({ store });
  const approved = await dispatcher.approve(mission.id, { autoRun: false, approvedByUser: true, planHash: mission.planHash });
  assert.equal(approved.status, 'approved');

  // Calling runNextTask with blocked job queue busy=true or mocked busy jobs shows repair succeeds cleanly before failing/running
  dispatcher.jobs = { isProjectBusy: () => true };
  const res = await dispatcher.runNextTask(mission.id, { autoLoop: true });
  assert.equal(res.busy, true);
  assert.equal(res.task.id, 't1');
  assert.equal(res.paused, undefined);
  const ev = store.getEvents(mission.id).find((e) => e.kind === 'deadlock_repaired');
  assert.ok(ev, 'Expected deadlock_repaired event');
});

test('validateBuilderResponse preserves noChange/alreadySatisfied and finalizeOrchestratorPlan honors VERIFIED_HTTP partial', async () => {
  const checked = validateBuilderResponse({
    status: 'passed',
    summary: 'Done',
    filesChanged: [],
    noChange: true,
    alreadySatisfied: false,
  });
  assert.equal(checked.ok, true);
  assert.equal(checked.response.noChange, true);
  assert.equal(checked.response.alreadySatisfied, false);

  const plan = await createBugFixPlan({ feedback: 'Fix button', language: 'English' });
  finalizeOrchestratorPlan(plan, {
    outcome: 'DONE',
    verified: false,
    verificationStatus: 'VERIFIED_HTTP',
    summary: 'HTTP & server checks passed (browser QA skipped — headless Chromium unavailable).',
  });
  assert.equal(plan.status, 'partial');
  assert.equal(plan.steps.find((s) => s.key === 'finalize_or_rollback')?.status, 'partial');

  // Verify evaluateAcceptance reflects clean unverified state when browser skipped & runtime is preview_limited
  const accPlan = buildAcceptancePlan({ feedback: 'Update product price button', project: { idea: 'POS shop' }, language: 'English' });
  const accLimited = evaluateAcceptance({ plan: accPlan, e2e: { status: 'skipped', reason: 'Chromium unavailable' }, runtime: { status: 'preview_limited', health: true }, language: 'English' });
  assert.equal(accLimited.unverified, true);
  assert.equal(accLimited.failedCriteria.length, 0);
  const accPassed = evaluateAcceptance({ plan: accPlan, e2e: { status: 'skipped', reason: 'Chromium unavailable' }, runtime: { status: 'passed', health: true }, language: 'English' });
  assert.equal(accPassed.passed, true);
  assert.equal(accPassed.failedCriteria.length, 0);
});

test('classifyFailure strips recovered AI fallback/rate-limit notices and classifies SQL/SQLite errors as CODE_RUNTIME', () => {
  const noisySqlErr = classifyFailure(
    'AI quota/rate limit was reached. Builder will try another verified model when available.\nSwitching to fallback model...\nSQLITE_ERROR: no such table: products',
  );
  assert.equal(noisySqlErr.class, FAILURE_CLASS.CODE_RUNTIME);
  assert.equal(noisySqlErr.aiRepair, true);
});
