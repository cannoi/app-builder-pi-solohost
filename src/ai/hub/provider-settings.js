/**
 * Provider settings façade — schema-driven definitions + safe public projection.
 */
import {
  listProviderDefinitions,
  getProviderDefinition,
  partitionProviderFields,
  validateProviderSubmission,
  assertNoPlaintextSecrets,
  migrateLegacyConnections,
} from '../../shared/ai/providerDefinitions.js';
import { redactProviderSecrets } from './credentials.js';

export {
  listProviderDefinitions,
  getProviderDefinition,
  partitionProviderFields,
  validateProviderSubmission,
  assertNoPlaintextSecrets,
  migrateLegacyConnections,
};

function scrubPublicPayload(node) {
  if (node == null) return node;
  if (typeof node === 'string') return redactProviderSecrets(node);
  if (Array.isArray(node)) return node.map((item) => scrubPublicPayload(item));
  if (typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (
        /apiKey|api_key|apiToken|api_token|secret|password/i.test(k)
        && typeof v === 'string'
        && v.length > 0
        && !/\*{3,}|•{3,}|\[REDACTED\]/i.test(v)
      ) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrubPublicPayload(v);
      }
    }
    return out;
  }
  return node;
}

/** Build Renderer-safe provider settings snapshot from hub publicState. */
export function buildProviderSettingsPublic(hub) {
  const state = typeof hub?.publicState === 'function' ? hub.publicState() : {};
  const definitions = listProviderDefinitions();
  const connections = Array.isArray(state.connections) ? state.connections.map((c) => {
    const def = getProviderDefinition(c.provider);
    return {
      id: c.id,
      provider: c.provider,
      name: c.name,
      status: c.status,
      healthState: c.healthState,
      isConfigured: Boolean(c.masked || c.credentialRef || (c.keys || []).length),
      masked: c.masked || null,
      baseUrl: c.baseUrl || c.config?.baseUrl || null,
      models: c.models || [],
      supportsCustomModels: c.supportsCustomModels,
      tierType: c.tierType || def?.tierType || 'unknown',
      trainsOnPrompts: Boolean(c.trainsOnPrompts ?? def?.trainsOnPrompts),
      dataTrainingWarning: c.dataTrainingWarning || def?.dataTrainingWarning || '',
      rateLimitHint: c.rateLimitHint || def?.rateLimitHint || '',
      freeTier: c.freeTier || def?.freeTier || '',
      lastError: typeof c.lastError === 'string' && c.lastError ? c.lastError : null,
      lastErrorCode: typeof c.lastErrorCode === 'string' && c.lastErrorCode ? c.lastErrorCode : null,
      quotaCooldownUntil: c.quotaCooldownUntil || null,
      freeQuotaCooldownUntil: c.freeQuotaCooldownUntil || null,
    };
  }) : [];
  let payload = {
    schemaVersion: 1,
    definitions,
    routingMode: state.routingMode || 'AUTO',
    preferredModel: state.preferredModel || '',
    preferredModels: state.preferredModels || [],
    availableModels: state.availableModels || [],
    connections,
    vault: state.vault ? { keySource: state.vault.keySource, keyStorageWarning: state.vault.keyStorageWarning } : null,
  };
  let check = assertNoPlaintextSecrets(payload);
  if (!check.ok) {
    payload = scrubPublicPayload(payload);
    check = assertNoPlaintextSecrets(payload);
  }
  return { ...payload, secretCheck: { ok: check.ok, leakedCount: check.leakedKeys.length } };
}
