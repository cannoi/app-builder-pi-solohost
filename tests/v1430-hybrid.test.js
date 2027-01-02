import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { agentMode, resolveBuilderEngine, shouldRunToolFirstForCreate, shouldRunJsonPipelineFirst, shouldRunJsonFirstForMaintenance, canEscalateToAgent } from '../src/agent/agent-mode.js';
import { validateJsonPipelinePayload, runJsonPipelineStep } from '../src/agent/json-pipeline-core.js';
import {
  routePanelMessage,
  isReadOnlyTool,
  verifyPlanTargets,
  selectEscalationTier,
  shouldFailoverModel,
} from '../src/panel/engine-router.js';
import {
  buildContextDigest,
  buildTaskContractV3,
  validateTaskContractOutput,
  recordPriorTaskResult,
  MAX_CONTEXT_DIGEST_CHARS,
} from '../src/panel/task-contract-v3.js';
import { insertMicroFixTask, runMicroFix, MAX_FIX_PER_TASK, MAX_FIX_PER_MISSION } from '../src/agent/micro-fix.js';
import { aiPickTemplate, validateTemplateChoice } from '../src/panel/template-picker.js';
import { checkTemplateRefs } from '../scripts/release-check.mjs';
import { shouldShowEmbeddedPlanCard, isTerminalMission, renderPlanSummaryCard } from '../public/plan-view.js';

function memProjects() {
  const meta = new Map();
  return {
    async readMetadata(proj, name, fb = null) { return meta.has(`${proj.id}:${name}`) ? meta.get(`${proj.id}:${name}`) : fb; },
    async saveMetadata(proj, name, val) { meta.set(`${proj.id}:${name}`, val); },
    _meta: meta,
  };
}

// H0: Template seeds & release-check reference verification
test('H0: all 10 domain templates ship data/seed.json and hello-ai-app ships .env.example', async () => {
  const domains = ['clinic', 'cms', 'commerce', 'community', 'crm', 'education', 'finance', 'games', 'restaurant', 'tasks'];
  for (const d of domains) {
    const p = path.resolve('templates/domains', d, 'data', 'seed.json');
    const raw = await fs.readFile(p, 'utf8');
    assert.ok(raw.trim().length > 2, `${d}/data/seed.json must be non-empty`);
    JSON.parse(raw);
  }
  const envEx = await fs.readFile(path.resolve('templates/hello-ai-app/.env.example'), 'utf8');
  assert.ok(envEx.length > 0);
  const refs = checkTemplateRefs(process.cwd());
  assert.ok(Array.isArray(refs.warnings));
});

// H1: Engine selector (hybrid=tool-first CREATE + maintenance recipes | pipeline | agent)
test('H1: BUILDER_ENGINE defaults to tool-calling first for CREATE while preserving maintenance recipes and pipeline/agent modes', () => {
  assert.equal(resolveBuilderEngine({}), 'hybrid');
  const h = agentMode({});
  assert.equal(h.engine, 'hybrid');
  assert.equal(h.mode, 'hybrid');
  assert.equal(h.createEngine, 'tool-calling');
  assert.equal(h.allowFallbackPipeline, false);
  assert.equal(shouldRunToolFirstForCreate(h), true);
  assert.equal(shouldRunJsonPipelineFirst(h), false);
  assert.equal(shouldRunJsonFirstForMaintenance(h), true);
  assert.equal(canEscalateToAgent(h), true);

  const p = agentMode({ BUILDER_ENGINE: 'pipeline' });
  assert.equal(p.engine, 'pipeline');
  assert.equal(shouldRunToolFirstForCreate(p), false);
  assert.equal(shouldRunJsonPipelineFirst(p), true);
  assert.equal(shouldRunJsonFirstForMaintenance(p), true);
  assert.equal(canEscalateToAgent(p), false);

  const a = agentMode({ BUILDER_ENGINE: 'agent' });
  assert.equal(a.engine, 'agent');
  assert.equal(a.mode, 'agent-only');
  assert.equal(a.allowFallbackPipeline, false);
  assert.equal(shouldRunToolFirstForCreate(a), true);
  assert.equal(shouldRunJsonPipelineFirst(a), false);
  assert.equal(shouldRunJsonFirstForMaintenance(a), false);
  assert.equal(canEscalateToAgent(a), true);
});

