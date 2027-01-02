/**
 * Phase 5 & P4 — Comprehensive Acceptance Review Matrix for Mission completion.
 * Evaluates brief MUST/SHOULD requirements, discussion open topics, task diffs & tests,
 * runtime/browser QA evidence, i18n/chat language checks, Project Memory regressions,
 * and security scan. Removed silent auto_accept_mechanical shortcut.
 */
import { localeFromLanguage } from '../ai/language.js';
import {
  QUALITY_THRESHOLDS,
  evaluateQualityContract,
  formatQualityCard,
  requireEvidenceStatus,
} from '../quality/contract.js';

/**
 * Build matrix rows from mission tasks, brief/planSpec, blueprint.acceptance, runtime evidence, and workspace context.
 * @returns {Array<{ id, requirement, level: 'MUST'|'SHOULD', status: 'PASS'|'PARTIAL'|'FAIL'|'SKIP', category, evidence }>}
 */
export function buildAcceptanceMatrix(
  mission = {},
  {
    openTopics = [],
    projectMemory = null,
    previewEvidence = null,
    browserProbe = null,
    qualityReport = null,
    fileContentHints = null,
    backendContract = null,
    productDepth = null,
  } = {},
) {
  const rows = [];
  const briefReqs = Array.isArray(mission?.brief?.requirements) ? mission.brief.requirements : [];
  const specMatrix = Array.isArray(mission?.planSpec?.requirementsMatrix) ? mission.planSpec.requirementsMatrix : [];
  const tasks = Array.isArray(mission?.tasks) ? mission.tasks : [];

  // 1. Per-task acceptance criteria
  for (const task of tasks) {
    const acceptance = Array.isArray(task.acceptance)
      ? task.acceptance
      : (Array.isArray(task.spec?.acceptance) ? task.spec.acceptance : []);
    const result = task.result || {};
    const checks = Array.isArray(result.checks) ? result.checks : [];
    const passed = task.status === 'passed';
    const failed = task.status === 'failed' || task.status === 'blocked';
    const taskKind = task.kind || task.spec?.kind || 'code';

    for (let i = 0; i < acceptance.length; i++) {
      const req = String(acceptance[i] || '').trim();
      if (!req) continue;
      let status = 'SKIP';
      if (passed) {
        const relatedFail = checks.some((c) => c && c.pass === false && c.skipped !== true);
        const allSkipped = checks.length > 0 && checks.every((c) => c.skipped === true);
        status = relatedFail ? 'FAIL' : (result.unverified && allSkipped ? 'PARTIAL' : 'PASS');
      } else if (failed) {
        status = 'FAIL';
      } else if (task.status === 'skipped') {
        status = 'SKIP';
      }
      rows.push({
        id: `task:${task.id}:a${i}`,
        requirement: req.slice(0, 300),
        level: taskKind === 'verify' ? 'MUST' : 'SHOULD',
        category: 'task_acceptance',
        taskId: task.id,
        status,
        evidence: {
          taskStatus: task.status,
          filesChanged: (result.filesChanged || []).slice(0, 8),
          summary: String(result.summary || '').slice(0, 200),
          checks: checks.slice(0, 5).map((c) => ({ name: c.name, pass: c.pass, skipped: c.skipped })),
        },
      });
    }

    // Verify tasks are MUST overall
    if (taskKind === 'verify') {
      const verifyFailed = failed || checks.some((c) => c && c.pass === false && c.skipped !== true);
      rows.push({
        id: `task:${task.id}:verify`,
        requirement: `Verification task: ${task.title || task.id}`,
        level: 'MUST',
        category: 'verification',
        taskId: task.id,
        status: passed && !verifyFailed ? 'PASS' : ((failed || verifyFailed) ? 'FAIL' : 'SKIP'),
        evidence: {
          taskStatus: task.status,
          summary: String(result.summary || '').slice(0, 200),
          checks: checks.slice(0, 6).map((c) => ({ name: c.name, pass: c.pass, skipped: c.skipped })),
        },
      });
    }
  }

  // 2. Plan Spec v2, Blueprint.acceptance & Brief-level requirements mapped to tasks
  const combinedReqs = [];
  const blueprintReqs = Array.isArray(mission?.brief?.blueprint?.acceptance)
    ? mission.brief.blueprint.acceptance
    : [];
  if (specMatrix.length) {
    for (const r of specMatrix) {
      combinedReqs.push({
        text: r.requirement || r.text || JSON.stringify(r),
        level: (r.level || 'MUST').toUpperCase() === 'SHOULD' ? 'SHOULD' : 'MUST',
        taskIds: Array.isArray(r.taskIds) ? r.taskIds : [],
        source: 'planSpec',
      });
    }
  } else if (blueprintReqs.length) {
    for (const r of blueprintReqs) {
      combinedReqs.push({
        text: typeof r === 'string' ? r : (r?.text || r?.requirement || r?.check || JSON.stringify(r)),
        level: (r?.level || 'MUST').toUpperCase() === 'SHOULD' ? 'SHOULD' : 'MUST',
        taskIds: Array.isArray(r?.taskIds) ? r.taskIds : [],
        source: 'blueprint',
      });
    }
  } else {
    for (const r of briefReqs) {
      combinedReqs.push({
        text: typeof r === 'string' ? r : (r?.text || r?.requirement || JSON.stringify(r)),
        level: (r?.level || 'MUST').toUpperCase() === 'SHOULD' ? 'SHOULD' : 'MUST',
        taskIds: Array.isArray(r?.taskIds) ? r.taskIds : [],
        source: 'brief',
      });
    }
  }

  for (let i = 0; i < combinedReqs.length; i++) {
    const r = combinedReqs[i];
    const linkedTasks = r.taskIds?.length
      ? tasks.filter((t) => r.taskIds.includes(t.id))
      : tasks.filter((t) => (t.kind || t.spec?.kind) !== 'verify');
    const targetTasks = linkedTasks.length ? linkedTasks : tasks;
    const anyFail = targetTasks.some((t) => t.status === 'failed' || t.status === 'blocked');
    const allPassed = targetTasks.length > 0 && targetTasks.every((t) => t.status === 'passed');
    const allDoneOrSkipped = targetTasks.length > 0 && targetTasks.every((t) => ['passed', 'skipped'].includes(t.status));
    const hasDiff = targetTasks.some((t) => (t.result?.filesChanged || []).length > 0 || (t.result?.fileDiffs || []).length > 0);

    let status = 'SKIP';
    if (anyFail) status = 'FAIL';
    else if (allPassed && (hasDiff || targetTasks.some((t) => t.result?.summary))) status = 'PASS';
    else if (allDoneOrSkipped) status = 'PARTIAL';

    rows.push({
      id: `brief:req${i}`,
      requirement: String(r.text || '').slice(0, 300),
      level: r.level,
      category: 'requirement',
      status,
      evidence: {
        source: r.source,
        taskIds: targetTasks.map((t) => t.id),
        filesChanged: [...new Set(targetTasks.flatMap((t) => t.result?.filesChanged || []))].slice(0, 10),
      },
    });
  }

  // 3. Open discussion topics (unresolved user intentions or open questions)
  if (Array.isArray(openTopics) && openTopics.length > 0) {
    const unaddressed = openTopics.filter((topic) => topic.status === 'open');
    if (unaddressed.length > 0) {
      rows.push({
        id: 'memory:open_topics',
        requirement: `Resolve open discussion topics (${unaddressed.map((t) => t.topic).slice(0, 3).join('; ')})`,
        level: 'SHOULD',
        category: 'discussion',
        status: 'PARTIAL',
        evidence: {
          openCount: unaddressed.length,
          topics: unaddressed.slice(0, 5).map((t) => ({ id: t.id, topic: t.topic, status: t.status })),
        },
      });
    }
  }

  // 4. Runtime & Browser QA Probe + preview logs
  if (browserProbe && (browserProbe.verdict === 'fail' || (browserProbe.pageErrors || []).length > 0 || (browserProbe.consoleErrors || []).length > 0)) {
    rows.push({
      id: 'runtime:browser_probe',
      requirement: 'Live browser preview runs with zero console/page errors',
      level: 'MUST',
      category: 'runtime',
      status: 'FAIL',
      evidence: {
        verdict: browserProbe.verdict,
        pageErrors: (browserProbe.pageErrors || []).slice(0, 3),
        consoleErrors: (browserProbe.consoleErrors || []).slice(0, 3),
      },
    });
  } else if (previewEvidence && Array.isArray(previewEvidence.topErrors) && previewEvidence.topErrors.length > 0) {
    rows.push({
      id: 'runtime:preview_logs',
      requirement: 'Runtime preview logs contain no uncaught server errors',
      level: 'MUST',
      category: 'runtime',
      status: 'FAIL',
      evidence: { topErrors: previewEvidence.topErrors.slice(0, 3) },
    });
  }

  // 5. Security / Quality Contract gate (thresholds strictly from src/quality/contract.js)
  if (qualityReport?.security?.critical > QUALITY_THRESHOLDS.MAX_CRITICAL_SECURITY || qualityReport?.scan?.critical > QUALITY_THRESHOLDS.MAX_CRITICAL_SECURITY) {
    rows.push({
      id: 'security:scan',
      requirement: 'Zero critical security findings',
      level: 'MUST',
      category: 'security',
      status: 'FAIL',
      evidence: { critical: qualityReport.security?.critical || qualityReport.scan?.critical },
    });
  }
  if (qualityReport?.visual && typeof qualityReport.visual.score === 'number') {
    const vEv = requireEvidenceStatus(qualityReport.visual.status || (qualityReport.visual.score >= QUALITY_THRESHOLDS.VISUAL_MIN ? 'PASS' : 'FAIL'), qualityReport.visual.evidenceRef || qualityReport.visual.screenshots);
    rows.push({
      id: 'quality:visual_qa',
      requirement: `Visual QA meets contract threshold (>= ${QUALITY_THRESHOLDS.VISUAL_MIN})`,
      level: 'SHOULD',
      category: 'visual',
      status: vEv.status === 'PASS' && qualityReport.visual.score >= QUALITY_THRESHOLDS.VISUAL_MIN ? 'PASS' : (vEv.status === 'FAIL' || qualityReport.visual.score < QUALITY_THRESHOLDS.VISUAL_MIN ? 'FAIL' : 'PARTIAL'),
      evidence: qualityReport.visual,
    });
  }
  if (qualityReport?.backend && typeof qualityReport.backend.score === 'number') {
    const bEv = requireEvidenceStatus(qualityReport.backend.status || (qualityReport.backend.score >= QUALITY_THRESHOLDS.BACKEND_MIN ? 'PASS' : 'FAIL'), qualityReport.backend.evidenceRef || qualityReport.backend.checks);
    rows.push({
      id: 'quality:backend_qa',
      requirement: `Backend QA & restart persistence meet contract threshold (>= ${QUALITY_THRESHOLDS.BACKEND_MIN})`,
      level: 'MUST',
      category: 'backend',
      status: bEv.status === 'PASS' && qualityReport.backend.score >= QUALITY_THRESHOLDS.BACKEND_MIN ? 'PASS' : (bEv.status === 'FAIL' || qualityReport.backend.score < QUALITY_THRESHOLDS.BACKEND_MIN ? 'FAIL' : 'PARTIAL'),
      evidence: qualityReport.backend,
    });
  }
  if (qualityReport?.solohost && typeof qualityReport.solohost.score === 'number') {
    rows.push({
      id: 'quality:solohost_gate',
      requirement: `SoloHost Release Gate (${QUALITY_THRESHOLDS.SOLOHOST_MIN}%)`,
      level: 'MUST',
      category: 'deployment',
      status: qualityReport.solohost.ok && qualityReport.solohost.score >= QUALITY_THRESHOLDS.SOLOHOST_MIN ? 'PASS' : 'FAIL',
      evidence: qualityReport.solohost,
    });
  }
  const effectiveContract = backendContract || qualityReport?.backendContract || null;
  if (effectiveContract && effectiveContract.applicable) {
    rows.push({
      id: 'backend:real_persistence_contract',
      requirement: 'Real persistent backend (SQLite/data/*.json) + UI fetch(/api/...) without localStorage/RAM mocks',
      level: 'MUST',
      category: 'backend',
      status: effectiveContract.ok ? 'PASS' : 'FAIL',
      evidence: {
        status: effectiveContract.status,
        persistenceType: effectiveContract.metrics?.persistenceType || effectiveContract.persistenceType || 'none',
        issueCodes: effectiveContract.issueCodes || [],
        summary: String(effectiveContract.summary || '').slice(0, 260),
      },
    });
  }

  if (productDepth && typeof productDepth === 'object') {
    const pdIssues = Array.isArray(productDepth.issues) ? productDepth.issues : [];
    const baselineBlockers = pdIssues.filter((i) => [
      'template_untouched',
      'ui_raw_template_leftovers',
      'demo_hardcoded_menu',
      'ui_empty_i18n_keys',
      'domain_not_customized',
    ].includes(i));
    const pdOk = productDepth.tier !== 'TEMPLATE_BASELINE_ONLY'
      && baselineBlockers.length === 0
      && productDepth.ok !== false;
    rows.push({
      id: 'product:domain_customization',
      requirement: 'App is genuinely customized to the user request (not left as an untouched starter template)',
      level: 'MUST',
      category: 'product',
      status: pdOk ? 'PASS' : 'FAIL',
      evidence: {
        tier: productDepth.tier || 'UNKNOWN',
        score: productDepth.score ?? null,
        issues: pdIssues.slice(0, 8),
        summary: String(productDepth.summary || '').slice(0, 260),
      },
    });
  }

  // 6. i18n / Multi-language + user-language chat check (when goal mentions UI/chat/i18n or locales exist)
  const goalAndReqs = `${mission.title || ''} ${mission.goal || ''} ${combinedReqs.map((r) => r.text).join(' ')}`.toLowerCase();
  if (/i18n|multi.?lang|đa ngôn ngữ|language|chat|locale/.test(goalAndReqs) && fileContentHints) {
    const okI18n = Boolean(fileContentHints.hasI18n !== false);
    rows.push({
      id: 'quality:i18n_chat',
      requirement: 'Multi-language UI / user-language chat handling preserved',
      level: 'SHOULD',
      category: 'i18n',
      status: okI18n ? 'PASS' : 'PARTIAL',
      evidence: fileContentHints,
    });
  }

  // 7. Project Memory regression check against prior known issues
  if (projectMemory && Array.isArray(projectMemory.knownIssues) && projectMemory.knownIssues.length) {
    const unresolvedMust = projectMemory.knownIssues.filter((iss) => iss && iss.severity === 'blocking' && !iss.resolved);
    if (unresolvedMust.length) {
      rows.push({
        id: 'memory:known_issues',
        requirement: `No regression on previously tracked blocking issues (${unresolvedMust.length})`,
        level: 'SHOULD',
        category: 'regression',
        status: 'PARTIAL',
        evidence: { knownIssues: unresolvedMust.slice(0, 4) },
      });
    }
  }

  return rows;
}

