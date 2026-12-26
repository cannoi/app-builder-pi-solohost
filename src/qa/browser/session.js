/**
 * Interactive Browser QA Session Manager (v1.37.0 — Phase 3).
 *
 * Exposes the 12 real Playwright-backed interactive browser tools for both the
 * Unified Agent (`action-loop.js`) and AI Panel (`panel/tools.js`):
 *   browser_start, browser_navigate, browser_click, browser_fill, browser_select,
 *   browser_submit, browser_scroll, browser_screenshot, browser_console,
 *   browser_network, browser_assert, browser_close
 *
 * Built directly on the singleton Chromium pool (`src/qa/browser/engine.js`) and
 * existing QA capabilities (`telemetry.js`, `screenshot.js`, `safety.js`, `evidence.js`).
 * - No fake PASS: missing Playwright/Chromium returns NOT_TESTED (origin: ENVIRONMENT).
 * - Loopback-only URL guard by default (blocks SSRF / file:// / javascript: / metadata IPs).
 * - Idle TTL cleanup and explicit `closeAllBrowserSessions()` for graceful shutdown.
 * - Automatically writes structured evidence summaries into the active Task Context.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireSharedBrowser, releaseSharedBrowser, VIEWPORT_PRESETS } from './engine.js';
import { attachTelemetryCollectors, isSameOrigin } from './capabilities/telemetry.js';
import { safeCaptureScreenshot } from './capabilities/screenshot.js';
import { guardActionSafety } from './capabilities/safety.js';
import {
  classifyIssueSeverity,
  createEvidenceCheck,
  createEvidenceEnvelope,
} from '../evidence.js';
import { updateTaskProgress, appendTaskEvent, getActiveTaskContext } from '../../agent/task-context.js';
import { redactText, redactDeep } from '../../panel/redact.js';

export const BROWSER_TOOL_NAMES = Object.freeze([
  'browser_start',
  'browser_navigate',
  'browser_click',
  'browser_fill',
  'browser_select',
  'browser_submit',
  'browser_scroll',
  'browser_screenshot',
  'browser_console',
  'browser_network',
  'browser_assert',
  'browser_close',
]);

const DEFAULT_IDLE_TTL_MS = Number(process.env.BROWSER_SESSION_IDLE_MS || 5 * 60 * 1000);
const MAX_CONSOLE_LOGS = 200;
const MAX_NETWORK_LOG = 250;
const SESSIONS = new Map(); // sessionId -> SessionRecord

function isLoopbackHost(hostname = '') {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

function isBlockedMetadataOrPrivateHost(hostname = '') {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'metadata.google.internal' || h === 'metadata' || h === '169.254.169.254' || h === '100.100.100.200') return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^fc|^fd|^fe80:/i.test(h)) return true;
  return false;
}

/**
 * Validate a browser target URL. Enforces http(s) and loopback-only by default.
 */
export function validateBrowserUrl(rawUrl, { allowExternal = false } = {}) {
  const s = String(rawUrl || '').trim();
  if (!s) return { ok: false, code: 'INVALID_URL', reason: 'URL is required' };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, code: 'INVALID_URL', reason: `Malformed URL: ${s.slice(0, 120)}` };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'FORBIDDEN_URL', reason: `Protocol ${parsed.protocol} is not allowed` };
  }
  if (isLoopbackHost(parsed.hostname)) {
    return { ok: true, url: parsed.toString(), origin: parsed.origin, loopback: true };
  }
  if (isBlockedMetadataOrPrivateHost(parsed.hostname)) {
    return { ok: false, code: 'FORBIDDEN_URL', reason: `Private/metadata host blocked: ${parsed.hostname}` };
  }
  if (!allowExternal) {
    return { ok: false, code: 'FORBIDDEN_URL', reason: `External host blocked by default (loopback preview only): ${parsed.hostname}` };
  }
  return { ok: true, url: parsed.toString(), origin: parsed.origin, loopback: false };
}

function touchSession(session) {
  if (!session) return;
  session.lastActivityAt = Date.now();
  if (session.idleTimer) clearTimeout(session.idleTimer);
  session.idleTimer = setTimeout(() => {
    closeSessionInternal(session.id, { reason: 'idle_timeout' }).catch(() => {});
  }, session.idleTtlMs);
  if (typeof session.idleTimer.unref === 'function') session.idleTimer.unref();
}

function getSessionOrError(sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return { error: { ok: false, code: 'SESSION_REQUIRED', error: 'sessionId is required' } };
  const session = SESSIONS.get(id);
  if (!session) return { error: { ok: false, code: 'SESSION_NOT_FOUND', error: `Browser session not found: ${id}` } };
  touchSession(session);
  return { session };
}

