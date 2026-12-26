import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapPricingTier, avatarColorFor } from './health-status.js';
import { validateCatalogData } from './catalog-validator.js';

const DATA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'data');

const FALLBACK_BUILTIN = [
  { id: 'gemini', name: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', discover: true, tier: 'renewable', pricingTier: 'FREE TIER', privacyClass: 'MAY_LOG_OR_TRAIN', builtIn: true },
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'anthropic', name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'MAY_LOG_OR_TRAIN', builtIn: true },
  { id: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', discover: true, tier: 'renewable', pricingTier: 'FREE TIER', privacyClass: 'STANDARD', builtIn: true },
  { id: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', discover: true, tier: 'renewable', pricingTier: 'FREE TIER', privacyClass: 'STANDARD', builtIn: true },
  { id: 'mistral', name: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', discover: true, tier: 'renewable', pricingTier: 'FREE TIER', privacyClass: 'STANDARD', builtIn: true },
  { id: 'xai', name: 'xAI', kind: 'openai', baseUrl: 'https://api.x.ai/v1', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'together', name: 'Together AI', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'fireworks', name: 'Fireworks AI', kind: 'openai', baseUrl: 'https://api.fireworks.ai/inference/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD', builtIn: true },
  { id: 'cerebras', name: 'Cerebras', kind: 'openai', baseUrl: 'https://api.cerebras.ai/v1', discover: true, tier: 'renewable', pricingTier: 'FREE TIER', privacyClass: 'STANDARD', builtIn: true },
  { id: 'perplexity', name: 'Perplexity', kind: 'openai', baseUrl: 'https://api.perplexity.ai', discover: true, tier: 'paid', pricingTier: 'PAID', privacyClass: 'STANDARD', builtIn: true },
  { id: 'nvidia', name: 'NVIDIA NIM', kind: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD', builtIn: true },
  { id: 'cohere', name: 'Cohere', kind: 'openai', baseUrl: 'https://api.cohere.ai/compatibility/v1', discover: true, tier: 'renewable', pricingTier: 'FREE TIER', privacyClass: 'STANDARD', builtIn: true },
  { id: 'qwen', name: 'Alibaba Qwen (DashScope)', kind: 'openai', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', discover: true, tier: 'trial', pricingTier: 'TRIAL', privacyClass: 'STANDARD', builtIn: true },
  { id: 'ollama', name: 'Ollama (Local)', kind: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', discover: true, tier: 'local', pricingTier: 'LOCAL AI', privacyClass: 'LOCAL_ONLY', fallbackModels: ['auto'], builtIn: true },
  { id: 'custom', name: 'Custom OpenAI-compatible', kind: 'openai', baseUrl: '', discover: true, tier: 'unknown', pricingTier: 'UNKNOWN', privacyClass: 'STANDARD', fallbackModels: ['auto'], builtIn: true },
];

function safeLoadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
  } catch {
    return fallback;
  }
}

const seedProvidersDoc = safeLoadJson('providers-seed.json', { providers: FALLBACK_BUILTIN, attribution: null });
const seedModelsDoc = safeLoadJson('models-seed.json', { models: [] });
const seedBestPicksDoc = safeLoadJson('best-picks-seed.json', { picks: [] });

function normalizeEntry(p) {
  const id = String(p.id || '').toLowerCase();
  const isLocal = id === 'ollama' || p.tier === 'local';
  const cleanName = String(p.name || id).replace(/[^a-zA-Z0-9]/g, '');
  return {
    ...p,
    id,
    name: p.name || id,
    kind: p.kind || 'openai',
    baseUrl: p.baseUrl || p.base_url || '',
    discover: p.discover !== false,
    pricingTier: p.pricingTier || mapPricingTier(p.tier, { isLocal }),
    privacyClass: p.privacyClass || (isLocal ? 'LOCAL_ONLY' : 'STANDARD'),
    avatar: p.avatar || { letter: (cleanName[0] || 'A').toUpperCase(), color: avatarColorFor(id) },
    builtIn: Boolean(p.builtIn),
  };
}

// Keep all 17 built-in IDs first so legacy selectors/tests see exact compatibility, followed by seed entries.
const loadedList = Array.isArray(seedProvidersDoc.providers) && seedProvidersDoc.providers.length
  ? seedProvidersDoc.providers.map(normalizeEntry)
  : FALLBACK_BUILTIN.map(normalizeEntry);

const builtinIds = new Set(FALLBACK_BUILTIN.map((b) => b.id));
const loadedMap = new Map(loadedList.map((p) => [p.id, p]));
const merged = [];
for (const b of FALLBACK_BUILTIN) {
  merged.push(loadedMap.get(b.id) || normalizeEntry(b));
}
for (const p of loadedList) {
  if (!builtinIds.has(p.id)) merged.push(p);
}

export const FULL_PROVIDER_CATALOG = merged;
export const PROVIDER_CATALOG = merged.filter((p) => p.builtIn);
export const SEED_MODELS = Array.isArray(seedModelsDoc.models) ? seedModelsDoc.models : [];
export const BEST_PICKS = Array.isArray(seedBestPicksDoc.picks) ? seedBestPicksDoc.picks : [];
export const CATALOG_ATTRIBUTION = seedProvidersDoc.attribution || {
  name: 'Awesome Free AI APIs by @RitOnchain',
  url: 'https://github.com/RitOnchain/awesome-free-ai-apis',
  license: 'CC BY 4.0',
};

const MODEL_BY_PROVIDER = new Map();
for (const m of SEED_MODELS) {
  const pid = String(m.provider || '').toLowerCase();
  if (!MODEL_BY_PROVIDER.has(pid)) MODEL_BY_PROVIDER.set(pid, []);
  MODEL_BY_PROVIDER.get(pid).push(m);
}

export function catalogEntry(id) {
  const key = String(id || '').toLowerCase();
  return FULL_PROVIDER_CATALOG.find((p) => p.id === key) || null;
}

export function seedModelsForProvider(id) {
  return MODEL_BY_PROVIDER.get(String(id || '').toLowerCase()) || [];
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
