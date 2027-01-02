/**
 * Unified QA Orchestrator (v1.36.0 — Phase 4).
 *
 * Single entrypoint for verification across improveProject, mission_verify,
 * and verification-orchestrator. Enforces:
 *  - Impact-based scoping (CSS/theme/client-UI vs backend vs full regression)
 *  - Baseline capture & freezing for PRE_EXISTING defect isolation
 *  - 1 server spawn + 1 pooled Chromium pass per verify cycle (0 duplicate checks)
 *  - Unified Evidence Envelope output + full backward-compatible fields
 */
import path from 'node:path';
import { runStaticTests, runNodeTests } from '../testing/engine.js';
import { scanProject } from '../security/scanner.js';
import { evaluateAcceptance } from '../jobs/acceptance.js';
import {
  createEvidenceCheck,
  createEvidenceEnvelope,
  fromPlaywrightResult,
  fromBackendQaResult,
} from './evidence.js';
import { recordCheckRun, snapshotCost } from './cost-tracker.js';
import { analyzeImpact } from '../agent/project-model.js';
import { buildVerificationPlan } from '../agent/verification-orchestrator.js';
import { isDataContentOrSimpleEditIntent } from '../testing/intent-test-generator.js';

export function getQaEngineMode(env = process.env) {
  return String(env?.QA_ENGINE || 'unified').trim().toLowerCase() === 'legacy'
    ? 'legacy'
    : 'unified';
}

const BACKEND_OR_RUNTIME_FILE_RE = /^(?:package(?:-lock)?\.json|go\.mod|Cargo\.toml|pyproject\.toml|requirements\.txt|Gemfile|composer\.json|Dockerfile|docker-compose\.ya?ml|(?:src\/)?(?:server|app|index|main|db|database|routes|api|auth|validate|middleware).*\.(?:m?js|cjs|ts|py|go|rs|rb|php))$/i;
const FRONTEND_ONLY_FILE_RE = /^(?:public\/|assets\/|styles?\/|views?\/|components?\/|src\/(?:components|styles|pages)\/|index\.html$).*\.(?:css|scss|less|html?|svg|png|jpe?g|webp|m?js|jsx|ts|tsx)$/i;

/**
 * Determine minimal, sufficient verification scope from changedFiles, Acceptance Plan,
 * Project Model / Index, and trigger ('task' | 'final_mission' | 'release' | 'explicit_verify').
 */
