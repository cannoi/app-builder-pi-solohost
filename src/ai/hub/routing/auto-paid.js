/**
 * auto_paid — metadata normalize, difficulty, ranked selection, tiered failover constraints.
 */
import { parseRetryAfterMs, extractRateLimitHeaders } from '../errors.js';
import { getProviderDefinition } from '../../../shared/ai/providerDefinitions.js';

export function normalizeModelMeta(raw = {}, provider = '') {
  const id = String(raw.id || raw.model || raw.name || '').trim();
  const contextWindow = Number(
    raw.contextWindow || raw.context_window || raw.context_length || raw.max_context_length || 0,
  ) || guessContext(id);
  const maxOutputTokens = Number(raw.maxOutputTokens || raw.max_tokens || raw.maxOutput || 0) || Math.min(8192, Math.floor(contextWindow / 4) || 2048);
  const pricing = normalizePricing(raw.pricing || raw.price);
  const capabilities = normalizeCapabilities(raw, id);
  const tier = normalizeTier(raw.tier || raw.strength, id);
  const source = raw.source || ( /ollama|lmstudio/i.test(provider) ? 'local' : (raw.custom ? 'custom' : (raw.synced ? 'synced' : 'builtin')));
  return {
    id,
    provider: provider || raw.provider || '',
    contextWindow,
    maxOutputTokens,
    pricing,
    capabilities,
    tier,
    source,
    pricingTier: raw.pricingTier,
  };
}

function guessContext(id) {
  const s = String(id).toLowerCase();
  if (/claude-3\.5|gpt-4o|gemini-2\.5|gemini-3/.test(s)) return 128000;
  if (/gpt-4\.1|o3|o1/.test(s)) return 200000;
  if (/32k/.test(s)) return 32000;
  if (/16k/.test(s)) return 16000;
  return 8192;
}

function normalizePricing(p) {
  if (!p || typeof p !== 'object') return { prompt: null, completion: null, currency: 'USD' };
  return {
    prompt: numOrNull(p.prompt ?? p.input),
    completion: numOrNull(p.completion ?? p.output),
    currency: p.currency || 'USD',
  };
}

function numOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeCapabilities(raw, id) {
  const s = String(id).toLowerCase();
  const caps = raw.capabilities && typeof raw.capabilities === 'object' ? raw.capabilities : {};
  return {
    coding: Boolean(caps.coding ?? /code|coder|codex|deepseek|devstral|starcoder|claude|gpt-4\.1|gpt-5|gemini-2\.5|gemini-3/i.test(s)),
    reasoning: Boolean(caps.reasoning ?? /o1|o3|o4|r1|reason|thinking|pro|sonnet|opus|deepseek-v[34]/i.test(s)),
    toolCalls: Boolean(caps.toolCalls ?? caps.tools ?? true),
    vision: Boolean(caps.vision ?? /vision|gpt-4o|gpt-4\.1|gpt-5|gemini|claude|llava|omni/i.test(s)),
  };
}

function normalizeTier(explicit, id) {
  const t = String(explicit || '').toLowerCase();
  if (['fast', 'balanced', 'strong'].includes(t)) return t;
  const s = String(id).toLowerCase();
  if (/flash-lite|mini|haiku|nano|tiny|small|1\.7b|2b|3b|4b|7b|8b/.test(s)) return 'fast';
  if (/opus|sonnet-(?:4|5)|claude-(?:3\.5|3\.7|4|5)-sonnet|gpt-4\.1(?!-mini|-nano)|gpt-5|o3|o4|gemini-2\.5-pro|gemini-3(?:\.\d+)?-pro|deepseek-v[34](?!-flash)|qwen3-coder-(?:480b|235b|plus|max)|405b|70b/.test(s)) return 'strong';
  return 'balanced';
}

