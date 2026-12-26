/**
 * Deterministic log replay (0 AI calls). Feeds a REAL Panel/Builder activity log through the
 * detectors and reports, line by line, what the engine would have decided versus what the
 * log shows actually happened. Nothing in here is hard-coded to a desired outcome:
 * every number is derived from the log text.
 */
import {
  detectUserCancelled,
  nextNoCodeChangeStep,
  detectVerifierWeak,
  groundPanelClaims,
  evaluateProgress,
} from './detectors.js';
import { computeStageFingerprint } from './ledger.js';

const CANCEL_LINE_RE = /mission_task\s*·\s*cancelled|cancelled by user/i;
const POST_CANCEL_NOISE_RE = /mission_error_paused|mission_error_diagnosed|repeat_failure_analyzed|auto_recovery_granted|monitor_error_detected/i;
const HTTP_RE = /\b(GET|POST|PUT|DELETE|PATCH)\s+(\/api\/[^\s:;)]+)[^]*?\b(?:HTTP\s+|returned\s+(?:HTTP\s+)?)(\d{3})\b/i;

function evidenceSignature(text) {
  const m = String(text || '').match(HTTP_RE);
  const http = m ? `${m[1].toUpperCase()} ${m[2]} ${m[3]}` : '';
  const flags = [
    /id=null/i.test(text) ? 'id_null' : '',
    /missing from GET|after server restart/i.test(text) ? 'not_persisted' : '',
    /Port is not open/i.test(text) ? 'port_closed' : '',
    /no visible UI/i.test(text) ? 'no_ui_change' : '',
  ].filter(Boolean).join('+');
  return `${http}|${flags}`;
}

