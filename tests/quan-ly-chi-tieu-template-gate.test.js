import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { evaluateProductDepth } from '../src/jobs/product-checklist.js';
import {
  buildAcceptanceMatrix,
  summarizeAcceptanceMatrix,
  acceptanceDisposition,
} from '../src/panel/acceptance-matrix.js';
import { syncTemplateBlueprintMetadata } from '../src/templates/library.js';
import { layoutChecksFromMetrics } from '../src/qa/browser/capabilities/layout.js';
import { runUnifiedVerification } from '../src/qa/orchestrator.js';
import { runBrowserQa } from '../src/qa/browser/engine.js';

const ROOT = process.cwd();
const APP_SOURCE = path.join(ROOT, 'projects', 'quan-ly-chi-tieu-gia', 'source');

test('1. Regression: actual Quản Lý Chi Tiêu Gia source is flagged TEMPLATE_BASELINE_ONLY and blocked from DONE', async () => {
  const depth = await evaluateProductDepth(APP_SOURCE, {
    name: 'Quản Lý Chi Tiêu Gia',
    idea: 'Tạo ứng dụng quản lý chi tiêu gia đình có phân loại thu chi và biểu đồ tháng',
  });
  assert.equal(depth.tier, 'TEMPLATE_BASELINE_ONLY');
  assert.equal(depth.ok, false);
  assert.ok(depth.issues.includes('template_untouched'), `expected template_untouched in ${depth.issues}`);
  assert.ok(depth.issues.includes('ui_raw_template_leftovers'), `expected ui_raw_template_leftovers in ${depth.issues}`);

  const rows = buildAcceptanceMatrix(
    {
      title: 'Tạo ứng dụng quản lý chi tiêu gia đình có phân loại thu chi và biểu đồ tháng',
      goal: 'Tạo ứng dụng quản lý chi tiêu gia đình có phân loại thu chi và biểu đồ tháng',
      language: 'Vietnamese',
      tasks: [
        { id: 't1', kind: 'create', status: 'passed', result: { filesChanged: ['public/index.html'], checks: [{ name: 'static', pass: true }] } },
        { id: 't4_verify', kind: 'verify', status: 'passed', result: { checks: [{ name: 'static', pass: true }] } },
      ],
    },
    { productDepth: depth },
  );
  const pdRow = rows.find((r) => r.id === 'product:domain_customization');
  assert.ok(pdRow, 'must emit product:domain_customization row');
  assert.equal(pdRow.level, 'MUST');
  assert.equal(pdRow.status, 'FAIL');

  const summary = summarizeAcceptanceMatrix(rows);
  assert.equal(summary.fullPass, false);
  const disp = acceptanceDisposition(summary, { maxAdjustmentRounds: 3, adjustmentRound: 0, language: 'Vietnamese' });
  assert.notEqual(disp.action, 'accept', 'must never auto-accept TEMPLATE_BASELINE_ONLY app');
});

