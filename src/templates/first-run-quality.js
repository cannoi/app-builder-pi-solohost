/**
 * First-run product quality: domain feature hints + anti UI-collapse rules.
 * Learned from real outputs like milk-tea-order-manager (bare HTML, broken POST body, missing cart).
 */
import { QUALITY_THRESHOLDS } from '../quality/contract.js';
import { detectBriefArchetype } from '../panel/brief.js';
import { generateDesignDirection, formatDesignDirectionPrompt } from '../design/design-direction.js';

export function domainFeatureHints(idea = '') {
  const q = String(idea || '').toLowerCase();
  const hints = [];

  const isOrder = /(?<![\p{L}\p{N}_])(order|cart|menu|shop|store|milk\s*tea|coffee|pos|bán|đặt hàng|giỏ|thực đơn|trà sữa|quán)(?![\p{L}\p{N}_])/iu.test(q);
  const isCrm = /(?<![\p{L}\p{N}_])(crm|customer|pipeline|contact|khách hàng)(?![\p{L}\p{N}_])/iu.test(q);
  const isTask = /(?<![\p{L}\p{N}_])(task|todo|kanban|project|công việc)(?![\p{L}\p{N}_])/iu.test(q);
  const isFlashcard = /flash\s*card|flashcard|vocabulary|từ\s*vựng|tu\s*vung|the\s*hoc|thẻ\s*học|spaced\s*repetition|\banki\b|học\s*từ/i.test(q);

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
  const isFinance = /(?<![\p{L}\p{N}_])(expense|budget|income|finance|ledger|spending|chi\s*tiêu|thu\s*chi|tài\s*chính|ngân\s*sách)(?![\p{L}\p{N}_])/iu.test(q);
  const isInventory = /(?<![\p{L}\p{N}_])(inventory|stock|warehouse|sku|reorder|low\s*stock|tồn\s*kho|nhập\s*xuất|kho\s*hàng|sắp\s*hết)(?![\p{L}\p{N}_])/iu.test(q);

  if (isFinance) {
    hints.push(
      'FAMILY EXPENSE / BUDGET APP: implement (1) persisted income/expense transactions with category, amount, date, note, (2) summary strip (Total Income, Total Expense, Balance) with tabular-nums, (3) category breakdown + monthly chart rendered from live API data, (4) edit/delete/filter by month & category with real persistence.',
    );
  }
  if (isInventory) {
    hints.push(
      'INVENTORY / STOCK APP: implement (1) product catalog with SKU, quantity, reorderLevel, unit price, (2) real stock-in / stock-out endpoints + audit log persisted to DB/file, (3) automatic low-stock alert panel & segmented filter (All / In Stock / Low Stock / Out of Stock), (4) tabular-nums right-aligned numeric columns.',
    );
  }
  if (isFlashcard) {
    hints.push(
      'FLASHCARD / VOCABULARY APP (not a notes app): implement (1) cards with FRONT and BACK (word + meaning), (2) Practice mode that shows front then reveals back, (3) progress tracking (known/learning counts or session stats), (4) API fields aligned: e.g. {front,back} or {word,meaning} — NEVER ship a generic Notes title/content CRUD as the product.',
      'Reject domain drift: if the idea is flashcards, /api/notes + "Save note" UI is a FAIL. Rename routes/UI to cards/vocabulary and implement practice.',
    );
  }
  const isPortfolio = /portfolio|nhi[ếe]p\s*[ảa]nh|photographer|photography|b[ộo]\s*s[ưu]u\s*t[ậa]p\s*[ảa]nh|photo\s*gallery|lookbook/i.test(q);
  if (isPortfolio) {
    hints.push(
      'PORTFOLIO / PHOTO GALLERY APP (not a CRM): implement (1) hero/profile section with creator identity, (2) filterable photo gallery grid with lightbox/modal detail view, (3) contact/booking inquiry form persisted to /api/inquiries or /api/bookings, (4) NEVER leave CRM copy such as "Contacts & pipeline" or /api/contacts.',
    );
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
- Preserve backend routes, /health, data persistence, Dockerfile, docker-compose.yml (127.0.0.1, pi.ui.primary), config_options.yml.
- STARTER REDESIGN CONTRACT: When starting from a template, the template ONLY accelerates initial structure — you MUST still customize UI, database schema/queries, API validation, and security controls for THIS exact app (never skip creating important domain files). REWRITE public/index.html, public/styles.css, and public/app.js specifically for the user's industry and idea with distinct layout structure, palette, typography, and navigation.
- BESPOKE DESIGN & TYPOGRAPHY: Use tabular numerals (font-variant-numeric: tabular-nums) for all financial values, quantities, counts, and timestamps; keep single-elevation flat surfaces with subtle 1px borders (no nested cards-within-cards); avoid cluttering static metadata with pill badges. Match <html lang="..."> strictly to the user's effective language (e.g., lang="vi" for Vietnamese, lang="en" for English).
- PER-APP SECURITY HARDENING (mandatory): set safe HTTP response headers (X-Content-Type-Options: nosniff, Referrer-Policy: no-referrer, X-Frame-Options: SAMEORIGIN, and a practical Content-Security-Policy blocking unsafe external origins), validate & sanitize all request bodies server-side (types, lengths, numeric bounds), rate-limit mutating API endpoints against abuse, never expose stack traces or secrets in API responses, escape all dynamic HTML on the client (escapeHtml), and keep credentials in .env.example rather than hardcoded source. When the app handles multi-user or sensitive private data, add basic authentication/session protection and role checks.
- Every form field the UI sends must be handled by the matching API route (no silent no-ops).
- INTERNATIONAL UX (mandatory): write the initial UI in the user's effective/requested language and ship 2 requested locales by default (user language + English, or English + one second locale). Do not hardcode English/Vietnamese or any fixed language pair. Use an extensible locale dictionary and persisted language switcher, optionally offering a clearly labeled machine-translated "Add 9 Pi languages" action, and keep each view in one selected language (no mixed-language labels or empty keys). Use locale-aware Intl formatting and support RTL (dir="rtl") when a requested language (like Arabic ar) needs it.
- Use meaningful, consistent icons (inline SVG or lightweight Unicode symbols) with accessible labels; do not depend on remote icon/CDN assets.
- Chat/AI surfaces must detect the user's message language across all supported languages (en, vi, id, fil, es, pt-BR, hi, ar, tr) and reply in that same language. Keep this behavior explicit in the system prompt and preserve it in UI/API wiring.
- First-run must be usable by a non-technical person: helpful empty states, inline validation, loading/disabled states, success/error feedback, and sample-free real workflows.
- Responsive quality is required: viewport meta, mobile breakpoint, keyboard focus, semantic labels, and accessible button names.
- VISUAL DESIGN EXCELLENCE (mandatory): Tailor color palette, typography, and surface contrast to the domain and user's style request (e.g., warm cream/pastel light theme for cafes, shops, education, health; crisp slate light theme for CRM/ERP/productivity; refined studio dark theme only for developer, monitoring, AI, media, or gaming apps). Never leave a generic #0b1220 dark shell when the user asked for warm/pastel/light/modern styling. Include KPI summary strip, search/filter bar, clear status badges, working edit/delete actions wired to API, and >=44px mobile touch targets.
- LOCAL VENDOR KIT (pre-installed in public/vendor/, 0 npm/CDN needed): Use /vendor/solohost-ui.css strictly for reset/utilities; author custom layout & component CSS matching the Design Direction brief. You can optionally use /vendor/icons.js and /vendor/charts.js.
- CSS MODAL HYGIENE: Whenever using [hidden] on modals/backdrops/panels (.modal-backdrop[hidden]), ALWAYS define [hidden] { display: none !important; } in CSS so display: flex never leaves a modal blocking the screen on first load.
- ANTI-TEMPLATE-DUMP & VISUAL CRAFT (mandatory): NEVER leave raw starter-template labels ("Dashboard", "Records", "Detail", "+ Add New", "Recent Activity", "View all records", "Visual Style (Instant · 0 AI calls)") visible in consumer, storefront, cafe, shop, marketplace, or restaurant apps. Replace ALL navigation links, headings, buttons, and empty states with real domain copy in the user's language. Use layout-top_nav_content with .hero-banner, .category-pills, and .product-grid / .product-card (aspect-ratio 4/3, crisp shadows, hover lift, clear price + CTA). NEVER reuse unrelated SVGs (e.g., coffee.svg/dripper.svg for fashion or electronics).
- SHELL GRID INTEGRITY: NEVER inject content grids or modals directly inside <div class="app-shell"> before <nav class="app-sidebar"> — place page content strictly inside <main class="app-main"> and modals outside .app-shell.
- FRONTEND CODE HYGIENE: Always escape dynamic HTML with escapeHtml() to prevent XSS; never declare duplicate function names (e.g. two refresh() functions); never attach both inline onsubmit="..." and addEventListener('submit', ...) on the same form; never embed raw markdown chat prompts into APP_SUMMARY; ensure every inline onclick="..." attribute has balanced parentheses.
- DESIGN QUALITY CONTRACT (minimal, mandatory):
  * Layout: pick a common pattern that fits the domain (Dashboard: sidebar/top-nav + main; Management: list + search + form; Shop: categories + grid + detail; Finance: summary KPIs + transactions; Booking: search + schedule + form; Content: nav + list + detail). Do not invent a one-size-fits-all skin.
  * Typography: clear hierarchy (title > body > label); min ~14px body text; no fixed heights that clip translated text (especially Vietnamese and multi-byte scripts).
  * Color: one coherent palette (bg, surface, text, primary, muted status colors); WCAG AA contrast for body text; at most 1–2 accent colors; never override a user-specified brand color.
  * Spacing: consistent gaps; avoid nested card-in-card and excessive shadows/borders; neither sparse empty viewport nor cramped corners.
  * Interaction: primary button obvious; touch targets ≥44×44 CSS px on mobile; visible :focus; clear labels and human-readable form errors; no distracting animation.
- RESPONSIVE QUALITY CONTRACT (mandatory — real layout change, not desktop scale-down):
  * Verify mental breakpoints: Desktop ~1440×900, Tablet ~820×1180, Mobile ~390×844.
  * Mobile: single-column flow, collapsible/drawer nav instead of permanent wide sidebar, forms one column, no horizontal overflow (overflow-x), keep essential actions reachable.
  * Tablet: flexible columns; nav must not dominate the viewport.
  * Desktop: efficient grid/sidebar use; content max-width readable; no overlap.
- DESIGN-AWARE CODING: read and obey any Design Direction / tokens already in the project; new screens must inherit the same palette, type, spacing, and components; do not restyle the whole app when the user asked for a small change; never replace real features with fake pretty buttons or dummy data.
- Do not claim a feature works unless its UI, API, persistence path, and error handling are all implemented.`;
}

export function buildCustomizePrompt({ idea, templateId, phase, assessment, designDirection = null, language = '' }) {
  const hints = domainFeatureHints(idea);
  const issues = (assessment?.depth?.issues || assessment?.issues || []).join(', ') || 'none';
  const brief = designDirection || generateDesignDirection(idea, templateId || '');
  const langLabel = String(language || '').trim();
  const langLine = langLabel
    ? `MANDATORY USER LANGUAGE (${langLabel}): Write ALL visible UI copy — <title>, headings, nav links, form labels, buttons, empty states, status badges, validation/toast messages, and <html lang="..."> — strictly in ${langLabel}. Never leave English starter copy ("Dashboard", "Total Products", "Add New", "Checking...") when the user language is not English.`
    : 'MANDATORY USER LANGUAGE: Detect the language of the User request and write ALL visible UI copy (<title>, headings, labels, buttons, empty states, toasts, and <html lang="...">) strictly in that language.';
  return [
    phase === 1
      ? 'PHASE 1 (REDESIGN) + BACKEND DEPTH: Rewrite public/index.html, public/styles.css, and public/app.js with a genuinely distinct layout, bespoke domain palette/typography, live KPI metrics, and interactive controls for this exact idea (remove every starter-template heading, card, and placeholder). To avoid output token truncation, write ONLY 1-2 focused files per batch_write_files call (e.g. call 1: public/index.html + public/styles.css; call 2: public/app.js; then targeted search_replace on src/server.js / src/db.js for domain routes & persistence while preserving /health).'
      : phase === 2
        ? 'PHASE 2: Complete primary journey (create+list+status updates+cart/order/server totals+daily stats). Fix any UI/API payload or route mismatches.'
        : 'PHASE 3: Polish copy, empty states, validation; remove placeholders; first-run ready for a real user.',
    `Template base: ${templateId || 'unknown'}`,
    `User request: ${idea}`,
    `Checklist issues: ${issues}; score=${assessment?.depth?.score ?? assessment?.score ?? 'n/a'}`,
    `Domain requirements:\n- ${hints.join('\n- ')}`,
    langLine,
    professionalUiGuard(),
    formatDesignDirectionPrompt(brief),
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
  // Soft mobile quality: discourage horizontal scroll traps; encourage adequate touch targets.
  metrics.hasOverflowGuard = /overflow-x\s*:\s*(?:hidden|clip)/i.test(css) || /overflow-x-hidden/i.test(htmlNoBadge);
  metrics.hasTouchComfort = /min-(?:height|width)\s*:\s*(?:4[4-9]|[5-9]\d|[1-9]\d{2,})\s*px/i.test(css)
    || /(?:min-h|min-w|h|w)-(?:11|12|14|16)\b/i.test(htmlNoBadge)
    || /padding\s*:\s*(?:1[0-9]|[2-9]\d)px\s+(?:1[6-9]|[2-9]\d)px/i.test(css);
  if (html && metrics.hasLayout && !metrics.hasOverflowGuard && !hasTailwind) {
    // Hint only when custom CSS lacks overflow guard (Tailwind apps often rely on utilities).
    issues.push('ui_missing_overflow_guard');
  }
  if (emptyJsonKey) issues.push('ui_empty_i18n_keys');
  const hasRawTemplateLeftovers = /Visual Style\s*\(Instant\s*·\s*0 AI calls\)/i.test(htmlNoBadge)
    || (/data-i18n=["']nav\.list["'][^>]*>\s*Records\s*</i.test(htmlNoBadge) && /data-i18n=["']dashboard\.viewAll["'][^>]*>\s*View all records\s*</i.test(htmlNoBadge));
  metrics.hasRawTemplateLeftovers = hasRawTemplateLeftovers;
  if (hasRawTemplateLeftovers) issues.push('ui_raw_template_leftovers');
  const hasBrokenShellInjection = /class=["'][^"']*\bapp-shell\b[^"']*["'][^>]*>[\s\S]{0,600}(?:id=["']productGrid["']|class=["'][^"']*\bproduct-grid\b)[\s\S]{0,600}class=["'][^"']*\bapp-sidebar\b/i.test(htmlNoBadge);
  metrics.hasBrokenShellInjection = hasBrokenShellInjection;
  if (hasBrokenShellInjection) issues.push('ui_broken_shell_grid');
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
  domainDriftIssues,
  isStrongTemplateMatchAllowed,
};


/**
 * Detect when generated source clearly does not match the user idea domain.
 * Used as a quality gate after template instantiate / first improve.
 */
export function domainDriftIssues(idea = '', files = {}) {
  const q = String(idea || '').toLowerCase();
  const issues = [];
  const blob = Object.entries(files || {})
    .map(([path, content]) => `${path}\n${content}`)
    .join('\n')
    .toLowerCase();

  const wantsFlash =
    /flash\s*card|flashcard|vocabulary|từ\s*vựng|tu\s*vung|thẻ\s*học|học\s*từ|anki/i.test(q);
  if (wantsFlash) {
    const hasNotesApi = /\/api\/notes\b/.test(blob) || /save note|knowledge notes|ghi chú/i.test(blob);
    const hasCardShape = /\/api\/cards\b/i.test(blob)
      || /name=["'](?:front|back|word|meaning)["']/i.test(blob)
      || /id=["'](?:front|back|practiceBtn|btn-practice)["']/i.test(blob)
      || /data-i18n=["']practice/i.test(blob)
      || /function\s+practice|startPractice|revealCard/i.test(blob);
    if (hasNotesApi && !hasCardShape) {
      issues.push('domain_drift_flashcard_as_notes');
    }
    if (!/practice|luyện|progress|tiến\s*độ|tiến độ/i.test(blob)) {
      issues.push('missing_practice_or_progress');
    }
    if (!/(front|back|word|meaning|mặt\s*trước|nghĩa)/i.test(blob)) {
      issues.push('missing_card_sides');
    }
  }

  const wantsOrder = /order|cart|menu|đặt hàng|giỏ|trà sữa|pos/i.test(q);
  if (wantsOrder && /\/api\/notes\b/.test(blob) && !/\/api\/orders\b|cart/i.test(blob)) {
    issues.push('domain_drift_order_as_notes');
  }

  const wantsPortfolio = /portfolio|nhi[ếe]p\s*[ảa]nh|photographer|photography|b[ộo]\s*s[ưu]u\s*t[ậa]p\s*[ảa]nh|photo\s*gallery|lookbook/i.test(q);
  const explicitCrm = /\b(?:crm|pipeline|sales\s*lead|clinic|hospital|patient|veterinary|th[úu]\s*y|ph[òo]ng\s*kh[áa]m|b[ệe]nh\s*nh[âa]n)\b/i.test(q);
  if (wantsPortfolio && !explicitCrm) {
    const hasCrmLeftovers = /contacts\s*&\s*pipeline|\/api\/contacts\b|std-business-crm|business-crm/i.test(blob);
    const hasGalleryUi = /gallery|b[ộo]\s*s[ưu]u\s*t[ậa]p|lightbox|albums?|portfolio/i.test(blob);
    if (hasCrmLeftovers && !hasGalleryUi) {
      issues.push('domain_drift_portfolio_as_crm');
    } else if (hasCrmLeftovers) {
      issues.push('crm_leftover_copy_in_portfolio');
    }
  }

  return issues;
}

export function isStrongTemplateMatchAllowed(idea = '', template = {}) {
  const issues = domainDriftIssues(idea, {
    'template-meta': JSON.stringify(template || {}),
  });
  // If idea is flashcard and template is knowledge/notes, block auto-confident match
  const cat = String(template?.category || template?.id || template?.name || '').toLowerCase();
  const q = String(idea || '').toLowerCase();
  if (/flashcard|từ vựng|vocabulary|học từ/i.test(q) && /knowledge|notes|note|education-knowledge/i.test(cat)) {
    return false;
  }
  const wantsPortfolio = /portfolio|nhi[ếe]p\s*[ảa]nh|photographer|photography|b[ộo]\s*s[ưu]u\s*t[ậa]p\s*[ảa]nh|photo\s*gallery|lookbook/i.test(q);
  const explicitCrm = /\b(?:crm|pipeline|sales\s*lead|clinic|hospital|patient|veterinary|th[úu]\s*y|ph[òo]ng\s*kh[áa]m|b[ệe]nh\s*nh[âa]n)\b/i.test(q);
  if (wantsPortfolio && !explicitCrm && /(?:business-crm|erp-admin|std-business-crm|std-erp-admin)/i.test(cat)) {
    return false;
  }
  return issues.length === 0;
}
