/**
 * Phase 3.1 — Single Source of Truth Quality Contract (v1.24.0).
 * All product, visual, backend, acceptance, and test modules read thresholds,
 * axis weights, evidence rules, and Quality Card formatting from here.
 */
import { localeFromLanguage } from '../ai/language.js';

export const QUALITY_CONTRACT_VERSION = '1.24.0';

export const QUALITY_STATUS = Object.freeze([
  'PASSED',
  'FAILED',
  'BLOCKED',
  'NOT TESTED',
  'NOT APPLICABLE',
]);

export const QUALITY_THRESHOLDS = Object.freeze({
  PRODUCT_MIN: 60,
  PRODUCT_RECOMMENDED: 75,
  VISUAL_MIN: 85,
  BACKEND_MIN: 90,
  SOLOHOST_MIN: 100,
  MUST_PASS_RATE: 100,
  MAX_CRITICAL_SECURITY: 0,
  FIRST_RUN: Object.freeze({
    MIN_CSS_CHARS: 120,
    MIN_VISIBLE_CHARS: 90,
    MIN_COMPACT_HTML: 1100,
    MIN_BARE_CSS: 100,
    HARD_FAIL_CAP: 40,
    API_MISMATCH_CAP: 42,
    DEMO_SHELL_CAP: 48,
    DOMAIN_CAP: 52,
    MIN_TOUCH_TARGET_PX: 44,
    MIN_CONTRAST_AA_NORMAL: 4.5,
    MIN_CONTRAST_AA_LARGE: 3.0,
  }),
});

export const QUALITY_AXES = Object.freeze({
  product: Object.freeze({
    id: 'product',
    weight: 0.20,
    threshold: QUALITY_THRESHOLDS.PRODUCT_MIN,
    recommended: QUALITY_THRESHOLDS.PRODUCT_RECOMMENDED,
    evidenceType: 'static_and_blueprint',
  }),
  visual: Object.freeze({
    id: 'visual',
    weight: 0.25,
    threshold: QUALITY_THRESHOLDS.VISUAL_MIN,
    evidenceType: 'dom_viewport_and_screenshots',
  }),
  backend: Object.freeze({
    id: 'backend',
    weight: 0.25,
    threshold: QUALITY_THRESHOLDS.BACKEND_MIN,
    evidenceType: 'http_crud_and_restart_db',
  }),
  deployment: Object.freeze({
    id: 'deployment',
    weight: 0.15,
    threshold: QUALITY_THRESHOLDS.SOLOHOST_MIN,
    evidenceType: 'solohost_gate_and_bind',
  }),
  evidence: Object.freeze({
    id: 'evidence',
    weight: 0.15,
    threshold: QUALITY_THRESHOLDS.MUST_PASS_RATE,
    evidenceType: 'must_acceptance_and_logs',
  }),
});

export const VISUAL_WEIGHTS = Object.freeze({
  viewportMatrix: 25,
  overflowAndClipping: 20,
  contrastAndTokens: 20,
  touchAndA11y: 15,
  uiStates: 15,
  cleanConsoleAndNetwork: 5,
});

export const BACKEND_WEIGHTS = Object.freeze({
  apiContract: 20,
  crudRoundTrip: 20,
  uiApiCoherence: 15,
  persistenceRestart: 20,
  validationAndErrors: 10,
  healthAndSecurity: 15,
});

function hasValidEvidenceRef(ref) {
  if (!ref) return false;
  if (typeof ref === 'string') return ref.trim().length > 0;
  if (Array.isArray(ref)) return ref.length > 0 && ref.some((x) => hasValidEvidenceRef(x));
  if (typeof ref === 'object') return Object.keys(ref).length > 0;
  return false;
}

/**
 * Enforce evidence truthfulness:
 * - Any PASS claim without an evidenceRef is downgraded to NOT_TESTED.
 * - Pure HTTP 200 without behavioral evidence is downgraded to NOT_TESTED unless explicitly allowed.
 */
