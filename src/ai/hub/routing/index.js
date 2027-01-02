/**
 * Hub routing strategies: free_pool + auto_paid.
 */
import { applyFreePoolStrategy, isFreeModel } from './free-pool.js';
import { rankAutoPaidCandidates, groupByTierForFailover, classifyCooldown, normalizeModelMeta } from './auto-paid.js';

export { applyFreePoolStrategy, rankAutoPaidCandidates, groupByTierForFailover, classifyCooldown, normalizeModelMeta };
export { isFreeModel, collectFreePool, isExcludedFromDefaultFreePool, EXCLUDED_FREE_POOL_PROVIDERS, GROQ_MAX_SAFE_INPUT_TOKENS } from './free-pool.js';

/**
 * Apply unified routing strategy to candidate picks from hub.candidates().
 */
export function routeCandidates(picks, opts = {}) {
  const {
    strategy = 'auto', // 'free_pool' | 'auto_paid' | 'auto'
    freeOnly = false,
    preferFreeInAuto = undefined,
    providerFreeMode = null,
    preferredProvider = '',
    allowCrossProvider = false,
    autoTier = '',
    task = 'USER_CHAT',
    prompt = '',
    profile = 'balanced',
    requireVision = false,
    requireTools = false,
    maxCostPerTurn = null,
    explicitModel = false,
    estimatedInputTokens = undefined,
    sensitiveData = false,
    rateTracker = null,
    includeTrial = false,
    now = Date.now(),
  } = opts;

  if (!Array.isArray(picks) || !picks.length) return [];
  if (explicitModel) {
    return picks.slice(0, 1).map((p) => ({ ...p, selectedReason: 'explicit model lock', pool: 'manual' }));
  }

  const prefProv = String(preferredProvider || '').trim().toLowerCase();
  let scopedPicks = picks;
  if (prefProv && !allowCrossProvider) {
    scopedPicks = picks.filter((p) => {
      const prov = String(p?.conn?.provider || p?.provider || '').toLowerCase();
      const cid = String(p?.conn?.id || '').toLowerCase();
      return prov === prefProv || cid === prefProv;
    });
  }
  if (!scopedPicks.length) return [];

  const freeMap = providerFreeMode && typeof providerFreeMode === 'object' ? providerFreeMode : {};
  const isProvFree = (prov) => Boolean(freeOnly || freeMap[String(prov || '').toLowerCase()]);

  // Strictly strip paid models for any provider with free optimization enabled (no paid fallback)
  const filteredPicks = scopedPicks.filter((p) => {
    const prov = String(p?.conn?.provider || p?.provider || '').toLowerCase();
    if (!isProvFree(prov)) return true;
    const modelObj = {
      id: p.model || p.id,
      provider: prov,
      type: p.type || p.modelType,
      capabilities: p.capabilities,
      pricing: p.pricing,
      pricingTiers: p.pricingTiers || p.pricingTier,
      contextWindow: p.contextWindow,
      isFree: p.isFree,
      source: p.source,
      local: p.local,
    };
    return isFreeModel(modelObj, prov, { includeTrial: includeTrial || Boolean(prefProv && prov === prefProv) || Boolean(freeMap[prov]) });
  });
  if (!filteredPicks.length) return [];

  const effectiveProfile = autoTier === 'max'
    ? 'strong'
    : (autoTier === 'medium' ? 'economy' : profile);

  const freeOpts = {
    freeOnly: true,
    task,
    prompt,
    estimatedInputTokens,
    sensitiveData,
    rateTracker,
    includeTrial: includeTrial || Boolean(prefProv && isProvFree(prefProv)),
    requireTools: Boolean(requireTools),
    now,
  };

  const shouldPrependFreeInAuto = typeof preferFreeInAuto === 'boolean'
    ? preferFreeInAuto
    : (effectiveProfile === 'economy' || effectiveProfile === 'cost_first' || effectiveProfile === 'balanced');

  let result;
  if (strategy === 'free_pool' || freeOnly || (prefProv && !allowCrossProvider && isProvFree(prefProv))) {
    result = applyFreePoolStrategy(filteredPicks, freeOpts);
  } else {
    const ranked = rankAutoPaidCandidates(filteredPicks, {
      profile: effectiveProfile,
      task,
      prompt,
      requireVision,
      requireTools,
      maxCostPerTurn,
      estimatedInputTokens,
    });
    const ordered = groupByTierForFailover(ranked);
    result = (strategy === 'auto' && shouldPrependFreeInAuto)
      ? applyFreePoolStrategy(ordered, { ...freeOpts, freeOnly: false })
      : ordered;
  }

  // When cross-provider failover is explicitly allowed, always try preferredProvider first
  if (prefProv && allowCrossProvider && result.length > 1) {
    const mine = [];
    const others = [];
    for (const p of result) {
      const prov = String(p?.conn?.provider || p?.provider || '').toLowerCase();
      const cid = String(p?.conn?.id || '').toLowerCase();
      if (prov === prefProv || cid === prefProv) mine.push(p);
      else others.push(p);
    }
    if (mine.length) return [...mine, ...others];
  }
  return result;
}