async function resolveLocator(page, { selector, text, label, placeholder, role, name } = {}) {
  if (selector && typeof selector === 'string' && selector.trim()) {
    return page.locator(selector.trim()).first();
  }
  if (role && typeof role === 'string') {
    return page.getByRole(role.trim(), name || text ? { name: String(name || text), exact: false } : {}).first();
  }
  if (label && typeof label === 'string') {
    return page.getByLabel(label.trim(), { exact: false }).first();
  }
  if (placeholder && typeof placeholder === 'string') {
    return page.getByPlaceholder(placeholder.trim(), { exact: false }).first();
  }
  if (text && typeof text === 'string') {
    return page.getByText(text.trim(), { exact: false }).first();
  }
  return null;
}

async function quickObserve(page) {
  try {
    const [url, title] = await Promise.all([
      Promise.resolve(page.url?.() || ''),
      page.title?.().catch(() => ''),
    ]);
    const textSample = await page.evaluate(() => String(document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 280)).catch(() => '');
    return { url, title, textSample: redactText(textSample) };
  } catch {
    return { url: '', title: '', textSample: '' };
  }
}

function classifyNavigationError(err) {
  const msg = String(err?.message || err || 'Navigation failed');
  if (/ERR_CONNECTION_REFUSED|ECONNREFUSED|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|ERR_ADDRESS_UNREACHABLE/i.test(msg)) {
    return { origin: 'ENVIRONMENT', verdict: 'BLOCKED', code: 'ENVIRONMENT_UNREACHABLE', message: msg };
  }
  return { origin: 'APP', verdict: 'FAIL', code: 'NAVIGATION_FAILED', message: msg };
}

async function navigateSession(session, rawUrl, { waitUntil = 'domcontentloaded', timeoutMs = 15000 } = {}) {
  const check = validateBrowserUrl(rawUrl, { allowExternal: session.allowExternal });
  if (!check.ok) {
    return { ok: false, code: check.code, error: check.reason };
  }
  const safety = guardActionSafety({ kind: 'navigate', url: check.url, allowDestructive: true });
  if (!safety.allowed) {
    return { ok: false, code: safety.code, error: safety.reason };
  }
  session.baseUrl = check.origin;
  const started = Date.now();
  try {
    const resp = await session.page.goto(check.url, {
      waitUntil: ['load', 'domcontentloaded', 'networkidle', 'commit'].includes(waitUntil) ? waitUntil : 'domcontentloaded',
      timeout: Math.max(2000, Math.min(60_000, Number(timeoutMs || 15000))),
    });
    const status = typeof resp?.status === 'function' ? resp.status() : null;
    const obs = await quickObserve(session.page);
    session.currentUrl = obs.url || check.url;
    session.actions.push({ tool: 'navigate', url: check.url, status, ok: status == null || status < 500, at: new Date().toISOString() });
    if (status != null && status >= 500) {
      session.checks.push(createEvidenceCheck({
        id: `browser_session:http_${status}`,
        criterionId: 'boot_ui',
        layer: 'browser',
        verdict: 'FAIL',
        severity: 'BLOCKER',
        origin: 'APP',
        relation: 'IN_SCOPE',
        route: check.url,
        detail: `Navigation to ${check.url} returned HTTP ${status}`,
        durationMs: Date.now() - started,
      }));
      return { ok: false, code: 'HTTP_5XX', status, ...obs, durationMs: Date.now() - started };
    }
    return { ok: true, status, ...obs, durationMs: Date.now() - started };
  } catch (err) {
    const cls = classifyNavigationError(err);
    session.checks.push(createEvidenceCheck({
      id: 'browser_session:navigate',
      criterionId: 'boot_ui',
      layer: 'browser',
      verdict: cls.verdict,
      severity: cls.origin === 'ENVIRONMENT' ? 'INFO' : 'BLOCKER',
      origin: cls.origin,
      relation: 'IN_SCOPE',
      kind: 'navigation_failed',
      route: check.url,
      detail: redactText(cls.message).slice(0, 400),
      durationMs: Date.now() - started,
    }));
    session.actions.push({ tool: 'navigate', url: check.url, ok: false, error: cls.code, at: new Date().toISOString() });
    return {
      ok: false,
      code: cls.code,
      origin: cls.origin,
      verdict: cls.verdict,
      error: redactText(cls.message).slice(0, 400),
      durationMs: Date.now() - started,
    };
  }
}

