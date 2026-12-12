/**
 * Hybrid Full-stack Preview Engine 4.0 — Comprehensive Integration & Compatibility Matrix Tests (P1–P6).
 * Covers real Node/SQLite full-stack runtime + Playwright reload persistence, honest DB adapters,
 * Docker Compose static graph classification, Panel hybrid gate enforcement, and Scenarios A–F.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  NativePreview,
  evaluatePreviewGate,
} from '../src/runtime/native-preview.js';
import {
  evaluateAcceptanceGate,
  GATE_OUTCOMES,
  SUPPORT_STATUS,
  detectAppProfile,
  verifySqlite,
  verifyPostgres,
  verifyMysql,
  verifyMongo,
  verifyRedis,
  verifyRequiredDatabases,
  validateSoloHostPackage,
  parseComposeGraph,
  COMPOSE_STRATEGIES,
} from '../src/runtime/index.js';
import { runPlaywrightE2E, runFullStackScenario } from '../src/testing/playwright.js';
import { runBackendQa } from '../src/testing/backend-qa.js';
import { deterministicEvaluate } from '../src/panel/evaluator.js';
import { PanelReadTools } from '../src/panel/tools.js';
import { summarizePreviousFailure } from '../src/panel/dispatcher.js';

const tmpDirs = [];
async function makeTmpDir(prefix = 'paf-pe4-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(
      abs,
      typeof content === 'string' ? content : JSON.stringify(content, null, 2),
      'utf8',
    );
  }
  return root;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function buildSqliteTaskManagerFiles({ withAuth = false, volatileBug = false } = {}) {
  const serverJs = `
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
${volatileBug ? '' : "const { DatabaseSync } = require('node:sqlite');"}

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'app.db');

${volatileBug ? 'const memItems = []; let nextId = 1;' : `
const db = new DatabaseSync(DB_PATH);
db.exec('CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, status TEXT DEFAULT "open")');
`}

${withAuth ? `
const sessions = new Map();
function getSession(req) {
  const cookie = String(req.headers.cookie || '');
  const m = cookie.match(/sid=([a-z0-9]+)/i);
  return m && sessions.get(m[1]) ? sessions.get(m[1]) : null;
}
` : ''}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('INVALID_JSON')); }
    });
  });
}

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(data));
}

const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const p = u.pathname;
    if (req.method === 'GET' && p === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (req.method === 'GET' && p === '/health') {
      return sendJson(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/ready') {
      return sendJson(res, 200, { ok: true, db: ${volatileBug ? "'memory'" : "'sqlite'"} });
    }
    ${withAuth ? `
    if (req.method === 'POST' && p === '/api/auth/register') {
      const body = await readJson(req);
      const sid = 'sess' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      sessions.set(sid, { email: body.email || 'user@example.com' });
      return sendJson(res, 201, { ok: true, user: { email: body.email } }, { 'set-cookie': 'sid=' + sid + '; Path=/; HttpOnly; SameSite=Lax' });
    }
    if (req.method === 'POST' && p === '/api/auth/login') {
      const body = await readJson(req);
      const sid = 'sess' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      sessions.set(sid, { email: body.email || 'user@example.com' });
      return sendJson(res, 200, { ok: true, user: { email: body.email } }, { 'set-cookie': 'sid=' + sid + '; Path=/; HttpOnly; SameSite=Lax' });
    }
    ` : ''}
    if (p === '/api/items' && req.method === 'GET') {
      ${withAuth ? "if (!getSession(req)) return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Login required' } });" : ''}
      ${volatileBug
        ? 'return sendJson(res, 200, { items: memItems });'
        : 'return sendJson(res, 200, { items: db.prepare("SELECT id, title, status FROM items ORDER BY id DESC").all() });'}
    }
    if (p === '/api/items' && req.method === 'POST') {
      ${withAuth ? "if (!getSession(req)) return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Login required' } });" : ''}
      const body = await readJson(req);
      const title = String(body.title || body.name || '').trim();
      if (!title) {
        return sendJson(res, 400, { error: { code: 'VALIDATION_ERROR', message: 'Title is required' } });
      }
      ${volatileBug
        ? 'const item = { id: nextId++, title, status: body.status || "open" }; memItems.unshift(item); return sendJson(res, 201, { item });'
        : 'const info = db.prepare("INSERT INTO items (title, status) VALUES (?, ?)").run(title, body.status || "open"); const item = db.prepare("SELECT id, title, status FROM items WHERE id = ?").get(info.lastInsertRowid); return sendJson(res, 201, { item });'}
    }
    if (p.startsWith('/api/items/') && req.method === 'PUT') {
      ${withAuth ? "if (!getSession(req)) return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Login required' } });" : ''}
      const id = Number(decodeURIComponent(p.split('/').pop()));
      const body = await readJson(req);
      const title = String(body.title || body.name || '').trim();
      ${volatileBug
        ? 'const it = memItems.find((x) => x.id === id); if (!it) return sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } }); if (title) it.title = title; return sendJson(res, 200, { item: it });'
        : 'db.prepare("UPDATE items SET title = COALESCE(NULLIF(?, \'\'), title) WHERE id = ?").run(title, id); const item = db.prepare("SELECT id, title, status FROM items WHERE id = ?").get(id); if (!item) return sendJson(res, 404, { error: { code: "NOT_FOUND", message: "Not found" } }); return sendJson(res, 200, { item });'}
    }
    if (p.startsWith('/api/items/') && req.method === 'DELETE') {
      ${withAuth ? "if (!getSession(req)) return sendJson(res, 401, { error: { code: " + "'UNAUTHORIZED'" + ", message: " + "'Login required'" + " } });" : ''}
      const id = Number(decodeURIComponent(p.split('/').pop()));
      ${volatileBug
        ? 'const idx = memItems.findIndex((x) => x.id === id); if (idx >= 0) memItems.splice(idx, 1); return sendJson(res, 200, { ok: true });'
        : 'db.prepare("DELETE FROM items WHERE id = ?").run(id); return sendJson(res, 200, { ok: true });'}
    }
    return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Route not found' } });
  } catch (err) {
    return sendJson(res, 400, { error: { code: 'BAD_REQUEST', message: err.message } });
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('Listening on http://127.0.0.1:' + PORT);
});
`;

  const indexHtml = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Task Workspace</title></head>
<body>
  <main>
    <h1>Task Workspace</h1>
    <form id="taskForm">
      <input id="titleInput" name="title" type="text" placeholder="Add a task..." required />
      <button id="submitBtn" type="submit">Add Task</button>
    </form>
    <ul id="taskList"></ul>
  </main>
  <script>
    async function loadTasks() {
      const res = await fetch('/api/items');
      const data = await res.json();
      const list = document.getElementById('taskList');
      list.innerHTML = (data.items || []).map((t) => '<li data-id="' + t.id + '">' + t.title + '</li>').join('');
    }
    document.getElementById('taskForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const inp = document.getElementById('titleInput');
      const title = inp.value.trim();
      if (!title) return;
      const res = await fetch('/api/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title }),
      });
      if (res.ok) {
        inp.value = '';
        await loadTasks();
      }
    });
    loadTasks();
  </script>
</body>
</html>`;

  return {
    'package.json': {
      name: withAuth ? 'solohost-auth-shop' : 'task-manager-sqlite',
      version: '1.0.0',
      scripts: { start: 'node server.js' },
    },
    'blueprint.json': {
      entities: [{ name: 'items', tableName: 'items', fields: [{ name: 'title', type: 'string' }] }],
      api: [{ method: 'GET', path: '/api/items' }, { method: 'POST', path: '/api/items' }],
      security: withAuth ? { authRequired: true } : { authRequired: false },
      roles: withAuth ? [{ name: 'admin' }] : [],
    },
    Dockerfile: 'FROM node:22-alpine\nWORKDIR /app\nCOPY . .\nEXPOSE 8080\nCMD ["npm", "start"]\n',
    'docker-compose.yml': `services:
  app:
    build: .
    ports:
      - "8080:8080"
    labels:
      pi.ui.primary: "true"
    volumes:
      - appdata:/data
volumes:
  appdata:
`,
    'server.js': serverJs,
    'public/index.html': indexHtml,
  };
}

test.after(async () => {
  for (const d of tmpDirs) {
    await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// P1 + Scenario A: Real Node + SQLite full-stack app passes all mandatory stages + persists evidence files
// ---------------------------------------------------------------------------
test('P1 + Scenario A: NativePreview.run verifies full-stack Node/SQLite app with real evidencePaths & hybrid_gate', { timeout: 60000 }, async () => {
  const root = await makeTmpDir('paf-scena-');
  const metaDir = path.join(root, '.meta');
  const artifactsDir = path.join(root, '.artifacts');
  await writeTree(root, buildSqliteTaskManagerFiles());

  const preview = new NativePreview({
    cfg: { preview: { requireBrowserTest: true, runBackendQa: true } },
    log: { warn() {}, info() {} },
  });

  try {
    const res = await preview.run({
      sourcePath: root,
      projectSlug: 'scenario-a-sqlite',
      metadataDir: metaDir,
      artifactsDir,
      keepRunning: false,
      timeout: 45,
      acceptancePlan: {
        requireBackendQa: true,
        fullStackScenario: true,
      },
    });

    assert.equal(res.status, 'passed', res.error || JSON.stringify(res.hybrid_gate));
    assert.equal(res.verificationStatus, 'VERIFIED_UI');
    assert.equal(res.runtimeProfile.support_status, SUPPORT_STATUS.FULLY_SUPPORTED);
    assert.ok(res.hybrid_gate, 'hybrid_gate must be present');
    assert.equal(res.hybrid_gate.outcome, GATE_OUTCOMES.VERIFIED);
    assert.equal(res.hybrid_gate.production_deployment_verified, false);

    for (const st of ['SOURCE_VALIDATED', 'RUNTIME_PASSED', 'HTTP_VERIFIED', 'UI_VERIFIED', 'API_VERIFIED', 'INTEGRATION_VERIFIED', 'PERSISTENCE_VERIFIED', 'SECURITY_VERIFIED']) {
      const stageObj = res.hybrid_gate.stages[st];
      assert.ok(stageObj, `missing stage ${st}`);
      assert.equal(stageObj.status, 'PASS', `${st} expected PASS, got ${stageObj.status}: ${stageObj.summary}`);
      assert.ok(stageObj.evidencePath, `${st} must attach evidencePath`);
      assert.equal(fssync.existsSync(stageObj.evidencePath), true, `evidencePath for ${st} missing on disk: ${stageObj.evidencePath}`);
    }

    // Also verify negative gate evaluation: critical security or lost persistence must fail gate
    const failGate = evaluatePreviewGate({
      profile: { runtime_id: 'nodejs', preview_supported: true, database_requirements: [{ id: 'sqlite', required: true }] },
      health: true,
      browserResult: { status: 'passed' },
      securityResult: { ok: false, critical: 1 },
      persistenceResult: { ok: false, summary: 'Data lost after restart' },
    });
    assert.equal(failGate.status, 'preview_failed');
    assert.equal(failGate.hybrid_gate.outcome, GATE_OUTCOMES.FAILED);
    assert.ok(failGate.hybrid_gate.mandatory_failures.includes('SECURITY_VERIFIED'));
    assert.ok(failGate.hybrid_gate.mandatory_failures.includes('PERSISTENCE_VERIFIED'));
  } finally {
    await preview.stopAll();
  }
});

// ---------------------------------------------------------------------------
// P2: Real Playwright fullStackScenario (form submit + API + page.reload persistence)
// ---------------------------------------------------------------------------
test('P2: runFullStackScenario passes when item survives page.reload() and fails when state vanishes on reload', { timeout: 60000 }, async () => {
  const rootPersist = await makeTmpDir('paf-p2-ok-');
  const rootReset = await makeTmpDir('paf-p2-fail-');
  const shotOk = path.join(rootPersist, 'shot-before.png');
  const shotAfterOk = path.join(rootPersist, 'shot-after.png');

  await writeTree(rootPersist, buildSqliteTaskManagerFiles());

  // Volatile UI+API server where reload clears items
  await writeTree(rootReset, {
    'package.json': { name: 'volatile-ui', version: '1.0.0', scripts: { start: 'node server.js' } },
    'server.js': `
const http = require('node:http');
const PORT = Number(process.env.PORT || 3000);
const html = \`<!doctype html><html><body>
  <form id="f"><input name="title" id="t" required><button type="submit">Save</button></form>
  <ul id="list"></ul>
  <script>
    document.getElementById('f').addEventListener('submit', async (e) => {
      e.preventDefault();
      const v = document.getElementById('t').value;
      await fetch('/api/items', { method: 'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({ title: v }) });
      const li = document.createElement('li'); li.textContent = v; document.getElementById('list').appendChild(li);
    });
  </script>
</body></html>\`;
http.createServer((req, res) => {
  if (req.url === '/' && req.method === 'GET') { res.writeHead(200, {'content-type':'text/html'}); return res.end(html); }
  if (req.url === '/health') { res.writeHead(200, {'content-type':'application/json'}); return res.end('{"ok":true}'); }
  if (req.url === '/api/items' && req.method === 'POST') { res.writeHead(201, {'content-type':'application/json'}); return res.end('{"item":{"id":1}}'); }
  res.writeHead(404); res.end('not found');
}).listen(PORT, '127.0.0.1');
`,
  });

  const p1 = new NativePreview({ cfg: { preview: { requireBrowserTest: false, runBackendQa: false } }, log: { warn() {}, info() {} } });
  const p2 = new NativePreview({ cfg: { preview: { requireBrowserTest: false, runBackendQa: false } }, log: { warn() {}, info() {} } });

  try {
    const startOk = await p1.run({ sourcePath: rootPersist, projectSlug: 'p2-persist', keepRunning: true, timeout: 30 });
    assert.equal(startOk.status, 'passed', startOk.error);

    const directFull = await runFullStackScenario({
      uiUrl: startOk.url,
      screenshotPath: shotOk,
      afterScreenshotPath: shotAfterOk,
    });
    assert.equal(directFull.status, 'passed', directFull.error);
    assert.equal(directFull.evidence.fullStack.executed, true);
    assert.equal(directFull.evidence.fullStack.apiOk, true);
    assert.equal(directFull.evidence.fullStack.persistedAfterReload, true);
    assert.equal(fssync.existsSync(shotOk), true);
    assert.equal(fssync.existsSync(shotAfterOk), true);

    const startVolatile = await p2.run({ sourcePath: rootReset, projectSlug: 'p2-volatile', keepRunning: true, timeout: 30 });
    assert.equal(startVolatile.status, 'passed', startVolatile.error);

    const failFull = await runPlaywrightE2E({
      uiUrl: startVolatile.url,
      fullStackScenario: true,
    });
    assert.equal(failFull.status, 'failed');
    assert.equal(failFull.evidence.fullStack.executed, true);
    assert.equal(failFull.evidence.fullStack.reloaded, true);
    assert.equal(failFull.evidence.fullStack.persistedAfterReload, false);
  } finally {
    await p1.stopAll();
    await p2.stopAll();
  }
});

// ---------------------------------------------------------------------------
// P3 + Scenario E (Redis): Honest Database Adapters
// ---------------------------------------------------------------------------
test('P3 + Scenario E: Database adapters report real / unavailable honestly and support real Redis TCP RESP PING', async () => {
  const dir = await makeTmpDir('paf-db-');

  const sqlite = await verifySqlite({ sourceDir: dir });
  assert.equal(sqlite.mode, 'real');
  assert.equal(sqlite.ok, true);

  const pgMissing = await verifyPostgres({ connectionString: '' });
  assert.equal(pgMissing.mode, 'unavailable');
  assert.equal(pgMissing.ok, false);
  assert.equal(pgMissing.error, 'POSTGRES_URL_MISSING');

  const pgNoDriver = await verifyPostgres({ connectionString: 'postgres://user:pass@127.0.0.1:59999/db', sourceDir: dir });
  assert.equal(pgNoDriver.mode, 'unavailable');
  assert.equal(pgNoDriver.ok, false);

  const myMissing = await verifyMysql({ connectionString: '' });
  assert.equal(myMissing.mode, 'unavailable');
  assert.equal(myMissing.ok, false);

  const mongoMissing = await verifyMongo({ connectionString: '' });
  assert.equal(mongoMissing.mode, 'unavailable');
  assert.equal(mongoMissing.ok, false);

  const redisMissing = await verifyRedis({ connectionString: '' });
  assert.equal(redisMissing.mode, 'unavailable');
  assert.equal(redisMissing.error, 'REDIS_NOT_BUNDLED');

  // Real local TCP RESP server for Redis PING probe
  const redisPort = await freePort();
  const mockResp = net.createServer((sock) => {
    let data = '';
    sock.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (/PING/i.test(data)) {
        sock.write('+PONG\r\n');
      }
    });
  });
  await new Promise((resolve) => mockResp.listen(redisPort, '127.0.0.1', resolve));
  try {
    const redisReal = await verifyRedis({ connectionString: `redis://127.0.0.1:${redisPort}` });
    assert.equal(redisReal.mode, 'real');
    assert.equal(redisReal.ok, true);
  } finally {
    await new Promise((resolve) => mockResp.close(resolve));
  }

  const downPort = await freePort();
  const redisUnreach = await verifyRedis({ connectionString: `redis://127.0.0.1:${downPort}` });
  assert.equal(redisUnreach.mode, 'unavailable');
  assert.equal(redisUnreach.ok, false);

  const multi = await verifyRequiredDatabases([{ id: 'sqlite' }, { id: 'postgresql' }], { sourceDir: dir });
  assert.equal(multi.ok, false);
  assert.equal(multi.allTested, false);
  assert.deepEqual(multi.unavailableAdapters, ['postgresql']);
});

// ---------------------------------------------------------------------------
// P4 + Scenario F: Docker Compose Static Graph & Orchestrator Strategies A / B / C
// ---------------------------------------------------------------------------
test('P4 + Scenario F: parseComposeGraph classifies Strategy A/B/C without ever claiming execution', async () => {
  const dirA = await makeTmpDir('paf-comp-a-');
  await writeTree(dirA, {
    'docker-compose.yml': `services:
  app:
    build: .
    ports: ["8080:8080"]
`,
  });
  const graphA = await parseComposeGraph(dirA);
  assert.equal(graphA.valid, true);
  assert.equal(graphA.strategy, COMPOSE_STRATEGIES.A_NATIVE);
  assert.equal(graphA.compose_executed, false);
  assert.equal(graphA.execution_status, 'STATIC_ANALYSIS_ONLY');
  assert.equal(graphA.production_deployment_verified, false);

  const dirB = await makeTmpDir('paf-comp-b-');
  await writeTree(dirB, {
    'package.json': { name: 'pg-app', scripts: { start: 'node index.js' }, dependencies: { pg: '^8.0.0' } },
    'index.js': 'console.log("hi");',
    'docker-compose.yml': `services:
  app:
    build: .
    depends_on: [postgres]
  postgres:
    image: postgres:16-alpine
`,
  });
  const graphB = await parseComposeGraph(dirB);
  assert.equal(graphB.strategy, COMPOSE_STRATEGIES.B_COMPAT_ADAPTER);
  assert.equal(graphB.compose_executed, false);
  const profB = await detectAppProfile(dirB);
  assert.equal(profB.runtimeProfile.support_status, SUPPORT_STATUS.PARTIALLY_SUPPORTED);
  assert.equal(profB.runtimeProfile.service_strategy, COMPOSE_STRATEGIES.B_COMPAT_ADAPTER);

  const dirF = await makeTmpDir('paf-comp-f-');
  await writeTree(dirF, {
    'package.json': { name: 'multi-svc', scripts: { start: 'node api.js' }, dependencies: { pg: '^8.0.0', redis: '^4.0.0' } },
    'api.js': 'console.log("api");',
    'docker-compose.yml': `services:
  api:
    build: .
    depends_on: [postgres, redis]
  worker:
    build: .
    command: node worker.js
    privileged: true
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
  postgres:
    image: postgres:16-alpine
  redis:
    image: redis:7-alpine
`,
  });
  const graphF = await parseComposeGraph(dirF);
  assert.equal(graphF.strategy, COMPOSE_STRATEGIES.C_REAL_CONTAINER_REQUIRED);
  assert.equal(graphF.compose_executed, false);
  assert.equal(graphF.production_deployment_verified, false);
  assert.ok(graphF.forbidden.length >= 2, 'must detect privileged and docker.sock');
  const profF = await detectAppProfile(dirF);
  assert.equal(profF.runtimeProfile.service_strategy, COMPOSE_STRATEGIES.C_REAL_CONTAINER_REQUIRED);
  assert.equal(profF.runtimeProfile.support_status, SUPPORT_STATUS.PARTIALLY_SUPPORTED);
});

// ---------------------------------------------------------------------------
// P5: Panel Evaluator + PanelReadTools + Failure Summary Integration
// ---------------------------------------------------------------------------
test('P5: Panel evaluator blocks pass on hybrid_gate failures, tools surface gate, and failure summary preserves evidencePaths', async () => {
  const dir = await makeTmpDir('paf-p5-');
  const sourceDir = path.join(dir, 'source');
  const metaDir = path.join(dir, 'meta');
  await writeTree(sourceDir, {
    'package.json': { name: 'demo', scripts: { start: 'node server.js' } },
    'server.js': 'console.log("ok")',
  });
  await writeTree(metaDir, {
    'runtime.json': {
      status: 'running',
      support_status: SUPPORT_STATUS.FULLY_SUPPORTED,
      runtimeProfile: { runtime_id: 'nodejs', support_status: SUPPORT_STATUS.FULLY_SUPPORTED },
      hybrid_gate: {
        outcome: GATE_OUTCOMES.VERIFIED,
        mandatory_failures: [],
        stages: {
          API_VERIFIED: { status: 'PASS', evidencePath: '/tmp/backend-qa.json' },
        },
      },
    },
    'backend-qa.json': { ok: true, status: 'PASS', score: 92 },
  });

  // 1. deterministicEvaluate rejects a result with mandatory_failures
  const ev = deterministicEvaluate(
    { spec: { kind: 'verify' }, title: 'Verify app' },
    {
      status: 'passed',
      checks: [{ name: 'http', pass: true }],
      hybrid_gate: {
        outcome: GATE_OUTCOMES.FAILED,
        mandatory_failures: ['PERSISTENCE_VERIFIED'],
        stages: {
          PERSISTENCE_VERIFIED: {
            status: 'FAIL',
            summary: 'Data lost after restart',
            evidencePath: '/tmp/meta/backend-qa.json',
          },
        },
      },
    },
  );
  assert.equal(ev.resolved, false);
  assert.match(ev.reason, /PERSISTENCE_VERIFIED/);
  assert.match(ev.reason, /backend-qa\.json/);

  // 2. summarizePreviousFailure attaches hybridGate failedStages + evidencePath
  const summary = summarizePreviousFailure({
    status: 'failed',
    summary: 'Gate failed',
    hybrid_gate: {
      outcome: GATE_OUTCOMES.FAILED,
      mandatory_failures: ['API_VERIFIED'],
      mandatory_not_tested: [],
      stages: {
        API_VERIFIED: { status: 'FAIL', summary: 'POST /api/items 500', evidencePath: '/tmp/meta/backend-qa.json' },
      },
    },
  });
  assert.equal(summary.hybridGate.failedStages.length, 1);
  assert.equal(summary.hybridGate.failedStages[0].stage, 'API_VERIFIED');
  assert.equal(summary.hybridGate.failedStages[0].evidencePath, '/tmp/meta/backend-qa.json');

  // 3. PanelReadTools get_runtime returns runtimeProfile + hybrid_gate + backendQa
  const project = { id: 'p5proj', slug: 'p5proj', name: 'P5 Proj', status: 'ready' };
  const fakeProjects = {
    get: (id) => (id === 'p5proj' ? project : null),
    sourceDir: () => sourceDir,
    async readMetadata(_proj, file, fallback = null) {
      try {
        return JSON.parse(await fs.readFile(path.join(metaDir, file), 'utf8'));
      } catch {
        return fallback;
      }
    },
  };
  const tools = new PanelReadTools({ projects: fakeProjects });
  const rt = await tools.run('get_runtime', { projectId: 'p5proj' }, { boundProjectKey: 'p5proj' });
  assert.equal(rt.support_status, SUPPORT_STATUS.FULLY_SUPPORTED);
  assert.equal(rt.hybrid_gate.outcome, GATE_OUTCOMES.VERIFIED);
  assert.equal(rt.backendQa.score, 92);
});

// ---------------------------------------------------------------------------
// P6 Benchmark Matrix: Scenarios B (POS Postgres), C (FastAPI Python), D (Ecommerce Auth SoloHost)
// ---------------------------------------------------------------------------
test('P6 Matrix Scenario B: POS Postgres app never fakes FULL postgres verification when Postgres is unavailable', async () => {
  const dir = await makeTmpDir('paf-scenb-');
  await writeTree(dir, {
    'package.json': {
      name: 'pos-postgres',
      version: '1.0.0',
      scripts: { start: 'node server.js' },
      dependencies: { pg: '^8.11.0' },
    },
    'server.js': `
const http = require('node:http');
http.createServer((req, res) => {
  res.writeHead(200, {'content-type':'application/json'});
  res.end('{"ok":true}');
}).listen(Number(process.env.PORT || 3000), '127.0.0.1');
`,
    'public/index.html': '<!doctype html><html><body><h1>POS</h1><div id="app">ready</div></body></html>',
  });

  const detected = await detectAppProfile(dir);
  assert.equal(detected.runtimeProfile.support_status, SUPPORT_STATUS.PARTIALLY_SUPPORTED);
  assert.ok(detected.runtimeProfile.database_requirements.some((d) => d.id === 'postgresql'));

  const dbCheck = await verifyRequiredDatabases(detected.runtimeProfile.database_requirements, { sourceDir: dir });
  assert.equal(dbCheck.ok, false);
  assert.deepEqual(dbCheck.unavailableAdapters, ['postgresql']);

  const gate = evaluatePreviewGate({
    profile: detected.runtimeProfile,
    health: true,
    browserResult: { status: 'passed' },
    databaseResult: dbCheck,
  });
  assert.notEqual(gate.hybrid_gate.outcome, GATE_OUTCOMES.VERIFIED);
  assert.equal(gate.hybrid_gate.stages.DATABASE_VERIFIED.status, 'NOT_TESTED');
});

test('P6 Matrix Scenario C: Python FastAPI CRM profile detects Python cleanly and reports honest failure without PyPI install', async () => {
  const dir = await makeTmpDir('paf-scenc-');
  await writeTree(dir, {
    'requirements.txt': 'fastapi==0.115.0\nuvicorn==0.30.0\n',
    'app.py': 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/health")\ndef h(): return {"ok": True}\n',
  });

  const detected = await detectAppProfile(dir);
  assert.equal(detected.runtimeProfile.framework, 'python');
  assert.equal(detected.runtimeProfile.runtime_id, 'other-language');
  assert.equal(detected.runtimeProfile.preview_supported, true);

  // Offline sandbox should honestly report INSTALL_FAILED or TOOLCHAIN_MISSING rather than faking a pass
  const preview = new NativePreview({ cfg: { preview: { requireBrowserTest: false } }, log: { warn() {}, info() {} } });
  try {
    const res = await preview.run({ sourcePath: dir, projectSlug: 'scenario-c-py', timeout: 15 });
    if (res.status === 'passed') {
      assert.equal(res.health, true);
    } else {
      assert.ok(['INSTALL_FAILED', 'TOOLCHAIN_MISSING', 'PROCESS_EXITED', 'INSTALL_TIMEOUT'].includes(res.reasonCode), `unexpected reasonCode: ${res.reasonCode}`);
    }
  } finally {
    await preview.stopAll();
  }
});

test('P6 Matrix Scenario D: Ecommerce Node + Auth + SQLite + SoloHost passes Backend QA auth/persistence and static SoloHost checks', { timeout: 60000 }, async () => {
  const dir = await makeTmpDir('paf-scend-');
  await writeTree(dir, buildSqliteTaskManagerFiles({ withAuth: true }));

  const qa = await runBackendQa({ sourceDir: dir });
  assert.equal(qa.ok, true, qa.reason || JSON.stringify(qa.checks));
  assert.equal(qa.status, 'PASS');
  assert.equal(qa.checks.auth.required, true);
  assert.equal(qa.checks.auth.ok, true, JSON.stringify(qa.checks.auth));
  assert.equal(qa.checks.auth.hasHttpOnlyCookie, true);
  assert.equal(qa.persistenceRestartPassed, true);

  const solo = await validateSoloHostPackage(dir);
  assert.equal(solo.mode, 'static_config');
  assert.equal(solo.production_deployment_verified, false);
  assert.equal(solo.ok, true, JSON.stringify(solo.checks));
});
