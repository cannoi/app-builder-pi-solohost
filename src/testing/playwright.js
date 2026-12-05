import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

export async function runPlaywrightE2E({
  uiUrl,
  screenshotPath = null,
  afterScreenshotPath = null,
  timeoutMs = 30000,
  browserFactory = null,
  verificationActions = null,
  strictInteraction = false,
  captureImages = false,
  skipInternetProbe = false,
} = {}) {
  const result = e2eResult({ status: 'failed', ui_url: uiUrl, test_metrics: { page_title: '', load_time_ms: 0 }, error: null });
  const started = Date.now();
  let browser = null;
  let page = null;
  const pageErrors = [];
  const consoleErrors = [];
  const failedRequests = [];
  const actionResults = [];
  let probingInternet = false;

  try {
    const factory = browserFactory || defaultBrowserFactory;
    browser = await factory();
    page = await browser.newPage();

    if (typeof page.setViewportSize === 'function') {
      await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
    }

    const actionApiHits = [];
    const pendingApiChecks = [];

    if (typeof page.on === 'function') {
      page.on('pageerror', (err) => {
        const msg = String(err?.message || err || '').trim();
        if (msg) pageErrors.push(msg.slice(0, 300));
      });
      page.on('console', (msg) => {
        try {
          if (msg?.type?.() === 'error') {
            const txt = String(msg.text?.() || '').trim();
            if (
              txt
              && !probingInternet
              && !/favicon\.ico|apple-touch-icon|manifest\.json|robots\.txt|site\.webmanifest/i.test(txt)
              && !isBuilderProbeConsoleError(txt)
            ) {
              consoleErrors.push(txt.slice(0, 300));
            }
          }
        } catch {}
      });
      page.on('requestfailed', (req) => {
        try {
          const url = String(req?.url?.() || '');
          if (!url || /favicon\.ico|apple-touch-icon|manifest\.json|robots\.txt|site\.webmanifest|example\.com|google\.com/i.test(url)) return;
          const isApi = /\/api\//i.test(url);
          const resourceType = String(req?.resourceType?.() || inferResourceType(url, isApi));
          failedRequests.push({
            url: url.slice(0, 200),
            method: String(req?.method?.() || 'GET'),
            status: 0,
            error: String(req?.failure?.()?.errorText || 'requestfailed').slice(0, 120),
            isApi,
            resourceType,
          });
        } catch {}
      });
      page.on('response', (res) => {
        try {
          const status = Number(res?.status?.() || 0);
          const url = String(res?.url?.() || '');
          const isApi = /\/api\//i.test(url);
          const method = String(res?.request?.()?.method?.() || 'GET');
          const resourceType = String(res?.request?.()?.resourceType?.() || inferResourceType(url, isApi));
          let ct = '';
          try {
            const rawHdrs = typeof res?.headers === 'function' ? res.headers() : res?.headers;
            ct = String(typeof rawHdrs?.get === 'function' ? rawHdrs.get('content-type') : (rawHdrs?.['content-type'] || '')).toLowerCase();
          } catch {}
          let hit = null;
          if (isApi) {
            hit = {
              url: url.slice(0, 200),
              method,
              status,
              ok: status >= 200 && status < 400,
              contentType: ct,
              validJson: null,
              jsonError: null,
            };
            actionApiHits.push(hit);
          }
          if (status >= 400 && url && !/favicon\.ico|apple-touch-icon|manifest\.json|robots\.txt|site\.webmanifest|example\.com|google\.com/i.test(url)) {
            failedRequests.push({
              url: url.slice(0, 200),
              method,
              status,
              error: `HTTP ${status}`,
              isApi,
              resourceType,
            });
          } else if (hit && ct.includes('application/json') && status >= 200 && status < 400 && status !== 204 && status !== 304 && typeof res?.text === 'function') {
            pendingApiChecks.push(
              Promise.resolve(res.text()).then((body) => {
                const trimmed = String(body || '').trim();
                if (!trimmed) { hit.validJson = true; return; }
                try {
                  JSON.parse(trimmed);
                  hit.validJson = true;
                } catch (parseErr) {
                  hit.validJson = false;
                  hit.ok = false;
                  hit.jsonError = String(parseErr?.message || 'Invalid JSON').slice(0, 120);
                  failedRequests.push({
                    url: url.slice(0, 200),
                    method,
                    status,
                    error: `Invalid JSON: ${hit.jsonError}`,
                    isApi: true,
                    resourceType: 'xhr',
                  });
                }
              }).catch(() => {})
            );
          }
        } catch {}
      });
    }

    await page.goto(uiUrl, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(300).catch(() => {});

    result.test_metrics.page_title = String(await page.title().catch(() => '') || '');
    result.test_metrics.load_time_ms = Date.now() - started;

    const initialMetrics = await collectDomMetrics(page);
    const beforeDataUrl = await captureScreenshot(page, screenshotPath, captureImages);

    const hasInteractiveApi = typeof page.evaluate === 'function'
      && (Array.isArray(verificationActions) && verificationActions.length > 0 || initialMetrics !== null);

    let domChanged = false;
    let styleChanged = false;
    let canvasChanged = false;
    let urlChanged = false;
    let inputAccepted = false;
    let afterMetrics = initialMetrics;
    const beforeUrl = typeof page.url === 'function' ? String(page.url() || uiUrl) : uiUrl;

    if (hasInteractiveApi && initialMetrics && Array.isArray(verificationActions) && verificationActions.length > 0) {
      let latestMetrics = initialMetrics;
      for (const act of verificationActions.slice(0, 6)) {
        const apiStartIdx = actionApiHits.length;
        const outcome = await performVerificationAction(page, act, latestMetrics);
        if (pendingApiChecks.length) {
          await Promise.race([Promise.allSettled(pendingApiChecks), new Promise((r) => setTimeout(r, 800))]);
        }
        const triggeredApis = actionApiHits.slice(apiStartIdx);
        if (triggeredApis.length) {
          outcome.apiCalls = triggeredApis.length;
          outcome.invalidJsonCount = triggeredApis.filter((h) => h.validJson === false).length;
          outcome.apiOk = triggeredApis.every((h) => h.ok && h.validJson !== false);
          outcome.apiFailed = triggeredApis.filter((h) => !h.ok || h.validJson === false).map((h) => `${h.method} ${h.url} -> ${h.jsonError || h.status}`);
        }
        const nextMetrics = await collectDomMetrics(page);
        if (nextMetrics) {
          const delta = compareMetrics(latestMetrics, nextMetrics);
          if (delta.domChanged) domChanged = true;
          if (delta.styleChanged) styleChanged = true;
          if (delta.canvasChanged) canvasChanged = true;
          outcome.changed = outcome.changed || delta.anyChanged;
          outcome.styleChanged = Boolean(outcome.styleChanged || delta.styleChanged);
          if (outcome.inputAccepted) inputAccepted = true;
          latestMetrics = nextMetrics;
          afterMetrics = nextMetrics;
        }
        if (act?.kind === 'fill_and_submit') {
          outcome.formSubmitted = Boolean(outcome.performed);
          outcome.persisted = Boolean(outcome.changed && (outcome.apiCalls ? outcome.apiOk : true));
        }
        actionResults.push(outcome);
      }
      if (typeof page.url === 'function') {
        const nowUrl = String(page.url() || uiUrl);
        if (nowUrl && nowUrl !== beforeUrl) urlChanged = true;
      }
    }

    if (pendingApiChecks.length) {
      await Promise.race([Promise.allSettled(pendingApiChecks), new Promise((r) => setTimeout(r, 1200))]);
    }

    const afterPath = afterScreenshotPath || (screenshotPath ? deriveAfterPath(screenshotPath) : null);
    const afterDataUrl = (afterPath || captureImages)
      ? await captureScreenshot(page, afterPath, captureImages)
      : null;

    if (!skipInternetProbe && (typeof page.evaluate === 'function' || (!browserFactory && typeof browser?.newPage === 'function'))) {
      const probeFn = async () => {
        const targets = ['https://example.com/', 'https://www.google.com/'];
        const checks = await Promise.all(targets.map(async (url) => {
          try {
            const r = await fetch(url, { method: 'HEAD', mode: 'no-cors', cache: 'no-store' });
            return { url, ok: true, status: r.type === 'opaque' ? 0 : r.status };
          } catch (e) { return { url, ok: false, error: String(e?.message || e).slice(0, 180) }; }
        }));
        return { ok: checks.some((x) => x.ok), checks };
      };
      // Use an isolated about:blank tab on real Chromium so apps with strict CSP (connect-src 'self')
      // never receive console CSP errors caused by Builder's own connectivity probe.
      let probePage = null;
      if (!browserFactory && typeof browser?.newPage === 'function') {
        probePage = await browser.newPage().catch(() => null);
      }
      if (probePage && typeof probePage.evaluate === 'function') {
        try {
          if (typeof probePage.goto === 'function') {
            await probePage.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {});
          }
          result.internet = await probePage.evaluate(probeFn)
            .catch((e) => ({ ok: false, checks: [], error: String(e?.message || e).slice(0, 180) }));
        } finally {
          await probePage.close?.().catch(() => {});
        }
      } else if (typeof page.evaluate === 'function') {
        probingInternet = true;
        try {
          result.internet = await page.evaluate(probeFn)
            .catch((e) => ({ ok: false, checks: [], error: String(e?.message || e).slice(0, 180) }));
        } finally {
          probingInternet = false;
        }
      }
    }

    const assetWarnings = failedRequests.filter((r) => isOptionalAssetRequest(r));
    const criticalRequests = failedRequests
      .filter((r) => !isOptionalAssetRequest(r))
      .sort((a, b) => requestSeverity(b) - requestSeverity(a));
    // Never treat bare 404/403 resource console lines as build-blocking (favicon/made-by/manifest).
    // Critical failures still surface via criticalRequests or non-resource console/JS errors.
    const blockingConsoleErrors = consoleErrors.filter((msg) => {
      if (typeof isBenignConsoleResourceError === 'function' && isBenignConsoleResourceError(msg)) return false;
      if (/^Failed to load resource\b/i.test(msg) && /\bstatus of (404|403)\b/i.test(msg)) return false;
      if ((criticalRequests.length > 0 || assetWarnings.length > 0) && /^Failed to load resource\b/i.test(msg)) return false;
      return true;
    });

    const hasRichTelemetry = Boolean(
      typeof page.evaluate === 'function'
      || typeof page.on === 'function'
      || (Array.isArray(verificationActions) && verificationActions.length > 0)
      || captureImages
      || afterScreenshotPath
      || pageErrors.length
      || consoleErrors.length
      || failedRequests.length,
    );
    if (hasRichTelemetry) {
      result.evidence = {
        browserAvailable: true,
        loaded: true,
        pageErrors,
        consoleErrors: blockingConsoleErrors,
        rawConsoleErrors: consoleErrors,
        failedRequests,
        criticalRequests,
        assetWarnings,
        actionResults,
        apiInteractions: {
          total: actionApiHits.length,
          okCount: actionApiHits.filter((h) => h.ok && h.validJson !== false).length,
          failedCount: actionApiHits.filter((h) => !h.ok).length,
          invalidJsonCount: actionApiHits.filter((h) => h.validJson === false).length,
        },
        initialMetrics: initialMetrics || {},
        afterMetrics: afterMetrics || initialMetrics || {},
        domChanged,
        styleChanged,
        canvasChanged,
        urlChanged,
        inputAccepted,
        screenshotPath: screenshotPath || null,
        afterScreenshotPath: afterPath || null,
        ...(beforeDataUrl ? { beforeDataUrl } : {}),
        ...(afterDataUrl ? { afterDataUrl } : {}),
      };
    }

    if (pageErrors.length > 0) {
      result.status = 'failed';
      result.error = `Uncaught JS error in browser: ${pageErrors[0]}`;
      return result;
    }
    if (criticalRequests.length > 0) {
      const r = criticalRequests[0];
      result.status = 'failed';
      result.error = `App request failed: ${r.method} ${r.url} (${r.error || r.status})`;
      return result;
    }
    if (blockingConsoleErrors.length > 0) {
      result.status = 'failed';
      result.error = `Console error in browser: ${blockingConsoleErrors[0]}`;
      return result;
    }
    if (strictInteraction && Array.isArray(verificationActions) && verificationActions.length > 0 && initialMetrics) {
      const anyChanged = domChanged || canvasChanged || urlChanged || inputAccepted;
      const anyInteractive = Number(initialMetrics.interactiveCount || 0) > 0 || Number(initialMetrics.canvasCount || 0) > 0;
      if (!anyInteractive) {
        result.status = 'failed';
        result.error = 'Interactive verification failed: no clickable buttons, inputs, or canvas controls rendered.';
        return result;
      }
      if (!anyChanged) {
        result.status = 'failed';
        result.error = 'Interactive verification failed: clicking primary controls and pressing keys produced no visible UI or canvas state change.';
        return result;
      }
    }

    result.status = 'passed';
    return result;
  } catch (err) {
    result.test_metrics.load_time_ms = Date.now() - started;
    result.error = String(err?.message || err).slice(0, 2000);
    const unavailable = /Executable doesn't exist|Failed to launch|browserType\.launch|Cannot find module 'playwright'/i.test(result.error);
    if (typeof page?.evaluate === 'function' || Array.isArray(verificationActions) && verificationActions.length > 0 || captureImages || unavailable) {
      result.evidence = {
        browserAvailable: !unavailable,
        loaded: false,
        pageErrors,
        consoleErrors,
        failedRequests,
        actionResults,
      };
    }
    return result;
  } finally {
    await page?.close?.().catch(() => {});
    await browser?.close?.().catch(() => {});
  }
}

