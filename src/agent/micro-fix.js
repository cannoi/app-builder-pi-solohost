/**
 * Hybrid v1.43.0 — Micro-Fix Escalation (L2, H4).
 *
 * When a task fails L0/L1 pipeline JSON with the same fingerprint (or needs narrow tool-calling):
 *   1. Inserts a child task `fix-N` into the existing plan WITHOUT deleting or regenerating it.
 *   2. Enforces strict per-task (MAX_FIX_PER_TASK = 2) and per-mission (MAX_FIX_PER_MISSION = 6) caps;
 *      exceeding caps stops cleanly at L3.
 *   3. Takes a safety snapshot before running narrow tool-calling scoped strictly to `targets`.
 *   4. Rolls back from snapshot if no improvement or regression occurs.
 */
export const MAX_FIX_PER_TASK = 2;
export const MAX_FIX_PER_MISSION = 6;

export function countMicroFixTasks(tasks = [], parentTaskId = '') {
  const arr = Array.isArray(tasks) ? tasks : [];
  if (!parentTaskId) return arr.filter((t) => t?.kind === 'micro_fix' || /^fix-\d+/i.test(String(t?.id || ''))).length;
  return arr.filter((t) => (t?.kind === 'micro_fix' || /^fix-\d+/i.test(String(t?.id || ''))) && t?.parentTaskId === parentTaskId).length;
}

/**
 * Insert child task `fix-N` right after `parentTaskId`, leaving original plan and downstream tasks intact.
 */
