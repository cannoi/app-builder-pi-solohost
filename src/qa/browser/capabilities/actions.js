/**
 * Unified Browser QA Capability — Deterministic Actions, Heuristics & Full-Stack Form Probe.
 */
import { guardActionSafety } from './safety.js';
import { verifyDarkModeInPage } from './theme.js';

function cssEscape(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export async function runNaturalAction(page, action = {}, { allowDestructive = false, interactiveElements = [] } = {}) {
  const safety = guardActionSafety({
    kind: action.type || action.kind,
    selector: action.selector,
    text: action.text || action.targetHint,
    label: action.label,
    url: action.url,
    allowDestructive,
  });
  if (!safety.allowed) {
    const err = new Error(safety.reason);
    err.code = safety.code;
    err.needsConfirmation = Boolean(safety.needsConfirmation);
    throw err;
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

export async function runThemeAction(page, action = {}, { setReloadActive = null } = {}) {
  const tc = await verifyDarkModeInPage(page, {
    targets: action.targets,
    reloadCheck: action.reloadCheck !== false,
    minContrast: Number(action.minContrast || 4.5),
    onBeforeReload: () => { setReloadActive?.(true); },
    onAfterReload: () => { setReloadActive?.(false); },
  }).catch(() => null);
  if (!tc) {
    return {
      outcome: {
        kind: 'theme_toggle',
        performed: false,
        target: '',
        changed: false,
        styleChanged: false,
        colorChanged: false,
        note: 'Theme toggle check failed to execute',
      },
      themeContract: null,
    };
  }
  return {
    outcome: {
      kind: 'theme_toggle',
      performed: Boolean(tc.performed),
      target: tc.accessibleLabel || 'theme-toggle',
      changed: Boolean(tc.domChanged || tc.visualChanged),
      styleChanged: Boolean(tc.domChanged || tc.visualChanged),
      colorChanged: Boolean(tc.visualChanged),
      beforeStyle: tc.before || null,
      afterStyle: tc.after || null,
      note: tc.reason || '',
    },
    themeContract: tc,
  };
}

export async function runHeuristicInteraction(page, baseUrl = '', { maxClicks = 8, allowDestructive = false } = {}) {
  if (typeof page?.evaluate !== 'function' || typeof page?.$$ !== 'function') {
    return { clicks: [], skipped: 'no_page_evaluate' };
  }
  const results = [];
  const handles = await page.$$('button, [role=button], input[type=button]').catch(() => []);
  let clicks = 0;
  for (const h of handles) {
    if (clicks >= maxClicks) break;
    const info = await h.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const st = window.getComputedStyle(el);
      return {
        text: (el.getAttribute('aria-label') || el.innerText || el.value || '').trim().slice(0, 60),
        visible: r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none',
        disabled: el.disabled || el.getAttribute('aria-disabled') === 'true',
        inForm: Boolean(el.closest('form')) && (el.type === 'submit' || !el.type || el.getAttribute('type') === null),
      };
    }).catch(() => null);
    if (!info || !info.visible || info.disabled || info.inForm) continue;
    const safety = guardActionSafety({ kind: 'click', text: info.text, allowDestructive });
    if (!safety.allowed) continue;
    clicks += 1;
    const beforeLen = await page.evaluate(() => (document.body?.innerHTML || '').length).catch(() => 0);
    let error = null;
    try { await h.click({ timeout: 2000 }); } catch (err) { error = String(err?.message || err).slice(0, 140); }
    await page.waitForTimeout?.(250).catch(() => {});
    const afterLen = await page.evaluate(() => (document.body?.innerHTML || '').length).catch(() => 0);
    const curUrl = typeof page.url === 'function' ? page.url() : baseUrl;
    if (baseUrl && curUrl && !curUrl.startsWith(new URL(baseUrl).origin)) {
      await page.goBack?.({ timeout: 4000 }).catch(() => {});
    }
    results.push({ control: info.text || '(unnamed)', changed: afterLen !== beforeLen || curUrl !== baseUrl, error });
  }
  return { clicks: results };
}

export default {
  runNaturalAction,
  runThemeAction,
  runHeuristicInteraction,
};