function isBuilderProbeConsoleError(txt) {
  const s = String(txt || '');
  if (!/(?:example\.com|www\.google\.com|google\.com)/i.test(s)) return false;
  return /(?:Content Security Policy|violates|Refused to connect|Fetch API cannot load|net::ERR_|Failed to fetch)/i.test(s);
}

export function inferResourceType(url = '', isApi = false) {
  if (isApi) return 'xhr';
  const clean = String(url || '').split('#')[0].split('?')[0].toLowerCase();
  if (/\.(?:png|jpe?g|gif|webp|svg|ico|bmp|avif)$/.test(clean)) return 'image';
  if (/\.(?:woff2?|ttf|otf|eot)$/.test(clean)) return 'font';
  if (/\.(?:mp4|webm|ogg|mp3|wav)$/.test(clean)) return 'media';
  if (/\.(?:m?js|cjs)$/.test(clean)) return 'script';
  if (/\.css$/.test(clean)) return 'stylesheet';
  return 'other';
}

export function isOptionalAssetRequest(req = {}) {
  if (!req || req.isApi) return false;
  const status = Number(req.status || 0);
  if (status !== 404 && status !== 403) return false;
  const url = String(req.url || '').split('#')[0].split('?')[0].toLowerCase();
  if (/favicon\.ico$|apple-touch-icon|site\.webmanifest$|manifest\.json$|robots\.txt$|sitemap\.xml$|\/sw\.js$|service-worker|browserconfig\.xml$|made-by\.png$|\.map$/i.test(url)) {
    return true;
  }
  const rt = String(req.resourceType || inferResourceType(req.url, req.isApi)).toLowerCase();
  return rt === 'image' || rt === 'font' || rt === 'media' || rt === 'other';
}