export async function browserStart(args = {}, contextOpts = {}) {
  const allowExternal = Boolean(args.allowExternal ?? contextOpts.allowExternal ?? false);
  const initialUrl = String(args.url || contextOpts.defaultUrl || '').trim();
  if (initialUrl) {
    const check = validateBrowserUrl(initialUrl, { allowExternal });
    if (!check.ok) {
      return { ok: false, code: check.code, error: check.reason, sessionId: null };
    }
  }

  let browser;
  try {
    browser = await acquireSharedBrowser({ headless: args.headless !== false });
  } catch (err) {
    const code = String(err?.code || 'CHROMIUM_UNAVAILABLE');
    const detail = String(err?.message || err || 'Chromium unavailable').slice(0, 300);
    return {
      ok: false,
      sessionId: null,
      code,
      verdict: 'NOT_TESTED',
      origin: 'ENVIRONMENT',
      error: detail,
    };
  }

  const sessionId = `bs_${randomUUID().slice(0, 12)}`;
  const viewportKey = VIEWPORT_PRESETS[args.viewport] ? args.viewport : 'desktop';
  const preset = VIEWPORT_PRESETS[viewportKey];
  const evidenceDir = path.resolve(
    String(args.evidenceDir || contextOpts.evidenceDir || path.join(os.tmpdir(), 'solohost-browser-qa', sessionId)),
  );

  let context = null;
  let page = null;
  try {
    context = await browser.newContext({ ...preset, ignoreHTTPSErrors: true });
    page = await context.newPage();
  } catch (err) {
    releaseSharedBrowser();
    return {
      ok: false,
      sessionId: null,
      code: 'CONTEXT_CREATE_FAILED',
      verdict: 'NOT_TESTED',
      origin: 'ENVIRONMENT',
      error: String(err?.message || err).slice(0, 300),
    };
  }

  const baseOrigin = initialUrl ? new URL(initialUrl).origin : '';
  const telemetry = attachTelemetryCollectors(page, baseOrigin);
  const consoleLogs = [];
  const networkLog = [];

  page.on('console', (msg) => {
    try {
      const type = String(msg?.type?.() || 'log');
      const text = redactText(String(msg?.text?.() || '')).slice(0, 300);
      if (!text) return;
      consoleLogs.push({ type, text, at: new Date().toISOString() });
      if (consoleLogs.length > MAX_CONSOLE_LOGS) consoleLogs.shift();
    } catch { /* ignore */ }
  });

  page.on('response', (res) => {
    try {
      const url = redactText(String(res?.url?.() || '')).slice(0, 260);
      const req = res?.request?.();
      const method = String(req?.method?.() || 'GET');
      const status = Number(res?.status?.() || 0);
      const resourceType = String(req?.resourceType?.() || 'other');
      const session = SESSIONS.get(sessionId);
      const origin = session?.baseUrl || baseOrigin;
      const sameOrg = origin ? isSameOrigin(url, origin) : true;
      networkLog.push({
        method,
        url,
        status,
        ok: status >= 200 && status < 400,
        resourceType,
        isApi: sameOrg && /\/api(?:\/|$)/i.test(url),
        thirdParty: !sameOrg,
        at: new Date().toISOString(),
      });
      if (networkLog.length > MAX_NETWORK_LOG) networkLog.shift();
    } catch { /* ignore */ }
  });

  const baselineFps = args.baselineFingerprints instanceof Set
    ? args.baselineFingerprints
    : (Array.isArray(args.baselineFingerprints) ? new Set(args.baselineFingerprints.map(String)) : null);

  const session = {
    id: sessionId,
    projectId: args.projectId || contextOpts.projectId || null,
    taskId: args.taskId || contextOpts.taskId || null,
    viewport: viewportKey,
    allowExternal,
    evidenceDir,
    baseUrl: baseOrigin,
    currentUrl: '',
    context,
    page,
    telemetry,
    consoleLogs,
    networkLog,
    screenshots: [],
    checks: [],
    actions: [],
    baselineFingerprints: baselineFps,
    startedAt: Date.now(),
    lastActivityAt: Date.now(),
    idleTtlMs: Math.max(10_000, Math.min(30 * 60_000, Number(args.idleTtlMs || DEFAULT_IDLE_TTL_MS))),
    idleTimer: null,
    closed: false,
  };
  SESSIONS.set(sessionId, session);
  touchSession(session);

  let nav = null;
  if (initialUrl) {
    nav = await navigateSession(session, initialUrl, {
      waitUntil: args.waitUntil || 'domcontentloaded',
      timeoutMs: args.timeoutMs || 15000,
    });
  }

  return {
    ok: nav ? nav.ok : true,
    sessionId,
    viewport: viewportKey,
    url: nav?.url || '',
    title: nav?.title || '',
    ...(nav && !nav.ok ? { code: nav.code, verdict: nav.verdict, origin: nav.origin, error: nav.error } : {}),
  };
}

export async function browserNavigate(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  if (args.reload) {
    const started = Date.now();
    try {
      const resp = await session.page.reload({
        waitUntil: ['load', 'domcontentloaded', 'networkidle', 'commit'].includes(args.waitUntil) ? args.waitUntil : 'domcontentloaded',
        timeout: Math.max(2000, Math.min(60_000, Number(args.timeoutMs || 15000))),
      });
      const obs = await quickObserve(session.page);
      session.currentUrl = obs.url;
      session.actions.push({ tool: 'navigate', reload: true, url: obs.url, status: resp?.status?.() ?? null, ok: true, at: new Date().toISOString() });
      return { ok: true, reloaded: true, status: resp?.status?.() ?? null, ...obs, durationMs: Date.now() - started };
    } catch (err) {
      return { ok: false, code: 'RELOAD_FAILED', error: redactText(String(err?.message || err)).slice(0, 300), durationMs: Date.now() - started };
    }
  }
  return navigateSession(session, args.url, {
    waitUntil: args.waitUntil || 'domcontentloaded',
    timeoutMs: args.timeoutMs || 15000,
  });
}

