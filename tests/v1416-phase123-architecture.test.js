import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  parseApprovedPlanSpec,
  formatApprovedSpecBlock,
  buildTaskStateSnapshot,
} from '../src/jobs/approved-spec.js';
import {
  computeSimilarity,
  runUniquenessAndSecurityGate,
  ensureUniqueAppEnv,
  mandatoryFreshProductRulesBlock,
} from '../src/jobs/uniqueness-security-gate.js';

const ROOT = process.cwd();

test('Phase 1: parseApprovedPlanSpec handles numbered plans and fenced JSON blocks cleanly', () => {
  const numbered = [
    'Kế hoạch xây dựng ứng dụng đặt lịch spa:',
    '1. Thiết kế giao diện public/index.html và public/styles.css tông xanh ngọc.',
    '2. Tạo API đặt lịch trong server.js và lưu SQLite.',
    '3. Kiểm tra luồng đặt lịch và hiển thị thông báo trên public/app.js.',
  ].join('\n');

  const s1 = parseApprovedPlanSpec(numbered, 'App đặt lịch spa');
  assert.equal(s1.source, 'approved-plan-text');
  assert.equal(s1.steps.length, 3);
  assert.ok(s1.targetFiles.includes('public/index.html'));
  assert.ok(s1.targetFiles.includes('server.js'));
  const block = formatApprovedSpecBlock(s1);
  assert.ok(block.length > 40 && block.length <= 1400);
  assert.match(block, /do NOT replan from scratch/i);

  const jsonPlan = '```json\n{"summary":"Bakery POS","steps":["Create UI","Build API"],"targetFiles":["public/index.html","server.js"]}\n```';
  const s2 = parseApprovedPlanSpec(jsonPlan, 'Bakery POS');
  assert.equal(s2.source, 'approved-plan-json');
  assert.deepEqual(s2.steps, ['Create UI', 'Build API']);
});

