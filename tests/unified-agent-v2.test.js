import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';

import {
  AGENT_STAGES,
  TASK_MODES,
  normalizeTaskMode,
  executePlanWaves,
  runUnifiedAgentTask,
  createModeAdapter,
} from '../src/agent/unified-runtime.js';
import {
  pathsOverlap,
  acquireLeases,
  releaseLeases,
  resetAllLeases,
} from '../src/agent/file-lease.js';
import { planWaves } from '../src/agent/scheduler.js';
import {
  createTaskContext,
  runWithTaskContext,
} from '../src/agent/task-context.js';
import {
  MODEL_VERSION,
  buildProjectModel,
  isProjectModelStale,
  refreshProjectModel,
  analyzeImpact,
  understandingGate,
} from '../src/agent/project-model.js';
import { planVerificationScope } from '../src/qa/orchestrator.js';
import { proposeAndApplyScopeExpansion } from '../src/agent/scope-guard.js';
import { computeAdaptiveBudget, BUDGET_HARD_CAPS } from '../src/agent/budget-planner.js';
import { planRepairStrategy, REPAIR_STRATEGIES } from '../src/qa/repair-controller.js';
import {
  createEvidenceCheck,
  createTaskEvidenceRecord,
  evaluateCompletionGate,
  validateEvidence,
} from '../src/qa/evidence.js';
import { runCheapGate, runFullPlanVerify } from '../src/agent/verification-orchestrator.js';
import { runActionLoop } from '../src/agent/action-loop.js';
import {
  BROWSER_TOOL_NAMES,
  validateBrowserUrl,
  runBrowserTool,
  closeAllBrowserSessions,
  listBrowserSessions,
} from '../src/qa/browser/session.js';
import { closeSharedBrowser } from '../src/qa/browser/engine.js';
import { PANEL_READ_TOOL_SCHEMAS } from '../src/panel/tool-schemas.js';

const tmpDirs = [];
async function makeTmp(prefix) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeMemoryProjects() {
  const store = new Map();
  return {
    async saveMetadata(project, file, data) {
      store.set(`${project.slug}:${file}`, JSON.parse(JSON.stringify(data)));
    },
    async loadMetadata(project, file) {
      const v = store.get(`${project.slug}:${file}`);
      return v ? JSON.parse(JSON.stringify(v)) : null;
    },
    readMetadata(project, file) {
      const v = store.get(`${project.slug}:${file}`);
      return v ? JSON.parse(JSON.stringify(v)) : null;
    },
  };
}