test('2. syncTemplateBlueprintMetadata replaces stock template appName/summary in blueprint.json & metadata/blueprint.json', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-bp-sync-'));
  try {
    await fs.mkdir(path.join(tmp, 'metadata'), { recursive: true });
    const stock = {
      version: '1.0',
      appName: 'Personal Finance & Ledger',
      summary: 'Personal Finance & Ledger: Record income, expenses, categories.',
    };
    await fs.writeFile(path.join(tmp, 'blueprint.json'), JSON.stringify(stock, null, 2));
    await fs.writeFile(path.join(tmp, 'metadata', 'blueprint.json'), JSON.stringify(stock, null, 2));

    const updated = await syncTemplateBlueprintMetadata(tmp, {
      appName: 'Quản Lý Chi Tiêu Gia',
      summary: 'Tạo ứng dụng quản lý chi tiêu gia đình có phân loại thu chi và biểu đồ tháng',
      templateName: 'Personal Finance & Ledger',
    });
    assert.deepEqual(updated.sort(), ['blueprint.json', 'metadata/blueprint.json']);
    for (const rel of updated) {
      const parsed = JSON.parse(await fs.readFile(path.join(tmp, rel), 'utf8'));
      assert.equal(parsed.appName, 'Quản Lý Chi Tiêu Gia');
      assert.match(parsed.summary, /quản lý chi tiêu gia đình/i);
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('3. layoutChecksFromMetrics fails on rendered raw i18n keys and empty chart placeholders', () => {
  const checks = layoutChecksFromMetrics({
    bodyTextLen: 245,
    hasMedia: false,
    canvasCount: 0,
    interactiveCount: 8,
    horizontalOverflow: 0,
    blockingOverlays: [],
    spinners: 0,
    loadingText: false,
    rawI18nKeys: ['dashboard.monthlyChart'],
    emptyChartContainers: ['#monthlyChartWrap'],
  }, 'desktop');

  const rawKeyCheck = checks.find((c) => c.id === 'layout:desktop:raw_i18n_key');
  assert.ok(rawKeyCheck, 'must flag raw unresolved i18n key');
  assert.equal(rawKeyCheck.verdict, 'FAIL');
  assert.equal(rawKeyCheck.critical, true);
  assert.match(rawKeyCheck.detail, /dashboard\.monthlyChart/);

  const emptyChartCheck = checks.find((c) => c.id === 'layout:desktop:empty_chart_placeholder');
  assert.ok(emptyChartCheck, 'must flag empty chart placeholder container');
  assert.equal(emptyChartCheck.verdict, 'FAIL');
  assert.equal(emptyChartCheck.critical, true);
  assert.match(emptyChartCheck.detail, /#monthlyChartWrap/);
});

test('4. runUnifiedVerification preserves real chromiumLaunches count in qaEvidence.cost', async () => {
  const fakeRuntime = {
    status: 'passed',
    hostPort: 0,
    e2e: {
      status: 'passed',
      evidence: { browserAvailable: true, loaded: true, consoleErrors: [], pageErrors: [], failedRequests: [] },
      qaEvidence: { cost: { chromiumLaunches: 1 } },
    },
    qaEvidence: { cost: { chromiumLaunches: 1 } },
  };
  const out = await runUnifiedVerification({
    sourceDir: APP_SOURCE,
    project: { id: 'p-test', slug: 'quan-ly-chi-tieu-gia' },
    runtime: fakeRuntime,
    trigger: 'final_mission',
    feedback: 'verify test',
  });
  assert.ok(out.qaEvidence.cost.chromiumLaunches >= 1, `expected chromiumLaunches >= 1, got ${out.qaEvidence.cost.chromiumLaunches}`);
});

test('5. Builder wiring contracts: pipeline & dispatcher prevent false PASS and auto-lock of incomplete stops', async () => {
  const pipeline = await fs.readFile(path.join(ROOT, 'src', 'jobs', 'pipeline.js'), 'utf8');
  const dispatcher = await fs.readFile(path.join(ROOT, 'src', 'panel', 'dispatcher.js'), 'utf8');

  // t1 baseline gate
  assert.match(pipeline, /if \(baselineOnly && aiCustomizationUsable && !hasDownstreamCodeTasks\)/);
  // t4_verify product depth + DOM raw key + empty chart checks
  assert.match(pipeline, /code: 'TEMPLATE_BASELINE_ONLY'/);
  assert.match(pipeline, /code: 'RAW_I18N_KEY_RENDERED'/);
  assert.match(pipeline, /code: 'EMPTY_CHART_CONTAINER'/);
  // runProject persists metadataDir & artifactsDir
  assert.match(pipeline, /metadataDir:\s*projectMetaDir/);
  assert.match(pipeline, /artifactsDir:\s*projectArtifactsDir/);
  // runAgentEdit incomplete stop propagation
  assert.match(pipeline, /const stoppedEarly = !editRes\.ok && \['iteration_limit'/);
  assert.match(pipeline, /outcome:\s*stoppedEarly \? OUTCOMES\.PARTIAL : OUTCOMES\.DONE/);
  assert.match(pipeline, /incomplete:\s*stoppedEarly/);

  // dispatcher fixes
  assert.match(dispatcher, /readMetadata\(projObj,\s*'quality-report\.json'/);
  assert.doesNotMatch(dispatcher, /upe-quality-report\.json/);
  assert.match(dispatcher, /const isIncompleteStop = Boolean\(/);
  assert.match(dispatcher, /evaluateProductDepth\(srcDir/);
  assert.doesNotMatch(dispatcher, /hasI18n:\s*changedFiles\.some\([^)]+\)\s*\|\|\s*true/);
});

test('6. Live Chromium check catches dashboard.monthlyChart & #monthlyChartWrap on real built app (if Chromium available)', async (t) => {
  const http = await import('node:http');
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.json': 'application/json',
  };
  const pubDir = path.join(APP_SOURCE, 'public');
  const blueprint = JSON.parse(await fs.readFile(path.join(APP_SOURCE, 'blueprint.json'), 'utf8'));
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];
    if (urlPath === '/api/meta') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        appName: blueprint.appName,
        blueprint,
        entities: blueprint.entities || [],
        designPreset: blueprint.designPreset || 'solo-modern',
        presets: ['solo-modern'],
        defaultLang: 'vi',
        authRequired: false,
      }));
      return;
    }
    if (urlPath.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, items: [], total: 0, page: 1, totalPages: 1, stats: { total: 0, byStatus: {} } }));
      return;
    }
    const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
    const full = path.join(pubDir, rel);
    try {
      const buf = await fs.readFile(full);
      res.writeHead(200, { 'content-type': mime[path.extname(full)] || 'application/octet-stream' });
      res.end(buf);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const br = await runBrowserQa({
      url: `http://127.0.0.1:${port}/`,
      viewports: ['desktop'],
      captureScreenshots: false,
      timeoutMs: 20000,
    });
    if (br.status === 'NOT_AVAILABLE' || br.browserAvailable === false) {
      t.skip('Chromium unavailable in this environment');
      return;
    }
    assert.ok(Array.isArray(br.initialMetrics?.rawI18nKeys), 'rawI18nKeys array must be collected');
    assert.ok(br.initialMetrics.rawI18nKeys.includes('dashboard.monthlyChart'), `expected dashboard.monthlyChart in ${JSON.stringify(br.initialMetrics.rawI18nKeys)}`);
    assert.ok(Array.isArray(br.initialMetrics?.emptyChartContainers), 'emptyChartContainers array must be collected');
    assert.ok(br.initialMetrics.emptyChartContainers.includes('#monthlyChartWrap'), `expected #monthlyChartWrap in ${JSON.stringify(br.initialMetrics.emptyChartContainers)}`);
    assert.equal(br.ok, false, 'real Chromium QA must FAIL when raw i18n keys and empty chart containers are rendered');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
