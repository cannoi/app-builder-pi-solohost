/**
 * Unified Evidence Contract, Schema Validator & Severity Matrix (v1.36.0 — Phase 2).
 *
 * Every QA module (Browser QA Engine, Backend QA, Static, Unit, Security, A11y, Visual/Theme)
 * emits checks conforming to this single contract. Evaluators, Repair Controller, and AI Panel
 * consume this contract or use the reverse adapters for full backward compatibility.
 */
import crypto from 'node:crypto';
import { isProviderInfraCode, isProviderInfraText } from '../panel/provider-failure.js';

export const VERDICTS = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'SKIPPED', 'NOT_TESTED']);
export const OVERALL_VERDICTS = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'SKIPPED', 'NOT_TESTED', 'INCOMPLETE']);
export const TASK_GATE_STATUSES = Object.freeze(['PASS', 'FAIL', 'BLOCKED', 'SKIPPED', 'NOT_TESTED']);
export const SEVERITIES = Object.freeze(['BLOCKER', 'MAJOR', 'MINOR', 'INFO']);
export const ORIGINS = Object.freeze(['APP', 'THIRD_PARTY', 'ENVIRONMENT', 'PROVIDER', 'QA_HARNESS']);
export const RELATIONS = Object.freeze(['IN_SCOPE', 'PRE_EXISTING', 'UNRELATED']);
export const LAYERS = Object.freeze(['static', 'build', 'unit', 'security', 'backend', 'api', 'database', 'browser', 'a11y', 'visual', 'journey']);
export const PHASES = Object.freeze(['baseline', 'post_change', 'regression']);

export const EVIDENCE_JSON_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  title: 'SoloHostBuilderEvidenceV1',
  type: 'object',
  required: ['runId', 'phase', 'scope', 'environment', 'checks', 'artifacts', 'cost', 'summary'],
  properties: {
    runId: { type: 'string', minLength: 1 },
    projectId: { type: ['string', 'null'] },
    taskId: { type: ['string', 'null'] },
    phase: { enum: PHASES },
    scope: {
      type: 'object',
      required: ['changedFiles', 'criteriaIds', 'mode'],
      properties: {
        changedFiles: { type: 'array', items: { type: 'string' } },
        criteriaIds: { type: 'array', items: { type: 'string' } },
        mode: { enum: ['impact', 'full'] },
      },
    },
    environment: {
      type: 'object',
      required: ['node', 'chromium', 'viewports'],
      properties: {
        node: { type: 'string' },
        chromium: { enum: ['available', 'missing'] },
        viewports: { type: 'array', items: { type: 'string' } },
      },
    },
    checks: {
      type: 'array',
      items: {
        type: 'object',
        required: ['id', 'criterionId', 'layer', 'verdict', 'severity', 'origin', 'relation', 'fingerprint', 'detail', 'evidenceRefs', 'durationMs'],
        properties: {
          id: { type: 'string', minLength: 1 },
          criterionId: { type: 'string' },
          layer: { enum: LAYERS },
          verdict: { enum: VERDICTS },
          severity: { enum: SEVERITIES },
          origin: { enum: ORIGINS },
          relation: { enum: RELATIONS },
          fingerprint: { type: 'string', minLength: 8 },
          detail: { type: 'string' },
          evidenceRefs: { type: 'array', items: { type: 'string' } },
          durationMs: { type: 'number', minimum: 0 },
          critical: { type: 'boolean' },
        },
      },
    },
    artifacts: {
      type: 'object',
      required: ['screenshots', 'har', 'consoleLog', 'networkLog'],
      properties: {
        screenshots: { type: 'array' },
        har: { type: ['string', 'null'] },
        consoleLog: { type: 'array' },
        networkLog: { type: 'array' },
      },
    },
    cost: {
      type: 'object',
      required: ['aiCalls', 'chromiumLaunches', 'durationMs'],
      properties: {
        aiCalls: { type: 'number', minimum: 0 },
        chromiumLaunches: { type: 'number', minimum: 0 },
        durationMs: { type: 'number', minimum: 0 },
      },
    },
    summary: {
      type: 'object',
      required: ['verdict', 'reasonCodes'],
      properties: {
        verdict: { enum: OVERALL_VERDICTS },
        reasonCodes: { type: 'array', items: { type: 'string' } },
      },
    },
  },
});

