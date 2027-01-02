/**
 * Hybrid v1.43.0 — Reusable Embedded Plan View (H5).
 *
 * Single source of truth for displaying an active Mission Plan inside the main chat stream
 * (and reusable by any legacy Plan tab without hardcoded index.html element IDs).
 *
 * Lifecycle:
 *   - Shown when mission.status is: running | paused | waiting_user | blocked
 *   - Removed when mission.status becomes: completed | cancelled (replaced by compact summary card)
 *   - Child `fix-N` (L2 micro-fix) tasks render indented directly under their parent task.
 *   - Raw logs/details stay tucked inside <details> ("Details") so everyday users see clean status.
 */

const ACTIVE_STATUSES = new Set(['running', 'paused', 'waiting_user', 'blocked']);
const TERMINAL_STATUSES = new Set(['completed', 'cancelled']);

function defaultEsc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function shouldShowEmbeddedPlanCard(mission) {
  if (!mission || !mission.status) return false;
  return ACTIVE_STATUSES.has(String(mission.status).toLowerCase());
}

export function isTerminalMission(mission) {
  if (!mission || !mission.status) return false;
  return TERMINAL_STATUSES.has(String(mission.status).toLowerCase());
}

/**
 * Parse a numbered/bulleted AI plan text into compact task rows for the embedded Plan View.
 */
