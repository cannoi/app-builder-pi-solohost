const KEBAB_RE = /^[a-z0-9-]+$/;
const URL_RE = /^https?:\/\/[^\s]+$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const CLOSED_MODEL_RE = /\b(claude|gpt-[4-9](?!-?oss)|gpt-4o|grok|o[134]-)/i;
const OWNER_OK = new Set(['google-ai-studio', 'google-vertex-ai-express-mode', 'vercel-ai-gateway', 'anthropic', 'openai', 'xai', 'gemini']);
const ALLOWED_TIERS = new Set(['permanent', 'renewable', 'trial', 'paid', 'local', 'unknown']);
const STALE_DAYS = 45;

export function daysSinceDate(dateStr, now = Date.now()) {
  if (!DATE_RE.test(String(dateStr || ''))) return Infinity;
  const ts = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(ts)) return Infinity;
  return Math.floor((now - ts) / 86_400_000);
}

/**
 * Validate provider + model catalog datasets (ported from awesome-free-ai-apis validate.py).
 * Returns { ok, errors[], warnings[], rejectedIds[] }.
 */
export function validateCatalogData({ providers = [], models = [], ended = [], localIds = [] } = {}, { now = Date.now() } = {}) {
  const errors = [];
  const warnings = [];
  const seen = new Set();
  const endedNames = new Set((ended || []).map((e) => String(e?.name || e?.id || '').trim().toLowerCase()).filter(Boolean));
  const localSet = new Set(localIds || []);

  for (const p of providers || []) {
    const pid = String(p?.id || '?');
    if (!KEBAB_RE.test(pid)) errors.push(`${pid}: id must be lowercase-kebab-case`);
    if (seen.has(pid)) errors.push(`${pid}: duplicate id`);
    seen.add(pid);

    const tier = String(p?.tier || '').toLowerCase();
    if (!ALLOWED_TIERS.has(tier)) errors.push(`${pid}: invalid tier '${tier}'`);

    const nameKey = String(p?.name || '').trim().toLowerCase();
    const isBuiltInPaid = Boolean(p?.builtIn && tier === 'paid');
    if (!isBuiltInPaid && (endedNames.has(pid) || (nameKey && endedNames.has(nameKey)))) {
      errors.push(`${pid}: provider appears in ended list`);
    }

    for (const k of ['website', 'key_url', 'base_url', 'native_url', 'anthropic_url', 'baseUrl', 'docsUrl', 'keyUrl']) {
      const val = p?.[k];
      if (val && !URL_RE.test(String(val))) errors.push(`${pid}: ${k} is not a valid http(s) URL`);
    }

    const isLocal = tier === 'local' || localSet.has(pid) || p?.id === 'ollama' || p?.id === 'custom';
    if (!isLocal && !p?.website && !p?.docsUrl) errors.push(`${pid}: website is required`);

    if (!isLocal) {
      if (!DATE_RE.test(String(p?.verified || ''))) {
        errors.push(`${pid}: verified must be YYYY-MM-DD`);
      } else {
        const age = daysSinceDate(p.verified, now);
        if (age > STALE_DAYS) warnings.push(`${pid}: verified date ${p.verified} is ${age} days old (> ${STALE_DAYS}d)`);
      }
    }

    if (p?.openai_compatible && !p?.base_url && !p?.baseUrl && !(Array.isArray(p?.flags) && p.flags.includes('limited-time'))) {
      errors.push(`${pid}: OpenAI-compatible provider needs a base_url`);
    }

    const hasOfferInfo = Boolean(p?.free_offer || p?.freeOffer || p?.quota || p?.rate_limit || p?.rateLimit);
    if (!isLocal && !hasOfferInfo && tier !== 'paid' && tier !== 'unknown') {
      errors.push(`${pid}: missing free_offer or quota description`);
    }
  }

  for (const m of models || []) {
    const prov = String(m?.provider || '');
    if (!seen.has(prov) && !localSet.has(prov)) {
      errors.push(`model ${m?.name || m?.id}: unknown provider '${prov}'`);
      continue;
    }
    if (!m?.name && !m?.id) errors.push(`model on ${prov}: missing name/id`);
    if (seen.has(prov) && !OWNER_OK.has(prov) && CLOSED_MODEL_RE.test(`${m?.name || ''} ${m?.id || ''}`)) {
      errors.push(`model ${m?.name || m?.id} on ${prov}: closed-model reseller not allowed`);
    }
  }

  return { ok: errors.length === 0, errors, warnings, providerCount: seen.size, modelCount: (models || []).length };
}

export function isClosedModelReseller(providerId, modelText) {
  if (OWNER_OK.has(String(providerId || '').toLowerCase())) return false;
  return CLOSED_MODEL_RE.test(String(modelText || ''));
}
