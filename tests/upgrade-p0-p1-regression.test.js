import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findUndefinedIdentifiers } from '../src/jobs/undef-check.js';
import { syntaxCheckFiles } from '../src/jobs/syntax-check.js';
import { runStaticTests } from '../src/testing/engine.js';
import { runPlaywrightE2E, inferResourceType, isOptionalAssetRequest } from '../src/testing/playwright.js';
import { buildAcceptancePlan, evaluateAcceptance } from '../src/jobs/acceptance.js';
import { stampMadeBy, verifyBadge } from '../src/projects/badge.js';
import { runVerifiedRepairLoop } from '../src/engineering/orchestrator/repair-loop.js';
import { STATUS } from '../src/engineering/validation/status.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { loadConfig } from '../src/config/index.js';
import { createLogger } from '../src/utils/logger.js';
import { openDb } from '../src/storage/db.js';
import { ProjectManager } from '../src/projects/manager.js';
import { SnapshotStore } from '../src/projects/snapshots.js';
import { JobQueue } from '../src/jobs/queue.js';
import { BuildRunner } from '../src/docker/runner.js';
import { Sandbox } from '../src/sandbox/native.js';
import { registerPipeline } from '../src/jobs/pipeline.js';
import { createApp, listen } from '../src/http.js';
import { registerRoutes } from '../src/api/routes.js';

function memDb() {
  const map = new Map();
  return {
    setting(k, fallback = null) { return map.has(k) ? map.get(k) : fallback; },
    setSetting(k, v) { map.set(k, v); },
  };
}

