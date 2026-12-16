/**
 * First-run product quality: domain feature hints + anti UI-collapse rules.
 * Learned from real outputs like milk-tea-order-manager (bare HTML, broken POST body, missing cart).
 */
import { QUALITY_THRESHOLDS } from '../quality/contract.js';
import { detectBriefArchetype } from '../panel/brief.js';

export function domainFeatureHints(idea = '') {
  const q = String(idea || '').toLowerCase();
  const hints = [];

  const isOrder = /(?<![\p{L}\p{N}_])(order|cart|menu|shop|store|milk\s*tea|coffee|pos|bán|đặt hàng|giỏ|thực đơn|trà sữa|quán)(?![\p{L}\p{N}_])/iu.test(q);
  const isCrm = /(?<![\p{L}\p{N}_])(crm|customer|pipeline|contact|khách hàng)(?![\p{L}\p{N}_])/iu.test(q);
  const isTask = /(?<![\p{L}\p{N}_])(task|todo|kanban|project|công việc)(?![\p{L}\p{N}_])/iu.test(q);
  const archetype = detectBriefArchetype(idea);

  if (archetype === 'canvas-game') {
    hints.push(
      'PLAYABLE 2D/CANVAS GAME: make the playable <canvas> + requestAnimationFrame game loop + keyboard/touch controls + HUD (Score/Lives/Wave) the primary experience. Do NOT leave generic "Records / Detail" CRUD sidebars or an "Add Record" modal blocking the screen.',
    );
  }
  if (archetype === 'pos-register') {
    hints.push(
      'POS REGISTER SCREEN: replace the generic "Records" dashboard with an immediate POS Checkout screen (tap product cards to add to cart, adjust qty/discount, calculate change, complete sale -> POST /api/orders). Keep inventory/history in secondary tabs, and ensure [hidden] { display: none !important; } is set for any modal.',
    );
  }

  if (isOrder) {
    hints.push(
      'ORDER/MENU APP: implement (1) menu list with name+price, (2) add/edit items with matching API body fields, (3) simple cart or order list with totals, (4) persist data under /data or memory with clear save.',
      'API coherence: if UI POSTs {name,price} the server must accept {name,price}; do not only support {id,price} update while the form sends create fields.',
      'Separate customer view (browse + add to cart) from admin/menu editor if space allows — still one page is OK with two clear sections.',
    );
  }
  if (isCrm) {
    hints.push('CRM: contacts list + form (name, email/stage) + POST/GET API that share the same field names.');
  }
  if (isTask) {
    hints.push('TASKS: task list + status field + add form; empty state message.');
  }
  if (!hints.length) {
    hints.push('Implement the primary user journey end-to-end: list + create form + API with matching JSON fields.');
  }
  return hints;
}

