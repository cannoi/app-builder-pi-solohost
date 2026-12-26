/**
 * Unified Browser QA Engine (v1.36.0 — Phase 3).
 *
 * Single Chromium-owning QA engine replacing fragmented launches across:
 *  - src/testing/playwright.js
 *  - src/engineering/browser/agent.js
 *  - packages/browser-agent/src/runner/playwright-runner.js
 *
 * Enforces:
 *  - Max 1 Chromium browser process per Node worker (singleton pool + idle close)
 *  - Context reuse per viewport (desktop, mobile, tablet)
 *  - Deterministic checks & scripted actions first -> heuristics -> optional bounded AI Planner
 *  - Honest missing-Chromium & navigation_failed structured classification (no fake PASS)
 *  - Emits both Unified Evidence Envelope and full rich metrics for legacy adapters.
 */
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyIssueSeverity,
  createEvidenceCheck,
  createEvidenceEnvelope,
} from '../evidence.js';
import { recordChromiumLaunch, recordCheckRun } from '../cost-tracker.js';
import { attachTelemetryCollectors, isSameOrigin } from './capabilities/telemetry.js';
import { collectDomLayoutMetrics, layoutChecksFromMetrics } from './capabilities/layout.js';
import { collectA11ySnapshot, buildA11yFindings, a11yChecksFromSnapshot } from './capabilities/a11y.js';
import { safeCaptureScreenshot } from './capabilities/screenshot.js';
import { runNaturalAction, runThemeAction, runHeuristicInteraction } from './capabilities/actions.js';
import { guardActionSafety, isDestructiveLabel } from './capabilities/safety.js';
import { planOrFallbackStep, resolveNaturalStep, evaluateAssertions } from './capabilities/planner-adapter.js';