test('P0-1: AST no-undef catches uninitialized backend ReferenceError without flagging frontend browser scripts', async () => {
  const brokenServer = [
    "import express from 'express';",
    'const app = express();',
    "app.get('/api/summary', (req, res) => {",
    '  const ordersCount = 5;',
    '  res.json({ todayRevenue, ordersCount });',
    '});',
  ].join('\n');

  const undefs = findUndefinedIdentifiers(brokenServer);
  assert.equal(undefs.length, 1);
  assert.equal(undefs[0].name, 'todayRevenue');
  assert.equal(undefs[0].line, 5);

  // syntaxCheckFiles blocks backend JS with undefined identifier, skips frontend public/ script
  const badSyntax = await syntaxCheckFiles([{ path: 'server.js', content: brokenServer }]);
  assert.equal(badSyntax.ok, false);
  assert.match(badSyntax.errors[0].message, /todayRevenue/);

  const frontendOk = await syntaxCheckFiles([{
    path: 'public/app.js',
    content: 'document.getElementById("btn").addEventListener("click", () => { fetch("/api/summary"); });\n',
  }]);
  assert.equal(frontendOk.ok, true);

  // runStaticTests also catches backend undef identifier on disk
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-undef-'));
  try {
    await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', type: 'module', scripts: { start: 'node server.js' } }));
    await fs.writeFile(path.join(tmp, 'README.md'), '# x\n');
    await fs.writeFile(path.join(tmp, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\n');
    await fs.writeFile(path.join(tmp, '.env.example'), 'PORT=8080\n');
    await fs.writeFile(path.join(tmp, 'server.js'), `${brokenServer}\n// /health\n`);
    const st = await runStaticTests(tmp);
    assert.equal(st.status, 'failed');
    const undefCheck = st.checks.find((c) => c.name === 'No undefined backend identifiers');
    assert.equal(undefCheck?.ok, false);
    assert.match(String(undefCheck?.detail || ''), /todayRevenue/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P0-2: Playwright & acceptance prioritize API 500 ahead of optional asset 404 and catch failed interaction APIs', async () => {
  assert.equal(inferResourceType('http://127.0.0.1:8080/made-by.png', false), 'image');
  assert.equal(isOptionalAssetRequest({ url: 'http://127.0.0.1:8080/made-by.png', status: 404, isApi: false, resourceType: 'image' }), true);
  assert.equal(isOptionalAssetRequest({ url: 'http://127.0.0.1:8080/api/orders', status: 500, isApi: true, resourceType: 'xhr' }), false);

  const listeners = {};
  const fakePage = {
    on(evt, fn) { listeners[evt] = fn; },
    url: () => 'http://127.0.0.1:8080/',
    title: async () => 'App',
    setViewportSize: async () => {},
    waitForTimeout: async () => {},
    goto: async () => {
      listeners.response?.({
        status: () => 404,
        url: () => 'http://127.0.0.1:8080/made-by.png',
        request: () => ({ method: () => 'GET', resourceType: () => 'image' }),
      });
      listeners.console?.({
        type: () => 'error',
        text: () => 'Failed to load resource: the server responded with a status of 404 (Not Found)',
      });
      listeners.response?.({
        status: () => 500,
        url: () => 'http://127.0.0.1:8080/api/orders',
        request: () => ({ method: () => 'POST', resourceType: () => 'xhr' }),
      });
    },
    evaluate: async (fn) => {
      const s = String(fn);
      if (s.includes('targets')) return { ok: true, checks: [] };
      return { bodyTextLen: 120, canvasCount: 0, interactiveCount: 3, horizontalOverflow: 0, htmlLen: 300 };
    },
    screenshot: async () => Buffer.from(''),
    close: async () => {},
  };
  const e2e = await runPlaywrightE2E({
    uiUrl: 'http://127.0.0.1:8080/',
    browserFactory: async () => ({ newPage: async () => fakePage, close: async () => {} }),
    skipInternetProbe: true,
  });
  assert.equal(e2e.status, 'failed');
  assert.match(e2e.error, /POST http:\/\/127\.0\.0\.1:8080\/api\/orders.*500/);
  assert.equal(e2e.evidence.assetWarnings.length, 1);
  assert.equal(e2e.evidence.criticalRequests.length, 1);
  assert.equal(e2e.evidence.consoleErrors.length, 0);

  // Also ensure acceptance fails interaction when an action causes API 500 even if DOM changed (e.g. error toast)
  const plan = buildAcceptancePlan({ feedback: 'Bấm lưu đơn hàng không thành công', language: 'Vietnamese' });
  const evalFail = evaluateAcceptance({
    plan,
    runtime: { status: 'passed', health: true },
    e2e: {
      status: 'passed',
      evidence: {
        browserAvailable: true,
        pageErrors: [],
        consoleErrors: [],
        failedRequests: [{ url: 'http://127.0.0.1:8080/api/orders', method: 'POST', status: 500, isApi: true, resourceType: 'xhr' }],
        domChanged: true,
        actionResults: [{ kind: 'click', target: 'Lưu đơn', performed: true, changed: true, apiFailed: ['POST http://127.0.0.1:8080/api/orders -> 500'] }],
        initialMetrics: { bodyTextLen: 50, interactiveCount: 2, horizontalOverflow: 0 },
        afterMetrics: { bodyTextLen: 70, interactiveCount: 2, horizontalOverflow: 0 },
      },
    },
    language: 'Vietnamese',
  });
  assert.equal(evalFail.passed, false);
  assert.ok(evalFail.failedCriteria.some((c) => c.type === 'no_errors'));
  assert.ok(evalFail.failedCriteria.some((c) => c.type === 'interaction'));
  assert.match(evalFail.failureEvidence, /CRITICAL FAILED (?:NETWORK|APP HTTP) REQUESTS/);
});

test('P0-3: stampMadeBy copies made-by.png to source root for root index.html without losing public verifyBadge', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-badge-root-'));
  try {
    await fs.writeFile(path.join(tmp, 'index.html'), '<!doctype html><html><body><h1>Root UI</h1></body></html>', 'utf8');
    await stampMadeBy(tmp, { branding: { madeByBadge: true } });
    const statRootPng = await fs.stat(path.join(tmp, 'made-by.png'));
    const statPublicPng = await fs.stat(path.join(tmp, 'public/made-by.png'));
    assert.ok(statRootPng.size > 100);
    assert.ok(statPublicPng.size > 100);
    const html = await fs.readFile(path.join(tmp, 'index.html'), 'utf8');
    assert.match(html, /src="\/made-by\.png"/);
    assert.match(html, /onerror=/);
    const v = await verifyBadge(tmp, { branding: { madeByBadge: true } });
    assert.equal(v, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P1-4: runVerifiedRepairLoop rolls back applied checkpoint on no progress (same failures repeated)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-loop-noprog-'));
  const target = path.join(tmp, 'app.js');
  await fs.writeFile(target, 'const original = true;\n');
  const checkpoints = new Map();
  let restoredId = null;

  try {
    const out = await runVerifiedRepairLoop({
      sourceDir: tmp,
      validate: async () => ({
        status: STATUS.FAIL,
        steps: [{ id: 'test.unit', status: STATUS.FAIL, message: 'Still fails' }],
        findings: [{ step: 'test.unit', status: STATUS.FAIL, kind: 'TEST_FAIL', file: 'app.js', line: 1 }],
      }),
      aiRepair: async () => ({
        files: [{ path: 'app.js', content: 'const mutatedPointless = true;\n' }],
      }),
      applyFiles: async (files, label) => {
        const snap = await fs.readFile(target, 'utf8');
        checkpoints.set(label, snap);
        for (const f of files) await fs.writeFile(path.join(tmp, f.path), f.content);
        return { checkpointId: label };
      },
      restore: async (id) => {
        restoredId = id;
        if (checkpoints.has(id)) await fs.writeFile(target, checkpoints.get(id));
      },
      budget: { deterministic: 0, ai: 2 },
    });

    assert.equal(out.ok, false);
    assert.equal(out.rolledBack, 1);
    assert.equal(restoredId, 'verified-repair-1');
    assert.match(out.stopReason, /no progress/i);
    assert.equal(await fs.readFile(target, 'utf8'), 'const original = true;\n');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P1-5: AIProviderHub marks 404 models unavailable, preserves AI_RATE_LIMIT code, and skips redundant legacy Gemini models', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-hub-'));
  try {
    const db = memDb();
    const cfg = loadConfig();
    cfg.dataDir = tmp;
    const hub = new AIProviderHub({ cfg, db, log: createLogger('error') });
    hub.upsertConnection({
      id: 'gemini-main',
      provider: 'gemini',
      apiKey: 'AIzaTestKey12345678901234567890',
      models: [
        { id: 'gemini-dead-404', verified: true },
        { id: 'gemini-2.5-flash', verified: false },
      ],
    });
    hub.setRouting({ preferredProvider: 'gemini', preferredModels: ['gemini:gemini-dead-404'] });

    const seenModels = [];
    hub.adapter = (conn) => ({
      complete: async ({ model }) => {
        seenModels.push(model);
        if (model === 'gemini-dead-404') {
          throw Object.assign(new Error('HTTP 404 model not found'), { status: 404, classify: { code: 'MODEL_OR_ENDPOINT_UNAVAILABLE', user: 'Model unavailable' } });
        }
        return { text: '{"ok":true}', provider: 'gemini', model };
      },
    });

    const first = await hub.execute({ task: 'CODING', prompt: 'hi' });
    assert.equal(first.model, 'gemini-2.5-flash');
    assert.deepEqual(seenModels, ['gemini-dead-404', 'gemini-2.5-flash']);

    const afterState = hub.state().connections[0].models;
    const dead = afterState.find((m) => m.id === 'gemini-dead-404');
    assert.equal(dead.available, false);

    // Rate-limit failure preserves AI_RATE_LIMIT error code instead of generic AI_UNAVAILABLE
    hub.adapter = () => ({
      complete: async () => {
        throw Object.assign(new Error('HTTP 429 rate limit'), { status: 429, classify: { code: 'RATE_LIMITED', user: 'Rate limited' } });
      },
    });
    await assert.rejects(
      hub.execute({ task: 'CODING', prompt: 'hi' }),
      (err) => err.code === 'AI_RATE_LIMIT',
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
});

test('P0-4 & P1-6: improve attaches stderrTail, rolls back with non-NOT_TESTED verificationSummary, and aborts loop immediately on AI_RATE_LIMIT', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-improve-p0p1-'));
  const prevData = process.env.DATA_DIR;
  const prevWork = process.env.WORKSPACE_DIR;
  const prevProj = process.env.PROJECTS_DIR;
  const prevCorr = process.env.IMPROVE_MAX_CORRECTIONS;
  process.env.DATA_DIR = path.join(tmpRoot, 'data');
  process.env.WORKSPACE_DIR = path.join(tmpRoot, 'workspace');
  process.env.PROJECTS_DIR = path.join(tmpRoot, 'projects');
  process.env.IMPROVE_MAX_CORRECTIONS = '1';

  let db = null;
  try {
    const cfg = loadConfig();
    cfg.dataDir = path.join(tmpRoot, 'data');
    cfg.workspaceDir = path.join(tmpRoot, 'workspace');
    cfg.projectsDir = path.join(tmpRoot, 'projects');
    cfg.ai.geminiKey = 'test-key';
    const log = createLogger('error');
    db = openDb(cfg.dataDir);
    const snapshots = new SnapshotStore({ cfg, db, log });
    const projects = new ProjectManager({ cfg, db, log, snapshots });
    const jobs = new JobQueue({ db, log });

    const seenPrompts = [];
    let forceRateLimit = false;
    const fakeRunner = {
      async runApp() {
        return {
          status: 'failed',
          health: false,
          error: 'HTTP 500 POST /api/orders',
          diagnosticLogs: {
            stderrTail: 'ReferenceError: todayRevenue is not defined\n    at server.js:95:12',
            stdoutTail: 'listening on 8080',
          },
          e2e: {
            status: 'failed',
            error: 'App request failed: POST http://127.0.0.1:8080/api/orders (HTTP 500)',
            evidence: {
              browserAvailable: true,
              pageErrors: [],
              consoleErrors: [],
              failedRequests: [{ url: 'http://127.0.0.1:8080/api/orders', method: 'POST', status: 500, isApi: true, resourceType: 'xhr' }],
              criticalRequests: [{ url: 'http://127.0.0.1:8080/api/orders', method: 'POST', status: 500, isApi: true, resourceType: 'xhr' }],
              actionResults: [{ kind: 'click', target: 'Save', performed: true, changed: false, apiFailed: ['POST http://127.0.0.1:8080/api/orders -> 500'] }],
              initialMetrics: { bodyTextLen: 100, interactiveCount: 2, horizontalOverflow: 0 },
              afterMetrics: { bodyTextLen: 100, interactiveCount: 2, horizontalOverflow: 0 },
            },
          },
        };
      },
      async stopApp() { return { stopped: true }; },
    };

    const ai = {
      status: () => ({ configured: true, gemini: true }),
      async completeJson({ task, prompt }) {
        if (forceRateLimit) {
          throw Object.assign(new Error('HTTP 429 Too Many Requests'), { code: 'AI_RATE_LIMIT', status: 429 });
        }
        seenPrompts.push({ task, prompt });
        if (task === 'USER_CHAT') {
          return { provider: 'mock', model: 'm1', json: { summary: 'Cần kiểm tra biến todayRevenue', alternatives: [{ title: 'Khai báo todayRevenue', description: 'Fix server.js', suggestedPrompt: 'Fix' }] } };
        }
        return {
          provider: 'mock',
          model: 'm1',
          json: {
            root_cause: 'Missing update',
            risk: 'low',
            files: [{ path: 'server.js', content: `const ok = ${seenPrompts.length};\n// /health\n` }],
            explanation: 'Updated server.js',
          },
        };
      },
    };

    registerPipeline({
      cfg, db, log, ai, projects, snapshots, jobs,
      github: { configured: () => false },
      releases: {},
      runner: fakeRunner,
      sandbox: new Sandbox({ runner: fakeRunner }),
    });

    const proj = await projects.create({ name: 'POS App', idea: 'Small POS app' });
    const src = projects.sourceDir(proj.slug);
    await fs.writeFile(path.join(src, 'package.json'), JSON.stringify({ name: 'pos', version: '1.0.0', type: 'module', scripts: { start: 'node server.js', test: 'node test.js' } }));
    await fs.writeFile(path.join(src, 'server.js'), 'const ok = 0;\n// /health\n');
    await fs.writeFile(path.join(src, 'test.js'), "console.log('ok');\n");
    await fs.writeFile(path.join(src, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\n');
    await fs.writeFile(path.join(src, 'README.md'), '# POS\n');
    await fs.writeFile(path.join(src, '.env.example'), 'PORT=8080\n');

    const j1 = jobs.enqueue({ type: 'improve', projectId: proj.id, payload: { projectId: proj.id, feedback: 'lỗi thêm đơn hàng không lưu được' } });
    await jobs.kick(j1);
    const done1 = jobs.get(j1.id);
    assert.equal(done1.status, 'done');
    assert.equal(done1.result.outcome, 'rolled_back');
    assert.equal(done1.result.verificationSummary.channels.runtime.status, 'FAIL');
    assert.equal(done1.result.verificationSummary.channels.acceptance.status, 'FAIL');
    assert.ok(seenPrompts.some((p) => /todayRevenue is not defined/.test(p.prompt)));

    // Now test AI_RATE_LIMIT stops immediately without looping
    seenPrompts.length = 0;
    forceRateLimit = true;
    const j2 = jobs.enqueue({ type: 'improve', projectId: proj.id, payload: { projectId: proj.id, feedback: 'fix css' } });
    await jobs.kick(j2);
    const done2 = jobs.get(j2.id);
    assert.equal(done2.status, 'done');
    assert.equal(done2.result.outcome, 'needs_action');
    assert.match(done2.result.brief, /rate limit|quota/i);
  } finally {
    try { db?.close?.(); } catch {}
    if (prevData === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = prevData;
    if (prevWork === undefined) delete process.env.WORKSPACE_DIR; else process.env.WORKSPACE_DIR = prevWork;
    if (prevProj === undefined) delete process.env.PROJECTS_DIR; else process.env.PROJECTS_DIR = prevProj;
    if (prevCorr === undefined) delete process.env.IMPROVE_MAX_CORRECTIONS; else process.env.IMPROVE_MAX_CORRECTIONS = prevCorr;
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});

test('P1-7: POST /api/chat remembers pre-project app idea and starts create_app on Ok / Sẵn sàng + supports HEAD static', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-chat-mem-'));
  let db = null;
  let server = null;
  try {
    const cfg = loadConfig();
    cfg.dataDir = path.join(tmpRoot, 'data');
    cfg.projectsDir = path.join(tmpRoot, 'projects');
    cfg.templatesDir = path.resolve('templates');
    const log = createLogger('error');
    db = openDb(cfg.dataDir);
    const snapshots = new SnapshotStore({ cfg, db, log });
    const projects = new ProjectManager({ cfg, db, log, snapshots });
    const jobs = new JobQueue({ db, log });

    let enqueuedIdea = null;
    jobs.on('create_app', async (job) => {
      enqueuedIdea = job.payload.idea;
      return { ok: true };
    });

    const app = createApp();
    registerRoutes(app, {
      cfg, db, log, projects, snapshots, jobs,
      github: { configured: () => false },
      releases: { list: () => [] },
      runner: { status: () => ({ mode: 'native-preview' }) },
      ai: {
        async completeJson() {
          return {
            json: {
              route: 'answer',
              candidate_idea: 'Ứng dụng quản lý bệnh viện theo dõi bệnh nhân, lịch khám, bác sĩ',
              reply: 'Ứng dụng quản lý bệnh viện rất hay! Bạn có muốn tôi bắt đầu tạo ứng dụng này ngay bây giờ không?',
              reason: 'needs confirmation',
            },
          };
        },
      },
    });
    server = listen(app, { port: 0, bind: '127.0.0.1', publicDir: path.resolve('public'), log, cfg });
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${server.address().port}`;

    // Turn 1: user proposes concept, router asks for confirmation
    const r1 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'app quản lý bệnh viện', sessionId: 'sess-hosp' }),
    });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.route, 'answer');
    assert.match(b1.pendingIdea, /bệnh viện/);

    // Turn 2: user replies "Ok" -> must start create_app with the pending idea!
    const r2 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Ok', sessionId: 'sess-hosp' }),
    });
    assert.equal(r2.status, 202);
    const b2 = await r2.json();
    assert.equal(b2.route, 'build');
    assert.match(b2.idea, /bệnh viện/);
    await new Promise((r) => setTimeout(r, 40));
    assert.match(String(enqueuedIdea || ''), /bệnh viện/);

    // HEAD / returns 200 without hanging
    const headRes = await fetch(`${base}/`, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
  } finally {
    if (server) await new Promise((r) => server.close(r));
    try { db?.close?.(); } catch {}
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
});
