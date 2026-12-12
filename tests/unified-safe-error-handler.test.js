import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverCollections, runApiRoundTrip } from '../src/quality/skeleton-guard.js';
import { runInTaskSandbox } from '../src/projects/task-sandbox.js';
import { t } from '../src/i18n/index.js';
import { isNonErrorSummaryMessage, unifyStageErrors } from '../src/panel/error-standard.js';
import { guardDiagnosisAgainstHallucination, recordBuilderFrictionAndAutoTune, getLearnedExcludedRoutes, getSelfAuditReport } from '../src/panel/self-tuner.js';

async function makeTempApp(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'safe-err-test-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, 'utf8');
  }
  return dir;
}

test('runApiRoundTrip tolerates 400 validation on secondary /api/cart when seeded catalog exists', async () => {
  const dir = await makeTempApp({
    'package.json': '{"type":"module"}',
    'src/server.js': `
      import http from 'node:http';
      const server = http.createServer((req, res) => {
        if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
        if (req.url === '/api/menu' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify([{ id: 1, name: 'Tra sua', price: 25000 }]));
        }
        if (req.url === '/api/cart' && req.method === 'POST') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Selected topping is required' }));
        }
        res.writeHead(404); res.end();
      });
      server.listen(process.env.PORT, '127.0.0.1');
    `,
    'public/index.html': `<html><body><button onclick="fetch('/api/cart',{method:'POST'})">Add</button></body></html>`,
  });
  try {
    const rt = await runApiRoundTrip(dir);
    assert.equal(rt.ok, true, `Expected secondary 400 validation with seeded menu to pass, got: ${rt.summary}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('runApiRoundTrip returns Rich Error Envelope (details + serverError + sent keys) on primary failure', async () => {
  const dir = await makeTempApp({
    'package.json': '{"type":"module"}',
    'src/server.js': `
      import http from 'node:http';
      const server = http.createServer((req, res) => {
        if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
        if (req.url === '/api/products' && req.method === 'POST') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'category_id is required' }));
        }
        res.writeHead(404); res.end();
      });
      server.listen(process.env.PORT, '127.0.0.1');
    `,
    'public/index.html': `<html><body><button onclick="fetch('/api/products',{method:'POST'})">Save</button></body></html>`,
  });
  try {
    const rt = await runApiRoundTrip(dir);
    assert.equal(rt.ok, false);
    assert.equal(rt.code, 'API_ROUNDTRIP_FAILED');
    assert.equal(rt.details?.route, '/api/products');
    assert.equal(rt.details?.status, 400);
    assert.equal(rt.details?.serverError, 'category_id is required');
    assert.ok(rt.details?.sentBody && typeof rt.details.sentBody === 'object');
    assert.match(rt.summary, /category_id is required/);
    assert.match(rt.summary, /sent keys:/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('runInTaskSandbox promotes partialCheckpoint when static/runtime checks pass and discards when static fails', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sandbox-ckpt-'));
  const sourceRoot = path.join(root, 'source');
  await fs.mkdir(sourceRoot, { recursive: true });
  await fs.writeFile(path.join(sourceRoot, 'app.js'), 'export const v = 1;\n', 'utf8');
  try {
    const promotedRes = await runInTaskSandbox({
      projectRoot: root,
      sourceRoot,
      jobId: 'ckpt-pass',
      run: async ({ sourcePath }) => {
        await fs.writeFile(path.join(sourcePath, 'app.js'), 'export const v = 2;\n', 'utf8');
        return { status: 'failed', partialCheckpoint: true, staticResult: { status: 'passed' }, runtime: { status: 'passed' } };
      },
    });
    assert.equal(promotedRes.workspaceSandbox?.promoted, true);
    assert.equal(await fs.readFile(path.join(sourceRoot, 'app.js'), 'utf8'), 'export const v = 2;\n');

    const discardedRes = await runInTaskSandbox({
      projectRoot: root,
      sourceRoot,
      jobId: 'ckpt-bad-static',
      run: async ({ sourcePath }) => {
        await fs.writeFile(path.join(sourcePath, 'app.js'), 'export const v = 999;\n', 'utf8');
        return { status: 'failed', partialCheckpoint: true, staticResult: { status: 'failed' }, runtime: { status: 'passed' } };
      },
    });
    assert.equal(discardedRes.workspaceSandbox?.promoted, false);
    assert.equal(await fs.readFile(path.join(sourceRoot, 'app.js'), 'utf8'), 'export const v = 2;\n');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('Safe Exit i18n keys exist and format in both English and Vietnamese', () => {
  const enMsg = t('en', 'dispatcher.safe_exit_notice', { title: 'Demo', code: 'RECOVERY_EXHAUSTED', reason: 'POST /api/cart 400' });
  const viMsg = t('vi', 'dispatcher.safe_exit_notice', { title: 'Demo', code: 'RECOVERY_EXHAUSTED', reason: 'POST /api/cart 400' });
  assert.match(enMsg, /Safe Exit/);
  assert.match(viMsg, /Lối thoát an toàn/);
  assert.notEqual(t('vi', 'dispatcher.safe_exit_keep_label'), 'dispatcher.safe_exit_keep_label');
});


test('unifyStageErrors drops passing 4/4 summaries, drops contradictory stale HTTP 200 monitor signals, and prioritizes root cause', () => {
  assert.equal(isNonErrorSummaryMessage('📋 Nghiệm thu (4/4 đạt):'), true);
  assert.equal(isNonErrorSummaryMessage('✓ Ứng dụng khởi động, phản hồi HTTP 200'), true);
  assert.equal(isNonErrorSummaryMessage('POST /api/menu returned HTTP 404'), false);

  const unified = unifyStageErrors({
    errors: [
      { code: 'NO_CODE_CHANGE', message: 'Builder produced no concrete code changes' },
      { code: 'PREVIEW_FAILED', message: 'POST /api/menu returned HTTP 404: Cannot POST /api/menu' },
    ],
    checks: [{ name: 'browser_qa', pass: true }],
    monitorSignals: [
      { stage: 'verify', message: '📋 Nghiệm thu (4/4 đạt):' },
      { stage: 'run', message: 'Interactive verification failed' },
      { stage: 'run', message: 'POST /api/menu returned HTTP 200' },
    ],
  });
  assert.equal(unified[0].code, 'PREVIEW_FAILED');
  assert.equal(unified.some((e) => /HTTP 200/.test(e.message)), false);
  assert.equal(unified.some((e) => /Nghiệm thu \(4\/4/.test(e.message)), false);
  assert.equal(unified.some((e) => /Interactive verification failed/.test(e.message)), false);
});


test('discoverCollections ignores utility/system routes like /api/backup and /api/export', () => {
  const cols = discoverCollections(`
    app.post('/api/backup', handler);
    app.post('/api/restore', handler);
    app.post('/api/export', handler);
    app.post('/api/products', handler);
    app.get('/api/products', handler);
  `, '');
  assert.deepEqual(cols.map((c) => c.name), ['products']);
});

test('runApiRoundTrip unwraps object error responses (no [object Object]) and ignores DOM element IDs in sentBody', async () => {
  const dir = await makeTempApp({
    'package.json': '{"type":"module"}',
    'src/server.js': `
      import http from 'node:http';
      const server = http.createServer((req, res) => {
        if (req.url === '/health') { res.writeHead(200); return res.end('ok'); }
        if (req.url === '/api/products' && req.method === 'POST') {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: { code: 'INVALID', message: 'stock must be >= 0' } }));
        }
        res.writeHead(404); res.end();
      });
      server.listen(process.env.PORT, '127.0.0.1');
    `,
    'public/index.html': '<html><body><div id="appShell"><button id="themeModeBtn" onclick="fetch(\'/api/products\',{method:\'POST\'})">Save</button><input name="title" /></div></body></html>',
  });
  try {
    const rt = await runApiRoundTrip(dir);
    assert.equal(rt.ok, false);
    assert.equal(rt.details?.serverError, 'stock must be >= 0');
    assert.equal(rt.summary.includes('[object Object]'), false);
    assert.equal('themeModeBtn' in (rt.details?.sentBody || {}), false);
    assert.equal('appShell' in (rt.details?.sentBody || {}), false);
    assert.equal('title' in (rt.details?.sentBody || {}), true);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});


test('Self-Tuner guards against hallucinated route hints and auto-learns non-CRUD 404 routes when UI passes', async () => {
  const guarded = guardDiagnosisAgainstHallucination(
    'Inspect POST /api/products and add express.json().',
    [{ code: 'API_ROUNDTRIP_FAILED', message: 'POST /api/cart returned 400' }],
  );
  assert.equal(guarded.guarded, true);
  assert.match(guarded.hint, /SELF-TUNER GUARD/);
  assert.match(guarded.hint, /POST \/api\/cart/);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'self-tune-'));
  const storeFile = path.join(tmpDir, 'self-tuning.json');
  try {
    await recordBuilderFrictionAndAutoTune({
      errors: [{ code: 'API_ROUNDTRIP_FAILED', message: 'POST /api/send_receipt returned 404 for a sample record.' }],
      checks: [{ name: 'browser_qa', pass: true }],
      missionId: 'm1',
      taskId: 't1',
      hallucinationGuarded: true,
      safeExit: true,
      storePath: storeFile,
    });
    const learned = getLearnedExcludedRoutes(storeFile);
    assert.equal(learned.has('send_receipt'), true);
    const report = getSelfAuditReport(storeFile);
    assert.equal(report.stats.falsePositivesLearned, 1);
    assert.equal(report.stats.hallucinationsGuarded, 1);
    assert.equal(report.stats.loopsPrevented, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
