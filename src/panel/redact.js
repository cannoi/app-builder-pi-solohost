/**
 * Panel-specific secret and token redaction layer.
 * Wraps the shared engineering redactor and adds Panel/Universal Hub patterns
 * (e.g., feedback tokens, Bearer headers, query tokens, pah_/cannoi_/SHFH- tokens).
 * Never alters Feedback Hub source or configuration.
 */
import { redactText as engRedactText, redactDeep as engRedactDeep } from '../engineering/redact.js';

const EXTRA_TOKEN_RE = /\b(cannoi_[A-Za-z0-9_-]{6,}|SHFH-[A-Za-z0-9_-]{6,}|pah_[A-Za-z0-9_-]{6,}|sb_[a-z]+_[A-Za-z0-9_-]{12,})\b/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const QUERY_SECRET_RE = /([?&](?:key|api_key|apikey|token|access_token|secret|password)=)([^&\s]+)/gi;
const BASIC_RE = /\b(Basic)\s+[A-Za-z0-9+/=]{6,}/gi;

export function redactText(value) {
  if (value == null) return value;
  let out = engRedactText(String(value));
  out = out.replace(EXTRA_TOKEN_RE, '[REDACTED]');
  out = out.replace(BEARER_RE, '$1 [REDACTED]');
  out = out.replace(BASIC_RE, '$1 [REDACTED]');
  out = out.replace(QUERY_SECRET_RE, '$1[REDACTED]');
  return out;
}

export function redactDeep(value, depth = 0) {
  if (depth > 8 || value == null) return value;
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  if (typeof value === 'object') {
    const res = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(token|secret|password|passphrase|api[_-]?key|authorization|ingest[_-]?token|cookie|credential)/i.test(k) && typeof v === 'string' && v) {
        res[k] = '[REDACTED]';
      } else {
        res[k] = redactDeep(v, depth + 1);
      }
    }
    return engRedactDeep(res, depth);
  }
  return value;
}

export function capText(text, maxBytes = 16384) {
  const safe = redactText(String(text || ''));
  const buf = Buffer.from(safe, 'utf8');
  if (buf.length <= maxBytes) return { text: safe, truncated: false, bytes: buf.length };
  const sliced = buf.subarray(0, Math.max(256, maxBytes - 48)).toString('utf8');
  return {
    text: `${sliced}\n... [truncated at ${maxBytes} bytes]`,
    truncated: true,
    bytes: buf.length,
  };
}

export default { redactText, redactDeep, capText };
