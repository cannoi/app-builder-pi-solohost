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
  'abort',
]);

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
    if (det.resolved) {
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

    // 2. Call AI Evaluator (PANEL_EVAL) only on failure/ambiguity
    if (typeof this.aiComplete === 'function') {
      const prompt = [
        'Evaluate why this Builder mission task failed or lacked verification, and choose the best next action.',
        `Mission language: ${mission?.language || 'English'}`,
        cannotRetry
          ? `CONSTRAINT: Retry is FORBIDDEN (${attemptGate.reason}). Choose replan, split_task, ask_user, skip_with_reason, or abort.`
          : 'You may choose retry_with_hint (with a concrete new hint), split_task, replan, skip_with_reason, ask_user, or abort.',
        '',
        `TASK:\n${fenceUntrusted('task', JSON.stringify({ id: task?.id, title: task?.title, spec: task?.spec, attempts: task?.attempts }), 2500)}`,
        `BUILDER RESULT:\n${fenceUntrusted('result', JSON.stringify(result || {}), 4000)}`,
        ledger ? `ATTEMPT LEDGER:\n${fenceUntrusted('ledger', JSON.stringify(ledger).slice(0, 2000), 2000)}` : '',
        '',
        'Return ONLY JSON:',
        JSON.stringify({
          decision: 'retry_with_hint',
          hint: 'Concrete instruction to fix root cause (or empty)',
          reason: 'Plain-language reason in user language',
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
          if (cannotRetry && decision === 'retry_with_hint') {
            decision = (Number(mission?.usage?.replans || 0) < Number(mission?.budget?.maxReplans ?? 3))
              ? 'replan'
              : 'ask_user';
          }
          return {
            resolved: true,
            decision,
            source: 'ai_eval',
            hint: parsed.hint ? redactText(String(parsed.hint).slice(0, 800)) : '',
            reason: redactText(String(parsed.reason || det.reason).slice(0, 600)),
            question: parsed.question ? redactText(String(parsed.question).slice(0, 400)) : '',
            options: Array.isArray(parsed.options) ? parsed.options.map(String).slice(0, 4) : [],
            subTasks: Array.isArray(parsed.subTasks) ? parsed.subTasks.slice(0, 3) : null,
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
      ? ((Number(mission?.usage?.replans || 0) < Number(mission?.budget?.maxReplans ?? 3)) ? 'replan' : 'ask_user')
      : 'retry_with_hint';
    return {
      resolved: true,
      decision: fallbackDecision,
      source: 'deterministic_fallback',
      hint: `Fix reported verification failure: ${det.reason}`,
      reason: attemptGate.ok ? det.reason : `${det.reason} (${attemptGate.reason})`,
      question: fallbackDecision === 'ask_user' ? det.reason : '',
      options: fallbackDecision === 'ask_user' ? ['Retry differently', 'Skip task', 'Abort mission'] : [],
      fingerprint: fp,
    };
  }
}

export default PanelEvaluator;
