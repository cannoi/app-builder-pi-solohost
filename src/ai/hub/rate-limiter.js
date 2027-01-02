const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const DEFAULT_COOLDOWN_MS = 60_000;
const EWMA_ALPHA = 0.3;

export class ProviderRateTracker {
  constructor() {
    this.windows = new Map(); // key -> { events: [{ ts, tokens }], limits: {}, source: 'unknown' }
    this.ewma = new Map(); // modelKey -> { latencyMs, errorRate, calls, ok, fail, lastAt }
    this.cooldowns = new Map(); // key -> { until, reason, source }
    this.cache = new Map(); // hash -> { value, expiresAt }
    this.shadowLog = []; // metadata-only routing recommendations (never prompts/keys)
  }

  _bucket(key) {
    if (!this.windows.has(key)) {
      this.windows.set(key, {
        events: [],
        limits: { rpm: null, rpd: null, tpm: null, remainingRequests: null, remainingTokens: null, limitSource: 'unknown' },
      });
    }
    return this.windows.get(key);
  }

  _prune(bucket, now = Date.now()) {
    const cutoff = now - DAY_MS;
    bucket.events = bucket.events.filter((e) => e.ts >= cutoff);
  }

  recordCall(connKey, modelKey, { ok = true, durationMs = 0, tokens = 0, rateLimits = null, now = Date.now() } = {}) {
    const b = this._bucket(connKey);
    this._prune(b, now);
    b.events.push({ ts: now, tokens: Math.max(0, Number(tokens || 0)) });

    if (rateLimits && typeof rateLimits === 'object') {
      if (rateLimits.limitRequests != null) b.limits.rpm = Number(rateLimits.limitRequests);
      if (rateLimits.limitTokens != null) b.limits.tpm = Number(rateLimits.limitTokens);
      if (rateLimits.remainingRequests != null) b.limits.remainingRequests = Number(rateLimits.remainingRequests);
      if (rateLimits.remainingTokens != null) b.limits.remainingTokens = Number(rateLimits.remainingTokens);
      b.limits.limitSource = 'api';
    }

    const cur = this.ewma.get(modelKey) || { latencyMs: null, errorRate: 0, calls: 0, ok: 0, fail: 0, lastAt: 0 };
    const dur = Math.max(0, Number(durationMs || 0));
    cur.latencyMs = cur.latencyMs == null ? (dur || null) : (dur ? Math.round(cur.latencyMs * (1 - EWMA_ALPHA) + dur * EWMA_ALPHA) : cur.latencyMs);
    const errSample = ok ? 0 : 1;
    cur.errorRate = cur.calls === 0 ? errSample : Number((cur.errorRate * (1 - EWMA_ALPHA) + errSample * EWMA_ALPHA).toFixed(4));
    cur.calls += 1;
    if (ok) cur.ok += 1; else cur.fail += 1;
    cur.lastAt = now;
    this.ewma.set(modelKey, cur);
  }

  setLimits(connKey, { rpm = null, rpd = null, tpm = null, source = 'catalog' } = {}) {
    const b = this._bucket(connKey);
    if (rpm != null) b.limits.rpm = Number(rpm);
    if (rpd != null) b.limits.rpd = Number(rpd);
    if (tpm != null) b.limits.tpm = Number(tpm);
    b.limits.limitSource = source;
  }

  setCooldown(connKey, { retryAfterMs = 0, reason = 'rate_limit', source = 'retry-after', now = Date.now() } = {}) {
    const wait = retryAfterMs > 0 ? Math.min(900_000, Math.max(1000, retryAfterMs)) : DEFAULT_COOLDOWN_MS;
    this.cooldowns.set(connKey, { until: now + wait, reason, source, state: 'OPEN', openedAt: now });
    return now + wait;
  }

  circuitState(connKey, now = Date.now()) {
    const c = this.cooldowns.get(connKey);
    if (!c) return 'CLOSED';
    if (now >= c.until) return 'HALF_OPEN';
    return 'OPEN';
  }

  isCoolingDown(connKey, now = Date.now()) {
    const c = this.cooldowns.get(connKey);
    if (!c) return false;
    if (now >= c.until) {
      this.cooldowns.set(connKey, { ...c, state: 'HALF_OPEN' });
      return false;
    }
    return true;
  }

