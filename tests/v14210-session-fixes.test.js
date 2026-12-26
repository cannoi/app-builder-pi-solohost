import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  stripSelectedElementContext,
  isSimpleSelectedElementEdit,
  splitUserSteps,
  classifyFailureLayer,
  inferAction,
} from '../src/scripts/ops.js';
import { evaluateProductDepth } from '../src/jobs/product-checklist.js';
import { buildCustomizePrompt } from '../src/templates/first-run-quality.js';
import { pruneOrphanSandboxes } from '../src/projects/task-sandbox.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { openDb } from '../src/storage/db.js';
import { AIProviderHub, COOLDOWN_TRANSIENT_MS, COOLDOWN_FLASH_TEMP_MS } from '../src/ai/hub/hub.js';

const REAL_PICK_MSG =
  '[Selected UI Element: <div> label="Khối giao diện \\"Coffee & Shop POS\\"" selector="html > body > header > div.brand:nth-of-type(1)" parent="html > body > header" classes="brand" text="Coffee & Shop POS" route="/preview/quan-ca-phe-va-cua/__app__/?v=mxyrvfqy"]\r\nThấy thành " Trăm Xe Máy"';

const SAMPLE_EL = {
  tag: 'div',
  selector: 'html > body > header > div.brand:nth-of-type(1)',
  text: 'Coffee & Shop POS',
  route: '/preview/quan-ca-phe-va-cua/__app__/?v=mxyrvfqy',
};

test('Pick Element context is stripped so route="/preview/..." never hijacks intent to PREVIEW/analyze', () => {
  assert.equal(stripSelectedElementContext(REAL_PICK_MSG), 'Thấy thành " Trăm Xe Máy"');
  assert.notEqual(classifyFailureLayer(REAL_PICK_MSG).layer, 'PREVIEW');
  assert.deepEqual(splitUserSteps(REAL_PICK_MSG), ['Thấy thành " Trăm Xe Máy"']);
  assert.equal(inferAction(REAL_PICK_MSG, { selectedElement: SAMPLE_EL }), 'improve');
  assert.equal(inferAction('Đổi màu nút này sang xanh', { selectedElement: SAMPLE_EL }), 'improve');
  assert.equal(isSimpleSelectedElementEdit(REAL_PICK_MSG, SAMPLE_EL), true);
  assert.equal(isSimpleSelectedElementEdit('', SAMPLE_EL), true);
});

test('isSimpleSelectedElementEdit declines questions, infra commands, and multi-step requests', () => {
  assert.equal(isSimpleSelectedElementEdit('Nút này bị lỗi gì vậy?', SAMPLE_EL), false);
  assert.equal(isSimpleSelectedElementEdit('Publish lên GitHub giúp tôi', SAMPLE_EL), false);
  assert.equal(isSimpleSelectedElementEdit('1. Đổi màu\n2. Thêm bảng SQLite mới', SAMPLE_EL), false);
  assert.equal(isSimpleSelectedElementEdit('Đổi thành Quán Xanh', null), false);
  assert.equal(isSimpleSelectedElementEdit('Kiểm tra bảo mật toàn bộ dự án', SAMPLE_EL), false);
});

