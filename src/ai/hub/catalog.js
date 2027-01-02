import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapPricingTier, avatarColorFor } from './health-status.js';
import { validateCatalogData } from './catalog-validator.js';

import {
  EXCLUDED_FREE_POOL_PROVIDERS,
  getProviderDefinition,
  resolveProviderIdAlias,
} from '../../shared/ai/providerDefinitions.js';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');

const NON_LLM_SEED_TYPES = new Set([
  'image', 'images', 'embedding', 'embeddings', 'transcription', 'audio', 'speech',
  'tts', 'video', 'ocr', 'moderation', 'rerank', 'reranker', 'guard', 'music',
]);
const NON_LLM_SEED_ID_RE = /(?:^|[\/\-_:.])(embed(?:ding|qa|dings)?|bge(?:-|$)|e5(?:-|$)|voyage(?:-\d+|-code|-multimodal|-law|-finance|-lite)?|rerank(?:er)?|moderation|qwen\d*guard|sea-guard|guard(?:rail)?|safeguard|translate|voxtral|tts|transcri\w*|whisper|audio|speech|voice|ocr|flux|stable-diffusion|sdxl|cogview|cogvideox?|image-gen(?:eration)?|agnes-image|video)(?:$|[\/\-_:.0-9])/i;
const ONE_TIME_CREDIT_RE = /\b(one[- ]?time|starter credit|sign[- ]?up credit|once per account|launch promotion|free voucher|no automatic sign-up credit|initial credit)\b/i;
const CONDITIONAL_NON_FREE_RE = /\b(quest pollen|payment method attached|stops once you buy)\b/i;

