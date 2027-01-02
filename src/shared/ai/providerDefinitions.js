/**
 * Schema-driven Provider Settings (Dyad-style) for App Builder for Pi SoloHost.
 * Platform note: this product is Node.js + web renderer (not Electron).
 * Secrets stay on the server in CredentialVault (AES-256-GCM); the browser only
 * receives isConfigured / masked preview — never plaintext API keys.
 *
 * Free-tier catalog verified Dec 2026:
 * - Permanent free / renewable: openrouter, gemini, groq, cloudflare-workers-ai
 * - Trial / conditional: nvidia-nim, cohere, cerebras, sambanova
 * - Local (no limit, private): ollama, lmstudio
 * - Excluded from default free pool: GitHub Models (sunset 2026-07-30),
 *   Mistral Free mode (402), Together AI, DeepSeek, Hugging Face free accounts.
 *
 * @typedef {'api-key'|'cloud'|'local'|'custom-openai'} ProviderKind
 * @typedef {'permanent_free'|'local'|'trial'|'one_time_credit'|'limited'|'paid'|'unknown'} ProviderTierType
 * @typedef {'secret'|'text'|'textarea'|'number'|'checkbox'} FieldType
 * @typedef {{ key: string, label: string, type: FieldType, required?: boolean, placeholder?: string, defaultValue?: string|number|boolean, help?: string }} ProviderField
 * @typedef {{ id: string, name: string, kind: ProviderKind, fields: ProviderField[], supportsCustomModels: boolean, defaultBaseUrl?: string, discoveryEndpoint?: string, freeTier?: string, tierType?: ProviderTierType, rateLimitHint?: string, dataTrainingWarning?: string, trainsOnPrompts?: boolean, maxRecommendedInputTokens?: number, excludedFromDefaultFreePool?: boolean, supportsAutoFreeFallback?: boolean, discoverModels?: boolean, local?: boolean }} ProviderDefinition
 */

/** Providers explicitly excluded from the default free pool (Dec 2026 status). */
export const EXCLUDED_FREE_POOL_PROVIDERS = new Set([
  'github',
  'github-models',
  'mistral',
  'together',
  'together-ai',
  'deepseek',
  'huggingface',
  'hf',
  'huggingface-inference',
]);

