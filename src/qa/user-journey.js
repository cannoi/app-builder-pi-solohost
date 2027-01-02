/**
 * Multi-Layer User Journey Runner (v1.37.0 — Section VIII).
 *
 * Executes realistic end-to-end user journeys separating four explicit assertion layers:
 *   - ui       (Playwright browser actions & DOM assertions via session.js)
 *   - api      (HTTP fetch assertions against loopback preview origin)
 *   - database (Real read-only SQLite/JSON inspection via app-data-inspector.js)
 *   - journey  (Cross-layer summary assertions requiring all prior layers)
 *
 * Never equates HTTP 200 with DB persistence or a UI click with a saved row.
 * Reports NOT_TESTED / BLOCKED honestly if Chromium or SQLite DB is unavailable.
 */
import { runBrowserTool, browserStart, browserClose, validateBrowserUrl } from './browser/session.js';
import { createEvidenceCheck, createEvidenceEnvelope } from './evidence.js';
import { inspectAppDatabase } from '../runtime/app-data-inspector.js';

function normLayer(layer) {
  const s = String(layer || 'ui').trim().toLowerCase();
  if (s === 'db' || s === 'database') return 'database';
  if (s === 'api' || s === 'http') return 'api';
  if (s === 'journey' || s === 'e2e') return 'journey';
  return 'ui';
}

function getDbTableRowCount(dbReport, tableName) {
  const target = String(tableName || '').trim().toLowerCase();
  if (!target || !dbReport) return { found: false, count: null, rows: [] };
  const sqliteList = dbReport.databases || dbReport.sqlite || [];
  for (const file of sqliteList) {
    for (const tbl of (file.tables || [])) {
      if (String(tbl.name || '').toLowerCase() === target) {
        return {
          found: true,
          count: Number(tbl.rowCount ?? tbl.count ?? 0),
          rows: tbl.sampleRows || tbl.sample || tbl.rows || [],
          file: file.file || file.path,
        };
      }
    }
  }
  return { found: false, count: null, rows: [] };
}

/**
 * Run a structured multi-layer user journey.
 *
 * Each step in `steps`:
 *   - { id, name, layer: 'ui', tool: 'browser_click'|..., args: {...}, assert?: {...}, required?: true }
 *   - { id, name, layer: 'api', method, path, body?, headers?, expectStatus?, expectJson?: fn|object, saveAs? }
 *   - { id, name, layer: 'database', table, minRows?, exactRows?, expectMatch?: fn, expectContains?: string }
 *   - { id, name, layer: 'journey', evaluate: (ctx) => ({ ok, detail }) }
 */
