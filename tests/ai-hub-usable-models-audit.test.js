import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/storage/db.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { isFreeModel, routeCandidates } from '../src/ai/hub/routing/index.js';
import { isOpenRouterFreeModel } from '../src/ai/hub/routing/free-pool.js';

function makeHub(tmpDir) {
  const db = openDb(tmpDir);
  const cfg = { dataDir: tmpDir, ai: { provider: 'openrouter', geminiKey: '', deepseekKey: '' } };
  const hub = new AIProviderHub({ cfg, db, log: { info() {}, warn() {}, error() {} } });
  return { hub, db, cfg };
}

function seedOpenRouterModels() {
  return [
    {
      id: 'mistralai/mistral-small-2603',
      displayName: 'Mistral Small 2603',
      available: true,
      verified: false,
      isFree: false,
      pricing: { prompt: 0.0000002, completion: 0.0000006 },
      contextWindow: 128000,
      capabilities: { chat: { value: true, source: 'api' }, tools: { value: true, source: 'api' } },
    },
    {
      id: 'qwen/qwen2.5-vl-72b-instruct',
      displayName: 'Qwen 2.5 VL 72B',
      available: true,
      verified: false,
      isFree: false,
      pricing: { prompt: 0.0000004, completion: 0.0000008 },
      contextWindow: 32768,
      capabilities: { chat: { value: true, source: 'api' }, tools: { value: true, source: 'api' } },
    },
    {
      id: 'openrouter/free',
      displayName: 'OpenRouter Free Router',
      available: true,
      verified: false,
      isFree: true,
      pricing: { prompt: 0, completion: 0 },
      contextWindow: 200000,
      capabilities: { chat: { value: true, source: 'api' }, tools: { value: true, source: 'api' } },
    },
    {
      id: 'google/gemma-4-31b-it:free',
      displayName: 'Gemma 4 31B Free',
      available: true,
      verified: false,
      isFree: true,
      pricing: { prompt: 0, completion: 0 },
      contextWindow: 131072,
      capabilities: { chat: { value: true, source: 'api' }, tools: { value: true, source: 'api' } },
    },
    {
      id: 'liquid/lfm-3-1.7b:free',
      displayName: 'LFM 3 1.7B Free',
      available: true,
      verified: false,
      isFree: true,
      pricing: { prompt: 0, completion: 0 },
      contextWindow: 32768,
      capabilities: { chat: { value: true, source: 'api' }, tools: { value: true, source: 'api' } },
    },
    {
      id: 'zero/priced-no-suffix',
      displayName: 'Zero Priced Model',
      available: true,
      verified: false,
      isFree: true,
      pricing: { prompt: 0, completion: 0 },
      contextWindow: 65536,
      capabilities: { chat: { value: true, source: 'api' }, tools: { value: true, source: 'api' } },
    },
    {
      id: '~z-ai/glm-latest:free',
      displayName: 'GLM Latest Alias Free',
      available: true,
      verified: false,
      isFree: true,
      pricing: { prompt: 0, completion: 0 },
      contextWindow: 128000,
      capabilities: { chat: { value: true, source: 'api' }, tools: { value: true, source: 'api' } },
    },
  ];
}

test('free-pool never classifies paid OpenRouter models as free via connection-level FREE TIER', () => {
  assert.equal(isOpenRouterFreeModel({ id: 'qwen/qwen2.5-vl-72b-instruct', pricingTiers: 'FREE TIER' }), false);
  assert.equal(isFreeModel({ id: 'qwen/qwen2.5-vl-72b-instruct', pricingTiers: 'FREE TIER' }, 'openrouter'), false);
  assert.equal(isFreeModel({ id: 'mistralai/mistral-small-2603', isFree: false, pricingTiers: 'FREE TIER' }, 'openrouter'), false);
  assert.equal(isFreeModel({ id: 'openrouter/free', pricingTiers: 'PAID' }, 'openrouter'), true);
  assert.equal(isFreeModel({ id: 'zero/priced-no-suffix', pricing: { prompt: 0, completion: 0 } }, 'openrouter'), true);
});

