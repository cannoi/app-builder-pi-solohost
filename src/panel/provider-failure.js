/**
 * Provider-failure classifier (v1.35.1).
 *
 * Single source of truth for "the AI MODEL / PROVIDER failed, not the user's code".
 * Quota exhausted, rate limit, provider outage (5xx / "temporarily unavailable"), timeout,
 * network, invalid key, unavailable model are INFRASTRUCTURE failures:
 *   - they say nothing about the plan or the source code,
 *   - they must never consume a task attempt, a replan, a split or a failure fingerprint,
 *   - the Mission must PAUSE (provider_paused) with the plan and verified work preserved,
 *     and continue from the same task when the provider is available again.
 */

export const PROVIDER_INFRA_CODES = new Set([
  'AI_NO_KEY', 'AI_AUTH', 'AI_QUOTA', 'AI_MODEL_UNAVAILABLE', 'AI_RATE_LIMIT',
  'AI_UNAVAILABLE', 'AI_TIMEOUT', 'AI_PROVIDER_QUOTA',
  'AI_LOCKED_MODEL_EXHAUSTED', 'AI_LOCKED_MODEL_FAILED',
  'PROVIDER_TEMPORARY_ERROR', 'QUOTA_EXHAUSTED', 'RATE_LIMITED', 'NETWORK_ERROR',
  'INVALID_CREDENTIAL', 'PERMISSION_DENIED', 'MODEL_OR_ENDPOINT_UNAVAILABLE',
]);

// Real code/test/security verdicts are never provider failures, even if their text mentions "provider".
const SOURCE_VERDICT_CODE_RE = /FORBIDDEN_SCOPE|SECURITY_CRITICAL|STATIC_FAILED|TEST_FAILED|API_ROUNDTRIP_FAILED|SKELETON_UI|NO_CODE_CHANGE|ALLOWED_SCOPE_VIOLATION|BACKEND_CONTRACT_VIOLATION|SyntaxError|ReferenceError|TypeError|ERR_MODULE_NOT_FOUND/i;

const PROVIDER_MSG_RE = new RegExp([
  'No verified AI model is available',
  'Connect a provider or refresh its models',
  'No active AI key is available',
  'API key is not configured',
  'AI authentication failed',
  'INVALID_CREDENTIAL',
  'AI quota\\/rate limit was reached',
  'All configured AI providers are paused',
  'No eligible verified AI model',
  'quota (?:exceeded|exhausted)',
  'insufficient[_ -]?(?:quota|balance|credit)',
  'out of credits',
  'no credits remaining',
  'resource[_ ]?exhausted',
  'The provider is temporarily (?:unavailable|rate-limited)',
  'AI provider is temporarily unavailable',
  'provider (?:is )?temporarily',
  'AI provider (?:request )?(?:timed out|timeout)',
  'AI connection failed',
  'AI model is unavailable',
  'no remaining quota or balance',
  'requires available credit',
  'model (?:is )?overloaded',
].join('|'), 'i');

const RECOVERED_RE = /Trying another verified model|switching to fallback|recovered/i;

function quotaLike(text) { return /quota|balance|credit|billing|resource[_ ]?exhausted/i.test(text); }
function rateLike(text) { return /rate[_ -]?limit|too many requests|\b429\b/i.test(text); }
function timeoutLike(text) { return /timed out|timeout|request timeout|etimedout/i.test(text); }
function authLike(text) { return /invalid.?api.?key|authentication failed|unauthorized|INVALID_CREDENTIAL|\b40[13]\b/i.test(text); }
function noKeyLike(text) { return /No active AI key|API key is not configured|No AI provider is configured/i.test(text); }

