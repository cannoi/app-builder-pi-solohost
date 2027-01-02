import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { openDb } from '../src/storage/db.js';
import { shouldOptimizeSoloHostFiles, normalizeQuestions, buildDefaultCreateQuestions } from '../src/jobs/pipeline.js';
import { runInitQualityLoop } from '../src/templates/init-loop.js';
import { selectRealTemplate } from '../src/templates/select-real.js';
import { localAnalysis, normalizeAnalysis } from '../src/projects/generator.js';
import { PanelService } from '../src/panel/service.js';
import { builderModeForMissionTask } from '../src/panel/builder-mode.js';
import { buildAcceptancePlan, evaluateAcceptance, diagnoseNoVisualChange } from '../src/jobs/acceptance.js';
import { runPlaywrightE2E } from '../src/testing/playwright.js';
import { fingerprintError } from '../src/dare/fingerprint.js';

const TEMPLATES_DIR = path.resolve('templates');

test('shouldOptimizeSoloHostFiles ignores template customization / UI quality guard prompts', () => {
  const customPrompt = [
    'Customize the selected template for: Quán trà sữa MilkTea',
    'REQUIRED DOMAIN FEATURES: Menu đồ uống, Giỏ hàng, Tính tiền',
    'NOTE: The template already contains starter files; update Dockerfile and docker-compose.yml ONLY if needed.',
    'UI QUALITY GUARD: Keep visible copy clean.',
    'Checklist issues: Add cart drawer.',
  ].join('\n');

  assert.equal(shouldOptimizeSoloHostFiles(customPrompt, { initQualityLoop: false }), false);
  assert.equal(shouldOptimizeSoloHostFiles('config_options.yml', { initQualityLoop: true }), false);
  assert.equal(shouldOptimizeSoloHostFiles('Tối ưu docker-compose.yml và config_options.yml cho SoloHost'), true);
});

test('runInitQualityLoop counts non-solohost customization rather than declaring early pass when only install-kit files changed', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-initloop-cust-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const makeHtml = (brand, bodyExtra) => `<!doctype html><html lang="vi"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><style>
:root{--bg:#0f172a;--fg:#f8fafc;--card:#1e293b}
body{margin:0;background:var(--bg);color:var(--fg);font-family:system-ui,sans-serif}
header{display:flex;justify-content:space-between;align-items:center;padding:16px}
main{display:grid;grid-template-columns:1fr 320px;gap:16px;padding:16px}
.card{background:var(--card);border-radius:12px;padding:16px}
@media (max-width:768px){main{grid-template-columns:1fr}}
</style></head><body><header><h1>${brand}</h1><nav><button type="button" aria-label="Menu">☰</button></nav></header><main><section class="card"><form><label for="item">Tên món</label><input id="item" name="item"/><button type="submit">Lưu</button></form><p>${bodyExtra}</p></section></main><script>fetch("/api/items");document.querySelector("button").addEventListener("click",()=>{});</script></body></html>`;

  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'tmpl', version: '1.0.0', dependencies: { express: '^4.19.0' }, scripts: { start: 'node server.js' } }));
  await fs.writeFile(
    path.join(dir, 'server.js'),
    "import express from 'express';\nconst app = express();\napp.get('/health', (_q, s) => s.json({ ok: true }));\napp.get('/api/items', (_q, s) => s.json([]));\napp.post('/api/items', (_q, s) => s.json({ ok: true }));\napp.listen(8080, '0.0.0.0');\n",
  );
  await fs.writeFile(path.join(dir, 'public', 'index.html'), makeHtml('Template Starter', 'Sample product catalog order checkout settings workspace dashboard analytics report summary list items details'));
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\n');
  await fs.writeFile(path.join(dir, 'docker-compose.yml'), 'services:\n  app:\n    image: x:1\n');
  await fs.writeFile(path.join(dir, 'config_options.yml'), 'options: []\n');

  const projects = { sourceDir: () => dir, get: (p) => p };
  const calls = [];
  const res = await runInitQualityLoop({
    project: { id: 'p1', slug: 'tmpl' },
    projects,
    idea: 'App ban tra sua',
    templateId: 'std-ecommerce-marketplace',
    hasAi: true,
    improveProject: async (_proj, _feedback, _emit, opts) => {
      calls.push(opts);
      if (calls.length === 1) {
        await fs.writeFile(path.join(dir, 'config_options.yml'), 'options: [{name: A}]\n');
        return { outcome: 'APPLIED', files: [{ path: 'config_options.yml' }] };
      }
      await fs.writeFile(
        path.join(dir, 'public', 'index.html'),
        makeHtml('Tra Sua GongCha', 'Menu Tra sua Tran chau Duong den Topping Thach dao Gio hang Dat mon Thanh toan Hoa don'),
      );
      return { outcome: 'APPLIED', files: [{ path: 'public/index.html' }] };
    },
    testAndMaybeFix: async () => ({ status: 'passed' }),
  });

  assert.equal(res.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.initQualityLoop, true);
  assert.equal(res.customized, true);
});