/**
 * Summarize matrix for gate decision.
 * MUST failures OR partial MUST results require user review/adjustment (no silent mechanical auto-accept).
 */
export function summarizeAcceptanceMatrix(rows = []) {
  const must = rows.filter((r) => r.level === 'MUST');
  const mustFail = must.filter((r) => r.status === 'FAIL');
  const mustPartial = must.filter((r) => r.status === 'PARTIAL');
  const mustPass = must.filter((r) => r.status === 'PASS');
  const shouldFail = rows.filter((r) => r.level === 'SHOULD' && r.status === 'FAIL');
  const shouldPartial = rows.filter((r) => r.level === 'SHOULD' && r.status === 'PARTIAL');

  const mechanicalOk = mustFail.length === 0;
  const fullPass = mechanicalOk
    && mustPartial.length === 0
    && shouldFail.length === 0
    && must.length === mustPass.length;

  return {
    total: rows.length,
    mustCount: must.length,
    mustPass: mustPass.length,
    mustFail: mustFail.length,
    mustPartial: mustPartial.length,
    shouldFail: shouldFail.length,
    shouldPartial: shouldPartial.length,
    mechanicalOk,
    fullPass,
    status: fullPass ? 'PASS' : (mustFail.length > 0 || shouldFail.length > 0 ? 'FAIL' : 'PARTIAL'),
  };
}