/** Generic Chromium console 404/403 lines are not build-blocking by themselves. */
export function isBenignConsoleResourceError(msg = '') {
  const text = String(msg || '');
  if (!/^Failed to load resource\b/i.test(text)) return false;
  if (/\bstatus of (404|403)\b/i.test(text)) return true;
  return false;
}

function requestSeverity(req = {}) {
  let score = 0;
  if (Number(req.status || 0) >= 500) score += 100;
  if (req.isApi) score += 50;
  if (Number(req.status || 0) === 0) score += 40;
  const rt = String(req.resourceType || inferResourceType(req.url, req.isApi)).toLowerCase();
  if (rt === 'document' || rt === 'script' || rt === 'stylesheet') score += 25;
  return score;
}

async function collectDomMetrics(page) {
  if (typeof page?.evaluate !== 'function') return null;
  try {
    return await page.evaluate(() => {
      if (!document?.body) return null;
      const bodyText = String(document.body.innerText || '').trim();
      const buttons = [...document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a.btn, a.button')]
        .filter((el) => {
          const r = el.getBoundingClientRect?.();
          return r && r.width > 0 && r.height > 0 && !el.disabled;
        });
      const inputs = [...document.querySelectorAll('input:not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea, select')]
        .filter((el) => {
          const r = el.getBoundingClientRect?.();
          return r && r.width > 0 && r.height > 0;
        });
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
        stylesheets = [...(document.styleSheets || [])]
          .map((s) => s?.href || '')
          .filter(Boolean)
          .slice(0, 20);
        scripts = [...document.querySelectorAll('script[src]')]
          .map((s) => s.getAttribute('src') || s.src || '')
          .filter(Boolean)
          .slice(0, 20);
      } catch {}
      return {
        bodyTextLen: bodyText.length,
        bodyTextSample: bodyText.slice(0, 400),
        htmlLen: htmlSample.length,
        htmlHash,
        buttonCount: buttons.length,
        inputCount: inputs.length,
        canvasCount: canvases.length,
        interactiveCount: buttons.length + inputs.length + canvases.length,
        canvasSig,
        bodyComputedStyle,
        stylesheets,
        scripts,
        scrollHeight: Number(document.documentElement?.scrollHeight || document.body?.scrollHeight || 0),
        viewportHeight: Number(window.innerHeight || 0),
        horizontalOverflow: Math.max(0, Number(document.documentElement?.scrollWidth || 0) - Number(window.innerWidth || 0)),
        scrollY: Number(window.scrollY || 0),
      };
    });
  } catch {
    return null;
  }
}

