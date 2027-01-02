import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  PLAIN_STAGES,
  mapStageToPlainId,
  computeRealPercent,
  buildPlainProgress,
} from '../src/jobs/progress-stages.js';
import {
  TEST_PREFIX,
  isSafeLocalTarget,
  auditZeroAiRuntimeSource,
  runProductUserAgent,
} from '../src/testing/product-user-agent.js';
import { runNativeToolLoop } from '../src/agent/native-tool-loop.js';
import { runFullPlanVerify, evaluateImpactVerification } from '../src/agent/verification-orchestrator.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { classifyProviderError, parseRetryAfterMs } from '../src/ai/hub/errors.js';
import { isChatCapableModelId } from '../src/ai/hub/registry.js';

// Helper: minimal in-memory DB stub for AIProviderHub unit tests (never touches real factory.db)
function makeHubFixture(initialState) {
  let stored = structuredClone(initialState);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sticky-test-'));
  const db = {
    setting(key, fallback) { return key === 'aiHub' ? stored : fallback; },
    setSetting(key, val) { if (key === 'aiHub') stored = val; },
  };
  const cfg = { dataDir: tmpDir, ai: { minCallGapMs: 0 } };
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const hub = new AIProviderHub({ cfg, db, log });
  return { hub, tmpDir, getState: () => stored };
}

test('progress-stages: maps all 6 plain stages and never fabricates timer percentages', () => {
  assert.equal(PLAIN_STAGES.length, 6);
  assert.equal(mapStageToPlainId('planning_intake', 'running'), 'understand');
  assert.equal(mapStageToPlainId('template_setup', 'running'), 'prepare');
  assert.equal(mapStageToPlainId('ui_redesign', 'running'), 'ui');
  assert.equal(mapStageToPlainId('agent_build_backend', 'running'), 'features');
  assert.equal(mapStageToPlainId('playwright_verify', 'running'), 'verify');
  assert.equal(mapStageToPlainId('agent_build', 'done'), 'done');
  assert.equal(mapStageToPlainId('agent_build', 'failed'), 'done');

  // Strictly null when no task breakdown exists while running
  assert.equal(computeRealPercent({ completedTasks: 0, totalTasks: 0, stageId: 'features', status: 'running' }), null);
  assert.equal(computeRealPercent({ completedTasks: 2, totalTasks: 5, stageId: 'features', status: 'running' }), 40);
  assert.equal(computeRealPercent({ completedTasks: 0, totalTasks: 0, stageId: 'done', status: 'done' }), 100);
  assert.equal(computeRealPercent({ completedTasks: 0, totalTasks: 0, stageId: 'done', status: 'failed' }), null);

  const running = buildPlainProgress({
    stage: 'agent_build',
    status: 'running',
    plan: {
      tasks: [
        { title: 'Tạo giao diện', status: 'done' },
        { title: 'Kết nối API', status: 'running' },
        { title: 'Kiểm tra CRUD', status: 'pending' },
      ],
    },
    aiMetrics: {
      aiCalls: 3,
      tokens: 1400,
      provider: 'openrouter',
      model: 'meta-llama/llama-3.3-70b-instruct:free',
      stickyHits: 2,
      readCacheHits: 1,
      readCacheSavedBytes: 2048,
      durationMs: 4200,
    },
    lang: 'vi',
  });
  assert.equal(running.stageId, 'features');
  assert.equal(running.percent, 33);
  assert.equal(running.hasRealPercent, true);
  assert.equal(running.featuresDone.length, 1);
  assert.equal(running.featuresActive.length, 1);
  assert.equal(running.featuresMissing.length, 1);
  assert.equal(running.technical.stickyHits, 2);
  assert.equal(running.technical.readCacheSavedBytes, 2048);

  const failed = buildPlainProgress({
    stage: 'verify',
    status: 'failed',
    error: 'POST /api/items returned 500',
    lang: 'vi',
  });
  assert.equal(failed.failed, true);
  assert.equal(failed.stageLabel, 'Cần xử lý lỗi');
  assert.equal(failed.attentionMessage, 'POST /api/items returned 500');
  assert.equal(failed.hasRealPercent, false);
});

