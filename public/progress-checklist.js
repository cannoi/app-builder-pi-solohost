(function initProgressChecklist(global) {
  'use strict';

  const STORAGE_ALWAYS_KEY = 'paf_always_show_details';
  const MAX_DETAIL_LINES = 200;

  const STAGE_TO_STEP_KEY = Object.freeze({
    inspect: 'reproduce_inspect',
    diagnose: 'reproduce_inspect',
    advisor: 'reproduce_inspect',
    import: 'reproduce_inspect',
    baseline: 'reproduce_inspect',
    plan: 'acceptance_criteria',
    questions: 'acceptance_criteria',
    analyze: 'acceptance_criteria',
    deterministic: 'deterministic_check',
    dare: 'deterministic_check',
    network: 'deterministic_check',
    repair: 'apply_patch',
    ai: 'apply_patch',
    patch: 'apply_patch',
    generate: 'apply_patch',
    template: 'apply_patch',
    package: 'apply_patch',
    test: 'verify_checks',
    security: 'verify_checks',
    static: 'verify_checks',
    quality_gate: 'verify_checks',
    verify: 'live_browser_qa',
    run: 'live_browser_qa',
    browser: 'live_browser_qa',
    live_browser_qa: 'live_browser_qa',
    rollback: 'finalize_or_rollback',
    done: 'finalize_or_rollback',
    failed: 'finalize_or_rollback',
  });

  function mapStageToStepKey(stage = '', activeStepKey = null) {
    const clean = String(stage || '').trim().toLowerCase();
    if (!clean) return activeStepKey || 'starting';
    if (STAGE_TO_STEP_KEY[clean]) return STAGE_TO_STEP_KEY[clean];
    for (const [k, v] of Object.entries(STAGE_TO_STEP_KEY)) {
      if (clean.includes(k)) return v;
    }
    return activeStepKey || 'starting';
  }

  function isPlanChecklistText(stage, message) {
    const raw = String(message || '').trim();
    if (!raw) return false;
    if (/^\s*\{"(compose|config|solohostFiles)"/.test(raw)) return true;
    const firstLine = raw.split('\n')[0] || '';
    if (stage === 'plan' || stage === 'ai') {
      if (/^Step-by-step\s+.+\s+Plan\s*\(Agent Orchestrator\)/i.test(firstLine)) return true;
      if (/^Kế hoạch\s+.+\s*\(Agent Orchestrator\)/i.test(firstLine)) return true;
      if (/\(Agent Orchestrator\)/i.test(firstLine) && raw.includes('\n')) return true;
    }
    const lines = raw.split('\n').filter(Boolean);
    if (lines.length >= 4 && /\(\d+\/\d+\)/.test(lines[0]) && /^[✅⚠️⏳⏭️☐◐✓✗−○]/u.test(lines[1].trim())) {
      return true;
    }
    return false;
  }

  function formatElapsed(ms) {
    const totalSec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    return `${mins}:${String(secs).padStart(2, '0')}`;
  }

  function translate(tFn, key, fallback) {
    try {
      if (typeof tFn === 'function') {
        const res = tFn(key, fallback);
        if (res && res !== key) return String(res);
      } else if (global.pafI18n && typeof global.pafI18n.t === 'function') {
        const res = global.pafI18n.t(key);
        if (res && res !== key) return String(res);
      }
    } catch {}
    return fallback || key;
  }

  function sanitizeOneLine(text, maxLen = 80) {
    const cleaned = String(text || '')
      .replace(/\s+/g, ' ')
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
      .replace(/\b[0-9a-f]{12,40}\b/gi, '')
      .trim();
    if (cleaned.length <= maxLen) return cleaned;
    return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
  }

  function resolvePhraseKey({ plan, currentAction, jobStatus }) {
    const normJob = String(jobStatus || plan?.status || '').trim().toLowerCase();
    if (normJob === 'done') return 'done';
    if (normJob === 'failed' || normJob === 'cancelled') return 'failed';
    if (currentAction?.phraseKey) return String(currentAction.phraseKey);
    if (plan?.currentAction?.phraseKey) return String(plan.currentAction.phraseKey);
    const running = Array.isArray(plan?.steps) ? plan.steps.find((s) => s.status === 'running') : null;
    if (running?.key) return String(running.key);
    return 'starting';
  }

  function shortStatusText({ plan = null, currentAction = null, jobStatus = '', t = null } = {}) {
    const phraseKey = resolvePhraseKey({ plan, currentAction, jobStatus });
    const fallbacks = {
      starting: 'Starting task…',
      reproduce_inspect: 'Reading project files & checking logs…',
      acceptance_criteria: 'Setting check criteria…',
      deterministic_check: 'Running quick setup checks…',
      apply_patch: 'Applying changes to your app…',
      verify_checks: 'Running safety & automated checks…',
      live_browser_qa: 'Running your app to verify clicks & layout…',
      finalize_or_rollback: 'Finishing up and checking results…',
      done: 'Completed',
      failed: 'Found an issue that needs attention',
    };
    const raw = translate(t, `progress.stage.${phraseKey}`, fallbacks[phraseKey] || fallbacks.starting);
    return sanitizeOneLine(raw, 80);
  }

  function readAlwaysShowDetails() {
    try {
      return global.localStorage?.getItem(STORAGE_ALWAYS_KEY) === '1';
    } catch {
      return false;
    }
  }

  function writeAlwaysShowDetails(val) {
    try {
      global.localStorage?.setItem(STORAGE_ALWAYS_KEY, val ? '1' : '0');
    } catch {}
  }

  function groupEventsByStep(events = [], steps = [], activeStepKey = null) {
    const stepKeys = new Set((steps || []).map((s) => s.key || s.id).filter(Boolean));
    const grouped = new Map();
    const list = Array.isArray(events) ? events.slice(-MAX_DETAIL_LINES) : [];
    for (const ev of list) {
      if (!ev || typeof ev !== 'object') continue;
      if (isPlanChecklistText(ev.stage, ev.message)) continue;
      const mapped = mapStageToStepKey(ev.stage, activeStepKey);
      const bucketKey = ev.stepKey && stepKeys.has(ev.stepKey)
        ? ev.stepKey
        : (stepKeys.has(mapped) ? mapped : (activeStepKey && stepKeys.has(activeStepKey) ? activeStepKey : '_general'));
      if (!grouped.has(bucketKey)) grouped.set(bucketKey, []);
      const lines = String(ev.message || ev.kind || '').split('\n').map((l) => l.trimEnd()).filter(Boolean);
      for (const line of lines) {
        grouped.get(bucketKey).push({
          ts: ev.created_at || ev.createdAt || ev.ts || '',
          stage: ev.stage || ev.kind || '',
          status: ev.status || 'info',
          text: line,
        });
      }
    }
    return grouped;
  }

  function missionToPlan(mission, t) {
    if (!mission || !Array.isArray(mission.tasks)) return null;
    const mapTaskStatus = (tk) => {
      if (tk.verificationStatus === 'VERIFIED_HTTP' || tk.result?.verificationStatus === 'VERIFIED_HTTP') return 'partial';
      const st = String(tk.status || 'pending').toLowerCase();
      if (st === 'passed' || st === 'done') return 'done';
      if (st === 'running') return 'running';
      if (st === 'failed' || st === 'blocked') return 'failed';
      if (st === 'skipped') return 'skipped';
      return 'pending';
    };
    const steps = mission.tasks.map((tk, idx) => {
      const mappedStatus = mapTaskStatus(tk);
      const errReason = mappedStatus === 'failed'
        ? sanitizeOneLine(tk.result?.summary || tk.error || '', 120)
        : '';
      return {
        id: tk.id || `task-${idx + 1}`,
        order: idx + 1,
        key: tk.key || tk.id || `task_${idx + 1}`,
        title: tk.title || `Step ${idx + 1}`,
        detail: errReason,
        status: mappedStatus,
        verificationStatus: tk.verificationStatus || tk.result?.verificationStatus || undefined,
      };
    });
    const doneCount = steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
    const partialCount = steps.filter((s) => s.status === 'partial').length;
    const running = steps.find((s) => s.status === 'running');
    const stNorm = String(mission.status || 'running').toLowerCase();
    const planStatus = stNorm === 'done' ? 'done' : (stNorm === 'failed' || stNorm === 'blocked' || stNorm === 'cancelled') ? 'failed' : (stNorm === 'running' ? 'running' : 'pending');
    return {
      id: `mission-${mission.id}`,
      kind: 'mission',
      title: mission.title || translate(t, 'panel.tab.plan', 'Plan'),
      status: planStatus,
      steps,
      totalCount: steps.length,
      doneCount,
      partialCount,
      runningStep: running?.key || null,
      activeStepKey: running?.key || null,
      currentAction: mission.currentAction || {
        stepKey: running?.key || (planStatus === 'done' ? 'finalize_or_rollback' : 'starting'),
        phraseKey: planStatus === 'done' ? 'done' : planStatus === 'failed' ? 'failed' : (running ? 'apply_patch' : 'starting'),
        startedAt: Date.parse(mission.updatedAt || mission.createdAt || '') || Date.now(),
      },
    };
  }

  function iconForStatus(status) {
    if (status === 'done') return '✓';
    if (status === 'partial') return '◐';
    if (status === 'running') return '⏳';
    if (status === 'failed') return '✗';
    if (status === 'skipped') return '−';
    return '○';
  }

  const cardStateMap = new WeakMap();
  const activeTimers = new Map();

  function stopTimerForCard(cardId) {
    const id = activeTimers.get(cardId);
    if (id) {
      clearInterval(id);
      activeTimers.delete(cardId);
    }
  }

  function renderChecklistCard({
    plan = null,
    mission = null,
    events = [],
    currentAction = null,
    jobStatus = '',
    error = '',
    screenshots = [],
    t = null,
    mode = 'builder',
    existingEl = null,
    onAction = null,
  } = {}) {
    const doc = global.document;
    if (!doc) return null;
    const resolvedPlan = plan || missionToPlan(mission, t);
    if (!resolvedPlan || !Array.isArray(resolvedPlan.steps) || !resolvedPlan.steps.length) return null;

    const cardId = String(resolvedPlan.id || 'active');
    const card = existingEl || doc.createElement('div');
    if (!existingEl) {
      card.className = mode === 'panel' ? 'orch-plan-card paf-cl-panel' : 'msg system orch-plan-card';
      card.dataset.orchId = cardId;
    }

    let cState = cardStateMap.get(card);
    if (!cState) {
      cState = {
        detailsOpen: readAlwaysShowDetails(),
        userToggled: false,
        selectedStepKey: null,
        startedAt: Number(currentAction?.startedAt || resolvedPlan.currentAction?.startedAt || Date.now()),
      };
      cardStateMap.set(card, cState);
    }
    if (!cState.userToggled) {
      cState.detailsOpen = readAlwaysShowDetails();
    }

    const effectiveAction = currentAction || resolvedPlan.currentAction || null;
    if (effectiveAction?.startedAt && !cState.startedAt) {
      cState.startedAt = Number(effectiveAction.startedAt);
    }

    const steps = resolvedPlan.steps;
    const total = Number(resolvedPlan.totalCount || steps.length);
    const doneCount = typeof resolvedPlan.doneCount === 'number'
      ? resolvedPlan.doneCount
      : steps.filter((s) => s.status === 'done' || s.status === 'skipped').length;
    const pct = total ? Math.round((doneCount / total) * 100) : 0;
    const normStatus = String(jobStatus || resolvedPlan.status || 'running').toLowerCase();
    const isActive = normStatus === 'running' || normStatus === 'queued';

    card.innerHTML = '';

    // 1. Header row (title + done/total)
    const head = doc.createElement('div');
    head.className = 'orch-plan-head';
    const titleEl = doc.createElement('div');
    titleEl.className = 'orch-plan-title';
    titleEl.textContent = resolvedPlan.title || translate(t, 'orch.title', 'Plan Checklist');
    const metaEl = doc.createElement('span');
    metaEl.className = `orch-plan-status status-${normStatus}`;
    const countLabel = typeof global.pafI18n?.tPlural === 'function'
      ? global.pafI18n.tPlural('progress.stepsPlural', total, { count: `${doneCount}/${total}` })
      : `${doneCount}/${total}`;
    metaEl.textContent = countLabel.includes(`${doneCount}/`) ? countLabel : `${doneCount}/${total}`;
    head.append(titleEl, metaEl);
    card.appendChild(head);

    // 2. Progress bar
    const bar = doc.createElement('div');
    bar.className = 'orch-progress';
    const fill = doc.createElement('div');
    fill.className = `orch-progress-fill status-${normStatus}`;
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    card.appendChild(bar);

    // 3. Checklist (title-only per step, plus 1-line error if failed or partial badge if VERIFIED_HTTP)
    const activeKey = resolvedPlan.activeStepKey || resolvedPlan.runningStep || effectiveAction?.stepKey || null;
    const groupedEvents = groupEventsByStep(events, steps, activeKey);

    const list = doc.createElement('ul');
    list.className = 'orch-plan-list';
    steps.forEach((step) => {
      const st = step.verificationStatus === 'VERIFIED_HTTP' && step.status === 'done' ? 'partial' : (step.status || 'pending');
      const li = doc.createElement('li');
      li.className = `orch-step status-${st}`;
      li.dataset.stepKey = String(step.key || step.id || '');

      const rowBtn = doc.createElement('button');
      rowBtn.type = 'button';
      rowBtn.className = 'paf-cl-step-btn';
      rowBtn.setAttribute('aria-expanded', cState.detailsOpen ? 'true' : 'false');

      const icon = doc.createElement('span');
      icon.className = 'orch-step-icon';
      icon.textContent = iconForStatus(st);

      const body = doc.createElement('div');
      body.className = 'orch-step-body';

      const main = doc.createElement('div');
      main.className = 'orch-step-title';
      main.textContent = `${step.order || ''}. ${step.title || step.key || ''}`.trim();
      body.appendChild(main);

      if (st === 'partial') {
        const pBadge = doc.createElement('div');
        pBadge.className = 'paf-cl-partial-note';
        pBadge.textContent = translate(t, 'progress.partialVerified', 'Partially verified (HTTP only)');
        body.appendChild(pBadge);
      } else if (st === 'failed' && step.detail) {
        const errOneLine = doc.createElement('div');
        errOneLine.className = 'orch-step-detail paf-cl-error-line';
        errOneLine.textContent = sanitizeOneLine(step.detail, 100);
        body.appendChild(errOneLine);
      }

      rowBtn.append(icon, body);
      rowBtn.addEventListener('click', () => {
        cState.userToggled = true;
        if (cState.selectedStepKey === step.key && cState.detailsOpen) {
          cState.detailsOpen = false;
        } else {
          cState.selectedStepKey = step.key || null;
          cState.detailsOpen = true;
        }
        renderChecklistCard({
          plan: resolvedPlan,
          mission,
          events,
          currentAction: effectiveAction,
          jobStatus,
          error,
          screenshots,
          t,
          mode,
          existingEl: card,
          onAction,
        });
      });

      li.appendChild(rowBtn);
      list.appendChild(li);
    });
    card.appendChild(list);

    // 4. Single 1-line active status bar (<= 80 chars, aria-live="polite" ONLY here) + Details toggle
    const statusText = shortStatusText({ plan: resolvedPlan, currentAction: effectiveAction, jobStatus, t });
    const statusRow = doc.createElement('button');
    statusRow.type = 'button';
    statusRow.className = `paf-cl-status-bar ${isActive ? 'is-active' : `is-${normStatus}`}`;
    statusRow.setAttribute('aria-expanded', cState.detailsOpen ? 'true' : 'false');

    const statusLeft = doc.createElement('span');
    statusLeft.className = 'paf-cl-status-main';
    statusLeft.setAttribute('aria-live', 'polite');
    if (isActive) {
      const spin = doc.createElement('span');
      spin.className = 'spinner paf-cl-spinner';
      spin.setAttribute('aria-hidden', 'true');
      statusLeft.appendChild(spin);
    }
    const textSpan = doc.createElement('span');
    textSpan.className = 'paf-cl-status-text';
    textSpan.textContent = statusText;
    statusLeft.appendChild(textSpan);

    const statusRight = doc.createElement('span');
    statusRight.className = 'paf-cl-status-meta';

    const timerSpan = doc.createElement('span');
    timerSpan.className = 'paf-cl-timer';
    const baseTime = Number(effectiveAction?.startedAt || cState.startedAt || Date.now());
    timerSpan.textContent = formatElapsed(Date.now() - baseTime);
    statusRight.appendChild(timerSpan);

    const chevron = doc.createElement('span');
    chevron.className = 'paf-cl-details-toggle';
    chevron.textContent = cState.detailsOpen
      ? translate(t, 'progress.detailsHide', 'Hide details')
      : translate(t, 'progress.detailsShow', 'Details');
    statusRight.appendChild(chevron);

    statusRow.append(statusLeft, statusRight);
    statusRow.addEventListener('click', () => {
      cState.userToggled = true;
      cState.detailsOpen = !cState.detailsOpen;
      renderChecklistCard({
        plan: resolvedPlan,
        mission,
        events,
        currentAction: effectiveAction,
        jobStatus,
        error,
        screenshots,
        t,
        mode,
        existingEl: card,
        onAction,
      });
    });
    card.appendChild(statusRow);

    // 5. Concise 1-line error + 1 action button when failed (if callback supplied)
    if (normStatus === 'failed' && error && typeof onAction === 'function') {
      const errBanner = doc.createElement('div');
      errBanner.className = 'paf-cl-fail-banner';
      const errMsg = doc.createElement('span');
      errMsg.className = 'paf-cl-fail-text';
      errMsg.textContent = sanitizeOneLine(error, 120);
      const actBtn = doc.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'paf-cl-action-btn';
      actBtn.textContent = translate(t, 'progress.actionButton', 'Fix with AI');
      actBtn.addEventListener('click', () => onAction(error));
      errBanner.append(errMsg, actBtn);
      card.appendChild(errBanner);
    }

    // 6. Collapsible Details Drawer (default CLOSED, remembers Always show details)
    const drawer = doc.createElement('div');
    drawer.className = 'paf-cl-details';
    drawer.hidden = !cState.detailsOpen;

    if (cState.detailsOpen) {
      const toolbar = doc.createElement('div');
      toolbar.className = 'paf-cl-details-toolbar';

      const alwaysLabel = doc.createElement('label');
      alwaysLabel.className = 'paf-cl-always-label';
      const alwaysCb = doc.createElement('input');
      alwaysCb.type = 'checkbox';
      alwaysCb.checked = readAlwaysShowDetails();
      alwaysCb.addEventListener('change', () => {
        writeAlwaysShowDetails(alwaysCb.checked);
      });
      const alwaysTxt = doc.createElement('span');
      alwaysTxt.textContent = translate(t, 'progress.alwaysDetails', 'Always show details');
      alwaysLabel.append(alwaysCb, alwaysTxt);

      const copyBtn = doc.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'paf-cl-copy-btn';
      copyBtn.textContent = translate(t, 'progress.copyLogs', 'Copy');

      toolbar.append(alwaysLabel, copyBtn);
      drawer.appendChild(toolbar);

      const logLines = [];
      const timeline = doc.createElement('div');
      timeline.className = 'paf-cl-log-list';

      const targetKey = cState.selectedStepKey;
      const orderedEntries = [];
      if (targetKey && groupedEvents.has(targetKey)) {
        for (const item of groupedEvents.get(targetKey)) orderedEntries.push({ stepKey: targetKey, ...item });
      } else {
        for (const [k, items] of groupedEvents.entries()) {
          for (const item of items) orderedEntries.push({ stepKey: k, ...item });
        }
      }
      const capped = orderedEntries.slice(-MAX_DETAIL_LINES);
      if (!capped.length) {
        for (const step of steps) {
          if (step.detail) capped.push({ stepKey: step.key, status: step.status, text: `${step.title}: ${step.detail}` });
        }
      }

      if (!capped.length) {
        const empty = doc.createElement('div');
        empty.className = 'paf-cl-log-empty';
        empty.textContent = translate(t, 'progress.emptyDetails', 'No event logs recorded for this step yet.');
        timeline.appendChild(empty);
      } else {
        for (const entry of capped) {
          const lineEl = doc.createElement('div');
          lineEl.className = `paf-cl-log-line status-${entry.status || 'info'}`;
          const rowText = entry.ts ? `[${String(entry.ts).slice(11, 19)}] ${entry.text}` : entry.text;
          lineEl.textContent = rowText;
          logLines.push(rowText);
          timeline.appendChild(lineEl);
        }
      }
      drawer.appendChild(timeline);

      if (Array.isArray(screenshots) && screenshots.length) {
        const shotWrap = doc.createElement('div');
        shotWrap.className = 'paf-cl-shots';
        screenshots.slice(0, 3).forEach((src, i) => {
          if (!src) return;
          const img = doc.createElement('img');
          img.src = src;
          img.alt = `Screenshot ${i + 1}`;
          img.className = 'paf-cl-shot';
          shotWrap.appendChild(img);
        });
        drawer.appendChild(shotWrap);
      }

      copyBtn.addEventListener('click', () => {
        const payload = logLines.join('\n') || `${resolvedPlan.title || 'Plan'} (${doneCount}/${total})`;
        try {
          if (global.navigator?.clipboard?.writeText) {
            global.navigator.clipboard.writeText(payload).catch(() => {});
          }
        } catch {}
        copyBtn.textContent = translate(t, 'progress.copied', 'Copied');
        setTimeout(() => {
          copyBtn.textContent = translate(t, 'progress.copyLogs', 'Copy');
        }, 1600);
      });
    }

    card.appendChild(drawer);

    // Live timer update while active
    stopTimerForCard(cardId);
    if (isActive && typeof setInterval === 'function') {
      const iv = setInterval(() => {
        if (!card.isConnected) {
          stopTimerForCard(cardId);
          return;
        }
        const tEl = card.querySelector('.paf-cl-timer');
        if (tEl) tEl.textContent = formatElapsed(Date.now() - baseTime);
      }, 1000);
      iv.unref?.();
      activeTimers.set(cardId, iv);
    }

    return card;
  }

  global.PAFProgressChecklist = {
    STAGE_TO_STEP_KEY,
    STORAGE_ALWAYS_KEY,
    MAX_DETAIL_LINES,
    mapStageToStepKey,
    isPlanChecklistText,
    formatElapsed,
    shortStatusText,
    groupEventsByStep,
    missionToPlan,
    renderChecklistCard,
    readAlwaysShowDetails,
    writeAlwaysShowDetails,
  };
})(typeof window !== 'undefined' ? window : globalThis);
