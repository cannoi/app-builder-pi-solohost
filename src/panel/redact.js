/**
 * Panel-specific secret and token redaction layer.
 * Wraps the shared engineering redactor and adds Panel/Universal Hub patterns
 * (e.g., feedback tokens, Bearer headers, query tokens, pah_/cannoi_/SHFH- tokens).
 * Never alters Feedback Hub source or configuration.
 */
import { redactText as engRedactText } from '../engineering/redact.js';

const EXTRA_TOKEN_RE = /\b(cannoi_[A-Za-z0-9_-]{6,}|SHFH-[A-Za-z0-9_-]{6,}|pah_[A-Za-z0-9_-]{6,}|sb_[a-z]+_[A-Za-z0-9_-]{12,})\b/g;
const BEARER_RE = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const QUERY_SECRET_RE = /([?&](?:key|api_key|apikey|token|access_token|secret|password)=)([^&\s]+)/gi;
const BASIC_RE = /\b(Basic)\s+[A-Za-z0-9+/=]{6,}/gi;

export function redactText(value) {
  if (value == null) return value;
  let out = String(value);
  out = out.replace(EXTRA_TOKEN_RE, '[REDACTED]');
  out = out.replace(BEARER_RE, '$1 [REDACTED]');
  out = out.replace(BASIC_RE, '$1 [REDACTED]');
  out = out.replace(QUERY_SECRET_RE, '$1[REDACTED]');
  out = engRedactText(out);
  out = out.replace(EXTRA_TOKEN_RE, '[REDACTED]');
  out = out.replace(BEARER_RE, '$1 [REDACTED]');
  out = out.replace(BASIC_RE, '$1 [REDACTED]');
  out = out.replace(QUERY_SECRET_RE, '$1[REDACTED]');
  return out;
}

const SECRET_KEY_WORDS = 'token|secret|password|passphrase|api[_-]?key|authorization|ingest[_-]?token|cookie|credential';
// Whole-key match (`apiKey`, `access_token`, `password`) — NOT any key that merely contains the word
// (`passwordField`, `tokenRefreshScreen`, `secretSantaMode` are ordinary plan/spec properties).
const SECRET_KEY_RE = new RegExp(`^(?:[A-Za-z0-9]*[_-])?(?:${SECRET_KEY_WORDS})s?$|[a-z0-9](?:Token|Secret|Password|Passphrase|ApiKey|Authorization|Cookie|Credential)s?$`, 'i');
const STRICT_SECRET_KEY_RE = /^(?:password|passphrase|secret|token|api[_-]?key|authorization)$/i;

/** A field value is a secret only when the KEY names a secret AND the value looks like one (not prose like "login form with password"). */
function isSecretField(key, value) {
  if (typeof value !== 'string' || !value) return false;
  if (!SECRET_KEY_RE.test(String(key))) return false;
  if (STRICT_SECRET_KEY_RE.test(String(key))) return !/\s{2,}/.test(value) && value.trim().split(/\s+/).length <= 2;
  return !/\s/.test(value.trim()) && value.length >= 6;
}

export function redactDeep(value, depth = 0) {
  if (depth > 8 || value == null) return value;
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, depth + 1));
  if (typeof value === 'object') {
    const res = {};
    for (const [k, v] of Object.entries(value)) {
      if (isSecretField(k, v)) {
        res[k] = '[REDACTED]';
      } else {
        res[k] = redactDeep(v, depth + 1);
      }
    }
    // Strings were already redacted by redactText above. Do NOT re-run the shared engineering redactDeep here: it masks
    // any value whose KEY merely contains "token"/"password" (e.g. `passwordField`), which blanked normal plan_spec text.
    return res;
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
