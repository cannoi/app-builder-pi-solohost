/**
 * Compact Quality Report formatter & truthfulness guard (v1.11.0, N2).
 *
 * Truthfulness rule: never claim "working" unless runtime.start, http.health,
 * and (when Chromium exists) browser.desktop all PASS.
 */
import { STATUS, isBlocking } from './validation/status.js';
import { detectUserLanguage, localeFromLanguage } from '../ai/language.js';
import { t } from '../i18n/index.js';

export const STATUS_SYMBOL = Object.freeze({
  PASS: '✓ PASS',
  WARNING: '⚠ WARNING',
  FAIL: '✗ FAIL',
  TIMEOUT: '⏱ TIMEOUT',
  NOT_AVAILABLE: '– NOT_AVAILABLE',
  NOT_TESTED: '? NOT_TESTED',
});

function stepStatus(report, id) {
  return (report?.steps || []).find((s) => s.id === id)?.status || STATUS.NOT_TESTED;
}

export function detectReportLocale(text = '') {
  return localeFromLanguage(detectUserLanguage(text));
}

export function canClaimWorking(report, { hasChromium } = {}) {
  const start = stepStatus(report, 'runtime.start');
  const health = stepStatus(report, 'http.health');
  const desktop = stepStatus(report, 'browser.desktop');
  const chromiumAvailable = hasChromium !== undefined
    ? Boolean(hasChromium)
    : desktop !== STATUS.NOT_AVAILABLE;

  if (start !== STATUS.PASS || health !== STATUS.PASS) return false;
  if (chromiumAvailable && desktop !== STATUS.PASS) return false;
  if ((report?.steps || []).some((s) => s.id !== 'report' && isBlocking(s.status))) return false;
  return true;
}

export function formatQualityReport({
  report = null,
  repairLoop = null,
  dareFixes = [],
  aiFixes = [],
  rollback = null,
  acceptanceCriteria = null,
  locale = 'en',
  hasChromium,
} = {}) {
  const loc = localeFromLanguage(locale);
  const steps = (report?.steps || []).filter((s) => s.id !== 'report');
  const desktopStatus = stepStatus(report, 'browser.desktop');
  const chromiumAvailable = hasChromium !== undefined
    ? Boolean(hasChromium)
    : desktopStatus !== STATUS.NOT_AVAILABLE;

  const working = canClaimWorking(report, { hasChromium: chromiumAvailable });
  const failingSteps = steps.filter((s) => isBlocking(s.status));
  const warningSteps = steps.filter((s) => s.status === STATUS.WARNING);

  let headline;
  if (working && !warningSteps.length) {
    headline = t(loc, 'report.working');
  } else if (working) {
    headline = t(loc, 'report.working_warn', { count: warningSteps.length });
  } else {
    const exactFail = failingSteps.length
      ? failingSteps.slice(0, 3).map((s) => `${s.id}${s.message ? `: ${String(s.message).split('\n')[0].slice(0, 60)}` : ''}`).join(', ')
      : warningSteps.length
        ? warningSteps.slice(0, 2).map((s) => s.id).join(', ')
        : (!chromiumAvailable && stepStatus(report, 'http.health') !== STATUS.PASS)
          ? 'http.health'
          : (desktopStatus !== STATUS.PASS ? `browser.desktop (${desktopStatus})` : 'runtime verification');
    headline = t(loc, 'report.partial', { detail: exactFail });
  }

  const keyIds = ['code.syntax_check', 'test.unit', 'runtime.start', 'http.health', 'http.routes', 'browser.desktop', 'browser.mobile', 'browser.console'];
  const picked = [];
  const seen = new Set();
  for (const s of steps) {
    if (keyIds.includes(s.id) || isBlocking(s.status)) {
      if (!seen.has(s.id)) {
        seen.add(s.id);
        picked.push(s);
      }
    }
  }
  const stepLines = picked.slice(0, 8).map((s) => {
    const sym = STATUS_SYMBOL[s.status] || s.status;
    const note = s.message && s.status !== STATUS.PASS ? ` (${String(s.message).split('\n')[0].slice(0, 55)})` : '';
    return `  ${sym} ${s.id}${note}`;
  });

  // Collect DARE auto-fixes & AI fixes from repairLoop history or explicit args
  const history = Array.isArray(repairLoop?.history) ? repairLoop.history : [];
  const autoFixed = [
    ...(Array.isArray(dareFixes) ? dareFixes : []),
    ...history.filter((h) => h.kind === 'dare' && h.applied !== false).map((h) => `${h.ruleId || 'DARE'}${Array.isArray(h.files) && h.files.length ? ` (${h.files.slice(0, 3).join(', ')})` : ''}`),
  ].filter(Boolean);

  const aiFixed = [
    ...(Array.isArray(aiFixes) ? aiFixes : []),
    ...history.filter((h) => h.kind === 'ai' && h.verdict !== 'rolled_back').map((h) => `${Array.isArray(h.files) && h.files.length ? h.files.slice(0, 3).join(', ') : 'patch'}${h.evidence ? ` — ${String(h.evidence).slice(0, 60)}` : ''}`),
  ].filter(Boolean);

  const rolledBackEntry = rollback
    || history.find((h) => h.verdict === 'rolled_back')
    || (repairLoop?.stopReason === 'rolled_back' ? { reason: repairLoop.reason || 'regression detected' } : null);

  const criteriaList = Array.isArray(acceptanceCriteria?.criteria)
    ? acceptanceCriteria.criteria
    : Array.isArray(acceptanceCriteria)
      ? acceptanceCriteria
      : Array.isArray(report?.acceptanceCriteria?.criteria)
        ? report.acceptanceCriteria.criteria
        : [];
  const notTestedCriteria = criteriaList.filter((c) => c.status !== STATUS.PASS && c.status !== STATUS.FAIL);

  const lines = [
    t(loc, 'report.prefix', { headline }),
    ...stepLines,
  ];
  if (autoFixed.length) {
    lines.push(t(loc, 'report.auto_fixed') + [...new Set(autoFixed)].slice(0, 3).join('; '));
  }
  if (aiFixed.length) {
    lines.push(t(loc, 'report.ai_fixed') + [...new Set(aiFixed)].slice(0, 3).join('; '));
  }
  if (rolledBackEntry) {
    const why = typeof rolledBackEntry === 'string'
      ? rolledBackEntry
      : (rolledBackEntry.reason || rolledBackEntry.message || t(loc, 'report.rollback_default'));
    lines.push(t(loc, 'report.rollback') + String(why).slice(0, 100));
  }
  if (criteriaList.length) {
    const passCount = criteriaList.filter((c) => c.status === STATUS.PASS).length;
    const failCount = criteriaList.filter((c) => c.status === STATUS.FAIL).length;
    const failPart = failCount ? t(loc, 'report.criteria_fail_part', { count: failCount }) : '';
    const ntPart = notTestedCriteria.length
      ? t(loc, 'report.criteria_nt_part', { items: notTestedCriteria.slice(0, 2).map((c) => c.text.slice(0, 36)).join(', ') })
      : '';
    lines.push(t(loc, 'report.criteria', {
      pass: passCount,
      total: criteriaList.length,
      failPart,
      ntPart,
    }));
  }
  return lines.slice(0, 13).join('\n');
}

export default {
  STATUS_SYMBOL,
  canClaimWorking,
  detectReportLocale,
  formatQualityReport,
};
