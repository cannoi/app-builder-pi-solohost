export function parseRetryAfterMs(err, headers = null) {
  const explicit = Number(err?.retryAfterMs || 0);
  if (Number.isFinite(explicit) && explicit > 0) return Math.min(600_000, Math.round(explicit));
  const hdrs = headers || err?.headers || null;
  const rawHeader = hdrs?.['retry-after'] ?? hdrs?.['Retry-After'] ?? (typeof hdrs?.get === 'function' ? hdrs.get('retry-after') : null);
  if (rawHeader != null && String(rawHeader).trim()) {
    const val = String(rawHeader).trim();
    if (/^\d+(?:\.\d+)?$/.test(val)) {
      return Math.min(600_000, Math.max(1000, Math.round(Number(val) * 1000)));
    }
    const ts = Date.parse(val);
    if (Number.isFinite(ts) && ts > Date.now()) {
      return Math.min(600_000, Math.max(1000, ts - Date.now()));
    }
  }
  const msg = String(err?.message || err || '');
  const m = msg.match(/retry[- ]?after[:\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds|m|min|minutes)?/i);
  if (m) {
    const n = Number(m[1]);
    const unit = String(m[2] || 's').toLowerCase();
    const mult = unit.startsWith('ms') ? 1 : (unit.startsWith('m') ? 60_000 : 1000);
    return Math.min(600_000, Math.max(1000, Math.round(n * mult)));
  }
  return 0;
}

export function extractRateLimitHeaders(headers) {
  if (!headers) return null;
  const get = (name) => {
    if (typeof headers.get === 'function') return headers.get(name);
    const low = name.toLowerCase();
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === low) return v;
    }
    return null;
  };
  const num = (v) => {
    if (v == null || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const out = {
    remainingRequests: num(get('x-ratelimit-remaining-requests')),
    remainingTokens: num(get('x-ratelimit-remaining-tokens')),
    limitRequests: num(get('x-ratelimit-limit-requests')),
    limitTokens: num(get('x-ratelimit-limit-tokens')),
    resetRequests: get('x-ratelimit-reset-requests') || null,
    resetTokens: get('x-ratelimit-reset-tokens') || null,
    retryAfter: get('retry-after') || null,
  };
  const hasAny = Object.values(out).some((v) => v != null && v !== '');
  return hasAny ? out : null;
}

export function classifyProviderError(err, status = 0, headers = null) {
  const msg = String(err?.message || err || '');
  const code = Number(status) || Number(err?.status || 0) || Number((msg.match(/HTTP (\d{3})/) || [])[1] || 0);
  const retryAfterMs = parseRetryAfterMs(err, headers);
  const rateLimits = extractRateLimitHeaders(headers || err?.headers || null);

  if (/invalid.?api.?key|incorrect api key|unauthorized|invalid.?credential/i.test(msg) || code === 401) {
    return { code: 'INVALID_CREDENTIAL', user: 'API key is invalid.', retryAfterMs: 0, rateLimits };
  }
  if (code === 403 || /permission denied|forbidden/i.test(msg)) {
    return { code: 'PERMISSION_DENIED', user: 'This credential cannot use that model.', retryAfterMs: 0, rateLimits };
  }
  if (code === 404 || /model.?not.?found|not found|unknown model/i.test(msg)) {
    return { code: 'MODEL_OR_ENDPOINT_UNAVAILABLE', user: 'That model or endpoint is not available for this key.', retryAfterMs: 0, rateLimits };
  }
  // Include Pollinations-style balance messages: "more than your balance", "Complete a Quest", "top up"
  if (
    code === 402
    || /insufficient[_ -]?(?:quota|balance|credit)|quota[_ -]?(?:exceeded|exhausted)|billing[_ -]?(?:hard[_ -]?limit|disabled)|out of credits|no credits remaining|resource_exhausted.*quota/i.test(msg)
    || /more than your balance|needs about \$[0-9]|top[ -]?up|complete a quest|low[_ -]?balance|agent_low_balance/i.test(msg)
    || (code === 429 && /quota|billing|credit|balance/i.test(msg))
  ) {
    return { code: 'QUOTA_EXHAUSTED', user: 'This provider has no remaining quota or balance. It will be skipped until its quota is restored.', retryAfterMs: 0, rateLimits };
  }
  if (code === 429 || /rate[_ -]?limit|too many requests|resource[_ ]?exhausted/i.test(msg)) {
    return {
      code: 'RATE_LIMITED',
      user: 'The provider is temporarily rate-limited. Trying another eligible provider if available.',
      retryAfterMs,
      rateLimits,
    };
  }
  if (code === 422 || /invalid[_ -]?tool[_ -]?generation|tool[_ -]?use[_ -]?failed|tool[_ -]?call[_ -]?validation[_ -]?failed|failed to call a function/i.test(msg)) {
    return {
      code: 'TOOL_GENERATION_FAILED',
      user: 'This model failed to generate a valid tool call. Switching to another eligible model.',
      retryAfterMs: 0,
      rateLimits,
    };
  }
  if (code >= 500 || /503|502|504|overloaded|unavailable|temporar/i.test(msg)) {
    return { code: 'PROVIDER_TEMPORARY_ERROR', user: 'The provider is temporarily unavailable.', retryAfterMs, rateLimits };
  }
  if (
    err?.name === 'TimeoutError'
    || err?.name === 'AbortError'
    || code === 408
    || /\b(ETIMEDOUT|timeout|timed ?out|aborted due to timeout|operation was aborted|deadline exceeded)\b/i.test(msg)
  ) {
    return { code: 'TIMEOUT', user: 'The AI provider request timed out before completing.', retryAfterMs: 0, rateLimits };
  }
  if (/fetch failed|ECONNRESET|ENOTFOUND|network/i.test(msg)) {
    return { code: 'NETWORK_ERROR', user: 'Network error reaching the AI provider.', retryAfterMs: 0, rateLimits };
  }
  return { code: 'UNKNOWN_PROVIDER_ERROR', user: msg.slice(0, 180) || 'The AI provider request failed.', retryAfterMs: 0, rateLimits };
}

export function isTransient(code) {
  return ['RATE_LIMITED', 'PROVIDER_TEMPORARY_ERROR', 'NETWORK_ERROR', 'TIMEOUT', 'TOOL_GENERATION_FAILED'].includes(code);
}
