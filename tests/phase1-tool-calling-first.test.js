import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { agentMode, shouldRunToolFirstForCreate, shouldRunJsonPipelineFirst, shouldRunJsonFirstForMaintenance } from '../src/agent/agent-mode.js';
import { runAgentCreate } from '../src/agent/agent-create.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';
import { FULL_PROVIDER_CATALOG, PROVIDER_CATALOG, SEED_MODELS, BEST_PICKS, ENDED_PROVIDER_IDS } from '../src/ai/hub/catalog.js';

function makeTempHub() {
  const store = new Map();
  const db = {
    setting(k, def = null) { return store.has(k) ? structuredClone(store.get(k)) : def; },
    setSetting(k, v) { store.set(k, structuredClone(v)); },
    all() { return []; },
  };
  const dir = path.join(os.tmpdir(), `paf-p1-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const hub = new AIProviderHub({ cfg: { dataDir: dir, ai: {} }, db, log: { info() {}, warn() {}, error() {} } });
  return { hub, dir };
}

test('Phase 1: catalog exposes active built-in providers cleanly', { skip: SEED_MODELS.length === 0 ? 'external seed JSON not bundled in this repo' : false }, () => {
  assert.ok(FULL_PROVIDER_CATALOG.length >= 92, `Expected at least 92 catalog entries, got ${FULL_PROVIDER_CATALOG.length}`);
  assert.equal(PROVIDER_CATALOG.length, 20);
  assert.equal(SEED_MODELS.length, 442);
  assert.equal(BEST_PICKS.length, 9);
  assert.ok(ENDED_PROVIDER_IDS instanceof Set);
});

test('Phase 1: CREATE defaults to Native Tool-calling First while IMPROVE/UPGRADE/FIX keep maintenance helpers', () => {
  const flags = agentMode({});
  assert.equal(shouldRunToolFirstForCreate(flags), true);
  assert.equal(shouldRunJsonPipelineFirst(flags), false);
  assert.equal(shouldRunJsonFirstForMaintenance(flags), true);
  assert.equal(flags.allowFallbackPipeline, false);
});

test('Phase 1: runAgentCreate refuses silent JSON/file-block fallback by default and suggests compatible options', async () => {
  const dest = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-p1-notools-'));
  try {
    let calls = 0;
    const ai = {
      hub: {
        publicState: () => ({
          availableModels: [
            { ref: 'gemini:gemini-2.5-flash', supportsTools: true, available: true },
            { ref: 'mock:text-only', supportsTools: false, available: true },
          ],
        }),
      },
      async complete({ requireTools }) {
        calls += 1;
        assert.equal(requireTools, true, 'Default CREATE must never downgrade to requireTools=false file-block fallback');
        return {
          provider: 'mock',
          model: 'text-only',
          text: 'Plain text without tool calls',
          toolCalls: [],
        };
      },
    };
    let caught = null;
    try {
      await runAgentCreate({
        ai,
        project: { id: 'p1', name: 'Test App', slug: 'test-app', idea: 'Simple todo app' },
        plan: { name: 'Test App', screens: [] },
        dest,
      });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, 'Expected MODEL_TOOL_CALLING_UNSUPPORTED error');
    assert.equal(caught.code, 'MODEL_TOOL_CALLING_UNSUPPORTED');
    assert.equal(caught.noFallback, true);
    assert.ok(Array.isArray(caught.compatibleSuggestions) && caught.compatibleSuggestions.includes('gemini:gemini-2.5-flash'));
    assert.ok(!caught.compatibleSuggestions.includes('mock:text-only'));
    assert.ok(calls >= 2 && calls <= 6, `Expected bounded native tool attempts without fallback, got ${calls}`);
  } finally {
    await fs.rm(dest, { recursive: true, force: true });
  }
});

test('Phase 1: AIProviderHub defaults lock allowPaidFallback=false and strictProvider=true', async () => {
  const { hub, dir } = makeTempHub();
  try {
    const pub = hub.publicState();
    assert.equal(pub.allowPaidFallback, false);
    assert.equal(pub.strictProvider, true);

    hub.upsertConnection({
      id: 'gm',
      provider: 'gemini',
      apiKey: 'AIzaFreeTestKey000',
      pricingTier: 'FREE TIER',
      models: [
        { id: 'gemini-2.5-flash', verified: true },
        { id: 'gemini-2.5-pro', verified: true },
      ],
    });
    hub.upsertConnection({
      id: 'ds',
      provider: 'deepseek',
      apiKey: 'sk-paid-test-000',
      pricingTier: 'PAID',
      models: [{ id: 'deepseek-chat', verified: true }],
    });

    // Strict provider keeps rotation strictly inside gemini even when gemini fails with 429.
    hub.setRouting({ preferredProvider: 'gemini' });
    const cands = hub.candidates('AGENT_CREATE', '', { includeFallbacks: true, requireTools: true });
    assert.ok(cands.length >= 1);
    assert.ok(cands.every((c) => c.conn.provider === 'gemini'), `strictProvider must exclude deepseek, got ${cands.map((c) => c.ref).join(',')}`);

    const called = [];
    hub.adapter = (conn) => ({
      async complete({ model }) {
        called.push(`${conn.provider}:${model}`);
        throw Object.assign(new Error('HTTP 429 rate limit'), { status: 429 });
      },
    });
    await assert.rejects(() => hub.execute({ task: 'AGENT_CREATE', prompt: 'build' }));
    assert.ok(called.length >= 1);
    assert.ok(called.every((ref) => ref.startsWith('gemini:')), `Must never cross-switch to deepseek, got ${called.join(',')}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
