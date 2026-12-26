import { createHash } from 'node:crypto';
import { fingerprintError } from '../dare/fingerprint.js';

export function shouldBlockRepeatedAction(history, fingerprint, now = Date.now(), windowMs = 10 * 60_000, maxAttempts = 1) {
  if (!history || history.fingerprint !== fingerprint) return false;
  const last = Date.parse(history.lastAt || '');
  if (!Number.isFinite(last) || now - last > windowMs) return false;
  return Number(history.attempts || 0) >= maxAttempts;
}

export function nextRepeatState(history, fingerprint, now = Date.now()) {
  const same = history?.fingerprint === fingerprint && Number.isFinite(Date.parse(history?.lastAt || ''))
    ? Number.isFinite(now - Date.parse(history.lastAt))
    : false;
  return {
    fingerprint,
    attempts: same ? Number(history.attempts || 0) + 1 : 1,
    lastAt: new Date(now).toISOString(),
  };
}

export function repairFingerprint({
  feedback = '',
  runtime = {},
  sourceHash = '',
  approvedPlanText = '',
  selectedElement = null,
} = {}) {
  const evidence = [runtime?.error, runtime?.logs, runtime?.brief, feedback].filter(Boolean).join('\n');
  const fp = fingerprintError(evidence);
  if (fp && fp !== 'NONE' && fp !== 'UNKNOWN') return fp;
  const baseUser = `USER:${String(feedback || '').toLowerCase().replace(/\d{2,}/g, '#').replace(/https?:\/\/\S+/g, 'URL').replace(/\s+/g, ' ').trim().slice(0, 700)}`;
  const selTag = selectedElement?.selector ? `|EL:${String(selectedElement.selector).trim().slice(0, 80)}` : '';
  const planTag = approvedPlanText ? `|PL:${createHash('sha1').update(String(approvedPlanText)).digest('hex').slice(0, 8)}` : '';
  const srcTag = sourceHash ? `|SRC:${String(sourceHash).trim().slice(0, 10)}` : '';
  return `${baseUser}${selTag}${planTag}${srcTag}`;
}

/** Stop AI/DARE cycles when the same fingerprint produces no validation progress. */
export function shouldStopNoProgress({ fingerprint, previousFingerprint, attempt = 0, validationImproved = false, sourceChanged = false, maxAttempts = 2 } = {}) {
  if (validationImproved || (sourceChanged && fingerprint !== previousFingerprint)) return false;
  if (!fingerprint) return false;
  if (fingerprint === previousFingerprint && Number(attempt) >= maxAttempts) return true;
  return false;
}

export function noChangeResult(reason = 'AI produced no filesystem change.') {
  return {
    terminalState: 'NO_CHANGE',
    reason,
    next: 'Provide a clearer request, different evidence, or a required external input.',
  };
}
