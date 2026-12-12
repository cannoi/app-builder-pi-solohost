/**
 * User-facing product QA report — all 14 UI locales via i18n.
 * AI chat language still follows the user's message language separately.
 * v1.24.4
 */
import { t } from '../i18n/index.js';
import { localeFromLanguage, normalizeUiLocale } from '../ai/language.js';

function resolveLocale(languageOrLocale = 'en') {
  const raw = String(languageOrLocale || 'en').trim();
  if (!raw) return 'en';
  const norm = normalizeUiLocale(raw);
  if (norm) return norm;
  return localeFromLanguage(raw) || 'en';
}

function levelLabel(qa, locale) {
  const id = qa?.score?.level?.id;
  if (id) {
    const key = `qa.level.${id}`;
    const translated = t(locale, key);
    if (translated && translated !== key) return translated;
  }
  return qa?.score?.level?.label || id || 'n/a';
}

function gatesLabel(failed = [], locale = 'en') {
  return (failed || []).map((g) => {
    const key = `qa.gate.${g}`;
    const tr = t(locale, key);
    return tr !== key ? tr : g;
  }).join(', ');
}

/**
 * @param {object} qa result from runIndependentProductQa
 * @param {{ language?: string, templateId?: string }} opts
 */
export function formatProductQaReport(qa, { language = 'en', templateId = '' } = {}) {
  if (!qa) return '';
  const locale = resolveLocale(language);
  const lines = [];
  const score = qa.score?.effectiveScore ?? qa.score?.score ?? 'n/a';
  const level = levelLabel(qa, locale);
  const lifecycle = qa.lifecycle?.current || 'n/a';
  const accepted = qa.acceptance?.accepted === true;

  lines.push(t(locale, accepted ? 'qa.product.passed' : 'qa.product.failed', { score, level }));
  lines.push(t(locale, 'qa.product.lifecycle', { lifecycle }));
  if (templateId) lines.push(t(locale, 'qa.product.template', { templateId }));
  if (qa.demoShell) lines.push(t(locale, 'qa.product.demo_shell'));
  if (qa.acceptance?.failed?.length) {
    lines.push(t(locale, 'qa.product.failed_gates', { gates: gatesLabel(qa.acceptance.failed, locale) }));
  }
  // Trace/runtime summaries may be English from engines; keep as evidence lines
  if (qa.trace?.summary) lines.push(qa.trace.summary);
  if (qa.runtimeProbe?.summary) {
    lines.push(t(locale, 'qa.product.runtime', { summary: qa.runtimeProbe.summary }));
  }
  if (!accepted) lines.push(t(locale, 'qa.product.next'));
  return lines.filter(Boolean).join('\n');
}

/**
 * Full create-gate blocked message in the user's UI locale.
 */
export function formatCreateQualityBlocked({
  language = 'en',
  templateId = '',
  depthSummary = '',
  independentQa = null,
  loopResult = null,
} = {}) {
  const locale = resolveLocale(language);
  const parts = [
    t(locale, 'qa.product.gate_blocked', { templateId: templateId || 'template' }),
    depthSummary,
    independentQa ? formatProductQaReport(independentQa, { language: locale, templateId }) : '',
    t(locale, 'qa.product.improve_loop', {
      rounds: loopResult?.roundsRun ?? 0,
      max: loopResult?.maxRounds ?? 0,
      customized: Boolean(loopResult?.customized),
      reason: loopResult?.blockedReason || '',
    }),
    t(locale, 'qa.product.preserved'),
  ];
  return parts.filter(Boolean).join('\n');
}

export default { formatProductQaReport, formatCreateQualityBlocked };