test.after(async () => {
  resetAllLeases();
  await closeAllBrowserSessions('test-after').catch(() => {});
  await closeSharedBrowser().catch(() => {});
  for (const d of tmpDirs) {
    await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Phase 1: Unified Runtime, Modes, Checkpoint/Resume, Waves & Leases
// ---------------------------------------------------------------------------

test('Phase 1: canonical 9 stages, mode normalization, and createModeAdapter', async () => {
  assert.equal(AGENT_STAGES.length, 9);
  assert.equal(AGENT_STAGES[0], 'REQUEST_UNDERSTANDING');
  assert.equal(AGENT_STAGES[8], 'COMPLETION');
  assert.equal(normalizeTaskMode('create'), TASK_MODES.CREATE);
  assert.equal(normalizeTaskMode('fix'), TASK_MODES.DEBUG);
  assert.equal(normalizeTaskMode('diagnose'), TASK_MODES.DEBUG);
  assert.equal(normalizeTaskMode('upgrade_request'), TASK_MODES.UPGRADE);
  assert.equal(normalizeTaskMode('improve'), TASK_MODES.IMPROVE);

  const seen = [];
  const res = await runUnifiedAgentTask({
    mode: 'improve',
    request: 'Polish heading',
    handlers: {
      understand: async () => { seen.push('REQUEST_UNDERSTANDING'); return { ok: true }; },
      discover: async () => { seen.push('PROJECT_DISCOVERY'); return { ok: true }; },
      architecture: async () => { seen.push('ARCHITECTURE_UNDERSTANDING'); return { ok: true }; },
      plan: async () => { seen.push('TASK_PLANNING'); return { ok: true, steps: [{ id: 's1', title: 'Edit' }] }; },
      selectTools: async () => { seen.push('TOOL_SELECTION'); return { ok: true }; },
      execute: async () => { seen.push('CODE_EXECUTION'); return { ok: true, filesChanged: ['a.js'] }; },
      verify: async () => { seen.push('VERIFICATION'); return { ok: true, passed: true }; },
      reason: async () => { seen.push('FEEDBACK_REASONING'); return { retry: false, status: 'completed' }; },
      complete: async () => { seen.push('COMPLETION'); return { ok: true }; },
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(seen, [...AGENT_STAGES]);

  const adapted = createModeAdapter('CREATE', async ({ idea }) => ({ ok: true, created: idea, files: ['index.js'] }));
  const out = await adapted({ idea: 'Todo' });
  assert.equal(out.ok, true);
  assert.equal(out.created, 'Todo');
  assert.equal(out.unifiedRuntime.mode, 'CREATE');
  assert.equal(out.unifiedRuntime.status, 'completed');
});

test('Phase 1: checkpoint/resume reuses plan without replanning', async () => {
  const projects = makeMemoryProjects();
  const project = { id: 'p1', slug: 'demo-resume' };
  let planCalls = 0;
  let execCalls = 0;

  const first = await runUnifiedAgentTask({
    mode: 'UPGRADE',
    request: 'Add search',
    project,
    projects,
    handlers: {
      plan: async () => {
        planCalls += 1;
        return { ok: true, steps: [{ id: 'step1', title: 'Add search endpoint' }] };
      },
      execute: async () => {
        execCalls += 1;
        throw Object.assign(new Error('Quota exhausted'), { code: 'AI_QUOTA' });
      },
    },
  });
  assert.equal(first.ok, false);
  assert.equal(planCalls, 1);
  assert.equal(execCalls, 1);

  const second = await runUnifiedAgentTask({
    mode: 'UPGRADE',
    request: 'Add search',
    project,
    projects,
    resume: true,
    handlers: {
      plan: async () => {
        planCalls += 1;
        return { ok: true, steps: [{ id: 'step2', title: 'Should not replan' }] };
      },
      execute: async () => {
        execCalls += 1;
        return { ok: true, filesChanged: ['src/search.js'] };
      },
      verify: async () => ({ ok: true, passed: true }),
      reason: async () => ({ retry: false, status: 'completed' }),
    },
  });
  assert.equal(second.ok, true);
  assert.equal(second.resumed, true);
  assert.equal(second.reusedPlan, true);
  assert.equal(planCalls, 1, 'plan handler must not be called again on resume');
  assert.equal(execCalls, 2);
});

test('Phase 1: AbortSignal cancellation and timeoutMs', async () => {
  const ac = new AbortController();
  const cancelled = await runUnifiedAgentTask({
    mode: 'IMPROVE',
    signal: ac.signal,
    handlers: {
      understand: async () => { ac.abort(); return { ok: true }; },
      discover: async () => ({ ok: true }),
    },
  });
  assert.equal(cancelled.ok, false);
  assert.equal(cancelled.cancelled, true);

  const timed = await runUnifiedAgentTask({
    mode: 'IMPROVE',
    timeoutMs: 40,
    handlers: {
      execute: async ({ signal }) => new Promise((resolve, reject) => {
        const t = setTimeout(() => resolve({ ok: true }), 500);
        signal.addEventListener('abort', () => { clearTimeout(t); reject(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })); }, { once: true });
      }),
    },
  });
  assert.equal(timed.ok, false);
  assert.equal(timed.timedOut, true);
});

test('Phase 1: executePlanWaves parallelizes independent steps and serializes conflicts + glob leases + depends_on', async () => {
  resetAllLeases();
  assert.equal(pathsOverlap('src/**', 'src/a.js'), true);
  assert.equal(pathsOverlap('src/a.js', 'src/b.js'), false);

  const l1 = acquireLeases('w1', ['src/**'], { namespace: 'nsA' });
  assert.equal(l1.ok, true);
  assert.equal(acquireLeases('w2', ['src/deep/file.js'], { namespace: 'nsA' }).ok, false);
  assert.equal(acquireLeases('w2', ['src/deep/file.js'], { namespace: 'nsB' }).ok, true);
  releaseLeases('w1', null, { namespace: 'nsA' });
  releaseLeases('w2', null, { namespace: 'nsB' });

  const pw = planWaves([
    { id: 'a', writes: ['src/a.js'] },
    { id: 'b', writes: ['src/b.js'] },
    { id: 'c', writes: ['src/a.js'] },
    { id: 'd', writes: ['src/d.js'], depends_on: ['b'] },
  ], { maxParallel: 4 });
  assert.equal(pw.waves[0].includes('a') && pw.waves[0].includes('b'), true);
  assert.equal(pw.waves[0].includes('c'), false);
  assert.equal(pw.waves[0].includes('d'), false);

  let active = 0;
  let peak = 0;
  const order = [];
  const run = await executePlanWaves([
    { id: 'a', writes: ['src/a.js'] },
    { id: 'b', writes: ['src/b.js'] },
    { id: 'c', writes: ['src/a.js'] },
    { id: 'd', writes: ['src/d.js'], depends_on: ['a', 'b'] },
  ], async (step) => {
    active += 1;
    if (active > peak) peak = active;
    order.push(`start:${step.id}`);
    await new Promise((r) => setTimeout(r, 25));
    order.push(`end:${step.id}`);
    active -= 1;
    return { ok: true };
  }, { maxParallel: 4, namespace: 'wave-test' });
  assert.equal(run.ok, true);
  assert.ok(peak >= 2, `expected parallel execution peak >= 2, got ${peak}`);
  assert.ok(order.indexOf('end:a') < order.indexOf('start:c'));
  assert.ok(order.indexOf('end:b') < order.indexOf('start:d'));
});

// ---------------------------------------------------------------------------
// Phase 2: ProjectModel v2, content hash, cacheDir, aliases, impact, refresh
// ---------------------------------------------------------------------------

test('Phase 2: ProjectModel v2 content hash, external cacheDir, skips, aliases, truncation, impact, refresh & orchestrator', async () => {
  const src = await makeTmp('pm-src-');
  const cacheDir = await makeTmp('pm-cache-');

  await fs.mkdir(path.join(src, 'src', 'utils'), { recursive: true });
  await fs.mkdir(path.join(src, 'public', 'downloads'), { recursive: true });
  await fs.mkdir(path.join(src, 'db', 'migrations'), { recursive: true });
  await fs.writeFile(path.join(src, 'package.json'), JSON.stringify({ name: 'sample', version: '1.0.0', type: 'module', main: 'src/server.js' }));
  await fs.writeFile(path.join(src, 'tsconfig.json'), JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@/*': ['src/*'] } } }));
  await fs.writeFile(path.join(src, 'src', 'utils', 'math.js'), 'export const val = 1;\n');
  await fs.writeFile(path.join(src, 'src', 'server.js'), "import { val } from '@/utils/math.js';\nimport 'node:http';\napp.get('/api/items', () => db.prepare('SELECT * FROM items').all());\nexport { val };\n");
  await fs.writeFile(path.join(src, 'public', 'app.js'), "fetch('/api/items');\n");
  await fs.writeFile(path.join(src, 'public', 'downloads', 'ignored.zip'), 'zipbytes');
  await fs.writeFile(path.join(src, 'db', 'migrations', '001_init.sql'), 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);\n');

  const m1 = await buildProjectModel(src, { cacheDir });
  assert.equal(m1.version, MODEL_VERSION);
  assert.equal(m1.files.includes('public/downloads/ignored.zip'), false);
  const metaInSrc = await fs.stat(path.join(src, 'metadata', 'project-model.json')).catch(() => null);
  assert.equal(metaInSrc, null, 'cacheDir must keep sourceDir clean');
  const metaInCache = await fs.stat(path.join(cacheDir, 'project-model.json')).catch(() => null);
  assert.ok(metaInCache, 'cache file written to cacheDir');

  const aliasEdge = m1.importEdges.find((e) => e.from === 'src/server.js' && e.to === '@/utils/math.js');
  assert.ok(aliasEdge, 'alias import edge recorded');
  assert.equal(aliasEdge.resolved, 'src/utils/math.js');
  assert.equal(aliasEdge.kind, 'static');
  assert.ok(m1.knowledge.dbTables.some((t) => String(t?.name || t).toLowerCase() === 'items'));
  assert.ok(m1.knowledge.migrations.includes('db/migrations/001_init.sql'));

  // Same-length edit (1 -> 2) must change content-based sourceHash
  await fs.writeFile(path.join(src, 'src', 'utils', 'math.js'), 'export const val = 2;\n');
  const stale = await isProjectModelStale(src, m1);
  assert.equal(stale.stale, true);
  assert.ok(stale.modified.includes('src/utils/math.js'));

  const m2 = await refreshProjectModel(src, m1, { cacheDir });
  assert.equal(m2.refreshed, true);
  assert.equal(m2.incremental, true);
  assert.notEqual(m2.sourceHash, m1.sourceHash);

  // package.json edit triggers full rebuild
  await fs.writeFile(path.join(src, 'package.json'), JSON.stringify({ name: 'sample', version: '1.0.1', type: 'module', main: 'src/server.js' }));
  const m3 = await refreshProjectModel(src, m2, { cacheDir });
  assert.equal(m3.refreshed, true);
  assert.equal(m3.incremental, false);

  // Truncation reporting
  const trunc = await buildProjectModel(src, { maxFiles: 2 });
  assert.equal(trunc.truncation.filesTruncated, true);
  assert.equal(trunc.completeness.complete, false);

  // Impact & understandingGate
  const impact = analyzeImpact(m2, ['src/utils/math.js']);
  assert.ok(impact.impactedFiles.some((f) => (typeof f === 'string' ? f : (f.path || f.file)) === 'src/server.js'));
  const gate = understandingGate(m2, { affectedFiles: ['src/server.js'], alreadyRead: ['src/server.js'], minCoverage: 0.9 });
  assert.equal(gate.ok, false, 'must flag unread resolved dependency src/utils/math.js');

  // Orchestrator routes object check
  const scope = planVerificationScope({ changedFiles: ['src/server.js'], projectModel: m2 });
  assert.ok(scope && typeof scope === 'object');
  assert.equal(scope.runBackendQa, true);
});

// ---------------------------------------------------------------------------
// Phase 3: 12 Interactive Playwright Browser Tools + SSRF + ActionLoop
// ---------------------------------------------------------------------------

test('Phase 3: all 12 browser_* tools, schema parity, SSRF blocks, and action-loop cleanup', async () => {
  const schemaNames = new Set(PANEL_READ_TOOL_SCHEMAS.map((s) => s.name));
  assert.equal(BROWSER_TOOL_NAMES.length, 12);
  for (const n of BROWSER_TOOL_NAMES) {
    assert.ok(schemaNames.has(n), `Missing panel tool schema for ${n}`);
  }

  assert.equal(validateBrowserUrl('http://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validateBrowserUrl('file:///etc/passwd').ok, false);
  assert.equal(validateBrowserUrl('javascript:alert(1)').ok, false);
  assert.equal(validateBrowserUrl('https://example.com', { allowExternal: false }).ok, false);

  const server = http.createServer((req, res) => {
    if (req.url === '/api/ping') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, items: ['a', 'b'] }));
      return;
    }
    if (req.url === '/api/missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><head><title>QA Demo</title></head><body style="height:2000px">
      <h1>Hello Browser QA</h1>
      <form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = document.getElementById('inp').value + ':' + document.getElementById('sel').value;">
        <input id="inp" name="q" />
        <select id="sel"><option value="one">One</option><option value="two">Two</option></select>
        <button id="go" type="submit">Apply</button>
      </form>
      <button id="err-btn" onclick="console.error('boom-console'); fetch('/api/missing'); setTimeout(() => { throw new Error('boom-page'); }, 5);">Trigger Err</button>
      <button id="del-btn" onclick="document.getElementById('out').textContent='deleted'">Delete Account</button>
      <div id="out"></div>
      <script>fetch('/api/ping');</script>
    </body></html>`);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const evDir = await makeTmp('qa-ev-');

  try {
    const ctx = createTaskContext({ taskType: 'DEBUG', originalRequest: 'test browser' });
    await runWithTaskContext(ctx, async () => {
      const started = await runBrowserTool('browser_start', { url: baseUrl }, { evidenceDir: evDir });
      assert.equal(started.ok, true, started.error || 'browser_start failed');
      const sid = started.sessionId;
      assert.ok(sid);

      const nav = await runBrowserTool('browser_navigate', { sessionId: sid, reload: true });
      assert.equal(nav.ok, true);
      assert.equal(nav.reloaded, true);

      assert.equal((await runBrowserTool('browser_fill', { sessionId: sid, selector: '#inp', value: 'matcha' })).ok, true);
      assert.equal((await runBrowserTool('browser_select', { sessionId: sid, selector: '#sel', value: 'two' })).ok, true);
      assert.equal((await runBrowserTool('browser_submit', { sessionId: sid, selector: '#f' })).ok, true);
      assert.equal((await runBrowserTool('browser_scroll', { sessionId: sid, deltaY: 300 })).ok, true);

      const shot = await runBrowserTool('browser_screenshot', { sessionId: sid, label: 'check' });
      assert.equal(shot.ok, true);
      assert.ok((await fs.stat(shot.path)).size > 0);

      // Destructive click blocked by default
      const blockedDel = await runBrowserTool('browser_click', { sessionId: sid, selector: '#del-btn', text: 'Delete Account' });
      assert.equal(blockedDel.ok, false);
      assert.equal(blockedDel.needsConfirmation, true);

      const assertPass = await runBrowserTool('browser_assert', {
        sessionId: sid,
        assertions: [
          { type: 'title_contains', value: 'QA Demo' },
          { type: 'text_contains', value: 'matcha:two' },
          { type: 'input_value_equals', selector: '#inp', value: 'matcha' },
          { type: 'no_console_errors' },
        ],
      });
      assert.equal(assertPass.ok, true);

      const assertFail = await runBrowserTool('browser_assert', {
        sessionId: sid,
        assertions: [{ type: 'text_contains', value: 'NEVER_PRESENT' }],
      });
      assert.equal(assertFail.ok, false);

      // Trigger real console error, pageerror, and 404 network hit
      assert.equal((await runBrowserTool('browser_click', { sessionId: sid, selector: '#err-btn', waitMs: 120 })).ok, true);
      const con = await runBrowserTool('browser_console', { sessionId: sid });
      assert.equal(con.ok, true);
      assert.ok(con.consoleErrors.some((e) => e.includes('boom-console')));
      assert.ok(con.pageErrors.some((e) => e.includes('boom-page')));

      const net = await runBrowserTool('browser_network', { sessionId: sid });
      assert.equal(net.ok, true);
      assert.ok(net.requests.some((r) => String(r.url).includes('/api/ping')));
      assert.ok(net.failedRequests.some((r) => String(r.url).includes('/api/missing') && r.status === 404));

      const closed = await runBrowserTool('browser_close', { sessionId: sid });
      assert.equal(closed.closed, true);
      assert.equal(closed.verdict, 'FAIL', 'session with injected console/page/404 errors must honestly close with FAIL verdict');
      assert.equal(validateEvidence(closed.evidence).ok, true, JSON.stringify(validateEvidence(closed.evidence)));
      assert.ok(Array.isArray(ctx.browserEvidence) && ctx.browserEvidence.length >= 1);
    });

    // runActionLoop tool suite + auto-closing leaked browser session
    const appDir = await makeTmp('al-app-');
    await fs.mkdir(path.join(appDir, 'data'), { recursive: true });
    await fs.writeFile(path.join(appDir, 'keep.js'), 'export const x = 1;\n');
    await fs.writeFile(path.join(appDir, 'temp.txt'), 'remove me');
    const db = new DatabaseSync(path.join(appDir, 'data', 'app.db'));
    db.exec('CREATE TABLE drinks (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO drinks (name) VALUES (\'Taro\');');
    db.close();

    const appModel = await buildProjectModel(appDir);
    const loopRes = await runActionLoop({
      sourceDir: appDir,
      goal: 'Inspect & clean',
      projectModel: appModel,
      allowedPaths: ['keep.js', 'temp.txt'],
      contract: { scope: { allowedPaths: ['keep.js', 'temp.txt'], forbiddenPaths: [], expansions: [] } },
      previewUrl: baseUrl,
      evidenceDir: evDir,
      callModel: async ({ step }) => {
        if (step === 0) {
          return {
            tool_actions: [
              { type: 'read_file', args: { path: 'keep.js' } },
              { type: 'inspect_app_db', args: { includeSeedDrift: false } },
              { type: 'fetch_preview_api', args: { path: '/api/ping' } },
            ],
          };
        }
        if (step === 1) {
          return {
            tool_actions: [
              { type: 'delete_file', args: { path: 'temp.txt' } },
              { type: 'create_file', args: { path: '.env', content: 'SECRET=1' } },
              { type: 'request_scope_expansion', args: { paths: ['extra.js'], reason: 'Needed for helper' } },
              { type: 'create_file', args: { path: 'extra.js', content: 'export const y = 2;\n' } },
              { type: 'browser_start', args: {} }, // intentionally unclosed!
            ],
          };
        }
        return { tool_actions: [], summary: 'done' };
      },
    });
    assert.deepEqual(loopRes.deleted, ['temp.txt']);
    assert.equal(await fs.stat(path.join(appDir, 'temp.txt')).catch(() => null), null);
    assert.equal(await fs.stat(path.join(appDir, '.env')).catch(() => null), null, '.env write must be rejected');
    assert.ok(loopRes.written.includes('extra.js'));
    const dbResult = loopRes.transcript[0].results[1].result;
    assert.equal(dbResult.ok, true);
    assert.equal(dbResult.tableCounts.drinks, 1);
    const apiResult = loopRes.transcript[0].results[2].result;
    assert.equal(apiResult.ok, true);
    assert.equal(apiResult.status, 200);
    assert.equal(listBrowserSessions().length, 0, 'action loop must auto-close leaked browser sessions in finally');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---------------------------------------------------------------------------
// Phase 4: Scope Expansion, Adaptive Budget & Repair Strategy Planner
// ---------------------------------------------------------------------------

test('Phase 4: scope expansion audit/security, adaptive budget scaling, and repair strategy rotation', async () => {
  const ws = await makeTmp('scope-ws-');
  const contract = { scope: { allowedPaths: ['src/a.js'], forbiddenPaths: [], expansions: [] } };
  const okExp = proposeAndApplyScopeExpansion({
    contract,
    requestedPaths: ['src/b.js'],
    reason: 'src/a.js imports helper from src/b.js',
    workspaceRoot: ws,
  });
  assert.equal(okExp.ok, true);
  assert.ok(okExp.addedPaths.includes('src/b.js'));
  assert.ok(okExp.contract.scope.expansions.length >= 1);

  assert.equal(proposeAndApplyScopeExpansion({ contract, requestedPaths: ['.env'], reason: 'secret', workspaceRoot: ws }).ok, false);
  assert.equal(proposeAndApplyScopeExpansion({ contract, requestedPaths: ['../outside.js'], reason: 'escape', workspaceRoot: ws }).ok, false);
  assert.equal(proposeAndApplyScopeExpansion({ contract, requestedPaths: ['src/c.js'], reason: '', workspaceRoot: ws }).ok, false);

  const tiny = computeAdaptiveBudget({ mode: 'IMPROVE', relatedFiles: 1, dependencyCount: 0, regressionRisk: 'low', acceptanceCriteriaCount: 1, respectEnv: false });
  const large = computeAdaptiveBudget({ mode: 'UPGRADE', relatedFiles: 15, dependencyCount: 20, changeMagnitude: 'large', regressionRisk: 'high', acceptanceCriteriaCount: 8, failingTests: 4, respectEnv: false });
  assert.equal(tiny.band, 'tiny');
  assert.equal(large.band, 'large');
  assert.ok(large.maxLoops > tiny.maxLoops);
  assert.ok(large.maxAiCalls <= BUDGET_HARD_CAPS.maxAiCalls);
  const capped = computeAdaptiveBudget({ mode: 'UPGRADE', relatedFiles: 15, dependencyCount: 20, changeMagnitude: 'large', regressionRisk: 'high', providerBudget: { maxAiCalls: 2 }, respectEnv: false });
  assert.equal(capped.maxAiCalls, 2);

  // Repair strategy rotation without repeat on same fingerprint
  const history = [];
  const chosen = [];
  for (let i = 0; i < REPAIR_STRATEGIES.length; i += 1) {
    const plan = planRepairStrategy({
      failureText: 'SQLITE_ERROR: no such table: orders',
      changedFiles: ['src/server.js'],
      strategyHistory: history,
      attempt: i,
    });
    assert.equal(plan.ok, true);
    if (i === 0) assert.equal(plan.strategy, 'schema_or_route_alignment');
    assert.equal(chosen.includes(plan.strategy), false);
    chosen.push(plan.strategy);
    history.push({ strategy: plan.strategy, fingerprint: plan.fingerprint });
  }
  const exhausted = planRepairStrategy({
    failureText: 'SQLITE_ERROR: no such table: orders',
    changedFiles: ['src/server.js'],
    strategyHistory: history,
    attempt: 4,
  });
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.blockedReason, 'STRATEGIES_EXHAUSTED');

  assert.equal(planRepairStrategy({ failureText: 'err' }).blockedReason, 'INSUFFICIENT_EVIDENCE');
  assert.equal(planRepairStrategy({
    qaEvidence: { checks: [createEvidenceCheck({ id: 'p', verdict: 'BLOCKED', origin: 'PROVIDER', detail: '429' })] },
  }).blockedReason, 'PROVIDER_BLOCKED');
});

// ---------------------------------------------------------------------------
// Phase 5: Completion Gate & Honest Verification Orchestrator
// ---------------------------------------------------------------------------

test('Phase 5: evaluateCompletionGate rejects SKIPPED/200-only/boot-only as PASS; acorn catches syntax error', async () => {
  assert.equal(evaluateCompletionGate({ checks: [] }).status, 'NOT_TESTED');
  assert.equal(evaluateCompletionGate({
    checks: [createEvidenceCheck({ id: 't1', layer: 'unit', verdict: 'SKIPPED', detail: 'skipped' })],
  }).status, 'SKIPPED');

  // HTTP 200 API pass & UI click MUST NOT satisfy DB persistence criterion
  const fakeDbGate = evaluateCompletionGate({
    acceptanceCriteria: [{ id: 'save_order', text: 'Order persists to SQLite database', layers: ['api', 'database'] }],
    checks: [
      createEvidenceCheck({ id: 'api:post', criterionId: 'save_order', layer: 'api', verdict: 'PASS', origin: 'APP', relation: 'IN_SCOPE', detail: 'HTTP 200' }),
      createEvidenceCheck({ id: 'ui:click', criterionId: 'save_order', layer: 'browser', verdict: 'PASS', origin: 'APP', relation: 'IN_SCOPE', detail: 'clicked' }),
    ],
  });
  assert.equal(fakeDbGate.passed, false);
  assert.equal(fakeDbGate.status, 'NOT_TESTED');

  // Plain boot alone MUST NOT satisfy requiresInteraction criterion
  const bootOnly = evaluateCompletionGate({
    acceptanceCriteria: [{ id: 'search_ui', text: 'Search filters menu', layers: ['browser'], requiresInteraction: true }],
    checks: [
      createEvidenceCheck({ id: 'browser_session:loaded', criterionId: 'search_ui', layer: 'browser', verdict: 'PASS', origin: 'APP', relation: 'IN_SCOPE', detail: 'loaded' }),
    ],
  });
  assert.equal(bootOnly.passed, false);

  // Matching API + DB pass yields PASS
  const record = createTaskEvidenceRecord({
    mode: 'CREATE',
    originalRequest: 'Save orders',
    acceptanceCriteria: [{ id: 'save_order', text: 'Order persists to database', layers: ['api', 'database'] }],
    filesChanged: ['src/server.js'],
  });
  const goodGate = evaluateCompletionGate({
    record,
    checks: [
      createEvidenceCheck({ id: 'api:post', criterionId: 'save_order', layer: 'api', verdict: 'PASS', origin: 'APP', relation: 'IN_SCOPE', detail: 'HTTP 201' }),
      createEvidenceCheck({ id: 'db:orders', criterionId: 'save_order', layer: 'database', verdict: 'PASS', origin: 'APP', relation: 'IN_SCOPE', detail: '1 row' }),
    ],
  });
  assert.equal(goodGate.passed, true);
  assert.equal(goodGate.status, 'PASS');

  // Acorn syntax gate
  const synDir = await makeTmp('syn-');
  await fs.writeFile(path.join(synDir, 'bad.js'), 'export function broken( { return 1; }\n');
  await fs.writeFile(path.join(synDir, 'good.js'), 'export function ok() { return 1; }\n');
  const badGate = await runCheapGate(synDir, ['bad.js']);
  assert.equal(badGate.ok, false);
  const okGate = await runCheapGate(synDir, ['good.js']);
  assert.equal(okGate.ok, true);

  // runFullPlanVerify must not emit fake node_skip passing evidence ID when no tests exist
  const emptyDir = await makeTmp('empty-ver-');
  await fs.writeFile(path.join(emptyDir, 'package.json'), JSON.stringify({ name: 'notests', version: '1.0.0' }));
  const full = await runFullPlanVerify(emptyDir, { runStatic: false, runNode: true });
  const nodeStage = full.stages.find((s) => s.name === 'node_tests');
  assert.ok(nodeStage);
  assert.notEqual(nodeStage.ok, true, 'skipped node_tests must not be ok: true');
  assert.equal((full.evidenceIds || []).some((eid) => String(eid).includes('node_skip') || String(eid).includes('empty')), false);
});
