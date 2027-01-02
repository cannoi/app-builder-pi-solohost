/**
 * Pipeline Execution & Verification Mode (Fast Preview vs Full Verify).
 * Env controls:
 * - PIPELINE_FAST_PREVIEW=on|off (default 'on'): fast syntax/boot/console check on intermediate UI steps; full QA on verify/publish/backend changes.
 * - BUILDER_FAST_AGENT=on|off (default 'on'): prefer direct single-loop tool execution before escalating to Evaluator.
 */

import { isDataContentOrSimpleEditIntent } from '../testing/intent-test-generator.js';

export function isFastPreviewEnabled(env = process.env) {
  const v = String(env?.PIPELINE_FAST_PREVIEW ?? 'on').trim().toLowerCase();
  return !['off', 'false', '0', 'no'].includes(v);
}

export function isFastAgentEnabled(env = process.env) {
  const v = String(env?.BUILDER_FAST_AGENT ?? 'on').trim().toLowerCase();
  return !['off', 'false', '0', 'no'].includes(v);
}

export function getVerifyProfile({
  specKind = '',
  builderMode = '',
  filesChanged = [],
  isFinalVerify = false,
  isPublish = false,
  deferFinalVerify = false,
  goal = '',
  acceptancePlan = null,
  env = process.env,
} = {}) {
  const fastPreview = isFastPreviewEnabled(env);
  const isVerifyTask = String(specKind || '').toLowerCase() === 'verify'
    || String(builderMode || '').toLowerCase() === 'verify';
  if (deferFinalVerify && !isFinalVerify && !isPublish && !isVerifyTask) {
    return {
      mode: 'deferred_final',
      deferredToFinalStep: true,
      minimalIntent: false,
      fastPreview,
      fastAgent: isFastAgentEnabled(env),
      runApiRoundTrip: false,
      runRestartPersistence: false,
      runSecurity: false,
      runFullTestSuite: false,
      runIntentFunctionalTest: false,
      viewportMode: 'none',
    };
  }
  const minimalIntent = !isPublish
    && !isFinalVerify
    && !isVerifyTask
    && isDataContentOrSimpleEditIntent(goal, acceptancePlan);

  if (minimalIntent) {
    return {
      mode: 'minimal_intent',
      deferredToFinalStep: false,
      minimalIntent: true,
      fastPreview,
      fastAgent: isFastAgentEnabled(env),
      runApiRoundTrip: false,
      runRestartPersistence: false,
      runSecurity: false,
      runFullTestSuite: false,
      runIntentFunctionalTest: true,
      viewportMode: 'single_desktop',
    };
  }

  const touchedBackend = (Array.isArray(filesChanged) ? filesChanged : []).some((f) =>
    /^(?:src\/(?:server|db|routes|api|validate)|server|db)\.(?:js|mjs|cjs)$/i.test(String(f))
    || /^(?:package\.json|Dockerfile|docker-compose\.ya?ml)$/i.test(String(f)),
  );
  const fullRequired = isFinalVerify
    || isPublish
    || touchedBackend
    || !fastPreview
    || isVerifyTask;

  return {
    mode: fullRequired ? 'full_verify' : 'fast_preview',
    deferredToFinalStep: false,
    minimalIntent: false,
    fastPreview,
    fastAgent: isFastAgentEnabled(env),
    runApiRoundTrip: fullRequired,
    runRestartPersistence: fullRequired,
    runSecurity: fullRequired,
    runFullTestSuite: isFinalVerify || isPublish || isVerifyTask,
    runIntentFunctionalTest: true,
    viewportMode: fullRequired ? 'matrix_3' : 'single_desktop',
  };
}

/**
 * Build a zero-AI-call diagnosis + real source excerpt for attempt 1 technical failures
 * when BUILDER_FAST_AGENT=on, avoiding an extra AI Evaluator roundtrip.
 */
export async function buildFastAgentDiagnosis({
  errors = [],
  summary = '',
  sourceDir = null,
  runAgentTools = null,
  attempt = 1,
  maxAttempts = 2,
  occurrences = 1,
} = {}) {
  if (!isFastAgentEnabled() || !sourceDir || attempt !== 1 || attempt >= maxAttempts || occurrences >= 2) {
    return null;
  }
  const errText = (errors || []).map((e) => `${e?.code || ''}: ${e?.message || e || ''}`).join(' | ') || String(summary || '');
  const isFastFixable = /(?:SyntaxError|ReferenceError|TypeError|API_ROUNDTRIP_FAILED|TEST_FAILED|FORM_API_ERROR|SKELETON_UI|NO_DB_PERSISTENCE|ERR_MODULE_NOT_FOUND|PREVIEW_FAILED|NO_CODE_CHANGE|ALLOWED_SCOPE_VIOLATION|Cannot\s+(?:POST|GET|PUT|DELETE|PATCH)|HTTP\s*404)/i.test(errText);
  if (!isFastFixable) return null;

  let excerpt = '';
  if (sourceDir && typeof runAgentTools === 'function') {
    const fileMatch = errText.match(/([A-Za-z0-9_./-]+\.(?:js|mjs|cjs|html|css))(?::(\d+))?/);
    const targetFile = fileMatch?.[1] || (/api_roundtrip|server|sqlite|db|preview_failed|no_db_persistence|cannot\s+(?:post|get|put|delete)|\/api\/|404/i.test(errText) ? 'src/server.js' : 'public/app.js');
    const lineNum = Number(fileMatch?.[2] || 1);
    const startLine = Math.max(1, lineNum - 25);
    const endLine = startLine + 70;
    try {
      const toolOut = await runAgentTools({
        sourceDir,
        actions: [{ tool: 'read_range', path: targetFile, startLine, endLine }],
      });
      if (toolOut?.[0]?.ok && toolOut[0].content) {
        excerpt = `
[${targetFile}:${toolOut[0].startLine}-${toolOut[0].endLine}]
${toolOut[0].content.slice(0, 900)}`;
      }
    } catch { /* non-fatal */ }
  }

  return {
    decision: 'retry_with_hint',
    source: 'fast_agent_skip_ai',
    reason: errText.slice(0, 400),
    hint: `Fix the root cause directly in the failing file (${errText.slice(0, 300)}).${excerpt}`.slice(0, 1400),
  };
}