export async function browserClick(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  const safety = guardActionSafety({
    kind: 'click',
    selector: args.selector || '',
    text: args.text || args.name || '',
    label: args.label || '',
    allowDestructive: Boolean(args.allowDestructive),
  });
  if (!safety.allowed) {
    return { ok: false, code: safety.code, needsConfirmation: true, error: safety.reason };
  }
  const loc = await resolveLocator(session.page, args);
  if (!loc) return { ok: false, code: 'SELECTOR_REQUIRED', error: 'Provide selector, text, role, or label' };
  const timeout = Math.max(1000, Math.min(30_000, Number(args.timeoutMs || 10_000)));
  try {
    await loc.click({ timeout });
    if (args.waitMs) await session.page.waitForTimeout(Math.min(5000, Math.max(0, Number(args.waitMs))));
    const obs = await quickObserve(session.page);
    session.currentUrl = obs.url;
    session.actions.push({ tool: 'click', target: args.selector || args.text || args.role, ok: true, at: new Date().toISOString() });
    return { ok: true, ...obs };
  } catch (err) {
    const msg = redactText(String(err?.message || err)).slice(0, 300);
    session.actions.push({ tool: 'click', target: args.selector || args.text || args.role, ok: false, error: msg, at: new Date().toISOString() });
    return { ok: false, code: 'CLICK_FAILED', error: msg };
  }
}

export async function browserFill(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  const loc = await resolveLocator(session.page, args);
  if (!loc) return { ok: false, code: 'SELECTOR_REQUIRED', error: 'Provide selector, label, or placeholder' };
  const timeout = Math.max(1000, Math.min(30_000, Number(args.timeoutMs || 10_000)));
  try {
    await loc.fill(String(args.value ?? ''), { timeout });
    session.actions.push({ tool: 'fill', target: args.selector || args.label || args.placeholder, ok: true, at: new Date().toISOString() });
    return { ok: true, url: session.page.url() };
  } catch (err) {
    const msg = redactText(String(err?.message || err)).slice(0, 300);
    session.actions.push({ tool: 'fill', target: args.selector || args.label || args.placeholder, ok: false, error: msg, at: new Date().toISOString() });
    return { ok: false, code: 'FILL_FAILED', error: msg };
  }
}

export async function browserSelect(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  const loc = await resolveLocator(session.page, args);
  if (!loc) return { ok: false, code: 'SELECTOR_REQUIRED', error: 'Provide selector or label' };
  const timeout = Math.max(1000, Math.min(30_000, Number(args.timeoutMs || 10_000)));
  try {
    const option = args.optionLabel !== undefined
      ? { label: String(args.optionLabel) }
      : (args.index !== undefined ? { index: Number(args.index) } : String(args.value ?? ''));
    const selected = await loc.selectOption(option, { timeout });
    if (args.waitMs) await session.page.waitForTimeout(Math.min(5000, Math.max(0, Number(args.waitMs))));
    session.actions.push({ tool: 'select', target: args.selector || args.label, ok: true, at: new Date().toISOString() });
    return { ok: true, selected };
  } catch (err) {
    const msg = redactText(String(err?.message || err)).slice(0, 300);
    return { ok: false, code: 'SELECT_FAILED', error: msg };
  }
}

export async function browserSubmit(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  const safety = guardActionSafety({
    kind: 'submit',
    selector: args.selector || '',
    text: args.buttonText || args.text || '',
    allowDestructive: Boolean(args.allowDestructive),
  });
  if (!safety.allowed) {
    return { ok: false, code: safety.code, needsConfirmation: true, error: safety.reason };
  }
  const timeout = Math.max(1000, Math.min(30_000, Number(args.timeoutMs || 10_000)));
  try {
    if (args.buttonText) {
      await session.page.getByRole('button', { name: String(args.buttonText), exact: false }).first().click({ timeout });
    } else if (args.selector) {
      const loc = session.page.locator(String(args.selector)).first();
      const tag = await loc.evaluate((el) => el.tagName?.toLowerCase() || '').catch(() => '');
      if (tag === 'form') {
        const submitted = await loc.evaluate((form) => {
          if (typeof form.requestSubmit === 'function') { form.requestSubmit(); return true; }
          const btn = form.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
          if (btn) { btn.click(); return true; }
          form.submit();
          return true;
        });
        if (!submitted) throw new Error('Form submission failed');
      } else {
        await loc.click({ timeout });
      }
    } else {
      const btn = session.page.locator('button[type="submit"], input[type="submit"], form button:not([type])').first();
      const count = await btn.count();
      if (count > 0) await btn.click({ timeout });
      else await session.page.keyboard.press('Enter');
    }
    if (args.waitMs) await session.page.waitForTimeout(Math.min(5000, Math.max(0, Number(args.waitMs))));
    else await session.page.waitForTimeout(150);
    await session.telemetry.flush(1000);
    const obs = await quickObserve(session.page);
    session.currentUrl = obs.url;
    session.actions.push({ tool: 'submit', target: args.selector || args.buttonText || 'form', ok: true, at: new Date().toISOString() });
    return { ok: true, ...obs };
  } catch (err) {
    const msg = redactText(String(err?.message || err)).slice(0, 300);
    session.actions.push({ tool: 'submit', target: args.selector || args.buttonText || 'form', ok: false, error: msg, at: new Date().toISOString() });
    return { ok: false, code: 'SUBMIT_FAILED', error: msg };
  }
}