export async function runUserJourney({
  name = 'user-journey',
  baseUrl,
  sourceDir = null,
  steps = [],
  viewport = 'desktop',
  evidenceDir = null,
  allowExternal = false,
  stopOnCriticalFailure = true,
  projectId = null,
  taskId = null,
} = {}) {
  const startedAt = Date.now();
  const urlCheck = validateBrowserUrl(baseUrl, { allowExternal });
  if (!urlCheck.ok) {
    return {
      ok: false,
      name,
      verdict: 'BLOCKED',
      error: urlCheck.reason,
      code: urlCheck.code,
      steps: [],
      layers: { ui: [], api: [], database: [], journey: [] },
      checks: [],
      durationMs: Date.now() - startedAt,
    };
  }

  const origin = urlCheck.origin;
  const stepResults = [];
  const checks = [];
  const layers = { ui: [], api: [], database: [], journey: [] };
  const state = { saved: {}, lastApi: null, lastDb: null, sessionId: null, screenshots: [] };
  const needsBrowser = (steps || []).some((s) => normLayer(s.layer) === 'ui');

  let browserUnavailable = null;
  if (needsBrowser) {
    const startRes = await browserStart({ viewport, evidenceDir, allowExternal, projectId, taskId });
    if (!startRes.ok || !startRes.sessionId) {
      browserUnavailable = startRes;
    } else {
      state.sessionId = startRes.sessionId;
    }
  }

  try {
    for (let i = 0; i < (steps || []).length; i += 1) {
      const step = steps[i];
      const stepId = String(step.id || `step_${i + 1}`);
      const stepName = String(step.name || stepId);
      const layer = normLayer(step.layer);
      const required = step.required !== false;
      const t0 = Date.now();

      let verdict = 'PASS';
      let originTag = 'APP';
      let detail = '';
      let output = null;

      try {
        if (layer === 'ui') {
          if (browserUnavailable) {
            verdict = 'NOT_TESTED';
            originTag = 'ENVIRONMENT';
            detail = browserUnavailable.error || 'Chromium unavailable for UI journey step';
          } else {
            const tool = String(step.tool || '').trim();
            const rawArgs = typeof step.args === 'function' ? step.args(state) : (step.args || {});
            const args = { ...rawArgs, sessionId: state.sessionId };
            if (tool === 'browser_navigate' && args.url && String(args.url).startsWith('/')) {
              args.url = new URL(args.url, origin).toString();
            }
            output = await runBrowserTool(tool, args);
            if (tool === 'browser_screenshot' && output?.path) state.screenshots.push(output.path);
            if (!output?.ok) {
              verdict = output?.verdict === 'NOT_TESTED' ? 'NOT_TESTED' : (output?.origin === 'ENVIRONMENT' ? 'BLOCKED' : 'FAIL');
              originTag = output?.origin || 'APP';
              detail = output?.error || `${tool} failed`;
            } else {
              detail = `${tool} succeeded`;
              if (step.assert) {
                const aRes = await runBrowserTool('browser_assert', {
                  sessionId: state.sessionId,
                  assertions: Array.isArray(step.assert) ? step.assert : [step.assert],
                });
                if (!aRes.ok) {
                  verdict = aRes.verdict || 'FAIL';
                  detail = (aRes.results || []).filter((r) => !r.passed).map((r) => r.detail).join('; ') || 'Assertion failed';
                }
              }
            }
          }
        } else if (layer === 'api') {
          const reqPath = typeof step.path === 'function' ? step.path(state) : String(step.path || '/');
          const target = new URL(reqPath, origin);
          if (target.origin !== origin && !allowExternal) {
            verdict = 'BLOCKED';
            originTag = 'QA_HARNESS';
            detail = 'API step target escapes baseUrl origin';
          } else {
            const method = String(step.method || 'GET').toUpperCase();
            const bodyObj = typeof step.body === 'function' ? step.body(state) : step.body;
            const headers = { accept: 'application/json, text/plain', ...(step.headers || {}) };
            if (bodyObj !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
            const resp = await fetch(target.toString(), {
              method,
              headers,
              body: bodyObj === undefined ? undefined : (typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj)),
              signal: AbortSignal.timeout(Math.max(1000, Number(step.timeoutMs || 10_000))),
            });
            const rawText = await resp.text();
            let json = null;
            try { json = JSON.parse(rawText); } catch { /* non-json */ }
            output = { status: resp.status, ok: resp.ok, json, text: rawText.slice(0, 1000), headers: Object.fromEntries(resp.headers.entries()) };
            state.lastApi = output;
            if (step.saveAs) state.saved[step.saveAs] = output;

            const expectedStatuses = step.expectStatus == null
              ? null
              : (Array.isArray(step.expectStatus) ? step.expectStatus : [step.expectStatus]);
            if (expectedStatuses && !expectedStatuses.includes(resp.status)) {
              verdict = 'FAIL';
              detail = `${method} ${reqPath} returned HTTP ${resp.status} (expected ${expectedStatuses.join('|')})`;
            } else if (typeof step.expectJson === 'function') {
              const checkRes = await step.expectJson(json, output, state);
              const passed = checkRes === true || checkRes?.ok === true;
              verdict = passed ? 'PASS' : 'FAIL';
              detail = checkRes?.detail || (passed ? `${method} ${reqPath} matched JSON assertion` : `${method} ${reqPath} failed JSON assertion`);
            } else if (expectedStatuses) {
              verdict = 'PASS';
              detail = `${method} ${reqPath} -> HTTP ${resp.status} (matched expected status)`;
            } else {
              verdict = resp.ok ? 'PASS' : 'FAIL';
              detail = `${method} ${reqPath} -> HTTP ${resp.status}`;
            }
          }
        } else if (layer === 'database') {
          if (!sourceDir) {
            verdict = 'NOT_TESTED';
            originTag = 'ENVIRONMENT';
            detail = 'No sourceDir provided for database persistence inspection';
          } else {
            const dbReport = await inspectAppDatabase(sourceDir, { sampleLimit: Number(step.sampleLimit || 25) });
            state.lastDb = dbReport;
            const sqliteList = dbReport?.databases || dbReport?.sqlite || [];
            const jsonList = dbReport?.jsonStores || dbReport?.json || [];
            if (!dbReport || (!sqliteList.length && !jsonList.length)) {
              verdict = step.failIfMissingDb === false ? 'NOT_TESTED' : 'FAIL';
              originTag = step.failIfMissingDb === false ? 'ENVIRONMENT' : 'APP';
              detail = 'No SQLite/JSON database files found on disk';
            } else if (step.table) {
              const info = getDbTableRowCount(dbReport, step.table);
              output = info;
              if (!info.found) {
                verdict = 'FAIL';
                detail = `Table "${step.table}" not found in database`;
              } else if (step.exactRows !== undefined && info.count !== Number(step.exactRows)) {
                verdict = 'FAIL';
                detail = `Table "${step.table}" has ${info.count} row(s) (expected ${step.exactRows})`;
              } else if (step.minRows !== undefined && info.count < Number(step.minRows)) {
                verdict = 'FAIL';
                detail = `Table "${step.table}" has ${info.count} row(s) (expected >= ${step.minRows})`;
              } else if (step.expectContains && !JSON.stringify(info.rows).toLowerCase().includes(String(step.expectContains).toLowerCase())) {
                verdict = 'FAIL';
                detail = `Table "${step.table}" sample rows do not contain "${step.expectContains}"`;
              } else if (typeof step.expectMatch === 'function') {
                const m = await step.expectMatch(info, dbReport, state);
                const passed = m === true || m?.ok === true;
                verdict = passed ? 'PASS' : 'FAIL';
                detail = m?.detail || (passed ? `Table "${step.table}" matched expectation` : `Table "${step.table}" did not match expectation`);
              } else {
                verdict = 'PASS';
                detail = `Table "${step.table}" verified (${info.count} row(s))`;
              }
            } else if (typeof step.expectMatch === 'function') {
              const m = await step.expectMatch(null, dbReport, state);
              const passed = m === true || m?.ok === true;
              verdict = passed ? 'PASS' : 'FAIL';
              detail = m?.detail || (passed ? 'Database check passed' : 'Database check failed');
            } else {
              verdict = 'PASS';
              detail = `Inspected ${sqliteList.length} SQLite and ${jsonList.length} JSON store(s)`;
            }
          }
        } else if (layer === 'journey') {
          if (typeof step.evaluate === 'function') {
            const ev = await step.evaluate({ state, stepResults, layers });
            const passed = ev === true || ev?.ok === true;
            verdict = passed ? 'PASS' : (ev?.verdict || 'FAIL');
            detail = ev?.detail || (passed ? 'Journey assertion passed' : 'Journey assertion failed');
          } else {
            const priorFails = stepResults.filter((r) => r.required && r.verdict === 'FAIL');
            const priorIncomplete = stepResults.filter((r) => r.required && (r.verdict === 'NOT_TESTED' || r.verdict === 'BLOCKED'));
            if (priorFails.length) {
              verdict = 'FAIL';
              detail = `Prior required step(s) failed: ${priorFails.map((r) => r.id).join(', ')}`;
            } else if (priorIncomplete.length) {
              verdict = 'NOT_TESTED';
              originTag = 'ENVIRONMENT';
              detail = `Prior required step(s) incomplete: ${priorIncomplete.map((r) => r.id).join(', ')}`;
            } else {
              verdict = 'PASS';
              detail = `All ${stepResults.length} preceding journey step(s) passed across UI/API/DB`;
            }
          }
        }
      } catch (err) {
        verdict = 'FAIL';
        detail = String(err?.message || err).slice(0, 400);
      }

      const check = createEvidenceCheck({
        id: `journey:${name}:${stepId}`,
        criterionId: step.criterionId || stepId,
        layer: layer === 'ui' ? 'browser' : layer,
        verdict,
        severity: verdict === 'PASS' ? 'INFO' : (originTag === 'ENVIRONMENT' ? 'INFO' : 'MAJOR'),
        origin: originTag,
        relation: 'IN_SCOPE',
        kind: `${layer}_step`,
        detail,
        durationMs: Date.now() - t0,
        critical: required,
      });
      checks.push(check);

      const rec = { id: stepId, name: stepName, layer, required, verdict, origin: originTag, detail, durationMs: Date.now() - t0, output };
      stepResults.push(rec);
      layers[layer].push(rec);

      if (stopOnCriticalFailure && required && verdict === 'FAIL' && layer !== 'journey') {
        // Still allow explicit downstream database/journey diagnostic step only when caller passes stopOnCriticalFailure: false
        break;
      }
    }
  } finally {
    if (state.sessionId) {
      const closed = await browserClose({ sessionId: state.sessionId }).catch(() => null);
      if (closed?.screenshots?.length) {
        for (const s of closed.screenshots) {
          if (s?.path && !state.screenshots.includes(s.path)) state.screenshots.push(s.path);
        }
      }
      if (closed?.evidence?.checks) {
        for (const ch of closed.evidence.checks) {
          if (ch.id?.startsWith('browser_session:') && ch.verdict === 'FAIL') checks.push(ch);
        }
      }
    }
  }

  const envelope = createEvidenceEnvelope({
    runId: `journey_${Date.now().toString(36)}`,
    projectId,
    taskId,
    phase: 'post_change',
    scope: { changedFiles: [], criteriaIds: checks.map((c) => c.criterionId), mode: 'full' },
    environment: { chromium: browserUnavailable ? 'missing' : 'available', viewports: [viewport] },
    checks,
    artifacts: { screenshots: state.screenshots },
    cost: { durationMs: Date.now() - startedAt },
  });

  const layerSummary = {};
  for (const k of ['ui', 'api', 'database', 'journey']) {
    const list = layers[k];
    layerSummary[k] = {
      total: list.length,
      passed: list.filter((r) => r.verdict === 'PASS').length,
      failed: list.filter((r) => r.verdict === 'FAIL').length,
      notTested: list.filter((r) => r.verdict === 'NOT_TESTED').length,
      blocked: list.filter((r) => r.verdict === 'BLOCKED').length,
      status: list.length === 0
        ? 'SKIPPED'
        : (list.some((r) => r.verdict === 'FAIL')
          ? 'FAIL'
          : (list.some((r) => r.verdict === 'BLOCKED')
            ? 'BLOCKED'
            : (list.some((r) => r.verdict === 'NOT_TESTED') ? 'NOT_TESTED' : 'PASS'))),
    };
  }

  const verdict = envelope.summary.verdict === 'INCOMPLETE' ? 'NOT_TESTED' : envelope.summary.verdict;
  return {
    ok: verdict === 'PASS',
    name,
    verdict,
    steps: stepResults,
    layers,
    layerSummary,
    checks,
    evidence: envelope,
    screenshots: state.screenshots,
    durationMs: Date.now() - startedAt,
  };
}

export default { runUserJourney };