const FALLBACK_BUILTIN = [
  { id: 'gemini', name: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', discover: true, tier: 'renewable', pricingTier: 'FREE TIER', privacyClass: 'MAY_LOG_OR_TRAIN', builtIn: true },
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'anthropic', name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'MAY_LOG_OR_TRAIN', builtIn: true },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', discover: true, tier: 'renewable', pricingTier: 'FREE TIER', privacyClass: 'STANDARD', builtIn: true },
  { id: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', discover: true, tier: 'renewable', pricingTier: 'FREE TIER', privacyClass: 'STANDARD', builtIn: true },
  { id: 'mistral', name: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'xai', name: 'xAI', kind: 'openai', baseUrl: 'https://api.x.ai/v1', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'together', name: 'Together AI', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'fireworks', name: 'Fireworks AI', kind: 'openai', baseUrl: 'https://api.fireworks.ai/inference/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD', builtIn: true },
  { id: 'cerebras', name: 'Cerebras', kind: 'openai', baseUrl: 'https://api.cerebras.ai/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD', builtIn: true },
  { id: 'perplexity', name: 'Perplexity', kind: 'openai', baseUrl: 'https://api.perplexity.ai', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'nvidia', name: 'NVIDIA NIM', kind: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'MAY_LOG_OR_TRAIN', builtIn: true },
  { id: 'cohere', name: 'Cohere', kind: 'openai', baseUrl: 'https://api.cohere.ai/compatibility/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD', builtIn: true },
  { id: 'qwen', name: 'Alibaba Qwen (DashScope)', kind: 'openai', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD', builtIn: true },
  { id: 'ollama', name: 'Ollama (Local)', kind: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', discover: true, tier: 'local', pricingTier: 'LOCAL AI', privacyClass: 'LOCAL_ONLY', fallbackModels: ['auto'], builtIn: true },
  { id: 'custom', name: 'Custom OpenAI-compatible', kind: 'openai', baseUrl: '', discover: true, tier: 'unknown', pricingTier: 'UNKNOWN', privacyClass: 'STANDARD', fallbackModels: ['auto'], builtIn: true },
  { id: 'cloudflare-workers-ai', name: 'Cloudflare Workers AI', kind: 'openai', baseUrl: 'https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/v1', discover: true, tier: 'permanent', pricingTier: 'FREE TIER', privacyClass: 'STANDARD', website: 'https://developers.cloudflare.com/workers-ai/', verified: '2026-12-27', free_offer: '10,000 Neurons/day shared across models', builtIn: true },
  { id: 'sambanova', name: 'SambaNova Cloud', kind: 'openai', baseUrl: 'https://api.sambanova.ai/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD', website: 'https://cloud.sambanova.ai', verified: '2026-12-27', free_offer: 'Limited/conditional free tier (~20 RPM, ~20 RPD, 200K TPD)', builtIn: true },
  { id: 'lmstudio', name: 'LM Studio (Local)', kind: 'openai', baseUrl: 'http://127.0.0.1:1234/v1', discover: true, tier: 'local', pricingTier: 'LOCAL AI', privacyClass: 'LOCAL_ONLY', fallbackModels: ['auto'], website: 'https://lmstudio.ai', verified: '2026-12-27', free_offer: 'Unlimited local inference', builtIn: true },
];

function safeLoadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
  } catch {
    return fallback;
  }
}

const seedProvidersDoc = safeLoadJson('providers-seed.json', { providers: FALLBACK_BUILTIN, attribution: null, ended: [] });
const seedModelsDoc = safeLoadJson('models-seed.json', { models: [] });
const seedBestPicksDoc = safeLoadJson('best-picks-seed.json', { picks: [] });

export const ENDED_PROVIDER_IDS = new Set(
  (Array.isArray(seedProvidersDoc.endedProviders)
    ? seedProvidersDoc.endedProviders
    : (Array.isArray(seedProvidersDoc.ended) ? seedProvidersDoc.ended : []))
    .map((e) => String(typeof e === 'string' ? e : (e?.id || e?.name || '')).trim().toLowerCase())
    .filter(Boolean),
);

export function inferCatalogTierType(p = {}) {
  const explicit = String(p.tierType || '').trim().toLowerCase();
  if (['permanent_free', 'trial', 'one_time_credit', 'local', 'limited', 'paid', 'unknown'].includes(explicit)) {
    return explicit;
  }
  const id = String(p.id || '').trim().toLowerCase();
  const canonical = resolveProviderIdAlias(id);
  if (canonical === 'ollama' || canonical === 'lmstudio' || p.tier === 'local' || p.local === true) return 'local';
  const def = getProviderDefinition(canonical);
  if (def?.tierType) return def.tierType;
  const rawTier = String(p.tier || '').trim().toLowerCase();
  if (rawTier === 'paid') return 'paid';
  const offerText = `${p.freeOffer || ''} ${p.free_offer || ''} ${p.quota || ''} ${p.notes || ''}`;
  if (ONE_TIME_CREDIT_RE.test(offerText)) return 'one_time_credit';
  if (rawTier === 'trial') return 'trial';
  if (CONDITIONAL_NON_FREE_RE.test(offerText)) return 'limited';
  if (rawTier === 'permanent' || rawTier === 'renewable') return 'permanent_free';
  return 'unknown';
}

export function isLlmChatSeedModel(m) {
  if (!m || typeof m !== 'object') return false;
  const type = String(m.type || 'chat').trim().toLowerCase();
  if (NON_LLM_SEED_TYPES.has(type)) return false;
  const id = String(m.id || m.name || '').trim();
  if (!id || NON_LLM_SEED_ID_RE.test(id)) return false;
  return true;
}

function normalizeEntry(p) {
  const id = String(p.id || '').toLowerCase();
  const canonical = resolveProviderIdAlias(id);
  const def = getProviderDefinition(canonical);
  const isLocal = id === 'ollama' || id === 'lmstudio' || canonical === 'ollama' || canonical === 'lmstudio' || p.tier === 'local';
  const cleanName = String(p.name || id).replace(/[^a-zA-Z0-9]/g, '');
  const tierType = inferCatalogTierType({ ...p, id, local: isLocal });
  const rateLimitHint = String(p.rateLimitHint || def?.rateLimitHint || p.rateLimit || p.rate_limit || p.quota || '').trim();
  const trainsOnPrompts = typeof p.trainsOnPrompts === 'boolean'
    ? p.trainsOnPrompts
    : (typeof def?.trainsOnPrompts === 'boolean' ? def.trainsOnPrompts : p.privacyClass === 'MAY_LOG_OR_TRAIN');
  const nameKey = String(p.name || '').trim().toLowerCase();
  const isEnded = ENDED_PROVIDER_IDS.has(id) || ENDED_PROVIDER_IDS.has(canonical) || (nameKey && ENDED_PROVIDER_IDS.has(nameKey));
  const excludedFromDefaultFreePool = Boolean(
    p.excludedFromDefaultFreePool
    || def?.excludedFromDefaultFreePool
    || EXCLUDED_FREE_POOL_PROVIDERS.has(id)
    || EXCLUDED_FREE_POOL_PROVIDERS.has(canonical)
    || isEnded
    || tierType === 'paid'
    || tierType === 'trial'
    || tierType === 'one_time_credit'
    || tierType === 'limited',
  );
  return {
    ...p,
    id,
    name: p.name || id,
    kind: p.kind || 'openai',
    baseUrl: p.baseUrl || p.base_url || def?.defaultBaseUrl || '',
    discover: p.discover !== false,
    tierType,
    rateLimitHint,
    trainsOnPrompts,
    dataTrainingWarning: p.dataTrainingWarning || def?.dataTrainingWarning || (trainsOnPrompts ? 'Provider terms may log or train on free-tier prompts.' : ''),
    excludedFromDefaultFreePool,
    ended: isEnded || undefined,
    pricingTier: p.pricingTier || mapPricingTier(p.tier, { isLocal }),
    privacyClass: p.privacyClass || (isLocal ? 'LOCAL_ONLY' : (trainsOnPrompts ? 'MAY_LOG_OR_TRAIN' : 'STANDARD')),
    avatar: p.avatar || { letter: (cleanName[0] || 'A').toUpperCase(), color: avatarColorFor(id) },
    builtIn: Boolean(p.builtIn),
  };
}

// Keep all 20 built-in IDs first so legacy selectors/tests see exact compatibility, followed by seed entries.
const loadedList = Array.isArray(seedProvidersDoc.providers) && seedProvidersDoc.providers.length
  ? seedProvidersDoc.providers.map(normalizeEntry)
  : FALLBACK_BUILTIN.map(normalizeEntry);

const builtinIds = new Set(FALLBACK_BUILTIN.map((b) => b.id));
const loadedMap = new Map(loadedList.map((p) => [p.id, p]));
const merged = [];
for (const b of FALLBACK_BUILTIN) {
  const seeded = loadedMap.get(b.id);
  merged.push(seeded ? { ...seeded, builtIn: true } : normalizeEntry(b));
}
for (const p of loadedList) {
  if (!builtinIds.has(p.id)) merged.push(p);
}

export const FULL_PROVIDER_CATALOG = merged;
export const PROVIDER_CATALOG = merged.filter((p) => p.builtIn);
export const SEED_MODELS = Array.isArray(seedModelsDoc.models) ? seedModelsDoc.models : [];
export const CHAT_SEED_MODELS = SEED_MODELS.filter(isLlmChatSeedModel);
export const BEST_PICKS = Array.isArray(seedBestPicksDoc.picks) ? seedBestPicksDoc.picks : [];
export const CATALOG_ATTRIBUTION = seedProvidersDoc.attribution || {
  name: 'Awesome Free AI APIs by @RitOnchain',
  url: 'https://github.com/RitOnchain/awesome-free-ai-apis',
  license: 'CC BY 4.0',
};

const MODEL_BY_PROVIDER = new Map();
const CHAT_MODEL_BY_PROVIDER = new Map();
for (const m of SEED_MODELS) {
  const pid = String(m.provider || '').toLowerCase();
  if (!MODEL_BY_PROVIDER.has(pid)) MODEL_BY_PROVIDER.set(pid, []);
  MODEL_BY_PROVIDER.get(pid).push(m);
  if (isLlmChatSeedModel(m)) {
    if (!CHAT_MODEL_BY_PROVIDER.has(pid)) CHAT_MODEL_BY_PROVIDER.set(pid, []);
    CHAT_MODEL_BY_PROVIDER.get(pid).push(m);
  }
}

export const DEFAULT_PROVIDER_FALLBACKS = {
  gemini: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-flash-lite-latest', 'gemini-flash-latest'],
  openrouter: ['openrouter/free', 'google/gemma-4-31b-it:free', 'nvidia/nemotron-3-ultra-550b-a55b:free'],
  groq: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'qwen/qwen3.8-27b'],
  cerebras: ['qwen-3.8-27b', 'llama3.1-8b', 'gpt-oss-120b'],
  mistral: ['mistral-small-latest', 'ministral-14b-latest', 'mistral-large-latest'],
  nvidia: ['meta/llama-3.3-70b-instruct', 'nvidia/llama-3.1-nemotron-70b-instruct'],
  'nvidia-nim': ['meta/llama-3.3-70b-instruct', 'nvidia/llama-3.1-nemotron-70b-instruct'],
  cohere: ['command-r-plus', 'command-r', 'command-a-03-2025'],
  deepseek: ['deepseek-chat', 'deepseek-reasoner'],
  openai: ['gpt-4o', 'gpt-4o-mini', 'o3-mini'],
  anthropic: ['claude-3-5-sonnet-20241022', 'claude-3-5-haiku-20241022'],
  xai: ['grok-2-latest', 'grok-beta'],
  together: ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'meta-llama/Meta-Llama-3.1-8B-Instruct-Turbo'],
  fireworks: ['accounts/fireworks/models/llama-v3p3-70b-instruct', 'accounts/fireworks/models/llama-v3p1-8b-instruct'],
  perplexity: ['sonar-pro', 'sonar'],
  qwen: ['qwen-plus', 'qwen-turbo'],
  'cloudflare-workers-ai': ['@cf/meta/llama-3.3-70b-instruct', '@cf/meta/llama-3.1-8b-instruct'],
  sambanova: ['Meta-Llama-3.3-70B-Instruct', 'Meta-Llama-3.1-8B-Instruct'],
  'pollinations-ai': ['openai/gpt-5.4-nano', 'deepseek/deepseek-v4.1-flash-1017'],
  pollinations: ['openai/gpt-5.4-nano', 'deepseek/deepseek-v4.1-flash-1017'],
  'agnes-ai': ['agnes-3.0-flash', 'agnes-2.5-flash'],
  'ai-horde': ['koboldcpp/debug-Gemma-4-E2B-it-ARA-Abliterated.i1'],
  'aion-labs': ['aion-labs/aion-3.0-mini', 'aion-labs/aion-3.5-mini'],
  ollama: ['auto'],
  lmstudio: ['auto'],
  custom: ['auto'],
};

