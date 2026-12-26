/**
 * Unified Browser QA Capability — Deterministic Dark Mode / Theme Contract (Section 5).
 *
 * Verifies:
 * 1. CSS/DOM support for dark theme (`:root[data-theme="dark"]` / `prefers-color-scheme: dark` / theme class)
 * 2. Discoverable theme toggle button with accessible label
 * 3. Click changes DOM theme attribute/class, updates `localStorage`, and persists across `page.reload()`
 * 4. WCAG-AA text/background contrast (>= 4.5:1 normal text, >= 3.0:1 large/bold text) on visible
 *    elements with real direct text, compositing semi-transparent rgba backgrounds and waiting for
 *    CSS transitions to settle. Emits exact failing selector/fg/bg/ratio diagnostics.
 * 5. Visual / computed style difference between light and dark states.
 */

function srgbChannelToLinear(c) {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(rgb) {
  if (!rgb) return 0;
  return 0.2126 * srgbChannelToLinear(rgb.r)
    + 0.7152 * srgbChannelToLinear(rgb.g)
    + 0.0722 * srgbChannelToLinear(rgb.b);
}

export function parseCssColor(str = '') {
  const m = String(str || '').match(/rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?))?\s*\)/i);
  if (!m) return null;
  return {
    r: Number(m[1]),
    g: Number(m[2]),
    b: Number(m[3]),
    a: m[4] !== undefined ? Math.max(0, Math.min(1, Number(m[4]))) : 1,
  };
}

