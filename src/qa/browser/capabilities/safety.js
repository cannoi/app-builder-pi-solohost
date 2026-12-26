/**
 * Unified Browser QA Capability — Multilingual Destructive Action Guard.
 */

export const DESTRUCTIVE_ACTION_PATTERN = /(?<![\p{L}\p{N}_])(delete|remove|drop|destroy|wipe|truncate|erase|reset[-_\s]?db|purge|logout|log\s*out|sign\s*out|pay|payment|checkout|purchase|buy\s*now|clear\s*all|unsubscribe|cancel\s*subscription|xóa|xoá|đăng\s*xuất|thanh\s*toán|hapus|eliminar|حذف|sil)(?![\p{L}\p{N}_])/iu;

export function isDestructiveLabel(text = '') {
  return DESTRUCTIVE_ACTION_PATTERN.test(String(text || ''));
}

export function guardActionSafety({ kind = '', selector = '', text = '', label = '', url = '', allowDestructive = false } = {}) {
  const combined = `${selector} ${text} ${label}`;
  if (allowDestructive === true) return { allowed: true };
  if (['click', 'submit', 'navigate'].includes(String(kind).toLowerCase()) && isDestructiveLabel(combined)) {
    return {
      allowed: false,
      code: 'DESTRUCTIVE_ACTION_BLOCKED',
      reason: `Potentially destructive action blocked without confirmation: "${combined.trim().slice(0, 80)}"`,
      needsConfirmation: true,
    };
  }
  if (url && /^javascript:/i.test(String(url).trim())) {
    return {
      allowed: false,
      code: 'FORBIDDEN_URL',
      reason: 'javascript: URLs are forbidden',
      needsConfirmation: false,
    };
  }
  return { allowed: true };
}

export default {
  DESTRUCTIVE_ACTION_PATTERN,
  isDestructiveLabel,
  guardActionSafety,
};
