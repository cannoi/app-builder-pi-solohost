import { createHash } from 'node:crypto';

/**
 * Deterministic design-direction brief generator (P1.3) + template similarity check (P1.4).
 * Produces a distinct mood, 3-color palette + background, system font pair, and layout style
 * tailored to the user's idea/industry — never reusing one generic palette across all apps.
 */

const PALETTES = Object.freeze({
  food: [
    { mood: 'warm artisanal', bg: '#fbf7f2', surface: '#ffffff', primary: '#b45309', secondary: '#0f766e', accent: '#dc2626', fonts: 'Georgia, serif + system-ui, sans-serif', layout: 'hero-menu-grid' },
    { mood: 'fresh botanical', bg: '#f6faf5', surface: '#ffffff', primary: '#15803d', secondary: '#854d0e', accent: '#ea580c', fonts: 'ui-rounded, system-ui, sans-serif', layout: 'editorial-cards' },
    { mood: 'cozy bakery', bg: '#fff8f3', surface: '#ffffff', primary: '#9a3412', secondary: '#4d7c0f', accent: '#ca8a04', fonts: 'Palatino, Georgia, serif + system-ui, sans-serif', layout: 'featured-strip-and-grid' },
  ],
  finance: [
    { mood: 'calm ledger', bg: '#f5f8f7', surface: '#ffffff', primary: '#0f766e', secondary: '#1e3a5f', accent: '#c2410c', fonts: 'system-ui, -apple-system, sans-serif', layout: 'summary-kpi-plus-feed' },
    { mood: 'crisp trust', bg: '#f4f6fb', surface: '#ffffff', primary: '#1d4ed8', secondary: '#334155', accent: '#047857', fonts: 'system-ui, sans-serif', layout: 'split-entry-and-ledger' },
  ],
  health: [
    { mood: 'serene clinic', bg: '#f2f9f9', surface: '#ffffff', primary: '#0d9488', secondary: '#0369a1', accent: '#e11d48', fonts: 'system-ui, -apple-system, sans-serif', layout: 'appointment-cards-first' },
    { mood: 'gentle wellness', bg: '#f7f5fb', surface: '#ffffff', primary: '#6d28d9', secondary: '#0f766e', accent: '#d97706', fonts: 'ui-rounded, system-ui, sans-serif', layout: 'calm-daily-checklist' },
  ],
  beauty: [
    { mood: 'soft salon', bg: '#fcf6f8', surface: '#ffffff', primary: '#be185d', secondary: '#57534e', accent: '#b45309', fonts: 'Georgia, serif + system-ui, sans-serif', layout: 'service-showcase-booking' },
    { mood: 'warm studio', bg: '#faf6f0', surface: '#ffffff', primary: '#9f1239', secondary: '#3f6212', accent: '#a16207', fonts: 'Palatino, serif + system-ui, sans-serif', layout: 'split-booking-timeline' },
  ],
  shop: [
    { mood: 'clean boutique', bg: '#f9f8f6', surface: '#ffffff', primary: '#1c1917', secondary: '#0f766e', accent: '#c2410c', fonts: 'system-ui, sans-serif', layout: 'catalog-pills-and-cart' },
    { mood: 'bright marketplace', bg: '#f4f7fb', surface: '#ffffff', primary: '#2563eb', secondary: '#0f766e', accent: '#db2777', fonts: 'system-ui, sans-serif', layout: 'hero-categories-product-grid' },
  ],
  education: [
    { mood: 'clear study', bg: '#f8fafc', surface: '#ffffff', primary: '#4338ca', secondary: '#0e7490', accent: '#d97706', fonts: 'system-ui, sans-serif', layout: 'progress-cards-and-practice' },
    { mood: 'paper notebook', bg: '#fbfaf5', surface: '#ffffff', primary: '#1e40af', secondary: '#166534', accent: '#b45309', fonts: 'Georgia, serif + system-ui, sans-serif', layout: 'deck-list-and-reader' },
  ],
  productivity: [
    { mood: 'focused workspace', bg: '#f6f7f9', surface: '#ffffff', primary: '#334155', secondary: '#0284c7', accent: '#059669', fonts: 'system-ui, sans-serif', layout: 'today-focus-and-board' },
    { mood: 'sunny habit', bg: '#fdfbf4', surface: '#ffffff', primary: '#b45309', secondary: '#1d4ed8', accent: '#15803d', fonts: 'ui-rounded, system-ui, sans-serif', layout: 'streak-cards-and-quick-log' },
  ],
  pet: [
    { mood: 'calm studio teal & warm sand', bg: '#f8f4ec', surface: '#ffffff', primary: '#0f766e', secondary: '#b45309', accent: '#0284c7', fonts: 'ui-rounded, system-ui, -apple-system, sans-serif', layout: 'booking-kpi-plus-schedule-tabs' },
    { mood: 'fresh paw care', bg: '#f3f9f8', surface: '#ffffff', primary: '#0d9488', secondary: '#334155', accent: '#ea580c', fonts: 'system-ui, -apple-system, sans-serif', layout: 'split-appointments-and-pets' },
  ],
  garden: [
    { mood: 'botanical linen', bg: '#f6f9f4', surface: '#ffffff', primary: '#15803d', secondary: '#854d0e', accent: '#0284c7', fonts: 'Georgia, serif + system-ui, sans-serif', layout: 'bed-cards-and-care-timeline' },
    { mood: 'warm harvest journal', bg: '#faf8f1', surface: '#ffffff', primary: '#3f6212', secondary: '#b45309', accent: '#0f766e', fonts: 'Palatino, Georgia, serif + system-ui, sans-serif', layout: 'summary-strip-and-log-ledger' },
  ],
  booking: [
    { mood: 'serene coastal desk', bg: '#f5f8fa', surface: '#ffffff', primary: '#0369a1', secondary: '#0f766e', accent: '#d97706', fonts: 'system-ui, -apple-system, sans-serif', layout: 'calendar-strip-and-queue' },
    { mood: 'warm concierge', bg: '#faf6f0', surface: '#ffffff', primary: '#0f766e', secondary: '#7c2d12', accent: '#2563eb', fonts: 'Georgia, serif + system-ui, sans-serif', layout: 'two-column-booking-workbench' },
  ],
  general: [
    { mood: 'modern coastal', bg: '#f3f8fb', surface: '#ffffff', primary: '#0369a1', secondary: '#0f766e', accent: '#d97706', fonts: 'system-ui, sans-serif', layout: 'header-summary-cards' },
    { mood: 'warm minimal', bg: '#faf8f5', surface: '#ffffff', primary: '#7c2d12', secondary: '#1e3a8a', accent: '#15803d', fonts: 'Georgia, serif + system-ui, sans-serif', layout: 'two-column-workbench' },
    { mood: 'crisp botanical', bg: '#f4f9f6', surface: '#ffffff', primary: '#047857', secondary: '#334155', accent: '#be123c', fonts: 'system-ui, sans-serif', layout: 'stacked-action-panels' },
  ],
});