export function normalizeDiagnosticText(msg = '') {
  return String(msg || '')
    .replace(/https?:\/\/127\.0\.0\.1:\d+/gi, 'http://127.0.0.1:PORT')
    .replace(/https?:\/\/localhost:\d+/gi, 'http://localhost:PORT')
    .replace(/\bport\s+\d+\b/gi, 'port PORT')
    .replace(/\b(?:rt|PersistMarker|QA)_[A-Za-z0-9_-]+\b/g, 'MARKER')
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/g, 'TIMESTAMP')
    .replace(/\b\d+\.\d+\b/g, '#.#')
    .replace(/\d{3,}/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

export function computeEvidenceFingerprint({
  kind = '',
  message = '',
  file = '',
  selector = '',
  route = '',
} = {}) {
  const raw = [
    String(kind || '').trim().toLowerCase(),
    normalizeDiagnosticText(message).toLowerCase().slice(0, 240),
    String(file || '').replace(/\\/g, '/').trim().toLowerCase(),
    String(selector || '').trim().toLowerCase(),
    String(route || '').trim().toLowerCase(),
  ].join('|');
  return crypto.createHash('sha1').update(raw).digest('hex');
}

/**
 * Hard Severity & Origin Matrix (Spec Section 3.4).
 * Deterministic classification so third-party/environment/probe noise never marks an app FAIL.
 */
export function classifyIssueSeverity(issue = {}) {
  const kind = String(issue.kind || issue.code || '').toLowerCase();
  const message = String(issue.message || issue.detail || '');
  const status = Number(issue.status || 0);
  const url = String(issue.url || '');
  const resourceType = String(issue.resourceType || '').toLowerCase();
  const viewport = String(issue.viewport || 'desktop').toLowerCase();

  // 1. AI provider quota / outage / timeout
  if (
    kind.includes('provider')
    || isProviderInfraCode(issue.code)
    || isProviderInfraText(message)
  ) {
    return {
      origin: 'PROVIDER',
      severity: 'INFO',
      verdict: 'BLOCKED',
      blockingApp: false,
      code: 'PROVIDER_BLOCKED',
    };
  }

  // 2. Environment issues: missing Chromium, console.warn, Node ExperimentalWarning
  if (
    kind === 'chromium_missing'
    || kind === 'browser_unavailable'
    || /Executable doesn't exist|Chromium is not installed|NOT_AVAILABLE/i.test(message)
  ) {
    return {
      origin: 'ENVIRONMENT',
      severity: 'INFO',
      verdict: 'NOT_TESTED',
      blockingApp: false,
      code: 'CHROMIUM_UNAVAILABLE',
    };
  }

  if (
    kind === 'console_warn'
    || kind === 'experimental_warning'
    || /ExperimentalWarning|DeprecationWarning/i.test(message)
  ) {
    return {
      origin: 'ENVIRONMENT',
      severity: 'INFO',
      verdict: 'PASS',
      blockingApp: false,
      code: 'ENV_WARNING',
    };
  }

  // 3. Third-party asset / CDN / analytics / font failures
  if (
    issue.origin === 'THIRD_PARTY'
    || issue.thirdParty === true
    || kind.includes('third_party')
  ) {
    return {
      origin: 'THIRD_PARTY',
      severity: 'MINOR',
      verdict: 'PASS',
      blockingApp: false,
      code: 'THIRD_PARTY_ASSET',
    };
  }

  // 4. QA Harness probe validation rejection (4xx due to probe payload or valid app validation)
  if (
    issue.origin === 'QA_HARNESS'
    || kind === 'qa_harness_blocked'
    || kind === 'probe_validation_400'
  ) {
    return {
      origin: 'QA_HARNESS',
      severity: 'INFO',
      verdict: 'BLOCKED',
      blockingApp: false,
      code: 'QA_HARNESS_BLOCKED',
    };
  }

  // 5. Intentional auth 401/403 during security/auth checks
  if (
    (status === 401 || status === 403)
    && (issue.expectedAuthTest === true || kind === 'auth_expected_reject')
  ) {
    return {
      origin: 'APP',
      severity: 'INFO',
      verdict: 'PASS',
      blockingApp: false,
      code: 'AUTH_EXPECTED_REJECT',
    };
  }

  // 6. JS uncaught error / pageerror / navigation failure
  if (
    kind === 'pageerror'
    || kind === 'uncaught_error'
    || kind === 'console_error'
    || kind === 'navigation_failed'
    || kind === 'empty_body'
  ) {
    return {
      origin: 'APP',
      severity: 'BLOCKER',
      verdict: 'FAIL',
      blockingApp: true,
      code: kind.toUpperCase(),
    };
  }

  // 7. Blocking overlay covering interactive UI
  if (kind === 'blocking_overlay' || kind === 'overlay') {
    return {
      origin: 'APP',
      severity: 'BLOCKER',
      verdict: 'FAIL',
      blockingApp: true,
      code: 'BLOCKING_OVERLAY',
    };
  }

  // 8. Internal asset 404 (main CSS/JS = BLOCKER; other internal assets = MAJOR)
  if (
    kind === 'internal_asset_404'
    || (status === 404 && !/\/api\//i.test(url))
  ) {
    const isMainCodeAsset = resourceType === 'script'
      || resourceType === 'stylesheet'
      || /\.(?:m?js|css)(?:$|\?)/i.test(url);
    return {
      origin: 'APP',
      severity: isMainCodeAsset ? 'BLOCKER' : 'MAJOR',
      verdict: 'FAIL',
      blockingApp: true,
      code: isMainCodeAsset ? 'MAIN_ASSET_404' : 'INTERNAL_ASSET_404',
    };
  }

  // 9. App API 5xx or unexpected main-flow 4xx
  if (
    kind === 'api_error'
    || status >= 500
    || (status >= 400 && /\/api\//i.test(url))
  ) {
    return {
      origin: 'APP',
      severity: status >= 500 ? 'MAJOR' : 'MAJOR',
      verdict: 'FAIL',
      blockingApp: true,
      code: status >= 500 ? 'API_5XX' : 'API_4XX',
    };
  }

  // 10. Stuck spinner after data loaded
  if (kind === 'spinner_stuck' || kind === 'stuck_spinner') {
    return {
      origin: 'APP',
      severity: 'MAJOR',
      verdict: 'FAIL',
      blockingApp: true,
      code: 'SPINNER_STUCK',
    };
  }

  // 11. Horizontal overflow (mobile = MAJOR, desktop = MINOR)
  if (kind === 'horizontal_overflow' || kind === 'overflow') {
    return {
      origin: 'APP',
      severity: viewport === 'mobile' ? 'MAJOR' : 'MINOR',
      verdict: 'FAIL',
      blockingApp: viewport === 'mobile',
      code: viewport === 'mobile' ? 'MOBILE_OVERFLOW' : 'DESKTOP_OVERFLOW',
    };
  }

  // Default fallback respecting provided fields
  const verdict = VERDICTS.includes(issue.verdict) ? issue.verdict : 'FAIL';
  const severity = SEVERITIES.includes(issue.severity) ? issue.severity : (verdict === 'FAIL' ? 'MAJOR' : 'INFO');
  const origin = ORIGINS.includes(issue.origin) ? issue.origin : 'APP';
  return {
    origin,
    severity,
    verdict,
    blockingApp: verdict === 'FAIL' && origin === 'APP',
    code: String(issue.code || kind || 'CHECK_RESULT').toUpperCase(),
  };
}

export function createEvidenceCheck({
  id,
  criterionId = '',
  layer = 'browser',
  verdict = 'PASS',
  severity = 'INFO',
  origin = 'APP',
  relation = 'IN_SCOPE',
  kind = '',
  file = '',
  selector = '',
  route = '',
  fingerprint = '',
  detail = '',
  evidenceRefs = [],
  durationMs = 0,
  critical = true,
  code = '',
} = {}) {
  const safeVerdict = VERDICTS.includes(verdict) ? verdict : 'NOT_TESTED';
  const safeSeverity = SEVERITIES.includes(severity) ? severity : 'INFO';
  const safeOrigin = ORIGINS.includes(origin) ? origin : 'APP';
  const safeRelation = RELATIONS.includes(relation) ? relation : 'IN_SCOPE';
  const layerAlias = { db: 'database', ui: 'browser', test: 'unit' };
  const mappedLayer = layerAlias[String(layer || '').toLowerCase()] || layer;
  const safeLayer = LAYERS.includes(mappedLayer) ? mappedLayer : 'browser';
  const fp = fingerprint && String(fingerprint).length >= 8
    ? String(fingerprint)
    : computeEvidenceFingerprint({ kind: kind || id, message: detail, file, selector, route });

  return {
    id: String(id || 'check'),
    criterionId: String(criterionId || id || ''),
    layer: safeLayer,
    verdict: safeVerdict,
    severity: safeSeverity,
    origin: safeOrigin,
    relation: safeRelation,
    fingerprint: fp,
    detail: String(detail || '').slice(0, 1200),
    evidenceRefs: Array.isArray(evidenceRefs) ? evidenceRefs.map(String) : [],
    durationMs: Math.max(0, Number(durationMs || 0)),
    critical: critical !== false,
    ...(code ? { code: String(code) } : {}),
  };
}

export function createEvidenceEnvelope({
  runId = `qa_${Date.now().toString(36)}`,
  projectId = null,
  taskId = null,
  phase = 'post_change',
  scope = {},
  environment = {},
  checks = [],
  artifacts = {},
  cost = {},
  baselineFingerprints = null,
} = {}) {
  const normalizedChecks = (Array.isArray(checks) ? checks : []).map((raw) => {
    const c = createEvidenceCheck(raw);
    if (baselineFingerprints && baselineFingerprints.has(c.fingerprint) && c.verdict === 'FAIL') {
      c.relation = 'PRE_EXISTING';
    }
    return c;
  });

  const envObj = {
    node: String(environment.node || process.version),
    chromium: environment.chromium === 'available' ? 'available' : 'missing',
    viewports: Array.isArray(environment.viewports) && environment.viewports.length
      ? environment.viewports.map(String)
      : ['desktop', 'mobile'],
  };

  const envelope = {
    runId: String(runId),
    projectId: projectId ? String(projectId) : null,
    taskId: taskId ? String(taskId) : null,
    phase: PHASES.includes(phase) ? phase : 'post_change',
    scope: {
      changedFiles: Array.isArray(scope.changedFiles) ? scope.changedFiles.map(String) : [],
      criteriaIds: Array.isArray(scope.criteriaIds) ? scope.criteriaIds.map(String) : [],
      mode: scope.mode === 'full' ? 'full' : 'impact',
    },
    environment: envObj,
    checks: normalizedChecks,
    artifacts: {
      screenshots: Array.isArray(artifacts.screenshots) ? artifacts.screenshots : [],
      har: artifacts.har ? String(artifacts.har) : null,
      consoleLog: Array.isArray(artifacts.consoleLog) ? artifacts.consoleLog : [],
      networkLog: Array.isArray(artifacts.networkLog) ? artifacts.networkLog : [],
    },
    cost: {
      aiCalls: Math.max(0, Number(cost.aiCalls || 0)),
      chromiumLaunches: Math.max(0, Number(cost.chromiumLaunches || 0)),
      durationMs: Math.max(0, Number(cost.durationMs || 0)),
    },
    summary: { verdict: 'PASS', reasonCodes: [] },
  };

  envelope.summary = evaluateEvidenceVerdict(envelope);
  return envelope;
}

/**
 * Evaluate overall verdict strictly from checks following Spec Section 3.3:
 * - FAIL only on deterministic APP + IN_SCOPE failure
 * - Critical NOT_TESTED / BLOCKED cannot produce PASS (yields INCOMPLETE/BLOCKED/NOT_TESTED)
 */
export function evaluateEvidenceVerdict(evidence = {}) {
  const checks = Array.isArray(evidence.checks) ? evidence.checks : [];
  const reasonCodes = new Set();

  const appInScopeFailures = checks.filter(
    (c) => c.verdict === 'FAIL' && c.origin === 'APP' && c.relation === 'IN_SCOPE',
  );
  const blockerOrMajorFailures = appInScopeFailures.filter(
    (c) => c.severity === 'BLOCKER' || c.severity === 'MAJOR' || c.critical !== false,
  );

  for (const c of checks) {
    if (c.code) reasonCodes.add(c.code);
    if (c.relation === 'PRE_EXISTING' && c.verdict === 'FAIL') reasonCodes.add('PRE_EXISTING_ISSUE');
    if (c.origin === 'QA_HARNESS' && c.verdict === 'BLOCKED') reasonCodes.add('QA_HARNESS_BLOCKED');
    if (c.origin === 'PROVIDER' && c.verdict === 'BLOCKED') reasonCodes.add('PROVIDER_BLOCKED');
    if (c.origin === 'ENVIRONMENT' && c.verdict === 'NOT_TESTED') reasonCodes.add('ENVIRONMENT_NOT_TESTED');
  }

  if (blockerOrMajorFailures.length > 0) {
    return {
      verdict: 'FAIL',
      reasonCodes: [...reasonCodes],
      failedCount: blockerOrMajorFailures.length,
      appFailures: blockerOrMajorFailures.map((c) => c.id),
    };
  }

  const criticalIncomplete = checks.filter(
    (c) => c.critical !== false && (c.verdict === 'NOT_TESTED' || c.verdict === 'BLOCKED' || c.verdict === 'SKIPPED'),
  );
  if (criticalIncomplete.length > 0) {
    const allProviderBlocked = criticalIncomplete.some((c) => c.origin === 'PROVIDER');
    const anyPassed = checks.some((c) => c.verdict === 'PASS');
    const allSkipped = checks.every((c) => c.verdict === 'SKIPPED');
    const verdict = allProviderBlocked
      ? 'BLOCKED'
      : (allSkipped ? 'SKIPPED' : (anyPassed ? 'INCOMPLETE' : criticalIncomplete[0].verdict));
    return {
      verdict,
      reasonCodes: [...reasonCodes],
      incompleteCount: criticalIncomplete.length,
    };
  }

  const anyBlocked = checks.some((c) => c.verdict === 'BLOCKED' && c.origin === 'PROVIDER');
  if (anyBlocked) {
    return { verdict: 'BLOCKED', reasonCodes: [...reasonCodes] };
  }

  if (checks.length === 0) {
    return { verdict: 'NOT_TESTED', reasonCodes: ['NO_CHECKS_EXECUTED'] };
  }

  if (checks.every((c) => c.verdict === 'SKIPPED')) {
    return { verdict: 'SKIPPED', reasonCodes: [...reasonCodes, 'ALL_CHECKS_SKIPPED'] };
  }
  if (checks.every((c) => c.verdict === 'NOT_TESTED' || c.verdict === 'SKIPPED')) {
    return { verdict: 'NOT_TESTED', reasonCodes: [...reasonCodes, 'NO_CHECKS_EXECUTED'] };
  }

  return {
    verdict: 'PASS',
    reasonCodes: [...reasonCodes],
  };
}

export function validateEvidence(ev) {
  const errors = [];
  if (!ev || typeof ev !== 'object') return { ok: false, errors: ['Evidence must be an object'] };
  for (const k of EVIDENCE_JSON_SCHEMA.required) {
    if (ev[k] === undefined) errors.push(`Missing required field: ${k}`);
  }
  if (!PHASES.includes(ev.phase)) errors.push(`Invalid phase: ${ev.phase}`);
  if (!ev.scope || !Array.isArray(ev.scope.changedFiles) || !Array.isArray(ev.scope.criteriaIds)) {
    errors.push('Invalid scope object');
  }
  if (!ev.environment || !['available', 'missing'].includes(ev.environment.chromium)) {
    errors.push('Invalid environment object');
  }
  if (!Array.isArray(ev.checks)) {
    errors.push('checks must be an array');
  } else {
    ev.checks.forEach((c, idx) => {
      if (!c || typeof c !== 'object') { errors.push(`checks[${idx}] must be an object`); return; }
      if (!c.id) errors.push(`checks[${idx}].id required`);
      if (!LAYERS.includes(c.layer)) errors.push(`checks[${idx}].layer invalid: ${c.layer}`);
      if (!VERDICTS.includes(c.verdict)) errors.push(`checks[${idx}].verdict invalid: ${c.verdict}`);
      if (!SEVERITIES.includes(c.severity)) errors.push(`checks[${idx}].severity invalid: ${c.severity}`);
      if (!ORIGINS.includes(c.origin)) errors.push(`checks[${idx}].origin invalid: ${c.origin}`);
      if (!RELATIONS.includes(c.relation)) errors.push(`checks[${idx}].relation invalid: ${c.relation}`);
      if (!c.fingerprint || String(c.fingerprint).length < 8) errors.push(`checks[${idx}].fingerprint invalid`);
    });
  }
  if (!ev.summary || !OVERALL_VERDICTS.includes(ev.summary.verdict)) {
    errors.push(`Invalid summary.verdict: ${ev.summary?.verdict}`);
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Legacy -> Unified Adapters (Phase 2)
// ---------------------------------------------------------------------------

export function fromPlaywrightResult(res = {}, { relation = 'IN_SCOPE', route = '/' } = {}) {
  const checks = [];
  const ev = res?.evidence || {};
  const status = String(res?.status || '').toLowerCase();

  if (status === 'skipped' || ev.browserAvailable === false) {
    const cls = classifyIssueSeverity({ kind: 'browser_unavailable', message: res?.reason || res?.error || 'Chromium unavailable' });
    checks.push(createEvidenceCheck({
      id: 'browser:availability',
      criterionId: 'boot_ui',
      layer: 'browser',
      ...cls,
      relation: 'IN_SCOPE',
      kind: 'browser_unavailable',
      route,
      detail: res?.reason || res?.error || 'Chromium unavailable (NOT_TESTED)',
      critical: true,
    }));
    return checks;
  }

  if (res?.error && /navigation|net::ERR_|ECONNREFUSED|timeout/i.test(String(res.error))) {
    const cls = classifyIssueSeverity({ kind: 'navigation_failed', message: res.error });
    checks.push(createEvidenceCheck({
      id: 'browser:navigation',
      criterionId: 'boot_ui',
      layer: 'browser',
      ...cls,
      relation,
      kind: 'navigation_failed',
      route,
      detail: res.error,
      critical: true,
    }));
  } else {
    checks.push(createEvidenceCheck({
      id: 'browser:boot',
      criterionId: 'boot_ui',
      layer: 'browser',
      verdict: status === 'passed' || ev.loaded ? 'PASS' : 'FAIL',
      severity: status === 'passed' || ev.loaded ? 'INFO' : 'BLOCKER',
      origin: 'APP',
      relation,
      route,
      detail: ev.loaded ? 'Page booted and rendered non-empty UI' : (res?.error || 'Page failed to render'),
      evidenceRefs: [ev.screenshotPath].filter(Boolean).map((s) => `screenshot:${s}`),
      critical: true,
    }));
  }

  for (const err of (ev.pageErrors || [])) {
    const cls = classifyIssueSeverity({ kind: 'pageerror', message: err });
    checks.push(createEvidenceCheck({
      id: 'browser:pageerror',
      criterionId: 'no_runtime_errors',
      layer: 'browser',
      ...cls,
      relation,
      kind: 'pageerror',
      route,
      detail: err,
      evidenceRefs: ['console:pageerror'],
      critical: true,
    }));
  }

  for (const err of (ev.consoleErrors || [])) {
    const cls = classifyIssueSeverity({ kind: 'console_error', message: err });
    checks.push(createEvidenceCheck({
      id: 'browser:console_error',
      criterionId: 'no_runtime_errors',
      layer: 'browser',
      ...cls,
      relation,
      kind: 'console_error',
      route,
      detail: err,
      evidenceRefs: ['console:error'],
      critical: true,
    }));
  }

  const reqsToCheck = Array.isArray(ev.criticalRequests) ? ev.criticalRequests : (ev.failedRequests || []);
  for (const req of reqsToCheck) {
    const cls = classifyIssueSeverity({
      kind: /\/api\//i.test(req.url || '') ? 'api_error' : 'internal_asset_404',
      status: req.status || 500,
      url: req.url || '',
      resourceType: req.resourceType || '',
      thirdParty: Boolean(req.thirdParty),
      message: `${req.method || 'GET'} ${req.url || ''} -> ${req.status || req.error || 'failed'}`,
    });
    checks.push(createEvidenceCheck({
      id: `browser:network:${req.url || 'req'}`.slice(0, 80),
      criterionId: 'no_runtime_errors',
      layer: 'browser',
      ...cls,
      relation,
      route: req.url || route,
      detail: `${req.method || 'GET'} ${req.url || ''} -> ${req.status || req.error || 'failed'}`,
      evidenceRefs: [`network:${req.url || ''}`],
      critical: cls.blockingApp,
    }));
  }
  for (const req of (ev.authWarnings || [])) {
    checks.push(createEvidenceCheck({
      id: `browser:auth:${req.url || 'req'}`.slice(0, 80),
      criterionId: 'no_runtime_errors',
      layer: 'browser',
      verdict: 'PASS',
      severity: 'INFO',
      origin: 'APP',
      relation: 'UNRELATED',
      code: 'AUTH_REQUIRED_UNAUTHENTICATED',
      route: req.url || route,
      detail: `Unauthenticated auth-gated API probe returned HTTP ${req.status} (${req.method || 'GET'} ${req.url || ''}) — expected before sign-in`,
      evidenceRefs: [`network:${req.url || ''}`],
      critical: false,
    }));
  }

  if (Number(ev.horizontalOverflowPx || 0) > 2) {
    const cls = classifyIssueSeverity({ kind: 'horizontal_overflow', viewport: 'desktop', message: `overflow ${ev.horizontalOverflowPx}px` });
    checks.push(createEvidenceCheck({
      id: 'browser:overflow_desktop',
      criterionId: 'scroll_layout',
      layer: 'browser',
      ...cls,
      relation,
      kind: 'horizontal_overflow',
      detail: `Horizontal overflow ${ev.horizontalOverflowPx}px`,
      critical: cls.severity === 'BLOCKER' || cls.severity === 'MAJOR',
    }));
  }

  if (Array.isArray(ev.blockingOverlays) && ev.blockingOverlays.length > 0) {
    const cls = classifyIssueSeverity({ kind: 'blocking_overlay', message: ev.blockingOverlays.join(', ') });
    checks.push(createEvidenceCheck({
      id: 'browser:blocking_overlay',
      criterionId: 'scroll_layout',
      layer: 'browser',
      ...cls,
      relation,
      kind: 'blocking_overlay',
      detail: `Blocking overlay: ${ev.blockingOverlays.join(', ')}`,
      critical: true,
    }));
  }

  for (const act of (ev.actionResults || [])) {
    if (act?.kind !== 'i18n_switcher') continue;
    const failed = !act.performed || !act.changed || !act.textChanged || act.stubDetected || (act.requireHeader && act.inHeader === false);
    checks.push(createEvidenceCheck({
      id: 'browser:i18n_switcher',
      criterionId: 'i18n_switcher_works',
      layer: 'browser',
      verdict: failed ? 'FAIL' : 'PASS',
      severity: failed ? 'MAJOR' : 'INFO',
      origin: 'APP',
      relation,
      kind: 'i18n_switcher',
      detail: act.note || (failed ? 'Language switcher verification failed' : 'Language switcher verified'),
      critical: true,
    }));
  }

  return checks;
}

export function fromBackendQaResult(res = null, { relation = 'IN_SCOPE' } = {}) {
  if (!res) return [];
  if (res.status === 'NOT_APPLICABLE') return [];
  if (res.status === 'NOT_TESTED') {
    return [createEvidenceCheck({
      id: 'backend:qa',
      criterionId: 'backend_qa',
      layer: 'backend',
      verdict: 'NOT_TESTED',
      severity: 'INFO',
      origin: res.origin || 'ENVIRONMENT',
      relation,
      detail: res.reason || 'Backend QA not tested',
      critical: false,
    })];
  }
  if (res.status === 'BLOCKED' || res.origin === 'QA_HARNESS' || res.probeBlocked) {
    return [createEvidenceCheck({
      id: 'backend:qa_probe',
      criterionId: 'backend_qa',
      layer: 'backend',
      verdict: 'BLOCKED',
      severity: 'INFO',
      origin: 'QA_HARNESS',
      relation,
      route: res.evidenceRef?.route || '',
      code: 'QA_HARNESS_BLOCKED',
      detail: res.reason || 'Backend QA probe blocked by strict domain validation',
      critical: false,
    })];
  }
  return [createEvidenceCheck({
    id: 'backend:crud_persistence',
    criterionId: 'backend_qa',
    layer: 'backend',
    verdict: res.ok ? 'PASS' : 'FAIL',
    severity: res.ok ? 'INFO' : 'MAJOR',
    origin: res.origin || 'APP',
    relation,
    route: res.evidenceRef?.route || '',
    detail: res.reason || `Backend QA score ${res.score || 0}/100`,
    critical: true,
  })];
}

export function fromBrowserAgentResult(res = null, { relation = 'IN_SCOPE' } = {}) {
  if (!res) return [];
  if (res.status === 'NOT_AVAILABLE' || res.status === 'BLOCKED') {
    return [createEvidenceCheck({
      id: 'browser_agent:availability',
      criterionId: 'boot_ui',
      layer: 'browser',
      verdict: 'NOT_TESTED',
      severity: 'INFO',
      origin: 'ENVIRONMENT',
      relation,
      detail: res.error || res.summary || 'Browser agent unavailable',
      critical: true,
    })];
  }
  const findings = Array.isArray(res.findings) ? res.findings : [];
  if (!findings.length) {
    return [createEvidenceCheck({
      id: 'browser_agent:run',
      criterionId: 'boot_ui',
      layer: 'browser',
      verdict: res.ok === false || res.status === 'FAIL' ? 'FAIL' : 'PASS',
      severity: res.ok === false || res.status === 'FAIL' ? 'MAJOR' : 'INFO',
      origin: 'APP',
      relation,
      detail: res.summary || res.error || `Browser agent ${res.status || 'PASS'}`,
      critical: true,
    })];
  }
  return findings.map((f, idx) => {
    const cls = classifyIssueSeverity({
      kind: String(f.type || f.code || '').toLowerCase(),
      message: f.message || '',
      origin: f.origin,
      thirdParty: f.origin === 'THIRD_PARTY',
      viewport: f.viewport,
    });
    return createEvidenceCheck({
      id: `browser_agent:${f.code || idx}`,
      criterionId: f.criterionId || 'boot_ui',
      layer: 'browser',
      ...cls,
      relation,
      detail: f.message || String(f.code || ''),
      critical: cls.blockingApp,
    });
  });
}

export function toLegacyPanelChecks(evidence = {}) {
  const checks = Array.isArray(evidence.checks) ? evidence.checks : [];
  const byLayer = new Map();
  for (const c of checks) {
    if (!byLayer.has(c.layer)) byLayer.set(c.layer, []);
    byLayer.get(c.layer).push(c);
  }
  const out = [];
  for (const [layer, list] of byLayer.entries()) {
    const failed = list.find((c) => c.verdict === 'FAIL' && c.origin === 'APP' && c.relation === 'IN_SCOPE');
    const notTested = list.every((c) => c.verdict === 'NOT_TESTED' || c.verdict === 'BLOCKED');
    out.push({
      name: layer === 'browser' ? 'browser_qa' : layer,
      pass: notTested ? null : !failed,
      status: notTested ? (list[0]?.verdict || 'NOT_TESTED') : (failed ? 'FAIL' : 'PASS'),
      skipped: notTested,
      origin: notTested ? (list[0]?.origin || 'ENVIRONMENT') : (failed?.origin || 'APP'),
      detail: failed ? failed.detail : (list[0]?.detail || 'ok'),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Unified Task Evidence Record & Completion Gate (v1.37.0 — Phase 5)
// ---------------------------------------------------------------------------

/**
 * Create a single canonical evidence record for a completed/paused/failed task.
 */
export function createTaskEvidenceRecord({
  taskId = null,
  missionId = null,
  projectId = null,
  mode = 'IMPROVE',
  originalRequest = '',
  taskPlan = [],
  acceptanceCriteria = [],
  filesChanged = [],
  commandsExecuted = [],
  buildResults = null,
  testResults = null,
  browserQaResults = null,
  screenshots = [],
  errors = [],
  repairHistory = [],
  finalDiff = null,
  unresolvedIssues = [],
  qaEnvelope = null,
  journeyResult = null,
  status = 'NOT_TESTED',
} = {}) {
  const safeStatus = TASK_GATE_STATUSES.includes(status) ? status : 'NOT_TESTED';
  return {
    schemaVersion: 'TaskEvidenceRecordV1',
    createdAt: new Date().toISOString(),
    taskId: taskId ? String(taskId) : null,
    missionId: missionId ? String(missionId) : null,
    projectId: projectId ? String(projectId) : null,
    mode: String(mode || 'IMPROVE').toUpperCase(),
    originalRequest: String(originalRequest || '').slice(0, 4000),
    taskPlan: Array.isArray(taskPlan) ? taskPlan.slice(0, 40) : [],
    acceptanceCriteria: Array.isArray(acceptanceCriteria) ? acceptanceCriteria.slice(0, 40) : [],
    filesChanged: [...new Set((Array.isArray(filesChanged) ? filesChanged : []).map(String).filter(Boolean))].slice(0, 200),
    commandsExecuted: Array.isArray(commandsExecuted) ? commandsExecuted.slice(-80) : [],
    buildResults: buildResults || null,
    testResults: testResults || null,
    browserQaResults: browserQaResults || null,
    screenshots: [...new Set((Array.isArray(screenshots) ? screenshots : []).map((s) => (typeof s === 'string' ? s : s?.path)).filter(Boolean))].slice(0, 40),
    errors: Array.isArray(errors) ? errors.slice(-50) : [],
    repairHistory: Array.isArray(repairHistory) ? repairHistory.slice(-30) : [],
    finalDiff: finalDiff || null,
    unresolvedIssues: Array.isArray(unresolvedIssues) ? unresolvedIssues.slice(-40) : [],
    qaEnvelope: qaEnvelope || null,
    journeyResult: journeyResult || null,
    status: safeStatus,
  };
}

function normalizeGateLayer(raw = '') {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'db' || s === 'sqlite' || s === 'database' || s === 'persistence') return 'database';
  if (s === 'api' || s === 'http' || s === 'route') return 'api';
  if (s === 'backend') return 'backend';
  if (s === 'runtime' || s === 'preview' || s === 'server' || s === 'boot') return 'runtime';
  if (s === 'ui' || s === 'browser' || s === 'dom' || s === 'a11y' || s === 'visual' || s === 'interaction') return 'browser';
  if (s === 'journey' || s === 'e2e') return 'journey';
  if (s === 'build' || s === 'static' || s === 'code' || s === 'syntax') return 'build';
  if (s === 'test' || s === 'unit' || s === 'regression') return 'unit';
  return s || 'any';
}

function inferCriterionLayers(criterion) {
  if (Array.isArray(criterion?.layers) && criterion.layers.length) {
    return criterion.layers.map(normalizeGateLayer);
  }
  if (criterion?.layer) {
    return [normalizeGateLayer(criterion.layer)];
  }
  const layers = new Set();
  if (criterion?.requiresDb) layers.add('database');
  if (criterion?.requiresApi) layers.add('api');
  if (criterion?.requiresBrowser || criterion?.requiresInteraction) layers.add('browser');
  const text = String(criterion?.text || criterion?.description || criterion?.id || '');
  if (/\b(?:db|database|sqlite|persist|persists|persistence|reload|saved?\s+to\s+db|database\s+row)\b|cơ\s*sở\s*dữ\s*liệu|lưu\s*(?:vào\s*)?(?:db|dữ\s*liệu)|tải\s*lại\s*trang/i.test(text)) {
    layers.add('database');
  }
  if (/\b(?:api|endpoint|route|http|post|get|put|delete|status\s*20\d|json)\b/i.test(text)) {
    layers.add('api');
  }
  if (/\b(?:ui|page|button|click|render|screen|modal|theme|dark|menu|cart|form|search|filter|input|image|img|dashboard|login)\b|giao\s*diện|hiển\s*thị|nút|ảnh|giỏ\s*hàng|đăng\s*nhập|thực\s*đơn/i.test(text)) {
    layers.add('browser');
  }
  if (/\b(?:journey|end[- ]to[- ]end|e2e|checkout)\b|luồng\s*người\s*dùng/i.test(text)) {
    layers.add('journey');
  }
  if (/\b(?:build|compile|syntax|lint)\b/i.test(text)) {
    layers.add('build');
  }
  if (/\b(?:test|unit|spec)\b/i.test(text)) {
    layers.add('unit');
  }
  return layers.size ? [...layers] : ['any'];
}

function checkMatchesLayer(check, requiredLayer, criterion) {
  const cLayer = normalizeGateLayer(check.layer);
  const cId = String(check.id || '').toLowerCase();
  const cKind = String(check.kind || '').toLowerCase();

  if (requiredLayer === 'database') {
    // UI clicks and plain HTTP 200 API checks MUST NOT satisfy DB persistence criteria!
    if (cLayer === 'database') return true;
    if (cLayer === 'backend' && /crud_persistence|db_persist|sqlite|seed_drift/i.test(`${cId} ${cKind} ${check.detail || ''}`)) return true;
    return false;
  }
  if (requiredLayer === 'api') {
    if (cLayer === 'api' || cLayer === 'backend') return true;
    return false;
  }
  if (requiredLayer === 'browser') {
    if (cLayer !== 'browser') return false;
    // Plain preview boot alone cannot satisfy an interactive/feature-specific criterion
    if (criterion?.requiresInteraction && /^browser(?:_session)?:(?:boot|loaded|navigation)$/i.test(cId)) {
      return false;
    }
    return true;
  }
  if (requiredLayer === 'runtime') {
    return cLayer === 'runtime' || cLayer === 'browser' || cLayer === 'api' || cLayer === 'backend';
  }
  if (requiredLayer === 'journey') {
    return cLayer === 'journey';
  }
  if (requiredLayer === 'build') {
    return cLayer === 'build';
  }
  if (requiredLayer === 'unit') {
    return cLayer === 'unit';
  }
  return true;
}

/**
 * Evaluate the Completion Gate (v1.37.0 — Phase 5).
 * Enforces honest evidence rules:
 *  - SKIPPED or NOT_TESTED never produces PASS for a required criterion
 *  - Preview boot / HTTP 200 alone cannot satisfy feature/DB criteria
 *  - UI click alone cannot satisfy database persistence criteria
 *  - Returns strictly one of: PASS | FAIL | BLOCKED | SKIPPED | NOT_TESTED
 */
export function evaluateCompletionGate({
  record = null,
  acceptanceCriteria = null,
  checks = [],
  requireLiveBrowser = false,
  requireDbPersistence = false,
  verificationPlan = null,
} = {}) {
  const allChecks = [];
  const pushNormalized = (list) => {
    for (const raw of (Array.isArray(list) ? list : [])) {
      if (!raw || typeof raw !== 'object') continue;
      allChecks.push(createEvidenceCheck(raw));
    }
  };

  pushNormalized(checks);
  pushNormalized(record?.qaEnvelope?.checks);
  pushNormalized(record?.journeyResult?.checks);
  if (Array.isArray(record?.browserQaResults)) {
    for (const b of record.browserQaResults) {
      pushNormalized(b?.evidence?.checks || b?.checks);
    }
  } else if (record?.browserQaResults?.evidence?.checks || record?.browserQaResults?.checks) {
    pushNormalized(record.browserQaResults.evidence?.checks || record.browserQaResults.checks);
  }

  const rawCriteria = Array.isArray(acceptanceCriteria)
    ? acceptanceCriteria
    : (Array.isArray(record?.acceptanceCriteria) ? record.acceptanceCriteria : []);

  const criteria = rawCriteria.map((c, idx) => (typeof c === 'string'
    ? { id: `ac_${idx + 1}`, text: c, required: true }
    : {
        id: String(c?.id || `ac_${idx + 1}`),
        text: String(c?.text || c?.description || c?.title || c?.id || `Criterion ${idx + 1}`),
        required: c?.required !== false,
        ...c,
      }));

  if (requireLiveBrowser && !criteria.some((c) => inferCriterionLayers(c).includes('browser'))) {
    criteria.push({ id: 'gate:live_browser', text: 'Live browser verification passed', required: true, layers: ['browser'] });
  }
  if (requireDbPersistence && !criteria.some((c) => inferCriterionLayers(c).includes('database'))) {
    criteria.push({ id: 'gate:db_persistence', text: 'Database persistence verified', required: true, layers: ['database'] });
  }
  if (verificationPlan && Array.isArray(verificationPlan.requiredLayers)) {
    const existingLayers = new Set(criteria.flatMap((c) => inferCriterionLayers(c)));
    const hasSuggestedTests = Array.isArray(verificationPlan.suggestedTests) && verificationPlan.suggestedTests.length > 0;
    for (const rawLayer of verificationPlan.requiredLayers) {
      if (rawLayer === 'regression' && !hasSuggestedTests) continue;
      const normL = normalizeGateLayer(rawLayer);
      if (existingLayers.has(normL)) continue;
      existingLayers.add(normL);
      criteria.push({
        id: `impact:layer:${rawLayer}`,
        text: `Impact verification layer "${rawLayer}" passed`,
        required: true,
        layers: [normL],
      });
    }
  }

  const criteriaResults = [];
  const blockingReasons = [];
  const evidenceRefs = new Set();

  for (const crit of criteria) {
    const reqLayers = inferCriterionLayers(crit);
    const idMatched = allChecks.filter((ch) => ch.criterionId && ch.criterionId === crit.id);
    const layerStatuses = [];
    const matchedIds = [];

    for (const layer of reqLayers) {
      const pool = idMatched.length
        ? idMatched.filter((ch) => checkMatchesLayer(ch, layer, crit))
        : allChecks.filter((ch) => checkMatchesLayer(ch, layer, crit));
      for (const ch of pool) {
        matchedIds.push(ch.id);
        for (const r of (ch.evidenceRefs || [])) evidenceRefs.add(r);
      }

      if (!pool.length) {
        layerStatuses.push({ layer, status: 'NOT_TESTED', reason: `No ${layer} evidence recorded` });
        continue;
      }
      const inScopeFail = pool.find((ch) => ch.verdict === 'FAIL' && ch.origin === 'APP' && ch.relation === 'IN_SCOPE');
      if (inScopeFail) {
        layerStatuses.push({ layer, status: 'FAIL', reason: inScopeFail.detail || inScopeFail.id });
        continue;
      }
      const blocked = pool.find((ch) => ch.verdict === 'BLOCKED');
      if (blocked) {
        layerStatuses.push({ layer, status: 'BLOCKED', reason: blocked.detail || blocked.id });
        continue;
      }
      const hasPass = pool.some((ch) => ch.verdict === 'PASS' && (ch.origin === 'APP' || ch.origin === 'QA_HARNESS'));
      if (hasPass) {
        layerStatuses.push({ layer, status: 'PASS', reason: 'Verified' });
        continue;
      }
      if (pool.every((ch) => ch.verdict === 'SKIPPED')) {
        layerStatuses.push({ layer, status: 'SKIPPED', reason: `All ${layer} checks were skipped` });
        continue;
      }
      layerStatuses.push({ layer, status: 'NOT_TESTED', reason: `${layer} checks were not executed` });
    }

    let cStatus = 'PASS';
    if (layerStatuses.some((l) => l.status === 'FAIL')) cStatus = 'FAIL';
    else if (layerStatuses.some((l) => l.status === 'BLOCKED')) cStatus = 'BLOCKED';
    else if (layerStatuses.some((l) => l.status === 'NOT_TESTED')) cStatus = 'NOT_TESTED';
    else if (layerStatuses.some((l) => l.status === 'SKIPPED')) cStatus = 'SKIPPED';

    const reason = cStatus === 'PASS'
      ? 'Satisfied by matching layer evidence'
      : layerStatuses.filter((l) => l.status !== 'PASS').map((l) => `${l.layer}: ${l.reason}`).join('; ');

    if (crit.required && cStatus !== 'PASS') {
      blockingReasons.push(`[${cStatus}] ${crit.id}: ${reason}`);
    }

    criteriaResults.push({
      id: crit.id,
      text: crit.text,
      required: crit.required,
      requiredLayers: reqLayers,
      status: cStatus,
      reason,
      evidenceIds: [...new Set(matchedIds)],
    });
  }

  // Global in-scope critical failures cannot be hidden by an empty or narrow criteria list
  const globalAppFails = allChecks.filter(
    (c) => c.verdict === 'FAIL' && c.origin === 'APP' && c.relation === 'IN_SCOPE'
      && (c.severity === 'BLOCKER' || c.severity === 'MAJOR' || c.critical !== false),
  );
  const globalProviderBlocked = allChecks.filter((c) => c.verdict === 'BLOCKED' && c.origin === 'PROVIDER');

  const requiredResults = criteriaResults.filter((r) => r.required);
  let status = 'PASS';

  if (requiredResults.some((r) => r.status === 'FAIL') || globalAppFails.length > 0) {
    status = 'FAIL';
    if (!requiredResults.some((r) => r.status === 'FAIL')) {
      for (const f of globalAppFails.slice(0, 5)) {
        blockingReasons.push(`[FAIL] ${f.id}: ${f.detail}`);
      }
    }
  } else if (requiredResults.some((r) => r.status === 'BLOCKED') || globalProviderBlocked.length > 0) {
    status = 'BLOCKED';
    if (!requiredResults.some((r) => r.status === 'BLOCKED')) {
      for (const b of globalProviderBlocked.slice(0, 3)) {
        blockingReasons.push(`[BLOCKED] ${b.id}: ${b.detail}`);
      }
    }
  } else if (requiredResults.length > 0) {
    if (requiredResults.some((r) => r.status === 'NOT_TESTED')) status = 'NOT_TESTED';
    else if (requiredResults.some((r) => r.status === 'SKIPPED')) status = 'SKIPPED';
  } else {
    // No explicit acceptance criteria supplied — require at least one real PASS check
    if (allChecks.length === 0) {
      status = 'NOT_TESTED';
      blockingReasons.push('[NOT_TESTED] No verification checks were executed.');
    } else if (allChecks.every((c) => c.verdict === 'SKIPPED')) {
      status = 'SKIPPED';
      blockingReasons.push('[SKIPPED] All verification checks were skipped.');
    } else if (allChecks.some((c) => c.critical !== false && c.verdict === 'NOT_TESTED')) {
      status = 'NOT_TESTED';
      blockingReasons.push('[NOT_TESTED] Critical verification check was not tested.');
    } else if (!allChecks.some((c) => c.verdict === 'PASS')) {
      status = 'NOT_TESTED';
      blockingReasons.push('[NOT_TESTED] No passing verification check recorded.');
    }
  }

  const counts = {
    totalCriteria: criteriaResults.length,
    passed: criteriaResults.filter((r) => r.status === 'PASS').length,
    failed: criteriaResults.filter((r) => r.status === 'FAIL').length,
    blocked: criteriaResults.filter((r) => r.status === 'BLOCKED').length,
    skipped: criteriaResults.filter((r) => r.status === 'SKIPPED').length,
    notTested: criteriaResults.filter((r) => r.status === 'NOT_TESTED').length,
    totalChecks: allChecks.length,
  };

  return {
    status,
    passed: status === 'PASS',
    criteriaResults,
    blockingReasons,
    evidenceRefs: [...evidenceRefs],
    counts,
    summary: `Completion gate: ${status} (${counts.passed}/${counts.totalCriteria} criteria passed, ${counts.totalChecks} check(s))`,
  };
}

export default {
  VERDICTS,
  OVERALL_VERDICTS,
  TASK_GATE_STATUSES,
  SEVERITIES,
  ORIGINS,
  RELATIONS,
  LAYERS,
  PHASES,
  EVIDENCE_JSON_SCHEMA,
  normalizeDiagnosticText,
  computeEvidenceFingerprint,
  classifyIssueSeverity,
  createEvidenceCheck,
  createEvidenceEnvelope,
  evaluateEvidenceVerdict,
  validateEvidence,
  createTaskEvidenceRecord,
  evaluateCompletionGate,
  fromPlaywrightResult,
  fromBackendQaResult,
  fromBrowserAgentResult,
  toLegacyPanelChecks,
};
