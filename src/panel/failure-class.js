/**
 * Failure classification for Panel missions.
 * - `transient`: short network/5xx hiccups — retry the SAME task after a brief backoff
 *   WITHOUT consuming a task attempt, an evaluator AI call or a replan.
 * - `code`: code/verification failures OR exhausted provider/quota errors (handled by
 *   PanelEvaluator -> provider_paused immediately instead of sleeping 15s-60s).
 */
const TRANSIENT_PATTERNS = [
  /\b(?:http\s*)?(?:502|503|504|529)\b/i,
  /overloaded|temporarily unavailable|service unavailable|try again later|retry later/i,
  /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|UND_ERR_|fetch failed|network (?:error|timeout)/i,
  /\bAI (?:provider|request) (?:timed out|timeout)\b|provider timeout|request timed out/i,
];
const NEVER_TRANSIENT = /FORBIDDEN_SCOPE|SECURITY_CRITICAL|STATIC_FAILED|TEST_FAILED|AI_NO_KEY|AI_AUTH|AI_MODEL_UNAVAILABLE|AI_QUOTA|AI_RATE_LIMIT|AI_UNAVAILABLE|PROVIDER_TEMPORARY_ERROR|SyntaxError|ReferenceError|TypeError|Assertion/i;
const FATAL_PROVIDER_TEXT_RE = /AI quota\/rate limit was reached|All configured AI providers are paused|quota (?:exceeded|exhausted)|insufficient[_ -]?(?:quota|balance|credit)|out of credits|no credits remaining|invalid.?api.?key|No verified AI model is available|Builder will try another verified model when available/i;

export function failureText(result) {
  if (!result || typeof result !== 'object') return '';
  const errs = Array.isArray(result.errors) ? result.errors : [];
  return [result.summary, ...errs.map((e) => `${e?.code || ''} ${e?.message || e || ''}`)]
    .filter(Boolean).join(' | ').slice(0, 2000);
}

export function classifyFailure(result) {
  if (result?.providerBlocked === true || result?.providerInfra === true) {
    return { kind: 'provider', text: failureText(result) };
  }
  const text = failureText(result);
  if (!text) return { kind: 'code', text };
  const errs = Array.isArray(result?.errors) ? result.errors : [];
  // QA harness schema blocks (e.g. localized 400 validation) are not app code defects.
  if (errs.length > 0 && errs.every((e) => /QA_HARNESS|QA_PAYLOAD_ADAPT_FAILED|BROWSER_UNAVAILABLE/i.test(`${e?.code || ''}`))) {
    return { kind: 'harness', text };
  }
  // A real code/test/security verdict or exhausted provider/quota error is never "transient".
  if (errs.some((e) => NEVER_TRANSIENT.test(`${e?.code || ''}`))) return { kind: 'code', text };
  if (FATAL_PROVIDER_TEXT_RE.test(text)) return { kind: 'code', text };
  if (Array.isArray(result?.checks) && result.checks.some((c) => c && c.pass === false && c.skipped !== true && c.status !== 'NOT_TESTED' && c.origin !== 'QA_HARNESS')) {
    return { kind: 'code', text };
  }
  if (TRANSIENT_PATTERNS.some((re) => re.test(text))) return { kind: 'transient', text };
  return { kind: 'code', text };
}

const RATE_LIMIT_RE = /\b(?:http\s*)?429\b|rate[\s_-]?limit|too many requests|quota|resource[\s_-]?exhausted/i;

export function isRateLimitFailure(text = '') {
  return RATE_LIMIT_RE.test(String(text || ''));
}

export function transientBackoffMs(n, base = 1500, { rateLimited = false } = {}) {
  if (rateLimited && base >= 500) {
    const effectiveBase = Math.max(base, 5000);
    return Math.min(15000, effectiveBase * (2 ** Math.max(0, n - 1)));
  }
  return Math.min(30000, base * (2 ** Math.max(0, n - 1)));
}

export default { classifyFailure, failureText, transientBackoffMs, isRateLimitFailure };
