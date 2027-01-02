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

export function blueprintMatchesRoute(blueprint, activeRoute, { serverText = '', seededItems = [] } = {}) {
  const entities = Array.isArray(blueprint?.entities) ? blueprint.entities : [];
  if (!entities.length) return { matched: false, entity: null, blueprintStale: false };

  const routeName = String(activeRoute || '').replace(/^\/api\//, '').split('/')[0].toLowerCase().replace(/s$/, '');
  const seedKeys = seededItems[0] && typeof seededItems[0] === 'object'
    ? new Set(Object.keys(seededItems[0]).filter((k) => !/^(?:id|_id|created_?at|updated_?at)$/i.test(k)).map((k) => k.toLowerCase()))
    : new Set();

  const routeFields = new Set(extractRouteScopedBodyFields(serverText, activeRoute).map((f) => f.toLowerCase()));

  const matchedEntity = entities.find((e) => {
    const en = String(e?.tableName || e?.name || '').toLowerCase().replace(/s$/, '');
    return en && (en === routeName || routeName.includes(en) || en.includes(routeName));
  }) || null;

  if (matchedEntity) {
    const eFields = (matchedEntity.fields || [])
      .map((f) => String(f?.name || '').toLowerCase())
      .filter((k) => k && !/^(?:id|created_?at|updated_?at)$/i.test(k));
    if (seedKeys.size > 0 && eFields.length > 0 && !eFields.some((k) => seedKeys.has(k))) {
      return { matched: false, entity: null, blueprintStale: true, reason: `Blueprint entity "${matchedEntity.name || matchedEntity.tableName}" does not match runtime seed keys for ${activeRoute}` };
    }
    if (routeFields.size > 0 && eFields.length > 0 && !eFields.some((k) => routeFields.has(k))) {
      return { matched: false, entity: null, blueprintStale: true, reason: `Blueprint entity "${matchedEntity.name || matchedEntity.tableName}" does not match ${activeRoute} request fields` };
    }
    return { matched: true, entity: matchedEntity, blueprintStale: false };
  }

  for (const ent of entities) {
    const eFields = (ent?.fields || [])
      .map((f) => String(f?.name || '').toLowerCase())
      .filter((k) => k && !/^(?:id|created_?at|updated_?at)$/i.test(k));
    const seedOverlap = seedKeys.size > 0 && eFields.some((k) => seedKeys.has(k));
    const routeOverlap = routeFields.size > 0 && eFields.some((k) => routeFields.has(k));
    if (seedOverlap || routeOverlap) {
      return { matched: true, entity: ent, blueprintStale: false };
    }
  }

  return {
    matched: false,
    entity: null,
    blueprintStale: true,
    reason: `Blueprint entities [${entities.map((e) => e.name || e.tableName).join(', ')}] do not match runtime route ${activeRoute}`,
  };
}

export function extractNumericRangeConstraints(serverText = '', uiText = '') {
  const ranges = new Map();
  const setRange = (field, min, max) => {
    const k = String(field || '').trim();
    if (!k || JS_DOM_NOISE_KEYS.has(k)) return;
    const prev = ranges.get(k) || {};
    const next = {
      min: Number.isFinite(min) ? min : prev.min,
      max: Number.isFinite(max) ? max : prev.max,
    };
    ranges.set(k, next);
    const nk = normFieldKey(k);
    if (nk && nk !== k) ranges.set(nk, next);
  };

  for (const m of String(uiText || '').matchAll(/<input\b([^>]{0,400})>/gi)) {
    const attrs = m[1] || '';
    const nameM = attrs.match(/\b(?:name|id)=["']([A-Za-z_][A-Za-z0-9_-]*)["']/i);
    if (!nameM) continue;
    const minM = attrs.match(/\bmin=["'](-?\d+(?:\.\d+)?)["']/i);
    const maxM = attrs.match(/\bmax=["'](-?\d+(?:\.\d+)?)["']/i);
    if (minM || maxM) {
      setRange(nameM[1].replace(/-/g, '_'), minM ? Number(minM[1]) : undefined, maxM ? Number(maxM[1]) : undefined);
    }
  }

  const sText = String(serverText || '');
  for (const m of sText.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\s*(?:<|<=)\s*(-?\d+(?:\.\d+)?)\s*\|\|\s*\1\s*(?:>|>=)\s*(-?\d+(?:\.\d+)?)/g)) {
    setRange(m[1], Number(m[2]), Number(m[3]));
  }
  for (const _m of sText.matchAll(/\b(?:rating|stars?)\b/gi)) {
    if (!ranges.has('rating')) setRange('rating', 1, 5);
    break;
  }
  return ranges;
}

export function extractRouteScopedBodyFields(serverText = '', activeRoute = '') {
  const sText = String(serverText || '');
  if (!sText || !activeRoute) return [];
  const escapedRoute = String(activeRoute).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const routeRe = new RegExp(`['"\`]${escapedRoute}(?:\\/[^'"\`]*)?['"\`]`, 'g');
  const collected = new Set();
  const add = (raw) => {
    const f = String(raw || '').trim();
    if (!f || f.length > 48 || JS_DOM_NOISE_KEYS.has(f)) return;
    if (/^(?:id|_id|created_at|updated_at|createdAt|updatedAt)$/i.test(f)) return;
    collected.add(f);
  };

  let match;
  while ((match = routeRe.exec(sText)) !== null) {
    const idx = match.index;
    const win = sText.slice(idx, idx + 1400);
    const isWriteHandler = /POST|PUT|PATCH|\.(?:post|put|patch)\(/i.test(sText.slice(Math.max(0, idx - 40), idx + 200));
    if (!isWriteHandler && collected.size > 0) continue;
    for (const m of win.matchAll(/const\s*\{([^}]{1,200})\}\s*=\s*(?:req\.body|body|payload|JSON\.parse\([^)]*\)|await\s+readJson\([^)]*\)|[A-Za-z_]\w*)/g)) {
      m[1].split(',').map((s) => s.split(':')[0].split('=')[0].trim()).filter(Boolean).forEach(add);
    }
    for (const m of win.matchAll(/\b(?:req\.body|body|payload)\??\.([A-Za-z_][A-Za-z0-9_]*)(?!\s*\()/g)) add(m[1]);
    for (const bm of win.matchAll(/(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:await\s+)?(?:JSON\.parse|readBody|readJson|parseJsonBody|getBody)\s*\(/g)) {
      const vn = bm[1];
      const vRe = new RegExp(`\\b${vn}\\??\\.([A-Za-z_][A-Za-z0-9_]*)(?!\\s*\\()`, 'g');
      for (const fm of win.matchAll(vRe)) add(fm[1]);
    }
    for (const im of win.matchAll(/INSERT\s+INTO\s+[A-Za-z_][A-Za-z0-9_]*\s*\(([^)]{1,300})\)/gi)) {
      im[1].split(',').map((s) => s.trim().replace(/[`"']/g, '')).filter(Boolean).forEach(add);
    }
  }
  return [...collected];
}

/**
 * Infer field types ('number' | 'boolean' | 'email' | 'date') from SQL, JS server code, HTML forms, and seeded items.
 * Runtime & source truth always take precedence over blueprint entities (RC1).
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

  // 1. Seeded runtime record types (most truthful)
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

  // 5. Blueprint entity fields ONLY as fallback when not already known from runtime/source
  for (const f of entity?.fields || []) {
    const ft = String(f?.type || '').toLowerCase();
    if (['number', 'integer', 'float', 'decimal', 'currency'].includes(ft)) setType(f.name, 'number');
    else if (ft === 'boolean') setType(f.name, 'boolean');
    else if (ft === 'email') setType(f.name, 'email');
    else if (ft === 'date' || ft === 'datetime') setType(f.name, 'date');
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
  for (const bm of sText.matchAll(/(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(?:await\s+)?(?:JSON\.parse|readBody|readJson|parseJsonBody|getBody)\s*\(/g)) {
    const varName = bm[1];
    if (['res', 'req', 'app', 'db', 'server'].includes(varName)) continue;
    const varRe = new RegExp(`\\b${varName}\\??\\.([A-Za-z_][A-Za-z0-9_]*)(?!\\s*\\()`, 'g');
    for (const fm of sText.matchAll(varRe)) add(fm[1]);
  }
  for (const m of String(uiText || '').matchAll(/<(?:input|select|textarea)\b[^>]*(?:name|id)=["']([A-Za-z_][A-Za-z0-9_-]*)["']/gi)) {
    const f = m[1].replace(/-/g, '_');
    if (!/search|filter|q|tab|modal|btn|theme/i.test(f)) add(f);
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
 * Adapt a synthetic payload after HTTP 400/422 (0 AI calls, language-agnostic):
 * - clamps numbers within detected [min, max] ranges (e.g. rating 1..5)
 * - fills missing route-scoped or seeded schema fields regardless of server error language
 * - flips string marker fields in numeric fields to valid positive numbers
 */
export function adaptPayloadOn400(body, serverError = '', typeMap = null, opts = {}) {
  if (!body || typeof body !== 'object') return null;
  const err = String(serverError || '');
  const errLower = err.toLowerCase();
  const looksNumericErr = /\b(?:number|numeric|integer|int|float|positive|valid|nan)\b|phải là số|số hợp lệ|điểm số|không hợp lệ/i.test(err);

  const next = { ...body };
  let changed = false;

  const ranges = opts?.rangeConstraints instanceof Map ? opts.rangeConstraints : null;
  if (ranges) {
    for (const [k, v] of Object.entries(next)) {
      if (typeof v !== 'number') continue;
      const r = ranges.get(k) || ranges.get(normFieldKey(k));
      if (!r) continue;
      let clamped = v;
      if (Number.isFinite(r.min) && clamped < r.min) clamped = r.min;
      if (Number.isFinite(r.max) && clamped > r.max) clamped = r.max;
      if (clamped !== v) {
        next[k] = clamped;
        changed = true;
      }
    }
  }

  const extraFields = new Set([
    ...(Array.isArray(opts?.routeFields) ? opts.routeFields : []),
    ...(opts?.seededItems?.[0] && typeof opts.seededItems[0] === 'object'
      ? Object.keys(opts.seededItems[0]).filter((k) => !/^(?:id|_id|created_?at|updated_?at)$/i.test(k))
      : []),
  ]);
  const marker = String(opts?.markerValue || body?.name || body?.title || body?.author || `QA_${Date.now().toString(36)}`);
  for (const f of extraFields) {
    if (next[f] !== undefined) continue;
    const r = ranges?.get(f) || ranges?.get(normFieldKey(f));
    if (isNumericField(f, typeMap)) {
      let val = /rating|stars?/i.test(f) ? 5 : (/price|amount|total|cost|fee|calories?/i.test(f) ? 1000 : (/score|points?/i.test(f) ? 100 : 1));
      if (r && Number.isFinite(r.min) && val < r.min) val = r.min;
      if (r && Number.isFinite(r.max) && val > r.max) val = r.max;
      next[f] = val;
    } else {
      next[f] = marker;
    }
    changed = true;
  }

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
      let val = /rating|stars?/i.test(k) ? 5 : (/price|amount|total|cost|fee|calories?/i.test(k) ? 1000 : (/score|points?/i.test(k) ? 100 : 1));
      const r = ranges?.get(k) || ranges?.get(normFieldKey(k));
      if (r && Number.isFinite(r.min) && val < r.min) val = r.min;
      if (r && Number.isFinite(r.max) && val > r.max) val = r.max;
      next[k] = val;
      changed = true;
    }
  }
  return changed ? next : null;
}
