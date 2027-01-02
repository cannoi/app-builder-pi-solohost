/**
 * Panel Evaluator (Machine Checks First -> PANEL_EVAL AI Only on Failure/Ambiguity).
 * Enforces fingerprint loop prevention and Task budget bounds.
 */
import { extractJson } from '../utils/validate.js';
import { checkTaskAttemptAllowed, computeFailureFingerprint, computeFailureIncidentKey, computeFailureEvidenceKey } from './budget.js';
import { shouldSkipAiEvaluator, classifyTaskDifficulty, suggestModelTier } from './orchestration-intel.js';
import { fenceUntrusted } from './prompts.js';
import { redactText } from './redact.js';
import { localeFromLanguage } from '../ai/language.js';
import { t } from '../i18n/index.js';
import { classifyProviderFailure } from './provider-failure.js';

const VALID_DECISIONS = new Set([
  'passed',
  'retry_with_hint',
  'micro_fix',
  'split_task',
  'replan',
  'skip_with_reason',
  'ask_user',
  'provider_paused',
  'budget_blocked',
  'abort',
]);


const RECOVERED_FALLBACK_MSG_RE = /Trying another verified model|switching to fallback|recovered/i;

function findFatalAiConfigError(result) {
  // v1.35.1: one shared classifier for quota / rate limit / outage / timeout / auth / no-model failures.
  // These are AI-provider infrastructure failures: they pause the Mission (plan preserved) and never trigger
  // a retry attempt, split, replan or fingerprint on the user's code.
  return classifyProviderFailure(result);
}

function alternativeTasks(mission, task, reason) {
  const loc = localeFromLanguage(mission?.language || 'English');
  const title = String(task?.title || 'task').slice(0, 120);
  const detail = redactText(String(reason || 'reported technical failure').slice(0, 240));
  return [
    {
      title: t(loc, 'evaluator.alt_diagnose_title', { title }),
      goal: t(loc, 'evaluator.alt_diagnose_goal', { detail }),
      acceptance: [t(loc, 'evaluator.alt_diagnose_acc_0'), t(loc, 'evaluator.alt_diagnose_acc_1')],
    },
    {
      title: t(loc, 'evaluator.alt_fix_title', { title }),
      goal: t(loc, 'evaluator.alt_fix_goal'),
      acceptance: [t(loc, 'evaluator.alt_fix_acc_0'), t(loc, 'evaluator.alt_fix_acc_1')],
    },
  ];
}

