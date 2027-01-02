import { redactProviderSecrets } from './credentials.js';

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
  const resetHeader = hdrs?.['x-ratelimit-reset'] ?? hdrs?.['X-RateLimit-Reset'] ?? (typeof hdrs?.get === 'function' ? hdrs.get('x-ratelimit-reset') : null);
  if (resetHeader != null && String(resetHeader).trim()) {
    const num = Number(String(resetHeader).trim());
    if (Number.isFinite(num) && num > 1_000_000_000_000 && num > Date.now()) {
      return Math.min(24 * 60 * 60 * 1000, Math.max(1000, Math.round(num - Date.now())));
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
    remainingRequests: num(get('x-ratelimit-remaining-requests') ?? get('x-ratelimit-remaining')),
    remainingTokens: num(get('x-ratelimit-remaining-tokens')),
    limitRequests: num(get('x-ratelimit-limit-requests') ?? get('x-ratelimit-limit')),
    limitTokens: num(get('x-ratelimit-limit-tokens')),
    resetRequests: get('x-ratelimit-reset-requests') || get('x-ratelimit-reset') || null,
    resetTokens: get('x-ratelimit-reset-tokens') || null,
    retryAfter: get('retry-after') || null,
  };
  const hasAny = Object.values(out).some((v) => v != null && v !== '');
  return hasAny ? out : null;
}

/**
 * Complete 13-class AI provider error taxonomy (v1.61.0):
 * Strictly separates auth (401), billing/credits (402), permissions (403),
 * missing model (404/410), timeout (408), rate limit (429), server errors (5xx),
 * network disconnects, malformed JSON, tool-calling protocol/schema errors,
 * context/token overflow (413), model incompatibility, and internal agent errors.
 * Never falsely blames API keys on unrelated errors containing "auth" or random digits.
 */