/** @type {ProviderDefinition[]} */
export const PROVIDER_DEFINITIONS = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    kind: 'cloud',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    discoveryEndpoint: 'https://openrouter.ai/api/v1/models',
    freeTier: 'Models ending in :free ($0) and auto-router openrouter/free',
    tierType: 'permanent_free',
    rateLimitHint: '~20 RPM, 50 RPD (1,000 RPD after $10 lifetime credit)',
    dataTrainingWarning: 'Privacy depends on the upstream free model host. Some free providers may log or train on prompts.',
    trainsOnPrompts: true,
    supportsCustomModels: true,
    supportsAutoFreeFallback: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'sk-or-v1-…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://openrouter.ai/api/v1' },
    ],
  },
  {
    id: 'gemini',
    name: 'Google Gemini (AI Studio)',
    kind: 'cloud',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    discoveryEndpoint: 'https://generativelanguage.googleapis.com/v1beta/models',
    freeTier: 'Flash / Flash-Lite / Gemma models (no card required)',
    tierType: 'permanent_free',
    rateLimitHint: 'Project-level RPM/TPM/RPD caps; large context for multi-file analysis',
    dataTrainingWarning: 'On the free tier outside EEA/UK/Switzerland, prompts may be used by Google to improve products and models.',
    trainsOnPrompts: true,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'AIza…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://generativelanguage.googleapis.com/v1beta' },
    ],
  },
  {
    id: 'groq',
    name: 'Groq',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.groq.com/openai/v1',
    discoveryEndpoint: 'https://api.groq.com/openai/v1/models',
    freeTier: 'Fast open-weight models (e.g. gpt-oss-120b, gpt-oss-20b, qwen)',
    tierType: 'permanent_free',
    rateLimitHint: '~10–30 RPM, 100–1,000 RPD, ~8K TPM / 200K TPD (keep input <= 6,000 tokens)',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    maxRecommendedInputTokens: 6000,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'gsk_…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.groq.com/openai/v1' },
    ],
  },
  {
    id: 'cloudflare-workers-ai',
    name: 'Cloudflare Workers AI',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1',
    discoveryEndpoint: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/models/search',
    freeTier: '10,000 Neurons/day (resets 00:00 UTC, no card required)',
    tierType: 'permanent_free',
    rateLimitHint: '10,000 Neurons/day shared across models',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'accountId', label: 'Account ID', type: 'text', required: true, placeholder: '32-char Cloudflare account ID' },
      { key: 'apiToken', label: 'API Token', type: 'secret', required: true, placeholder: 'Cloudflare Workers AI token' },
      { key: 'baseUrl', label: 'Base URL (optional)', type: 'text', required: false, placeholder: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1' },
    ],
  },
  {
    id: 'nvidia-nim',
    name: 'NVIDIA NIM',
    kind: 'cloud',
    defaultBaseUrl: 'https://integrate.api.nvidia.com/v1',
    discoveryEndpoint: 'https://integrate.api.nvidia.com/v1/models',
    freeTier: 'Free NVIDIA Developer prototyping tier (build.nvidia.com)',
    tierType: 'trial',
    rateLimitHint: '~40 RPM (evaluation/prototyping only, not production)',
    dataTrainingWarning: 'NVIDIA trial API terms permit collecting prompts and outputs to improve products and models. Avoid confidential data.',
    trainsOnPrompts: true,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'nvapi-…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://integrate.api.nvidia.com/v1' },
    ],
  },
  {
    id: 'cohere',
    name: 'Cohere',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.cohere.ai/compatibility/v1',
    discoveryEndpoint: 'https://api.cohere.ai/compatibility/v1/models',
    freeTier: 'Trial API key (evaluation / non-commercial)',
    tierType: 'trial',
    rateLimitHint: '~20 RPM, max 1,000 calls/month',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'Trial API Key', type: 'secret', required: true, placeholder: 'cohere key…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.cohere.ai/compatibility/v1' },
    ],
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.cerebras.ai/v1',
    discoveryEndpoint: 'https://api.cerebras.ai/v1/models',
    freeTier: 'Trial credit / capped developer tier (not guaranteed permanent free)',
    tierType: 'trial',
    rateLimitHint: 'High speed; trial credits expire and free context may be capped (~8K)',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'csk-…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.cerebras.ai/v1' },
    ],
  },
  {
    id: 'sambanova',
    name: 'SambaNova Cloud',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.sambanova.ai/v1',
    discoveryEndpoint: 'https://api.sambanova.ai/v1/models',
    freeTier: 'limited/conditional',
    tierType: 'limited',
    rateLimitHint: 'Conditional free tier (~20 RPM, ~20 RPD, 200K TPD without card); skip on 402',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'SambaNova API key…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.sambanova.ai/v1' },
    ],
  },
  {
    id: 'ollama',
    name: 'Ollama (Local)',
    kind: 'local',
    defaultBaseUrl: 'http://127.0.0.1:11434/v1',
    discoveryEndpoint: 'http://127.0.0.1:11434/v1/models',
    freeTier: 'Local inference — unlimited & private on your machine',
    tierType: 'local',
    rateLimitHint: 'No cloud rate limits (depends on local RAM/GPU)',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    supportsCustomModels: true,
    discoverModels: true,
    local: true,
    fields: [
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: true, defaultValue: 'http://127.0.0.1:11434/v1' },
      { key: 'apiKey', label: 'API Key (optional)', type: 'secret', required: false, placeholder: 'ollama' },
    ],
  },
  {
    id: 'lmstudio',
    name: 'LM Studio (Local)',
    kind: 'local',
    defaultBaseUrl: 'http://127.0.0.1:1234/v1',
    discoveryEndpoint: 'http://127.0.0.1:1234/v1/models',
    freeTier: 'Local inference — unlimited & private on your machine',
    tierType: 'local',
    rateLimitHint: 'No cloud rate limits (depends on local RAM/GPU)',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    supportsCustomModels: true,
    discoverModels: true,
    local: true,
    fields: [
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: true, defaultValue: 'http://127.0.0.1:1234/v1' },
      { key: 'apiKey', label: 'API Key (optional)', type: 'secret', required: false, placeholder: 'lm-studio' },
    ],
  },
  {
    id: 'openai',
    name: 'OpenAI',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.openai.com/v1',
    discoveryEndpoint: 'https://api.openai.com/v1/models',
    freeTier: 'Paid API',
    tierType: 'paid',
    rateLimitHint: 'Based on OpenAI usage tier',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    excludedFromDefaultFreePool: true,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'sk-…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.openai.com/v1' },
      { key: 'organization', label: 'Organization (optional)', type: 'text', required: false },
    ],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.anthropic.com/v1',
    discoveryEndpoint: 'https://api.anthropic.com/v1/models',
    freeTier: 'Paid API',
    tierType: 'paid',
    rateLimitHint: 'Based on Anthropic usage tier',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    excludedFromDefaultFreePool: true,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'sk-ant-…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.anthropic.com/v1' },
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.deepseek.com',
    discoveryEndpoint: 'https://api.deepseek.com/models',
    freeTier: 'Paid API (requires topped-up balance)',
    tierType: 'paid',
    rateLimitHint: 'Pay-as-you-go; excluded from default free pool',
    dataTrainingWarning: 'DeepSeek API terms may retain or use data under regional policies; avoid sensitive data.',
    trainsOnPrompts: true,
    excludedFromDefaultFreePool: true,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'sk-…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.deepseek.com' },
    ],
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.mistral.ai/v1',
    discoveryEndpoint: 'https://api.mistral.ai/v1/models',
    freeTier: 'Experiment / Paid API (free tier may return 402 without plan)',
    tierType: 'paid',
    rateLimitHint: 'Excluded from default free pool; pay-as-you-go or upgraded experiment tier',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    excludedFromDefaultFreePool: true,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'mistral API key…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.mistral.ai/v1' },
    ],
  },
  {
    id: 'xai',
    name: 'xAI (Grok)',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.x.ai/v1',
    discoveryEndpoint: 'https://api.x.ai/v1/models',
    freeTier: 'Paid API',
    tierType: 'paid',
    rateLimitHint: 'Based on xAI usage tier',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    excludedFromDefaultFreePool: true,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'xai-…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.x.ai/v1' },
    ],
  },
  {
    id: 'together',
    name: 'Together AI',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.together.xyz/v1',
    discoveryEndpoint: 'https://api.together.xyz/v1/models',
    freeTier: 'Paid API',
    tierType: 'paid',
    rateLimitHint: 'Pay-as-you-go; excluded from default free pool',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    excludedFromDefaultFreePool: true,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'together API key…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.together.xyz/v1' },
    ],
  },
  {
    id: 'fireworks',
    name: 'Fireworks AI',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.fireworks.ai/inference/v1',
    discoveryEndpoint: 'https://api.fireworks.ai/inference/v1/models',
    freeTier: 'Starter trial credit / Pay-as-you-go',
    tierType: 'trial',
    rateLimitHint: 'Requires serverless model ID (e.g. accounts/fireworks/models/...)',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'fw_…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.fireworks.ai/inference/v1' },
    ],
  },
  {
    id: 'perplexity',
    name: 'Perplexity',
    kind: 'cloud',
    defaultBaseUrl: 'https://api.perplexity.ai',
    discoveryEndpoint: 'https://api.perplexity.ai/models',
    freeTier: 'Paid API (Sonar models)',
    tierType: 'paid',
    rateLimitHint: 'Pay-as-you-go Sonar API; does not expose standard OpenAI /models list on all keys',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    excludedFromDefaultFreePool: true,
    supportsCustomModels: true,
    discoverModels: false,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'pplx-…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://api.perplexity.ai' },
    ],
  },
  {
    id: 'qwen',
    name: 'Alibaba Qwen (DashScope)',
    kind: 'cloud',
    defaultBaseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    discoveryEndpoint: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models',
    freeTier: 'Free quota tier / Pay-as-you-go',
    tierType: 'trial',
    rateLimitHint: 'International DashScope OpenAI-compatible endpoint',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, placeholder: 'sk-…' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: false, defaultValue: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
    ],
  },
  {
    id: 'custom',
    name: 'Custom OpenAI-compatible',
    kind: 'custom-openai',
    defaultBaseUrl: '',
    discoveryEndpoint: '',
    freeTier: 'Custom endpoint',
    tierType: 'unknown',
    rateLimitHint: 'Depends on your server or gateway',
    dataTrainingWarning: '',
    trainsOnPrompts: false,
    supportsCustomModels: true,
    discoverModels: true,
    fields: [
      { key: 'providerId', label: 'Provider ID', type: 'text', required: true, placeholder: 'my-company-llm' },
      { key: 'displayName', label: 'Display Name', type: 'text', required: true, placeholder: 'Company LLM' },
      { key: 'baseUrl', label: 'Base URL', type: 'text', required: true, placeholder: 'https://api.example.com/v1' },
      { key: 'apiKey', label: 'API Key', type: 'secret', required: false, placeholder: 'optional' },
    ],
  },
];