// H1 + Test 2: JSON-only model completes create + improve via L0/L1 including need_files and schema retry
test('H1: JSON-only model completes need_files + edits + schema retry without tool calling', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-h1-'));
  try {
    await fs.writeFile(path.join(tmp, 'app.js'), 'export const msg = "old";\n', 'utf8');
    let calls = 0;
    const ai = {
      async completeJson() {
        calls += 1;
        if (calls === 1) return { json: { bad: true }, provider: 'mock', model: 'free-json' }; // schema error → retry
        if (calls === 2) return { json: { need_files: ['app.js'] }, provider: 'mock', model: 'free-json' };
        return {
          json: {
            edits: [{ path: 'app.js', search: '"old"', replace: '"new"' }],
            files: [{ path: 'public/index.html', content: '<h1>Hello Hybrid</h1>' }],
            explanation: 'Updated greeting',
          },
          provider: 'mock',
          model: 'free-json',
        };
      },
    };
    const res = await runJsonPipelineStep({
      ai,
      sourceDir: tmp,
      project: { id: 'p1' },
      projects: memProjects(),
      prompt: 'Update greeting',
    });
    assert.equal(res.ok, true);
    assert.equal(res.protocol, 'json-pipeline');
    assert.equal(res.toolCalls, 0);
    assert.equal(res.aiCalls, 3);
    assert.equal(res.writes, 2);
    assert.match(await fs.readFile(path.join(tmp, 'app.js'), 'utf8'), /"new"/);
    assert.equal(validateJsonPipelinePayload({ files: [{ path: '../evil', content: 'x' }] }).ok, false);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

// H2 + Test 4 & 5: Observation-first router — ASK wins with pending plan; BUG runs recon & rejects hallucinated targets
test('H2: ASK wins over pending plan without creating job; BUG observes first and blocks unverified targets', async () => {
  const askRes = await routePanelMessage({
    message: 'App này làm được gì?',
    project: { id: 'p1' },
    hasPendingPlan: true,
  });
  assert.equal(askRes.route, 'ASK');
  assert.equal(askRes.createPlan, false);
  assert.equal(askRes.createJob, false);
  assert.equal(askRes.allowReadTools, true);
  assert.equal(askRes.allowWriteTools, false);

  const ctrlRes = await routePanelMessage({ message: 'pause plan', project: { id: 'p1' } });
  assert.equal(ctrlRes.route, 'CONTROL');
  assert.equal(ctrlRes.control, 'PAUSE');

  const ambRes = await routePanelMessage({ message: 'sửa đi', project: { id: 'p1' } });
  assert.equal(ambRes.route, 'AMBIGUOUS');
  assert.equal(ambRes.needsClarification, true);
  assert.equal(ambRes.createJob, false);

  let reconRan = false;
  const bugRes = await routePanelMessage({
    message: 'Sửa lỗi nút Lưu không hoạt động',
    project: { id: 'p1' },
    reconFn: async () => {
      reconRan = true;
      return { files: ['public/app.js', 'src/server.js'], summary: 'Checked save handler' };
    },
  });
  assert.equal(reconRan, true);
  assert.equal(bugRes.route, 'ACTION');
  assert.equal(bugRes.hasEvidence, true);
  assert.equal(verifyPlanTargets({ tasks: [{ id: 't1', targets: ['public/app.js'] }] }, bugRes.verifiedFiles).ok, true);
  assert.equal(verifyPlanTargets({ tasks: [{ id: 't1', targets: ['src/ghost.js'] }] }, bugRes.verifiedFiles).ok, false);

  assert.equal(isReadOnlyTool('read_file'), true);
  assert.equal(isReadOnlyTool('write_file'), false);
  assert.equal(isReadOnlyTool('run_command'), false);
  assert.equal(shouldFailoverModel({ code: 'NO_TOOL_CALL' }), false);
  assert.equal(shouldFailoverModel({ code: 'QUOTA_EXCEEDED' }), true);
});

// H3: Task Contract v3
test('H3: Task Contract v3 caps contextDigest <= 1500, shrinks maxFiles for weak models, and validates schema', () => {
  const huge = 'x'.repeat(3000);
  const digest = buildContextDigest({
    project: { name: 'Shop', idea: huge },
    recon: { architecture: 'Express', routes: ['/api/items'], files: ['src/server.js'] },
    priorResults: recordPriorTaskResult([], { taskId: 't1', status: 'done', filesChanged: ['src/server.js'] }),
  });
  assert.ok(digest.length <= MAX_CONTEXT_DIGEST_CHARS);

  const weakContract = buildTaskContractV3({
    task: { id: 't2', goal: 'Add filter' },
    verifiedTargets: ['a.js', 'b.js', 'c.js', 'd.js'],
    contextDigest: digest,
    requirementsMatrix: [{ reqId: 'R1', status: 'pending' }],
    modelTier: 'C',
  });
  assert.equal(weakContract.maxFiles, 2);
  assert.equal(weakContract.targets.length, 2);
  assert.equal(weakContract.idempotent, true);
  assert.equal(weakContract.requirementsMatrix.length, 1);

  const bad = validateTaskContractOutput({ oops: 1 });
  assert.equal(bad.ok, false);
  assert.match(bad.retryPrompt, /Task Contract v3/);
});

// H4 + Test 1 & 3: L1 fails twice → L2 inserts fix-N without deleting plan; rollback on regression; cap enforcement
test('H4: L2 inserts fix-N preserving original plan, enforces caps, and rolls back on regression', async () => {
  const tierL0 = selectEscalationTier({ engineMode: 'hybrid', attempt: 0 });
  const tierL1 = selectEscalationTier({ engineMode: 'hybrid', attempt: 1, failureFingerprint: 'a', prevFingerprint: 'b' });
  const tierL2 = selectEscalationTier({ engineMode: 'hybrid', attempt: 2, failureFingerprint: 'a', prevFingerprint: 'a' });
  assert.equal(tierL0.tier, 'L0');
  assert.equal(tierL1.tier, 'L1');
  assert.equal(tierL2.tier, 'L2');

  let plan = {
    tasks: [
      { id: 't1', title: 'Backend API', targets: ['src/server.js'] },
      { id: 't2', title: 'Frontend UI', targets: ['public/app.js'] },
    ],
  };
  const ins = insertMicroFixTask(plan, 't1', { reason: 'Missing route', evidence: '404 /api/save' });
  assert.equal(ins.inserted, true);
  assert.equal(ins.fixTask.id, 'fix-1');
  assert.equal(ins.plan.tasks.length, 3);
  assert.equal(ins.plan.tasks[0].id, 't1');
  assert.equal(ins.plan.tasks[1].id, 'fix-1');
  assert.equal(ins.plan.tasks[2].id, 't2');

  // Enforce per-task cap
  const ins2 = insertMicroFixTask(ins.plan, 't1', { reason: 'Second fix' });
  assert.equal(ins2.inserted, true);
  const ins3 = insertMicroFixTask(ins2.plan, 't1', { reason: 'Third fix' });
  assert.equal(ins3.inserted, false);
  assert.equal(ins3.escalateTo, 'L3');
  assert.equal(MAX_FIX_PER_TASK, 2);
  assert.equal(MAX_FIX_PER_MISSION, 6);

  // Snapshot rollback when verification fails
  let restored = false;
  const mf = await runMicroFix({
    snapshots: {
      async create() { return { id: 'snap-1' }; },
      async restore() { restored = true; },
    },
    project: { id: 'p1' },
    fixTask: ins.fixTask,
    runScopedAgent: async () => ({ writes: 1, files: ['src/server.js'] }),
    verifyFn: async () => ({ ok: false, error: 'still 404' }),
  });
  assert.equal(mf.ok, false);
  assert.equal(mf.rolledBack, true);
  assert.equal(restored, true);
});

// H5 + Test 6: Embedded Plan View lifecycle & single-source DOM contract
test('H5: Embedded plan-view lifecycle shows active/paused/blocked and hides completed/cancelled', async () => {
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'running' }), true);
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'paused' }), true);
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'waiting_user' }), true);
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'blocked' }), true);
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'completed' }), false);
  assert.equal(shouldShowEmbeddedPlanCard({ status: 'cancelled' }), false);
  assert.equal(isTerminalMission({ status: 'completed' }), true);
  assert.equal(isTerminalMission({ status: 'cancelled' }), true);
  const summary = renderPlanSummaryCard({ id: 'm1', status: 'completed', title: 'Shop', tasks: [{ status: 'done' }] });
  assert.match(summary, /Shop/);
  assert.match(summary, /1\/1/);
  const html = await fs.readFile(path.resolve('public/index.html'), 'utf8');
  assert.match(html, /id="embeddedPlanHost"/);
  const pv = await fs.readFile(path.resolve('public/plan-view.js'), 'utf8');
  assert.match(pv, /export function mountPlanView/);
  assert.match(pv, /is-micro-fix/);
});