const CATALOG_ALIASES = {
  'nvidia-nim': 'nvidia',
  nim: 'nvidia',
  'lm-studio': 'lmstudio',
  lm_studio: 'lmstudio',
  cloudflare: 'cloudflare-workers-ai',
  'cf-workers-ai': 'cloudflare-workers-ai',
  'cloudflare-ai': 'cloudflare-workers-ai',
  pollinations: 'pollinations-ai',
  'together-ai': 'together',
  'fireworks-ai': 'fireworks',
  'mistral-ai': 'mistral',
  'x-ai': 'xai',
  grok: 'xai',
  pplx: 'perplexity',
  dashscope: 'qwen',
  'alibaba-qwen': 'qwen',
};

export function providerFallbackModels(providerId, entry = null) {
  const p = String(providerId || entry?.id || '').toLowerCase();
  const canonical = resolveProviderIdAlias(p);
  const catalogAlias = CATALOG_ALIASES[p] || CATALOG_ALIASES[canonical] || '';
  if (entry && Array.isArray(entry.fallbackModels) && entry.fallbackModels.length > 0) {
    return entry.fallbackModels;
  }
  return DEFAULT_PROVIDER_FALLBACKS[canonical]
    || DEFAULT_PROVIDER_FALLBACKS[catalogAlias]
    || DEFAULT_PROVIDER_FALLBACKS[p]
    || (entry?.fallbackModels || []);
}

