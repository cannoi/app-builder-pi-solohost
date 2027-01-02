export const HEALTH_STATES = Object.freeze([
  'CONNECTED',
  'HEALTHY',
  'DEGRADED',
  'AUTH_ERROR',
  'QUOTA_EXCEEDED',
  'UNAVAILABLE',
  'UNKNOWN',
]);

export const PRICING_TIERS = Object.freeze([
  'FREE FOREVER',
  'FREE TIER',
  'TRIAL',
  'PAID',
  'LOCAL AI',
  'UNKNOWN',
]);

export const PRIVACY_CLASSES = Object.freeze([
  'LOCAL_ONLY',
  'STANDARD',
  'MAY_LOG_OR_TRAIN',
]);

export function mapPricingTier(rawTier, { isLocal = false } = {}) {
  if (isLocal) return 'LOCAL AI';
  const t = String(rawTier || '').trim().toLowerCase();
  if (t === 'permanent' || t === 'free forever' || t === 'free_forever') return 'FREE FOREVER';
  if (t === 'renewable' || t === 'free tier' || t === 'free_tier' || t === 'free') return 'FREE TIER';
  if (t === 'trial' || t === 'credits') return 'TRIAL';
  if (t === 'paid' || t === 'commercial' || t === 'payg') return 'PAID';
  if (t === 'local' || t === 'local ai' || t === 'local_ai') return 'LOCAL AI';
  return 'UNKNOWN';
}

export function isPaidTier(tier) {
  return String(tier || '').toUpperCase() === 'PAID';
}

export function mapBillingCategory(rawTier) {
  const tier = mapPricingTier(rawTier);
  if (tier === 'FREE FOREVER') return 'free';
  if (tier === 'FREE TIER') return 'free-quota';
  if (tier === 'TRIAL') return 'trial';
  if (tier === 'PAID') return 'paid';
  if (tier === 'LOCAL AI') return 'local';
  return 'unknown';
}

export function mapErrorToHealthState(errorCode) {
  const c = String(errorCode || '').toUpperCase();
  if (c === 'INVALID_CREDENTIAL' || c === 'PERMISSION_DENIED' || c === 'AI_AUTH') return 'AUTH_ERROR';
  if (c === 'QUOTA_EXCEEDED' || c === 'QUOTA_EXHAUSTED' || c === 'AI_QUOTA') return 'QUOTA_EXCEEDED';
  if (c === 'RATE_LIMITED' || c === 'AI_RATE_LIMIT' || c === 'PROVIDER_TEMPORARY_ERROR') return 'DEGRADED';
  if (c === 'MODEL_OR_ENDPOINT_UNAVAILABLE' || c === 'NETWORK_ERROR' || c === 'AI_UNAVAILABLE') return 'UNAVAILABLE';
  return 'UNKNOWN';
}

export function mapLegacyConnectionStatus(conn, { now = Date.now() } = {}) {
  if (!conn) return 'UNKNOWN';
  if (Number(conn.quotaCooldownUntil || 0) > now) return 'QUOTA_EXCEEDED';
  const explicit = String(conn.healthState || '').toUpperCase();
  if (HEALTH_STATES.includes(explicit)) return explicit;
  const legacy = String(conn.status || '').toUpperCase();
  if (legacy === 'INVALID') return 'AUTH_ERROR';
  if (legacy === 'VERIFIED' || legacy === 'HEALTHY') {
    const models = Array.isArray(conn.models) ? conn.models : [];
    const hasVerified = models.some((m) => m && m.verified === true);
    if (conn.lastError) return 'DEGRADED';
    return hasVerified ? 'HEALTHY' : 'CONNECTED';
  }
  if (legacy === 'READY' || legacy === 'CONNECTED') return 'CONNECTED';
  if (legacy === 'ERROR') return mapErrorToHealthState(conn.lastErrorCode || '');
  if (legacy === 'UNVERIFIED') return 'UNKNOWN';
  return 'UNKNOWN';
}

export function healthBadgeMeta(state) {
  const s = HEALTH_STATES.includes(state) ? state : 'UNKNOWN';
  switch (s) {
    case 'HEALTHY': return { state: s, tone: 'ok', symbol: '●' };
    case 'CONNECTED': return { state: s, tone: 'info', symbol: '◐' };
    case 'DEGRADED': return { state: s, tone: 'warn', symbol: '▲' };
    case 'AUTH_ERROR': return { state: s, tone: 'bad', symbol: '✕' };
    case 'QUOTA_EXCEEDED': return { state: s, tone: 'warn', symbol: '⊘' };
    case 'UNAVAILABLE': return { state: s, tone: 'bad', symbol: '○' };
    default: return { state: 'UNKNOWN', tone: 'muted', symbol: '?' };
  }
}

export function avatarColorFor(id) {
  const palette = ['#4f46e5', '#0891b2', '#059669', '#d97706', '#dc2626', '#7c3aed', '#2563eb', '#0d9488', '#ea580c', '#475569'];
  let hash = 0;
  const s = String(id || 'ai');
  for (let i = 0; i < s.length; i += 1) hash = ((hash * 31) + s.charCodeAt(i)) >>> 0;
  return palette[hash % palette.length];
}
