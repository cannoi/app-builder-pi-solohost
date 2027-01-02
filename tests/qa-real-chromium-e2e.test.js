import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBrowserQa, closeSharedBrowser } from '../src/qa/browser/engine.js';
import { runBackendQa } from '../src/testing/backend-qa.js';
import { createCostCollector, withCostTracking, snapshotCost } from '../src/qa/cost-tracker.js';
import { NativePreview } from '../src/runtime/native-preview.js';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/utils/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BUBBLETEA_DIR = path.resolve(__dirname, 'fixtures', 'bubbletea-express');

function startStatic(t, files) {
  const mime = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css' };
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const p = (req.url || '/').split('?')[0];
      const key = files[p] != null ? p : '/index.html';
      const ext = path.extname(key);
      res.writeHead(200, { 'content-type': mime[ext] || 'text/plain' });
      res.end(files[key]);
    });
    srv.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((r) => srv.close(r)));
      resolve(`http://127.0.0.1:${srv.address().port}/`);
    });
  });
}

test.after(async () => {
  await closeSharedBrowser().catch(() => {});
});

test('E2E: single pooled Chromium covers static HTML, canvas game, built SPA, bubbletea-express, and mini POS with SQLite', async (t) => {
  const collector = createCostCollector('e2e-multi-fixture');
  await withCostTracking(collector, async () => {
    // 1. Static HTML landing page
    const staticUrl = await startStatic(t, {
      '/index.html': '<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Static</title></head><body style="background:#fff;color:#111;margin:0;padding:16px"><h1>Landing</h1><p>Welcome to Pi SoloHost.</p><a href="#more">Learn more</a></body></html>',
    });
    const rStatic = await runBrowserQa({ url: staticUrl, viewports: ['desktop', 'mobile'] });
    assert.equal(rStatic.ok, true, rStatic.summary);

    // 2. JS Canvas 2D game
    const canvasUrl = await startStatic(t, {
      '/index.html': `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Canvas</title></head>
        <body style="background:#111;color:#fff;margin:0;padding:12px">
          <canvas id="c" width="320" height="200" style="display:block;max-width:100%"></canvas>
          <button id="start">Start</button>
          <script>
            const ctx = document.getElementById('c').getContext('2d');
            ctx.fillStyle = '#222'; ctx.fillRect(0, 0, 320, 200);
            document.getElementById('start').onclick = () => {
              ctx.fillStyle = '#22c55e'; ctx.fillRect(40, 40, 120, 80);
            };
          </script></body></html>`,
    });
    const rCanvas = await runBrowserQa({
      url: canvasUrl,
      viewports: ['desktop'],
      verificationActions: [{ type: 'click', targets: ['Start', 'start'] }],
    });
    assert.equal(rCanvas.ok, true, rCanvas.summary);

    // 3. Minimal built Vite-style SPA (ES module script + client-side route state)
    const spaUrl = await startStatic(t, {
      '/index.html': '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>SPA</title><link rel="stylesheet" href="/assets/app.css"></head><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>',
      '/assets/app.css': 'body{margin:0;background:#fff;color:#111;font-family:sans-serif;padding:16px}',
      '/assets/app.js': `
        const root = document.getElementById('root');
        let count = 0;
        const render = () => {
          root.innerHTML = '<h1>SPA Counter</h1><button id="inc">Count: ' + count + '</button>';
          root.querySelector('#inc').onclick = () => { count += 1; render(); };
        };
        render();
      `,
    });
    const rSpa = await runBrowserQa({
      url: spaUrl,
      viewports: ['desktop', 'mobile'],
      strictInteraction: true,
      verificationActions: [{ type: 'click', targets: ['Count', 'inc'] }],
    });
    assert.equal(rSpa.ok, true, rSpa.summary);
    assert.equal(rSpa.domChanged, true);

    // 4. bubbletea-express via NativePreview
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-e2e-bt-'));
    t.after(() => fs.rm(tmp, { recursive: true, force: true }));
    await fs.cp(BUBBLETEA_DIR, tmp, { recursive: true, force: true });
    const cfg = loadConfig();
    const native = new NativePreview({ cfg, log: createLogger('error') });
    t.after(() => native.stop({ projectSlug: 'e2e-bubbletea' }).catch(() => {}));
    const runBt = await native.run({
      sourcePath: tmp,
      projectSlug: 'e2e-bubbletea',
      keepRunning: false,
      acceptancePlan: { skipBackendQa: true, skipFullStackUi: true, viewports: ['desktop', 'mobile'] },
    });
    assert.equal(runBt.status, 'passed', runBt.error || 'bubbletea native preview failed');
    assert.ok(runBt.qaEvidence, 'NativePreview must emit unified qaEvidence');

    // 5. Mini POS / milk-tea fixture with node:sqlite persistence (runBackendQa POST -> GET -> restart -> GET)
    const posDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-e2e-pos-'));
    t.after(() => fs.rm(posDir, { recursive: true, force: true }));
    await fs.writeFile(path.join(posDir, 'package.json'), JSON.stringify({ name: 'mini-pos', type: 'module', scripts: { start: 'node server.js' } }));
    await fs.writeFile(path.join(posDir, 'server.js'), `
      import http from 'node:http';
      import fs from 'node:fs/promises';
      import path from 'node:path';
      import { DatabaseSync } from 'node:sqlite';
      const dataDir = process.env.DATA_DIR || path.join(process.cwd(), 'data');
      await fs.mkdir(dataDir, { recursive: true });
      const db = new DatabaseSync(process.env.DB_PATH || path.join(dataDir, 'pos.sqlite'));
      db.exec('CREATE TABLE IF NOT EXISTS drinks (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, price INTEGER NOT NULL)');
      if (db.prepare('SELECT COUNT(*) AS c FROM drinks').get().c === 0) {
        db.prepare('INSERT INTO drinks (name, price) VALUES (?, ?)').run('Taro Latte', 39000);
      }
      const send = (res, s, d) => { res.writeHead(s, {'content-type':'application/json'}); res.end(JSON.stringify(d)); };
      http.createServer((req, res) => {
        if (req.url === '/health') return send(res, 200, { ok: true });
        if (req.method === 'GET' && req.url === '/api/drinks') return send(res, 200, db.prepare('SELECT * FROM drinks ORDER BY id ASC').all());
        if (req.method === 'POST' && req.url === '/api/drinks') {
          let raw = ''; req.on('data', (c) => raw += c);
          req.on('end', () => {
            const b = JSON.parse(raw || '{}');
            const name = String(b.name || '').trim();
            const price = Number(b.price || 0);
            if (!name || price <= 0) return send(res, 400, { error: 'Invalid drink' });
            const info = db.prepare('INSERT INTO drinks (name, price) VALUES (?, ?)').run(name, price);
            return send(res, 201, { id: Number(info.lastInsertRowid), name, price });
          });
          return;
        }
        if (req.method === 'DELETE' && req.url.startsWith('/api/drinks/')) {
          const id = Number(req.url.split('/').pop());
          db.prepare('DELETE FROM drinks WHERE id = ?').run(id);
          return send(res, 200, { deleted: true, id });
        }
        res.writeHead(404); res.end('no');
      }).listen(Number(process.env.PORT || 0), '127.0.0.1');
    `);
    const bqa = await runBackendQa({ sourceDir: posDir });
    assert.equal(bqa.ok, true, JSON.stringify(bqa));
  });

  const cost = snapshotCost(collector);
  assert.ok(cost.chromiumLaunches <= 1, `expected single pooled Chromium across all fixtures, got ${cost.chromiumLaunches}`);
});
