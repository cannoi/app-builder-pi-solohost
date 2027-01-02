import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  safeResolveInside,
  runTemplateTool,
  buildTemplateSnapshot,
  inspectTemplateForPlanning,
  buildStallRecoveryPack,
} from '../src/panel/template-inspector.js';
import { PanelPlanner } from '../src/panel/planner.js';
import { buildChangeSpec } from '../src/panel/change-spec.js';
import { guideCard } from '../src/scripts/ops.js';
import { SUPPORTED_UI_LOCALES } from '../src/ai/language.js';

async function createSampleTemplateDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1500-tpl-'));
  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'sample-expense', main: 'server.js' }, null, 2));
  await fs.writeFile(
    path.join(dir, 'server.js'),
    `import express from 'express';\nconst app = express();\nCREATE TABLE IF NOT EXISTS expenses (id INTEGER PRIMARY KEY, title TEXT);\napp.get('/api/expenses', (_req, res) => res.json([]));\napp.post('/api/expenses', (_req, res) => res.json({ ok: true }));\napp.listen(process.env.PORT || 8080, '0.0.0.0');\n`,
  );
  await fs.writeFile(
    path.join(dir, 'public', 'index.html'),
    `<!doctype html><html><body><header id="app-header"><h1>Expenses</h1></header><main id="expense-list"></main><script src="/app.js"></script></body></html>`,
  );
  await fs.writeFile(
    path.join(dir, 'public', 'app.js'),
    `async function load(){ return fetch('/api/expenses'); }\n`,
  );
  await fs.writeFile(path.join(dir, '.env'), 'SECRET_TOKEN=must-never-leak\n');
  return dir;
}

