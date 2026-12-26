import fs from 'node:fs/promises';
import path from 'node:path';
import { planNextAction, resolveNaturalStep, evaluateAssertions, isDestructiveGoal } from '../planner/planner.js';

const DESTRUCTIVE_PATTERN = /(delete|remove|xóa|xoá|destroy|logout|log out|sign out|đăng xuất|pay|payment|checkout|thanh toán|purchase|wipe|drop)/i;

async function collectObservation(page) {
  return page.evaluate(() => {
    const text = (document.body?.innerText || '').replace(/\s+/g, ' ').trim();
    const bodyEmpty = !document.body || text.length < 2;
    const scrollWidth = document.documentElement?.scrollWidth || 0;
    const clientWidth = document.documentElement?.clientWidth || 0;
    const horizontalOverflow = scrollWidth > clientWidth + 8;
    const spinner = document.querySelector('[class*="spinner"], [class*="loading"], [aria-busy="true"]');

    function cssPath(el) {
      if (!el || el.nodeType !== 1) return '';
      if (el.id) return '#' + (window.CSS && CSS.escape ? CSS.escape(el.id) : el.id);
      const parts = [];
      let cur = el;
      while (cur && cur.nodeType === 1 && parts.length < 5) {
        let part = cur.tagName.toLowerCase();
        if (cur.name) part += '[name="' + cur.name + '"]';
        else if (cur.getAttribute('data-testid')) part += '[data-testid="' + cur.getAttribute('data-testid') + '"]';
        else {
          const parent = cur.parentElement;
          if (parent) {
            const siblings = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
            if (siblings.length > 1) part += ':nth-of-type(' + (siblings.indexOf(cur) + 1) + ')';
          }
        }
        parts.unshift(part);
        if (cur.id) break;
        cur = cur.parentElement;
      }
      return parts.join(' > ');
    }

    const raw = Array.from(document.querySelectorAll('a, button, input, select, textarea, [role="button"], [role="textbox"], [contenteditable="true"]'));
    const scored = raw.map((el, idx) => {
      const visible = !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
      let score = visible ? 2 : 0;
      if (el.id) score += 5;
      if (el.getAttribute('data-testid')) score += 5;
      if (el.getAttribute('name')) score += 3;
      if (el.getAttribute('placeholder')) score += 2;
      if (el.getAttribute('aria-label')) score += 2;
      return { el, idx, score };
    }).sort((a, b) => b.score - a.score).slice(0, 100);
    const els = scored.map(({ el, idx }) => ({
      index: idx,
      tag: el.tagName.toLowerCase(),
      role: el.getAttribute('role') || '',
      name: el.getAttribute('name') || '',
      selector: cssPath(el),
      text: (el.innerText || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.name || '').trim().slice(0, 80)
    }));

    return {
      title: document.title || '',
      finalUrl: location.href,
      visibleTextSnippet: text.slice(0, 2500),
      interactiveCount: els.length,
      interactiveElements: els,
      bodyEmpty,
      horizontalOverflow,
      spinnerVisible: Boolean(spinner),
    };
  });
}

