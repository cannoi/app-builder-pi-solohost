import { QUALITY_STATUS, QUALITY_THRESHOLDS, requireEvidenceStatus } from '../quality/contract.js';

export { QUALITY_STATUS, QUALITY_THRESHOLDS, requireEvidenceStatus };

export function normalizeQualityCheck(name, result = {}) {
  let status = String(result.status || (result.ok === true ? 'PASSED' : result.ok === false ? 'FAILED' : 'NOT TESTED')).toUpperCase().replaceAll('_', ' ');
  if (!QUALITY_STATUS.includes(status)) status = 'NOT TESTED';
  if (status === 'PASSED' && result.evidenceRef !== undefined) {
    const checked = requireEvidenceStatus('PASS', result.evidenceRef, { httpOnly: Boolean(result.httpOnly) });
    if (checked.status !== 'PASS') status = 'NOT TESTED';
  }
  return {
    name: String(name || result.name || 'check').slice(0, 100),
    status,
    summary: String(result.summary || result.message || '').slice(0, 800),
    evidence: result.evidence ?? result.details ?? null,
    evidenceRef: result.evidenceRef ?? result.evidence ?? null,
    durationMs: Math.max(0, Number(result.durationMs || 0)),
    required: result.required !== false,
  };
}

export function buildQualityReport(checks = [], { requirements = null, generatedAt = new Date().toISOString() } = {}) {
  const normalized = (Array.isArray(checks) ? checks : []).map((check, i) => normalizeQualityCheck(check?.name || `check-${i + 1}`, check));
  const required = normalized.filter((c) => c.required && c.status !== 'NOT APPLICABLE');
  const passed = required.filter((c) => c.status === 'PASSED').length;
  const failed = required.filter((c) => c.status === 'FAILED').length;
  const blocked = required.filter((c) => c.status === 'BLOCKED').length;
  const notTested = required.filter((c) => c.status === 'NOT TESTED').length;
  let verdict = !required.length ? 'NOT TESTED' : failed ? 'FAILED' : blocked ? 'BLOCKED' : notTested ? 'NOT TESTED' : 'PASSED';
  if (verdict === 'PASSED' && requirements && requirements.accepted !== true) verdict = 'NOT TESTED';
  return {
    schemaVersion: 1,
    contractVersion: QUALITY_THRESHOLDS ? '1.24.0' : '1.0',
    thresholds: QUALITY_THRESHOLDS,
    generatedAt,
    verdict,
    summary: { total: required.length, passed, failed, blocked, notTested, notApplicable: normalized.filter((c) => c.status === 'NOT APPLICABLE').length },
    checks: normalized,
    requirementCoverage: requirements || null,
    complete: verdict === 'PASSED',
  };
}

export async function runQualityEngine({ checks = {}, requirements = null } = {}) {
  const entries = Object.entries(checks);
  const results = await Promise.all(entries.map(async ([name, runner]) => {
    if (typeof runner !== 'function') return normalizeQualityCheck(name, { status: 'NOT TESTED', summary: 'Check runner unavailable.' });
    const started = Date.now();
    try {
      const result = await runner();
      return normalizeQualityCheck(name, { ...(result || {}), durationMs: Date.now() - started });
    } catch (error) {
      return normalizeQualityCheck(name, { status: 'FAILED', summary: String(error?.message || error), durationMs: Date.now() - started });
    }
  }));
  return buildQualityReport(results, { requirements });
}


export function buildRequirementCoverage(requirements = [], evidenceMap = {}) {
  const list = Array.isArray(requirements) ? requirements : (requirements?.requirements || []);
  return list.map((req) => {
    const id = req.id || req.requirementId || 'REQ-UNKNOWN';
    const ev = evidenceMap[id] || {};
    let status = 'NOT TESTED';
    if (ev.status) status = String(ev.status).toUpperCase().replaceAll('_', ' ');
    else if (ev.passed === true) status = 'PASSED';
    else if (ev.passed === false) status = 'FAILED';
    if (!['PASSED', 'FAILED', 'BLOCKED', 'NOT TESTED', 'NOT APPLICABLE'].includes(status)) status = 'NOT TESTED';
    return {
      id,
      description: String(req.description || '').slice(0, 500),
      priority: req.priority || 'SHOULD',
      status,
      evidence: ev.evidence || null,
      reason: ev.reason || null,
    };
  });
}

// v1.24.2 — product acceptance helpers (re-export)
export { PRODUCT_LIFECYCLE, deriveLifecycle, evaluateProductAcceptance } from '../quality/product-lifecycle.js';
export { inferRequirementsFromIdea, traceRequirementsAgainstSource, PRIORITY as REQ_PRIORITY } from '../quality/traceability.js';
export { computeProductQualityScore, axesFromEvidence, SCORE_WEIGHTS, RELEASE_LEVELS } from '../quality/product-score.js';
export { runIndependentProductQa } from '../quality/independent-qa.js';

export { probeRuntime } from '../quality/runtime-probe.js';
export { formatProductQaReport } from '../quality/format-report.js';