export function requireEvidenceStatus(status, evidenceRef, { allowHttpOnly = false, httpOnly = false } = {}) {
  const norm = String(status || 'NOT_TESTED').trim().toUpperCase().replace(/\s+/g, '_');
  const isPass = norm === 'PASS' || norm === 'PASSED' || norm === 'VERIFIED_UI';
  if (isPass) {
    if (!hasValidEvidenceRef(evidenceRef) || (httpOnly && !allowHttpOnly)) {
      return {
        status: 'NOT_TESTED',
        downgradedFrom: norm,
        reason: httpOnly && !allowHttpOnly
          ? 'HTTP 200 alone is not functional evidence'
          : 'Missing evidenceRef for PASS claim',
        evidenceRef: evidenceRef || null,
      };
    }
    return { status: 'PASS', downgradedFrom: null, reason: null, evidenceRef };
  }
  if (norm === 'NOT_AVAILABLE' || norm === 'NOT_VERIFIED' || norm === 'VERIFIED_HTTP') {
    return {
      status: 'NOT_TESTED',
      downgradedFrom: norm,
      reason: norm === 'VERIFIED_HTTP' ? 'HTTP-only probe without browser DOM/behavioral verification' : 'Check unavailable in current environment',
      evidenceRef: evidenceRef || null,
    };
  }
  if (norm === 'FAIL' || norm === 'FAILED' || norm === 'BLOCKED' || norm === 'PARTIAL' || norm === 'SKIP') {
    return {
      status: norm === 'FAILED' ? 'FAIL' : norm,
      downgradedFrom: null,
      reason: null,
      evidenceRef: evidenceRef || null,
    };
  }
  return {
    status: 'NOT_TESTED',
    downgradedFrom: null,
    reason: null,
    evidenceRef: evidenceRef || null,
  };
}

function normalizeAxisResult(name, raw = null, threshold) {
  if (!raw || typeof raw !== 'object') {
    return {
      axis: name,
      status: 'NOT_TESTED',
      score: null,
      threshold,
      evidenceRef: null,
      issues: [],
      summary: 'Not executed',
    };
  }
  const score = typeof raw.score === 'number' && Number.isFinite(raw.score) ? Math.round(raw.score) : null;
  const ev = raw.evidenceRef || raw.evidence || raw.screenshots || raw.checks || null;
  const declared = raw.status
    || (raw.ok === true && (score === null || score >= threshold) ? 'PASS' : (raw.ok === false ? 'FAIL' : 'NOT_TESTED'));
  const enforced = requireEvidenceStatus(declared, ev, {
    allowHttpOnly: false,
    httpOnly: Boolean(raw.httpOnly || raw.verdict === 'VERIFIED_HTTP'),
  });
  let status = enforced.status;
  if (status === 'PASS' && score !== null && score < threshold) {
    status = 'FAIL';
  }
  return {
    axis: name,
    status,
    score,
    threshold,
    evidenceRef: enforced.evidenceRef,
    downgradedReason: enforced.reason || null,
    issues: Array.isArray(raw.issues) ? raw.issues.slice(0, 20) : [],
    summary: String(raw.summary || raw.reason || '').slice(0, 240),
  };
}

/**
 * Evaluate all 5 Quality Contract axes consistently.
 */
export function evaluateQualityContract({
  product = null,
  visual = null,
  backend = null,
  solohost = null,
  acceptance = null,
  security = null,
} = {}) {
  const criticalSec = Number(security?.critical ?? backend?.securityCritical ?? 0);
  const mustFail = Number(acceptance?.mustFail ?? 0);
  const mustPartial = Number(acceptance?.mustPartial ?? 0);
  const mustCount = Number(acceptance?.mustCount ?? 0);
  const mustPass = Number(acceptance?.mustPass ?? 0);
  const mustRate = mustCount > 0 ? Math.round((mustPass / mustCount) * 100) : null;

  const evidenceAxisInput = acceptance
    ? {
      status: mustFail > 0 ? 'FAIL' : (mustCount > 0 && mustPass === mustCount && mustPartial === 0 ? 'PASS' : (mustCount > 0 ? 'PARTIAL' : 'NOT_TESTED')),
      score: mustRate,
      evidenceRef: acceptance.evidenceRef || acceptance.rows || acceptance,
      summary: `${mustPass}/${mustCount} MUST criteria passed`,
    }
    : null;

  const axes = {
    product: normalizeAxisResult('product', product, QUALITY_THRESHOLDS.PRODUCT_MIN),
    visual: normalizeAxisResult('visual', visual, QUALITY_THRESHOLDS.VISUAL_MIN),
    backend: normalizeAxisResult('backend', backend, QUALITY_THRESHOLDS.BACKEND_MIN),
    deployment: normalizeAxisResult('deployment', solohost, QUALITY_THRESHOLDS.SOLOHOST_MIN),
    evidence: normalizeAxisResult('evidence', evidenceAxisInput, QUALITY_THRESHOLDS.MUST_PASS_RATE),
  };

  const axisList = Object.values(axes);
  const anyFail = criticalSec > QUALITY_THRESHOLDS.MAX_CRITICAL_SECURITY
    || axisList.some((a) => a.status === 'FAIL' || a.status === 'BLOCKED');
  const anyNotTestedOrPartial = axisList.some((a) => a.status === 'NOT_TESTED' || a.status === 'PARTIAL');
  const allPass = !anyFail && axisList.every((a) => a.status === 'PASS');

  let weightedSum = 0;
  let weightMeasured = 0;
  for (const [key, spec] of Object.entries(QUALITY_AXES)) {
    const sc = axes[key]?.score;
    if (typeof sc === 'number') {
      weightedSum += sc * spec.weight;
      weightMeasured += spec.weight;
    }
  }
  const overallScore = weightMeasured > 0 ? Math.round(weightedSum / weightMeasured) : null;
  const verdict = anyFail ? 'FAIL' : (allPass ? 'PASS' : (anyNotTestedOrPartial ? 'NOT_TESTED' : 'PARTIAL'));

  return {
    contractVersion: QUALITY_CONTRACT_VERSION,
    thresholds: QUALITY_THRESHOLDS,
    verdict,
    ok: verdict === 'PASS',
    overallScore,
    security: {
      critical: criticalSec,
      passed: criticalSec <= QUALITY_THRESHOLDS.MAX_CRITICAL_SECURITY,
    },
    axes,
    evaluatedAt: new Date().toISOString(),
  };
}

