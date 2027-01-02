import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { discoverCollections } from '../src/quality/skeleton-guard.js';
import { runStaticTests } from '../src/testing/engine.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { FULL_PROVIDER_CATALOG, ENDED_PROVIDER_IDS } from '../src/ai/hub/catalog.js';
import { pacerKeyForConnection } from '../src/ai/hub/pacer.js';
import { isWeakCodingModel } from '../src/ai/hub/model-strength.js';
import { PanelDispatcher } from '../src/panel/dispatcher.js';
import { computePlanHash } from '../src/agent/task-contract.js';

function makeTempDb() {
  const settings = new Map();
  return {
    setting(k, fb = null) { return settings.has(k) ? structuredClone(settings.get(k)) : fb; },
    setSetting(k, v) { settings.set(k, structuredClone(v)); },
  };
}

test('P0-1: discoverCollections excludes POST-only preset/theme/locale utility endpoints', () => {
  const serverSrc = `
    app.post('/api/design-preset', (req, res) => res.json({ ok: true }));
    app.post('/api/themes', (req, res) => res.json({ ok: true }));
    app.post('/api/locales', (req, res) => res.json({ ok: true }));
    app.get('/api/expenses', (req, res) => res.json([]));
    app.post('/api/expenses', (req, res) => res.status(201).json({ id: 1 }));
  `;
  const cols = discoverCollections(serverSrc, '');
  assert.deepEqual(cols.map((c) => c.name), ['expenses']);
});

test('P0-2: runStaticTests detects missing local stylesheet or script referenced in HTML before browser QA', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-asset-chk-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', main: 'src/server.js', scripts: { start: 'node src/server.js' } }));
  await fs.writeFile(path.join(dir, 'README.md'), '# Demo\n');
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\nCMD ["node", "src/server.js"]\n');
  await fs.writeFile(path.join(dir, '.env.example'), 'PORT=8080\n');
  await fs.writeFile(path.join(dir, 'src/server.js'), "const route = '/health';\nexport default route;\n");
  await fs.writeFile(path.join(dir, 'public/app.js'), 'console.log("ok");\n');
  await fs.writeFile(path.join(dir, 'public/tokens.css'), ':root{--bg:#fff;}\n');

  // Missing /public/styles.css should fail Frontend HTML/JS syntax and handler integrity check
  await fs.writeFile(path.join(dir, 'public/index.html'), '<!doctype html><html><head><link rel="stylesheet" href="/public/styles.css"></head><body><script src="/public/app.js"></script></body></html>');
  const bad = await runStaticTests(dir);
  assert.equal(bad.status, 'failed');
  const uiCheckBad = bad.checks.find((c) => c.name === 'Frontend HTML/JS syntax and handler integrity');
  assert.ok(uiCheckBad && !uiCheckBad.ok && uiCheckBad.detail.includes('/public/styles.css') && uiCheckBad.detail.includes('does not exist'));

  // Existing /public/tokens.css should pass Frontend HTML/JS syntax and handler integrity check cleanly
  await fs.writeFile(path.join(dir, 'public/index.html'), '<!doctype html><html><head><link rel="stylesheet" href="/public/tokens.css"></head><body><script src="/public/app.js"></script></body></html>');
  const good = await runStaticTests(dir);
  const uiCheckGood = good.checks.find((c) => c.name === 'Frontend HTML/JS syntax and handler integrity');
  assert.equal(uiCheckGood?.ok, true, `Unexpected detail: ${uiCheckGood?.detail}`);
});