export const VIEWPORT_PRESETS = Object.freeze({
  desktop: { viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false },
  desktop_wide: { viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false },
  tablet: { viewport: { width: 820, height: 1180 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  mobile: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
});

const POOL = {
  browser: null,
  launchPromise: null,
  idleTimer: null,
  executablePath: null,
  activeCount: 0,
};
const IDLE_CLOSE_MS = Number(process.env.QA_BROWSER_IDLE_MS || 2000);

function fileExists(p) {
  try { return Boolean(p) && fssync.statSync(p).isFile(); } catch { return false; }
}

export async function resolveChromiumExecutable(chromium = null) {
  if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE && fileExists(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE)) {
    return process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  }
  try {
    const mod = chromium || (await import('playwright')).chromium;
    const defPath = mod?.executablePath?.();
    if (fileExists(defPath)) return defPath;
  } catch {}
  for (const p of ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable']) {
    if (fileExists(p)) return p;
  }
  const roots = [process.env.PLAYWRIGHT_BROWSERS_PATH, path.join(os.homedir(), '.cache', 'ms-playwright'), '/ms-playwright', '/opt/ms-playwright'].filter(Boolean);
  for (const root of roots) {
    const entries = await fs.readdir(root).catch(() => []);
    for (const entry of entries.filter((d) => /chromium|headless_shell|chrome/i.test(d)).sort().reverse()) {
      for (const rel of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux64/chrome', 'chrome-linux/chrome']) {
        const full = path.join(root, entry, rel);
        if (fileExists(full)) return full;
      }
    }
  }
  return null;
}

function scheduleIdleClose() {
  if (POOL.idleTimer) {
    clearTimeout(POOL.idleTimer);
    POOL.idleTimer = null;
  }
  if (POOL.activeCount > 0 || !POOL.browser) return;
  POOL.idleTimer = setTimeout(() => {
    if (POOL.activeCount === 0) closeSharedBrowser().catch(() => {});
  }, IDLE_CLOSE_MS);
  if (typeof POOL.idleTimer.unref === 'function') POOL.idleTimer.unref();
}

export function releaseSharedBrowser() {
  POOL.activeCount = Math.max(0, POOL.activeCount - 1);
  if (POOL.activeCount === 0) scheduleIdleClose();
}

export async function closeSharedBrowser() {
  if (POOL.idleTimer) {
    clearTimeout(POOL.idleTimer);
    POOL.idleTimer = null;
  }
  const b = POOL.browser;
  POOL.browser = null;
  POOL.launchPromise = null;
  POOL.activeCount = 0;
  if (b) {
    await b.close?.().catch(() => {});
  }
}

export async function acquireSharedBrowser({ headless = true } = {}) {
  if (POOL.idleTimer) {
    clearTimeout(POOL.idleTimer);
    POOL.idleTimer = null;
  }
  if (POOL.browser) {
    if (typeof POOL.browser.isConnected === 'function' ? POOL.browser.isConnected() : true) {
      POOL.activeCount += 1;
      return POOL.browser;
    }
    POOL.browser = null;
  }
  if (POOL.launchPromise) {
    const b = await POOL.launchPromise;
    POOL.activeCount += 1;
    return b;
  }

  POOL.launchPromise = (async () => {
    let chromium;
    try {
      ({ chromium } = await import('playwright'));
    } catch {
      const e = new Error('Playwright is not installed');
      e.code = 'PLAYWRIGHT_MISSING';
      throw e;
    }
    const executablePath = await resolveChromiumExecutable(chromium);
    if (!executablePath) {
      const e = new Error('Chromium binary is not available');
      e.code = 'CHROMIUM_UNAVAILABLE';
      throw e;
    }
    POOL.executablePath = executablePath;
    recordChromiumLaunch('qa/browser/engine');
    const browser = await chromium.launch({
      headless,
      executablePath,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    });
    browser.once?.('disconnected', () => {
      if (POOL.browser === browser) {
        POOL.browser = null;
        POOL.activeCount = 0;
      }
    });
    POOL.browser = browser;
    POOL.launchPromise = null;
    return browser;
  })();

  try {
    const b = await POOL.launchPromise;
    POOL.activeCount += 1;
    return b;
  } catch (err) {
    POOL.launchPromise = null;
    scheduleIdleClose();
    throw err;
  }
}

function compareComputedStyle(aStyle, bStyle) {
  if (!aStyle || !bStyle) return false;
  return (
    String(aStyle.backgroundColor || '') !== String(bStyle.backgroundColor || '')
    || String(aStyle.backgroundImage || '') !== String(bStyle.backgroundImage || '')
    || String(aStyle.color || '') !== String(bStyle.color || '')
    || String(aStyle.rootBackgroundColor || '') !== String(bStyle.rootBackgroundColor || '')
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

export async function runBrowserQa({
  url,
  mode = 'verify-error',
  goal = 'Verify app health, render, and interactive flows',
  viewports = ['desktop'],
  routes = ['/'],
  verificationActions = null,
  steps = [],
  assertions = [],
  fullStackScenario = false,
  strictInteraction = false,
  a11yCheck = true,
  heuristicInteract = false,
  captureScreenshots = false,
  screenshotPath = null,
  afterScreenshotPath = null,
  evidenceDir = null,
  timeoutMs = 25_000,
  maxSteps = 8,
  llmComplete = null,
  allowDestructive = false,
  browserFactory = null,
  headless = true,
} = {}) {
  const startedAt = Date.now();
  recordCheckRun(`browser:qa:${Array.isArray(viewports) ? viewports.join('+') : 'desktop'}`, 'qa/browser/engine');

  if (!url || !/^https?:\/\//i.test(String(url))) {
    throw new Error('Valid http/https target url is required');
  }

  // Respect destructive gate before doing any destructive action
  if (mode === 'action' && !allowDestructive && isDestructiveLabel(goal)) {
    const blockCheck = createEvidenceCheck({
      id: 'browser:safety_gate',
      criterionId: 'safety',
      layer: 'browser',
      verdict: 'BLOCKED',
      severity: 'INFO',
      origin: 'QA_HARNESS',
      relation: 'IN_SCOPE',
      detail: `Blocked potentially destructive browser goal without confirmation: ${goal}`,
      critical: false,
    });
    const qaEvidence = createEvidenceEnvelope({
      phase: 'post_change',
      scope: { changedFiles: [], criteriaIds: ['safety'], mode: 'impact' },
      environment: { chromium: 'available', viewports: Array.isArray(viewports) ? viewports : ['desktop'] },
      checks: [blockCheck],
    });
    return {
      ok: false,
      status: 'BLOCKED',
      failureClass: 'needs_confirmation',
      needsConfirmation: true,
      url,
      finalUrl: url,
      summary: blockCheck.detail,
      qaEvidence,
      checks: [blockCheck],
      screenshots: [],
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      actionResults: [],
      durationMs: Date.now() - startedAt,
    };
  }

  let browser = null;
  let ownsBrowser = false;
  try {
    if (typeof browserFactory === 'function') {
      browser = await browserFactory();
      ownsBrowser = true;
    } else {
      browser = await acquireSharedBrowser({ headless });
    }
  } catch (err) {
    const msg = String(err?.message || err);
    const cls = classifyIssueSeverity({ kind: 'browser_unavailable', message: msg });
    const check = createEvidenceCheck({
      id: 'browser:availability',
      criterionId: 'boot_ui',
      layer: 'browser',
      ...cls,
      kind: 'browser_unavailable',
      detail: msg,
      critical: true,
    });
    const qaEvidence = createEvidenceEnvelope({
      phase: 'post_change',
      scope: { changedFiles: [], criteriaIds: ['boot_ui'], mode: 'impact' },
      environment: { chromium: 'missing', viewports: Array.isArray(viewports) ? viewports : ['desktop'] },
      checks: [check],
    });
    return {
      ok: false,
      status: 'NOT_AVAILABLE',
      browserAvailable: false,
      error: msg,
      summary: msg,
      qaEvidence,
      checks: [check],
      viewports: {},
      screenshots: [],
      consoleErrors: [],
      pageErrors: [],
      failedRequests: [],
      actionResults: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const requestedViewports = (Array.isArray(viewports) && viewports.length ? viewports : ['desktop'])
    .filter((v) => VIEWPORT_PRESETS[v] || typeof v === 'object');
  if (!requestedViewports.length) requestedViewports.push('desktop');

  const viewportReports = {};
  const allChecks = [];
  const allScreenshots = [];
  const actionResults = [];
  const plannerHistory = [];
  let plannerDegraded = null;
  let themeContract = null;
  let fullStackResult = null;
  let domChanged = false;
  let styleChanged = false;
  let canvasChanged = false;
  let urlChanged = false;
  let inputAccepted = false;
  let firstMetrics = null;
  let lastMetrics = null;
  let pageTitle = '';
  let loadTimeMs = 0;
  let initialFinalUrl = url;
  let finalUrl = url;
  let beforeDataUrl = null;
  let afterDataUrl = null;
  let afterShotOut = null;

  try {
    for (let vIdx = 0; vIdx < requestedViewports.length; vIdx += 1) {
      const vpEntry = requestedViewports[vIdx];
      const vpName = typeof vpEntry === 'string' ? vpEntry : 'custom';
      const preset = typeof vpEntry === 'string'
        ? (VIEWPORT_PRESETS[vpEntry] || VIEWPORT_PRESETS.desktop)
        : { viewport: vpEntry, isMobile: false, hasTouch: false };

      let context = null;
      let page = null;
      try {
        if (typeof browser.newContext === 'function') {
          context = await browser.newContext(preset);
          page = await context.newPage();
        } else {
          page = await browser.newPage();
          await page.setViewportSize?.(preset.viewport).catch(() => {});
        }
      } catch (ctxErr) {
        if (!ownsBrowser && /has been closed|disconnected/i.test(String(ctxErr?.message || ctxErr))) {
          releaseSharedBrowser();
          POOL.browser = null;
          browser = await acquireSharedBrowser({ headless });
          context = await browser.newContext(preset);
          page = await context.newPage();
        } else {
          throw ctxErr;
        }
      }

      const telemetry = attachTelemetryCollectors(page, url);
      const navStart = Date.now();
      let navigationError = null;
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 20_000) });
        await page.waitForTimeout?.(250).catch(() => {});
      } catch (err) {
        navigationError = String(err?.message || err).slice(0, 600);
      }

      if (vIdx === 0) {
        loadTimeMs = Date.now() - navStart;
        pageTitle = String(await page.title?.().catch(() => '') || '');
        finalUrl = String(typeof page.url === 'function' ? page.url() || url : url);
        initialFinalUrl = finalUrl;
      }

      if (navigationError) {
        const cls = classifyIssueSeverity({ kind: 'navigation_failed', message: navigationError });
        allChecks.push(createEvidenceCheck({
          id: `browser:${vpName}:navigation`,
          criterionId: 'boot_ui',
          layer: 'browser',
          ...cls,
          kind: 'navigation_failed',
          route: url,
          detail: navigationError,
          critical: true,
        }));
        viewportReports[vpName] = {
          status: 'FAIL',
          navigationError,
          metrics: null,
          consoleErrors: telemetry.state.consoleErrors,
          pageErrors: telemetry.state.pageErrors,
          failedRequests: telemetry.state.failedRequests,
        };
        await context?.close?.().catch(() => {});
        if (!context) await page?.close?.().catch(() => {});
        continue;
      }

      const initialMetrics = await collectDomLayoutMetrics(page);
      if (vIdx === 0) {
        firstMetrics = initialMetrics;
        lastMetrics = initialMetrics;
        if (screenshotPath || captureScreenshots) {
          const shot = await safeCaptureScreenshot(page, {
            targetPath: screenshotPath,
            wantDataUrl: captureScreenshots,
          });
          if (shot.path) allScreenshots.push(shot.path);
          if (shot.dataUrl) beforeDataUrl = shot.dataUrl;
        }
      }

      // On primary viewport: execute deterministic actions, scripted steps, fullStack, or AI Planner
      if (vIdx === 0) {
        if (Array.isArray(verificationActions) && verificationActions.length > 0 && initialMetrics) {
          const { performVerificationAction } = await import('../../testing/playwright.js');
          let latest = initialMetrics;
          for (const act of verificationActions.slice(0, 6)) {
            const apiStartIdx = telemetry.state.actionApiHits.length;
            let outcome = null;
            if (act?.kind === 'theme_toggle' && typeof page.reload === 'function' && typeof page.mouse?.click === 'function') {
              const resTheme = await runThemeAction(page, act, { setReloadActive: telemetry.setReloadActive });
              outcome = resTheme.outcome;
              if (resTheme.themeContract) themeContract = resTheme.themeContract;
            } else {
              const { performVerificationAction } = await import('../../testing/playwright.js');
              outcome = await performVerificationAction(page, act, latest);
            }
            await telemetry.flush(700);
            const triggeredApis = telemetry.state.actionApiHits.slice(apiStartIdx);
            if (triggeredApis.length) {
              outcome.apiCalls = triggeredApis.length;
              outcome.invalidJsonCount = triggeredApis.filter((h) => h.validJson === false).length;
              outcome.apiOk = triggeredApis.every((h) => h.ok && h.validJson !== false);
              outcome.apiFailed = triggeredApis.filter((h) => !h.ok || h.validJson === false).map((h) => `${h.method} ${h.url} -> ${h.jsonError || h.status}`);
            }
            const next = await collectDomLayoutMetrics(page);
            if (next) {
              const delta = compareMetrics(latest, next);
              if (delta.domChanged || outcome?.textChanged) domChanged = true;
              if (delta.styleChanged) styleChanged = true;
              if (delta.canvasChanged) canvasChanged = true;
              outcome.changed = outcome.changed || delta.anyChanged;
              outcome.styleChanged = Boolean(outcome.styleChanged || delta.styleChanged);
              if (outcome.inputAccepted) inputAccepted = true;
              latest = next;
              lastMetrics = next;
            }
            if (act?.kind === 'fill_and_submit') {
              outcome.formSubmitted = Boolean(outcome.performed);
              outcome.persisted = Boolean(outcome.changed && (outcome.apiCalls ? outcome.apiOk : true));
            }
            actionResults.push(outcome);
          }
          const nowUrl = typeof page.url === 'function' ? String(page.url() || initialFinalUrl) : initialFinalUrl;
          if (nowUrl && nowUrl !== initialFinalUrl) {
            urlChanged = true;
            finalUrl = nowUrl;
          }
        }

        // Scripted @solohost/browser-agent steps + optional AI planner loop
        if (Array.isArray(steps) && steps.length > 0) {
          for (let i = 0; i < Math.min(steps.length, maxSteps); i += 1) {
            const rawStep = steps[i];
            const action = typeof rawStep === 'string'
              ? resolveNaturalStep(rawStep, {})
              : rawStep;
            await runNaturalAction(page, action, { allowDestructive });
            plannerHistory.push({ step: i + 1, action });
            await page.waitForTimeout?.(200).catch(() => {});
          }
        } else if (typeof llmComplete === 'function' && mode !== 'verify-error') {
          for (let stepIdx = 0; stepIdx < Math.min(maxSteps, 6); stepIdx += 1) {
            const obsMetrics = await collectDomLayoutMetrics(page);
            const observation = {
              title: await page.title?.().catch(() => '') || '',
              finalUrl: page.url?.() || url,
              visibleTextSnippet: obsMetrics?.bodyTextSample || '',
              interactiveCount: obsMetrics?.interactiveCount || 0,
              interactiveElements: [],
            };
            const planned = await planOrFallbackStep({
              llmComplete,
              goal,
              mode,
              observation,
              history: plannerHistory,
              stepIndex: stepIdx,
              maxSteps,
              allowDestructive,
            });
            if (planned.degraded) {
              plannerDegraded = planned.degraded;
              break;
            }
            const act = planned.action;
            plannerHistory.push({ step: stepIdx + 1, action: act });
            if (!act || ['done', 'note', 'fail', 'ask_user'].includes(act.type)) break;
            await runNaturalAction(page, act, { allowDestructive });
          }
        }

        if (fullStackScenario && typeof page.evaluate === 'function') {
          const { executeFullStackOnPage } = await import('../../testing/playwright.js');
          const scenarioCfg = typeof fullStackScenario === 'object' ? fullStackScenario : {};
          const reloadStateShim = {
            set active(v) { telemetry.setReloadActive(v); },
            get active() { return telemetry.state.reloadActive; },
          };
          fullStackResult = await executeFullStackOnPage(page, {
            uiUrl: url,
            sampleText: scenarioCfg.sampleText || null,
            reload: scenarioCfg.reload !== false,
            requireForm: Boolean(scenarioCfg.requireForm),
            actionApiHits: telemetry.state.actionApiHits,
            pendingApiChecks: telemetry.state.pendingApiChecks,
            reloadState: reloadStateShim,
          });
          if (fullStackResult?.executed) {
            if (fullStackResult.domUpdated) domChanged = true;
            if (fullStackResult.actionOutcome) actionResults.push(fullStackResult.actionOutcome);
            lastMetrics = (await collectDomLayoutMetrics(page)) || lastMetrics;
          }
        }

        if (heuristicInteract && (!verificationActions || verificationActions.length === 0)) {
          await runHeuristicInteraction(page, url, { maxClicks: 6, allowDestructive });
        }

        if (afterScreenshotPath || captureScreenshots) {
          const targetAfter = afterScreenshotPath || (screenshotPath
            ? path.join(path.dirname(screenshotPath), `${path.basename(screenshotPath, path.extname(screenshotPath))}-after${path.extname(screenshotPath) || '.png'}`)
            : (evidenceDir ? path.join(evidenceDir, `${vpName}-after-${Date.now().toString(36)}.png`) : null));
          afterShotOut = targetAfter;
          const shot = await safeCaptureScreenshot(page, {
            targetPath: targetAfter,
            wantDataUrl: captureScreenshots,
          });
          if (shot.path) allScreenshots.push(shot.path);
          if (shot.dataUrl) afterDataUrl = shot.dataUrl;
        }
      }

      // Visit up to 2 extra same-origin routes if supplied (single context reuse!)
      if (vIdx === 0 && Array.isArray(routes)) {
        const extraRoutes = routes
          .filter((r) => typeof r === 'string' && r !== '/' && !/^\/api\//i.test(r) && !/:/.test(r))
          .slice(0, 3);
        for (const rPath of extraRoutes) {
          try {
            const dest = new URL(rPath, url).toString();
            if (!isSameOrigin(dest, url)) continue;
            await page.goto(dest, { waitUntil: 'domcontentloaded', timeout: 8000 });
            await page.waitForTimeout?.(120).catch(() => {});
          } catch {}
        }
      }

      await telemetry.flush(700);
      const tel = telemetry.summarize();
      const postMetrics = (vIdx === 0 ? lastMetrics : await collectDomLayoutMetrics(page)) || initialMetrics;
      const runA11yHere = a11yCheck && postMetrics?.isHtmlDocument !== false;
      const a11ySnap = runA11yHere ? await collectA11ySnapshot(page) : null;
      const a11yWarnings = a11ySnap ? buildA11yFindings(a11ySnap, vpName) : [];

      allChecks.push(...layoutChecksFromMetrics(postMetrics, vpName));
      if (a11ySnap) allChecks.push(...a11yChecksFromSnapshot(a11ySnap, vpName));

      for (const err of tel.pageErrors) {
        const cls = classifyIssueSeverity({ kind: 'pageerror', message: err });
        allChecks.push(createEvidenceCheck({
          id: `browser:${vpName}:pageerror`,
          criterionId: 'no_runtime_errors',
          layer: 'browser',
          ...cls,
          kind: 'pageerror',
          route: url,
          detail: err,
          critical: true,
        }));
      }
      for (const err of tel.consoleErrors) {
        const cls = classifyIssueSeverity({ kind: 'console_error', message: err });
        allChecks.push(createEvidenceCheck({
          id: `browser:${vpName}:console_error`,
          criterionId: 'no_runtime_errors',
          layer: 'browser',
          ...cls,
          kind: 'console_error',
          route: url,
          detail: err,
          critical: true,
        }));
      }
      for (const req of tel.criticalRequests) {
        const cls = classifyIssueSeverity({
          kind: req.isApi ? 'api_error' : 'internal_asset_404',
          status: req.status,
          url: req.url,
          resourceType: req.resourceType,
          message: `${req.method} ${req.url} -> ${req.error || req.status}`,
        });
        allChecks.push(createEvidenceCheck({
          id: `browser:${vpName}:req:${req.url}`.slice(0, 80),
          criterionId: 'no_runtime_errors',
          layer: 'browser',
          ...cls,
          route: req.url,
          detail: `${req.method} ${req.url} -> ${req.error || req.status}`,
          critical: cls.blockingApp,
        }));
      }
      for (const req of (tel.authWarnings || [])) {
        allChecks.push(createEvidenceCheck({
          id: `browser:${vpName}:auth:${req.url}`.slice(0, 80),
          criterionId: 'no_runtime_errors',
          layer: 'browser',
          verdict: 'PASS',
          severity: 'INFO',
          origin: 'APP',
          relation: 'UNRELATED',
          code: 'AUTH_REQUIRED_UNAUTHENTICATED',
          route: req.url,
          detail: `Unauthenticated auth-gated API probe returned HTTP ${req.status} (${req.method} ${req.url}) — expected before sign-in`,
          critical: false,
        }));
      }
      for (const req of tel.thirdPartyFailures) {
        allChecks.push(createEvidenceCheck({
          id: `browser:${vpName}:3p:${req.url}`.slice(0, 80),
          criterionId: 'no_runtime_errors',
          layer: 'browser',
          verdict: 'PASS',
          severity: 'MINOR',
          origin: 'THIRD_PARTY',
          relation: 'UNRELATED',
          route: req.url,
          detail: `Third-party failure ignored for app verdict: ${req.url} (${req.error || req.status})`,
          critical: false,
        }));
      }

      if (vIdx === 0 && themeContract) {
        allChecks.push(createEvidenceCheck({
          id: 'visual:dark_mode_contract',
          criterionId: 'theme_visual_change',
          layer: 'visual',
          verdict: themeContract.ok ? 'PASS' : 'FAIL',
          severity: themeContract.ok ? 'INFO' : 'MAJOR',
          origin: 'APP',
          relation: 'IN_SCOPE',
          detail: themeContract.reason || 'Dark mode verified',
          critical: true,
        }));
      }

      viewportReports[vpName] = {
        status: (tel.pageErrors.length || tel.consoleErrors.length || tel.criticalRequests.length) ? 'FAIL' : 'PASS',
        metrics: postMetrics,
        a11y: a11yWarnings,
        pageErrors: tel.pageErrors,
        consoleErrors: tel.consoleErrors,
        failedRequests: tel.failedRequests,
        criticalRequests: tel.criticalRequests,
        assetWarnings: tel.assetWarnings,
        authWarnings: tel.authWarnings || [],
        thirdPartyFailures: tel.thirdPartyFailures,
        actionApiHits: tel.actionApiHits,
        dialogs: tel.dialogs,
      };

      await context?.close?.().catch(() => {});
      if (!context) await page?.close?.().catch(() => {});
    }

    // Add assertion evaluation if requested
    if (Array.isArray(assertions) && assertions.length > 0 && lastMetrics) {
      const vp0 = Object.values(viewportReports)[0] || {};
      const assertRes = evaluateAssertions(assertions, {
        title: pageTitle,
        finalUrl,
        visibleTextSnippet: lastMetrics.bodyTextSample || '',
        bodyEmpty: (lastMetrics.bodyTextLen || 0) < 1 && !lastMetrics.hasMedia,
        horizontalOverflow: Number(lastMetrics.horizontalOverflow || 0) > 4,
        spinnerVisible: Number(lastMetrics.spinners || 0) > 0 && Boolean(lastMetrics.loadingText),
      }, vp0.consoleErrors || [], vp0.pageErrors || [], vp0.failedRequests || []);
      for (const a of assertRes.results || []) {
        allChecks.push(createEvidenceCheck({
          id: `assertion:${a.assertion || 'check'}`.slice(0, 60),
          criterionId: 'assertions',
          layer: 'browser',
          verdict: a.passed ? 'PASS' : 'FAIL',
          severity: a.passed ? 'INFO' : 'MAJOR',
          origin: 'APP',
          relation: 'IN_SCOPE',
          detail: a.reason || a.assertion,
          critical: true,
        }));
      }
    }

    // Boot UI check
    const vpKeys = Object.keys(viewportReports);
    const firstVp = vpKeys.length ? viewportReports[vpKeys[0]] : null;
    if (firstVp && !firstVp.navigationError) {
      allChecks.unshift(createEvidenceCheck({
        id: 'browser:boot',
        criterionId: 'boot_ui',
        layer: 'browser',
        verdict: 'PASS',
        severity: 'INFO',
        origin: 'APP',
        relation: 'IN_SCOPE',
        route: url,
        detail: 'Page booted and rendered in Chromium',
        evidenceRefs: allScreenshots.map((s) => `screenshot:${s}`),
        critical: true,
      }));
    }

    if (strictInteraction && Array.isArray(verificationActions) && verificationActions.length > 0 && firstMetrics && !themeContract && firstMetrics.isHtmlDocument !== false) {
      const anyChanged = domChanged || canvasChanged || urlChanged || inputAccepted;
      const anyInteractive = Number(firstMetrics.interactiveCount || 0) > 0 || Number(firstMetrics.canvasCount || 0) > 0;
      if (!anyInteractive || !anyChanged) {
        allChecks.push(createEvidenceCheck({
          id: 'browser:strict_interaction',
          criterionId: 'interactive_smoke',
          layer: 'browser',
          verdict: 'FAIL',
          severity: 'MAJOR',
          origin: 'APP',
          relation: 'IN_SCOPE',
          route: url,
          detail: !anyInteractive
            ? 'Interactive verification failed: no clickable buttons, inputs, or canvas controls rendered.'
            : 'Interactive verification failed: clicking primary controls and pressing keys produced no visible UI or canvas state change.',
          critical: true,
        }));
      }
    }

    const consoleErrors = vpKeys.flatMap((k) => viewportReports[k].consoleErrors || []);
    const pageErrors = vpKeys.flatMap((k) => viewportReports[k].pageErrors || []);
    const failedRequests = vpKeys.flatMap((k) => viewportReports[k].failedRequests || []);
    const criticalRequests = vpKeys.flatMap((k) => viewportReports[k].criticalRequests || []);
    const assetWarnings = vpKeys.flatMap((k) => viewportReports[k].assetWarnings || []);
    const authWarnings = vpKeys.flatMap((k) => viewportReports[k].authWarnings || []);

    const qaEvidence = createEvidenceEnvelope({
      phase: 'post_change',
      scope: { changedFiles: [], criteriaIds: ['boot_ui', 'no_runtime_errors', 'scroll_layout'], mode: 'impact' },
      environment: {
        chromium: 'available',
        viewports: requestedViewports.map((v) => (typeof v === 'string' ? v : 'custom')),
      },
      checks: allChecks,
      artifacts: {
        screenshots: allScreenshots,
        consoleLog: consoleErrors,
        networkLog: failedRequests,
      },
      cost: { durationMs: Date.now() - startedAt },
    });

    const navFailed = vpKeys.some((k) => Boolean(viewportReports[k].navigationError));
    const appFailed = qaEvidence.summary.verdict === 'FAIL';
    const ok = !appFailed && !navFailed && !(fullStackResult?.executed && !fullStackResult.ok);

    const firstNavError = vpKeys.map((k) => viewportReports[k]?.navigationError).find(Boolean) || 'unknown navigation error';
    const failDetails = [...new Set(
      qaEvidence.checks
        .filter((c) => c.verdict === 'FAIL' && c.origin === 'APP' && c.relation === 'IN_SCOPE' && (c.severity === 'BLOCKER' || c.severity === 'MAJOR' || c.critical !== false))
        .map((c) => c.detail)
        .filter(Boolean),
    )];
    const fallbackFailDetails = [...new Set(
      qaEvidence.checks.filter((c) => c.verdict === 'FAIL').map((c) => c.detail).filter(Boolean),
    )];

    return {
      ok,
      status: navFailed ? 'FAIL' : (ok ? 'PASS' : 'FAIL'),
      failureClass: navFailed ? 'navigation_failed' : null,
      plannerDegraded,
      browserAvailable: true,
      url,
      finalUrl,
      title: pageTitle,
      loadTimeMs,
      viewports: viewportReports,
      checks: allChecks,
      qaEvidence,
      pageErrors,
      consoleErrors,
      failedRequests,
      criticalRequests,
      assetWarnings,
      authWarnings,
      actionResults,
      themeContract,
      fullStack: fullStackResult,
      initialMetrics: firstMetrics,
      afterMetrics: lastMetrics || firstMetrics,
      domChanged,
      styleChanged,
      canvasChanged,
      urlChanged,
      inputAccepted,
      screenshots: allScreenshots,
      screenshotPath: allScreenshots[0] || screenshotPath || null,
      afterScreenshotPath: allScreenshots[1] || afterShotOut || afterScreenshotPath || null,
      ...(beforeDataUrl ? { beforeDataUrl } : {}),
      ...(afterDataUrl ? { afterDataUrl } : {}),
      history: plannerHistory,
      durationMs: Date.now() - startedAt,
      summary: navFailed
        ? `Navigation failed: ${firstNavError}`
        : (ok
            ? `Browser QA PASS (${vpKeys.join(', ')})`
            : `Browser QA FAIL: ${(
                failDetails.slice(0, 2).join('; ')
                || fullStackResult?.error
                || fullStackResult?.reason
                || fallbackFailDetails.slice(0, 2).join('; ')
                || 'check failed'
              )}`),
    };
  } finally {
    if (ownsBrowser && browser) {
      await browser.close?.().catch(() => {});
    } else if (browser) {
      releaseSharedBrowser();
    }
  }
}

export default {
  VIEWPORT_PRESETS,
  resolveChromiumExecutable,
  acquireSharedBrowser,
  releaseSharedBrowser,
  closeSharedBrowser,
  runBrowserQa,
};
