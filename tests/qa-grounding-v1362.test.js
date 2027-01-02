import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';

import {
  inspectAppDatabase,
  detectSeedDrift,
  evaluatePostEditGrounding,
  isDataOrSeedRequest,
  isImageAssetRequest,
  formatSeedRealityHint,
} from '../src/runtime/app-data-inspector.js';
import { PanelReadTools } from '../src/panel/tools.js';
import { registerPreviewSession, unregisterPreviewSession } from '../src/runtime/preview-gateway.js';
import { collectDomLayoutMetrics } from '../src/qa/browser/capabilities/layout.js';
import { acquireSharedBrowser, releaseSharedBrowser, closeSharedBrowser } from '../src/qa/browser/engine.js';
import { createEvidenceCheck } from '../src/qa/evidence.js';
import { canAttemptRepair, createTaskBudget } from '../src/qa/repair-controller.js';
import {
  isBugFeedbackMessage,
  isQuickFixMessage,
  isRepairRequestMessage,
} from '../src/panel/service.js';
import { resolveEffectiveLanguage } from '../src/ai/language.js';
import { runBackendQa } from '../src/testing/backend-qa.js';
import { createPreviewHandler } from '../src/preview.js';

function createTempDir(prefix = 'qa-ground-v1362-') {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

function listenHttp(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      resolve({
        server: srv,
        port: addr.port,
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

test('1. inspectAppDatabase reads SQLite & JSON read-only, redacts secrets, and blocks symlink escapes', async (t) => {
  const dir = await createTempDir();
  const outside = await createTempDir('qa-ground-outside-');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  await fs.mkdir(path.join(dir, 'data'), { recursive: true });
  const dbPath = path.join(dir, 'data', 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE menu (id INTEGER PRIMARY KEY, name TEXT, price INTEGER);
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, api_key TEXT);
  `);
  for (let i = 1; i <= 6; i += 1) {
    db.prepare('INSERT INTO menu (name, price) VALUES (?, ?)').run(`Drink ${i}`, 4000 + i * 100);
  }
  db.prepare('INSERT INTO users (username, password_hash, api_key) VALUES (?, ?, ?)').run(
    'alice',
    'scrypt$supersecret',
    'sk-live-1234567890abcdef1234567890abcdef',
  );
  db.close();

  await fs.writeFile(path.join(dir, 'data', 'settings.json'), JSON.stringify({ items: [1, 2, 3] }), 'utf8');

  // Create an outside SQLite file and symlink it into data/
  const outsideDb = new DatabaseSync(path.join(outside, 'leak.db'));
  outsideDb.exec("CREATE TABLE secrets (val TEXT); INSERT INTO secrets VALUES ('do-not-read');");
  outsideDb.close();
  await fs.symlink(path.join(outside, 'leak.db'), path.join(dir, 'data', 'escape.db'));

  const res = await inspectAppDatabase(dir, { sampleLimit: 3 });
  assert.equal(res.ok, true);
  assert.equal(res.tableCounts.menu, 6);
  assert.equal(res.tableCounts.users, 1);
  assert.equal(res.databases.length, 1, 'symlink escaping project root must be ignored');
  const usersTable = res.databases[0].tables.find((tb) => tb.name === 'users');
  assert.equal(usersTable.sampleRows[0].password_hash, '[REDACTED]');
  assert.equal(usersTable.sampleRows[0].api_key, '[REDACTED]');
  assert.equal(usersTable.sampleRows[0].username, 'alice');
  const menuTable = res.databases[0].tables.find((tb) => tb.name === 'menu');
  assert.equal(menuTable.sampleRows.length, 3);
  assert.equal(res.jsonStores.length, 1);
  assert.equal(res.jsonStores[0].collections.items, 3);
});

test('2. detectSeedDrift catches if(count === 0) trap (inline & hoisted) and clears once DB catches up', async (t) => {
  const dir = await createTempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'data'), { recursive: true });

  const db = new DatabaseSync(path.join(dir, 'data', 'app.db'));
  db.exec('CREATE TABLE menu (id INTEGER PRIMARY KEY, name TEXT);');
  for (let i = 1; i <= 6; i += 1) {
    db.prepare('INSERT INTO menu (name) VALUES (?)').run(`Item ${i}`);
  }
  db.close();

  const items10 = Array.from({ length: 10 }, (_, i) => `  { name: 'Item ${i + 1}' }`).join(',\n');
  await fs.writeFile(
    path.join(dir, 'src', 'server.js'),
    `import path from 'node:path';
const DATA_DIR = path.join(process.cwd(), 'data');
const menuCountRow = db.prepare('SELECT COUNT(*) AS count FROM menu').get();
if (menuCountRow.count === 0) {
  const seedMenu = [\n${items10}\n  ];
  const stmt = db.prepare('INSERT INTO menu (name) VALUES (?)');
  for (const m of seedMenu) stmt.run(m.name);
}
`,
    'utf8',
  );

  const drift = await detectSeedDrift(dir);
  assert.equal(drift.hasDrift, true);
  assert.equal(drift.drifted.length, 1);
  assert.equal(drift.drifted[0].table, 'menu');
  assert.equal(drift.drifted[0].seedCount, 10);
  assert.equal(drift.drifted[0].dbCount, 6);
  assert.deepEqual(drift.hardcodesDataDirFiles, ['src/server.js']);

  const hint = formatSeedRealityHint(drift, await inspectAppDatabase(dir));
  assert.match(hint, /SEED DRIFT DETECTED/);
  assert.match(hint, /idempotent/i);

  // Hoisted array variant
  await fs.writeFile(
    path.join(dir, 'src', 'server.js'),
    `const seedMenu = [\n${items10}\n];
const row = db.prepare('SELECT COUNT(*) AS count FROM menu').get();
if (!row.count) {
  seedMenu.forEach((m) => db.prepare('INSERT INTO menu (name) VALUES (?)').run(m.name));
}
`,
    'utf8',
  );
  const hoistedDrift = await detectSeedDrift(dir);
  assert.equal(hoistedDrift.hasDrift, true);
  assert.equal(hoistedDrift.drifted[0].seedCount, 10);

  // Once DB reaches 10 rows, drift clears
  const db2 = new DatabaseSync(path.join(dir, 'data', 'app.db'));
  for (let i = 7; i <= 10; i += 1) {
    db2.prepare('INSERT INTO menu (name) VALUES (?)').run(`Item ${i}`);
  }
  db2.close();
  const cleared = await detectSeedDrift(dir);
  assert.equal(cleared.hasDrift, false);
});

test('3. evaluatePostEditGrounding flags seed drift & missing/broken images and integrates with canAttemptRepair', async (t) => {
  const dir = await createTempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'data'), { recursive: true });

  const db = new DatabaseSync(path.join(dir, 'data', 'app.db'));
  db.exec('CREATE TABLE menu (id INTEGER PRIMARY KEY, name TEXT);');
  for (let i = 1; i <= 6; i += 1) db.prepare('INSERT INTO menu (name) VALUES (?)').run(`Item ${i}`);
  db.close();

  const items10 = Array.from({ length: 10 }, (_, i) => `{ name: 'Item ${i + 1}' }`).join(', ');
  await fs.writeFile(
    path.join(dir, 'src', 'server.js'),
    `if (count === 0) { const arr = [${items10}]; for (const x of arr) db.prepare('INSERT INTO menu (name) VALUES (?)').run(x.name); }\n`,
    'utf8',
  );

  const baseline = { guardedSeeds: [{ table: 'menu', seedCount: 6, dbCount: 6 }] };
  const fails = await evaluatePostEditGrounding({
    sourceDir: dir,
    cleanRequest: 'Thêm các món trà sữa phổ biến kèm ảnh và mô tả',
    touchedPaths: ['src/server.js', 'public/app.js'],
    baselineSeedDrift: baseline,
    runtime: {
      status: 'passed',
      e2e: {
        status: 'passed',
        evidence: { browserAvailable: true, initialMetrics: { imgTagCount: 0, brokenImageCount: 0 } },
      },
    },
  });
  const codes = fails.map((f) => f.code).sort();
  assert.deepEqual(codes, ['MISSING_OR_BROKEN_IMAGES', 'SEED_DRIFT_NOT_APPLIED']);

  // Wire into canAttemptRepair and confirm repair retry is allowed
  const qaEvidence = {
    checks: [
      createEvidenceCheck({ id: 'boot:ok', layer: 'browser', verdict: 'PASS', origin: 'APP', relation: 'IN_SCOPE', detail: 'ok' }),
      ...fails.map((g) => createEvidenceCheck({
        id: `grounding:${g.code.toLowerCase()}`,
        criterionId: g.criterionId,
        layer: g.layer,
        verdict: 'FAIL',
        severity: 'HIGH',
        origin: 'APP',
        relation: 'IN_SCOPE',
        kind: g.code.toLowerCase(),
        detail: g.message,
        critical: true,
      })),
    ],
  };
  const guard = canAttemptRepair({
    qaEvidence,
    errorText: fails.map((f) => f.message).join('\n'),
    budget: createTaskBudget({ maxLoops: 2, maxAiCalls: 4 }),
    seenFingerprints: new Set(),
    strategy: 'improve:0',
    hasAiConfigured: true,
    attempt: 0,
  });
  assert.equal(guard.allow, true);
  assert.equal(guard.allowAi, true);

  // Broken image detected
  const broken = await evaluatePostEditGrounding({
    sourceDir: dir,
    cleanRequest: 'Add product photos',
    touchedPaths: ['public/app.js'],
    runtime: {
      status: 'passed',
      e2e: { status: 'passed', evidence: { browserAvailable: true, initialMetrics: { imgTagCount: 4, brokenImageCount: 2 } } },
    },
  });
  assert.deepEqual(broken.map((f) => f.code), ['MISSING_OR_BROKEN_IMAGES']);

  // Dark-mode request must NOT trigger seed/image guards
  const darkOk = await evaluatePostEditGrounding({
    sourceDir: dir,
    cleanRequest: 'Thêm giao diện tối',
    touchedPaths: ['src/server.js', 'public/styles.css'],
    baselineSeedDrift: baseline,
    runtime: {
      status: 'passed',
      e2e: { status: 'passed', evidence: { browserAvailable: true, initialMetrics: { imgTagCount: 0, brokenImageCount: 0 } } },
    },
  });
  assert.equal(darkOk.length, 0);
});

test('4. PanelReadTools resolves live preview-gateway over stale runtime.json, fetches same-origin API, and blocks external URLs', async (t) => {
  const dir = await createTempDir();
  const slug = `test-ground-${Date.now()}`;
  const liveSrv = await listenHttp((req, res) => {
    if (req.url === '/api/menu') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([
        { id: 1, name: 'Classic', token: 'secret-token-xyz' },
        { id: 2, name: 'Taro' },
        { id: 3, name: 'Matcha' },
      ]));
      return;
    }
    res.writeHead(404);
    res.end('nope');
  });
  t.after(async () => {
    unregisterPreviewSession(slug);
    await liveSrv.close();
    await fs.rm(dir, { recursive: true, force: true });
  });

  await fs.mkdir(path.join(dir, 'data'), { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'data', 'app.db'));
  db.exec("CREATE TABLE menu (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO menu (name) VALUES ('A'), ('B');");
  db.close();

  const project = { id: 'p1', slug, name: 'Demo' };
  const projects = {
    get: (id) => (id === 'p1' || id === slug ? project : null),
    sourceDir: () => dir,
    projectDir: () => dir,
    readMetadata: async (_p, name, fallback) => {
      if (name === 'runtime.json') return { status: 'failed', hostPort: 59997, url: 'http://127.0.0.1:59997/' };
      return fallback;
    },
  };
  const tools = new PanelReadTools({ projects });

  // Without gateway session, stale runtime.json is detected as not live
  const staleRt = await tools.run('get_runtime', { projectId: 'p1' }, { boundProjectKey: 'p1' });
  assert.equal(staleRt.isLive, false);
  assert.equal(staleRt.staleRuntimeUrl, 'http://127.0.0.1:59997/');

  // Register live gateway session -> preferred over stale runtime.json
  registerPreviewSession(slug, { upstream: liveSrv.url, hostPort: liveSrv.port, engine: 'native-preview' });
  const resolved = await tools.resolveLivePreviewUrl(project, { hostPort: 59997, url: 'http://127.0.0.1:59997/' }, { verifyTcp: true });
  assert.equal(resolved.source, 'preview-gateway');
  assert.equal(resolved.isLive, true);
  assert.equal(resolved.url, `${liveSrv.url}/`);

  const apiRes = await tools.run('fetch_preview_api', { projectId: 'p1', path: '/api/menu' }, { boundProjectKey: 'p1' });
  assert.equal(apiRes.ok, true);
  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.isArray, true);
  assert.equal(apiRes.itemCount, 3);
  assert.equal(apiRes.sample[0].name, 'Classic');

  await assert.rejects(() => tools.run('fetch_preview_api', { projectId: 'p1', path: 'https://example.com/api' }, { boundProjectKey: 'p1' }), /BAD_INPUT|same-origin/i);
  await assert.rejects(() => tools.run('fetch_preview_api', { projectId: 'p1', path: '//example.com/api' }, { boundProjectKey: 'p1' }), /BAD_INPUT|same-origin/i);
  await assert.rejects(() => tools.run('fetch_preview_api', { projectId: 'p1', path: 'api/menu' }, { boundProjectKey: 'p1' }), /BAD_INPUT|same-origin/i);

  const dbRes = await tools.run('inspect_app_db', { projectId: 'p1' }, { boundProjectKey: 'p1' });
  assert.equal(dbRes.ok, true);
  assert.equal(dbRes.tableCounts.menu, 2);
  assert.match(dbRes.fenced, /<<<UNTRUSTED_DATA label="app_db">>>/);
});

test('5. collectDomLayoutMetrics excludes .paf-made-by watermark and reports image/list/empty/heading counts', async (t) => {
  const srv = await listenHttp((req, res) => {
    if (req.url === '/ok.svg') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' });
      res.end('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="teal"/></svg>');
      return;
    }
    if (req.url === '/broken.png') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('missing');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>
      <a class="paf-made-by"><img src="/ok.svg" width="20" height="20" alt="badge"></a>
      <main>
        <h1>Menu</h1>
        <div class="menu-card"><h3 class="card-title">Oolong</h3><img src="/ok.svg" width="80" height="80"></div>
        <div class="menu-card"><h3 class="card-title">Taro</h3><img src="/broken.png" width="80" height="80"></div>
        <div class="menu-card"><h3 class="card-title">Matcha</h3><svg width="40" height="40"><circle cx="20" cy="20" r="18"/></svg></div>
        <div class="empty-state">No reviews yet</div>
      </main>
    </body></html>`);
  });
  let page;
  let acquired = false;
  t.after(async () => {
    await page?.close().catch(() => {});
    if (acquired) releaseSharedBrowser();
    await closeSharedBrowser().catch(() => {});
    await srv.close();
  });
  const browser = await acquireSharedBrowser({ headless: true });
  acquired = true;
  page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(srv.url, { waitUntil: 'networkidle' });
  const metrics = await collectDomLayoutMetrics(page);
  assert.equal(metrics.imgTagCount, 2, 'must exclude .paf-made-by badge img');
  assert.equal(metrics.brokenImageCount, 1);
  assert.equal(metrics.imageCount, 3, '2 visible imgs + 1 >=24px svg');
  assert.equal(metrics.listItemCount, 3);
  assert.ok(metrics.emptyStateTexts.some((s) => s.includes('No reviews yet')));
  assert.ok(metrics.headings.includes('Oolong'));

  // Watermark-only page must have hasMedia=false, imgTagCount=0
  await page.setContent('<a class="paf-made-by"><img src="data:image/svg+xml;utf8,<svg xmlns=\'http://www.w3.org/2000/svg\' width=\'16\' height=\'16\'/>" width="16" height="16"></a>');
  const wmOnly = await collectDomLayoutMetrics(page);
  assert.equal(wmOnly.hasMedia, false);
  assert.equal(wmOnly.imgTagCount, 0);
});

test('6. panel routing, typo handling, and clean language resolution', async () => {
  assert.equal(isBugFeedbackMessage('Tôi chưa thấy danh sách các món trà sữa hiển thị trên giao diện'), true);
  assert.equal(isBugFeedbackMessage('The products are not showing on the page'), true);
  assert.equal(isQuickFixMessage('Thêm các món trà sữa phổ biến kèm ảnh và mô tả'), true);
  assert.equal(isQuickFixMessage('Thêm các món trà sửa phổ biến, kèm ảnh và mô tả'), true);
  assert.equal(isQuickFixMessage('Thực sự chưa có danh sách trà sữa => hãy kiểm tra kỹ và cho plan để fix'), false);
  assert.equal(isRepairRequestMessage('Thêm các món trà sửa phổ biến, kèm ảnh và mô tả'), false);
  assert.equal(isRepairRequestMessage('Hãy sửa lỗi nút đặt hàng'), true);
  assert.equal(isDataOrSeedRequest('Thêm các món trà sữa phổ biến kèm ảnh và mô tả'), true);
  assert.equal(isImageAssetRequest('Thêm các món trà sữa phổ biến kèm ảnh và mô tả'), true);

  // Language stays Vietnamese when clean goal is passed instead of Korean-polluted scopedPrompt
  const polluted = 'Goal: Thêm các món trà sữa.\nEvidence: *오리지널 밀크티*, *타로 밀크티*';
  const cleanGoal = 'Thêm các món trà sữa phổ biến kèm ảnh và mô tả';
  assert.equal(resolveEffectiveLanguage({ message: polluted }), 'Korean');
  assert.equal(resolveEffectiveLanguage({ message: cleanGoal }), 'Vietnamese');

  // Verify pipeline.js honors opts.langOpts.message and service.js does not dump Coordinator findings into quickTasks goal
  const [pipelineSrc, serviceSrc] = await Promise.all([
    fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8'),
    fs.readFile(path.resolve('src/panel/service.js'), 'utf8'),
  ]);
  assert.match(pipelineSrc, /improveProject\(project,\s*scopedPrompt[\s\S]{0,1200}langOpts:\s*\{\s*message:\s*String\(spec\.displayGoal \|\| payload\.missionGoal \|\| goalText\)/);
  assert.match(pipelineSrc, /const cleanUserRequest = String\(opts\?\.langOpts\?\.message \|\| feedback \|\| ''\)\.trim\(\);/);
  assert.match(pipelineSrc, /message:\s*cleanUserRequest,/);
  assert.match(pipelineSrc, /saveMetadata\(project,\s*'runtime\.json',\s*\{\s*\.\.\.\(prevMeta/);
  assert.doesNotMatch(serviceSrc, /Coordinator findings:\s*\$\{safeReply/);
});

test('7. runBackendQa restores source/data/app.db when app ignores process.env.DATA_DIR', async (t) => {
  const dir = await createTempDir();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'data'), { recursive: true });

  const dbPath = path.join(dir, 'data', 'app.db');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);');
  db.prepare('INSERT INTO items (name) VALUES (?)').run('OriginalItem');
  db.close();

  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'hardcoded-db-app', type: 'module', main: 'src/server.js' }), 'utf8');
  await fs.writeFile(
    path.join(dir, 'src', 'server.js'),
    `import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const PORT = Number(process.env.PORT || 8080);
// Intentionally ignores process.env.DATA_DIR!
const db = new DatabaseSync(path.join(process.cwd(), 'data', 'app.db'));
db.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)');
http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/ready') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.url === '/api/items' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(db.prepare('SELECT * FROM items').all()));
  }
  if (req.url === '/api/items' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      if (!parsed.name) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'name required' }));
      }
      const info = db.prepare('INSERT INTO items (name) VALUES (?)').run(String(parsed.name));
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: Number(info.lastInsertRowid), name: parsed.name }));
    });
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end('<html><body><div id="app">ok</div></body></html>');
}).listen(PORT, '127.0.0.1');
`,
    'utf8',
  );

  await runBackendQa({ sourceDir: dir });

  const afterDb = new DatabaseSync(dbPath, { readOnly: true });
  const rows = afterDb.prepare('SELECT name FROM items ORDER BY id').all();
  afterDb.close();
  assert.deepEqual(rows.map((r) => r.name), ['OriginalItem'], 'QA must not leave PersistMarker rows behind in source/data/app.db');
});

test('8. preview proxy sets Cache-Control: no-store on HTML, JS, CSS, and JSON responses', async (t) => {
  const slug = `cache-test-${Date.now()}`;
  const upstream = await listenHttp((req, res) => {
    const map = {
      '/': ['text/html; charset=utf-8', '<html><body>hi</body></html>'],
      '/app.js': ['application/javascript; charset=utf-8', 'console.log(1);'],
      '/styles.css': ['text/css; charset=utf-8', 'body{color:#000}'],
      '/api/menu': ['application/json; charset=utf-8', '[{"id":1}]'],
    };
    const [ct, body] = map[req.url] || ['text/plain', 'ok'];
    res.writeHead(200, {
      'Content-Type': ct,
      'Cache-Control': 'public, max-age=3600',
      ETag: '"stale-etag"',
    });
    res.end(body);
  });
  registerPreviewSession(slug, { upstream: upstream.url, hostPort: upstream.port, engine: 'native-preview' });
  const handler = createPreviewHandler({
    projects: {
      get: (k) => (k === slug ? { id: 'p-cache', slug } : null),
      list: () => [{ id: 'p-cache', slug }],
      readMetadata: async () => ({ status: 'passed' }),
      sourceDir: () => os.tmpdir(),
    },
  });
  const proxySrv = await listenHttp(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    await handler(req, res, u);
  });
  t.after(async () => {
    unregisterPreviewSession(slug);
    await proxySrv.close();
    await upstream.close();
  });

  for (const p of ['__app__/', '__app__/app.js', '__app__/styles.css', '__app__/api/menu']) {
    const r = await fetch(`${proxySrv.url}/preview/${slug}/${p}`);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers.get('cache-control'), 'no-store', `${p} must have cache-control: no-store`);
    assert.equal(r.headers.get('etag'), null, `${p} must strip ETag`);
  }
});