/**
 * Plain-language Quality Card (Green / Yellow / Red) for non-technical users,
 * plus collapsible technical details & viewport screenshots.
 */
export function formatQualityCard(evaluation = {}, { language = 'en', screenshots = [], projectUrl = '' } = {}) {
  const loc = localeFromLanguage(language || 'en');
  const isVi = loc === 'vi';
  const verdict = evaluation?.verdict || 'NOT_TESTED';
  const axes = evaluation?.axes || {};

  const badge = verdict === 'PASS'
    ? 'green'
    : (verdict === 'FAIL' ? 'red' : 'yellow');

  const headline = isVi
    ? (badge === 'green'
      ? 'Ứng dụng đạt chuẩn chất lượng'
      : badge === 'red'
        ? 'Cần sửa lỗi trước khi sử dụng'
        : 'Đang kiểm chứng / Thiếu môi trường kiểm tra')
    : (badge === 'green'
      ? 'App passes quality checks'
      : badge === 'red'
        ? 'Issues found — review before publishing'
        : 'Partial checks — some runtime tools unavailable');

  const explainAxis = (key, viName, enName) => {
    const a = axes[key] || { status: 'NOT_TESTED', score: null, threshold: QUALITY_THRESHOLDS.PRODUCT_MIN };
    const label = isVi ? viName : enName;
    const statusText = isVi
      ? (a.status === 'PASS' ? 'Đạt' : a.status === 'FAIL' ? 'Chưa đạt' : a.status === 'NOT_TESTED' ? 'Chưa kiểm tra' : 'Một phần')
      : a.status;
    return {
      axis: key,
      label,
      status: a.status,
      statusText,
      score: a.score,
      threshold: a.threshold,
      evidenceRef: a.evidenceRef || null,
    };
  };

  const items = [
    explainAxis('product', 'Đầy đủ tính năng theo yêu cầu', 'Product completeness'),
    explainAxis('backend', 'Dữ liệu & API (bền sau khi khởi động lại)', 'Data & API persistence'),
    explainAxis('visual', 'Giao diện đa thiết bị (máy tính, tablet, điện thoại)', 'Responsive UI & contrast'),
    explainAxis('deployment', 'Chuẩn đóng gói SoloHost Pi', 'SoloHost Pi packaging'),
    explainAxis('evidence', 'Nghiệm thu các tiêu chí bắt buộc', 'MUST criteria evidence'),
  ];

  const plainSummary = isVi
    ? (badge === 'green'
      ? 'Tất cả kiểm tra bắt buộc (dữ liệu bền, giao diện, an toàn SoloHost) đều có bằng chứng đạt chuẩn.'
      : badge === 'red'
        ? 'Một hoặc nhiều kiểm tra quan trọng không đạt ngưỡng. Mở phần chi tiết để xem nguyên nhân.'
        : 'Các kiểm tra chạy được đều ổn; các bước cần Chromium thật hoặc Docker được đánh dấu "Chưa kiểm tra" thay vì đoán đạt.')
    : (badge === 'green'
      ? 'All required functional, persistence, UI, and SoloHost packaging checks passed with verified evidence.'
      : badge === 'red'
        ? 'One or more required checks failed threshold. Expand technical details for concrete evidence.'
        : 'Executed checks passed; checks requiring unavailable Chromium/Docker are marked NOT_TESTED honestly.');

  return {
    version: QUALITY_CONTRACT_VERSION,
    badge,
    verdict,
    headline,
    plainSummary,
    overallScore: evaluation?.overallScore ?? null,
    projectUrl: projectUrl || '',
    screenshots: Array.isArray(screenshots) ? screenshots.slice(0, 9) : [],
    items,
    technicalDetails: evaluation,
  };
}

export default {
  QUALITY_CONTRACT_VERSION,
  QUALITY_STATUS,
  QUALITY_THRESHOLDS,
  QUALITY_AXES,
  VISUAL_WEIGHTS,
  BACKEND_WEIGHTS,
  requireEvidenceStatus,
  evaluateQualityContract,
  formatQualityCard,
};
