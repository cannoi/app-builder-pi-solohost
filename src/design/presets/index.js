/**
 * Design Director Presets (`src/design/presets/index.js`):
 * - 10 WCAG AA verified domain design presets (light + dark palettes)
 * - 4/8px spacing scale, radius scale, shadows, system font stacks (no webfont download)
 * - Embedded inline SVG icon kit (zero CDN)
 */

export const SPACING_SCALE = Object.freeze([0, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64]);
export const RADIUS_SCALE = Object.freeze({ sm: '6px', md: '10px', lg: '14px', pill: '9999px' });
export const SHADOW_SCALE = Object.freeze({
  sm: '0 1px 2px rgba(15, 23, 42, 0.06)',
  md: '0 4px 12px rgba(15, 23, 42, 0.08)',
  lg: '0 12px 28px rgba(15, 23, 42, 0.12)',
});

export function hexToRgb(hex) {
  const clean = String(hex || '').trim().replace(/^#/, '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean;
  if (!/^[0-9a-f]{6}$/i.test(full)) return null;
  return {
    r: parseInt(full.slice(0, 2), 16),
    g: parseInt(full.slice(2, 4), 16),
    b: parseInt(full.slice(4, 6), 16),
  };
}

export function relativeLuminance(hex) {
  const rgb = hexToRgb(hex);
  if (!rgb) return 0;
  const toLinear = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * toLinear(rgb.r) + 0.7152 * toLinear(rgb.g) + 0.0722 * toLinear(rgb.b);
}

export function contrastRatio(fgHex, bgHex) {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
}

export function pickAccessibleContrastText(bgHex) {
  const whiteContrast = contrastRatio('#ffffff', bgHex);
  const darkContrast = contrastRatio('#0f172a', bgHex);
  return whiteContrast >= darkContrast ? '#ffffff' : '#0f172a';
}

export function meetsWcagAA(fgHex, bgHex, largeText = false) {
  return contrastRatio(fgHex, bgHex) >= (largeText ? 3.0 : 4.5);
}

export const ICON_SVG_MAP = Object.freeze({
  dashboard: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="3" y="3" width="7" height="9" rx="1"/><rect x="14" y="3" width="7" height="5" rx="1"/><rect x="14" y="12" width="7" height="9" rx="1"/><rect x="3" y="16" width="7" height="5" rx="1"/></svg>',
  list: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/></svg>',
  plus: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>',
  search: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  settings: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.86.99 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  globe: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>',
  palette: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="13.5" cy="6.5" r=".5"/><circle cx="17.5" cy="10.5" r=".5"/><circle cx="8.5" cy="7.5" r=".5"/><circle cx="6.5" cy="12.5" r=".5"/><path d="M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.9 0 1.6-.7 1.6-1.6 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1 0-.9.7-1.6 1.6-1.6H16c3.3 0 6-2.7 6-6 0-4.9-4.5-8.6-10-8.6z"/></svg>',
  download: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  upload: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>',
  check: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>',
  edit: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14H6L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>',
});

export const DESIGN_PRESETS = Object.freeze([
  {
    id: 'clinical-calm',
    name: 'Clinical Calm',
    industries: ['clinic', 'medical', 'vet'],
    layout: 'sidebar_admin',
    light: {
      bg: '#f4f8f9',
      surface: '#ffffff',
      surfaceMuted: '#e6eff2',
      text: '#0f2329',
      textMuted: '#3e5962',
      border: '#cbdce1',
      primary: '#0b6e78',
      primaryContrast: '#ffffff',
      accent: '#0f766e',
      success: '#15803d',
      warning: '#b45309',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#0b1518',
      surface: '#122126',
      surfaceMuted: '#1b3138',
      text: '#eef6f8',
      textMuted: '#a6c2ca',
      border: '#27444e',
      primary: '#22b8c7',
      primaryContrast: '#071b1f',
      accent: '#2dd4bf',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
  {
    id: 'commerce-warm',
    name: 'Commerce Warm',
    industries: ['commerce', 'retail', 'shop'],
    layout: 'top_nav_content',
    light: {
      bg: '#faf6f2',
      surface: '#ffffff',
      surfaceMuted: '#f1e7dc',
      text: '#1f1610',
      textMuted: '#5b473a',
      border: '#dfd0c2',
      primary: '#b45309',
      primaryContrast: '#ffffff',
      accent: '#0f766e',
      success: '#15803d',
      warning: '#a16207',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#18120e',
      surface: '#241b15',
      surfaceMuted: '#32261e',
      text: '#faf4ee',
      textMuted: '#cbb8a8',
      border: '#47362b',
      primary: '#f59e0b',
      primaryContrast: '#1c1208',
      accent: '#2dd4bf',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
  {
    id: 'education-crisp',
    name: 'Education Crisp',
    industries: ['education', 'learning', 'school'],
    layout: 'top_nav_content',
    light: {
      bg: '#f5f6fb',
      surface: '#ffffff',
      surfaceMuted: '#e8ebf7',
      text: '#13172b',
      textMuted: '#464d6d',
      border: '#cdd4ec',
      primary: '#3730a3',
      primaryContrast: '#ffffff',
      accent: '#0284c7',
      success: '#15803d',
      warning: '#b45309',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#0e101f',
      surface: '#171b30',
      surfaceMuted: '#222745',
      text: '#eef1fb',
      textMuted: '#adb7da',
      border: '#323a63',
      primary: '#818cf8',
      primaryContrast: '#0b0e20',
      accent: '#38bdf8',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
  {
    id: 'hospitality-bistro',
    name: 'Hospitality Bistro',
    industries: ['restaurant', 'bistro', 'cafe'],
    layout: 'top_nav_content',
    light: {
      bg: '#fbf7f4',
      surface: '#ffffff',
      surfaceMuted: '#f2e6df',
      text: '#241414',
      textMuted: '#5f4343',
      border: '#e1c8c0',
      primary: '#881337',
      primaryContrast: '#ffffff',
      accent: '#3f6212',
      success: '#15803d',
      warning: '#b45309',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#191012',
      surface: '#26181c',
      surfaceMuted: '#352227',
      text: '#fbf2f4',
      textMuted: '#d0b0b8',
      border: '#4d3038',
      primary: '#fb7185',
      primaryContrast: '#210a10',
      accent: '#a3e635',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
  {
    id: 'fintech-ledger',
    name: 'Fintech Ledger',
    industries: ['finance', 'accounting', 'budget'],
    layout: 'sidebar_admin',
    light: {
      bg: '#f2f7f5',
      surface: '#ffffff',
      surfaceMuted: '#e2ede9',
      text: '#0d1f19',
      textMuted: '#3a574d',
      border: '#c3d9d0',
      primary: '#047857',
      primaryContrast: '#ffffff',
      accent: '#0369a1',
      success: '#15803d',
      warning: '#b45309',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#091511',
      surface: '#11221c',
      surfaceMuted: '#1a332a',
      text: '#ecfaf5',
      textMuted: '#a2cabd',
      border: '#274c3f',
      primary: '#34d399',
      primaryContrast: '#051f15',
      accent: '#38bdf8',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
  {
    id: 'community-vibrant',
    name: 'Community Vibrant',
    industries: ['community', 'chat', 'forum'],
    layout: 'bottom_tab_mobile',
    light: {
      bg: '#f4f7fc',
      surface: '#ffffff',
      surfaceMuted: '#e5ecf8',
      text: '#0f172a',
      textMuted: '#475569',
      border: '#cbd5e1',
      primary: '#1d4ed8',
      primaryContrast: '#ffffff',
      accent: '#be185d',
      success: '#15803d',
      warning: '#b45309',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#0c1220',
      surface: '#151e33',
      surfaceMuted: '#1e2a45',
      text: '#f1f5f9',
      textMuted: '#94a3b8',
      border: '#334155',
      primary: '#60a5fa',
      primaryContrast: '#071426',
      accent: '#f472b6',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
  {
    id: 'productivity-slate',
    name: 'Productivity Slate',
    industries: ['tasks', 'productivity', 'general'],
    layout: 'sidebar_admin',
    light: {
      bg: '#f6f7f9',
      surface: '#ffffff',
      surfaceMuted: '#eaecef',
      text: '#111827',
      textMuted: '#4b5563',
      border: '#d1d5db',
      primary: '#2563eb',
      primaryContrast: '#ffffff',
      accent: '#0f766e',
      success: '#15803d',
      warning: '#b45309',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#0f1218',
      surface: '#181d27',
      surfaceMuted: '#222938',
      text: '#f3f4f6',
      textMuted: '#9ca3af',
      border: '#374151',
      primary: '#60a5fa',
      primaryContrast: '#091529',
      accent: '#2dd4bf',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
  {
    id: 'publishing-editorial',
    name: 'Publishing Editorial',
    industries: ['cms', 'blog', 'editorial'],
    layout: 'top_nav_content',
    light: {
      bg: '#faf8f5',
      surface: '#ffffff',
      surfaceMuted: '#f0ebe3',
      text: '#1c1917',
      textMuted: '#57534e',
      border: '#d6d3d1',
      primary: '#6d28d9',
      primaryContrast: '#ffffff',
      accent: '#b45309',
      success: '#15803d',
      warning: '#b45309',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#141210',
      surface: '#1f1c19',
      surfaceMuted: '#2d2824',
      text: '#f5f5f4',
      textMuted: '#a8a29e',
      border: '#44403c',
      primary: '#c4b5fd',
      primaryContrast: '#1c0b3a',
      accent: '#fbbf24',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
  {
    id: 'arcade-neon',
    name: 'Arcade Neon',
    industries: ['games', 'entertainment', 'arcade'],
    layout: 'bottom_tab_mobile',
    light: {
      bg: '#f5f3ff',
      surface: '#ffffff',
      surfaceMuted: '#ebe7fe',
      text: '#17112b',
      textMuted: '#4c3f73',
      border: '#cdc4f2',
      primary: '#5b21b6',
      primaryContrast: '#ffffff',
      accent: '#be185d',
      success: '#15803d',
      warning: '#b45309',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#0e0b1a',
      surface: '#17132b',
      surfaceMuted: '#231c42',
      text: '#f5f3ff',
      textMuted: '#bfb5eb',
      border: '#3a2f6b',
      primary: '#a78bfa',
      primaryContrast: '#130b29',
      accent: '#f472b6',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
  {
    id: 'solo-modern',
    name: 'SoloHost Modern',
    industries: ['crm', 'saas', 'solohost'],
    layout: 'sidebar_admin',
    light: {
      bg: '#f4f6fb',
      surface: '#ffffff',
      surfaceMuted: '#e7ebf5',
      text: '#111827',
      textMuted: '#475569',
      border: '#cbd5e1',
      primary: '#4338ca',
      primaryContrast: '#ffffff',
      accent: '#0f766e',
      success: '#15803d',
      warning: '#b45309',
      danger: '#b91c1c',
    },
    dark: {
      bg: '#0c101b',
      surface: '#151b2c',
      surfaceMuted: '#1e273d',
      text: '#f1f5f9',
      textMuted: '#94a3b8',
      border: '#334155',
      primary: '#818cf8',
      primaryContrast: '#0b0f26',
      accent: '#2dd4bf',
      success: '#4ade80',
      warning: '#fbbf24',
      danger: '#f87171',
    },
  },
]);

export function listDesignPresets() {
  return DESIGN_PRESETS;
}

export function getDesignPreset(id = 'solo-modern') {
  return DESIGN_PRESETS.find((p) => p.id === id) || DESIGN_PRESETS.find((p) => p.id === 'solo-modern');
}

export function suggestPresetsForIndustry(industry = 'general') {
  const key = String(industry || 'general').toLowerCase();
  const matched = DESIGN_PRESETS.filter((p) => p.industries.includes(key));
  const pool = [...matched];
  for (const fallbackId of ['solo-modern', 'productivity-slate', 'clinical-calm']) {
    if (pool.length >= 3) break;
    const p = getDesignPreset(fallbackId);
    if (!pool.some((x) => x.id === p.id)) pool.push(p);
  }
  return pool.slice(0, 3);
}

export default {
  SPACING_SCALE,
  RADIUS_SCALE,
  SHADOW_SCALE,
  ICON_SVG_MAP,
  DESIGN_PRESETS,
  hexToRgb,
  relativeLuminance,
  contrastRatio,
  pickAccessibleContrastText,
  meetsWcagAA,
  listDesignPresets,
  getDesignPreset,
  suggestPresetsForIndustry,
};
