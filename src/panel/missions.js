/**
 * SQLite-backed Mission Store (`missions`, `mission_tasks`, `mission_events`),
 * with in-memory fallback for isolated unit tests.
 * Includes dependency resolution, strict projectKey ownership checks,
 * startup crash recovery (`running` -> `paused`), and local-only metrics.
 */
import { uuid } from '../utils/ids.js';
import { normalizeBudget } from './budget.js';
import { redactDeep, redactText } from './redact.js';
import { GENERAL_PROJECT_KEY, normalizeProjectKey } from './memory.js';
import { computePlanHash } from '../agent/task-contract.js';
import { inferReadsWrites } from '../agent/scheduler.js';

function withImmediateTransaction(db, fn) {
  const raw = db?.raw;
  if (!raw || typeof raw.exec !== 'function') return fn();
  raw.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    raw.exec('COMMIT');
    return result;
  } catch (error) {
    try { raw.exec('ROLLBACK'); } catch { /* preserve the original error */ }
    throw error;
  }
}

export class MissionStore {
  constructor({ db = null, log = null } = {}) {
    this.db = db;
    this.log = log;
    this.memMissions = new Map();
    this.memTasks = new Map();
    this.memEvents = new Map();
  }

  createMission({
    id = null,
    projectId = GENERAL_PROJECT_KEY,
    title = '',
    goal = '',
    brief = {},
    language = 'English',
    panelModel = null,
    budget = {},
    tasks = [],
    planSpec = null,
    evidencePack = null,
    approval = null,
    acceptance = null,
    status = 'draft',
  } = {}) {
    const missionId = id || `mis_${uuid().slice(0, 12)}`;
    const now = new Date().toISOString();
    const projectKey = normalizeProjectKey(projectId);
    const normBudget = normalizeBudget(budget);
    const usage = {
      aiCalls: 0,
      tokens: 0,
      latencyMs: 0,
      replans: 0,
      startedAt: null,
      fingerprints: [],
      failureIncidents: [],
    };
    const safeTitle = redactText(String(title || goal || 'Mission').slice(0, 200));
    const safeGoal = redactText(String(goal || title || '').slice(0, 2000));
    const blueprintHash = brief?.blueprintHash || planSpec?.blueprintHash || brief?.blueprint?.blueprintHash || null;
    const planHash = computePlanHash({
      title: safeTitle,
      goal: safeGoal,
      planVersion: 1,
      tasks,
      blueprintHash,
    });

    const mission = {
      id: missionId,
      projectId: projectKey,
      title: safeTitle,
      goal: safeGoal,
      brief: redactDeep(brief || {}),
      status,
      planVersion: 1,
      planHash,
      planSpec: planSpec ? redactDeep(planSpec) : null,
      approval: approval ? redactDeep(approval) : null,
      acceptance: acceptance ? redactDeep(acceptance) : null,
      evidencePack: evidencePack ? redactDeep(evidencePack) : null,
      language: String(language || 'English'),
      panelModel: panelModel ? redactDeep(panelModel) : null,
      budget: normBudget,
      usage,
      createdAt: now,
      updatedAt: now,
    };

    if (this.db) {
      this.db.run(
        `INSERT INTO missions(id,project_id,title,goal,brief,status,plan_version,plan_hash,plan_spec,approval,acceptance,evidence_pack,language,panel_model,budget,usage,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        mission.id,
        mission.projectId,
        mission.title,
        mission.goal,
        JSON.stringify(mission.brief),
        mission.status,
        mission.planVersion,
        mission.planHash,
        mission.planSpec ? JSON.stringify(mission.planSpec) : null,
        mission.approval ? JSON.stringify(mission.approval) : null,
        mission.acceptance ? JSON.stringify(mission.acceptance) : null,
        mission.evidencePack ? JSON.stringify(mission.evidencePack) : null,
        mission.language,
        mission.panelModel ? JSON.stringify(mission.panelModel) : null,
        JSON.stringify(mission.budget),
        JSON.stringify(mission.usage),
        mission.createdAt,
        mission.updatedAt,
      );
    } else {
      this.memMissions.set(mission.id, mission);
      this.memTasks.set(mission.id, []);
      this.memEvents.set(mission.id, []);
    }

    if (Array.isArray(tasks) && tasks.length) {
      this.savePlanTasks(missionId, 1, tasks);
    }
    this.recordEvent(missionId, null, 'mission_created', `Mission created: ${mission.title}`, { planVersion: 1, planHash });
    return this.getMission(missionId);
  }

  savePlanTasks(missionId, planVersion, tasks = []) {
    const now = new Date().toISOString();
    const rows = tasks.map((t, index) => {
      const rawSpec = t.spec && typeof t.spec === 'object'
        ? { ...t.spec }
        : {
            goal: t.goal || t.title,
            displayGoal: t.displayGoal || t.title,
            scope: t.scope,
            acceptance: t.acceptance,
            kind: t.kind || 'code',
            estimate: t.estimate || { minutes: 4, complexity: 'low' },
          };
      if (!rawSpec.scope && t.scope) rawSpec.scope = t.scope;
      if (!rawSpec.scope) rawSpec.scope = { allowedPaths: ['**/*'], forbiddenPaths: ['.env*'] };
      if (!Array.isArray(rawSpec.acceptance) || rawSpec.acceptance.length === 0) {
        rawSpec.acceptance = Array.isArray(t.acceptance) && t.acceptance.length
          ? t.acceptance
          : ['Task completes within scope and passes checks'];
      }
      const rawDeps = Array.isArray(t.dependsOn)
        ? t.dependsOn
        : (Array.isArray(t.depends_on) ? t.depends_on : []);
      // P5 prep: declare reads/writes for conflict graph (non-breaking; stored in spec)
      const inferred = inferReadsWrites({
        id: t.id,
        title: t.title,
        targets: t.targets || rawSpec.targets || rawSpec.files,
        dependsOn: rawDeps,
        spec: rawSpec,
        writes: t.writes,
        reads: t.reads,
      });
      if (!rawSpec.reads) rawSpec.reads = Array.isArray(t.reads) ? t.reads : inferred.reads;
      if (!rawSpec.writes) rawSpec.writes = Array.isArray(t.writes) ? t.writes : inferred.writes;
      return {
        id: String(t.id || `t${index + 1}`),
        missionId,
        planVersion: Number(planVersion || 1),
        ord: index + 1,
        title: redactText(String(t.title || `Task ${index + 1}`).slice(0, 240)),
        spec: redactDeep(rawSpec),
        dependsOn: rawDeps.map(String),
        risk: ['low', 'medium', 'high'].includes(t.risk) ? t.risk : 'low',
        status: t.status || (rawDeps.length ? 'pending' : 'ready'),
        attempts: Number(t.attempts || 0),
        jobId: t.jobId || null,
        result: t.result ? redactDeep(t.result) : null,
        updatedAt: now,
      };
    });

    if (this.db) {
      this.db.run('DELETE FROM mission_tasks WHERE mission_id = ? AND plan_version = ?', missionId, Number(planVersion || 1));
      for (const r of rows) {
        this.db.run(
          `INSERT INTO mission_tasks(id,mission_id,plan_version,ord,title,spec,depends_on,risk,status,attempts,job_id,result,updated_at)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          `${missionId}_v${r.planVersion}_${r.id}`,
          r.missionId,
          r.planVersion,
          r.ord,
          r.title,
          JSON.stringify(r.spec),
          JSON.stringify(r.dependsOn),
          r.risk,
          r.status,
          r.attempts,
          r.jobId,
          r.result ? JSON.stringify(r.result) : null,
          r.updatedAt,
        );
      }
    } else {
      const existing = (this.memTasks.get(missionId) || []).filter((x) => x.planVersion !== Number(planVersion || 1));
      for (const r of rows) {
        existing.push({ ...r, storageId: `${missionId}_v${r.planVersion}_${r.id}`, shortId: r.id });
      }
      this.memTasks.set(missionId, existing);
    }
    this.recomputeReadiness(missionId);
    const savedTasks = this.getTasks(missionId, planVersion);
    // Keep plan_hash synchronized whenever active plan tasks are saved
    const missionRow = this.db
      ? this.db.get('SELECT title, goal, brief, plan_version FROM missions WHERE id = ?', missionId)
      : this.memMissions.get(missionId);
    if (missionRow) {
      const ver = Number(missionRow.plan_version ?? missionRow.planVersion ?? 1);
      if (ver === Number(planVersion || 1)) {
        const rawBrief = typeof missionRow.brief === 'string' ? (() => { try { return JSON.parse(missionRow.brief); } catch { return {}; } })() : (missionRow.brief || {});
        const nextHash = computePlanHash({
          title: missionRow.title || '',
          goal: missionRow.goal || '',
          planVersion: ver,
          tasks: savedTasks,
          blueprintHash: rawBrief?.blueprintHash || rawBrief?.blueprint?.blueprintHash || null,
        });
        if (this.db) {
          this.db.run('UPDATE missions SET plan_hash=?, updated_at=? WHERE id=?', nextHash, new Date().toISOString(), missionId);
        } else {
          missionRow.planHash = nextHash;
        }
      }
    }
    return savedTasks;
  }

  replaceTasks(missionId, tasks = [], planVersion = null) {
    const cur = this.getMission(missionId);
    if (!cur) return [];
    const ver = Number(planVersion ?? cur.planVersion ?? 1) || 1;
    const saved = this.savePlanTasks(missionId, ver, Array.isArray(tasks) ? tasks : []);
    this.recordEvent(missionId, null, 'plan_tasks_replaced', `Replaced plan v${ver} with ${saved.length} updated task(s).`, {
      planVersion: ver,
      taskCount: saved.length,
    });
    return saved;
  }

  supersedeDraftMissions(projectId = GENERAL_PROJECT_KEY, { keepMissionId = null, reason = 'Superseded by a newer request' } = {}) {
    const key = normalizeProjectKey(projectId);
    const list = this.listMissions({ projectId: key, limit: 30 });
    let count = 0;
    for (const m of list) {
      if (!m || m.status !== 'draft') continue;
      if (keepMissionId && m.id === keepMissionId) continue;
      this.updateMission(m.id, { status: 'cancelled' });
      this.recordEvent(m.id, null, 'mission_superseded', reason, { supersededBy: keepMissionId || null });
      count += 1;
    }
    return count;
  }

  getMission(missionId, { expectedProjectKey = null } = {}) {
    let row = null;
    if (this.db) {
      row = this.db.get('SELECT * FROM missions WHERE id = ?', missionId);
    } else {
      row = this.memMissions.get(missionId) || null;
    }
    if (!row) return null;
    const mission = this.db ? hydrateMission(row) : { ...row };
    if (expectedProjectKey !== null && expectedProjectKey !== undefined) {
      const want = normalizeProjectKey(expectedProjectKey);
      if (normalizeProjectKey(mission.projectId) !== want) {
        const err = new Error(`Mission ${missionId} does not belong to workspace ${want}.`);
        err.code = 'WORKSPACE_ISOLATION';
        throw err;
      }
    }
    const tasks = this.getTasks(missionId, mission.planVersion);
    const events = this.getEvents(missionId, 120);
    const passedCount = tasks.filter((t) => t.status === 'passed' || t.status === 'skipped').length;
    const progressPercent = tasks.length ? Math.round((passedCount / tasks.length) * 100) : 0;
    const planHash = computePlanHash({
      title: mission.title,
      goal: mission.goal,
      planVersion: mission.planVersion,
      tasks,
      blueprintHash: mission.brief?.blueprintHash || mission.planSpec?.blueprintHash || mission.brief?.blueprint?.blueprintHash || null,
    });
    return {
      ...mission,
      planHash,
      tasks,
      events,
      progressPercent,
    };
  }

  listMissions({ projectId = null, limit = 30 } = {}) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 30));
    let rows;
    if (this.db) {
      rows = projectId
        ? this.db.all('SELECT * FROM missions WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?', normalizeProjectKey(projectId), lim).map(hydrateMission)
        : this.db.all('SELECT * FROM missions ORDER BY updated_at DESC LIMIT ?', lim).map(hydrateMission);
    } else {
      const all = [...this.memMissions.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      rows = projectId ? all.filter((m) => normalizeProjectKey(m.projectId) === normalizeProjectKey(projectId)) : all;
      rows = rows.slice(0, lim);
    }
    return rows.map((m) => {
      const tasks = this.getTasks(m.id, m.planVersion);
      const passedCount = tasks.filter((t) => t.status === 'passed' || t.status === 'skipped').length;
      const progressPercent = tasks.length ? Math.round((passedCount / tasks.length) * 100) : 0;
      return { ...m, taskCount: tasks.length, passedCount, progressPercent };
    });
  }

  getTasks(missionId, planVersion = null) {
    let ver = planVersion;
    if (ver == null) {
      const m = this.db
        ? this.db.get('SELECT plan_version FROM missions WHERE id = ?', missionId)
        : this.memMissions.get(missionId);
      ver = m ? (m.plan_version ?? m.planVersion ?? 1) : 1;
    }
    if (this.db) {
      return this.db.all(
        'SELECT * FROM mission_tasks WHERE mission_id = ? AND plan_version = ? ORDER BY ord ASC',
        missionId,
        Number(ver),
      ).map(hydrateTask);
    }
    return (this.memTasks.get(missionId) || [])
      .filter((t) => t.planVersion === Number(ver))
      .sort((a, b) => a.ord - b.ord)
      .map((t) => ({ ...t, id: t.shortId || t.id }));
  }

  updateMission(missionId, patch = {}) {
    const cur = this.getMission(missionId);
    if (!cur) return null;
    const now = new Date().toISOString();
    const next = {
      ...cur,
      ...(patch.projectId !== undefined ? { projectId: normalizeProjectKey(patch.projectId) } : {}),
      ...(patch.title !== undefined ? { title: redactText(String(patch.title || '')) } : {}),
      ...(patch.goal !== undefined ? { goal: redactText(String(patch.goal || '')) } : {}),
      ...(patch.brief !== undefined ? { brief: redactDeep(patch.brief) } : {}),
      ...(patch.status !== undefined ? { status: String(patch.status) } : {}),
      ...(patch.planVersion !== undefined ? { planVersion: Number(patch.planVersion) } : {}),
      ...(patch.planSpec !== undefined ? { planSpec: patch.planSpec ? redactDeep(patch.planSpec) : null } : {}),
      ...(patch.approval !== undefined ? { approval: patch.approval ? redactDeep(patch.approval) : null } : {}),
      ...(patch.acceptance !== undefined ? { acceptance: patch.acceptance ? redactDeep(patch.acceptance) : null } : {}),
      ...(patch.evidencePack !== undefined ? { evidencePack: patch.evidencePack ? redactDeep(patch.evidencePack) : null } : {}),
      ...(patch.language !== undefined ? { language: String(patch.language) } : {}),
      ...(patch.panelModel !== undefined ? { panelModel: redactDeep(patch.panelModel) } : {}),
      ...(patch.budget !== undefined ? { budget: cur.budget } : {}), // budget cannot be raised by Panel
      ...(patch.usage !== undefined ? { usage: { ...(cur.usage || {}), ...patch.usage } } : {}),
      updatedAt: now,
    };
    const nextPlanHash = patch.planHash !== undefined
      ? patch.planHash
      : computePlanHash({
        title: next.title,
        goal: next.goal,
        planVersion: next.planVersion,
        tasks: cur.tasks || [],
        blueprintHash: next.brief?.blueprintHash || next.planSpec?.blueprintHash || next.brief?.blueprint?.blueprintHash || null,
      });
    next.planHash = nextPlanHash;
    if (this.db) {
      this.db.run(
        `UPDATE missions SET project_id=?, title=?, goal=?, brief=?, status=?, plan_version=?, plan_hash=?, plan_spec=?, approval=?, acceptance=?, evidence_pack=?, language=?, panel_model=?, usage=?, updated_at=? WHERE id=?`,
        next.projectId,
        next.title,
        next.goal,
        JSON.stringify(next.brief || {}),
        next.status,
        next.planVersion,
        next.planHash,
        next.planSpec ? JSON.stringify(next.planSpec) : null,
        next.approval ? JSON.stringify(next.approval) : null,
        next.acceptance ? JSON.stringify(next.acceptance) : null,
        next.evidencePack ? JSON.stringify(next.evidencePack) : null,
        next.language,
        next.panelModel ? JSON.stringify(next.panelModel) : null,
        JSON.stringify(next.usage || {}),
        now,
        missionId,
      );
    } else {
      const { tasks: _t, events: _e, progressPercent: _p, ...raw } = next;
      this.memMissions.set(missionId, raw);
    }
    return this.getMission(missionId);
  }

  updateTask(missionId, taskId, patch = {}, planVersion = null) {
    const m = this.getMission(missionId);
    if (!m) return null;
    const ver = planVersion ?? m.planVersion;
    const storageId = `${missionId}_v${ver}_${taskId}`;
    const now = new Date().toISOString();
    if (this.db) {
      const existing = this.db.get('SELECT * FROM mission_tasks WHERE id = ?', storageId)
        || this.db.get('SELECT * FROM mission_tasks WHERE mission_id = ? AND plan_version = ? AND id = ?', missionId, ver, taskId);
      if (!existing) return null;
      const hydrated = hydrateTask(existing);
      const next = {
        ...hydrated,
        ...(patch.title !== undefined ? { title: redactText(String(patch.title)) } : {}),
        ...(patch.spec !== undefined ? { spec: redactDeep(patch.spec) } : {}),
        ...(patch.dependsOn !== undefined ? { dependsOn: patch.dependsOn } : {}),
        ...(patch.risk !== undefined ? { risk: patch.risk } : {}),
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.attempts !== undefined ? { attempts: Number(patch.attempts) } : {}),
        ...(patch.jobId !== undefined ? { jobId: patch.jobId } : {}),
        ...(patch.result !== undefined ? { result: redactDeep(patch.result) } : {}),
      };
      this.db.run(
        `UPDATE mission_tasks SET title=?, spec=?, depends_on=?, risk=?, status=?, attempts=?, job_id=?, result=?, updated_at=? WHERE id=?`,
        next.title,
        JSON.stringify(next.spec || {}),
        JSON.stringify(next.dependsOn || []),
        next.risk,
        next.status,
        next.attempts,
        next.jobId,
        next.result ? JSON.stringify(next.result) : null,
        now,
        existing.id,
      );
    } else {
      const list = this.memTasks.get(missionId) || [];
      const row = list.find((t) => t.planVersion === ver && (t.shortId === taskId || t.id === taskId));
      if (!row) return null;
      Object.assign(row, patch, { updatedAt: now });
      if (patch.result !== undefined) row.result = redactDeep(patch.result);
    }
    this.recomputeReadiness(missionId);
    return this.getTasks(missionId, ver).find((t) => t.id === taskId) || null;
  }

  recomputeReadiness(missionId) {
    const m = this.db
      ? this.db.get('SELECT plan_version FROM missions WHERE id = ?', missionId)
      : this.memMissions.get(missionId);
    if (!m) return;
    const ver = m.plan_version ?? m.planVersion ?? 1;
    const tasks = this.getTasks(missionId, ver);
    const doneIds = new Set(tasks.filter((t) => t.status === 'passed' || t.status === 'skipped').map((t) => t.id));
    for (const t of tasks) {
      if (t.status === 'pending' || t.status === 'ready') {
        const ready = (t.dependsOn || []).every((dep) => doneIds.has(dep));
        const desired = ready ? 'ready' : 'pending';
        if (desired !== t.status) {
          if (this.db) {
            this.db.run('UPDATE mission_tasks SET status=?, updated_at=? WHERE id=?', desired, new Date().toISOString(), t.storageId);
          } else {
            const list = this.memTasks.get(missionId) || [];
            const row = list.find((x) => x.planVersion === ver && (x.shortId === t.id || x.id === t.id));
            if (row) row.status = desired;
          }
        }
      }
    }
  }

  nextRunnableTask(missionId) {
    this.recomputeReadiness(missionId);
    const tasks = this.getTasks(missionId);
    return tasks.find((t) => t.status === 'ready') || tasks.find((t) => t.status === 'paused') || null;
  }

  recordEvent(missionId, taskId, kind, message, data = null) {
    const now = new Date().toISOString();
    const safeMsg = redactText(String(message || '')).slice(0, 1200);
    const safeData = data ? redactDeep(data) : null;
    if (this.db) {
      const info = this.db.run(
        `INSERT INTO mission_events(mission_id,task_id,kind,message,data,created_at) VALUES(?,?,?,?,?,?)`,
        missionId,
        taskId || null,
        String(kind || 'info').slice(0, 64),
        safeMsg,
        safeData ? JSON.stringify(safeData) : null,
        now,
      );
      return {
        id: Number(info?.lastInsertRowid || 0),
        missionId,
        taskId: taskId || null,
        kind,
        message: safeMsg,
        data: safeData,
        createdAt: now,
      };
    }
    const list = this.memEvents.get(missionId) || [];
    const ev = { id: list.length + 1, missionId, taskId: taskId || null, kind, message: safeMsg, data: safeData, createdAt: now };
    list.push(ev);
    this.memEvents.set(missionId, list);
    return ev;
  }

  getEvents(missionId, limit = 150) {
    const lim = Math.max(1, Math.min(500, Number(limit) || 150));
    if (this.db) {
      // Newest `lim` events in chronological order. (Was: the OLDEST `lim`, so long missions never showed their latest
      // blocked / needs_decision / done events to the UI.)
      return this.db.all(
        'SELECT * FROM (SELECT * FROM mission_events WHERE mission_id = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC',
        missionId,
        lim,
      ).map((r) => ({
        id: r.id,
        missionId: r.mission_id,
        taskId: r.task_id,
        kind: r.kind,
        message: r.message,
        data: safeParse(r.data, null),
        createdAt: r.created_at,
      }));
    }
    return (this.memEvents.get(missionId) || []).slice(-lim);
  }

  bumpAiCall(missionId, count = 1, { tokens = 0, durationMs = 0 } = {}) {
    const m = this.getMission(missionId);
    if (!m) return;
    const addCalls = Math.max(0, Number(count) || 0);
    const addTokens = Math.max(0, Number(tokens) || 0);
    const addMs = Math.max(0, Number(durationMs) || 0);
    const cur = m.usage || {};
    const usage = {
      ...cur,
      aiCalls: Number(cur.aiCalls || 0) + addCalls,
      tokens: Number(cur.tokens || 0) + addTokens,
      latencyMs: Number(cur.latencyMs || 0) + addMs,
      totalAiCalls: Number(cur.totalAiCalls ?? cur.aiCalls ?? 0) + addCalls,
      totalTokens: Number(cur.totalTokens ?? cur.tokens ?? 0) + addTokens,
      totalLatencyMs: Number(cur.totalLatencyMs ?? cur.latencyMs ?? 0) + addMs,
    };
    this.updateMission(missionId, { usage });
  }

  reserveAiTokens(missionId, {
    reservationId = uuid(),
    estimatedTokens = null,
    estimatedInputTokens = 0,
    requestedOutputTokens = 0,
    minOutputTokens = 1,
    jobId = null,
  } = {}) {
    const id = String(reservationId || uuid());
    const inputTokens = Math.max(0, Math.ceil(Number(estimatedInputTokens) || 0));
    const requestedOutput = Math.max(0, Math.ceil(Number(requestedOutputTokens) || 0));
    const requestedEstimate = estimatedTokens == null ? null : Math.max(0, Math.ceil(Number(estimatedTokens) || 0));

    return withImmediateTransaction(this.db, () => {
      const mission = this.getMission(missionId);
      if (!mission) return { ok: false, code: 'MISSION_NOT_FOUND', reason: 'Mission not found.' };
      const usage = mission.usage || {};
      const reservations = Array.isArray(usage.aiTokenReservations) ? usage.aiTokenReservations : [];
      const existing = reservations.find((entry) => entry?.id === id);
      if (existing) return { ok: true, reservationId: id, estimatedTokens: existing.estimatedTokens, maxOutputTokens: existing.maxOutputTokens, deduplicated: true };

      const budget = normalizeBudget(mission.budget);
      const usedTokens = Math.max(Number(usage.tokens || 0), Number(usage.totalTokens ?? usage.tokens ?? 0));
      const reservedTokens = reservations.reduce((sum, entry) => sum + Math.max(0, Number(entry?.estimatedTokens) || 0), 0);
      const remainingTokens = budget.maxTokens - usedTokens - reservedTokens;
      const reservedCalls = reservations.length;
      if (Number(usage.aiCalls || 0) + reservedCalls >= budget.maxAiCalls) {
        return {
          ok: false,
          code: 'BUDGET_AI_CALLS',
          reason: `AI call budget reached (${Number(usage.aiCalls || 0) + reservedCalls}/${budget.maxAiCalls}, including reserved calls).`,
        };
      }

      const maxOutputTokens = requestedOutput
        ? Math.min(requestedOutput, Math.max(0, remainingTokens - inputTokens))
        : 0;
      const estimate = requestedEstimate == null ? inputTokens + maxOutputTokens : requestedEstimate;
      const minimum = requestedOutput ? Math.max(1, Math.ceil(Number(minOutputTokens) || 1)) : 0;
      if (remainingTokens <= 0 || estimate > remainingTokens || (requestedOutput && maxOutputTokens < minimum)) {
        const attempted = usedTokens + reservedTokens + Math.max(estimate, inputTokens + minimum);
        return {
          ok: false,
          code: 'BUDGET_TOKENS',
          reason: `AI token budget reached (internal token-enforcement count: ${attempted}/${budget.maxTokens}; ${reservedTokens} reserved; not provider billing).`,
        };
      }

      const reservation = {
        id,
        jobId: jobId ? String(jobId) : null,
        estimatedTokens: estimate,
        estimatedInputTokens: inputTokens,
        maxOutputTokens,
        createdAt: new Date().toISOString(),
      };
      const nextReservations = [...reservations, reservation];
      this.updateMission(missionId, {
        usage: {
          ...usage,
          aiTokenReservations: nextReservations,
          reservedTokens: nextReservations.reduce((sum, entry) => sum + Math.max(0, Number(entry.estimatedTokens) || 0), 0),
        },
      });
      return {
        ok: true,
        reservationId: id,
        estimatedTokens: estimate,
        maxOutputTokens,
        remainingTokens: remainingTokens - estimate,
      };
    });
  }

  settleAiTokens(missionId, reservationId, { providerTokens = null, usageSource = 'unknown' } = {}) {
    return withImmediateTransaction(this.db, () => {
      const mission = this.getMission(missionId);
      if (!mission) return { ok: false, code: 'MISSION_NOT_FOUND' };
      const usage = mission.usage || {};
      const reservations = Array.isArray(usage.aiTokenReservations) ? usage.aiTokenReservations : [];
      const reservation = reservations.find((entry) => entry?.id === String(reservationId || ''));
      if (!reservation) return { ok: false, code: 'TOKEN_RESERVATION_NOT_FOUND' };

      const measured = providerTokens != null && Number.isFinite(Number(providerTokens)) && Number(providerTokens) >= 0
        && usageSource !== 'unknown';
      const consumedTokens = measured
        ? Math.ceil(Number(providerTokens))
        : Math.max(0, Number(reservation.estimatedTokens) || 0);
      const remaining = reservations.filter((entry) => entry?.id !== reservation.id);
      const previousTotal = Math.max(Number(usage.tokens || 0), Number(usage.totalTokens ?? usage.tokens ?? 0));
      const jobTokenUsage = { ...(usage.jobTokenUsage || {}) };
      if (reservation.jobId) {
        jobTokenUsage[reservation.jobId] = Number(jobTokenUsage[reservation.jobId] || 0) + consumedTokens;
        const ids = Object.keys(jobTokenUsage);
        for (const oldId of ids.slice(0, Math.max(0, ids.length - 100))) delete jobTokenUsage[oldId];
      }
      const nextTotal = previousTotal + consumedTokens;
      const budget = normalizeBudget(mission.budget);
      const nextUsage = {
        ...usage,
        aiCalls: Number(usage.aiCalls || 0) + 1,
        totalAiCalls: Number(usage.totalAiCalls ?? usage.aiCalls ?? 0) + 1,
        tokens: Number(usage.tokens || 0) + consumedTokens,
        totalTokens: nextTotal,
        providerTokens: Number(usage.providerTokens || 0) + (measured ? consumedTokens : 0),
        estimatedTokens: Number(usage.estimatedTokens || 0) + (measured ? 0 : consumedTokens),
        aiTokenReservations: remaining,
        reservedTokens: remaining.reduce((sum, entry) => sum + Math.max(0, Number(entry?.estimatedTokens) || 0), 0),
        accountedRequestIds: [...(Array.isArray(usage.accountedRequestIds) ? usage.accountedRequestIds : []), reservation.id].slice(-200),
        ...(reservation.jobId ? {
          accountedJobIds: [...new Set([...(Array.isArray(usage.accountedJobIds) ? usage.accountedJobIds : []), reservation.jobId])].slice(-100),
        } : {}),
        ...(reservation.jobId ? { jobTokenUsage } : {}),
        ...(nextTotal > budget.maxTokens ? {
          budgetOverrun: {
            limit: budget.maxTokens,
            observedTokens: nextTotal,
            source: measured ? 'provider' : 'estimate',
            at: new Date().toISOString(),
          },
        } : {}),
      };
      this.updateMission(missionId, { usage: nextUsage });
      return {
        ok: true,
        consumedTokens,
        usageSource: measured ? 'provider' : 'estimate',
        overrun: nextTotal > budget.maxTokens,
        totalTokens: nextTotal,
      };
    });
  }

  releaseAiTokens(missionId, reservationId, { accountCall = false } = {}) {
    return withImmediateTransaction(this.db, () => {
      const mission = this.getMission(missionId);
      if (!mission) return { ok: false, code: 'MISSION_NOT_FOUND' };
      const usage = mission.usage || {};
      const reservations = Array.isArray(usage.aiTokenReservations) ? usage.aiTokenReservations : [];
      const reservation = reservations.find((entry) => entry?.id === String(reservationId || ''));
      if (!reservation) return { ok: false, code: 'TOKEN_RESERVATION_NOT_FOUND' };
      const remaining = reservations.filter((entry) => entry?.id !== String(reservationId || ''));
      const nextUsage = {
        ...usage,
        aiTokenReservations: remaining,
        reservedTokens: remaining.reduce((sum, entry) => sum + Math.max(0, Number(entry?.estimatedTokens) || 0), 0),
      };
      if (accountCall) {
        nextUsage.aiCalls = Number(usage.aiCalls || 0) + 1;
        nextUsage.totalAiCalls = Number(usage.totalAiCalls ?? usage.aiCalls ?? 0) + 1;
        nextUsage.accountedRequestIds = [...(Array.isArray(usage.accountedRequestIds) ? usage.accountedRequestIds : []), reservation.id].slice(-200);
        if (reservation.jobId) {
          nextUsage.accountedJobIds = [...new Set([...(Array.isArray(usage.accountedJobIds) ? usage.accountedJobIds : []), reservation.jobId])].slice(-100);
        }
      }
      this.updateMission(missionId, {
        usage: nextUsage,
      });
      return { ok: true };
    });
  }

  settleOutstandingAiReservationsAsEstimate(missionId) {
    return withImmediateTransaction(this.db, () => {
      const mission = this.getMission(missionId);
      if (!mission) return { ok: false, code: 'MISSION_NOT_FOUND' };
      const usage = mission.usage || {};
      const reservations = Array.isArray(usage.aiTokenReservations) ? usage.aiTokenReservations : [];
      if (!reservations.length) return { ok: true, settled: 0 };

      const estimate = reservations.reduce((sum, entry) => sum + Math.max(0, Number(entry?.estimatedTokens) || 0), 0);
      const previousTotal = Math.max(Number(usage.tokens || 0), Number(usage.totalTokens ?? usage.tokens ?? 0));
      const nextTotal = previousTotal + estimate;
      const jobTokenUsage = { ...(usage.jobTokenUsage || {}) };
      const jobIds = [];
      for (const reservation of reservations) {
        if (!reservation?.jobId) continue;
        const jobId = String(reservation.jobId);
        jobIds.push(jobId);
        jobTokenUsage[jobId] = Number(jobTokenUsage[jobId] || 0) + Math.max(0, Number(reservation.estimatedTokens) || 0);
      }
      const ids = Object.keys(jobTokenUsage);
      for (const oldId of ids.slice(0, Math.max(0, ids.length - 100))) delete jobTokenUsage[oldId];
      const budget = normalizeBudget(mission.budget);
      const nextUsage = {
        ...usage,
        aiCalls: Number(usage.aiCalls || 0) + reservations.length,
        totalAiCalls: Number(usage.totalAiCalls ?? usage.aiCalls ?? 0) + reservations.length,
        tokens: Number(usage.tokens || 0) + estimate,
        totalTokens: nextTotal,
        estimatedTokens: Number(usage.estimatedTokens || 0) + estimate,
        aiTokenReservations: [],
        reservedTokens: 0,
        accountedRequestIds: [
          ...(Array.isArray(usage.accountedRequestIds) ? usage.accountedRequestIds : []),
          ...reservations.map((entry) => String(entry.id)),
        ].slice(-200),
        ...(jobIds.length ? {
          accountedJobIds: [...new Set([...(Array.isArray(usage.accountedJobIds) ? usage.accountedJobIds : []), ...jobIds])].slice(-100),
          jobTokenUsage,
        } : {}),
        ...(nextTotal > budget.maxTokens ? {
          budgetOverrun: {
            limit: budget.maxTokens,
            observedTokens: nextTotal,
            source: 'estimate',
            at: new Date().toISOString(),
          },
        } : {}),
      };
      this.updateMission(missionId, { usage: nextUsage });
      return { ok: true, settled: reservations.length, consumedTokens: estimate, totalTokens: nextTotal };
    });
  }

  /**
   * Reconcile real job-level AI usage (calls/tokens/latency) into mission usage
   * so agent/test/pipeline calls are never omitted from budget enforcement.
   */
  recordJobAiUsage(missionId, { aiCalls = 0, tokens = 0, durationMs = 0, jobId = null } = {}) {
    const m = this.getMission(missionId);
    if (!m) return null;
    const cur = m.usage || {};
    const seen = Array.isArray(cur.accountedJobIds) ? cur.accountedJobIds : [];
    if (jobId && seen.includes(jobId)) return cur;
    const addCalls = Math.max(0, Math.round(Number(aiCalls) || 0));
    const addTokens = Math.max(0, Math.round(Number(tokens) || 0));
    const addMs = Math.max(0, Math.round(Number(durationMs) || 0));
    if (addCalls === 0 && addTokens === 0 && addMs === 0) return cur;
    const usage = {
      ...cur,
      aiCalls: Number(cur.aiCalls || 0) + addCalls,
      tokens: Number(cur.tokens || 0) + addTokens,
      latencyMs: Number(cur.latencyMs || 0) + addMs,
      totalAiCalls: Number(cur.totalAiCalls ?? cur.aiCalls ?? 0) + addCalls,
      totalTokens: Number(cur.totalTokens ?? cur.tokens ?? 0) + addTokens,
      totalLatencyMs: Number(cur.totalLatencyMs ?? cur.latencyMs ?? 0) + addMs,
      ...(jobId ? { accountedJobIds: [...seen.slice(-99), jobId] } : {}),
    };
    this.updateMission(missionId, { usage });
    return usage;
  }

  /**
   * Startup safety recovery: move any `running` missions and `running` tasks to `paused`
   * so user can safely inspect or resume without zombie state.
   */
  recoverInterrupted() {
    let count = 0;
    const now = new Date().toISOString();
    if (this.db) {
      for (const row of this.db.all('SELECT id FROM missions')) {
        const mission = this.getMission(row.id);
        const reservations = Array.isArray(mission?.usage?.aiTokenReservations) ? mission.usage.aiTokenReservations : [];
        if (!reservations.length) continue;
        const estimate = reservations.reduce((sum, entry) => sum + Math.max(0, Number(entry?.estimatedTokens) || 0), 0);
        const usage = mission.usage || {};
        this.updateMission(mission.id, {
          usage: {
            ...usage,
            tokens: Number(usage.tokens || 0) + estimate,
            totalTokens: Math.max(Number(usage.tokens || 0), Number(usage.totalTokens ?? usage.tokens ?? 0)) + estimate,
            estimatedTokens: Number(usage.estimatedTokens || 0) + estimate,
            reservedTokens: 0,
            aiTokenReservations: [],
          },
        });
        count += 1;
      }
      const runningMissions = this.db.all("SELECT id FROM missions WHERE status = 'running'");
      for (const m of runningMissions) {
        this.db.run("UPDATE missions SET status = 'paused', updated_at = ? WHERE id = ?", now, m.id);
        this.db.run("UPDATE mission_tasks SET status = 'paused', updated_at = ? WHERE mission_id = ? AND status = 'running'", now, m.id);
        this.recordEvent(m.id, null, 'mission_paused_restart', 'Server restarted while Mission was running; safely marked paused.');
        count += 1;
      }
      const strayTasks = this.db.all("SELECT DISTINCT mission_id FROM mission_tasks WHERE status = 'running'");
      for (const row of strayTasks) {
        this.db.run("UPDATE mission_tasks SET status = 'paused', updated_at = ? WHERE mission_id = ? AND status = 'running'", now, row.mission_id);
      }
    } else {
      for (const [id, m] of this.memMissions.entries()) {
        if (m.status === 'running') {
          m.status = 'paused';
          m.updatedAt = now;
          for (const t of this.memTasks.get(id) || []) {
            if (t.status === 'running') {
              t.status = 'paused';
              t.updatedAt = now;
            }
          }
          this.recordEvent(id, null, 'mission_paused_restart', 'Server restarted while Mission was running; safely marked paused.');
          count += 1;
        }
      }
    }
    return count;
  }

  /**
   * Local-only metrics (never sent externally).
   */
  metrics(projectId = null) {
    const list = this.listMissions({ projectId: projectId && projectId !== GENERAL_PROJECT_KEY ? projectId : null, limit: 100 });
    const total = list.length;
    const completed = list.filter((m) => m.status === 'done').length;
    const failed = list.filter((m) => m.status === 'failed' || m.status === 'blocked').length;
    const aiCallsTotal = list.reduce((acc, m) => acc + Number(m.usage?.aiCalls || 0), 0);
    let retriesTotal = 0;
    let totalDurationMs = 0;
    let durationCount = 0;
    for (const m of list) {
      const tasks = this.getTasks(m.id, m.planVersion);
      retriesTotal += tasks.reduce((a, t) => a + Math.max(0, Number(t.attempts || 0) - 1), 0);
      if (m.usage?.startedAt && m.updatedAt && ['done', 'failed', 'cancelled'].includes(m.status)) {
        const d = Date.parse(m.updatedAt) - Date.parse(m.usage.startedAt);
        if (Number.isFinite(d) && d >= 0) {
          totalDurationMs += d;
          durationCount += 1;
        }
      }
    }
    return {
      totalMissions: total,
      completedMissions: completed,
      failedOrBlockedMissions: failed,
      completionRate: total ? Math.round((completed / total) * 100) : 0,
      avgAiCallsPerMission: total ? Number((aiCallsTotal / total).toFixed(1)) : 0,
      totalRetries: retriesTotal,
      avgDurationSec: durationCount ? Math.round(totalDurationMs / durationCount / 1000) : 0,
    };
  }
}

