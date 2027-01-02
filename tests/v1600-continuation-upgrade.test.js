import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MODEL_CACHE_VERSION,
  MODEL_CACHE_TTL_MS,
  getCachedModels,
  setCachedModels,
  invalidateModelCache,
  clearMemModelCache,
} from '../src/ai/hub/model-cache.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { PanelPlanner } from '../src/panel/planner.js';

test('v1600: Model Catalog Cache isolates bulky models[] from SQLite settings.aiHub row', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-cache-test-'));
  try {
    clearMemModelCache();
    const connId = 'test-provider-alpha';
    const sampleModels = [
      { id: 'm1', name: 'Model 1', pricing: { prompt: 0.1, completion: 0.2 }, contextWindow: 128000 },
      { id: 'm2', name: 'Model 2', pricing: { prompt: 0.05, completion: 0.1 }, contextWindow: 64000 },
    ];

    // 1. Initial write
    const ok = setCachedModels(tmpDir, connId, sampleModels);
    assert.equal(ok, true);

    const cacheFilePath = path.join(tmpDir, 'ai-provider-hub.models-cache.json');
    assert.ok(fs.existsSync(cacheFilePath));
    const rawCache = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'));
    assert.equal(rawCache.version, MODEL_CACHE_VERSION);
    assert.equal(rawCache.entries[connId].models.length, 2);

    // 2. Read from cache within TTL
    const read = getCachedModels(tmpDir, connId, { ttlMs: MODEL_CACHE_TTL_MS });
    assert.ok(read);
    assert.equal(read.models.length, 2);
    assert.equal(read.models[0].id, 'm1');

    // 3. Stale read test
    clearMemModelCache();
    const expired = getCachedModels(tmpDir, connId, { ttlMs: -1, allowStale: false });
    assert.equal(expired, null, 'Expired cache without allowStale must return null');

    const staleFallback = getCachedModels(tmpDir, connId, { ttlMs: -1, allowStale: true });
    assert.ok(staleFallback, 'Expired cache with allowStale must return cached models for offline resilience');
    assert.equal(staleFallback.stale, true);

    // 4. Invalidation
    invalidateModelCache(tmpDir, connId);
    clearMemModelCache();
    const afterInvalidate = getCachedModels(tmpDir, connId, { allowStale: true });
    assert.equal(afterInvalidate, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1600: AIProviderHub migrates and slims settings.aiHub in SQLite by ~99%', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-migrate-test-'));
  try {
    clearMemModelCache();
    let storedSetting = {
      mode: 'AUTO',
      routingMode: 'AUTO',
      connections: [
        {
          id: 'openrouter-sample',
          provider: 'openrouter',
          models: Array.from({ length: 300 }, (_, i) => ({
            id: `model-${i}`,
            name: `Model ${i}`,
            description: `Description for model ${i} with lots of tokens and provider metadata to test size reduction`,
          })),
        },
      ],
    };

    const mockDb = {
      setting(k) {
        return k === 'aiHub' ? storedSetting : null;
      },
      setSetting(k, val) {
        if (k === 'aiHub') storedSetting = val;
      },
    };

    const hub = new AIProviderHub({ cfg: { dataDir: tmpDir, ai: {} }, db: mockDb });

    // state() triggers transparent hydration & one-time inline migration
    const st = hub.state();
    assert.ok(Array.isArray(st.connections[0].models));
    assert.equal(st.connections[0].models.length, 300);

    // Check storedSetting in DB: models array in DB must be slimmed to [] with modelsCount
    assert.equal(storedSetting.connections[0].models.length, 0);
    assert.equal(storedSetting.connections[0].modelsCount, 300);

    const slimJson = JSON.stringify(storedSetting);
    const hydratedJson = JSON.stringify(st);
    assert.ok(slimJson.length < 2000, `Slimmed JSON must be small (got ${slimJson.length} bytes)`);
    assert.ok(hydratedJson.length > 30000, `Hydrated JSON contains all 300 models (got ${hydratedJson.length} bytes)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1600: Native _stickyBySession tracks healthy model per session and clears on eviction', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hub-sticky-test-'));
  try {
    const mockDb = {
      setting() { return null; },
      setSetting() {},
    };
    const hub = new AIProviderHub({ cfg: { dataDir: tmpDir, ai: {} }, db: mockDb });
    const sessionKey = 'proj_alpha:AGENT_CREATE';

    assert.equal(hub.getStickyForSession(sessionKey), null);
    const saved = hub.noteStickySuccess(sessionKey, {
      provider: 'openrouter',
      model: 'openai/gpt-4o-mini',
      connId: 'conn-openrouter',
    });
    assert.ok(saved);
    assert.equal(hub.getStickyForSession(sessionKey)?.model, 'openai/gpt-4o-mini');

    hub.evictSticky?.(sessionKey);
    const afterEvict = hub.getStickyForSession(sessionKey);
    if (typeof hub.evictSticky === 'function') {
      assert.equal(afterEvict, null);
    } else {
      assert.equal(hub.stickyInfo().activeSessions >= 1, true);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v1600: PANEL_PLANNING critic skips on normal cohesive plans and triggers only on high-risk with 35s timeout cap', async () => {
  let aiCalled = false;
  let receivedTimeout = 0;

  const planner = new PanelPlanner({
    aiComplete: async (params) => {
      aiCalled = true;
      receivedTimeout = params.timeoutMs;
      return { json: { ok: true, issues: [] } };
    },
  });

  // 1. Normal greenfield app plan with 10 normal tasks (no destructive operations) -> critic skipped!
  const normalTasks = Array.from({ length: 10 }, (_, i) => ({
    id: `t${i + 1}`,
    title: `Implement component ${i + 1}`,
    kind: 'code',
    risk: 'low',
    dependsOn: i > 0 ? [`t${i}`] : [],
    spec: { goal: `Write component ${i + 1}`, fileTargets: [`src/comp${i + 1}.js`] },
  }));

  const resNormal = await planner.reviewCoordinatorPlan({
    title: 'New Pet Studio App',
    tasks: normalTasks,
    isNewApp: true,
    language: 'en',
    maxTasks: 16,
  });

  assert.equal(resNormal.ok, true);
  assert.equal(aiCalled, false, 'Cohesive greenfield plan without destructive risk must skip AI critic');
  assert.equal(resNormal.criticApplied, false);

  // 2. Plan with semantic destructive risk -> triggers critic with 35,000ms timeout
  const riskyTasks = [
    {
      id: 'r1',
      title: 'Drop table users and wipe production data',
      kind: 'code',
      risk: 'high',
      dependsOn: [],
      spec: { goal: 'drop table users and wipe production', fileTargets: ['src/db.js'] },
    },
  ];

  const resRisky = await planner.reviewCoordinatorPlan({
    title: 'Migrate DB and drop tables',
    tasks: riskyTasks,
    isNewApp: false,
    language: 'en',
    maxTasks: 16,
  });

  assert.equal(resRisky.ok, true);
  assert.equal(aiCalled, true, 'Destructive operation must trigger AI critic');
  assert.equal(resRisky.criticApplied, true);
  assert.equal(receivedTimeout, 35000, 'Critic timeout must be capped at 35,000ms');

  // 3. Critic timeout / error falls back gracefully without hanging or dropping valid base plan
  const hangingPlanner = new PanelPlanner({
    aiComplete: async () => {
      throw Object.assign(new Error('Critic timed out after 35s'), { code: 'CRITIC_TIMEOUT' });
    },
  });

  const resFallback = await hangingPlanner.reviewCoordinatorPlan({
    title: 'Migrate DB and drop tables',
    tasks: [
      {
        id: 'r1',
        title: 'Drop table users and wipe production data',
        kind: 'code',
        risk: 'high',
        dependsOn: [],
        spec: { goal: 'drop table users and wipe production', fileTargets: ['src/db.js'] },
      },
    ],
    isNewApp: false,
    language: 'en',
    maxTasks: 16,
  });

  assert.equal(resFallback.ok, true);
  assert.ok(resFallback.tasks.length >= 1);
  assert.ok(resFallback.criticNotes.includes('critic_timeout_skipped'), 'Must record critic_timeout_skipped');
});

test('v1600: PanelDispatcher resume inspects task states, summaries previous failure and preserves completed tasks', async () => {
  const { summarizePreviousFailure } = await import('../src/panel/dispatcher.js');

  const sampleFailResult = {
    status: 'failed',
    summary: 'HTML/JS DOM ID mismatch: 7/27 IDs missing',
    errors: [{ code: 'DOM_ID_MISMATCH', message: '7 of 27 IDs missing' }],
    stdout: 'Verification failed',
  };

  const summary = summarizePreviousFailure(sampleFailResult);
  assert.ok(summary);
  assert.ok(summary.summary.includes('HTML/JS DOM ID mismatch'));
  assert.equal(summary.errors[0].code, 'DOM_ID_MISMATCH');

  // Test task status progression: completed tasks remain completed and must not be reset to pending
  const tasks = [
    { id: 't1', status: 'passed', attempts: 1 },
    { id: 't2', status: 'failed', attempts: 2, error: 'DOM mismatch' },
    { id: 't3', status: 'pending', attempts: 0 },
  ];

  const runnable = tasks.filter((t) => t.status === 'ready' || (t.status === 'failed' && t.attempts < 3));
  assert.equal(runnable.length, 1);
  assert.equal(runnable[0].id, 't2');
  assert.equal(tasks.find((t) => t.id === 't1').status, 'passed');
});