function compareComputedStyle(aStyle, bStyle) {
  if (!aStyle || !bStyle) return false;
  return (
    String(aStyle.backgroundColor || '') !== String(bStyle.backgroundColor || '')
    || String(aStyle.backgroundImage || '') !== String(bStyle.backgroundImage || '')
    || String(aStyle.color || '') !== String(bStyle.color || '')
    || String(aStyle.rootBackgroundColor || '') !== String(bStyle.rootBackgroundColor || '')
    || String(aStyle.rootBackgroundImage || '') !== String(bStyle.rootBackgroundImage || '')
    || String(aStyle.cssBgVar || '') !== String(bStyle.cssBgVar || '')
    || String(aStyle.cssSurfaceVar || '') !== String(bStyle.cssSurfaceVar || '')
    || String(aStyle.cssTextVar || '') !== String(bStyle.cssTextVar || '')
    || String(aStyle.surfaceBg || '') !== String(bStyle.surfaceBg || '')
    || String(aStyle.dataTheme || '') !== String(bStyle.dataTheme || '')
    || String(aStyle.bodyClass || '') !== String(bStyle.bodyClass || '')
    || String(aStyle.htmlClass || '') !== String(bStyle.htmlClass || '')
  );
}

function compareMetrics(a, b) {
  if (!a || !b) return { domChanged: false, styleChanged: false, canvasChanged: false, anyChanged: false };
  const styleChanged = compareComputedStyle(a.bodyComputedStyle, b.bodyComputedStyle);
  const domChanged = a.htmlHash !== b.htmlHash || a.bodyTextSample !== b.bodyTextSample || a.buttonCount !== b.buttonCount || styleChanged;
  const canvasChanged = Boolean(a.canvasSig && b.canvasSig && a.canvasSig !== b.canvasSig);
  return { domChanged, styleChanged, canvasChanged, anyChanged: domChanged || canvasChanged || styleChanged };
}

