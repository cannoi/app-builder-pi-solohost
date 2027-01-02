/**
 * Design Director Layout & Responsive Strategy (`src/design/layouts.js`):
 * - Selects navigation archetype (sidebar_admin, bottom_tab_mobile, top_nav_content)
 * - 3-viewport responsive rules (>=1024 desktop, 640-1023 tablet, <640 mobile)
 * - RTL mirroring support (Arabic) & lang/dir root attributes
 */
import { isRtlLocale, localeFromLanguage } from '../ai/language.js';
import { getDesignPreset } from './presets/index.js';

export const VIEWPORT_MATRIX = Object.freeze([
  { id: 'desktop', width: 1440, height: 900, minWidth: 1024 },
  { id: 'tablet', width: 820, height: 1180, minWidth: 640, maxWidth: 1023 },
  { id: 'mobile', width: 390, height: 844, maxWidth: 639 },
]);

export function chooseNavigationLayout({ industry = 'general', designPreset = null, screenCount = 4 } = {}) {
  if (designPreset) {
    const preset = getDesignPreset(designPreset);
    if (preset?.layout) return preset.layout;
  }
  const ind = String(industry || '').toLowerCase();
  if (['community', 'games'].includes(ind)) return 'bottom_tab_mobile';
  if (['cms', 'education', 'restaurant'].includes(ind) || screenCount <= 3) return 'top_nav_content';
  return 'sidebar_admin';
}

export function generateResponsiveLayoutCss() {
  return `/* Responsive 3-Viewport Layout, Storefront Grid & RTL Support */
.app-shell {
  min-height: 100vh;
  display: grid;
  grid-template-columns: 240px minmax(0, 1fr);
  background: var(--bg);
}
.app-shell.layout-top_nav_content,
.app-shell.layout-bottom_tab_mobile {
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr);
}
.app-sidebar {
  background: var(--surface);
  border-inline-end: 1px solid var(--border);
  padding: var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.app-shell.layout-top_nav_content .app-sidebar {
  position: sticky;
  top: 0;
  z-index: 35;
  flex-direction: row;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-6);
  border-inline-end: none;
  border-bottom: 1px solid var(--border);
  box-shadow: var(--shadow-sm);
}
.app-shell.layout-top_nav_content .app-sidebar .form-group {
  margin: 0;
  margin-inline-end: auto;
}
.app-shell.layout-top_nav_content .app-sidebar .nav-link {
  min-height: 40px;
  padding: var(--space-2) var(--space-4);
  border-radius: var(--radius-pill);
}
.app-topbar {
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  padding: var(--space-3) var(--space-6);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.app-main {
  padding: var(--space-6);
  max-width: 1200px;
  width: 100%;
  margin: 0 auto;
}
.hero-banner {
  background: linear-gradient(135deg, var(--primary), var(--accent));
  color: var(--primary-contrast);
  border-radius: var(--radius-lg);
  padding: var(--space-8) var(--space-6);
  margin-bottom: var(--space-6);
  box-shadow: var(--shadow-md);
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
}
.hero-banner h1, .hero-banner h2 {
  margin: 0 0 var(--space-2);
  color: var(--primary-contrast);
  letter-spacing: -0.02em;
}
.hero-banner p {
  margin: 0;
  opacity: 0.92;
  max-width: 60ch;
}
.category-pills {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-bottom: var(--space-4);
}
.section-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  margin-bottom: var(--space-4);
}
.product-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: var(--space-4);
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--space-4);
  margin-bottom: var(--space-6);
}
.nav-link {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: 44px;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-md);
  color: var(--text);
  text-decoration: none;
  font-weight: 600;
  border: 1px solid transparent;
  background: transparent;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, transform 0.12s ease;
}
.nav-link:hover {
  background: var(--surface-muted);
}
.nav-link[aria-current="page"], .nav-link.active {
  background: var(--primary);
  color: var(--primary-contrast);
}

/* Tablet (640px - 1023px) */
@media (max-width: 1023px) and (min-width: 640px) {
  .app-shell {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }
  .app-sidebar {
    flex-direction: row;
    flex-wrap: wrap;
    border-inline-end: none;
    border-bottom: 1px solid var(--border);
  }
  .app-main { padding: var(--space-4); }
  .app-topbar { padding: var(--space-3) var(--space-4); }
  .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

/* Mobile (< 640px) */
@media (max-width: 639px) {
  .app-shell {
    grid-template-columns: minmax(0, 1fr);
    padding-bottom: 64px;
  }
  .app-sidebar,
  .app-shell.layout-top_nav_content .app-sidebar {
    position: fixed;
    inset-inline: 0;
    top: auto;
    bottom: 0;
    flex-direction: row;
    justify-content: space-around;
    border-inline-end: none;
    border-bottom: none;
    border-top: 1px solid var(--border);
    padding: var(--space-1) var(--space-2);
    z-index: 40;
  }
  .app-shell.layout-top_nav_content .app-sidebar .form-group { display: none; }
  .app-topbar { padding: var(--space-3); }
  .app-main { padding: var(--space-3); }
  .hero-banner { padding: var(--space-6) var(--space-4); }
  .product-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
  .kpi-grid { grid-template-columns: 1fr; }
}

[dir="rtl"] .app-sidebar { text-align: right; }
`;
}

export function buildHtmlDocumentMeta({ title = 'App', language = 'English', locale = '' } = {}) {
  const loc = locale || localeFromLanguage(language || 'English');
  const dir = isRtlLocale(loc) ? 'rtl' : 'ltr';
  return { title, lang: loc, dir };
}

export default {
  VIEWPORT_MATRIX,
  chooseNavigationLayout,
  generateResponsiveLayoutCss,
  buildHtmlDocumentMeta,
};
