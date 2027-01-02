import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  PYTHON_SCHEMA_VERSION,
  isPythonEngineAvailable,
  runPythonEngine,
  pyBuildProjectMap,
  pyAnalyzeGraphAndTrace,
  pyRunStaticDiagnostics,
  pyAnalyzeRootCause,
  pyScanSecurity,
  pyVerifyBackendContract,
  pyValidatePatch,
  buildFocusedAiContext,
  getPythonEngineStats,
  resetPythonEngineCache,
} from '../src/engineering/python-engine.js';
import { inspectRoutes } from '../src/engineering/intel/routes.js';
import { checkImports } from '../src/engineering/diagnostics/imports.js';
import { scanProject } from '../src/security/scanner.js';
import { verifyRealBackendContract } from '../src/quality/backend-contract.js';
import { applyEdits, validateEditsWithPython } from '../src/agent/apply-edit.js';
import { buildProjectModel } from '../src/agent/project-model.js';
import { enrichDiagnosisWithPython } from '../src/panel/diagnosis.js';

async function mkFixture(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1530-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return dir;
}

test('v1.53.0 contract: Python engine health, schemaVersion, cancellation, and unknown command', async () => {
  resetPythonEngineCache();
  const avail = await isPythonEngineAvailable({ forceProbe: true });
  assert.equal(avail, true, 'Python 3 must be available in this environment');

  const health = await runPythonEngine('health');
  assert.equal(health.ok, true);
  assert.equal(health.schemaVersion, PYTHON_SCHEMA_VERSION);
  assert.equal(health.engineVersion, '1.53.0');
  assert.ok(Array.isArray(health.data.capabilities) && health.data.capabilities.length === 7);

  const unknown = await runPythonEngine('nonexistent_cmd');
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'UNKNOWN_COMMAND');

  const ac = new AbortController();
  ac.abort();
  const cancelled = await runPythonEngine('health', {}, { signal: ac.signal });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.error.code, 'PYTHON_CANCELLED');

  const stats = getPythonEngineStats();
  assert.ok(stats.calls >= 3);
  assert.ok(stats.lastPeakRssKb > 0);
});