async function executeAction(page, action, { allowDestructive = false, interactiveElements = [] } = {}) {
  const label = `${action.selector || ''} ${action.text || ''} ${action.targetHint || ''}`;
  if (!allowDestructive && DESTRUCTIVE_PATTERN.test(label) && action.type === 'click') {
    throw new Error(`Blocked potentially destructive click target: ${label.trim()}`);
  }

  switch (action.type) {
    case 'navigate':
      if (action.url) await page.goto(action.url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      break;
    case 'click': {
      if (action.selector) {
        await page.locator(action.selector).first().click({ timeout: 8000 });
      } else if (action.text) {
        try {
          await page.getByText(action.text, { exact: false }).first().click({ timeout: 8000 });
        } catch {
          // role / aria-label / title fallbacks
          const roleBtn = page.getByRole('button', { name: action.text, exact: false });
          if (await roleBtn.count()) await roleBtn.first().click({ timeout: 8000 });
          else {
            const byLabel = page.getByLabel(action.text, { exact: false });
            if (await byLabel.count()) await byLabel.first().click({ timeout: 8000 });
            else await page.locator(`[aria-label*="${cssEscape(action.text)}" i], [title*="${cssEscape(action.text)}" i]`).first().click({ timeout: 8000 });
          }
        }
      } else if (action.role) {
        await page.getByRole(action.role, { name: action.name || action.text || undefined }).first().click({ timeout: 8000 });
      } else {
        throw new Error('click requires selector, text, or role');
      }
      break;
    }
    case 'type': {
      let selector = action.selector;
      if (!selector) {
        const hint = String(action.targetHint || action.text || '').toLowerCase();
        const pool = Array.isArray(interactiveElements) ? interactiveElements : [];
        const inputLike = pool.filter((el) => /^(input|textarea)$/i.test(el.tag || '') || /textbox/i.test(el.role || ''));
        let best = null;
        let bestScore = 0;
        for (const el of inputLike) {
          const blob = `${el.text || ''} ${el.name || ''} ${el.selector || ''}`.toLowerCase();
          let score = 0;
          for (const tok of hint.split(/\s+/).filter((x) => x.length > 1)) {
            if (blob.includes(tok)) score += 1;
          }
          if (score > bestScore) { bestScore = score; best = el; }
        }
        if (best?.selector) selector = best.selector;
      }
      const value = action.value !== undefined ? action.value : (action.text ?? '');
      if (selector) {
        await page.locator(selector).first().fill(String(value), { timeout: 8000 });
      } else if (action.targetHint || action.text) {
        // Placeholder / label / name fallbacks without selector
        const hint = String(action.targetHint || '').trim() || 'input';
        try {
          await page.getByPlaceholder(hint, { exact: false }).first().fill(String(value), { timeout: 8000 });
        } catch {
          try {
            await page.getByLabel(hint, { exact: false }).first().fill(String(value), { timeout: 8000 });
          } catch {
            await page.locator(`input[name="${cssEscape(hint)}" i], textarea[name="${cssEscape(hint)}" i], input[aria-label*="${cssEscape(hint)}" i]`).first().fill(String(value), { timeout: 8000 });
          }
        }
      } else {
        throw new Error('type requires selector or targetHint');
      }
      break;
    }
    case 'select':
      if (action.selector && action.value !== undefined) {
        await page.locator(action.selector).first().selectOption(String(action.value), { timeout: 8000 });
      }
      break;
    case 'press_key':
      if (action.key) await page.keyboard.press(String(action.key));
      break;
    case 'scroll':
      await page.evaluate((y) => window.scrollBy(0, y), Number(action.deltaY || 600));
      break;
    case 'wait':
      await page.waitForTimeout(Math.min(Number(action.ms || 800), 5000));
      break;
    case 'extract': {
      const extracted = await page.evaluate((sel) => {
        if (sel) {
          const el = document.querySelector(sel);
          return {
            selector: sel,
            text: (el?.innerText || el?.textContent || el?.value || '').trim().slice(0, 2000),
            exists: Boolean(el),
          };
        }
        return {
          selector: null,
          text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 2000),
          title: document.title || '',
          url: location.href,
        };
      }, action.selector || null);
      action._extracted = extracted;
      break;
    }
    case 'note':
    case 'done':
    case 'ask_user':
    case 'fail':
      break;
  }
}