export function classifyRequestDifficulty(prompt = '', { task = '', images = [] } = {}) {
  const text = String(prompt || '');
  const tokens = Math.ceil(text.length / 4);
  const taskU = String(task || '').toUpperCase();
  if (images?.length || /AGENT|ARCHITECTURE|SECURITY|REPAIR/.test(taskU) || tokens > 6000) return { difficulty: 'complex', estimatedInputTokens: tokens };
  if (/IMPROVE|CODING|DEBUG|PLAN|EVAL|INTENT|VISUAL_QA/.test(taskU) || tokens > 1500) return { difficulty: 'standard', estimatedInputTokens: tokens };
  return { difficulty: 'simple', estimatedInputTokens: tokens };
}

const TIER_ORDER = {
  simple: ['fast', 'balanced', 'strong'],
  standard: ['balanced', 'strong', 'fast'],
  complex: ['strong', 'balanced', 'fast'],
};

export function estimateCostPerTurn(meta, { estimatedInputTokens = 1000, expectedOutputTokens = 800 } = {}) {
  const prompt = meta?.pricing?.prompt;
  const completion = meta?.pricing?.completion;
  if (prompt == null || completion == null || prompt < 0 || completion < 0) return null;
  // pricing often per 1 token or per 1M — treat values < 0.001 as per-token, else per 1M
  const scale = prompt < 0.001 && completion < 0.001 ? 1 : 1 / 1_000_000;
  return (estimatedInputTokens * prompt + expectedOutputTokens * completion) * scale;
}

export function isUltraPremiumModel(id = '') {
  return /(?:gpt-5(?:\.\d+)?(?:-[a-z0-9]+)*-pro|\bo[134]-pro\b|claude-(?:opus|\d+-opus)|(?:^|[\/\-_:])opus-(?:4|5)|luna-pro)/i.test(String(id || ''));
}

