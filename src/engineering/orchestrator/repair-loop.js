/**
 * Verified repair loop (v1.10.0, M2/M4):
 *   validate → DARE v2 deterministic rule (checkpointed) → AI repair with evidence (checkpointed)
 *   → re-validate → keep only if the score did not regress and no NEW failure appeared; else roll back.
 * Bounded: ≤ 3 deterministic + ≤ 2 AI attempts by default; stops on no progress (same findings twice).
 * ENV_* failures (environment, network, toolchain) are never sent to AI repair.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { planDareV2, applyDareV2Plan, revertDareV2 } from '../../dare/engine-v2.js';
import { validationScore, collectFindings } from '../validation/pipeline.js';
import { buildEvidence } from '../evidence.js';
import { STATUS, isBlocking } from '../validation/status.js';
import { computePatchFingerprint } from '../../jobs/repair-guard.js';
import { agentLifecycleHooks } from '../../agent/lifecycle-hooks.js';

const failIds = (r) => new Set((r?.steps || []).filter((s) => isBlocking(s.status) && s.id !== 'report').map((s) => s.id));
const keyOf = (r) => collectFindings(r).filter((f) => isBlocking(f.status)).map((f) => `${f.step}|${f.kind}|${f.file}|${f.line}`).sort().join(';');
const envOnly = (r) => {
  const fails = (r?.steps || []).filter((s) => isBlocking(s.status) && s.id !== 'report');
  return fails.length > 0 && fails.every((s) => {
    const cls = s.evidence?.classification?.class || s.evidence?.class || '';
    return s.status === STATUS.TIMEOUT || /^ENV_/.test(cls) || s.evidence?.classification?.aiRepair === false;
  });
};

/**
 * true when `after` is not worse than `before`: no newly failing step and the penalty score
 * (validationScore: FAIL=10, WARNING=1 — lower is better) did not grow.
 */
export function notWorse(before, after) {
  const b = failIds(before);
  for (const id of failIds(after)) if (!b.has(id)) return false;
  return validationScore(after) <= validationScore(before);
}

/**
 * @param {{
 *   sourceDir: string,
 *   validate: () => Promise<object>,
 *   aiRepair?: (ctx: { report: object, evidence: object, attempt: number }) => Promise<{ files: object[] } | null>,
 *   applyFiles?: (files: object[], label: string) => Promise<{ checkpointId?: string }>,
 *   restore?: (checkpointId: string) => Promise<void>,
 *   budget?: { deterministic?: number, ai?: number },
 *   task?: string, emit?: Function, initialReport?: object,
 * }} opts
 */
