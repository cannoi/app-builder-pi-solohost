export function parseRetryAfterMs(err) {
  const explicit = Number(err?.retryAfterMs || 0);
  if (Number.isFinite(explicit) && explicit > 0) return Math.min(600_000, Math.round(explicit));
  const rawHeader = err?.headers?.['retry-after'] ?? err?.headers?.['Retry-After'] ?? (typeof err?.headers?.get === 'function' ? err.headers.get('retry-after') : null);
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

export function classifyProviderError(err, status = 0) {
  const msg = String(err?.message || err || '');
  const code = Number(status) || Number(err?.status || 0) || Number((msg.match(/HTTP (\d{3})/) || [])[1] || 0);
  const retryAfterMs = parseRetryAfterMs(err);

  if (/invalid.?api.?key|incorrect api key|unauthorized|invalid.?credential/i.test(msg) || code === 401) {
    return { code: 'INVALID_CREDENTIAL', user: 'API key is invalid.', retryAfterMs: 0 };
  }
  if (code === 403 || /permission denied|forbidden/i.test(msg)) {
    return { code: 'PERMISSION_DENIED', user: 'This credential cannot use that model.', retryAfterMs: 0 };
  }
  if (code === 404 || /model.?not.?found|not found|unknown model/i.test(msg)) {
    return { code: 'MODEL_OR_ENDPOINT_UNAVAILABLE', user: 'That model or endpoint is not available for this key.', retryAfterMs: 0 };
  }
  if (
    code === 402
    || /insufficient[_ -]?(?:quota|balance|credit)|quota[_ -]?(?:exceeded|exhausted)|billing[_ -]?(?:hard[_ -]?limit|disabled)|out of credits|no credits remaining|resource_exhausted.*quota/i.test(msg)
    || (code === 429 && /quota|billing|credit|balance/i.test(msg))
  ) {
    return { code: 'QUOTA_EXHAUSTED', user: 'This provider has no remaining quota or balance. It will be skipped until its quota is restored.', retryAfterMs: 0 };
  }
  if (code === 429 || /rate[_ -]?limit|too many requests|resource[_ ]?exhausted/i.test(msg)) {
    return {
      code: 'RATE_LIMITED',
      user: 'The provider is temporarily rate-limited. Trying another eligible provider if available.',
      retryAfterMs,
    };
  }
  if (code >= 500 || /503|502|504|overloaded|unavailable|temporar/i.test(msg)) {
    return { code: 'PROVIDER_TEMPORARY_ERROR', user: 'The provider is temporarily unavailable.', retryAfterMs };
  }
  if (/fetch failed|ECONNRESET|ENOTFOUND|ETIMEDOUT|network|timeout/i.test(msg)) {
    return { code: 'NETWORK_ERROR', user: 'Network error reaching the AI provider.', retryAfterMs: 0 };
  }
  return { code: 'UNKNOWN_PROVIDER_ERROR', user: msg.slice(0, 180) || 'The AI provider request failed.', retryAfterMs: 0 };
}

export function isTransient(code) {
  return ['RATE_LIMITED', 'PROVIDER_TEMPORARY_ERROR', 'NETWORK_ERROR'].includes(code);
}