test('AIProviderHub: session sticky model promotes healthy model and evicts cleanly on failure', async () => {
  const { hub, tmpDir } = makeHubFixture({
    mode: 'SELECTED',
    routingMode: 'AUTO',
    autoTier: 'medium',
    freeOnly: true,
    allowPaidFallback: false,
    allowCrossProvider: false,
    strictProvider: true,
    preferredProvider: 'openrouter',
    preferredModel: '',
    preferredModels: [],
    connections: [
      {
        id: 'openrouter-test',
        provider: 'openrouter',
        displayName: 'OpenRouter Test',
        credentialRef: 'or-ref',
        status: 'VERIFIED',
        healthState: 'CONNECTED',
        pricingTier: 'FREE_LIMIT',
        models: [
          {
            id: 'model-a:free',
            family: 'llama',
            isFree: true,
            pricing: { prompt: '0', completion: '0' },
            capabilities: { tools: { value: true } },
            verified: true,
          },
          {
            id: 'model-b:free',
            family: 'qwen',
            isFree: true,
            pricing: { prompt: '0', completion: '0' },
            capabilities: { tools: { value: true } },
            verified: true,
          },
        ],
      },
    ],
  });
  try {
    hub.vault.set('or-ref', 'sk-or-fake-test-key-000000000000');
    const calls = [];
    let failModelBOnce = false;
    hub.adapter = () => ({
      async complete({ model }) {
        calls.push(model);
        if (failModelBOnce && model === 'model-b:free') {
          const err = new Error('429 rate limited');
          err.status = 429;
          throw err;
        }
        return { text: `ok from ${model}`, provider: 'openrouter', model, tokens: 10, durationMs: 50 };
      },
    });

    // Manually seed sticky to model-b:free for session 'proj-1'
    hub.noteStickySuccess('proj-1', { conn: { id: 'openrouter-test', provider: 'openrouter' }, model: 'model-b:free' });
    const cands1 = hub.candidates('USER_CHAT', '', { includeFallbacks: true, sessionKey: 'proj-1' });
    assert.equal(cands1[0].model, 'model-b:free');
    assert.equal(cands1[0].selectedReason, 'sticky_session');
    assert.equal(hub.stickyInfo().efficiency.stickyHits, 1);

    // Execute keeps using sticky model-b:free when healthy
    const r1 = await hub.execute({ task: 'USER_CHAT', prompt: 'hi', sessionKey: 'proj-1', requireTools: false });
    assert.equal(r1.model, 'model-b:free');
    assert.equal(hub.publicState().lastRoute.sticky, true);

    // Now model-b:free hits 429 -> evicts sticky and fails over to model-a:free
    failModelBOnce = true;
    const r2 = await hub.execute({ task: 'USER_CHAT', prompt: 'hi again', sessionKey: 'proj-1', requireTools: false });
    assert.equal(r2.model, 'model-a:free');
    assert.ok(hub.stickyInfo().efficiency.stickyEvictions >= 1);
    assert.equal(hub.getStickyForSession('proj-1').model, 'model-a:free');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('native-tool-loop: readCache saves redundant bytes and invalidates on write', async () => {
  const fileText = 'x'.repeat(2048);
  let realReads = 0;
  let step = 0;
  const ai = {
    async complete() {
      step += 1;
      if (step === 1) return { toolCalls: [{ name: 'read_file', args: { path: 'src/app.js' } }], provider: 'test', model: 'm1', tokens: 20 };
      if (step === 2) return { toolCalls: [{ name: 'read_file', args: { path: 'src/app.js' } }, { name: 'read_file', args: { path: 'src/other.js' } }], provider: 'test', model: 'm1', tokens: 20 };
      if (step === 3) return { toolCalls: [{ name: 'write_file', args: { path: 'src/app.js', content: 'updated' } }], provider: 'test', model: 'm1', tokens: 20 };
      if (step === 4) return { toolCalls: [{ name: 'read_file', args: { path: 'src/app.js' } }], provider: 'test', model: 'm1', tokens: 20 };
      return { toolCalls: [{ name: 'finish', args: { summary: 'done' } }], provider: 'test', model: 'm1', tokens: 10 };
    },
  };
  const executeTools = async (actions) => actions.map((a) => {
    if (a.tool === 'read_file') {
      realReads += 1;
      return { tool: 'read_file', ok: true, path: a.path, content: fileText };
    }
    if (a.tool === 'write_file') {
      return { tool: 'write_file', ok: true, path: a.path, changed: true };
    }
    return { tool: a.tool, ok: true };
  });

  const out = await runNativeToolLoop({
    ai,
    executeTools,
    prompt: 'Inspect, edit, verify',
    allowWrite: true,
    limits: { maxReadOnlyConsecutive: 5, maxIterations: 8 },
  });
  assert.equal(out.ok, true);
  assert.equal(realReads, 3, 'Expected 3 real disk reads (app.js, other.js, post-write app.js), NOT 4');
  assert.equal(out.readCacheHits, 1);
  assert.equal(out.readCacheSavedBytes, 2048);
});

test('product-user-agent: REAL Playwright Chromium exercises CRUD + reload persistence + cleanup + Zero-AI audit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pua-sample-app-'));
  const dbPath = path.join(tmpDir, 'items.json');
  fs.writeFileSync(dbPath, JSON.stringify([{ id: 'seed-1', name: 'Sample Item' }]));
  fs.writeFileSync(path.join(tmpDir, 'server.js'), '// clean zero-AI backend\n');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Sample Tasks App</title>
  <style>
    body{font-family:sans-serif;max-width:680px;margin:0 auto;padding:16px}
    nav{display:flex;gap:8px;margin-bottom:12px}
    form{display:flex;gap:8px;margin-bottom:12px;flex-wrap:wrap}
    input{flex:1;min-width:140px;padding:6px}
    ul{list-style:none;padding:0}
    li{display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid #ddd}
  </style>
</head>
<body>
  <h1>Tasks</h1>
  <nav>
    <button type="button" id="tabAll">All</button>
    <button type="button" id="tabInfo">Info</button>
  </nav>
  <form id="addForm">
    <input name="name" type="text" placeholder="Task name" required />
    <button type="submit">Add</button>
  </form>
  <ul id="list"></ul>
  <script>
    async function load() {
      const res = await fetch('/api/items');
      const items = await res.json();
      const ul = document.getElementById('list');
      ul.innerHTML = '';
      for (const it of items) {
        const li = document.createElement('li');
        const span = document.createElement('span');
        span.textContent = it.name;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = 'Delete';
        btn.onclick = async () => {
          await fetch('/api/items/' + encodeURIComponent(it.id), { method: 'DELETE' });
          load();
        };
        li.appendChild(span);
        li.appendChild(btn);
        ul.appendChild(li);
      }
    }
    document.getElementById('addForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = new FormData(e.target).get('name');
      await fetch('/api/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      e.target.reset();
      load();
    });
    load();
  </script>
</body>
</html>`;

  const readItems = () => JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  const writeItems = (items) => fs.writeFileSync(dbPath, JSON.stringify(items));

  const server = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && u.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (req.method === 'GET' && u.pathname === '/api/items') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(readItems()));
    }
    if (req.method === 'POST' && u.pathname === '/api/items') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const items = readItems();
        const item = { id: `id-${Date.now()}`, name: String(parsed.name || '') };
        items.push(item);
        writeItems(items);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(item));
      });
      return;
    }
    if (req.method === 'DELETE' && u.pathname.startsWith('/api/items/')) {
      const id = decodeURIComponent(u.pathname.slice('/api/items/'.length));
      writeItems(readItems().filter((x) => x.id !== id));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    }
    res.writeHead(404);
    res.end('Not found');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/`;

  try {
    // 1. Direct Product-Using Agent test
    const report = await runProductUserAgent({
      url: baseUrl,
      sourceDir: tmpDir,
      exerciseCrud: true,
      exerciseNavigation: true,
      checkResponsive: true,
      timeoutMs: 20_000,
    });
    assert.equal(report.aiCallsUsed, 0);
    assert.equal(report.verdict, 'PASS', JSON.stringify(report.checks));
    assert.equal(report.persistenceVerified, true);
    assert.equal(report.zeroAiRuntimeCost, true);
    assert.ok(report.navVisited.length >= 1);
    assert.equal(report.responsiveIssues.length, 0);
    // Verify synthetic record was cleaned up and seed record untouched
    const finalItems = readItems();
    assert.equal(finalItems.length, 1);
    assert.equal(finalItems[0].id, 'seed-1');
    assert.ok(!JSON.stringify(finalItems).includes(TEST_PREFIX));

    // 2. Through centralized verification-orchestrator.js
    const verify = await runFullPlanVerify(tmpDir, {
      runNode: false,
      runStatic: false,
      runBrowser: false,
      runProductUserTest: true,
      previewUrl: baseUrl,
      touchedFiles: ['server.js'],
    });
    const puaStage = verify.stages.find((s) => s.name === 'product_user_agent');
    assert.ok(puaStage, 'product_user_agent stage should exist');
    assert.equal(puaStage.ok, true);
    assert.equal(puaStage.aiCallsUsed, 0);
    assert.equal(puaStage.persistenceVerified, true);
    assert.ok(String(puaStage.evidenceId || '').startsWith('product_'));

    const impact = evaluateImpactVerification({
      plan: { requiredLayers: ['ui', 'runtime', 'interaction', 'database'] },
      stages: [puaStage],
    });
    assert.equal(impact.ok, true);

    // 3. Static Zero-AI-Cost detector catches hardcoded OpenRouter calls
    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pua-bad-ai-'));
    try {
      fs.writeFileSync(path.join(badDir, 'app.js'), 'fetch("https://openrouter.ai/api/v1/chat/completions")');
      const audit = auditZeroAiRuntimeSource(badDir);
      assert.equal(audit.checked, true);
      assert.equal(audit.zeroAiRuntimeCost, false);
      assert.equal(audit.hits.length, 1);
    } finally {
      fs.rmSync(badDir, { recursive: true, force: true });
    }

    // 4. Rejects non-local URLs safely
    assert.equal(isSafeLocalTarget('https://example.com'), false);
    assert.equal(isSafeLocalTarget('http://127.0.0.1:3000'), true);
    const blocked = await runProductUserAgent({ url: 'https://example.com' });
    assert.equal(blocked.verdict, 'NOT_TESTED');
    assert.equal(blocked.aiCallsUsed, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('.gitignore anchors /data/ and /artifacts/ so nested seed data stays tracked', () => {
  const txt = fs.readFileSync(path.resolve('.gitignore'), 'utf8');
  const lines = txt.split(/\r?\n/).map((l) => l.trim());
  assert.ok(lines.includes('/data/'), 'Expected anchored /data/ rule');
  assert.ok(lines.includes('/artifacts/'), 'Expected anchored /artifacts/ rule');
  assert.ok(!lines.includes('data/'), 'Unanchored data/ strips nested seed JSON files');
  assert.ok(!lines.includes('artifacts/'), 'Unanchored artifacts/ can strip nested assets');
});

test('OpenRouter FREE_DAILY_LIMIT 429: parses X-RateLimit-Reset and stops after exactly 1 call', async () => {
  const resetTs = Date.now() + 2 * 60 * 60 * 1000;
  const headers = { 'x-ratelimit-remaining': '0', 'x-ratelimit-limit': '50', 'x-ratelimit-reset': String(resetTs) };
  const errMsg = 'HTTP 429: Rate limit exceeded: free-models-per-day. Add 5 credits to unlock 1000 free model requests per day';
  const parsedMs = parseRetryAfterMs(new Error(errMsg), headers);
  assert.ok(parsedMs > 60 * 60 * 1000 && parsedMs <= 2 * 60 * 60 * 1000 + 5000, `Unexpected retryAfterMs: ${parsedMs}`);

  const cls = classifyProviderError(Object.assign(new Error(errMsg), { status: 429, headers }), 429, headers);
  assert.equal(cls.code, 'QUOTA_EXHAUSTED');
  assert.equal(cls.subCode, 'FREE_DAILY_LIMIT');
  assert.equal(cls.accountWide, true);
  assert.equal(cls.rateLimits?.remainingRequests, 0);
  assert.equal(cls.rateLimits?.limitRequests, 50);

  const { hub, tmpDir } = makeHubFixture({
    mode: 'SELECTED',
    routingMode: 'AUTO',
    autoTier: 'medium',
    freeOnly: true,
    allowPaidFallback: false,
    preferredProvider: 'openrouter',
    strictProvider: true,
    allowCrossProvider: false,
    connections: [
      {
        id: 'or-free-limit',
        provider: 'openrouter',
        displayName: 'OpenRouter',
        credentialRef: 'or-ref',
        status: 'VERIFIED',
        healthState: 'CONNECTED',
        pricingTier: 'FREE_LIMIT',
        models: [
          { id: 'm1:free', isFree: true, pricing: { prompt: 0, completion: 0 }, capabilities: { tools: { value: true } } },
          { id: 'm2:free', isFree: true, pricing: { prompt: 0, completion: 0 }, capabilities: { tools: { value: true } } },
          { id: 'm3:free', isFree: true, pricing: { prompt: 0, completion: 0 }, capabilities: { tools: { value: true } } },
        ],
      },
    ],
  });
  try {
    hub.vault.set('or-ref', 'sk-or-fake-test-key-000000000000');
    let httpCalls = 0;
    hub.adapter = () => ({
      async complete() {
        httpCalls += 1;
        const e = new Error(errMsg);
        e.status = 429;
        e.headers = headers;
        throw e;
      },
    });
    await assert.rejects(
      () => hub.execute({ task: 'IDEA_ANALYSIS', prompt: 'test', requireTools: false }),
      (e) => e.code === 'AI_QUOTA',
    );
    assert.equal(httpCalls, 1, `Expected 1 call (short-circuit on FREE_DAILY_LIMIT), got ${httpCalls}`);
    const conn = hub.state().connections[0];
    assert.equal(conn.healthState, 'QUOTA_EXCEEDED');
    assert.ok(Number(conn.freeQuotaCooldownUntil || 0) >= resetTs - 5000, 'freeQuotaCooldownUntil must honor X-RateLimit-Reset');
    assert.equal(conn.quotaCooldownUntil, undefined, 'FREE_DAILY_LIMIT must not poison paid models via quotaCooldownUntil');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('progress-stages: failed job marks only actual failed stage failed and leaves later stages pending', () => {
  const failedAtAnalyze = buildPlainProgress({
    stage: 'failed',
    status: 'failed',
    events: [
      { stage: 'queued', status: 'running', message: 'Working…' },
      { stage: 'analyze', status: 'failed', message: 'Daily free quota exhausted' },
    ],
    lang: 'vi',
  });
  assert.equal(failedAtAnalyze.failed, true);
  assert.equal(failedAtAnalyze.stages[0].state, 'failed'); // understand
  assert.equal(failedAtAnalyze.stages[1].state, 'pending'); // prepare
  assert.equal(failedAtAnalyze.stages[2].state, 'pending'); // ui
  assert.equal(failedAtAnalyze.stages[3].state, 'pending'); // features
  assert.equal(failedAtAnalyze.stages[4].state, 'pending'); // verify
  assert.equal(failedAtAnalyze.stages[5].state, 'pending'); // done

  const failedAtCode = buildPlainProgress({
    stage: 'failed',
    status: 'failed',
    events: [
      { stage: 'analyze', status: 'done', message: 'ok' },
      { stage: 'code', status: 'failed', message: 'Syntax error' },
    ],
    lang: 'vi',
  });
  assert.equal(failedAtCode.stages[0].state, 'done'); // understand
  assert.equal(failedAtCode.stages[1].state, 'done'); // prepare
  assert.equal(failedAtCode.stages[2].state, 'done'); // ui
  assert.equal(failedAtCode.stages[3].state, 'failed'); // features
  assert.equal(failedAtCode.stages[4].state, 'pending'); // verify
  assert.equal(failedAtCode.stages[5].state, 'pending'); // done
});

test('isChatCapableModelId excludes versioned image and single-task utility models', () => {
  for (const id of ['openai/gpt-5.4-image-2', 'scaledown/extract', 'scaledown/summarize', 'scaledown/toolcall:free', 'scaledown/toolcall-fast']) {
    assert.equal(isChatCapableModelId(id), false, `Expected non-chat utility/image model rejected: ${id}`);
  }
  for (const id of ['google/gemma-4-31b-it:free', 'openrouter/free', 'deepseek/deepseek-chat', 'qwen/qwen3-coder:free']) {
    assert.equal(isChatCapableModelId(id), true, `Expected chat model allowed: ${id}`);
  }
});

test('api/routes product-check persists report via projects.saveMetadata (no writeMetadata call)', () => {
  const src = fs.readFileSync(path.resolve('src/api/routes.js'), 'utf8');
  assert.ok(!src.includes('projects.writeMetadata('), 'routes.js must never call nonexistent projects.writeMetadata');
  assert.ok(src.includes("projects.saveMetadata(p, 'product-check.json'"), 'routes.js must call projects.saveMetadata for product-check');
});

test('ProjectManager.archive sets status ARCHIVED and excludes archived apps from active list()', async () => {
  const { openDb } = await import('../src/storage/db.js');
  const { ProjectManager } = await import('../src/projects/manager.js');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'paf-archive-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const projectsDir = path.join(tmpDir, 'projects');
  const workspaceDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  const db = openDb(dataDir);
  const cfg = { dataDir, projectsDir, workspaceDir, limits: { maxProjectSizeMb: 50 } };
  const noopLog = { info: () => {}, warn: () => {}, error: () => {} };
  const pm = new ProjectManager({ cfg, db, log: noopLog });
  try {
    const p = await pm.create({ idea: 'Build a clean household grocery planner with totals', name: 'Household Grocery Planner' });
    assert.equal(pm.list().some((x) => x.id === p.id), true);
    const archived = await pm.archive(p);
    assert.equal(archived.status, 'ARCHIVED');
    assert.equal(pm.list().some((x) => x.id === p.id), false, 'Archived project must disappear from pm.list()');
    const recreated = await pm.create({ idea: 'Build a clean household grocery planner with totals', name: 'Household Grocery Planner' });
    assert.notEqual(recreated.id, p.id, 'Recreating same idea after delete must create a fresh project, not resurrect archived one');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