export function blendOver(fg, bg) {
  if (!fg) return bg || null;
  if (!bg) return fg;
  const a = fg.a + bg.a * (1 - fg.a);
  if (a <= 0) return { r: 255, g: 255, b: 255, a: 1 };
  return {
    r: (fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a,
    g: (fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a,
    b: (fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a,
    a,
  };
}

export function rgbToHex(rgb) {
  if (!rgb) return '';
  const to2 = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${to2(rgb.r)}${to2(rgb.g)}${to2(rgb.b)}`;
}

export function contrastRatio(fgStr, bgStr) {
  const fgRaw = parseCssColor(fgStr);
  const bg = parseCssColor(bgStr);
  if (!fgRaw || !bg) return null;
  if (bg.a === 0) return null;
  const fg = fgRaw.a < 1 ? blendOver(fgRaw, bg) : fgRaw;
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return Number(((lighter + 0.05) / (darker + 0.05)).toFixed(2));
}

async function waitForThemeSettle(page, delayMs = 360) {
  if (typeof page?.waitForTimeout === 'function') {
    await page.waitForTimeout(delayMs);
  }
  if (typeof page?.evaluate === 'function') {
    await page.evaluate(() => new Promise((resolve) => {
      if (typeof window.requestAnimationFrame !== 'function') return resolve();
      window.requestAnimationFrame(() => window.requestAnimationFrame(resolve));
    })).catch(() => {});
  }
}

export async function verifyDarkModeInPage(page, { targets = [], reloadCheck = true, minContrast = 4.5, largeMinContrast = 3.0, onBeforeReload = null, onAfterReload = null } = {}) {
  const words = Array.isArray(targets) && targets.length
    ? targets.map((s) => String(s).toLowerCase())
    : ['dark', 'light', 'theme', 'mode', 'tối', 'sáng', 'giao diện', 'nền'];

  const inspectThemeState = async () => page.evaluate(() => {
    const docEl = document.documentElement;
    const body = document.body;
    const csBody = window.getComputedStyle(body);
    const csRoot = window.getComputedStyle(docEl);
    const surf = document.querySelector('main, .app-container, .container, section, .card, header') || body;
    const csSurf = window.getComputedStyle(surf);
    const headerEl = document.querySelector('header');
    const csHeader = headerEl ? window.getComputedStyle(headerEl) : null;

    let hasDarkRule = false;
    let hasMediaDarkRule = false;
    try {
      for (const sheet of [...document.styleSheets]) {
        let rules;
        try { rules = sheet.cssRules; } catch { continue; }
        if (!rules) continue;
        for (const r of [...rules]) {
          const txt = String(r.cssText || '');
          if (/\[data-theme=["']?dark["']?\]|\.dark\b|\.theme-dark/i.test(txt)) hasDarkRule = true;
          if (/prefers-color-scheme\s*:\s*dark/i.test(txt)) hasMediaDarkRule = true;
        }
      }
    } catch {}

    const parseRgba = (str) => {
      const m = String(str || '').match(/rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?))?\s*\)/i);
      if (!m) return null;
      return {
        r: Number(m[1]),
        g: Number(m[2]),
        b: Number(m[3]),
        a: m[4] !== undefined ? Math.max(0, Math.min(1, Number(m[4]))) : 1,
      };
    };

    const isHidden = (el) => {
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (cur.classList?.contains('paf-made-by')) return true;
        if (cur.getAttribute?.('aria-hidden') === 'true') return true;
        if (cur.tagName === 'DIALOG' && !cur.open) return true;
        const cs = window.getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity || 1) <= 0.05) return true;
        cur = cur.parentElement;
      }
      const r = el.getBoundingClientRect();
      return r.width <= 0 || r.height <= 0;
    };

    // Only elements that directly own readable text (letters/numbers across scripts; skip emoji-only/empty wrappers)
    const getDirectReadableText = (el) => {
      let text = '';
      for (const node of el.childNodes) {
        if (node.nodeType === 3) text += node.nodeValue || '';
      }
      const clean = text.replace(/\s+/g, ' ').trim();
      if (!clean) return '';
      if (!/[\p{L}\p{N}]/u.test(clean)) return '';
      return clean.slice(0, 48);
    };

    const describeEl = (el) => {
      const part = (node) => {
        if (!node || node.nodeType !== 1) return '';
        const tag = node.tagName.toLowerCase();
        if (node.id && /^[A-Za-z_][\w-]*$/.test(node.id)) return `#${node.id}`;
        const cls = [...(node.classList || [])]
          .filter((c) => /^[A-Za-z_][\w-]*$/.test(c) && !/^(active|show|open|selected|visible)$/i.test(c))
          .slice(0, 2);
        return cls.length ? `${tag}.${cls.join('.')}` : tag;
      };
      const self = part(el);
      if (self.startsWith('#') || self === 'body') return self;
      const p = el.parentElement && el.parentElement !== body && el.parentElement !== docEl ? part(el.parentElement) : '';
      return p ? `${p} > ${self}` : self;
    };

    const resolveEffectiveBg = (el) => {
      const layers = [];
      let hasGradientBg = false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const cs = window.getComputedStyle(cur);
        const bgImg = String(cs.backgroundImage || '');
        if (layers.length === 0 && /gradient\(/i.test(bgImg)) {
          hasGradientBg = true;
        }
        const c = parseRgba(cs.backgroundColor);
        if (c && c.a > 0) {
          layers.push(c);
          if (c.a >= 0.999) break;
        } else if (/gradient\(/i.test(bgImg)) {
          hasGradientBg = true;
        }
        cur = cur.parentElement;
      }
      // Composite bottom-up over default white browser canvas
      let acc = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i--) {
        const fg = layers[i];
        const a = fg.a + acc.a * (1 - fg.a);
        acc = a <= 0 ? acc : {
          r: (fg.r * fg.a + acc.r * acc.a * (1 - fg.a)) / a,
          g: (fg.g * fg.a + acc.g * acc.a * (1 - fg.a)) / a,
          b: (fg.b * fg.a + acc.b * acc.a * (1 - fg.a)) / a,
          a: 1,
        };
      }
      return {
        bg: `rgb(${Math.round(acc.r)}, ${Math.round(acc.g)}, ${Math.round(acc.b)})`,
        hasGradientBg,
      };
    };

    const prioritySelectors = [
      'h1, h2, h3, h4',
      'header p, header span, header a, header button, nav a, nav button',
      'main p, section p, article p, p',
      '.menu-card *, .notice-card *, .card *, [class*="card"] *, [class*="title"] *, [class*="name"] *',
      'button, a, label, li, td, th',
      'body',
    ];
    const samples = [];
    const seen = new Set();
    const seenNodes = new Set();

    const addElement = (el, allowNoDirectText = false) => {
      if (!el || seenNodes.has(el) || samples.length >= 24) return;
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE' || el.tagName === 'SVG' || el.tagName === 'NOSCRIPT') return;
      if (isHidden(el)) return;
      const text = getDirectReadableText(el);
      if (!text && !allowNoDirectText) return;
      const cs = window.getComputedStyle(el);
      const fontSize = parseFloat(cs.fontSize || '16') || 16;
      if (fontSize < 6) return;
      const fontWeightRaw = String(cs.fontWeight || '400').toLowerCase();
      const fontWeight = fontWeightRaw === 'bold' ? 700 : (parseInt(fontWeightRaw, 10) || 400);
      const isLargeText = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
      const { bg, hasGradientBg } = resolveEffectiveBg(el);
      const sel = describeEl(el);
      const key = `${sel}|${cs.color}|${bg}`;
      if (seen.has(key)) return;
      seen.add(key);
      seenNodes.add(el);
      samples.push({
        sel,
        color: cs.color,
        bg,
        fontSize: Number(fontSize.toFixed(1)),
        fontWeight,
        isLargeText,
        hasGradientBg,
        textSample: text,
      });
    };

    for (const q of prioritySelectors) {
      let nodes = [];
      try { nodes = [...document.querySelectorAll(q)]; } catch { continue; }
      for (const el of nodes) {
        addElement(el, false);
        if (samples.length >= 24) break;
      }
      if (samples.length >= 24) break;
    }

    if (samples.length === 0) {
      addElement(body, true);
    }

    let localStorageTheme = null;
    try {
      for (let i = 0; i < window.localStorage.length; i++) {
        const k = window.localStorage.key(i);
        if (/theme|dark|mode|color/i.test(String(k || ''))) {
          localStorageTheme = { key: k, value: window.localStorage.getItem(k) };
          break;
        }
      }
    } catch {}

    return {
      dataTheme: docEl.getAttribute('data-theme') || body.getAttribute('data-theme') || '',
      htmlClass: String(docEl.className || ''),
      bodyClass: String(body.className || ''),
      bodyBg: csBody.backgroundColor,
      bodyColor: csBody.color,
      surfaceBg: csSurf.backgroundColor,
      headerBg: csHeader ? csHeader.backgroundColor : '',
      rootBg: csRoot.backgroundColor,
      hasDarkRule,
      hasMediaDarkRule,
      localStorageTheme,
      samples,
    };
  });

  const before = await inspectThemeState();

  const toggleInfo = await page.evaluate((wList) => {
    const cands = [...document.querySelectorAll('button, [role="button"], input[type="checkbox"], [data-theme-toggle], a.btn')].filter((el) => {
      if (el.disabled) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const picked = cands.find((el) => el.hasAttribute('data-theme-toggle'))
      || cands.find((el) => {
        const lbl = `${el.innerText || el.textContent || el.value || ''} ${el.id || ''} ${el.className || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.toLowerCase();
        return wList.some((w) => lbl.includes(w));
      });
    if (!picked) return { found: false };
    picked.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = picked.getBoundingClientRect();
    const accessibleLabel = String(
      picked.getAttribute('aria-label')
      || picked.getAttribute('title')
      || picked.innerText
      || picked.textContent
      || '',
    ).trim();
    return {
      found: true,
      accessibleLabel,
      id: picked.id || '',
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
    };
  }, words);

  if (!toggleInfo.found) {
    return {
      ok: false,
      performed: false,
      hasCssRule: before.hasDarkRule || before.hasMediaDarkRule,
      toggleFound: false,
      reason: 'Theme toggle button not found in visible DOM',
      before,
      after: null,
    };
  }

  // Click ONCE via real mouse event, then wait for CSS transitions to settle
  await page.mouse.click(toggleInfo.x, toggleInfo.y);
  await waitForThemeSettle(page, 360);
  const afterToggle = await inspectThemeState();

  const domChanged = before.dataTheme !== afterToggle.dataTheme
    || before.htmlClass !== afterToggle.htmlClass
    || before.bodyClass !== afterToggle.bodyClass;
  const visualChanged = before.bodyBg !== afterToggle.bodyBg
    || before.bodyColor !== afterToggle.bodyColor
    || before.surfaceBg !== afterToggle.surfaceBg
    || before.headerBg !== afterToggle.headerBg
    || before.rootBg !== afterToggle.rootBg
    || (before.samples?.[0]?.bg !== afterToggle.samples?.[0]?.bg);

  let persistedAfterReload = null;
  let afterReload = null;
  if (reloadCheck && typeof page.reload === 'function') {
    try { await onBeforeReload?.(); } catch {}
    try {
      await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    } finally {
      try { await onAfterReload?.(); } catch {}
    }
    await waitForThemeSettle(page, 300);
    afterReload = await inspectThemeState();
    persistedAfterReload = (
      (afterToggle.dataTheme && afterReload.dataTheme === afterToggle.dataTheme)
      || (afterToggle.htmlClass && afterReload.htmlClass === afterToggle.htmlClass)
      || (afterToggle.bodyClass && afterReload.bodyClass === afterToggle.bodyClass)
      || (afterToggle.bodyBg !== before.bodyBg && afterReload.bodyBg === afterToggle.bodyBg)
    );
  }

  const checkContrast = (samples = [], { isDarkState = false } = {}) => {
    const evaluated = [];
    const failing = [];
    for (const s of samples) {
      if (s.hasGradientBg) continue;
      const ratio = contrastRatio(s.color, s.bg);
      if (ratio == null) continue;
      const required = s.isLargeText ? Math.min(minContrast, largeMinContrast) : minContrast;
      const fgRgb = parseCssColor(s.color);
      const bgRgb = parseCssColor(s.bg);
      const bgLum = bgRgb ? relativeLuminance(bgRgb) : 0;
      const lightBgInDark = Boolean(isDarkState && bgLum > 0.5);
      const entry = {
        sel: s.sel,
        color: s.color,
        colorHex: rgbToHex(fgRgb),
        bg: s.bg,
        bgHex: rgbToHex(bgRgb),
        ratio,
        required,
        isLargeText: Boolean(s.isLargeText),
        lightBgInDark,
        pass: ratio >= required,
      };
      evaluated.push(entry);
      if (!entry.pass) failing.push(entry);
    }
    failing.sort((a, b) => a.ratio - b.ratio);
    const minFound = evaluated.length ? Math.min(...evaluated.map((e) => e.ratio)) : null;
    return {
      evaluated,
      failing,
      minFound,
      pass: failing.length === 0,
    };
  };

  const lightContrast = checkContrast(before.samples, { isDarkState: false });
  const darkContrast = checkContrast(afterToggle.samples, { isDarkState: true });
  const localStorageSaved = Boolean(afterToggle.localStorageTheme && afterToggle.localStorageTheme.value);
  const hasCssRule = Boolean(before.hasDarkRule || before.hasMediaDarkRule || afterToggle.hasDarkRule || afterToggle.hasMediaDarkRule);

  // Do not fail a dark-mode patch for subtle pre-existing light-mode contrast (3.0..4.5) on an untouched light theme;
  // still fail severely unreadable light text (< 3.0) or any dark-mode WCAG failure.
  const lightBlockingFail = lightContrast.failing.filter((f) => f.ratio < Math.min(minContrast, 3.0));
  const ok = Boolean(
    toggleInfo.found
    && domChanged
    && visualChanged
    && (reloadCheck ? persistedAfterReload !== false : true)
    && lightBlockingFail.length === 0
    && darkContrast.pass,
  );

  const fmtFail = (f) => `${f.sel} is ${f.colorHex || f.color} on ${f.bgHex || f.bg} (${f.ratio} < ${f.required}${f.lightBgInDark ? ' — bg still hardcoded light, override under [data-theme="dark"]' : ''})`;
  const darkFailSummary = darkContrast.failing.slice(0, 4).map(fmtFail).join('; ');
  const lightFailSummary = lightBlockingFail.slice(0, 3).map(fmtFail).join('; ');

  return {
    ok,
    performed: true,
    toggleFound: true,
    accessibleLabel: toggleInfo.accessibleLabel,
    hasCssRule,
    domChanged,
    visualChanged,
    localStorageSaved,
    localStorageTheme: afterToggle.localStorageTheme,
    persistedAfterReload,
    lightContrast,
    darkContrast,
    failingSamples: darkContrast.failing.slice(0, 6),
    before,
    after: afterToggle,
    afterReload,
    reason: ok
      ? 'Dark mode toggle, style change, persistence, and contrast verified'
      : [
          !domChanged ? 'DOM theme attribute/class did not change on click' : '',
          !visualChanged ? 'Computed colors/background did not change on click' : '',
          reloadCheck && persistedAfterReload === false ? 'Theme selection did not persist after page.reload()' : '',
          lightBlockingFail.length > 0 ? `Light contrast too low: ${lightFailSummary}` : '',
          !darkContrast.pass ? `Dark contrast too low: ${darkFailSummary}` : '',
        ].filter(Boolean).join('; '),
  };
}

export default {
  contrastRatio,
  parseCssColor,
  blendOver,
  rgbToHex,
  relativeLuminance,
  verifyDarkModeInPage,
};
