import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { openDb } from '../src/storage/db.js';
import { PanelService } from '../src/panel/service.js';
import { PanelMemory, GENERAL_PROJECT_KEY } from '../src/panel/memory.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { buildCustomizePrompt } from '../src/templates/first-run-quality.js';
import { runInitQualityLoop } from '../src/templates/init-loop.js';
import { evaluateProductDepth } from '../src/jobs/product-checklist.js';
import { deterministicEvaluate } from '../src/panel/evaluator.js';
import { runAgentTools } from '../src/ai/agent-tools.js';
import { runSandboxTool } from '../src/agent/tools/sandbox-tools.js';

async function withTmpDir(prefix, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

test('v1.51.6 deep planning: new-app Coordinator Plan inspects template snapshot and receives web research tools', async () => {
  await withTmpDir('paf-plan-speed-', async (tmp) => {
    const memory = new PanelMemory({ dataDir: tmp });
    const aiCalls = [];
    const svc = new PanelService({
      cfg: { templatesDir: path.resolve('./templates') },
      ai: { hub: { isConfigured: () => true }, isConfigured: () => true },
      memory,
      projects: { list: () => [], get: () => null },
      jobs: { list: () => [] },
      tools: null,
    });
    svc.isBuilderConfigured = () => true;
    const coordinatorApprovals = [];
    svc.dispatcher.approve = async (missionId, args) => {
      coordinatorApprovals.push({ missionId, ...args });
      return { ...svc.store.getMission(missionId), status: 'running', approval: { by: 'coordinator', approvedByCoordinator: true, approvedByUser: false, planHash: args.planHash } };
    };
    svc.callPanelAI = async (req) => {
      aiCalls.push({
        task: req.task || 'unknown',
        toolNames: Array.isArray(req.tools) ? req.tools.map((tool) => tool.name) : [],
      });
      return {
        text: [
          '1. Tôi hiểu bạn muốn tạo ứng dụng thẻ ghi nhớ học tập.',
          '2. Hiện trạng đã kiểm tra: Đã kiểm tra mẫu domain-education gồm public/index.html, public/app.js, src/server.js.',
          '3. Các bước thực hiện:',
          '1. Tùy biến giao diện thẻ ghi nhớ và chế độ luyện tập trong public/index.html và public/app.js',
          '4. Kết quả mong đợi: Ứng dụng học từ vựng chạy ổn định.',
        ].join('\n'),
        provider: 'mock-provider',
        model: 'mock-fast-model',
        toolCalls: [],
      };
    };

    try {
      const res = await svc.handleChat({
        message: 'Tạo ứng dụng thẻ ghi nhớ học tập có chế độ luyện tập và thống kê tiến độ',
        projectKey: GENERAL_PROJECT_KEY,
        uiLocale: 'vi',
        context: { isCoordinatorPlan: true },
      });
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.ok(res.body.toolTrace.some((t) => t.tool === 'inspect_template_snapshot' && t.ok));
      assert.equal(aiCalls.length, 1, `Expected single Coordinator AI call after deterministic template snapshot, got ${JSON.stringify(aiCalls)}`);
      assert.equal(aiCalls[0].task, 'PANEL_PLANNING');
      assert.deepEqual(aiCalls[0].toolNames.sort(), ['web_read', 'web_search'], 'New-app Coordinator receives only external research tools, not project file tools');
      assert.equal(coordinatorApprovals.length, 1, 'A clear Coordinator plan must auto-start without a user approval click');
      assert.equal(coordinatorApprovals[0].approvedByCoordinator, true);
      assert.equal(coordinatorApprovals[0].autoRun, true);
    } finally {
      memory.close?.();
    }
  });
});

test('v1.51.6 AIProviderHub gives PANEL_PLANNING up to 90s and larger output budget while keeping AGENT_EDIT at 90s+', async () => {
  await withTmpDir('paf-hub-plancap-', async (dir) => {
    const db = openDb(dir);
    try {
      db.setSetting('aiHub', {
        version: 1,
        routingMode: 'AUTO',
        freeOnly: false,
        allowPaidFallback: true,
        connections: [
          {
            id: 'oa-1',
            provider: 'openai',
            credentialRef: 'oa-1',
            status: 'VERIFIED',
            healthState: 'HEALTHY',
            models: [{ id: 'gpt-4o', verified: true, tools: true }],
          },
        ],
      });
      const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: null });
      hub.vault.set('oa-1', 'sk-test-valid-format-123456');

      const seenTimeouts = {};
      hub.adapter = () => ({
        async complete({ model, timeoutMs }) {
          seenTimeouts[model] = timeoutMs;
          return { text: '{"ok":true}', provider: 'openai', model, durationMs: 12, tokens: 10 };
        },
      });

      await hub.execute({ task: 'PANEL_PLANNING', prompt: 'plan app', system: '' });
      const planTimeout = seenTimeouts['gpt-4o'];
      assert.ok(planTimeout >= 80_000 && planTimeout <= 90_000, `Expected PANEL_PLANNING timeout near 90000ms, got ${planTimeout}`);

      await hub.execute({ task: 'AGENT_EDIT', prompt: 'edit code', system: '' });
      const editTimeout = seenTimeouts['gpt-4o'];
      assert.ok(editTimeout >= 80_000, `Expected AGENT_EDIT timeout >= 80000ms, got ${editTimeout}`);
    } finally {
      db.close();
    }
  });
});