export function parsePlanStepsFromText(planText = '', { fallbackTitle = 'Build app from approved plan' } = {}) {
  const lines = String(planText || '').replace(/\r/g, '').split('\n');
  const steps = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.length < 4) continue;
    const m = line.match(/^(?:[-*•]\s+|\d+[.)]\s+|step\s*\d+[:.)-]\s*|bước\s*\d+[:.)-]\s*)(.+)$/i);
    if (!m) continue;
    const title = m[1].replace(/\*\*/g, '').replace(/`/g, '').trim().slice(0, 140);
    if (title.length < 3) continue;
    steps.push({ id: `step-${steps.length + 1}`, title, status: steps.length === 0 ? 'running' : 'pending' });
    if (steps.length >= 12) break;
  }
  if (!steps.length && String(fallbackTitle || '').trim()) {
    steps.push({ id: 'step-1', title: String(fallbackTitle).trim().slice(0, 140), status: 'running' });
  }
  return steps;
}

function isMicroFixTask(task) {
  return task?.kind === 'micro_fix' || /^fix-\d+/i.test(String(task?.id || ''));
}

function statusIcon(status) {
  switch (String(status || '').toLowerCase()) {
    case 'done':
    case 'completed':
      return '✓';
    case 'running':
      return '◌';
    case 'failed':
    case 'blocked':
      return '!';
    case 'paused':
    case 'waiting_user':
      return '⏸';
    case 'skipped':
      return '↷';
    default:
      return '○';
  }
}

export function mountPlanView(container, {
  mission = null,
  onAction = null,
  t = (_k, fb) => fb,
  esc = defaultEsc,
} = {}) {
  if (!container) return null;
  if (!mission) {
    container.hidden = true;
    container.innerHTML = '';
    return null;
  }

  const tasks = Array.isArray(mission.tasks) ? mission.tasks : [];
  const doneCount = tasks.filter((x) => x?.status === 'done' || x?.status === 'completed').length;
  const microCount = tasks.filter(isMicroFixTask).length;
  const status = String(mission.status || 'pending').toLowerCase();
  const title = mission.title || mission.goal || t('plan.activeTitle', 'Active plan');
  const spec = mission.spec || {};
  const decisions = Array.isArray(spec.decisions) ? spec.decisions : (Array.isArray(mission.decisions) ? mission.decisions : []);
  const risks = Array.isArray(spec.risks) ? spec.risks : (Array.isArray(mission.risks) ? mission.risks : []);
  const acceptance = Array.isArray(spec.acceptance) ? spec.acceptance : [];
  const events = Array.isArray(mission.events) ? mission.events.slice(-8) : [];
  const quality = mission.quality || spec.quality || null;

  const taskRows = tasks.map((task) => {
    const isFix = isMicroFixTask(task);
    const label = task?.title || task?.goal || task?.id || 'Task';
    const taskStatus = String(task?.status || 'pending').toLowerCase();
    const tries = Number(task?.attempts || 0);
    const badge = isFix
      ? `<span class="pvFixTag">${esc(t('plan.microFixTag', 'micro-fix'))}</span>`
      : '';
    const retryTxt = tries > 1 ? ` <span class="pvMeta">(${tries}x)</span>` : '';
    return `<li class="pvTask is-${esc(taskStatus)}${isFix ? ' is-micro-fix' : ''}" data-task-id="${esc(task?.id || '')}">
      <span class="pvTaskIcon" aria-hidden="true">${statusIcon(taskStatus)}</span>
      <span class="pvTaskLabel">${badge}${esc(label)}${retryTxt}</span>
      <span class="pvTaskStatus">${esc(taskStatus)}</span>
    </li>`;
  }).join('');

  const metaBits = [
    `${doneCount}/${tasks.length} ${t('plan.tasksLabel', 'tasks')}`,
    microCount ? `${microCount} ${t('plan.microFixTag', 'micro-fix')}` : '',
    mission.planVersion ? `v${esc(mission.planVersion)}` : '',
    quality?.score != null ? `QA ${esc(quality.score)}/100` : '',
    mission.provider && mission.model ? `${esc(mission.provider)} · ${esc(mission.model)}` : (mission.provider ? esc(mission.provider) : ''),
  ].filter(Boolean).join(' · ');

  const isBuilderJob = mission.source === 'builder_job';
  const isBuilderPlan = mission.source === 'builder_plan';
  const isAutoOn = Boolean(mission.autoRun || mission.usage?.autoRun || mission.autonomyLevel === 'auto');
  const actions = [];
  if (status === 'waiting_user' || status === 'draft') {
    actions.push({ id: 'approve', label: t('plan.approve', 'Approve & run'), primary: true });
    actions.push({ id: 'revise', label: t('plan.revise', 'Revise plan') });
  }
  if (status === 'running' && !isBuilderJob && !isBuilderPlan) {
    actions.push({ id: 'pause', label: t('plan.pause', 'Pause') });
  }
  if (!isBuilderJob && !isBuilderPlan && (status === 'paused' || status === 'blocked')) {
    const hasBlockedTasks = tasks.some((tk) => tk?.status === 'blocked');
    const hasRunnableTasks = tasks.some((tk) => tk?.status === 'ready' || tk?.status === 'queued' || tk?.status === 'pending');
    const grantRecovery = status === 'blocked' || (hasBlockedTasks && !hasRunnableTasks);
    actions.push({ id: 'resume', label: t('plan.resume', 'Resume'), primary: true, grantRecovery });
    actions.push({ id: 'accept_partial', label: t('plan.acceptPartial', 'Accept partial') });
  }
  if (ACTIVE_STATUSES.has(status) || status === 'draft') {
    actions.push({ id: 'cancel', label: t('plan.cancel', 'Cancel'), danger: true });
  }
  const autoToggleLabel = isAutoOn
    ? t('plan.autoOn', '⚡ Auto: ON')
    : t('plan.autoOff', '⚡ Auto: OFF');
  const autoToggleTitle = isAutoOn
    ? t('plan.autoOnHint', 'Auto mode is ON — runs steps without asking. Tap to turn OFF.')
    : t('plan.autoOffHint', 'Auto mode is OFF — asks before risky steps. Tap to turn ON.');

  const detailsSections = [];
  if (spec.blueprint || mission.blueprint) {
    detailsSections.push(`<div><strong>${esc(t('plan.blueprint', 'Blueprint'))}:</strong> ${esc(typeof (spec.blueprint || mission.blueprint) === 'string' ? (spec.blueprint || mission.blueprint) : JSON.stringify(spec.blueprint || mission.blueprint))}</div>`);
  }
  if (decisions.length) {
    detailsSections.push(`<div><strong>${esc(t('plan.decisions', 'Decisions'))}:</strong> ${esc(decisions.map((d) => (typeof d === 'string' ? d : d?.summary || d?.label || '')).filter(Boolean).join('; '))}</div>`);
  }
  if (risks.length) {
    detailsSections.push(`<div><strong>${esc(t('plan.risks', 'Risks'))}:</strong> ${esc(risks.map((r) => (typeof r === 'string' ? r : r?.summary || r?.label || '')).filter(Boolean).join('; '))}</div>`);
  }
  if (acceptance.length) {
    detailsSections.push(`<div><strong>${esc(t('plan.acceptance', 'Acceptance'))}:</strong> ${esc(acceptance.map((a) => (typeof a === 'string' ? a : a?.description || a?.label || '')).filter(Boolean).join('; '))}</div>`);
  }
  if (events.length) {
    detailsSections.push(`<pre class="pvEvents">${esc(events.map((e) => `${e.kind || 'event'}: ${e.message || e.detail || ''}`).join('\n'))}</pre>`);
  }

  const showPlanTextBlock = Boolean(mission.planText && (status === 'waiting_user' || status === 'draft'));
  const planNoteHtml = mission.memoryNote ? `<div class="pvNote">${esc(mission.memoryNote)}</div>` : '';
  const planTextHtml = showPlanTextBlock
    ? `<div class="pvPlanText">${esc(mission.planText)}</div>`
    : '';

  container.hidden = false;
  container.innerHTML = `
    <article class="pvCard" role="region" aria-label="${esc(t('plan.activeTitle', 'Active plan'))}" data-mission-id="${esc(mission.id || '')}" data-mission-status="${esc(status)}" data-auto-run="${isAutoOn ? 'true' : 'false'}">
      <header class="pvHead">
        <div class="pvTitleWrap">
          <div class="pvTitle">${esc(title)}</div>
          <div class="pvMeta">${esc(metaBits)}</div>
        </div>
        <div class="pvStatusWrap">
          <button type="button" class="pvAutoToggle${isAutoOn ? ' is-on' : ''}" data-plan-action="toggle_auto" aria-pressed="${isAutoOn ? 'true' : 'false'}" title="${esc(autoToggleTitle)}">
            <span class="pvAutoDot" aria-hidden="true"></span><span>${esc(autoToggleLabel)}</span>
          </button>
          <span class="pvStatus is-${esc(status)}">${esc(status)}</span>
        </div>
      </header>
      ${planTextHtml}
      ${planNoteHtml}
      ${!showPlanTextBlock || tasks.length ? `<ul class="pvTaskList" aria-label="${esc(t('plan.tasksLabel', 'tasks'))}">
        ${taskRows || `<li class="pvEmpty">${esc(t('plan.noTasks', 'Preparing steps…'))}</li>`}
      </ul>` : ''}
      ${detailsSections.length ? `<details class="pvDetails"><summary>${esc(t('plan.details', 'Details'))}</summary><div class="pvDetailsBody">${detailsSections.join('')}</div></details>` : ''}
      ${actions.length ? `<div class="pvActions">${actions.map((a) => `<button type="button" class="pvBtn${a.primary ? ' is-primary' : ''}${a.auto ? ' is-auto' : ''}${a.danger ? ' is-danger' : ''}" data-plan-action="${esc(a.id)}">${esc(a.label)}</button>`).join('')}</div>` : ''}
    </article>
  `;

  if (typeof onAction === 'function') {
    container.querySelectorAll('[data-plan-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        onAction(btn.dataset.planAction, mission);
      });
    });
  }
  return container.querySelector('.pvCard');
}

export function renderPlanSummaryCard(mission, {
  t = (_k, fb) => fb,
  esc = defaultEsc,
} = {}) {
  const tasks = Array.isArray(mission?.tasks) ? mission.tasks : [];
  const doneCount = tasks.filter((x) => x?.status === 'done' || x?.status === 'completed').length;
  const status = String(mission?.status || 'completed').toLowerCase();
  const title = mission?.title || mission?.goal || t('plan.summaryTitle', 'Plan finished');
  const label = status === 'cancelled'
    ? t('plan.summaryCancelled', 'Cancelled')
    : t('plan.summaryCompleted', 'Completed');
  return `<div class="pvSummaryCard is-${esc(status)}" data-mission-id="${esc(mission?.id || '')}">
    <strong>${esc(label)}:</strong> ${esc(title)} <span class="pvMeta">(${doneCount}/${tasks.length})</span>
  </div>`;
}

export function computeMissionProgress(mission, { now = Date.now(), startedAt = null, lastEventAt = null } = {}) {
  const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  const tasks = Array.isArray(mission?.tasks) ? mission.tasks : [];
  const total = tasks.length;
  const doneSet = new Set(['done', 'completed', 'passed', 'skipped', 'success']);
  const runningSet = new Set(['running', 'in_progress', 'active']);
  let done = 0;
  let runningIdx = -1;
  let firstPendingIdx = -1;

  for (let i = 0; i < total; i += 1) {
    const st = String(tasks[i]?.status || tasks[i]?.state || '').toLowerCase();
    if (doneSet.has(st)) {
      done += 1;
    } else {
      if (firstPendingIdx < 0) firstPendingIdx = i;
      if (runningIdx < 0 && runningSet.has(st)) runningIdx = i;
    }
  }

  const activeIdx = runningIdx >= 0 ? runningIdx : firstPendingIdx;
  const currentIndex = total > 0 ? (activeIdx >= 0 ? activeIdx + 1 : total) : 0;
  const activeTask = activeIdx >= 0 ? tasks[activeIdx] : (total > 0 ? tasks[total - 1] : null);
  const currentTitle = activeTask ? String(activeTask.title || activeTask.goal || activeTask.label || activeTask.id || `Step ${currentIndex}`) : '';

  let pct = 0;
  if (total > 0) {
    if (done >= total) {
      pct = 100;
    } else {
      const partial = runningIdx >= 0 ? 0.35 : 0;
      pct = Math.max(1, Math.min(99, Math.round(((done + partial) / total) * 100)));
    }
  }

  const parseTs = (v) => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim()) {
      const parsed = Date.parse(v);
      return Number.isFinite(parsed) ? parsed : NaN;
    }
    return NaN;
  };

  const startMs = parseTs(startedAt ?? mission?.usage?.startedAt ?? mission?.createdAt);
  const elapsedMs = Number.isFinite(startMs) ? Math.max(0, nowMs - startMs) : 0;

  const events = Array.isArray(mission?.events) ? mission.events : [];
  const lastEv = events.length ? events[events.length - 1] : null;
  const lastMs = parseTs(lastEventAt ?? lastEv?.at ?? lastEv?.created_at ?? lastEv?.ts ?? startedAt ?? mission?.usage?.startedAt ?? mission?.createdAt);
  const silentMs = Number.isFinite(lastMs) ? Math.max(0, nowMs - lastMs) : elapsedMs;

  return {
    total,
    done,
    currentIndex,
    currentTitle,
    pct,
    elapsedMs,
    silentMs,
    isWaitingAi: silentMs >= 20_000,
  };
}

if (typeof window !== 'undefined') {
  window.computeMissionProgress = computeMissionProgress;
}

export default {
  shouldShowEmbeddedPlanCard,
  isTerminalMission,
  parsePlanStepsFromText,
  mountPlanView,
  renderPlanSummaryCard,
  computeMissionProgress,
};