async function performVerificationAction(page, action, latestMetrics) {
  const kind = String(action?.kind || 'click');
  const waitMs = Math.min(1200, Math.max(80, Number(action?.waitMs || 350)));
  const pause = () => (typeof page.waitForTimeout === 'function' ? page.waitForTimeout(waitMs).catch(() => {}) : Promise.resolve());

  if (kind === 'click') {
    const targets = Array.isArray(action.targets) ? action.targets.map((s) => String(s).toLowerCase()) : [];
    const fallbackPrimary = action.fallbackPrimaryButton !== false;
    try {
      const clicked = await page.evaluate(({ targetWords, allowFallback }) => {
        const els = [...document.querySelectorAll('button, [role="button"], input[type="button"], input[type="submit"], a.btn, a.button')]
          .filter((el) => {
            if (el.disabled) return false;
            const r = el.getBoundingClientRect?.();
            return r && r.width > 0 && r.height > 0;
          });
        if (!els.length) return { performed: false, target: '', note: 'no visible clickable button' };
        let picked = null;
        for (const word of targetWords) {
          picked = els.find((el) => {
            const label = `${el.innerText || el.textContent || el.value || ''} ${el.id || ''} ${el.className || ''} ${el.getAttribute('aria-label') || ''}`.toLowerCase();
            return label.includes(word);
          });
          if (picked) break;
        }
        if (!picked && allowFallback) picked = els[0];
        if (!picked) return { performed: false, target: '', note: 'matching button not found' };
        const rect = picked.getBoundingClientRect();
        const label = String(picked.innerText || picked.textContent || picked.value || picked.id || 'button').trim().slice(0, 60);
        // Dispatch full pointer/mouse + click sequence cleanly
        picked.focus?.();
        picked.click();
        return { performed: true, target: label, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      }, { targetWords: targets, allowFallback: fallbackPrimary });

      // Also perform a real mouse click at the button's coordinates if Playwright mouse is available
      if (clicked?.performed && typeof page.mouse?.click === 'function' && Number.isFinite(clicked.x) && Number.isFinite(clicked.y)) {
        await page.mouse.click(clicked.x, clicked.y).catch(() => {});
      }
      await pause();
      return { kind, performed: Boolean(clicked?.performed), target: clicked?.target || '', changed: false, note: clicked?.note || '' };
    } catch (e) {
      return { kind, performed: false, target: '', changed: false, note: String(e?.message || e).slice(0, 120) };
    }
  }

  if (kind === 'fill_and_submit') {
    const sample = String(action.sampleText || 'Test item 123');
    const targets = Array.isArray(action.targets) ? action.targets.map((s) => String(s).toLowerCase()) : [];
    try {
      const filled = await page.evaluate(({ sampleValue, targetWords }) => {
        const inputs = [...document.querySelectorAll('input:not([type="hidden"]):not([type="button"]):not([type="submit"]), textarea')]
          .filter((el) => {
            const r = el.getBoundingClientRect?.();
            return r && r.width > 0 && r.height > 0 && !el.disabled && !el.readOnly;
          });
        let inputCount = 0;
        for (const el of inputs.slice(0, 2)) {
          const type = String(el.type || 'text').toLowerCase();
          const val = type === 'number' ? '5' : type === 'email' ? 'test@example.com' : sampleValue;
          el.focus?.();
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          inputCount += 1;
        }
        const btns = [...document.querySelectorAll('button, input[type="submit"], [role="button"]')]
          .filter((el) => {
            const r = el.getBoundingClientRect?.();
            return r && r.width > 0 && r.height > 0 && !el.disabled;
          });
        let submitBtn = null;
        for (const word of targetWords) {
          submitBtn = btns.find((el) => `${el.innerText || el.value || ''} ${el.id || ''}`.toLowerCase().includes(word));
          if (submitBtn) break;
        }
        if (!submitBtn) submitBtn = btns.find((el) => el.type === 'submit') || btns[0] || null;
        const label = submitBtn ? String(submitBtn.innerText || submitBtn.value || 'submit').trim().slice(0, 50) : '';
        if (submitBtn) submitBtn.click();
        return { performed: inputCount > 0 || Boolean(submitBtn), inputAccepted: inputCount > 0, target: label };
      }, { sampleValue: sample, targetWords: targets });
      await pause();
      return { kind, performed: Boolean(filled?.performed), inputAccepted: Boolean(filled?.inputAccepted), target: filled?.target || '', changed: false };
    } catch (e) {
      return { kind, performed: false, target: '', changed: false, note: String(e?.message || e).slice(0, 120) };
    }
  }

  if (kind === 'canvas_and_keys') {
    const hasCanvas = Number(latestMetrics?.canvasCount || 0) > 0;
    try {
      if (hasCanvas) {
        const coords = await page.evaluate(() => {
          const cv = document.querySelector('canvas');
          if (!cv) return null;
          const r = cv.getBoundingClientRect();
          cv.focus?.();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        });
        if (coords && typeof page.mouse?.click === 'function') {
          await page.mouse.click(coords.x, coords.y).catch(() => {});
        }
      }
      const keys = Array.isArray(action.keys) ? action.keys.slice(0, 4) : ['Space', 'ArrowRight'];
      if (typeof page.keyboard?.press === 'function') {
        for (const key of keys) {
          await page.keyboard.press(key).catch(() => {});
          if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(90).catch(() => {});
        }
      }
      await pause();
      return { kind, performed: hasCanvas || keys.length > 0, target: hasCanvas ? 'canvas+keys' : 'keys', changed: false };
    } catch (e) {
      return { kind, performed: false, target: '', changed: false, note: String(e?.message || e).slice(0, 120) };
    }
  }

  if (kind === 'scroll') {
    const deltaY = Number(action.deltaY || 400);
    try {
      const scrolled = await page.evaluate((dy) => {
        const before = window.scrollY || 0;
        window.scrollBy(0, dy);
        const after = window.scrollY || 0;
        window.scrollTo(0, before);
        return { before, after, maxScroll: Math.max(0, (document.documentElement?.scrollHeight || 0) - (window.innerHeight || 0)) };
      }, deltaY);
      await pause();
      return { kind, performed: true, target: `scroll(${deltaY})`, changed: scrolled?.after !== scrolled?.before, note: `maxScroll=${scrolled?.maxScroll || 0}` };
    } catch (e) {
      return { kind, performed: false, target: 'scroll', changed: false, note: String(e?.message || e).slice(0, 120) };
    }
  }

  if (kind === 'theme_toggle') {
    const targetWords = Array.isArray(action.targets) && action.targets.length
      ? action.targets.map((s) => String(s).toLowerCase())
      : ['dark', 'light', 'theme', 'mode', 'tối', 'sáng', 'giao diện', 'nền'];
    try {
      const clicked = await page.evaluate((words) => {
        const csBefore = window.getComputedStyle?.(document.body);
        const rootBefore = window.getComputedStyle?.(document.documentElement);
        const surfBeforeEl = document.querySelector?.('main, .shell, .app, .card, header');
        const surfBefore = surfBeforeEl ? window.getComputedStyle?.(surfBeforeEl) : null;
        const beforeStyle = {
          backgroundColor: csBefore?.backgroundColor || '',
          backgroundImage: csBefore?.backgroundImage || '',
          color: csBefore?.color || '',
          rootBackgroundColor: rootBefore?.backgroundColor || '',
          rootBackgroundImage: rootBefore?.backgroundImage || '',
          cssBgVar: String(rootBefore?.getPropertyValue?.('--bg') || '').trim(),
          cssSurfaceVar: String(rootBefore?.getPropertyValue?.('--surface') || '').trim(),
          cssTextVar: String(rootBefore?.getPropertyValue?.('--text') || '').trim(),
          surfaceBg: surfBefore ? `${surfBefore.backgroundColor || ''}|${surfBefore.backgroundImage || ''}` : '',
          dataTheme: document.documentElement?.getAttribute?.('data-theme') || document.body?.getAttribute?.('data-theme') || '',
          bodyClass: String(document.body?.className || ''),
          htmlClass: String(document.documentElement?.className || ''),
        };
        const candidates = [...document.querySelectorAll('button, [role="button"], input[type="checkbox"], [data-theme-toggle], a.btn')].filter((el) => {
          if (el.disabled) return false;
          const r = el.getBoundingClientRect?.();
          return r && r.width > 0 && r.height > 0;
        });
        let picked = candidates.find((el) => el.hasAttribute('data-theme-toggle'));
        if (!picked) {
          picked = candidates.find((el) => {
            const label = `${el.innerText || el.textContent || el.value || ''} ${el.id || ''} ${el.className || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`.toLowerCase();
            return words.some((w) => label.includes(w));
          });
        }
        if (!picked) return { performed: false, target: '', beforeStyle, note: 'no theme toggle button found' };
        const rect = picked.getBoundingClientRect();
        const label = String(picked.innerText || picked.textContent || picked.id || picked.getAttribute('aria-label') || 'theme-toggle').trim().slice(0, 60);
        picked.focus?.();
        picked.click();
        return { performed: true, target: label, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), beforeStyle };
      }, targetWords);
      if (clicked?.performed && typeof page.mouse?.click === 'function' && Number.isFinite(clicked.x) && Number.isFinite(clicked.y)) {
        await page.mouse.click(clicked.x, clicked.y).catch(() => {});
      }
      await pause();
      const afterStyle = await page.evaluate(() => {
        const csAfter = window.getComputedStyle?.(document.body);
        const rootAfter = window.getComputedStyle?.(document.documentElement);
        const surfAfterEl = document.querySelector?.('main, .shell, .app, .card, header');
        const surfAfter = surfAfterEl ? window.getComputedStyle?.(surfAfterEl) : null;
        return {
          backgroundColor: csAfter?.backgroundColor || '',
          backgroundImage: csAfter?.backgroundImage || '',
          color: csAfter?.color || '',
          rootBackgroundColor: rootAfter?.backgroundColor || '',
          rootBackgroundImage: rootAfter?.backgroundImage || '',
          cssBgVar: String(rootAfter?.getPropertyValue?.('--bg') || '').trim(),
          cssSurfaceVar: String(rootAfter?.getPropertyValue?.('--surface') || '').trim(),
          cssTextVar: String(rootAfter?.getPropertyValue?.('--text') || '').trim(),
          surfaceBg: surfAfter ? `${surfAfter.backgroundColor || ''}|${surfAfter.backgroundImage || ''}` : '',
          dataTheme: document.documentElement?.getAttribute?.('data-theme') || document.body?.getAttribute?.('data-theme') || '',
          bodyClass: String(document.body?.className || ''),
          htmlClass: String(document.documentElement?.className || ''),
        };
      }).catch(() => null);
      const colorChanged = Boolean(
        clicked?.beforeStyle && afterStyle && (
          String(clicked.beforeStyle.backgroundColor || '') !== String(afterStyle.backgroundColor || '')
          || String(clicked.beforeStyle.backgroundImage || '') !== String(afterStyle.backgroundImage || '')
          || String(clicked.beforeStyle.color || '') !== String(afterStyle.color || '')
          || String(clicked.beforeStyle.rootBackgroundColor || '') !== String(afterStyle.rootBackgroundColor || '')
          || String(clicked.beforeStyle.rootBackgroundImage || '') !== String(afterStyle.rootBackgroundImage || '')
          || String(clicked.beforeStyle.cssBgVar || '') !== String(afterStyle.cssBgVar || '')
          || String(clicked.beforeStyle.cssSurfaceVar || '') !== String(afterStyle.cssSurfaceVar || '')
          || String(clicked.beforeStyle.cssTextVar || '') !== String(afterStyle.cssTextVar || '')
          || String(clicked.beforeStyle.surfaceBg || '') !== String(afterStyle.surfaceBg || '')
        ),
      );
      const attrChanged = compareComputedStyle(clicked?.beforeStyle, afterStyle);
      return {
        kind,
        performed: Boolean(clicked?.performed),
        target: clicked?.target || '',
        changed: attrChanged,
        styleChanged: attrChanged,
        colorChanged,
        beforeStyle: clicked?.beforeStyle || null,
        afterStyle,
        note: clicked?.note || (colorChanged ? 'computed colors changed' : (attrChanged ? 'theme attribute changed without color delta' : 'no visual style change')),
      };
    } catch (e) {
      return { kind, performed: false, target: '', changed: false, styleChanged: false, note: String(e?.message || e).slice(0, 120) };
    }
  }

  return { kind, performed: false, target: '', changed: false };
}

