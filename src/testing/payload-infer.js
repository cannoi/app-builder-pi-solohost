/**
 * Dynamic schema & payload type inference for API round-trip QA (0 AI calls).
 * Combines 4 static/runtime signals + adaptive 400 retry so new domains/fields
 * never falsely fail POST validation with synthetic string markers.
 */

export const JS_DOM_NOISE_KEYS = new Set([
  'innerHTML', 'outerHTML', 'textContent', 'innerText', 'length',
  'forEach', 'map', 'filter', 'reduce', 'some', 'every', 'find', 'findIndex',
  'push', 'pop', 'shift', 'unshift', 'slice', 'splice', 'concat', 'sort', 'reverse',
  'join', 'split', 'trim', 'toLowerCase', 'toUpperCase', 'includes', 'indexOf', 'startsWith', 'endsWith', 'replace', 'match',
  'appendChild', 'removeChild', 'insertBefore', 'querySelector', 'querySelectorAll', 'getElementById', 'getElementsByClassName',
  'addEventListener', 'removeEventListener', 'classList', 'style', 'dataset', 'children', 'parentNode', 'parentElement',
  'value', 'checked', 'disabled', 'hidden', 'focus', 'blur', 'click', 'submit', 'reset',
  'toString', 'valueOf', 'constructor', '__proto__', 'hasOwnProperty', 'keys', 'values', 'entries',
  'then', 'catch', 'finally', 'json', 'text', 'status', 'ok', 'headers', 'body', 'params', 'query',
]);

const FALLBACK_NUMERIC_RE = /(?:^|_)(?:score|points?|high_?score|level|wave|kills?|lives|stage|round|rating|stars?|duration|seconds?|ms|age|year|percent|rate|price|amount|total|subtotal|cost|fee|qty|quantity|count|stock|inventory|calories?|distance|reps?|sets?|voltage|temp(?:erature)?|humidity|weight|height|width|balance)(?:$|_)/i;
const NAME_LIKE_RE = /(?:name|title|label|player|user|customer|author|email|phone|tel|address|desc|description|note|notes|comment|message|content|text|slug|code|sku|status|state|category|type|mode|role)/i;

function normFieldKey(k) {
  return String(k || '').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
}

/**
 * Infer field types ('number' | 'boolean' | 'email' | 'date') from SQL, JS server code, HTML forms, and seeded items.
 */