export function planVerificationScope({
  changedFiles = [],
  acceptancePlan = null,
  projectIndex = null,
  projectModel = null,
  trigger = 'task',
  feedback = '',
  deferFinalVerify = false,
} = {}) {
  const files = (Array.isArray(changedFiles) ? changedFiles : [])
    .map((f) => String(typeof f === 'string' ? f : (f?.path || '')).replace(/\\/g, '/').trim())
    .filter(Boolean);

  const reasons = [];
  const normTrigger = String(trigger || 'task').toLowerCase();
  const isFullTrigger = ['final_mission', 'release', 'explicit_verify', 'publish'].includes(normTrigger);
  if (isFullTrigger) reasons.push(`trigger:${normTrigger}`);

  const deferredToFinalStep = !isFullTrigger && Boolean(deferFinalVerify || acceptancePlan?.deferFinalVerify === true);
  if (deferredToFinalStep) {
    reasons.push('deferred_to_final_step');
    return {
      mode: 'deferred_final',
      deferredToFinalStep: true,
      minimalIntent: false,
      trigger: normTrigger,
      viewports: [],
      changedFiles: files,
      runStatic: true,
      runUnit: false,
      runSecurity: false,
      runBrowser: false,
      runBackendQa: false,
      runApiRoundTrip: false,
      runFullTestSuite: false,
      runIntentFunctionalTest: false,
      fullStackScenario: false,
      isPackagingTask: /docker|solohost|readme|deploy|publish|container|package/i.test(String(feedback || '')),
      impact: null,
      verificationPlan: buildVerificationPlan({
        impact: null,
        projectModel,
        touchedFiles: files,
        request: feedback,
        mode: 'IMPROVE',
      }),
      reasons,
    };
  }

  // Declare theme/frontend flags BEFORE referencing them in touchedBackendOrConfig
  const isThemeScope = acceptancePlan?.scopeMode === 'theme_only';
  const frontendOnlyEdits = files.length > 0 && files.every((f) => FRONTEND_ONLY_FILE_RE.test(f) || /\.(?:css|scss|html?)$/i.test(f));
  if (isThemeScope) reasons.push('acceptance:theme_only');
  if (frontendOnlyEdits) reasons.push('files:frontend_only');

  const impact = (projectModel && files.length > 0) ? analyzeImpact(projectModel, files) : null;
  const impactLayers = Array.isArray(impact?.layersImpacted) ? impact.layersImpacted : [];

  const touchedBackendOrConfig = files.some((f) => BACKEND_OR_RUNTIME_FILE_RE.test(f))
    || (!frontendOnlyEdits && !isThemeScope && impactLayers.some((l) => l === 'api' || l === 'backend' || l === 'database'));
  if (touchedBackendOrConfig) reasons.push('touched_backend_or_config');

  const hasApiSignals = Boolean(
    (Array.isArray(projectModel?.routes) ? projectModel.routes.length : 0)
    || projectModel?.routes?.server?.length
    || projectModel?.routes?.hasApiRoutes
    || projectIndex?.backendRoutes?.length
    || acceptancePlan?.scopeMode === 'fullstack_form',
  );

  // Minimal-intent mode when user requests focused data/seed/channel-list/copy/style edits
  const minimalIntent = !isFullTrigger && isDataContentOrSimpleEditIntent(feedback, acceptancePlan);
  if (minimalIntent) reasons.push('intent:minimal_content_or_ui');

  // Impact mode when: not final/release trigger AND (minimal intent OR non-backend frontend/theme/intermediate edit)
  const useImpact = !isFullTrigger
    && (minimalIntent || (!touchedBackendOrConfig && (isThemeScope || frontendOnlyEdits || acceptancePlan?.intermediateMissionStep === true)));

  const mode = useImpact ? 'impact' : 'full';
  const viewports = mode === 'impact' && (acceptancePlan?.intermediateMissionStep || minimalIntent)
    ? ['desktop']
    : ['desktop', 'mobile'];

  const skipBrowserByImpact = !isFullTrigger
    && files.length > 0
    && Boolean(projectModel && impact)
    && !impactLayers.includes('ui')
    && !acceptancePlan?.fullStackScenario
    && !isThemeScope
    && !frontendOnlyEdits;
  const runBrowser = !skipBrowserByImpact;
  if (skipBrowserByImpact) reasons.push('skip_browser:no_ui_impact');

  const securityRelevant = isFullTrigger
    || /(?:auth|login|password|jwt|oauth|permission|security|secret|token|payment|checkout|upload|package\.json|Dockerfile|docker-compose|\.env)/i.test(
      `${feedback || ''} ${files.join(' ')}`,
    );
  const runUnit = !minimalIntent;
  const runSecurity = securityRelevant && !minimalIntent;
  const runBackendQa = mode === 'full' && !minimalIntent && !acceptancePlan?.skipBackendQa && (hasApiSignals || touchedBackendOrConfig || isFullTrigger);
  const runApiRoundTrip = mode === 'full' && !minimalIntent && !acceptancePlan?.skipFullStackUi && (hasApiSignals || touchedBackendOrConfig);
  const fullStackScenario = mode === 'full' && !minimalIntent && !acceptancePlan?.skipFullStackUi && (
    acceptancePlan?.fullStackScenario === true
    || acceptancePlan?.scopeMode === 'fullstack_form'
    || (isFullTrigger && hasApiSignals)
  );

  const isPackagingTask = /docker|solohost|readme|deploy|publish|container|package/i.test(String(feedback || ''));
  const verificationPlan = buildVerificationPlan({
    impact,
    projectModel,
    touchedFiles: files,
    request: feedback,
    mode: isFullTrigger ? 'UPGRADE' : 'IMPROVE',
  });

  return {
    mode,
    deferredToFinalStep: false,
    minimalIntent,
    trigger: normTrigger,
    viewports,
    changedFiles: files,
    runStatic: true,
    runUnit,
    runSecurity,
    runBrowser,
    runBackendQa,
    runApiRoundTrip,
    runFullTestSuite: isFullTrigger,
    runIntentFunctionalTest: true,
    fullStackScenario,
    isPackagingTask,
    impact,
    verificationPlan,
    reasons,
  };
}

