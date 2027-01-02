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


  function setBadgeEl(el, n) {
    if (!el) return;
    const count = Number(n) || 0;
    el.hidden = count <= 0;
    el.style.display = count > 0 ? '' : 'none';
    el.textContent = count > 9 ? '9+' : (count > 0 ? String(count) : '');
  }

  function setFabUnread(n) {
    setBadgeEl(document.getElementById('aiBadge'), n);
  }

  function setFeedbackUnread(n) {
    setBadgeEl(document.getElementById('fbTabBadge'), n);
  }

  // Legacy alias: only affects the AI Panel FAB badge, never the Feedback tab badge.
  function setUnread(n) {
    setFabUnread(n);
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

  function templatesPreferred() {
    try {
      if (typeof window.pafTemplatesEnabled === 'function') return Boolean(window.pafTemplatesEnabled());
      const v = localStorage.getItem('paf.templatesEnabled');
      if (v === null || v === undefined || v === '') return true;
      return v === '1' || v === 'true';
    } catch { return true; }
  }

  function gameContext() {
    const projectSelect = document.getElementById('projectSelect');
    const projectId = state.activeProjectKey === '_general' ? '' : state.activeProjectKey;
    // The empty "New app" option of the selector is a placeholder, never a project name.
    const projectLabel = state.activeProjectKey === '_general' ? '' : (projectSelect?.selectedOptions?.[0]?.textContent || '');
    return {
      app: 'App Builder — Pi SoloHost',
      projectId: projectId || null,
      projectKey: state.activeProjectKey || '_general',
      projectName: projectLabel || null,
      preferTemplate: templatesPreferred(),
      surface: 'universal-panel',
      uiLocale: currentLocale(),
    };
  }

  function syncBuilderMission(mission) {
    if (!mission) return;
    const projectId = mission.projectId && mission.projectId !== '_general' ? mission.projectId : null;
    if (state.activeProjectKey === '_general' && projectId && state.activeMission?.id === mission.id) {
      state.activeProjectKey = projectId;
      if (panelProjectSelect) {
        const pOpt = Array.from(panelProjectSelect.options).find((opt) => opt.value === projectId);
        if (pOpt) panelProjectSelect.value = projectId;
      }
      if (typeof localStorage !== 'undefined') {
        try { localStorage.setItem('paf.aiPanelProjectKey', projectId); } catch {}
      }
    }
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
  const panelChatScroll = window.PAFChatScroll?.create(aiChat) || null;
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
    globalSettings: null,
    activeMission: null,
    dismissedMissionId: null,
    lastMissionStatus: null,
    missionActionPending: false,
    missionActionMissionId: null,
    missionNotice: '',
    missionNoticeMissionId: null,
    metrics: null,
    profile: null,
    openTopics: [],
    preferences: null,
    projectMemory: null,
    projectMemoryMd: '',
    showProjectMd: false,
    memSearchResults: null,
    memSearchQuery: '',
    selectedFiles: [],
    lastIntake: null,
    intakeAnswers: {},
    pollTimer: null,
    draftTimer: null,
    modelsCatalog: [],
    chatRenderedProjectKey: null,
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
    if (opts.appliedPreferences) {
      const p = document.createElement('div');
      p.className = 'panel-prefs-note';
      p.textContent = `${t('panel.chat.prefsApplied', 'Using preferences')}: ${opts.appliedPreferences}`;
      div.appendChild(p);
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
          if (val === '__CONFIRM_NEW_APP__') {
            await sendAI(isViLocale() ? 'Tôi xác nhận. Hãy lập kế hoạch xây app theo những gì đã thống nhất.' : 'I confirm. Please plan the app based on what we agreed.', { makePlan: true, confirmNewApp: true });
            switchTab('plan');
            return;
          }
          if (val === '__CONFIRM_AND_PLAN__') {
            await sendAI(isViLocale() ? 'Tôi xác nhận. Hãy lập kế hoạch theo đúng tóm tắt trên.' : 'I confirm. Please create the plan based on the summary above.', { makePlan: true, confirmBrief: true });
            return;
          }
          if (val === '__KEEP_EDITING__') { aiInput?.focus(); return; }
          if ((val === '__START_MISSION__' || val === '__APPROVE_MISSION__') && state.activeMission) {
            await runMissionAction('approve', { autoRun: true, approvedByUser: true, planHash: state.activeMission.planHash });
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
    const stick = panelChatScroll?.isFollowingLatest() ?? true;
    aiChat.appendChild(div);
    if (opts.scroll !== false && stick) panelChatScroll?.scrollToLatest({ force: true });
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
        appliedPreferences: m.meta?.appliedPreferences || '',
        options: Array.isArray(m.meta?.options) ? m.meta.options : [],
        missionBlocked: m.meta?.status === 'blocked',
        scroll: false,
      });
    });
  }

  function switchTab(tabName) {
    const target = tabName || 'chat';
    state.activeTab = target;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x.dataset.tab === target));
    document.querySelectorAll('.tab-pane').forEach((x) => x.classList.toggle('active', x.id === 'tab-' + target));
    if (target === 'chat') requestAnimationFrame(() => {
      if (panelChatScroll?.scrollToBottom) panelChatScroll.scrollToBottom({ force: true });
      else panelChatScroll?.onReturn();
      if (aiChat) aiChat.scrollTop = aiChat.scrollHeight;
    });
    if (target === 'logs') loadLogs();
    if (target === 'feedback') setFeedbackUnread(0);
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
    setFabUnread(totalFabUnread);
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
  window.addEventListener('paf:hub-updated', () => { loadModelsForWorkspace().catch(() => {}); });

  async function refreshCurrentWorkspace(markRead = true) {
    const key = state.activeProjectKey || '_general';
    const previousFollow = state.chatRenderedProjectKey === key ? panelChatScroll?.isFollowingLatest() : undefined;
    try {
      const data = await apiFetch(`/api/panel/workspaces/${encodeURIComponent(key)}?markRead=${markRead ? '1' : '0'}`);
      state.currentWorkspace = data.workspace;
      state.globalSettings = data.globalSettings || null;
      state.activeMission = data.activeMission || null;
      if (state.activeMission && state.activeMission.id !== state.dismissedMissionId) {
        state.dismissedMissionId = null;
      }
      state.metrics = data.metrics || null;
      state.profile = data.profile || null;
      state.openTopics = Array.isArray(data.openTopics) ? data.openTopics : [];
      state.preferences = data.preferences || null;

      if (panelWorkspaceBanner) {
        if (data.workspace?.status === 'archived' || data.workspace?.archived) {
          panelWorkspaceBanner.hidden = false;
          panelWorkspaceBanner.textContent = t('panel.workspace.archived', 'Project archived/missing — history preserved read-only.');
        } else {
          panelWorkspaceBanner.hidden = true;
          panelWorkspaceBanner.textContent = '';
        }
      }

      const autonomyBanner = document.getElementById('panelAutonomyBanner');
      if (autonomyBanner) {
        const noticeRaw = data.workspace?.uiState?.autonomyMigratedNotice || data.globalSettings?.autonomyMigratedNotice || '';
        let dismissed = false;
        try { dismissed = localStorage.getItem('paf_autonomy_notice_dismissed') === '1'; } catch {}
        if (noticeRaw && !dismissed) {
          autonomyBanner.hidden = false;
          autonomyBanner.innerHTML = `<span>${escapeHtml(t('panel.autonomy.migratedNotice', noticeRaw))}</span><button type="button" id="dismissAutonomyNotice" class="ws-btn">✕</button>`;
          document.getElementById('dismissAutonomyNotice')?.addEventListener('click', () => {
            try { localStorage.setItem('paf_autonomy_notice_dismissed', '1'); } catch {}
            autonomyBanner.hidden = true;
          });
        } else {
          autonomyBanner.hidden = true;
          autonomyBanner.innerHTML = '';
        }
      }

      if (markRead) {
        const uiState = data.workspace?.uiState || {};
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
        if (aiChat) {
          const followLatest = typeof uiState.followLatest === 'boolean' ? uiState.followLatest : previousFollow;
          panelChatScroll?.restore({ scrollTop: uiState.scrollTop || 0, followLatest });
          state.chatRenderedProjectKey = key;
        }
      }

      const prevSt = state.lastMissionStatus;
      const newSt = state.activeMission?.status || null;
      if (prevSt === 'running' && (newSt === 'done' || newSt === 'blocked' || newSt === 'failed' || newSt === 'acceptance_review')) {
        playChime();
      }
      state.lastMissionStatus = newSt;

      if (state.activeTab === 'memory' || markRead) {
        apiFetch(`/api/panel/workspaces/${encodeURIComponent(key)}/project-memory`).then((pmRes) => {
          if (state.activeProjectKey !== key) return;
          state.projectMemory = pmRes.projectMemory || null;
          state.projectMemoryMd = pmRes.markdown || '';
          if (Array.isArray(pmRes.openTopics)) state.openTopics = pmRes.openTopics;
          renderMemoryTab();
        }).catch(() => {});
      }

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
    const needsPoll = st === 'running' || st === 'queued' || state.missionActionPending || missionDiagnosisPending(state.activeMission);
    if (needsPoll && !state.pollTimer) {
      // Single polling loop with an overlap guard: a slow response can never stack a second request behind it.
      state.pollTimer = setInterval(async () => {
        if (state.pollInFlight) return;
        state.pollInFlight = true;
        try { await refreshCurrentWorkspace(false); } finally { state.pollInFlight = false; }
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
          uiState: {
            activeTab: state.activeTab,
            scrollTop: aiChat ? aiChat.scrollTop : 0,
            followLatest: panelChatScroll?.isFollowingLatest() ?? true,
          },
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
    return Number.isFinite(pauseAt) && Date.now() - pauseAt < 20 * 1000;
  }

  let selfAuditLoadedAt = 0;
  async function loadSelfAuditCard(force = false) {
    const card = document.getElementById('planSelfAuditCard');
    const textEl = document.getElementById('planSelfAuditText');
    const btn = document.getElementById('planReportErrorBtn');
    if (!card || !textEl) return;
    if (!force && Date.now() - selfAuditLoadedAt < 30000) return;
    selfAuditLoadedAt = Date.now();
    try {
      const data = await apiFetch('/api/panel/self-audit');
      if (!data || data.mode === 'off') { card.hidden = true; return; }
      const rules = (data.rules && Array.isArray(data.rules.active)) ? data.rules.active.length : 0;
      const events = Number(data.totalEventsScanned || 0);
      textEl.textContent = t('panel.selfAudit.summary', 'Auto-check ({mode}): {events} events analysed, {rules} active rules.')
        .replace('{mode}', String(data.mode || 'shadow'))
        .replace('{events}', String(events))
        .replace('{rules}', String(rules));
      card.hidden = false;
    } catch {
      card.hidden = true;
    }
    if (btn && !btn.dataset.bound) {
      btn.dataset.bound = '1';
      btn.addEventListener('click', async () => {
        const original = btn.textContent;
        try {
          const mid = state.activeMission && state.activeMission.id ? `?missionId=${encodeURIComponent(state.activeMission.id)}` : '';
          const out = await apiFetch('/api/panel/report-error' + mid);
          const text = JSON.stringify(out.report || out, null, 2);
          if (navigator.clipboard && navigator.clipboard.writeText) await navigator.clipboard.writeText(text);
          else {
            const ta = document.createElement('textarea');
            ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
          }
          btn.textContent = t('panel.selfAudit.copied', 'Copied');
        } catch {
          btn.textContent = t('panel.selfAudit.failed', 'Could not create report');
        }
        setTimeout(() => { btn.textContent = original; }, 2500);
      });
    }
  }

  function renderPlanTab() {
    loadSelfAuditCard();
    const emptyEl = document.getElementById('planEmpty');
    const headEl = document.getElementById('planHeader');
    const bpEl = document.getElementById('planBlueprintCard');
    const qcEl = document.getElementById('planQualityCard');
    const decisionEl = document.getElementById('planDecisionCard');
    const riskEl = document.getElementById('planRiskBanner');
    const accEl = document.getElementById('planAcceptanceCard');
    const actEl = document.getElementById('planActions');
    const editRow = document.getElementById('planEditRow');
    const specEl = document.getElementById('planSpecCard');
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
      if (bpEl) { bpEl.hidden = true; bpEl.innerHTML = ''; }
      if (qcEl) { qcEl.hidden = true; qcEl.innerHTML = ''; }
      if (decisionEl) { decisionEl.hidden = true; decisionEl.innerHTML = ''; }
      if (riskEl) riskEl.hidden = true;
      if (accEl) { accEl.hidden = true; accEl.innerHTML = ''; }
      if (actEl) actEl.hidden = true;
      if (editRow) editRow.hidden = true;
      if (specEl) { specEl.hidden = true; specEl.innerHTML = ''; }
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

    if (bpEl) {
      const bpSummary = m.brief?.blueprintSummary;
      const presets = Array.isArray(m.brief?.suggestedPresets) ? m.brief.suggestedPresets : [];
      const curPreset = m.brief?.designPreset || bpSummary?.designPreset || 'solo-modern';
      if (bpSummary || presets.length) {
        bpEl.hidden = false;
        bpEl.innerHTML = `
          <div class="bp-title-row">
            <strong>📐 ${escapeHtml(bpSummary?.headline || t('panel.blueprint.title', 'App Blueprint'))}</strong>
            ${bpSummary?.blueprintHash ? `<span class="plan-badge">#${escapeHtml(bpSummary.blueprintHash.slice(0, 8))}</span>` : ''}
          </div>
          ${bpSummary ? `
            <div class="bp-facts">
              <div>${escapeHtml(bpSummary.whatItDoes || '')}</div>
              <div><strong>${escapeHtml(bpSummary.screensLabel || t('panel.blueprint.screens', 'Screens'))}:</strong> ${escapeHtml(bpSummary.screensSummary || '')}</div>
              <div><strong>${escapeHtml(bpSummary.dataLabel || t('panel.blueprint.data', 'Saved data'))}:</strong> ${escapeHtml(bpSummary.dataManaged || '')}</div>
              <div><strong>${escapeHtml(bpSummary.rolesLabel || t('panel.blueprint.roles', 'Roles'))}:</strong> ${escapeHtml(bpSummary.rolesSummary || '')}</div>
            </div>
          ` : ''}
          ${presets.length ? `
            <div class="bp-style-row" aria-label="${escapeHtml(t('panel.blueprint.styleLabel', '1-click style switch'))}">
              <span>🎨 ${escapeHtml(t('panel.blueprint.styleLabel', 'Style (0 AI)'))}:</span>
              ${presets.map((p) => `<button type="button" class="bp-preset-btn ${p.id === curPreset ? 'active' : ''}" data-preset="${escapeHtml(p.id)}"><span class="bp-swatch" style="background:${escapeHtml(p.primary)}"></span>${escapeHtml(p.name)}</button>`).join('')}
              <input type="color" id="bpCustomColorInput" value="${escapeHtml(m.brief?.primaryColor || presets[0]?.primary || '#4338ca')}" title="${escapeHtml(t('panel.blueprint.customColor', 'Accent color'))}" style="width:28px;height:28px;border:none;background:none;padding:0;cursor:pointer">
            </div>
          ` : ''}
          ${m.brief?.blueprint ? `
            <details class="plan-spec-details">
              <summary>${escapeHtml(t('panel.blueprint.details', 'Technical details'))}</summary>
              <pre class="memory-md-pre">${escapeHtml(JSON.stringify(m.brief.blueprint, null, 2).slice(0, 2400))}</pre>
            </details>
          ` : ''}
        `;
        bpEl.querySelectorAll('[data-preset]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const presetId = btn.getAttribute('data-preset');
            try {
              await apiFetch(`/api/panel/workspaces/${encodeURIComponent(state.activeProjectKey)}/design-preset`, {
                method: 'POST',
                body: JSON.stringify({ presetId }),
              });
              if (m.brief) m.brief.designPreset = presetId;
              renderPlanTab();
            } catch (err) {
              appendMsg('ai', escapeHtml(err.message));
            }
          });
        });
        document.getElementById('bpCustomColorInput')?.addEventListener('change', async (ev) => {
          const primaryColor = ev.target.value;
          try {
            await apiFetch(`/api/panel/workspaces/${encodeURIComponent(state.activeProjectKey)}/design-preset`, {
              method: 'POST',
              body: JSON.stringify({ presetId: curPreset, primaryColor }),
            });
            if (m.brief) m.brief.primaryColor = primaryColor;
            renderPlanTab();
          } catch (err) {
            appendMsg('ai', escapeHtml(err.message));
          }
        });
      } else {
        bpEl.hidden = true;
        bpEl.innerHTML = '';
      }
    }

    if (qcEl) {
      const qc = m.acceptance?.qualityCard || m.brief?.qualityCard || null;
      if (qc) {
        qcEl.hidden = false;
        const icon = qc.light === 'green' ? '🟢' : qc.light === 'red' ? '🔴' : '🟡';
        const thumbs = Array.isArray(qc.screenshots) ? qc.screenshots.slice(0, 3) : [];
        qcEl.innerHTML = `
          <div class="qc-head-row">
            <strong>${icon} ${escapeHtml(qc.headline || t('panel.quality.title', 'Quality Check'))}</strong>
            ${qc.score != null ? `<span class="plan-badge">${Number(qc.score)}/100</span>` : ''}
          </div>
          <div>${escapeHtml(qc.summary || '')}</div>
          ${thumbs.length ? `<div class="qc-thumbs">${thumbs.map((src) => `<span class="qc-thumb"><img src="${escapeHtml(src)}" alt="Preview screenshot"></span>`).join('')}</div>` : ''}
          ${qc.technicalDetails ? `
            <details class="plan-spec-details">
              <summary>${escapeHtml(t('panel.quality.details', 'Details'))}</summary>
              <pre class="memory-md-pre">${escapeHtml(typeof qc.technicalDetails === 'string' ? qc.technicalDetails : JSON.stringify(qc.technicalDetails, null, 2))}</pre>
            </details>
          ` : ''}
        `;
      } else {
        qcEl.hidden = true;
        qcEl.innerHTML = '';
      }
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

    if (accEl) {
      const acc = m.acceptance;
      if (acc && (m.status === 'acceptance_review' || acc.status || acc.matrix)) {
        accEl.hidden = false;
        const vNorm = String(acc.status || 'PARTIAL').toUpperCase();
        const vClass = vNorm === 'PASS' ? 'pass' : (vNorm === 'FAIL' ? 'fail' : 'partial');
        const vLabel = vNorm === 'PASS'
          ? t('panel.acceptance.pass', 'PASS')
          : vNorm === 'FAIL'
            ? t('panel.acceptance.fail', 'FAIL')
            : t('panel.acceptance.partial', 'PARTIAL');
        const showReviewBtns = ['acceptance_review', 'blocked'].includes(m.status);
        accEl.innerHTML = `
          <div class="acc-head">
            <strong>🎯 ${escapeHtml(t('panel.acceptance.title', 'Acceptance Review'))}</strong>
            <span class="acc-verdict ${vClass}">${escapeHtml(vLabel)}</span>
          </div>
          ${acc.reportText ? `<div class="acc-report">${escapeHtml(acc.reportText)}</div>` : ''}
          ${showReviewBtns ? `
            <div class="acc-actions">
              ${acc.adjustmentProposal ? `<button type="button" id="accCreateAdjBtn" class="panel-primary-btn">${escapeHtml(t('panel.acceptance.createAdjustment', 'Create Adjustment Plan'))}</button>` : ''}
              <button type="button" id="accPartialBtn" class="ws-btn">${escapeHtml(t('panel.acceptance.acceptPartial', 'Accept Partial'))}</button>
            </div>
          ` : ''}
        `;
        document.getElementById('accCreateAdjBtn')?.addEventListener('click', async () => {
          const prop = acc.adjustmentProposal;
          if (!prop?.goal) return;
          try {
            const created = await apiFetch('/api/panel/missions', {
              method: 'POST',
              body: JSON.stringify({
                projectKey: state.activeProjectKey,
                title: prop.title || m.title,
                goal: prop.goal,
                brief: { ...(m.brief || {}), adjustmentFromMissionId: m.id },
                uiLocale: currentLocale(),
              }),
            });
            if (created.mission) {
              state.dismissedMissionId = null;
              state.activeMission = created.mission;
              await refreshCurrentWorkspace(false);
            }
          } catch (err) {
            appendMsg('ai', escapeHtml(err.message));
          }
        });
        document.getElementById('accPartialBtn')?.addEventListener('click', async () => {
          try {
            const out = await apiFetch(`/api/panel/missions/${encodeURIComponent(m.id)}/accept-partial`, {
              method: 'POST',
              body: JSON.stringify({ projectKey: state.activeProjectKey }),
            });
            if (out.mission) state.activeMission = out.mission;
            await refreshCurrentWorkspace(false);
          } catch (err) {
            appendMsg('ai', escapeHtml(err.message));
          }
        });
      } else {
        accEl.hidden = true;
        accEl.innerHTML = '';
      }
    }

    if (actEl) {
      actEl.hidden = false;
      const actionPending = (state.missionActionPending && state.missionActionMissionId === m.id) || diagnosisPending;
      const btns = [];
      if (m.status === 'awaiting_approval' || m.status === 'draft') {
        btns.push(`<button type="button" class="primary" data-mact="approveAuto">${escapeHtml(t('panel.plan.approveAndStart', t('panel.plan.approveAuto', '✓ Approve & Start')))}</button>`);
        btns.push(`<button type="button" data-mact="approve">${escapeHtml(t('panel.plan.approve', 'Approve'))}</button>`);
        btns.push(`<button type="button" data-mact="focusEdit">${escapeHtml(t('panel.plan.editBtn', '✎ Edit'))}</button>`);
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (m.status === 'approved') {
        btns.push(`<button type="button" class="primary" data-mact="next">${escapeHtml(t('panel.plan.runNext', 'Run Next Step'))}</button>`);
        btns.push(`<button type="button" data-mact="resume">${escapeHtml(t('panel.plan.approveAuto', 'Start Auto Run'))}</button>`);
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (m.status === 'blocked') {
        if (!decisionEv && !needsRiskConfirm) {
          const grantsUsed = Number(m.usage?.recoveryGrants || 0);
          if (grantsUsed < 3) {
            btns.push(`<button type="button" class="primary" data-mact="resumeGrant">${escapeHtml(t('panel.plan.resume', 'Resume'))} (${grantsUsed}/3)</button>`);
          } else {
            btns.push(`<span class="plan-badge">${escapeHtml(t('panel.plan.recoveryExhausted', 'Recovery limit reached (3/3) — create a new plan'))}</span>`);
          }
          btns.push(`<button type="button" data-mact="newPlan">${escapeHtml(t('panel.plan.newPlanBtn', '+ New Plan'))}</button>`);
        }
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (m.status === 'running') {
        btns.push(`<button type="button" data-mact="pause">${escapeHtml(t('panel.plan.pause', 'Pause'))}</button>`);
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (m.status === 'paused') {
        const hasBlockedPaused = tasks.some((tk) => tk.status === 'blocked');
        const hasRunnablePaused = tasks.some((tk) => ['ready', 'queued', 'pending'].includes(tk.status));
        const resumeAction = hasBlockedPaused && !hasRunnablePaused ? 'resumeGrant' : 'resume';
        btns.push(`<button type="button" class="primary" data-mact="${resumeAction}">${escapeHtml(t('panel.plan.resume', 'Resume'))}</button>`);
        if (!hasBlockedPaused || hasRunnablePaused) {
          btns.push(`<button type="button" data-mact="next">${escapeHtml(t('panel.plan.runNext', 'Run Next Step'))}</button>`);
        }
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (m.status === 'acceptance_review') {
        btns.push(`<button type="button" data-mact="newPlan">${escapeHtml(t('panel.plan.newPlanBtn', '+ New Plan'))}</button>`);
        btns.push(`<button type="button" class="danger" data-mact="cancel">${escapeHtml(t('panel.plan.cancel', 'Stop / Cancel'))}</button>`);
      } else if (['done', 'cancelled', 'failed'].includes(m.status)) {
        btns.push(`<button type="button" class="primary" data-mact="newPlan">${escapeHtml(t('panel.plan.newPlanBtn', '+ New Plan'))}</button>`);
      }
      const notice = diagnosisPending
        ? t('panel.plan.errorDiagnosing', 'AI Panel detected an error and is diagnosing it before continuing.')
        : state.missionNoticeMissionId === m.id ? state.missionNotice : '';
      actEl.innerHTML = `${notice ? `<div class="plan-action-notice" role="status" aria-live="polite">${escapeHtml(notice)}</div>` : ''}${btns.join('')}`;
      actEl.querySelectorAll('[data-mact]').forEach((btn) => {
        const act = btn.getAttribute('data-mact');
        btn.disabled = act === 'cancel' || act === 'pause' || act === 'focusEdit' ? false : actionPending;
        btn.addEventListener('click', () => {
          if (act === 'newPlan') {
            state.dismissedMissionId = m.id;
            renderPlanTab();
            return;
          }
          if (act === 'focusEdit') {
            document.getElementById('planEditInput')?.focus();
            return;
          }
          if (act === 'approveAuto') runMissionAction('approve', { autoRun: true, approvedByUser: true, planHash: m.planHash });
          else if (act === 'approve') runMissionAction('approve', { autoRun: false, approvedByUser: true, planHash: m.planHash });
          else if (act === 'resumeGrant') runMissionAction('resume', { grantRecovery: true });
          else runMissionAction(act);
        });
      });
      decisionEl?.querySelectorAll('button, input').forEach((control) => { control.disabled = actionPending; });
      riskEl?.querySelectorAll('button').forEach((control) => { control.disabled = actionPending; });
    }

    if (editRow) {
      editRow.hidden = ['running', 'done', 'cancelled'].includes(m.status);
    }

    if (specEl) {
      const spec = m.planSpec || {};
      const bEst = m.budgetEstimate || spec.budgetEstimate || null;
      const qualityScore = spec.qualityScore ?? m.brief?.qualityScore ?? null;
      const reqs = Array.isArray(spec.requirementsMatrix) ? spec.requirementsMatrix : [];
      const replanEv = [...(m.events || [])].reverse().find((ev) => ev.kind === 'mission_replanned' || ev.kind === 'plan_edited');
      const diffData = replanEv?.data?.diff || null;
      specEl.hidden = false;
      specEl.innerHTML = `
        <div class="plan-spec-badges">
          <span class="plan-badge status-${escapeHtml(m.status)}">${escapeHtml(friendlyMissionStatus(m.status))}</span>
          <span class="plan-badge">v${Number(m.planVersion || 1)}</span>
          ${qualityScore != null ? `<span class="plan-badge">${escapeHtml(t('panel.plan.qualityLabel', 'Quality'))}: ${Number(qualityScore)}/100</span>` : ''}
          ${bEst ? `<span class="plan-badge">${escapeHtml(t('panel.plan.budgetLabel', 'Est.'))}: ~${Number(bEst.estimatedMinutes || tasks.length * 4)}m · ${escapeHtml(bEst.estimatedCostBand || 'standard')}</span>` : ''}
        </div>
        ${diffData ? `<div class="plan-diff-summary"><strong>${escapeHtml(t('panel.plan.diffTitle', 'Plan changes'))}:</strong> ${escapeHtml(JSON.stringify(diffData).slice(0, 200))}</div>` : ''}
        ${reqs.length ? `
          <details class="plan-spec-details">
            <summary>${escapeHtml(t('panel.plan.reqMatrixTitle', 'Requirements Matrix'))} (${reqs.length})</summary>
            <div class="plan-spec-body">${reqs.slice(0, 12).map((r) => `<div class="plan-req-row"><strong>[${escapeHtml(r.level || 'MUST')}] ${escapeHtml(r.id || '')}</strong> ${escapeHtml(r.requirement || r.text || '')}</div>`).join('')}</div>
          </details>
        ` : ''}
        ${spec.technicalSolution ? `
          <details class="plan-spec-details">
            <summary>${escapeHtml(t('panel.plan.techSolutionTitle', 'Technical Solution & Architecture'))}</summary>
            <div class="plan-spec-body">${escapeHtml(typeof spec.technicalSolution === 'string' ? spec.technicalSolution : (spec.technicalSolution.summary || JSON.stringify(spec.technicalSolution)))}</div>
          </details>
        ` : ''}
      `;
    }

    if (tasksEl) {
      if (window.PAFProgressChecklist && typeof window.PAFProgressChecklist.renderChecklistCard === 'function') {
        const existingPanelCard = tasksEl.querySelector('.orch-plan-card');
        if (!existingPanelCard) tasksEl.innerHTML = '';
        const card = window.PAFProgressChecklist.renderChecklistCard({
          mission: m,
          events: m.events || [],
          currentAction: m.currentAction || null,
          jobStatus: m.status,
          error: blockedTask?.result?.summary || m.error || '',
          t,
          mode: 'panel',
          existingEl: existingPanelCard,
        });
        if (card && !existingPanelCard) tasksEl.appendChild(card);
        if (headEl) headEl.hidden = true;
      } else {
        tasksEl.innerHTML = tasks.map((tk, i) => `
          <div class="plan-task">
            <div class="plan-task-top">
              <span><strong>${i + 1}.</strong> ${escapeHtml(tk.title)}</span>
              <span class="plan-task-badges"><span class="plan-task-status ${escapeHtml(tk.status)}">${escapeHtml(friendlyTaskStatus(tk.status))}</span></span>
            </div>
          </div>
        `).join('');
      }
    }

    if (techEl) {
      techEl.hidden = false;
      const sumEl = techEl.querySelector(':scope > summary');
      if (sumEl) {
        if (!sumEl.dataset.baseLabel) sumEl.dataset.baseLabel = sumEl.textContent.trim();
        const newestEv = (m.events || []).slice(-1)[0];
        if (newestEv) {
          const ts = newestEv.createdAt ? new Date(newestEv.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '';
          const msg = String(newestEv.message || newestEv.kind || '').replace(/\s+/g, ' ').trim().slice(0, 88);
          sumEl.textContent = `${sumEl.dataset.baseLabel} · ${ts ? `[${ts}] ` : ''}${msg}`;
        } else {
          sumEl.textContent = sumEl.dataset.baseLabel;
        }
      }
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
          brief: { preferTemplate: templatesPreferred() },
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
    // v1.25: no optimistic `status = 'running'`. The buttons are locked by `missionActionPending` (separate from
    // mission.status) and the status shown is whatever the server confirms; this removes the on/off "Working…" blink.
    if (action === 'next' || action === 'resume' || bodyExtra.autoRun) manageMissionPolling();
    renderPlanTab();
    try {
      let out = null;
      for (let attempt = 0; attempt < 15; attempt += 1) {
        const payload = { projectKey, ...bodyExtra };
        // P0: user-triggered approve from UI MUST send approvedByUser: true AND matching planHash
        if (action === 'approve') {
          payload.approvedByUser = true;
          if (!payload.planHash && m.planHash) payload.planHash = m.planHash;
        }
        out = await apiFetch(`/api/panel/missions/${encodeURIComponent(m.id)}/${action}`, {
          method: 'POST',
          body: JSON.stringify(payload),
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
              brief: { ...(rec.brief || {}), goal: editedGoal, preferTemplate: templatesPreferred() },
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

  // ---------------- Memory Tab (3-Layer Persistent Memory) ----------------
  function renderMemoryTab() {
    const profBox = document.getElementById('memoryProfileBox');
    const prefsBox = document.getElementById('memPrefsBox');
    const topicsBox = document.getElementById('memTopicsList');
    const searchResBox = document.getElementById('memSearchResults');
    const projBox = document.getElementById('memoryProjectBox');
    const digBox = document.getElementById('memoryDigestBox');
    const sumBox = document.getElementById('memorySummaryBox');
    const ws = state.currentWorkspace;
    const p = state.profile || {};

    if (searchResBox) {
      const matches = state.memSearchResults;
      if (Array.isArray(matches)) {
        searchResBox.hidden = false;
        searchResBox.innerHTML = matches.length
          ? matches.slice(0, 12).map((msg) => `<div class="mem-search-item"><strong>${escapeHtml(msg.role || 'msg')}</strong>${msg.archived ? ' <em>[archived]</em>' : ''}: ${escapeHtml(String(msg.content || '').slice(0, 220))}</div>`).join('')
          : `<div class="mem-search-item">${escapeHtml(t('panel.memory.noMatches', 'No matching archived messages found.'))}</div>`;
      } else {
        searchResBox.hidden = true;
        searchResBox.innerHTML = '';
      }
    }

    if (topicsBox) {
      const topics = Array.isArray(state.openTopics) ? state.openTopics : [];
      topicsBox.innerHTML = topics.length
        ? topics.slice(0, 10).map((tp) => `
          <div class="mem-topic-row">
            <span>${escapeHtml(tp.topic || tp.id)}</span>
            <span class="mem-topic-pill ${tp.status === 'resolved' || tp.status === 'approved' ? 'resolved' : ''}">${escapeHtml(tp.status || 'open')}</span>
            <button type="button" class="ws-btn" data-topic-resolve="${escapeHtml(tp.id)}">${tp.status === 'open' ? '✓' : '↺'}</button>
          </div>
        `).join('')
        : `<div class="memory-text">${escapeHtml(t('panel.memory.noOpenTopics', 'No unresolved discussion topics in this workspace.'))}</div>`;
      topicsBox.querySelectorAll('[data-topic-resolve]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const tid = btn.getAttribute('data-topic-resolve');
          const cur = topics.find((x) => x.id === tid);
          if (!cur) return;
          const nextSt = cur.status === 'open' ? 'resolved' : 'open';
          try {
            const res = await apiFetch(`/api/panel/workspaces/${encodeURIComponent(state.activeProjectKey)}/topics`, {
              method: 'POST',
              body: JSON.stringify({ id: cur.id, topic: cur.topic, status: nextSt }),
            });
            state.openTopics = res.openTopics || [];
            renderMemoryTab();
          } catch {}
        });
      });
    }

    if (projBox) {
      const pm = state.projectMemory || {};
      const decs = Array.isArray(pm.decisions) ? pm.decisions : [];
      const issues = Array.isArray(pm.knownIssues) ? pm.knownIssues : [];
      projBox.innerHTML = `
        <div><strong>Purpose:</strong> ${escapeHtml(pm.purpose || '(not recorded yet)')}</div>
        <div style="margin-top:4px"><strong>Decisions (${decs.length}):</strong> ${decs.length ? escapeHtml(decs.slice(-3).map((d) => d.decision || d).join(' · ')) : '—'}</div>
        <div style="margin-top:4px"><strong>Known issues (${issues.length}):</strong> ${issues.length ? escapeHtml(issues.slice(-3).map((i) => i.title || i.summary || i).join(' · ')) : '—'}</div>
        <div class="mem-prefs-row" style="margin-top:6px">
          <button type="button" id="memToggleMdBtn" class="ws-btn">${escapeHtml(t('panel.memory.viewMarkdown', 'Markdown'))}</button>
        </div>
        ${state.showProjectMd && state.projectMemoryMd ? `<pre class="memory-md-pre">${escapeHtml(state.projectMemoryMd)}</pre>` : ''}
      `;
      document.getElementById('memToggleMdBtn')?.addEventListener('click', () => {
        state.showProjectMd = !state.showProjectMd;
        renderMemoryTab();
      });
    }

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

    if (prefsBox) {
      const prefs = state.preferences || { enabled: true, explanationTone: '', featurePrefs: [] };
      const habits = Array.isArray(prefs.featurePrefs) && prefs.featurePrefs.length ? prefs.featurePrefs.join(', ') : '—';
      prefsBox.innerHTML = `
        <label class="mem-prefs-row">
          <input type="checkbox" id="memPrefsEnabled" ${prefs.enabled !== false ? 'checked' : ''}>
          <span>${escapeHtml(t('panel.memory.prefsEnabled', 'Remember cross-project style & habits'))}</span>
        </label>
        <div class="memory-text">Saved habits: ${escapeHtml(habits)}</div>
        <div class="mem-prefs-row">
          <button type="button" id="memPrefsResetBtn" class="ws-btn">${escapeHtml(t('panel.memory.prefsReset', 'Reset Preferences'))}</button>
          <span id="memPrefsStatus" class="memory-text"></span>
        </div>
      `;
      document.getElementById('memPrefsEnabled')?.addEventListener('change', async (e) => {
        const enabled = Boolean(e.target.checked);
        try {
          const res = await apiFetch('/api/panel/preferences', {
            method: 'PUT',
            body: JSON.stringify({ enabled }),
          });
          state.preferences = res.preferences || state.preferences;
          const st = document.getElementById('memPrefsStatus');
          if (st) st.textContent = t('panel.memory.prefsSaved', 'Saved');
        } catch {}
      });
      document.getElementById('memPrefsResetBtn')?.addEventListener('click', async () => {
        try {
          const res = await apiFetch('/api/panel/preferences', { method: 'DELETE' });
          state.preferences = res.preferences || { enabled: true, featurePrefs: [] };
          renderMemoryTab();
        } catch {}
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

  async function runMemorySearch() {
    const inp = document.getElementById('memSearchInput');
    const q = (inp?.value || '').trim();
    state.memSearchQuery = q;
    if (!q) {
      state.memSearchResults = null;
      renderMemoryTab();
      return;
    }
    try {
      const res = await apiFetch(`/api/panel/workspaces/${encodeURIComponent(state.activeProjectKey)}/memory/search?q=${encodeURIComponent(q)}`);
      state.memSearchResults = Array.isArray(res.matches) ? res.matches : [];
      if (Array.isArray(res.openTopics)) state.openTopics = res.openTopics;
      renderMemoryTab();
    } catch {}
  }

  document.getElementById('memSearchBtn')?.addEventListener('click', runMemorySearch);
  document.getElementById('memSearchInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runMemorySearch();
    }
  });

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
    state.memSearchResults = null;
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
      let refresh;
      if (openKey && openKey !== '_general' && openKey !== state.activeProjectKey) {
        refresh = syncToOpenBuilderProject({ persist: true, targetKey: openKey });
      } else {
        refresh = refreshCurrentWorkspace(true);
      }
      Promise.resolve(refresh).then(() => {
        if (state.activeTab === 'chat') panelChatScroll?.onReturn();
      }).catch(() => {});
    },
    onActions: executeActions,
  });

  function closeAIPanel() {
    const ov = document.getElementById('aiOverlay');
    if (ov) ov.hidden = true;
    setFabVisible(true);
    scheduleDraftSave();
  }
  function syncPanelChatOnReturn() {
    const ov = document.getElementById('aiOverlay');
    if (document.visibilityState === 'hidden' || ov?.hidden || state.activeTab !== 'chat') return;
    requestAnimationFrame(() => {
      if (document.visibilityState !== 'hidden' && !ov?.hidden && state.activeTab === 'chat') panelChatScroll?.onReturn();
    });
  }
  window.addEventListener('focus', syncPanelChatOnReturn);
  document.addEventListener('visibilitychange', syncPanelChatOnReturn);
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
      const chatCtx = gameContext();
      if (extraOpts.confirmNewApp) chatCtx.confirmNewApp = true;
      if (extraOpts.confirmBrief) chatCtx.confirmBrief = true;
      if (extraOpts.requireBriefConfirmation) chatCtx.requireBriefConfirmation = true;
      const out = await ai.chat(text, chatCtx, {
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
        appliedPreferences: out.appliedPreferences || '',
        options: (Array.isArray(out.options) && out.options.length) ? out.options : newAppConfirmOptions(out),
      });
      if (out.mission) {
        state.dismissedMissionId = null;
        state.activeMission = out.mission;
        syncBuilderMission(out.mission);
        renderPlanTab();
        if (extraOpts.makePlan && state.activeProjectKey && state.activeProjectKey !== '_general') {
          switchTab('plan');
        }
      }
      if (aiChat && state.activeTab === 'chat') {
        requestAnimationFrame(() => { aiChat.scrollTop = aiChat.scrollHeight; });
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

  function isViLocale() { return String(currentLocale() || '').toLowerCase().startsWith('vi'); }

  // New app discovery: after each coordinator reply (no project, no mission yet) offer explicit confirm / keep-editing buttons.
  function newAppConfirmOptions(out) {
    if (state.activeProjectKey !== '_general' || out?.mission || state.activeMission) return [];
    if (!out?.reply || out.configured === false) return [];
    return isViLocale()
      ? [{ label: '✅ Chốt & lập kế hoạch', value: '__CONFIRM_NEW_APP__' }, { label: '✏️ Tiếp tục chỉnh', value: '__KEEP_EDITING__' }]
      : [{ label: '✅ Confirm & plan', value: '__CONFIRM_NEW_APP__' }, { label: '✏️ Keep editing', value: '__KEEP_EDITING__' }];
  }

  // ---------------- New-app hand-off (single create flow) ----------------
  // Builder chat in the "New app" state never starts a build directly. The request is handed to the AI Panel, which
  // discusses it with the user, proposes a plan, and only dispatches work to AI Builder after the user approves.
  async function ensurePanelOpen() {
    const ov = document.getElementById('aiOverlay');
    if (!ov || ov.hidden) {
      document.getElementById('aiFab')?.click();
      for (let i = 0; i < 20 && (!document.getElementById('aiOverlay') || document.getElementById('aiOverlay').hidden); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  }

  async function openPanelForNewApp() {
    await ensurePanelOpen();
    if (state.activeProjectKey !== '_general') {
      try { await syncToOpenBuilderProject({ persist: true, targetKey: '_general' }); } catch { /* keep going */ }
      state.activeProjectKey = '_general';
    }
  }

  window.pafPanelHandoff = async function pafPanelHandoff({ message = '', files = [], projectId = null, autoPlan = false } = {}) {
    const text = String(message || '').trim();
    try {
      if (projectId) {
        // Existing project repair/upgrade: always open AI Coordinator and plan first before executing in Builder.
        await ensurePanelOpen();
        if (state.activeProjectKey !== projectId) {
          try { await syncToOpenBuilderProject({ persist: true, targetKey: projectId }); } catch { /* keep going */ }
          state.activeProjectKey = projectId;
        }
        if (files && files.length) {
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
        await sendAI(text, { makePlan: autoPlan !== false, requireBriefConfirmation: true });
        return { ok: true, route: 'panel-plan' };
      }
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
      // DISCOVERY first: the coordinator discusses the idea with the user. A plan is only created after the user confirms.
      await sendAI(text);
      return { ok: true, route: 'panel-discovery' };
    } catch (err) {
      console.warn('pafPanelHandoff failed', err);
      return { ok: false, error: String(err?.message || err) };
    }
  };

  document.getElementById('aiSend')?.addEventListener('click', () => sendAI());
  document.getElementById('aiPlanBtn')?.addEventListener('click', () => {
    const text = (aiInput?.value || '').trim();
    if (text) {
      sendAI(undefined, { makePlan: true, confirmNewApp: true });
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
      requestAnimationFrame(() => { view.scrollTop = view.scrollHeight; });
    } catch (err) {
      view.textContent = 'Could not load logs: ' + (err.message || err);
    }
  }
  document.getElementById('logsRefresh')?.addEventListener('click', loadLogs);

  // ---------------- Feedback Hub (preserved intact) ----------------
  const fb = window.UniversalFeedback.create({
    onUnread: setFeedbackUnread,
    onSync(sync) {
      if (!sync || sync.connected === false) setFeedbackUnread(0);
      renderNotices(sync?.notices);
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
      setFeedbackUnread(0);
      const st = document.getElementById('fbStatus');
      if (st) st.textContent = 'Hub: ' + e.message;
    });
    setFabUnread(0);
    setFeedbackUnread(0);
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