function cssEscape(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export async function runBrowserAgent({
  url,
  mode = 'verify-error',
  goal = 'Verify app health and render',
  steps = [],
  assertions = [],
  viewport = { width: 1280, height: 800 },
  maxSteps = 10,
  timeoutMs = 20000,
  captureScreenshot = true,
  evidenceDir = '/tmp/solohost-browser-agent',
  llmComplete = null,
  allowDestructive = false,
  headless = true
}) {
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error('Valid http/https target url is required');
  }

  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (err) {
    const e = new Error('Playwright/Chromium is not installed. Run: npx playwright install chromium');
    e.code = 'PLAYWRIGHT_MISSING';
    throw e;
  }

  await fs.mkdir(evidenceDir, { recursive: true });
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const actionFailures = [];
  const screenshots = [];
  const history = [];

  let browser;
  let context = null;
  const isLegacy = process.env.QA_ENGINE === 'legacy';
  let ownsBrowser = isLegacy || !headless;
  let plannerDegraded = null; // set when the AI planner failed (quota / outage); the run continues heuristically
  const safePlan = async (args) => {
    try {
      return await planNextAction({ ...args, llmComplete: plannerDegraded ? null : llmComplete });
    } catch (err) {
      // v1.35.1: model quota / provider outage must NOT abort or fail the browser verification.
      // The page-health verdict never needs the LLM; continue with deterministic heuristics.
      plannerDegraded = {
        code: String(err?.code || 'AI_UNAVAILABLE'),
        message: String(err?.message || err).slice(0, 240),
        atStep: args?.step || 0,
      };
      return planNextAction({ ...args, llmComplete: null });
    }
  };
  let releaseShared = null;
  try {
    if (!ownsBrowser) {
      try {
        const { acquireSharedBrowser, releaseSharedBrowser } = await import('../../../../src/qa/browser/engine.js');
        browser = await acquireSharedBrowser({ headless: true });
        releaseShared = releaseSharedBrowser;
      } catch (err) {
        if (err?.code === 'PLAYWRIGHT_MISSING' || err?.code === 'CHROMIUM_NOT_INSTALLED') throw err;
        ownsBrowser = true;
      }
    }
    if (!browser) {
      const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined;
      browser = await chromium.launch({ headless, ...(executablePath ? { executablePath } : {}) });
    }
    context = await browser.newContext({ viewport });
    const page = await context.newPage();
    page.setDefaultTimeout(Math.min(timeoutMs, 15000));

    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err?.message || err));
    });
    page.on('response', (res) => {
      if (res.status() >= 400) {
        failedRequests.push({
          url: res.url(),
          status: res.status(),
          statusText: res.statusText()
        });
      }
    });

    let navError = null;
    try {
      await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs }).catch(async () => {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
      });
    } catch (err) {
      navError = String(err?.message || err).split('\n')[0].slice(0, 300);
    }
    if (navError) {
      // v1.35.1: an unreachable page is reported as structured evidence (the app is down / unsafe port / refused),
      // never as an uncaught exception that aborts the whole verification.
      return {
        ok: false,
        mode,
        finalUrl: url,
        stepsExecuted: 0,
        summary: `Browser could not open ${url}: ${navError}`,
        failureClass: 'navigation_failed',
        assertions: [],
        uiFindings: [],
        errors: { consoleErrors, pageErrors, failedRequests, actionFailures, navigationError: navError },
        consoleErrors, pageErrors, failedRequests, actionFailures,
        screenshots, history,
        domSummary: { title: '', visibleTextSnippet: '', interactiveCount: 0, bodyEmpty: true },
        evidence: { screenshots },
      };
    }

    let obs = await collectObservation(page);
    if (captureScreenshot) {
      const shotPath = path.join(evidenceDir, 'step-0-initial.png');
      await page.screenshot({ path: shotPath, fullPage: false }).catch(() => {});
      screenshots.push({ label: 'initial', path: shotPath });
    }

    let stepsExecuted = 0;

    if (mode !== 'verify-error') {
      const scriptedSteps = Array.isArray(steps) && steps.length > 0
        ? steps.map((s) => (typeof s === 'string' ? { type: 'note', text: s } : s))
        : [];

      const limit = Math.min(maxSteps, Math.max(scriptedSteps.length || (mode === 'action' ? maxSteps : 1), 1));

      // Sensitive ops require explicit allowDestructive
      if (!allowDestructive && isDestructiveGoal(goal)) {
        return {
          ok: false,
          mode,
          finalUrl: page.url(),
          stepsExecuted: 0,
          summary: 'Destructive goal blocked — set allowDestructive or confirm with user',
          failureClass: 'needs_confirmation',
          needsConfirmation: true,
          assertions: [],
          errors: { consoleErrors, pageErrors, failedRequests, actionFailures },
          domSummary: { title: obs.title, visibleTextSnippet: obs.visibleTextSnippet, interactiveCount: obs.interactiveCount },
          evidence: { screenshots },
        };
      }

      for (let i = 0; i < limit; i++) {
        stepsExecuted++;
        let action;
        const scripted = i < scriptedSteps.length ? scriptedSteps[i] : null;
        if (scripted && scripted.__natural) {
          const planned = await safePlan({
            goal,
            url: page.url(),
            observation: { ...obs, consoleErrors, pageErrors, failedRequests },
            history,
            step: i + 1,
            maxSteps: limit,
            naturalStep: scripted.__natural,
          });
          action = planned.action;
        } else if (scripted && scripted.type && scripted.type !== 'note') {
          action = scripted;
        } else {
          const planned = await safePlan({
            goal,
            url: page.url(),
            observation: { ...obs, consoleErrors, pageErrors, failedRequests },
            history,
            step: i + 1,
            maxSteps: limit,
            naturalStep: scripted?.text || null,
          });
          action = planned.action;
        }

        // Soft-resolve notes that are really natural steps
        if (action?.type === 'note' && action.text) {
          action = resolveNaturalStep(action.text, { interactiveElements: obs.interactiveElements, url: page.url() });
        }

        try {
          await executeAction(page, action, { allowDestructive, interactiveElements: obs.interactiveElements || [] });
          history.push({ step: i + 1, action, extracted: action._extracted || undefined });
        } catch (err) {
          actionFailures.push({ step: i + 1, action, error: String(err?.message || err) });
          history.push({ step: i + 1, action, error: String(err?.message || err) });
        }

        obs = await collectObservation(page);
        if (action.type === 'done' || action.type === 'fail' || action.type === 'ask_user') {
          break;
        }
      }
    }

    if (captureScreenshot) {
      const finalShot = path.join(evidenceDir, 'step-final.png');
      await page.screenshot({ path: finalShot, fullPage: false }).catch(() => {});
      screenshots.push({ label: 'final', path: finalShot });
    }

    // Soft-filter favicon / pure third-party noise from console for ok decision
    const hardConsole = consoleErrors.filter((e) => !/favicon|cors policy|third-party/i.test(String(e)));
    const hardHttp = failedRequests.filter((r) => Number(r.status) >= 400 && !/favicon\.ico/i.test(String(r.url || '')));
    const hasRuntimeError =
      hardConsole.length > 0 ||
      pageErrors.length > 0 ||
      hardHttp.some((r) => Number(r.status) >= 500) ||
      actionFailures.length > 0;

    const uiFindings = [];
    if (obs.bodyEmpty) uiFindings.push({ code: 'BLANK_PAGE', message: 'Body appears empty / blank page' });
    if (obs.horizontalOverflow) uiFindings.push({ code: 'HORIZONTAL_OVERFLOW', message: 'Horizontal overflow detected' });
    if (obs.spinnerVisible) uiFindings.push({ code: 'SPINNER_VISIBLE', message: 'Loading spinner still visible' });

    const assertionResults = evaluateAssertions(assertions || [], {
      observation: obs,
      consoleErrors: hardConsole,
      pageErrors,
      failedRequests: hardHttp,
      actionFailures,
      finalUrl: page.url(),
    });
    // Default health assertion for verify-error when none provided
    if ((!assertions || !assertions.length) && mode === 'verify-error') {
      assertionResults.push({
        claim: 'Page is not blank and has no hard runtime errors',
        passed: !hasRuntimeError && !obs.bodyEmpty,
        detail: hasRuntimeError ? 'Runtime errors present' : (obs.bodyEmpty ? 'Blank page' : 'ok'),
      });
    }

    const assertFailed = assertionResults.some((a) => !a.passed);
    const ok = !hasRuntimeError && !assertFailed && uiFindings.filter((f) => f.code === 'BLANK_PAGE').length === 0;

    return {
      ok,
      mode,
      finalUrl: page.url(),
      stepsExecuted,
      summary: ok
        ? `Browser verification passed on ${page.url()}`
        : `Issues detected on ${page.url()}: ${hardConsole.length} console errors, ${pageErrors.length} page errors, ${hardHttp.length} failed requests, ${actionFailures.length} action failures, ui=${uiFindings.length}`,
      failureClass: hasRuntimeError ? 'browser_runtime_or_network_error' : (assertFailed ? 'assertion_failed' : (uiFindings.length ? 'ui_quality' : null)),
      assertions: assertionResults,
      uiFindings,
      errors: {
        consoleErrors: hardConsole,
        pageErrors,
        failedRequests: hardHttp,
        actionFailures
      },
      // flat arrays for App Builder integration
      consoleErrors: hardConsole,
      pageErrors,
      failedRequests: hardHttp,
      actionFailures,
      screenshots,
      history,
      plannerDegraded,
      domSummary: {
        title: obs.title,
        visibleTextSnippet: obs.visibleTextSnippet,
        interactiveCount: obs.interactiveCount,
        bodyEmpty: !!obs.bodyEmpty,
        horizontalOverflow: !!obs.horizontalOverflow,
        spinnerVisible: !!obs.spinnerVisible,
      },
      evidence: {
        screenshots
      }
    };
  } finally {
    if (context) await context.close().catch(() => {});
    if (browser && ownsBrowser) await browser.close().catch(() => {});
    else if (releaseShared) releaseShared();
  }
}