/** Prompt block injected into template customize / improve to prevent demo-level UI regression */
export function professionalUiGuard() {
  return `UI QUALITY GUARD (mandatory):
- Do NOT collapse the UI into a bare unstyled page (no single-line HTML, no "Loading..." only demo).
- Keep a professional layout: header/status, card sections, readable typography, spacing, form labels, primary button, list panel.
- Keep CSS in <style> (or a stylesheet) with layout for mobile and desktop (max-width container, grid/flex).
- Keep working fetch() calls, empty states, and basic error/toast feedback.
- Preserve /health, Dockerfile, docker-compose.yml (127.0.0.1, pi.ui.primary), config_options.yml.
- Prefer improving the existing professional template UI over rewriting a minimal shell from scratch.
- Every form field the UI sends must be handled by the matching API route (no silent no-ops).
- INTERNATIONAL UX (mandatory): write the initial UI in the user's effective/requested language and ship 2 requested locales by default (user language + English, or English + one second locale). Do not hardcode English/Vietnamese or any fixed language pair. Use an extensible locale dictionary and persisted language switcher, optionally offering a clearly labeled machine-translated "Add 9 Pi languages" action, and keep each view in one selected language (no mixed-language labels or empty keys). Use locale-aware Intl formatting and support RTL (dir="rtl") when a requested language (like Arabic ar) needs it.
- Use meaningful, consistent icons (inline SVG or lightweight Unicode symbols) with accessible labels; do not depend on remote icon/CDN assets.
- Chat/AI surfaces must detect the user's message language across all supported languages (en, vi, id, fil, es, pt-BR, hi, ar, tr) and reply in that same language. Keep this behavior explicit in the system prompt and preserve it in UI/API wiring.
- First-run must be usable by a non-technical person: helpful empty states, inline validation, loading/disabled states, success/error feedback, and sample-free real workflows.
- Responsive quality is required: viewport meta, mobile breakpoint, keyboard focus, semantic labels, and accessible button names.
- VISUAL DESIGN EXCELLENCE (mandatory): Tailor color palette, typography, and surface contrast to the domain and user's style request (e.g., warm cream/pastel light theme for cafes, shops, education, health; crisp slate light theme for CRM/ERP/productivity; refined studio dark theme only for developer, monitoring, AI, media, or gaming apps). Never leave a generic #0b1220 dark shell when the user asked for warm/pastel/light/modern styling. Include KPI summary strip, search/filter bar, clear status badges, working edit/delete actions wired to API, and >=42px mobile touch targets.
- LOCAL VENDOR KIT (pre-installed in public/vendor/, 0 npm/CDN needed): You can immediately use /vendor/solohost-ui.css (standardized cards, buttons, modals with [hidden] fix), /vendor/icons.js (import { icon, hydrateIcons } from '/vendor/icons.js'), and /vendor/charts.js (import { renderBarChart, renderLineChart, renderDonutChart } from '/vendor/charts.js').
- CSS MODAL HYGIENE: Whenever using [hidden] on modals/backdrops/panels (.modal-backdrop[hidden]), ALWAYS define [hidden] { display: none !important; } in CSS so display: flex never leaves a modal blocking the screen on first load.
- FRONTEND CODE HYGIENE: Always escape dynamic HTML with escapeHtml() to prevent XSS; never declare duplicate function names (e.g. two refresh() functions); never attach both inline onsubmit="..." and addEventListener('submit', ...) on the same form; never embed raw markdown chat prompts into APP_SUMMARY; ensure every inline onclick="..." attribute has balanced parentheses.
- Do not claim a feature works unless its UI, API, persistence path, and error handling are all implemented.`;
}

export function buildCustomizePrompt({ idea, templateId, phase, assessment }) {
  const hints = domainFeatureHints(idea);
  const issues = (assessment?.depth?.issues || assessment?.issues || []).join(', ') || 'none';
  return [
    professionalUiGuard(),
    `Template base: ${templateId || 'unknown'}`,
    `User request: ${idea}`,
    `Checklist issues: ${issues}; score=${assessment?.depth?.score ?? assessment?.score ?? 'n/a'}`,
    `Domain requirements:\n- ${hints.join('\n- ')}`,
    phase === 1
      ? 'PHASE 1: Map template form/list/API to this product domain with professional UI (not a demo).'
      : phase === 2
        ? 'PHASE 2: Complete primary journey (create+list+any cart/order/total). Fix API field mismatches.'
        : 'PHASE 3: Polish copy, empty states, validation; remove placeholders; first-run ready for a shop owner.',
  ].join('\n\n');
}

