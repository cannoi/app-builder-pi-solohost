import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runBrowserQa, acquireSharedBrowser, closeSharedBrowser } from '../src/qa/browser/engine.js';
import { isUnauthenticatedAuthProbe } from '../src/qa/browser/capabilities/telemetry.js';
import { verifyDarkModeInPage } from '../src/qa/browser/capabilities/theme.js';
import { normalizeDiagnosticText, computeEvidenceFingerprint } from '../src/qa/evidence.js';
import { evaluateAcceptance, evaluateLayeredAcceptance } from '../src/jobs/acceptance.js';
import { runBackendQa } from '../src/testing/backend-qa.js';
import { preparePreviewEnv } from '../src/runtime/preview-env.js';
import { classifyLogLevel } from '../src/runtime/preview-evidence.js';
import { parseComposeGraph } from '../src/runtime/compose-analyzer.js';
import { NativePreview } from '../src/runtime/native-preview.js';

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

test('isUnauthenticatedAuthProbe accepts GET 401 and auth-route GET 403, rejects POST/500/404/assets', () => {
  assert.equal(isUnauthenticatedAuthProbe({ isApi: true, method: 'GET', status: 401, url: 'http://127.0.0.1:8080/api/ai/settings' }), true);
  assert.equal(isUnauthenticatedAuthProbe({ isApi: true, method: 'HEAD', status: 401, url: 'http://127.0.0.1:8080/api/session' }), true);
  assert.equal(isUnauthenticatedAuthProbe({ isApi: true, method: 'GET', status: 403, url: 'http://127.0.0.1:8080/api/admin/users' }), true);
  assert.equal(isUnauthenticatedAuthProbe({ isApi: true, method: 'GET', status: 403, url: 'http://127.0.0.1:8080/api/menu' }), false);
  assert.equal(isUnauthenticatedAuthProbe({ isApi: true, method: 'POST', status: 401, url: 'http://127.0.0.1:8080/api/ai/settings' }), false);
  assert.equal(isUnauthenticatedAuthProbe({ isApi: true, method: 'GET', status: 500, url: 'http://127.0.0.1:8080/api/ai/settings' }), false);
  assert.equal(isUnauthenticatedAuthProbe({ isApi: true, method: 'GET', status: 404, url: 'http://127.0.0.1:8080/api/ai/settings' }), false);
  assert.equal(isUnauthenticatedAuthProbe({ isApi: false, method: 'GET', status: 401, url: 'http://127.0.0.1:8080/app.js' }), false);
});

test('Browser QA PASSES on unauthenticated GET /api/ai/settings 401 and records non-blocking auth warning', async (t) => {
  const url = await startServer(t, (req, res) => {
    if (req.url === '/api/ai/settings') {
      res.writeHead(401, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ ok: false, error: 'Admin sign-in required' }));
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body style="background:#fff;color:#111">
      <h1>Feedback Hub</h1><p>Welcome</p>
      <script>fetch('/api/ai/settings').catch(() => {});</script>
    </body></html>`);
  });
  const qa = await runBrowserQa({ url, viewports: ['desktop', 'mobile'], a11yCheck: false });
  assert.equal(qa.ok, true, qa.summary);
  assert.equal(qa.criticalRequests.length, 0);
  assert.equal(qa.consoleErrors.length, 0);
  assert.ok(qa.authWarnings.length >= 1);
  assert.ok(qa.checks.some((c) => c.verdict === 'PASS' && c.severity === 'INFO' && /HTTP 401/.test(c.detail)));
});

test('Browser QA deduplicates repeated viewport errors in summary and never prints Navigation failed: undefined', async (t) => {
  const url = await startServer(t, (req, res) => {
    if (req.url === '/api/broken') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end('{"error":"boom"}');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body><h1>App</h1><script>fetch('/api/broken');</script></body></html>`);
  });
  const qa = await runBrowserQa({ url, viewports: ['desktop', 'mobile'], a11yCheck: false });
  assert.equal(qa.ok, false);
  const occurrences = (qa.summary.match(/\/api\/broken/g) || []).length;
  assert.equal(occurrences, 1, `Expected deduplicated summary, got: ${qa.summary}`);

  // Simulate desktop OK + mobile navigation failure via a custom mock browserFactory
  let gotoCount = 0;
  const mockBrowser = {
    async newContext() {
      return {
        async newPage() {
          return {
            on() {},
            setDefaultTimeout() {},
            async goto() {
              gotoCount += 1;
              if (gotoCount === 2) throw new Error('net::ERR_CONNECTION_REFUSED');
            },
            async waitForTimeout() {},
            async title() { return 'Test'; },
            url() { return url; },
            async evaluate() {
              return { isHtmlDocument: true, bodyTextLen: 10, interactiveCount: 1, horizontalOverflow: 0, blockingOverlays: [] };
            },
            async close() {},
          };
        },
        async close() {},
      };
    },
    async close() {},
  };
  const navQa = await runBrowserQa({
    url,
    viewports: ['desktop', 'mobile'],
    browserFactory: async () => mockBrowser,
    a11yCheck: false,
  });
  assert.equal(navQa.ok, false);
  assert.doesNotMatch(navQa.summary, /undefined/i);
  assert.match(navQa.summary, /ERR_CONNECTION_REFUSED/);
});