function hydrateMission(row) {
  return {
    id: row.id,
    projectId: row.project_id || GENERAL_PROJECT_KEY,
    title: row.title || '',
    goal: row.goal || '',
    brief: safeParse(row.brief, {}),
    status: row.status || 'draft',
    planVersion: Number(row.plan_version || 1),
    planHash: row.plan_hash || null,
    planSpec: safeParse(row.plan_spec, null),
    approval: safeParse(row.approval, null),
    acceptance: safeParse(row.acceptance, null),
    evidencePack: safeParse(row.evidence_pack, null),
    language: row.language || 'English',
    panelModel: safeParse(row.panel_model, null),
    budget: normalizeBudget(safeParse(row.budget, {})),
    usage: safeParse(row.usage, { aiCalls: 0, tokens: 0, latencyMs: 0, replans: 0, startedAt: null, fingerprints: [], failureIncidents: [] }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateTask(row) {
  const storageId = row.id;
  const prefix = `${row.mission_id}_v${row.plan_version}_`;
  const shortId = storageId.startsWith(prefix) ? storageId.slice(prefix.length) : storageId;
  const spec = safeParse(row.spec, {});
  return {
    storageId,
    id: shortId,
    missionId: row.mission_id,
    planVersion: Number(row.plan_version || 1),
    ord: Number(row.ord || 1),
    title: row.title || '',
    kind: spec.kind || 'code',
    spec,
    dependsOn: safeParse(row.depends_on, []),
    risk: row.risk || 'low',
    status: row.status || 'pending',
    attempts: Number(row.attempts || 0),
    jobId: row.job_id || null,
    result: safeParse(row.result, null),
    updatedAt: row.updated_at,
  };
}

function safeParse(str, fallback) {
  try { return str ? JSON.parse(str) : fallback; } catch { return fallback; }
}

export default MissionStore;