test('Phase 1 & 2: pipeline skips duplicate planning, routes forward approvedPlanText, memory & service enforce budgets', async () => {
  const [pipelineJs, routesJs, memoryJs, serviceJs, agentCreateJs] = await Promise.all([
    fs.readFile(path.join(ROOT, 'src/jobs/pipeline.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'src/api/routes.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'src/panel/memory.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'src/panel/service.js'), 'utf8'),
    fs.readFile(path.join(ROOT, 'src/agent/agent-create.js'), 'utf8'),
  ]);

  // Single-pass approved plan execution in pipeline
  assert.match(pipelineJs, /hasExecutableApprovedPlan/);
  assert.match(pipelineJs, /skipped redundant re-analysis/);
  assert.match(pipelineJs, /extraRulesBlock/);
  assert.match(pipelineJs, /uniqueness-security-gate\.json/);

  // routes.js forwards approvedPlanText on both create & existing project chat
  const matches = routesJs.match(/approvedPlanText/g) || [];
  assert.ok(matches.length >= 4, `Expected >=4 approvedPlanText references in routes.js, got ${matches.length}`);

  // Earlier memory compression & dynamic token budgets
  assert.match(memoryJs, /SUMMARY_KEEP_RECENT\s*=\s*8/);
  assert.match(memoryJs, /SUMMARY_TRIGGER_COUNT\s*=\s*14/);
  assert.match(serviceJs, /taskMaxTokens\s*=\s*budgetLane === 'legacy'\s*\?\s*4500\s*:\s*\(budgetLane === 'quick_fix'\s*\?\s*3500\s*:\s*2500\)/);
  assert.match(agentCreateJs, /extraRulesBlock\s*=\s*''/);

  const snap = buildTaskStateSnapshot({
    project: { id: 'p1', idea: 'Test app' },
    spec: { summary: 'Test', steps: ['a', 'b'], targetFiles: ['server.js'] },
    completedSteps: ['a'],
    failedAttempts: ['syntax:server.js'],
  });
  assert.equal(snap.totalSteps, 2);
  assert.deepEqual(snap.completedSteps, ['a']);
});

test('Phase 3: runUniquenessAndSecurityGate catches copied UI and security issues (0 AI tokens)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-usg-'));
  try {
    const tplDir = path.join(tmp, 'tpl');
    const appDir = path.join(tmp, 'app');
    await fs.mkdir(path.join(tplDir, 'public'), { recursive: true });
    await fs.mkdir(path.join(appDir, 'public'), { recursive: true });

    const sharedHtml = '<!doctype html><html><head><title>Template Store</title></head><body><h1>Welcome Generic Template Store</h1><main class="shop-grid"><div class="card">Sample Item Alpha Beta Gamma</div></main></body></html>';
    await fs.writeFile(path.join(tplDir, 'public', 'index.html'), sharedHtml);
    await fs.writeFile(path.join(appDir, 'public', 'index.html'), sharedHtml);
    await fs.writeFile(path.join(appDir, 'package.json'), JSON.stringify({ dependencies: { express: '*' } }));
    await fs.writeFile(path.join(appDir, 'server.js'), [
      'const JWT_SECRET = "secret";',
      'const x = eval("1+1");',
      'const q = `SELECT * FROM users WHERE id = ${req.params.id}`;',
      'const corsOpts = { origin: "*", credentials: true };',
    ].join('\n'));
    await fs.writeFile(path.join(appDir, 'public', 'app.js'), 'el.innerHTML = `<div>${userInput}</div>`;');

    assert.equal(computeSimilarity(sharedHtml, sharedHtml), 1);

    const report = await runUniquenessAndSecurityGate({ sourceDir: appDir, templateDir: tplDir });
    assert.equal(report.ok, false);
    assert.equal(report.unique, false);
    assert.equal(report.secure, false);
    assert.equal(report.duplicateUiFiles.length, 1);
    assert.equal(report.duplicateUiFiles[0].file, 'public/index.html');

    const ids = new Set(report.securityIssues.map((i) => i.id));
    assert.ok(ids.has('unpinned-dependency'));
    assert.ok(ids.has('hardcoded-weak-secret'));
    assert.ok(ids.has('dynamic-code-exec'));
    assert.ok(ids.has('sql-string-interpolation'));
    assert.ok(ids.has('permissive-cors-credentials'));
    assert.ok(ids.has('raw-innerhtml-user-data'));

    // Fresh distinct UI with clean server passes cleanly
    const cleanDir = path.join(tmp, 'clean');
    await fs.mkdir(path.join(cleanDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(cleanDir, 'public', 'index.html'), '<!doctype html><html><head><title>Nha Khoa An Tâm</title></head><body><header>Đặt lịch khám răng</header><section id="booking-calendar"></section></body></html>');
    await fs.writeFile(path.join(cleanDir, 'package.json'), JSON.stringify({ dependencies: { express: '^4.21.2' } }));
    await fs.writeFile(path.join(cleanDir, 'server.js'), 'const secret = process.env.SESSION_SECRET; const ok = true;');
    const cleanReport = await runUniquenessAndSecurityGate({ sourceDir: cleanDir, templateDir: tplDir });
    assert.equal(cleanReport.ok, true);
    assert.equal(cleanReport.unique, true);
    assert.equal(cleanReport.secure, true);

    // ensureUniqueAppEnv generates cryptographic random secret only once
    const envRes1 = await ensureUniqueAppEnv(cleanDir);
    assert.equal(envRes1.created, true);
    assert.deepEqual(envRes1.keys, ['SESSION_SECRET']);
    const envText = await fs.readFile(path.join(cleanDir, '.env'), 'utf8');
    assert.match(envText, /^# Auto-generated[\s\S]*SESSION_SECRET=[a-f0-9]{64}/);
    const envRes2 = await ensureUniqueAppEnv(cleanDir);
    assert.equal(envRes2.created, false);
    assert.equal(envRes2.reason, 'env_exists');

    const rules = mandatoryFreshProductRulesBlock({ idea: 'App nha khoa', templateId: 'std-business-crm', language: 'Vietnamese' });
    assert.match(rules, /100% FRESH/);
    assert.match(rules, /Vietnamese/);
    assert.match(rules, /parameterized SQL/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
