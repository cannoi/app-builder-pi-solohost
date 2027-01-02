import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expandAllowedPaths, classifyErrorLayer } from '../src/panel/scope.js';
import { PanelPlanner } from '../src/panel/planner.js';
import { PanelDispatcher } from '../src/panel/dispatcher.js';
import { detectDemoShellSignals, evaluateProductDepth } from '../src/jobs/product-checklist.js';
import { isUltraPremiumModel, rankAutoPaidCandidates } from '../src/ai/hub/routing/auto-paid.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { createPreviewHandler } from '../src/preview.js';
import { computeProjectPreviewReadiness } from '../src/projects/preview-readiness.js';

function makeMockRes() {
  const headers = {};
  let body = '';
  const res = {
    statusCode: 0,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    getHeader(k) { return headers[k.toLowerCase()]; },
    writeHead(code, hdrs = {}) {
      this.statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) headers[k.toLowerCase()] = v;
    },
    end(chunk = '') { body += String(chunk || ''); },
    get headers() { return headers; },
    get body() { return body; },
  };
  return res;
}

test('v1.58: classifyErrorLayer & expandAllowedPaths route HTML/JS DOM ID mismatch to frontend files, never src/db.js', () => {
  const msg = 'Frontend HTML/JS syntax and handler integrity failed: HTML/JS DOM ID mismatch: 30/40 IDs referenced by JS are missing from HTML (#cartList (public/app.js)).';
  assert.equal(classifyErrorLayer(msg), 'frontend');
  const expanded = expandAllowedPaths(
    { allowedPaths: ['public/styles.css'] },
    {
      builderMode: 'DIAGNOSE_AND_FIX',
      allowEvidenceExpand: true,
      evidence: { summary: msg },
      existsFn: (f) => ['public/index.html', 'public/app.js', 'public/styles.css', 'src/db.js'].includes(f),
    },
  );
  assert.ok(expanded.allowedPaths.includes('public/index.html'));
  assert.ok(expanded.allowedPaths.includes('public/app.js'));
  assert.ok(!expanded.allowedPaths.includes('src/db.js'), 'must never inject src/db.js for a frontend DOM mismatch');
});

test('v1.58: PanelPlanner.replan retargets mis-directed src/db.js task back to atomic HTML+JS sync on DOM mismatch', async () => {
  const planner = new PanelPlanner({
    aiComplete: async () => ({
      json: {
        tasks: [
          {
            id: 't_fix_1',
            title: 'Repair src/db.js schema',
            goal: 'Fix src/db.js database table initialization',
            kind: 'repair',
            scope: { allowedPaths: ['src/db.js'] },
            dependsOn: [],
            acceptance: ['DB works'],
          },
        ],
        obsoleteTaskIds: [],
      },
    }),
  });
  const out = await planner.replan({
    mission: { id: 'm1', planVersion: 1, budget: { maxTasks: 8 } },
    failedTask: {
      id: 't1',
      title: 'Customize UI',
      result: { summary: 'HTML/JS DOM ID mismatch: 30/40 IDs referenced by JS are missing from HTML' },
    },
    evaluation: { decision: 'replan', hint: 'Update HTML and JS together' },
    completedTasks: [],
    remainingTasks: [{ id: 't2', title: 'API endpoints', spec: { goal: 'Add REST API' }, kind: 'code' }],
    language: 'English',
  });
  const fixTask = out.tasks.find((t) => t.id === 't_fix_1');
  assert.ok(fixTask);
  assert.match(fixTask.title, /DOM IDs/i);
  assert.match(fixTask.goal, /batch_write_files/i);
  assert.deepEqual(fixTask.spec.scope.allowedPaths, ['public/index.html', 'public/app.js', 'public/styles.css']);
  // Downstream API task must remain preserved, never silently dropped when frontend is fixed
  assert.ok(out.tasks.some((t) => t.id === 't2' || /API endpoints/i.test(t.title)));
});

