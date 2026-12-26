import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runBrowserQa, closeSharedBrowser } from '../src/qa/browser/engine.js';
import { runBackendQa } from '../src/testing/backend-qa.js';
import { classifyIssueSeverity, createEvidenceCheck, createEvidenceEnvelope, evaluateEvidenceVerdict } from '../src/qa/evidence.js';

function startServer(t, handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      t.after(() => new Promise((r) => srv.close(r)));
      resolve(`http://127.0.0.1:${srv.address().port}/`);
    });
  });
}

test.after(async () => {
  await closeSharedBrowser().catch(() => {});
});

test('Matrix: JS ReferenceError on load MUST FAIL', async (t) => {
  const url = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body><h1>App</h1><script>nonExistentCrashFn();</script></body></html>');
  });
  const qa = await runBrowserQa({ url, viewports: ['desktop'], a11yCheck: false });
  assert.equal(qa.ok, false, 'ReferenceError must fail Browser QA');
  assert.ok(qa.pageErrors.length > 0);
});

test('Matrix: dead button with strictInteraction MUST FAIL', async (t) => {
  const url = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><body style="background:#fff;color:#111"><h1>Dead UI</h1><button id="go">Submit</button></body></html>');
  });
  const qa = await runBrowserQa({
    url,
    viewports: ['desktop'],
    strictInteraction: true,
    verificationActions: [{ type: 'click', targets: ['Submit', 'go'] }],
    a11yCheck: false,
  });
  assert.equal(qa.ok, false, 'dead button must fail under strictInteraction');
});

test('Matrix: internal CSS 404 MUST FAIL', async (t) => {
  const url = await startServer(t, (req, res) => {
    if (req.url === '/missing.css') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><link rel="stylesheet" href="/missing.css"></head><body><h1>Styled?</h1></body></html>');
  });
  const qa = await runBrowserQa({ url, viewports: ['desktop'], a11yCheck: false });
  assert.equal(qa.ok, false, 'internal CSS 404 must fail Browser QA');
});

test('Matrix: backend POST 500 during page interaction MUST FAIL', async (t) => {
  const url = await startServer(t, (req, res) => {
    if (req.method === 'POST' && req.url === '/api/items') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Database exploded' }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="background:#fff;color:#111">
      <h1>Items</h1><button id="add">Add</button><div id="msg"></div>
      <script>
        document.getElementById('add').onclick = async () => {
          const r = await fetch('/api/items', { method: 'POST', headers: {'content-type':'application/json'}, body: '{}' });
          document.getElementById('msg').textContent = 'status ' + r.status;
        };
      </script></body></html>`);
  });
  const qa = await runBrowserQa({
    url,
    viewports: ['desktop'],
    verificationActions: [{ type: 'click', targets: ['Add', 'add'] }],
    a11yCheck: false,
  });
  assert.equal(qa.ok, false, 'POST 500 must fail Browser QA');
  assert.ok(qa.failedRequests.some((r) => r.status === 500));
});

test('Matrix: broken SQLite persistence (POST returns 201, GET forgets row) MUST FAIL in runBackendQa', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-broken-db-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'broken-db', type: 'module', scripts: { start: 'node server.js' } }));
  await fs.writeFile(path.join(tmp, 'server.js'), `
    import http from 'node:http';
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); return res.end('{"ok":true}'); }
      if (req.method === 'GET' && req.url === '/api/notes') { res.writeHead(200, {'content-type':'application/json'}); return res.end('[]'); }
      if (req.method === 'POST' && req.url === '/api/notes') {
        req.resume();
        req.on('end', () => { res.writeHead(201, {'content-type':'application/json'}); res.end('{"id":42,"title":"lost"}'); });
        return;
      }
      res.writeHead(404); res.end('no');
    });
    srv.listen(Number(process.env.PORT || 0), '127.0.0.1');
  `);
  const res = await runBackendQa({ sourceDir: tmp });
  assert.equal(res.ok, false, 'broken persistence returning empty GET after POST 201 must fail');
});

test('Matrix: white-on-white dark-mode contrast MUST FAIL', async (t) => {
  const url = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><style>
      body { background:#ffffff; color:#111111; }
      :root[data-theme="dark"] body { background:#ffffff; color:#f9f9f9; }
    </style></head><body>
      <h1>Contrast Bug</h1>
      <button id="theme-toggle" aria-label="Toggle dark mode">Dark</button>
      <script>
        const saved = localStorage.getItem('theme');
        if (saved) document.documentElement.setAttribute('data-theme', saved);
        document.getElementById('theme-toggle').onclick = () => {
          document.documentElement.setAttribute('data-theme', 'dark');
          localStorage.setItem('theme', 'dark');
        };
      </script></body></html>`);
  });
  const qa = await runBrowserQa({
    url,
    viewports: ['desktop'],
    verificationActions: [{ kind: 'theme_toggle', targets: ['dark', 'theme'] }],
    a11yCheck: false,
  });
  assert.equal(qa.ok, false, 'white-on-white dark mode contrast must fail');
  assert.equal(qa.themeContract?.ok, false);
});

