import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  PROVIDER_DEFINITIONS,
  EXCLUDED_FREE_POOL_PROVIDERS,
  getProviderDefinition,
  resolveProviderBaseUrl,
  resolveProviderIdAlias,
  assertNoPlaintextSecrets,
} from '../src/shared/ai/providerDefinitions.js';
import {
  GROQ_MAX_SAFE_INPUT_TOKENS,
  collectFreePool,
  isFreeModel,
} from '../src/ai/hub/routing/free-pool.js';
import {
  estimateCostPerTurn,
  classifyCooldown,
} from '../src/ai/hub/routing/auto-paid.js';
import { routeCandidates } from '../src/ai/hub/routing/index.js';
import { buildProviderSettingsPublic } from '../src/ai/hub/provider-settings.js';
import { classifyProviderError } from '../src/ai/hub/errors.js';
import { IncrementalBlockParser } from '../src/ai/streaming/incremental-block-parser.js';

describe('v1.56.0 Provider Hub Dec 2026 Upgrade & SSOT', () => {
  it('defines all Dec 2026 free, trial, limited, and local providers with accurate metadata', () => {
    const requiredIds = [
      'openrouter',
      'gemini',
      'groq',
      'cloudflare-workers-ai',
      'nvidia-nim',
      'cohere',
      'cerebras',
      'sambanova',
      'ollama',
      'lmstudio',
    ];
    for (const id of requiredIds) {
      const def = getProviderDefinition(id);
      assert.ok(def, `Missing provider definition: ${id}`);
      assert.ok(def.tierType, `${id} missing tierType`);
      assert.ok(def.freeTier !== undefined, `${id} missing freeTier`);
      assert.equal(typeof def.trainsOnPrompts, 'boolean', `${id} trainsOnPrompts must be boolean`);
    }

    assert.equal(getProviderDefinition('openrouter').tierType, 'permanent_free');
    assert.equal(getProviderDefinition('gemini').tierType, 'permanent_free');
    assert.equal(getProviderDefinition('gemini').trainsOnPrompts, true);
    assert.equal(getProviderDefinition('groq').tierType, 'permanent_free');
    assert.equal(getProviderDefinition('groq').trainsOnPrompts, false);
    assert.equal(getProviderDefinition('cloudflare-workers-ai').tierType, 'permanent_free');
    assert.equal(getProviderDefinition('cloudflare-workers-ai').trainsOnPrompts, false);

    assert.equal(getProviderDefinition('cerebras').tierType, 'trial');
    assert.equal(getProviderDefinition('cohere').tierType, 'trial');
    assert.equal(getProviderDefinition('nvidia-nim').tierType, 'trial');
    assert.equal(getProviderDefinition('nvidia-nim').trainsOnPrompts, true);

    assert.equal(getProviderDefinition('sambanova').freeTier, 'limited/conditional');
    assert.equal(getProviderDefinition('ollama').trainsOnPrompts, false);
    assert.equal(getProviderDefinition('lmstudio').trainsOnPrompts, false);
    assert.ok(PROVIDER_DEFINITIONS.length >= 13);
  });

  it('configures Cloudflare Workers AI with required accountId, secret apiToken, and URL substitution', () => {
    const cf = getProviderDefinition('cloudflare-workers-ai');
    const accountField = cf.fields.find((f) => f.key === 'accountId');
    const tokenField = cf.fields.find((f) => f.key === 'apiToken');
    assert.ok(accountField && accountField.required && accountField.type === 'text');
    assert.ok(tokenField && tokenField.required && tokenField.type === 'secret');

    assert.equal(
      resolveProviderBaseUrl('cloudflare-workers-ai', { accountId: 'acc_12345' }),
      'https://api.cloudflare.com/client/v4/accounts/acc_12345/ai/v1',
    );
    assert.equal(resolveProviderIdAlias('nvidia'), 'nvidia-nim');
    assert.equal(resolveProviderIdAlias('cloudflare'), 'cloudflare-workers-ai');
    assert.equal(resolveProviderIdAlias('github-models'), 'github');
  });

  it('excludes sunset/paid/restricted providers from default free_pool', () => {
    const excluded = ['github', 'github-models', 'mistral', 'together', 'deepseek', 'huggingface'];
    for (const id of excluded) {
      assert.ok(EXCLUDED_FREE_POOL_PROVIDERS.has(id), `${id} should be excluded`);
    }

    const samplePicks = [
      { conn: { id: 'c1', provider: 'github-models' }, model: 'gpt-4o', isFree: true },
      { conn: { id: 'c2', provider: 'github' }, model: 'llama-3.3-70b', isFree: true },
      { conn: { id: 'c3', provider: 'mistral' }, model: 'mistral-small-latest', isFree: true },
      { conn: { id: 'c4', provider: 'together' }, model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo-Free', isFree: true },
      { conn: { id: 'c5', provider: 'deepseek' }, model: 'deepseek-chat', isFree: true },
      { conn: { id: 'c6', provider: 'huggingface' }, model: 'hf/test', isFree: true },
      { conn: { id: 'c7', provider: 'cerebras' }, model: 'llama3.1-8b', isFree: true },
      { conn: { id: 'c8', provider: 'cohere' }, model: 'command-r', isFree: true },
      { conn: { id: 'c9', provider: 'nvidia-nim' }, model: 'meta/llama-3.3-70b-instruct', isFree: true },
      { conn: { id: 'c10', provider: 'openrouter' }, model: 'openrouter/free', contextWindow: 64000 },
      { conn: { id: 'c11', provider: 'groq' }, model: 'llama-3.3-70b-versatile', contextWindow: 32768 },
    ];

    const pool = collectFreePool(samplePicks);
    const ids = pool.map((p) => p.conn.provider);
    assert.ok(!ids.includes('github-models'));
    assert.ok(!ids.includes('github'));
    assert.ok(!ids.includes('mistral'));
    assert.ok(!ids.includes('together'));
    assert.ok(!ids.includes('deepseek'));
    assert.ok(!ids.includes('huggingface'));
    assert.ok(!ids.includes('cerebras'), 'trial provider excluded by default');
    assert.ok(!ids.includes('cohere'), 'trial provider excluded by default');
    assert.ok(!ids.includes('nvidia-nim'), 'trial provider excluded by default');
    assert.ok(ids.includes('openrouter'), 'openrouter/free router allowed');
    assert.ok(ids.includes('groq'), 'groq permanent free allowed');

    assert.equal(isFreeModel({ id: 'openrouter/free' }, 'openrouter'), true);
    assert.equal(isFreeModel({ id: 'llama3.1-8b', isFree: true }, 'cerebras', { includeTrial: true }), true);
    assert.equal(isFreeModel({ id: 'llama3.1-8b', isFree: true }, 'cerebras', { includeTrial: false }), false);
  });

  it('routes tasks intelligently: Groq TPM guard, long-context preference, sensitive local priority, rateTracker pre-skip', () => {
    const picks = [
      { conn: { id: 'cg', provider: 'groq' }, model: 'llama-3.3-70b-versatile', contextWindow: 32768, isFree: true },
      { conn: { id: 'cm', provider: 'gemini' }, model: 'gemini-2.5-flash', contextWindow: 1000000, isFree: true },
      { conn: { id: 'co', provider: 'openrouter' }, model: 'qwen/qwen3-coder:free', contextWindow: 65536, isFree: true },
      { conn: { id: 'cl', provider: 'ollama' }, model: 'qwen2.5-coder:7b', contextWindow: 32768, isFree: true, local: true },
    ];

    // 1. Short prompt fits Groq safely
    const shortRes = routeCandidates(picks, { strategy: 'free_pool', estimatedInputTokens: 1500 });
    assert.equal(shortRes[0].conn.provider, 'groq');
    assert.equal(shortRes[0].trainsOnPrompts, false);

    // 2. Long prompt (> 6000 tokens) skips Groq and prefers Gemini / OpenRouter >= 32K
    assert.equal(GROQ_MAX_SAFE_INPUT_TOKENS, 6000);
    const longRes = routeCandidates(picks, { strategy: 'free_pool', estimatedInputTokens: 12000 });
    assert.ok(!longRes.some((p) => p.conn.provider === 'groq'), 'Groq must be skipped above 6000 input tokens');
    assert.ok(['gemini', 'openrouter'].includes(longRes[0].conn.provider));
    const geminiEntry = longRes.find((p) => p.conn.provider === 'gemini');
    assert.equal(geminiEntry.trainsOnPrompts, true);
    assert.ok(geminiEntry.dataTrainingWarning);

    // 3. Sensitive data prefers local non-training Ollama/LM Studio
    const sensitiveRes = routeCandidates(picks, { strategy: 'free_pool', sensitiveData: true, estimatedInputTokens: 1500 });
    assert.equal(sensitiveRes[0].conn.provider, 'ollama');
    assert.equal(sensitiveRes[0].trainsOnPrompts, false);

    // 4. rateTracker pre-skip before 429
    const fakeTracker = {
      canFit(key) {
        return { ok: !String(key).startsWith('cg') };
      },
    };
    const skippedRes = routeCandidates(picks, { strategy: 'free_pool', estimatedInputTokens: 1000, rateTracker: fakeTracker });
    assert.ok(!skippedRes.some((p) => p.conn.provider === 'groq'), 'rateTracker should pre-skip exhausted provider');
  });

  it('classifies cooldowns accurately: retry-after, short transient, and auth_or_billing_error', () => {
    const r429Header = classifyCooldown({
      status: 429,
      message: 'Too many requests',
      headers: { 'retry-after': '120', 'x-ratelimit-remaining-requests': '0' },
    });
    assert.equal(r429Header.ms, 120000);
    assert.equal(r429Header.cooldownSource, 'retry-after');
    assert.equal(r429Header.retryable, true);
    assert.equal(r429Header.markProvider, false);

    const r429Default = classifyCooldown({ status: 429, message: 'rate limit' });
    assert.ok(r429Default.ms >= 120000 && r429Default.ms <= 300000);
    assert.equal(r429Default.retryable, true);

    for (const s of [502, 503, 504, 404]) {
      const r = classifyCooldown({ status: s, message: 'upstream error' });
      assert.ok(r.ms >= 120000 && r.ms <= 300000, `status ${s} should have 2-5 min short cooldown`);
      assert.equal(r.retryable, true);
      assert.equal(r.markProvider, false);
    }

    for (const s of [401, 403, 402]) {
      const r = classifyCooldown({ status: s, message: s === 402 ? 'payment required' : 'unauthorized' });
      assert.equal(r.code, 'auth_or_billing_error');
      assert.equal(r.retryable, false);
      assert.equal(r.markProvider, true);
      assert.ok(r.ms >= 30 * 60 * 1000, `status ${s} should apply long cooldown`);
    }
  });

  it('properly scales per-1M pricing in estimateCostPerTurn (regression fix)', () => {
    const cost = estimateCostPerTurn(
      { pricing: { prompt: 2.0, completion: 10.0 } },
      { estimatedInputTokens: 10000, expectedOutputTokens: 2000 },
    );
    // 10k * $2/1M = $0.02; 2k * $10/1M = $0.02 -> total $0.04
    assert.ok(Math.abs(cost - 0.04) < 1e-6, `Expected ~$0.04, got ${cost}`);
  });

  it('detects and scrubs plaintext secrets from public payloads and fallback error messages', () => {
    const dirty = {
      connections: [
        {
          id: 'c1',
          provider: 'groq',
          apiKey: 'gsk_1234567890abcdefghijklmnop',
          apiToken: 'cfut_1234567890abcdefghijklmnop',
          note: 'leaked sk-1234567890abcdefghijklmnop',
        },
      ],
    };
    const check = assertNoPlaintextSecrets(dirty);
    assert.equal(check.ok, false);
    assert.ok(check.leakedKeys.length >= 2);

    const scrubbed = buildProviderSettingsPublic({
      publicState() {
        return {
          mode: 'free',
          connections: [
            {
              id: 'c1',
              provider: 'groq',
              label: 'Groq',
              hasKey: true,
              apiKey: 'gsk_1234567890abcdefghijklmnop',
              apiToken: 'cfut_secret_token_value_12345',
            },
          ],
          models: [],
        };
      },
    });
    const afterCheck = assertNoPlaintextSecrets(scrubbed);
    assert.equal(afterCheck.ok, true, `Leaks remained: ${afterCheck.leakedKeys.join(', ')}`);
    assert.equal(JSON.stringify(scrubbed).includes('gsk_1234567890'), false);
    assert.equal(JSON.stringify(scrubbed).includes('cfut_secret_token'), false);

    const errInfo = classifyProviderError(new Error('boom with key gsk_1234567890abcdefghijklmnop and nvapi-abcdefghijklmnopqrstuvwxyz'), 0);
    assert.equal(errInfo.code, 'UNKNOWN_PROVIDER_ERROR');
    assert.equal(errInfo.user.includes('gsk_1234567890'), false);
    assert.equal(errInfo.user.includes('nvapi-abcdef'), false);
  });

  it('enforces SSOT contracts in hub.js and provider-center.js', () => {
    const hubSrc = fs.readFileSync(path.resolve('src/ai/hub/hub.js'), 'utf8');
    assert.equal(/openrouter-free\.js/.test(hubSrc), false, 'hub.js must not import deprecated openrouter-free.js');

    const pcSrc = fs.readFileSync(path.resolve('public/provider-center.js'), 'utf8');
    assert.ok(pcSrc.includes('.pc-ov-body'), 'openSchemaConnectModal must target .pc-ov-body to preserve header/close button');
    assert.ok(pcSrc.includes("'cloudflare-workers-ai'"), 'GUIDE_TO_SCHEMA must map cloudflare-workers-ai');
    assert.ok(pcSrc.includes('pc-schema-meta'), 'modal should render metadata/privacy warning');
  });

  it('parses closed <builder-write> cleanly across 1-7 byte chunks and rejects unclosed blocks', () => {
    const closedSample = 'Intro\n<builder-write path="public/hello.js">export const x = 42;\n</builder-write>\nDone.';
    const bytes = new TextEncoder().encode(closedSample);
    const parser = new IncrementalBlockParser();
    const events = [];
    for (let i = 0, step = 1; i < bytes.length; i += step, step = (step % 7) + 1) {
      events.push(...parser.push(bytes.subarray(i, Math.min(bytes.length, i + step))));
    }
    events.push(...parser.finish());
    const ready = events.filter((e) => e.type === 'artifact' && e.artifact?.status === 'diff_ready');
    assert.equal(ready.length, 1);
    assert.equal(ready[0].artifact.path, 'public/hello.js');
    assert.equal(ready[0].artifact.content, 'export const x = 42;\n');

    const unclosedSample = '<builder-write path="public/broken.js">export const incomplete = ';
    const uBytes = new TextEncoder().encode(unclosedSample);
    const parser2 = new IncrementalBlockParser();
    const events2 = [];
    for (let i = 0, step = 2; i < uBytes.length; i += step, step = (step % 7) + 1) {
      events2.push(...parser2.push(uBytes.subarray(i, Math.min(uBytes.length, i + step))));
    }
    events2.push(...parser2.finish());
    assert.equal(events2.filter((e) => e.type === 'artifact' && e.artifact?.status === 'diff_ready').length, 0, 'unclosed block must NEVER emit diff_ready');
    assert.ok(events2.some((e) => e.type === 'artifact' && e.artifact?.status === 'error'), 'unclosed block must emit artifact error on finish');
  });

  it('keeps freeOnly OpenRouter routing strictly on :free models and preserves pricing in mergeModelsWithSeed', async () => {
    const { AIProviderHub, pickLowerTierQuotaFallbacks } = await import('../src/ai/hub/hub.js');
    const { mergeModelsWithSeed } = await import('../src/ai/hub/registry.js');

    const merged = mergeModelsWithSeed('openrouter', [
      { id: 'deepseek/deepseek-v4.1-flash-1214', contextWindow: 128000, raw: { pricing: { prompt: '0.0000002', completion: '0.0000008' } } },
      { id: 'google/gemma-4-31b-it:free', contextWindow: 65536, raw: { pricing: { prompt: '0', completion: '0' } } },
    ], []);
    const paidM = merged.models.find((m) => m.id === 'deepseek/deepseek-v4.1-flash-1214');
    const freeM = merged.models.find((m) => m.id === 'google/gemma-4-31b-it:free');
    assert.equal(paidM.isFree, false);
    assert.equal(freeM.isFree, true);
    assert.deepEqual(freeM.pricing, { prompt: 0, completion: 0 });

    const orConn = {
      id: 'or-test',
      provider: 'openrouter',
      status: 'VERIFIED',
      healthState: 'HEALTHY',
      pricingTier: 'FREE TIER',
      models: [
        { id: 'deepseek/deepseek-v4.1-flash-1214', available: true, verified: false, contextWindow: 1048576 },
        { id: 'xiaomi/mimo-v2.6-flash', available: true, verified: false, contextWindow: 128000 },
        { id: 'google/gemma-4-31b-it:free', available: true, verified: false, contextWindow: 65536 },
        { id: 'nvidia/nemotron-3-ultra-550b-a55b:free', available: true, verified: false, contextWindow: 131072 },
        { id: 'openrouter/free', available: true, verified: false, contextWindow: 65536 },
      ],
    };

    const mem = {
      aiHub: {
        mode: 'SELECTED',
        routingMode: 'AUTO',
        autoTier: 'medium',
        freeOnly: true,
        allowPaidFallback: false,
        connections: [orConn],
      },
    };
    const db = { setting: (k, fb = null) => mem[k] ?? fb, setSetting: (k, v) => { mem[k] = v; } };
    const hub = new AIProviderHub({ cfg: { dataDir: '/tmp', ai: { provider: 'openrouter' } }, db, log: { warn() {}, info() {}, error() {} } });
    hub.key = () => 'sk-or-test-dummy-key';

    const cands = hub.candidates('PANEL_PLANNING', '', { includeFallbacks: true, preferStrongModel: true });
    assert.ok(cands.length > 0, 'should still find OpenRouter :free models');
    assert.ok(cands.every((c) => /:free$|^openrouter\/free$/i.test(c.model)), `found non-free model: ${cands.map((c) => c.model).join(', ')}`);

    const fallbacks = pickLowerTierQuotaFallbacks(orConn, 'deepseek/deepseek-v4.1-flash-1214', { freeOnly: true, maxCount: 2 });
    assert.ok(fallbacks.length > 0);
    assert.ok(fallbacks.every((m) => /:free$|^openrouter\/free$/i.test(m.id)), `fallback leaked paid model: ${fallbacks.map((m) => m.id).join(', ')}`);
  });

  it('guards gateway legacySafetyNet from retrying INVALID/AUTH_ERROR Hub keys or paid deepseek in freeOnly mode', async () => {
    const { AIGateway } = await import('../src/ai/gateway.js');
    let geminiCalls = 0;
    let deepseekCalls = 0;
    const gw = Object.create(AIGateway.prototype);
    gw.cfg = { ai: { provider: 'gemini' } };
    gw.gemini = { apiKey: 'AIza-invalid-dummy', async complete() { geminiCalls += 1; return { text: 'bad' }; } };
    gw.deepseek = { apiKey: 'sk-ds-dummy', async complete() { deepseekCalls += 1; return { text: 'bad' }; } };
    gw.hub = {
      selectedModels: () => [],
      state: () => ({
        freeOnly: true,
        connections: [{ provider: 'gemini', status: 'INVALID', healthState: 'AUTH_ERROR' }],
      }),
    };
    const res = await gw.legacySafetyNet(new Error('All paused'), { prompt: 'hi', system: '', modelRef: '' });
    assert.equal(res, null);
    assert.equal(geminiCalls, 0);
    assert.equal(deepseekCalls, 0);
  });

  it('does not mark openrouter connection QUOTA_EXCEEDED on a paid-model 402 while usable :free models remain', async () => {
    const { AIProviderHub } = await import('../src/ai/hub/hub.js');
    const orConn = {
      id: 'or-402',
      provider: 'openrouter',
      status: 'VERIFIED',
      healthState: 'HEALTHY',
      pricingTier: 'FREE TIER',
      models: [
        { id: 'deepseek/deepseek-v4.1-flash-1214', available: true, verified: false, contextWindow: 128000 },
        { id: 'google/gemma-4-31b-it:free', available: true, verified: false, contextWindow: 65536 },
      ],
    };
    const mem = {
      aiHub: {
        mode: 'SELECTED',
        routingMode: 'AUTO',
        freeOnly: false,
        allowPaidFallback: true,
        lockPreferredModel: true,
        preferredModel: 'openrouter:deepseek/deepseek-v4.1-flash-1214',
        connections: [orConn],
      },
    };
    const db = { setting: (k, fb = null) => mem[k] ?? fb, setSetting: (k, v) => { mem[k] = v; } };
    const hub = new AIProviderHub({ cfg: { dataDir: '/tmp', ai: { provider: 'openrouter' } }, db, log: { warn() {}, info() {}, error() {} } });
    hub.key = () => 'sk-or-test-dummy-key';
    hub.adapter = () => ({
      async complete() {
        const err = new Error('HTTP 402: insufficient credits for this model');
        err.status = 402;
        throw err;
      },
    });
    await assert.rejects(() => hub.execute({ task: 'PANEL_PLANNING', prompt: 'hi', modelRef: 'openrouter:deepseek/deepseek-v4.1-flash-1214', explicitModel: true }));
    const after = mem.aiHub.connections[0];
    assert.notEqual(after.healthState, 'QUOTA_EXCEEDED', 'paid model 402 must not poison multi-tier openrouter connection');
    assert.ok(!(Number(after.quotaCooldownUntil || 0) > Date.now()), 'openrouter connection must not enter quotaCooldownUntil while :free models exist');
  });

  it('rejects OpenRouter dynamic -1 pricing routers as non-free in free-pool and mergeModelsWithSeed', async () => {
    const { isOpenRouterFreeModel } = await import('../src/ai/hub/routing/free-pool.js');
    const { mergeModelsWithSeed } = await import('../src/ai/hub/registry.js');

    for (const id of ['openrouter/auto-code', 'openrouter/pareto-code', 'typesafe/jev-router', 'nvidia/switchyard']) {
      const m = { id, pricing: { prompt: -1, completion: -1 }, isFree: true };
      assert.equal(isOpenRouterFreeModel(m), false, `${id} with -1 pricing must NOT be free`);
      assert.equal(isFreeModel(m, 'openrouter'), false, `${id} with -1 pricing must NOT pass isFreeModel`);
    }
    assert.equal(isOpenRouterFreeModel({ id: 'openrouter/free' }), true);
    assert.equal(isOpenRouterFreeModel({ id: 'google/gemma-4-31b-it:free', pricing: { prompt: 0, completion: 0 } }), true);
    assert.equal(isFreeModel({ id: 'custom/zero-cost', pricing: { prompt: 0, completion: 0 } }, 'openrouter'), true);

    const merged = mergeModelsWithSeed('openrouter', [
      { id: 'openrouter/auto-code', contextWindow: 128000, raw: { pricing: { prompt: '-1', completion: '-1' } } },
      { id: 'openrouter/pareto-code', contextWindow: 128000, raw: { pricing: { prompt: -1, completion: -1 } } },
      { id: 'google/gemma-4-31b-it:free', contextWindow: 65536, raw: { pricing: { prompt: '0', completion: '0' } } },
    ], []);
    assert.equal(merged.models.find((m) => m.id === 'openrouter/auto-code').isFree, false);
    assert.equal(merged.models.find((m) => m.id === 'openrouter/pareto-code').isFree, false);
    assert.equal(merged.models.find((m) => m.id === 'google/gemma-4-31b-it:free').isFree, true);
  });

  it('excludes toolcall-only OpenRouter models from non-tool tasks and deprioritizes ~ experimental aliases', async () => {
    const { AIProviderHub } = await import('../src/ai/hub/hub.js');
    const orConn = {
      id: 'or-rank',
      provider: 'openrouter',
      status: 'VERIFIED',
      healthState: 'HEALTHY',
      pricingTier: 'FREE TIER',
      models: [
        { id: 'scaledown/toolcall:free', available: true, verified: false, contextWindow: 65536, isFree: true },
        { id: '~recursive/flint-latest:free', available: true, verified: false, contextWindow: 65536, isFree: true },
        { id: 'prime-intellect/intellect-4:free', available: true, verified: false, contextWindow: 131072, isFree: true },
        { id: 'openrouter/free', available: true, verified: false, contextWindow: 65536, isFree: true },
      ],
    };
    const mem = {
      aiHub: {
        mode: 'SELECTED',
        routingMode: 'AUTO',
        autoTier: 'medium',
        freeOnly: true,
        allowPaidFallback: false,
        connections: [orConn],
      },
    };
    const db = { setting: (k, fb = null) => mem[k] ?? fb, setSetting: (k, v) => { mem[k] = v; } };
    const hub = new AIProviderHub({ cfg: { dataDir: '/tmp', ai: { provider: 'openrouter' } }, db, log: { warn() {}, info() {}, error() {} } });
    hub.key = () => 'sk-or-test-dummy-key';

    const cands = hub.candidates('TEMPLATE_SELECTION', '', { includeFallbacks: true });
    assert.ok(!cands.some((c) => /toolcall/i.test(c.model)), `toolcall-only model leaked into non-tool candidates: ${cands.map((c) => c.model).join(', ')}`);
    const aliasIdx = cands.findIndex((c) => c.model.startsWith('~'));
    const stableIdx = cands.findIndex((c) => c.model === 'prime-intellect/intellect-4:free');
    const routerIdx = cands.findIndex((c) => c.model === 'openrouter/free');
    assert.ok(routerIdx >= 0 && stableIdx >= 0);
    if (aliasIdx >= 0) {
      assert.ok(aliasIdx > stableIdx, 'experimental ~ alias should rank below stable model');
      assert.ok(aliasIdx > routerIdx, 'experimental ~ alias should rank below openrouter/free');
    }
  });

  it('sends Dyad-style OpenRouter attribution headers only for openrouter.ai endpoints', async () => {
    const { OpenAICompatProvider } = await import('../src/ai/hub/openai-compat.js');
    const or = new OpenAICompatProvider({
      id: 'openrouter',
      name: 'OpenRouter',
      apiKey: 'sk-or-dummy',
      baseUrl: 'https://openrouter.ai/api/v1',
    });
    const orHeaders = or.authHeaders();
    assert.equal(orHeaders['HTTP-Referer'], 'https://github.com/cannoi/app-builder-pi-solohost');
    assert.equal(orHeaders['X-Title'], 'App Builder Pi SoloHost');

    const groq = new OpenAICompatProvider({
      id: 'groq',
      name: 'Groq',
      apiKey: 'gsk_dummy',
      baseUrl: 'https://api.groq.com/openai/v1',
    });
    const groqHeaders = groq.authHeaders();
    assert.equal(groqHeaders['HTTP-Referer'], undefined);
    assert.equal(groqHeaders['X-Title'], undefined);
  });

  it('honors cooldownProviders in weakEntries and prevents PanelService from globally blacklisting openrouter', async () => {
    const { AIProviderHub } = await import('../src/ai/hub/hub.js');
    const mem = {
      aiHub: {
        mode: 'SELECTED',
        routingMode: 'AUTO',
        freeOnly: true,
        allowPaidFallback: false,
        connections: [{
          id: 'or-cool',
          provider: 'openrouter',
          status: 'VERIFIED',
          healthState: 'HEALTHY',
          pricingTier: 'FREE TIER',
          models: [
            { id: 'liquid/lfm-3-1.7b:free', available: true, verified: false, contextWindow: 32768, isFree: true },
            { id: 'scaledown/toolcall:free', available: true, verified: false, contextWindow: 32768, isFree: true },
          ],
        }],
      },
    };
    const db = { setting: (k, fb = null) => mem[k] ?? fb, setSetting: (k, v) => { mem[k] = v; } };
    const hub = new AIProviderHub({ cfg: { dataDir: '/tmp', ai: { provider: 'openrouter' } }, db, log: { warn() {}, info() {}, error() {} } });
    hub.key = () => 'sk-or-test-dummy-key';

    await assert.rejects(
      () => hub.execute({ task: 'PANEL_PLANNING', prompt: 'hi', cooldownProviders: ['openrouter'] }),
      (err) => err?.code !== 'AI_WEAK_MODEL_BLOCKED',
      'cooled-down openrouter provider must not trigger bogus AI_WEAK_MODEL_BLOCKED',
    );

    const svcSrc = fs.readFileSync(path.resolve('src/panel/service.js'), 'utf8');
    assert.ok(svcSrc.includes("fp !== 'openrouter'"), 'panel/service.js must not globally cooldown openrouter on single-model failure');
    assert.ok(svcSrc.includes("String(failedProv).toLowerCase() !== 'openrouter'"), 'panel/service.js must not cooldown openrouter as failedProv');
  });
});