const EXTENDED_CATALOG_FALLBACKS = {
  'pollinations-ai': { id: 'pollinations-ai', name: 'Pollinations AI', kind: 'openai', baseUrl: 'https://gen.pollinations.ai/v1', discover: true, tier: 'permanent', pricingTier: 'FREE TIER', privacyClass: 'MAY_LOG_OR_TRAIN' },
  'agnes-ai': { id: 'agnes-ai', name: 'Agnes AI', kind: 'openai', baseUrl: 'https://apihub.agnes-ai.com/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD' },
  'ai-horde': { id: 'ai-horde', name: 'AI Horde', kind: 'openai', baseUrl: 'https://oai.aihorde.net/v1', discover: true, tier: 'permanent', pricingTier: 'FREE TIER', privacyClass: 'MAY_LOG_OR_TRAIN' },
  'aion-labs': { id: 'aion-labs', name: 'Aion Labs', kind: 'openai', baseUrl: 'https://api.aionlabs.ai/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD' },
};

export function catalogEntry(id) {
  const key = String(id || '').toLowerCase();
  const found = FULL_PROVIDER_CATALOG.find((p) => p.id === key)
    || FULL_PROVIDER_CATALOG.find((p) => p.id === CATALOG_ALIASES[key]);
  if (found) return found;
  if (EXTENDED_CATALOG_FALLBACKS[key]) {
    return normalizeEntry(EXTENDED_CATALOG_FALLBACKS[key]);
  }
  return null;
}

