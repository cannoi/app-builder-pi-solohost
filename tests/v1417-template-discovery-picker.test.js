import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { syncAppBranding, stampTemplateCustomized } from '../src/quality/backend-foundation.js';
import { detectDemoShellSignals } from '../src/jobs/product-checklist.js';
import { runInitQualityLoop } from '../src/templates/init-loop.js';
import { AIProviderHub, MODEL_REFRESH_TTL_MS } from '../src/ai/hub/hub.js';
import { normalizeSelectedElement, formatSelectedElementBlock } from '../src/shared/selected-element.js';
import { runIntelTool } from '../src/agent/tools/project-intel-tools.js';
import { PanelService } from '../src/panel/service.js';
import { PanelMemory } from '../src/panel/memory.js';

test('syncAppBranding preserves originalTemplateUntouched while stampTemplateCustomized marks appCustomized', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-tpl-flags-'));
  try {
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'package.json'),
      JSON.stringify({ name: 'std-finance-payment', version: '1.0.0' }, null, 2),
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'public', 'index.html'),
      '<!doctype html><html lang="en"><head><title>Template Demo</title></head><body><h1>Template Demo</h1></body></html>',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, '.builder-template.json'),
      JSON.stringify({ templateId: 'std-finance-payment', originalTemplateUntouched: true }),
      'utf8',
    );

    const brandRes = await syncAppBranding(dir, { name: 'Quản Lý Chi Tiêu Gia Đình', slug: 'quan-ly-chi-tieu' });
    assert.ok(brandRes.changed.includes('package.json'));
    const afterBrand = JSON.parse(await fs.readFile(path.join(dir, '.builder-template.json'), 'utf8'));
    assert.equal(afterBrand.originalTemplateUntouched, true, 'syncAppBranding must NOT clear originalTemplateUntouched');
    assert.equal(afterBrand.brandingSynced, true, 'syncAppBranding must set brandingSynced = true');
    assert.ok(afterBrand.brandingSyncedAt, 'syncAppBranding must record brandingSyncedAt');

    const signalsBefore = detectDemoShellSignals({ meta: afterBrand, idea: 'Quản lý thu chi gia đình' });
    assert.ok(signalsBefore.issues.includes('template_untouched'), 'untouched template must still flag template_untouched after branding sync');
    assert.equal(signalsBefore.signals.brandingSynced, true);
    assert.equal(signalsBefore.signals.originalTemplateUntouched, true);

    await stampTemplateCustomized(dir, { reason: 'ai_customized_app' });
    const afterCustom = JSON.parse(await fs.readFile(path.join(dir, '.builder-template.json'), 'utf8'));
    assert.equal(afterCustom.originalTemplateUntouched, false);
    assert.equal(afterCustom.appCustomized, true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('runInitQualityLoop returns ok: false when AI + template makes zero substantive app edits', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-init-block-'));
  try {
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'public', 'index.html'),
      '<!doctype html><html lang="en"><head><title>Template</title></head><body><h1>Template</h1></body></html>',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, '.builder-template.json'),
      JSON.stringify({ templateId: 'std-erp-admin', originalTemplateUntouched: true }),
      'utf8',
    );

    const project = { id: 'p-test', slug: 'p-test', name: 'Quản Lý Tồn Kho' };
    const projects = {
      sourceDir: () => dir,
      get: () => project,
    };

    const res = await runInitQualityLoop({
      project,
      projects,
      idea: 'Quản lý tồn kho cửa hàng',
      templateId: 'std-erp-admin',
      hasAi: true,
      maxRounds: 1,
      improveProject: async () => ({ ok: false, filesChanged: 0, message: 'No changes made' }),
      testAndMaybeFix: async () => ({ ok: true, checks: [] }),
    });

    assert.equal(res.ok, false, 'init loop must NOT report ok:true when AI+template changed 0 files');
    assert.equal(res.customized, false);
    assert.equal(res.appFilesChanged, 0);
    assert.ok(res.blockedReason);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('AIProviderHub uses 24h TTL, tracks discovery freshness, and refreshes stale connections', async () => {
  assert.equal(MODEL_REFRESH_TTL_MS, 24 * 60 * 60 * 1000);
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-hub-24h-'));
  try {
    const storeMap = new Map();
    const db = {
      setting: (k, d) => (storeMap.has(k) ? storeMap.get(k) : d),
      setSetting: (k, v) => { storeMap.set(k, v); },
    };
    const hub = new AIProviderHub({ cfg: { dataDir, ai: {} }, db, log: { info() {}, warn() {} } });

    const oldIso = new Date(Date.now() - (MODEL_REFRESH_TTL_MS + 60_000)).toISOString();
    const freshIso = new Date().toISOString();
    hub.vault.set('ref-stale', 'AIzaTestKey123456');
    hub.vault.set('ref-fresh', 'sk-test-123456');
    hub.save({
      mode: 'SELECTED',
      routingMode: 'AUTO',
      connections: [
        {
          id: 'conn-stale',
          provider: 'gemini',
          label: 'Gemini Key',
          credentialRef: 'ref-stale',
          keys: [{ ref: 'ref-stale', label: 'Default', addedAt: oldIso, revoked: false, fail401Count: 0 }],
          status: 'VALID',
          healthState: 'READY',
          models: [{ id: 'gemini-2.5-pro', capability: 'tool-calling', tier: 'S' }],
          lastDiscoveryAt: oldIso,
          modelSource: 'live',
        },
        {
          id: 'conn-fresh',
          provider: 'deepseek',
          label: 'DeepSeek Key',
          credentialRef: 'ref-fresh',
          keys: [{ ref: 'ref-fresh', label: 'Default', addedAt: freshIso, revoked: false, fail401Count: 0 }],
          status: 'VALID',
          healthState: 'READY',
          models: [{ id: 'deepseek-chat', capability: 'tool-calling', tier: 'A' }],
          lastDiscoveryAt: freshIso,
          modelSource: 'live',
        },
      ],
    });

    const pub = hub.publicState();
    const pubStale = pub.connections.find((c) => c.id === 'conn-stale');
    const pubFresh = pub.connections.find((c) => c.id === 'conn-fresh');
    assert.equal(pubStale.modelsStale, true);
    assert.equal(pubFresh.modelsStale, false);
    assert.equal(pubStale.modelSource, 'live');

    const refreshedIds = [];
    hub.discover = async (conn) => {
      refreshedIds.push(conn.id);
      return conn.models;
    };
    const result = await hub.refreshStaleConnections();
    assert.deepEqual(refreshedIds, ['conn-stale'], 'only stale connections should be refreshed');
    assert.equal(result.checked, 1);
    assert.equal(result.results[0].ok, true);
    assert.equal(result.results[0].count, 1);

    assert.equal(typeof hub.startDailyRefresh, 'function');
    assert.equal(typeof hub.stopDailyRefresh, 'function');
    hub.stopDailyRefresh();
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('normalizeSelectedElement bridges legacy and enriched schemas and runInspectSelectedElement matches attributes', async () => {
  const legacy = normalizeSelectedElement(JSON.stringify({
    tag: 'button',
    kind: 'button',
    id: 'btnSave',
    className: 'btn btn-primary save-cta',
    selector: '#form > button#btnSave',
    text: 'Lưu giao dịch',
    rect: { x: 10, y: 20, w: 140, h: 44 },
  }));
  assert.equal(legacy.classes, 'btn btn-primary save-cta');
  assert.deepEqual(legacy.rect, { x: 10, y: 20, width: 140, height: 44 });

  const enriched = normalizeSelectedElement({
    tag: 'button',
    id: 'checkoutBtn',
    classes: 'cta-main',
    parentSelector: '#cartPanel',
    route: '/orders#summary',
    rect: { x: 4, y: 8, width: 160, height: 48 },
    attributes: { 'data-testid': 'checkout-submit', 'aria-label': 'Thanh toán đơn hàng', ignored: 'nope' },
    computed: { color: 'rgb(255, 255, 255)', backgroundColor: 'rgb(15, 118, 110)', secret: 'x' },
    htmlSnippet: '<button data-testid="checkout-submit">Thanh toán</button>',
  });
  assert.deepEqual(enriched.attributes, { 'data-testid': 'checkout-submit', 'aria-label': 'Thanh toán đơn hàng' });
  assert.equal(enriched.computed.secret, undefined);
  assert.equal(enriched.route, '/orders#summary');

  const block = formatSelectedElementBlock(enriched, { sourceMatches: [{ path: 'public/index.html', hits: [{ line: 12, match: 'attr:data-testid:checkout-submit' }] }] });
  assert.match(block, /SELECTED UI ELEMENT/);
  assert.match(block, /checkout-submit/);
  assert.match(block, /public\/index\.html/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-picker-intel-'));
  try {
    await fs.mkdir(path.join(dir, 'public'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'public', 'index.html'),
      '<!doctype html><html><body><div id="cartPanel">\n<button data-testid="checkout-submit" class="cta-main">Thanh toán</button>\n</div></body></html>',
      'utf8',
    );
    const hit = await runIntelTool(
      { tool: 'inspect_selected_element', tag: 'button', attributes: { 'data-testid': 'checkout-submit' }, className: 'cta-main', rect: { w: 120, h: 44 } },
      { sourceDir: dir },
    );
    assert.equal(hit.ok, true);
    assert.equal(hit.sourceMatches[0].path, 'public/index.html');
    assert.equal(hit.selectedElement.classes, 'cta-main');
    assert.equal(hit.selectedElement.rect.width, 120);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('PanelService.handleChat preserves selectedElement, resolves sourceMatches, and injects locked target into prompt', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-panel-sel-'));
  try {
    const srcDir = path.join(dir, 'source');
    await fs.mkdir(path.join(srcDir, 'public'), { recursive: true });
    await fs.writeFile(
      path.join(srcDir, 'public', 'index.html'),
      '<html><body><button id="addExpenseBtn" data-testid="add-expense" class="btn-add">Thêm khoản chi</button></body></html>',
      'utf8',
    );
    const dbMap = new Map();
    const memory = new PanelMemory({
      settings: { get: (k, d) => dbMap.get(k) ?? d, set: (k, v) => dbMap.set(k, v) },
    });
    const fakeProj = { id: 'proj-exp', slug: 'proj-exp', name: 'Chi Tiêu' };
    const fakeProjects = {
      get: (id) => (id === 'proj-exp' ? fakeProj : null),
      list: () => [fakeProj],
      sourceDir: () => srcDir,
      projectDir: () => dir,
    };
    let capturedPrompt = '';
    const fakeAi = {
      status: () => ({ configured: true, primary: 'gemini' }),
      isConfigured: () => true,
      hub: { selectedModels: () => [{ provider: 'gemini', model: 'gemini-2.5-pro' }] },
      complete: async ({ prompt }) => {
        capturedPrompt = prompt;
        return { text: 'Kế hoạch sửa nút #addExpenseBtn đã sẵn sàng.', provider: 'gemini', model: 'gemini-2.5-pro' };
      },
    };
    const svc = new PanelService({ ai: fakeAi, projects: fakeProjects, memory, log: { warn() {}, info() {} } });
    const resp = await svc.handleChat({
      projectKey: 'proj-exp',
      message: 'Đổi màu nút này sang xanh ngọc',
      uiLocale: 'vi',
      context: {
        projectId: 'proj-exp',
        isCoordinatorPlan: true,
        selectedElement: {
          tag: 'button',
          id: 'addExpenseBtn',
          className: 'btn-add',
          text: 'Thêm khoản chi',
          rect: { x: 20, y: 80, w: 150, h: 44 },
          attributes: { 'data-testid': 'add-expense' },
        },
      },
    });
    assert.equal(resp.status, 200);
    assert.equal(resp.body.ok, true);
    assert.equal(resp.body.selectedElement.classes, 'btn-add');
    assert.equal(resp.body.selectedElement.rect.width, 150);
    assert.match(capturedPrompt, /SELECTED UI ELEMENT \(LOCKED TARGET\)/);
    assert.match(capturedPrompt, /addExpenseBtn/);
    assert.match(capturedPrompt, /public\/index\.html/);
    assert.ok(resp.body.toolTrace.some((t) => t.tool === 'inspect_selected_element' && t.ok));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('mobile fullscreen preview CSS overrides relative cascade and Back button is wired', async () => {
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  const css = await fs.readFile(path.resolve('public/styles.css'), 'utf8');
  const appJs = await fs.readFile(path.resolve('public/app.js'), 'utf8');

  assert.match(html, /id="previewBackBtn"/);
  const relPos = css.indexOf('.previewPane { position: relative;');
  const marker = '/* Full-screen mobile & portrait Preview page';
  const mobileOverlayPos = css.indexOf(marker);
  assert.ok(relPos > 0, 'baseline .previewPane relative rule expected');
  assert.ok(mobileOverlayPos > relPos, 'fullscreen mobile overlay block must appear AFTER .previewPane { position: relative }');
  const tail = css.slice(mobileOverlayPos);
  assert.match(tail, /position:\s*fixed\s*!important/);
  assert.match(tail, /100dvh\s*!important/);
  assert.match(appJs, /previewBackBtn\?\.addEventListener\('click'/);
  assert.match(appJs, /document\.body\.classList\.toggle\('mobile-preview-active'/);
  assert.match(appJs, /ev\.key === 'Escape'/);
});