export function rankAutoPaidCandidates(picks = [], {
  profile = 'balanced',
  task = 'USER_CHAT',
  prompt = '',
  requireVision = false,
  requireTools = false,
  maxCostPerTurn = null,
  estimatedInputTokens = null,
  allowUltraPremium = false,
} = {}) {
  const { difficulty, estimatedInputTokens: est } = classifyRequestDifficulty(prompt, { task });
  const needTokens = estimatedInputTokens ?? est;
  const tierPref = TIER_ORDER[difficulty] || TIER_ORDER.standard;
  const hasNonUltraCandidate = (picks || []).some((p) => !isUltraPremiumModel(p?.model));

  const enriched = [];
  for (const pick of picks || []) {
    const provider = pick.conn?.provider || pick.provider || '';
    const meta = normalizeModelMeta({
      id: pick.model,
      contextWindow: pick.contextWindow,
      maxOutputTokens: pick.maxOutputTokens,
      pricing: pick.pricing,
      pricingTier: pick.pricingTier,
      capabilities: pick.capabilities,
      tier: pick.tier,
      source: pick.source,
    }, provider);

    if (meta.contextWindow && needTokens && meta.contextWindow < needTokens + 512) continue;
    if (requireVision && !meta.capabilities.vision) continue;
    if (requireTools && meta.capabilities.toolCalls === false) continue;

    // Never silently escalate to ultra-premium models when standard strong/balanced models exist.
    const ultraPremium = isUltraPremiumModel(meta.id);
    if (ultraPremium && !allowUltraPremium && hasNonUltraCandidate && pick.locked !== true) continue;

    const cost = estimateCostPerTurn(meta, { estimatedInputTokens: needTokens });
    if (maxCostPerTurn != null && cost != null && cost > Number(maxCostPerTurn)) continue;

    let score = 0;
    const tierIdx = tierPref.indexOf(meta.tier);
    score += (3 - (tierIdx < 0 ? 2 : tierIdx)) * 40;
    score += Math.min(40, meta.contextWindow / 4000);
    if (meta.capabilities.coding && /CODE|AGENT|IMPROVE|DEBUG|PLAN/i.test(task)) score += 25;
    if (meta.capabilities.reasoning && difficulty === 'complex') score += 20;
    if (profile === 'cost_first' && cost != null) score -= cost * 1000;
    if (profile === 'quality_first' && meta.tier === 'strong') score += 35;
    if (profile === 'strong') {
      if (meta.tier === 'strong') score += 30;
      else if (meta.tier === 'balanced') score += 16;
      // Avoid burning low balances on ultra-expensive $10+/M models when fast value coding models exist,
      // and avoid slow :free aggregator queues when paid models are explicitly active.
      const modelIdLow = String(meta.id || '').toLowerCase();
      const isFreeCandidate = modelIdLow === 'openrouter/free' || modelIdLow.includes(':free') || pick.isFree === true || cost === 0;
      if (isFreeCandidate) score -= 45;
      else if (cost != null && cost > 0) {
        if (cost <= 0.015) score += 22;
        else if (cost > 0.05) score -= Math.min(40, Math.round((cost - 0.05) * 400));
      } else if (ultraPremium || /\bgpt-5\b|-pro$/i.test(modelIdLow)) {
        // Missing pricing metadata on flagship/pro models must never outrank known value coding models.
        score -= 40;
      }
      if (/^(?:openrouter\/free|[^:]+:free)$/i.test(meta.id)) score -= 25;
      if (/(?:flash|coder|sonnet|gpt-4\.1)/i.test(modelIdLow) && !/lite|nano|mini|1\.7b|3b/i.test(modelIdLow)) score += 18;
      // Slightly prefer canonical stable releases over experimental dated snapshots (-0731 / -1214 / -exp)
      if (/(?:-\d{4}|-exp)$/i.test(modelIdLow)) score -= 8;
    }
    if (profile === 'local_first' && meta.source === 'local') score += 50;
    if (profile === 'balanced') score += meta.tier === 'balanced' ? 15 : 0;

    if (pick.ewma?.calls > 0) {
      const errRate = Number(pick.ewma.errorRate || 0);
      const lat = Number(pick.ewma.latencyMs || 0);
      if (errRate >= 0.35) score -= Math.round(errRate * 60);
      if (lat > 0 && lat <= 5000 && errRate < 0.2) score += 14;
      else if (lat >= 20000) score -= 30;
    }

    const def = getProviderDefinition(provider);
    const selectedReason = buildReason({ meta, difficulty, profile, cost, task });
    enriched.push({
      ...pick,
      meta,
      tier: meta.tier,
      source: meta.source,
      tierType: def?.tierType || 'unknown',
      freeTier: def?.freeTier || '',
      rateLimitHint: def?.rateLimitHint || '',
      trainsOnPrompts: Boolean(def?.trainsOnPrompts),
      dataTrainingWarning: def?.dataTrainingWarning || '',
      contextWindow: meta.contextWindow,
      maxOutputTokens: meta.maxOutputTokens,
      score,
      estimatedCost: cost,
      difficulty,
      pool: 'auto_paid',
      selectedReason,
    });
  }

  enriched.sort((a, b) => b.score - a.score);
  // Stable tier groups for failover: same tier first
  return enriched;
}

function buildReason({ meta, difficulty, profile, cost, task }) {
  const bits = [
    `auto_paid`,
    `tier=${meta.tier}`,
    `diff=${difficulty}`,
    `profile=${profile}`,
    meta.source ? `src=${meta.source}` : null,
    cost != null ? `cost~${cost.toFixed?.(6) ?? cost}` : null,
    task ? `task=${task}` : null,
  ].filter(Boolean);
  return bits.join(' · ');
}