function staticToChecks(staticResult, { relation = 'IN_SCOPE', preExistingNames = null } = {}) {
  if (!staticResult) return [];
  const failed = (staticResult.checks || []).filter((c) => c && c.ok === false);
  if (failed.length === 0) {
    return [createEvidenceCheck({
      id: 'static:suite',
      criterionId: 'static',
      layer: 'static',
      verdict: staticResult.status === 'failed' ? 'FAIL' : 'PASS',
      severity: staticResult.status === 'failed' ? 'MAJOR' : 'INFO',
      origin: staticResult.origin === 'PRE_EXISTING' ? 'APP' : 'APP',
      relation: staticResult.origin === 'PRE_EXISTING' ? 'PRE_EXISTING' : relation,
      detail: staticResult.summary || `Static checks ${staticResult.status || 'passed'}`,
      critical: staticResult.status === 'failed',
    })];
  }
  return failed.map((c, idx) => {
    const isPreExisting = Boolean(preExistingNames && preExistingNames.has(c.name));
    return createEvidenceCheck({
      id: `static:${c.name || idx}`.slice(0, 80),
      criterionId: 'static',
      layer: 'static',
      verdict: 'FAIL',
      severity: isPreExisting ? 'MINOR' : 'MAJOR',
      origin: 'APP',
      relation: isPreExisting ? 'PRE_EXISTING' : relation,
      detail: `${c.category || 'static'} ${c.name || ''}${c.detail ? `: ${c.detail}` : ''}`.trim(),
      critical: !isPreExisting,
    });
  });
}

function nodeToChecks(nodeResult, { relation = 'IN_SCOPE' } = {}) {
  if (!nodeResult) return [];
  if (nodeResult.skippedByScope === true) {
    return [createEvidenceCheck({
      id: 'unit:node_tests',
      criterionId: 'unit_tests',
      layer: 'unit',
      verdict: 'SKIPPED',
      severity: 'INFO',
      origin: 'ENVIRONMENT',
      relation: 'UNRELATED',
      detail: nodeResult.reason || 'Full unit test suite skipped (minimal_intent scope).',
      critical: false,
    })];
  }
  if (nodeResult.status === 'skipped' || nodeResult.unverified) {
    return [createEvidenceCheck({
      id: 'unit:node_tests',
      criterionId: 'unit_tests',
      layer: 'unit',
      verdict: 'NOT_TESTED',
      severity: 'INFO',
      origin: 'ENVIRONMENT',
      relation,
      detail: nodeResult.reason || nodeResult.summary || 'Unit tests skipped/unverified',
      critical: false,
    })];
  }
  const ok = nodeResult.status === 'passed' || nodeResult.ok === true;
  return [createEvidenceCheck({
    id: 'unit:node_tests',
    criterionId: 'unit_tests',
    layer: 'unit',
    verdict: ok ? 'PASS' : 'FAIL',
    severity: ok ? 'INFO' : 'MAJOR',
    origin: 'APP',
    relation,
    detail: ok ? 'Node unit tests passed' : (nodeResult.error || nodeResult.reason || 'Node unit tests failed'),
    critical: true,
  })];
}

function securityToChecks(scan, { relation = 'IN_SCOPE' } = {}) {
  if (!scan) return [];
  if (scan.skippedByScope === true) {
    return [createEvidenceCheck({
      id: 'security:scan',
      criterionId: 'security',
      layer: 'security',
      verdict: 'SKIPPED',
      severity: 'INFO',
      origin: 'ENVIRONMENT',
      relation: 'UNRELATED',
      detail: scan.summary || 'Security scan skipped (minimal_intent scope).',
      critical: false,
    })];
  }
  const critical = Number(scan.critical || 0);
  return [createEvidenceCheck({
    id: 'security:scan',
    criterionId: 'security',
    layer: 'security',
    verdict: critical > 0 ? 'FAIL' : 'PASS',
    severity: critical > 0 ? 'BLOCKER' : 'INFO',
    origin: 'APP',
    relation,
    detail: critical > 0 ? (scan.summary || `${critical} critical security finding(s)`) : '0 critical security findings',
    critical: true,
  })];
}

/**
 * Freeze pre-change baseline checks + failure fingerprints so pre-existing defects
 * are never confused with regressions caused by the current edit.
 */