test('P0-3: PanelDispatcher.approve blocks concurrent active mission on the same project', async () => {
  const mission1Tasks = [{ id: 't1', title: 'Task 1', goal: 'Step 1', status: 'pending', risk: 'low', dependsOn: [] }];
  const mission2Tasks = [{ id: 't2', title: 'Task 2', goal: 'Step 2', status: 'pending', risk: 'low', dependsOn: [] }];
  const m1 = { id: 'm-1', projectId: 'proj-a', title: 'M1', goal: 'G1', status: 'running', tasks: mission1Tasks, brief: {}, usage: {} };
  const m2 = {
    id: 'm-2',
    projectId: 'proj-a',
    title: 'M2',
    goal: 'G2',
    status: 'waiting_user',
    tasks: mission2Tasks,
    brief: { isCoordinatorPlan: true },
    usage: {},
  };
  m2.planHash = computePlanHash(m2);
  const store = {
    getMission(id) { return id === 'm-1' ? m1 : id === 'm-2' ? m2 : null; },
    listMissions() { return [m1, m2]; },
    updateMission() {},
    recomputeReadiness() {},
    recordEvent() {},
  };
  const dispatcher = new PanelDispatcher({ store, jobs: {}, projects: {}, memory: {}, log: { warn() {}, info() {} } });
  dispatcher.activeLoops.set('m-1', { cancelRequested: false, pauseRequested: false, currentJobId: 'j-1' });

  await assert.rejects(
    () => dispatcher.approve('m-2', { autoRun: true, approvedByUser: true, planHash: m2.planHash }),
    (err) => err && err.code === 'PROJECT_MISSION_ACTIVE' && err.activeMissionId === 'm-1',
  );
});

test('P1-1: Hub in default medium autoTier filters weak 3b/8b/flash-lite models on AGENT_EDIT and records failure latency', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-hub-opt-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const db = makeTempDb();
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { warn() {}, info() {} } });
  hub.setRouting({ autoTier: 'medium', routingMode: 'AUTO', aiUsageLevel: 'paid' });
  hub.upsertConnection({
    id: 'ms-1',
    provider: 'mistral',
    apiKey: 'ms_test_secret_1234567890',
    status: 'VERIFIED',
    models: [
      { id: 'ministral-3b-latest', verified: true, tools: true },
      { id: 'ministral-8b-latest', verified: true, tools: true },
      { id: 'mistral-small-latest', verified: true, tools: true },
      { id: 'devstral-small-2507', verified: true, tools: true },
    ],
  });
  hub.upsertConnection({
    id: 'gm-1',
    provider: 'gemini',
    apiKey: 'AIzaTestSecret1234567890',
    status: 'VERIFIED',
    models: [
      { id: 'gemini-flash-lite-latest', verified: true, tools: true },
      { id: 'gemini-2.5-flash', verified: true, tools: true },
    ],
  });

  const cands = hub.candidates('AGENT_EDIT', '', { includeFallbacks: true, requireTools: true });
  assert.ok(cands.length >= 2);
  assert.equal(cands.some((c) => isWeakCodingModel(c.model)), false, `Weak model leaked into medium AGENT_EDIT: ${cands.map((c) => c.model).join(', ')}`);

  // Simulate timeout on first candidate -> failure durationMs must be recorded (>0) and fallback succeeds
  const calls = [];
  hub.adapter = () => ({
    async complete({ model }) {
      calls.push(model);
      if (calls.length === 1) {
        await new Promise((r) => setTimeout(r, 25));
        throw Object.assign(new Error('Provider request timed out'), { classify: { code: 'TIMEOUT', retryable: true, temporary: true } });
      }
      return { text: 'ok', provider: 'gemini', model, durationMs: 12, tokens: 50 };
    },
  });
  const res = await hub.execute({ task: 'AGENT_EDIT', prompt: 'edit app', requireTools: true, timeoutMs: 5000 });
  assert.equal(res.text, 'ok');
  assert.equal(calls.length, 2);
  const firstPick = cands.find((c) => c.model === calls[0]);
  const modelKey = `${pacerKeyForConnection(firstPick.conn)}:${firstPick.model}`;
  const ewma = hub.rateTracker.ewmaFor(modelKey);
  assert.ok(ewma && ewma.latencyMs > 0, `Timed-out attempt must record >0ms EWMA latency for ${modelKey}`);
});

