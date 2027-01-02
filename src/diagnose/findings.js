/**
 * Audit Phase 2: Normalized Findings helper.
 * Produces structured finding records across create_app, run, improve, and upgrade_* stages.
 */
import { classifyFailure } from '../testing/classify-failure.js';

export function normalizeFinding({
  id = null,
  stage = 'verify',
  severity = 'error',
  cls = null,
  class: classAlias = null,
  code = null,
  file = null,
  line = null,
  message = '',
  reproduction = null,
} = {}) {
  const msg = String(message || '').trim();
  const inferred = cls || classAlias || classifyFailure(msg || code || '').class || 'UNKNOWN';
  const normSeverity = severity === 'info' || severity === 'warning' ? severity : 'error';
  const numLine = line != null && Number.isFinite(Number(line)) ? Number(line) : null;
  const cleanFile = file ? String(file).trim().slice(0, 220) : null;
  const cleanCode = code ? String(code).trim().slice(0, 80) : null;
  const autoId = id || `${stage}:${cleanCode || inferred}:${cleanFile || '-'}:${numLine ?? 0}`;
  return {
    id: String(autoId).slice(0, 140),
    stage: String(stage || 'verify').slice(0, 40),
    severity: normSeverity,
    class: inferred,
    code: cleanCode,
    file: cleanFile,
    line: numLine,
    message: msg.slice(0, 600),
    reproduction: reproduction ? String(reproduction).slice(0, 400) : null,
  };
}