export function deterministicEvaluate(task, result) {
  if (!result || typeof result !== 'object') {
    return { resolved: false, reason: 'Missing structured result from Builder.' };
  }
  const checks = Array.isArray(result.checks) ? result.checks : [];
  const errors = Array.isArray(result.errors) ? result.errors : [];

  if (result.status === 'blocked' || result.status === 'needs_decision') {
    return {
      resolved: true,
      decision: result.question ? 'ask_user' : 'replan',
      source: 'deterministic',
      verificationStatus: 'BLOCKED',
      reason: redactText(result.blocker || result.question || 'Builder requested decision or reported blocker.'),
      question: result.question ? redactText(result.question) : null,
      options: Array.isArray(result.options) ? result.options : null,
    };
  }

  const isNonBlockingRelation = (item) => {
    const rel = String(item?.relation || item?.classification || '').toUpperCase();
    return rel === 'OUT_OF_SCOPE' || rel === 'UNRELATED' || rel === 'PRE_EXISTING' || rel === 'ENVIRONMENT';
  };
  const blockingErrors = errors.filter((e) => !isNonBlockingRelation(e));
  const intentTestCheck = checks.find((c) => c && c.name === 'intent_functional_test');
  const intentTestFailed = Boolean(intentTestCheck && intentTestCheck.pass === false && intentTestCheck.skipped !== true);
  const intentTestPassed = Boolean(intentTestCheck && intentTestCheck.pass === true && intentTestCheck.skipped !== true);

  if (intentTestFailed) {
    return {
      resolved: false,
      verificationStatus: 'FAIL',
      reason: redactText(intentTestCheck.detail || 'Targeted AI functional test for the requested change failed.'),
    };
  }

  const hasRealPass = checks.some((c) => c && c.pass === true && !c.skipped && !isNonBlockingRelation(c));
  const hasFailedCheck = checks.some((c) => c && c.pass === false && c.skipped !== true && !isNonBlockingRelation(c));
  const isVerifyTask = (task?.spec?.kind || task?.kind) === 'verify';
  const allSkipped = checks.length > 0 && checks.every((c) => c && c.skipped === true);

  if (isVerifyTask && (allSkipped || hasFailedCheck || !hasRealPass || result.unverified)) {
    return {
      resolved: false,
      verificationStatus: 'NOT_VERIFIED',
      unverified: true,
      reason: 'Verification task skipped, unverified, or had failing checks; cannot be accepted as PASS.',
    };
  }
  const baselineRejected = Boolean(result.templateBaselineOnly === true && !task?.spec?.allowBaselineOnly);
  if (baselineRejected && !blockingErrors.length) {
    return {
      resolved: false,
      verificationStatus: 'FAIL',
      reason: redactText(result.summary || 'Generated app is still an uncustomized starter template (TEMPLATE_BASELINE_ONLY). Customize the frontend UI, domain logic, and backend before completing.'),
    };
  }
  const noChangesReported = !isVerifyTask
    && result.alreadySatisfied !== true
    && (result.noChange === true || (Array.isArray(result.filesChanged) && result.filesChanged.length === 0));
  if (result.status === 'passed' && noChangesReported && !blockingErrors.length) {
    return {
      resolved: false,
      reason: redactText(result.summary || 'Builder completed without producing any code or file changes for this coding task.'),
    };
  }
  const hybridGate = result.hybrid_gate || result.gate?.hybrid_gate || null;
  if (hybridGate && Array.isArray(hybridGate.mandatory_failures) && hybridGate.mandatory_failures.length > 0) {
    const details = hybridGate.mandatory_failures
      .map((stage) => {
        const st = hybridGate.stages?.[stage];
        return `${stage}${st?.summary ? `: ${st.summary}` : ''}${st?.evidencePath ? ` (${st.evidencePath})` : ''}`;
      })
      .join('; ');
    return {
      resolved: false,
      mandatoryGateFailure: true,
      failedStages: hybridGate.mandatory_failures,
      reason: redactText(`Hybrid Acceptance Gate failed mandatory stage(s): ${details}`),
    };
  }
  const hasBackendContractViolation = result.backendContract?.ok === false
    || checks.some((c) => c && c.name === 'backend_contract' && c.pass === false && c.skipped !== true && !isNonBlockingRelation(c));
  if (hasBackendContractViolation) {
    return {
      resolved: false,
      reason: redactText(result.backendContract?.summary || 'Real backend persistence & API contract check failed (mock/localStorage/RAM-only storage detected).'),
    };
  }
  // Reject superficial metadata-only (blueprint.json, metadata/*) or CSS-only changes on functional coding tasks.
  if (!isVerifyTask && Array.isArray(result.filesChanged) && result.filesChanged.length > 0 && result.alreadySatisfied !== true) {
    const cleanChanged = result.filesChanged
      .map((f) => String(typeof f === 'string' ? f : f?.path || '').replace(/\\/g, '/').replace(/^\.\//, '').trim())
      .filter(Boolean);
    const METADATA_OR_DOC_RE = /(?:^|\/)(?:blueprint\.json|metadata\/.*|\.builder-template\.json|README\.md|CHANGELOG\.md)$/i;
    const nonMeta = cleanChanged.filter((f) => !METADATA_OR_DOC_RE.test(f));
    if (cleanChanged.length > 0 && nonMeta.length === 0) {
      return {
        resolved: false,
        reason: 'Builder only updated metadata/documentation (e.g. blueprint.json) without implementing actual application code.',
      };
    }
    const onlyCssOrMeta = cleanChanged.length > 0 && nonMeta.every((f) => /\.css$/i.test(f));
    const taskKind = String(task?.spec?.kind || task?.kind || '').toLowerCase();
    const goalAndTitle = `${task?.title || ''} ${task?.spec?.goal || ''}`;
    const styleOnlyIntent = ['theme', 'font', 'layout', 'docs'].includes(taskKind)
      || (
        /\b(?:css|color|palette|font|spacing|theme|màu|giao diện tối|phông chữ|bố cục)\b/iu.test(goalAndTitle)
        && !/\b(?:api|route|endpoint|sqlite|db|database|crud|function|chức năng|tính năng|nút|button|form|script|server|html|app\.js|template|practice|stats|progress|quiz|flashcard|thống kê|luyện tập)\b/iu.test(goalAndTitle)
      );
    if (onlyCssOrMeta && !styleOnlyIntent) {
      return {
        resolved: false,
        reason: 'Builder only modified CSS/metadata without implementing the requested functional HTML, JS, or server changes.',
      };
    }
  }
  // Primary AI functional test passed and zero IN_SCOPE errors -> accept cleanly even if unrelated telemetry was skipped.
  if (intentTestPassed && !hasFailedCheck && blockingErrors.length === 0) {
    return {
      resolved: true,
      decision: 'passed',
      source: 'deterministic',
      verificationStatus: 'PASS',
      unverified: false,
      reason: redactText(intentTestCheck.detail || result.summary || 'Primary AI-generated intent functional test passed.'),
    };
  }
  // A coding task that reports success, changed files, and has NO failing check/error is accepted as
  // "unverified pass" instead of burning retries + AI calls + a replan on a missing check list.
  // The mission's final verification task (static/unit/preview/browser QA) is what proves it.
  // Verification tasks themselves still need a real passing check.
  if (result.status === 'passed' && !blockingErrors.length && !hasFailedCheck && !hasRealPass && !isVerifyTask
    && Array.isArray(result.filesChanged) && result.filesChanged.length > 0) {
    return {
      resolved: true,
      decision: 'passed',
      source: 'deterministic',
      verificationStatus: 'NOT_VERIFIED',
      unverified: true,
      reason: redactText(result.summary || 'Builder reported success without individual checks; the final verification will cover it.'),
    };
  }
  const allChecksPass = hasRealPass && checks.every((c) => c && (c.pass === true || c.skipped === true || isNonBlockingRelation(c)));

  if (result.status === 'passed' && allChecksPass && blockingErrors.length === 0) {
    if (isVerifyTask && (allSkipped || !hasRealPass || result.unverified)) {
      return {
        resolved: false,
        verificationStatus: 'NOT_VERIFIED',
        unverified: true,
        reason: 'Verification task skipped or lacked real passing checks; cannot be accepted as PASS.',
      };
    }
    return {
      resolved: true,
      decision: 'passed',
      source: 'deterministic',
      verificationStatus: isVerifyTask ? 'PASS' : (result.unverified ? 'NOT_VERIFIED' : 'PASS'),
      unverified: Boolean(result.unverified),
      reason: redactText(result.summary || 'All verification checks passed.'),
    };
  }

  return {
    resolved: false,
    verificationStatus: hasFailedCheck || blockingErrors.length > 0 ? 'FAIL' : (result?.outcome === 'PARTIAL' ? 'PARTIAL' : 'NOT_VERIFIED'),
    reason: redactText(
      blockingErrors.map((e) => e?.message || e).filter(Boolean).join('; ')
      || (!checks.length ? 'Builder reported no verification checks.' : 'One or more verification checks failed.'),
    ),
  };
}

export class PanelEvaluator {
  constructor({ aiComplete = null, log = null } = {}) {
    this.aiComplete = aiComplete;
    this.log = log;
  }

  async evaluate({ mission, task, result, ledger = null, modelSelection = null, onDeepAnalysisStart = null } = {}) {
    // 0. Fatal AI provider / model / credential error: fail fast deterministically (zero retries or fallback AI calls)
    const loc = localeFromLanguage(mission?.language || 'English');
    const fatalAi = findFatalAiConfigError(result);
    if (fatalAi) {
      return {
        resolved: true,
        decision: 'provider_paused',
        code: fatalAi.code,
        source: 'deterministic',
        reason: redactText(t(loc, 'evaluator.fatal_ai', { detail: fatalAi.message })),
        providerFailures: fatalAi.providerFailures || [],
        retryAfterMs: fatalAi.retryAfterMs || 0,
        fingerprint: null,
      };
    }

    // 1. Machine check FIRST (zero AI calls on clean pass or clear blocker)
    const det = deterministicEvaluate(task, result);
    if (det.resolved && det.decision !== 'replan') {
      return { ...det, fingerprint: null };
    }
    // Phase 4: skip AI when DARE just applied or checks already conclusive
    if (shouldSkipAiEvaluator({ result, deterministic: det })) {
      return {
        resolved: true,
        decision: result?.dareApplied ? 'retry_with_hint' : (det.decision || 'replan'),
        source: 'deterministic',
        reason: result?.dareApplied
          ? 'DARE patch applied; re-run verification before AI analysis.'
          : (det.reason || 'Deterministic criteria already conclusive.'),
        hint: result?.dareApplied ? 'Re-run the same verification after the deterministic DARE patch.' : undefined,
        fingerprint: null,
        modelTierHint: suggestModelTier(classifyTaskDifficulty(task, result)),
      };
    }

    const fp = computeFailureFingerprint({
      taskId: task?.id,
      goal: task?.spec?.goal || task?.title,
      errors: result?.errors?.length ? result.errors : [det.reason],
      filesChanged: result?.filesChanged || [],
    });

    const failureKey = computeFailureIncidentKey({
      errors: result?.errors?.length ? result.errors : [det.reason],
      filesChanged: result?.filesChanged || [],
    });
    const evidence = {
      checks: (Array.isArray(result?.checks) ? result.checks : []).slice(0, 10),
      fileDiffs: (Array.isArray(result?.fileDiffs) ? result.fileDiffs : []).slice(0, 10),
      sourceHash: result?.sourceHash || '',
      summary: String(result?.summary || '').slice(0, 500),
    };
    const evidenceKey = computeFailureEvidenceKey({ evidence, sourceHash: result?.sourceHash || '' });
    const incident = (mission?.usage?.failureIncidents || []).find((entry) => entry?.key === failureKey);
    const epoch = incident?.epochs?.find((entry) => entry?.evidenceKey === evidenceKey);
    const repeated = Number(epoch?.occurrences || 0) >= 2;
    const summaryText = String(epoch?.summary || det?.reason || result?.error || '');
    // Promotion-only failures often mean concurrent sandbox conflict, not a true SOURCE bug.
    // Require one extra occurrence before hard-stop so a soft-promote / retry can succeed.
    const isPromotionOnly = /No verified changes were promoted|TASK_SANDBOX_CONFLICT|settled without source promotion|Isolated workspace discarded/i.test(summaryText);
    const stopThreshold = isPromotionOnly ? 3 : 2;
    if (Number(epoch?.occurrences || 0) >= stopThreshold && ['started', 'completed'].includes(epoch?.analysisStatus)) {
      return {
        resolved: true,
        decision: 'budget_blocked',
        source: 'incident_guard',
        code: 'REPEATED_FAILURE_STOP',
        reason: t(loc, 'evaluator.repeated_failure_stop', {
          layer: epoch.layer || 'UNKNOWN',
          detail: epoch.summary || det.reason,
        }),
        fingerprint: fp,
        incident: { key: failureKey, evidenceKey, occurrences: epoch.occurrences, analysisStatus: 'completed', layer: epoch.layer || 'UNKNOWN', diagnosis: epoch.diagnosis || '' },
      };
    }
    const deepAnalysis = repeated;
    const failureLayer = classifyPanelFailureLayer(result);
    if (deepAnalysis && ['PROVIDER_ENVIRONMENT_ERROR', 'GHCR_ERROR', 'RUNTIME_PREVIEW_ERROR'].includes(failureLayer)) {
      const actionKey = failureLayer === 'GHCR_ERROR'
        ? 'evaluator.action_ghcr'
        : failureLayer === 'PROVIDER_ENVIRONMENT_ERROR'
          ? 'evaluator.action_provider'
          : 'evaluator.action_runtime';
      const action = t(loc, actionKey);
      return {
        resolved: true,
        decision: 'budget_blocked',
        source: 'incident_guard',
        analysisMode: 'deep',
        code: 'NON_SOURCE_FAILURE',
        reason: t(loc, 'evaluator.non_source_failure', {
          layer: failureLayer,
          action,
          detail: epoch?.summary || det.reason,
        }),
        fingerprint: fp,
        incident: { key: failureKey, evidenceKey, occurrences: epoch?.occurrences || 2, analysisStatus: 'completed', layer: failureLayer, diagnosis: epoch?.summary || det.reason },
      };
    }

    const attemptGate = checkTaskAttemptAllowed(mission, task, fp);
    const cannotRetry = !attemptGate.ok;
    const replansRemain = Number(mission?.usage?.replans || 0) < Number(mission?.budget?.maxReplans ?? 3);
    const taskCount = Array.isArray(mission?.tasks) ? mission.tasks.length : 0;
    const canSplit = taskCount < Number(mission?.budget?.maxTasks ?? 12);
    const exhaustedReason = `Task retry limit reached (${Number(task?.attempts || 0)}/${Number(mission?.budget?.maxAttemptsPerTask ?? 2)}) and no replan budget remains (${Number(mission?.usage?.replans || 0)}/${Number(mission?.budget?.maxReplans ?? 3)}).`;
    const taskHint = redactText(String(task?.spec?.hint || '').slice(0, 800));

    // 2. Call AI Evaluator (PANEL_EVAL) only on failure/ambiguity
    if (typeof this.aiComplete === 'function') {
      if (deepAnalysis && typeof onDeepAnalysisStart === 'function') {
        await onDeepAnalysisStart({ key: failureKey, evidenceKey });
      }
      const prompt = [
        deepAnalysis
          ? 'DEEP ROOT-CAUSE ANALYSIS: This is the second occurrence of the same failure with the same evidence epoch. Analyze the prior attempt and checks, classify the failing layer, and choose one minimal verified action. Do not propose a generic replan or repeat an attempted fix. Never patch source for provider quota/auth/network, external preview/runtime, or GHCR permission failures. If BUILDER RESULT contains a SAFE DARE candidate, use only that declared repair and rerun the exact failing check.'
          : 'This is the initial failure evaluation. Keep the diagnosis and recovery action bounded.',
        'Evaluate why this Builder mission task failed or lacked verification, and choose the best next action.',
        'For a technical failure, prefer a bounded replan over aborting or asking the user; ask the user only when a real preference or authorization is required.',
        'Use the supplied logs, failed checks, and task context as evidence. State the most likely root cause in reason, and give Builder a concrete, minimal repair-and-verification procedure in hint. If evidence is insufficient, say what to inspect next instead of guessing.',
        'Never hide, suppress, or weaken a failing check to make the task appear successful. Preserve the failure evidence and rerun the failing check after the fix.',
        'STATIC_FAILED & FLOW-BLOCKER PRIORITY: If BUILDER RESULT contains STATIC_FAILED (e.g. duplicate HTML id, mismatched fetch("/api/...") route, or stubbed UI handler) or a user-reported flow blocker, prioritize fixing ALL listed files and errors in STATIC_FAILED first. NEVER blame config_options.yml, docker-compose.yml, or YAML deployment files for browser CSS/theme/UI issues.',
        `Mission language: ${mission?.language || 'English'}`,
        cannotRetry
          ? `CONSTRAINT: Retry is FORBIDDEN (${attemptGate.reason}). Choose replan, split_task, ask_user, skip_with_reason, or abort.`
          : 'You may choose retry_with_hint (with a concrete new hint), split_task, replan, skip_with_reason, or abort.',
        result?.question
          ? 'Builder raised a real question that only the user can answer: you may choose ask_user and include that question with 2-4 concrete options specific to THIS app.'
          : 'Builder raised no question. This is a technical failure: NEVER choose ask_user and never invent attempt limits that are not listed above; diagnose the cause and choose a repair/replan action.',
        '',
        `TASK:\n${fenceUntrusted('task', JSON.stringify({ id: task?.id, title: task?.title, spec: task?.spec, attempts: task?.attempts }), 2500)}`,
        `BUILDER RESULT:\n${fenceUntrusted('result', JSON.stringify(result || {}), 4000)}`,
        (result?.hybrid_gate || result?.gate?.hybrid_gate) ? `HYBRID ACCEPTANCE GATE (mandatory failures cannot be overridden by score):\n${fenceUntrusted('hybrid_gate', JSON.stringify(result.hybrid_gate || result.gate.hybrid_gate), 2000)}` : '',
        result?.runtimeProfile ? `RUNTIME PROFILE:\n${fenceUntrusted('runtime_profile', JSON.stringify({ runtime_id: result.runtimeProfile.runtime_id, support_status: result.runtimeProfile.support_status, database_requirements: result.runtimeProfile.database_requirements, service_strategy: result.runtimeProfile.service_strategy }), 1200)}` : '',
        result?.diagnosis ? `PROJECT DIAGNOSIS:\n${fenceUntrusted('diagnosis', JSON.stringify(result.diagnosis), 2000)}` : '',
        Array.isArray(result?.fileDiffs) && result.fileDiffs.length ? `FILE DIFF SUMMARY:\n${fenceUntrusted('file_diffs', JSON.stringify(result.fileDiffs.slice(0, 15)), 1500)}` : '',
        ledger ? `ATTEMPT LEDGER:\n${fenceUntrusted('ledger', JSON.stringify(ledger).slice(0, 2000), 2000)}` : '',
        deepAnalysis ? `PRIOR FAILURE EVIDENCE:\n${fenceUntrusted('prior_incident', JSON.stringify({ layer: epoch?.layer, summary: epoch?.summary, occurrences: epoch?.occurrences, sourceHash: evidence.sourceHash, checks: evidence.checks, fileDiffs: evidence.fileDiffs }).slice(0, 3000), 3000)}` : '',
        '',
        'Return ONLY JSON:',
        JSON.stringify({
          decision: 'retry_with_hint',
          hint: 'Concrete root-cause repair steps for Builder, including which failed check to rerun',
          reason: 'Most likely root cause supported by evidence, in the user language',
          question: 'Short question if ask_user',
          options: ['Option A', 'Option B'],
        }, null, 2),
      ].filter(Boolean).join('\n');

      try {
        const res = await this.aiComplete({
          task: 'PANEL_EVAL',
          json: true,
          modelSelection,
          system: 'You are AI Panel Evaluator. Analyze real check errors strictly without fabricating success. Return ONLY JSON.',
          prompt,
        });
        const parsed = res?.json || extractJson(res?.text || '');
        if (parsed && VALID_DECISIONS.has(parsed.decision) && parsed.decision !== 'passed') {
          let decision = parsed.decision;
          // A technical failure is never a question for the user. Only a question Builder itself raised may reach the user;
          // otherwise recover automatically (retry -> replan -> split -> stop with an evidence-based report).
          if (decision === 'ask_user' && !result?.question) {
            decision = !cannotRetry
              ? 'retry_with_hint'
              : (replansRemain ? 'replan' : (canSplit ? 'split_task' : 'budget_blocked'));
          }
          if (cannotRetry && decision === 'retry_with_hint') {
            decision = replansRemain ? 'replan' : (canSplit ? 'split_task' : 'budget_blocked');
          }
          // Escalation ladder: a first code failure is retried once with the diagnosis (Builder DIAGNOSE_AND_FIX) before any
          // replan. A replan restarts attempts from scratch with no new evidence, so it is reserved for exhausted retries,
          // repeated fingerprints and scope/decision blockers.
          if (!cannotRetry && decision === 'replan' && result?.status !== 'blocked' && !result?.question
            && Number(task?.attempts || 0) < Number(mission?.budget?.maxAttemptsPerTask ?? 2)
            && String(task?.id || '').length) {
            decision = 'retry_with_hint';
          }
          if (cannotRetry && replansRemain && !result?.question
            && ['abort', 'ask_user', 'skip_with_reason'].includes(decision)) {
            decision = 'replan';
          }
          if (cannotRetry && !replansRemain && !result?.question
            && ['abort', 'ask_user', 'skip_with_reason'].includes(decision)) {
            decision = canSplit ? 'split_task' : 'budget_blocked';
          }
          let finalDecision = decision;
          const isRepeatedNoCodeChange = Array.isArray(result?.errors) && result.errors.some((e) => e?.code === 'NO_CODE_CHANGE');
          if (deepAnalysis && cannotRetry && !result?.question && ['retry_with_hint', 'replan', 'split_task'].includes(finalDecision)) {
            finalDecision = (!isRepeatedNoCodeChange && replansRemain && Number(task?.spec?.replanDepth || 0) < 2) ? 'targeted_repair' : 'budget_blocked';
          }
          const blockedCode = isRepeatedNoCodeChange ? 'NO_CODE_CHANGE_STOP' : (deepAnalysis ? 'REPEATED_FAILURE_BUDGET' : 'BUDGET_RECOVERY');
          return {
            resolved: true,
            decision: finalDecision,
            source: 'ai_eval',
            analysisMode: deepAnalysis ? 'deep' : 'standard',
            hint: [taskHint, parsed.hint ? redactText(String(parsed.hint).slice(0, 800)) : ''].filter(Boolean).join('\n').slice(0, 1200),
            reason: finalDecision === 'budget_blocked'
              ? exhaustedReason
              : redactText(String(parsed.reason || det.reason).slice(0, 600)),
            code: finalDecision === 'budget_blocked' ? blockedCode : undefined,
            question: parsed.question ? redactText(String(parsed.question).slice(0, 400)) : '',
            options: Array.isArray(parsed.options) ? parsed.options.map(String).slice(0, 4) : [],
            subTasks: decision === 'split_task'
              ? (Array.isArray(parsed.subTasks) && parsed.subTasks.length >= 2
                  ? parsed.subTasks.slice(0, 3)
                  : alternativeTasks(mission, task, det.reason))
              : null,
            fingerprint: fp,
            incident: { key: failureKey, evidenceKey, occurrences: epoch?.occurrences || 1, analysisStatus: deepAnalysis ? 'completed' : 'pending', layer: failureLayer, diagnosis: redactText(String(parsed.reason || det.reason).slice(0, 500)) },
            modelUsed: { provider: res?.provider || null, model: res?.model || null },
          };
        }
      } catch (err) {
        const evalFatal = findFatalAiConfigError({ summary: err?.message, errors: [{ code: err?.code, message: err?.message }] });
        if (evalFatal) {
          // The evaluator's own AI call failed because the provider is down / out of quota: pause, keep the plan.
          return {
            resolved: true,
            decision: 'provider_paused',
            code: evalFatal.code,
            source: 'deterministic',
            reason: redactText(t(loc, 'evaluator.fatal_ai', { detail: evalFatal.message })),
            providerFailures: evalFatal.providerFailures || [],
            retryAfterMs: evalFatal.retryAfterMs || 0,
            fingerprint: null,
          };
        }
        this.log?.warn?.('panel.evaluator.fallback', { error: err?.message });
      }
    }

    // Deterministic fallback when AI evaluator is absent or returned invalid JSON
    const hasNoCodeChange = Array.isArray(result?.errors) && result.errors.some((e) => e?.code === 'NO_CODE_CHANGE');
    const fallbackDecision = deepAnalysis && cannotRetry
      ? ((!hasNoCodeChange && replansRemain && Number(task?.spec?.replanDepth || 0) < 2) ? 'targeted_repair' : 'budget_blocked')
      : cannotRetry
      ? (replansRemain ? 'replan' : (canSplit ? 'split_task' : 'budget_blocked'))
      : 'retry_with_hint';
    const designIntentNoChange = hasNoCodeChange && /no (?:code )?change|by design|not (?:required|needed)|đúng thiết kế|không cần thay đổi/i.test(String(result?.summary || det.reason || ''));
    // Only ask user after bounded replan has already failed to produce a code change; on first exhaustion let replan force concrete edits.
    let decision = fallbackDecision;
    if (designIntentNoChange && cannotRetry && (!replansRemain || Number(task?.spec?.replanDepth || 0) >= 1)) {
      decision = 'ask_user';
    } else if (hasNoCodeChange && cannotRetry && !replansRemain && fallbackDecision !== 'budget_blocked') {
      decision = 'ask_user';
    }
    const fallbackHint = [
      taskHint,
      `Observed failure evidence: ${det.reason}`,
      hasNoCodeChange
        ? (designIntentNoChange
          ? 'CRITICAL: Do NOT treat current UI/startup behavior as "by design". The user explicitly requested modifying/removing it. Edit the target HTML/JS files directly and return concrete file changes (files[] or edits[]).'
          : 'Builder returned no concrete file edits. Inspect the target source files and return explicit full files[] or exact multi-line edits[] that satisfy the task acceptance criteria.')
        : 'Inspect the full error output and the relevant source, dependency manifest, and test/runtime configuration to identify the root cause. Apply the smallest justified fix, then rerun the failing check and related tests. Do not suppress or weaken checks, and do not claim success if verification still fails.',
    ].filter(Boolean).join('\n').slice(0, 1200);
    return {
      resolved: true,
      decision,
      source: 'deterministic_fallback',
      hint: fallbackHint,
      reason: decision === 'budget_blocked'
        ? exhaustedReason
        : decision === 'ask_user'
          ? (designIntentNoChange
            ? 'No code change was applied because the model treated current UI behavior as intentional. Please confirm the desired behavior.'
            : det.reason)
          : (attemptGate.ok ? det.reason : `${det.reason} (${attemptGate.reason})`),
      code: decision === 'budget_blocked' ? (hasNoCodeChange ? 'NO_CODE_CHANGE_STOP' : 'BUDGET_RECOVERY') : (decision === 'ask_user' ? 'NEEDS_USER_CLARIFY' : undefined),
      question: decision === 'ask_user'
        ? (designIntentNoChange
          ? 'Should the modal/form stay as designed (dismissible), or must it be hidden on startup? Reply with the exact behavior you want.'
          : 'Describe the exact UI change required (which form/modal, when it should show/hide).')
        : '',
      options: [],
      subTasks: decision === 'split_task' ? alternativeTasks(mission, task, det.reason) : null,
      fingerprint: fp,
      analysisMode: deepAnalysis ? 'deep' : 'standard',
      incident: { key: failureKey, evidenceKey, occurrences: epoch?.occurrences || 1, analysisStatus: deepAnalysis ? 'completed' : 'pending', layer: failureLayer, diagnosis: redactText(det.reason.slice(0, 500)) },
    };
  }
}

export function classifyPanelFailureLayer(result) {
  const rawErrors = Array.isArray(result?.errors) ? result.errors : [];
  const significantErrors = rawErrors.filter((e) => {
    const code = String(e?.code || '');
    const msg = String(e?.message || e || '');
    return !(code === 'MONITORED_BUILDER_ERROR' && RECOVERED_FALLBACK_MSG_RE.test(msg));
  });
  const text = [result?.summary, ...significantErrors.map((e) => `${e?.code || ''} ${e?.message || e || ''}`)].join(' ');
  const codes = significantErrors.map((e) => String(e?.code || '')).join(' ');
  if (/ghcr|github packages/i.test(text)) return 'GHCR_ERROR';
  if (/\b(?:AI_NO_KEY|AI_AUTH|AI_QUOTA|AI_MODEL_UNAVAILABLE|AI_RATE_LIMIT|AI_UNAVAILABLE|AI_TIMEOUT|PROVIDER_TEMPORARY_ERROR|QUOTA_EXHAUSTED|RATE_LIMITED|NETWORK_ERROR)\b/.test(codes)) return 'PROVIDER_ENVIRONMENT_ERROR';
  // Form/API QA, unit tests, static checks & backend contract failures are product/code issues — never misclassify as provider errors.
  if (/FORM_API|FORM_API_ERROR|FORM_API_CLIENT|NO_CODE_CHANGE|STATIC_FAILED|TEST_FAILED|TASK_ERROR|did not pass verification|Isolated workspace discarded|API_ROUNDTRIP_FAILED|SKELETON_UI|FINGERPRINT_PERSISTS|ALLOWED_SCOPE_VIOLATION|FORBIDDEN_SCOPE|LOCALSTORAGE_DATA_TRAP|CLIENT_MEMORY_ARRAY_TRAP|SERVER_MEMORY_ONLY_TRAP|FORM_MISSING_API_CALL|UI_API_ROUTE_MISMATCH|NO_DB_PERSISTENCE|BACKEND_CONTRACT_VIOLATION|SyntaxError|ReferenceError|TypeError|ERR_MODULE_NOT_FOUND|SqliteError/i.test(`${codes} ${text}`)) return 'SOURCE_ERROR';
  if (/rate.?limit|quota|429|invalid api key|unauthorized|401|provider|network|ETIMEDOUT|ECONNRESET|ENOTFOUND/i.test(text)) return 'PROVIDER_ENVIRONMENT_ERROR';
  // Avoid matching the word "browser" inside browser_qa product checks as infrastructure.
  if (/\b(ECONNREFUSED|preview server|container exited|docker (?:daemon|socket)|port already in use|bind.*0\.0\.0\.0)\b/i.test(text)) return 'RUNTIME_PREVIEW_ERROR';
  if (/cannot find module|module not found|dependency|npm install|package/i.test(text)) return 'DEPENDENCY_ERROR';
  return 'SOURCE_ERROR';
}

export default PanelEvaluator;