test('normalizeQuestions + buildDefaultCreateQuestions restore product options and upstream domain analysis enriches plans', async () => {
  const norm = normalizeQuestions([
    { id: 'q1', question: 'Chon phong cach?', options: ['Toi', 'Sang'], required: false },
  ]);
  assert.equal(norm.length, 1);
  assert.equal(norm[0].required, true);

  const fallbackVi = buildDefaultCreateQuestions({ idea: 'App ban tra sua', analysis: { domain: 'milk tea shop' }, language: 'Vietnamese' });
  assert.equal(fallbackVi.length, 2);
  assert.ok(fallbackVi.every((q) => q.required === true && q.options.length >= 2));

  const la = localAnalysis('Ứng dụng bán trà sữa có topping và giỏ hàng');
  assert.ok(la.domain);
  assert.ok(Array.isArray(la.entities) && la.entities.length > 0);
  const enriched = normalizeAnalysis('App quản lý nhân sự chấm công', { domain: 'HR' });
  assert.ok(enriched.primary_action);
  assert.ok(Array.isArray(enriched.entities) && enriched.entities.length > 0);

  const milkTea = await selectRealTemplate(TEMPLATES_DIR, 'App ban tra sua', { requireNetworkForThin: false });
  assert.equal(milkTea.templateId, 'std-ecommerce-marketplace');
  const unrelated = await selectRealTemplate(TEMPLATES_DIR, 'Pomodoro focus countdown timer', { requireNetworkForThin: false });
  assert.equal(unrelated.templateId, null);
});

