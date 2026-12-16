import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runBackendQa } from '../src/testing/backend-qa.js';
import { runDare } from '../src/dare/engine.js';
import { buildFailureFingerprint } from '../src/jobs/repair-guard.js';

test('1. backend-qa detects SPA HTML fallback on GET /api/tasks returning HTTP 200', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'bqa-spa-'));
  await fs.mkdir(path.join(tmp, 'public'), { recursive: true });
  await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({
    name: 'spa-fallback-test',
    type: 'module',
    scripts: { start: 'node server.js' },
  }));
  await fs.writeFile(path.join(tmp, 'public', 'index.html'), '<!doctype html><html><body><h1>Tasks</h1></body></html>');
  await fs.writeFile(path.join(tmp, 'server.js'), `
    import http from 'node:http';
    const port = Number(process.env.PORT || 8080);
    http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body>SPA</body></html>');
    }).listen(port, '0.0.0.0');
  `);

  const qa = await runBackendQa({ sourceDir: tmp, idea: 'Tasks manager', blueprint: { primaryEndpoint: '/api/tasks' } });
  assert.equal(qa.checks.apiContract.ok, false);
  assert.match(qa.checks.crudRoundTrip.detail, /HTML|SPA catch-all/i);
  await fs.rm(tmp, { recursive: true, force: true });
});

test('2. DARE deterministically adds unsafe-inline when CSP blocks inline style/event handlers', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'dare-csp-'));
  await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'csp-app', type: 'module' }));
  await fs.writeFile(path.join(tmp, 'server.js'), `
    app.use((req, res, next) => {
      res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; script-src 'self'");
      next();
    });
  `);

  const res = await runDare({
    sourceDir: tmp,
    logs: "Console error in browser: Applying inline style violates the following Content Security Policy directive 'style-src 'self''.",
  });
  assert.equal(res.ok, true);
  assert.equal(res.ruleId, 'CSP_INLINE_VIOLATION');
  assert.deepEqual(res.files, ['server.js']);
  const updated = await fs.readFile(path.join(tmp, 'server.js'), 'utf8');
  assert.match(updated, /style-src 'self' 'unsafe-inline'/);
  assert.match(updated, /script-src 'self' 'unsafe-inline'/);
  await fs.rm(tmp, { recursive: true, force: true });
});

test('3. repair-guard distinguishes API_NON_JSON, CRUD_UPDATE_DELETE, and CSP_INLINE progress stages', () => {
  const fpJson = buildFailureFingerprint('PREVIEW_FAILED: GET /api/tasks returned HTTP 200 (expected 200 JSON)');
  const fpCrud = buildFailureFingerprint('PREVIEW_FAILED: POST+GET /api/tasks succeeded but PUT and DELETE did not remove or update the record');
  const fpCsp = buildFailureFingerprint("PREVIEW_FAILED: Applying inline style violates Content Security Policy directive 'style-src 'self''");
  assert.notEqual(fpJson, fpCrud);
  assert.notEqual(fpCrud, fpCsp);
  assert.notEqual(fpJson, fpCsp);
});

test('4. pipeline.js includes server preload, progress scoring, and partial progress preservation', async () => {
  const src = await fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8');
  assert.match(src, /function scoreVerificationProgress\(/);
  assert.match(src, /bestProgressCheckpoint/);
  assert.match(src, /targetPreload/);
  assert.match(src, /Preserved partial repair progress/);
});