export async function captureBaselineEvidence({
  sourceDir,
  acceptancePlan = null,
  staticResult = null,
  nodeResult = null,
  scan = null,
  runtime = null,
} = {}) {
  const [st, nd, sc] = await Promise.all([
    staticResult ? Promise.resolve(staticResult) : runStaticTests(sourceDir),
    nodeResult ? Promise.resolve(nodeResult) : runNodeTests(sourceDir, 45000),
    scan ? Promise.resolve(scan) : scanProject(sourceDir),
  ]);

  const checks = [
    ...staticToChecks(st, { relation: 'PRE_EXISTING' }),
    ...nodeToChecks(nd, { relation: 'PRE_EXISTING' }),
    ...securityToChecks(sc, { relation: 'PRE_EXISTING' }),
    ...(runtime?.e2e ? fromPlaywrightResult(runtime.e2e, { relation: 'PRE_EXISTING' }) : []),
    ...(runtime?.backendQa ? fromBackendQaResult(runtime.backendQa, { relation: 'PRE_EXISTING' }) : []),
  ];

  const fingerprints = new Set(
    checks.filter((c) => c.verdict === 'FAIL').map((c) => c.fingerprint),
  );
  const failedStaticNames = new Set(
    (st?.checks || []).filter((c) => c && c.ok === false).map((c) => c.name),
  );

  const envelope = createEvidenceEnvelope({
    phase: 'baseline',
    scope: {
      changedFiles: [],
      criteriaIds: (acceptancePlan?.criteria || []).map((c) => c.id),
      mode: 'impact',
    },
    environment: {
      chromium: runtime?.e2e?.evidence?.browserAvailable === false ? 'missing' : 'available',
      viewports: ['desktop'],
    },
    checks,
  });

  return {
    evidence: envelope,
    fingerprints,
    failedStaticNames,
    staticResult: st,
    nodeResult: nd,
    scan: sc,
    staticFailedCount: (st?.status === 'failed' ? 1 : 0) + ((nd?.status === 'failed' || nd?.status === 'timeout') ? 1 : 0),
    criticalSecurity: Number(sc?.critical || 0),
  };
}

/**
 * Single verification entry point for a post-change codebase.
 * Runs static/unit/security once, then if clean runs 1 server preview + 1 pooled browser QA pass.
 */