test('PanelService routes Vietnamese multi-feature upgrade requests to full_plan and omits false theme_toggle probe on theme dark mentions', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-routing-'));
  const db = openDb(dir);
  t.after(async () => {
    db.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const repoDir = path.join(dir, 'projects', 'shop');
  await fs.mkdir(path.join(repoDir, 'public'), { recursive: true });
  await fs.writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'shop', version: '1.0.0', scripts: { start: 'node server.js' } }));
  await fs.writeFile(path.join(repoDir, 'server.js'), "import http from 'node:http'; http.createServer((_q, s) => s.end('ok')).listen(8080);\n");
  await fs.writeFile(path.join(repoDir, 'public', 'index.html'), '<!doctype html><html><link rel="stylesheet" href="theme.css"><body><h1>Shop</h1></body></html>');
  await fs.writeFile(path.join(repoDir, 'public', 'theme.css'), 'body { background: #fff; color: #111; }\n');

  const projects = {
    sourceDir: () => repoDir,
    list: () => [{ id: 'proj_shop', slug: 'shop', name: 'Shop' }],
    get: () => ({ id: 'proj_shop', slug: 'shop', name: 'Shop' }),
    bySlug: () => ({ id: 'proj_shop', slug: 'shop', name: 'Shop' }),
  };

  const ai = {
    status: () => ({ configured: true, primary: 'gemini', hub: { connections: [{ id: 'c1', provider: 'gemini', status: 'VERIFIED', models: [{ id: 'gemini-2.5-flash', verified: true }] }] } }),
    async complete({ json }) {
      if (json) {
        return {
          text: JSON.stringify({
            title: 'Nâng cấp hoàn chỉnh Shop',
            tasks: [
              { id: 't1', title: 'Giao diện theme dark', goal: 'Nâng cấp giao diện', kind: 'code', targets: [{ path: 'public/theme.css' }], risk: 'low' },
              { id: 't2', title: 'Giỏ hàng & sản phẩm', goal: 'Hoàn thiện giỏ hàng', kind: 'code', targets: [{ path: 'public/index.html' }], dependsOn: ['t1'], risk: 'low' },
              { id: 't3', title: 'Kiểm thử', goal: 'Verify', kind: 'verify', dependsOn: ['t2'], risk: 'low' },
            ],
          }),
          json: {
            title: 'Nâng cấp hoàn chỉnh Shop',
            tasks: [
              { id: 't1', title: 'Giao diện theme dark', goal: 'Nâng cấp giao diện', kind: 'code', targets: [{ path: 'public/theme.css' }], risk: 'low' },
              { id: 't2', title: 'Giỏ hàng & sản phẩm', goal: 'Hoàn thiện giỏ hàng', kind: 'code', targets: [{ path: 'public/index.html' }], dependsOn: ['t1'], risk: 'low' },
              { id: 't3', title: 'Kiểm thử', goal: 'Verify', kind: 'verify', dependsOn: ['t2'], risk: 'low' },
            ],
          },
          provider: 'gemini',
          model: 'gemini-2.5-flash',
        };
      }
      return { text: 'Đã lập kế hoạch nâng cấp.', provider: 'gemini', model: 'gemini-2.5-flash' };
    },
    async completeJson(opts) {
      return this.complete({ ...opts, json: true });
    },
  };

  const svc = new PanelService({ cfg: { dataDir: dir }, db, ai, projects, jobs: { isBusy: () => false } });
  const r1 = await svc.handleChat({ projectKey: 'proj_shop', message: 'Cho tôi kế hoạch nâng cấp app hoàn chỉnh với theme dark, giỏ hàng, sản phẩm', uiLocale: 'vi' });
  assert.equal(r1.body.lane, 'full_plan');
  assert.equal(r1.body.mission.brief.evidencePack.acceptanceProbes.includes('theme_toggle'), false);

  const r2 = await svc.handleChat({ projectKey: 'proj_shop', message: 'Thêm nút thanh toán nhanh ở trang chủ', uiLocale: 'vi' });
  assert.equal(r2.body.lane, 'quick_fix');
  const firstTask = r2.body.mission.tasks[0];
  assert.equal(builderModeForMissionTask({ missionTitle: r2.body.mission.title, task: firstTask, attempt: 1 }), 'IMPLEMENT');
  assert.equal(builderModeForMissionTask({
    missionTitle: 'Sửa nhanh: Sửa lỗi không lưu đơn hàng',
    task: { title: 'Sửa lỗi lưu đơn', spec: { kind: 'repair', goal: 'Sửa lỗi không lưu đơn hàng' } },
    attempt: 1,
  }), 'DIAGNOSE_AND_FIX');
});