test('product-checklist bilingual domain matching accepts real coffee/shop app and still rejects unrelated notes shell', async () => {
  const cafeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-cafe-check-'));
  const flashDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-flash-check-'));
  try {
    await fs.mkdir(path.join(cafeDir, 'public'), { recursive: true });
    await fs.mkdir(path.join(cafeDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(cafeDir, 'package.json'), JSON.stringify({ name: 'cafe-pos', type: 'module', dependencies: { express: '^4.21.2' } }));
    await fs.writeFile(path.join(cafeDir, 'public/index.html'), '<!doctype html><html><head><title>Coffee & Shop POS</title></head><body><header>Coffee & Shop POS</header><main><h1>Menu</h1><section>Cart & Sales Revenue</section><form><input name="name"><button type="submit">Add</button></form></main></body></html>');
    await fs.writeFile(path.join(cafeDir, 'public/styles.css'), 'body{font-family:sans-serif;background:#fff;color:#111}');
    await fs.writeFile(path.join(cafeDir, 'src/server.js'), "import express from 'express'; const app = express(); app.get('/health', (_q, r) => r.json({ok:true})); app.get('/api/products', (_q, r) => r.json([])); app.post('/api/products', (_q, r) => r.status(201).json({}));");
    const cafeDepth = await evaluateProductDepth(cafeDir, {
      name: 'Quán Cà Phê Và Cửa',
      idea: 'Tạo ứng dụng quán cà phê và cửa hàng nhỏ có thực đơn, giỏ hàng và tổng doanh thu ngày',
    });
    assert.ok(cafeDepth.metrics.bilingualDomainHits.includes('ca phe'), `Expected bilingual hit ca phe, got ${JSON.stringify(cafeDepth.metrics)}`);
    assert.ok(!cafeDepth.issues.includes('domain_not_customized'), `Unexpected domain_not_customized: ${cafeDepth.issues}`);

    await fs.mkdir(path.join(flashDir, 'public'), { recursive: true });
    await fs.mkdir(path.join(flashDir, 'src'), { recursive: true });
    await fs.writeFile(path.join(flashDir, 'package.json'), JSON.stringify({ name: 'notes-app', type: 'module', dependencies: { express: '^4.21.2' } }));
    await fs.writeFile(path.join(flashDir, 'public/index.html'), '<!doctype html><html><head><title>Simple Notes</title></head><body><h1>Notes</h1><form><input name="title"><button>Save note</button></form></body></html>');
    await fs.writeFile(path.join(flashDir, 'src/server.js'), "import express from 'express'; const app = express(); app.get('/health', (_q, r) => r.json({ok:true})); app.get('/api/notes', (_q, r) => r.json([]));");
    const flashDepth = await evaluateProductDepth(flashDir, {
      name: 'Study',
      idea: 'Ứng dụng luyện từ vựng tiếng Nhật mỗi ngày',
    });
    assert.ok(flashDepth.issues.includes('domain_not_customized'), 'Unrelated notes app must still fail domain_not_customized');
  } finally {
    await fs.rm(cafeDir, { recursive: true, force: true });
    await fs.rm(flashDir, { recursive: true, force: true });
  }
});

test('buildCustomizePrompt puts mandatory USER LANGUAGE instruction at top', () => {
  const prompt = buildCustomizePrompt({
    idea: 'Quán cà phê nhỏ',
    templateId: 'std-ecommerce-marketplace',
    phase: 1,
    assessment: { score: 80, depth: { score: 80, issues: [] } },
    language: 'Vietnamese',
  });
  assert.match(prompt, /^MANDATORY USER LANGUAGE \(Vietnamese\):/);
  assert.match(prompt, /strictly in Vietnamese/);
});

test('pipeline.js excludes analyze from isolatedMutationJobs, supports fastUiEdit, and stops benign discard warnings', async () => {
  const src = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
  assert.match(src, /const fastUiEdit = !planOnly && !incident\?\.handled && !installFromImage && isSimpleSelectedElementEdit\(message, selectedElement\);/);
  assert.match(src, /if \(!fastUiEdit\) \{\s*chatOrchPlan = await orchestrator\.generatePlan\(/);
  assert.match(src, /LAST_FAILURE_EVIDENCE \(prioritize over stale plans when diagnosing errors\)/);
  assert.match(src, /const benignNoChange = !wasPromoted && changedCount === 0/);
  assert.match(src, /No code changes needed; main project source unchanged\./);
  assert.match(src, /if \(!opts\?\.skipExtraSnapshot\)/);
  assert.doesNotMatch(src, /isolatedMutationJobs = \[[^\]]*'analyze'/);
  assert.match(src, /allowBrowser: opts\?\.fastUiEdit \? false/);
  assert.match(src, /limits: \{ maxIterations: 6, maxToolCalls: 20, maxWrites: 6 \}/);
});

test('pruneOrphanSandboxes removes stale sandbox folders without touching source or metadata', async () => {
  const tmpProjects = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-prune-sb-'));
  try {
    const slugDir = path.join(tmpProjects, 'demo-app');
    const orphanDir = path.join(slugDir, '.builder-sandboxes', 'dead-job-1');
    const srcDir = path.join(slugDir, 'source');
    const metaDir = path.join(slugDir, 'metadata');
    await fs.mkdir(orphanDir, { recursive: true });
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(metaDir, { recursive: true });
    await fs.writeFile(path.join(orphanDir, 'stale.txt'), 'bye');
    await fs.writeFile(path.join(srcDir, 'keep.js'), 'ok');
    await fs.writeFile(path.join(metaDir, 'project.json'), '{}');

    const res = await pruneOrphanSandboxes(tmpProjects, { maxAgeMs: 0 });
    assert.equal(res.removed, 1);
    assert.equal(await fs.readFile(path.join(srcDir, 'keep.js'), 'utf8'), 'ok');
    assert.equal(await fs.readFile(path.join(metaDir, 'project.json'), 'utf8'), '{}');
    await assert.rejects(() => fs.access(orphanDir));
  } finally {
    await fs.rm(tmpProjects, { recursive: true, force: true });
  }
});

test('native-tool-loop tightens history budget and names repeated target path on redirect', async () => {
  const src = await fs.readFile(path.resolve('src/agent/native-tool-loop.js'), 'utf8');
  assert.match(src, /const maxChars = forceWrite \? 7000 : 8000;/);
  assert.match(src, /const repeatedLabels = \[\.\.\.new Set\(work\.map/);
  assert.match(src, /You just repeated the exact same tool call\(s\): \$\{repeatedLabels\}/);
});

test('db.recordBuild and db.recordTestResult persist rows and respect retention pruning', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-db-rec-'));
  let db = null;
  try {
    db = openDb(dir);
    const b = db.recordBuild({ projectId: 'p1', jobId: 'j1', status: 'passed', steps: { static: 'passed' } });
    const t = db.recordTestResult({ projectId: 'p1', jobId: 'j1', status: 'passed', report: { preview: 'passed' } });
    assert.ok(b?.id && t?.id);
    assert.equal(db.all('SELECT * FROM builds WHERE project_id = ?', 'p1').length, 1);
    assert.equal(db.all('SELECT * FROM test_results WHERE project_id = ?', 'p1').length, 1);
    const oldIso = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    db.run('UPDATE builds SET created_at = ? WHERE id = ?', oldIso, b.id);
    db.run('UPDATE test_results SET created_at = ? WHERE id = ?', oldIso, t.id);
    db.pruneRetention(30);
    assert.equal(db.all('SELECT * FROM builds WHERE project_id = ?', 'p1').length, 0);
    assert.equal(db.all('SELECT * FROM test_results WHERE project_id = ?', 'p1').length, 0);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('SnapshotStore deduplicates identical automatic snapshots and caps automatic before-improve retention', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-snap-dedup-'));
  let db = null;
  try {
    db = openDb(path.join(dir, 'data'));
    const projectsDir = path.join(dir, 'projects');
    const srcDir = path.join(projectsDir, 'demo', 'source');
    await fs.mkdir(srcDir, { recursive: true });
    await fs.writeFile(path.join(srcDir, 'index.js'), 'console.log("v1");\n');
    const store = new SnapshotStore({ cfg: { projectsDir, snapshotsKeep: 4 }, db, log: null });
    const project = { id: 'proj-1', slug: 'demo' };

    const s1 = await store.create(project, 'after-generate');
    const s2 = await store.create(project, 'before-improve');
    assert.equal(s2.reused, true);
    assert.equal(s2.id, s1.id);
    assert.equal(store.list('proj-1').length, 1);

    // Permanent reason never deduplicates
    const sManual = await store.create(project, 'manual');
    assert.ok(!sManual.reused);
    assert.notEqual(sManual.id, s1.id);

    // Changed content creates fresh automatic snapshots; retention caps auto before-improve* at 2
    for (let i = 2; i <= 5; i += 1) {
      await fs.writeFile(path.join(srcDir, 'index.js'), `console.log("v${i}");\n`);
      await store.create(project, i % 2 === 0 ? 'before-improve' : 'before-improve-eng');
      await new Promise((r) => setTimeout(r, 15));
    }
    const keptReasons = store.list('proj-1').map((r) => r.reason);
    const autoPreImproveCount = keptReasons.filter((r) => /^before-improve(?:-eng)?$/i.test(r)).length;
    assert.ok(keptReasons.includes('after-generate'), 'baseline must stay protected');
    assert.ok(keptReasons.includes('manual'), 'manual snapshot must stay protected');
    assert.ok(autoPreImproveCount <= 2, `Expected <=2 automatic before-improve snapshots, got ${autoPreImproveCount}: ${keptReasons.join(',')}`);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AIProviderHub uses 90s cooldown for non-503 flash PROVIDER_TEMPORARY_ERROR while keeping 10m COOLDOWN_TRANSIENT_MS', async () => {
  assert.equal(COOLDOWN_TRANSIENT_MS, 10 * 60 * 1000);
  assert.equal(COOLDOWN_FLASH_TEMP_MS, 90 * 1000);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-flash-cd-'));
  try {
    const store = new Map();
    const memDb = {
      setting(k, d) { return store.has(k) ? store.get(k) : d; },
      setSetting(k, v) { store.set(k, v); },
    };
    const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db: memDb });
    hub.upsertConnection({
      id: 'gm-test',
      provider: 'gemini',
      apiKey: 'AIzaFlashTempTest1234567890',
      pricingTier: 'PAID',
      models: [
        { id: 'gemini-flash-latest', verified: true },
        { id: 'gemini-2.5-flash-lite', verified: true },
      ],
    });
    hub.setRouting({ routingMode: 'AUTO', lockPreferredModel: false });
    const attempted = [];
    hub.adapter = () => ({
      complete: async ({ model }) => {
        attempted.push(model);
        if (model === 'gemini-flash-latest') {
          const e = new Error('temporary upstream blip');
          e.classify = { code: 'PROVIDER_TEMPORARY_ERROR', user: 'tmp', retryAfterMs: 0 };
          throw e;
        }
        return { text: 'ok', provider: 'gemini', model };
      },
    });
    const res = await hub.execute({ task: 'GENERAL', prompt: 'hi' });
    assert.ok(attempted.includes('gemini-flash-latest'), `Expected gemini-flash-latest attempt, got ${attempted.join(',')}`);
    assert.equal(res.model, 'gemini-2.5-flash-lite');
    const flashState = hub.state().connections[0].models.find((m) => m.id === 'gemini-flash-latest');
    const cdMs = Number(flashState?.quotaCooldownUntil || 0) - Date.now();
    assert.ok(cdMs > 70_000 && cdMs <= 92_000, `Expected ~90s cooldown on flash temp blip, got ${cdMs}ms`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('public/app.js highlights weak locked models with a 1-click Auto unlock hint using existing i18n keys', async () => {
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  assert.match(appJs, /function isWeakLockedModel\(active\)/);
  assert.match(appJs, /classList\.toggle\('is-weak-locked', weakLocked\)/);
  assert.match(appJs, /id="aiModelQuickAutoBtn"/);
  assert.match(appJs, /selectModelFromPicker\(''\)/);
});

test('Desktop Fullscreen preview covers App Builder with a clear Back button and Escape exit', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  assert.match(html, /id="previewFullscreenBtn"/);
  assert.match(html, /id="previewBackBtn"/);
  assert.match(css, /\.workspaceGrid\.preview-desktop-fullscreen \.previewPane:not\(\[hidden\]\)\s*\{[\s\S]*?position:\s*fixed\s*!important;[\s\S]*?inset:\s*0\s*!important;/);
  assert.match(css, /\.workspaceGrid\.preview-desktop-fullscreen \.previewPane:not\(\[hidden\]\) \.previewBackBtn\s*\{[\s\S]*?display:\s*inline-flex\s*!important;/);
  assert.match(appJs, /function setDesktopFullscreen\(on\)/);
  assert.match(appJs, /previewFullscreenBtn\?\.addEventListener\('click'/);
  assert.match(appJs, /window\.addEventListener\('paf-locale'/);
});

test('Natural responsive layout allows portrait mobile with senior-friendly readability and no forced rotation', async () => {
  const manifest = JSON.parse(await fs.readFile(path.resolve('public/manifest.json'), 'utf8'));
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  assert.equal(manifest.orientation, 'any');
  assert.equal(manifest.display, 'standalone');
  assert.match(html, /<link rel="manifest" href="\/manifest\.json">/);
  assert.doesNotMatch(appJs, /screen\.orientation\.lock/);
  assert.match(css, /@media \(max-width: 639px\), \(orientation: portrait\) and \(max-width: 1023px\)[\s\S]*?\.workspaceGrid\.preview-open\s*\{\s*grid-template-columns:\s*1fr\s*!important;/);
  assert.match(css, /font-size:\s*1rem\s*!important;/);
  assert.match(css, /min-height:\s*44px\s*!important;/);
  assert.match(css, /@media \(min-width: 1024px\), \(orientation: landscape\) and \(min-width: 640px\)/);
  assert.match(appJs, /setPreviewOpen\(isLandscapeDesktop\(\)\);/);
});

test('Model picker popover escapes .topRight overflow clipping on landscape and desktop viewports', async () => {
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');
  const popoverBlock = css.match(/\.aiModelPopover\s*\{[^}]*\}/)?.[0] || '';
  assert.match(popoverBlock, /position:\s*fixed;/);
  assert.doesNotMatch(popoverBlock, /position:\s*absolute;/);
  assert.match(popoverBlock, /z-index:\s*1500;/);
  assert.match(appJs, /window\.visualViewport/);
  assert.match(appJs, /pop\.style\.maxHeight\s*=/);
  assert.match(appJs, /document\.documentElement\.dir\s*===\s*'rtl'/);
  assert.match(appJs, /isShortTouchLandscape/);
  assert.match(appJs, /addEventListener\('orientationchange'/);
  assert.match(appJs, /querySelector\('\.topRight'\)\?\.addEventListener\('scroll'/);
});