test('v1.51.5 anti-template: buildCustomizePrompt prioritizes redesign & user request before language instruction', () => {
  const prompt = buildCustomizePrompt({
    idea: 'App thẻ ghi nhớ học tập có chế độ luyện tập và thống kê',
    templateId: 'domain-education',
    phase: 1,
    assessment: { depth: { score: 42, issues: ['ui_raw_template_leftovers'] } },
    language: 'Vietnamese',
  });
  const idxPhase = prompt.indexOf('PHASE 1 (REDESIGN)');
  const idxIdea = prompt.indexOf('User request:');
  const idxLang = prompt.indexOf('MANDATORY USER LANGUAGE');
  assert.ok(idxPhase >= 0 && idxIdea > idxPhase && idxLang > idxIdea, 'PHASE 1 and User request must precede MANDATORY USER LANGUAGE');
});

test('v1.51.5 anti-template: runInitQualityLoop rejects recipe:i18n, CSS-only, metadata-only, and unresolved raw template leftovers', async () => {
  await withTmpDir('paf-init-guard-', async (dir) => {
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'flashcards', version: '1.0.0', dependencies: { express: '^4.19.0' }, scripts: { start: 'node src/server.js' } }));
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/server.js'), "import express from 'express'; const app = express(); app.get('/health', (_q,s)=>s.json({ok:true})); app.get('/api/items', (_q,s)=>s.json([])); app.listen(8080);");
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\n');
    await fs.writeFile(path.join(dir, 'docker-compose.yml'), 'services:\n  app:\n    image: test:1\n');
    await fs.writeFile(path.join(dir, 'config_options.yml'), 'options: []\n');
    await fs.writeFile(path.join(dir, '.builder-template.json'), JSON.stringify({ templateId: 'domain-education', originalTemplateUntouched: true }));
    await fs.writeFile(
      path.join(dir, 'public', 'index.html'),
      `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width"></head><body>
        <header><h1>Starter</h1></header>
        <nav><button data-i18n="nav.list">Records</button></nav>
        <button data-i18n="dashboard.viewAll">View all records</button>
        <p>Visual Style (Instant · 0 AI calls)</p>
        <form><label for="n">Name</label><input id="n"><button type="submit">Save</button></form>
        <script>fetch('/api/items');</script>
      </body></html>`,
    );

    const project = { id: 'p-raw', slug: 'flashcards' };
    const projects = { sourceDir: () => dir, get: () => project };

    // Case 1: Deterministic recipe (recipe:i18n) must NEVER mark customized=true
    const recipeRes = await runInitQualityLoop({
      project,
      projects,
      idea: 'Thẻ ghi nhớ học tập',
      templateId: 'domain-education',
      hasAi: true,
      maxRounds: 1,
      improveProject: async () => ({
        outcome: 'DONE',
        provider: 'deterministic-recipe',
        model: 'recipe:i18n',
        files: ['public/index.html', 'public/app.js'],
      }),
      testAndMaybeFix: async () => ({ status: 'passed' }),
    });
    assert.equal(recipeRes.customized, false);
    assert.equal(recipeRes.ok, false);

    // Case 2: Metadata / CSS-only changes must NOT mark customized=true
    const cssMetaRes = await runInitQualityLoop({
      project,
      projects,
      idea: 'Thẻ ghi nhớ học tập',
      templateId: 'domain-education',
      hasAi: true,
      maxRounds: 1,
      improveProject: async () => ({
        outcome: 'DONE',
        files: ['blueprint.json', 'public/styles.css'],
      }),
      testAndMaybeFix: async () => ({ status: 'passed' }),
    });
    assert.equal(cssMetaRes.customized, false);
    assert.equal(cssMetaRes.ok, false);

    // Case 3: Real HTML+JS rewrite WITH residual template leftovers still on disk must stay uncustomized
    const residualRes = await runInitQualityLoop({
      project,
      projects,
      idea: 'Thẻ ghi nhớ học tập',
      templateId: 'domain-education',
      hasAi: true,
      maxRounds: 1,
      improveProject: async () => ({
        outcome: 'DONE',
        files: ['public/index.html', 'public/app.js'],
      }),
      testAndMaybeFix: async () => ({ status: 'passed' }),
    });
    assert.equal(residualRes.customized, false);
    const metaAfter = JSON.parse(await fs.readFile(path.join(dir, '.builder-template.json'), 'utf8'));
    assert.equal(metaAfter.originalTemplateUntouched, true);
  });
});

