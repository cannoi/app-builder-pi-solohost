import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { modelTier, BUDGET_MODE_NOTICE_VI } from '../src/ai/hub/model-strength.js';

function makeHub() {
  const store = new Map();
  const db = {
    setting(k, def = null) { return store.has(k) ? structuredClone(store.get(k)) : def; },
    setSetting(k, v) { store.set(k, structuredClone(v)); },
    all() { return []; },
  };
  const dir = path.join(os.tmpdir(), `paf-hub-routing-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info() {}, warn() {}, error() {} } });
  hub.setRouting({ autoTier: 'max' });
  return { dir, hub };
}

test('modelTier classifies S/A/B/C accurately', () => {
  assert.equal(modelTier('claude-sonnet-4-20250514'), 'S');
  assert.equal(modelTier('gpt-5'), 'S');
  assert.equal(modelTier('gemini-2.5-pro'), 'S');
  assert.equal(modelTier('deepseek-chat'), 'S');
  assert.equal(modelTier('grok-4'), 'S');
  assert.equal(modelTier('kimi-k2'), 'S');
  assert.equal(modelTier('glm-4.6'), 'S');
  assert.equal(modelTier('gemini-2.5-flash'), 'A');
  assert.equal(modelTier('gpt-4.1'), 'A');
  assert.equal(modelTier('gpt-oss-120b'), 'A');
  assert.equal(modelTier('llama-3.3-70b-versatile'), 'A');
  assert.equal(modelTier('mistral-large-latest'), 'A');
  assert.equal(modelTier('gpt-4o-mini'), 'B');
  assert.equal(modelTier('mistral-small-latest'), 'B');
  assert.equal(modelTier('claude-3-5-haiku-20241022'), 'B');
  assert.equal(modelTier('gemini-2.5-flash-lite'), 'C');
  assert.equal(modelTier('command-a-reasoning'), 'C');
});

test('Combo 1: Free Gemini orders S -> A -> B and hard-blocks weak flash-lite on unlocked AGENT_CREATE', () => {
  const { hub, dir } = makeHub();
  try {
    hub.upsertConnection({
      id: 'gm-free',
      provider: 'gemini',
      apiKey: 'AIzaFreeKey1234567890',
      pricingTier: 'FREE TIER',
      models: [
        { id: 'gemini-2.5-flash-lite', verified: true },
        { id: 'gemini-2.0-flash', verified: false },
        { id: 'gemini-2.5-flash', verified: false },
        { id: 'gemini-2.5-pro', verified: false },
      ],
    });
    const order = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true }).map((c) => c.model);
    assert.deepEqual(order, ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.0-flash']);
    assert.ok(!order.includes('gemini-2.5-flash-lite'), 'weak flash-lite must be hard-blocked on unlocked AGENT_CREATE');
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Combo 2: Paid Gemini with weak pinned model uses strong model unless lockPreferredModel is enabled', () => {
  const { hub, dir } = makeHub();
  try {
    hub.upsertConnection({
      id: 'gm-paid',
      provider: 'gemini',
      apiKey: 'AIzaPaidKey1234567890',
      pricingTier: 'PAID',
      models: [
        { id: 'gemini-2.5-flash-lite', verified: true },
        { id: 'gemini-2.5-flash', verified: true },
        { id: 'gemini-2.5-pro', verified: false },
      ],
    });
    hub.setRouting({ preferredProvider: 'gemini', preferredModels: ['gemini:gemini-2.5-flash-lite'] });
    const autoOrder = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true }).map((c) => c.model);
    assert.equal(autoOrder[0], 'gemini-2.5-pro', `expected S-tier override when gap >= 2 tiers, got ${autoOrder[0]}`);

    hub.setRouting({ lockPreferredModel: true });
    const lockedOrder = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true }).map((c) => c.model);
    assert.equal(lockedOrder[0], 'gemini-2.5-flash-lite', 'when locked, respect user pinned model');
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Combo 3: Mixed Gemini-free + DeepSeek-paid + Groq + Cohere picks S/A and respects freeOnly toggle', () => {
  const { hub, dir } = makeHub();
  try {
    hub.upsertConnection({
      id: 'gm-free',
      provider: 'gemini',
      apiKey: 'AIzaFreeKey1234567890',
      pricingTier: 'FREE TIER',
      models: [{ id: 'gemini-2.5-flash', verified: true }, { id: 'gemini-2.5-flash-lite', verified: true }],
    });
    hub.upsertConnection({
      id: 'ds-paid',
      provider: 'deepseek',
      apiKey: 'sk-deepseek-paid-000',
      pricingTier: 'PAID',
      models: [{ id: 'deepseek-chat', verified: true }],
    });
    hub.upsertConnection({
      id: 'groq-free',
      provider: 'groq',
      apiKey: 'gsk_groq_000',
      pricingTier: 'FREE TIER',
      models: [{ id: 'llama-3.3-70b-versatile', verified: true }],
    });
    hub.upsertConnection({
      id: 'cohere-free',
      provider: 'cohere',
      apiKey: 'cohere_000',
      pricingTier: 'FREE TIER',
      models: [{ id: 'command-a-reasoning', verified: true }],
    });

    const defaultOrder = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true }).map((c) => c.ref);
    assert.equal(defaultOrder[0], 'deepseek:deepseek-chat', `paid user-entered S-tier key should win by default, got ${defaultOrder[0]}`);
    assert.ok(!defaultOrder.includes('cohere:command-a-reasoning'), 'command-a-reasoning must be hard-blocked on unlocked AGENT_CREATE');
    assert.ok(!defaultOrder.includes('gemini:gemini-2.5-flash-lite'), 'flash-lite must be hard-blocked on unlocked AGENT_CREATE');

    hub.setRouting({ freeOnly: true });
    const freeOrder = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true }).map((c) => c.ref);
    assert.ok(!freeOrder.some((r) => r.startsWith('deepseek:')), 'freeOnly must exclude paid connection');
    assert.ok(freeOrder[0].startsWith('gemini:') || freeOrder[0].startsWith('groq:'), 'top free candidate should be A-tier');
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('Combo 4: S-tier model out of quota cools down ONLY that model while A-tier same provider stays usable', () => {
  const { hub, dir } = makeHub();
  try {
    hub.upsertConnection({
      id: 'gm-1',
      provider: 'gemini',
      apiKey: 'AIzaQuotaKey1234567890',
      pricingTier: 'FREE TIER',
      models: [
        { id: 'gemini-2.5-pro', verified: true },
        { id: 'gemini-2.5-flash', verified: true },
        { id: 'gemini-2.5-flash-lite', verified: true },
      ],
    });
    hub.markModelQuotaCooldown('gm-1', 'gemini-2.5-pro', 60_000, 'rate_limit');
    const cands = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true }).map((c) => c.model);
    assert.ok(!cands.includes('gemini-2.5-pro'), 'cooled-down S-tier model should be skipped');
    assert.equal(cands[0], 'gemini-2.5-flash', 'A-tier model on same provider must still be used');
  } finally {
    fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