test('v1.58: Resume with grantRecovery preserves passed tasks and carries previous diagnosis into recovered task', async () => {
  const events = [];
  const state = {
    mission: {
      id: 'mis_test',
      projectId: 'proj_1',
      status: 'blocked',
      planVersion: 2,
      approval: { planHash: 'abc', approvedByUser: true, by: 'user', at: '2026-12-29T00:00:00Z' },
      language: 'English',
      budget: { maxTasks: 8, maxReplans: 3 },
      usage: {
        aiCalls: 5,
        tokens: 20000,
        latencyMs: 50000,
        totalAiCalls: 12,
        totalTokens: 90000,
        totalLatencyMs: 120000,
        fingerprints: ['fp_prev_1'],
        failureIncidents: [{
          key: 'k1',
          epochs: [{ layer: 'SOURCE_ERROR', summary: 'No verified changes were promoted.', diagnosis: 'DARE hijacked UI task before AI ran.' }],
        }],
        recoveryGrants: 0,
      },
      tasks: [
        { id: 't1', title: 'Scaffold', status: 'passed', attempts: 1, spec: {} },
        { id: 't2', title: 'Database', status: 'passed', attempts: 1, spec: {} },
        { id: 't_fix_1', title: 'Create frontend UI files', status: 'blocked', attempts: 2, spec: {}, result: { summary: 'No verified changes were promoted.' } },
        { id: 't5', title: 'Forms', status: 'blocked', attempts: 0, spec: {}, result: { summary: 'Blocked because prerequisite task(s) failed/blocked: t_fix_1' } },
      ],
    },
  };
  const store = {
    getMission: () => structuredClone(state.mission),
    updateMission: (_id, patch) => {
      if (patch.usage) state.mission.usage = { ...state.mission.usage, ...patch.usage };
      Object.assign(state.mission, { ...patch, usage: state.mission.usage });
    },
    updateTask: (_mid, tid, patch) => {
      const t = state.mission.tasks.find((x) => x.id === tid);
      if (t) Object.assign(t, patch);
    },
    recordEvent: (_mid, tid, kind, msg) => events.push({ tid, kind, msg }),
    getEvents: () => events,
  };
  const disp = new PanelDispatcher({ store, planner: {}, projects: null, jobs: null, runner: null });
  await disp.resume('mis_test', { grantRecovery: true, autoRun: false });

  assert.equal(state.mission.tasks.find((t) => t.id === 't1').status, 'passed');
  assert.equal(state.mission.tasks.find((t) => t.id === 't2').status, 'passed');
  assert.equal(state.mission.usage.totalTokens, 90000);
  assert.equal(state.mission.usage.totalAiCalls, 12);
  assert.equal(state.mission.usage.recoveryGrants, 1);
  assert.ok(state.mission.usage.lastRecoveryFailure?.summary?.includes('DARE hijacked UI task'));
  const recovered = state.mission.tasks.find((t) => t.id === 't_fix_1');
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.attempts, 0);
  assert.ok(recovered.spec.recoveryStrategyShift?.previousFailure?.includes('DARE hijacked UI task'));
  assert.match(recovered.spec.hint, /RECOVERY #1/);
  // Cascade-blocked downstream task must be re-readied without polluting its spec with unrelated failure hint
  const downstream = state.mission.tasks.find((t) => t.id === 't5');
  assert.equal(downstream.status, 'ready');
  assert.equal(downstream.spec.recoveryStrategyShift, undefined);
});

test('v1.58: product-checklist rejects generic-only /api/items backend for domain CRUD journal app', async (t) => {
  const genericSig = detectDemoShellSignals({
    idea: 'Build a garden and farm journal with watering schedules and harvest logs',
    html: '<main><h1>Garden Journal</h1><form><label for="t">Title</label><input id="t"></form></main>',
    server: 'app.get("/api/items", (req,res)=>{}); app.post("/api/items", (req,res)=>{});',
  });
  assert.ok(genericSig.issues.includes('generic_api_only'));

  const incompleteSig = detectDemoShellSignals({
    idea: 'Build a garden and farm journal with watering schedules and harvest logs',
    html: '<main><h1>Garden Journal</h1></main>',
    server: 'app.get("/api/plants", (req,res)=>{}); app.post("/api/items", (req,res)=>{});',
  });
  assert.ok(incompleteSig.issues.includes('domain_crud_routes_missing'));

  const completeSig = detectDemoShellSignals({
    idea: 'Build a garden and farm journal with watering schedules and harvest logs',
    html: '<main><h1>Garden Journal</h1></main>',
    server: 'app.get("/api/watering-schedules", ()=>{}); app.post("/api/watering-schedules", ()=>{}); app.post("/api/harvest-logs", ()=>{});',
  });
  assert.ok(!completeSig.issues.includes('generic_api_only'));
  assert.ok(!completeSig.issues.includes('domain_crud_routes_missing'));

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-crud-check-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'garden-journal' }));
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22\n');
  await fs.writeFile(path.join(dir, 'public/index.html'), '<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body><main><h1>Garden Journal</h1><button aria-label="Save">Save</button></main></body></html>');
  await fs.writeFile(path.join(dir, 'src/server.js'), 'app.get("/api/items", ()=>{}); app.post("/api/items", ()=>{});');
  const depth = await evaluateProductDepth(dir, {
    name: 'Garden Journal',
    idea: 'Build a garden and farm journal with watering schedules and harvest logs',
  });
  assert.equal(depth.ok, false);
  assert.ok(depth.issues.includes('generic_api_only'));
});

