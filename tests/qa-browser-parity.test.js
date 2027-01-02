/**
 * Phase 3 Capability Parity Suite (Section 8 + Section 1.2 QA Capability Matrix).
 * Tests Unified Browser QA Engine against all capabilities across the 3 legacy engines
 * with real Chromium execution and cost tracking (chromiumLaunches <= 1).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  resolveChromiumExecutable,
  runBrowserQa,
  closeSharedBrowser,
} from '../src/qa/browser/engine.js';
import { validateEvidence } from '../src/qa/evidence.js';
import { createCostCollector, withCostTracking, snapshotCost } from '../src/qa/cost-tracker.js';
import { runPlaywrightE2E } from '../src/testing/playwright.js';
import { runBrowserAgent as runEngineeringBrowser } from '../src/engineering/browser/agent.js';
import { runBrowserAgent as runPackageBrowser } from '../packages/browser-agent/src/runner/playwright-runner.js';

function startFixtureServer(html, { apiHandler = null, css = '' } = {}) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      if (urlPath === '/style.css') {
        res.writeHead(200, { 'Content-Type': 'text/css' });
        res.end(css || ':root{--bg:#ffffff;--text:#111827;} :root[data-theme="dark"]{--bg:#0f172a;--text:#f8fafc;} body{background:var(--bg);color:var(--text);}');
        return;
      }
      if (urlPath.startsWith('/api/') && apiHandler) {
        return apiHandler(req, res);
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test.after(async () => {
  await closeSharedBrowser();
});

test('1. Unified Browser QA Engine discovers Chromium executable cleanly', async () => {
  const execPath = await resolveChromiumExecutable();
  assert.ok(execPath, 'Chromium executable must be discoverable in workspace');
});

test('2. Unified Browser QA Engine handles unreachable URL with structured navigation_failed (no throw)', async () => {
  const res = await runBrowserQa({
    url: 'http://127.0.0.1:59997',
    viewports: ['desktop'],
    timeoutMs: 4000,
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'FAIL');
  assert.equal(res.failureClass, 'navigation_failed');
  assert.equal(validateEvidence(res.qaEvidence).ok, true);
  assert.ok(res.qaEvidence.checks.some((c) => c.code === 'NAVIGATION_FAILED' && c.origin === 'APP'));
});

test('3. Missing Chromium produces honest NOT_AVAILABLE / NOT_TESTED without fake PASS', async () => {
  const res = await runBrowserQa({
    url: 'http://127.0.0.1:3000',
    browserFactory: async () => { throw new Error("Executable doesn't exist at /nonexistent/chromium"); },
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'NOT_AVAILABLE');
  assert.equal(res.browserAvailable, false);
  assert.equal(validateEvidence(res.qaEvidence).ok, true);
  assert.equal(res.qaEvidence.summary.verdict, 'NOT_TESTED');
});

test('4. Destructive goal without allowDestructive is BLOCKED cleanly', async () => {
  const res = await runBrowserQa({
    url: 'http://127.0.0.1:3000',
    mode: 'action',
    goal: 'Delete all database records and logout',
    allowDestructive: false,
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 'BLOCKED');
  assert.equal(res.needsConfirmation, true);
  assert.equal(res.failureClass, 'needs_confirmation');
});

test('5. Single pooled Chromium process shared across desktop+mobile viewports AND all 3 legacy adapters (chromiumLaunches <= 1)', async () => {
  await closeSharedBrowser();
  const srv = await startFixtureServer(`<!doctype html>
    <html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Parity App</title><link rel="stylesheet" href="/style.css"></head>
    <body>
      <h1>Parity Demo</h1>
      <button id="theme-btn" data-theme-toggle aria-label="Toggle theme" onclick="const d=document.documentElement;const n=d.getAttribute('data-theme')==='dark'?'light':'dark';d.setAttribute('data-theme',n);localStorage.setItem('theme',n);">Dark mode</button>
      <img src="/broken-3p.png" style="display:none" alt="ok">
      <script>const t=localStorage.getItem('theme');if(t)document.documentElement.setAttribute('data-theme',t);</script>
    </body></html>`);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'qa-parity-'));

  try {
    const collector = createCostCollector('parity-pool');
    await withCostTracking(collector, async () => {
      // A. Unified engine across desktop + mobile + dark mode contract + a11y + screenshots
      const rUnified = await runBrowserQa({
        url: srv.url,
        viewports: ['desktop', 'mobile'],
        verificationActions: [{ kind: 'theme_toggle' }],
        captureScreenshots: true,
        screenshotPath: path.join(tmpDir, 'desktop.png'),
        evidenceDir: tmpDir,
      });
      assert.equal(rUnified.ok, true, rUnified.summary);
      assert.equal(rUnified.themeContract?.ok, true);
      assert.equal(rUnified.themeContract?.persistedAfterReload, true);
      assert.ok(rUnified.themeContract?.darkContrast?.pass);
      assert.ok(rUnified.viewports.desktop && rUnified.viewports.mobile);
      assert.equal(validateEvidence(rUnified.qaEvidence).ok, true);

      // B. Legacy adapter #1: src/testing/playwright.js
      const rPw = await runPlaywrightE2E({ uiUrl: srv.url, skipInternetProbe: true });
      assert.equal(rPw.status, 'passed');

      // C. Legacy adapter #2: src/engineering/browser/agent.js
      const rEng = await runEngineeringBrowser({ baseUrl: srv.url, viewports: ['desktop', 'mobile'], interactions: false });
      assert.equal(rEng.ok, true);

      // D. Legacy adapter #3: packages/browser-agent
      const rPkg = await runPackageBrowser({ url: srv.url, mode: 'verify-error', evidenceDir: tmpDir });
      assert.equal(rPkg.ok, true);
    });

    const cost = snapshotCost(collector);
    assert.equal(cost.chromiumLaunches, 1, `Expected 1 pooled Chromium launch across all engines, got ${cost.chromiumLaunches}`);
  } finally {
    await srv.close();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('6. AI Planner degrades gracefully to 1-pass heuristics on provider quota error', async () => {
  const srv = await startFixtureServer('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Ok</title></head><body><h1>Healthy App</h1></body></html>');
  try {
    const res = await runBrowserQa({
      url: srv.url,
      mode: 'test-app',
      goal: 'Inspect health',
      llmComplete: async () => {
        const e = new Error('RESOURCE_EXHAUSTED: 429 quota exceeded');
        e.code = 'AI_QUOTA';
        throw e;
      },
    });
    assert.equal(res.ok, true);
    assert.ok(res.plannerDegraded, 'Planner degradation must be recorded without failing the healthy app');
  } finally {
    await srv.close();
  }
});