const PROVIDER_ID_ALIASES = {
  google: 'gemini',
  'google-gemini': 'gemini',
  'gemini-api': 'gemini',
  'google-ai-studio': 'gemini',
  nvidia: 'nvidia-nim',
  nim: 'nvidia-nim',
  cloudflare: 'cloudflare-workers-ai',
  'cf-workers-ai': 'cloudflare-workers-ai',
  'cloudflare-ai': 'cloudflare-workers-ai',
  'lm-studio': 'lmstudio',
  lm_studio: 'lmstudio',
  'sambanova-cloud': 'sambanova',
  'github-models': 'github',
  'openai-compatible': 'custom',
  openai_compatible: 'custom',
  'personal-ai-hub': 'custom',
  claude: 'anthropic',
  'mistral-ai': 'mistral',
  'together-ai': 'together',
  'fireworks-ai': 'fireworks',
  'x-ai': 'xai',
  grok: 'xai',
  pplx: 'perplexity',
  dashscope: 'qwen',
  'alibaba-qwen': 'qwen',
};

export function resolveProviderIdAlias(id) {
  const key = String(id || '').trim().toLowerCase();
  return PROVIDER_ID_ALIASES[key] || key;
}

export function getProviderDefinition(id) {
  const raw = String(id || '').trim().toLowerCase();
  const resolved = resolveProviderIdAlias(raw);
  return PROVIDER_DEFINITIONS.find((p) => p.id === raw)
    || PROVIDER_DEFINITIONS.find((p) => p.id === resolved)
    || null;
}