test('acceptance & playwright detect gradient/CSS-var theme changes, skip theme_toggle for general dark-theme prompts, and report control missing instead of file not served', async () => {
  const nonTogglePlan = buildAcceptancePlan({
    feedback: 'Nâng cấp app hoàn chỉnh với theme dark, giỏ hàng, danh sách sản phẩm',
    project: { name: 'Shop' },
    language: 'Vietnamese',
  });
  assert.equal(nonTogglePlan.criteria.some((c) => c.type === 'theme_toggle'), false);

  const togglePlan = buildAcceptancePlan({
    feedback: 'Thêm nút chuyển giao diện sáng/tối đổi màu nền',
    project: { name: 'Shop' },
    language: 'Vietnamese',
  });
  assert.equal(togglePlan.criteria.some((c) => c.type === 'theme_toggle'), true);

  const missingCtrlDiag = diagnoseNoVisualChange({
    targetFiles: ['public/index.html'],
    stylesheets: ['http://127.0.0.1:3000/theme.css'],
    themeAction: { performed: false, changed: false },
    language: 'Vietnamese',
  });
  assert.equal(missingCtrlDiag.some((d) => d.code === 'control_missing' && d.cause === 'control missing'), true);
  assert.equal(missingCtrlDiag.some((d) => d.cause === 'file not served'), false);

  // Gradient / CSS variable theme toggle detection in runPlaywrightE2E
  let isDark = false;
  const page = new EventEmitter();
  page.setDefaultTimeout = () => {};
  page.goto = async () => {};
  page.waitForTimeout = async () => {};
  page.url = () => 'http://127.0.0.1:3000/';
  page.title = async () => 'Gradient App';
  page.keyboard = { press: async () => {} };
  page.mouse = { wheel: async () => {} };
  const makeStyle = (dark) => ({
    backgroundColor: 'rgba(0, 0, 0, 0)',
    backgroundImage: dark ? 'radial-gradient(circle, #0b1020, #111827)' : 'radial-gradient(circle, #ffffff, #f3f4f6)',
    color: 'rgb(20, 20, 20)',
    rootBackgroundColor: 'rgba(0, 0, 0, 0)',
    rootBackgroundImage: 'none',
    cssBgVar: dark ? '#0b1020' : '#ffffff',
    cssSurfaceVar: dark ? '#111827' : '#f9fafb',
    cssTextVar: dark ? '#f9fafb' : '#111827',
    surfaceBg: dark ? 'rgb(17, 24, 39)|none' : 'rgb(249, 250, 251)|none',
    dataTheme: dark ? 'dark' : 'light',
    bodyClass: '',
    htmlClass: '',
  });
  page.evaluate = async (fn) => {
    const src = fn.toString();
    if (src.includes('stylesheets')) {
      return {
        bodyTextLen: 120,
        bodyTextSample: 'Gradient App',
        htmlLen: 200,
        htmlHash: isDark ? 2 : 1,
        buttonCount: 1,
        inputCount: 0,
        canvasCount: 0,
        interactiveCount: 1,
        canvasSig: '',
        bodyComputedStyle: makeStyle(isDark),
        stylesheets: ['/theme.css'],
        scripts: ['/app.js'],
        scrollHeight: 800,
        viewportHeight: 800,
        horizontalOverflow: 0,
        scrollY: 0,
      };
    }
    if (src.includes('data-theme-toggle')) {
      const beforeStyle = makeStyle(isDark);
      isDark = !isDark;
      return { performed: true, target: 'Theme', beforeStyle };
    }
    if (src.includes('csAfter')) return makeStyle(isDark);
    return { performed: false };
  };

  const e2e = await runPlaywrightE2E({
    uiUrl: 'http://127.0.0.1:3000/',
    browserFactory: async () => ({ newPage: async () => page, close: async () => {} }),
    verificationActions: [{ kind: 'theme_toggle', waitMs: 80 }],
    skipInternetProbe: true,
  });
  assert.equal(e2e.evidence.actionResults[0].colorChanged, true);
  const accRes = evaluateAcceptance({ plan: togglePlan, e2e, runtime: { status: 'passed', health: true }, language: 'Vietnamese' });
  assert.equal(accRes.passed, true);
});

test('fingerprintError does not falsely tag browser acceptance preview URLs as DOCKER_LOCALHOST_BIND while keeping container bind detection', () => {
  const previewUiFailure = [
    'Server listening on http://127.0.0.1:41234',
    'FAILED ACCEPTANCE CRITERIA (1):',
    '- [theme_visual_change] Computed styles did not change',
  ].join('\n');
  assert.notEqual(fingerprintError(previewUiFailure), 'DOCKER_LOCALHOST_BIND');

  assert.equal(fingerprintError("app.listen(8080, '127.0.0.1')"), 'DOCKER_LOCALHOST_BIND');
  assert.equal(fingerprintError('listen 3000 127.0.0.1'), 'DOCKER_LOCALHOST_BIND');
  assert.equal(fingerprintError('Listening on 127.0.0.1:8080\nContainer did not become reachable during smoke test'), 'DOCKER_LOCALHOST_BIND');
});