export async function browserScroll(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  try {
    if (args.selector) {
      await session.page.locator(String(args.selector)).first().scrollIntoViewIfNeeded({ timeout: 8000 });
    } else {
      const dx = Number(args.deltaX || 0);
      const dy = Number(args.deltaY ?? 400);
      await session.page.evaluate(({ x, y }) => window.scrollBy(x, y), { x: dx, y: dy });
    }
    const pos = await session.page.evaluate(() => ({ scrollX: window.scrollX, scrollY: window.scrollY })).catch(() => ({ scrollX: 0, scrollY: 0 }));
    session.actions.push({ tool: 'scroll', ...pos, ok: true, at: new Date().toISOString() });
    return { ok: true, ...pos };
  } catch (err) {
    return { ok: false, code: 'SCROLL_FAILED', error: redactText(String(err?.message || err)).slice(0, 300) };
  }
}

export async function browserScreenshot(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  const safeLabel = String(args.label || `shot-${session.screenshots.length + 1}`).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48) || 'shot';
  const fileName = `${String(session.screenshots.length + 1).padStart(2, '0')}-${safeLabel}.png`;
  const targetPath = path.join(session.evidenceDir, fileName);
  const shot = await safeCaptureScreenshot(session.page, {
    targetPath,
    fullPage: args.fullPage !== false,
    wantDataUrl: Boolean(args.wantDataUrl),
  });
  if (shot.omittedReason) {
    return { ok: false, code: 'SCREENSHOT_OMITTED', reason: shot.omittedReason };
  }
  if (!shot.path) {
    return { ok: false, code: 'SCREENSHOT_FAILED', error: 'Unable to capture screenshot' };
  }
  const st = await fs.stat(shot.path).catch(() => null);
  const rec = { label: safeLabel, path: shot.path, bytes: st?.size || 0, at: new Date().toISOString() };
  session.screenshots.push(rec);
  session.actions.push({ tool: 'screenshot', label: safeLabel, path: shot.path, ok: true, at: rec.at });
  return { ok: true, ...rec, ...(shot.dataUrl ? { dataUrl: shot.dataUrl } : {}) };
}

export async function browserConsole(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  const summary = session.telemetry.summarize();
  return {
    ok: true,
    sessionId: session.id,
    consoleErrors: summary.consoleErrors.map((e) => redactText(e)),
    consoleWarnings: summary.consoleWarnings.map((e) => redactText(e)),
    pageErrors: summary.pageErrors.map((e) => redactText(e)),
    ...(args.includeInfo ? { logs: session.consoleLogs.slice(-100) } : {}),
  };
}

export async function browserNetwork(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  await session.telemetry.flush(800);
  const summary = session.telemetry.summarize();
  let requests = session.networkLog;
  if (args.failedOnly) requests = requests.filter((r) => !r.ok);
  if (args.apiOnly) requests = requests.filter((r) => r.isApi);
  return {
    ok: true,
    sessionId: session.id,
    requests: redactDeep(requests.slice(-120)),
    failedRequests: redactDeep(summary.failedRequests),
    criticalRequests: redactDeep(summary.criticalRequests),
    thirdPartyFailures: redactDeep(summary.thirdPartyFailures),
    actionApiHits: redactDeep(summary.actionApiHits.slice(-60)),
  };
}