test('B1: AST parser + incremental cache on JS, Python, SQL & real domain template', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1530-cache-'));
  const appDir = await mkFixture({
    'package.json': JSON.stringify({ name: 'demo', type: 'module', dependencies: { express: '^4.21.2' } }),
    'src/server.js': `
      import express from 'express';
      import { getItems } from './repo.js';
      const app = express();
      app.get('/api/items', (_req, res) => res.json(getItems()));
      app.get('/health', (_req, res) => res.json({ ok: true }));
    `,
    'src/repo.js': `
      export function getItems() {
        return db.prepare('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);').all();
      }
    `,
    'public/app.js': `
      export async function load() {
        return fetch('/api/items').then(r => r.json());
      }
    `,
    'worker.py': `
import os
from fastapi import FastAPI
app = FastAPI()
@app.get('/api/py-health')
def py_health():
    return {'ok': True}
`,
  });

  try {
    const first = await pyBuildProjectMap(appDir, { cacheDir, includeFilesDetail: true });
    assert.equal(first.ok, true);
    assert.equal(first.data.incremental.hit, false);
    assert.ok(first.data.incremental.parsedFiles >= 5);
    assert.ok(first.data.routes.some((r) => r.path === '/api/items'));
    assert.ok(first.data.routes.some((r) => r.path === '/api/py-health'), 'Python AST must extract FastAPI route');
    assert.ok(first.data.tables.includes('items'));

    const second = await pyBuildProjectMap(appDir, { cacheDir, includeFilesDetail: false });
    assert.equal(second.ok, true);
    assert.equal(second.data.incremental.hit, true);
    assert.equal(second.data.incremental.parsedFiles, 0);
    assert.ok(second.data.incremental.reusedFiles >= 5);

    // Ensure cache did NOT pollute app sourceDir
    const appEntries = await fs.readdir(appDir);
    assert.equal(appEntries.includes('metadata'), false);
    assert.equal(appEntries.includes('engine-cache.json'), false);

    // Real template scan via Node.js inspectRoutes integration
    const realTpl = path.resolve('templates/domains/commerce');
    const rt = await inspectRoutes(realTpl);
    assert.equal(rt.ok, true);
    assert.equal(rt.data.pythonIntel?.engine, 'python');
    assert.ok(rt.data.pythonIntel.routeCount > 0);
  } finally {
    await fs.rm(appDir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

test('B2: dependency graph, symbol callers, execution trace & buildProjectModel integration', async () => {
  const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-v1530-b2-'));
  const appDir = await mkFixture({
    'package.json': JSON.stringify({ name: 'demo', type: 'module' }),
    'src/server.js': `
      import { listOrders } from './orders.js';
      app.get('/api/orders', (req, res) => res.json(listOrders()));
    `,
    'src/orders.js': `
      import { runQuery } from './db.js';
      export function listOrders() { return runQuery('SELECT * FROM orders'); }
    `,
    'src/db.js': `
      export function runQuery(sql) { return []; }
    `,
  });

  try {
    const res = await pyAnalyzeGraphAndTrace(appDir, {
      cacheDir,
      symbol: 'listOrders',
      entry: '/api/orders',
      changedFiles: ['src/db.js'],
    });
    assert.equal(res.ok, true);
    assert.ok(res.data.graph.edgeCount >= 2);
    assert.ok(res.data.symbolCallers.callers.some((c) => c.file === 'src/server.js'));
    assert.ok(res.data.executionTrace.hops.length >= 2);
    assert.ok(res.data.impactedFiles.includes('src/orders.js'));
    assert.ok(res.data.impactedFiles.includes('src/server.js'));

    const model = await buildProjectModel(appDir, { cacheDir });
    assert.equal(model.pythonIntel?.engine, 'python');
    assert.ok(model.pythonIntel.edgeCount >= 2);
  } finally {
    await fs.rm(appDir, { recursive: true, force: true });
    await fs.rm(cacheDir, { recursive: true, force: true });
  }
});

test('B5: multi-language static diagnostics & checkImports integration', async () => {
  const appDir = await mkFixture({
    'package.json': JSON.stringify({ name: 'diag-app', type: 'module' }),
    'src/index.js': "import { helper } from './helper';\nexport const x = helper();\n",
    'src/helper.js': 'export function helper() { return 1; }\n',
    'broken.py': 'def oops(:\n    pass\n',
    'bad.json': '{ "unterminated": true',
  });

  try {
    const py = await pyRunStaticDiagnostics(appDir, { checks: ['syntax', 'imports', 'json'] });
    assert.equal(py.ok, true);
    assert.equal(py.data.ok, false);
    assert.ok(py.data.errors.some((e) => e.kind === 'IMPORT_EXT' && e.file === 'src/index.js'));
    assert.ok(py.data.errors.some((e) => e.kind === 'SYNTAX_ERROR' && e.file === 'broken.py'));
    assert.ok(py.data.errors.some((e) => e.kind === 'JSON_PARSE_ERROR' && e.file === 'bad.json'));

    const nodeCheck = await checkImports(appDir);
    assert.equal(nodeCheck.ok, false);
    assert.equal(nodeCheck.data.engine, 'hybrid-node-python');
    assert.ok(nodeCheck.data.findings.some((f) => f.kind === 'IMPORT_EXT'));
  } finally {
    await fs.rm(appDir, { recursive: true, force: true });
  }
});

test('B3: evidence-based root cause analysis gates unverified claims and catches real bugs', async () => {
  const buggyDir = await mkFixture({
    'package.json': JSON.stringify({ name: 'buggy', type: 'module' }),
    'src/server.js': `
      import express from 'express';
      const app = express();
      app.get('/api/items', (_req, res) => {
        const rows = db.prepare('SELECT * FROM items').all().rows;
        res.json(rows);
      });
    `,
    'public/app.js': `fetch('/api/items'); fetch('/api/missing-endpoint');`,
  });
  const cleanDir = await mkFixture({
    'package.json': JSON.stringify({ name: 'clean', type: 'module' }),
    'README.md': '# Hello',
  });

  try {
    const diag = await enrichDiagnosisWithPython(buggyDir, {
      userRequirement: 'Fix empty items list',
      logs: 'TypeError: Cannot read properties of undefined (reading "rows") at src/server.js:5:18',
      entry: '/api/items',
    });
    assert.equal(diag.ok, true);
    assert.equal(diag.engine, 'python');
    assert.equal(diag.evidenceLevel, 'VERIFIED');
    assert.equal(diag.evidenceInsufficient, false);
    assert.ok(diag.rootCauseRef && diag.rootCauseRef.includes('src/server.js'));
    assert.ok(diag.contextText.length > 0 && diag.contextText.length <= 1400);

    // Clean app with zero error evidence must remain UNVERIFIED (no hallucinated rootCauseRef!)
    const emptyDiag = await enrichDiagnosisWithPython(cleanDir, { userRequirement: 'Why slow?' });
    assert.equal(emptyDiag.ok, true);
    assert.equal(emptyDiag.evidenceInsufficient, true);
    assert.equal(emptyDiag.rootCauseRef, null);
    assert.equal(emptyDiag.evidenceLevel, 'UNVERIFIED');
  } finally {
    await fs.rm(buggyDir, { recursive: true, force: true });
    await fs.rm(cleanDir, { recursive: true, force: true });
  }
});

test('B6: security analysis catches real threats without breaking public config rules', async () => {
  const dirtyDir = await mkFixture({
    'package.json': JSON.stringify({ name: 'dirty', type: 'module' }),
    'docker-compose.yml': "services:\n  web:\n    privileged: true\n    volumes:\n      - /var/run/docker.sock:/var/run/docker.sock\n",
    'src/server.js': `
      const sql = \`SELECT * FROM users WHERE id = \${req.params.id}\`;
      const p = path.join('/data', req.query.file);
      fetch(req.body.url);
    `,
    'public/app.js': 'el.innerHTML = `<div>${userInput}</div>`;',
  });
  const docDir = await mkFixture({
    'README.md': 'HUB_ID=abc-123\nPUBLIC_BASE_URL=https://example.com\n# No privileged: true, no docker.sock\n',
    'docker-compose.yml': '# Never mount /var/run/docker.sock\nservices:\n  app:\n    image: example:1.0\n',
  });

  try {
    const dirty = await scanProject(dirtyDir);
    assert.equal(dirty.engine, 'hybrid-node-python');
    assert.equal(dirty.status, 'BLOCK');
    assert.equal(dirty.operationImpact, 'BLOCK_PUBLIC_RELEASE');
    const checks = new Set(dirty.findings.map((f) => f.check));
    assert.ok(checks.has('DOCKER_CHECK'));
    assert.ok(checks.has('SQL_INJECTION'));
    assert.ok(checks.has('PATH_TRAVERSAL'));
    assert.ok(checks.has('SSRF_RISK'));
    assert.ok(checks.has('XSS_INNERHTML'));

    const doc = await scanProject(docDir);
    assert.equal(doc.status === 'BLOCK', false, 'Docs/comment disclaimers must NOT block');
  } finally {
    await fs.rm(dirtyDir, { recursive: true, force: true });
    await fs.rm(docDir, { recursive: true, force: true });
  }
});

test('B4: backend contract verification (SQLite DDL, SSRF block, live loopback probe)', async () => {
  const dir = await mkFixture({
    'package.json': JSON.stringify({ name: 'api-app', type: 'module', dependencies: { express: '^4.21.2' } }),
    'src/server.js': `
      import express from 'express';
      const app = express();
      db.exec(\`CREATE TABLE IF NOT EXISTS products (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price REAL NOT NULL);\`);
      app.get('/api/products', (_req, res) => res.json(db.prepare('SELECT * FROM products').all()));
      app.get('/health', (_req, res) => res.json({ ok: true }));
    `,
    'public/app.js': `fetch('/api/products');`,
  });

  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(req.url === '/health' ? JSON.stringify({ ok: true }) : JSON.stringify([{ id: 1, name: 'Coffee', price: 3 }]));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;

  try {
    const live = await pyVerifyBackendContract(dir, { baseUrl: `http://127.0.0.1:${port}` });
    assert.equal(live.ok, true);
    assert.equal(live.data.ok, true);
    assert.deepEqual(live.data.payloadHints.products.sort(), ['name', 'price']);
    assert.ok(live.data.probeResults.some((p) => p.route === '/health' && p.status === 200));

    // Reject non-loopback probe URLs (SSRF protection)
    const blocked = await pyVerifyBackendContract(dir, { baseUrl: 'http://169.254.169.254/latest/meta-data/' });
    assert.equal(blocked.ok, true);
    assert.equal(blocked.data.probeError, 'BLOCKED_NON_LOOPBACK_PROBE_URL');

    // Node.js wrapper integration on real commerce template
    const realContract = await verifyRealBackendContract(path.resolve('templates/domains/commerce'));
    assert.equal(realContract.pythonContract?.engine, 'python');
  } finally {
    srv.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('B7: read-only patch validation rejects escape/forbidden/broken syntax before Node writes', async () => {
  const dir = await mkFixture({
    'src/app.js': 'export const a = 1;\nexport const b = 2;\n',
    'public/index.html': '<h1>Frozen UI</h1>\n',
    'config.json': '{"ok": true}\n',
  });

  try {
    const check = await validateEditsWithPython(dir, [
      { path: 'src/app.js', search: 'export const a = 1;', replace: 'export const a = 42;' },
      { path: '../evil.js', content: 'boom' },
      { path: 'public/index.html', content: '<h1>Broken</h1>' },
      { path: 'config.json', content: '{ bad json' },
    ], { forbidPaths: ['public/**'] });
    assert.equal(check.engine, 'python');
    assert.equal(check.readOnly, true);
    assert.equal(check.accepted.length, 1);
    assert.equal(check.rejected.length, 3);
    // Confirm Python NEVER modified disk
    assert.match(await fs.readFile(path.join(dir, 'src/app.js'), 'utf8'), /a = 1/);

    // Node.js owns the write via applyEdits
    const applied = await applyEdits(dir, [
      { path: 'src/app.js', search: 'export const a = 1;', replace: 'export const a = 42;' },
      { path: 'public/index.html', content: '<h1>Frozen Changed</h1>' },
    ], { validateWithPython: true, forbidPaths: ['public/**'] });
    assert.deepEqual(applied.written, ['src/app.js']);
    assert.ok(applied.skipped.some((s) => s.path === 'public/index.html'));
    assert.match(await fs.readFile(path.join(dir, 'src/app.js'), 'utf8'), /a = 42/);
    assert.match(await fs.readFile(path.join(dir, 'public/index.html'), 'utf8'), /Frozen UI/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v1.53.0 fallback: PYTHON_ENGINE=off falls back cleanly without disabling security gate', async () => {
  const dirtyDir = await mkFixture({
    'docker-compose.yml': "services:\n  web:\n    privileged: true\n",
    'src/server.js': "app.get('/health', (_q, r) => r.json({ ok: true }));",
  });
  const prev = process.env.PYTHON_ENGINE;
  process.env.PYTHON_ENGINE = 'off';
  resetPythonEngineCache();
  try {
    const py = await pyBuildProjectMap(dirtyDir);
    assert.equal(py.ok, false);
    assert.equal(py.error.code, 'PYTHON_DISABLED');

    // Security gate MUST remain active even when Python is disabled
    const sec = await scanProject(dirtyDir);
    assert.equal(sec.engine, 'node-fallback');
    assert.equal(sec.status, 'BLOCK');

    // Focused context helper returns empty string on failed response
    assert.equal(buildFocusedAiContext(py), '');
  } finally {
    if (prev === undefined) delete process.env.PYTHON_ENGINE;
    else process.env.PYTHON_ENGINE = prev;
    resetPythonEngineCache();
    await fs.rm(dirtyDir, { recursive: true, force: true });
  }
});
