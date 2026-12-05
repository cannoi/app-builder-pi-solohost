/** Remote access card placeholder (kept for compatibility) */
async function renderRemoteAccessCard() {}

(function () {
  function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function t(key, fallback) {
    try {
      if (window.pafI18n && typeof window.pafI18n.t === 'function') {
        const val = window.pafI18n.t(key);
        if (val && val !== key) return val;
      }
    } catch {}
    return fallback || key;
  }

  async function apiFetch(url, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (opts.body && typeof opts.body === 'string' && !headers['Content-Type']) {
      headers['Content-Type'] = 'application/json';
    }
    const r = await fetch(url, { credentials: 'same-origin', ...opts, headers });
    let j = {};
    try { j = await r.json(); } catch {}
    if (!r.ok) {
      throw Object.assign(new Error(j.error || j.message || `HTTP ${r.status}`), { status: r.status, body: j });
    }
    return j;
  }

  function flatten(src, prefix, out) {
    if (src == null) return;
    if (typeof src === 'string' || typeof src === 'number') {
      if (String(src).trim()) out.push([prefix || 'info', String(src)]);
      return;
    }
    if (Array.isArray(src)) { src.forEach((v, i) => flatten(v, prefix + ' ' + (i + 1), out)); return; }
    if (typeof src === 'object') Object.keys(src).forEach((k) => flatten(src[k], prefix ? prefix + ' · ' + k : k, out));
  }

  function renderDonate(donate) {
    const box = document.getElementById('fbDonate');
    if (!box) return;
    const rows = [];
    flatten(donate, '', rows);
    if (!rows.length) { box.hidden = true; box.innerHTML = ''; return; }
    box.hidden = false;
    box.innerHTML = '<strong>Ủng hộ tác giả</strong>' + rows.slice(0, 12).map(([k, v]) =>
      '<div class="fb-acc"><div class="fb-k">' + escapeHtml(k) + '</div><code class="fb-val">' + escapeHtml(v) + '</code></div>').join('');
  }

  function setUnread(n) {
    const badge = document.getElementById('aiBadge');
    const tabBadge = document.getElementById('fbTabBadge');
    const count = Number(n) || 0;
    if (badge) {
      badge.hidden = count <= 0;
      badge.style.display = count > 0 ? '' : 'none';
      badge.textContent = count > 9 ? '9+' : (count > 0 ? String(count) : '');
    }
    if (tabBadge) {
      tabBadge.hidden = count <= 0;
      tabBadge.style.display = count > 0 ? '' : 'none';
      tabBadge.textContent = count > 9 ? '9+' : (count > 0 ? String(count) : '');
    }
  }

  function setFabVisible(visible) {
    const fab = document.getElementById('aiFab');
    if (!fab) return;
    fab.hidden = !visible;
    fab.style.display = visible ? '' : 'none';
  }

  function playChime() {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 660;
      gain.gain.setValueAtTime(0.03, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.25);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.26);
    } catch {}
  }

  function currentLocale() {
    try {
      if (window.pafI18n && typeof window.pafI18n.getLocale === 'function') {
        return window.pafI18n.getLocale() || 'en';
      }
    } catch {}
    return 'en';
  }

  function topProjectKey() {
    const sel = document.getElementById('projectSelect');
    return (sel && sel.value) ? sel.value : '_general';
  }

  function gameContext() {
    const projectSelect = document.getElementById('projectSelect');
    const projectId = state.activeProjectKey === '_general' ? '' : state.activeProjectKey;
    const projectLabel = projectSelect?.selectedOptions?.[0]?.textContent || '';
    return {
      app: 'App Builder — Pi SoloHost',
      projectId: projectId || null,
      projectKey: state.activeProjectKey || '_general',
      projectName: projectLabel || null,
      surface: 'universal-panel',
      uiLocale: currentLocale(),
    };
  }

  function syncBuilderMission(mission) {
    if (!mission) return;
    const projectId = mission.projectId && mission.projectId !== '_general' ? mission.projectId : null;
    const topSelect = document.getElementById('projectSelect');
    if (projectId) {
      const option = topSelect ? Array.from(topSelect.options).find((opt) => opt.value === projectId) : null;
      if (option && topSelect) topSelect.value = projectId;
    }
    try {
      window.dispatchEvent(new CustomEvent('paf-panel-mission', {
        detail: {
          mission,
          projectId,
          status: mission.status,
          tasks: mission.tasks || [],
        },
      }));
    } catch {}
  }

  function executeActions(actions) {
    (actions || []).forEach((a) => {
      if (!a || a.ok === false) return;
      const name = a.action || a.name;
      const value = a.value || (a.args && a.args.value) || '';
      if (name === 'open_tab') switchTab(value || 'chat');
      if (name === 'show_lan') document.getElementById('s-conn')?.click();
      if (name === 'pause_hint') document.getElementById('s-pause')?.click();
    });
  }

  const aiChat = document.getElementById('aiChat');
  const aiInput = document.getElementById('aiInput');
  const panelProjectSelect = document.getElementById('panelProjectSelect');
  const panelProjectSync = document.getElementById('panelProjectSync');
  const panelModelSelect = document.getElementById('panelModelSelect');
  const panelModelState = document.getElementById('panelModelState');
  const panelFallbackToggle = document.getElementById('panelFallbackToggle');
  const panelAutonomySelect = document.getElementById('panelAutonomySelect');
  const panelModelHint = document.getElementById('panelModelHint');
  const panelWorkspaceBanner = document.getElementById('panelWorkspaceBanner');

  const state = {
    activeProjectKey: '_general',
    isResponding: false,
    activeTab: 'chat',
    workspaces: [],
    currentWorkspace: null,
    activeMission: null,
    dismissedMissionId: null,
    lastMissionStatus: null,
    missionActionPending: false,
    missionActionMissionId: null,
    missionNotice: '',
    missionNoticeMissionId: null,
    metrics: null,
    profile: null,
    selectedFiles: [],
    lastIntake: null,
    intakeAnswers: {},
    pollTimer: null,
    draftTimer: null,
    modelsCatalog: [],
  };

  function appendMsg(role, html, opts = {}) {
    if (!aiChat) return null;
    const div = document.createElement('div');
    div.className = 'msg ' + (role === 'user' ? 'user' : 'ai');
    div.innerHTML = html;
    if (opts.metaLine) {
      const m = document.createElement('div');
      m.className = 'panel-msg-meta';
      m.textContent = opts.metaLine;
      div.appendChild(m);
    }
    if (opts.fallbackNotice) {
      const f = document.createElement('div');
      f.className = 'panel-fallback-note';
      f.textContent = opts.fallbackNotice;
      div.appendChild(f);
    }
    if (Array.isArray(opts.options) && opts.options.length) {
      const row = document.createElement('div');
      row.className = 'panel-options';
      opts.options.slice(0, 4).forEach((o) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'panel-opt-btn';
        b.textContent = typeof o === 'string' ? o : (o.label || o.value || '');
        b.addEventListener('click', async () => {
          const val = typeof o === 'string' ? o : (o.value || o.label || '');
          if (!val) return;
          if (val === '__START_MISSION__' && state.activeMission) {
            await runMissionAction('approve', { autoRun: true });
            switchTab('plan');
            return;
          }
          if (opts.missionBlocked && state.activeMission?.status === 'blocked') {
            await runMissionAction('next', { userAnswer: val });
            await refreshCurrentWorkspace(true);
            return;
          }
          sendAI(val);
        });
        row.appendChild(b);
      });
      div.appendChild(row);
    }
    aiChat.appendChild(div);
    aiChat.scrollTop = aiChat.scrollHeight;
    return div;
  }

  function renderChatMessages(messages) {
    if (!aiChat) return;
    aiChat.innerHTML = '';
    if (!Array.isArray(messages) || !messages.length) return;
    messages.forEach((m) => {
      const html = escapeHtml(m.content || '').replace(/\n/g, '<br>');
      const modelMeta = m.meta?.model ? `${m.meta.provider || 'AI'} · ${m.meta.model}` : '';
      appendMsg(m.role === 'user' ? 'user' : 'ai', html, {
        metaLine: modelMeta,
        fallbackNotice: m.meta?.fallbackNotice || '',
        options: Array.isArray(m.meta?.options) ? m.meta.options : [],
        missionBlocked: m.meta?.status === 'blocked',
      });
    });
  }

  function switchTab(tabName) {
    const target = tabName || 'chat';
    state.activeTab = target;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === target));
    document.querySelectorAll('.tab-pane').forEach((x) => x.classList.toggle('active', x.id === 'tab-' + target));
    if (target === 'logs') loadLogs();
    if (target === 'feedback') setUnread(0);
    if (target === 'plan') refreshCurrentWorkspace(false);
    if (target === 'memory') refreshCurrentWorkspace(false);
    scheduleDraftSave();
  }

  document.querySelectorAll('.tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => switchTab(tabBtn.dataset.tab));
  });

  function updateSyncPill() {
    if (!panelProjectSync) return;
    const topKey = topProjectKey();
    const differs = topKey && topKey !== state.activeProjectKey && !(topKey === '_general' && state.activeProjectKey === '_general');
    panelProjectSync.hidden = !differs;
    panelProjectSync.textContent = t('panel.workspace.sync', 'Sync project');
  }

  async function refreshWorkspacesList() {
    try {
      const res = await apiFetch('/api/panel/workspaces');
      state.workspaces = res.workspaces || [];
      renderProjectSelect();
      return res;
    } catch {
      renderProjectSelect();
      return null;
    }
  }

  function renderProjectSelect() {
    if (!panelProjectSelect) return;
    const byKey = new Map((state.workspaces || []).map((w) => [w.projectKey, w]));
    const domProjects = [];
    const topSel = document.getElementById('projectSelect');
    if (topSel) {
      Array.from(topSel.options).forEach((opt) => {
        if (opt.value) domProjects.push({ id: opt.value, name: opt.textContent });
      });
    }

    const keys = new Set(['_general']);
    domProjects.forEach((p) => keys.add(p.id));
    (state.workspaces || []).forEach((w) => keys.add(w.projectKey));
    keys.add(state.activeProjectKey);

    const prev = state.activeProjectKey || '_general';
    panelProjectSelect.innerHTML = '';
    let totalFabUnread = 0;

    Array.from(keys).forEach((k) => {
      const ws = byKey.get(k);
      const dom = domProjects.find((p) => p.id === k);
      let label = k === '_general'
        ? t('panel.workspace.general', 'General (New Project)')
        : (dom?.name || ws?.projectName || k);

      const b = ws?.badges || {};
      const tags = [];
      if (b.running || ws?.latestMission?.status === 'running') tags.push('●');
      if (b.needsDecision || ws?.latestMission?.status === 'blocked') tags.push('⚠');
      if (Number(b.unread || 0) > 0) {
        tags.push(`(${b.unread})`);
        if (k !== state.activeProjectKey) totalFabUnread += Number(b.unread || 0);
      }
      if (ws?.status === 'archived' || ws?.archived) tags.push('[Archived]');
      if (tags.length) label += ' ' + tags.join(' ');

      const opt = document.createElement('option');
      opt.value = k;
      opt.textContent = label;
      panelProjectSelect.appendChild(opt);
    });
    panelProjectSelect.value = prev;
    updateSyncPill();

    const planBadge = document.getElementById('planTabBadge');
    const curWs = byKey.get(state.activeProjectKey);
    if (planBadge) {
      const activeSt = state.activeMission?.status || curWs?.latestMission?.status;
      if (activeSt === 'blocked' || curWs?.badges?.needsDecision) {
        planBadge.hidden = false;
        planBadge.textContent = '!';
      } else if (activeSt === 'running') {
        planBadge.hidden = false;
        planBadge.textContent = '●';
      } else {
        planBadge.hidden = true;
        planBadge.textContent = '';
      }
    }
    if (totalFabUnread > 0) setUnread(totalFabUnread);
  }

  async function loadModelsForWorkspace() {
    if (!panelModelSelect) return;
    try {
      const data = await apiFetch('/api/panel/models?projectKey=' + encodeURIComponent(state.activeProjectKey || '_general'));
      state.modelsCatalog = data.models || [];
      const curSel = data.panel || data.workspaceSelection || {};
      const curVal = curSel.mode === 'specific' && curSel.ref
        ? `specific:${curSel.ref}`
        : (curSel.mode || 'auto');

      panelModelSelect.innerHTML = '';
      const oAuto = document.createElement('option');
      oAuto.value = 'auto';
      oAuto.textContent = t('panel.model.auto', 'Auto (Recommended)');
      panelModelSelect.appendChild(oAuto);

      const builderLabel = Array.isArray(data.builder?.selected) && data.builder.selected.length
        ? data.builder.selected[0]
        : (data.builderCurrent ? `${data.builderCurrent.provider}:${data.builderCurrent.model}` : (data.builder?.preferredProvider || ''));
      const oFollow = document.createElement('option');
      oFollow.value = 'follow_builder';
      oFollow.textContent = builderLabel
        ? `${t('panel.model.followBuilder', 'Follow Builder')} (${builderLabel})`
        : t('panel.model.followBuilder', 'Follow Builder');
      panelModelSelect.appendChild(oFollow);

      state.modelsCatalog.forEach((m) => {
        const opt = document.createElement('option');
        opt.value = `specific:${m.ref}`;
        const provLabel = m.providerName || m.providerLabel || m.provider;
        const modelLabel = m.model || m.modelId || m.ref;
        const broken = m.status === 'INVALID' || m.verified === false;
        opt.textContent = `${provLabel} · ${modelLabel}${broken ? ' (⚠)' : ''}`;
        panelModelSelect.appendChild(opt);
      });

      panelModelSelect.value = curVal;
      if (panelModelSelect.value !== curVal && state.modelsCatalog.length) {
        panelModelSelect.value = 'auto';
      }
      const onlyOne = state.modelsCatalog.length <= 1;
      if (panelModelHint) {
        panelModelHint.hidden = !onlyOne;
        panelModelHint.textContent = onlyOne ? t('panel.model.onlyOne', 'Only one model connected.') : '';
      }
      if (panelFallbackToggle) {
        panelFallbackToggle.checked = curSel.fallbackAuto !== false;
        panelFallbackToggle.disabled = onlyOne;
      }
      if (panelAutonomySelect) {
        const autoLvl = curSel.autonomyLevel || state.currentWorkspace?.autonomyLevel || 'ask';
        panelAutonomySelect.value = ['ask', 'balanced', 'auto'].includes(autoLvl) ? autoLvl : 'ask';
      }
    } catch {}
  }

  async function refreshCurrentWorkspace(markRead = true) {
    const key = state.activeProjectKey || '_general';
    try {
      const data = await apiFetch(`/api/panel/workspaces/${encodeURIComponent(key)}?markRead=${markRead ? '1' : '0'}`);
      state.currentWorkspace = data.workspace;
      state.activeMission = data.activeMission || null;
      if (state.activeMission && state.activeMission.id !== state.dismissedMissionId) {
        state.dismissedMissionId = null;
      }
      state.metrics = data.metrics || null;
      state.profile = data.profile || null;

      if (panelWorkspaceBanner) {
        if (data.workspace?.status === 'archived' || data.workspace?.archived) {
          panelWorkspaceBanner.hidden = false;
          panelWorkspaceBanner.textContent = t('panel.workspace.archived', 'Project archived/missing — history preserved read-only.');
        } else {
          panelWorkspaceBanner.hidden = true;
          panelWorkspaceBanner.textContent = '';
        }
      }

      if (markRead) {
        renderChatMessages(data.messages || []);
        if (aiInput && document.activeElement !== aiInput) {
          aiInput.value = data.workspace?.draft || '';
        }
        const savedTab = data.workspace?.uiState?.activeTab;
        if (savedTab && ['chat', 'plan', 'files', 'memory', 'feedback', 'logs'].includes(savedTab) && markRead === true) {
          state.activeTab = savedTab;
          document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === savedTab));
          document.querySelectorAll('.tab-pane').forEach((x) => x.classList.toggle('active', x.id === 'tab-' + savedTab));
        }
        if (aiChat && typeof data.workspace?.uiState?.scrollTop === 'number') {
          aiChat.scrollTop = data.workspace.uiState.scrollTop;
        }
      }

      const prevSt = state.lastMissionStatus;
      const newSt = state.activeMission?.status || null;
      if (prevSt === 'running' && (newSt === 'done' || newSt === 'blocked' || newSt === 'failed')) {
        playChime();
      }
      state.lastMissionStatus = newSt;

      syncBuilderMission(state.activeMission);
      renderPlanTab();
      renderMemoryTab();
      if (panelAutonomySelect) {
        const autoLvl = data.workspace?.autonomyLevel || 'ask';
        panelAutonomySelect.value = ['ask', 'balanced', 'auto'].includes(autoLvl) ? autoLvl : 'ask';
      }
      await loadModelsForWorkspace();
      await refreshWorkspacesList();
      manageMissionPolling();
    } catch (e) {
      console.warn('[ai-panel] workspace load', e.message);
    }
  }

  function manageMissionPolling() {
    const st = state.activeMission?.status;
    const needsPoll = st === 'running' || st === 'queued' || missionDiagnosisPending(state.activeMission);
    if (needsPoll && !state.pollTimer) {
      state.pollTimer = setInterval(() => {
        refreshCurrentWorkspace(false);
      }, 2500);
    } else if (!needsPoll && state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function scheduleDraftSave() {
    clearTimeout(state.draftTimer);
    state.draftTimer = setTimeout(() => {
      const key = state.activeProjectKey || '_general';
      apiFetch(`/api/panel/workspaces/${encodeURIComponent(key)}/draft`, {
        method: 'PUT',
        body: JSON.stringify({
          draft: aiInput ? aiInput.value : '',
          uiState: { activeTab: state.activeTab, scrollTop: aiChat ? aiChat.scrollTop : 0 },
        }),
      }).catch(() => {});
    }, 350);
  }

  if (aiInput) aiInput.addEventListener('input', scheduleDraftSave);
  if (aiChat) aiChat.addEventListener('scroll', scheduleDraftSave);

  panelProjectSelect?.addEventListener('change', async () => {
    state.activeProjectKey = panelProjectSelect.value || '_general';
    state.lastMissionStatus = null;
    apiFetch('/api/panel/settings', {
      method: 'PUT',
      body: JSON.stringify({ activeProjectKey: state.activeProjectKey }),
    }).catch(() => {});
    await refreshCurrentWorkspace(true);
  });

  panelProjectSync?.addEventListener('click', async () => {
    state.activeProjectKey = topProjectKey();
    state.lastMissionStatus = null;
    apiFetch('/api/panel/settings', {
      method: 'PUT',
      body: JSON.stringify({ activeProjectKey: state.activeProjectKey }),
    }).catch(() => {});
    await refreshCurrentWorkspace(true);
  });

  async function syncToOpenBuilderProject({ persist = true, targetKey = null } = {}) {
    const resolvedKey = targetKey !== null ? (targetKey || '_general') : topProjectKey();
    if (!resolvedKey || resolvedKey === state.activeProjectKey) {
      updateSyncPill();
      return false;
    }
    state.activeProjectKey = resolvedKey;
    state.lastMissionStatus = null;
    if (persist) {
      apiFetch('/api/panel/settings', {
        method: 'PUT',
        body: JSON.stringify({ activeProjectKey: state.activeProjectKey }),
      }).catch(() => {});
    }
    await refreshCurrentWorkspace(true);
    return true;
  }

  document.getElementById('projectSelect')?.addEventListener('change', () => {
    const ov = document.getElementById('aiOverlay');
    const isClosed = !ov || ov.hidden;
    const nextKey = topProjectKey();
    if (isClosed || state.activeProjectKey === '_general') {
      syncToOpenBuilderProject({ persist: true, targetKey: nextKey });
    } else {
      updateSyncPill();
      refreshWorkspacesList();
    }
  });

  window.addEventListener('paf-builder-project-changed', (event) => {
    const pid = event?.detail?.projectId || '_general';
    const ov = document.getElementById('aiOverlay');
    const isClosed = !ov || ov.hidden;
    if (isClosed || (pid !== '_general' && state.activeProjectKey === '_general')) {
      syncToOpenBuilderProject({ persist: true, targetKey: pid });
    } else {
      updateSyncPill();
      refreshWorkspacesList();
    }
  });

  async function saveModelChoice() {
    if (!panelModelSelect) return;
    const val = panelModelSelect.value || 'auto';
    let mode = val;
    let ref = '';
    if (val.startsWith('specific:')) {
      mode = 'specific';
      ref = val.slice('specific:'.length);
    }
    if (panelModelState) panelModelState.textContent = '…';
    try {
      const res = await apiFetch(`/api/panel/workspaces/${encodeURIComponent(state.activeProjectKey)}/model`, {
        method: 'PUT',
        body: JSON.stringify({
          mode,
          ref,
          fallbackAuto: panelFallbackToggle ? panelFallbackToggle.checked : true,
          probe: mode === 'specific',
        }),
      });
      if (panelModelState) {
        if (mode === 'specific' && res.probe) {
          panelModelState.textContent = res.probe.ok ? '✓' : '⚠';
          panelModelState.title = res.probe.ok ? t('panel.model.probeOk', 'Model ready') : (res.probe.error || t('panel.model.probeFail', 'Probe failed'));
        } else {
          panelModelState.textContent = '✓';
        }
      }
    } catch (err) {
      if (panelModelState) {
        panelModelState.textContent = '⚠';
        panelModelState.title = err.message;
      }
    }
  }

  async function saveAutonomyChoice() {
    if (!panelAutonomySelect) return;
    const autonomyLevel = panelAutonomySelect.value || 'ask';
    try {
      const res = await apiFetch(`/api/panel/workspaces/${encodeURIComponent(state.activeProjectKey)}/autonomy`, {
        method: 'PUT',
        body: JSON.stringify({ autonomyLevel }),
      });
      if (res?.workspace) state.currentWorkspace = res.workspace;
    } catch {}
  }

  panelModelSelect?.addEventListener('change', saveModelChoice);
  panelFallbackToggle?.addEventListener('change', saveModelChoice);
  panelAutonomySelect?.addEventListener('change', saveAutonomyChoice);

  // ---------------- Plan / Mission UI ----------------
  function friendlyMissionStatus(status) {
    return t('panel.plan.status.' + status, status);
  }
  function friendlyTaskStatus(status) {
    return t('panel.plan.task.' + status, status);
  }

  function missionDiagnosisPending(mission) {
    const events = Array.isArray(mission?.events) ? mission.events : [];
    let pauseIndex = -1;
    let diagnosisIndex = -1;
    events.forEach((event, index) => {
      if (event.kind === 'mission_error_paused') pauseIndex = index;
      if (event.kind === 'mission_error_diagnosed') diagnosisIndex = index;
    });
    if (pauseIndex < 0 || pauseIndex <= diagnosisIndex) return false;
    const pauseAt = Date.parse(events[pauseIndex].createdAt || '');
    return Number.isFinite(pauseAt) && Date.now() - pauseAt < 5 * 60 * 1000;
  }

  function renderPlanTab() {
    const emptyEl = document.getElementById('planEmpty');
    const headEl = document.getElementById('planHeader');
    const decisionEl = document.getElementById('planDecisionCard');
    const riskEl = document.getElementById('planRiskBanner');
    const actEl = document.getElementById('planActions');
    const editRow = document.getElementById('planEditRow');
    const tasksEl = document.getElementById('planTasks');
    const techEl = document.getElementById('planTechDetails');
    const metricsEl = document.getElementById('planMetrics');
    const eventsEl = document.getElementById('planEvents');
    const m = state.activeMission && state.activeMission.id !== state.dismissedMissionId
      ? state.activeMission
      : null;

    if (!m) {
      if (emptyEl) emptyEl.hidden = false;
      if (headEl) headEl.hidden = true;
      if (decisionEl) { decisionEl.hidden = true; decisionEl.innerHTML = ''; }
      if (riskEl) riskEl.hidden = true;
      if (actEl) actEl.hidden = true;
      if (editRow) editRow.hidden = true;
      if (tasksEl) tasksEl.innerHTML = '';
      if (techEl) techEl.hidden = true;
      if (eventsEl) eventsEl.innerHTML = '';
      return;
    }

    if (emptyEl) emptyEl.hidden = true;
    const tasks = m.tasks || [];
    const diagnosisPending = missionDiagnosisPending(m);
    const doneTasks = tasks.filter((tk) => tk.status === 'passed' || tk.status === 'skipped').length;
    const pct = Number(m.progressPercent || 0);
    const stepsWord = t('panel.files.stepsCount', 'steps');
    const blockedTask = tasks.find((tk) => tk.status === 'blocked');
    const retryLimit = Number(m.budget?.maxAttemptsPerTask ?? 2);
    const replanLimit = Number(m.budget?.maxReplans ?? 3);
    const taskLimit = Number(m.budget?.maxTasks ?? 12);
    const noRecoveryCapacity = Boolean(blockedTask)
      && Number(blockedTask.attempts || 0) >= retryLimit
      && Number(m.usage?.replans || 0) >= replanLimit
      && tasks.length >= taskLimit;

    if (headEl) {
      headEl.hidden = false;
      headEl.innerHTML = `
        <div class="plan-task-top">
          <strong>${escapeHtml(m.title)}</strong>
          <span class="plan-task-status ${escapeHtml(m.status)}">${escapeHtml(friendlyMissionStatus(m.status))} · ${pct}%</span>
        </div>
        <div class="plan-task-meta">${doneTasks}/${tasks.length} ${escapeHtml(stepsWord)}</div>
        <div class="plan-progress-bar"><div class="plan-progress-fill" style="width:${pct}%"></div></div>
      `;
    }

    const nextHighRisk = tasks.find((tk) => tk.risk === 'high' && ['ready', 'pending', 'blocked'].includes(tk.status));
    const needsRiskConfirm = m.status === 'blocked' && Boolean(nextHighRisk) && !noRecoveryCapacity;
    const blockerEvent = [...(m.events || [])].reverse().find((ev) => ev.kind === 'needs_decision' || ev.kind === 'budget_blocked');
    const decisionEv = blockerEvent?.kind === 'needs_decision' && !noRecoveryCapacity ? blockerEvent : null;
    const budgetEv = blockerEvent?.kind === 'budget_blocked'
      ? blockerEvent
      : (noRecoveryCapacity ? { message: 'Task attempts, replans, and alternative-task capacity are exhausted.' } : null);
    if (riskEl) {
      riskEl.hidden = !needsRiskConfirm;
      if (needsRiskConfirm) {
        riskEl.innerHTML = `
          <div><strong>⚠ ${escapeHtml(t('panel.plan.confirmRisk', 'Confirm High-Risk Step'))}:</strong> ${escapeHtml(nextHighRisk.title)}</div>
          <div style="margin-top:6px"><button type="button" id="planConfirmRiskBtn" class="panel-danger-btn">${escapeHtml(t('panel.plan.confirmRisk', 'Confirm High-Risk Step'))}</button></div>
        `;
        document.getElementById('planConfirmRiskBtn')?.addEventListener('click', () => runMissionAction('next', { confirmHighRisk: true }));
      }
    }

    if (decisionEl) {
      if (m.status === 'blocked' && !needsRiskConfirm) {
        decisionEl.hidden = false;
        if (decisionEv) {
          const qText = decisionEv.data?.question || decisionEv.message || '';
          const qOpts = Array.isArray(decisionEv.data?.options) ? decisionEv.data.options : [];
          decisionEl.innerHTML = `
            <div><strong>⚠ ${escapeHtml(t('panel.plan.decisionTitle', 'Your decision is needed'))}</strong></div>
            ${qText ? `<div style="margin-top:4px">${escapeHtml(qText)}</div>` : ''}
            ${qOpts.length ? `<div class="panel-options">${qOpts.slice(0, 4).map((o) => `<button type="button" class="panel-opt-btn" data-dopt="${escapeHtml(o)}">${escapeHtml(o)}</button>`).join('')}</div>` : ''}
            <div class="plan-decision-row">
              <input type="text" id="planDecisionInput" placeholder="${escapeHtml(t('panel.plan.decisionPlaceholder', 'Type your answer…'))}">
              <button type="button" id="planDecisionSendBtn" class="panel-primary-btn">${escapeHtml(t('panel.plan.sendAnswer', 'Send & Continue'))}</button>
            </div>
          `;
          decisionEl.querySelectorAll('[data-dopt]').forEach((b) => {
            b.addEventListener('click', () => runMissionAction('next', { userAnswer: b.getAttribute('data-dopt') }));
          });
          document.getElementById('planDecisionSendBtn')?.addEventListener('click', () => {
            const ans = (document.getElementById('planDecisionInput')?.value || '').trim();
            if (ans) runMissionAction('next', { userAnswer: ans });
          });
        } else {
          const reason = budgetEv?.message || [...(m.events || [])].reverse().find((ev) => ev.message)?.message || '';
          decisionEl.innerHTML = `
            <div><strong>⚠ ${escapeHtml(t('panel.plan.pausedTitle', 'Plan paused'))}</strong></div>
            ${reason ? `<div style="margin-top:4px">${escapeHtml(reason)}</div>` : ''}
            ${budgetEv ? `<div style="margin-top:4px">${escapeHtml(t('panel.plan.budgetHint', 'No answer can bypass this safety limit. Revise the plan or increase its budget.'))}</div>` : ''}
          `;
        }
      } else {
        decisionEl.hidden = true;
        decisionEl.innerHTML = '';
      }
    }

    if (actEl) {
      actEl.hidden = false;
      const actionPending = (state.missionActionPending && state.missionActionMissionId === m.id) || diagnosisPending;
      const btns = [];
      if (m.status === 'awaiting_approval' || m.status === 'draft') {
        btns.push(`<button type="button" class="primary" data-mact="approveAuto">${escapeHtml(t('panel.plan.approveAuto', 'Start Auto Run'))}</button>`);
        btns.push(`<button type="button" data-mact="approve">${escapeHtml(t('panel.plan.approve', 'Approve'))}</button>`);
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (m.status === 'approved') {
        btns.push(`<button type="button" class="primary" data-mact="next">${escapeHtml(t('panel.plan.runNext', 'Run Next Step'))}</button>`);
        btns.push(`<button type="button" data-mact="resume">${escapeHtml(t('panel.plan.approveAuto', 'Start Auto Run'))}</button>`);
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (m.status === 'blocked') {
        if (!decisionEv && !needsRiskConfirm) {
          btns.push(`<button type="button" data-mact="newPlan">${escapeHtml(t('panel.plan.newPlanBtn', '+ New Plan'))}</button>`);
        }
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (m.status === 'running') {
        btns.push(`<button type="button" data-mact="pause">${escapeHtml(t('panel.plan.pause', 'Pause'))}</button>`);
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (m.status === 'paused') {
        btns.push(`<button type="button" class="primary" data-mact="resume">${escapeHtml(t('panel.plan.resume', 'Resume'))}</button>`);
        btns.push(`<button type="button" data-mact="next">${escapeHtml(t('panel.plan.runNext', 'Run Next Step'))}</button>`);
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (['done', 'cancelled', 'failed'].includes(m.status)) {
        btns.push(`<button type="button" class="primary" data-mact="newPlan">${escapeHtml(t('panel.plan.newPlanBtn', '+ New Plan'))}</button>`);
      }
      const notice = diagnosisPending
        ? t('panel.plan.errorDiagnosing', 'AI Panel detected an error and is diagnosing it before continuing.')
        : state.missionNoticeMissionId === m.id ? state.missionNotice : '';
      actEl.innerHTML = `${notice ? `<div class="plan-action-notice" role="status" aria-live="polite">${escapeHtml(notice)}</div>` : ''}${btns.join('')}`;
      actEl.querySelectorAll('[data-mact]').forEach((btn) => {
        btn.disabled = actionPending;
        btn.addEventListener('click', () => {
          const act = btn.getAttribute('data-mact');
          if (act === 'newPlan') {
            state.dismissedMissionId = m.id;
            renderPlanTab();
            return;
          }
          if (act === 'approveAuto') runMissionAction('approve', { autoRun: true });
          else if (act === 'approve') runMissionAction('approve', { autoRun: false });
          else runMissionAction(act);
        });
      });
      decisionEl?.querySelectorAll('button, input').forEach((control) => { control.disabled = actionPending; });
      riskEl?.querySelectorAll('button').forEach((control) => { control.disabled = actionPending; });
    }

    if (editRow) {
      editRow.hidden = ['running', 'done', 'cancelled'].includes(m.status);
    }

    if (tasksEl) {
      tasksEl.innerHTML = tasks.map((tk, i) => {
        const sub = (tk.displayGoal || tk.spec?.displayGoal || '').trim();
        const showSub = sub && sub !== tk.title;
        const diffs = Array.isArray(tk.result?.fileDiffs) && tk.result.fileDiffs.length
          ? tk.result.fileDiffs
          : (Array.isArray(tk.result?.filesChanged) ? tk.result.filesChanged.map((p) => ({ path: p, action: 'modified', addedLines: 0, removedLines: 0 })) : []);
        const diffHtml = diffs.length
          ? `<div class="plan-task-diffs">${diffs.slice(0, 6).map((d) => {
              const add = Number(d?.addedLines || 0);
              const del = Number(d?.removedLines || 0);
              const icon = d?.action === 'added' ? '✨' : (d?.action === 'deleted' ? '🗑' : '📄');
              const counts = (add || del)
                ? `${add ? `<span class="plan-diff-add">+${add}</span>` : ''}${del ? `<span class="plan-diff-del">-${del}</span>` : ''}`
                : '';
              return `<span class="plan-diff-chip">${icon} ${escapeHtml(d?.path || '')}${counts ? ` ${counts}` : ''}</span>`;
            }).join('')}${diffs.length > 6 ? `<span class="plan-diff-chip">+${diffs.length - 6}</span>` : ''}</div>`
          : '';
        const orch = tk.result?.orchestrator;
        const orchBadge = orch && orch.totalCount
          ? `<span class="plan-orch-meta">⚙ ${Number(orch.doneCount || 0)}/${Number(orch.totalCount)}</span>`
          : '';
        return `
          <div class="plan-task">
            <div class="plan-task-top">
              <span><strong>${i + 1}.</strong> ${escapeHtml(tk.title)}</span>
              <span class="plan-task-badges">${orchBadge}<span class="plan-task-status ${escapeHtml(tk.status)}">${escapeHtml(friendlyTaskStatus(tk.status))}${tk.risk === 'high' ? ' ⚠' : ''}</span></span>
            </div>
            ${showSub ? `<div class="plan-task-meta">${escapeHtml(sub)}</div>` : ''}
            ${tk.result?.summary ? `<div class="plan-task-meta" style="color:#d1d5db">${escapeHtml(tk.result.summary)}</div>` : ''}
            ${diffHtml}
          </div>
        `;
      }).join('');
    }

    if (techEl) {
      techEl.hidden = false;
    }
    if (metricsEl && state.metrics) {
      metricsEl.hidden = false;
      metricsEl.innerHTML = `v${m.planVersion || 1} · AI calls ${m.usage?.aiCalls || 0}/${m.budget?.maxAiCalls || 40} · Replans ${m.usage?.replans || 0}/${m.budget?.maxReplans || 3}<br>Workspace: ${state.metrics.totalMissions} · Completed: ${state.metrics.completedMissions} (${state.metrics.completionRate}%) · Avg AI: ${state.metrics.avgAiCallsPerMission} · Avg: ${state.metrics.avgDurationSec}s`;
    }

    if (eventsEl) {
      const evs = (m.events || []).slice(-12).reverse();
      eventsEl.innerHTML = evs.length
        ? evs.map((ev) => {
          const guidance = ev.kind === 'mission_error_diagnosed' ? String(ev.data?.builderHint || '') : '';
          return `<div class="plan-event-row"><strong>${escapeHtml(ev.kind)}</strong> · ${escapeHtml(ev.message)}${guidance ? `<div class="plan-event-guidance"><strong>AI Builder:</strong> ${escapeHtml(guidance)}</div>` : ''}</div>`;
        }).join('')
        : '';
    }
  }

  document.getElementById('planOpenFilesBtn')?.addEventListener('click', () => { try { document.getElementById('panelFileDrop')?.focus(); } catch {} });

  document.getElementById('planQuickCreateBtn')?.addEventListener('click', async () => {
    const inp = document.getElementById('planQuickInput');
    const statusEl = document.getElementById('planQuickStatus');
    const btn = document.getElementById('planQuickCreateBtn');
    const goal = (inp?.value || '').trim();
    if (!goal) {
      if (statusEl) statusEl.textContent = t('panel.files.needInput', 'Add files or paste your idea first.');
      return;
    }
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = t('panel.plan.creating', 'Creating plan…');
    try {
      const created = await apiFetch('/api/panel/missions', {
        method: 'POST',
        body: JSON.stringify({
          projectKey: state.activeProjectKey,
          goal,
          uiLocale: currentLocale(),
        }),
      });
      if (inp) inp.value = '';
      if (statusEl) statusEl.textContent = '';
      state.dismissedMissionId = null;
      state.activeMission = created.mission;
      await refreshCurrentWorkspace(false);
    } catch (err) {
      if (statusEl) statusEl.textContent = err.message || 'Failed to create plan';
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  async function runMissionAction(action, bodyExtra = {}) {
    const m = state.activeMission;
    if (!m || state.missionActionPending) return;
    const projectKey = state.activeProjectKey;
    state.missionActionPending = true;
    state.missionActionMissionId = m.id;
    state.missionNoticeMissionId = m.id;
    state.missionNotice = action === 'next'
      ? t('panel.plan.runningNext', 'Starting the next step…')
      : action === 'resume' || bodyExtra.autoRun
        ? t('panel.plan.runningMission', 'Mission is running; progress will update automatically.')
        : t('panel.plan.actionInProgress', 'Updating Mission…');
    if (action === 'next' || action === 'resume' || bodyExtra.autoRun) {
      state.activeMission = { ...m, status: 'running' };
      syncBuilderMission(state.activeMission);
      manageMissionPolling();
    }
    renderPlanTab();
    try {
      let out = null;
      for (let attempt = 0; attempt < 15; attempt += 1) {
        out = await apiFetch(`/api/panel/missions/${encodeURIComponent(m.id)}/${action}`, {
          method: 'POST',
          body: JSON.stringify({ projectKey, ...bodyExtra }),
        });
        if (!out.waiting) break;

        state.missionNotice = `${t('panel.plan.waitingForBuilder', 'Builder is busy; waiting to run this step…')} (${attempt + 1}/15)`;
        const latest = await apiFetch(`/api/panel/missions/${encodeURIComponent(m.id)}?projectKey=${encodeURIComponent(projectKey)}`);
        if (latest.mission) {
          state.activeMission = latest.mission;
          syncBuilderMission(latest.mission);
        }
        renderPlanTab();
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      if (out?.waiting) throw new Error(t('panel.plan.busyTimeout', 'Builder stayed busy for 30 seconds. The Mission is saved; try again when the current job finishes.'));
      if (out.mission) {
        state.activeMission = out.mission;
        syncBuilderMission(out.mission);
      }
      state.missionNotice = state.activeMission?.status === 'running'
        ? t('panel.plan.runningMission', 'Mission is running; progress will update automatically.')
        : '';
      await refreshCurrentWorkspace(false);
    } catch (err) {
      if (err.status === 409 && err.body?.needsConfirmation) {
        state.activeMission = err.body.mission || state.activeMission;
        syncBuilderMission(state.activeMission);
        await refreshCurrentWorkspace(false);
      } else {
        state.missionNotice = err.message || t('panel.plan.actionFailed', 'Could not update Mission status.');
        appendMsg('ai', escapeHtml(err.message));
      }
    } finally {
      state.missionActionPending = false;
      state.missionActionMissionId = null;
      renderPlanTab();
    }
  }

  document.getElementById('planEditBtn')?.addEventListener('click', async () => {
    const inp = document.getElementById('planEditInput');
    const text = (inp?.value || '').trim();
    if (!text || !state.activeMission) return;
    inp.value = '';
    try {
      await apiFetch(`/api/panel/missions/${encodeURIComponent(state.activeMission.id)}/edit`, {
        method: 'POST',
        body: JSON.stringify({ projectKey: state.activeProjectKey, chatInstruction: text }),
      });
      await refreshCurrentWorkspace(false);
    } catch (err) {
      appendMsg('ai', escapeHtml(err.message));
    }
  });

  // ---------------- Files / Intake UI ----------------
  const fileDrop = document.getElementById('panelFileDrop');
  const fileInput = document.getElementById('panelFileInput');
  const fileListEl = document.getElementById('panelFileList');

  function renderSelectedFiles() {
    if (!fileListEl) return;
    fileListEl.innerHTML = state.selectedFiles.map((f, idx) =>
      `<span class="intake-chip">${escapeHtml(f.name)} (${Math.max(1, Math.round(f.size / 1024))}KB) <button type="button" data-rm="${idx}" style="margin-left:4px;background:none;color:#fca5a5">×</button></span>`
    ).join('');
    fileListEl.querySelectorAll('[data-rm]').forEach((b) => {
      b.addEventListener('click', () => {
        state.selectedFiles.splice(Number(b.dataset.rm), 1);
        renderSelectedFiles();
      });
    });
  }

  function addPickedFiles(fileList) {
    const incoming = Array.from(fileList || []);
    for (const f of incoming) {
      if (state.selectedFiles.length >= 8) break;
      state.selectedFiles.push(f);
    }
    renderSelectedFiles();
  }

  if (fileDrop && fileInput) {
    fileDrop.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', () => addPickedFiles(fileInput.files));
    fileDrop.addEventListener('dragover', (e) => { e.preventDefault(); fileDrop.classList.add('drag'); });
    fileDrop.addEventListener('dragleave', () => fileDrop.classList.remove('drag'));
    fileDrop.addEventListener('drop', (e) => {
      e.preventDefault();
      fileDrop.classList.remove('drag');
      addPickedFiles(e.dataTransfer?.files);
    });
  }

  async function runIntakeAnalysis(answers = null) {
    const statusEl = document.getElementById('panelIntakeStatus');
    const outEl = document.getElementById('panelIntakeOutput');
    const analyzeBtn = document.getElementById('panelAnalyzeIntakeBtn');
    const pasteEl = document.getElementById('panelPasteText');
    const text = (pasteEl?.value || '').trim();
    if (!text && !state.selectedFiles.length) {
      if (statusEl) statusEl.textContent = t('panel.files.needInput', 'Add files or paste your idea first.');
      return;
    }
    if (analyzeBtn) analyzeBtn.disabled = true;
    if (statusEl) statusEl.textContent = t('panel.files.analyzing', 'Reading & creating clear summary…');
    try {
      const form = new FormData();
      form.append('projectKey', state.activeProjectKey);
      form.append('text', text);
      form.append('uiLocale', currentLocale());
      if (answers && Object.keys(answers).length) form.append('answers', JSON.stringify(answers));
      for (const file of state.selectedFiles) form.append('files', file, file.name);
      const res = await apiFetch('/api/panel/intake', {
        method: 'POST',
        body: form,
      });
      state.lastIntake = res.intake;
      if (!answers) state.intakeAnswers = {};
      if (statusEl) {
        statusEl.textContent = res.intake?.warnings?.length
          ? res.intake.warnings.join(' · ')
          : t('panel.files.ready', 'Summary & options ready below.');
      }
      renderIntakeOutput();
    } catch (err) {
      if (statusEl) statusEl.textContent = err.message || t('panel.files.analysisFailed', 'Could not analyze the upload. Please try again.');
      if (outEl) outEl.innerHTML = '';
    } finally {
      if (analyzeBtn) analyzeBtn.disabled = false;
    }
  }

  document.getElementById('panelAnalyzeIntakeBtn')?.addEventListener('click', () => runIntakeAnalysis(null));

  function renderIntakeOutput() {
    const outEl = document.getElementById('panelIntakeOutput');
    const statusEl = document.getElementById('panelIntakeStatus');
    const rec = state.lastIntake;
    if (!outEl || !rec) return;
    const b = rec.brief || {};
    const qList = Array.isArray(rec.clarifyingQuestions) && rec.clarifyingQuestions.length
      ? rec.clarifyingQuestions
      : (Array.isArray(rec.questions) ? rec.questions : []);
    const questions = qList.length ? `
      <div style="margin-top:8px">
        <div class="fb-label">${escapeHtml(t('panel.files.clarifyTitle', 'Quick questions to make the plan better'))}</div>
        ${qList.map((q) => `
          <div style="margin-top:6px">
            <div><strong>?</strong> ${escapeHtml(q.question)}</div>
            <div class="panel-options">
              ${(q.options || []).map((opt) => {
                const selected = state.intakeAnswers[q.id] === opt ? ' selected' : '';
                return `<button type="button" class="panel-opt-btn${selected}" data-iq="${escapeHtml(q.id)}" data-iv="${escapeHtml(opt)}">${escapeHtml(opt)}</button>`;
              }).join('')}
            </div>
          </div>
        `).join('')}
        ${Object.keys(state.intakeAnswers || {}).length
          ? `<div style="margin-top:8px"><button type="button" id="intakeReanalyzeBtn" class="ws-btn">${escapeHtml(t('panel.files.reanalyzeWithAnswers', 'Update summary with my answers'))}</button></div>`
          : ''}
      </div>
    ` : '';

    const stepsWord = t('panel.files.stepsCount', 'steps');
    const proposals = (rec.proposals || []).map((p, idx) => {
      const pTitle = p.title || p.name || `Option ${idx + 1}`;
      const pScope = Array.isArray(p.scope) && p.scope.length ? p.scope : (Array.isArray(p.stepsPreview) ? p.stepsPreview : []);
      const est = p.estimateTasks ? `~${p.estimateTasks} ${stepsWord}` : '';
      return `
        <div class="proposal-card${p.recommended ? ' recommended' : ''}">
          <strong>${escapeHtml(pTitle)}${p.recommended ? `<span class="proposal-badge">${escapeHtml(t('panel.files.recommended', 'Recommended'))}</span>` : ''}</strong>
          <div>${escapeHtml(p.summary || '')}</div>
          ${pScope.length ? `<div class="plan-task-meta">${escapeHtml(pScope.join(' · '))}${est ? ` · ${escapeHtml(est)}` : ''}</div>` : (est ? `<div class="plan-task-meta">${escapeHtml(est)}</div>` : '')}
          <div style="margin-top:6px">
            <button type="button" class="panel-primary-btn" data-mk-mission="${idx}">${escapeHtml(t('panel.files.createMission', 'Create Mission Plan'))}</button>
          </div>
        </div>
      `;
    }).join('');

    outEl.innerHTML = `
      <div class="brief-card">
        <strong>${escapeHtml(t('panel.files.briefTitle', 'Summary of Your Request'))}</strong>
        <label class="fb-label">${escapeHtml(t('panel.files.goalLabel', 'Main Goal'))}</label>
        <input id="intakeBriefGoal" type="text" value="${escapeHtml(b.goal || '')}" style="width:100%;padding:6px;border-radius:6px;background:#120f22;color:#fff;border:1px solid #334">
        ${Array.isArray(b.mustHave) && b.mustHave.length ? `<div class="plan-task-meta" style="margin-top:6px"><strong>${escapeHtml(t('panel.files.mustHaveLabel', 'Key features'))}:</strong> ${escapeHtml(b.mustHave.join('; '))}</div>` : ''}
        <div style="margin-top:6px">
          <button type="button" id="intakeConfirmBriefBtn" class="ws-btn">${escapeHtml(t('panel.files.confirmBrief', 'Confirm Brief'))}${rec.briefConfirmed ? ' ✓' : ''}</button>
        </div>
        ${questions}
      </div>
      ${proposals}
    `;

    outEl.querySelectorAll('[data-iq][data-iv]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const qid = btn.getAttribute('data-iq');
        const val = btn.getAttribute('data-iv');
        if (qid) state.intakeAnswers[qid] = val;
        renderIntakeOutput();
      });
    });

    document.getElementById('intakeReanalyzeBtn')?.addEventListener('click', () => {
      runIntakeAnalysis(state.intakeAnswers);
    });

    document.getElementById('intakeConfirmBriefBtn')?.addEventListener('click', async () => {
      const btn = document.getElementById('intakeConfirmBriefBtn');
      const nextGoal = (document.getElementById('intakeBriefGoal')?.value || b.goal || '').trim();
      if (btn) btn.disabled = true;
      try {
        const res = await apiFetch(`/api/panel/intake/${encodeURIComponent(rec.id)}/confirm`, {
          method: 'POST',
          body: JSON.stringify({ brief: { ...b, goal: nextGoal } }),
        });
        state.lastIntake = res.intake;
        renderIntakeOutput();
      } catch (err) {
        if (statusEl) statusEl.textContent = err.message;
      } finally {
        if (btn) btn.disabled = false;
      }
    });

    outEl.querySelectorAll('[data-mk-mission]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.getAttribute('data-mk-mission'));
        const prop = (rec.proposals || [])[idx];
        const editedGoal = (document.getElementById('intakeBriefGoal')?.value || rec.brief?.goal || '').trim();
        btn.disabled = true;
        if (statusEl) statusEl.textContent = t('panel.plan.creating', 'Creating plan…');
        try {
          const created = await apiFetch('/api/panel/missions', {
            method: 'POST',
            body: JSON.stringify({
              projectKey: state.activeProjectKey,
              intakeId: rec.id,
              brief: { ...(rec.brief || {}), goal: editedGoal },
              proposal: prop,
              goal: editedGoal || prop?.summary,
              uiLocale: currentLocale(),
            }),
          });
          state.dismissedMissionId = null;
          state.activeMission = created.mission;
          if (statusEl) statusEl.textContent = '';
          switchTab('plan');
          await refreshCurrentWorkspace(false);
        } catch (err) {
          if (statusEl) statusEl.textContent = err.message;
        } finally {
          btn.disabled = false;
        }
      });
    });
  }

  // ---------------- Memory Tab ----------------
  function renderMemoryTab() {
    const profBox = document.getElementById('memoryProfileBox');
    const digBox = document.getElementById('memoryDigestBox');
    const sumBox = document.getElementById('memorySummaryBox');
    const ws = state.currentWorkspace;
    const p = state.profile || {};

    if (profBox) {
      const lvl = p.techLevel === 'technical' ? 'technical' : 'simple';
      profBox.innerHTML = `
        <select id="memTechSelect" class="panel-select">
          <option value="simple" ${lvl === 'simple' ? 'selected' : ''}>${escapeHtml(t('panel.memory.simple', 'Simple (Recommended for everyone)'))}</option>
          <option value="technical" ${lvl === 'technical' ? 'selected' : ''}>${escapeHtml(t('panel.memory.technical', 'Detailed (Technical mode)'))}</option>
        </select>
      `;
      document.getElementById('memTechSelect')?.addEventListener('change', (e) => {
        apiFetch('/api/panel/settings', {
          method: 'PUT',
          body: JSON.stringify({ techLevel: e.target.value, language: currentLocale() }),
        }).catch(() => {});
      });
    }

    if (digBox) {
      const d = ws?.digest || ws?.projectDigest;
      digBox.textContent = d?.summary
        ? `${d.summary}\nUpdated: ${d.updatedAt || '-'}`
        : (state.activeProjectKey === '_general' ? 'General workspace (not bound to a specific project yet).' : 'Digest will refresh when inspecting project files.');
    }

    if (sumBox) {
      const parts = [];
      if (ws?.rollingSummary) parts.push(ws.rollingSummary);
      if (state.metrics) {
        parts.push(`Missions: ${state.metrics.totalMissions} · Done: ${state.metrics.completedMissions} (${state.metrics.completionRate}%) · Avg AI: ${state.metrics.avgAiCallsPerMission}`);
      }
      sumBox.textContent = parts.join('\n\n') || 'No compressed summary yet.';
    }
  }

  const memClearBtn = document.getElementById('memoryClearBtn');
  const memClearConfirm = document.getElementById('memoryClearConfirm');
  memClearBtn?.addEventListener('click', () => {
    if (memClearConfirm) memClearConfirm.hidden = false;
  });
  document.getElementById('memoryClearNo')?.addEventListener('click', () => {
    if (memClearConfirm) memClearConfirm.hidden = true;
  });
  document.getElementById('memoryClearYes')?.addEventListener('click', async () => {
    if (memClearConfirm) memClearConfirm.hidden = true;
    await apiFetch(`/api/panel/workspaces/${encodeURIComponent(state.activeProjectKey)}/clear`, {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    });
    await refreshCurrentWorkspace(true);
  });

  // ---------------- Unified AI Chat ----------------
  const ai = window.UniversalAI.create({
    button: document.getElementById('aiFab'),
    onOpen() {
      const ov = document.getElementById('aiOverlay');
      if (ov) ov.hidden = false;
      setFabVisible(false);
      try { renderRemoteAccessCard(); } catch (e) { console.warn(e); }
      refreshStatus();
      const openKey = topProjectKey();
      if (openKey && openKey !== '_general' && openKey !== state.activeProjectKey) {
        syncToOpenBuilderProject({ persist: true, targetKey: openKey });
      } else {
        refreshCurrentWorkspace(true);
      }
    },
    onActions: executeActions,
  });

  function closeAIPanel() {
    const ov = document.getElementById('aiOverlay');
    if (ov) ov.hidden = true;
    setFabVisible(true);
  }
  document.getElementById('aiClose')?.addEventListener('click', closeAIPanel);
  document.getElementById('aiOverlay')?.addEventListener('click', (e) => {
    if (e.target.id === 'aiOverlay') closeAIPanel();
  });

  async function refreshStatus() {
    const bar = document.getElementById('aiStatusBar');
    const dot = document.getElementById('aiStatusDot');
    try {
      const j = await ai.status();
      const configured = !!(j.configured || j.settings?.hasKey || j.settings?.builderLinked);
      const provider = j.provider || j.settings?.provider || '';
      const label = provider && provider !== 'none' ? provider : 'Builder AI';
      if (bar) {
        bar.textContent = configured
          ? ('AI ready · ' + label)
          : 'AI unavailable · configure provider in ⚙ Settings';
      }
      if (dot) { dot.classList.toggle('on', configured); dot.classList.toggle('off', !configured); }
    } catch (e) {
      if (bar) bar.textContent = 'AI unavailable';
    }
  }


  function setPanelResponding(busy) {
    state.isResponding = !!busy;
    const sendBtn = document.getElementById('aiSend');
    if (sendBtn) {
      sendBtn.disabled = !!busy;
      sendBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
    }
    if (aiInput) aiInput.disabled = !!busy;
  }

  async function sendAI(overrideText, extraOpts = {}) {
    if (state.isResponding) return;
    const raw = typeof overrideText === 'string' ? overrideText : (aiInput?.value || '');
    const text = raw.trim();
    if (!text) return;
    if (typeof overrideText !== 'string' && aiInput) {
      aiInput.value = '';
      scheduleDraftSave();
    }
    appendMsg('user', escapeHtml(text));
    const loading = appendMsg('ai', '…');
    setPanelResponding(true);
    try {
      const out = await ai.chat(text, gameContext(), {
        projectKey: state.activeProjectKey,
        uiLocale: currentLocale(),
        makePlan: Boolean(extraOpts.makePlan),
      });
      loading?.remove();
      executeActions(out.actions);
      const local = out.source === 'local' || out.configured === false;
      const metaLine = [out.provider, out.model].filter(Boolean).join(' · ');
      appendMsg('ai', escapeHtml(out.reply || 'Không có phản hồi').replace(/\n/g, '<br>') +
        (local ? '<div style="opacity:.55;font-size:.75rem">Local guide</div>' : ''), {
        metaLine,
        fallbackNotice: out.fallbackNotice || '',
        options: Array.isArray(out.options) ? out.options : [],
      });
      if (out.mission) {
        state.dismissedMissionId = null;
        state.activeMission = out.mission;
        syncBuilderMission(out.mission);
        renderPlanTab();
      }
      refreshWorkspacesList();
    } catch (e) {
      loading?.remove();
      const tip = /ACCESS_PASSWORD|401/.test(String(e.message || ''))
        ? '<div style="opacity:.7;font-size:.75rem;margin-top:4px">Open /login.html if Builder access password is enabled.</div>'
        : '<div style="opacity:.7;font-size:.75rem;margin-top:4px">Check top ⚙ Builder Settings for AI configuration.</div>';
      appendMsg('ai', escapeHtml(e.message || 'AI connection failed') + tip);
    } finally {
      setPanelResponding(false);
    }
  }

  // ---------------- New-app hand-off (single create flow) ----------------
  // Builder chat in the "New app" state never starts a build directly. The request is handed to the AI Panel, which
  // discusses it with the user, proposes a plan, and only dispatches work to AI Builder after the user approves.
  async function openPanelForNewApp() {
    const ov = document.getElementById('aiOverlay');
    if (!ov || ov.hidden) {
      document.getElementById('aiFab')?.click();
      for (let i = 0; i < 20 && (!document.getElementById('aiOverlay') || document.getElementById('aiOverlay').hidden); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (state.activeProjectKey !== '_general') {
      try { await syncToOpenBuilderProject({ persist: true, targetKey: '_general' }); } catch { /* keep going */ }
      state.activeProjectKey = '_general';
    }
  }

  window.pafPanelHandoff = async function pafPanelHandoff({ message = '', files = [] } = {}) {
    const text = String(message || '').trim();
    try {
      await openPanelForNewApp();
      if (files && files.length) {
        // Files / ZIP / long text: let the Panel read and summarise them first (Brief + questions + proposals).
        state.selectedFiles = [];
        addPickedFiles(files);
        const pasteEl = document.getElementById('panelPasteText');
        if (pasteEl) pasteEl.value = text;
        switchTab('files');
        await runIntakeAnalysis(null);
        return { ok: true, route: 'panel-intake' };
      }
      if (!text) return { ok: false };
      switchTab('chat');
      const looksLikeRequest = !/[?？]\s*$/.test(text) && text.length >= 12;
      await sendAI(text, { makePlan: looksLikeRequest });
      return { ok: true, route: looksLikeRequest ? 'panel-plan' : 'panel-chat' };
    } catch (err) {
      console.warn('pafPanelHandoff failed', err);
      return { ok: false, error: String(err?.message || err) };
    }
  };

  document.getElementById('aiSend')?.addEventListener('click', () => sendAI());
  document.getElementById('aiPlanBtn')?.addEventListener('click', () => {
    const text = (aiInput?.value || '').trim();
    if (text) {
      sendAI(undefined, { makePlan: true });
    } else {
      switchTab('plan');
      document.getElementById('planQuickInput')?.focus();
    }
  });
  aiInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (state.isResponding) return;
      sendAI();
    }
  });

  window.addEventListener('paf-locale', () => {
    renderProjectSelect();
    loadModelsForWorkspace();
    renderPlanTab();
    renderMemoryTab();
    renderIntakeOutput();
  });

  // ---------------- Unified Logs Tab ----------------
  async function loadLogs() {
    const view = document.getElementById('logsView') || document.getElementById('logOut');
    if (!view) return;
    view.textContent = 'Loading unified Builder log…';
    try {
      const pid = state.activeProjectKey !== '_general' ? state.activeProjectKey : window.__pafProjectId;
      const qs = pid ? `?projectId=${encodeURIComponent(pid)}&limit=120` : '?limit=120';
      const [uni, global] = await Promise.all([
        fetch('/api/activity/unified' + qs).then((r) => r.json()).catch(() => ({ entries: [] })),
        fetch('/api/activity/global' + qs).then((r) => r.json()).catch(() => ({ jobs: [], activity: [] })),
      ]);
      const rows = [];
      const seenMsg = new Set();
      const push = (row) => {
        const key = `${row.level}|${String(row.msg).slice(0, 240)}`;
        if (seenMsg.has(key)) return;
        seenMsg.add(key);
        rows.push(row);
      };
      for (const e of (uni.entries || [])) push({ ts: e.ts || '', level: e.level || 'task', msg: e.msg || '' });
      for (const ev of (state.activeMission?.events || [])) {
        push({ ts: ev.createdAt || '', level: 'mission', msg: `${ev.kind}: ${ev.message}` });
      }
      const uniText = rows.map((r) => r.msg).join('\n');
      for (const j of (global.jobs || [])) {
        if (j.id && uniText.includes(j.id)) continue;
        const label = `${j.type || 'job'} · ${j.status || ''} · ${j.stage || ''}`;
        if (uniText.includes(label)) continue;
        push({
          ts: j.updated_at || j.created_at || '',
          level: j.error ? 'error' : 'task',
          msg: `${label}${j.error ? ' · ' + String(j.error).slice(0, 400) : ''}`,
        });
      }
      for (const a of (global.activity || [])) {
        push({ ts: a.t || a.ts || '', level: a.status === 'error' ? 'error' : 'info', msg: `${a.action || ''} · ${a.detail || ''}`.trim() });
      }
      rows.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
      view.textContent = rows.slice(-300).map((row) => `${row.ts} [${String(row.level).toUpperCase()}] ${row.msg}`).join('\n') || '(no Builder activity yet)';
    } catch (err) {
      view.textContent = 'Could not load logs: ' + (err.message || err);
    }
  }
  document.getElementById('logsRefresh')?.addEventListener('click', loadLogs);

  // ---------------- Feedback Hub (preserved intact) ----------------
  const fb = window.UniversalFeedback.create({
    onUnread: setUnread,
    onSync(sync) {
      renderDonate(sync.donate);
      renderNotices(sync.notices);
    },
  });
  function renderNotices(notices) {
    const el = document.getElementById('fbNotices');
    if (!el) return;
    el.innerHTML = (notices || []).map((n) =>
      '<div class="fb-notice"><strong>' + escapeHtml(n.title || 'Notice') + '</strong>' +
      (n.body ? '<div>' + escapeHtml(n.body) + '</div>' : '') +
      (n.id ? '<button type="button" data-mark="' + escapeHtml(n.id) + '">Đã đọc</button>' : '') +
      '</div>'
    ).join('');
    el.querySelectorAll('[data-mark]').forEach((btn) => btn.addEventListener('click', async () => {
      await fb.markRead(btn.dataset.mark);
      btn.closest('.fb-notice')?.remove();
    }));
  }
  let fbRating = 0;
  document.querySelectorAll('#fbStars button').forEach((b) => b.addEventListener('click', () => {
    fbRating = Number(b.dataset.r);
    document.querySelectorAll('#fbStars button').forEach((x) => x.classList.toggle('on', Number(x.dataset.r) <= fbRating));
  }));
  document.getElementById('fbSubmit')?.addEventListener('click', async () => {
    const status = document.getElementById('fbStatus');
    const msg = (document.getElementById('fbMessage')?.value || '').trim();
    if (!msg) { if (status) status.textContent = 'Vui lòng nhập nội dung.'; return; }
    if (status) status.textContent = 'Sending…';
    try {
      await fb.send({ type: document.getElementById('fbType')?.value, message: msg, rating: fbRating });
      if (status) status.textContent = 'Cảm ơn bạn!';
      const ta = document.getElementById('fbMessage');
      if (ta) ta.value = '';
    } catch (e) {
      if (status) status.textContent = e.message;
    }
  });

  // Boot Coordinator state cleanly on page load / F5
  (async function initPanel() {
    refreshStatus();
    fb.sync().catch((e) => {
      const st = document.getElementById('fbStatus');
      if (st) st.textContent = 'Hub: ' + e.message;
    });
    setUnread(0);
    setFabVisible(true);
    const openKey = topProjectKey();
    try {
      const s = await apiFetch('/api/panel/settings');
      if (openKey && openKey !== '_general') {
        state.activeProjectKey = openKey;
      } else if (s?.settings?.activeProjectKey) {
        state.activeProjectKey = s.settings.activeProjectKey;
      } else {
        state.activeProjectKey = openKey;
      }
    } catch {
      state.activeProjectKey = openKey;
    }
    await refreshCurrentWorkspace(true);
    if (window.pafI18n && typeof window.pafI18n.apply === 'function') {
      window.pafI18n.apply();
    }
  })();
})();
