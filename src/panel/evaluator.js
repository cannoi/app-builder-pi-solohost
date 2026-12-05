/**
 * Panel Evaluator (Machine Checks First -> PANEL_EVAL AI Only on Failure/Ambiguity).
 * Enforces fingerprint loop prevention and Task budget bounds.
 */
import { extractJson } from '../utils/validate.js';
import { checkTaskAttemptAllowed, computeFailureFingerprint } from './budget.js';
import { fenceUntrusted } from './prompts.js';
import { redactText } from './redact.js';

const VALID_DECISIONS = new Set([
  'passed',
  'retry_with_hint',
  'split_task',
  'replan',
  'skip_with_reason',
  'ask_user',
  'budget_blocked',
  'abort',
]);

function alternativeTasks(mission, task, reason) {
  const vi = String(mission?.language || '').toLowerCase().includes('vietnam');
  const title = String(task?.title || 'task').slice(0, 120);
  const detail = redactText(String(reason || 'reported technical failure').slice(0, 240));
  return vi
    ? [
        {
          title: `Chẩn đoán nguyên nhân: ${title}`,
          goal: `Kiểm tra bằng chứng lỗi (${detail}), xác định nguyên nhân gốc trong mã nguồn hoặc môi trường kiểm thử. Không lặp lại nguyên cách làm đã thất bại; chỉ sửa cấu hình phụ thuộc khi manifest chứng minh là cần thiết.`,
          acceptance: ['Xác định nguyên nhân gốc bằng bằng chứng cụ thể', 'Tạo cách khắc phục khác với lần thử thất bại'],
        },
        {
          title: `Khắc phục và xác minh: ${title}`,
          goal: 'Áp dụng cách khắc phục đã xác định rồi chạy lại kiểm tra trong đúng môi trường cô lập có đầy đủ dependency. Không báo thành công nếu kiểm tra chưa chạy hoặc còn lỗi.',
          acceptance: ['Kiểm tra liên quan chạy được trong môi trường mục tiêu', 'Không còn lỗi gốc và không có lỗi hồi quy'],
        },
      ]
    : [
        {
          title: `Diagnose root cause: ${title}`,
          goal: `Inspect the failure evidence (${detail}) and identify whether the root cause is project code, dependency configuration, or the test environment. Do not repeat the failed approach; change dependencies only when the project manifest requires it.`,
          acceptance: ['Identify the root cause from concrete evidence', 'Choose a recovery approach different from the failed attempt'],
        },
        {
          title: `Apply fix and verify: ${title}`,
          goal: 'Apply the diagnosed fix and run relevant checks in the isolated target environment with required dependencies available. Do not report success when checks were skipped or still fail.',
          acceptance: ['Relevant checks run in the target environment', 'The original failure is resolved without regressions'],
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
      reason: redactText(result.blocker || result.question || 'Builder requested decision or reported blocker.'),
      question: result.question ? redactText(result.question) : null,
      options: Array.isArray(result.options) ? result.options : null,
    };
  }

  const hasRealPass = checks.some((c) => c && c.pass === true && !c.skipped);
  const hasFailedCheck = checks.some((c) => c && c.pass === false && c.skipped !== true);
  const isVerifyTask = (task?.spec?.kind || task?.kind) === 'verify';
  const noChangesReported = !isVerifyTask
    && result.alreadySatisfied !== true
    && (result.noChange === true || (Array.isArray(result.filesChanged) && result.filesChanged.length === 0));
  if (result.status === 'passed' && noChangesReported && !errors.length) {
    return {
      resolved: false,
      reason: redactText(result.summary || 'Builder completed without producing any code or file changes for this coding task.'),
    };
  }
  // A coding task that reports success, changed files, and has NO failing check/error is accepted as
  // "unverified pass" instead of burning retries + AI calls + a replan on a missing check list.
  // The mission's final verification task (static/unit/preview/browser QA) is what proves it.
  // Verification tasks themselves still need a real passing check.
  if (result.status === 'passed' && !errors.length && !hasFailedCheck && !hasRealPass && !isVerifyTask
    && Array.isArray(result.filesChanged) && result.filesChanged.length > 0) {
    return {
      resolved: true,
      decision: 'passed',
      source: 'deterministic',
      unverified: true,
      reason: redactText(result.summary || 'Builder reported success without individual checks; the final verification will cover it.'),
    };
  }
  const allChecksPass = hasRealPass && checks.every((c) => c && (c.pass === true || c.skipped === true));
  if (result.status === 'passed' && allChecksPass && errors.length === 0) {
    return {
      resolved: true,
      decision: 'passed',
      source: 'deterministic',
      reason: redactText(result.summary || 'All verification checks passed.'),
    };
  }

  return {
    resolved: false,
    reason: redactText(
      errors.map((e) => e?.message || e).filter(Boolean).join('; ')
      || (!checks.length ? 'Builder reported no verification checks.' : 'One or more verification checks failed.'),
    ),
  };
}

export class PanelEvaluator {
  constructor({ aiComplete = null, log = null } = {}) {
    this.aiComplete = aiComplete;
    this.log = log;
  }