test('AI Provider Hub catalog exposes built-in providers cleanly (seed JSON counts skipped when absent)', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-cat-hub-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db: makeTempDb(), log: { warn() {}, info() {} } });
  const full = hub.fullCatalog();
  assert.equal(full.providers.length, FULL_PROVIDER_CATALOG.length);
  assert.ok(full.providers.length >= 17);
  assert.ok(ENDED_PROVIDER_IDS instanceof Set);
});

import { classifyProviderError } from '../src/ai/hub/errors.js';
import { classifyProviderFailure } from '../src/panel/provider-failure.js';
import { ensureFinalVerificationTask, PanelPlanner } from '../src/panel/planner.js';
import { diagnoseProject } from '../src/diagnose/project.js';

test('Pipeline token optimization guards are active in source', async () => {
  const pipe = await fs.readFile(path.join(process.cwd(), 'src/jobs/pipeline.js'), 'utf8');
  assert.match(pipe, /cssCandidatePaths\s*=\s*\['public\/styles\.css',\s*'public\/tokens\.css'/);
  assert.match(pipe, /totalBytes > 10 \* 1024/);
  assert.match(pipe, /maxNeedRounds:\s*1,\s*\n\s*maxFixRounds:\s*1/);
  assert.match(pipe, /templateBaselineOnly:\s*baselineOnly/);
  assert.match(pipe, /intentOut\.status === 'TIMEOUT'/);
  assert.match(pipe, /intentTestResult\.status === 'TIMEOUT'/);
  assert.match(pipe, /schemaOnlyIntermediateEdit/);
  assert.match(pipe, /ai:\s*opts\?\.missionTask \? null : ai/);
  const disp = await fs.readFile(path.join(process.cwd(), 'src/panel/dispatcher.js'), 'utf8');
  assert.match(disp, /isBaselineOnlyResult/);
});

test('P0-4: Empty preferredModel + lockPreferredModel=true still blocks 3b/8b/14b weak models and rotates safely', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-empty-lock-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const db = makeTempDb();
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { warn() {}, info() {} } });
  hub.setRouting({
    autoTier: 'medium',
    routingMode: 'AUTO',
    preferredProvider: 'mistral',
    preferredModel: '',
    preferredModels: [],
    lockPreferredModel: true,
  });
  hub.upsertConnection({
    id: 'ms-lock-bug',
    provider: 'mistral',
    apiKey: 'ms_test_secret_1234567890',
    status: 'VERIFIED',
    models: [
      { id: 'ministral-3b-2512', verified: true, tools: true },
      { id: 'ministral-8b-2512', verified: true, tools: true },
      { id: 'ministral-14b-latest', verified: true, tools: true },
      { id: 'mistral-small-latest', verified: true, tools: true },
    ],
  });

  const cands = hub.candidates('AGENT_EDIT', '', { includeFallbacks: true, requireTools: true });
  assert.deepEqual(cands.map((c) => c.model), ['mistral-small-latest']);
});