export async function runVerifiedRepairLoop({ sourceDir, validate, aiRepair = null, applyFiles = null, restore = null, budget = {}, task = '', emit = () => {}, initialReport = null, previewUrl = null, ai = null, cfg = null, browserRepair = false, taskBudget = null } = {}) {
  const maxDet = budget.deterministic ?? 3;
  const maxAi = budget.ai ?? 2;
  let report = initialReport || await validate();
  const history = [{ step: 'initial', status: report.status, score: validationScore(report) }];
  await agentLifecycleHooks.emit('recovery:start', { mode: 'verified_repair_loop', sourceDir, task: String(task || '').slice(0, 300), initialStatus: report.status }).catch(() => {});
  const skip = new Set();
  const seen = new Set([keyOf(report)]);
  const seenPatches = new Set();
  let det = 0;
  let aiCalls = 0;
  let stopReason = null;

  while (isBlocking(report.status)) {
    if (envOnly(report)) { stopReason = 'environment failure (ENV_*) — not an app defect; no AI repair'; break; }
    const findings = collectFindings(report).map((f) => ({ ...f, name: f.name || null }));
    // 1) deterministic
    if (det < maxDet) {
      const planned = await planDareV2({ sourceDir, findings, fingerprint: report.fingerprint || (report.steps || []).find((s) => s.id === 'intel.fingerprint')?.evidence || {}, skip });
      if (planned.next === 'APPLY') {
        det += 1;
        skip.add(planned.fingerprint);
        const applied = await applyDareV2Plan(sourceDir, planned);
        if (!applied.ok) { history.push({ step: 'dare', ruleId: planned.ruleId, status: 'REJECTED', note: applied.summary }); continue; }
        emit({ type: 'dare', ruleId: planned.ruleId, summary: planned.summary });
        const next = await validate();
        if (notWorse(report, next)) {
          const nextKey = keyOf(next);
          if (isBlocking(next.status) && seen.has(nextKey)) {
            await revertDareV2(sourceDir, applied);
            history.push({ step: 'dare', ruleId: planned.ruleId, status: 'ROLLED_BACK', score: validationScore(next), note: 'no progress (same failures repeated)' });
            stopReason = 'no progress (same failures repeated)';
            break;
          }
          history.push({ step: 'dare', ruleId: planned.ruleId, status: next.status, score: validationScore(next), files: applied.changed });
          report = next;
          seen.add(nextKey);
        } else {
          await revertDareV2(sourceDir, applied);
          history.push({ step: 'dare', ruleId: planned.ruleId, status: 'ROLLED_BACK', score: validationScore(next) });
        }
        continue;
      }
    }
    // 2) AI with evidence
    if (!aiRepair || !applyFiles || aiCalls >= maxAi || (taskBudget && typeof taskBudget.canSpendAi === 'function' && !taskBudget.canSpendAi())) { stopReason = (aiCalls >= maxAi || (taskBudget && !taskBudget.canSpendAi())) ? 'AI repair budget reached' : 'no deterministic rule applies and AI repair is not available'; break; }
    aiCalls += 1;
    if (taskBudget && typeof taskBudget.consumeAi === 'function') taskBudget.consumeAi(1);
    const evidence = await buildEvidence({ sourceDir, task, report, stage: `repair attempt ${aiCalls}/${maxAi}` });
    const proposal = await aiRepair({ report, evidence, attempt: aiCalls }).catch((err) => ({ error: err }));
    const appliedByAgent = Boolean(proposal?.appliedByAgent && Array.isArray(proposal?.changedFiles) && proposal.changedFiles.length > 0);
    if (!appliedByAgent && !proposal?.files?.length) {
      if (restore && proposal?.checkpointId) await restore(proposal.checkpointId);
      stopReason = proposal?.error ? `AI repair failed: ${String(proposal.error.message || proposal.error).slice(0, 160)}` : 'AI returned no change';
      break;
    }
    let patchInput = appliedByAgent ? proposal.changedFiles : proposal.files;
    if (appliedByAgent && Array.isArray(proposal.changedFiles)) {
      const rootDir = sourceDir ? path.resolve(sourceDir) : '';
      const resolvedEntries = [];
      for (const item of proposal.changedFiles) {
        if (item && typeof item === 'object' && (item.content != null || item.patch != null || item.diff != null)) {
          resolvedEntries.push(item);
          continue;
        }
        const rel = typeof item === 'string' ? item : item?.path;
        if (!rel || !rootDir) continue;
        const abs = path.resolve(rootDir, rel);
        if (abs !== rootDir && !abs.startsWith(rootDir + path.sep)) continue;
        const diskContent = await fs.readFile(abs, 'utf8').catch(() => null);
        if (diskContent != null) resolvedEntries.push({ path: rel, content: diskContent });
      }
      patchInput = resolvedEntries;
    }
    const patchFp = (appliedByAgent && proposal?.patchFingerprint)
      ? String(proposal.patchFingerprint)
      : computePatchFingerprint(patchInput);
    if (patchFp !== 'EMPTY' && seenPatches.has(patchFp)) {
      if (restore && proposal?.checkpointId) await restore(proposal.checkpointId);
      history.push({ step: 'ai', attempt: aiCalls, status: 'SKIPPED_DUPLICATE_PATCH', score: validationScore(report), patchFingerprint: patchFp, note: 'identical failed patch repeated — stopping loop' });
      stopReason = `identical failed patch (${patchFp}) repeated — stopping loop`;
      break;
    }
    if (patchFp !== 'EMPTY') seenPatches.add(patchFp);
    const applied = appliedByAgent
      ? { checkpointId: proposal.checkpointId || null, appliedByAgent: true }
      : await applyFiles(proposal.files, `verified-repair-${aiCalls}`);
    const changedFilePaths = appliedByAgent
      ? proposal.changedFiles.map((f) => (typeof f === 'string' ? f : f?.path)).filter(Boolean)
      : proposal.files.map((f) => (typeof f === 'string' ? f : f?.path)).filter(Boolean);
    const next = await validate();
    if (notWorse(report, next)) {
      const k = keyOf(next);
      if (seen.has(k) && isBlocking(next.status)) {
        if (restore && applied?.checkpointId) await restore(applied.checkpointId);
        history.push({ step: 'ai', attempt: aiCalls, status: 'ROLLED_BACK', score: validationScore(next), patchFingerprint: patchFp, note: 'no progress (same failures repeated)' });
        stopReason = 'no progress (same failures repeated)';
        break;
      }
      history.push({ step: 'ai', attempt: aiCalls, status: next.status, score: validationScore(next), patchFingerprint: patchFp, files: changedFilePaths });
      report = next;
      seen.add(k);
    } else {
      if (restore && applied?.checkpointId) await restore(applied.checkpointId);
      history.push({ step: 'ai', attempt: aiCalls, status: 'ROLLED_BACK', score: validationScore(next), patchFingerprint: patchFp, files: changedFilePaths });
    }
  }

  // Optional closed-loop browser repair when a live URL is available
  if (browserRepair && previewUrl && /^https?:\/\//i.test(String(previewUrl))) {
    try {
      const { runBrowserRepairLoop } = await import('../browser/browser-repair-loop.js');
      emit({ phase: 'browser_repair_loop', url: previewUrl });
      const br = await runBrowserRepairLoop({
        url: previewUrl,
        mode: 'verify-error',
        goal: task || 'Verify browser after repair',
        ai,
        cfg,
        maxRepairAttempts: 3,
        taskBudget,
        aiRepair: typeof aiRepair === 'function'
          ? async ({ evidencePack, attempt }) => {
              const proposal = await aiRepair({
                report,
                evidence: evidencePack,
                attempt,
                browserEvidence: evidencePack,
              }).catch((err) => ({ error: err }));
              const brAgentApplied = Boolean(proposal?.appliedByAgent && Array.isArray(proposal?.changedFiles) && proposal.changedFiles.length > 0);
              if (proposal?.error || (!brAgentApplied && !proposal?.files?.length)) return { applied: false, error: proposal?.error };
              if (!brAgentApplied && applyFiles) await applyFiles(proposal.files, `browser-repair-${attempt}`);
              const n = brAgentApplied ? proposal.changedFiles.length : proposal.files.length;
              return { applied: true, summary: `applied ${n} file(s)` };
            }
          : null,
        emit,
      });
      history.push({ step: 'browser_repair', ok: br.ok, stopReason: br.stopReason, attempts: br.attempts });
      if (br.ok) {
        report = { ...report, browserRepair: br, status: report.status === 'FAIL' ? report.status : report.status };
      } else if (br.stopReason && !/out_of_scope|PLAYWRIGHT_MISSING|needs_confirmation/i.test(br.stopReason)) {
        stopReason = stopReason || br.stopReason;
      }
    } catch (e) {
      history.push({ step: 'browser_repair', error: String(e?.message || e).slice(0, 200) });
    }
  }

  const summary = {
    status: report.status,
    ok: !isBlocking(report.status),
    deterministicApplied: history.filter((h) => h.step === 'dare' && h.status !== 'ROLLED_BACK' && h.status !== 'REJECTED').length,
    aiCalls,
    rolledBack: history.filter((h) => h.status === 'ROLLED_BACK').length,
    history,
    stopReason,
  };
  await agentLifecycleHooks.emit('recovery:complete', { mode: 'verified_repair_loop', sourceDir, ...summary }).catch(() => {});
  return {
    ...summary,
    report,
  };
}