  async evaluate({ mission, task, result, ledger = null, modelSelection = null } = {}) {
    // 1. Machine check FIRST (zero AI calls on clean pass or clear blocker)
    const det = deterministicEvaluate(task, result);
    if (det.resolved && det.decision !== 'replan') {
      return { ...det, fingerprint: null };
    }

    const fp = computeFailureFingerprint({
      taskId: task?.id,
      goal: task?.spec?.goal || task?.title,
      errors: result?.errors?.length ? result.errors : [det.reason],
      filesChanged: result?.filesChanged || [],
    });

    const attemptGate = checkTaskAttemptAllowed(mission, task, fp);
    const cannotRetry = !attemptGate.ok;
    const replansRemain = Number(mission?.usage?.replans || 0) < Number(mission?.budget?.maxReplans ?? 3);
    const taskCount = Array.isArray(mission?.tasks) ? mission.tasks.length : 0;
    const canSplit = taskCount < Number(mission?.budget?.maxTasks ?? 12);
    const exhaustedReason = `Task retry limit reached (${Number(task?.attempts || 0)}/${Number(mission?.budget?.maxAttemptsPerTask ?? 2)}) and no replan budget remains (${Number(mission?.usage?.replans || 0)}/${Number(mission?.budget?.maxReplans ?? 3)}).`;
    const taskHint = redactText(String(task?.spec?.hint || '').slice(0, 800));

    // 2. Call AI Evaluator (PANEL_EVAL) only on failure/ambiguity
    if (typeof this.aiComplete === 'function') {
      const prompt = [
        'Evaluate why this Builder mission task failed or lacked verification, and choose the best next action.',
        'For a technical failure, prefer a bounded replan over aborting or asking the user; ask the user only when a real preference or authorization is required.',
        'Use the supplied logs, failed checks, and task context as evidence. State the most likely root cause in reason, and give Builder a concrete, minimal repair-and-verification procedure in hint. If evidence is insufficient, say what to inspect next instead of guessing.',
        'Never hide, suppress, or weaken a failing check to make the task appear successful. Preserve the failure evidence and rerun the failing check after the fix.',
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
        result?.diagnosis ? `PROJECT DIAGNOSIS:\n${fenceUntrusted('diagnosis', JSON.stringify(result.diagnosis), 2000)}` : '',
        Array.isArray(result?.fileDiffs) && result.fileDiffs.length ? `FILE DIFF SUMMARY:\n${fenceUntrusted('file_diffs', JSON.stringify(result.fileDiffs.slice(0, 15)), 1500)}` : '',
        ledger ? `ATTEMPT LEDGER:\n${fenceUntrusted('ledger', JSON.stringify(ledger).slice(0, 2000), 2000)}` : '',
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
          return {
            resolved: true,
            decision,
            source: 'ai_eval',
            hint: [taskHint, parsed.hint ? redactText(String(parsed.hint).slice(0, 800)) : ''].filter(Boolean).join('\n').slice(0, 1200),
            reason: decision === 'budget_blocked'
              ? exhaustedReason
              : redactText(String(parsed.reason || det.reason).slice(0, 600)),
            code: decision === 'budget_blocked' ? 'BUDGET_RECOVERY' : undefined,
            question: parsed.question ? redactText(String(parsed.question).slice(0, 400)) : '',
            options: Array.isArray(parsed.options) ? parsed.options.map(String).slice(0, 4) : [],
            subTasks: decision === 'split_task'
              ? (Array.isArray(parsed.subTasks) && parsed.subTasks.length >= 2
                  ? parsed.subTasks.slice(0, 3)
                  : alternativeTasks(mission, task, det.reason))
              : null,
            fingerprint: fp,
            modelUsed: { provider: res?.provider || null, model: res?.model || null },
          };
        }
      } catch (err) {
        this.log?.warn?.('panel.evaluator.fallback', { error: err?.message });
      }
    }

    // Deterministic fallback when AI evaluator is absent or returned invalid JSON
    const fallbackDecision = cannotRetry
      ? (replansRemain ? 'replan' : (canSplit ? 'split_task' : 'budget_blocked'))
      : 'retry_with_hint';
    const hasNoCodeChange = Array.isArray(result?.errors) && result.errors.some((e) => e?.code === 'NO_CODE_CHANGE');
    const fallbackHint = [
      taskHint,
      `Observed failure evidence: ${det.reason}`,
      hasNoCodeChange
        ? 'Builder returned no concrete file edits. Inspect the target source files and return explicit full files[] or exact multi-line edits[] that satisfy the task acceptance criteria.'
        : 'Inspect the full error output and the relevant source, dependency manifest, and test/runtime configuration to identify the root cause. Apply the smallest justified fix, then rerun the failing check and related tests. Do not suppress or weaken checks, and do not claim success if verification still fails.',
    ].filter(Boolean).join('\n').slice(0, 1200);
    return {
      resolved: true,
      decision: fallbackDecision,
      source: 'deterministic_fallback',
      hint: fallbackHint,
      reason: fallbackDecision === 'budget_blocked'
        ? exhaustedReason
        : (attemptGate.ok ? det.reason : `${det.reason} (${attemptGate.reason})`),
      code: fallbackDecision === 'budget_blocked' ? 'BUDGET_RECOVERY' : undefined,
      question: '',
      options: [],
      subTasks: fallbackDecision === 'split_task' ? alternativeTasks(mission, task, det.reason) : null,
      fingerprint: fp,
    };
  }
}

export default PanelEvaluator;