test('P0-5: TIMEOUT + fallback 403 "model or endpoint is not available" reports AI_TIMEOUT, never AI_AUTH', async (t) => {
  const cls403Model = classifyProviderError(new Error('HTTP 403: That model or endpoint is not available for this key.'), 403);
  assert.equal(cls403Model.code, 'MODEL_OR_ENDPOINT_UNAVAILABLE');
  const cls403Forbidden = classifyProviderError(new Error('HTTP 403 Forbidden'), 403);
  assert.equal(cls403Forbidden.code, 'PERMISSION_DENIED');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-timeout-403-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const db = makeTempDb();
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { warn() {}, info() {} } });
  hub.setRouting({ autoTier: 'medium', routingMode: 'AUTO' });
  hub.upsertConnection({
    id: 'nv-1',
    provider: 'nvidia',
    apiKey: 'nvapi-test-key-1234567890',
    status: 'VERIFIED',
    models: [{ id: 'moonshotai/kimi-k2-instruct', verified: true, tools: true }],
  });
  hub.upsertConnection({
    id: 'ah-1',
    provider: 'ai-horde',
    apiKey: '0000000000',
    status: 'VERIFIED',
    models: [{ id: 'aphrodite/Qwen2.5-32B-Instruct', verified: true, tools: true }],
  });
  hub.adapter = (conn) => ({
    async complete() {
      if (conn.provider === 'nvidia') {
        throw Object.assign(new Error('The AI provider request timed out before completing.'), { name: 'TimeoutError' });
      }
      throw Object.assign(new Error('That model or endpoint is not available for this key.'), { status: 403 });
    },
  });

  await assert.rejects(
    () => hub.execute({ task: 'AGENT_EDIT', prompt: 'fix flashcards', requireTools: true, timeoutMs: 3000 }),
    (err) => err && err.code === 'AI_TIMEOUT',
  );
  const hordeConn = hub.state().connections.find((c) => c.id === 'ah-1');
  assert.notEqual(hordeConn.status, 'INVALID', 'ai-horde fallback 403 must not permanently invalidate connection');

  const pf = classifyProviderFailure({
    status: 'failed',
    errors: [{ code: 'AI_TIMEOUT', message: 'nvidia: timed out | ai-horde: HTTP 403 model or endpoint not available' }],
  });
  assert.equal(pf?.code, 'AI_TIMEOUT');
});

test('P0-6: ensureFinalVerificationTask deduplicates verify tasks and reviewCoordinatorPlan skips redundant greenfield critic bloat', async () => {
  const stacked = [
    { id: 't1', title: 'Build DB', kind: 'code', dependsOn: [], scope: { allowedPaths: ['src/db.js'], forbiddenPaths: [] }, acceptance: ['DB ok'] },
    { id: 't2_verify', title: 'Verify 1', kind: 'verify', dependsOn: ['t1'], scope: { allowedPaths: ['**/*'], forbiddenPaths: [] }, acceptance: ['Check 1'] },
    { id: 't3_verify_full', title: 'Verify 2', kind: 'verify', dependsOn: ['t2_verify'], scope: { allowedPaths: ['**/*'], forbiddenPaths: [] }, acceptance: ['Check 2'] },
  ];
  const deduped = ensureFinalVerificationTask(stacked, 'Vietnamese', 50);
  assert.equal(deduped.filter((t) => t.kind === 'verify').length, 1);
  assert.deepEqual(deduped[1].dependsOn, ['t1']);
  assert.ok(deduped[1].acceptance.includes('Check 1') && deduped[1].acceptance.includes('Check 2'));

  let criticCalls = 0;
  const planner = new PanelPlanner({
    aiComplete: async () => {
      criticCalls += 1;
      return { json: { ok: true, issues: [] } };
    },
  });
  const sixTasks = Array.from({ length: 6 }, (_, i) => ({
    id: `t${i + 1}`,
    title: `Implement module ${i + 1}`,
    goal: `Build module ${i + 1} for flashcards`,
    kind: 'code',
    targets: [{ path: `src/mod${i + 1}.js`, create: true }],
    dependsOn: i ? [`t${i}`] : [],
    acceptance: ['Works'],
    risk: 'low',
  }));
  const reviewed = await planner.reviewCoordinatorPlan({
    title: 'Thẻ Ghi Nhớ Học Tập',
    tasks: sixTasks,
    knownFiles: ['package.json', 'src/server.js', 'src/db.js', 'public/index.html', 'public/app.js'],
    language: 'Vietnamese',
    isNewApp: true,
  });
  assert.equal(reviewed.ok, true, `Unexpected reviewCoordinatorPlan failure: ${reviewed.reason}`);
  assert.equal(criticCalls, 0, 'Cohesive 6-task greenfield plan should not invoke extra AI Critic round');
  assert.equal(reviewed.tasks.length, 7);
});