export function insertMicroFixTask(plan, parentTaskId, {
  reason = '',
  evidence = '',
  targets = [],
  maxRounds = 4,
  maxWrites = 6,
  maxPerTask = MAX_FIX_PER_TASK,
  maxPerMission = MAX_FIX_PER_MISSION,
} = {}) {
  if (!plan || !Array.isArray(plan.tasks)) {
    return { inserted: false, escalateTo: 'L3', reason: 'invalid_plan', plan };
  }
  const parentIdx = plan.tasks.findIndex((t) => String(t?.id || '') === String(parentTaskId || ''));
  if (parentIdx < 0) {
    return { inserted: false, escalateTo: 'L3', reason: 'parent_task_not_found', plan };
  }
  const forTask = countMicroFixTasks(plan.tasks, parentTaskId);
  const forMission = countMicroFixTasks(plan.tasks);
  if (forTask >= maxPerTask) {
    return { inserted: false, escalateTo: 'L3', reason: 'micro_fix_task_cap_reached', forTask, forMission, plan };
  }
  if (forMission >= maxPerMission) {
    return { inserted: false, escalateTo: 'L3', reason: 'micro_fix_mission_cap_reached', forTask, forMission, plan };
  }

  const nextNum = forMission + 1;
  const fixTaskId = `fix-${nextNum}`;
  const parent = plan.tasks[parentIdx];
  const scopedTargets = [...new Set(
    (Array.isArray(targets) && targets.length ? targets : (parent.targets || parent.files || []))
      .map((p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim())
      .filter(Boolean)
  )];

  const fixTask = {
    id: fixTaskId,
    kind: 'micro_fix',
    parentTaskId: parent.id,
    title: `Micro-fix for ${parent.title || parent.id}`,
    goal: `Fix failure in "${parent.title || parent.id}": ${String(reason || 'see evidence').slice(0, 240)}`,
    targets: scopedTargets,
    evidence: String(evidence || '').slice(0, 3000),
    limits: { maxRounds, maxWrites, maxFiles: Math.max(1, scopedTargets.length || 3) },
    tier: 'L2',
    status: 'pending',
    createdAt: new Date().toISOString(),
  };

  // Insert right after parent (and any earlier fix-N children of the same parent)
  let insertAt = parentIdx + 1;
  while (insertAt < plan.tasks.length && plan.tasks[insertAt]?.parentTaskId === parent.id) {
    insertAt += 1;
  }
  const updatedTasks = [...plan.tasks.slice(0, insertAt), fixTask, ...plan.tasks.slice(insertAt)];
  const nextPlan = { ...plan, tasks: updatedTasks };

  return {
    inserted: true,
    fixTask,
    insertAt,
    forTask: forTask + 1,
    forMission: forMission + 1,
    plan: nextPlan,
  };
}

/**
 * Execute a narrow L2 micro-fix with pre-run snapshot and automatic rollback when not improved.
 */
export async function runMicroFix({
  snapshots = null,
  project = null,
  sourceDir = '',
  fixTask = null,
  runScopedAgent = null,
  verifyFn = null,
  emit = null,
  signal = null,
} = {}) {
  const limits = fixTask?.limits || { maxRounds: 4, maxWrites: 6, maxFiles: 3 };
  let snapshot = null;
  if (snapshots && project && typeof snapshots.create === 'function') {
    snapshot = await snapshots.create(project, `before-${fixTask?.id || 'micro-fix'}`).catch(() => null);
  }
  if (typeof emit === 'function') {
    emit('micro_fix', 'running', `Running ${fixTask?.id || 'fix'} (max ${limits.maxRounds} rounds)…`);
  }

  let agentRes = null;
  try {
    if (typeof runScopedAgent !== 'function') {
      throw Object.assign(new Error('No scoped agent runner supplied for L2 micro-fix.'), { code: 'MICRO_FIX_NO_RUNNER' });
    }
    agentRes = await runScopedAgent({
      sourceDir,
      targets: fixTask?.targets || [],
      evidence: fixTask?.evidence || '',
      goal: fixTask?.goal || '',
      maxRounds: limits.maxRounds,
      maxWrites: limits.maxWrites,
      maxFiles: limits.maxFiles,
      signal,
    });
  } catch (err) {
    if (snapshot?.id && snapshots && typeof snapshots.restore === 'function') {
      await snapshots.restore(project, snapshot.id).catch(() => {});
    }
    return {
      ok: false,
      rolledBack: Boolean(snapshot?.id),
      snapshotId: snapshot?.id || null,
      writes: 0,
      files: [],
      error: String(err?.message || err),
      reasonCode: String(err?.code || 'MICRO_FIX_FAILED'),
    };
  }

  const writes = Number(agentRes?.writes || (Array.isArray(agentRes?.files) ? agentRes.files.length : 0));
  if (writes === 0) {
    return {
      ok: false,
      rolledBack: false,
      snapshotId: snapshot?.id || null,
      writes: 0,
      files: [],
      error: 'Micro-fix made zero file changes.',
      reasonCode: 'NO_PROGRESS',
    };
  }

  let verified = { ok: true };
  if (typeof verifyFn === 'function') {
    verified = await verifyFn({ sourceDir, files: agentRes.files || [], fixTask }).catch((err) => ({ ok: false, error: String(err?.message || err) }));
  }

  if (!verified?.ok) {
    if (snapshot?.id && snapshots && typeof snapshots.restore === 'function') {
      await snapshots.restore(project, snapshot.id).catch(() => {});
    }
    return {
      ok: false,
      rolledBack: Boolean(snapshot?.id),
      snapshotId: snapshot?.id || null,
      writes,
      files: agentRes?.files || [],
      error: verified?.error || 'Verification did not improve after micro-fix; restored snapshot.',
      reasonCode: 'MICRO_FIX_REGRESSED',
    };
  }

  return {
    ok: true,
    rolledBack: false,
    snapshotId: snapshot?.id || null,
    writes,
    files: agentRes?.files || [],
    summary: agentRes?.summary || `Applied ${fixTask?.id || 'micro-fix'} (${writes} file(s)).`,
    reasonCode: 'OK',
  };
}

export default {
  MAX_FIX_PER_TASK,
  MAX_FIX_PER_MISSION,
  countMicroFixTasks,
  insertMicroFixTask,
  runMicroFix,
};