test('v1.51.5 product-checklist rejects ui_raw_template_leftovers instead of giving 100/100 CUSTOMIZED', async () => {
  await withTmpDir('paf-checklist-raw-', async (dir) => {
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'flashcards', version: '1.0.0', dependencies: { express: '^4.19.0' }, scripts: { start: 'node src/server.js' } }));
    await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\n');
    await fs.writeFile(path.join(dir, 'docker-compose.yml'), 'services:\n  app:\n    image: x:1\n');
    await fs.writeFile(path.join(dir, 'config_options.yml'), 'options: []\n');
    await fs.writeFile(
      path.join(dir, 'src/server.js'),
      "import express from 'express'; const app = express(); app.use(express.json()); app.get('/health',(_q,s)=>s.json({ok:true})); app.get('/api/items',(_q,s)=>s.json([])); app.post('/api/items',(_q,s)=>s.status(201).json({ok:true})); /* writeFile sqlite */ app.listen(8080);",
    );
    await fs.writeFile(
      path.join(dir, 'public/styles.css'),
      '.app-shell{display:grid;gap:12px} @media(max-width:768px){.app-shell{grid-template-columns:1fr}} ' + 'body{font-family:sans-serif;padding:12px;}'.repeat(6),
    );
    await fs.writeFile(
      path.join(dir, 'public/index.html'),
      `<!doctype html><html lang="vi"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Thẻ ghi nhớ học tập</title><link rel="stylesheet" href="/styles.css"></head><body>
        <header><h1>Thẻ ghi nhớ học tập</h1></header>
        <nav><button data-i18n="nav.list">Records</button></nav>
        <button data-i18n="dashboard.viewAll">View all records</button>
        <section><h2>Visual Style (Instant · 0 AI calls)</h2><p>Luyện tập và thống kê tiến độ ghi nhớ thẻ từ vựng hàng ngày.</p></section>
        <form><label for="term">Thuật ngữ</label><input id="term"><button type="submit">Lưu</button></form>
        <script>fetch('/api/items');</script>
      </body></html>`,
    );

    const depth = await evaluateProductDepth(dir, {
      name: 'Thẻ ghi nhớ học tập',
      idea: 'Tạo app thẻ ghi nhớ học tập có chế độ luyện tập và thống kê tiến độ',
    });
    assert.ok(depth.issues.includes('ui_raw_template_leftovers'));
    assert.equal(depth.ok, false);
    assert.equal(depth.tier, 'TEMPLATE_BASELINE_ONLY');
    assert.ok(depth.score <= 48, `Expected capped score <= 48 for raw template leftovers, got ${depth.score}`);
  });
});

