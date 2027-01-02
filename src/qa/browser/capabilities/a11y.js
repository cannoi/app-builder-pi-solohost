/**
 * Unified Browser QA Capability — Accessibility (A11y) Checks.
 */
import { createEvidenceCheck } from '../../evidence.js';

export async function collectA11ySnapshot(page) {
  if (typeof page?.evaluate !== 'function') return null;
  try {
    return await page.evaluate(() => {
      if (!document?.documentElement) return null;
      const vis = (el) => {
        const r = el.getBoundingClientRect?.();
        const st = window.getComputedStyle?.(el);
        return Boolean(r && r.width > 0 && r.height > 0 && st?.visibility !== 'hidden' && st?.display !== 'none' && Number(st?.opacity ?? 1) !== 0);
      };
      const sel = (el) => el.id
        ? `#${el.id}`
        : `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : ''}`;
      const nameOf = (el) => (el.getAttribute?.('aria-label') || el.getAttribute?.('title') || el.innerText || el.value || '').trim();
      const doc = document.documentElement;
      const h1 = [...document.querySelectorAll('h1')].filter(vis).length;
      const imgsNoAlt = [...document.querySelectorAll('img')].filter((i) => !i.hasAttribute('alt')).length;
      const inputs = [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea')].filter(vis);
      const unlabeled = inputs
        .filter((i) => !(i.id && document.querySelector(`label[for="${CSS.escape(i.id)}"]`)) && !i.closest('label') && !i.getAttribute('aria-label') && !i.getAttribute('aria-labelledby') && !i.getAttribute('title'))
        .map(sel)
        .slice(0, 8);
      const buttons = [...document.querySelectorAll('button, [role=button], input[type=submit], input[type=button]')].filter(vis);
      const unnamedButtons = buttons.filter((b) => !nameOf(b)).map(sel).slice(0, 8);
      return {
        lang: doc.getAttribute('lang') || '',
        dir: doc.getAttribute('dir') || '',
        title: document.title || '',
        h1,
        imgsNoAlt,
        unlabeled,
        unnamedButtons,
        viewportMeta: Boolean(document.querySelector('meta[name=viewport]')),
      };
    });
  } catch {
    return null;
  }
}

export function buildA11yFindings(snapshot, viewport = 'desktop') {
  if (!snapshot) return [];
  const findings = [];
  const push = (code, message) => findings.push({ severity: 'warning', code, viewport, message });
  if (!snapshot.lang) push('A11Y_HTML_LANG', '<html> has no lang attribute');
  if (!String(snapshot.title || '').trim()) push('A11Y_TITLE', 'page has no <title>');
  if (Number(snapshot.h1 || 0) !== 1) push('A11Y_H1', `page has ${snapshot.h1} visible <h1> (expected exactly 1)`);
  if (snapshot.imgsNoAlt) push('A11Y_IMG_ALT', `${snapshot.imgsNoAlt} image(s) without alt`);
  if (snapshot.unlabeled?.length) push('A11Y_LABEL', `form field(s) without label: ${snapshot.unlabeled.join(', ')}`);
  if (snapshot.unnamedButtons?.length) push('A11Y_BUTTON_NAME', `button(s) without accessible name: ${snapshot.unnamedButtons.join(', ')}`);
  if (!snapshot.viewportMeta) push('A11Y_VIEWPORT_META', 'no <meta name="viewport">');
  return findings;
}

export function a11yChecksFromSnapshot(snapshot, viewport = 'desktop') {
  const findings = buildA11yFindings(snapshot, viewport);
  return findings.map((f) => createEvidenceCheck({
    id: `a11y:${viewport}:${f.code}`,
    criterionId: 'a11y_basic',
    layer: 'a11y',
    verdict: 'FAIL',
    severity: 'MINOR',
    origin: 'APP',
    relation: 'IN_SCOPE',
    kind: f.code,
    detail: f.message,
    critical: false,
  }));
}

export default {
  collectA11ySnapshot,
  buildA11yFindings,
  a11yChecksFromSnapshot,
};
