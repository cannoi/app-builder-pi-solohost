/**
 * Shared canonical normalizer & prompt formatter for Preview UI Element Picker payloads.
 * Bridges legacy `{ className, rect: { x, y, w, h } }` and enriched payloads cleanly
 * across preview iframe, frontend app.js, AI Panel Coordinator, API routes, and Builder Agent.
 */

const ALLOWED_ATTR_KEYS = ['data-testid', 'data-id', 'aria-label', 'name', 'placeholder', 'type', 'role', 'href', 'alt', 'title'];
const ALLOWED_COMPUTED_KEYS = ['color', 'backgroundColor', 'fontSize', 'fontWeight', 'display', 'padding'];

function cleanStr(value, maxLen = 200) {
  if (value === null || value === undefined) return null;
  const s = String(value).replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, maxLen) : null;
}

function cleanNum(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : 0;
}

function normalizeMap(raw, allowedKeys, maxValLen = 120) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(raw, key)) {
      const val = cleanStr(raw[key], maxValLen);
      if (val) out[key] = val;
    }
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Normalize a selected element payload (object or JSON string) into one canonical shape.
 * Returns null if there is no meaningful identifier.
 */
export function normalizeSelectedElement(raw) {
  if (!raw) return null;
  let obj = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    try { obj = JSON.parse(trimmed); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;

  const classes = cleanStr(obj.classes ?? obj.className, 240);
  const rawRect = obj.rect && typeof obj.rect === 'object' && !Array.isArray(obj.rect) ? obj.rect : null;
  const rect = rawRect
    ? {
        x: cleanNum(rawRect.x),
        y: cleanNum(rawRect.y),
        width: cleanNum(rawRect.width ?? rawRect.w),
        height: cleanNum(rawRect.height ?? rawRect.h),
      }
    : null;

  const attributes = normalizeMap(obj.attributes, ALLOWED_ATTR_KEYS, 140);
  const computed = normalizeMap(obj.computed, ALLOWED_COMPUTED_KEYS, 80);

  const normalized = {
    tag: cleanStr(obj.tag, 40),
    kind: cleanStr(obj.kind, 40),
    friendlyLabel: cleanStr(obj.friendlyLabel, 140),
    id: cleanStr(obj.id, 120),
    selector: cleanStr(obj.selector, 320),
    parentSelector: cleanStr(obj.parentSelector, 240),
    classes,
    text: cleanStr(obj.text, 300),
    route: cleanStr(obj.route, 200),
    rect,
    attributes,
    computed,
    htmlSnippet: obj.htmlSnippet ? String(obj.htmlSnippet).replace(/\s+/g, ' ').trim().slice(0, 280) : null,
  };

  const hasIdentity = Boolean(
    normalized.selector
    || normalized.tag
    || normalized.id
    || normalized.text
    || normalized.classes
    || normalized.attributes,
  );
  return hasIdentity ? normalized : null;
}

/**
 * Format a normalized selected element + optional source file matches into a clear locked-target prompt block.
 */
export function formatSelectedElementBlock(raw, { sourceMatches = [], header = 'SELECTED UI ELEMENT (LOCKED TARGET)' } = {}) {
  const el = normalizeSelectedElement(raw);
  if (!el) return '';
  const summary = {
    tag: el.tag,
    kind: el.kind,
    friendlyLabel: el.friendlyLabel,
    id: el.id,
    selector: el.selector,
    parentSelector: el.parentSelector,
    classes: el.classes,
    text: el.text,
    route: el.route,
    rect: el.rect,
    attributes: el.attributes,
    computed: el.computed,
    htmlSnippet: el.htmlSnippet,
  };
  const compact = Object.fromEntries(Object.entries(summary).filter(([, v]) => v !== null && v !== undefined && v !== ''));
  const lines = [
    `${header}:`,
    JSON.stringify(compact),
  ];
  if (Array.isArray(sourceMatches) && sourceMatches.length) {
    lines.push('MATCHING SOURCE FILES (verified from project source):');
    for (const m of sourceMatches.slice(0, 6)) {
      const hitStr = Array.isArray(m.hits) && m.hits.length
        ? m.hits.slice(0, 3).map((h) => `L${h.line}(${h.match})`).join(', ')
        : '';
      lines.push(`- ${m.path}${hitStr ? ` — ${hitStr}` : ''}`);
    }
  }
  lines.push('Target rule: focus changes strictly on this selected UI element (or its direct template/style handler) unless the user explicitly asks for broader changes. Call inspect_selected_element if you need more line context.');
  return lines.join('\n');
}
