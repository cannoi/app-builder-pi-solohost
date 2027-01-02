/**
 * Deterministic Product-Using Agent (Zero AI Calls for Standard Flows).
 *
 * Uses existing local Playwright Chromium to actually USE a built product app:
 * - Opens preview/local URL (strictly localhost / 127.0.0.1 / explicit allowed origin)
 * - Captures console errors, page errors, HTTP >= 400 requests
 * - Audits Zero-AI-Cost Runtime (blocks/flags unexpected calls to external AI providers)
 * - Inspects DOM & accessibility landmarks (headings, nav, buttons, forms, states)
 * - Exercises navigation tabs/links safely (skips destructive/external actions)
 * - Safely creates a synthetic `__autotest_` record via visible form (if present),
 *   verifies it appears in DOM, RELOADS the page to prove real persistence, and
 *   cleans up only its own `__autotest_` record when a matching delete action exists
 * - Checks desktop (1280x800) & mobile (390x844) horizontal overflow / layout health
 *
 * Honest rules:
 * - Opening preview or HTTP 200 alone is NEVER reported as PASS for CRUD persistence.
 * - Never touches real user data or clicks pay/email/external links.
 * - Returns aiCallsUsed: 0 when run deterministically.
 */
import fs from 'node:fs';
import path from 'node:path';
import { detectChromiumSync } from '../engineering/config.js';

const AI_PROVIDER_HOST_RE = /(?:^|\.)(?:openrouter\.ai|api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.groq\.com|api\.deepseek\.com|api\.mistral\.ai|api\.together\.xyz|api\.cerebras\.ai|api\.cohere\.ai|integrate\.api\.nvidia\.com|api\.sambanova\.ai)$/i;
const SOURCE_AI_URL_RE = /https?:\/\/(?:openrouter\.ai|api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.groq\.com|api\.deepseek\.com|api\.mistral\.ai|api\.together\.xyz|api\.cerebras\.ai)/i;
const DESTRUCTIVE_ACTION_RE = /\b(pay|payment|checkout|purchase|buy now|send email|send mail|invite|publish|deploy|logout|sign out|reset database|drop table|wipe|purge|delete all|xóa tất cả|thanh toán|gửi email|đăng xuất)\b/i;
const CREATE_SUBMIT_RE = /\b(add|create|save|submit|new|register|record|log|thêm|tạo|lưu|gửi|đăng ký)\b/i;

export const TEST_PREFIX = '__autotest_';

export function isSafeLocalTarget(rawUrl = '', { allowedHosts = [] } = {}) {
  try {
    const u = new URL(String(rawUrl || ''));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true;
    return allowedHosts.some((h) => String(h || '').toLowerCase() === host);
  } catch {
    return false;
  }
}

/**
 * Deterministic static scan: verifies a generated product app does not bake in
 * unexpected external AI API calls during normal runtime.
 */
export function auditZeroAiRuntimeSource(sourceDir = '') {
  const hits = [];
  if (!sourceDir || !fs.existsSync(sourceDir)) {
    return { checked: false, zeroAiRuntimeCost: null, hits: [] };
  }
  const skipDirs = new Set(['node_modules', '.git', 'data', 'dist', 'build', '.next', 'snapshots', 'tests']);
  const exts = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.html', '.py']);
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (skipDirs.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (exts.has(path.extname(ent.name).toLowerCase())) {
        let stat;
        try { stat = fs.statSync(full); } catch { continue; }
        if (stat.size > 512 * 1024) continue;
        let text = '';
        try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
        const m = text.match(SOURCE_AI_URL_RE);
        if (m) {
          hits.push({ file: path.relative(sourceDir, full).replace(/\\/g, '/'), match: m[0] });
        }
      }
    }
  };
  walk(sourceDir);
  return {
    checked: true,
    zeroAiRuntimeCost: hits.length === 0,
    hits: hits.slice(0, 12),
  };
}