function inferCode(code, text) {
  const c = String(code || '').toUpperCase();
  if (c === 'QUOTA_EXHAUSTED' || c === 'AI_PROVIDER_QUOTA') return 'AI_QUOTA';
  if (c === 'RATE_LIMITED') return 'AI_RATE_LIMIT';
  if (c === 'INVALID_CREDENTIAL' || c === 'PERMISSION_DENIED') return 'AI_AUTH';
  if (c === 'MODEL_OR_ENDPOINT_UNAVAILABLE') return 'AI_MODEL_UNAVAILABLE';
  if (c === 'PROVIDER_TEMPORARY_ERROR' || c === 'NETWORK_ERROR') return 'AI_UNAVAILABLE';
  if (PROVIDER_INFRA_CODES.has(c)) return c;
  if (noKeyLike(text)) return 'AI_NO_KEY';
  if (/invalid.?api.?key|authentication failed|unauthorized|INVALID_CREDENTIAL|\b401\b/i.test(text)) return 'AI_AUTH';
  if (quotaLike(text)) return 'AI_QUOTA';
  if (rateLike(text)) return 'AI_RATE_LIMIT';
  if (timeoutLike(text)) return 'AI_TIMEOUT';
  if (/No verified AI model|model is unavailable|not available for this key/i.test(text)) return 'AI_MODEL_UNAVAILABLE';
  if (authLike(text)) return 'AI_AUTH';
  return 'AI_UNAVAILABLE';
}

/** True when `code` is an AI provider / model / credential / network code. */
export function isProviderInfraCode(code) {
  return PROVIDER_INFRA_CODES.has(String(code || '').toUpperCase());
}

/** True when a free-text message describes an AI provider failure (and not a recovered fallback). */
export function isProviderInfraText(text) {
  const s = String(text || '');
  return Boolean(s) && PROVIDER_MSG_RE.test(s) && !RECOVERED_RE.test(s);
}

/**
 * Inspect a Builder task result (or a thrown error shaped as one) and decide whether the failure is purely
 * AI-provider infrastructure. Returns null for real code/test/verification failures.
 * A result with ANY real failed check or source verdict error is never treated as infrastructure.
 */
export function classifyProviderFailure(result) {
  if (!result || typeof result !== 'object') return null;
  const errs = Array.isArray(result.errors) ? result.errors : [];
  if (errs.some((e) => SOURCE_VERDICT_CODE_RE.test(String(e?.code || '')))) return null;
  if (Array.isArray(result.checks) && result.checks.some((c) => c && c.pass === false && c.skipped !== true)) return null;

  for (const e of errs) {
    const code = String(e?.code || '').trim();
    const msg = String(e?.message || e || '').trim();
    if (String(code).toUpperCase() === 'MONITORED_BUILDER_ERROR' && RECOVERED_RE.test(msg)) continue;
    if (isProviderInfraCode(code) || (isProviderInfraText(msg) && !/^(?:TEST|STATIC|FORM)_/i.test(code))) {
      return {
        code: inferCode(code, msg),
        message: msg || 'AI provider or model needs attention before continuing.',
        retryAfterMs: Number(e?.retryAfterMs || result.retryAfterMs || 0) || 0,
        providerFailures: Array.isArray(e?.providerFailures) ? e.providerFailures
          : (Array.isArray(result.providerFailures) ? result.providerFailures : []),
      };
    }
  }
  const summary = String(result.summary || '').trim();
  if (result.status !== 'passed' && isProviderInfraText(summary)) {
    return { code: inferCode('', summary), message: summary, retryAfterMs: Number(result.retryAfterMs || 0) || 0, providerFailures: [] };
  }
  return null;
}

/** Map any thrown error to a stable Builder error code (used by the Builder pipeline catch blocks). */
export function providerCodeFromError(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || err || '');
  if (isProviderInfraCode(code)) return inferCode(code, msg);
  if (isProviderInfraText(msg)) return inferCode('', msg);
  return null;
}

export default { PROVIDER_INFRA_CODES, isProviderInfraCode, isProviderInfraText, classifyProviderFailure, providerCodeFromError };