export async function probeLivePreviewState({
  uiUrl,
  timeoutMs = 15000,
  browserFactory = null,
  checkThemeToggle = true,
} = {}) {
  const actions = checkThemeToggle ? [{ kind: 'theme_toggle', waitMs: 250 }] : [];
  const e2e = await runPlaywrightE2E({
    uiUrl,
    timeoutMs,
    browserFactory,
    verificationActions: actions,
    strictInteraction: false,
    captureImages: false,
    skipInternetProbe: true,
  });
  const ev = e2e.evidence || {};
  const themeAct = (ev.actionResults || []).find((a) => a.kind === 'theme_toggle') || null;
  return {
    ok: e2e.status === 'passed',
    status: e2e.status,
    error: e2e.error || null,
    title: e2e.test_metrics?.page_title || '',
    loadTimeMs: e2e.test_metrics?.load_time_ms || 0,
    browserAvailable: ev.browserAvailable !== false,
    bodyComputedStyle: ev.initialMetrics?.bodyComputedStyle || null,
    afterComputedStyle: ev.afterMetrics?.bodyComputedStyle || null,
    themeToggleFound: Boolean(themeAct?.performed),
    themeChanged: Boolean(themeAct?.styleChanged || ev.styleChanged),
    themeColorChanged: Boolean(themeAct?.colorChanged),
    stylesheets: ev.initialMetrics?.stylesheets || [],
    scripts: ev.initialMetrics?.scripts || [],
    pageErrors: ev.pageErrors || [],
    consoleErrors: ev.consoleErrors || [],
    failedRequests: ev.failedRequests || [],
    interactiveCount: ev.initialMetrics?.interactiveCount || 0,
  };
}