function buildSyntheticValue(input) {
  const tag = `${TEST_PREFIX}${Date.now().toString(36).slice(-5)}`;
  const type = String(input.type || 'text').toLowerCase();
  const hint = `${input.name || ''} ${input.id || ''} ${input.placeholder || ''} ${input.ariaLabel || ''}`.toLowerCase();
  if (type === 'email' || /email/.test(hint)) return `${tag}@example.test`;
  if (type === 'tel' || /phone|sdt|tel/.test(hint)) return '0900000001';
  if (type === 'number' || type === 'range') {
    const min = Number(input.min);
    return Number.isFinite(min) && min > 0 ? String(min) : '2';
  }
  if (type === 'date') return new Date().toISOString().slice(0, 10);
  if (type === 'url') return 'https://example.test';
  return `Test ${tag}`;
}

export async function runProductUserAgent({
  url,
  sourceDir = '',
  allowedHosts = [],
  exerciseCrud = true,
  exerciseNavigation = true,
  checkResponsive = true,
  captureScreenshots = false,
  evidenceDir = null,
  timeoutMs = 25_000,
} = {}) {
  const startedAt = Date.now();
  const checks = [];
  const consoleErrors = [];
  const pageErrors = [];
  const failedRequests = [];
  const aiRequestsObserved = [];
  const screenshots = [];
  const navVisited = [];
  const responsiveIssues = [];

  const staticAiAudit = sourceDir ? auditZeroAiRuntimeSource(sourceDir) : { checked: false, zeroAiRuntimeCost: null, hits: [] };
  if (staticAiAudit.checked) {
    checks.push({
      id: 'zero_ai_static',
      label: 'Zero AI runtime cost (source audit)',
      status: staticAiAudit.zeroAiRuntimeCost ? 'PASS' : 'WARN',
      detail: staticAiAudit.zeroAiRuntimeCost
        ? 'No external AI provider API calls found in app source.'
        : `Found optional/hardcoded AI API endpoint(s): ${staticAiAudit.hits.map((h) => h.file).join(', ')}`,
    });
  }

  if (!isSafeLocalTarget(url, { allowedHosts })) {
    return {
      ok: false,
      verdict: 'NOT_TESTED',
      url: String(url || ''),
      reason: 'Target URL is outside allowed local preview scope.',
      aiCallsUsed: 0,
      persistenceVerified: false,
      zeroAiRuntimeCost: staticAiAudit.zeroAiRuntimeCost,
      checks,
      durationMs: Date.now() - startedAt,
    };
  }

  let playwright;
  try {
    playwright = await import('playwright');
  } catch (err) {
    return {
      ok: null,
      verdict: 'NOT_TESTED',
      url,
      reason: `Playwright unavailable: ${String(err?.message || err).slice(0, 120)}`,
      aiCallsUsed: 0,
      persistenceVerified: false,
      zeroAiRuntimeCost: staticAiAudit.zeroAiRuntimeCost,
      checks,
      durationMs: Date.now() - startedAt,
    };
  }

  let browser = null;
  let persistenceVerified = null;
  let crudAttempted = false;
  let createdMarker = '';

  try {
    if (captureScreenshots && evidenceDir) {
      fs.mkdirSync(evidenceDir, { recursive: true });
    }
    const detectedExe = detectChromiumSync();
    browser = await playwright.chromium.launch({
      ...(detectedExe ? { executablePath: detectedExe } : {}),
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'],
    });
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    page.setDefaultTimeout(Math.min(15_000, Math.max(4000, timeoutMs)));

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        if (!/favicon\.ico/i.test(text)) consoleErrors.push(text.slice(0, 260));
      }
    });
    page.on('pageerror', (err) => pageErrors.push(String(err?.message || err).slice(0, 260)));
    page.on('response', (res) => {
      try {
        const status = res.status();
        const rUrl = res.url();
        if (status >= 400 && !/favicon\.ico/i.test(rUrl)) {
          failedRequests.push({ status, url: rUrl.slice(0, 200) });
        }
      } catch {}
    });
    page.on('request', (req) => {
      try {
        const host = new URL(req.url()).hostname;
        if (AI_PROVIDER_HOST_RE.test(host)) {
          aiRequestsObserved.push({ host, url: req.url().slice(0, 160) });
        }
      } catch {}
    });

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForTimeout(350);

    // 1. Real DOM & Accessibility Snapshot
    const domInfo = await page.evaluate(() => {
      const doc = globalThis.document;
      const win = globalThis.window;
      const bodyText = (doc.body?.innerText || '').trim();
      const headings = doc.querySelectorAll('h1, h2, h3').length;
      const buttons = doc.querySelectorAll('button, [role="button"]').length;
      const forms = doc.querySelectorAll('form').length;
      const inputs = doc.querySelectorAll('input:not([type="hidden"]), textarea, select').length;
      const navItems = doc.querySelectorAll('nav a, nav button, [role="tab"]').length;
      const hasOverflow = doc.documentElement.scrollWidth > win.innerWidth + 2;
      const hasEmptyState = /empty|no items|no data|nothing yet|chưa có|trống/i.test(bodyText);
      const hasErrorBanner = /something went wrong|fatal error|traceback|cannot read properties|undefined is not/i.test(bodyText);
      return {
        title: doc.title || '',
        textLen: bodyText.length,
        headings,
        buttons,
        forms,
        inputs,
        navItems,
        hasOverflow,
        hasEmptyState,
        hasErrorBanner,
      };
    });

    const renderOk = domInfo.textLen > 0 && !domInfo.hasErrorBanner && pageErrors.length === 0;
    checks.push({
      id: 'initial_render',
      label: 'App renders usable interface',
      status: renderOk ? 'PASS' : 'FAIL',
      detail: `title="${domInfo.title}", text=${domInfo.textLen} chars, headings=${domInfo.headings}, buttons=${domInfo.buttons}, forms=${domInfo.forms}, inputs=${domInfo.inputs}`,
    });

    if (captureScreenshots && evidenceDir) {
      const p = path.join(evidenceDir, 'product-desktop.png');
      await page.screenshot({ path: p, fullPage: false }).catch(() => {});
      if (fs.existsSync(p)) screenshots.push(p);
    }

    // 2. Navigation / tab traversal (safe local links/tabs only)
    if (exerciseNavigation && domInfo.navItems > 0) {
      const navCount = await page.locator('nav a, nav button, [role="tab"]').count();
      const maxClicks = Math.min(5, navCount);
      for (let i = 0; i < maxClicks; i += 1) {
        const el = page.locator('nav a, nav button, [role="tab"]').nth(i);
        const visible = await el.isVisible().catch(() => false);
        if (!visible) continue;
        const label = String((await el.innerText().catch(() => '')) || '').trim().slice(0, 48);
        const href = await el.getAttribute('href').catch(() => null);
        if (href && /^https?:\/\//i.test(href) && !isSafeLocalTarget(href, { allowedHosts })) continue;
        if (DESTRUCTIVE_ACTION_RE.test(label)) continue;
        await el.click({ timeout: 3000 }).catch(() => {});
        await page.waitForTimeout(180);
        navVisited.push(label || `nav-${i + 1}`);
      }
      checks.push({
        id: 'navigation',
        label: 'Navigation & tabs respond without crashing',
        status: pageErrors.length === 0 ? 'PASS' : 'FAIL',
        detail: navVisited.length ? `Visited: ${navVisited.join(', ')}` : 'No visible local nav items clicked.',
      });
    }

    // 3. Safe CRUD exercise + reload persistence proof
    if (exerciseCrud) {
      const forms = page.locator('form');
      const fCount = await forms.count();
      for (let f = 0; f < Math.min(3, fCount); f += 1) {
        const form = forms.nth(f);
        if (!(await form.isVisible().catch(() => false))) continue;
        const submitBtn = form.locator('button[type="submit"], input[type="submit"], button:not([type="button"])').first();
        const btnText = String((await submitBtn.innerText().catch(() => '')) || '').trim();
        if (DESTRUCTIVE_ACTION_RE.test(btnText)) continue;
        if (btnText && !CREATE_SUBMIT_RE.test(btnText) && fCount > 1) continue;

        const fieldMeta = await form.evaluate((el) => {
          const out = [];
          const fields = el.querySelectorAll('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="password"]), textarea');
          fields.forEach((inp, idx) => {
            const style = globalThis.window.getComputedStyle(inp);
            if (style.display === 'none' || style.visibility === 'hidden' || inp.disabled || inp.readOnly) return;
            out.push({
              idx,
              tag: inp.tagName.toLowerCase(),
              type: inp.getAttribute('type') || 'text',
              name: inp.getAttribute('name') || '',
              id: inp.id || '',
              placeholder: inp.getAttribute('placeholder') || '',
              ariaLabel: inp.getAttribute('aria-label') || '',
              min: inp.getAttribute('min') || '',
              required: inp.hasAttribute('required'),
            });
          });
          return out;
        });

        if (!fieldMeta.length) continue;
        crudAttempted = true;
        const visibleInputs = form.locator('input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="password"]), textarea');
        for (const fm of fieldMeta.slice(0, 6)) {
          const val = buildSyntheticValue(fm);
          if (!createdMarker && fm.type === 'text') createdMarker = val;
          const target = visibleInputs.nth(fm.idx);
          if (await target.isVisible().catch(() => false)) {
            await target.fill(val, { timeout: 3000 }).catch(() => {});
          }
        }
        // Pick first valid non-empty <select> option if required
        const selects = form.locator('select');
        const sCount = await selects.count();
        for (let s = 0; s < Math.min(3, sCount); s += 1) {
          const sel = selects.nth(s);
          if (!(await sel.isVisible().catch(() => false))) continue;
          const chosen = await sel.evaluate((el) => {
            const opt = [...el.options].find((o) => !o.disabled && String(o.value || '').trim() !== '');
            return opt ? opt.value : null;
          }).catch(() => null);
          if (chosen) await sel.selectOption(chosen).catch(() => {});
        }

        if (createdMarker && (await submitBtn.isVisible().catch(() => false))) {
          await submitBtn.click({ timeout: 4000 }).catch(() => {});
          await page.waitForTimeout(450);
          const beforeReloadHas = await page.evaluate((m) => (globalThis.document.body?.innerText || '').includes(m), createdMarker);
          if (beforeReloadHas) {
            await page.reload({ waitUntil: 'domcontentloaded', timeout: timeoutMs });
            await page.waitForTimeout(400);
            const afterReloadHas = await page.evaluate((m) => (globalThis.document.body?.innerText || '').includes(m), createdMarker);
            persistenceVerified = afterReloadHas;
            checks.push({
              id: 'crud_create_persist',
              label: 'Create data & verify it persists after refresh',
              status: afterReloadHas ? 'PASS' : 'FAIL',
              detail: afterReloadHas
                ? `Synthetic record "${createdMarker}" saved and survived page reload.`
                : `Synthetic record "${createdMarker}" appeared before reload but disappeared after refresh.`,
            });
            // Safe cleanup: only click a delete button scoped inside the element containing createdMarker
            const cleaned = await page.evaluate((m) => {
              const all = [...globalThis.document.querySelectorAll('tr, li, article, [data-id], .card, .item')];
              const row = all.find((el) => (el.innerText || '').includes(m) && el.querySelector('button'));
              if (!row) return false;
              const delBtn = [...row.querySelectorAll('button')].find((b) => /delete|remove|xóa/i.test(`${b.innerText} ${b.title || ''} ${b.getAttribute('aria-label') || ''}`));
              if (!delBtn) return false;
              delBtn.click();
              return true;
            }, createdMarker).catch(() => false);
            if (cleaned) {
              await page.waitForTimeout(350);
              const stillThere = await page.evaluate((m) => (globalThis.document.body?.innerText || '').includes(m), createdMarker);
              checks.push({
                id: 'crud_delete_cleanup',
                label: 'Delete synthetic test record cleanly',
                status: !stillThere ? 'PASS' : 'WARN',
                detail: !stillThere ? 'Synthetic test record deleted cleanly.' : 'Delete button clicked; record still visible (may require confirmation).',
              });
            }
          } else {
            persistenceVerified = false;
            checks.push({
              id: 'crud_create_persist',
              label: 'Create data & verify it persists after refresh',
              status: 'WARN',
              detail: `Form submitted with "${createdMarker}" but value was not found in DOM.`,
            });
          }
          break;
        }
      }
      if (!crudAttempted) {
        checks.push({
          id: 'crud_create_persist',
          label: 'Create data & verify persistence',
          status: 'NOT_TESTED',
          detail: 'No visible safe create form found on initial screen.',
        });
      }
    }

    // 4. Responsive overflow check (desktop + mobile)
    if (checkResponsive) {
      if (domInfo.hasOverflow) responsiveIssues.push('desktop-1280x800 horizontal overflow');
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(200);
      const mobileOverflow = await page.evaluate(() => globalThis.document.documentElement.scrollWidth > globalThis.window.innerWidth + 2);
      if (mobileOverflow) responsiveIssues.push('mobile-390x844 horizontal overflow');
      if (captureScreenshots && evidenceDir) {
        const p = path.join(evidenceDir, 'product-mobile.png');
        await page.screenshot({ path: p, fullPage: false }).catch(() => {});
        if (fs.existsSync(p)) screenshots.push(p);
      }
      checks.push({
        id: 'responsive_layout',
        label: 'Desktop & mobile layout check',
        status: responsiveIssues.length === 0 ? 'PASS' : 'WARN',
        detail: responsiveIssues.length === 0 ? 'No horizontal overflow on 1280x800 or 390x844.' : responsiveIssues.join('; '),
      });
    }

    // 5. Runtime errors & Zero AI network calls
    const zeroAiNetwork = aiRequestsObserved.length === 0;
    checks.push({
      id: 'zero_ai_runtime',
      label: 'Runs with zero external AI calls',
      status: zeroAiNetwork ? 'PASS' : 'WARN',
      detail: zeroAiNetwork
        ? '0 outbound calls to AI provider APIs while using the app.'
        : `Observed ${aiRequestsObserved.length} outbound AI request(s): ${aiRequestsObserved.map((x) => x.host).join(', ')}`,
    });

    checks.push({
      id: 'runtime_errors',
      label: 'No runtime, console, or HTTP errors',
      status: (pageErrors.length === 0 && consoleErrors.length === 0 && failedRequests.length === 0) ? 'PASS' : 'FAIL',
      detail: `pageErrors=${pageErrors.length}, consoleErrors=${consoleErrors.length}, failedHttp=${failedRequests.length}`,
    });

    const hasFail = checks.some((c) => c.status === 'FAIL');
    const hasWarn = checks.some((c) => c.status === 'WARN');
    const verdict = hasFail ? 'FAIL' : (hasWarn ? 'WARN' : 'PASS');

    return {
      ok: !hasFail,
      verdict,
      url,
      title: domInfo.title,
      aiCallsUsed: 0,
      persistenceVerified,
      zeroAiRuntimeCost: zeroAiNetwork && (staticAiAudit.zeroAiRuntimeCost !== false),
      navVisited,
      responsiveIssues,
      consoleErrors,
      pageErrors,
      failedRequests,
      aiRequestsObserved,
      staticAiAudit,
      checks,
      screenshots,
      interactionVerified: navVisited.length > 0 || persistenceVerified === true,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      verdict: 'FAIL',
      url,
      error: String(err?.message || err).slice(0, 300),
      aiCallsUsed: 0,
      persistenceVerified: false,
      zeroAiRuntimeCost: staticAiAudit.zeroAiRuntimeCost,
      checks,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

export default {
  TEST_PREFIX,
  isSafeLocalTarget,
  auditZeroAiRuntimeSource,
  runProductUserAgent,
};
