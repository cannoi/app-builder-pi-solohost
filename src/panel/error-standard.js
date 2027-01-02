/**
 * Unified Error Standard for App Builder for Pi SoloHost.
 * Normalizes, deduplicates, and prioritizes errors from any stage
 * (backend-qa, api-roundtrip, browser-qa, static, runtime, repair)
 * so AI Panel and Builder always see one clear, non-contradictory root cause.
 */

const PASSING_SUMMARY_RE = /(?:Nghiệm thu\s*\(\s*\d+\/\d+\s*đạt\s*\)|Acceptance check\s*\(\s*\d+\/\d+\s*passed\s*\)|^✓\s+|Đã áp dụng và kiểm tra đạt|Applied and verified)/i;

export function isNonErrorSummaryMessage(msg = '') {
  return PASSING_SUMMARY_RE.test(String(msg || '').trim());
}

/**
 * Extract an HTTP status or route signature from an error string for contradiction detection.
 */
function extractHttpSignature(msg = '') {
  const m = String(msg || '').match(/\b(GET|POST|PUT|DELETE|PATCH)\s+(\/[^\s:;)]+)[^]*?\bHTTP\s+(\d{3})\b/i);
  if (!m) return null;
  return { method: m[1].toUpperCase(), route: m[2], status: Number(m[3]) };
}

/**
 * Normalize and deduplicate errors from a job result + monitor signals.
 * - Drops passing 4/4 acceptance summaries mistakenly emitted on a failed event.
 * - Drops stale MONITORED_BUILDER_ERROR signals that contradict the current primary error
 *   (e.g. older HTTP 200 signal when the latest run returned HTTP 404).
 * - Orders primary root-cause errors before secondary NO_CODE_CHANGE symptoms.
 */
export function unifyStageErrors({ errors = [], checks = [], monitorSignals = [] } = {}) {
  const rawErrors = Array.isArray(errors) ? errors : [];
  const checkList = Array.isArray(checks) ? checks : [];
  const uiPassed = checkList.some((c) => c && (c.name === 'browser_qa' || c.name === 'ui_not_skeleton') && c.pass === true);

  const primary = [];
  const secondary = [];
  const seen = new Set();
  const primaryHttpSigs = [];

  for (const err of rawErrors) {
    const code = String(err?.code || 'ERROR').trim();
    const message = String(err?.message || err || '').trim();
    if (!message || isNonErrorSummaryMessage(message)) continue;
    const key = `${code}:${message.toLowerCase().slice(0, 160)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const item = {
      code,
      message,
      ...(err?.details ? { details: err.details } : {}),
    };
    const sig = extractHttpSignature(message);
    if (sig && code !== 'MONITORED_BUILDER_ERROR') primaryHttpSigs.push(sig);

    if (code === 'NO_CODE_CHANGE' || code === 'MONITORED_BUILDER_ERROR') {
      secondary.push(item);
    } else {
      primary.push(item);
    }
  }

  for (const sig of Array.isArray(monitorSignals) ? monitorSignals : []) {
    const msg = String(sig?.message || '').trim();
    if (!msg || isNonErrorSummaryMessage(msg)) continue;
    if (uiPassed && /Interactive verification failed/i.test(msg)) continue;
    const httpSig = extractHttpSignature(msg);
    if (httpSig && primaryHttpSigs.some((p) => p.method === httpSig.method && p.route === httpSig.route && p.status !== httpSig.status)) {
      continue; // Drop stale monitor signal from an earlier attempt with a different HTTP status
    }
    const formatted = `[${sig?.stage || 'builder'}] ${msg}`;
    const key = `MONITORED_BUILDER_ERROR:${formatted.toLowerCase().slice(0, 160)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    secondary.push({ code: 'MONITORED_BUILDER_ERROR', message: formatted });
  }

  return [...primary, ...secondary].slice(0, 8);
}

export default { isNonErrorSummaryMessage, unifyStageErrors };