/** Extra product-checklist signals for professional first-run UI */
export function professionalUiMetrics(html = '', server = '', extraCss = '', extraUiText = '') {
  const issues = [];
  const metrics = {
    cssChars: 0,
    hasHeader: false,
    hasLayout: false,
    minifiedBare: false,
    visibleChars: 0,
  };
  // Strip made-by badge styles cleanly per <style> tag so preceding <style> blocks are preserved
  const htmlStr = String(html || '');
  const styleBlocks = [];
  for (const m of htmlStr.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
    const cleaned = String(m[1] || '').replace(/\.paf-made-by\s*\{[^}]*\}/gi, '').trim();
    if (cleaned) styleBlocks.push(cleaned);
  }
  const htmlNoBadge = htmlStr.replace(/<img[^>]*paf-made-by[^>]*>/gi, '');
  let css = [styleBlocks.join('\n'), String(extraCss || '').trim()].filter(Boolean).join('\n');
  metrics.cssChars = css.length;
  metrics.hasHeader = /<header[\s>]/i.test(htmlNoBadge) || /class=["'][^"']*brand/i.test(htmlNoBadge);
  const hasTailwind = /tailwindcss|@tailwindcss\/browser/i.test(htmlNoBadge);
  const hasUtilityLayout = /\b(?:grid|flex|grid-cols-|flex-col|flex-row|space-y-|gap-)\b/i.test(htmlNoBadge);
  metrics.hasLayout = /display\s*:\s*grid|display\s*:\s*flex|grid-template|flex-direction|\.card\b/i.test(css)
    || /class=["'][^"']*\b(card|grid|layout|flex)\b/i.test(htmlNoBadge)
    || (hasTailwind && hasUtilityLayout);
  const visible = htmlNoBadge
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  metrics.visibleChars = visible.length;
  metrics.hasViewport = /<meta[^>]+name=["']viewport["']/i.test(htmlNoBadge);
  const hasTailwindResponsive = /\b(?:sm|md|lg|xl|2xl):[a-z0-9-]+/i.test(htmlNoBadge);
  metrics.hasResponsive = /@media\s*\(|grid-template-columns\s*:\s*repeat\(\s*auto-(?:fit|fill)|clamp\(/i.test(css)
    || hasTailwindResponsive
    || (hasTailwind && /\b(max-w-|container)\b/i.test(htmlNoBadge));
  metrics.hasFormLabels = /<label\b/i.test(htmlNoBadge) || /aria-label=/i.test(htmlNoBadge);
  metrics.hasIcons = /<svg\b|\bicon-[a-z0-9-]+|\bfa-[a-z0-9-]+|[\u{1F300}-\u{1FAFF}]/iu.test(htmlNoBadge);
  const localeSource = `${htmlNoBadge}\n${String(extraUiText || '')}`;
  const hasHtmlLang = /\blang=["'][a-z]{2,3}(?:-[a-z0-9]{2,8})*["']/i.test(localeSource);
  const hasDictSignal = /(language|locale|i18n|translations|data-i18n)/i.test(localeSource);
  const emptyJsonKey = /"[a-z0-9_.-]{2,40}"\s*:\s*""/i.test(String(extraUiText || ''));
  metrics.hasEmptyI18nKey = emptyJsonKey;
  metrics.hasLanguageFoundation = hasHtmlLang && hasDictSignal && !emptyJsonKey;
  const compact = htmlNoBadge.replace(/\s+/g, ' ').trim();
  const hasRichExternalStyling = hasTailwind || /<link[^>]+rel=["']stylesheet["']/i.test(htmlNoBadge);
  const {
    MIN_CSS_CHARS,
    MIN_VISIBLE_CHARS,
    MIN_COMPACT_HTML,
    MIN_BARE_CSS,
  } = QUALITY_THRESHOLDS.FIRST_RUN;
  metrics.minifiedBare =
    (compact.length > 0 && compact.length < MIN_COMPACT_HTML && metrics.cssChars < MIN_BARE_CSS && !hasRichExternalStyling)
    || (metrics.visibleChars < MIN_VISIBLE_CHARS && !metrics.hasHeader)
    || (metrics.cssChars < 60 && !hasRichExternalStyling && metrics.visibleChars < 140);
  if (metrics.minifiedBare) issues.push('ui_unprofessional_bare');
  if (metrics.cssChars < MIN_CSS_CHARS && !metrics.hasLayout) issues.push('ui_lacks_layout_css');
  if (html && !metrics.hasViewport) issues.push('ui_missing_viewport');
  if (html && !metrics.hasResponsive) issues.push('ui_missing_mobile_layout');
  if (html && !metrics.hasFormLabels && /<form\b/i.test(htmlNoBadge)) issues.push('ui_missing_accessible_labels');
  if (emptyJsonKey) issues.push('ui_empty_i18n_keys');
  // API field mismatch: UI clearly uses name+price create, server POST only destructures id/price
  if (/getElementById\(['"]name['"]\)|name=["']name["']/i.test(html) && /price/i.test(html)) {
    if (/req\.body/.test(server) || /const\s*\{[^}]*\}\s*=\s*req\.body/.test(server)) {
      const onlyIdPrice = /const\s*\{\s*id\s*,\s*price\s*\}/.test(server)
        || /const\s*\{\s*id\s*\}/.test(server);
      const acceptsName = /\bname\b/.test(server) && /req\.body|body\.name|\{[^}]*name/.test(server);
      if (onlyIdPrice && !acceptsName) issues.push('api_ui_field_mismatch');
    }
  }
  return { metrics, issues };
}

export default {
  domainFeatureHints,
  professionalUiGuard,
  buildCustomizePrompt,
  professionalUiMetrics,
};
