import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  FULL_PROVIDER_CATALOG,
  SEED_MODELS,
  CHAT_SEED_MODELS,
  catalogEntry,
  seedModelsForProvider,
  mergeSeedMetadata,
  isLlmChatSeedModel,
} from '../src/ai/hub/catalog.js';
import {
  isChatCapableModelId,
  isNonLlmModelMeta,
  mergeModelsWithSeed,
} from '../src/ai/hub/registry.js';
import {
  isLlmChatModel,
  isFreeModel,
  isExcludedFromDefaultFreePool,
  collectFreePool,
  providerPrivacyMeta,
  GROQ_MAX_SAFE_INPUT_TOKENS,
} from '../src/ai/hub/routing/free-pool.js';
import { classifyCooldown } from '../src/ai/hub/routing/auto-paid.js';
import { AIProviderHub } from '../src/ai/hub/hub.js';

describe('Seed Catalog SSOT, LLM Filtering, Safe Merge & Dynamic Discovery', () => {
  it('enriches all 92+ verified seed providers with tierType, rateLimitHint, trainsOnPrompts, and accurate exclusions', () => {
    assert.ok(FULL_PROVIDER_CATALOG.length >= 92, `expected >= 92 real providers, got ${FULL_PROVIDER_CATALOG.length}`);
    const allowedTierTypes = new Set(['permanent_free', 'trial', 'one_time_credit', 'local', 'limited', 'paid', 'unknown']);
    for (const p of FULL_PROVIDER_CATALOG) {
      assert.ok(allowedTierTypes.has(p.tierType), `${p.id} invalid tierType=${p.tierType}`);
      assert.equal(typeof p.trainsOnPrompts, 'boolean', `${p.id} missing boolean trainsOnPrompts`);
      assert.equal(typeof p.rateLimitHint, 'string', `${p.id} missing string rateLimitHint`);
      assert.equal(typeof p.excludedFromDefaultFreePool, 'boolean', `${p.id} missing excludedFromDefaultFreePool`);
    }

    assert.equal(catalogEntry('siliconflow').tierType, 'one_time_credit');
    assert.equal(catalogEntry('siliconflow').excludedFromDefaultFreePool, true);
    assert.equal(catalogEntry('pollinations-ai').tierType, 'limited');
    assert.equal(catalogEntry('pollinations-ai').excludedFromDefaultFreePool, true);
    assert.equal(catalogEntry('hyperbolic').tierType, 'one_time_credit');
    assert.equal(catalogEntry('hyperbolic').excludedFromDefaultFreePool, true);
    assert.equal(catalogEntry('ollama').tierType, 'local');
    assert.equal(catalogEntry('lmstudio').tierType, 'local');
    assert.equal(catalogEntry('groq').tierType, 'permanent_free');
    assert.equal(catalogEntry('openrouter').tierType, 'permanent_free');
    assert.equal(catalogEntry('cloudflare-workers-ai').tierType, 'permanent_free');
    assert.equal(isExcludedFromDefaultFreePool('siliconflow'), true);
    assert.equal(isExcludedFromDefaultFreePool('baseten'), true);
    assert.equal(isExcludedFromDefaultFreePool('github-models'), true);

    const meta = providerPrivacyMeta('hyperbolic');
    assert.equal(meta.tierType, 'one_time_credit');
    assert.equal(meta.excludedFromDefaultFreePool, true);
    assert.ok(meta.rateLimitHint.length > 0);
  });

  it('filters ALL non-LLM models (embedding/image/audio/speech/ocr/moderation/rerank/video/translate/guard) from CHAT_SEED_MODELS and free_pool', () => {
    assert.ok(SEED_MODELS.length > CHAT_SEED_MODELS.length, 'non-LLM models must be stripped from CHAT_SEED_MODELS');
    for (const m of CHAT_SEED_MODELS) {
      assert.equal(isLlmChatSeedModel(m), true, `non-LLM leaked into CHAT_SEED_MODELS: ${m.provider}:${m.id}`);
      assert.equal(isChatCapableModelId(m.id), true, `non-chat id leaked into CHAT_SEED_MODELS: ${m.provider}:${m.id}`);
    }
    assert.equal(seedModelsForProvider('voyage-ai', { llmOnly: true }).length, 0);
    assert.equal(seedModelsForProvider('groq', { llmOnly: true }).every((m) => !/whisper|safeguard/i.test(m.id)), true);

    // Explicit non-LLM models must never pass isFreeModel or collectFreePool
    const nonLlmSamples = [
      { conn: { id: 'cg', provider: 'groq' }, model: 'whisper-large-v3', type: 'transcription', isFree: true },
      { conn: { id: 'cg', provider: 'groq' }, model: 'openai/gpt-oss-safeguard-20b', type: 'moderation', isFree: true },
      { conn: { id: 'cf', provider: 'cloudflare-workers-ai' }, model: '@cf/black-forest-labs/flux-2-dev', type: 'image', isFree: true },
      { conn: { id: 'or', provider: 'openrouter' }, model: 'thinkingmachines/inkling-2-small:free', type: 'video', isFree: true },
      { conn: { id: 'or', provider: 'openrouter' }, model: 'baai/bge-m3:free', type: 'embedding', isFree: true },
      { conn: { id: 'or', provider: 'openrouter' }, model: 'ovh/Qwen3Guard-Gen-8B:free', isFree: true },
      { conn: { id: 'or', provider: 'openrouter' }, model: 'ovh/stable-diffusion-xl-base-v10:free', isFree: true },
      // Trial & one-time credit providers NOT in PROVIDER_DEFINITIONS must also be excluded from default free_pool
      { conn: { id: 'sf', provider: 'siliconflow' }, model: 'Qwen/Qwen2.5-72B-Instruct', isFree: true },
      { conn: { id: 'hy', provider: 'hyperbolic' }, model: 'meta-llama/Llama-3.3-70B-Instruct', isFree: true },
      { conn: { id: 'bt', provider: 'baseten' }, model: 'deepseek-ai/DeepSeek-V3', isFree: true },
      // Valid LLM permanent_free & local controls
      { conn: { id: 'or', provider: 'openrouter' }, model: 'google/gemma-4-31b-it:free', contextWindow: 65536, isFree: true },
      { conn: { id: 'cg', provider: 'groq' }, model: 'llama-3.3-70b-versatile', contextWindow: 32768, isFree: true },
      { conn: { id: 'ol', provider: 'ollama' }, model: 'qwen2.5-coder:7b', contextWindow: 32768, local: true, source: 'local' },
    ];

    for (const bad of nonLlmSamples.slice(0, 7)) {
      assert.equal(isLlmChatModel({ id: bad.model, type: bad.type }), false, `${bad.model} must fail isLlmChatModel`);
      assert.equal(isFreeModel({ id: bad.model, type: bad.type, isFree: true }, bad.conn.provider), false, `${bad.model} must fail isFreeModel`);
    }
    assert.equal(isNonLlmModelMeta({ type: 'embedding' }), true);
    assert.equal(isNonLlmModelMeta({ type: 'chat' }), false);

    const pool = collectFreePool(nonLlmSamples, { estimatedInputTokens: 1200 });
    const ids = pool.map((p) => `${p.conn.provider}:${p.model}`);
    assert.deepEqual(ids.sort(), [
      'groq:llama-3.3-70b-versatile',
      'ollama:qwen2.5-coder:7b',
      'openrouter:google/gemma-4-31b-it:free',
    ]);

    // Long prompt (> 6000 tokens) skips Groq TPM cap and prefers healthier OpenRouter model
    const longPool = collectFreePool([
      { conn: { id: 'cg', provider: 'groq' }, model: 'llama-3.3-70b-versatile', contextWindow: 32768, isFree: true },
      { conn: { id: 'or', provider: 'openrouter' }, model: 'flaky/model:free', contextWindow: 65536, isFree: true, ewma: { calls: 5, errorRate: 0.8, latencyMs: 9000 } },
      { conn: { id: 'or', provider: 'openrouter' }, model: 'healthy/model:free', contextWindow: 65536, isFree: true, ewma: { calls: 5, errorRate: 0.0, latencyMs: 1200 } },
    ], { estimatedInputTokens: GROQ_MAX_SAFE_INPUT_TOKENS + 500 });
    assert.equal(longPool.some((p) => p.conn.provider === 'groq'), false);
    assert.equal(longPool[0].model, 'healthy/model:free');
  });

  it('merges seed metadata and models safely without overwriting credentialRef, customModels, contextWindow, or maxOutputTokens overrides', () => {
    const existingConn = {
      id: 'openrouter-1',
      provider: 'openrouter',
      credentialRef: 'vault-secret-ref-123',
      keys: [{ ref: 'vault-secret-ref-123', label: 'Primary' }],
      customModels: ['my-org/private-coder:free'],
      preferredModel: 'openrouter:my-org/private-coder:free',
      baseUrl: 'https://my-proxy.example.com/v1',
      baseUrlSource: 'user',
      contextWindow: 131072,
      maxOutputTokens: 16384,
      models: [{ id: 'my-org/private-coder:free', manual: true }],
    };
    const seedEntry = {
      id: 'openrouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      tierType: 'permanent_free',
      rateLimitHint: '20 RPM',
      trainsOnPrompts: true,
      freeOffer: 'Free :free models',
      notes: 'Updated Dec 2026',
      credentialRef: 'EVIL_OVERWRITE',
      customModels: [],
      contextWindow: 4096,
      maxOutputTokens: 512,
    };
    const mergedConn = mergeSeedMetadata(existingConn, seedEntry);
    assert.equal(mergedConn.credentialRef, 'vault-secret-ref-123');
    assert.deepEqual(mergedConn.customModels, ['my-org/private-coder:free']);
    assert.equal(mergedConn.preferredModel, 'openrouter:my-org/private-coder:free');
    assert.equal(mergedConn.baseUrl, 'https://my-proxy.example.com/v1');
    assert.equal(mergedConn.contextWindow, 131072);
    assert.equal(mergedConn.maxOutputTokens, 16384);
    assert.equal(mergedConn.rateLimitHint, '20 RPM');
    assert.equal(mergedConn.notes, 'Updated Dec 2026');
    assert.equal(mergedConn.tierType, 'permanent_free');

    // mergeModelsWithSeed must read seed `context`, preserve user overrides, and drop non-LLM when filterNonChat=true
    const mergedModels = mergeModelsWithSeed(
      'groq',
      [
        { id: 'llama-3.3-70b-versatile', contextWindow: 8192, maxOutputTokens: 2048 },
        { id: 'whisper-large-v3', type: 'transcription' },
        { id: 'openai/gpt-oss-120b' },
      ],
      [
        {
          id: 'llama-3.3-70b-versatile',
          contextWindow: 65536,
          contextWindowSource: 'user',
          maxOutputTokens: 12000,
          maxOutputTokensSource: 'user',
          verified: true,
        },
        { id: 'user/custom-model', manual: true, contextWindow: 32768 },
      ],
      { filterNonChat: true },
    );
    const llama = mergedModels.models.find((m) => m.id === 'llama-3.3-70b-versatile');
    assert.equal(llama.contextWindow, 65536, 'user contextWindow override must not be overwritten');
    assert.equal(llama.maxOutputTokens, 12000, 'user maxOutputTokens override must not be overwritten');
    assert.equal(mergedModels.models.some((m) => m.id === 'whisper-large-v3'), false, 'non-LLM model must be filtered out');
    assert.equal(mergedModels.models.some((m) => m.id === 'user/custom-model'), true, 'manual model must always be preserved');
    const oss = mergedModels.models.find((m) => m.id === 'openai/gpt-oss-120b');
    assert.ok(oss.contextWindow > 0, 'seed `context` field must be mapped into contextWindow');
  });

  it('falls back safely on discovery failure without caching a failed empty response for 24h, and honors retry-after/auth_or_billing_error', async () => {
    const mem = {
      aiHub: {
        mode: 'SELECTED',
        routingMode: 'AUTO',
        freeOnly: true,
        connections: [{
          id: 'or-fail',
          provider: 'openrouter',
          credentialRef: 'or-fail-cred',
          status: 'VERIFIED',
          healthState: 'HEALTHY',
          models: [
            { id: 'google/gemma-4-31b-it:free', available: true, verified: true, contextWindow: 65536, isFree: true },
          ],
          cacheAt: null,
        }],
      },
    };
    const db = { setting: (k, fb = null) => mem[k] ?? fb, setSetting: (k, v) => { mem[k] = v; } };
    const hub = new AIProviderHub({ cfg: { dataDir: '/tmp', ai: { provider: 'openrouter' } }, db, log: { warn() {}, info() {}, error() {} } });
    hub.key = () => 'sk-or-dummy-key';
    hub.adapter = () => ({
      async listModels() {
        const err = new Error('HTTP 503: upstream unavailable');
        err.status = 503;
        throw err;
      },
    });

    const fallbackModels = await hub.discover(mem.aiHub.connections[0], { force: true, allowFallback: true });
    assert.ok(fallbackModels.some((m) => m.id === 'google/gemma-4-31b-it:free'), 'must retain cached healthy LLM model on discovery failure');
    const storedAfter = mem.aiHub.connections[0];
    assert.equal(storedAfter.cacheAt, null, 'failed discovery must NOT stamp 24h cacheAt');
    assert.ok(storedAfter.lastDiscoveryFailedAt, 'failed discovery must record lastDiscoveryFailedAt');
    assert.ok(storedAfter.lastDiscoveryError, 'failed discovery must record lastDiscoveryError');

    // Empty connection with failed discovery falls back to LLM-only seed entries (no non-LLM models)
    const emptyConn = {
      id: 'groq-empty',
      provider: 'groq',
      credentialRef: 'groq-empty-cred',
      status: 'UNVERIFIED',
      models: [],
      cacheAt: null,
    };
    mem.aiHub.connections.push(emptyConn);
    const seedFallback = await hub.discover(emptyConn, { force: true, allowFallback: true });
    assert.ok(seedFallback.length > 0, 'empty connection should fall back to LLM-only seed entries');
    assert.ok(seedFallback.every((m) => isChatCapableModelId(m.id)), 'seed fallback must never contain non-LLM models');

    // Verify 429 retry-after and 401/402/403 auth_or_billing_error
    const rl = classifyCooldown({ status: 429, headers: { 'retry-after': '90' }, message: 'Too many requests' });
    assert.equal(rl.ms, 90000);
    assert.equal(rl.cooldownSource, 'retry-after');
    for (const status of [401, 402, 403]) {
      const ab = classifyCooldown({ status, message: `HTTP ${status}` });
      assert.equal(ab.code, 'auth_or_billing_error');
      assert.equal(ab.retryable, false);
      assert.equal(ab.markProvider, true);
    }
  });
});