export function resolveProviderBaseUrl(providerId, values = {}) {
  const def = getProviderDefinition(providerId);
  const explicit = String(values.baseUrl || '').trim();
  const raw = explicit || def?.defaultBaseUrl || '';
  const accountId = String(values.accountId || values.account_id || '').trim();
  if (!raw) return '';
  if (raw.includes('{accountId}') || raw.includes('{account_id}')) {
    return accountId
      ? raw.replace(/\{accountId\}|\{account_id\}/g, encodeURIComponent(accountId))
      : raw;
  }
  return raw;
}

export function listProviderDefinitions() {
  return PROVIDER_DEFINITIONS.map((p) => ({
    id: p.id,
    name: p.name,
    kind: p.kind,
    defaultBaseUrl: p.defaultBaseUrl || '',
    discoveryEndpoint: p.discoveryEndpoint || '',
    freeTier: p.freeTier || '',
    tierType: p.tierType || (p.local ? 'local' : 'unknown'),
    rateLimitHint: p.rateLimitHint || '',
    dataTrainingWarning: p.dataTrainingWarning || '',
    trainsOnPrompts: Boolean(p.trainsOnPrompts),
    maxRecommendedInputTokens: p.maxRecommendedInputTokens || null,
    excludedFromDefaultFreePool: Boolean(p.excludedFromDefaultFreePool || EXCLUDED_FREE_POOL_PROVIDERS.has(p.id)),
    supportsCustomModels: Boolean(p.supportsCustomModels),
    supportsAutoFreeFallback: Boolean(p.supportsAutoFreeFallback),
    discoverModels: p.discoverModels !== false,
    local: Boolean(p.local),
    fields: (p.fields || []).map((f) => ({
      key: f.key,
      label: f.label,
      type: f.type,
      required: Boolean(f.required),
      placeholder: f.placeholder || '',
      defaultValue: f.defaultValue,
      help: f.help || '',
      // Never expose secrets as defaults to clients
      ...(f.type === 'secret' ? { defaultValue: undefined } : {}),
    })),
  }));
}

/** Split submitted form values into secret vs non-secret config. */
export function partitionProviderFields(providerId, values = {}) {
  const def = getProviderDefinition(providerId) || getProviderDefinition('custom');
  const secrets = {};
  const config = {};
  const input = values && typeof values === 'object' ? values : {};
  for (const field of def?.fields || []) {
    if (!(field.key in input) && field.defaultValue !== undefined && field.type !== 'secret') {
      config[field.key] = field.defaultValue;
      continue;
    }
    if (!(field.key in input)) continue;
    const raw = input[field.key];
    if (field.type === 'secret') {
      const s = String(raw ?? '').trim();
      if (s) secrets[field.key] = s;
    } else {
      config[field.key] = raw;
    }
  }
  // Always allow optional model overrides outside field list
  for (const k of ['preferredModel', 'contextWindow', 'maxOutputTokens', 'customModels']) {
    if (k in input) config[k] = input[k];
  }
  return { secrets, config, definition: def };
}

