/**
 * Lightweight reply-language guard for user-facing assistant text.
 * Does not translate — only detects likely language mismatch and returns a reminder
 * that callers can append to a retry prompt, or a soft prefix for UI.
 */
import { detectUserLanguage, localeFromLanguage, languageInstructionFor } from './language.js';

const CJK = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff]/;
const VIET = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;
const ARABIC = /[\u0600-\u06FF]/;
const CYRILLIC = /[\u0400-\u04FF]/;

function scriptHints(text = '') {
  const s = String(text || '');
  return {
    cjk: CJK.test(s),
    viet: VIET.test(s),
    arabic: ARABIC.test(s),
    cyrillic: CYRILLIC.test(s),
    latin: /[A-Za-z]{3,}/.test(s),
  };
}

/**
 * Heuristic: does `reply` look inconsistent with the expected user language?
 * Conservative — only flags clear mismatches (e.g. English-only reply to Vietnamese user).
 */
export function isLikelyLanguageMismatch(reply = '', expectedLanguage = 'English') {
  const expected = String(expectedLanguage || 'English').trim() || 'English';
  const text = String(reply || '').trim();
  if (text.length < 40) return false;

  const hints = scriptHints(text);
  const exp = expected.toLowerCase();

  if (exp.includes('vietnam') || exp === 'vi') {
    // Vietnamese often mixes some English technical terms; require almost no Viet diacritics + strong English
    if (!hints.viet && hints.latin && /\b(the|and|with|your|please|error|fixed|please)\b/i.test(text)) {
      return true;
    }
  }
  if (exp.includes('arabic') || exp === 'ar') {
    if (!hints.arabic && hints.latin) return true;
  }
  if (exp.includes('chinese') || exp.includes('japanese') || exp.includes('korean') || exp === 'zh' || exp === 'ja' || exp === 'ko') {
    if (!hints.cjk && hints.latin) return true;
  }
  if (exp.includes('russian') || exp.includes('ukrain')) {
    if (!hints.cyrillic && hints.latin) return true;
  }
  // Expected English but reply is clearly another script-only
  if (exp === 'english' || exp === 'en') {
    if ((hints.viet || hints.arabic || hints.cjk) && !hints.latin) return true;
  }
  return false;
}

/**
 * Build a short retry instruction when mismatch is detected.
 */
export function languageRetryInstruction(expectedLanguage = 'English') {
  return (
    `${languageInstructionFor(expectedLanguage)}\n`
    + 'Your previous draft did not match the required user language. Rewrite the entire user-facing reply in that language only.'
  );
}

/**
 * Detect language from the latest user message (convenience).
 */
export function expectedLanguageFromUserMessage(message = '', fallback = 'English') {
  try {
    return detectUserLanguage(message) || fallback;
  } catch {
    return fallback;
  }
}

export function enforceReplyLanguageMeta(reply = '', expectedLanguage = 'English') {
  const mismatch = isLikelyLanguageMismatch(reply, expectedLanguage);
  return {
    mismatch,
    expectedLanguage,
    locale: localeFromLanguage(expectedLanguage),
    retryInstruction: mismatch ? languageRetryInstruction(expectedLanguage) : '',
  };
}
