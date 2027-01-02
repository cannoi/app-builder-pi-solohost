/**
 * Single source of truth for AI model strength tiers (v1.41.6).
 *
 * Tiers:
 *   S (4): Flagship coding / agent models
 *   A (3): Strong, fast coding / tool-calling models
 *   B (2): Medium models
 *   C (1): Light / last-resort models (router/summary, or budget fallback with user notice)
 */

export const TIER_RANK = Object.freeze({ S: 4, A: 3, B: 2, C: 1 });

export const AGENT_STRENGTH_TASKS = new Set([
  'AGENT_CREATE',
  'AGENT_EDIT',
  'AGENT_REPAIR',
  'AGENT_LOOP',
  'AGENT_EXPLORER',
  'IMPROVE',
  'PRODUCT_PLANNING',
  'PROJECT_ANALYSIS',
  'IDEA_ANALYSIS',
  'PANEL_PLANNING',
  'PANEL_BRIEF',
  'PANEL_PROPOSAL',
  'CODING',
  'DEBUGGING',
  'ARCHITECTURE',
  'SECURITY',
]);

export const LIGHT_OK_TASKS = new Set([
  'ROUTER',
  'PREFLIGHT',
  'CLASSIFY',
  'SUMMARY',
  'DESCRIBE',
  'TRANSLATE',
]);

export const BUDGET_MODE_NOTICE_VI = 'Đang dùng chế độ tiết kiệm, kết quả có thể chưa đẹp';
export const BUDGET_MODE_NOTICE_EN = 'Running in economy mode — results may be less polished.';

const NON_CODING_SPECIALIZED_RE = /(?:^|[\/\-_:.])(ocr|voxtral|orpheus|vibe-cli|parse-v\d*|tiny-aya|aya-vision|command-a-vision|agnes-image|agnes-sys1|safeguard|embed(?:ding|qa|dings)?|rerank(?:er)?|moderation|tts|transcri\w*|whisper|audio|speech|voice|lyria|music|imagen|veo|sora|video|batch|tee)(?:$|[\/\-_:.0-9])/i;

const LAST_RESORT_RE = /(?:^|[\/\-_:.])(command-a-reasoning|command-r-plus-08-2024-reasoning|koboldcpp)(?:$|[\/\-_:.])/i;

const TIER_C_RE = /(?:^|[\/\-_:.])(flash-lite(?:-latest|-preview)?|lite|nano|tiny|micro|inkling|scaledown|toolcall-fast|0\.5b|1b|1\.5b|2b|3b|4b|5b|6b|7b|8b|9b|10b|12b|13b|14b|phi-?2|phi-?3|phi-?4-mini|tinyllama|koboldcpp|command-a-reasoning|command-r-plus-08-2024-reasoning|command-r7b|command-light|allam-2-7b|north-mini-code|debug-|abliterated|lunaris|stheno|lumimaid|magnum)(?:$|[\/\-_:.])/i;

const WEAK_CODING_EXTRA_RE = /(?:^|[\/\-_:.])(mini|haiku|gemma-2(?:b|9b|27b)?|gemma-3-(?:1b|4b|12b|27b)|gemma-4-(?:e2b|e4b|12b)|llama-3\.2-(?:1b|3b)|mistral-ocr|voxtral|orpheus|vibe-cli|parse-v\d*|tiny-aya|safeguard|agnes-image|agnes-sys1)(?:$|[\/\-_:.])/i;

const TIER_S_RE = /(?:^|[\/\-_:.])(claude-(?:opus|sonnet)-(?:4|5)(?:\.\d+)?|claude-(?:4|5)-(?:opus|sonnet)|(?:opus|sonnet)-(?:4|5)(?:\.\d+)?|gpt-5|gemini-2\.5-pro|gemini-3(?:\.\d+)?-pro|deepseek-(?:chat|v3(?:\.\d+)?|v4(?:\.\d+)?(?!-flash))|grok-4|qwen3-coder-(?:480b|235b|plus|max|large)|kimi-k2|glm-4\.6)(?:$|[\/\-_:.a-z0-9])/i;