function deriveAfterPath(screenshotPath) {
  const dir = path.dirname(screenshotPath);
  const ext = path.extname(screenshotPath) || '.png';
  const base = path.basename(screenshotPath, ext);
  return path.join(dir, `${base}-after${ext}`);
}

async function captureScreenshot(page, targetPath, wantDataUrl) {
  if (typeof page?.screenshot !== 'function') return null;
  try {
    if (targetPath) {
      await fs.mkdir(path.dirname(targetPath), { recursive: true }).catch(() => {});
      const buf = await page.screenshot({ path: targetPath, fullPage: true }).catch(() => null);
      if (wantDataUrl && Buffer.isBuffer(buf) && buf.length > 0 && buf.length <= 450 * 1024) {
        return `data:image/png;base64,${buf.toString('base64')}`;
      }
      if (wantDataUrl && !Buffer.isBuffer(buf)) {
        const disk = await fs.readFile(targetPath).catch(() => null);
        if (disk && disk.length > 0 && disk.length <= 450 * 1024) {
          return `data:image/png;base64,${disk.toString('base64')}`;
        }
      }
      return null;
    }
    if (wantDataUrl) {
      const buf = await page.screenshot({ fullPage: true }).catch(() => null);
      if (Buffer.isBuffer(buf) && buf.length > 0 && buf.length <= 450 * 1024) {
        return `data:image/png;base64,${buf.toString('base64')}`;
      }
    }
  } catch {}
  return null;
}

