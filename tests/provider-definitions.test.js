import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PROVIDER_DEFINITIONS,
  listProviderDefinitions,
  validateProviderSubmission,
  partitionProviderFields,
  assertNoPlaintextSecrets,
  migrateLegacyConnections,
  getProviderDefinition,
} from '../src/shared/ai/providerDefinitions.js';

test('PROVIDER_DEFINITIONS covers required vendors', () => {
  const ids = new Set(PROVIDER_DEFINITIONS.map((p) => p.id));
  for (const id of ['openrouter', 'openai', 'anthropic', 'gemini', 'ollama', 'lmstudio', 'custom']) {
    assert.equal(ids.has(id), true, `missing ${id}`);
  }
  assert.equal(getProviderDefinition('openrouter').supportsAutoFreeFallback, true);
  assert.equal(getProviderDefinition('ollama').kind, 'local');
  assert.equal(getProviderDefinition('lmstudio').defaultBaseUrl.includes('1234'), true);
});

test('listProviderDefinitions never includes secret defaults', () => {
  for (const def of listProviderDefinitions()) {
    for (const f of def.fields) {
      if (f.type === 'secret') assert.equal(f.defaultValue, undefined);
    }
  }
});

test('validateProviderSubmission requires fields', () => {
  assert.equal(validateProviderSubmission('openai', {}).ok, false);
  assert.equal(validateProviderSubmission('openai', { apiKey: 'sk-test-key-value' }).ok, true);
  assert.equal(validateProviderSubmission('ollama', { baseUrl: 'http://127.0.0.1:11434/v1' }).ok, true);
});

test('partitionProviderFields splits secrets from config', () => {
  const { secrets, config } = partitionProviderFields('openai', {
    apiKey: 'sk-secret-123456',
    baseUrl: 'https://api.openai.com/v1',
    contextWindow: 128000,
  });
  assert.equal(secrets.apiKey, 'sk-secret-123456');
  assert.equal(config.baseUrl, 'https://api.openai.com/v1');
  assert.equal(config.contextWindow, 128000);
  assert.equal('apiKey' in config, false);
});

test('assertNoPlaintextSecrets catches raw keys', () => {
  assert.equal(assertNoPlaintextSecrets({ connections: [{ apiKey: 'sk-abcdefghijklmnopqrstuvwxyz' }] }).ok, false);
  assert.equal(assertNoPlaintextSecrets({ connections: [{ masked: 'sk-****xyz', isConfigured: true }] }).ok, true);
});

test('migrateLegacyConnections preserves credentialRef', () => {
  const out = migrateLegacyConnections({
    connections: [{ id: 'c1', provider: 'openai', credentialRef: 'ref-1', baseUrl: 'https://api.openai.com/v1' }],
  });
  assert.equal(out.connections[0].credentialRef, 'ref-1');
  assert.equal(out.connections[0].config.baseUrl, 'https://api.openai.com/v1');
  assert.equal(out.schemaVersion >= 1, true);
});