export function validateProviderSubmission(providerId, values = {}) {
  const def = getProviderDefinition(providerId);
  if (!def) return { ok: false, error: `Unknown provider: ${providerId}` };
  const missing = [];
  for (const field of def.fields || []) {
    if (!field.required) continue;
    if (field.type === 'secret') {
      const s = String(values[field.key] ?? '').trim();
      // Allow empty secret when updating an already-configured connection (caller checks isConfigured)
      if (!s && values.__allowEmptySecret !== true) missing.push(field.key);
    } else {
      const v = values[field.key];
      if (v === undefined || v === null || String(v).trim() === '') missing.push(field.key);
    }
  }
  if (missing.length) return { ok: false, error: `Missing required fields: ${missing.join(', ')}`, missing };
  return { ok: true };
}

/**
 * Ensure a public payload never contains secret field values.
 * @returns {{ ok: boolean, leakedKeys: string[] }}
 */
export function assertNoPlaintextSecrets(publicPayload) {
  const leaked = [];
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach((v, i) => walk(v, `${path}[${i}]`));
      return;
    }
    for (const [k, v] of Object.entries(node)) {
      const p = path ? `${path}.${k}` : k;
      if (
        /apiKey|api_key|apiToken|api_token|secret|password|token/i.test(k)
        && typeof v === 'string'
        && v.length > 8
        && !/^\*+|\[REDACTED\]|•|…/.test(v)
        && !/sk-\*{4}/.test(v)
      ) {
        if (!/\*{3,}|•{3,}|\[REDACTED\]/i.test(v) && !/^sk-[a-z0-9]{0,4}\*+/i.test(v)) {
          leaked.push(p);
        }
      } else if (
        typeof v === 'string'
        && /\b(?:sk-(?:proj-|ant-|or-v1-)?[0-9A-Za-z_-]{16,}|AIza[0-9A-Za-z_-]{20,}|gsk_[0-9A-Za-z_-]{16,}|nvapi-[0-9A-Za-z_-]{16,}|csk-[0-9A-Za-z_-]{16,}|cfut_[0-9A-Za-z_-]{16,})\b/.test(v)
      ) {
        leaked.push(p);
      }
      if (v && typeof v === 'object') walk(v, p);
    }
  };
  walk(publicPayload, '');
  return { ok: leaked.length === 0, leakedKeys: leaked };
}

/**
 * Migrate legacy connection records into schema-friendly shape.
 * Does not re-encrypt keys; preserves credentialRef.
 */
export function migrateLegacyConnections(legacyState = {}) {
  const st = legacyState && typeof legacyState === 'object' ? { ...legacyState } : {};
  const connections = Array.isArray(st.connections) ? st.connections : [];
  const next = connections.map((c) => {
    if (!c || typeof c !== 'object') return c;
    const provider = String(c.provider || c.id || 'custom').toLowerCase();
    const def = getProviderDefinition(provider) || getProviderDefinition('custom');
    const config = { ...(c.config || {}) };
    if (c.baseUrl && !config.baseUrl) config.baseUrl = c.baseUrl;
    if (c.displayName && !config.displayName) config.displayName = c.displayName;
    if (c.accountId && !config.accountId) config.accountId = c.accountId;
    if (Array.isArray(c.customModels) && !config.customModels) config.customModels = c.customModels.slice();
    const models = Array.isArray(c.models) ? c.models.map((m) => {
      if (!m || typeof m !== 'object') return m;
      return {
        ...m,
        contextWindow: m.contextWindow ?? m.context_window ?? undefined,
        maxOutputTokens: m.maxOutputTokens ?? m.max_tokens ?? undefined,
      };
    }) : c.models;
    return {
      ...c,
      provider,
      schemaVersion: 1,
      config,
      customModels: config.customModels || c.customModels || [],
      models,
      credentialRef: c.credentialRef,
      supportsCustomModels: def?.supportsCustomModels !== false,
      supportsAutoFreeFallback: Boolean(def?.supportsAutoFreeFallback),
      tierType: def?.tierType || 'unknown',
      trainsOnPrompts: Boolean(def?.trainsOnPrompts),
    };
  });
  return {
    ...st,
    schemaVersion: Math.max(1, Number(st.schemaVersion) || 0),
    connections: next,
    migratedAt: new Date().toISOString(),
  };
}

export default {
  EXCLUDED_FREE_POOL_PROVIDERS,
  PROVIDER_DEFINITIONS,
  resolveProviderIdAlias,
  getProviderDefinition,
  resolveProviderBaseUrl,
  listProviderDefinitions,
  partitionProviderFields,
  validateProviderSubmission,
  assertNoPlaintextSecrets,
  migrateLegacyConnections,
};
