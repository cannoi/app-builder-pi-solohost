#!/usr/bin/env node
/**
 * Import and normalize seed data from a local checkout of awesome-free-ai-apis (CC BY 4.0).
 * Usage: node scripts/import-awesome-free-ai-apis.mjs /tmp/awesome-free-ai-apis
 * Output: src/ai/hub/data/{providers,models,best-picks}-seed.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateCatalogData, isClosedModelReseller } from '../src/ai/hub/catalog-validator.js';
import { mapPricingTier, avatarColorFor } from '../src/ai/hub/health-status.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.resolve(process.argv[2] || '/tmp/awesome-free-ai-apis');
const DATA_DIR = path.join(SRC, 'data');
const OUT_DIR = path.join(ROOT, 'src', 'ai', 'hub', 'data');

const BUILTIN_PROVIDERS = [
  { id: 'gemini', aliasOf: 'google-ai-studio', name: 'Google Gemini', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', website: 'https://ai.google.dev', keyUrl: 'https://aistudio.google.com/apikey', tier: 'renewable', privacyClass: 'MAY_LOG_OR_TRAIN', fallbackModels: [] },
  { id: 'openai', name: 'OpenAI', kind: 'openai', baseUrl: 'https://api.openai.com/v1', website: 'https://platform.openai.com', keyUrl: 'https://platform.openai.com/api-keys', tier: 'paid', privacyClass: 'STANDARD' },
  { id: 'anthropic', name: 'Anthropic', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', website: 'https://console.anthropic.com', keyUrl: 'https://console.anthropic.com/settings/keys', tier: 'paid', privacyClass: 'STANDARD' },
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai', baseUrl: 'https://api.deepseek.com', website: 'https://platform.deepseek.com', keyUrl: 'https://platform.deepseek.com/api_keys', tier: 'paid', privacyClass: 'MAY_LOG_OR_TRAIN' },
  { id: 'openrouter', aliasOf: 'openrouter', name: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', website: 'https://openrouter.ai', keyUrl: 'https://openrouter.ai/keys', tier: 'renewable', privacyClass: 'STANDARD' },
  { id: 'groq', aliasOf: 'groq', name: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', website: 'https://console.groq.com', keyUrl: 'https://console.groq.com/keys', tier: 'renewable', privacyClass: 'STANDARD' },
  { id: 'mistral', name: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', website: 'https://console.mistral.ai', keyUrl: 'https://console.mistral.ai/api-keys', tier: 'unknown', privacyClass: 'STANDARD' },
  { id: 'xai', name: 'xAI', kind: 'openai', baseUrl: 'https://api.x.ai/v1', website: 'https://console.x.ai', keyUrl: 'https://console.x.ai', tier: 'paid', privacyClass: 'STANDARD' },
  { id: 'together', name: 'Together AI', kind: 'openai', baseUrl: 'https://api.together.xyz/v1', website: 'https://api.together.ai', keyUrl: 'https://api.together.ai/settings/api-keys', tier: 'paid', privacyClass: 'STANDARD' },
  { id: 'fireworks', aliasOf: 'fireworks-ai', name: 'Fireworks AI', kind: 'openai', baseUrl: 'https://api.fireworks.ai/inference/v1', website: 'https://fireworks.ai', keyUrl: 'https://fireworks.ai/account/api-keys', tier: 'trial', privacyClass: 'STANDARD' },
  { id: 'cerebras', aliasOf: 'cerebras', name: 'Cerebras', kind: 'openai', baseUrl: 'https://api.cerebras.ai/v1', website: 'https://cloud.cerebras.ai', keyUrl: 'https://cloud.cerebras.ai', tier: 'renewable', privacyClass: 'STANDARD' },
  { id: 'perplexity', name: 'Perplexity', kind: 'openai', baseUrl: 'https://api.perplexity.ai', website: 'https://www.perplexity.ai/settings/api', keyUrl: 'https://www.perplexity.ai/settings/api', tier: 'paid', privacyClass: 'STANDARD' },
  { id: 'nvidia', aliasOf: 'nvidia-nim', name: 'NVIDIA NIM', kind: 'openai', baseUrl: 'https://integrate.api.nvidia.com/v1', website: 'https://build.nvidia.com', keyUrl: 'https://build.nvidia.com', tier: 'trial', privacyClass: 'STANDARD' },
  { id: 'cohere', aliasOf: 'cohere', name: 'Cohere', kind: 'openai', baseUrl: 'https://api.cohere.ai/compatibility/v1', website: 'https://dashboard.cohere.com', keyUrl: 'https://dashboard.cohere.com/api-keys', tier: 'renewable', privacyClass: 'STANDARD' },
  { id: 'qwen', aliasOf: 'qwen', name: 'Alibaba Qwen (DashScope)', kind: 'openai', baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', website: 'https://dashscope.console.aliyun.com', keyUrl: 'https://dashscope.console.aliyun.com/apiKey', tier: 'trial', privacyClass: 'STANDARD' },
  { id: 'ollama', name: 'Ollama (Local)', kind: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', website: 'https://ollama.com', keyUrl: '', tier: 'local', privacyClass: 'LOCAL_ONLY', fallbackModels: ['auto'] },
  { id: 'custom', name: 'Custom OpenAI-compatible', kind: 'openai', baseUrl: '', website: '', keyUrl: '', tier: 'unknown', privacyClass: 'STANDARD', fallbackModels: ['auto'] },
];

function inferPrivacyClass(raw) {
  const txt = `${raw?.notes || ''} ${raw?.free_offer || ''} ${raw?.signup || ''}`.toLowerCase();
  if (/train|training|improve (?:our|the) model|may log|public|share prompts|ai horde/.test(txt)) return 'MAY_LOG_OR_TRAIN';
  return 'STANDARD';
}

function makeAvatar(id, name) {
  const clean = String(name || id || 'A').replace(/[^a-zA-Z0-9]/g, '');
  const letter = (clean[0] || 'A').toUpperCase();
  return { letter, color: avatarColorFor(id) };
}

function makeGuide(p) {
  const verified = p.verified || '2026-12-10';
  const website = p.website || p.baseUrl || '';
  const keyUrl = p.keyUrl || website;
  if (p.id === 'ollama') {
    return {
      verified,
      status: 'VERIFIED_GUIDE',
      steps: [
        { key: 'provider.guide.localIntro', url: website },
        { key: 'provider.guide.localInstall', url: website },
        { key: 'provider.guide.localRun', url: '' },
        { key: 'provider.guide.localPull', url: '' },
        { key: 'provider.guide.localEndpoint', url: '' },
        { key: 'provider.guide.localToken', url: '' },
        { key: 'provider.guide.test', url: '' },
        { key: 'provider.guide.done', url: '' },
      ],
    };
  }
  return {
    verified,
    status: p.verified ? 'VERIFIED_GUIDE' : 'UNVERIFIED_GUIDE',
    steps: [
      { key: 'provider.guide.intro', url: website },
      { key: 'provider.guide.openSite', url: website },
      { key: 'provider.guide.register', url: website },
      { key: 'provider.guide.createKey', url: keyUrl },
      { key: 'provider.guide.openKeysPage', url: keyUrl },
      { key: 'provider.guide.pasteKey', url: '' },
      { key: 'provider.guide.test', url: '' },
      { key: 'provider.guide.done', url: '' },
    ],
  };
}

function main() {
  if (!fs.existsSync(DATA_DIR)) {
    console.error(`Missing data directory: ${DATA_DIR}`);
    process.exit(1);
  }
  const rawProviders = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'providers.json'), 'utf8'));
  const rawModels = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'models.json'), 'utf8'));
  const rawBestPicks = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'best-picks.json'), 'utf8'));
  const rawEnded = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'ended.json'), 'utf8'));
  const rawLocal = fs.existsSync(path.join(DATA_DIR, 'local-tools.json'))
    ? JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'local-tools.json'), 'utf8'))
    : [];

  const validation = validateCatalogData({
    providers: rawProviders,
    models: rawModels,
    ended: rawEnded,
    localIds: rawLocal.map((t) => t.id).filter(Boolean),
  });
  console.log(`Source validation: ok=${validation.ok}, errors=${validation.errors.length}, warnings=${validation.warnings.length}`);

  const endedSet = new Set(rawEnded.map((e) => String(e?.name || e?.id || '').trim().toLowerCase()).filter(Boolean));
  const bySourceId = new Map(rawProviders.map((p) => [p.id, p]));
  const aliasToBuiltin = new Map();
  for (const b of BUILTIN_PROVIDERS) {
    if (b.aliasOf && bySourceId.has(b.aliasOf)) aliasToBuiltin.set(b.aliasOf, b.id);
  }

  const providersOut = [];
  const usedIds = new Set();

  // 1. Always preserve all 17 built-in IDs first.
  for (const b of BUILTIN_PROVIDERS) {
    const ext = b.aliasOf ? bySourceId.get(b.aliasOf) : null;
    const isLocal = b.id === 'ollama';
    const rawTier = b.tier === 'paid' ? 'paid' : (ext?.tier || b.tier);
    const entry = {
      id: b.id,
      name: b.name,
      kind: b.kind,
      builtIn: true,
      baseUrl: b.baseUrl || ext?.base_url || '',
      website: b.website || ext?.website || '',
      keyUrl: b.keyUrl || ext?.key_url || ext?.website || '',
      discover: true,
      openaiCompatible: b.kind === 'openai',
      tier: rawTier,
      pricingTier: mapPricingTier(rawTier, { isLocal }),
      tierCaution: rawTier === 'permanent' ? 'check_provider_terms' : null,
      freeOffer: ext?.free_offer || '',
      quota: ext?.quota || '',
      rateLimit: ext?.rate_limit || '',
      signup: {
        summary: ext?.signup || (isLocal ? 'Runs locally on your device' : ''),
        card: ext ? Boolean(ext.card) : false,
        phone: ext ? Boolean(ext.phone) : false,
      },
      privacyClass: ext ? (b.privacyClass === 'MAY_LOG_OR_TRAIN' ? 'MAY_LOG_OR_TRAIN' : inferPrivacyClass(ext)) : b.privacyClass,
      verified: ext?.verified || '2026-12-10',
      flags: Array.isArray(ext?.flags) ? ext.flags : [],
      avatar: makeAvatar(b.id, b.name),
      ...(b.fallbackModels ? { fallbackModels: b.fallbackModels } : {}),
      source: ext ? 'awesome-free-ai-apis+builtin' : 'builtin',
    };
    entry.guide = makeGuide(entry);
    providersOut.push(entry);
    usedIds.add(entry.id);
  }

  // 2. Append validated OpenAI-compatible external providers from awesome-free-ai-apis.
  const skipped = [];
  const unavailableProviders = [];
  for (const p of rawProviders) {
    if (aliasToBuiltin.has(p.id) || usedIds.has(p.id)) continue;
    if (endedSet.has(p.id) || endedSet.has(String(p.name || '').trim().toLowerCase())) {
      skipped.push({ id: p.id, reason: 'ended' });
      continue;
    }
    if (!p.openai_compatible || !p.base_url) {
      const protocolStatus = p.openai_compatible && !p.base_url ? 'needs_endpoint' : 'unsupported_protocol';
      skipped.push({ id: p.id, reason: protocolStatus });
      unavailableProviders.push({
        id: p.id,
        name: p.name,
        protocolStatus,
        openaiCompatible: Boolean(p.openai_compatible),
        baseUrl: p.base_url || '',
        website: p.website || '',
        keyUrl: p.key_url || p.website || '',
        tier: p.tier || 'unknown',
        pricingTier: mapPricingTier(p.tier || 'unknown'),
        freeOffer: String(p.free_offer || '').slice(0, 220),
        notes: protocolStatus === 'needs_endpoint'
          ? 'OpenAI-compatible endpoint requires user-configured baseUrl'
          : 'Uses non-OpenAI native REST/SDK protocol',
      });
      continue;
    }
    if (!/^https:\/\//.test(p.base_url)) {
      skipped.push({ id: p.id, reason: 'non-https-base-url' });
      unavailableProviders.push({
        id: p.id,
        name: p.name,
        protocolStatus: 'non_https',
        openaiCompatible: true,
        baseUrl: p.base_url || '',
        website: p.website || '',
        keyUrl: p.key_url || p.website || '',
        tier: p.tier || 'unknown',
        pricingTier: mapPricingTier(p.tier || 'unknown'),
        freeOffer: String(p.free_offer || '').slice(0, 220),
        notes: 'Non-HTTPS endpoint blocked by default SSRF/TLS policy',
      });
      continue;
    }
    const entry = {
      id: p.id,
      name: p.name,
      kind: 'openai',
      builtIn: false,
      baseUrl: p.base_url,
      website: p.website || '',
      keyUrl: p.key_url || p.website || '',
      discover: true,
      openaiCompatible: true,
      tier: p.tier || 'unknown',
      pricingTier: mapPricingTier(p.tier || 'unknown'),
      tierCaution: p.tier === 'permanent' ? 'check_provider_terms' : null,
      freeOffer: String(p.free_offer || '').slice(0, 260),
      quota: String(p.quota || '').slice(0, 220),
      rateLimit: String(p.rate_limit || '').slice(0, 220),
      signup: {
        summary: String(p.signup || '').slice(0, 160),
        card: Boolean(p.card),
        phone: Boolean(p.phone),
      },
      privacyClass: inferPrivacyClass(p),
      verified: p.verified || '2026-12-10',
      flags: Array.isArray(p.flags) ? p.flags : [],
      avatar: makeAvatar(p.id, p.name),
      source: 'awesome-free-ai-apis',
    };
    entry.guide = makeGuide(entry);
    providersOut.push(entry);
    usedIds.add(entry.id);
  }

  // 3. Normalize models linked to exported providers (drop closed-model resellers).
  const modelsOut = [];
  for (const m of rawModels) {
    const mappedProv = aliasToBuiltin.get(m.provider) || m.provider;
    if (!usedIds.has(mappedProv)) continue;
    if (isClosedModelReseller(mappedProv, `${m.name || ''} ${m.id || ''}`)) continue;
    const id = String(m.id || m.name || '').trim();
    if (!id) continue;
    modelsOut.push({
      provider: mappedProv,
      id,
      name: String(m.name || id),
      family: String(m.family || id.split(':')[0]).toLowerCase(),
      type: String(m.type || 'chat').toLowerCase(),
      contextWindow: Number(m.context || 0) || null,
      vision: Boolean(m.vision),
      source: 'catalog',
    });
  }

  // 4. Map best-picks to exported provider ids.
  const nameToId = new Map(providersOut.map((p) => [p.name.toLowerCase(), p.id]));
  const bestPicksOut = rawBestPicks.map((bp) => {
    const provLower = String(bp.provider || '').toLowerCase();
    let providerId = nameToId.get(provLower) || '';
    if (!providerId) {
      const hit = providersOut.find((p) => provLower.includes(p.id.replace(/-/g, ' ')) || p.name.toLowerCase().includes(provLower) || (provLower.includes('google ai studio') && p.id === 'gemini'));
      providerId = hit?.id || '';
    }
    return {
      need: String(bp.need || ''),
      provider: String(bp.provider || ''),
      providerId,
      signup: String(bp.signup || ''),
      limits: String(bp.limits || '').slice(0, 220),
      models: String(bp.models || ''),
    };
  }).filter((bp) => bp.providerId);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const meta = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    attribution: {
      name: 'Awesome Free AI APIs by @RitOnchain',
      url: 'https://github.com/RitOnchain/awesome-free-ai-apis',
      license: 'CC BY 4.0',
      modifications: 'Normalized to App Builder AIProviderHub schema; merged with built-in providers; filtered ended & non-HTTPS entries; added local avatars, privacy classes, and 8-step guide metadata.',
    },
  };

  const endedProviders = rawEnded.map((e) => ({
    id: String(e.id || e.name || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, ''),
    name: String(e.name || e.id || ''),
    protocolStatus: 'ended',
    endedAt: String(e.ended || e.date || ''),
    reason: String(e.reason || e.note || 'Free tier discontinued or shut down').slice(0, 220),
    website: String(e.website || ''),
  }));

  fs.writeFileSync(path.join(OUT_DIR, 'providers-seed.json'), JSON.stringify({
    ...meta,
    count: providersOut.length,
    providers: providersOut,
    unavailableProviders,
    endedProviders,
  }, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'models-seed.json'), JSON.stringify({ ...meta, count: modelsOut.length, models: modelsOut }, null, 2));
  fs.writeFileSync(path.join(OUT_DIR, 'best-picks-seed.json'), JSON.stringify({ ...meta, count: bestPicksOut.length, picks: bestPicksOut }, null, 2));
  console.log(`Exported ${providersOut.length} providers (${unavailableProviders.length} unavailable/protocol, ${endedProviders.length} ended), ${modelsOut.length} models, ${bestPicksOut.length} best picks.`);
}

main();