/** Group ranked picks so failover stays in-tier before escalating. */
export function groupByTierForFailover(ranked = []) {
  const groups = { strong: [], balanced: [], fast: [], other: [] };
  for (const p of ranked) {
    const t = p.tier || p.meta?.tier || 'other';
    (groups[t] || groups.other).push(p);
  }
  // Order groups by first pick's difficulty preference encoded in order of appearance in ranked
  const seen = [];
  for (const p of ranked) {
    const t = p.tier || p.meta?.tier || 'other';
    if (!seen.includes(t)) seen.push(t);
  }
  const ordered = [];
  for (const t of seen) ordered.push(...(groups[t] || []));
  return ordered;
}

export function classifyCooldown(error) {
  const status = Number(error?.status || error?.statusCode || 0);
  const code = String(error?.code || '').toUpperCase();
  const msg = String(error?.message || '');
  const headers = error?.headers || null;
  const retryAfterMs = parseRetryAfterMs(error, headers);
  const rateLimits = extractRateLimitHeaders(headers);

  const isModelScoped403 = status === 403
    && error?.classify?.accountWide !== true
    && error?.classify?.subCode !== 'MANAGEMENT_KEY'
    && (
      error?.classify?.accountWide === false
      || error?.scope === 'model'
      || /for this (?:specific )?model|model.*forbidden|in your region|not available in your region/i.test(msg)
    )
    && !/invalid api key|unauthorized|is_management_key|management[_\s-]*key|provisioning[_\s-]*key|cannot[_\s-]*call[_\s-]*ai[_\s-]*models|verified[_\s-]*payment[_\s-]*card/i.test(msg);
  if (isModelScoped403) {
    return {
      kind: 'permission',
      code: 'model_forbidden',
      retryable: true,
      ms: 5 * 60 * 1000,
      markProvider: false,
      reason: 'model_forbidden',
      rateLimits,
    };
  }
  const isAccountAuth = status === 401
    || status === 403
    || code.includes('AUTH')
    || Boolean(error?.classify?.accountWide)
    || error?.classify?.subCode === 'MANAGEMENT_KEY'
    || /invalid api key|unauthorized|forbidden|is_management_key|management[_\s-]*key|provisioning[_\s-]*key|cannot[_\s-]*call[_\s-]*ai[_\s-]*models|verified[_\s-]*payment[_\s-]*card/i.test(msg);
  if (isAccountAuth) {
    return {
      kind: 'auth',
      code: 'auth_or_billing_error',
      retryable: false,
      ms: 60 * 60 * 1000,
      markProvider: true,
      reason: 'auth',
      rateLimits,
    };
  }
  if (status === 402 || /quota|billing|payment|insufficient/i.test(msg) || code.includes('QUOTA')) {
    return {
      kind: 'billing',
      code: 'auth_or_billing_error',
      retryable: false,
      ms: 60 * 60 * 1000,
      markProvider: true,
      reason: 'quota_exceeded',
      rateLimits,
    };
  }
  if ([429, 502, 503, 504].includes(status) || /timeout|timed ?out|rate.?limit|temporarily/i.test(msg)) {
    const defaultMs = status === 429 ? 3 * 60 * 1000 : 2 * 60 * 1000;
    const ms = retryAfterMs > 0 ? retryAfterMs : defaultMs;
    return {
      kind: 'transient',
      code: status === 429 ? 'rate_limited' : 'transient_error',
      retryable: true,
      ms,
      markProvider: false,
      reason: status === 429 ? 'rate_limit' : 'transient',
      retryAfterMs,
      rateLimits,
      cooldownSource: retryAfterMs > 0 ? 'retry-after' : 'default-short',
    };
  }
  if (status === 404) {
    return {
      kind: 'not_found',
      code: 'model_not_found',
      retryable: true,
      ms: 5 * 60 * 1000,
      markProvider: false,
      reason: 'not_found',
      rateLimits,
    };
  }
  return {
    kind: 'other',
    code: 'transient_other',
    retryable: true,
    ms: 2 * 60 * 1000,
    markProvider: false,
    reason: 'other',
    rateLimits,
  };
}
