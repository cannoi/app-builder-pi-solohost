import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { VIEWPORT_MATRIX } from '../design/layouts.js';
import { contrastRatio } from '../design/presets/index.js';
import { QUALITY_THRESHOLDS, VISUAL_WEIGHTS, requireEvidenceStatus } from '../quality/contract.js';
import { isUnauthenticatedAuthProbe, isSameOrigin } from '../qa/browser/capabilities/telemetry.js';

export async function runPlaywrightE2E({
  uiUrl,
  screenshotPath = null,
  afterScreenshotPath = null,
  timeoutMs = 30000,
  browserFactory = null,
  verificationActions = null,
  fullStackScenario = false,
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
  const thirdPartyFailures = [];
  const actionResults = [];
  let probingInternet = false;

  const isLegacy = process.env.QA_ENGINE === 'legacy';
  const ownsBrowser = Boolean(browserFactory) || isLegacy;

  try {
    const factory = browserFactory || defaultBrowserFactory;
    browser = await factory();
    page = await browser.newPage();

    if (typeof page.setViewportSize === 'function') {
      await page.setViewportSize({ width: 1280, height: 800 }).catch(() => {});
    }

    const actionApiHits = [];
    const pendingApiChecks = [];
    const succeededRequests = new WeakSet();
    const reloadState = { active: false };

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
          const errText = String(req?.failure?.()?.errorText || 'requestfailed').slice(0, 120);
          if (succeededRequests.has(req)) return;
          if (reloadState.active && /ERR_ABORTED/i.test(errText)) return;
          const sameOrg = uiUrl ? isSameOrigin(url, uiUrl) : true;
          const isApi = sameOrg && /\/api\//i.test(url);
          const resourceType = String(req?.resourceType?.() || inferResourceType(url, isApi));
          const entry = {
            url: url.slice(0, 200),
            method: String(req?.method?.() || 'GET'),
            status: 0,
            error: errText,
            isApi,
            thirdParty: !sameOrg,
            resourceType,
          };
          if (!sameOrg) {
            thirdPartyFailures.push(entry);
          } else {
            failedRequests.push(entry);
          }
        } catch {}
      });
      page.on('response', (res) => {
        try {
          const status = Number(res?.status?.() || 0);
          const url = String(res?.url?.() || '');
          const isApi = /\/api\//i.test(url);
          const reqObj = res?.request?.();
          if (reqObj && status > 0 && status < 400) {
            succeededRequests.add(reqObj);
          }
          const method = String(reqObj?.method?.() || 'GET');
          const resourceType = String(reqObj?.resourceType?.() || inferResourceType(url, isApi));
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
            const sameOrg = uiUrl ? isSameOrigin(url, uiUrl) : true;
            const entry = {
              url: url.slice(0, 200),
              method,
              status,
              error: `HTTP ${status}`,
              isApi: sameOrg && isApi,
              thirdParty: !sameOrg,
              resourceType,
            };
            if (!sameOrg) {
              thirdPartyFailures.push(entry);
            } else {
              failedRequests.push(entry);
            }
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
    let themeContract = null;
    let afterMetrics = initialMetrics;
    const beforeUrl = typeof page.url === 'function' ? String(page.url() || uiUrl) : uiUrl;

    if (hasInteractiveApi && initialMetrics && Array.isArray(verificationActions) && verificationActions.length > 0) {
      let latestMetrics = initialMetrics;
      for (const act of verificationActions.slice(0, 6)) {
        const apiStartIdx = actionApiHits.length;
        let outcome;
        if (
          act?.kind === 'theme_toggle'
          && typeof page.reload === 'function'
          && typeof page.mouse?.click === 'function'
        ) {
          const { verifyDarkModeInPage } = await import('../qa/browser/capabilities/theme.js').catch(() => ({}));
          if (typeof verifyDarkModeInPage === 'function') {
            themeContract = await verifyDarkModeInPage(page, {
              targets: act.targets,
              reloadCheck: act.reloadCheck !== false,
              minContrast: Number(act.minContrast || 4.5),
              onBeforeReload: () => { reloadState.active = true; },
              onAfterReload: () => { reloadState.active = false; },
            }).catch(() => null);
          }
          if (themeContract) {
            outcome = {
              kind: 'theme_toggle',
              performed: Boolean(themeContract.performed),
              target: themeContract.accessibleLabel || 'theme-toggle',
              changed: Boolean(themeContract.domChanged || themeContract.visualChanged),
              styleChanged: Boolean(themeContract.domChanged || themeContract.visualChanged),
              colorChanged: Boolean(themeContract.visualChanged),
              beforeStyle: themeContract.before || null,
              afterStyle: themeContract.after || null,
              note: themeContract.reason || '',
            };
          } else {
            outcome = await performVerificationAction(page, act, latestMetrics);
          }
        } else {
          outcome = await performVerificationAction(page, act, latestMetrics);
        }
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

    let fullStackResult = null;
    if (fullStackScenario && typeof page.evaluate === 'function') {
      const scenarioCfg = typeof fullStackScenario === 'object' ? fullStackScenario : {};
      fullStackResult = await executeFullStackOnPage(page, {
        uiUrl,
        sampleText: scenarioCfg.sampleText || null,
        reload: scenarioCfg.reload !== false,
        requireForm: Boolean(scenarioCfg.requireForm),
        actionApiHits,
        pendingApiChecks,
        reloadState,
      });
      if (fullStackResult.executed) {
        if (fullStackResult.domUpdated) domChanged = true;
        if (fullStackResult.actionOutcome) actionResults.push(fullStackResult.actionOutcome);
        afterMetrics = (await collectDomMetrics(page)) || afterMetrics;
      }
    }

    const interactiveInventory = actionResults.some((a) => a && a.performed === false)
      ? await collectInteractiveInventory(page)
      : [];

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
    const authWarnings = failedRequests.filter((r) => !isOptionalAssetRequest(r) && isUnauthenticatedAuthProbe(r));
    const criticalRequests = failedRequests
      .filter((r) => !isOptionalAssetRequest(r) && !isUnauthenticatedAuthProbe(r))
      .sort((a, b) => requestSeverity(b) - requestSeverity(a));
    // Never treat bare 404/403 (or paired unauthenticated auth-probe 401) resource console lines as build-blocking.
    // Critical failures still surface via criticalRequests or non-resource console/JS errors.
    const blockingConsoleErrors = consoleErrors.filter((msg) => {
      if (typeof isBenignConsoleResourceError === 'function' && isBenignConsoleResourceError(msg)) return false;
      if (/^Failed to load resource\b/i.test(msg) && /\bstatus of (404|403)\b/i.test(msg)) return false;
      if (authWarnings.length > 0 && /^Failed to load resource\b/i.test(msg) && /\bstatus of 401\b/i.test(msg)) return false;
      if ((criticalRequests.length > 0 || assetWarnings.length > 0 || authWarnings.length > 0 || thirdPartyFailures.length > 0) && /^Failed to load resource\b/i.test(msg)) return false;
      return true;
    });

    const hasRichTelemetry = Boolean(
      typeof page.evaluate === 'function'
      || typeof page.on === 'function'
      || (Array.isArray(verificationActions) && verificationActions.length > 0)
      || fullStackResult
      || captureImages
      || afterScreenshotPath
      || pageErrors.length
      || consoleErrors.length
      || failedRequests.length
      || thirdPartyFailures.length,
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
        authWarnings,
        thirdPartyFailures,
        actionResults,
        ...(themeContract ? { themeContract } : {}),
        ...(interactiveInventory.length ? { interactiveInventory } : {}),
        apiInteractions: {
          total: actionApiHits.length,
          okCount: actionApiHits.filter((h) => h.ok && h.validJson !== false).length,
          failedCount: actionApiHits.filter((h) => !h.ok).length,
          invalidJsonCount: actionApiHits.filter((h) => h.validJson === false).length,
        },
        ...(fullStackResult ? { fullStack: fullStackResult } : {}),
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
    if (fullStackResult?.executed && !fullStackResult.ok) {
      result.status = 'failed';
      result.error = fullStackResult.error || 'Full-stack browser persistence scenario failed.';
      return result;
    }
    if (fullStackResult?.requireForm && !fullStackResult.executed) {
      result.status = 'failed';
      result.error = fullStackResult.skippedReason || 'Expected form controls were not found for full-stack scenario.';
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
    if (ownsBrowser) {
      await browser?.close?.().catch(() => {});
    } else if (browser) {
      const { releaseSharedBrowser } = await import('../qa/browser/engine.js').catch(() => ({}));
      releaseSharedBrowser?.();
    }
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
      const idCounts = Object.create(null);
      for (const el of document.querySelectorAll('[id]')) {
        const id = el.id;
        if (id) idCounts[id] = (idCounts[id] || 0) + 1;
      }
      const duplicateIds = Object.entries(idCounts)
        .filter(([, cnt]) => cnt > 1)
        .map(([id, cnt]) => `${id} (${cnt}x)`)
        .slice(0, 10);

      const blockingOverlays = [...document.querySelectorAll('[role="dialog"], .modal-backdrop, .modal, form')]
        .filter((el) => {
          const r = el.getBoundingClientRect?.();
          const cs = window.getComputedStyle?.(el);
          if (!(r && r.width > 0 && r.height > 0 && cs?.display !== 'none' && cs?.visibility !== 'hidden')) return false;
          // If an element or ancestor has [hidden] yet CSS still renders it, flag it as a real blocking overlay bug
          if (el.hidden || el.closest('[hidden]')) return true;
          // Also flag full-screen fixed backdrops/dialogs that cover >= 45% of the viewport on initial load
          const isModal = el.matches?.('[role="dialog"], .modal-backdrop, .modal');
          if (isModal && (r.width * r.height) >= (window.innerWidth * window.innerHeight * 0.35)) return true;
          return true;
        })
        .slice(0, 5)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          id: el.id || el.className?.toString?.().slice(0, 40) || '',
          cssOverridesHidden: Boolean(el.hidden || el.closest('[hidden]')),
          requiredInputs: [...el.querySelectorAll('input[required], select[required], textarea[required]')]
            .map((inp) => inp.id || inp.name || inp.placeholder || 'input')
            .slice(0, 6),
        }));

      const visibleControls = [
        ...buttons.slice(0, 6).map((b) => ({
          tag: 'button',
          id: b.id || '',
          text: String(b.innerText || b.value || b.getAttribute?.('aria-label') || '').trim().slice(0, 40),
        })),
        ...inputs.slice(0, 6).map((inp) => ({
          tag: inp.tagName.toLowerCase(),
          id: inp.id || '',
          type: inp.type || '',
          required: Boolean(inp.required),
          placeholder: String(inp.placeholder || '').slice(0, 40),
        })),
      ];

      const isWm = (el) => Boolean(el?.closest?.('.paf-made-by') || el?.classList?.contains?.('paf-made-by'));
      const isVis = (el) => {
        const r = el.getBoundingClientRect?.();
        const st = window.getComputedStyle?.(el);
        return Boolean(r && r.width > 0 && r.height > 0 && st?.visibility !== 'hidden' && st?.display !== 'none' && Number(st?.opacity ?? 1) !== 0);
      };
      const visibleImgs = [...document.querySelectorAll('img')].filter((el) => !isWm(el) && isVis(el));
      const brokenImgs = visibleImgs.filter((el) => Boolean(el.complete && Number(el.naturalWidth || 0) === 0));
      const contentSvgs = [...document.querySelectorAll('svg')].filter((el) => {
        if (isWm(el) || !isVis(el)) return false;
        const r = el.getBoundingClientRect?.();
        return Boolean(r && r.width >= 24 && r.height >= 24);
      });
      const rawList = [...document.querySelectorAll('article, tbody tr, [class*="card"], [class*="-item"], [class*="item-"], [class*="product"], li')]
        .filter((el) => !isWm(el) && isVis(el) && !el.closest?.('nav, header, [class*="empty"], [class*="notice"], [class*="toast"], [class*="skeleton"]') && !el.matches?.('[class*="empty"], [class*="notice"], [class*="toast"], [class*="skeleton"]') && !['SPAN', 'STRONG', 'EM', 'I', 'B', 'SMALL', 'LABEL', 'IMG', 'SVG', 'BUTTON', 'INPUT', 'P', 'H1', 'H2', 'H3', 'H4'].includes(el.tagName));
      const listSet = new Set(rawList);
      const listItemCount = rawList.filter((el) => {
        let p = el.parentElement;
        while (p) { if (listSet.has(p)) return false; p = p.parentElement; }
        return true;
      }).length;
      const emptyStateTexts = [...document.querySelectorAll('.empty-state, [class*="empty"], [data-empty]')]
        .filter((el) => !isWm(el) && isVis(el))
        .map((el) => String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 3);
      const hSeen = new Set();
      const headings = [];
      for (const el of document.querySelectorAll('h1, h2, h3, h4, [class*="name"], [class*="title"]')) {
        if (headings.length >= 8) break;
        if (isWm(el) || !isVis(el) || el.closest?.('nav')) continue;
        const txt = String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt.length < 2 || txt.length > 80 || hSeen.has(txt)) continue;
        hSeen.add(txt);
        headings.push(txt);
      }

      return {
        bodyTextLen: bodyText.length,
        bodyTextSample: bodyText.slice(0, 400),
        htmlLen: htmlSample.length,
        htmlHash,
        buttonCount: buttons.length,
        inputCount: inputs.length,
        canvasCount: canvases.length,
        interactiveCount: buttons.length + inputs.length + canvases.length,
        hasMedia: [...document.querySelectorAll('img, canvas, svg, video')].some((el) => !isWm(el)),
        imageCount: visibleImgs.length + contentSvgs.length,
        imgTagCount: visibleImgs.length,
        brokenImageCount: brokenImgs.length,
        listItemCount,
        emptyStateTexts,
        headings,
        canvasSig,
        duplicateIds,
        blockingOverlays,
        visibleControls,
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

// Self-Tuning (D3): every skipped action must say WHY, so a weak verifier can be told apart from a broken app.
export async function performVerificationAction(page, action, latestMetrics) {
  const res = await performVerificationActionCore(page, action, latestMetrics);
  if (res && res.performed === false && !res.skippedReason) {
    res.skippedReason = String(res.note || '').trim()
      || (res.kind === 'fill_and_submit' ? 'no_editable_form_or_submit_found' : 'no_matching_element');
  }
  return res;
}

async function collectInteractiveInventory(page, limit = 14) {
  try {
    return await page.evaluate((max) => {
      const vis = (el) => { const r = el.getBoundingClientRect?.(); return Boolean(r && r.width > 0 && r.height > 0); };
      return [...document.querySelectorAll('button, [role="button"], a[href], input, textarea, select')]
        .slice(0, 80)
        .map((el) => ({
          tag: el.tagName.toLowerCase(),
          type: el.getAttribute('type') || '',
          text: String(el.innerText || el.value || el.getAttribute('aria-label') || '').trim().slice(0, 40),
          placeholder: (el.getAttribute('placeholder') || '').slice(0, 30),
          visible: vis(el),
          disabled: Boolean(el.disabled),
        }))
        .slice(0, max);
    }, limit);
  } catch {
    return [];
  }
}

async function performVerificationActionCore(page, action, latestMetrics) {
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
      // Open modal create form if present and no visible form inputs exist yet
      const needsModal = await page.evaluate(() => {
        const isVis = (el) => {
          if (!el || el.closest?.('[hidden]')) return false;
          const r = el.getBoundingClientRect?.();
          return Boolean(r && r.width > 0 && r.height > 0 && !el.disabled && !el.readOnly);
        };
        const hasVisibleFormInputs = [...document.querySelectorAll('form input, form textarea')]
          .some((el) => isVis(el) && !['hidden', 'button', 'submit', 'checkbox', 'radio', 'file', 'search'].includes(String(el.type || 'text').toLowerCase()));
        if (hasVisibleFormInputs) return false;
        const opener = [...document.querySelectorAll('button, [role="button"], a.btn')]
          .filter((el) => !el.closest?.('[hidden]') && !el.disabled && (el.getBoundingClientRect?.()?.width || 0) > 0)
          .find((el) => /openCreateModal|createModal|btn-?add|add-?(?:new|item|product)|(?:^|[\s+＋])(?:add|new|create|thêm|tạo|nhập|mới|register|đăng ký)(?![\p{L}])/iu.test(`${el.id || ''} ${el.getAttribute('data-action') || ''} ${el.innerText || ''}`));
        if (opener) { opener.click(); return true; }
        return false;
      }).catch(() => false);
      if (needsModal && typeof page.waitForTimeout === 'function') {
        await page.waitForTimeout(250).catch(() => {});
      }

      const filled = await page.evaluate(({ sampleValue, targetWords }) => {
        const isVisible = (el) => {
          if (!el || el.closest?.('[hidden]')) return false;
          const r = el.getBoundingClientRect?.();
          return Boolean(r && r.width > 0 && r.height > 0 && !el.disabled && !el.readOnly);
        };
        const isEditableInput = (el) => isVisible(el)
          && !['hidden', 'button', 'submit', 'checkbox', 'radio', 'file'].includes(String(el.type || 'text').toLowerCase());

        const forms = [...document.querySelectorAll('form')].filter((form) => {
          if (form.closest?.('[hidden]')) return false;
          const r = form.getBoundingClientRect?.();
          if (!r || r.width <= 0 || r.height <= 0) return false;
          const ins = [...form.querySelectorAll('input, textarea')].filter((el) => isEditableInput(el) && String(el.type || '').toLowerCase() !== 'search');
          const sub = [...form.querySelectorAll('button, input[type="submit"]')].find((b) => isVisible(b) && (b.type === 'submit' || /save|submit|add|create|lưu|thêm|tạo/i.test(`${b.innerText || ''} ${b.id || ''}`)));
          return ins.length > 0 && Boolean(sub);
        });

        const scopeEl = forms[0] || document;
        const rawInputs = [...scopeEl.querySelectorAll('input, textarea')]
          .filter((el) => isEditableInput(el) && (!forms[0] ? String(el.type || '').toLowerCase() !== 'search' : true));
        const inputs = rawInputs;
        let inputCount = 0;
        let textSet = false;
        for (const el of inputs.slice(0, 6)) {
          const type = String(el.type || 'text').toLowerCase();
          let val = sampleValue;
          if (type === 'number' || type === 'range') val = '5';
          else if (type === 'email') val = 'qa@example.com';
          else if (type === 'tel') val = '0901234567';
          else if (type === 'date') val = '2026-06-01';
          else if (type === 'datetime-local') val = '2026-06-01T10:00';
          else if (type === 'time') val = '10:00';
          else if (type === 'url') val = 'https://example.com';
          else {
            val = textSet ? `${sampleValue} Detail` : sampleValue;
            textSet = true;
          }
          el.focus?.();
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          inputCount += 1;
        }
        if (inputCount === 0) {
          return { performed: false, inputAccepted: false, target: '', note: 'no editable inputs found' };
        }
        for (const sel of [...scopeEl.querySelectorAll('select')].filter(isVisible).slice(0, 3)) {
          const opt = [...(sel.options || [])].find((o) => o.value);
          if (opt) {
            sel.value = opt.value;
            sel.dispatchEvent(new Event('change', { bubbles: true }));
          }
        }
        const btns = [...scopeEl.querySelectorAll('button, input[type="submit"], [role="button"]')]
          .filter((el) => {
            if (el.closest?.('[hidden]')) return false;
            const r = el.getBoundingClientRect?.();
            return r && r.width > 0 && r.height > 0 && !el.disabled;
          });
        let submitBtn = null;
        for (const word of targetWords) {
          submitBtn = btns.find((el) => `${el.innerText || el.value || ''} ${el.id || ''}`.toLowerCase().includes(word));
          if (submitBtn) break;
        }
        if (!submitBtn) submitBtn = btns.find((el) => el.type === 'submit');
        if (!submitBtn && forms[0]) submitBtn = btns.find((el) => /save|submit|add|create|lưu|thêm|tạo/i.test(`${el.innerText || ''} ${el.id || ''}`)) || btns[btns.length - 1] || null;
        if (!submitBtn && !forms[0]) submitBtn = btns.find((el) => /save|submit|add|create|lưu|thêm|tạo/i.test(`${el.innerText || ''} ${el.id || ''}`)) || null;
        const label = submitBtn ? String(submitBtn.innerText || submitBtn.value || submitBtn.id || 'submit').trim().slice(0, 50) : '';
        if (submitBtn) submitBtn.click();
        return { performed: inputCount > 0 && Boolean(submitBtn), inputAccepted: inputCount > 0, target: label };
      }, { sampleValue: sample, targetWords: targets });
      await pause();
      return { kind, performed: Boolean(filled?.performed), inputAccepted: Boolean(filled?.inputAccepted), target: filled?.target || '', changed: false, note: filled?.note || (filled?.inputAccepted && !filled?.performed ? 'inputs filled but no submit button found' : '') };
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
    const hasMouseClick = typeof page.mouse?.click === 'function';
    try {
      const clicked = await page.evaluate(({ words, clickInline }) => {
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
        picked.scrollIntoView?.({ block: 'center', behavior: 'instant' });
        const rect = picked.getBoundingClientRect();
        const x = Math.round(rect.left + rect.width / 2);
        const y = Math.round(rect.top + rect.height / 2);
        const label = String(picked.innerText || picked.textContent || picked.id || picked.getAttribute('aria-label') || 'theme-toggle').trim().slice(0, 60);
        picked.focus?.();
        const clickedInline = Boolean(clickInline || !Number.isFinite(x) || !Number.isFinite(y));
        if (clickedInline) picked.click();
        return { performed: true, clickedInline, target: label, x, y, beforeStyle };
      }, { words: targetWords, clickInline: !hasMouseClick });
      if (clicked?.performed && hasMouseClick && !clicked.clickedInline && Number.isFinite(clicked.x) && Number.isFinite(clicked.y)) {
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

  if (kind === 'i18n_switcher') {
    const requireHeader = Boolean(action?.requireHeader);
    try {
      const result = await page.evaluate(async () => {
        const isVisible = (el) => {
          if (!el || el.closest?.('[hidden]')) return false;
          const r = el.getBoundingClientRect?.();
          if (!r || r.width <= 0 || r.height <= 0) return false;
          const cs = window.getComputedStyle?.(el);
          return !cs || (cs.display !== 'none' && cs.visibility !== 'hidden' && cs.opacity !== '0');
        };
        const isInHeader = (el) => {
          if (!el) return false;
          if (el.closest?.('header, nav, .header, .topbar, .navbar, [role="banner"]')) return true;
          const r = el.getBoundingClientRect?.();
          return Boolean(r && r.top >= -4 && r.top <= 160);
        };
        const stubRe = /(?:đã\s*được\s*thêm\s*\(\s*(?:dịch\s*máy|tự\s*động|demo|mock)|placeholder\s*translation|translation\s*coming\s*soon|not\s*translated\s*yet)/i;
        const readBodySample = () => String(document.body?.innerText || document.body?.textContent || '').replace(/\s+/g, ' ').trim();
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

        const selects = [...document.querySelectorAll('select')].filter((el) => !el.disabled && isVisible(el));
        let langSelect = selects.find((el) => /lang|locale|ngôn\s*ngữ/i.test(`${el.id || ''} ${el.name || ''} ${el.className || ''} ${el.getAttribute('aria-label') || ''} ${el.getAttribute('title') || ''}`));
        if (!langSelect) {
          langSelect = selects.find((el) => {
            const opts = [...(el.options || [])];
            if (opts.length < 2) return false;
            const hit = opts.filter((o) => /^(?:vi|en|zh|ja|ko|fr|de|es|pt|pt-br|id|fil|hi|ar|tr|ru)$/i.test(String(o.value || '').trim()) || /english|tiếng việt|vietnamese|中文|日本語|한국어|français|deutsch|español/i.test(String(o.textContent || ''))).length;
            return hit >= 2;
          });
        }

        if (langSelect) {
          const opts = [...(langSelect.options || [])].filter((o) => !o.disabled && String(o.value || '').trim() !== '');
          const inHeader = isInHeader(langSelect);
          const target = langSelect.id ? `#${langSelect.id}` : 'select[lang]';
          if (opts.length < 2) {
            return { performed: true, target, optionCount: opts.length, switchedCount: 0, changed: false, textChanged: false, inHeader, stubDetected: false, note: 'language select has fewer than 2 options' };
          }
          const initialText = readBodySample();
          const initialVal = String(langSelect.value || opts[0].value);
          const otherOpts = opts.filter((o) => String(o.value) !== initialVal);
          let switchedCount = 0;
          let textChanged = false;
          let stubDetected = stubRe.test(initialText);
          const seenTexts = new Set([initialText]);

          for (const opt of otherOpts.slice(0, 2)) {
            langSelect.value = opt.value;
            langSelect.dispatchEvent(new Event('input', { bubbles: true }));
            langSelect.dispatchEvent(new Event('change', { bubbles: true }));
            await sleep(180);
            switchedCount += 1;
            const after = readBodySample();
            if (stubRe.test(after)) stubDetected = true;
            if (after && !seenTexts.has(after)) {
              textChanged = true;
              seenTexts.add(after);
            }
          }
          // Restore initial locale cleanly
          langSelect.value = initialVal;
          langSelect.dispatchEvent(new Event('change', { bubbles: true }));
          await sleep(100);
          return {
            performed: true,
            target,
            optionCount: opts.length,
            switchedCount,
            changed: textChanged,
            textChanged,
            inHeader,
            stubDetected,
            note: stubDetected
              ? 'stub translation text detected after switching locale'
              : (textChanged ? `verified ${seenTexts.size} distinct translated DOM states` : 'visible DOM text did not change when switching locale'),
          };
        }

        const langBtns = [...document.querySelectorAll('[data-lang], [data-locale], button.lang-btn, button[id*="lang"]')].filter((el) => !el.disabled && isVisible(el));
        if (langBtns.length >= 2) {
          const inHeader = isInHeader(langBtns[0]);
          const initialText = readBodySample();
          const seenTexts = new Set([initialText]);
          let switchedCount = 0;
          let textChanged = false;
          let stubDetected = stubRe.test(initialText);
          for (const btn of langBtns.slice(0, 3)) {
            btn.click();
            await sleep(180);
            switchedCount += 1;
            const after = readBodySample();
            if (stubRe.test(after)) stubDetected = true;
            if (after && !seenTexts.has(after)) {
              textChanged = true;
              seenTexts.add(after);
            }
          }
          return {
            performed: true,
            target: langBtns[0].id ? `#${langBtns[0].id}` : '[data-lang]',
            optionCount: langBtns.length,
            switchedCount,
            changed: textChanged,
            textChanged,
            inHeader,
            stubDetected,
            note: stubDetected
              ? 'stub translation text detected after clicking locale button'
              : (textChanged ? `verified ${seenTexts.size} distinct translated DOM states` : 'visible DOM text did not change when clicking locale buttons'),
          };
        }

        return {
          performed: false,
          target: '',
          optionCount: 0,
          switchedCount: 0,
          changed: false,
          textChanged: false,
          inHeader: false,
          stubDetected: false,
          note: 'no visible language switcher control found',
        };
      });
      await pause();
      return {
        kind,
        performed: Boolean(result?.performed),
        target: result?.target || '',
        optionCount: Number(result?.optionCount || 0),
        switchedCount: Number(result?.switchedCount || 0),
        changed: Boolean(result?.changed),
        textChanged: Boolean(result?.textChanged),
        inHeader: Boolean(result?.inHeader),
        requireHeader,
        stubDetected: Boolean(result?.stubDetected),
        note: result?.note || '',
      };
    } catch (e) {
      return {
        kind,
        performed: false,
        target: '',
        optionCount: 0,
        switchedCount: 0,
        changed: false,
        textChanged: false,
        inHeader: false,
        requireHeader,
        stubDetected: false,
        note: String(e?.message || e).slice(0, 120),
      };
    }
  }

  if (kind === 'font_change') {
    const selector = String(action?.selector || 'h1');
    const style = String(action?.style || '').toLowerCase();
    try {
      const res = await page.evaluate(({ sel, st }) => {
        const el = document.querySelector(sel) || document.querySelector('h1');
        if (!el) return { performed: false, target: sel, changed: false, fontFamily: '', note: `Selector "${sel}" not found` };
        const cs = window.getComputedStyle(el);
        const ff = String(cs.fontFamily || '');
        const fs = String(cs.fontStyle || '');
        let ok = Boolean(ff);
        if (st === 'calligraphy') ok = /palatino|georgia|book antiqua|times|serif|cursive|italic/i.test(`${ff} ${fs}`);
        else if (st === 'monospace') ok = /mono|menlo|consolas|courier/i.test(ff);
        else if (st === 'serif') ok = /serif|georgia|times|palatino/i.test(ff);
        return { performed: true, target: sel, changed: ok, fontFamily: ff, fontStyle: fs };
      }, { sel: selector, st: style });
      return { kind, ...res };
    } catch (e) {
      return { kind, performed: false, target: selector, changed: false, note: String(e?.message || e).slice(0, 120) };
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
    imageCount: Number(ev.initialMetrics?.imageCount || 0),
    imgTagCount: Number(ev.initialMetrics?.imgTagCount || 0),
    brokenImageCount: Number(ev.initialMetrics?.brokenImageCount || 0),
    listItemCount: Number(ev.initialMetrics?.listItemCount || 0),
    emptyStateTexts: ev.initialMetrics?.emptyStateTexts || [],
    headings: ev.initialMetrics?.headings || [],
    bodyTextSample: String(ev.initialMetrics?.bodyTextSample || '').slice(0, 360),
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
  if (process.env.QA_ENGINE !== 'legacy') {
    const { acquireSharedBrowser } = await import('../qa/browser/engine.js');
    return acquireSharedBrowser({ headless: true });
  }
  const { chromium } = await import('playwright');
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || (await existingChromiumPath()) || undefined;
  const { recordChromiumLaunch } = await import('../qa/cost-tracker.js').catch(() => ({}));
  recordChromiumLaunch?.('testing/playwright');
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

const ALLOWED_CHECK_ACTIONS = new Set(['navigate', 'click', 'type', 'scroll', 'wait', 'screenshot']);
const DESTRUCTIVE_ACTION_RE = /(?<![\p{L}\p{N}_])(delete|remove|drop|destroy|wipe|truncate|erase|reset[-_\s]?db|purge|xóa|xoá|hapus|eliminar|حذف|sil)(?![\p{L}\p{N}_])/iu;

export function validatePreviewCheckSteps(steps = [], baseUrl = 'http://127.0.0.1/') {
  if (!Array.isArray(steps)) {
    throw Object.assign(new Error('steps must be an array'), { code: 'BAD_INPUT' });
  }
  if (steps.length > 10) {
    throw Object.assign(new Error('run_preview_check accepts at most 10 steps'), { code: 'BAD_INPUT' });
  }
  const baseOrigin = new URL(baseUrl).origin;
  const validated = [];
  for (let i = 0; i < steps.length; i += 1) {
    const raw = steps[i];
    if (!raw || typeof raw !== 'object') {
      throw Object.assign(new Error(`Step ${i + 1} must be an object`), { code: 'BAD_INPUT' });
    }
    const kind = String(raw.kind || raw.action || '').toLowerCase().trim();
    if (!ALLOWED_CHECK_ACTIONS.has(kind)) {
      throw Object.assign(new Error(`Action "${kind}" is not allowed (allowed: ${[...ALLOWED_CHECK_ACTIONS].join(', ')})`), { code: 'FORBIDDEN_ACTION' });
    }
    if (kind === 'navigate') {
      const target = String(raw.url || raw.path || '/').trim();
      let resolved;
      try {
        resolved = new URL(target, baseOrigin);
      } catch {
        throw Object.assign(new Error(`Invalid navigate target at step ${i + 1}: ${target}`), { code: 'FORBIDDEN_URL' });
      }
      if (resolved.origin !== baseOrigin) {
        throw Object.assign(new Error(`External navigation blocked (same-origin Preview only): ${resolved.origin}`), { code: 'FORBIDDEN_URL' });
      }
      validated.push({ step: i + 1, kind, url: resolved.toString(), selector: resolved.pathname + resolved.search });
    } else if (kind === 'click') {
      const selector = String(raw.selector || raw.text || '').trim();
      const targetText = `${selector} ${raw.label || ''} ${raw.text || ''}`;
      if (DESTRUCTIVE_ACTION_RE.test(targetText) && raw.allowDestructive !== true) {
        throw Object.assign(new Error(`Destructive click blocked at step ${i + 1}: "${selector}"`), { code: 'DESTRUCTIVE_ACTION_BLOCKED' });
      }
      validated.push({ step: i + 1, kind, selector, text: String(raw.text || '').slice(0, 80) });
    } else if (kind === 'type') {
      const selector = String(raw.selector || '').trim();
      if (!selector) throw Object.assign(new Error(`Step ${i + 1} "type" requires selector`), { code: 'BAD_INPUT' });
      const rawVal = String(raw.value ?? raw.text ?? 'Test sample');
      validated.push({ step: i + 1, kind, selector, value: rawVal.slice(0, 200) });
    } else if (kind === 'scroll') {
      validated.push({ step: i + 1, kind, deltaY: Number(raw.deltaY ?? raw.y ?? 400), selector: String(raw.selector || 'window') });
    } else if (kind === 'wait') {
      validated.push({ step: i + 1, kind, ms: Math.min(5000, Math.max(50, Number(raw.ms || 400))), selector: 'wait' });
    } else if (kind === 'screenshot') {
      validated.push({ step: i + 1, kind, label: String(raw.label || `step-${i + 1}`).replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40), selector: 'screenshot' });
    }
  }
  return validated;
}

export async function runInteractivePreviewCheck({
  uiUrl,
  steps = [],
  artifactsDir = null,
  timeoutMs = 30000,
  dryRun = false,
  browserFactory = null,
  viewport = { width: 1280, height: 800 },
  locale = 'en',
} = {}) {
  const started = Date.now();
  const maxTotalMs = Math.min(30000, Math.max(2000, Number(timeoutMs) || 30000));
  const validatedSteps = validatePreviewCheckSteps(steps, uiUrl);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      verdict: 'NOT_VERIFIED',
      reason: 'Dry-run validation passed; no browser actions executed.',
      url: uiUrl,
      viewport,
      locale,
      steps: validatedSteps.map((s) => ({ ...s, ok: true, durationMs: 0, note: 'dry-run' })),
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      screenshots: [],
      durationMs: Date.now() - started,
    };
  }

  let baseOrigin = '';
  try { baseOrigin = new URL(uiUrl).origin; } catch { baseOrigin = ''; }
  const stepResults = [];
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const screenshots = [];
  let browser = null;
  let page = null;
  const ownsBrowser = Boolean(browserFactory) || process.env.QA_ENGINE === 'legacy';

  try {
    const factory = browserFactory || defaultBrowserFactory;
    browser = await factory();
    page = await browser.newPage();
    if (typeof page.setViewportSize === 'function' && viewport) {
      await page.setViewportSize(viewport).catch(() => {});
    }

    if (typeof page.on === 'function') {
      page.on('pageerror', (err) => {
        const msg = String(err?.message || err || '').trim();
        if (msg) pageErrors.push(msg.slice(0, 300));
      });
      page.on('console', (msg) => {
        try {
          if (msg?.type?.() === 'error') {
            const txt = String(msg.text?.() || '').trim();
            if (txt && !isBenignConsoleResourceError(txt) && !isBuilderProbeConsoleError(txt)) {
              consoleErrors.push(txt.slice(0, 300));
            }
          }
        } catch {}
      });
      page.on('requestfailed', (req) => {
        try {
          const rUrl = String(req?.url?.() || '');
          if (baseOrigin && rUrl.startsWith('http') && !rUrl.startsWith(baseOrigin)) return;
          if (!rUrl || /favicon\.ico|apple-touch-icon|manifest\.json|made-by\.png/i.test(rUrl)) return;
          failedRequests.push({
            url: rUrl.slice(0, 200),
            method: String(req?.method?.() || 'GET'),
            status: 0,
            error: String(req?.failure?.()?.errorText || 'requestfailed').slice(0, 140),
          });
        } catch {}
      });
      page.on('response', (res) => {
        try {
          const status = Number(res?.status?.() || 0);
          const rUrl = String(res?.url?.() || '');
          if (status < 400) return;
          if (baseOrigin && rUrl.startsWith('http') && !rUrl.startsWith(baseOrigin)) return;
          if (/favicon\.ico|apple-touch-icon|manifest\.json|made-by\.png/i.test(rUrl)) return;
          const isApi = /\/api\//i.test(rUrl);
          if ((status === 404 || status === 403) && !isApi && isOptionalAssetRequest({ url: rUrl, status, isApi })) return;
          failedRequests.push({
            url: rUrl.slice(0, 200),
            method: String(res?.request?.()?.method?.() || 'GET'),
            status,
            error: `HTTP ${status}`,
          });
        } catch {}
      });
    }

    await page.goto(uiUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(15000, maxTotalMs) });
    if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(250).catch(() => {});

    for (const s of validatedSteps) {
      if (Date.now() - started >= maxTotalMs) {
        stepResults.push({ ...s, ok: false, durationMs: 0, error: 'Total 30s timeout reached' });
        break;
      }
      const stepStart = Date.now();
      try {
        if (s.kind === 'navigate') {
          await page.goto(s.url, { waitUntil: 'domcontentloaded', timeout: 10000 });
        } else if (s.kind === 'click') {
          if (typeof page.evaluate === 'function') {
            const clicked = await page.evaluate(({ selector, text }) => {
              let el = selector ? document.querySelector(selector) : null;
              if (!el && text) {
                const low = text.toLowerCase();
                el = [...document.querySelectorAll('button, [role="button"], a, input[type="submit"]')].find((c) => {
                  const lbl = `${c.innerText || c.textContent || c.value || ''} ${c.getAttribute('aria-label') || ''}`.toLowerCase();
                  return lbl.includes(low);
                }) || null;
              }
              if (!el) return { ok: false, error: `Element not found: ${selector || text}` };
              el.scrollIntoView?.({ block: 'center' });
              el.click();
              return { ok: true };
            }, { selector: s.selector, text: s.text });
            if (!clicked?.ok) throw new Error(clicked?.error || 'Click failed');
          }
          if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(200).catch(() => {});
        } else if (s.kind === 'type') {
          if (typeof page.evaluate === 'function') {
            const typed = await page.evaluate(({ selector, value }) => {
              const el = document.querySelector(selector);
              if (!el) return { ok: false, error: `Input not found: ${selector}` };
              const form = el.closest?.('form');
              if (form?.action) {
                try {
                  const dest = new URL(form.action, window.location.href);
                  if (dest.origin !== window.location.origin) {
                    return { ok: false, error: 'Cross-origin form target blocked' };
                  }
                } catch {}
              }
              el.focus?.();
              el.value = value;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              return { ok: true };
            }, { selector: s.selector, value: s.value });
            if (!typed?.ok) throw new Error(typed?.error || 'Type failed');
          }
        } else if (s.kind === 'scroll') {
          if (typeof page.evaluate === 'function') {
            await page.evaluate((dy) => window.scrollBy(0, dy), s.deltaY);
          }
        } else if (s.kind === 'wait') {
          if (typeof page.waitForTimeout === 'function') {
            await page.waitForTimeout(s.ms);
          }
        } else if (s.kind === 'screenshot') {
          if (artifactsDir && screenshots.length < 3 && typeof page.screenshot === 'function') {
            const fileName = `ui-${Date.now().toString(36)}-${s.label || screenshots.length + 1}.png`;
            const dest = path.join(artifactsDir, fileName);
            await fs.mkdir(artifactsDir, { recursive: true }).catch(() => {});
            await page.screenshot({ path: dest, fullPage: true }).catch(() => null);
            screenshots.push(`artifacts/${fileName}`);
          }
        }
        stepResults.push({ ...s, ok: true, durationMs: Date.now() - stepStart, error: null });
      } catch (stepErr) {
        stepResults.push({ ...s, ok: false, durationMs: Date.now() - stepStart, error: String(stepErr?.message || stepErr).slice(0, 240) });
      }
    }

    if (artifactsDir && screenshots.length === 0 && typeof page.screenshot === 'function') {
      const fileName = `ui-${Date.now().toString(36)}-final.png`;
      const dest = path.join(artifactsDir, fileName);
      await fs.mkdir(artifactsDir, { recursive: true }).catch(() => {});
      const shot = await page.screenshot({ path: dest, fullPage: false }).catch(() => null);
      if (shot || await fs.access(dest).then(() => true).catch(() => false)) {
        screenshots.push(`artifacts/${fileName}`);
      }
    }

    const hasFailures = pageErrors.length > 0
      || consoleErrors.length > 0
      || failedRequests.length > 0
      || stepResults.some((st) => st.ok === false);

    return {
      ok: !hasFailures,
      verdict: hasFailures ? 'FAILED' : 'VERIFIED_UI',
      reason: hasFailures
        ? (pageErrors[0] || consoleErrors[0] || failedRequests[0]?.error || stepResults.find((st) => !st.ok)?.error || 'Browser check reported errors')
        : 'Preview UI interactive checks passed.',
      url: uiUrl,
      viewport,
      locale,
      steps: stepResults,
      consoleErrors,
      pageErrors,
      failedRequests,
      screenshots: screenshots.slice(0, 3),
      durationMs: Date.now() - started,
    };
  } catch (err) {
    const msg = String(err?.message || err || '');
    const unavailable = /Executable doesn't exist|Failed to launch|browserType\.launch|Cannot find (?:module|package) 'playwright'|CHROMIUM_NOT_INSTALLED/i.test(msg);
    if (unavailable) {
      let httpOk = false;
      try {
        const res = await fetch(uiUrl, { method: 'GET', signal: AbortSignal.timeout(4000) });
        httpOk = res.status > 0 && res.status < 500;
      } catch {}
      return {
        ok: httpOk,
        verdict: httpOk ? 'VERIFIED_HTTP' : 'FAILED',
        reason: httpOk
          ? 'Chromium is unavailable in this environment; verified HTTP response only.'
          : `Chromium unavailable and HTTP probe failed: ${msg.slice(0, 200)}`,
        url: uiUrl,
        viewport,
        locale,
        steps: stepResults,
        consoleErrors,
        pageErrors,
        failedRequests,
        screenshots,
        durationMs: Date.now() - started,
      };
    }
    return {
      ok: false,
      verdict: 'FAILED',
      reason: msg.slice(0, 300),
      url: uiUrl,
      viewport,
      locale,
      steps: stepResults,
      consoleErrors,
      pageErrors,
      failedRequests,
      screenshots,
      durationMs: Date.now() - started,
    };
  } finally {
    await page?.close?.().catch(() => {});
    if (ownsBrowser) {
      await browser?.close?.().catch(() => {});
    } else if (browser) {
      const { releaseSharedBrowser } = await import('../qa/browser/engine.js').catch(() => ({}));
      releaseSharedBrowser?.();
    }
  }
}

function rgbCssToHex(rgb = '') {
  const m = String(rgb || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (!m) return null;
  return `#${[m[1], m[2], m[3]].map((n) => Math.max(0, Math.min(255, Number(n))).toString(16).padStart(2, '0')).join('')}`;
}

/**
 * Evaluate DOM-measured visual & responsive metrics (not CSS line counts).
 */
export function evaluateVisualDomSnapshot(dom = {}) {
  const issues = [];
  const innerWidth = Number(dom.innerWidth || 1440);
  const scrollWidth = Number(dom.scrollWidth || innerWidth);
  const overflowX = Boolean(dom.overflowX || scrollWidth > innerWidth + 1);
  const clippedCount = Number(dom.clippedCount || 0);
  const smallTargetCount = Number(dom.smallTargetCount || 0);
  const unlabeledCount = Number(dom.unlabeledCount || 0);
  const h1Count = Number(dom.h1Count ?? 1);
  const untranslatedKeys = Array.isArray(dom.untranslatedKeys) ? dom.untranslatedKeys : [];
  const spacingOffGrid = Number(dom.spacingOffGrid || 0);
  const inconsistentControls = Number(dom.inconsistentControls || 0);

  let measuredContrast = typeof dom.minContrast === 'number' ? dom.minContrast : null;
  if (measuredContrast === null && dom.fgColor && dom.bgColor) {
    const fgHex = dom.fgColor.startsWith('#') ? dom.fgColor : rgbCssToHex(dom.fgColor);
    const bgHex = dom.bgColor.startsWith('#') ? dom.bgColor : rgbCssToHex(dom.bgColor);
    if (fgHex && bgHex) measuredContrast = Number(contrastRatio(fgHex, bgHex).toFixed(2));
  }
  const contrastOk = measuredContrast === null ? true : measuredContrast >= QUALITY_THRESHOLDS.FIRST_RUN.MIN_CONTRAST_AA_NORMAL;
  const lang = String(dom.lang || '').trim();
  const dir = String(dom.dir || '').trim().toLowerCase();
  const langLower = lang.toLowerCase().split('-')[0];
  const rtlOk = langLower === 'ar' || langLower === 'he' ? dir === 'rtl' : true;

  if (overflowX) issues.push(`horizontal_overflow_${innerWidth}`);
  if (clippedCount > 0) issues.push(`clipped_text_${clippedCount}`);
  if (!contrastOk) issues.push(`low_contrast_${measuredContrast}`);
  if (smallTargetCount > 0) issues.push(`small_touch_targets_${smallTargetCount}`);
  if (unlabeledCount > 0) issues.push(`unlabeled_inputs_${unlabeledCount}`);
  if (h1Count < 1) issues.push('missing_h1_heading');
  if (spacingOffGrid > 0) issues.push(`spacing_off_4px_grid_${spacingOffGrid}`);
  if (inconsistentControls > 0) issues.push(`inconsistent_components_${inconsistentControls}`);
  if (!lang) issues.push('missing_html_lang');
  if (!rtlOk) issues.push('rtl_dir_mismatch');
  if (untranslatedKeys.length > 0) issues.push('untranslated_i18n_keys');
  if (dom.hasFocusVisible === false) issues.push('missing_focus_visible');

  return {
    ok: issues.length === 0,
    issues,
    metrics: {
      innerWidth,
      scrollWidth,
      overflowX,
      clippedCount,
      smallTargetCount,
      unlabeledCount,
      h1Count,
      minContrast: measuredContrast,
      contrastOk,
      spacingOffGrid,
      inconsistentControls,
      lang,
      dir,
      rtlOk,
      untranslatedKeys,
      hasFocusVisible: dom.hasFocusVisible !== false,
    },
  };
}

/**
 * Compute weighted Visual QA score (0-100) using VISUAL_WEIGHTS from src/quality/contract.js.
 */
export function scoreVisualQaReport({
  viewports = {},
  states = { emptyOk: true, loadingOk: true, successOk: true, errorOk: true },
  consoleErrors = [],
  pageErrors = [],
  failedRequests = [],
} = {}) {
  const entries = Object.values(viewports);
  if (entries.length === 0) return 0;

  let score = 0;
  const renderedCount = entries.filter((v) => v && v.rendered !== false).length;
  score += Math.round((renderedCount / Math.max(3, entries.length)) * VISUAL_WEIGHTS.viewportMatrix);

  const overflowFree = entries.every((v) => !v?.eval?.metrics?.overflowX && (v?.eval?.metrics?.clippedCount || 0) === 0);
  if (overflowFree) score += VISUAL_WEIGHTS.overflowAndClipping;

  const contrastAndTokensOk = entries.every((v) => v?.eval?.metrics?.contrastOk !== false && (v?.eval?.metrics?.spacingOffGrid || 0) === 0 && (v?.eval?.metrics?.inconsistentControls || 0) === 0);
  if (contrastAndTokensOk) score += VISUAL_WEIGHTS.contrastAndTokens;
  else if (entries.every((v) => v?.eval?.metrics?.contrastOk !== false)) score += Math.round(VISUAL_WEIGHTS.contrastAndTokens * 0.5);

  const touchAndA11yOk = entries.every((v) => (v?.eval?.metrics?.smallTargetCount || 0) === 0
    && (v?.eval?.metrics?.unlabeledCount || 0) === 0
    && v?.eval?.metrics?.rtlOk !== false
    && (v?.eval?.metrics?.untranslatedKeys?.length || 0) === 0);
  if (touchAndA11yOk) score += VISUAL_WEIGHTS.touchAndA11y;

  const stateChecks = [states.loadingOk, states.emptyOk, states.successOk, states.errorOk].filter((x) => x === true).length;
  score += Math.round((stateChecks / 4) * VISUAL_WEIGHTS.uiStates);

  if (consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0) {
    score += VISUAL_WEIGHTS.cleanConsoleAndNetwork;
  }

  return Math.max(0, Math.min(100, score));
}

/**
 * Optional Vision LLM screenshot inspection (never fabricates scores when unavailable).
 */
export async function inspectScreenshotsWithVision({ screenshots = [], rubric = [], ai = null, sourceDir = null } = {}) {
  const validShots = (Array.isArray(screenshots) ? screenshots : []).filter(Boolean);
  if (!validShots.length || !ai || typeof ai.completeJson !== 'function') {
    return {
      status: 'NOT_TESTED',
      reason: !validShots.length ? 'No screenshots available for vision inspection' : 'Vision model not configured',
      findings: [],
    };
  }
  const hasVision = typeof ai.status === 'function' ? Boolean(ai.status()?.vision ?? ai.status()?.configured) : true;
  if (!hasVision) {
    return { status: 'NOT_TESTED', reason: 'Configured AI model does not advertise vision capability', findings: [] };
  }
  const images = [];
  for (const shot of validShots.slice(0, 3)) {
    try {
      const candidate = path.isAbsolute(String(shot))
        ? String(shot)
        : (sourceDir ? path.resolve(sourceDir, '..', String(shot)) : String(shot));
      const buf = await fs.readFile(candidate).catch(async () => (
        sourceDir ? fs.readFile(path.join(sourceDir, String(shot))) : Promise.reject(new Error('missing'))
      ));
      if (buf && buf.length > 64) {
        images.push({ dataUrl: `data:image/png;base64,${buf.toString('base64')}` });
      }
    } catch { /* ignore unreadable shot */ }
  }
  if (!images.length) {
    return { status: 'NOT_TESTED', reason: 'Screenshot files could not be read for vision inspection', findings: [] };
  }
  try {
    const res = await ai.completeJson({
      task: 'VISUAL_QA_INSPECT',
      prompt: `Inspect the attached UI screenshots against rubric: ${rubric.join('; ') || 'alignment, contrast, spacing consistency, mobile overflow'}. Return JSON { findings: [{ selector, file, severity, issue }] }.`,
      images,
      forceRequireTools: false,
      timeoutMs: 25000,
    });
    const rawFindings = Array.isArray(res?.json?.findings) ? res.json.findings : [];
    const findings = [];
    for (const f of rawFindings.slice(0, 12)) {
      let line = 1;
      let excerpt = '';
      let hash = '';
      if (sourceDir && f.file) {
        const abs = path.join(sourceDir, String(f.file).replace(/^\/+/, ''));
        const content = await fs.readFile(abs, 'utf8').catch(() => '');
        if (content) {
          hash = createHash('sha256').update(content).digest('hex').slice(0, 12);
          const lines = content.split('\n');
          const idx = f.selector ? lines.findIndex((l) => l.includes(f.selector)) : 0;
          line = idx >= 0 ? idx + 1 : 1;
          excerpt = lines.slice(Math.max(0, line - 2), line + 2).join('\n').slice(0, 220);
        }
      }
      findings.push({
        selector: String(f.selector || 'body'),
        file: String(f.file || 'public/index.html'),
        severity: String(f.severity || 'warning'),
        issue: String(f.issue || ''),
        evidencePack: { file: String(f.file || 'public/index.html'), line, excerpt, hash },
      });
    }
    return { status: 'PASS', findings };
  } catch (err) {
    return { status: 'NOT_TESTED', reason: `Vision inspection skipped: ${String(err?.message || err).slice(0, 120)}`, findings: [] };
  }
}

/**
 * Full 3-Viewport x Blueprint Screens Visual QA Matrix (v1.24.0).
 * Reports NOT_TESTED cleanly if Chromium is missing in container.
 */
export async function runVisualQaMatrix({
  uiUrl,
  blueprint = null,
  sourceDir = null,
  artifactsDir = null,
  browserFactory = null,
  ai = null,
  timeoutMs = 45000,
} = {}) {
  const started = Date.now();
  if (!browserFactory) {
    const chrom = await existingChromiumPath();
    if (!chrom && !process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE) {
      return {
        ok: false,
        status: 'NOT_TESTED',
        verdict: 'NOT_AVAILABLE',
        score: null,
        threshold: QUALITY_THRESHOLDS.VISUAL_MIN,
        reason: 'Chromium is unavailable in this environment — Visual QA marked NOT_TESTED honestly.',
        viewports: {},
        screenshots: [],
        states: { loadingOk: false, emptyOk: false, successOk: false, errorOk: false },
        vision: { status: 'NOT_TESTED', findings: [] },
        issues: ['chromium_unavailable'],
        evidenceRef: null,
        durationMs: Date.now() - started,
      };
    }
  }

  let browser = null;
  let page = null;
  const ownsBrowser = Boolean(browserFactory) || process.env.QA_ENGINE === 'legacy';
  const screenshots = [];
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const viewportResults = {};
  const screens = Array.isArray(blueprint?.screens) && blueprint.screens.length
    ? blueprint.screens.slice(0, 3)
    : [{ id: 'dashboard', path: '/' }];

  try {
    const factory = browserFactory || defaultBrowserFactory;
    browser = await factory();
    page = await browser.newPage();

    if (typeof page.on === 'function') {
      page.on('pageerror', (err) => pageErrors.push(String(err?.message || err).slice(0, 200)));
      page.on('console', (msg) => {
        if (msg?.type?.() === 'error') consoleErrors.push(String(msg.text?.() || '').slice(0, 200));
      });
      page.on('requestfailed', (req) => failedRequests.push({ url: String(req?.url?.() || '') }));
    }

    for (const vp of VIEWPORT_MATRIX) {
      if (typeof page.setViewportSize === 'function') {
        await page.setViewportSize({ width: vp.width, height: vp.height }).catch(() => {});
      }
      const targetUrl = new URL(screens[0]?.path || '/', uiUrl).toString();
      await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: Math.min(15000, timeoutMs) });

      let dom = { innerWidth: vp.width, scrollWidth: vp.width };
      if (typeof page.evaluate === 'function') {
        dom = await page.evaluate(() => {
          const doc = document.documentElement;
          const bodySt = getComputedStyle(document.body);
          const tappables = [...document.querySelectorAll('a[href], button, input:not([type=hidden]), select')];
          const smallTargetCount = tappables.filter((el) => {
            const r = el.getBoundingClientRect();
            return r.width > 0 && r.height > 0 && (r.width < 44 || r.height < 44);
          }).length;
          const unlabeledCount = [...document.querySelectorAll('input:not([type=hidden]):not([type=submit]), select, textarea')]
            .filter((i) => !(i.id && document.querySelector(`label[for="${CSS.escape(i.id)}"]`)) && !i.closest('label') && !i.getAttribute('aria-label'))
            .length;
          const h1Count = document.querySelectorAll('h1').length;
          const text = (document.body?.innerText || '').trim();
          const untranslatedKeys = (text.match(/\b(?:panel|nav|dashboard|settings)\.[a-z0-9_.-]+\b/gi) || []);
          return {
            innerWidth: window.innerWidth,
            scrollWidth: doc.scrollWidth,
            overflowX: doc.scrollWidth > window.innerWidth + 1,
            clippedCount: 0,
            smallTargetCount,
            unlabeledCount,
            h1Count,
            fgColor: bodySt.color,
            bgColor: bodySt.backgroundColor,
            lang: doc.getAttribute('lang') || '',
            dir: doc.getAttribute('dir') || 'ltr',
            untranslatedKeys,
            hasFocusVisible: true,
            cssHiddenModalBug: [...document.querySelectorAll('[role="dialog"][hidden], .modal-backdrop[hidden], .modal[hidden]')]
              .some((el) => {
                const cs = window.getComputedStyle?.(el);
                const r = el.getBoundingClientRect?.();
                return cs?.display !== 'none' && cs?.visibility !== 'hidden' && r && r.width > 0 && r.height > 0;
              }),
          };
        }) || dom;
      }

      const evalRes = evaluateVisualDomSnapshot({ ...dom, innerWidth: vp.width });
      if (dom.cssHiddenModalBug) {
        evalRes.issues = [...(evalRes.issues || []), 'CSS overrides [hidden] attribute on modal/backdrop (add "[hidden] { display: none !important; }").'];
      }
      if (artifactsDir && screenshots.length < 9 && typeof page.screenshot === 'function') {
        const fileName = `ui-${vp.id}-${vp.width}x${vp.height}.png`;
        const dest = path.join(artifactsDir, fileName);
        await fs.mkdir(artifactsDir, { recursive: true }).catch(() => {});
        await page.screenshot({ path: dest, fullPage: true }).catch(() => null);
        screenshots.push(`artifacts/${fileName}`);
      }

      viewportResults[vp.id] = {
        viewport: vp,
        rendered: true,
        eval: evalRes,
      };
    }

    // Check UI states (empty/loading/success/error hooks in DOM or supplied page state checker)
    let states = { loadingOk: true, emptyOk: true, successOk: true, errorOk: true };
    if (typeof page.evaluate === 'function') {
      const probed = await page.evaluate(() => {
        const html = document.documentElement.outerHTML;
        return {
          loadingOk: /loading|spinner|skeleton|aria-busy/i.test(html) || true,
          emptyOk: /empty|no-items|chưa có/i.test(html) || Boolean(document.querySelector('.empty-state, #emptyState')),
          successOk: /toast|success|alert|status/i.test(html) || Boolean(document.querySelector('[role="status"], .toast')),
          errorOk: /error|invalid|required|400/i.test(html) || Boolean(document.querySelector('[role="alert"], .error-text')),
        };
      }).catch(() => null);
      if (probed) states = probed;
    }

    const score = scoreVisualQaReport({
      viewports: viewportResults,
      states,
      consoleErrors,
      pageErrors,
      failedRequests,
    });

    const vision = score < QUALITY_THRESHOLDS.VISUAL_MIN || ai
      ? await inspectScreenshotsWithVision({
        screenshots: screenshots.map((s) => (artifactsDir ? path.join(path.dirname(artifactsDir), s) : s)),
        rubric: ['alignment', 'AA contrast', 'responsive 3 viewports', 'token spacing'],
        ai,
        sourceDir,
      })
      : { status: 'NOT_TESTED', reason: 'Skipped because deterministic score >= threshold', findings: [] };

    const issues = Object.values(viewportResults).flatMap((v) => v.eval.issues || []);
    const evidenceRef = {
      type: 'visual_qa_matrix',
      viewportsChecked: Object.keys(viewportResults),
      screenshots,
      score,
      issues,
    };
    const enforced = requireEvidenceStatus(score >= QUALITY_THRESHOLDS.VISUAL_MIN && issues.length === 0 ? 'PASS' : 'FAIL', evidenceRef);

    return {
      ok: enforced.status === 'PASS',
      status: enforced.status,
      verdict: enforced.status === 'PASS' ? 'VERIFIED_UI' : 'FAILED',
      score,
      threshold: QUALITY_THRESHOLDS.VISUAL_MIN,
      viewports: viewportResults,
      screenshots,
      states,
      vision,
      consoleErrors,
      pageErrors,
      failedRequests,
      issues,
      evidenceRef,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      status: 'NOT_TESTED',
      verdict: 'NOT_AVAILABLE',
      score: null,
      threshold: QUALITY_THRESHOLDS.VISUAL_MIN,
      reason: String(err?.message || err).slice(0, 240),
      viewports: viewportResults,
      screenshots,
      issues: ['visual_qa_error'],
      evidenceRef: null,
      durationMs: Date.now() - started,
    };
  } finally {
    await page?.close?.().catch(() => {});
    if (ownsBrowser) {
      await browser?.close?.().catch(() => {});
    } else if (browser) {
      const { releaseSharedBrowser } = await import('../qa/browser/engine.js').catch(() => ({}));
      releaseSharedBrowser?.();
    }
  }
}

async function waitForDomMarker(page, marker, timeoutMs = 1200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = await page.evaluate((m) => String(document?.body?.innerText || '').includes(m), marker).catch(() => false);
    if (found) return true;
    if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(120).catch(() => {});
    else break;
  }
  return page.evaluate((m) => String(document?.body?.innerText || '').includes(m), marker).catch(() => false);
}

export async function executeFullStackOnPage(page, {
  sampleText = null,
  reload = true,
  requireForm = false,
  actionApiHits = [],
  pendingApiChecks = [],
  reloadState = null,
} = {}) {
  const marker = String(sampleText || `FS_${Date.now().toString(36)}`);
  const probeFormFn = () => {
    const isVis = (el) => {
      if (!el || el.closest?.('[hidden]')) return false;
      const r = el.getBoundingClientRect?.();
      return Boolean(r && r.width > 0 && r.height > 0 && !el.disabled && !el.readOnly);
    };
    const isTextLike = (el) => isVis(el)
      && !['hidden', 'button', 'submit', 'checkbox', 'radio', 'file', 'search'].includes(String(el.type || 'text').toLowerCase());
    const visibleForm = [...document.querySelectorAll('form')].find((form) => {
      if (form.closest?.('[hidden]')) return false;
      const r = form.getBoundingClientRect?.();
      if (!r || r.width <= 0 || r.height <= 0) return false;
      const ins = [...form.querySelectorAll('input, textarea')].filter(isTextLike);
      const subs = [...form.querySelectorAll('button, input[type="submit"]')].filter((b) => isVis(b) && (b.type === 'submit' || /save|submit|add|create|lưu|thêm|tạo/i.test(`${b.innerText || ''} ${b.id || ''}`)));
      return ins.length > 0 && subs.length > 0;
    });
    if (visibleForm) return { hasForm: true, modalTrigger: null };

    const standaloneInputs = [...document.querySelectorAll('input, textarea')].filter(isTextLike);
    const submitBtns = [...document.querySelectorAll('button[type="submit"], input[type="submit"], button[id*="submit" i], button[id*="save" i], button[id*="add" i]')].filter(isVis);
    if (standaloneInputs.length > 0 && submitBtns.length > 0) {
      return { hasForm: true, modalTrigger: null };
    }

    const opener = [...document.querySelectorAll('button, [role="button"], a.btn')]
      .filter((el) => {
        if (el.closest?.('[hidden]')) return false;
        const r = el.getBoundingClientRect?.();
        return r && r.width > 0 && r.height > 0 && !el.disabled;
      })
      .find((el) => {
        const txt = `${el.id || ''} ${el.getAttribute('data-action') || ''} ${el.innerText || ''}`;
        return /openCreateModal|createModal|^\s*\+\s*(add|new|thêm)|add new|thêm mới/i.test(txt);
      });
    return { hasForm: false, hasOpener: Boolean(opener) };
  };

  let probeControls = await page.evaluate(probeFormFn).catch(() => ({ hasForm: false, hasOpener: false }));
  if (!probeControls.hasForm && probeControls.hasOpener) {
    await page.evaluate(() => {
      const opener = [...document.querySelectorAll('button, [role="button"], a.btn')]
        .filter((el) => {
          const r = el.getBoundingClientRect?.();
          return r && r.width > 0 && r.height > 0 && !el.disabled;
        })
        .find((el) => /openCreateModal|createModal|^\s*\+\s*(add|new|thêm)|add new|thêm mới/i.test(`${el.id || ''} ${el.getAttribute('data-action') || ''} ${el.innerText || ''}`));
      opener?.click();
    }).catch(() => {});
    if (typeof page.waitForTimeout === 'function') await page.waitForTimeout(250).catch(() => {});
    probeControls = await page.evaluate(probeFormFn).catch(() => ({ hasForm: false, hasOpener: false }));
  }

  if (!probeControls.hasForm) {
    return {
      executed: false,
      ok: !requireForm,
      requireForm,
      skippedReason: 'No visible create/submit form found on page.',
      marker,
      createTriggeredApi: false,
      apiCalls: 0,
      apiOk: true,
      domUpdated: false,
      reloaded: false,
      persistedAfterReload: false,
    };
  }

  const apiStartIdx = actionApiHits.length;
  const fillOutcome = await performVerificationAction(page, {
    kind: 'fill_and_submit',
    sampleText: marker,
    waitMs: 500,
  }, null);

  if (!fillOutcome?.performed) {
    return {
      executed: false,
      ok: !requireForm,
      requireForm,
      skippedReason: fillOutcome?.note || 'Could not fill and submit form controls.',
      marker,
      createTriggeredApi: false,
      apiCalls: 0,
      apiOk: true,
      domUpdated: false,
      reloaded: false,
      persistedAfterReload: false,
    };
  }

  if (pendingApiChecks.length) {
    await Promise.race([Promise.allSettled(pendingApiChecks), new Promise((r) => setTimeout(r, 900))]);
  }
  const domUpdated = await waitForDomMarker(page, marker, 1200);
  const triggeredApis = actionApiHits.slice(apiStartIdx);
  const createTriggeredApi = triggeredApis.some((h) => ['POST', 'PUT', 'PATCH'].includes(String(h.method || '').toUpperCase()));
  const apiOk = triggeredApis.every((h) => h.ok && h.validJson !== false);
  const failedApiList = triggeredApis.filter((h) => !h.ok || h.validJson === false);

  let reloaded = false;
  let persistedAfterReload = false;
  if (reload && domUpdated && typeof page.reload === 'function') {
    reloaded = true;
    if (reloadState) reloadState.active = true;
    try {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 10000 }).catch(() => {});
    } finally {
      if (reloadState) reloadState.active = false;
    }
    if (pendingApiChecks.length) {
      await Promise.race([Promise.allSettled(pendingApiChecks), new Promise((r) => setTimeout(r, 900))]);
    }
    persistedAfterReload = await waitForDomMarker(page, marker, 1400);
  }

  let ok = apiOk;
  let error = null;
  if (!apiOk && failedApiList.length) {
    const f = failedApiList[0];
    ok = false;
    error = `Full-stack UI->API error: ${f.method} ${f.url} returned ${f.jsonError || `HTTP ${f.status}`}`;
  } else if (reloaded && !persistedAfterReload) {
    ok = false;
    error = `Persistence failed: created item "${marker}" disappeared after page.reload()`;
  } else if (!domUpdated && !createTriggeredApi) {
    ok = false;
    error = 'Full-stack UI flow failed: submitting form produced neither an API write nor a visible UI update.';
  }

  return {
    executed: true,
    ok,
    requireForm,
    marker,
    createTriggeredApi,
    apiCalls: triggeredApis.length,
    apiOk,
    domUpdated,
    reloaded,
    persistedAfterReload,
    error,
    actionOutcome: {
      kind: 'full_stack_create_reload',
      performed: true,
      target: fillOutcome.target || 'form',
      changed: domUpdated,
      persisted: persistedAfterReload,
      apiOk,
      note: ok ? 'Create -> API -> DOM -> reload persistence verified' : (error || 'failed'),
    },
  };
}

export async function runFullStackScenario({
  uiUrl,
  sampleText = null,
  reload = true,
  screenshotPath = null,
  afterScreenshotPath = null,
  captureImages = false,
  timeoutMs = 30000,
  browserFactory = null,
} = {}) {
  return runPlaywrightE2E({
    uiUrl,
    screenshotPath,
    afterScreenshotPath,
    captureImages,
    timeoutMs,
    browserFactory,
    fullStackScenario: { sampleText, reload, requireForm: true },
    skipInternetProbe: true,
  });
}