function detectIndustry(idea = '') {
  const q = String(idea || '').toLowerCase();
  if (/pet|groom|boarding|puppy|kitten|dog|cat|kennel|vet\b|thú cưng|chó mèo|cắt tỉa lông/.test(q)) return 'pet';
  if (/garden|farm|watering|harvest|crop|plant|seed|soil|vườn|nông trại|tưới cây|thu hoạch/.test(q)) return 'garden';
  if (/tiệm tóc|hair|salon|spa|nail|làm đẹp|makeup|barber/.test(q)) return 'beauty';
  if (/chi tiêu|thu chi|finance|budget|expense|tiền|kế toán|sổ nợ/.test(q)) return 'finance';
  if (/bánh|nấu ăn|công thức|recipe|nhà hàng|cafe|cà phê|trà sữa|food|restaurant|bakery|menu/.test(q)) return 'food';
  if (/phòng khám|bác sĩ|thú y|health|clinic|medicine|bệnh|nha khoa/.test(q)) return 'health';
  if (/booking|appointment|reservation|hotel|rental|đặt lịch|đặt phòng/.test(q)) return 'booking';
  if (/cửa hàng|shop|store|bán hàng|đơn hàng|giỏ hàng|commerce|product/.test(q)) return 'shop';
  if (/học|khóa học|từ vựng|flashcard|course|quiz|study|trường|lớp/.test(q)) return 'education';
  if (/thói quen|habit|task|todo|công việc|ghi chú|lịch|timer|focus/.test(q)) return 'productivity';
  return 'general';
}