async function runSingleAssertion(session, rawSpec, idx) {
  const page = session.page;
  const started = Date.now();
  const spec = typeof rawSpec === 'string'
    ? { type: 'text_contains', value: rawSpec, label: rawSpec }
    : (rawSpec && typeof rawSpec === 'object' ? rawSpec : { type: 'invalid' });
  const type = String(spec.type || '').trim().toLowerCase();
  const label = String(spec.label || `${type}:${spec.selector || spec.value || idx}`).slice(0, 160);
  const criterionId = String(spec.criterionId || `browser_assert_${idx + 1}`);

  let passed = false;
  let detail = '';
  let verdict = 'FAIL';
  let origin = 'APP';

  try {
    if (type === 'text_contains') {
      const needle = String(spec.value ?? spec.text ?? '');
      const body = await page.evaluate(() => String(document.body?.innerText || ''));
      passed = needle.length > 0 && body.toLowerCase().includes(needle.toLowerCase());
      detail = passed ? `Page text contains "${needle}"` : `Expected page text to contain "${needle}"`;
    } else if (type === 'text_not_contains') {
      const needle = String(spec.value ?? spec.text ?? '');
      const body = await page.evaluate(() => String(document.body?.innerText || ''));
      passed = needle.length > 0 && !body.toLowerCase().includes(needle.toLowerCase());
      detail = passed ? `Page text does not contain "${needle}"` : `Unexpected text found: "${needle}"`;
    } else if (type === 'selector_exists') {
      const cnt = await page.locator(String(spec.selector || '')).count();
      passed = cnt > 0;
      detail = passed ? `Selector ${spec.selector} exists (${cnt})` : `Selector ${spec.selector} not found`;
    } else if (type === 'selector_not_exists') {
      const cnt = await page.locator(String(spec.selector || '')).count();
      passed = cnt === 0;
      detail = passed ? `Selector ${spec.selector} absent` : `Selector ${spec.selector} still exists (${cnt})`;
    } else if (type === 'selector_visible') {
      passed = await page.locator(String(spec.selector || '')).first().isVisible().catch(() => false);
      detail = passed ? `Selector ${spec.selector} is visible` : `Selector ${spec.selector} is not visible`;
    } else if (type === 'selector_count_gte') {
      const cnt = await page.locator(String(spec.selector || '')).count();
      const min = Number(spec.count ?? spec.value ?? 1);
      passed = cnt >= min;
      detail = `Selector ${spec.selector} count=${cnt} (expected >= ${min})`;
    } else if (type === 'selector_count_eq') {
      const cnt = await page.locator(String(spec.selector || '')).count();
      const eq = Number(spec.count ?? spec.value ?? 0);
      passed = cnt === eq;
      detail = `Selector ${spec.selector} count=${cnt} (expected == ${eq})`;
    } else if (type === 'url_contains') {
      const cur = page.url();
      const needle = String(spec.value ?? '');
      passed = cur.includes(needle);
      detail = `URL "${cur}" ${passed ? 'contains' : 'does not contain'} "${needle}"`;
    } else if (type === 'title_contains') {
      const title = await page.title();
      const needle = String(spec.value ?? '');
      passed = title.toLowerCase().includes(needle.toLowerCase());
      detail = `Title "${title}" ${passed ? 'contains' : 'does not contain'} "${needle}"`;
    } else if (type === 'no_console_errors') {
      const s = session.telemetry.summarize();
      passed = s.consoleErrors.length === 0;
      detail = passed ? '0 console errors' : `Console errors: ${s.consoleErrors.slice(0, 3).join(' | ')}`;
    } else if (type === 'no_page_errors') {
      const s = session.telemetry.summarize();
      passed = s.pageErrors.length === 0;
      detail = passed ? '0 uncaught page errors' : `Page errors: ${s.pageErrors.slice(0, 3).join(' | ')}`;
    } else if (type === 'no_failed_requests') {
      await session.telemetry.flush(600);
      const s = session.telemetry.summarize();
      passed = s.criticalRequests.length === 0;
      detail = passed
        ? '0 critical failed requests'
        : `Failed requests: ${s.criticalRequests.slice(0, 3).map((r) => `${r.method} ${r.url} -> ${r.status || r.error}`).join(' | ')}`;
    } else if (type === 'attribute_equals') {
      const actual = await page.locator(String(spec.selector || '')).first().getAttribute(String(spec.attribute || ''));
      passed = String(actual ?? '') === String(spec.value ?? '');
      detail = `${spec.selector}[${spec.attribute}]="${actual}" (expected "${spec.value}")`;
    } else if (type === 'input_value_equals') {
      const actual = await page.locator(String(spec.selector || '')).first().inputValue();
      passed = String(actual ?? '') === String(spec.value ?? '');
      detail = `${spec.selector} value="${actual}" (expected "${spec.value}")`;
    } else if (type === 'img_loaded') {
      const sel = String(spec.selector || 'img');
      const stats = await page.locator(sel).evaluateAll((els) => ({
        total: els.length,
        loaded: els.filter((img) => img.complete && Number(img.naturalWidth || 0) > 0).length,
      }));
      const min = Number(spec.count ?? spec.value ?? 1);
      passed = stats.loaded >= min && stats.loaded === stats.total;
      detail = `Images ${stats.loaded}/${stats.total} loaded (min ${min})`;
    } else {
      verdict = 'BLOCKED';
      origin = 'QA_HARNESS';
      detail = `Unsupported assertion type: ${type || 'empty'}`;
    }
  } catch (err) {
    passed = false;
    detail = redactText(String(err?.message || err)).slice(0, 300);
  }

  if (verdict !== 'BLOCKED') verdict = passed ? 'PASS' : 'FAIL';
  const check = createEvidenceCheck({
    id: `browser_assert:${type || 'unknown'}:${idx}`,
    criterionId,
    layer: 'browser',
    verdict,
    severity: passed ? 'INFO' : (origin === 'QA_HARNESS' ? 'INFO' : 'MAJOR'),
    origin,
    relation: 'IN_SCOPE',
    kind: type || 'assertion',
    selector: String(spec.selector || ''),
    route: page.url() || '',
    detail,
    durationMs: Date.now() - started,
    critical: spec.critical !== false,
  });
  return { label, type, passed, verdict, detail, check };
}