// H6 + Test 7: AI Template Picker rejects wrong domain (portfolio+booking ≠ CRM) & falls back when no AI
test('H6: aiPickTemplate rejects CRM for portfolio+booking, validates shortlist, and reports fallback without AI', async () => {
  const shortlist = [
    { id: 'crm', name: 'CRM Starter', domain: 'crm', score: 0.42 },
    { id: 'tasks', name: 'Tasks Starter', domain: 'tasks', score: 0.35 },
  ];
  const proj = { id: 'p-port' };
  const projects = memProjects();
  const mismatch = await aiPickTemplate({
    idea: 'Personal portfolio with appointment booking',
    candidates: shortlist,
    ai: {
      async completeJson() {
        return { json: { templateId: null, confidence: 0.3, domainMatch: false, mustCustomize: ['labels', 'theme'], reason: 'No portfolio template' } };
      },
    },
    projects,
    project: proj,
  });
  assert.equal(mismatch.templateId, null);
  assert.equal(mismatch.useMinimalShell, true);
  assert.equal(mismatch.forbidUntouched, true);
  assert.ok(projects._meta.has('p-port:templateChoice.json'));

  const hallu = validateTemplateChoice({ templateId: 'nonexistent', confidence: 0.9, domainMatch: true }, shortlist);
  assert.equal(hallu.validated, false);
  assert.equal(hallu.templateId, 'crm');

  const noAi = await aiPickTemplate({ idea: 'Clinic manager', candidates: shortlist, ai: null });
  assert.equal(noAi.mode, 'deterministic-fallback');
  assert.match(noAi.notice, /AI unavailable/i);
});