const TIER_A_RE = /(?:^|[\/\-_:.])(gemini-2\.5-flash(?!-lite)|gemini-3(?:\.\d+)?-flash(?!-lite)|gpt-4\.1(?!-mini|-nano)|gpt-4o(?!-mini)|gpt-oss-120b|deepseek-v4(?:\.\d+)?-flash(?!-lite)|qwen3-(?:235b|coder-flash|coder)|qwen3\.?5?-coder(?:-flash)?|qwen3\.8|qwen2\.5-coder-32b|llama-3\.3-70b|llama-4-(?:maverick|scout)|mistral-large|devstral|codestral|claude-(?:3\.5|3\.7)-sonnet|grok-3|o3|o4)(?:$|[\/\-_:.a-z0-9])/i;

const TIER_B_RE = /(?:^|[\/\-_:.])(mini|haiku|mistral-small|ministral|30b|32b|24b|gemini-2\.0-flash(?!-lite)|gpt-oss-20b)(?:$|[\/\-_:.])/i;

export function modelIdClean(modelId = '') {
  return String(modelId || '').replace(/^models\//, '').trim().toLowerCase();
}

export function isNonCodingOrSpecializedModel(modelId = '') {
  const n = modelIdClean(modelId);
  if (!n || n === 'auto') return false;
  if (/:(?:batch|tee|image)$/i.test(n)) return true;
  return NON_CODING_SPECIALIZED_RE.test(n);
}

export function isLastResortModel(modelId = '') {
  return LAST_RESORT_RE.test(modelIdClean(modelId));
}

export function isWeakCodingModel(modelId = '') {
  const n = modelIdClean(modelId);
  if (!n) return false;
  if (n === 'auto') return false;
  return isNonCodingOrSpecializedModel(n) || TIER_C_RE.test(n) || WEAK_CODING_EXTRA_RE.test(n);
}

export function modelTier(modelId = '') {
  const n = modelIdClean(modelId);
  if (!n) return 'B';
  if (n === 'auto') return 'A';
  // Check C-tier & last-resort first so e.g. gemini-2.5-flash-lite is never promoted to A.
  if (TIER_C_RE.test(n)) return 'C';
  // Check S-tier flagship models (excluding mini/nano/lite/haiku variants already caught above or below).
  if (TIER_S_RE.test(n) && !/(?:^|[\/\-_:.])(mini|nano|lite|haiku)(?:$|[\/\-_:.])/i.test(n)) return 'S';
  // Check B-tier before A-tier so gpt-4.1-mini / gpt-4o-mini / claude-haiku stay B.
  if (TIER_B_RE.test(n)) return 'B';
  if (TIER_A_RE.test(n)) return 'A';
  if (/(?:^|[\/\-_:.])(pro|opus|sonnet|70b|120b|235b|405b|480b)(?:$|[\/\-_:.])/i.test(n)) return 'A';
  return 'B';
}

export function modelTierRank(modelId = '') {
  const tier = modelTier(modelId);
  return TIER_RANK[tier] || 2;
}

export function isStrongModel(modelId = '') {
  return modelTierRank(modelId) >= TIER_RANK.A && !isWeakCodingModel(modelId);
}

export const QUALITY_NON_WEAK_TASKS = new Set([
  'PANEL_EVAL',
  'VISUAL_QA_INSPECT',
  'INTENT_FUNCTIONAL_TEST',
  'INTENT_TEST',
]);

export function isAgentStrengthTask(task = '') {
  return AGENT_STRENGTH_TASKS.has(String(task || '').toUpperCase());
}

export function isNonWeakQualityTask(task = '') {
  const u = String(task || '').toUpperCase();
  return AGENT_STRENGTH_TASKS.has(u) || QUALITY_NON_WEAK_TASKS.has(u);
}

export function isTierGapTooLarge(selectedModelId, strongestModelId, minGap = 2) {
  if (!selectedModelId || !strongestModelId) return false;
  return (modelTierRank(strongestModelId) - modelTierRank(selectedModelId)) >= minGap;
}

export function budgetNoticeForModel(modelId = '', lang = 'vi') {
  if (modelTier(modelId) !== 'C' && !isWeakCodingModel(modelId)) return null;
  return String(lang || '').toLowerCase().startsWith('vi') ? BUDGET_MODE_NOTICE_VI : BUDGET_MODE_NOTICE_EN;
}

export const AUTO_TIERS = Object.freeze(['medium', 'strong', 'max']);

export const PLANNING_TASKS = new Set([
  'PANEL_PLANNING',
  'PRODUCT_PLANNING',
  'IDEA_ANALYSIS',
  'PROJECT_ANALYSIS',
  'PANEL_BRIEF',
  'PANEL_PROPOSAL',
  'ARCHITECTURE',
]);

export function normalizeAutoTier(raw = '') {
  const v = String(raw || '').trim().toLowerCase();
  if (AUTO_TIERS.includes(v)) return v;
  return 'medium';
}

export function isPlanningTask(task = '') {
  return PLANNING_TASKS.has(String(task || '').toUpperCase());
}

/**
 * Tier priority order for a given autoTier profile and task.
 *   medium (free-friendly): planning prefers A -> S -> B -> C; execution prefers B -> A -> S -> C
 *   strong:                 planning prefers S -> A -> B -> C; execution prefers A -> B -> S -> C
 *   max (paid-friendly):    all tasks prefer S -> A -> B -> C
 */
export function autoTierOrder(autoTier = 'medium', task = '') {
  const profile = normalizeAutoTier(autoTier);
  const planning = isPlanningTask(task);
  if (profile === 'medium') {
    return planning ? ['A', 'S', 'B', 'C'] : ['B', 'A', 'S', 'C'];
  }
  if (profile === 'strong') {
    return planning ? ['S', 'A', 'B', 'C'] : ['A', 'B', 'S', 'C'];
  }
  return ['S', 'A', 'B', 'C'];
}

export function autoTierPriorityScore(modelId = '', autoTier = 'medium', task = '') {
  const tier = modelTier(modelId);
  const order = autoTierOrder(autoTier, task);
  const idx = order.indexOf(tier);
  return idx >= 0 ? (order.length - idx) : 0;
}

const PUBLIC_QUEUE_PROVIDER_RE = /^(?:ai-horde|horde|koboldcpp|stable-horde)$/i;
const SLOW_EXPERIMENTAL_ALIAS_RE = /(?:^|[\/\-_:.])gemini-4-(?:hydrogen|helium|argon)(?:$|[\/\-_:.])/i;

export function isPublicQueueProvider(provider = '') {
  return PUBLIC_QUEUE_PROVIDER_RE.test(String(provider || '').trim().toLowerCase());
}

export function isUnverifiedPreviewAlias(modelId = '') {
  return SLOW_EXPERIMENTAL_ALIAS_RE.test(modelIdClean(modelId));
}

export function compareModelsForTask(a, b, { task = '', hasEwma = false, preferFast = false, autoTier = 'medium' } = {}) {
  const aId = a?.model || a?.id || '';
  const bId = b?.model || b?.id || '';
  const aLast = isLastResortModel(aId) ? 1 : 0;
  const bLast = isLastResortModel(bId) ? 1 : 0;
  if (aLast !== bLast) return aLast - bLast; // never pick command-a-reasoning unless nothing else exists

  const aPreviewSlow = isUnverifiedPreviewAlias(aId) && a?.verified !== true ? 1 : 0;
  const bPreviewSlow = isUnverifiedPreviewAlias(bId) && b?.verified !== true ? 1 : 0;
  if (aPreviewSlow !== bPreviewSlow) return aPreviewSlow - bPreviewSlow;

  const profile = normalizeAutoTier(autoTier);
  const agentTask = isAgentStrengthTask(task);
  const planning = isPlanningTask(task);
  const isIterativeAgent = agentTask && !planning;
  // Cold-start hygiene: never put slow public-queue providers (e.g. ai-horde ~52s/call) ahead of direct API providers.
  if (isIterativeAgent || preferFast || profile !== 'max') {
    const aProv = a?.conn?.provider || a?.provider || '';
    const bProv = b?.conn?.provider || b?.provider || '';
    const aQueue = isPublicQueueProvider(aProv) ? 1 : 0;
    const bQueue = isPublicQueueProvider(bProv) ? 1 : 0;
    if (aQueue !== bQueue) return aQueue - bQueue;
  }
  if (agentTask || profile !== 'max') {
    // Soft fast-healthy preference (never drops slow/free models):
    // For planning, preferFast, and iterative agent coding/repair loops, prefer healthy fast responders
    // (<=5s EWMA, low error rate) ahead of severely slow (>=12s EWMA) peers so loops don't stall.
    const aHas = a?.ewma?.calls > 0 && a?.ewma?.latencyMs != null;
    const bHas = b?.ewma?.calls > 0 && b?.ewma?.latencyMs != null;
    if ((planning || preferFast || isIterativeAgent) && (aHas || bHas)) {
      const aErr = aHas ? Number(a.ewma.errorRate || 0) : 0;
      const bErr = bHas ? Number(b.ewma.errorRate || 0) : 0;
      const fastCeiling = isIterativeAgent ? 5000 : 15000;
      const slowFloor = isIterativeAgent ? 12000 : 25000;
      const severeFloor = isIterativeAgent ? 20000 : 35000;
      if (aHas && bHas) {
        const aFastHealthy = a.ewma.latencyMs <= fastCeiling && aErr < 0.30 && !isWeakCodingModel(aId);
        const bFastHealthy = b.ewma.latencyMs <= fastCeiling && bErr < 0.30 && !isWeakCodingModel(bId);
        const aSlow = a.ewma.latencyMs >= slowFloor;
        const bSlow = b.ewma.latencyMs >= slowFloor;
        if (aFastHealthy && bSlow) return -1;
        if (bFastHealthy && aSlow) return 1;
      } else if (isIterativeAgent || preferFast) {
        // One-sided EWMA guard: a model already measured >=20s (e.g. gemini-helium / gemini-4-hydrogen)
        // steps behind an unmeasured direct provider so one stalled call doesn't repeat across retries.
        const aSevere = aHas && a.ewma.latencyMs >= severeFloor;
        const bSevere = bHas && b.ewma.latencyMs >= severeFloor;
        if (aSevere && !bSevere) return 1;
        if (bSevere && !aSevere) return -1;
      }
    }
    // Primary sort by tier priority determined by autoTier profile & task role
    const tierDiff = profile === 'max'
      ? (modelTierRank(bId) - modelTierRank(aId))
      : (autoTierPriorityScore(bId, profile, task) - autoTierPriorityScore(aId, profile, task));
    if (tierDiff !== 0) return tierDiff;
    // Secondary: reliability (verified, low errorRate)
    const aVer = a?.verified === true ? 1 : 0;
    const bVer = b?.verified === true ? 1 : 0;
    if (aVer !== bVer) return bVer - aVer;
    const aErr = a?.ewma?.calls > 0 ? Number(a.ewma.errorRate || 0) : 0;
    const bErr = b?.ewma?.calls > 0 ? Number(b.ewma.errorRate || 0) : 0;
    if (Math.abs(aErr - bErr) >= 0.05) return aErr - bErr;
    // Tertiary: latency when measured
    if (a?.ewma?.latencyMs != null && b?.ewma?.latencyMs != null) {
      const lDiff = a.ewma.latencyMs - b.ewma.latencyMs;
      if (Math.abs(lDiff) >= 250) return lDiff;
    }
    return (b?.score || 0) - (a?.score || 0);
  }

  if (preferFast && hasEwma && a?.ewma?.latencyMs != null && b?.ewma?.latencyMs != null) {
    const lDiff = a.ewma.latencyMs - b.ewma.latencyMs;
    if (Math.abs(lDiff) >= 250) return lDiff;
  }
  return (b?.score || 0) - (a?.score || 0);
}

/**
 * Build a flat, deterministic list of models from connected API keys,
 * ranked strictly strongest -> weakest (S -> A -> B -> C) and round-robin
 * interleaved across providers inside each tier.
 */
export function buildInterleavedRankedModels(
  connections = [],
  {
    catalogEntryFn = null,
    isChatCapableFn = null,
    isModelUsableFn = null,
    modelSupportsToolsFn = null,
    now = Date.now(),
  } = {},
) {
  const tierBuckets = { S: new Map(), A: new Map(), B: new Map(), C: new Map() };
  const seenRefs = new Set();

  for (const conn of (Array.isArray(connections) ? connections : [])) {
    if (!conn || !conn.provider) continue;
    const connStatus = String(conn.status || '').toUpperCase();
    const healthState = String(conn.healthState || '').toUpperCase();
    if (connStatus === 'INVALID' || healthState === 'AUTH_ERROR') continue;
    const entry = typeof catalogEntryFn === 'function' ? catalogEntryFn(conn.provider) : null;
    const providerName = conn.displayName || conn.name || entry?.name || conn.provider;
    const connCoolingUntil = Number(conn.quotaCooldownUntil || 0);
    const connCooling = connCoolingUntil > now;
    const rawModels = Array.isArray(conn.models) ? conn.models : [];

    for (const raw of rawModels) {
      const m = typeof raw === 'string' ? { id: raw } : raw;
      const id = String(m?.id || '').replace(/^models\//, '').trim();
      if (!id) continue;
      if (m?.deprecated) continue;
      const isManual = Boolean(m?.manual === true || m?.source === 'manual');
      if (!isManual && typeof isChatCapableFn === 'function' && !isChatCapableFn(id)) continue;

      const ref = `${conn.provider}:${id}`;
      const dedupeKey = `${String(conn.provider).toLowerCase()}:${id.toLowerCase()}`;
      if (seenRefs.has(dedupeKey)) continue;
      seenRefs.add(dedupeKey);

      const tier = modelTier(id);
      const tierRank = modelTierRank(id);
      const modelUsable = typeof isModelUsableFn === 'function' ? isModelUsableFn(m) : (m?.available !== false);
      const modelCoolingUntil = Number(m?.quotaCooldownUntil || 0);
      const coolingUntilMs = Math.max(connCooling ? connCoolingUntil : 0, modelCoolingUntil > now ? modelCoolingUntil : 0);
      const isCooling = coolingUntilMs > now;
      const verified = m?.verified === true;
      const tools = typeof modelSupportsToolsFn === 'function' ? Boolean(modelSupportsToolsFn(m, { provider: conn.provider })) : true;
      const status = isCooling ? 'cooling' : (!modelUsable ? 'unavailable' : (verified ? 'verified' : 'ready'));

      const bucket = tierBuckets[tier] || tierBuckets.B;
      const provKey = String(conn.provider).toLowerCase();
      if (!bucket.has(provKey)) bucket.set(provKey, []);
      bucket.get(provKey).push({
        ref,
        connId: conn.id || conn.provider,
        model: id,
        displayName: String(m?.displayName || id),
        provider: conn.provider,
        providerName,
        tier,
        tierRank,
        verified,
        available: modelUsable && !isCooling,
        coolingUntil: isCooling ? new Date(coolingUntilMs).toISOString() : null,
        tools,
        ...(typeof m?.isFree === 'boolean' ? { isFree: m.isFree } : {}),
        ...(m?.pricing ? { pricing: m.pricing } : {}),
        ...(m?.contextWindow || m?.context_length ? { contextWindow: Number(m.contextWindow || m.context_length) || null } : {}),
        manual: isManual,
        source: m?.source || (isManual ? 'manual' : 'discovery'),
        status,
      });
    }
  }

  const out = [];
  for (const tier of ['S', 'A', 'B', 'C']) {
    const provMap = tierBuckets[tier];
    const groups = [];
    for (const [provKey, items] of provMap.entries()) {
      items.sort((a, b) => {
        if (a.available !== b.available) return a.available ? -1 : 1;
        if (a.verified !== b.verified) return a.verified ? -1 : 1;
        if (a.tools !== b.tools) return a.tools ? -1 : 1;
        return a.model.localeCompare(b.model);
      });
      groups.push({ provKey, items, top: items[0] });
    }
    // Order providers within the tier so verified/available providers lead the round-robin.
    groups.sort((a, b) => {
      if (Boolean(a.top?.available) !== Boolean(b.top?.available)) return a.top?.available ? -1 : 1;
      if (Boolean(a.top?.verified) !== Boolean(b.top?.verified)) return a.top?.verified ? -1 : 1;
      return a.provKey.localeCompare(b.provKey);
    });
    const maxLen = groups.reduce((acc, g) => Math.max(acc, g.items.length), 0);
    for (let i = 0; i < maxLen; i += 1) {
      for (const g of groups) {
        if (i < g.items.length) out.push(g.items[i]);
      }
    }
  }
  return out;
}

