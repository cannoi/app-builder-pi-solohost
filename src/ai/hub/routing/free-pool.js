/**
 * free_pool — SINGLE SOURCE for free-model detection & task-aware ranking across providers.
 * Callers must go through routeCandidates() / applyFreePoolStrategy().
 */
import {
  EXCLUDED_FREE_POOL_PROVIDERS,
  getProviderDefinition,
  resolveProviderIdAlias,
} from '../../../shared/ai/providerDefinitions.js';
import { catalogEntry } from '../catalog.js';
import { isChatCapableModelId, isNonLlmModelMeta, modelSupportsTools } from '../registry.js';

export const GROQ_MAX_SAFE_INPUT_TOKENS = 6000;
export const LONG_CONTEXT_MIN_TOKENS = 32000;

export { EXCLUDED_FREE_POOL_PROVIDERS };

export function isLlmChatModel(model = {}) {
  if (!model || typeof model !== 'object') return false;
  if (isNonLlmModelMeta(model)) return false;
  const id = String(model.id || model.name || model.model || '').replace(/^models\//, '').trim();
  if (!id) return false;
  return isChatCapableModelId(id);
}

export function isExcludedFromDefaultFreePool(provider = '') {
  const raw = String(provider || '').trim().toLowerCase();
  if (!raw) return false;
  const canonical = resolveProviderIdAlias(raw);
  if (EXCLUDED_FREE_POOL_PROVIDERS.has(raw) || EXCLUDED_FREE_POOL_PROVIDERS.has(canonical)) return true;
  const cat = catalogEntry(raw) || catalogEntry(canonical);
  if (cat?.ended) return true;
  if (cat?.excludedFromDefaultFreePool && ['paid', 'trial', 'one_time_credit', 'limited'].includes(cat.tierType)) {
    return true;
  }
  return false;
}

export function isOpenRouterFreeModel(model = {}) {
  const id = String(model.id || model.name || '').toLowerCase();
  if (id === 'openrouter/free' || id.endsWith(':free') || id.includes(':free')) return true;
  const pricing = model.pricing || model.price || {};
  const prompt = Number(pricing.prompt ?? pricing.input ?? model.promptPrice ?? NaN);
  const completion = Number(pricing.completion ?? pricing.output ?? model.completionPrice ?? NaN);
  // OpenRouter uses -1 for variable/dynamic PAID routers (e.g. openrouter/auto-code, pareto-code, jev-router).
  // Only exact 0/0 pricing is genuinely free.
  if (Number.isFinite(prompt) && Number.isFinite(completion)) {
    return prompt === 0 && completion === 0;
  }
  if (model.isFree === false || model.free === false) return false;
  if (model.isFree === true || model.free === true) return true;
  return false;
}

export function contextWindowOf(model = {}) {
  return Number(
    model.contextWindow || model.context_length || model.context_window || model.max_context_length || 0,
  ) || 0;
}

export function providerPrivacyMeta(provider = '') {
  const def = getProviderDefinition(provider);
  const cat = catalogEntry(provider);
  return {
    tierType: def?.tierType || cat?.tierType || 'unknown',
    freeTier: def?.freeTier || cat?.freeOffer || '',
    rateLimitHint: def?.rateLimitHint || cat?.rateLimitHint || '',
    trainsOnPrompts: typeof def?.trainsOnPrompts === 'boolean'
      ? def.trainsOnPrompts
      : Boolean(cat?.trainsOnPrompts),
    dataTrainingWarning: def?.dataTrainingWarning || cat?.dataTrainingWarning || '',
    maxRecommendedInputTokens: def?.maxRecommendedInputTokens || null,
    excludedFromDefaultFreePool: Boolean(def?.excludedFromDefaultFreePool || cat?.excludedFromDefaultFreePool),
  };
}

export function isFreeModel(model = {}, provider = '', { includeTrial = false } = {}) {
  const p = String(provider || model.provider || '').trim().toLowerCase();
  const canonical = resolveProviderIdAlias(p);
  if (!isLlmChatModel(model)) return false;

  const def = getProviderDefinition(canonical);
  const cat = catalogEntry(p) || catalogEntry(canonical);
  if (EXCLUDED_FREE_POOL_PROVIDERS.has(p) || EXCLUDED_FREE_POOL_PROVIDERS.has(canonical) || cat?.ended) {
    return false;
  }

  if (canonical === 'ollama' || canonical === 'lmstudio' || model.source === 'local' || model.local === true) {
    return true;
  }

  const tierType = def?.tierType || cat?.tierType || 'unknown';
  if (tierType === 'paid') return false;
  if ((tierType === 'trial' || tierType === 'one_time_credit' || tierType === 'limited') && !includeTrial) {
    return false;
  }

  if (canonical === 'openrouter') {
    return isOpenRouterFreeModel(model);
  }
  if (isOpenRouterFreeModel(model)) return true;
  if (model.isFree === false || model.free === false) return false;

  if (tierType === 'permanent_free') {
    if (canonical === 'groq' || canonical === 'cloudflare-workers-ai') return true;
    if (canonical === 'gemini') {
      const id = String(model.id || model.name || '').toLowerCase();
      if (!id || /flash|gemma|free/i.test(id)) return true;
    }
  }

  const pricing = model.pricing || {};
  const prompt = Number(pricing.prompt ?? pricing.input ?? NaN);
  const completion = Number(pricing.completion ?? pricing.output ?? NaN);
  if (Number.isFinite(prompt) && Number.isFinite(completion)) {
    if (prompt === 0 && completion === 0) return true;
    return false;
  }
  const tier = String(model.pricingTiers || model.tier || '').toUpperCase();
  if (tier.includes('FREE') || tier === 'LOCAL AI') return true;
  if (includeTrial && (tierType === 'trial' || tierType === 'one_time_credit' || tierType === 'limited')) return true;
  return false;
}

export function rankFreeModels(models = [], {
  task = 'USER_CHAT',
  estimatedInputTokens = 0,
  sensitiveData = false,
  includeTrial = false,
  requireTools = false,
} = {}) {
  const free = (Array.isArray(models) ? models : []).filter((m) => {
    if (!isFreeModel(m, m.provider, { includeTrial })) return false;
    if (requireTools && (m.tools === false || !modelSupportsTools(m, { provider: m.provider }))) return false;
    return true;
  });
  const codingTask = /AGENT|IMPROVE|CODING|DEBUG|ARCH|REPAIR|BUILD/i.test(String(task || ''));
  const est = Math.max(0, Number(estimatedInputTokens || 0));
  const isLongPrompt = est > GROQ_MAX_SAFE_INPUT_TOKENS;
  const scored = free.map((m) => {
    const id = String(m.id || '').toLowerCase();
    const canonical = resolveProviderIdAlias(m.provider);
    const meta = providerPrivacyMeta(canonical);
    const ctx = contextWindowOf(m);
    let score = isLongPrompt ? Math.min(160, ctx / 1000) : Math.min(40, ctx / 1000);
    if (/code|coder|dev|instruct/i.test(id)) score += 45;
    if (codingTask && /code|coder|deepseek|qwen|llama|gemini.*flash|gpt-oss/i.test(id)) score += 70;
    if (/70b|72b|120b|405b|large/i.test(id)) score += 25;
    if (/vision|image/i.test(id)) score -= 25;

    // Prioritize verified / supported native tool-calling models
    const supportsTools = m.tools !== false && modelSupportsTools(m, { provider: canonical });
    if (supportsTools) score += 65;
    if (m.capabilities?.tools?.source === 'probe' && m.capabilities?.tools?.value === true) score += 20;

    // Task-aware free routing
    if (sensitiveData) {
      if (meta.tierType === 'local') score += 500;
      else if (meta.trainsOnPrompts) score -= 250;
    }

    if (!isLongPrompt) {
      // Short / fast prompts -> prefer Groq when safely below TPM cap
      if (canonical === 'groq') score += 160;
      if (meta.tierType === 'local' && /CHAT|BRIEF/i.test(String(task || ''))) score += 60;
    } else {
      // Long / multi-file prompts -> prefer Gemini Flash free or OpenRouter :free >= 32K
      if (canonical === 'groq') score -= 400;
      if (canonical === 'gemini' && /flash/i.test(id)) score += 120;
      if (canonical === 'openrouter' && ctx >= LONG_CONTEXT_MIN_TOKENS) score += 95;
      if (ctx > 0 && ctx < LONG_CONTEXT_MIN_TOKENS) score -= 60;
    }

    // OpenRouter auto-free router as single-key fallback, behind concrete :free coding models when present
    if (id === 'openrouter/free') score += codingTask ? 10 : 40;
    if (id.startsWith('~')) score -= 80;
    if ((codingTask || /EVAL|VISUAL|INTENT/i.test(String(task || ''))) && /(?:^|[\/\-_:.])(1\.7b|2b|3b|nano|mini|tiny|toolcall)(?:$|[\/\-_:.])/i.test(id)) score -= 55;
    // Slight preference for permanent free over trial/one_time_credit/conditional
    if (meta.tierType === 'permanent_free') score += 20;
    if (meta.tierType === 'trial' || meta.tierType === 'one_time_credit' || meta.tierType === 'limited') score -= 35;

    // Health-aware scoring: prefer low error rate & fast response, demote HALF_OPEN / flaky models
    if (m.circuitState === 'HALF_OPEN') score -= 30;
    if (m.ewma && m.ewma.calls >= 2) {
      if (Number(m.ewma.errorRate) > 0.35) score -= Math.round(Number(m.ewma.errorRate) * 90);
      else if (Number(m.ewma.errorRate) === 0) score += 15;
      if (Number(m.ewma.latencyMs) > 0 && Number(m.ewma.latencyMs) < 3500) score += 10;
    }

    return { model: m, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.model);
}

/** @deprecated use rankFreeModels */
export function rankOpenRouterFreeModels(models, opts) {
  return rankFreeModels(models, opts);
}

function estimateTokensFromPrompt(prompt, explicitTokens) {
  const n = Number(explicitTokens);
  if (Number.isFinite(n) && n >= 0) return Math.round(n);
  return Math.ceil(String(prompt || '').length / 4);
}

function isBlockedByRateTracker(rateTracker, pick, estimatedInputTokens, now) {
  if (!rateTracker || typeof rateTracker.canFit !== 'function') return false;
  const connKey = String(pick.conn?.id || pick.conn?.provider || '');
  const modelKey = `${connKey}:${pick.model}`;
  if (modelKey && rateTracker.canFit(modelKey, estimatedInputTokens, now)?.ok === false) return true;
  if (connKey && rateTracker.canFit(connKey, estimatedInputTokens, now)?.ok === false) return true;
  return false;
}

export function collectFreePool(picks = [], {
  task = 'USER_CHAT',
  prompt = '',
  estimatedInputTokens = undefined,
  sensitiveData = false,
  rateTracker = null,
  includeTrial = false,
  requireTools = false,
  now = Date.now(),
} = {}) {
  const estTokens = estimateTokensFromPrompt(prompt, estimatedInputTokens);
  const free = [];
  for (const pick of picks || []) {
    const provider = String(pick.conn?.provider || pick.provider || '').trim().toLowerCase();
    const canonical = resolveProviderIdAlias(provider);
    if (!includeTrial && isExcludedFromDefaultFreePool(provider)) continue;

    // Proactive TPM guard: never push prompts > 6000 tokens into Groq free tier
    if (canonical === 'groq' && estTokens > GROQ_MAX_SAFE_INPUT_TOKENS) continue;

    // Skip providers/models already cooling down or with remaining quota exhausted
    if (isBlockedByRateTracker(rateTracker, pick, estTokens, now)) continue;

    const model = {
      id: pick.model,
      provider: canonical,
      type: pick.type || pick.modelType,
      capabilities: pick.capabilities,
      pricing: pick.pricing,
      pricingTiers: pick.pricingTiers || pick.pricingTier,
      contextWindow: pick.contextWindow,
      isFree: pick.isFree,
      tools: pick.tools,
      source: pick.source,
      local: pick.local,
    };
    if (!isFreeModel(model, canonical, { includeTrial })) continue;
    if (requireTools && (pick.tools === false || !modelSupportsTools(model, { provider: canonical }))) continue;

    const meta = providerPrivacyMeta(canonical);
    free.push({
      ...pick,
      isFree: true,
      tierType: meta.tierType,
      freeTier: meta.freeTier,
      rateLimitHint: meta.rateLimitHint,
      trainsOnPrompts: meta.trainsOnPrompts,
      dataTrainingWarning: meta.dataTrainingWarning,
      pool: 'free_pool',
      selectedReason: selectedReasonForFree({ ...pick, conn: { ...(pick.conn || {}), provider: canonical } }, task, estTokens, sensitiveData),
    });
  }

  // If sensitive data requested and we have local options, strictly prefer local (drop training providers).
  const hasLocal = free.some((p) => p.tierType === 'local');
  const effective = (sensitiveData && hasLocal)
    ? free.filter((p) => !p.trainsOnPrompts)
    : free;

  const ranked = rankFreeModels(
    effective.map((p) => ({
      id: p.model,
      provider: p.conn?.provider || p.provider,
      type: p.type || p.modelType,
      capabilities: p.capabilities,
      tools: p.tools,
      contextWindow: p.contextWindow || contextWindowOf({ id: p.model }),
      pricing: p.pricing,
      pricingTiers: p.pricingTiers || p.pricingTier || 'FREE',
      source: p.source,
      local: p.local,
      ewma: p.ewma || null,
      circuitState: p.circuitState || 'CLOSED',
      isFree: true,
    })),
    { task, estimatedInputTokens: estTokens, sensitiveData, includeTrial, requireTools },
  );

  const keyOf = (p) => `${resolveProviderIdAlias(p.provider || p.conn?.provider)}:${p.id || p.model}`;
  const order = new Map(ranked.map((m, i) => [keyOf(m), i]));
  effective.sort((a, b) => (order.get(keyOf(a)) ?? 999) - (order.get(keyOf(b)) ?? 999));
  return effective;
}

function selectedReasonForFree(pick, task, estTokens = 0, sensitiveData = false) {
  const p = resolveProviderIdAlias(pick.conn?.provider || pick.provider || '');
  const modelId = String(pick.model || '').toLowerCase();
  if (p === 'ollama' || p === 'lmstudio') {
    return sensitiveData ? `free_pool: local ${p} (private)` : `free_pool: local ${p}`;
  }
  if (modelId === 'openrouter/free') return 'free_pool: OpenRouter openrouter/free router';
  if (modelId.includes(':free')) return estTokens > GROQ_MAX_SAFE_INPUT_TOKENS ? 'free_pool: OpenRouter :free (long context)' : 'free_pool: OpenRouter :free';
  if (p === 'groq') return `free_pool: Groq fast (input~${estTokens} <= ${GROQ_MAX_SAFE_INPUT_TOKENS})`;
  if (p === 'gemini' && estTokens > GROQ_MAX_SAFE_INPUT_TOKENS) return 'free_pool: Gemini Flash free (long context)';
  if (p === 'cloudflare-workers-ai') return 'free_pool: Cloudflare Workers AI (10k Neurons/day)';
  return `free_pool: ${p || 'zero-price'} for ${task}`;
}

export function applyFreePoolStrategy(picks, {
  freeOnly = false,
  task = 'USER_CHAT',
  prompt = '',
  estimatedInputTokens = undefined,
  sensitiveData = false,
  rateTracker = null,
  includeTrial = false,
  requireTools = false,
  now = Date.now(),
} = {}) {
  const list = Array.isArray(picks) ? picks : [];
  const free = collectFreePool(list, { task, prompt, estimatedInputTokens, sensitiveData, rateTracker, includeTrial, requireTools, now });
  if (freeOnly) return free;
  if (!free.length) return list;
  const freeKeys = new Set(free.map((p) => `${p.conn?.id}:${p.model}`));
  const rest = list.filter((p) => !freeKeys.has(`${p.conn?.id}:${p.model}`));
  return [...free, ...rest];
}

/** @deprecated use applyFreePoolStrategy via routeCandidates */
export function preferOpenRouterFreePicks(picks, opts = {}) {
  return applyFreePoolStrategy(picks, {
    freeOnly: Boolean(opts.freeOnly),
    task: opts.task || 'USER_CHAT',
    prompt: opts.prompt || '',
    estimatedInputTokens: opts.estimatedInputTokens,
    sensitiveData: Boolean(opts.sensitiveData),
    rateTracker: opts.rateTracker || null,
    includeTrial: Boolean(opts.includeTrial),
  });
}