export function replayBuilderLog(logText = '', { routeTable = [], sourceFiles = [], stamp = null } = {}) {
  const lines = String(logText || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const baseline = { diagnoses: 0, autoRecoveries: 0, monitorErrors: 0 };
  const engine = {
    cancelledEvents: 0,
    diagnosesSuppressedByCancel: 0,
    autoRecoveriesSuppressedByCancel: 0,
    monitorErrorsSuppressedByCancel: 0,
    duplicateEvidenceDiagnoses: 0,
  };
  const ladderSteps = [];
  const groundedResults = [];
  const progressEvents = [];
  const verifierWeak = [];
  let cancelled = false;
  let consecutiveNoChange = 0;
  let lastHttp = null;
  let lastVec = null;
  let evidence = [];          // evidence lines seen since the last diagnosis
  let lastDiagSignature = null;
  let firstTaskTitle = null;
  let currentErrors = [];

  for (const line of lines) {
    const ts = line.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/)?.[1] || null;
    if (/mission_error_diagnosed|repeat_failure_analyzed/.test(line) && /mission_error_diagnosed/.test(line)) baseline.diagnoses += 1;
    if (/auto_recovery_granted/.test(line)) baseline.autoRecoveries += 1;
    if (/monitor_error_detected/.test(line)) baseline.monitorErrors += 1;

    // D1
    if (CANCEL_LINE_RE.test(line)) {
      const d1 = detectUserCancelled({ message: line, job: { status: /mission_task\s*·\s*cancelled/i.test(line) ? 'cancelled' : '' } });
      if (d1.detected) {
        if (!cancelled) engine.cancelledEvents += 1;
        cancelled = true;
        if (/monitor_error_detected/.test(line)) engine.monitorErrorsSuppressedByCancel += 1;
        continue;
      }
    }
    if (cancelled && /mission_paused/.test(line)) { cancelled = false; continue; }
    if (cancelled && POST_CANCEL_NOISE_RE.test(line)) {
      if (/mission_error_diagnosed/.test(line)) engine.diagnosesSuppressedByCancel += 1;
      if (/auto_recovery_granted/.test(line)) engine.autoRecoveriesSuppressedByCancel += 1;
      if (/monitor_error_detected/.test(line)) engine.monitorErrorsSuppressedByCancel += 1;
      continue;
    }

    // evidence lines
    const isEvidence = /builder_progress: \[(?:run|verify)\]|monitor_error_detected|mission_error_paused|ERROR\]/.test(line) && !cancelled;
    if (isEvidence) evidence.push(line);

    // D3 (criteria 3 of the acceptance block: "Đã thử (scroll)")
    const tried = line.match(/Đã thử \(([^)]*)\)|tried \(([^)]*)\)/i);
    if (tried && /✗/.test(line)) {
      const kinds = String(tried[1] || tried[2]).split(/[,+]/).map((x) => x.trim()).filter(Boolean);
      const d3 = detectVerifierWeak({
        criteria: [{ type: 'interaction', status: 'failed' }],
        actionResults: kinds.map((k) => ({ kind: k, performed: true })),
      });
      if (d3.detected) verifierWeak.push({ ts, kinds, reason: d3.reason });
    }

    // D5 progress from API status
    const httpM = line.match(HTTP_RE);
    if (httpM && !cancelled) {
      const status = Number(httpM[3]);
      const err = `${httpM[1].toUpperCase()} ${httpM[2]} returned ${status}`;
      currentErrors = [{ code: 'API_ROUNDTRIP_FAILED', message: err }];
      if (!firstTaskTitle) {
        firstTaskTitle = groundPanelClaims({ errors: currentErrors, routeTable, sourceFiles, stamp }).deterministicTaskTitle;
      }
      if (lastHttp != null && lastHttp !== status) {
        const ok2xx = status >= 200 && status < 300;
        const vec = { boot: true, no_errors: true, ...(ok2xx ? { api_roundtrip: true } : {}) };
        const prog = evaluateProgress({ prevVector: lastVec || { boot: true, no_errors: true }, nextVector: vec, prevHttpStatus: lastHttp, nextHttpStatus: status });
        progressEvents.push({ ts, from: lastHttp, to: status, status: prog.status });
        lastVec = vec;
      } else if (lastVec == null) {
        lastVec = { boot: true, no_errors: true };
      }
      lastHttp = status;
    }

    // D2 ladder: NO_CODE_CHANGE reported inside a pause/diagnose line
    if (/\[NO_CODE_CHANGE\]/.test(line) && /mission_error_paused/.test(line)) {
      consecutiveNoChange += 1;
      const step = nextNoCodeChangeStep({ consecutiveNoChange, routeTable, sourceFiles, errors: currentErrors, stamp });
      if (step.detected) ladderSteps.push({ ts, consecutiveNoChange, step: step.step, mode: step.mode });
    }

    // D4 + duplicate-evidence detection on each (unsuppressed) diagnosis
    if (/mission_error_diagnosed/.test(line)) {
      const signature = evidenceSignature(evidence.join(' '));
      const fp = computeStageFingerprint({ stage: 'diagnose', code: 'DIAGNOSED', signature });
      if (lastDiagSignature === fp) engine.duplicateEvidenceDiagnoses += 1;
      lastDiagSignature = fp;
      evidence = [];
      const g = groundPanelClaims({ diagnosis: line.replace(/^.*mission_error_diagnosed:\s*/, ''), routeTable, sourceFiles, stamp, errors: currentErrors });
      groundedResults.push({ ts, ...g });
    }
  }

  const aiDiagnosesAvoided = engine.diagnosesSuppressedByCancel;
  return {
    baseline,
    engine,
    summary: {
      aiDiagnosesBaseline: baseline.diagnoses,
      aiDiagnosesAvoidedByCancelFix: aiDiagnosesAvoided,
      aiDiagnosesRemaining: baseline.diagnoses - aiDiagnosesAvoided,
      autoRecoveryAfterCancel: baseline.autoRecoveries - engine.autoRecoveriesSuppressedByCancel,
    },
    userCancelledEvents: engine.cancelledEvents,
    firstTaskTitle,
    ladderSteps,
    groundedResults,
    verifierWeak,
    progressEvents,
  };
}

export default { replayBuilderLog };