test('candidates(), routeCandidates(), and publicState() preserve isFree/pricing/contextWindow and prioritize free models on OpenRouter', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-audit-1-'));
  try {
    const { hub } = makeHub(tmpDir);
    hub.upsertConnection({
      id: 'openrouter-test',
      provider: 'openrouter',
      apiKey: 'sk-or-v1-test-key-1234567890',
      status: 'READY',
      healthState: 'CONNECTED',
      models: seedOpenRouterModels(),
    });
    hub.setRouting({ routingMode: 'AUTO', preferredProvider: 'openrouter', freeOnly: false });

    const pub = hub.publicState();
    const pubFree = pub.availableModels.find((m) => m.model === 'zero/priced-no-suffix');
    const pubPaid = pub.availableModels.find((m) => m.model === 'mistralai/mistral-small-2603');
    assert.equal(pubFree?.isFree, true);
    assert.equal(pubFree?.contextWindow, 65536);
    assert.equal(pubPaid?.isFree, false);
    assert.equal(pubPaid?.pricing?.prompt, 0.0000002);

    const connPubFree = pub.connections[0].models.find((m) => m.id === 'zero/priced-no-suffix');
    assert.equal(connPubFree?.isFree, true);
    assert.equal(connPubFree?.available, true);

    const cands = hub.candidates('TEMPLATE_SELECTION', '', { includeFallbacks: true });
    const candPaid = cands.find((c) => c.model === 'mistralai/mistral-small-2603');
    const candFree = cands.find((c) => c.model === 'openrouter/free');
    assert.equal(candPaid?.isFree, false);
    assert.equal(candPaid?.isPaid, true);
    assert.equal(candFree?.isFree, true);
    assert.equal(candFree?.isPaid, false);

    const routed = routeCandidates(cands, { strategy: 'auto', preferredProvider: 'openrouter', task: 'TEMPLATE_SELECTION' });
    assert.equal(routed[0].isFree, true, `expected free model first, got ${routed[0].model}`);
    const freePoolModels = routed.filter((r) => r.pool === 'free_pool').map((r) => r.model);
    assert.ok(!freePoolModels.includes('mistralai/mistral-small-2603'), 'paid model must never enter free_pool');
    assert.ok(!freePoolModels.includes('qwen/qwen2.5-vl-72b-instruct'), 'paid Qwen must never enter free_pool');
    assert.ok(freePoolModels.includes('openrouter/free'), 'openrouter/free must be in free_pool');
    assert.ok(freePoolModels.includes('zero/priced-no-suffix'), '0/0 priced model must be in free_pool');
    assert.notEqual(routed[0].model, '~z-ai/glm-latest:free', 'experimental ~ alias must be demoted');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('single-model HTTP 403 PERMISSION_DENIED does NOT poison-pill OpenRouter connection or revoke key, and fails over cleanly to free model', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-audit-2-'));
  try {
    const { hub } = makeHub(tmpDir);
    hub.upsertConnection({
      id: 'openrouter-403',
      provider: 'openrouter',
      apiKey: 'sk-or-v1-test-key-403',
      status: 'READY',
      healthState: 'CONNECTED',
      models: seedOpenRouterModels(),
    });
    hub.setRouting({ routingMode: 'AUTO', preferredProvider: 'openrouter', freeOnly: false });

    const calls = [];
    hub.adapter = (conn) => ({
      complete: async ({ model }) => {
        calls.push(model);
        if (model === 'mistralai/mistral-small-2603' || model === 'qwen/qwen2.5-vl-72b-instruct' || model === 'openrouter/free') {
          throw Object.assign(new Error('HTTP 403 Forbidden: This credential cannot use that model.'), {
            status: 403,
            classify: { code: 'PERMISSION_DENIED', user: 'This credential cannot use that model.' },
          });
        }
        return { text: 'OK_FROM_FREE', provider: conn.provider, model, durationMs: 50, tokens: 12 };
      },
    });

    const res = await hub.execute({ task: 'TEMPLATE_SELECTION', prompt: 'Pick template' });
    assert.equal(res.text, 'OK_FROM_FREE');
    assert.notEqual(res.model, 'mistralai/mistral-small-2603');

    const conn = hub.state().connections[0];
    assert.notEqual(conn.healthState, 'AUTH_ERROR', 'connection must stay healthy after single-model 403 failover');
    assert.equal(conn.status, 'VERIFIED');
    assert.equal(conn.keys[0].revoked, false, 'key must never be revoked by 403');
    assert.equal(conn.keys[0].fail401Count, 0, 'fail401Count must not increment on 403');

    const pub = hub.publicState();
    assert.ok(pub.availableModels.length >= 4, 'usable models must stay visible in publicState');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('execute() with OpenRouter in AUTO mode calls free model ahead of paid model', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-audit-3-'));
  try {
    const { hub } = makeHub(tmpDir);
    hub.upsertConnection({
      id: 'openrouter-free-first',
      provider: 'openrouter',
      apiKey: 'sk-or-v1-test-key-free-first',
      status: 'READY',
      healthState: 'CONNECTED',
      models: seedOpenRouterModels(),
    });
    hub.setRouting({ routingMode: 'AUTO', preferredProvider: 'openrouter', freeOnly: false });

    const calls = [];
    hub.adapter = (conn) => ({
      complete: async ({ model }) => {
        calls.push(model);
        return { text: `hi from ${model}`, provider: conn.provider, model, durationMs: 40, tokens: 10 };
      },
    });

    const res = await hub.execute({ task: 'TEMPLATE_SELECTION', prompt: 'Pick template' });
    assert.equal(calls.length, 1);
    const chosen = seedOpenRouterModels().find((m) => m.id === res.model);
    assert.equal(chosen?.isFree, true, `execute() should choose a free model first, got ${res.model}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('execute() reports AI_AUTH instead of bogus AI_WEAK_MODEL_BLOCKED when all keyed connections are AUTH_ERROR', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-audit-4-'));
  try {
    const { hub } = makeHub(tmpDir);
    hub.upsertConnection({
      id: 'openrouter-auth-err',
      provider: 'openrouter',
      apiKey: 'sk-or-v1-bad-key',
      status: 'READY',
      healthState: 'AUTH_ERROR',
      models: seedOpenRouterModels(),
    });
    await assert.rejects(
      () => hub.execute({ task: 'PANEL_PLANNING', prompt: 'Plan app' }),
      (err) => err?.code === 'AI_AUTH',
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('testConnection() on OpenRouter probes free models first so free accounts verify cleanly even when paid models return 403/402', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-audit-5-'));
  try {
    const { hub } = makeHub(tmpDir);
    const probed = [];
    hub.adapter = () => ({
      listModels: async () => seedOpenRouterModels(),
      complete: async ({ model }) => {
        probed.push(model);
        const row = seedOpenRouterModels().find((m) => m.id === model);
        if (!row?.isFree) {
          throw Object.assign(new Error('HTTP 402 Payment Required'), {
            status: 402,
            classify: { code: 'QUOTA_EXHAUSTED', user: 'Insufficient balance' },
          });
        }
        return { text: 'OK', model, provider: 'openrouter', durationMs: 30, tokens: 5 };
      },
    });

    const result = await hub.testConnection({ provider: 'openrouter', apiKey: 'sk-or-v1-free-only-key' });
    assert.equal(result.ok, true);
    assert.equal(result.healthState, 'HEALTHY');
    assert.ok(result.verifiedModels.length >= 1, 'should verify at least one free model');
    assert.equal(probed[0], 'openrouter/free', `first probed model should be openrouter/free, got ${probed[0]}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('markError() never revokes key on PERMISSION_DENIED and keeps multi-model connections DEGRADED instead of AUTH_ERROR', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-hub-audit-6-'));
  try {
    const { hub } = makeHub(tmpDir);
    hub.upsertConnection({
      id: 'or-perm',
      provider: 'openrouter',
      apiKey: 'sk-or-v1-perm-test',
      status: 'READY',
      healthState: 'CONNECTED',
      models: seedOpenRouterModels(),
    });
    hub.markError('or-perm', 'Permission denied', 'ERROR', 'PERMISSION_DENIED');
    hub.markError('or-perm', 'Permission denied again', 'ERROR', 'PERMISSION_DENIED');
    const c = hub.state().connections[0];
    assert.equal(c.healthState, 'DEGRADED');
    assert.equal(c.keys[0].fail401Count, 0);
    assert.equal(c.keys[0].revoked, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