test('v1.51.5 deterministicEvaluate blocks false unverified pass on blueprint.json or CSS-only changes for coding tasks', () => {
  const codingTask = { id: 't2', title: 'Xây dựng chế độ luyện tập thẻ và thống kê tiến độ', kind: 'code', spec: { kind: 'feature', goal: 'Implement flashcard quiz mode and progress stats UI + API' } };

  const metaOnly = deterministicEvaluate(codingTask, {
    status: 'passed',
    filesChanged: ['metadata/blueprint.json'],
    checks: [],
    errors: [],
  });
  assert.equal(metaOnly.resolved, false);
  assert.match(metaOnly.reason, /metadata/i);

  const cssOnly = deterministicEvaluate(codingTask, {
    status: 'passed',
    filesChanged: ['public/styles.css'],
    checks: [],
    errors: [],
  });
  assert.equal(cssOnly.resolved, false);
  assert.match(cssOnly.reason, /CSS/i);

  const themeTask = { id: 't-theme', title: 'Đổi màu giao diện sang tím', kind: 'code', spec: { kind: 'theme', goal: 'Đổi theme sang màu tím' } };
  const themePass = deterministicEvaluate(themeTask, {
    status: 'passed',
    filesChanged: ['public/styles.css'],
    checks: [],
    errors: [],
  });
  assert.equal(themePass.resolved, true);
  assert.equal(themePass.decision, 'passed');

  const realCodePass = deterministicEvaluate(codingTask, {
    status: 'passed',
    filesChanged: ['public/index.html', 'public/app.js'],
    checks: [],
    errors: [],
  });
  assert.equal(realCodePass.resolved, true);
  assert.equal(realCodePass.decision, 'passed');
});

test('v1.51.5 allowTemplateRedesign lets first-run customization rewrite starter UI while keeping infra/server protected for weak models', async () => {
  await withTmpDir('paf-redesign-perm-', async (sourceDir) => {
    await fs.mkdir(path.join(sourceDir, 'public'), { recursive: true });
    await fs.mkdir(path.join(sourceDir, 'src'), { recursive: true });
    const bigHtml = `<!doctype html><html><body>${'<p>Starter template</p>'.repeat(40)}</body></html>`;
    const bigServer = `import express from 'express'; const app = express(); app.get('/health', (_q,s)=>s.json({ok:true}));\n// ${'x'.repeat(500)}\n`;
    await fs.writeFile(path.join(sourceDir, 'public/index.html'), bigHtml, 'utf8');
    await fs.writeFile(path.join(sourceDir, 'src/server.js'), bigServer, 'utf8');

    const [normalBlocked] = await runAgentTools({
      sourceDir,
      allowWrite: true,
      preferOverwrite: true,
      isWeakModel: true,
      actions: [{ tool: 'write_file', path: 'public/index.html', content: `${bigHtml}\n<!-- custom -->` }],
    });
    assert.equal(normalBlocked.ok, false);
    assert.equal(normalBlocked.code, 'WEAK_MODEL_CRITICAL_OVERWRITE_BLOCKED');

    const [redesignUiOk] = await runAgentTools({
      sourceDir,
      allowWrite: true,
      preferOverwrite: true,
      isWeakModel: true,
      allowTemplateRedesign: true,
      actions: [{ tool: 'write_file', path: 'public/index.html', content: `<!doctype html><html lang="vi"><body><h1>Thẻ Ghi Nhớ</h1>${'<section>Card</section>'.repeat(45)}</body></html>` }],
    });
    assert.equal(redesignUiOk.ok, true);

    const batchRes = await runSandboxTool(
      {
        tool: 'batch_write_files',
        files: [
          { path: 'public/app.js', content: 'console.log("flashcards");\n' },
          { path: 'src/server.js', content: 'console.log("overwrite attempt");\n' },
        ],
      },
      { sourceDir, allowWrite: true, preferOverwrite: true, isWeakModel: true, allowTemplateRedesign: true },
    );
    assert.equal(batchRes.written.some((w) => w.path === 'public/app.js'), true);
    assert.match(String(batchRes.failed?.[0]?.error || ''), /WEAK_MODEL_CRITICAL_OVERWRITE_BLOCKED/);
  });
});