// Preview Backend Fix + Live Auto-Start + JSON 503
test('Preview backend: returns JSON 503 on offline /api/* and auto-starts runnable backend with POST body forwarding', async () => {
  const { createPreviewHandler, isApiPreviewPath } = await import('../src/preview.js');
  const http = await import('node:http');
  assert.equal(isApiPreviewPath('/api/plants'), true);
  assert.equal(isApiPreviewPath('/api/journals/1'), true);
  assert.equal(isApiPreviewPath('/health'), true);
  assert.equal(isApiPreviewPath('/ready'), true);
  assert.equal(isApiPreviewPath('/'), false);
  assert.equal(isApiPreviewPath('/app.js'), false);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-preview-fix-'));
  await fs.writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { start: 'node src/server.js' } }), 'utf8');

  const fakeProjects = {
    get: (slug) => (slug === 'demo-app' ? { id: 'p1', slug: 'demo-app', name: 'Demo' } : null),
    list: () => [{ id: 'p1', slug: 'demo-app', name: 'Demo' }],
    sourceDir: () => tmpDir,
    readMetadata: async () => ({}),
  };

  // 1) Without runner -> /api/plants MUST return JSON 503 (never HTML!)
  const offlineHandler = createPreviewHandler({ projects: fakeProjects, runner: null });
  let status = 0;
  let headers = {};
  let body = '';
  const fakeRes = {
    headersSent: false,
    writeHead(s, h) { status = s; headers = h; this.headersSent = true; },
    end(b) { body = b ? b.toString('utf8') : ''; },
    removeHeader() {},
  };
  await offlineHandler(
    { method: 'GET', headers: {} },
    fakeRes,
    new URL('http://127.0.0.1:3000/preview/demo-app/__app__/api/plants'),
  );
  assert.equal(status, 503);
  assert.match(String(headers['Content-Type'] || ''), /application\/json/i);
  const parsed = JSON.parse(body);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, 'PREVIEW_BACKEND_OFFLINE');

  // 2) With runner + live local HTTP server -> auto-starts on demand & forwards POST JSON body with content-length
  let receivedLen = null;
  let receivedBody = '';
  const backend = http.createServer((req, res) => {
    receivedLen = req.headers['content-length'] || null;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      receivedBody = Buffer.concat(chunks).toString('utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, method: req.method, path: req.url, body: receivedBody ? JSON.parse(receivedBody) : null }));
    });
  });
  await new Promise((r) => backend.listen(0, '127.0.0.1', r));
  const backendPort = backend.address().port;
  let runCalls = 0;
  const fakeRunner = {
    async appStatus() { return { status: 'stopped' }; },
    async runApp({ keepRunning, skipVerification }) {
      runCalls += 1;
      assert.equal(keepRunning, true);
      assert.equal(skipVerification, true);
      return { status: 'passed', hostPort: backendPort };
    },
  };
  const autoHandler = createPreviewHandler({ projects: fakeProjects, runner: fakeRunner });
  const srv = http.createServer((req, res) => {
    autoHandler(req, res, new URL(`http://127.0.0.1${req.url}`));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const proxyPort = srv.address().port;
  try {
    const payload = JSON.stringify({ name: 'Cà chua bi' });
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/preview/demo-app/__app__/api/plants`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(payload)) },
      body: payload,
    });
    assert.equal(resp.status, 200);
    const json = await resp.json();
    assert.equal(json.ok, true);
    assert.equal(json.body?.name, 'Cà chua bi');
    assert.equal(runCalls, 1);
    assert.equal(Number(receivedLen), Buffer.byteLength(payload));
  } finally {
    srv.close();
    backend.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

// H2/H3/H6 + Hybrid L1 repair-first integration wiring checks
test('Integration wiring: pipeline L1-first repair + recordBuild + H6, service H2 router, planner/dispatcher H3 contract v3', async () => {
  const [pipelineSrc, serviceSrc, plannerSrc, dispatcherSrc, agentCreateSrc] = await Promise.all([
    fs.readFile(path.resolve('src/jobs/pipeline.js'), 'utf8'),
    fs.readFile(path.resolve('src/panel/service.js'), 'utf8'),
    fs.readFile(path.resolve('src/panel/planner.js'), 'utf8'),
    fs.readFile(path.resolve('src/panel/dispatcher.js'), 'utf8'),
    fs.readFile(path.resolve('src/agent/agent-create.js'), 'utf8'),
  ]);
  assert.match(pipelineSrc, /aiPickTemplate\(/);
  assert.match(pipelineSrc, /Hybrid JSON pipeline L1/);
  assert.match(pipelineSrc, /app\.db\?\.recordBuild\?\.\(/);
  assert.match(agentCreateSrc, /maxNoWriteIterations:\s*2/);
  assert.match(serviceSrc, /routePanelMessage\(/);
  assert.match(serviceSrc, /panel-engine-router-clarify/);
  assert.match(plannerSrc, /buildContextDigest\(/);
  assert.match(plannerSrc, /buildTaskContractV3\(/);
  assert.match(dispatcherSrc, /recordPriorTaskResult\(/);
});