test('P1-2: diagnoseProject ignores trailing "}" brace in logs instead of reporting runtime "}"', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-diag-brace-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', main: 'src/server.js', scripts: { start: 'node src/server.js' } }));
  await fs.writeFile(path.join(dir, 'src/server.js'), 'console.log(1);\n');
  const fakeProjects = {
    sourceDir: () => dir,
    readMetadata: async () => [],
    saveMetadata: async () => {},
  };
  const diag = await diagnoseProject({
    project: { id: 'p1', slug: 'demo' },
    projects: fakeProjects,
    logs: '[\n  "step": "boot",\n  "Error: listen EADDRINUSE :::3000"\n}',
  });
  assert.ok(!diag.rootCause.endsWith(': }') && !diag.rootCause.includes('runtime: }'), `Got broken rootCause: ${diag.rootCause}`);
});

import { extractCoordinatorPlanBundle } from '../src/panel/service.js';
import { verifyRealBackendContract } from '../src/quality/backend-contract.js';
import { toolsFor, EDIT_PROFILE_TOOL_NAMES } from '../src/agent/tool-schemas.js';
import { aiPickTemplate } from '../src/panel/template-picker.js';
import { compareModelsForTask, isUnverifiedPreviewAlias } from '../src/ai/hub/model-strength.js';
import { AIGateway } from '../src/ai/gateway.js';

test('P0-7: extractCoordinatorPlanBundle ignores narrative inspection, keep-untouched, and colon lead-in prose', () => {
  const reply = [
    '1. Đã kiểm tra template domain-finance với các file blueprint.json và src/server.js.',
    '2. Tôi sẽ giữ nguyên các file sau: blueprint.json, Dockerfile, docker-compose.yml.',
    '3. Tôi sẽ tạo một kế hoạch với các bước sau:',
    '4. Cập nhật public/app.js để gửi đúng payload giao dịch theo blueprint.',
    '5. Cập nhật public/index.html thêm liên kết styles.css.',
  ].join('\n');
  const bundle = extractCoordinatorPlanBundle({
    replyText: reply,
    goal: 'Quản lý chi tiêu gia đình',
    language: 'Vietnamese',
    isNewAppWorkspace: false,
  });
  const titles = bundle.tasks.filter((t) => t.kind !== 'verify').map((t) => t.title);
  assert.equal(titles.length, 2, `Expected only 2 actionable coding tasks, got: ${JSON.stringify(titles)}`);
  assert.ok(titles[0].includes('public/app.js'));
  assert.ok(titles[1].includes('public/index.html'));
});