test('template-inspector blocks path traversal and secret files', async () => {
  const dir = await createSampleTemplateDir();
  try {
    assert.throws(() => safeResolveInside(dir, '../etc/passwd'), (err) => err?.code === 'PATH_TRAVERSAL');
    assert.throws(() => safeResolveInside(dir, '.env'), (err) => err?.code === 'SECRET_FILE_BLOCKED');
    await assert.rejects(() => runTemplateTool(dir, 'write_file', { path: 'x.js' }), (err) => err?.code === 'TOOL_NOT_ALLOWED');
    const listed = await runTemplateTool(dir, 'list_template_files', {});
    assert.equal(listed.ok, true);
    assert.ok(!listed.files.includes('.env'), '.env must never appear in readable inventory');
    assert.ok(listed.files.includes('server.js'));
    assert.ok(listed.files.includes('public/index.html'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('inspectTemplateForPlanning runs bounded read-only tool-calling and maps real files', async () => {
  const dir = await createSampleTemplateDir();
  try {
    let calls = 0;
    const blueprint = await inspectTemplateForPlanning({
      templateDir: dir,
      templateId: 'expense-tracker',
      idea: 'Tạo app quản lý chi tiêu gia đình',
      language: 'Vietnamese',
      maxToolCalls: 2,
      aiCall: async ({ tools }) => {
        calls += 1;
        if (calls === 1 && tools) {
          return {
            text: '',
            toolCalls: [
              { name: 'read_template_file', args: { path: 'server.js', startLine: 1, endLine: 20 } },
              { name: 'search_template_text', args: { query: 'expenses' } },
            ],
          };
        }
        return {
          text: JSON.stringify({
            summary: 'Dùng template expense-tracker có sẵn API /api/expenses và bảng expenses.',
            routes: ['GET /api/expenses', 'POST /api/expenses'],
            entities: ['expenses'],
            uiSections: ['#app-header', '#expense-list'],
            keep: ['package.json'],
            modify: ['server.js', 'public/index.html', 'public/app.js', '../forbidden.js'],
            add: ['public/reports.js'],
          }),
        };
      },
    });
    assert.equal(blueprint.mode, 'tool-calling');
    assert.equal(blueprint.toolTrace.length, 2);
    assert.deepEqual(blueprint.routes, ['GET /api/expenses', 'POST /api/expenses']);
    assert.deepEqual(blueprint.entities, ['expenses']);
    assert.ok(blueprint.keepModifyAdd.modify.includes('server.js'));
    assert.ok(!blueprint.keepModifyAdd.modify.includes('../forbidden.js'));
    assert.deepEqual(blueprint.keepModifyAdd.add, ['public/reports.js']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('inspectTemplateForPlanning falls back safely to deterministic snapshot when AI is absent', async () => {
  const dir = await createSampleTemplateDir();
  try {
    const snap = await buildTemplateSnapshot(dir);
    assert.ok(snap.routes.some((r) => r.includes('/api/expenses')));
    assert.ok(snap.entities.includes('expenses'));
    const blueprint = await inspectTemplateForPlanning({
      templateDir: dir,
      templateId: 'expense-tracker',
      idea: 'Expense app',
      aiCall: null,
    });
    assert.equal(blueprint.mode, 'snapshot-fallback');
    assert.ok(blueprint.knownFiles.includes('public/app.js'));
    assert.ok(blueprint.snapshotText.includes('/api/expenses'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildStallRecoveryPack combines errors, critical memory, and tool findings', () => {
  const pack = buildStallRecoveryPack({
    failedTask: { id: 't2' },
    result: { errors: ['TypeError: Cannot read properties of null'] },
    evaluation: { reason: 'Repeated DOM crash' },
    projectMemory: {
      decisions: ['Use SQLite expenses table'],
      rejectedApproaches: ['Do not overwrite public/app.js wholesale'],
      knownIssues: ['Missing #expense-list element'],
    },
    toolFindings: [{ tool: 'read_file', path: 'public/app.js', excerpt: 'line 12: list.innerHTML = ...' }],
    failureFingerprint: 'fp-abc',
    attempt: 2,
  });
  assert.equal(pack.taskId, 't2');
  assert.equal(pack.failureFingerprint, 'fp-abc');
  assert.match(pack.directive, /DO NOT REPEAT rejected approaches/i);
  assert.match(pack.directive, /Use SQLite expenses table/i);
  assert.match(pack.directive, /public\/app\.js/);
});

test('PanelPlanner grounds tasks in templateBlueprint, preserves multi-step upgrades, and attaches handoffPacket', async () => {
  let capturedPrompt = '';
  const planner = new PanelPlanner({
    aiComplete: async ({ prompt }) => {
      capturedPrompt = prompt;
      return {
        provider: 'mock',
        model: 'mock-planner',
        json: {
          title: 'Nâng cấp Quản lý chi tiêu',
          tasks: [
            {
              id: 't1',
              title: 'Cập nhật API & bảng expenses',
              displayGoal: 'Mở rộng trường danh mục trong server.js',
              goal: 'Extend /api/expenses in server.js with category validation.',
              targets: [{ path: 'server.js', lines: '1-10' }],
              dependsOn: [],
              acceptance: ['POST /api/expenses saves category'],
            },
            {
              id: 't2',
              title: 'Cập nhật danh sách chi tiêu & biểu mẫu',
              displayGoal: 'Hiển thị danh mục và lọc theo tháng',
              goal: 'Update public/index.html and public/app.js for category filtering.',
              targets: [{ path: 'public/index.html', lines: '1-20' }, { path: 'public/app.js', lines: '1-20' }],
              dependsOn: ['t1'],
              acceptance: ['Filter updates #expense-list'],
            },
            {
              id: 't3_verify',
              title: 'Kiểm thử tổng thể',
              displayGoal: 'Chạy kiểm thử tự động & QA',
              goal: 'Run automated checks and browser QA.',
              kind: 'verify',
              targets: [],
              dependsOn: ['t2'],
              acceptance: ['All checks pass'],
            },
          ],
        },
      };
    },
  });
  const changeSpec = buildChangeSpec({
    message: 'Nâng cấp phần lọc danh mục và sửa lỗi hiển thị chi tiêu',
    language: 'Vietnamese',
    availableFiles: ['server.js', 'public/index.html', 'public/app.js'],
  });
  const plan = await planner.createPlan({
    brief: { goal: 'Nâng cấp phần lọc danh mục và sửa lỗi hiển thị chi tiêu' },
    templateChoice: { templateId: 'expense-tracker', confidence: 0.9, domainMatch: true },
    templateBlueprint: {
      templateId: 'expense-tracker',
      mode: 'tool-calling',
      knownFiles: ['server.js', 'public/index.html', 'public/app.js'],
      routes: ['GET /api/expenses'],
      entities: ['expenses'],
      keepModifyAdd: { keep: ['package.json'], modify: ['server.js', 'public/app.js'], add: [] },
    },
    changeSpec,
    language: 'Vietnamese',
  });
  assert.match(capturedPrompt, /SELECTED & INSPECTED TEMPLATE BLUEPRINT/);
  assert.match(capturedPrompt, /CHANGE SPEC/);
  assert.equal(plan.inspectionMode, 'tool-calling');
  assert.equal(plan.tasks.length, 3);
  assert.ok(plan.tasks[0].spec?.handoffPacket?.keepModifyAdd);
  assert.deepEqual(plan.tasks[0].spec?.handoffPacket?.allowedPaths, ['server.js']);
});

test('guideCard is localized across all 14 supported locales', () => {
  for (const loc of SUPPORTED_UI_LOCALES) {
    const nc = guideCard({ runtime: {}, findings: [], action: 'improve', turnOutcome: 'no_change', language: loc });
    const fl = guideCard({ runtime: {}, findings: [], action: 'improve', turnOutcome: 'failed', language: loc });
    assert.ok(nc.title && !nc.title.startsWith('guide.'), `Missing guide.no_change_title for ${loc}`);
    assert.ok(nc.detail && !nc.detail.startsWith('guide.'), `Missing guide.no_change_detail for ${loc}`);
    assert.ok(fl.title && !fl.title.startsWith('guide.'), `Missing guide.failed_title for ${loc}`);
    assert.ok(fl.detail && !fl.detail.startsWith('guide.'), `Missing guide.failed_detail for ${loc}`);
    assert.equal(nc.action, 'improve', `no_change must never suggest Publish for ${loc}`);
    assert.equal(fl.action, 'improve', `failed must never suggest Publish for ${loc}`);
  }
});

test('source wiring invariants: early template reuse, /remember dedupe skip, and Hybrid L0 JSON patch tier', async () => {
  const [serviceJs, pipelineJs, appJs, composeYml] = await Promise.all([
    fs.readFile(path.resolve('src/panel/service.js'), 'utf8'),
    fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8'),
    fs.readFile(path.resolve('public/app.js'), 'utf8'),
    fs.readFile(path.resolve('docker-compose.yml'), 'utf8'),
  ]);
  assert.match(serviceJs, /inspectTemplateForPlanning\(/);
  assert.match(serviceJs, /buildChangeSpec\(/);
  assert.match(serviceJs, /panel-change-spec-clarify/);
  assert.match(serviceJs, /panel-intent-ask-ai/);
  assert.match(pipelineJs, /preChosenPlanTpl/);
  assert.match(pipelineJs, /allowJsonPatchTier/);
  assert.match(appJs, /!meta\.serverSaved/);
  assert.match(appJs, /details\.keepModifyAdd/);
  assert.match(composeYml, /1\.5\d\.\d+/);
});