export async function browserAssert(args = {}) {
  const { session, error } = getSessionOrError(args.sessionId);
  if (error) return error;
  const list = Array.isArray(args.assertions)
    ? args.assertions
    : (args.assertion ? [args.assertion] : (args.type ? [args] : []));
  if (!list.length) {
    return { ok: false, verdict: 'BLOCKED', code: 'ASSERTIONS_REQUIRED', error: 'Provide assertion or assertions[]' };
  }
  const results = [];
  const checks = [];
  for (let i = 0; i < list.length; i += 1) {
    const r = await runSingleAssertion(session, list[i], i);
    results.push({ label: r.label, type: r.type, passed: r.passed, verdict: r.verdict, detail: r.detail });
    checks.push(r.check);
    session.checks.push(r.check);
  }
  const allPassed = results.every((r) => r.passed);
  const anyBlocked = results.some((r) => r.verdict === 'BLOCKED');
  const verdict = allPassed ? 'PASS' : (anyBlocked && results.every((r) => r.verdict !== 'FAIL') ? 'BLOCKED' : 'FAIL');
  return { ok: allPassed, verdict, results, checks };
}

function buildSessionEnvelope(session) {
  const summary = session.telemetry.summarize();
  const telemetryChecks = [];

  for (const err of summary.pageErrors) {
    const cls = classifyIssueSeverity({ kind: 'pageerror', message: err });
    telemetryChecks.push(createEvidenceCheck({
      id: 'browser_session:pageerror',
      criterionId: 'no_runtime_errors',
      layer: 'browser',
      ...cls,
      kind: 'pageerror',
      route: session.currentUrl,
      detail: redactText(err),
      evidenceRefs: ['console:pageerror'],
      critical: true,
    }));
  }
  for (const err of summary.consoleErrors) {
    const cls = classifyIssueSeverity({ kind: 'console_error', message: err });
    telemetryChecks.push(createEvidenceCheck({
      id: 'browser_session:console_error',
      criterionId: 'no_runtime_errors',
      layer: 'browser',
      ...cls,
      kind: 'console_error',
      route: session.currentUrl,
      detail: redactText(err),
      evidenceRefs: ['console:error'],
      critical: true,
    }));
  }
  for (const req of summary.criticalRequests) {
    const cls = classifyIssueSeverity({
      kind: req.isApi ? 'api_error' : 'internal_asset_404',
      status: req.status || 500,
      url: req.url,
      resourceType: req.resourceType,
      thirdParty: Boolean(req.thirdParty),
      message: `${req.method} ${req.url} -> ${req.status || req.error}`,
    });
    telemetryChecks.push(createEvidenceCheck({
      id: `browser_session:net:${req.url}`.slice(0, 80),
      criterionId: 'no_runtime_errors',
      layer: 'browser',
      ...cls,
      route: req.url,
      detail: redactText(`${req.method} ${req.url} -> ${req.status || req.error}`),
      evidenceRefs: [`network:${req.url}`],
      critical: cls.blockingApp,
    }));
  }
  for (const req of summary.thirdPartyFailures) {
    const cls = classifyIssueSeverity({
      kind: 'third_party_asset',
      status: req.status || 0,
      url: req.url,
      thirdParty: true,
    });
    telemetryChecks.push(createEvidenceCheck({
      id: `browser_session:3p:${req.url}`.slice(0, 80),
      criterionId: 'third_party',
      layer: 'browser',
      ...cls,
      relation: 'UNRELATED',
      route: req.url,
      detail: redactText(`Third-party: ${req.method} ${req.url} -> ${req.status || req.error}`),
      critical: false,
    }));
  }

  const allChecks = [...session.checks, ...telemetryChecks];
  if (allChecks.length === 0 && session.currentUrl) {
    allChecks.push(createEvidenceCheck({
      id: 'browser_session:loaded',
      criterionId: 'boot_ui',
      layer: 'browser',
      verdict: 'PASS',
      severity: 'INFO',
      origin: 'APP',
      relation: 'IN_SCOPE',
      route: session.currentUrl,
      detail: `Loaded ${session.currentUrl} with 0 page/console/network errors`,
      critical: true,
    }));
  }

  return {
    summary,
    envelope: createEvidenceEnvelope({
      runId: session.id,
      projectId: session.projectId,
      taskId: session.taskId,
      phase: 'post_change',
      scope: { changedFiles: [], criteriaIds: [...new Set(allChecks.map((c) => c.criterionId).filter(Boolean))], mode: 'impact' },
      environment: { chromium: 'available', viewports: [session.viewport] },
      checks: allChecks,
      artifacts: {
        screenshots: session.screenshots.map((s) => s.path),
        consoleLog: summary.consoleErrors.slice(0, 40),
        networkLog: summary.failedRequests.slice(0, 40),
      },
      cost: { durationMs: Date.now() - session.startedAt },
      baselineFingerprints: session.baselineFingerprints,
    }),
  };
}