export async function runUnifiedVerification({
  sourceDir,
  project = null,
  runProject = null,
  emit = () => {},
  acceptancePlan = null,
  projectModel = null,
  baselineEvidence = null,
  touchedFiles = [],
  trigger = 'task',
  captureImages = false,
  language = 'English',
  feedback = '',
  runtime = null,
  deferFinalVerify = false,
} = {}) {
  const startedAt = Date.now();
  const scope = planVerificationScope({
    changedFiles: touchedFiles,
    acceptancePlan,
    projectIndex: acceptancePlan?.projectIndex || null,
    projectModel,
    trigger,
    feedback,
    deferFinalVerify,
  });

  recordCheckRun(`orchestrator:static_unit_sec:${scope.mode}`, 'qa/orchestrator');
  const [afterStatic, afterNode, afterScan] = await Promise.all([
    runStaticTests(sourceDir),
    scope.runUnit
      ? runNodeTests(sourceDir, 45000)
      : Promise.resolve({ status: 'skipped', skippedByScope: true, unverified: false, reason: 'Skipped unrelated full unit test suite (minimal_intent scope).' }),
    scope.runSecurity
      ? scanProject(sourceDir)
      : Promise.resolve({ critical: 0, findings: [], skippedByScope: true, summary: 'Skipped unrelated security scan (minimal_intent scope).' }),
  ]);

  const baseScore = Number(baselineEvidence?.staticFailedCount || 0);
  const afterScore = (afterStatic?.status === 'failed' ? 1 : 0)
    + ((!afterNode?.skippedByScope && (afterNode?.status === 'failed' || afterNode?.status === 'timeout')) ? 1 : 0);
  const baseSecurityCritical = Number(baselineEvidence?.criticalSecurity || 0);
  const changedSecurity = !afterScan?.skippedByScope && Number(afterScan?.critical || 0) > baseSecurityCritical;
  const regressed = afterScore > baseScore
    || (!afterScan?.skippedByScope && !scope.isPackagingTask && Number(afterScan?.critical || 0) > 0 && changedSecurity)
    || (!afterScan?.skippedByScope && Number(afterScan?.critical || 0) > baseSecurityCritical)
    || (!afterNode?.skippedByScope && (afterNode?.status === 'failed' || afterNode?.status === 'timeout'));

  let liveRuntime = runtime || null;
  let acceptanceEval = null;

  const needsLiveRun = scope.runBrowser || scope.runBackendQa || scope.runApiRoundTrip;
  if (!regressed && !liveRuntime && needsLiveRun && typeof runProject === 'function' && project) {
    const scopedPlan = acceptancePlan
      ? {
          ...acceptancePlan,
          skipFullStackUi: !scope.fullStackScenario && acceptancePlan.skipFullStackUi !== false,
          skipBackendQa: !scope.runBackendQa,
          viewports: scope.viewports,
          precomputedSecurityScan: afterScan,
        }
      : {
          skipFullStackUi: !scope.fullStackScenario,
          skipBackendQa: !scope.runBackendQa,
          viewports: scope.viewports,
          precomputedSecurityScan: afterScan,
        };
    liveRuntime = await runProject(project, emit, { acceptancePlan: scopedPlan, captureImages });
  }

  if (liveRuntime && acceptancePlan) {
    acceptanceEval = evaluateAcceptance({
      plan: acceptancePlan,
      e2e: liveRuntime?.e2e,
      runtime: liveRuntime,
      language,
    });
  }

  const baseFps = baselineEvidence?.fingerprints || null;
  const preNames = baselineEvidence?.failedStaticNames || null;

  const combinedChecks = [
    ...staticToChecks(afterStatic, { relation: 'IN_SCOPE', preExistingNames: scope.trigger === 'final_mission' ? null : preNames }),
    ...nodeToChecks(afterNode, { relation: 'IN_SCOPE' }),
    ...securityToChecks(afterScan, { relation: 'IN_SCOPE' }),
    ...(liveRuntime?.e2e ? fromPlaywrightResult(liveRuntime.e2e) : []),
    ...(liveRuntime?.backendQa ? fromBackendQaResult(liveRuntime.backendQa) : []),
    ...(acceptanceEval?.qaEvidence?.checks || []).filter((c) => String(c.id || '').startsWith('acceptance:')),
  ];

  // Deduplicate identical check IDs inside the same run while preserving all distinct failures
  const dedupedChecks = [];
  const seenCheckKey = new Set();
  for (const ch of combinedChecks) {
    const k = `${ch.id}|${ch.fingerprint}`;
    if (seenCheckKey.has(k)) continue;
    seenCheckKey.add(k);
    dedupedChecks.push(ch);
  }

  const trackedCost = snapshotCost();
  const browserRan = Boolean(
    liveRuntime?.e2e?.status === 'passed'
    || liveRuntime?.e2e?.status === 'failed'
    || (liveRuntime?.e2e?.evidence?.browserAvailable === true && liveRuntime?.e2e?.evidence?.loaded === true),
  );
  const chromiumLaunches = Math.max(
    Number(trackedCost?.chromiumLaunches || 0),
    Number(liveRuntime?.qaEvidence?.cost?.chromiumLaunches || 0),
    Number(liveRuntime?.e2e?.qaEvidence?.cost?.chromiumLaunches || 0),
    browserRan ? 1 : 0,
  );
  const qaEvidenceCost = {
    aiCalls: Number(trackedCost?.aiCalls || 0),
    chromiumLaunches,
    durationMs: Date.now() - startedAt,
  };

  const qaEvidence = createEvidenceEnvelope({
    projectId: project?.id || null,
    phase: scope.trigger === 'final_mission' ? 'regression' : 'post_change',
    scope: {
      changedFiles: scope.changedFiles,
      criteriaIds: (acceptancePlan?.criteria || []).map((c) => c.id),
      mode: scope.mode,
    },
    environment: {
      chromium: liveRuntime?.e2e?.evidence?.browserAvailable === false ? 'missing' : 'available',
      viewports: scope.viewports,
    },
    checks: dedupedChecks,
    artifacts: {
      screenshots: [liveRuntime?.e2e?.evidence?.screenshotPath, liveRuntime?.e2e?.evidence?.afterScreenshotPath].filter(Boolean),
      consoleLog: liveRuntime?.e2e?.evidence?.consoleErrors || [],
      networkLog: liveRuntime?.e2e?.evidence?.failedRequests || [],
    },
    cost: qaEvidenceCost,
    baselineFingerprints: scope.trigger === 'final_mission' ? null : baseFps,
  });

  return {
    scope,
    qaEvidence,
    impact: scope.impact || null,
    verificationPlan: scope.verificationPlan || null,
    staticResult: afterStatic,
    nodeResult: afterNode,
    scan: afterScan,
    runtime: liveRuntime,
    acceptanceEval,
    regressed,
    durationMs: Date.now() - startedAt,
  };
}

export default {
  getQaEngineMode,
  planVerificationScope,
  captureBaselineEvidence,
  runUnifiedVerification,
};
