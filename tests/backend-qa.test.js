import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeUiApiCoherence, runBackendQa } from '../src/testing/backend-qa.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('runBackendQa passes 100/100 on real _core/domain app with live CRUD + SIGTERM restart proof', async () => {
  const clinicDir = path.join(ROOT, 'templates', 'domains', 'clinic');
  const res = await runBackendQa({ sourceDir: clinicDir });
  assert.equal(res.status, 'PASS', JSON.stringify(res));
  assert.equal(res.score, 100);
  assert.equal(res.persistenceRestartPassed, true);
  assert.equal(res.checks.validation.structured400, true);
  assert.equal(res.checks.healthAndReady.ok, true);
  assert.equal(res.securityCritical, 0);
});

test('runBackendQa catches legacy volatile RAM server failing restart persistence and analyzeUiApiCoherence flags missing routes', async () => {
  const volatileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'volatile-ram-server-'));
  try {
    await fs.mkdir(path.join(volatileDir, 'src'), { recursive: true });
    await fs.mkdir(path.join(volatileDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(volatileDir, 'package.json'), JSON.stringify({
      name: 'volatile-ram-fixture',
      version: '1.0.0',
      type: 'module',
      scripts: { start: 'node src/server.js' },
    }), 'utf8');
    await fs.writeFile(path.join(volatileDir, 'public', 'index.html'), '<!doctype html><html><body><h1>Volatile</h1></body></html>', 'utf8');
    await fs.writeFile(path.join(volatileDir, 'src', 'server.js'), `
      import http from 'node:http';
      const items = [];
      const srv = http.createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (u.pathname === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }
        if (u.pathname === '/api/items' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ items }));
        }
        if (u.pathname === '/api/items' && req.method === 'POST') {
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const row = { id: String(Date.now()), ...body };
          items.push(row);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ ok: true, item: row }));
        }
        res.writeHead(404);
        res.end();
      });
      srv.listen(Number(process.env.PORT || 8080), '127.0.0.1');
    `, 'utf8');

    const legacyRes = await runBackendQa({ sourceDir: volatileDir });
    assert.equal(legacyRes.status, 'FAIL');
    assert.equal(legacyRes.persistenceRestartPassed, false);
    assert.ok(legacyRes.score < 90);
  } finally {
    await fs.rm(volatileDir, { recursive: true, force: true });
  }

  // Check UI<->API mismatch detector on broken fixture
  const brokenDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ui-api-mismatch-'));
  try {
    await fs.mkdir(path.join(brokenDir, 'public'), { recursive: true });
    await fs.writeFile(path.join(brokenDir, 'public', 'app.js'), `fetch('/api/nonexistent_endpoint');`, 'utf8');
    await fs.writeFile(path.join(brokenDir, 'server.js'), `// no matching endpoint`, 'utf8');
    const coherence = await analyzeUiApiCoherence(brokenDir, { api: [] });
    assert.equal(coherence.ok, false);
    assert.ok(coherence.missingEndpoints.includes('/api/nonexistent_endpoint'));
  } finally {
    await fs.rm(brokenDir, { recursive: true, force: true });
  }
});
