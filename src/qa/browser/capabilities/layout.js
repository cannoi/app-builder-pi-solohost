/**
 * Unified Browser QA Capability — Layout, DOM Metrics, Overflow, Spinner, Clip & Overlays.
 */
import { classifyIssueSeverity, createEvidenceCheck } from '../../evidence.js';

export async function collectDomLayoutMetrics(page) {
  if (typeof page?.evaluate !== 'function') return null;
  try {
    return await page.evaluate(() => {
      if (!document?.body) return null;
      const vis = (el) => {
        const r = el.getBoundingClientRect?.();
        const st = window.getComputedStyle?.(el);
        return Boolean(r && r.width > 0 && r.height > 0 && st?.visibility !== 'hidden' && st?.display !== 'none' && Number(st?.opacity ?? 1) !== 0);
      };
      const sel = (el) => el.id
        ? `#${el.id}`
        : `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}` : ''}`;

      const bodyText = String(document.body.innerText || '').trim();
      const buttons = [...document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a.btn, a.button')]
        .filter((el) => vis(el) && !el.disabled);
      const inputs = [...document.querySelectorAll('input:not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea, select')]
        .filter(vis);
      const canvases = [...document.querySelectorAll('canvas')];

      let canvasSig = '';
      for (const cv of canvases.slice(0, 2)) {
        try {
          const ctx = cv.getContext?.('2d');
          if (ctx && cv.width > 0 && cv.height > 0) {
            const w = Math.min(cv.width, 64);
            const h = Math.min(cv.height, 64);
            const data = ctx.getImageData(0, 0, w, h).data;
            let acc = 0;
            for (let i = 0; i < data.length; i += 4) {
              acc = (acc * 31 + data[i] + data[i + 1] * 3 + data[i + 2] * 5 + data[i + 3]) >>> 0;
            }
            canvasSig += `${cv.width}x${cv.height}:${acc};`;
          } else {
            canvasSig += `${cv.width}x${cv.height}:non2d;`;
          }
        } catch {
          canvasSig += `${cv.width}x${cv.height}:tainted;`;
        }
      }

      const htmlSample = String(document.body.innerHTML || '');
      let htmlHash = 0;
      for (let i = 0; i < htmlSample.length; i += 1) {
        htmlHash = ((htmlHash << 5) - htmlHash + htmlSample.charCodeAt(i)) | 0;
      }

      let bodyComputedStyle = null;
      let stylesheets = [];
      let scripts = [];
      try {
        const cs = window.getComputedStyle?.(document.body);
        const rootCs = window.getComputedStyle?.(document.documentElement);
        const surfEl = document.querySelector?.('main, .shell, .app, .card, header');
        const surfCs = surfEl ? window.getComputedStyle?.(surfEl) : null;
        bodyComputedStyle = {
          backgroundColor: cs?.backgroundColor || '',
          backgroundImage: cs?.backgroundImage || '',
          color: cs?.color || '',
          rootBackgroundColor: rootCs?.backgroundColor || '',
          rootBackgroundImage: rootCs?.backgroundImage || '',
          cssBgVar: String(rootCs?.getPropertyValue?.('--bg') || '').trim(),
          cssSurfaceVar: String(rootCs?.getPropertyValue?.('--surface') || '').trim(),
          cssTextVar: String(rootCs?.getPropertyValue?.('--text') || '').trim(),
          surfaceBg: surfCs ? `${surfCs.backgroundColor || ''}|${surfCs.backgroundImage || ''}` : '',
          dataTheme: document.documentElement?.getAttribute?.('data-theme') || document.body?.getAttribute?.('data-theme') || '',
          bodyClass: String(document.body?.className || ''),
          htmlClass: String(document.documentElement?.className || ''),
        };
        stylesheets = [...(document.styleSheets || [])].map((s) => s?.href || '').filter(Boolean).slice(0, 20);
        scripts = [...document.querySelectorAll('script[src]')].map((s) => s.getAttribute('src') || s.src || '').filter(Boolean).slice(0, 20);
      } catch {}

      const idCounts = Object.create(null);
      for (const el of document.querySelectorAll('[id]')) {
        if (el.id) idCounts[el.id] = (idCounts[el.id] || 0) + 1;
      }
      const duplicateIds = Object.entries(idCounts).filter(([, c]) => c > 1).map(([id, c]) => `${id} (${c}x)`).slice(0, 10);

      const blockingOverlays = [...document.querySelectorAll('[role="dialog"], .modal-backdrop, .modal, form')]
        .filter((el) => {
          const r = el.getBoundingClientRect?.();
          const cs = window.getComputedStyle?.(el);
          if (!(r && r.width > 0 && r.height > 0 && cs?.display !== 'none' && cs?.visibility !== 'hidden')) return false;
          if (el.hidden || el.closest('[hidden]')) return true;
          const isModal = el.matches?.('[role="dialog"], .modal-backdrop, .modal');
          if (isModal && (r.width * r.height) >= (window.innerWidth * window.innerHeight * 0.35)) return true;
          return false;
        })
        .slice(0, 5)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          id: el.id || el.className?.toString?.().slice(0, 40) || '',
          cssOverridesHidden: Boolean(el.hidden || el.closest('[hidden]')),
        }));

      const clippedElements = [...document.querySelectorAll('h1, h2, h3, button, a, label, th, td, span, p')]
        .filter(vis)
        .filter((el) => {
          const st = window.getComputedStyle(el);
          return (st.overflowX === 'hidden' || st.textOverflow === 'ellipsis') && el.scrollWidth > el.clientWidth + 2;
        })
        .map(sel)
        .slice(0, 8);

      const tappables = [...document.querySelectorAll('a[href], button, input, select, textarea, [role=button]')].filter(vis);
      const smallTargets = tappables
        .filter((el) => {
          const r = el.getBoundingClientRect();
          return (r.width < 44 || r.height < 44) && !(el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(el.type));
        })
        .map(sel)
        .slice(0, 10);

      const spinners = [...document.querySelectorAll('[class*=spinner], [class*=loader], [class*=loading], [aria-busy=true]')].filter(vis).length;
      const scrollWidth = Number(document.documentElement?.scrollWidth || 0);
      const innerWidth = Number(window.innerWidth || 0);

      const isWatermark = (el) => Boolean(el?.closest?.('.paf-made-by') || el?.classList?.contains?.('paf-made-by'));
      const visibleImgs = [...document.querySelectorAll('img')].filter((el) => !isWatermark(el) && vis(el));
      const brokenImgs = visibleImgs.filter((el) => Boolean(el.complete && Number(el.naturalWidth || 0) === 0));
      const contentSvgs = [...document.querySelectorAll('svg')].filter((el) => {
        if (isWatermark(el) || !vis(el)) return false;
        const r = el.getBoundingClientRect?.();
        return Boolean(r && r.width >= 24 && r.height >= 24);
      });
      const hasMedia = [...document.querySelectorAll('img, canvas, svg, video')].some((el) => !isWatermark(el));

      const rawListCandidates = [...document.querySelectorAll('article, tbody tr, [class*="card"], [class*="-item"], [class*="item-"], [class*="product"], li')]
        .filter((el) => {
          if (isWatermark(el) || !vis(el)) return false;
          if (el.closest?.('nav, header, [class*="empty"], [class*="notice"], [class*="toast"], [class*="skeleton"]')) return false;
          if (el.matches?.('[class*="empty"], [class*="notice"], [class*="toast"], [class*="skeleton"]')) return false;
          if (['SPAN', 'STRONG', 'EM', 'I', 'B', 'SMALL', 'LABEL', 'IMG', 'SVG', 'BUTTON', 'INPUT', 'P', 'H1', 'H2', 'H3', 'H4'].includes(el.tagName)) return false;
          return true;
        });
      const listCandidateSet = new Set(rawListCandidates);
      const topListItems = rawListCandidates.filter((el) => {
        let p = el.parentElement;
        while (p) {
          if (listCandidateSet.has(p)) return false;
          p = p.parentElement;
        }
        return true;
      });
      const emptyStateTexts = [...document.querySelectorAll('.empty-state, [class*="empty"], [data-empty]')]
        .filter((el) => !isWatermark(el) && vis(el))
        .map((el) => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 3);
      const headingSeen = new Set();
      const headings = [];
      for (const el of document.querySelectorAll('h1, h2, h3, h4, [class*="name"], [class*="title"]')) {
        if (headings.length >= 8) break;
        if (isWatermark(el) || !vis(el) || el.closest?.('nav')) continue;
        const txt = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length < 2 || txt.length > 80 || headingSeen.has(txt)) continue;
        headingSeen.add(txt);
        headings.push(txt);
      }

      const contentType = String(document.contentType || '');
      const isHtmlDocument = !contentType || /html/i.test(contentType);

      const RAW_I18N_KEY_RE = /\b(?:nav|dashboard|list|detail|settings|action|msg|form|error|status|label|btn|modal|chart|table|auth|home|common)\.[a-z][a-zA-Z0-9_]{2,40}\b/g;
      const rawI18nSet = new Set();
      for (const el of document.querySelectorAll('h1, h2, h3, h4, button, a, label, th, span, p, [data-i18n]')) {
        if (isWatermark(el) || !vis(el)) continue;
        const txt = String(el.childNodes?.length === 1 && el.childNodes[0].nodeType === 3 ? el.childNodes[0].nodeValue : '').trim();
        if (!txt || txt.length > 60 || /https?:\/\/|\s/.test(txt)) continue;
        if (RAW_I18N_KEY_RE.test(txt)) rawI18nSet.add(txt);
        RAW_I18N_KEY_RE.lastIndex = 0;
      }
      const rawI18nKeys = [...rawI18nSet].slice(0, 12);

      const emptyChartContainers = [...document.querySelectorAll('[id*="chart" i], [id*="graph" i], [id*="plot" i], [class*="chart-wrap" i], [class*="chart-container" i]')]
        .filter((el) => {
          if (isWatermark(el) || !vis(el)) return false;
          if (el.closest?.('[hidden]')) return false;
          const hasVisual = el.querySelector?.('svg, canvas, img, [class*="bar"], [style*="height"]');
          const txt = String(el.innerText || el.textContent || '').trim();
          return !hasVisual && el.children.length === 0 && txt.length === 0;
        })
        .map(sel)
        .slice(0, 8);

      return {
        contentType,
        isHtmlDocument,
        bodyTextLen: bodyText.length,
        bodyTextSample: bodyText.slice(0, 400),
        htmlLen: htmlSample.length,
        htmlHash,
        buttonCount: buttons.length,
        inputCount: inputs.length,
        canvasCount: canvases.length,
        interactiveCount: buttons.length + inputs.length + canvases.length,
        hasMedia,
        imageCount: visibleImgs.length + contentSvgs.length,
        imgTagCount: visibleImgs.length,
        brokenImageCount: brokenImgs.length,
        listItemCount: topListItems.length,
        emptyStateTexts,
        headings,
        rawI18nKeys,
        emptyChartContainers,
        canvasSig,
        duplicateIds,
        blockingOverlays,
        clippedElements,
        clippedCount: clippedElements.length,
        smallTargets,
        smallTargetCount: smallTargets.length,
        spinners,
        loadingText: /^(loading|đang tải)\b/i.test(bodyText),
        bodyComputedStyle,
        stylesheets,
        scripts,
        scrollHeight: Number(document.documentElement?.scrollHeight || document.body?.scrollHeight || 0),
        viewportHeight: Number(window.innerHeight || 0),
        horizontalOverflow: Math.max(0, scrollWidth - innerWidth),
        scrollWidth,
        innerWidth,
        scrollY: Number(window.scrollY || 0),
        links: [...document.querySelectorAll('a[href]')].map((a) => a.getAttribute('href')).filter(Boolean).slice(0, 60),
      };
    });
  } catch {
    return null;
  }
}

export function layoutChecksFromMetrics(metrics, viewport = 'desktop') {
  if (!metrics) return [];
  const checks = [];

  if (metrics.bodyTextLen < 1 && !metrics.hasMedia && metrics.canvasCount < 1 && metrics.interactiveCount < 1) {
    const cls = classifyIssueSeverity({ kind: 'empty_body', message: `Empty body on ${viewport}` });
    checks.push(createEvidenceCheck({
      id: `layout:${viewport}:empty_body`,
      criterionId: 'boot_ui',
      layer: 'browser',
      ...cls,
      kind: 'empty_body',
      detail: `Rendered empty body on ${viewport}`,
      critical: true,
    }));
  }

  if (Number(metrics.horizontalOverflow || 0) > (viewport === 'mobile' ? 4 : 20)) {
    const cls = classifyIssueSeverity({
      kind: 'horizontal_overflow',
      viewport,
      message: `${viewport} horizontal overflow ${metrics.horizontalOverflow}px (${metrics.scrollWidth}px > ${metrics.innerWidth}px)`,
    });
    checks.push(createEvidenceCheck({
      id: `layout:${viewport}:overflow`,
      criterionId: 'scroll_layout',
      layer: 'browser',
      ...cls,
      kind: 'horizontal_overflow',
      detail: `${viewport} horizontal overflow ${metrics.horizontalOverflow}px`,
      critical: cls.blockingApp,
    }));
  }

  if (Array.isArray(metrics.blockingOverlays) && metrics.blockingOverlays.length > 0) {
    const cls = classifyIssueSeverity({ kind: 'blocking_overlay', message: JSON.stringify(metrics.blockingOverlays[0]) });
    checks.push(createEvidenceCheck({
      id: `layout:${viewport}:blocking_overlay`,
      criterionId: 'scroll_layout',
      layer: 'browser',
      ...cls,
      kind: 'blocking_overlay',
      detail: `Blocking overlay rendered: ${metrics.blockingOverlays.map((o) => o.id || o.tag).join(', ')}`,
      critical: true,
    }));
  }

  if (metrics.spinners > 0 && metrics.loadingText) {
    const cls = classifyIssueSeverity({ kind: 'spinner_stuck', message: `Spinner still visible after load on ${viewport}` });
    checks.push(createEvidenceCheck({
      id: `layout:${viewport}:spinner_stuck`,
      criterionId: 'boot_ui',
      layer: 'browser',
      ...cls,
      kind: 'spinner_stuck',
      detail: `Loading spinner still visible on ${viewport}`,
      critical: true,
    }));
  }

  if (Array.isArray(metrics.rawI18nKeys) && metrics.rawI18nKeys.length > 0) {
    checks.push(createEvidenceCheck({
      id: `layout:${viewport}:raw_i18n_key`,
      criterionId: 'i18n_integrity',
      layer: 'browser',
      verdict: 'FAIL',
      severity: 'MAJOR',
      origin: 'APP',
      relation: 'IN_SCOPE',
      kind: 'raw_i18n_key',
      detail: `Raw unresolved i18n key(s) rendered in UI: ${metrics.rawI18nKeys.join(', ')}`,
      critical: true,
    }));
  }

  if (Array.isArray(metrics.emptyChartContainers) && metrics.emptyChartContainers.length > 0) {
    checks.push(createEvidenceCheck({
      id: `layout:${viewport}:empty_chart_placeholder`,
      criterionId: 'ui_completeness',
      layer: 'browser',
      verdict: 'FAIL',
      severity: 'MAJOR',
      origin: 'APP',
      relation: 'IN_SCOPE',
      kind: 'empty_chart_placeholder',
      detail: `Empty chart placeholder container(s) rendered without data/SVG/canvas: ${metrics.emptyChartContainers.join(', ')}`,
      critical: true,
    }));
  }

  if (!checks.length) {
    checks.push(createEvidenceCheck({
      id: `layout:${viewport}:ok`,
      criterionId: 'scroll_layout',
      layer: 'browser',
      verdict: 'PASS',
      severity: 'INFO',
      origin: 'APP',
      relation: 'IN_SCOPE',
      detail: `${viewport} layout clean (overflow=${metrics.horizontalOverflow || 0}px, interactive=${metrics.interactiveCount})`,
      critical: false,
    }));
  }

  return checks;
}

export default {
  collectDomLayoutMetrics,
  layoutChecksFromMetrics,
};
