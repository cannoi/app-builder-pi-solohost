/**
 * Failure classification for Panel missions.
 * - `transient`: provider/network hiccups (429, 5xx, timeouts, DNS) — retry the SAME task after a short
 *   backoff WITHOUT consuming a task attempt, an evaluator AI call or a replan.
 * - `code`: everything else — goes through the normal evaluator/replan path.
 */
const TRANSIENT_PATTERNS = [
  /\b(?:http\s*)?(?:429|502|503|504|529)\b/i,
  /rate[\s_-]?limit/i,
  /too many requests/i,
  /overloaded|temporarily unavailable|service unavailable|try again later|retry later/i,
  /quota (?:exceeded|exhausted)|resource[\s_-]?exhausted/i,
  /ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|socket hang up|UND_ERR_|fetch failed|network (?:error|timeout)/i,
  /\bAI (?:provider|request) (?:timed out|timeout)\b|provider timeout|request timed out/i,
];
const NEVER_TRANSIENT = /FORBIDDEN_SCOPE|SECURITY_CRITICAL|STATIC_FAILED|TEST_FAILED|AI_NO_KEY|AI_AUTH|AI_MODEL_UNAVAILABLE|AI_QUOTA|SyntaxError|ReferenceError|TypeError|Assertion/i;

export function failureText(result) {
  if (!result || typeof result !== 'object') return '';
  const errs = Array.isArray(result.errors) ? result.errors : [];
  return [result.summary, ...errs.map((e) => `${e?.code || ''} ${e?.message || e || ''}`)]
    .filter(Boolean).join(' | ').slice(0, 2000);
}

export function classifyFailure(result) {
  const text = failureText(result);
  if (!text) return { kind: 'code', text };
  const errs = Array.isArray(result?.errors) ? result.errors : [];
  // A real code/test/security verdict from Builder is never "transient", even if the text mentions a timeout.
  if (errs.some((e) => NEVER_TRANSIENT.test(`${e?.code || ''}`))) return { kind: 'code', text };
  if (Array.isArray(result?.checks) && result.checks.some((c) => c && c.pass === false && c.skipped !== true)) {
    return { kind: 'code', text };
  }
  if (TRANSIENT_PATTERNS.some((re) => re.test(text))) return { kind: 'transient', text };
  return { kind: 'code', text };
}

export function transientBackoffMs(n, base = 1500) {
  return Math.min(30000, base * (2 ** Math.max(0, n - 1)));
}

export default { classifyFailure, failureText, transientBackoffMs };