async function closeSessionInternal(sessionId, { reason = 'closed' } = {}) {
  const session = SESSIONS.get(sessionId);
  if (!session || session.closed) {
    return { ok: false, code: 'SESSION_NOT_FOUND', error: `Browser session not found: ${sessionId}` };
  }
  session.closed = true;
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }
  SESSIONS.delete(sessionId);

  let envelope = null;
  let telemetrySummary = null;
  try {
    await session.telemetry.flush(800);
    const built = buildSessionEnvelope(session);
    envelope = built.envelope;
    telemetrySummary = built.summary;
  } catch { /* non-fatal */ }

  try { await session.context?.close?.(); } catch { /* ignore */ }
  releaseSharedBrowser();

  const verdict = envelope?.summary?.verdict || 'NOT_TESTED';
  const failedChecks = (envelope?.checks || []).filter((c) => c.verdict === 'FAIL' && c.origin === 'APP' && c.relation === 'IN_SCOPE').length;
  const record = {
    sessionId,
    url: session.currentUrl || session.baseUrl || '',
    viewport: session.viewport,
    verdict,
    failedChecks,
    totalChecks: (envelope?.checks || []).length,
    actionsCount: session.actions.length,
    screenshots: session.screenshots.map((s) => s.path),
    reason,
    at: new Date().toISOString(),
  };

  if (getActiveTaskContext()) {
    updateTaskProgress({
      browserEvidence: [record],
      verificationResults: [{
        key: `browser:${sessionId}`,
        name: 'browser_qa_session',
        ok: verdict === 'PASS',
        verdict,
        url: record.url,
        failedChecks,
        screenshots: record.screenshots.length,
      }],
    });
    appendTaskEvent({
      type: 'browser_qa_session',
      ok: verdict === 'PASS',
      summary: `Browser QA ${sessionId} (${record.url || 'blank'}) -> ${verdict} (${failedChecks} in-scope failure(s))`,
    });
  }

  return {
    ok: verdict === 'PASS' || verdict === 'NOT_TESTED' && !session.currentUrl,
    closed: true,
    sessionId,
    reason,
    verdict,
    url: record.url,
    actionsCount: session.actions.length,
    screenshots: session.screenshots,
    evidence: envelope,
    console: telemetrySummary
      ? { errors: telemetrySummary.consoleErrors, warnings: telemetrySummary.consoleWarnings, pageErrors: telemetrySummary.pageErrors }
      : { errors: [], warnings: [], pageErrors: [] },
    network: telemetrySummary
      ? { failedRequests: telemetrySummary.failedRequests, criticalRequests: telemetrySummary.criticalRequests, thirdPartyFailures: telemetrySummary.thirdPartyFailures }
      : { failedRequests: [], criticalRequests: [], thirdPartyFailures: [] },
  };
}

export async function browserClose(args = {}) {
  return closeSessionInternal(String(args.sessionId || '').trim(), { reason: 'closed' });
}

export async function closeAllBrowserSessions(reason = 'shutdown') {
  const ids = [...SESSIONS.keys()];
  const results = [];
  for (const id of ids) {
    results.push(await closeSessionInternal(id, { reason }).catch(() => null));
  }
  return results;
}

export function listBrowserSessions() {
  return [...SESSIONS.values()].map((s) => ({
    sessionId: s.id,
    projectId: s.projectId,
    url: s.currentUrl || s.baseUrl,
    viewport: s.viewport,
    actionsCount: s.actions.length,
    startedAt: new Date(s.startedAt).toISOString(),
  }));
}

export async function runBrowserTool(toolName, args = {}, contextOpts = {}) {
  switch (String(toolName || '').trim().toLowerCase()) {
    case 'browser_start': return browserStart(args, contextOpts);
    case 'browser_navigate': return browserNavigate(args);
    case 'browser_click': return browserClick(args);
    case 'browser_fill': return browserFill(args);
    case 'browser_select': return browserSelect(args);
    case 'browser_submit': return browserSubmit(args);
    case 'browser_scroll': return browserScroll(args);
    case 'browser_screenshot': return browserScreenshot(args);
    case 'browser_console': return browserConsole(args);
    case 'browser_network': return browserNetwork(args);
    case 'browser_assert': return browserAssert(args);
    case 'browser_close': return browserClose(args);
    default:
      return { ok: false, code: 'UNKNOWN_TOOL', error: `Unknown browser tool: ${toolName}` };
  }
}

export default {
  BROWSER_TOOL_NAMES,
  validateBrowserUrl,
  browserStart,
  browserNavigate,
  browserClick,
  browserFill,
  browserSelect,
  browserSubmit,
  browserScroll,
  browserScreenshot,
  browserConsole,
  browserNetwork,
  browserAssert,
  browserClose,
  closeAllBrowserSessions,
  listBrowserSessions,
  runBrowserTool,
};