test('Matrix: mobile horizontal overflow MUST be caught as FAIL or reported overflow', async (t) => {
  const url = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
      <body style="margin:0;background:#fff;color:#111"><div style="width:1800px;height:120px;background:#ccc">Too wide</div></body></html>`);
  });
  const qa = await runBrowserQa({ url, viewports: ['mobile'], a11yCheck: false });
  assert.ok(Number(qa.viewports.mobile?.metrics?.horizontalOverflow || 0) > 100, 'mobile overflow must be measured');
  const overflowCheck = qa.checks.find((c) => /overflow/i.test(c.id) || /overflow/i.test(c.detail));
  assert.ok(overflowCheck || qa.ok === false, 'mobile horizontal overflow must emit a check or fail');
});

test('Matrix: stuck loading spinner MUST FAIL assertion / detection', async (t) => {
  const url = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="background:#fff;color:#111">
      <div class="spinner" role="status" aria-busy="true">Loading...</div>
    </body></html>`);
  });
  const qa = await runBrowserQa({
    url,
    viewports: ['desktop'],
    assertions: ['no infinite loading spinner'],
    a11yCheck: false,
  });
  const hasSpinnerFlag = qa.ok === false
    || qa.checks.some((c) => c.verdict === 'FAIL' && /spinner|loading/i.test(c.detail))
    || Number(qa.initialMetrics?.spinners || 0) > 0;
  assert.equal(hasSpinnerFlag, true, 'stuck spinner must be detected');
});

test('Matrix: healthy app with 3rd-party asset failure or localized 400 validation MUST NOT FAIL', () => {
  const thirdParty = classifyIssueSeverity({
    kind: 'network',
    status: 503,
    url: 'https://cdn.example.invalid/font.woff2',
    thirdParty: true,
  });
  assert.equal(thirdParty.blockingApp, false);
  assert.equal(thirdParty.origin, 'THIRD_PARTY');

  const checks = [
    createEvidenceCheck({ id: 'browser:boot', layer: 'browser', verdict: 'PASS', severity: 'INFO', origin: 'APP', relation: 'IN_SCOPE', critical: true }),
    createEvidenceCheck({ id: 'browser:3p', layer: 'browser', verdict: 'FAIL', severity: 'MINOR', origin: 'THIRD_PARTY', relation: 'UNRELATED', critical: false }),
    createEvidenceCheck({ id: 'backend:400', layer: 'backend', verdict: 'BLOCKED', severity: 'INFO', origin: 'QA_HARNESS', relation: 'IN_SCOPE', detail: '작성자 필수입니다', critical: false }),
  ];
  const env = createEvidenceEnvelope({ phase: 'post_change', checks });
  assert.notEqual(evaluateEvidenceVerdict(env).verdict, 'FAIL');
});