/**
 * Format localized human-readable Acceptance Review report.
 */
export function formatAcceptanceReport(summary, rows = [], language = 'English') {
  const loc = localeFromLanguage(language || 'English');
  const isVi = loc === 'vi';
  const verdict = summary.status;
  const header = isVi
    ? `Báo cáo nghiệm thu (${verdict}): ${summary.mustPass}/${summary.mustCount} tiêu chí MUST đạt`
    : `Acceptance Review (${verdict}): ${summary.mustPass}/${summary.mustCount} MUST criteria passed`;
  const lines = [header];
  const problems = rows.filter((r) => r.status === 'FAIL' || r.status === 'PARTIAL').slice(0, 8);
  for (const p of problems) {
    lines.push(`- [${p.status} · ${p.level}] ${p.requirement}`);
  }
  return lines.join('\n');
}

/**
 * Decide mission completion disposition (NO auto_accept_mechanical!).
 * - fullPass -> done (accept)
 * - any MUST/SHOULD fail or PARTIAL MUST -> acceptance_review (adjust_plan, up to maxAdjustmentRounds)
 * - exhausted -> blocked (stop, user can accept-partial or replan)
 */
export function acceptanceDisposition(summary, { maxAdjustmentRounds = 3, adjustmentRound = 0, language = 'English' } = {}) {
  if (summary.fullPass) {
    return {
      nextStatus: 'done',
      action: 'accept',
      reason: 'All MUST and SHOULD acceptance criteria passed with verified evidence.',
    };
  }
  if (adjustmentRound < maxAdjustmentRounds) {
    const isVi = localeFromLanguage(language || 'English') === 'vi';
    const failCount = summary.mustFail + summary.shouldFail;
    const partialCount = summary.mustPartial + summary.shouldPartial;
    return {
      nextStatus: 'acceptance_review',
      action: 'adjust_plan',
      reason: isVi
        ? `Cần nghiệm thu (${summary.status}): ${failCount} tiêu chí chưa đạt, ${partialCount} tiêu chí đạt một phần (vòng ${adjustmentRound + 1}/${maxAdjustmentRounds}).`
        : `Acceptance review required (${summary.status}): ${failCount} failed, ${partialCount} partial criteria (round ${adjustmentRound + 1}/${maxAdjustmentRounds}).`,
    };
  }
  return {
    nextStatus: 'blocked',
    action: 'stop',
    reason: `Acceptance criteria still incomplete (${summary.status}) after ${maxAdjustmentRounds} adjustment rounds.`,
  };
}

/**
 * Build unified Quality Contract evaluation + plain-language Quality Card from acceptance matrix & QA reports.
 */
export function buildAcceptanceQualityCard(mission = {}, { summary = null, rows = [], qualityReport = null, language = 'English', screenshots = [], projectUrl = '' } = {}) {
  const sum = summary || summarizeAcceptanceMatrix(rows);
  const evalResult = evaluateQualityContract({
    product: qualityReport?.product || null,
    visual: qualityReport?.visual || null,
    backend: qualityReport?.backend || null,
    solohost: qualityReport?.solohost || null,
    acceptance: {
      ...sum,
      rows,
      evidenceRef: rows.filter((r) => r.status === 'PASS').map((r) => r.id),
    },
    security: qualityReport?.security || qualityReport?.scan || null,
  });
  return formatQualityCard(evalResult, {
    language: language || mission?.language || 'English',
    screenshots,
    projectUrl,
  });
}

export default {
  buildAcceptanceMatrix,
  summarizeAcceptanceMatrix,
  formatAcceptanceReport,
  acceptanceDisposition,
  buildAcceptanceQualityCard,
};