export function e2eResult(value) {
  return {
    status: value?.status === 'passed' ? 'passed' : (value?.status === 'skipped' ? 'skipped' : 'failed'),
    ui_url: String(value?.ui_url || ''),
    test_metrics: {
      page_title: String(value?.test_metrics?.page_title || ''),
      load_time_ms: Number(value?.test_metrics?.load_time_ms || 0),
    },
    error: value?.error == null ? null : String(value.error),
    ...(value?.internet ? { internet: { ok: value.internet.ok === true, checks: Array.isArray(value.internet.checks) ? value.internet.checks : [], error: value.internet.error || null } } : {}),
  };
}

async function defaultBrowserFactory() {
  const { chromium } = await import('playwright');
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (await existingChromiumPath()) || undefined;
  return chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
}

export async function existingChromiumPath() {
  try {
    const candidates = [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    ];
    for (const candidate of candidates) {
      try { await fs.access(candidate); return candidate; } catch {}
    }
    const cacheRoots = ['/ms-playwright', path.join(os.homedir(), '.cache', 'ms-playwright')];
    for (const root of cacheRoots) {
      const entries = await fs.readdir(root).catch(() => []);
      for (const entry of entries) {
        const nested = [
          path.join(root, entry, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
          path.join(root, entry, 'chrome-linux64', 'chrome'),
          path.join(root, entry, 'chrome-linux', 'chrome'),
        ];
        for (const p of nested) {
          try { await fs.access(p); return p; } catch {}
        }
      }
    }
  } catch {}
  return null;
}

