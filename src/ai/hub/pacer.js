/**
 * Calm Per-Provider AI Call Pacer & Rate-Limit Cooldown Tracker.
 * Prevents consecutive AI requests from bursting like spam and honors HTTP 429 cooldowns.
 */

function parseRetryAfterMs(err) {
  if (!err) return 0;
  const direct = Number(err.retryAfterMs || 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const msg = String(err.message || err || '');
  const secMatch = /\b(?:retry[- ]?after|retry in|try again in|wait)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)\b/i.exec(msg);
  if (secMatch) {
    const val = Number(secMatch[1]);
    if (Number.isFinite(val) && val > 0) {
      return /^ms$/i.test(secMatch[2]) ? Math.round(val) : Math.round(val * 1000);
    }
  }
  return 0;
}

function defaultGapMs(explicitGapMs) {
  if (explicitGapMs != null && Number.isFinite(Number(explicitGapMs))) {
    return Math.max(0, Number(explicitGapMs));
  }
  if (process.env.AI_MIN_CALL_GAP_MS != null && process.env.AI_MIN_CALL_GAP_MS !== '') {
    const envVal = Number(process.env.AI_MIN_CALL_GAP_MS);
    if (Number.isFinite(envVal)) return Math.max(0, envVal);
  }
  // Keep unit/integration tests fast unless pacing is explicitly enabled.
  if (process.env.NODE_TEST_CONTEXT) return 0;
  return 800;
}

function sleepAbortable(ms, signal = null) {
  if (!ms || ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    const err = new Error('Cancelled');
    err.code = 'AI_CANCELLED';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      const err = new Error('Cancelled');
      err.code = 'AI_CANCELLED';
      reject(err);
    };
    timer = setTimeout(() => {
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
      resolve();
    }, ms);
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

export class AIProviderPacer {
  constructor({ minGapMs = null, baseCooldownMs = 4000, maxCooldownMs = 60000 } = {}) {
    this.explicitMinGapMs = minGapMs;
    this.maxCooldownMs = Math.max(50, Number(maxCooldownMs || 60000));
    this.baseCooldownMs = Math.min(this.maxCooldownMs, Math.max(50, Number(baseCooldownMs || 4000)));
    this.buckets = new Map();
  }

  #bucket(key = 'default') {
    const cleanKey = String(key || 'default').toLowerCase();
    let entry = this.buckets.get(cleanKey);
    if (!entry) {
      entry = {
        nextAllowedAt: 0,
        cooldownUntil: 0,
        rateLimitStreak: 0,
        tail: Promise.resolve(),
      };
      this.buckets.set(cleanKey, entry);
    }
    return entry;
  }

  effectiveGapMs(overrideGapMs = null) {
    if (overrideGapMs != null && Number.isFinite(Number(overrideGapMs))) {
      return Math.max(0, Number(overrideGapMs));
    }
    return defaultGapMs(this.explicitMinGapMs);
  }

  /**
   * Serialize turns for the same provider key and wait for any active gap / 429 cooldown.
   */
  async waitTurn({ key = 'default', minGapMs = null, signal = null } = {}) {
    if (signal?.aborted) {
      const err = new Error('Cancelled');
      err.code = 'AI_CANCELLED';
      throw err;
    }
    const bucket = this.#bucket(key);
    const gap = this.effectiveGapMs(minGapMs);

    const runTurn = async () => {
      const now = Date.now();
      const targetAt = Math.max(bucket.nextAllowedAt, bucket.cooldownUntil);
      const waitMs = Math.max(0, targetAt - now);
      if (waitMs > 0) {
        await sleepAbortable(waitMs, signal);
      }
      bucket.nextAllowedAt = Math.max(bucket.nextAllowedAt, Date.now() + gap);
      return { waitedMs: waitMs, key: String(key || 'default') };
    };

    const ticket = bucket.tail.then(runTurn, runTurn);
    bucket.tail = ticket.catch(() => {});
    return ticket;
  }

  noteSuccess(key = 'default', minGapMs = null) {
    const bucket = this.#bucket(key);
    bucket.rateLimitStreak = 0;
    const gap = this.effectiveGapMs(minGapMs);
    bucket.nextAllowedAt = Math.max(bucket.nextAllowedAt, Date.now() + gap);
  }

  noteRateLimit(key = 'default', err = null) {
    const bucket = this.#bucket(key);
    bucket.rateLimitStreak += 1;
    const hinted = parseRetryAfterMs(err);
    const backoff = Math.min(this.maxCooldownMs, this.baseCooldownMs * Math.pow(2, bucket.rateLimitStreak - 1));
    const cooldownMs = Math.max(hinted, backoff);
    bucket.cooldownUntil = Math.max(bucket.cooldownUntil, Date.now() + cooldownMs);
    bucket.nextAllowedAt = Math.max(bucket.nextAllowedAt, bucket.cooldownUntil);
    return cooldownMs;
  }

  getState(key = 'default') {
    const b = this.buckets.get(String(key || 'default').toLowerCase());
    if (!b) return { nextAllowedAt: 0, cooldownUntil: 0, rateLimitStreak: 0 };
    return {
      nextAllowedAt: b.nextAllowedAt,
      cooldownUntil: b.cooldownUntil,
      rateLimitStreak: b.rateLimitStreak,
    };
  }

  resetAll() {
    this.buckets.clear();
  }
}

export function pacerKeyForConnection(conn = {}) {
  const provider = String(conn?.provider || 'default').toLowerCase();
  const baseUrl = String(conn?.baseUrl || '').trim().toLowerCase().replace(/\/+$/, '');
  return baseUrl ? `${provider}:${baseUrl}` : provider;
}

export default AIProviderPacer;