test('v1.58: auto-paid blocks silent escalation to ultra-premium models like openai/gpt-5.6-luna-pro', () => {
  assert.equal(isUltraPremiumModel('openai/gpt-5.6-luna-pro'), true);
  assert.equal(isUltraPremiumModel('openai/o3-pro'), true);
  assert.equal(isUltraPremiumModel('deepseek/deepseek-v4.1-flash'), false);
  assert.equal(isUltraPremiumModel('qwen/qwen3-coder-flash'), false);

  const picks = [
    { conn: { provider: 'openrouter' }, model: 'openai/gpt-5.6-luna-pro', pricing: null, contextWindow: 200000 },
    { conn: { provider: 'openrouter' }, model: 'deepseek/deepseek-v4.1-flash', pricing: { prompt: 0.0000002, completion: 0.0000006 }, contextWindow: 128000 },
    { conn: { provider: 'openrouter' }, model: 'qwen/qwen3-coder-flash', pricing: { prompt: 0.0000003, completion: 0.000001 }, contextWindow: 128000 },
  ];
  const ranked = rankAutoPaidCandidates(picks, { profile: 'strong', task: 'AGENT_EDIT', prompt: 'fix app.js' });
  assert.ok(!ranked.some((p) => p.model === 'openai/gpt-5.6-luna-pro'), 'ultra-premium model must not be auto-selected when value models exist');
  assert.ok(ranked.length >= 2);

  const optIn = rankAutoPaidCandidates(picks, { profile: 'strong', task: 'AGENT_EDIT', prompt: 'fix app.js', allowUltraPremium: true });
  assert.ok(optIn.some((p) => p.model === 'openai/gpt-5.6-luna-pro'));
  // Even when opted in, missing pricing on ultra-premium must NOT beat priced value coding model
  assert.notEqual(optIn[0].model, 'openai/gpt-5.6-luna-pro');
});

test('v1.58: runNativeToolLoop enforces per-task maxTotalTokens and stops cleanly with TOKEN_BUDGET', async () => {
  let calls = 0;
  const res = await runNativeToolLoop({
    task: 'AGENT_EDIT',
    system: 'test',
    prompt: 'edit file',
    ai: {
      complete: async () => {
        calls += 1;
        return {
          provider: 'openrouter',
          model: 'deepseek/deepseek-v4.1-flash',
          usage: { total_tokens: 45_000 },
          toolCalls: [{ name: 'write_file', args: { path: `file_${calls}.js`, content: 'x' } }],
        };
      },
    },
    executeTools: async ([a]) => ({ tool: a.tool, ok: true, changed: true }),
    limits: { maxIterations: 10, maxTotalTokens: 80_000 },
  });
  assert.equal(res.stopReason, 'token_budget');
  assert.equal(res.errorCode, 'TOKEN_BUDGET');
  assert.equal(calls, 2);
  assert.equal(res.tokensUsed, 90_000);
});

test('v1.58: Preview route gates build_failed with HTTP 503 on __app__/ and permits ?debug=1', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-prev-gate-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const projDir = path.join(dir, 'demo-app');
  const srcDir = path.join(projDir, 'source');
  const metaDir = path.join(projDir, 'metadata');
  await fs.mkdir(path.join(srcDir, 'public'), { recursive: true });
  await fs.mkdir(metaDir, { recursive: true });
  await fs.writeFile(path.join(srcDir, 'public/index.html'), '<h1>Broken Build</h1>');
  await fs.writeFile(path.join(srcDir, '.builder-template.json'), JSON.stringify({ originalTemplateUntouched: false, appCustomized: true }));
  await fs.writeFile(path.join(metaDir, 'test-plan.json'), JSON.stringify({ static: { status: 'failed' } }));
  const project = { id: 'p1', slug: 'demo-app', name: 'Demo App', status: 'WAITING_APPROVAL' };
  const projects = {
    get: (id) => (id === 'p1' || id === 'demo-app' ? project : null),
    getBySlug: (slug) => (slug === 'demo-app' ? project : null),
    sourceDir: () => srcDir,
    projectDir: () => projDir,
    readMetadata: async () => ({}),
  };
  const handler = createPreviewHandler({ projects, cfg: { port: 3000 } });

  const reqApp = { method: 'GET', url: '/preview/demo-app/__app__/', headers: { host: '127.0.0.1:3000' } };
  const resApp = makeMockRes();
  const handledApp = await handler(reqApp, resApp, new URL(reqApp.url, 'http://127.0.0.1:3000'));
  assert.equal(handledApp, true);
  assert.equal(resApp.statusCode, 503);
  assert.equal(resApp.getHeader('x-preview-status'), 'build_failed');
  assert.equal(resApp.getHeader('x-preview-reason'), 'static_failed');
  assert.match(resApp.body, /debug=1/i);

  const reqDebug = { method: 'GET', url: '/preview/demo-app/__app__/?debug=1', headers: { host: '127.0.0.1:3000' } };
  const resDebug = makeMockRes();
  await handler(reqDebug, resDebug, new URL(reqDebug.url, 'http://127.0.0.1:3000'));
  assert.equal(resDebug.statusCode, 200);
  assert.match(resDebug.body, /Broken Build/);
});

