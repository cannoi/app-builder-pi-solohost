import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';

import { AIProviderHub } from '../src/ai/hub/hub.js';
import { FULL_PROVIDER_CATALOG, catalogEntry } from '../src/ai/hub/catalog.js';
import { resolveToolSupportMeta, mergeModelsWithSeed } from '../src/ai/hub/registry.js';
import { mapBillingCategory } from '../src/ai/hub/health-status.js';

function makeTempHub() {
  const store = new Map();
  const db = {
    setting(k, def = null) { return store.has(k) ? structuredClone(store.get(k)) : def; },
    setSetting(k, v) { store.set(k, structuredClone(v)); },
    all() { return []; },
  };
  const dir = path.join(os.tmpdir(), `paf-p2-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info() {}, warn() {}, error() {} } });
  return { hub, dir };
}

test('Phase 2: catalog drops fallbackModels:[auto], deduplicates IDs, and attaches billing/apiCompat/tool status', () => {
  assert.deepEqual(catalogEntry('ollama').fallbackModels || [], []);
  assert.deepEqual(catalogEntry('custom').fallbackModels || [], []);
  const ids = FULL_PROVIDER_CATALOG.map((p) => p.id);
  assert.equal(ids.length, new Set(ids).size, 'Catalog must not contain duplicate provider IDs');
  assert.equal(catalogEntry('gemini').apiCompat, 'gemini-native');
  assert.equal(catalogEntry('anthropic').apiCompat, 'anthropic-native');
  assert.equal(catalogEntry('groq').apiCompat, 'openai-compat');
  assert.equal(catalogEntry('ollama').billing, 'local');
  assert.equal(catalogEntry('openai').billing, 'paid');
  assert.equal(mapBillingCategory('FREE FOREVER'), 'free');
  assert.equal(mapBillingCategory('FREE TIER'), 'free-quota');
  assert.equal(mapBillingCategory('TRIAL'), 'trial');
  assert.equal(mapBillingCategory('PAID'), 'paid');
  assert.equal(mapBillingCategory('LOCAL AI'), 'local');
});

test('Phase 2: resolveToolSupportMeta distinguishes verified vs inferred vs unsupported vs unknown honestly', () => {
  assert.equal(resolveToolSupportMeta('gemini-2.5-flash', { provider: 'gemini' }).toolSupport, 'inferred');
  assert.equal(resolveToolSupportMeta('gemini-2.5-flash', { provider: 'gemini', probed: { tools: true, testedAt: '2026-12-27T00:00:00Z' } }).toolSupport, 'verified');
  assert.equal(resolveToolSupportMeta('custom-model', { provider: 'openrouter', rawMeta: { supported_parameters: ['tools'] } }).toolSupport, 'verified');
  assert.equal(resolveToolSupportMeta('deepseek-r1', { provider: 'deepseek' }).toolSupport, 'unsupported');
  assert.equal(resolveToolSupportMeta('some-brand-new-model', { provider: 'custom' }).toolSupport, 'unknown');
  assert.equal(resolveToolSupportMeta('openai-fast', { provider: 'pollinations' }).toolSupport, 'unsupported');

  const merged = mergeModelsWithSeed('gemini', [{ id: 'gemini-2.5-flash', contextWindow: 1048576 }], []);
  assert.equal(merged.models[0].toolSupport, 'inferred');
  assert.equal(merged.models[0].contextWindow, 1048576);
});

test('Phase 2: aiUsageLevel free/paid maps safely without cross-provider paid fallback', async () => {
  const { hub, dir } = makeTempHub();
  try {
    hub.upsertConnection({
      id: 'gm-free',
      provider: 'gemini',
      apiKey: 'AIzaFreeKey',
      pricingTier: 'FREE TIER',
      status: 'VERIFIED',
      models: [{ id: 'gemini-2.5-flash', verified: true }, { id: 'gemini-2.5-pro', verified: true }],
    });
    hub.upsertConnection({
      id: 'ds-paid',
      provider: 'deepseek',
      apiKey: 'sk-paid-key',
      pricingTier: 'PAID',
      status: 'VERIFIED',
      models: [{ id: 'deepseek-chat', verified: true }],
    });

    hub.setRouting({ aiUsageLevel: 'free' });
    let pub = hub.publicState();
    assert.equal(pub.aiUsageLevel, 'free');
    assert.equal(pub.freeOnly, true);
    assert.equal(pub.allowPaidFallback, false);
    assert.equal(pub.autoTier, 'medium');
    assert.ok(hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true }).every((c) => c.conn.provider !== 'deepseek'));

    hub.setRouting({ aiUsageLevel: 'paid', preferredProvider: 'deepseek' });
    pub = hub.publicState();
    assert.equal(pub.aiUsageLevel, 'paid');
    assert.equal(pub.freeOnly, false);
    assert.equal(pub.allowPaidFallback, false);
    assert.equal(pub.autoTier, 'max');
    const cands = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true });
    assert.deepEqual(cands.map((c) => c.ref), ['deepseek:deepseek-chat']);

    const gmConn = pub.connections.find((c) => c.provider === 'gemini');
    assert.ok(gmConn.bestToolModel);
    assert.equal(gmConn.toolCallingStatus, 'inferred');
    assert.equal(gmConn.billing, 'free-quota');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('Phase 2: fullCatalog filters (cloud/free-tier/paid/local/openai-compat/createOnly) and connectionStatus', async () => {
  const { hub, dir } = makeTempHub();
  try {
    hub.upsertConnection({
      id: 'gm',
      provider: 'gemini',
      apiKey: 'AIzaTestKey',
      status: 'VERIFIED',
      models: [{ id: 'gemini-2.5-flash', verified: true }],
    });
    hub.upsertConnection({
      id: 'oa',
      provider: 'openai',
      apiKey: 'sk-bad',
      status: 'INVALID',
      models: [],
    });

    const all = hub.fullCatalog();
    assert.equal(all.total, 92);
    assert.equal(all.providers.find((p) => p.id === 'gemini').connectionStatus, 'connected');
    assert.equal(all.providers.find((p) => p.id === 'openai').connectionStatus, 'unavailable');
    assert.equal(all.providers.find((p) => p.id === 'groq').connectionStatus, 'not_connected');

    assert.ok(hub.fullCatalog({ filter: 'local' }).providers.every((p) => p.billing === 'local' || p.id === 'ollama'));
    assert.ok(hub.fullCatalog({ filter: 'paid' }).providers.every((p) => p.billing === 'paid'));
    assert.ok(hub.fullCatalog({ filter: 'free-tier' }).providers.every((p) => ['free', 'free-quota', 'trial'].includes(p.billing)));
    assert.ok(hub.fullCatalog({ filter: 'cloud' }).providers.every((p) => p.id !== 'ollama' && p.billing !== 'local'));
    assert.ok(hub.fullCatalog({ filter: 'openai-compat' }).providers.every((p) => p.apiCompat === 'openai-compat'));
    assert.ok(hub.fullCatalog({ createOnly: true }).providers.every((p) => p.supportsToolCalling !== 'unsupported'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