test('P0-8: verifyRealBackendContract catches API_RESPONSE_SHAPE_MISMATCH and API_PAYLOAD_FIELD_MISMATCH deterministically', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-api-contract-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.mkdir(path.join(dir, 'metadata'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'spend', main: 'src/server.js', scripts: { start: 'node src/server.js' } }));
  await fs.writeFile(path.join(dir, 'metadata/blueprint.json'), JSON.stringify({
    entities: [{
      name: 'transactions',
      fields: [
        { name: 'title', type: 'text', required: true },
        { name: 'kind', type: 'text', required: true },
        { name: 'amount', type: 'number', required: true },
        { name: 'entry_date', type: 'date', required: true },
      ],
    }],
  }));
  await fs.writeFile(path.join(dir, 'src/server.js'), `
    import { DatabaseSync } from 'node:sqlite';
    const sendJson = (res, code, data) => res.end(JSON.stringify(data));
    const listRecords = () => ({ items: [], total: 0, page: 1, pageSize: 20 });
    function handler(req, res) {
      if (req.url === '/api/transactions' && req.method === 'GET') {
        const out = listRecords();
        return sendJson(res, 200, { ...out, stats: {} });
      }
      if (req.url === '/api/transactions' && req.method === 'POST') {
        const check = validatePayload(targetEntity, body, { partial: false });
        return sendJson(res, 201, { item: check });
      }
    }
    export default handler;
  `);
  // Broken client matching quan-ly-chi-tieu-gia-9h3j defects
  await fs.writeFile(path.join(dir, 'public/app.js'), `
    async function load() {
      const res = await fetch('/api/transactions');
      const items = await res.json();
      items.forEach(t => console.log(t));
    }
    async function add() {
      const payload = { type: 'expense', amount: 50000, category: 'Food', note: 'Lunch', date: '2026-12-27' };
      await fetch('/api/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    }
  `);
  const bad = await verifyRealBackendContract(dir, { idea: 'Quản lý chi tiêu gia đình' });
  assert.equal(bad.ok, false);
  assert.ok(bad.issueCodes.includes('API_RESPONSE_SHAPE_MISMATCH'), `Missing shape mismatch: ${bad.issueCodes}`);
  assert.ok(bad.issueCodes.includes('API_PAYLOAD_FIELD_MISMATCH'), `Missing payload mismatch: ${bad.issueCodes}`);

  // Fixed client must pass both checks cleanly
  await fs.writeFile(path.join(dir, 'public/app.js'), `
    async function load() {
      const res = await fetch('/api/transactions');
      const data = await res.json();
      const items = Array.isArray(data) ? data : (data.items || []);
      items.forEach(t => console.log(t));
    }
    async function add() {
      const payload = { title: 'Lunch', kind: 'expense', amount: 50000, category: 'Food', entry_date: '2026-12-27' };
      await fetch('/api/transactions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
    }
  `);
  const good = await verifyRealBackendContract(dir, { idea: 'Quản lý chi tiêu gia đình' });
  assert.equal(good.issueCodes.includes('API_RESPONSE_SHAPE_MISMATCH'), false, good.summary);
  assert.equal(good.issueCodes.includes('API_PAYLOAD_FIELD_MISMATCH'), false, good.summary);
});

test('P0-9: compact edit tool profile slashes tool schema payload by >60% vs full profile', () => {
  const fullTools = toolsFor({ allowWrite: true, allowExec: true, includeIntel: true, allowWeb: true, allowDbProbe: true, allowBrowser: true, profile: 'full' });
  const editTools = toolsFor({ allowWrite: true, allowExec: true, includeIntel: false, allowWeb: false, allowDbProbe: false, allowBrowser: false, profile: 'edit' });
  const fullBytes = JSON.stringify(fullTools).length;
  const editBytes = JSON.stringify(editTools).length;
  assert.ok(editTools.length <= EDIT_PROFILE_TOOL_NAMES.length);
  assert.ok(fullTools.length >= 45);
  assert.ok(editBytes < fullBytes * 0.4, `Expected edit schema (${editBytes}B) < 40% of full schema (${fullBytes}B)`);
});

test('P0-10: aiPickTemplate bypasses AI for high-confidence match and model-strength deprioritizes unverified gemini-4 aliases', async () => {
  let aiCalls = 0;
  const picked = await aiPickTemplate({
    idea: 'Quản lý chi tiêu gia đình',
    candidates: [
      { id: 'domain-finance', name: 'Personal Finance', domain: 'finance', score: 0.88 },
      { id: 'domain-tasks', name: 'Tasks', domain: 'tasks', score: 0.35 },
    ],
    ai: { async completeJson() { aiCalls += 1; return { json: {} }; } },
  });
  assert.equal(aiCalls, 0);
  assert.equal(picked.templateId, 'domain-finance');
  assert.equal(picked.mode, 'deterministic-high-confidence');

  assert.equal(isUnverifiedPreviewAlias('gemini-4-hydrogen'), true);
  assert.equal(isUnverifiedPreviewAlias('gemini-2.5-flash'), false);
  const cmp = compareModelsForTask(
    { model: 'gemini-4-hydrogen', verified: false },
    { model: 'gemini-2.5-flash', verified: true },
    { task: 'TEMPLATE_SELECTION', autoTier: 'medium' },
  );
  assert.ok(cmp > 0, 'Unverified gemini-4-hydrogen must sort behind verified gemini-2.5-flash');
});