test('v1.58: pipeline DARE guard prevents feature/coding tasks from short-circuiting on alreadyPrepared', async () => {
  const pipeSrc = await fs.readFile(path.join(process.cwd(), 'src/jobs/pipeline.js'), 'utf8');
  assert.match(pipeSrc, /const isFeatureCodeTask = Boolean\(/);
  assert.match(pipeSrc, /const canShortCircuitDare = Boolean\(\s*!isFeatureCodeTask/);
  assert.match(pipeSrc, /dareChangedFiles\.length > 0/);
});

test('v1.58: preview-readiness detects stale checklist and incomplete_backend, and preview proxy gates it with HTTP 503', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pish-incomplete-backend-'));
  try {
    const srcDir = path.join(tmpDir, 'src');
    const pubDir = path.join(tmpDir, 'public');
    const metaDir = path.join(tmpDir, 'metadata');
    await fs.mkdir(srcDir, { recursive: true });
    await fs.mkdir(pubDir, { recursive: true });
    await fs.mkdir(metaDir, { recursive: true });

    await fs.writeFile(path.join(metaDir, 'product-checklist.json'), JSON.stringify({ pass: true, score: 90, hardFailures: [] }));
    const oldTime = new Date(Date.now() - 60_000);
    await fs.utimes(path.join(metaDir, 'product-checklist.json'), oldTime, oldTime);

    await fs.writeFile(
      path.join(srcDir, 'database.js'),
      `db.exec(\`CREATE TABLE IF NOT EXISTS garden_beds (id INTEGER PRIMARY KEY, name TEXT);
      CREATE TABLE IF NOT EXISTS watering_logs (id INTEGER PRIMARY KEY, bed_id INTEGER);
      CREATE TABLE IF NOT EXISTS harvest_logs (id INTEGER PRIMARY KEY, crop TEXT);\`);`,
    );
    await fs.writeFile(
      path.join(srcDir, 'server.js'),
      `app.get('/health', (req, res) => res.json({ ok: true }));
      app.get('/api/plants', (req, res) => res.json([]));
      app.get('/api/items', (req, res) => res.json([]));
      app.post('/api/items', (req, res) => res.json({ id: 1 }));`,
    );
    await fs.writeFile(path.join(pubDir, 'index.html'), '<!doctype html><html><body><h1>Garden Farm Journal</h1></body></html>');

    const project = {
      id: 'proj-garden-test',
      slug: 'garden-farm-journal-watering-schedules',
      name: 'Garden Farm Journal Watering Schedules',
      status: 'running',
      lastBuildStatus: 'passed',
    };
    const projects = {
      sourceDir: () => tmpDir,
      projectDir: () => tmpDir,
      list: () => [project],
      get: (id) => (id === project.id || id === project.slug ? project : null),
      getBySlug: (slug) => (slug === project.slug ? project : null),
      getRuntime: () => ({ state: 'running', port: 19999 }),
      ensureRunning: async () => ({ state: 'running', port: 19999 }),
    };

    const readiness = computeProjectPreviewReadiness(project, { projects });
    assert.equal(readiness.previewReady, false);
    assert.equal(readiness.previewStatus, 'incomplete_backend');
    assert.equal(readiness.previewReason, 'domain_crud_routes_missing');
    assert.equal(readiness.checklistStale, true);

    const handler = createPreviewHandler({ projects, cfg: { port: 3000 } });
    const reqApp = { method: 'GET', url: '/preview/garden-farm-journal-watering-schedules/__app__/', headers: { host: '127.0.0.1:3000' } };
    const resApp = makeMockRes();
    await handler(reqApp, resApp, new URL(reqApp.url, 'http://127.0.0.1:3000'));
    assert.equal(resApp.statusCode, 503);
    assert.equal(resApp.getHeader('x-preview-status'), 'incomplete_backend');
    assert.equal(resApp.getHeader('x-preview-reason'), 'domain_crud_routes_missing');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
