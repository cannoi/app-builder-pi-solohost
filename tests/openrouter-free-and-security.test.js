import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isOpenRouterFreeModel,
  rankOpenRouterFreeModels,
  preferOpenRouterFreePicks,
  shouldCooldownAfterStreamError,
  cooldownMsForError,
} from '../src/ai/hub/openrouter-free.js';
import {
  migrateLegacyConnections,
  assertNoPlaintextSecrets,
  partitionProviderFields,
} from '../src/shared/ai/providerDefinitions.js';
import { isPreFirstByteRetryable } from '../src/ai/streaming/contracts.js';

test('isOpenRouterFreeModel detects :free and zero pricing', () => {
  assert.equal(isOpenRouterFreeModel({ id: 'meta/llama:free' }), true);
  assert.equal(isOpenRouterFreeModel({ id: 'x', pricing: { prompt: 0, completion: 0 } }), true);
  assert.equal(isOpenRouterFreeModel({ id: 'openai/gpt-4o', pricing: { prompt: 0.01, completion: 0.02 } }), false);
});

test('rankOpenRouterFreeModels prefers coding + context', () => {
  const ranked = rankOpenRouterFreeModels([
    { id: 'a/small:free', context_length: 8000 },
    { id: 'b/coder:free', context_length: 32000 },
    { id: 'c/chat:free', context_length: 128000 },
  ], { task: 'CODING' });
  assert.equal(ranked[0].id.includes('coder') || ranked[0].id.includes('chat'), true);
});

test('preferOpenRouterFreePicks moves free openrouter first', () => {
  const picks = preferOpenRouterFreePicks([
    { conn: { provider: 'openrouter', id: 'c1' }, model: 'paid/model', pricingTiers: 'PAID' },
    { conn: { provider: 'openrouter', id: 'c1' }, model: 'meta/llama:free', isFree: true },
  ], { freeOnly: false, task: 'USER_CHAT' });
  assert.equal(picks[0].model.includes('free') || picks[0].isFree, true);
});

test('failover treats 404/429 as pre-first-byte retryable', () => {
  assert.equal(isPreFirstByteRetryable({ status: 404 }), true);
  assert.equal(isPreFirstByteRetryable({ status: 429 }), true);
  assert.equal(shouldCooldownAfterStreamError({ status: 503 }), true);
  assert.ok(cooldownMsForError({ status: 429 }) >= 60_000);
});

test('migration keeps credentialRef and customModels', () => {
  const out = migrateLegacyConnections({
    connections: [{
      id: 'c1',
      provider: 'openrouter',
      credentialRef: 'ref-keep',
      customModels: [{ id: 'my/model:free', contextWindow: 64000 }],
      baseUrl: 'https://openrouter.ai/api/v1',
    }],
  });
  assert.equal(out.connections[0].credentialRef, 'ref-keep');
  assert.equal(out.connections[0].customModels[0].id, 'my/model:free');
  assert.equal(out.connections[0].config.baseUrl.includes('openrouter'), true);
});

test('partition + public payload no raw apiKey', () => {
  const { secrets, config } = partitionProviderFields('openrouter', { apiKey: 'sk-or-v1-secretsecret', baseUrl: 'https://openrouter.ai/api/v1' });
  assert.ok(secrets.apiKey);
  assert.equal('apiKey' in config, false);
  const check = assertNoPlaintextSecrets({ connections: [{ masked: 'sk-****', isConfigured: true }] });
  assert.equal(check.ok, true);
  assert.equal(assertNoPlaintextSecrets({ apiKey: 'sk-abcdefghijklmnopqrstuvwxyz' }).ok, false);
});