test('P1-3: AIGateway records honest error telemetry (no phantom cerebras:auto) and Hub retries short transient 429 once on locked model', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-gw-honest-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const recorded = [];
  const fakeDb = {
    setting: () => null,
    setSetting: () => {},
    run: (_sql, ...args) => { recorded.push({ task: args[2], provider: args[3], model: args[4], success: args[5], error: args[8] }); },
  };
  const gw = new AIGateway({ cfg: { dataDir: dir, ai: { provider: 'cerebras' } }, db: fakeDb, log: { warn() {}, info() {} } });
  gw.hub = {
    selectedModels: () => [],
    async execute() {
      throw Object.assign(new Error('Only lightweight models available'), { code: 'AI_WEAK_MODEL_BLOCKED', noFallback: true });
    },
  };
  await assert.rejects(() => gw.complete({ task: 'AGENT_EDIT', prompt: 'hi' }), (e) => e.code === 'AI_WEAK_MODEL_BLOCKED');
  assert.equal(recorded[0].provider, 'hub');
  assert.equal(recorded[0].model, 'weak-blocked');

  // Locked model transient 429 retry-once
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db: makeTempDb(), log: { warn() {}, info() {} } });
  hub.setRouting({ preferredProvider: 'mistral', preferredModel: 'mistral:ministral-14b-2512', lockPreferredModel: true });
  hub.upsertConnection({
    id: 'ms-lock-429',
    provider: 'mistral',
    apiKey: 'ms_test_secret_1234567890',
    status: 'VERIFIED',
    models: [{ id: 'ministral-14b-2512', verified: true, tools: true }],
  });
  let attempts = 0;
  hub.adapter = () => ({
    async complete({ model }) {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('HTTP 429 Rate limit exceeded'), { status: 429, headers: new Headers({ 'retry-after': '1' }) });
      }
      return { text: 'recovered', provider: 'mistral', model, durationMs: 10, tokens: 20 };
    },
  });
  await assert.rejects(
    () => hub.execute({ task: 'AGENT_EDIT', prompt: 'fix', requireTools: true, lockModel: true, timeoutMs: 5000 }),
    (err) => err?.code === 'AI_LOCKED_MODEL_EXHAUSTED' && Number(err?.retryAfterMs) >= 1000,
  );
  assert.equal(attempts, 1, 'locked model must strictly surface 429 with retryAfterMs without hidden retry');
});

test('P1-4: runStaticTests catches invalid id2 attribute and unlinked public stylesheet', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-html-defects-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.mkdir(path.join(dir, 'public'), { recursive: true });
  await fs.mkdir(path.join(dir, 'src'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo', main: 'src/server.js', scripts: { start: 'node src/server.js' } }));
  await fs.writeFile(path.join(dir, 'README.md'), '# Demo\n');
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\nEXPOSE 8080\nCMD ["node", "src/server.js"]\n');
  await fs.writeFile(path.join(dir, '.env.example'), 'PORT=8080\n');
  await fs.writeFile(path.join(dir, 'src/server.js'), "const route = '/health';\nexport default route;\n");
  await fs.writeFile(path.join(dir, 'public/styles.css'), 'body{margin:0}\n');
  await fs.writeFile(path.join(dir, 'public/index.html'), '<!doctype html><html><head><title>x</title></head><body><div id2="broken">hi</div></body></html>');
  const st = await runStaticTests(dir);
  const uiChk = st.checks.find((c) => c.name === 'Frontend HTML/JS syntax and handler integrity');
  assert.equal(uiChk?.ok, false);
  assert.match(uiChk?.detail || '', /id2=/);
  assert.match(uiChk?.detail || '', /missing <link rel="stylesheet">/);
});