function applyRequestedPaletteHints(idea = '', chosen = {}) {
  const q = String(idea || '').toLowerCase();
  const out = { ...chosen };
  if (/\bteal\b/.test(q)) out.primary = '#0f766e';
  else if (/\bsage\b|\bforest\b/.test(q)) out.primary = '#15803d';
  else if (/\bnavy\b/.test(q)) out.primary = '#1e3a8a';
  else if (/\bterracotta\b|\bcoral\b/.test(q)) out.primary = '#c2410c';
  if (/\bwarm\s+sand\b|\bsand\b|\blinen\b|\bcream\b/.test(q)) out.bg = '#f8f4ec';
  else if (/\bslate\b/.test(q) && /\bdark\b/.test(q)) { out.bg = '#0f172a'; out.surface = '#1e293b'; }
  return out;
}

export function generateDesignDirection(idea = '', seed = '') {
  const industry = detectIndustry(idea);
  const options = PALETTES[industry] || PALETTES.general;
  const digest = createHash('sha256').update(`${idea}|${seed}`).digest();
  const chosen = applyRequestedPaletteHints(idea, options[digest[0] % options.length]);
  return {
    industry,
    mood: chosen.mood,
    background: chosen.bg,
    surface: chosen.surface,
    colors: [chosen.primary, chosen.secondary, chosen.accent],
    fonts: chosen.fonts,
    layout: chosen.layout,
  };
}

export function formatDesignDirectionPrompt(direction) {
  if (!direction) return '';
  return [
    'DESIGN SYSTEM & APP-SPECIFIC IDENTITY (do NOT reuse a generic template palette):',
    `- Mood: ${direction.mood} (industry: ${direction.industry})`,
    `- CSS :root tokens (define explicitly in public/styles.css): --bg: ${direction.background}; --surface: ${direction.surface}; --primary: ${direction.colors[0]}; --secondary: ${direction.colors[1]}; --accent: ${direction.colors[2]}; --radius: 12px;`,
    `- System font pair: ${direction.fonts}`,
    `- Layout structure: ${direction.layout} (keep vendor CSS strictly for reset/utilities; author custom layout & component CSS)`,
    '- States & ergonomics: complete loading, empty, error, and success states; clear top/tab navigation; clean forms & status pills.',
    '- Responsive: real layout for ~1440 desktop, ~820 tablet, ~390 mobile (1-col mobile, no horizontal overflow, ≥44px touch targets).',
    '- Contrast: body text must remain readable on background (WCAG AA intent); one primary action color only.',
  ].join('\n');
}

function structureTokens(html = '', css = '') {
  const tags = (String(html || '').toLowerCase().match(/<[a-z][a-z0-9-]*(?:\s+[^>]*)?>/g) || [])
    .map((t) => {
      const name = (t.match(/^<([a-z0-9-]+)/) || [])[1] || '';
      const cls = ((t.match(/class=["']([^"']+)["']/) || [])[1] || '').split(/\s+/).filter(Boolean).sort().slice(0, 3).join('.');
      return cls ? `${name}.${cls}` : name;
    });
  const selectors = (String(css || '').toLowerCase().match(/[.#][a-z][a-z0-9_-]*(?=\s*[,{:])/g) || []).slice(0, 200);
  const props = (String(css || '').toLowerCase().match(/(?:background|color|font-family|display|grid-template|flex-direction)\s*:\s*[^;}\n]+/g) || [])
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .slice(0, 200);
  return new Set([...tags, ...selectors, ...props]);
}

/**
 * Compute structural similarity ratio (0..1) between current HTML+CSS and starter template HTML+CSS.
 * Jaccard similarity on structural DOM tags/classes, CSS selectors, and key visual properties.
 */
export function computeTemplateSimilarity({ currentHtml = '', currentCss = '', starterHtml = '', starterCss = '' } = {}) {
  const a = structureTokens(currentHtml, currentCss);
  const b = structureTokens(starterHtml, starterCss);
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? Number((inter / union).toFixed(3)) : 0;
}

export function shouldTriggerRedesignPass(similarity, threshold = 0.85) {
  return Number(similarity || 0) > threshold;
}