  getUsageWindow(connKey, now = Date.now()) {
    const b = this._bucket(connKey);
    this._prune(b, now);
    const minCut = now - MINUTE_MS;
    let rpmUsed = 0;
    let tpmUsed = 0;
    let rpdUsed = b.events.length;
    for (const e of b.events) {
      if (e.ts >= minCut) {
        rpmUsed += 1;
        tpmUsed += e.tokens;
      }
    }
    return {
      rpmUsed,
      tpmUsed,
      rpdUsed,
      limits: { ...b.limits },
      coolingDown: this.isCoolingDown(connKey, now),
    };
  }

  canFit(connKey, estimatedTokens = 0, now = Date.now()) {
    if (this.isCoolingDown(connKey, now)) return { ok: false, reason: 'cooldown' };
    const u = this.getUsageWindow(connKey, now);
    if (u.limits.remainingRequests != null && u.limits.remainingRequests <= 0) {
      return { ok: false, reason: 'remaining_requests_zero' };
    }
    if (u.limits.rpm != null && u.rpmUsed >= u.limits.rpm) {
      return { ok: false, reason: 'rpm_window_full' };
    }
    if (u.limits.rpd != null && u.rpdUsed >= u.limits.rpd) {
      return { ok: false, reason: 'rpd_window_full' };
    }
    if (u.limits.tpm != null && estimatedTokens > 0 && (u.tpmUsed + estimatedTokens) > u.limits.tpm) {
      return { ok: false, reason: 'tpm_window_full' };
    }
    return { ok: true, reason: 'ok' };
  }

  ewmaFor(modelKey) {
    return this.ewma.get(modelKey) || null;
  }

  recordShadowDecision({ task, selectedRef, recommendedRef, mode, reason, at = new Date().toISOString() }) {
    this.shadowLog.push({ task: String(task || ''), selectedRef: String(selectedRef || ''), recommendedRef: String(recommendedRef || ''), mode: String(mode || ''), reason: String(reason || '').slice(0, 120), at });
    if (this.shadowLog.length > 100) this.shadowLog.shift();
  }

  getShadowLog() {
    return this.shadowLog.slice(-50);
  }

  getCache(key, now = Date.now()) {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (now >= hit.expiresAt) {
      this.cache.delete(key);
      return null;
    }
    return hit.value;
  }

  setCache(key, value, ttlMs = 30_000, now = Date.now()) {
    if (!key) return;
    this.cache.set(key, { value, expiresAt: now + Math.max(1000, ttlMs) });
    if (this.cache.size > 64) {
      const oldest = this.cache.keys().next().value;
      if (oldest) this.cache.delete(oldest);
    }
  }

  clearConnection(connKey) {
    this.windows.delete(connKey);
    this.cooldowns.delete(connKey);
    for (const k of [...this.ewma.keys()]) {
      if (k.startsWith(`${connKey}:`)) this.ewma.delete(k);
    }
  }
}

export function estimateTokensFromText(text) {
  const s = String(text || '');
  if (!s) return 0;
  return Math.ceil(s.length / 4);
}

export function trimPromptForTpm(prompt, maxTokens) {
  const limit = Number(maxTokens || 0);
  if (!limit || estimateTokensFromText(prompt) <= limit) return { text: prompt, trimmed: false };
  const maxChars = Math.max(200, limit * 4);
  const head = Math.round(maxChars * 0.6);
  const tail = Math.max(0, maxChars - head - 40);
  return {
    text: `${String(prompt).slice(0, head)}\n...[trimmed for token budget]...\n${tail ? String(prompt).slice(-tail) : ''}`,
    trimmed: true,
  };
}

export function isPrivacyAllowed(privacyClass, { sensitiveData = false, allowSensitiveOnTrainingProviders = false } = {}) {
  if (!sensitiveData) return true;
  if (String(privacyClass || '').toUpperCase() === 'MAY_LOG_OR_TRAIN' && !allowSensitiveOnTrainingProviders) {
    return false;
  }
  return true;
}