test('theme.js ignores hidden/emoji/empty wrappers, uses 3.0 threshold for large bold text, waits for transitions, and reports exact failing selector/fg/bg/ratio', async (t) => {
  const brokenUrl = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><style>
      :root { --bg: #faf8f5; --text: #2c2420; }
      :root[data-theme="dark"] { --bg: #141210; --text: #f3efe9; }
      body { background: var(--bg); color: var(--text); transition: background 0.2s, color 0.2s; font-family: sans-serif; }
      header { background: #ffffff; padding: 12px; }
      .brand-title p { color: var(--text); font-size: 14px; }
      .hidden-note { display: none; color: #ffffff; background: #ffffff; }
      .emoji { color: #ffffff; background: #ffffff; }
      button { background: #333; color: #fff; }
    </style></head><body>
      <div class="app-container">
        <div class="emoji">🧋</div>
        <div class="hidden-note">Hidden</div>
        <header><div class="brand-title"><p>Fresh Bubble Tea</p></div></header>
        <button id="theme-toggle" aria-label="Toggle dark mode">Dark</button>
      </div>
      <script>
        if (localStorage.getItem('theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
        document.getElementById('theme-toggle').onclick = () => {
          document.documentElement.setAttribute('data-theme', 'dark');
          localStorage.setItem('theme', 'dark');
        };
      </script>
    </body></html>`);
  });

  const browser = await acquireSharedBrowser({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  t.after(() => ctx.close().catch(() => {}));

  await page.goto(brokenUrl, { waitUntil: 'domcontentloaded' });
  const broken = await verifyDarkModeInPage(page);
  assert.equal(broken.ok, false);
  assert.match(broken.reason, /brand-title/);
  assert.match(broken.reason, /#ffffff/i);
  assert.match(broken.reason, /hardcoded light/i);
  assert.doesNotMatch(broken.reason, /hidden-note|emoji/);

  // Valid large bold heading at ~3.5:1 + transition 0.2s + rgba overlay should pass
  const okUrl = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><style>
      body { background: #ffffff; color: #1c1917; transition: all 0.2s ease; font-family: sans-serif; }
      :root[data-theme="dark"] body { background: #141210; color: #f3efe9; }
      h1 { font-size: 26px; font-weight: 700; color: #7c4d3e; }
      :root[data-theme="dark"] h1 { color: #b57c68; }
      .subtle-light { color: #7a5c4f; }
      :root[data-theme="dark"] .subtle-light { color: #e2d8d0; }
      .hidden-bad { display: none; color: #141210; background: #141210; }
      .emoji { color: #141210; background: #141210; }
      button { background: #222; color: #fff; }
    </style></head><body>
      <div class="emoji">🧋</div>
      <div class="hidden-bad">Hidden</div>
      <h1>BubbleTea Express</h1>
      <p class="subtle-light">Welcome to our shop</p>
      <button id="theme-toggle" aria-label="Toggle dark mode">Dark</button>
      <script>
        if (localStorage.getItem('theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
        document.getElementById('theme-toggle').onclick = () => {
          document.documentElement.setAttribute('data-theme', 'dark');
          localStorage.setItem('theme', 'dark');
        };
      </script>
    </body></html>`);
  });
  await page.goto(okUrl, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.goto(okUrl, { waitUntil: 'domcontentloaded' });
  const okRes = await verifyDarkModeInPage(page);
  assert.equal(okRes.ok, true, okRes.reason);
});

test('normalizeDiagnosticText collapses decimal numbers so fluctuating contrast ratios share a fingerprint', () => {
  const a = normalizeDiagnosticText('Dark contrast too low (1.79 < 4.5)');
  const b = normalizeDiagnosticText('Dark contrast too low (1.71 < 4.5)');
  assert.equal(a, b);
  assert.equal(
    computeEvidenceFingerprint({ kind: 'visual', message: 'Dark contrast too low (1.79 < 4.5)' }),
    computeEvidenceFingerprint({ kind: 'visual', message: 'Dark contrast too low (1.67 < 4.5)' }),
  );
});

test('acceptance keeps boot_ui and runtime_startup PASS when failure is strictly dark-mode contrast', () => {
  const runtime = { status: 'failed', health: true, hostPort: 50000, rootStatus: 200, reasonCode: 'BROWSER_FAILED', error: 'Browser QA FAIL: Dark contrast too low' };
  const e2e = {
    status: 'failed',
    error: 'Browser QA FAIL: Dark contrast too low',
    evidence: {
      loaded: true,
      pageErrors: [],
      consoleErrors: [],
      criticalRequests: [],
      failedRequests: [],
      initialMetrics: { bodyTextLen: 120, interactiveCount: 4 },
      themeContract: { performed: true, ok: false, reason: 'Dark contrast too low: h1 is #8d5b4c on #141210' },
    },
  };
  const acc = evaluateAcceptance({
    plan: {
      language: 'en',
      criteria: [
        { id: 'boot_ui', type: 'boot', required: true },
        { id: 'theme_visual_change', type: 'theme_toggle', required: true },
      ],
    },
    e2e,
    runtime,
  });
  assert.equal(acc.criteria.find((c) => c.id === 'boot_ui').status, 'passed');
  assert.equal(acc.criteria.find((c) => c.id === 'theme_visual_change').status, 'failed');

  const layered = evaluateLayeredAcceptance({ runtime, e2e });
  assert.equal(layered.layers.runtime_startup.pass, true);
  assert.equal(layered.layers.visual_theme.pass, false);
  assert.equal(layered.backendOrDbFailed, false);
});

test('runBackendQa treats /ready HTTP 200 without .db (JSON or SPA HTML) as healthy', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-ready-spa-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'spa-ready', type: 'module', scripts: { start: 'node server.js' } }));
  await fs.writeFile(path.join(tmp, 'server.js'), `
    import http from 'node:http';
    import fs from 'node:fs';
    import path from 'node:path';
    const file = path.join(process.env.DATA_DIR || '.', 'items.json');
    const load = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return []; } };
    const save = (rows) => fs.writeFileSync(file, JSON.stringify(rows));
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); return res.end('{"status":"healthy"}'); }
      if (req.method === 'GET' && req.url === '/api/items') { res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify(load())); }
      if (req.method === 'POST' && req.url === '/api/items') {
        let b = ''; req.on('data', c => b += c); req.on('end', () => {
          const data = b ? JSON.parse(b) : {};
          if (!data.name && !data.title) { res.writeHead(400, {'content-type':'application/json'}); return res.end('{"error":"required"}'); }
          const rows = load(); const row = { id: rows.length + 1, name: data.name || data.title }; rows.push(row); save(rows);
          res.writeHead(201, {'content-type':'application/json'}); res.end(JSON.stringify(row));
        }); return;
      }
      res.writeHead(200, {'content-type':'text/html; charset=utf-8'}); res.end('<!doctype html><html><body>SPA</body></html>');
    });
    srv.listen(Number(process.env.PORT || 0), '127.0.0.1');
  `);
  const res = await runBackendQa({ sourceDir: tmp });
  assert.equal(res.checks.healthAndReady?.ok, true, JSON.stringify(res.checks));
});

test('preparePreviewEnv resolves relative sourceDir and dataDir to absolute paths', async () => {
  const rel = path.relative(process.cwd(), 'tests/fixtures/bubbletea-express') || 'tests/fixtures/bubbletea-express';
  const prepared = await preparePreviewEnv({ sourceDir: rel, dataDir: path.join(rel, 'data'), port: 45123 });
  assert.equal(path.isAbsolute(prepared.env.DATA_DIR), true, prepared.env.DATA_DIR);
  assert.equal(path.isAbsolute(prepared.env.UPLOAD_DIR), true, prepared.env.UPLOAD_DIR);
  assert.equal(path.isAbsolute(prepared.env.PROJECTS_DIR), true, prepared.env.PROJECTS_DIR);
  assert.equal(prepared.env.DATA_DIR.includes(`${rel}${path.sep}${rel}`), false);
});

test('preview-evidence classifies Node ExperimentalWarning and --trace-warnings as warn, not error', () => {
  assert.equal(classifyLogLevel('(node:36215) ExperimentalWarning: SQLite is an experimental feature and might change at any time', 'stderr'), 'warn');
  assert.equal(classifyLogLevel('(Use `node --trace-warnings ...` to show where the warning was created)', 'stderr'), 'warn');
  assert.equal(classifyLogLevel('TypeError: Cannot read properties of undefined', 'stderr'), 'error');
});

test('compose-analyzer formats long-syntax port objects without [object Object]', async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-compose-ports-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  await fs.writeFile(path.join(tmp, 'docker-compose.yml'), `services:\n  web:\n    image: node:22\n    ports:\n      - target: 3000\n        published: 8080\n        protocol: tcp\n`);
  const g = await parseComposeGraph(tmp);
  assert.deepEqual(g.services[0].ports, ['8080:3000']);
});

test('NativePreview.stop ignores mismatched instanceId and resolves relative sourcePath without nested data dir', async (t) => {
  const tmp = await fs.mkdtemp(path.join(process.cwd(), '.tmp-np-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'np-test', type: 'module', scripts: { start: 'node server.js' } }));
  await fs.writeFile(path.join(tmp, 'server.js'), `
    import http from 'node:http';
    import fs from 'node:fs';
    import path from 'node:path';
    fs.writeFileSync(path.join(process.env.DATA_DIR, 'probe.txt'), process.env.DATA_DIR);
    http.createServer((req, res) => { res.writeHead(200, {'content-type':'text/html'}); res.end('<h1>OK</h1>'); }).listen(Number(process.env.PORT), '127.0.0.1');
  `);
  const rel = path.relative(process.cwd(), tmp);
  const np = new NativePreview({ preview: { requireBrowserTest: false } });
  const slug = `np-test-${Date.now().toString(36)}`;
  t.after(() => np.stop({ projectSlug: slug }).catch(() => {}));
  const res = await np.run({ sourcePath: rel, projectSlug: slug, keepRunning: true, skipVerification: true });
  assert.equal(res.status, 'passed', res.error);
  const probe = await fs.readFile(path.join(tmp, 'data', 'probe.txt'), 'utf8');
  assert.equal(path.isAbsolute(probe), true);
  assert.equal(probe, path.join(tmp, 'data'));

  // Stale instanceId must NOT stop the running preview
  const stale = await np.stop({ projectSlug: slug, instanceId: 'stale-old-id' });
  assert.equal(stale.status, 'unchanged');
  const st = await np.status({ projectSlug: slug });
  assert.equal(st.status, 'running');
});