export function collectNormalizedFindings({
  stage = 'verify',
  staticResult = null,
  nodeResult = null,
  scan = null,
  runtime = null,
  e2e = null,
  diagnosis = null,
  workflowDiagnostics = null,
  error = null,
} = {}) {
  const out = [];
  const seen = new Set();
  const push = (entry) => {
    const norm = normalizeFinding(entry);
    if (!norm.message) return;
    const key = `${norm.stage}|${norm.code || ''}|${norm.file || ''}|${norm.line ?? ''}|${norm.message.slice(0, 140)}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(norm);
  };

  if (staticResult?.status === 'failed') {
    for (const c of (staticResult.checks || []).filter((x) => x && x.ok === false)) {
      push({
        stage: 'static',
        severity: 'error',
        cls: 'CONFIG',
        code: c.category || 'STATIC_CHECK_FAILED',
        file: c.file || null,
        line: c.line || null,
        message: `${c.name || 'static check'}${c.detail ? `: ${c.detail}` : ' failed'}`,
        reproduction: 'npm run lint / static check',
      });
    }
  }

  if (nodeResult && (nodeResult.status === 'failed' || nodeResult.status === 'timeout')) {
    const locs = Array.isArray(nodeResult.failedLocations) ? nodeResult.failedLocations : [];
    if (locs.length) {
      for (const l of locs.slice(0, 10)) {
        push({
          stage: 'test',
          severity: 'error',
          cls: nodeResult.status === 'timeout' ? 'ENV_TIMEOUT' : classifyFailure(l.message || nodeResult.error || '').class,
          code: nodeResult.status === 'timeout' ? 'TEST_TIMEOUT' : 'TEST_FAIL',
          file: l.file || null,
          line: l.line || null,
          message: `${l.title || 'Test failed'}${l.message ? `: ${l.message}` : ''}`,
          reproduction: 'node --test',
        });
      }
    } else {
      push({
        stage: 'test',
        severity: 'error',
        cls: nodeResult.status === 'timeout' ? 'ENV_TIMEOUT' : classifyFailure(nodeResult.error || nodeResult.reason || '').class,
        code: nodeResult.status === 'timeout' ? 'TEST_TIMEOUT' : 'TEST_FAIL',
        message: nodeResult.error || nodeResult.reason || 'Automated tests failed',
        reproduction: 'npm test',
      });
    }
  }

  for (const f of (scan?.findings || []).slice(0, 15)) {
    const sev = String(f.severity || '').toLowerCase();
    push({
      stage: 'security',
      severity: sev === 'critical' || sev === 'high' || f.operationImpact === 'BLOCK_PUBLIC_RELEASE' ? 'error' : 'warning',
      cls: 'CONFIG',
      code: f.id || 'SECURITY_FINDING',
      file: f.file || null,
      line: f.line || null,
      message: f.title || f.detail || 'Security finding',
      reproduction: 'security scan',
    });
  }

  if (runtime && (runtime.status === 'failed' || runtime.status === 'preview_limited')) {
    const rtMsg = runtime.error || runtime.warning || runtime.brief || 'Preview runtime failed';
    push({
      stage: 'run',
      severity: runtime.status === 'preview_limited' ? 'warning' : 'error',
      cls: classifyFailure(`${runtime.reasonCode || ''}\n${rtMsg}\n${runtime.diagnosticLogs?.stderrTail || runtime.stderr || ''}`).class,
      code: runtime.reasonCode || 'RUNTIME_FAILED',
      message: rtMsg,
      reproduction: runtime.publicUiUrl || runtime.previewPath || 'Start preview',
    });
  }

  const browser = e2e || runtime?.e2e || null;
  const ev = browser?.evidence || {};
  for (const pe of (ev.pageErrors || []).slice(0, 6)) {
    push({ stage: 'browser', severity: 'error', cls: 'CODE_RUNTIME', code: 'PAGE_ERROR', message: pe, reproduction: browser?.ui_url || '/' });
  }
  for (const req of (ev.criticalRequests || []).slice(0, 8)) {
    push({
      stage: 'browser',
      severity: 'error',
      cls: req.status >= 500 ? 'CODE_RUNTIME' : 'CONFIG',
      code: req.isApi ? 'API_REQUEST_FAILED' : 'HTTP_REQUEST_FAILED',
      message: `${req.method || 'GET'} ${req.url} -> ${req.error || req.status}`,
      reproduction: `${req.method || 'GET'} ${req.url}`,
    });
  }
  for (const ce of (ev.consoleErrors || []).slice(0, 6)) {
    push({ stage: 'browser', severity: 'error', cls: 'CODE_RUNTIME', code: 'CONSOLE_ERROR', message: ce, reproduction: browser?.ui_url || '/' });
  }
  for (const aw of (ev.assetWarnings || []).slice(0, 4)) {
    push({ stage: 'browser', severity: 'warning', cls: 'CONFIG', code: 'OPTIONAL_ASSET_404', message: `${aw.status || 404} ${aw.url}`, reproduction: aw.url });
  }
  if (browser?.status === 'failed' && browser?.error && !ev.pageErrors?.length && !ev.criticalRequests?.length && !ev.consoleErrors?.length) {
    push({ stage: 'browser', severity: 'error', cls: 'CODE_RUNTIME', code: 'BROWSER_QA_FAILED', message: browser.error, reproduction: browser.ui_url || '/' });
  }

  for (const df of (diagnosis?.findings || []).slice(0, 12)) {
    push({
      stage: df.stage || stage || 'diagnose',
      severity: df.severity || (df.blocking === false ? 'warning' : 'error'),
      cls: df.class || df.cls || 'CONFIG',
      code: df.code || df.id || 'DIAGNOSIS_FINDING',
      file: df.file || null,
      line: df.line || null,
      message: df.title || df.message || df.detail || '',
      reproduction: df.reproduction || null,
    });
  }

  if (workflowDiagnostics?.logTail || workflowDiagnostics?.summary) {
    push({
      stage: 'github_actions',
      severity: 'error',
      cls: classifyFailure(workflowDiagnostics.logTail || workflowDiagnostics.summary).class,
      code: 'WORKFLOW_FAILED',
      message: workflowDiagnostics.summary || workflowDiagnostics.logTail,
      reproduction: workflowDiagnostics.run?.html_url || 'GitHub Actions docker.yml',
    });
  }

  if (error) {
    const raw = String(error?.message || error);
    push({
      stage,
      severity: 'error',
      cls: classifyFailure(raw).class,
      code: error?.code || 'STAGE_ERROR',
      message: raw,
    });
  }

  return out;
}

export default { normalizeFinding, collectNormalizedFindings };