export function inferDynamicFieldTypes({ serverText = '', uiText = '', seededItems = [], entity = null } = {}) {
  const types = new Map();
  const setType = (rawKey, t) => {
    const k = String(rawKey || '').trim();
    if (!k || JS_DOM_NOISE_KEYS.has(k)) return;
    if (!types.has(k)) types.set(k, t);
    const nk = normFieldKey(k);
    if (nk && !types.has(nk)) types.set(nk, t);
  };

  // 0. Blueprint entity fields (highest priority)
  for (const f of entity?.fields || []) {
    const ft = String(f?.type || '').toLowerCase();
    if (['number', 'integer', 'float', 'decimal', 'currency'].includes(ft)) setType(f.name, 'number');
    else if (ft === 'boolean') setType(f.name, 'boolean');
    else if (ft === 'email') setType(f.name, 'email');
    else if (ft === 'date' || ft === 'datetime') setType(f.name, 'date');
  }

  // 1. Seeded runtime record types
  const firstSeed = Array.isArray(seededItems) ? seededItems[0] : null;
  if (firstSeed && typeof firstSeed === 'object' && !Array.isArray(firstSeed)) {
    for (const [k, v] of Object.entries(firstSeed)) {
      if (['id', 'created_at', 'updated_at', 'createdAt', 'updatedAt'].includes(k)) continue;
      if (typeof v === 'number') setType(k, 'number');
      else if (typeof v === 'boolean') setType(k, 'boolean');
    }
  }

  // 2. SQL CREATE TABLE column types
  for (const m of String(serverText || '').matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s+(INTEGER|INT|REAL|NUMERIC|FLOAT|DOUBLE|DECIMAL|BOOLEAN)\b/gi)) {
    const col = m[1];
    const sqlType = m[2].toUpperCase();
    if (['id', 'created_at', 'updated_at'].includes(col.toLowerCase())) continue;
    setType(col, sqlType === 'BOOLEAN' ? 'boolean' : 'number');
  }

  // 3. Server JS numeric coercion / validation patterns (works for any variable name)
  const sText = String(serverText || '');
  const numericPatterns = [
    /(?:Number|parseInt|parseFloat)\s*\(\s*(?:(?:req\.)?body\??\.)?([A-Za-z_][A-Za-z0-9_]*)/g,
    /Number\.(?:isFinite|isInteger|isNaN)\s*\(\s*(?:(?:req\.)?body\??\.)?([A-Za-z_][A-Za-z0-9_]*)/g,
    /\bisNaN\s*\(\s*(?:Number\s*\(\s*)?(?:(?:req\.)?body\??\.)?([A-Za-z_][A-Za-z0-9_]*)/g,
    /typeof\s+(?:(?:req\.)?body\??\.)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:===|!==|==|!=)\s*['"]number['"]/g,
    /(?:(?:req\.)?body\??\.)([A-Za-z_][A-Za-z0-9_]*)\s*(?:<=|<|>=|>)\s*0\b/g,
  ];
  for (const re of numericPatterns) {
    for (const m of sText.matchAll(re)) setType(m[1], 'number');
  }

  // 4. HTML form <input type="...">
  for (const m of String(uiText || '').matchAll(/<input\b([^>]{0,300})>/gi)) {
    const attrs = m[1] || '';
    const typeM = attrs.match(/\btype=["']([^"']+)["']/i);
    const nameM = attrs.match(/\b(?:name|id)=["']([A-Za-z_][A-Za-z0-9_-]*)["']/i);
    if (!nameM) continue;
    const fname = nameM[1].replace(/-/g, '_');
    const itype = String(typeM?.[1] || '').toLowerCase();
    if (itype === 'number' || itype === 'range') setType(fname, 'number');
    else if (itype === 'email') setType(fname, 'email');
    else if (itype === 'date' || itype === 'datetime-local') setType(fname, 'date');
    else if (itype === 'checkbox') setType(fname, 'boolean');
  }

  return types;
}

/**
 * Extract clean API body field names from serverText + uiText without matching DOM/JS methods.
 */
export function extractCleanBodyFields({ serverText = '', uiText = '' } = {}) {
  const fields = new Set();
  const add = (raw) => {
    const f = String(raw || '').trim();
    if (!f || f.length > 48) return;
    if (JS_DOM_NOISE_KEYS.has(f)) return;
    if (/^(?:id|_id|created_at|updated_at|createdAt|updatedAt)$/i.test(f)) return;
    fields.add(f);
  };

  const sText = String(serverText || '');
  // Only match req.body.<field> (or body?.<field> when not followed by '(')
  for (const m of sText.matchAll(/\breq\.body\??\.([A-Za-z_][A-Za-z0-9_]*)(?!\s*\()/g)) add(m[1]);
  for (const m of sText.matchAll(/\b(?:body|payload)\??\.([A-Za-z_][A-Za-z0-9_]*)(?!\s*\()/g)) add(m[1]);
  for (const m of sText.matchAll(/const\s*\{([^}]{1,200})\}\s*=\s*(?:req\.body|body|payload|JSON\.parse\([^)]*\))/g)) {
    m[1].split(',').map((s) => s.split(':')[0].split('=')[0].trim()).filter(Boolean).forEach(add);
  }
  // Support raw node:http servers: const b = JSON.parse(...) / await readBody(req) -> b.field
  for (const bm of sText.matchAll(/(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:await\s+)?(?:JSON\.parse|readBody|parseJsonBody|getBody)\s*\(/g)) {
    const varName = bm[1];
    if (['res', 'req', 'app', 'db', 'server'].includes(varName)) continue;
    const varRe = new RegExp(`\\b${varName}\\??\\.([A-Za-z_][A-Za-z0-9_]*)(?!\\s*\\()`, 'g');
    for (const fm of sText.matchAll(varRe)) add(fm[1]);
  }
  for (const m of String(uiText || '').matchAll(/<(?:input|select|textarea)\b[^>]*(?:name|id)=["']([A-Za-z_][A-Za-z0-9_-]*)["']/gi)) {
    const f = m[1].replace(/-/g, '_');
    if (!/search|filter|q|tab|modal|btn/i.test(f)) add(f);
  }
  return [...fields];
}

export function isNumericField(fieldName, typeMap = null) {
  const k = String(fieldName || '');
  if (typeMap?.get(k) === 'number' || typeMap?.get(normFieldKey(k)) === 'number') return true;
  if (FALLBACK_NUMERIC_RE.test(k)) return true;
  return false;
}

/**
 * Adapt a synthetic payload after HTTP 400 by flipping string marker fields that the server
 * rejects as invalid/non-numeric into valid positive numbers (0 AI calls).
 */
export function adaptPayloadOn400(body, serverError = '', typeMap = null) {
  if (!body || typeof body !== 'object') return null;
  const err = String(serverError || '');
  const errLower = err.toLowerCase();
  const looksNumericErr = /\b(?:number|numeric|integer|int|float|positive|valid|nan)\b|phải là số|số hợp lệ|điểm số|không hợp lệ/i.test(err);
  if (!looksNumericErr && !err) return null;

  const next = { ...body };
  let changed = false;
  for (const [k, v] of Object.entries(next)) {
    if (typeof v !== 'string') continue;
    const isSyntheticMarker = /^(?:rt_|PersistMarker_|QA_)/i.test(v);
    if (!isSyntheticMarker) continue;

    const norm = normFieldKey(k).replace(/_/g, ' ');
    const mentionedInErr = errLower.includes(k.toLowerCase()) || errLower.includes(norm);
    const shouldBeNumber = isNumericField(k, typeMap)
      || (mentionedInErr && looksNumericErr)
      || (looksNumericErr && !NAME_LIKE_RE.test(k));

    if (shouldBeNumber) {
      next[k] = /price|amount|total|cost|fee|calories?/i.test(k) ? 1000 : (/score|points?/i.test(k) ? 100 : 1);
      changed = true;
    }
  }
  return changed ? next : null;
}