export function classifyProviderError(err, status = 0, headers = null) {
  const msg = String(err?.message || err || '');
  const errName = String(err?.name || '');
  const errCode = String(err?.code || '').trim().toUpperCase();
  const code = Number(status)
    || Number(err?.status || err?.statusCode || 0)
    || Number((msg.match(/\bHTTP\s+(\d{3})\b/i) || [])[1] || 0);
  const retryAfterMs = parseRetryAfterMs(err, headers);
  const rateLimits = extractRateLimitHeaders(headers || err?.headers || null);

  // 1. Explicit 401 / strict credential rejection (never match bare "author" or "auth.js"!)
  const strictInvalidKeyRe = /\b(invalid[_\s-]*api[_\s-]*key|incorrect[_\s-]*api[_\s-]*key|api[_\s-]*key[_\s-]*(?:not[_\s-]*valid|invalid|expired|revoked)|invalid[_\s-]*credential|no[_\s-]*auth[_\s-]*credentials?[_\s-]*found|missing[_\s-]*authentication|bad[_\s-]*credentials?|authentication[_\s-]*failed)\b/i;
  if (code === 401 || errCode === 'INVALID_CREDENTIAL' || errCode === 'AI_AUTH' || strictInvalidKeyRe.test(msg)) {
    return {
      code: 'INVALID_CREDENTIAL',
      errorCategory: 'HTTP_401_UNAUTHORIZED',
      user: 'API key was rejected by the AI provider (HTTP 401). Verify your key in Settings without deleting it.',
      recoveryHint: 'check_auth_config',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 2. Context / token limit overflow (HTTP 413 or explicit prompt length rejection)
  if (
    code === 413
    || errCode === 'CONTEXT_OVERFLOW'
    || /\b(context[_\s-]*length[_\s-]*exceeded|maximum[_\s-]*context[_\s-]*length|prompt[_\s-]*is[_\s-]*too[_\s-]*long|too[_\s-]*many[_\s-]*tokens|exceeds[_\s-]*the[_\s-]*context[_\s-]*window|token[_\s-]*limit[_\s-]*exceeded|request[_\s-]*entity[_\s-]*too[_\s-]*large|input[_\s-]*length.*exceeds)\b/i.test(msg)
  ) {
    return {
      code: 'CONTEXT_OVERFLOW',
      errorCategory: 'CONTEXT_TOKEN_LIMIT',
      user: 'The request exceeded this model’s context/token window. Compacting context or switching to a larger-context model is recommended.',
      recoveryHint: 'compact_context_or_switch_model',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 3. Explicit 404 / 410 — model or endpoint missing / deprecated (or 403 model-unavailable message)
  if (
    code === 404
    || code === 410
    || errCode === 'MODEL_OR_ENDPOINT_UNAVAILABLE'
    || /\b(model[_\s-]*not[_\s-]*found|unknown[_\s-]*model|model[_\s-]*does[_\s-]*not[_\s-]*exist|model[_\s-]*has[_\s-]*been[_\s-]*deprecated|model_deprecated|no[_\s-]*endpoints[_\s-]*found|decommissioned|endpoint[_\s-]*not[_\s-]*found|model_not_available|only available through the interactions api|not supported for generatecontent)\b/i.test(msg)
    || /\bmodel\s+(?:or\s+endpoint\s+)?(?:is\s+)?not\s+available\b/i.test(msg)
  ) {
    return {
      code: 'MODEL_OR_ENDPOINT_UNAVAILABLE',
      errorCategory: code === 410 ? 'HTTP_410_DEPRECATED' : 'HTTP_404_MODEL_NOT_FOUND',
      user: /deprecated|decommissioned/i.test(msg) || code === 410
        ? 'This model has been deprecated by the provider. Switching to another available model.'
        : `That model or endpoint is not available for this account (HTTP ${code || 404}).`,
      recoveryHint: 'switch_compatible_model',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 4a. HTTP 403 Key / Account spending limit exceeded (e.g. OpenRouter "Key limit exceeded (total limit)")
  if (
    (code === 403 || errCode === 'KEY_LIMIT_EXCEEDED')
    && /(?:key|api[_\s-]*key|spend|credit|budget|account|workspace)[_\s-]*limit[_\s-]*exceeded|per[- ]?api[- ]?key[- ]?limit|openrouter_key_limit/i.test(msg)
    && !/key[_\s-]*limit[_\s-]*forbidden|management[_\s-]*key|provisioning[_\s-]*key/i.test(msg)
  ) {
    return {
      code: 'QUOTA_EXHAUSTED',
      subCode: 'KEY_LIMIT_EXCEEDED',
      errorCategory: 'HTTP_403_KEY_LIMIT_EXCEEDED',
      accountWide: true,
      user: 'API key spending limit reached (USD/credit cap exceeded). Stopping retries on this key until the limit is raised or reset.',
      recoveryHint: 'user_billing_decision',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 4b. Explicit 403 — permission denied (distinguishing management key, verified card, and single-model restriction)
  if (
    code === 403
    || errCode === 'PERMISSION_DENIED'
    || /\b(permission[_\s-]*denied|is_management_key|management[_\s-]*key|provisioning[_\s-]*key|cannot[_\s-]*call[_\s-]*ai[_\s-]*models|verified[_\s-]*payment[_\s-]*card|not[_\s-]*allowed[_\s-]*for[_\s-]*provisioning|access[_\s-]*denied[_\s-]*by[_\s-]*provider|key[_\s-]*limit[_\s-]*forbidden)\b/i.test(msg)
  ) {
    if (/is_management_key|management[_\s-]*key|provisioning[_\s-]*key|not[_\s-]*allowed[_\s-]*for[_\s-]*provisioning|cannot[_\s-]*call[_\s-]*ai[_\s-]*models/i.test(msg)) {
      return {
        code: 'PERMISSION_DENIED',
        subCode: 'MANAGEMENT_KEY',
        errorCategory: 'HTTP_403_MANAGEMENT_KEY',
        accountWide: true,
        user: 'This is a Management/Provisioning key and cannot call AI models. Replace it with a regular API key (OpenRouter: https://openrouter.ai/settings/keys — not Management Keys).',
        recoveryHint: 'replace_management_key',
        retryAfterMs: 0,
        rateLimits,
      };
    }
    if (/verified payment card|payment card required|payment method required|add one on the billing page/i.test(msg)) {
      return {
        code: 'PERMISSION_DENIED',
        subCode: 'BILLING_VERIFICATION_REQUIRED',
        errorCategory: 'HTTP_403_BILLING_VERIFICATION',
        accountWide: true,
        user: 'This provider requires a verified payment card on your account before calling models (even on the free tier).',
        recoveryHint: 'verify_billing_account',
        retryAfterMs: 0,
        rateLimits,
      };
    }
    return {
      code: 'PERMISSION_DENIED',
      errorCategory: 'HTTP_403_FORBIDDEN',
      user: 'Your key does not have permission for this specific model or region (HTTP 403). Your API key itself was not deleted.',
      recoveryHint: 'switch_model_or_check_permissions',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 5. Account-wide free-tier daily exhaustion (OpenRouter 429 "free-models-per-day")
  // Never treat per-model Gemini quota exhaustion (which names a specific model / quota metric) as account-wide.
  const isPerModelFreeQuota = /generativelanguage\.googleapis\.com|GenerateRequestsPerDayPerProjectPerModel|PerModel(?:PerDay)?|quotaDimensions|\bmodel:\s*[A-Za-z0-9._-]+/i.test(msg);
  if (
    /free-models-per-day|openrouter_free_tier_daily|free[_ -]?daily[_ -]?limit/i.test(msg)
    || (!isPerModelFreeQuota && (code === 429 || /rate[_ -]?limit/i.test(msg)) && /daily[_ -]?(?:limit|quota)|per[- ]day/i.test(msg))
  ) {
    return {
      code: 'QUOTA_EXHAUSTED',
      subCode: 'FREE_DAILY_LIMIT',
      errorCategory: 'HTTP_429_FREE_DAILY_QUOTA',
      accountWide: true,
      user: 'Daily free-model request quota is exhausted on this provider. Stopping retries immediately until reset or credits are added.',
      recoveryHint: 'wait_daily_reset_or_user_decision',
      retryAfterMs: retryAfterMs > 0 ? retryAfterMs : 0,
      rateLimits,
    };
  }

  // 6. Explicit 402 — Payment Required / billing / credits exhausted
  // Per-model Gemini 429s often say "exceeded your current quota, please check your plan and billing details";
  // keep those classified as per-model RATE_LIMITED (429) rather than misleading HTTP 402 billing exhaustion.
  if (
    code === 402
    || errCode === 'BILLING_LIMIT'
    || (!(code === 429 && isPerModelFreeQuota) && /insufficient[_ -]?(?:quota|balance|credit|funds)|quota[_ -]?(?:exceeded|exhausted)|billing[_ -]?(?:hard[_ -]?limit|disabled|limit)|out of credits|no credits remaining|resource_exhausted.*quota|more credits|afford.*tokens/i.test(msg))
    || /more than your balance|needs about \$[0-9]|top[ -]?up|complete a quest|low[_ -]?balance|agent_low_balance/i.test(msg)
    || (code === 429 && !isPerModelFreeQuota && /quota|billing|credit|balance/i.test(msg))
  ) {
    return {
      code: 'QUOTA_EXHAUSTED',
      subCode: code === 402 ? 'PAYMENT_REQUIRED' : 'CREDIT_EXHAUSTED',
      errorCategory: 'HTTP_402_BILLING_LIMIT',
      user: 'Billing or credit limit reached on this provider (HTTP 402). Builder will not auto-switch to another paid service.',
      recoveryHint: 'user_billing_decision',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 7. Explicit 429 — Rate Limit (respect Retry-After)
  if (code === 429 || errCode === 'RATE_LIMITED' || /\b(rate[_\s-]?limit|too many requests|resource[_\s-]*exhausted)\b/i.test(msg)) {
    return {
      code: 'RATE_LIMITED',
      errorCategory: 'HTTP_429_RATE_LIMIT',
      user: 'The provider is temporarily rate-limited (HTTP 429). Builder will respect Retry-After and retry automatically.',
      recoveryHint: 'retry_with_backoff',
      retryAfterMs,
      rateLimits,
    };
  }

  // 8. Model incompatibility (does not support tools / json_schema / vision / system role)
  if (
    errCode === 'MODEL_TOOL_CALLING_UNSUPPORTED'
    || errCode === 'MODEL_INCOMPATIBLE'
    || /\b(does not support (?:tools|tool calling|function calling|json[_\s-]*mode|structured outputs|vision|images|system messages)|support for (?:tools|functions) is not enabled|unsupported parameter.*(?:tools|tool_choice|response_format))\b/i.test(msg)
  ) {
    return {
      code: 'MODEL_TOOL_CALLING_UNSUPPORTED',
      errorCategory: 'MODEL_INCOMPATIBLE',
      user: 'Selected model does not support required tool-calling or output capabilities. Switching to a compatible model if policy allows.',
      recoveryHint: 'switch_compatible_model',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 9. Tool-calling protocol / schema error (HTTP 422 or malformed tool arguments)
  if (
    code === 422
    || errCode === 'TOOL_GENERATION_FAILED'
    || errCode === 'TOOL_PROTOCOL_ERROR'
    || /\b(invalid[_\s-]*tool[_\s-]*generation|tool[_\s-]*use[_\s-]*failed|tool[_\s-]*call[_\s-]*validation[_\s-]*failed|failed to call a function|invalid[_\s-]*function[_\s-]*arguments|tool_call.*schema|invalid tool schema)\b/i.test(msg)
  ) {
    return {
      code: 'TOOL_GENERATION_FAILED',
      errorCategory: 'TOOL_PROTOCOL_ERROR',
      user: 'This model produced an invalid tool-call payload or schema error. Builder will adjust protocol and retry with a compatible model.',
      recoveryHint: 'repair_tool_protocol_and_retry',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 10. Malformed JSON / invalid response body
  if (
    errName === 'SyntaxError'
    || errCode === 'AI_RESPONSE_MALFORMED'
    || errCode === 'MALFORMED_JSON'
    || /\b(unexpected (?:token|end of json input)|invalid json|malformed json|failed to parse json|json parse error|empty response body|truncated json)\b/i.test(msg)
  ) {
    return {
      code: 'MALFORMED_JSON',
      errorCategory: 'MALFORMED_JSON',
      user: 'The AI provider returned an incomplete or invalid JSON response. Builder saved progress and can retry safely.',
      recoveryHint: 'retry_with_backoff',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 11. HTTP 408 / explicit timeout
  if (
    errName === 'TimeoutError'
    || errName === 'AbortError'
    || code === 408
    || errCode === 'TIMEOUT'
    || errCode === 'ETIMEDOUT'
    || /\b(ETIMEDOUT|timeout|timed ?out|aborted due to timeout|operation was aborted|deadline exceeded|request timeout)\b/i.test(msg)
  ) {
    return {
      code: 'TIMEOUT',
      errorCategory: 'HTTP_408_TIMEOUT',
      user: 'The AI provider request timed out before completing (HTTP 408). Builder saved your checkpoint.',
      recoveryHint: 'retry_with_backoff',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 12. HTTP 5xx / provider server outage
  if (code >= 500 || /\b(HTTP\s*50[0234]|overloaded|service unavailable|bad gateway|gateway timeout|internal server error|temporarily unavailable|upstream error)\b/i.test(msg)) {
    return {
      code: 'PROVIDER_TEMPORARY_ERROR',
      errorCategory: code >= 500 ? `HTTP_${code}_SERVER_ERROR` : 'HTTP_5XX_PROVIDER_ERROR',
      user: `The AI provider is temporarily unavailable (${code >= 500 ? `HTTP ${code}` : '5xx'}). Your checkpoint is safe.`,
      recoveryHint: 'retry_with_backoff',
      retryAfterMs,
      rateLimits,
    };
  }

  // 13. Network disconnect
  if (
    ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(errCode)
    || /\b(fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EPIPE|socket hang up|network error|connection reset|disconnected|write\s+EOF|broken\s+pipe|premature\s+close)\b/i.test(msg)
  ) {
    return {
      code: 'NETWORK_ERROR',
      errorCategory: 'NETWORK_DISCONNECT',
      user: 'Network connection to the AI provider dropped temporarily. Builder will retry automatically.',
      recoveryHint: 'retry_with_backoff',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  // 14. Internal Agent Loop / unclassified exception (explicitly NOT an auth error!)
  if (errCode.startsWith('AGENT_') || /\b(agent loop|referenceerror|typeerror|rangeerror|sqliteerror)\b/i.test(msg)) {
    const safeMsg = redactProviderSecrets(msg).slice(0, 180);
    return {
      code: 'INTERNAL_AGENT_ERROR',
      errorCategory: 'INTERNAL_AGENT_ERROR',
      user: safeMsg || 'An internal Agent Loop error occurred (not an API key issue). Your checkpoint was preserved.',
      recoveryHint: 'inspect_checkpoint',
      retryAfterMs: 0,
      rateLimits,
    };
  }

  const safeMsg = redactProviderSecrets(msg).slice(0, 180);
  return {
    code: 'UNKNOWN_PROVIDER_ERROR',
    errorCategory: code ? `HTTP_${code}_OTHER` : 'UNKNOWN_PROVIDER_ERROR',
    user: safeMsg || 'The AI provider request failed.',
    recoveryHint: 'inspect_checkpoint',
    retryAfterMs: 0,
    rateLimits,
  };
}

export function isTransient(code) {
  return [
    'RATE_LIMITED',
    'PROVIDER_TEMPORARY_ERROR',
    'NETWORK_ERROR',
    'TIMEOUT',
    'TOOL_GENERATION_FAILED',
    'MALFORMED_JSON',
  ].includes(code);
}