export function seedModelsForProvider(id, { llmOnly = false } = {}) {
  const key = String(id || '').toLowerCase();
  const map = llmOnly ? CHAT_MODEL_BY_PROVIDER : MODEL_BY_PROVIDER;
  return map.get(key) || map.get(CATALOG_ALIASES[key]) || [];
}

/**
 * Safely merge updated catalog seed metadata onto an existing user connection/config.
 * STRICTLY preserves credentialRef, keys, customModels, preferredModel, and user
 * contextWindow/maxOutputTokens overrides.
 */
export function mergeSeedMetadata(existing = {}, seedEntry = {}) {
  if (!existing || typeof existing !== 'object') return existing;
  const seed = seedEntry && typeof seedEntry === 'object' ? seedEntry : {};
  const next = { ...existing };
  const userBaseUrl = String(existing.baseUrl || existing.config?.baseUrl || '').trim();
  const isCustomBaseUrl = Boolean(userBaseUrl && existing.baseUrlSource === 'user');
  if (!isCustomBaseUrl && !userBaseUrl && seed.baseUrl) {
    next.baseUrl = seed.baseUrl;
  }
  if (seed.tierType) next.tierType = seed.tierType;
  if (seed.rateLimitHint !== undefined && seed.rateLimitHint !== '') next.rateLimitHint = seed.rateLimitHint;
  if (typeof seed.trainsOnPrompts === 'boolean') next.trainsOnPrompts = seed.trainsOnPrompts;
  if (seed.dataTrainingWarning !== undefined) next.dataTrainingWarning = seed.dataTrainingWarning;
  if (seed.freeOffer || seed.free_offer) next.freeOffer = seed.freeOffer || seed.free_offer;
  if (seed.notes !== undefined) next.notes = seed.notes;
  if (seed.docsUrl) next.docsUrl = seed.docsUrl;
  if (seed.website) next.website = seed.website;
  if (seed.verified) next.catalogVerifiedAt = seed.verified;
  if (typeof seed.excludedFromDefaultFreePool === 'boolean') {
    next.excludedFromDefaultFreePool = seed.excludedFromDefaultFreePool;
  }
  // Explicitly preserve sensitive / user-owned fields untouched
  for (const k of ['credentialRef', 'keys', 'customModels', 'preferredModel', 'contextWindow', 'maxOutputTokens', 'models', 'config']) {
    if (k in existing) next[k] = existing[k];
  }
  return next;
}

/**
 * Optional, disabled-by-default catalog update verifier.
 * Accepts a local/fetched JSON payload only if its SHA-256 matches the expected digest and schema validation passes.
 */
export function verifySignedCatalogUpdate(rawJson, expectedSha256) {
  const text = typeof rawJson === 'string' ? rawJson : JSON.stringify(rawJson || {});
  const digest = crypto.createHash('sha256').update(text).digest('hex');
  const expected = String(expectedSha256 || '').trim().toLowerCase().replace(/^sha256:/, '');
  if (!expected || digest !== expected) {
    return { ok: false, error: 'Catalog digest mismatch.', digest };
  }
  let parsed;
  try { parsed = JSON.parse(text); } catch {
    return { ok: false, error: 'Catalog payload is not valid JSON.', digest };
  }
  const check = validateCatalogData({
    providers: parsed.providers || [],
    models: parsed.models || [],
    ended: parsed.ended || [],
    localIds: ['ollama', 'custom'],
  });
  return { ok: check.ok, digest, validation: check, data: check.ok ? parsed : null };
}

export function taskComplexity(task = '') {
  const t = String(task || '').toUpperCase();
  // 1.8.13: idea/plan/code are product-critical — prefer high complexity routing
  if (['CODING', 'DEBUGGING', 'ARCHITECTURE', 'SECURITY', 'PROJECT_ANALYSIS', 'PRODUCT_PLANNING', 'IDEA_ANALYSIS', 'PANEL_PLANNING', 'PANEL_BRIEF', 'PANEL_PROPOSAL', 'AGENT_CREATE', 'AGENT_EDIT', 'AGENT_REPAIR', 'AGENT_LOOP', 'AGENT_EXPLORER', 'IMPROVE'].includes(t)) return 'high';
  if (['CODE_REVIEW', 'TEST_GENERATION'].includes(t)) return 'medium';
  return 'low';
}
