import { localeFromLanguage } from '../ai/language.js';
import { t } from '../i18n/index.js';

/**
 * Honest job outcomes. Never map rollback / no-op / unverified to plain "done".
 * User-facing text uses the shared server message catalog across all supported locales.
 */
export const OUTCOMES = Object.freeze({
  DONE: 'done',
  NO_CHANGE: 'no_change',
  ROLLED_BACK: 'rolled_back',
  PARTIAL: 'partial',
  NEEDS_ACTION: 'needs_action',
  FAILED: 'failed',
});

/** Normalizes any language name ('Vietnamese', 'Arabic') or locale ('id', 'tl', 'pt-BR') to a catalog locale. */
export function localeOf(language = '') {
  return localeFromLanguage(language);
}

export function outcomeIcon(outcome) {
  switch (outcome) {
    case OUTCOMES.DONE: return '✓';
    case OUTCOMES.NO_CHANGE: return '○';
    case OUTCOMES.ROLLED_BACK: return '↩';
    case OUTCOMES.PARTIAL: return '◐';
    case OUTCOMES.NEEDS_ACTION: return '⚠';
    case OUTCOMES.FAILED: return '✗';
    default: return '•';
  }
}

function titleFor(locale, outcome) {
  const key = `outcomes.title.${outcome}`;
  const translated = t(locale, key);
  return translated === key ? outcome : translated;
}

/**
 * @param {{ locale?: string, outcome: string, reason?: string, next?: string }} opts
 */
export function formatOutcomeMessage({ locale = 'en', outcome, reason = '', next = '' } = {}) {
  const loc = localeOf(locale);
  const title = titleFor(loc, outcome);
  const lines = [`${outcomeIcon(outcome)} ${title}`];
  if (reason) lines.push(reason);
  if (next) lines.push(t(loc, 'outcomes.next_prefix', { next }));
  return lines.join('\n');
}

export function mapPatchResult({ filesChanged = 0, rolledBack = false, schemaMismatch = false, verified = false, unverified = false } = {}) {
  if (rolledBack) {
    return {
      outcome: OUTCOMES.ROLLED_BACK,
      reasonKey: 'outcomes.rolled_back.reason',
      nextKey: 'outcomes.rolled_back.next',
      reasonEn: t('en', 'outcomes.rolled_back.reason'),
      reasonVi: t('vi', 'outcomes.rolled_back.reason'),
      nextEn: t('en', 'outcomes.rolled_back.next'),
      nextVi: t('vi', 'outcomes.rolled_back.next'),
    };
  }
  if (schemaMismatch) {
    return {
      outcome: OUTCOMES.NEEDS_ACTION,
      reasonKey: 'outcomes.schema_mismatch.reason',
      nextKey: 'outcomes.schema_mismatch.next',
      reasonEn: t('en', 'outcomes.schema_mismatch.reason'),
      reasonVi: t('vi', 'outcomes.schema_mismatch.reason'),
      nextEn: t('en', 'outcomes.schema_mismatch.next'),
      nextVi: t('vi', 'outcomes.schema_mismatch.next'),
    };
  }
  if (!filesChanged) {
    return {
      outcome: OUTCOMES.NO_CHANGE,
      reasonKey: 'outcomes.no_change.reason',
      nextKey: 'outcomes.no_change.next',
      reasonEn: t('en', 'outcomes.no_change.reason'),
      reasonVi: t('vi', 'outcomes.no_change.reason'),
      nextEn: t('en', 'outcomes.no_change.next'),
      nextVi: t('vi', 'outcomes.no_change.next'),
    };
  }
  const full = verified && !unverified;
  const prefix = full ? 'outcomes.done' : 'outcomes.partial';
  return {
    outcome: full ? OUTCOMES.DONE : OUTCOMES.PARTIAL,
    reasonKey: `${prefix}.reason`,
    nextKey: `${prefix}.next`,
    reasonEn: t('en', `${prefix}.reason`),
    reasonVi: t('vi', `${prefix}.reason`),
    nextEn: t('en', `${prefix}.next`),
    nextVi: t('vi', `${prefix}.next`),
  };
}

/** One call: structured result → localized text + icon (what the chat/UI shows). */
export function outcomeBrief(mapped, language = 'English', extra = {}) {
  const loc = localeOf(language);
  const altReason = mapped[`reason${loc.charAt(0).toUpperCase()}${loc.slice(1)}`] || '';
  const baseReason = mapped.reasonKey
    ? t(loc, mapped.reasonKey, mapped.reasonVars)
    : (altReason || mapped.reasonEn || mapped.reason || '');
  const reason = baseReason + (extra.detail ? `\n${extra.detail}` : '');
  const altNext = mapped[`next${loc.charAt(0).toUpperCase()}${loc.slice(1)}`] || '';
  const next = mapped.nextKey
    ? t(loc, mapped.nextKey, mapped.nextVars)
    : (altNext || mapped.nextEn || mapped.next || '');
  return {
    outcome: mapped.outcome,
    icon: outcomeIcon(mapped.outcome),
    title: titleFor(loc, mapped.outcome),
    reason,
    next,
    message: formatOutcomeMessage({ locale: loc, outcome: mapped.outcome, reason, next }),
  };
}

