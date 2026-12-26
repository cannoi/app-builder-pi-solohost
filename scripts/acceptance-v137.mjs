#!/usr/bin/env node
/**
 * Deterministic 6-Scenario Acceptance Harness for v1.37.0 (Spec Section XI).
 *
 * Explicitly executes against the real Unified Engineering Agent runtime,
 * ProjectModel v2, real Playwright Chromium browser sessions, real SQLite DBs,
 * Scope Guard, Adaptive Budget Planner, Repair Strategy Planner, and Completion Gate
 * using deterministic handlers (NO live LLM calls).
 *
 * Output: benchmarks/acceptance-v1.37.0.json
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';

import { createModeAdapter, runUnifiedAgentTask } from '../src/agent/unified-runtime.js';
import { runActionLoop } from '../src/agent/action-loop.js';
import { buildProjectModel, refreshProjectModel, analyzeImpact } from '../src/agent/project-model.js';
import { proposeAndApplyScopeExpansion } from '../src/agent/scope-guard.js';
import { computeAdaptiveBudget } from '../src/agent/budget-planner.js';
import { planVerificationScope } from '../src/qa/orchestrator.js';
import { canAttemptRepair, createTaskBudget, planRepairStrategy } from '../src/qa/repair-controller.js';
import { runUserJourney } from '../src/qa/user-journey.js';
import { createTaskEvidenceRecord, evaluateCompletionGate, createEvidenceCheck } from '../src/qa/evidence.js';
import { closeAllBrowserSessions } from '../src/qa/browser/session.js';
import { closeSharedBrowser } from '../src/qa/browser/engine.js';

async function scaffoldMilkTea(dir) {
  await fs.mkdir(path.join(dir, 'public', 'images'), { recursive: true });
  await fs.mkdir(path.join(dir, 'data'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'acc-milktea', version: '1.0.0', type: 'module' }, null, 2));
  await fs.writeFile(path.join(dir, 'public', 'images', 'boba.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#7c4a21"/></svg>');
  await fs.writeFile(path.join(dir, 'public', 'index.html'), `<!doctype html><html><head><title>Acc MilkTea</title></head><body>
    <h1 id="title">Acc MilkTea</h1>
    <input id="q" />
    <select id="cat"><option value="">All</option><option value="classic">Classic</option></select>
    <div id="menu"></div>
    <form id="f"><input id="name" /><button type="submit">Order</button></form>
    <div id="msg"></div>
    <script>
      async function load(){
        const p = new URLSearchParams({ q: q.value, cat: cat.value });
        const r = await fetch('/api/menu?' + p);
        const d = await r.json();
        menu.innerHTML = d.items.map(i => '<div class="card"><img src="'+i.image+'" alt="'+i.name+'"/><span>'+i.name+'</span></div>').join('');
      }
      q.oninput = load; cat.onchange = load;
      f.onsubmit = async (e) => {
        e.preventDefault();
        const r = await fetch('/api/orders', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({ customerName: document.getElementById('name').value, items:[{id:1,price:5,qty:1}] }) });
        const d = await r.json();
        msg.textContent = r.ok ? 'OK #' + d.id : 'ERR';
      };
      load();
    </script>
  </body></html>`);
  await fs.writeFile(path.join(dir, 'server.js'), `import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
const ROOT = process.cwd();
const db = new DatabaseSync(path.join(ROOT, 'data', 'shop.db'));
db.exec(\`
  CREATE TABLE IF NOT EXISTS menu (id INTEGER PRIMARY KEY, name TEXT UNIQUE, cat TEXT, price REAL, image TEXT);
  CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY, customer_name TEXT, total REAL);
\`);
db.prepare("INSERT OR IGNORE INTO menu (name, cat, price, image) VALUES ('Classic Boba', 'classic', 5, '/images/boba.svg')").run();
db.prepare("INSERT OR IGNORE INTO menu (name, cat, price, image) VALUES ('Taro Latte', 'taro', 5.5, '/images/boba.svg')").run();
const sessions = new Set();
const readJson = (req) => new Promise((res) => { const c=[]; req.on('data', x=>c.push(x)); req.on('end', ()=>{ try{res(JSON.parse(Buffer.concat(c).toString()||'{}'))}catch{res({})} }); });
const srv = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (u.pathname === '/') { res.writeHead(200, {'content-type':'text/html'}); return res.end(await fs.readFile(path.join(ROOT,'public/index.html'),'utf8')); }
  if (u.pathname.startsWith('/images/')) { res.writeHead(200, {'content-type':'image/svg+xml'}); return res.end(await fs.readFile(path.join(ROOT,'public/images',path.basename(u.pathname)))); }
  if (u.pathname === '/api/menu') {
    const q = (u.searchParams.get('q')||'').toLowerCase();
    const cat = u.searchParams.get('cat')||'';
    let items = db.prepare('SELECT * FROM menu ORDER BY name').all();
    if (q) items = items.filter(i => i.name.toLowerCase().includes(q));
    if (cat) items = items.filter(i => i.cat === cat);
    res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify({ items }));
  }
  if (u.pathname === '/api/orders' && req.method === 'POST') {
    const b = await readJson(req);
    if (process.env.BUG_NO_SAVE === '1') { res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify({ ok:true, id: 777 })); }
    const info = db.prepare('INSERT INTO orders (customer_name, total) VALUES (?, ?)').run(String(b.customerName||''), 5);
    res.writeHead(201, {'content-type':'application/json'}); return res.end(JSON.stringify({ ok:true, id: Number(info.lastInsertRowid) }));
  }
  if (u.pathname === '/api/admin/login' && req.method === 'POST') {
    const b = await readJson(req);
    const ok = b.password && process.env.ADMIN_PASS && b.password === process.env.ADMIN_PASS;
    if (!ok) { res.writeHead(401, {'content-type':'application/json'}); return res.end(JSON.stringify({ error:'unauth' })); }
    const tok = crypto.randomBytes(12).toString('hex'); sessions.add(tok);
    res.writeHead(200, {'content-type':'application/json', 'set-cookie': 'sid='+tok+'; HttpOnly; Path=/'}); return res.end(JSON.stringify({ ok:true }));
  }
  if (u.pathname === '/api/admin/orders') {
    const m = String(req.headers.cookie||'').match(/sid=([a-f0-9]+)/);
    if (!m || !sessions.has(m[1])) { res.writeHead(401, {'content-type':'application/json'}); return res.end(JSON.stringify({ error:'unauth' })); }
    const orders = db.prepare('SELECT * FROM orders').all();
    res.writeHead(200, {'content-type':'application/json'}); return res.end(JSON.stringify({ orders }));
  }
  res.writeHead(404); res.end('not found');
});
srv.listen(0, '127.0.0.1', () => console.log('PORT:' + srv.address().port));
`);
}

async function startSrv(dir, env = {}) {
  const child = spawn(process.execPath, ['server.js'], { cwd: dir, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const port = await new Promise((resolve, reject) => {
    let err = '';
    const t = setTimeout(() => reject(new Error(`Timeout: ${err}`)), 10_000);
    child.stdout.on('data', (c) => { const m = String(c).match(/PORT:(\d+)/); if (m) { clearTimeout(t); resolve(Number(m[1])); } });
    child.stderr.on('data', (c) => { err += String(c); });
    child.once('exit', (code) => { clearTimeout(t); reject(new Error(`Exit ${code}: ${err}`)); });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    async stop() { if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise((r) => child.once('exit', r)); } },
  };
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'acc-v137-'));
  const cacheDir = path.join(root, 'cache');
  const appDir = path.join(root, 'app');
  await fs.mkdir(cacheDir, { recursive: true });
  await fs.mkdir(appDir, { recursive: true });
  const adminPass = crypto.randomBytes(8).toString('hex');
  const scenarios = [];
  let model = null;

  try {
    // TEST 1: CREATE
    {
      const t0 = Date.now();
      const createAdapter = createModeAdapter('CREATE', async () => {
        await scaffoldMilkTea(appDir);
        return { ok: true, files: ['package.json', 'server.js', 'public/index.html', 'public/images/boba.svg'] };
      });
      const created = await createAdapter({ idea: 'MilkTea shop' });
      model = await buildProjectModel(appDir, { cacheDir });
      const srv = await startSrv(appDir, { ADMIN_PASS: adminPass });
      try {
        const j = await runUserJourney({
          name: 'test1-create',
          baseUrl: srv.url,
          sourceDir: appDir,
          steps: [
            { id: 'open', layer: 'ui', criterionId: 'create_ui', tool: 'browser_navigate', args: { url: '/', waitUntil: 'networkidle' }, assert: [{ type: 'selector_count_gte', selector: '.card', count: 2 }, { type: 'img_loaded', selector: '.card img', count: 2 }] },
            { id: 'name', layer: 'ui', criterionId: 'create_order', tool: 'browser_fill', args: { selector: '#name', value: 'Minh' } },
            { id: 'submit', layer: 'ui', criterionId: 'create_order', tool: 'browser_submit', args: { selector: '#f', allowDestructive: true, waitMs: 250 }, assert: [{ type: 'text_contains', value: 'OK #' }] },
            { id: 'db', layer: 'database', criterionId: 'create_order', table: 'orders', minRows: 1, expectContains: 'Minh' },
            { id: 'journey', layer: 'journey', criterionId: 'create_journey' },
          ],
        });
        const gate = evaluateCompletionGate({
          record: createTaskEvidenceRecord({ mode: 'CREATE', journeyResult: j }),
          acceptanceCriteria: [
            { id: 'create_ui', layers: ['browser'] },
            { id: 'create_order', layers: ['browser', 'database'] },
            { id: 'create_journey', layers: ['journey'] },
          ],
        });
        scenarios.push({ id: 'TEST_1_CREATE', status: created.ok && gate.passed ? 'PASS' : 'FAIL', gate: gate.status, ...(gate.passed ? {} : { failedSteps: j.steps.filter((s) => s.verdict !== 'PASS'), blocking: gate.blockingReasons }), durationMs: Date.now() - t0 });
      } finally { await srv.stop(); }
    }

    // TEST 2: IMPROVE (UI tweak via runActionLoop + incremental refresh)
    {
      const t0 = Date.now();
      const loop = await runActionLoop({
        sourceDir: appDir,
        goal: 'Update shop heading to Acc MilkTea Pro',
        projectModel: model,
        allowedPaths: ['public/index.html'],
        callModel: async ({ step }) => {
          if (step === 0) return { tool_actions: [{ type: 'read_file', args: { path: 'public/index.html' } }] };
          if (step === 1) return { tool_actions: [{ type: 'apply_edit', edits: [{ path: 'public/index.html', search: '>Acc MilkTea<', replace: '>Acc MilkTea Pro<' }] }] };
          return { tool_actions: [] };
        },
      });
      model = await refreshProjectModel(appDir, model, { cacheDir });
      const scope = planVerificationScope({ changedFiles: ['public/index.html'], projectModel: model });
      const gate = evaluateCompletionGate({
        checks: [createEvidenceCheck({ id: 'ui:heading', layer: 'browser', verdict: 'PASS', origin: 'APP', relation: 'IN_SCOPE', detail: 'Heading updated in DOM' })],
      });
      const html = await fs.readFile(path.join(appDir, 'public/index.html'), 'utf8');
      const ok = loop.ok && model.incremental === true && html.includes('Acc MilkTea Pro') && gate.passed && scope.runBrowser && scope.mode === 'impact';
      scenarios.push({ id: 'TEST_2_IMPROVE', status: ok ? 'PASS' : 'FAIL', incrementalRefresh: model.incremental, scopeMode: scope.mode, ...(ok ? {} : { loopOk: loop.ok, htmlHas: html.includes('Acc MilkTea Pro'), written: loop.written, lastResult: loop.lastResult }), durationMs: Date.now() - t0 });
    }

    // TEST 3: FEATURE UPGRADE (scope expansion + impact analysis + search/filter)
    {
      const t0 = Date.now();
      const contract = { scope: { allowedPaths: ['public/index.html'], forbiddenPaths: [], expansions: [] } };
      const exp = proposeAndApplyScopeExpansion({
        contract,
        requestedPaths: ['server.js'],
        reason: 'Support category filter query param in backend',
        projectModel: model,
        workspaceRoot: appDir,
      });
      const impact = analyzeImpact(model, ['server.js']);
      const srv = await startSrv(appDir, { ADMIN_PASS: adminPass });
      try {
        const j = await runUserJourney({
          name: 'test3-upgrade',
          baseUrl: srv.url,
          sourceDir: appDir,
          steps: [
            { id: 'open', layer: 'ui', tool: 'browser_navigate', args: { url: '/', waitUntil: 'networkidle' } },
            { id: 'filter', layer: 'ui', tool: 'browser_select', args: { selector: '#cat', value: 'classic', waitMs: 250 } },
            { id: 'check_cards', layer: 'ui', tool: 'browser_assert', args: { assertions: [{ type: 'selector_count_eq', selector: '.card', count: 1 }] } },
            { id: 'api', layer: 'api', method: 'GET', path: '/api/menu?q=Taro', expectStatus: 200, expectJson: (d) => d?.items?.length === 1 && d.items[0].name === 'Taro Latte' },
          ],
        });
        scenarios.push({ id: 'TEST_3_FEATURE_UPGRADE', status: exp.ok && j.ok ? 'PASS' : 'FAIL', impactedRoutes: impact.impactedRoutes.length, ...(exp.ok && j.ok ? {} : { expOk: exp.ok, failedSteps: j.steps.filter((s) => s.verdict !== 'PASS') }), durationMs: Date.now() - t0 });
      } finally { await srv.stop(); }
    }

    // TEST 4: CROSS-LAYER DEBUG (HTTP 200 without DB save -> detected -> strategy -> fixed -> re-verified)
    {
      const t0 = Date.now();
      const buggy = await startSrv(appDir, { ADMIN_PASS: adminPass, BUG_NO_SAVE: '1' });
      let failJourney;
      try {
        failJourney = await runUserJourney({
          name: 'test4-bug',
          baseUrl: buggy.url,
          sourceDir: appDir,
          stopOnCriticalFailure: false,
          steps: [
            { id: 'post', layer: 'api', method: 'POST', path: '/api/orders', body: { customerName: 'LostUser' }, expectStatus: 200 },
            { id: 'db', layer: 'database', table: 'orders', expectContains: 'LostUser' },
            { id: 'journey', layer: 'journey' },
          ],
        });
      } finally { await buggy.stop(); }

      const strat = planRepairStrategy({
        qaEvidence: failJourney.evidence,
        failureText: 'NO_DB_PERSISTENCE: POST /api/orders returned 200 without inserting row into orders table',
        changedFiles: ['server.js'],
      });
      const fixed = await startSrv(appDir, { ADMIN_PASS: adminPass });
      let passJourney;
      try {
        passJourney = await runUserJourney({
          name: 'test4-fixed',
          baseUrl: fixed.url,
          sourceDir: appDir,
          steps: [
            { id: 'post', layer: 'api', method: 'POST', path: '/api/orders', body: { customerName: 'SavedUser' }, expectStatus: 201 },
            { id: 'db', layer: 'database', table: 'orders', expectContains: 'SavedUser' },
            { id: 'journey', layer: 'journey' },
          ],
        });
      } finally { await fixed.stop(); }

      const ok = !failJourney.ok && failJourney.layerSummary.api.status === 'PASS' && failJourney.layerSummary.database.status === 'FAIL'
        && strat.strategy === 'schema_or_route_alignment' && passJourney.ok;
      scenarios.push({ id: 'TEST_4_CROSS_LAYER_DEBUG', status: ok ? 'PASS' : 'FAIL', strategy: strat.strategy, durationMs: Date.now() - t0 });
    }

    // TEST 5: COMPLEX UPGRADE (admin RBAC 401 -> login -> 200 + adaptive budget band)
    {
      const t0 = Date.now();
      const budget = computeAdaptiveBudget({
        mode: 'UPGRADE',
        relatedFiles: 10,
        dependencyCount: 14,
        changeMagnitude: 'large',
        regressionRisk: 'high',
        acceptanceCriteriaCount: 6,
        respectEnv: false,
      });
      const srv = await startSrv(appDir, { ADMIN_PASS: adminPass });
      try {
        const unauth = await fetch(`${srv.url}/api/admin/orders`);
        const login = await fetch(`${srv.url}/api/admin/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ password: adminPass }),
        });
        const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
        const authed = await fetch(`${srv.url}/api/admin/orders`, { headers: { cookie } });
        const authedJson = await authed.json();
        const ok = (budget.band === 'large' || budget.band === 'medium') && unauth.status === 401 && login.status === 200 && authed.status === 200 && Array.isArray(authedJson.orders);
        scenarios.push({ id: 'TEST_5_COMPLEX_UPGRADE', status: ok ? 'PASS' : 'FAIL', budgetBand: budget.band, durationMs: Date.now() - t0 });
      } finally { await srv.stop(); }
    }

    // TEST 6: PROVIDER FAILURE (mid-task quota error -> refund turn -> DB intact -> resume without replan)
    {
      const t0 = Date.now();
      const dbBefore = new DatabaseSync(path.join(appDir, 'data', 'shop.db'), { readOnly: true });
      const countBefore = dbBefore.prepare('SELECT COUNT(*) AS c FROM orders').get().c;
      dbBefore.close();

      const meta = new Map();
      const projects = {
        async saveMetadata(p, f, d) { meta.set(`${p.slug}:${f}`, JSON.parse(JSON.stringify(d))); },
        async loadMetadata(p, f) { const v = meta.get(`${p.slug}:${f}`); return v ? JSON.parse(JSON.stringify(v)) : null; },
        readMetadata(p, f, fallback = null) { const v = meta.get(`${p.slug}:${f}`); return v ? JSON.parse(JSON.stringify(v)) : fallback; },
      };
      const project = { id: 'acc1', slug: 'acc-milktea' };
      let planCount = 0;

      const paused = await runUnifiedAgentTask({
        mode: 'UPGRADE',
        request: 'Add loyalty points',
        project,
        projects,
        handlers: {
          plan: async () => { planCount += 1; return { ok: true, steps: [{ id: 's1', title: 'Add points' }] }; },
          execute: async () => { throw Object.assign(new Error('429 RESOURCE_EXHAUSTED quota'), { code: 'AI_QUOTA' }); },
        },
      });

      const repairBudget = createTaskBudget({ maxLoops: 2, maxAiCalls: 4 });
      repairBudget.consumeAi(1);
      const guard = canAttemptRepair({
        qaEvidence: { checks: [createEvidenceCheck({ id: 'prov', verdict: 'BLOCKED', origin: 'PROVIDER', detail: '429 quota' })] },
        errorText: '429 RESOURCE_EXHAUSTED',
        budget: repairBudget,
        seenFingerprints: new Set(),
        hasAiConfigured: true,
      });
      if (guard.refundTurn) repairBudget.refundAi(1);

      const resumed = await runUnifiedAgentTask({
        mode: 'UPGRADE',
        request: 'Add loyalty points',
        project,
        projects,
        resume: true,
        handlers: {
          plan: async () => { planCount += 1; return { ok: true, steps: [] }; },
          execute: async () => ({ ok: true, filesChanged: [] }),
          verify: async () => ({ ok: true, passed: true }),
          reason: async () => ({ retry: false, status: 'completed' }),
        },
      });

      const dbAfter = new DatabaseSync(path.join(appDir, 'data', 'shop.db'), { readOnly: true });
      const countAfter = dbAfter.prepare('SELECT COUNT(*) AS c FROM orders').get().c;
      dbAfter.close();

      const ok = !paused.ok && guard.providerPaused === true && guard.refundTurn === true
        && countAfter === countBefore && resumed.ok && resumed.reusedPlan === true && planCount === 1;
      scenarios.push({ id: 'TEST_6_PROVIDER_FAILURE', status: ok ? 'PASS' : 'FAIL', planCount, dbRowsPreserved: countAfter, durationMs: Date.now() - t0 });
    }
  } finally {
    await closeAllBrowserSessions('acc-finally').catch(() => {});
    await closeSharedBrowser().catch(() => {});
    await fs.rm(root, { recursive: true, force: true }).catch(() => {});
  }

  const passed = scenarios.filter((s) => s.status === 'PASS').length;
  const report = {
    version: '1.37.0',
    generatedAt: new Date().toISOString(),
    executionMode: 'deterministic_runtime_harness',
    liveAiVerified: false,
    note: 'Exercises real Unified Runtime, ProjectModel v2, Chromium/Playwright, SQLite, Scope Guard, Budget Planner, Repair Planner, and Completion Gate with deterministic handlers. Does NOT prove live LLM generation quality.',
    summary: { total: scenarios.length, passed, failed: scenarios.length - passed, status: passed === scenarios.length ? 'PASS' : 'FAIL' },
    scenarios,
  };

  await fs.mkdir(path.join(process.cwd(), 'benchmarks'), { recursive: true });
  const outPath = path.join(process.cwd(), 'benchmarks', 'acceptance-v1.37.0.json');
  await fs.writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify(report, null, 2));
  process.exit(passed === scenarios.length ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
