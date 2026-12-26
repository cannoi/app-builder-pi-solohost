import { mountPlanView, shouldShowEmbeddedPlanCard, isTerminalMission, parsePlanStepsFromText, renderPlanSummaryCard } from './plan-view.js';
const $ = (id) => document.getElementById(id);
function uiT(key, fallback = '') {
  try {
    if (window.pafI18n && typeof window.pafI18n.t === 'function') {
      const val = window.pafI18n.t(key);
      if (val && val !== key) return val;
    }
  } catch {}
  return fallback || key;
}
function uiLocale() {
  try {
    if (window.pafI18n && typeof window.pafI18n.getLocale === 'function') return window.pafI18n.getLocale();
    if (window.pafI18n && window.pafI18n.locale) return window.pafI18n.locale;
    const s = localStorage.getItem('paf_locale');
    if (s) return s;
    if (typeof navigator !== 'undefined' && navigator.language) return navigator.language.split(/[-_]/)[0].toLowerCase();
  } catch {}
  return 'en';
}

const state = { projectId: null, projects: [], busy: false, jobId: null, poll: null, pollFailures: 0, seenEvents: 0, jobEvents: {}, latestJobMeta: {}, files: [], settings: null, pollInFlight: false, pollInFlightJobId: null, watchSeq: 0, lastNotice: '', jobStartedAt: 0, slowOffered: false };
const builderChatScroll = window.PAFChatScroll?.create($('chat')) || null;

async function api(url, options = {}) {
  const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
  try {
    const tok = sessionStorage.getItem('builder_access_token');
    if (tok && !headers.Authorization && !headers['X-Builder-Access']) {
      headers['X-Builder-Access'] = tok;
      headers.Authorization = 'Bearer ' + tok;
    }
  } catch (_) { /* private mode */ }
  const r = await fetch(url, { credentials: 'include', ...options, headers });
  const text = await r.text(); let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { error: text }; }
  if (!r.ok) {
    const err = Object.assign(new Error(data.error || `HTTP ${r.status}`), { data, status: r.status });
    if (data.jobId) err.jobId = data.jobId;
    throw err;
  }
  return data;
}
function compactNotice(text) {
  const raw = String(text || '').replace(/\s+/g, ' ').trim();
  if (/container exited before smoke/i.test(raw)) return 'GHCR: the container exited before HTTP was ready. Copy this: Container exited before smoke test passed.';
  if (/did not become reachable/i.test(raw) || /cannot reach the web service/i.test(raw)) return 'GHCR: image built, but the app did not accept HTTP in time. Check startup crash and listen port.';
  if (/assignment to constant variable/i.test(raw)) return 'Builder hit an internal error while retrying the same GitHub fix. No extra app files were changed.';
  if (raw.length > 280 && /GitHub Actions failed/i.test(raw)) return 'GHCR: GitHub Actions smoke test failed. The image built, then the container died or did not listen. Copy the one-line Actions error, not this whole chat.';
  return String(text || '');
}

function isSoloHostKitPayload(text) {
  const s = String(text || '');
  return s.includes('"kind":"solohost_install"') || s.includes('"kind": "solohost_install"') || /=== docker-compose\.yml ===/.test(s);
}
function parseSoloHostKit(text) {
  const s = String(text || '');
  try {
    const j = JSON.parse(s);
    if (j && j.kind === 'solohost_install') return j;
  } catch {}
  const composeM = s.match(/=== docker-compose\.yml ===\s*\n([\s\S]*?)(?=\n=== config_options\.yml ===|\n—— end ——|$)/);
  const configM = s.match(/=== config_options\.yml ===\s*\n([\s\S]*?)(?=\n—— end ——|$)/);
  if (!composeM && !configM) return null;
  return {
    kind: 'solohost_install',
    compose: (composeM?.[1] || '').trim(),
    config: (configM?.[1] || '').trim(),
    guide: { en: '1) SoloHost → Add app  2) Paste files  3) Save → Start', vi: '1) SoloHost → Thêm app  2) Dán 2 file  3) Lưu → Start' },
  };
}
function copyText(label, value) {
  const v = String(value || '');
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(v).then(() => toast(`✓ Copied ${label}`)).catch(() => fallbackCopy(label, v));
  } else fallbackCopy(label, v);
}
function fallbackCopy(label, v) {
  const ta = document.createElement('textarea');
  ta.value = v; document.body.appendChild(ta); ta.select();
  try { document.execCommand('copy'); toast(`✓ Copied ${label}`); } catch { toast(`Could not copy ${label}`); }
  ta.remove();
}

function renderFieldChoiceCard(projectId) {
  if (!projectId) return;
  document.querySelectorAll('.msg.ai.fieldChoiceCard').forEach((el) => el.remove());
  const isVi = uiLocale().toLowerCase().startsWith('vi');
  const box = document.createElement('div');
  box.className = 'msg ai fieldChoiceCard';
  box.innerHTML = `<div class="shFieldHead">`
    + `<div style="font-weight:700;font-size:.96rem">${esc(isVi ? '⚙️ Chọn các trường cấu hình SoloHost trước khi tạo 2 file' : uiT('solohost.fields.title', 'Choose SoloHost install fields'))}</div>`
    + `<div class="small">${esc(isVi ? 'Chọn cách xử lý từng biến môi trường cho docker-compose.yml & config_options.yml. Bạn có thể cấu hình 1 lần (ẩn khi bật app), dùng mặc định (ẩn), hoặc khai báo mỗi lần khởi chạy.' : uiT('solohost.fields.subtitle', 'Choose what SoloHost asks when starting this app (or fix/hide defaults):'))}</div>`
    + `</div>`
    + '<div class="actionCard fieldModeRow" style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px">'
    + `<button type="button" data-field-preset="defaults">${esc(isVi ? '✨ Dùng mặc định hết (ẩn tất cả)' : uiT('solohost.fields.defaults', 'All defaults (hide all)'))}</button>`
    + `<button type="button" data-field-preset="auth">${esc(isVi ? '🔐 Chỉ hiện mật khẩu đăng nhập' : uiT('solohost.fields.auth', 'Login password only'))}</button>`
    + `<button type="button" data-field-preset="full">${esc(isVi ? '📋 Hiện tất cả khi bật app' : uiT('solohost.fields.full', 'Ask all on launch'))}</button>`
    + '</div>'
    + '<div class="customFieldEditor" style="margin-top:10px"></div>'
    + '<div class="small fieldSummary" style="margin-top:8px;opacity:.85"></div>';

  const editor = box.querySelector('.customFieldEditor');
  const summary = box.querySelector('.fieldSummary');
  const customState = { fields: {}, fixedValues: {}, items: [] };

  async function saveMode(mode, fields, fixedValues) {
    await api(`/api/projects/${projectId}/solohost/fields`, {
      method: 'POST',
      body: JSON.stringify({ mode, fields: fields || {}, fixedValues: fixedValues || {} }),
    });
    const msg = isVi
      ? `✓ Đã lưu cấu hình trường SoloHost (${mode}). Đang tạo docker-compose.yml & config_options.yml…`
      : uiT('solohost.fields.saved', 'Saved install fields ({mode}). Generating docker-compose.yml & config_options.yml…').replace('{mode}', mode);
    add('system', msg);
    box.remove();
    quick('publish', { approved: true, confirm: true, push: true, verifyImage: true, interactiveFields: true });
  }

  function updateSummary() {
    const vals = Object.values(customState.fields);
    const keepCount = vals.filter((v) => v === 'keep').length;
    const fixedCount = vals.filter((v) => v === 'fixed').length;
    const omitCount = vals.filter((v) => v === 'omit').length;
    summary.textContent = isVi
      ? `Tóm tắt: ${keepCount} trường hỏi khi khởi chạy · ${fixedCount} trường cấu hình sẵn (ẩn) · ${omitCount} trường dùng mặc định (ẩn).`
      : `Summary: ${keepCount} asked on launch · ${fixedCount} fixed once (hidden) · ${omitCount} default (hidden).`;
  }

  function renderRows() {
    const inv = customState.items;
    const groups = isVi
      ? { auth: '🔐 Đăng nhập & Bảo mật', credential: '🔑 API Key & Token', feature: '🧩 Tính năng & Kết nối', tuning: '⚙️ Thông số & Hiệu năng' }
      : { auth: '🔐 Login & Access', credential: '🔑 API keys & Tokens', feature: '🧩 Features & URLs', tuning: '⚙️ Tuning & Limits' };
    const by = {};
    for (const item of inv) {
      const g = groups[item.class] || (isVi ? 'Khác' : 'Other');
      (by[g] = by[g] || []).push(item);
    }
    editor.innerHTML = '';
    if (!inv.length) {
      const empty = document.createElement('div');
      empty.className = 'small';
      empty.textContent = isVi
        ? 'Ứng dụng không cần khai báo biến môi trường ngoài. Nhấn nút bên dưới để tạo bộ 2 file SoloHost tối ưu ngay.'
        : 'No configurable environment variables detected. Click below to create clean SoloHost files with zero prompts.';
      editor.appendChild(empty);
    }
    for (const [g, items] of Object.entries(by)) {
      const h = document.createElement('div');
      h.className = 'shGroupTitle';
      h.textContent = g;
      editor.appendChild(h);

      for (const item of items) {
        const card = document.createElement('div');
        card.className = 'shFieldCard';
        card.dataset.varName = item.name;

        const top = document.createElement('div');
        top.className = 'shFieldTop';
        const code = document.createElement('code');
        code.className = 'shFieldName';
        code.textContent = item.name;
        const badge = document.createElement('span');
        badge.className = 'shFieldBadge';
        badge.textContent = item.secret
          ? (isVi ? 'Bí mật' : 'Secret')
          : (item.defaultValue != null && item.defaultValue !== '' ? `${isVi ? 'Mặc định' : 'Default'}: ${item.defaultValue}` : (isVi ? 'Tùy chọn' : 'Optional'));
        top.append(code, badge);
        card.appendChild(top);

        const whatText = (isVi ? item.what?.vi : item.what?.en) || item.description || '';
        const needText = (isVi ? item.expectedValue?.vi : item.expectedValue?.en) || '';
        const explain = document.createElement('div');
        explain.className = 'shFieldExplain';
        explain.innerHTML = `<div><strong>${esc(isVi ? 'Là gì:' : 'What it is:')}</strong> ${esc(whatText)}</div>`
          + (needText ? `<div><strong>${esc(isVi ? 'Cần giá trị gì:' : 'Expected value:')}</strong> ${esc(needText)}</div>` : '');
        card.appendChild(explain);

        let fixedInput = null;
        if (!item.secret) {
          fixedInput = document.createElement('input');
          fixedInput.type = 'text';
          fixedInput.className = 'fixedValInput';
          fixedInput.placeholder = isVi
            ? `Nhập giá trị cố định (ví dụ: ${item.example || item.defaultValue || 'default'})`
            : `Fixed value (e.g. ${item.example || item.defaultValue || 'default'})`;
          fixedInput.value = customState.fixedValues[item.name] ?? '';
          fixedInput.hidden = customState.fields[item.name] !== 'fixed';
          fixedInput.oninput = () => { customState.fixedValues[item.name] = fixedInput.value; };
        }

        const optRow = document.createElement('div');
        optRow.className = 'shChoiceRow';
        const choices = [
          { id: 'fixed', label: isVi ? '📌 Cấu hình 1 lần & ẩn' : '📌 Configure once & hide' },
          { id: 'omit', label: isVi ? '🙈 Dùng mặc định & ẩn' : '🙈 Use default & hide' },
          { id: 'keep', label: isVi ? '📝 Khai báo khi bật app' : '📝 Ask on app start' },
        ];
        for (const opt of choices) {
          if (opt.id === 'fixed' && item.secret) continue;
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'shChoiceBtn' + (customState.fields[item.name] === opt.id ? ' primary' : '');
          b.dataset.treatment = opt.id;
          b.textContent = opt.label;
          b.onclick = () => {
            customState.fields[item.name] = opt.id;
            optRow.querySelectorAll('button').forEach((x) => x.classList.remove('primary'));
            b.classList.add('primary');
            if (fixedInput) fixedInput.hidden = opt.id !== 'fixed';
            updateSummary();
          };
          optRow.appendChild(b);
        }
        card.appendChild(optRow);
        if (fixedInput) card.appendChild(fixedInput);
        if (item.secret) {
          const secNote = document.createElement('div');
          secNote.className = 'small';
          secNote.style.marginTop = '4px';
          secNote.textContent = isVi
            ? '🔒 Biến bí mật không ghi plaintext vào config_options.yml (chọn Khai báo khi bật hoặc Ẩn dùng mặc định).'
            : '🔒 Secrets are never hardcoded in config_options.yml (choose Ask on launch or Hide with default).';
          card.appendChild(secNote);
        }
        editor.appendChild(card);
      }
    }

    const actions = document.createElement('div');
    actions.className = 'actionCard';
    actions.style.marginTop = '10px';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'primary';
    save.textContent = isVi ? '💾 Lưu & tạo 2 file SoloHost' : uiT('solohost.fields.saveCustom', 'Save & build 2 SoloHost files');
    save.onclick = async () => {
      const cleanFixed = {};
      for (const [k, v] of Object.entries(customState.fixedValues || {})) {
        if (customState.fields[k] === 'fixed' && String(v).trim() !== '') {
          cleanFixed[k] = String(v).trim();
        }
      }
      save.disabled = true;
      try {
        await saveMode('custom', customState.fields, cleanFixed);
      } catch (e) {
        save.disabled = false;
        add('system', e.message || 'Could not save field choices.');
      }
    };
    actions.appendChild(save);
    editor.appendChild(actions);
    updateSummary();
  }

  async function loadFields() {
    editor.textContent = isVi ? 'Đang quét các biến cấu hình của ứng dụng…' : uiT('solohost.fields.loading', 'Loading app fields…');
    try {
      const data = await api(`/api/projects/${projectId}/solohost/fields`);
      const inv = (data.inventory || []).filter((i) => i.class !== 'internal');
      customState.items = inv;
      const existingFixed = data.policy?.fixedValues || {};
      for (const item of inv) {
        customState.fields[item.name] = data.policy?.fields?.[item.name]
          || (item.class === 'auth' ? 'keep' : (item.defaultValue != null ? 'omit' : data.suggestions?.custom?.fields?.[item.name] || 'keep'));
        if (!item.secret) {
          if (existingFixed[item.name] !== undefined) customState.fixedValues[item.name] = String(existingFixed[item.name]);
          else if (item.defaultValue != null) customState.fixedValues[item.name] = String(item.defaultValue);
        }
      }
      box.querySelectorAll('[data-field-preset]').forEach((btn) => {
        btn.onclick = () => {
          const preset = btn.dataset.fieldPreset;
          const sug = data.suggestions?.[preset]?.fields || {};
          for (const item of customState.items) {
            let next = sug[item.name] || (preset === 'full' ? 'keep' : preset === 'defaults' ? 'omit' : (item.class === 'auth' ? 'keep' : 'omit'));
            if (item.secret && next === 'fixed') next = 'keep';
            customState.fields[item.name] = next;
          }
          renderRows();
        };
      });
      renderRows();
    } catch (e) {
      editor.textContent = e.message || uiT('solohost.fields.loadError', 'Could not load fields');
    }
  }

  const stick = chatNearBottom();
  $('chat').appendChild(box);
  loadFields();
  if (stick) scrollBuilderChat(true);
}


function renderSoloHostKitCard(kit) {
  const box = document.createElement('div');
  box.className = 'msg ai solohostKit';
  const title = document.createElement('div');
  title.className = 'solohostKitTitle';
  title.textContent = '📦 SoloHost install kit';  // i18n: solohost.kit.title
  box.appendChild(title);
  const steps = document.createElement('div');
  steps.className = 'solohostKitSteps';
  steps.textContent = (kit.guide?.en || kit.guide || '1) SoloHost → Add app  2) Copy each file  3) Save → Start');
  box.appendChild(steps);

  function section(filename, body) {
    const sec = document.createElement('div');
    sec.className = 'solohostFile';
    const head = document.createElement('div');
    head.className = 'solohostFileHead';
    const name = document.createElement('strong');
    name.textContent = filename;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'solohostCopyBtn';
    btn.textContent = '📋 Copy';
    btn.addEventListener('click', () => copyText(filename, body));
    head.appendChild(name);
    head.appendChild(btn);
    const pre = document.createElement('pre');
    pre.className = 'solohostPre';
    pre.textContent = body || '(empty)';
    sec.appendChild(head);
    sec.appendChild(pre);
    return sec;
  }
  if (kit.compose) box.appendChild(section('docker-compose.yml', kit.compose));
  if (kit.config) box.appendChild(section('config_options.yml', kit.config));
  return box;
}


function triggerQuickAiRepair(errorText) {
  if (!state.projectId || state.busy) return;
  setBusy(true, 'Diagnosing & fixing…');
  const form = new FormData();
  form.append('feedback', 'DIAGNOSE_AND_FIX\nUSER REQUEST: diagnose and fix the problem\n\nEVIDENCE REPORT:\n' + String(errorText || '').slice(0, 8000));
  form.append('uiLocale', uiLocale());
  fetch('/api/projects/' + state.projectId + '/improve', { method: 'POST', body: form })
    .then(async (response) => {
      const r = await response.json().catch(() => ({}));
      if (!response.ok) {
        setBusy(false);
        const needsKey = /AI key|not configured|AI_UNAVAILABLE|No active AI/i.test(String(r.error || ''));
        add('ai', needsKey
          ? uiT('msg.needsAiKey', 'Deterministic checks only — add an AI key in ⚙ Settings (Gemini default) to let AI repair this.')
          : (r.error || 'Diagnose could not start.'), { force: true });
        return;
      }
      if (r.jobId) watch(r.jobId);
      else setBusy(false);
    })
    .catch((e) => handleJobActionError(e));
}

function buildFallbackJobPlan(job) {
  if (!job || !job.id) return null;
  const events = Array.isArray(job.events) ? job.events : (state.jobEvents[job.id] || []);
  const mapStep = window.PAFProgressChecklist?.mapStageToStepKey || ((s) => String(s || 'starting'));
  const stMap = new Set(events.map((e) => mapStep(e.stage)));
  const currentKey = job.currentAction?.stepKey || mapStep(job.stage);
  const doneJob = job.status === 'done';
  const failedJob = job.status === 'failed' || job.status === 'cancelled';
  const makeSteps = [
    { key: 'acceptance_criteria', title: actionText(job.type) || 'Analyze & prepare' },
    { key: 'apply_patch', title: uiT('progress.stage.apply_patch', 'Build & apply changes') },
    { key: 'verify_checks', title: uiT('progress.stage.verify_checks', 'Run automated & safety checks') },
    { key: 'live_browser_qa', title: uiT('progress.stage.live_browser_qa', 'Verify live preview') },
  ];
  const activeIdx = Math.max(0, makeSteps.findIndex((s) => s.key === currentKey));
  const steps = makeSteps.map((s, idx) => {
    let status = 'pending';
    if (doneJob) status = 'done';
    else if (failedJob && idx === activeIdx) status = 'failed';
    else if (idx < activeIdx || stMap.has(s.key) && idx < activeIdx) status = 'done';
    else if (idx === activeIdx) status = failedJob ? 'failed' : 'running';
    return {
      id: `job-step-${idx + 1}`,
      order: idx + 1,
      key: s.key,
      title: s.title,
      status,
      detail: status === 'failed' ? String(job.error || '').split('\n')[0].slice(0, 120) : '',
    };
  });
  return {
    id: `job-${job.id}`,
    jobId: job.id,
    kind: job.type || 'job',
    title: actionText(job.type) || 'Progress',
    status: doneJob ? 'done' : failedJob ? 'failed' : 'running',
    steps,
    currentAction: job.currentAction || null,
  };
}

function renderOrchestratorCard(plan, opts = {}) {
  if (!plan || !Array.isArray(plan.steps) || !plan.steps.length) return null;
  // Keep latest plan in state so the thin chat progress bar can use real step ratios
  try {
    state.activePlan = plan;
    if (plan.steps) {
      const done = plan.steps.filter((s) => ['done','passed','skipped','success','completed'].includes(String(s.status||'').toLowerCase())).length;
      const total = plan.steps.length;
      const running = plan.steps.some((s) => ['running','in_progress','active'].includes(String(s.status||'').toLowerCase()));
      let pct = total ? Math.round((done / total) * 100) : 0;
      if (running && pct < 99) pct = Math.min(99, pct + Math.round(45 / total));
      if (state.busy || pct > 0) {
        const prev = Number(state._planProgressPct || 0);
        const next = state.busy ? Math.max(prev, pct) : pct;
        state._planProgressPct = next;
        setChatPlanProgress(next, {
          label: plan.title || (plan.currentAction?.label) || '',
          visible: true,
          complete: pct >= 100 && !running,
        });
      }
    }
  } catch {}
  const chat = $('chat');
  if (!chat) return null;
  const isVi = (typeof uiLocale === 'function' ? uiLocale() : 'en').toLowerCase().startsWith('vi');
  const planId = String(plan.id || 'active');
  const existing = chat.querySelector(`.orch-plan-card[data-orch-id="${CSS.escape(planId)}"]`);
  const stick = chatNearBottom();
  const jobId = opts.jobId || plan.jobId || state.jobId;
  const events = Array.isArray(opts.events) ? opts.events : (state.jobEvents?.[jobId] || []);
  const currentAction = opts.currentAction || plan.currentAction || state.latestJobMeta?.[jobId]?.currentAction || null;
  const jobStatus = opts.jobStatus || plan.status || 'running';
  const isActiveRun = !['done', 'completed', 'failed', 'cancelled', 'error'].includes(String(jobStatus || '').toLowerCase());

  let box = existing;
  if (window.PAFProgressChecklist && typeof window.PAFProgressChecklist.renderChecklistCard === 'function') {
    box = window.PAFProgressChecklist.renderChecklistCard({
      plan,
      events,
      currentAction,
      jobStatus,
      error: opts.error || '',
      screenshots: opts.screenshots || [],
      t: uiT,
      mode: 'builder',
      existingEl: existing,
      onAction: (errText) => triggerQuickAiRepair(errText),
    });
  }
  if (!box) return null;

  // v1.46.0: Live controls directly inside the chat .orch-plan-card (Auto toggle + Cancel)
  let liveBar = box.querySelector('.orchLiveControls');
  if (isActiveRun) {
    if (!liveBar) {
      liveBar = document.createElement('div');
      liveBar.className = 'orchLiveControls';
      const autoBtn = document.createElement('button');
      autoBtn.type = 'button';
      autoBtn.className = 'orchLiveBtn orchAutoToggle';
      autoBtn.dataset.orchAction = 'toggle-auto';
      const pauseBtn = document.createElement('button');
      pauseBtn.type = 'button';
      pauseBtn.className = 'orchLiveBtn orchPauseLiveBtn';
      pauseBtn.dataset.orchAction = 'pause-job';
      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'orchLiveBtn orchCancelLiveBtn';
      cancelBtn.dataset.orchAction = 'cancel-job';
      liveBar.appendChild(autoBtn);
      liveBar.appendChild(pauseBtn);
      liveBar.appendChild(cancelBtn);
      box.appendChild(liveBar);
    }
    const autoOn = Boolean(state.activeJobAutoRun);
    const autoBtn = liveBar.querySelector('[data-orch-action="toggle-auto"]');
    if (autoBtn) {
      autoBtn.classList.toggle('is-on', autoOn);
      autoBtn.setAttribute('aria-pressed', autoOn ? 'true' : 'false');
      autoBtn.innerHTML = `<span class="pvAutoDot" aria-hidden="true"></span><span>${autoOn
        ? uiT('plan.autoOn', isVi ? '⚡ Auto: Bật' : '⚡ Auto: ON')
        : uiT('plan.autoOff', isVi ? '⚡ Auto: Tắt' : '⚡ Auto: OFF')}</span>`;
      autoBtn.onclick = () => {
        const nextAuto = !Boolean(state.activeJobAutoRun);
        state.activeJobAutoRun = nextAuto;
        autoBtn.classList.toggle('is-on', nextAuto);
        autoBtn.setAttribute('aria-pressed', nextAuto ? 'true' : 'false');
        autoBtn.innerHTML = `<span class="pvAutoDot" aria-hidden="true"></span><span>${nextAuto
          ? uiT('plan.autoOn', isVi ? '⚡ Auto: Bật' : '⚡ Auto: ON')
          : uiT('plan.autoOff', isVi ? '⚡ Auto: Tắt' : '⚡ Auto: OFF')}</span>`;
        const pid = plan.projectId || state.projectId;
        if (pid) {
          api(`/api/panel/workspaces/${encodeURIComponent(pid)}/autonomy`, {
            method: 'PUT',
            body: JSON.stringify({ autonomyLevel: nextAuto ? 'auto' : 'balanced' }),
          }).catch(() => {});
        }
      };
    }
    const stopAndOfferRecovery = async (btn, reasonText) => {
      const targetJobId = jobId || state.jobId;
      if (!targetJobId) return;
      btn.disabled = true;
      btn.textContent = isVi ? 'Đang dừng…' : 'Stopping…';
      try {
        await api(`/api/jobs/${encodeURIComponent(targetJobId)}/cancel`, { method: 'POST', body: '{}' });
      } catch {}
      if (typeof renderRecoveryCard === 'function') {
        state._recoveryShownForJobId = targetJobId;
        renderRecoveryCard({
          status: 'cancelled',
          jobId: targetJobId,
          projectId: plan.projectId || state.projectId || null,
          reason: reasonText,
        });
      }
    };
    const pauseBtn = liveBar.querySelector('[data-orch-action="pause-job"]');
    if (pauseBtn) {
      pauseBtn.textContent = uiT('plan.pause', isVi ? '⏸ Tạm dừng' : '⏸ Pause');
      pauseBtn.onclick = () => stopAndOfferRecovery(
        pauseBtn,
        isVi ? 'Bạn đã tạm dừng kế hoạch. Bấm Tiếp tục để chạy tiếp bất kỳ lúc nào.' : 'You paused the plan. Tap Resume anytime to continue.'
      );
    }
    const cancelBtn = liveBar.querySelector('[data-orch-action="cancel-job"]');
    if (cancelBtn) {
      cancelBtn.textContent = uiT('plan.cancel', isVi ? '✕ Hủy' : '✕ Cancel');
      cancelBtn.onclick = () => stopAndOfferRecovery(
        cancelBtn,
        isVi ? 'Bạn đã dừng kế hoạch giữa chừng.' : 'You stopped the plan midway.'
      );
    }
  } else if (liveBar) {
    liveBar.remove();
  }

  if (!existing) {
    chat.appendChild(box);
  }
  if (stick) scrollBuilderChat(true);
  else maybeJump();
  return box;
}

function renderOrchestratorPlanCard(text) {
  const lines = String(text || '').split('\n').filter(Boolean);
  if (lines.length < 2) return null;
  if (!/^(Plan|Kế hoạch)/i.test(lines[0]) && !/[✅⚠️⏳⏭️☐]/.test(text)) return null;
  const items = lines.slice(1).map((ln) => {
    const escTxt = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
    return '<li>' + escTxt(ln) + '</li>';
  }).join('');
  return '<div class="orch-plan-card" data-orch-plan="1"><div class="orch-plan-title">' +
    lines[0].replace(/</g, '&lt;') + '</div><ul class="orch-plan-list">' + items + '</ul></div>';
}

function shouldSkipNotice(text, meta = {}) {
  // User-driven feedback always shows (buttons / chat). Job noise may dedupe within 3s.
  if (meta.force || meta.fromUser) {
    state.lastNotice = '';
    return false;
  }
  const key = compactNotice(text).slice(0, 180);
  if (!key) return true;
  const now = Date.now();
  if (state.lastNotice === key && (now - (state.lastNoticeAt || 0)) < 3000) return true;
  state.lastNotice = key;
  state.lastNoticeAt = now;
  return false;
}
function add(role, text, meta = {}) {
  if (!text && !meta.selectedElement && !(Array.isArray(meta.attachments) && meta.attachments.length)) return;
  const rawText = String(text || '');
  const textOut = role === 'user' ? rawText : compactNotice(rawText);
  if (role !== 'user' && shouldSkipNotice(textOut, meta)) return;
  const stick = chatNearBottom();
  const el = document.createElement('div');
  el.className = `msg ${role}`;
  if (role === 'user' && meta.selectedElement && typeof meta.selectedElement === 'object') {
    const se = meta.selectedElement;
    const badge = document.createElement('div');
    badge.className = 'msgSelectedEl';
    const title = document.createElement('div');
    title.className = 'msgSelectedElTitle';
    const isVi = (typeof uiLocale === 'function' ? uiLocale() : 'en').toLowerCase().startsWith('vi');
    const lbl = se.friendlyLabel || (se.tag ? `<${se.tag}>` : (isVi ? 'Phần tử giao diện' : 'UI element'));
    title.textContent = `👆 ${isVi ? 'Phần tử đã chọn:' : 'Selected element:'} ${lbl}`;
    badge.appendChild(title);
    const metaParts = [];
    if (se.selector) metaParts.push(se.selector);
    if (se.text) metaParts.push(`"${String(se.text).replace(/\s+/g, ' ').trim().slice(0, 80)}"`);
    if (se.route) metaParts.push(se.route);
    if (metaParts.length) {
      const m = document.createElement('div');
      m.className = 'msgSelectedElMeta';
      m.textContent = metaParts.join(' · ');
      badge.appendChild(m);
    }
    el.appendChild(badge);
    const body = document.createElement('div');
    body.className = 'msgBodyText';
    body.textContent = rawText;
    el.appendChild(body);
  } else {
    el.textContent = role === 'user' ? rawText : compactNotice(rawText);
  }
  if (role === 'user' && Array.isArray(meta.attachments) && meta.attachments.length) el.appendChild(renderMsgAttachments(meta.attachments));
  if (meta.small) { const s = document.createElement('span'); s.className = 'small'; s.textContent = meta.small; el.appendChild(s); }
  if (role === 'ai' && !meta.noTools) attachReplyTools(el);
  $('chat').appendChild(el); if (stick || role === 'user') scrollBuilderChat(true); else maybeJump();
  if (state.projectId && !meta.ephemeral && !meta.serverSaved) {
    const rememberMsg = (role === 'user' && meta.selectedElement)
      ? `[Selected UI Element: <${meta.selectedElement.tag || 'el'}> selector="${meta.selectedElement.selector || ''}"${meta.selectedElement.text ? ` text="${String(meta.selectedElement.text).slice(0, 120)}"` : ''}]\n${rawText}`
      : (rawText + (Array.isArray(meta.attachments) && meta.attachments.length ? `\n[Attached: ${meta.attachments.map((a) => a.name).join(', ')}]` : ''));
    fetch(`/api/projects/${state.projectId}/remember`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, message: String(rememberMsg).slice(0, 4000) }),
    }).catch(() => {});
  }
}
function attachmentKindIcon(name = '', type = '') {
  const ext = String(name).toLowerCase().split('.').pop();
  if (/^image\//.test(type) || ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) return '🖼️';
  if (ext === 'zip') return '🗜️';
  if (ext === 'pdf') return '📕';
  if (['doc', 'docx'].includes(ext)) return '📘';
  if (['xls', 'xlsx', 'csv', 'tsv'].includes(ext)) return '📊';
  return '📄';
}
function formatFileSize(bytes = 0) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
// v1.43.1: user bubbles show what was attached (name, size, thumbnail), so people are never left wondering
// whether their file was received.
function renderMsgAttachments(list) {
  const wrap = document.createElement('div');
  wrap.className = 'msgAttachments';
  wrap.setAttribute('role', 'list');
  for (const a of list.slice(0, 12)) {
    const chip = document.createElement('div');
    chip.className = 'msgAttachment';
    chip.setAttribute('role', 'listitem');
    const isImg = /^image\//.test(a.type || '') && a.file && typeof URL !== 'undefined' && URL.createObjectURL;
    if (isImg) {
      const img = document.createElement('img');
      img.className = 'msgAttachmentThumb';
      img.alt = a.name || '';
      try { img.src = URL.createObjectURL(a.file); img.onload = () => { try { URL.revokeObjectURL(img.src); } catch {} }; } catch {}
      chip.appendChild(img);
    } else {
      const ic = document.createElement('span');
      ic.className = 'msgAttachmentIcon';
      ic.setAttribute('aria-hidden', 'true');
      ic.textContent = attachmentKindIcon(a.name, a.type);
      chip.appendChild(ic);
    }
    const txt = document.createElement('span');
    txt.className = 'msgAttachmentText';
    const nm = document.createElement('span');
    nm.className = 'msgAttachmentName';
    nm.textContent = a.name || 'file';
    const sz = document.createElement('span');
    sz.className = 'msgAttachmentSize';
    sz.textContent = formatFileSize(a.size);
    txt.append(nm, sz);
    chip.appendChild(txt);
    wrap.appendChild(chip);
  }
  return wrap;
}
const attachmentDigestCache = new Map();
function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || '').split(',')[1] || '');
    r.onerror = () => reject(r.error || new Error('read failed'));
    r.readAsDataURL(file);
  });
}
// Reads attachments on the server (deterministic, no AI tokens) so the AI Coordinator plans from the real
// content of ZIP / images / text / PDF files rather than only file names. Never blocks sending.
async function readAttachmentsForPlanner(files) {
  const list = (files || []).filter((f) => f && f.name).slice(0, 8);
  if (!list.length) return { text: '', partial: false };
  const key = list.map((f) => `${f.name}:${f.size}:${f.lastModified || 0}`).join('|');
  if (attachmentDigestCache.has(key)) return attachmentDigestCache.get(key);
  let partial = false;
  const payload = [];
  for (const f of list) {
    if (f.size > 20 * 1024 * 1024) { partial = true; continue; }
    try { payload.push({ name: f.name, mime: f.type || '', size: f.size, base64: await readFileAsBase64(f) }); } catch { partial = true; }
  }
  if (!payload.length) return { text: '', partial: true };
  try {
    const r = await fetch('/api/panel/attachments/digest', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files: payload }) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data?.ok) return { text: '', partial: true };
    const out = { text: String(data.text || ''), partial: partial || Boolean(data.warnings && data.warnings.length) };
    attachmentDigestCache.set(key, out);
    return out;
  } catch {
    return { text: '', partial: true };
  }
}
function attachReplyTools(box) {
  if (!state.projectId || !box) return;
  const row = document.createElement('div'); row.className = 'actionCard replyTools';
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = '↩ Rollback';
  b.title = 'Restore the last checkpoint';
  b.onclick = () => rollbackLast();
  row.appendChild(b);
  box.appendChild(row);
}
async function rollbackLast() {
  if (!state.projectId) { add('ai', 'No project yet. Build first.', { noTools: true }); return; }
  if (state.busy) { add('system', 'Wait for the current step to finish, then rollback.'); return; }
  setBusy(true, 'Restoring last checkpoint…');
  try {
    const r = await api(`/api/projects/${state.projectId}/rollback`, { method: 'POST', body: '{}' });
    add('ai', `↩ Restored checkpoint${r.snapshot?.reason ? ` (${r.snapshot.reason})` : ''}. Working files are back to that snapshot. Tap Run to verify.`);
  } catch (e) { add('ai', e.message || 'No snapshot available yet.'); }
  finally { setBusy(false); }
}
async function downloadScript(kind) {
  const map = {
    github: {
      url: '/api/scripts/github-publisher',
      name: 'GitHub-ZIP-Image-Publisher-v5.0.ps1',
      guide: 'GitHub helper downloaded.\n1) On Windows, right-click the .ps1 → Run with PowerShell (or: powershell -ExecutionPolicy Bypass -File .\\GitHub-ZIP-Image-Publisher-v5.0.ps1).\n2) Choose the app ZIP and the GitHub repo (or a new name).\n3) Sign in with a classic token: repo + workflow + write:packages.\n4) Wait until the script prints the GHCR image URL.\n5) Come back here and send: tạo file install SoloHost <image-url>',
    },
    run: {
      url: '/api/scripts/run-docker-app',
      name: 'run-docker-app.ps1',
      guide: 'Run-from-ZIP helper downloaded.\n1) Install Docker Desktop and keep it running.\n2) Put run-docker-app.ps1 next to your app ZIP.\n3) Right-click → Run with PowerShell (or: powershell -ExecutionPolicy Bypass -File .\\run-docker-app.ps1 -ZipFile app.zip).\n4) The script unpacks, builds/starts compose, then opens the UI URL.\n5) Use the on-screen menu to check logs or stop the app.',
    },
  };
  const spec = map[kind];
  if (!spec) return;
  try {
    const r = await fetch(spec.url);
    if (!r.ok) {
      const data = await r.json().catch(() => ({}));
      throw new Error(data.error || 'Could not download the helper script.');
    }
    const blob = await r.blob();
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href; a.download = spec.name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 2000);
    add('ai', spec.guide);
  } catch (e) { add('ai', e.message); }
}
function event(stage, status, message, opts = {}) {
  if (stage === 'solohost_files' || isSoloHostKitPayload(message)) return;
  if (window.PAFProgressChecklist?.isPlanChecklistText(stage, message)) return;
  if (stage === 'plan' && /^(Kế hoạch|Step-by-step\s+.+\s+Plan)/i.test(String(message || '').trim())) return;
  const jid = opts.jobId || state.jobId || '_default';
  if (!state.jobEvents[jid]) state.jobEvents[jid] = [];
  const rec = {
    stage: stage || '',
    status: status || 'info',
    message: String(message || ''),
    created_at: opts.created_at || new Date().toISOString(),
  };
  state.jobEvents[jid].push(rec);
  if (state.jobEvents[jid].length > 200) {
    state.jobEvents[jid] = state.jobEvents[jid].slice(-200);
  }
  if (state.busy && rec.message) {
    const bt = $('busyText');
    if (bt) bt.textContent = String(rec.message).replace(/\s+/g, ' ').trim().slice(0, 96);
  }
  try {
    const pct = estimatePlanProgressPct(rec.stage, rec.status);
    const prev = Number(state._planProgressPct || 0);
    // Monotonic while busy — never jump backward on noisy stages
    const next = state.busy ? Math.max(prev, pct) : pct;
    state._planProgressPct = next;
    const failed = /^(error|failed)$/i.test(String(rec.status || ''));
    const complete = next >= 100 && !failed;
    setChatPlanProgress(next, {
      label: rec.message || rec.stage || '',
      visible: state.busy || failed || complete,
      failed,
      complete,
    });
  } catch {}
}
function toast(message) { add('system', message); }
function setLive(on) {
  // Live·Stop control removed from ordinary UI (v1.14.2) — keep state only.
  state.live = !!on;
  try { document.body.classList.toggle('has-live-preview', !!on); } catch {}
  const btn = $('liveBtn');
  if (!btn) return;
  btn.hidden = true;
  btn.style.display = 'none';
}
async function stopLive() {
  if (!state.projectId || state.busy) return;
  setBusy(true, 'Stopping the test app…');
  try {
    const r = await api(`/api/projects/${state.projectId}/stop`, { method: 'POST', body: '{}' });
    await api('/api/docker/gc', { method: 'POST', body: JSON.stringify({ projectId: state.projectId }) }).catch(() => ({}));
    setLive(false);
    add('ai', 'Test app stopped. Extra Builder containers and unused images were removed.');
    if (r.jobId) watch(r.jobId);
    else setBusy(false);
  } catch (e) { handleJobActionError(e); }
}

function showSlowWaitCard(secs, modelHint) {
  if (state.slowOffered) return;
  state.slowOffered = true;
  const box = document.createElement('div');
  box.className = 'msg system';
  box.id = 'slowWaitCard';
  const m = modelHint || 'AI';
  box.innerHTML = `<div><strong>Waiting for ${m} (${secs}s)…</strong></div>`;
  const row = document.createElement('div');
  row.className = 'actionCard';
  const waitBtn = document.createElement('button');
  waitBtn.textContent = 'Wait';
  waitBtn.onclick = () => { state.slowOffered = false; box.remove(); };
  const cancelBtn = document.createElement('button');
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => cancelCurrentJob();
  const switchBtn = document.createElement('button');
  switchBtn.textContent = 'Switch model';
  switchBtn.onclick = () => { try { $('settingsBtn')?.click(); } catch {} };
  row.append(waitBtn, cancelBtn, switchBtn);
  box.appendChild(row);
  $('chat')?.appendChild(box);
}


/** Thin chat progress bar — maps job stages to 0–100% plan completion (v1.51.3). */
const PLAN_PROGRESS_STAGE_WEIGHT = Object.freeze({
  starting: 4,
  inspect: 12,
  diagnose: 16,
  import: 14,
  baseline: 18,
  plan: 28,
  questions: 30,
  analyze: 32,
  advisor: 22,
  deterministic: 48,
  dare: 50,
  network: 52,
  repair: 58,
  ai: 62,
  patch: 68,
  generate: 70,
  template: 66,
  package: 74,
  test: 82,
  security: 84,
  static: 84,
  quality_gate: 86,
  verify: 92,
  run: 94,
  browser: 94,
  live_browser_qa: 94,
  rollback: 96,
  done: 100,
  failed: 100,
});

/** Prefer real Plan step completion ratio when available; fall back to stage weights. */
function computePlanStepProgressPct() {
  try {
    const plan = state.activePlan || state.pendingPlan || state.latestJobMeta?.orchestratorPlan || null;
    const steps = Array.isArray(plan?.steps) ? plan.steps : (Array.isArray(plan?.tasks) ? plan.tasks : null);
    if (!steps || !steps.length) return null;
    const total = steps.length;
    let done = 0;
    let runningFrac = 0;
    for (const s of steps) {
      const st = String(s.status || s.state || '').toLowerCase();
      if (st === 'done' || st === 'passed' || st === 'skipped' || st === 'success' || st === 'completed') done += 1;
      else if (st === 'running' || st === 'in_progress' || st === 'active') runningFrac = 0.45;
      else if (st === 'partial') done += 0.5;
    }
    // Partial credit for the currently running step so bar moves during long AI work
    const pct = Math.round(((done + runningFrac) / total) * 100);
    return Math.max(1, Math.min(99, pct)); // keep 0-100 exclusive while running
  } catch {
    return null;
  }
}



function estimatePlanProgressPct(stage = '', status = '') {
  const s = String(stage || '').trim().toLowerCase();
  const st = String(status || '').trim().toLowerCase();
  if (!s && st === 'done') return 100;
  // Prefer actual Plan step ratio when the orchestrator / mission plan is known
  const stepPct = computePlanStepProgressPct();
  if (stepPct != null && st !== 'error' && st !== 'failed') {
    // Blend a little stage weight so early stages still move the bar before steps appear
    let stageBest = 0;
    if (PLAN_PROGRESS_STAGE_WEIGHT[s] != null) stageBest = PLAN_PROGRESS_STAGE_WEIGHT[s];
    else {
      for (const [k, v] of Object.entries(PLAN_PROGRESS_STAGE_WEIGHT)) {
        if (s.includes(k)) stageBest = Math.max(stageBest, v);
      }
    }
    // While steps exist, trust the ratio; use max so we never go backwards on stage noise
    return Math.max(0, Math.min(100, Math.max(stepPct, Math.min(stageBest, stepPct + 8))));
  }
  let best = 0;
  if (PLAN_PROGRESS_STAGE_WEIGHT[s] != null) best = PLAN_PROGRESS_STAGE_WEIGHT[s];
  else {
    for (const [k, v] of Object.entries(PLAN_PROGRESS_STAGE_WEIGHT)) {
      if (s.includes(k)) best = Math.max(best, v);
    }
  }
  if (st === 'error' || st === 'failed') return Math.max(best, 8);
  if (st === 'done' || st === 'success' || st === 'completed') {
    best = Math.max(best, PLAN_PROGRESS_STAGE_WEIGHT[s] || best);
  }
  return Math.max(0, Math.min(100, Math.round(best)));
}

function setChatPlanProgress(pct, { label = '', visible = null, failed = false, complete = false } = {}) {
  const root = $('chatPlanProgress');
  const fill = $('chatPlanProgressFill');
  const bar = $('chatPlanProgressBar');
  const pctEl = $('chatPlanProgressPct');
  const labelEl = $('chatPlanProgressLabel');
  if (!root || !fill) return;
  const n = Math.max(0, Math.min(100, Number(pct) || 0));
  const show = visible != null ? !!visible : (state.busy || n > 0 && n < 100 || complete || failed);
  root.hidden = !show;
  root.setAttribute('aria-hidden', show ? 'false' : 'true');
  root.dataset.complete = complete || n >= 100 ? '1' : '0';
  root.dataset.failed = failed ? '1' : '0';
  fill.style.width = n + '%';
  if (bar) bar.setAttribute('aria-valuenow', String(n));
  if (pctEl) pctEl.textContent = n + '%';
  if (labelEl && label) labelEl.textContent = String(label).slice(0, 80);
  if (labelEl && !label && typeof t === 'function') {
    try { labelEl.textContent = t('progress.planLabel', 'Plan progress'); } catch {}
  }
}

function setBusy(on, text = 'Working…') {
  state.busy = on;
  if (on) {
    if (state._planProgressTimer) { clearTimeout(state._planProgressTimer); state._planProgressTimer = null; }
    state._planProgressHoldUntil = 0;
    state.jobStartedAt = Date.now();
    state.slowOffered = false;
    state._planProgressPct = state._planProgressPct || 6;
  } else {
    state._planProgressPct = 0;
  }
  $('busyBar').hidden = !on;
  $('busyText').textContent = on ? text : 'Ready';
  try {
    if (on) setChatPlanProgress(state._planProgressPct || 6, { label: text, visible: true });
    else if (!(state._planProgressHoldUntil && Date.now() < state._planProgressHoldUntil)) setChatPlanProgress(0, { visible: false });
  } catch {}
  if ($('workPill')) { $('workPill').textContent = on ? 'Working' : 'Ready'; $('workPill').className = on ? 'pill work' : 'pill ready'; }
  document.querySelectorAll('#attachBtn,#message,#moreBtn').forEach((x) => { if (x) x.disabled = on && x.id !== 'sendBtn'; });
  if ($('projectSelect')) $('projectSelect').disabled = on;
  // Send button turns into a Stop button while a job is running, instead of being disabled.
  const sendBtn = $('sendBtn');
  if (sendBtn) {
    sendBtn.disabled = false;
    sendBtn.textContent = on ? '⏹' : '➤';
    sendBtn.title = on ? 'Stop / cancel current action' : 'Send';
    sendBtn.classList.toggle('stopMode', on);
  }
}
function handleJobActionError(e) {
  // A 409 from the server can include the job that already owns this project.
  // Never drop the visible job state in that case: attach the chat to the existing
  // job instead of telling the user to retry or starting a duplicate action.
  if (e?.jobId) {
    add('system', `↻ An action is already running · following the current job.`);
    watch(e.jobId);
    return true;
  }
  setBusy(false);
  add('ai', e?.message || 'The action could not start.');
  return false;
}

async function cancelCurrentJob() {
  if (!state.busy) return;
  const jobId = state.jobId;
  stopJobWatch();
  setBusy(false);
  add('system', '⏹ Cancelled. The step may still finish in the background, but you can send a new message now.');
  if (jobId) { try { await api(`/api/jobs/${jobId}/cancel`, { method: 'POST', body: '{}' }); } catch {} }
}
function chatNearBottom() {
  const el = $('chat');
  if (builderChatScroll) return builderChatScroll.isFollowingLatest();
  return el.scrollHeight - el.scrollTop - el.clientHeight < 80;
}
function scrollBuilderChat(force = false) {
  if (builderChatScroll) return builderChatScroll.scrollToLatest({ force });
  const el = $('chat');
  if (!el || (!force && !chatNearBottom())) return false;
  el.scrollTop = el.scrollHeight;
  return true;
}
function syncBuilderChatOnReturn() {
  if (document.visibilityState === 'hidden') return;
  requestAnimationFrame(() => {
    if (document.visibilityState !== 'hidden') builderChatScroll?.onReturn();
  });
}
function maybeJump() {
  const el = $('chat');
  $('jumpDown').hidden = chatNearBottom() || el.scrollHeight <= el.clientHeight + 20;
}
function project() { return state.projects.find((p) => p.id === state.projectId) || null; }
function actionText(action) { return ({ build:'Build the app', run:'Run the app', improve:'Improve the app', edit:'Edit the app', analyze:'Check the app', diagnose:'Diagnose the app', upgrade:'Inspect & upgrade', publish:'Prepare the release', sandbox:'Test the sandbox' })[action] || action; }

async function loadStatus() {
  try {
    const s = await api('/api/status'); state.settings = s;
  } catch {}
}
function modelRef(c, m) { return `${c.provider}:${m.id}`; }
const _tierRankClient = (id = '') => {
  const n = String(id || '').replace(/^models\//, '').toLowerCase();
  if (/(?:^|[\/\-_:.])(flash-lite|lite|nano|tiny|micro|7b|8b|14b|phi-?2|phi-?3|tinyllama|koboldcpp|command-light)(?:$|[\/\-_:.])/i.test(n)) return { tier: 'C', rank: 1 };
  if (/(?:^|[\/\-_:.])(claude-(?:opus|sonnet)-4|opus-4|sonnet-4|gpt-5|gemini-2\.5-pro|gemini-3(?:\.\d+)?-pro|deepseek-(?:chat|v3|v4(?!-flash-lite))|grok-4|qwen3-coder-(?:480b|235b|plus|max|large)|kimi-k2|glm-4\.6)(?:$|[\/\-_:.a-z0-9])/i.test(n) && !/(?:^|[\/\-_:.])(mini|nano|lite|haiku)(?:$|[\/\-_:.])/i.test(n)) return { tier: 'S', rank: 4 };
  if (/(?:^|[\/\-_:.])(mini|haiku|mistral-small|ministral|30b|32b|24b|gemini-2\.0-flash(?!-lite)|gpt-oss-20b|deepseek-v4-flash(?!-lite))(?:$|[\/\-_:.])/i.test(n)) return { tier: 'B', rank: 2 };
  if (/(?:^|[\/\-_:.])(gemini-2\.5-flash(?!-lite)|gemini-3(?:\.\d+)?-flash(?!-lite)|gpt-4\.1(?!-mini|-nano)|gpt-4o(?!-mini)|gpt-oss-120b|qwen3-(?:235b|coder)|llama-3\.3-70b|llama-4-(?:maverick|scout)|mistral-large|devstral|codestral|claude-(?:3\.5|3\.7)-sonnet|grok-3|o3|o4)(?:$|[\/\-_:.a-z0-9])/i.test(n)) return { tier: 'A', rank: 3 };
  return { tier: 'B', rank: 2 };
};

function buildClientInterleavedModels(hub) {
  if (Array.isArray(hub?.availableModels) && hub.availableModels.length > 0) {
    return hub.availableModels;
  }
  const buckets = { S: new Map(), A: new Map(), B: new Map(), C: new Map() };
  const seen = new Set();
  for (const c of (hub?.connections || [])) {
    if (!c || c.status === 'INVALID' || c.healthState === 'AUTH_ERROR' || !c.provider) continue;
    for (const raw of (c.models || [])) {
      const m = typeof raw === 'string' ? { id: raw } : raw;
      const id = String(m?.id || '').replace(/^models\//, '').trim();
      if (!id || m?.deprecated) continue;
      const dk = `${String(c.provider).toLowerCase()}:${id.toLowerCase()}`;
      if (seen.has(dk)) continue;
      seen.add(dk);
      const { tier, rank } = _tierRankClient(id);
      const pk = String(c.provider).toLowerCase();
      if (!buckets[tier].has(pk)) buckets[tier].set(pk, []);
      buckets[tier].get(pk).push({
        ref: `${c.provider}:${id}`,
        connId: c.id || c.provider,
        model: id,
        displayName: m?.displayName || id,
        provider: c.provider,
        providerName: c.name || c.provider,
        tier,
        tierRank: rank,
        verified: m?.verified === true,
        available: m?.available !== false,
        coolingUntil: null,
        tools: true,
        manual: Boolean(m?.manual === true || m?.source === 'manual'),
        status: m?.verified === true ? 'verified' : 'ready',
      });
    }
  }
  const out = [];
  for (const t of ['S', 'A', 'B', 'C']) {
    const groups = Array.from(buckets[t].values());
    const max = groups.reduce((acc, g) => Math.max(acc, g.length), 0);
    for (let i = 0; i < max; i += 1) {
      for (const g of groups) if (i < g.length) out.push(g[i]);
    }
  }
  return out;
}

function modelPickerTierLabel(tier) {
  const k = { S: 'ai.tierS', A: 'ai.tierA', B: 'ai.tierB', C: 'ai.tierC' }[tier] || 'ai.tierB';
  const fb = { S: 'Flagship', A: 'Strong', B: 'Balanced', C: 'Light' }[tier] || 'Balanced';
  return uiT(k, fb);
}

function isWeakLockedModel(active) {
  if (!active) return false;
  const tier = String(active.tier || _tierRankClient(active.model || '').tier || '').toUpperCase();
  return tier === 'C' || /\blite\b|flash-lite/i.test(String(active.model || ''));
}

function formatPickerModelTrigger(hub, models) {
  const btn = $('aiModelBtn');
  const tierEl = $('aiModelBtnTier');
  const labelEl = $('aiModelBtnLabel');
  const lockEl = $('aiModelBtnLock');
  if (!btn || !labelEl) return;
  const locked = Boolean(hub?.lockPreferredModel && hub?.preferredModel);
  const selectedRef = locked ? String(hub.preferredModel) : '';
  state.selectedModelRef = selectedRef;
  const active = selectedRef
    ? (models.find((m) => m.ref === selectedRef) || {
      ref: selectedRef,
      model: selectedRef.split(':').slice(1).join(':') || selectedRef,
      providerName: selectedRef.split(':')[0] || '',
      tier: _tierRankClient(selectedRef.split(':').slice(1).join(':') || selectedRef).tier,
    })
    : null;
  if (active) {
    const weakLocked = isWeakLockedModel(active);
    if (tierEl) {
      tierEl.className = `aiTierBadge aiTier${esc(active.tier || 'B')}`;
      tierEl.textContent = active.tier || 'B';
    }
    labelEl.textContent = active.model;
    if (lockEl) lockEl.hidden = false;
    btn.classList.toggle('is-weak-locked', weakLocked);
    btn.title = weakLocked
      ? `${active.providerName || active.provider || ''} · ${active.model} (${uiT('ai.lockedBadge', 'Locked')} · ${uiT('ai.tierC', 'Light')}) — ${uiT('ai.lockedHintNext', 'No fallback model was used. Pick another model or switch back to Auto to continue.')}`
      : `${active.providerName || active.provider || ''} · ${active.model} (${uiT('ai.lockedBadge', 'Locked')})`;
  } else {
    if (tierEl) {
      tierEl.className = 'aiTierBadge aiTierAuto';
      tierEl.textContent = 'AI';
    }
    const rawAuto = uiT('ai.autoLabel', 'AI: Auto');
    labelEl.textContent = rawAuto.replace(/^(?:AI|IA|KI|الذكاء الاصطناعي)\s*[:：]\s*/i, '') || rawAuto;
    if (lockEl) lockEl.hidden = true;
    btn.classList.remove('is-weak-locked');
    btn.title = uiT('ai.autoDesc', 'Pick the strongest available model automatically');
  }
}

let modelEditorCtx = null;

function showModelStatus(msg, isError = false) {
  const bar = $('aiModelStatusBar');
  if (!bar) return;
  const text = String(msg || '').trim();
  if (!text) {
    bar.hidden = true;
    bar.textContent = '';
    bar.classList.remove('is-error', 'is-warn');
    return;
  }
  bar.textContent = text;
  bar.classList.toggle('is-error', Boolean(isError));
  bar.classList.remove('is-warn');
  bar.hidden = false;
}

function getEditableConnections() {
  return (state.hubState?.connections || []).filter((c) => c && c.status !== 'INVALID' && c.provider);
}

function closeModelEditor() {
  const editor = $('aiModelEditor');
  if (editor) editor.hidden = true;
  modelEditorCtx = null;
}

function openModelEditor({ connId = '', provider = '', modelId = '', displayName = '', isEdit = false } = {}) {
  const editor = $('aiModelEditor');
  const titleEl = $('aiModelEditorTitle');
  const connSel = $('aiEditConn');
  const idEl = $('aiEditId');
  const nameEl = $('aiEditName');
  const delBtn = $('aiEditDeleteBtn');
  const conns = getEditableConnections();
  if (!editor || !connSel || !idEl || !nameEl) return;
  if (!conns.length) {
    showModelStatus(uiT('ai.noConnectedKeys', 'Connect an API key in Settings to list models.'), true);
    return;
  }
  connSel.innerHTML = conns.map((c) => (
    `<option value="${esc(c.id || c.provider)}" data-provider="${esc(c.provider)}">${esc(c.name || c.provider)} (${esc(c.provider)})</option>`
  )).join('');
  const match = conns.find((c) => (connId && c.id === connId) || (provider && c.provider === provider)) || conns[0];
  connSel.value = match.id || match.provider;
  connSel.disabled = Boolean(isEdit);
  idEl.value = String(modelId || '');
  nameEl.value = String(displayName && displayName !== modelId ? displayName : '');
  if (titleEl) {
    titleEl.textContent = isEdit
      ? uiT('ai.editModelTitle', 'Edit model')
      : uiT('ai.addModelTitle', 'Add model');
  }
  if (delBtn) delBtn.hidden = !isEdit;
  modelEditorCtx = {
    isEdit: Boolean(isEdit),
    connectionId: match.id || '',
    provider: match.provider || '',
    oldModelId: isEdit ? String(modelId || '') : '',
  };
  editor.hidden = false;
  showModelStatus('');
  setTimeout(() => { try { idEl.focus(); idEl.select(); } catch {} }, 10);
}

async function saveModelEditor() {
  const connSel = $('aiEditConn');
  const idEl = $('aiEditId');
  const nameEl = $('aiEditName');
  const saveBtn = $('aiEditSaveBtn');
  const modelId = String(idEl?.value || '').trim();
  if (!modelId) {
    showModelStatus(uiT('ai.modelIdRequired', 'Please enter a model ID.'), true);
    idEl?.focus();
    return;
  }
  const selectedOpt = connSel?.selectedOptions?.[0];
  const connectionId = String(modelEditorCtx?.connectionId || connSel?.value || '').trim();
  const provider = String(modelEditorCtx?.provider || selectedOpt?.dataset?.provider || '').trim();
  const displayName = String(nameEl?.value || '').trim();
  const oldModelId = String(modelEditorCtx?.oldModelId || '').trim();
  if (saveBtn) saveBtn.disabled = true;
  try {
    const res = await api('/api/ai/hub/models/upsert', {
      method: 'POST',
      body: JSON.stringify({ connectionId, provider, oldModelId, modelId, displayName, lockAfterSave: true }),
    });
    const hub = res?.hub || (await loadHub());
    if (hub) {
      renderHubList(hub);
      renderModelPicker(hub);
      renderModelSelectors(hub);
    }
    closeModelEditor();
    showModelStatus(uiT('ai.modelSavedNotice', 'Saved & locked to {model}.').replace('{model}', res?.model?.id || modelId), false);
  } catch (e) {
    showModelStatus(uiT('ai.modelSaveError', 'Could not save model: {error}').replace('{error}', e?.message || 'error'), true);
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
}

async function deleteModelEditor() {
  if (!modelEditorCtx?.isEdit || !modelEditorCtx?.oldModelId) return;
  const delBtn = $('aiEditDeleteBtn');
  if (delBtn) delBtn.disabled = true;
  const targetModel = modelEditorCtx.oldModelId;
  try {
    const res = await api('/api/ai/hub/models/delete', {
      method: 'POST',
      body: JSON.stringify({
        connectionId: modelEditorCtx.connectionId,
        provider: modelEditorCtx.provider,
        modelId: targetModel,
      }),
    });
    const hub = res?.hub || (await loadHub());
    if (hub) {
      renderHubList(hub);
      renderModelPicker(hub);
      renderModelSelectors(hub);
    }
    closeModelEditor();
    showModelStatus(uiT('ai.modelDeletedNotice', 'Removed {model} from list.').replace('{model}', targetModel), false);
  } catch (e) {
    showModelStatus(uiT('ai.modelSaveError', 'Could not save model: {error}').replace('{error}', e?.message || 'error'), true);
  } finally {
    if (delBtn) delBtn.disabled = false;
  }
}

async function refreshAllModelsFromKeys() {
  const btn = $('aiModelRefreshBtn');
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-spinning');
  }
  showModelStatus(uiT('ai.refreshingModels', 'Fetching latest models from your API keys…'), false);
  try {
    const res = await api('/api/ai/hub/refresh-all', { method: 'POST', body: JSON.stringify({}) });
    const hub = res?.hub || (await loadHub());
    if (hub) {
      renderHubList(hub);
      renderModelPicker(hub);
      renderModelSelectors(hub);
    }
    const checked = Number(res?.checked || 0);
    const total = Number(res?.totalModels ?? state.availableModels?.length ?? 0);
    if (checked === 0) {
      showModelStatus(uiT('ai.refreshNoKeys', 'No connected API keys to refresh.'), true);
    } else {
      const failed = Array.isArray(res?.results) ? res.results.filter((r) => r && r.ok === false).length : 0;
      let msg = uiT('ai.refreshDone', 'Updated {count} models from {checked} key(s).')
        .replace('{count}', String(total))
        .replace('{checked}', String(checked));
      if (failed > 0) msg += ` (${failed} failed)`;
      showModelStatus(msg, failed === checked);
    }
  } catch (e) {
    showModelStatus(uiT('ai.refreshError', 'Could not refresh models: {error}').replace('{error}', e?.message || 'error'), true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('is-spinning');
    }
  }
}

function renderModelPickerList(query = '') {
  const listEl = $('aiModelList');
  if (!listEl) return;
  const hub = state.hubState || {};
  const allModels = state.availableModels || [];
  const lockedRef = (hub.lockPreferredModel && hub.preferredModel) ? String(hub.preferredModel) : '';
  const q = String(query || '').trim().toLowerCase();
  const filtered = q
    ? allModels.filter((m) => {
      const hay = `${m.model} ${m.displayName || ''} ${m.provider || ''} ${m.providerName || ''} ${m.ref || ''} ${m.tier || ''} tier:${m.tier || ''}`.toLowerCase();
      return hay.includes(q);
    })
    : allModels;

  const items = [];
  if (!q || 'auto'.includes(q) || uiT('ai.autoLabel', 'AI: Auto').toLowerCase().includes(q)) {
    const isAutoSelected = !lockedRef;
    items.push(
      `<button type="button" class="aiModelItem${isAutoSelected ? ' is-selected' : ''}" role="option" aria-selected="${isAutoSelected}" data-ref="">`
      + `<span class="aiTierBadge aiTierAuto">AI</span>`
      + `<span class="aiModelItemBody">`
      + `<span class="aiModelItemName">${esc(uiT('ai.autoLabel', 'AI: Auto'))}</span>`
      + `<span class="aiModelItemMeta">${esc(uiT('ai.autoDesc', 'Pick the strongest available model automatically'))}</span>`
      + `</span>`
      + `<span class="aiModelItemRight">${isAutoSelected ? '✓' : ''}</span>`
      + `</button>`,
    );
  }

  const editAria = uiT('ai.editModelAria', 'Edit model');
  const manualTag = uiT('ai.manualTag', 'Manual');
  for (const m of filtered) {
    const isSel = lockedRef && m.ref === lockedRef;
    const statusCls = m.status === 'cooling' ? 'is-cooling' : (m.available === false ? 'is-unavailable' : (m.verified ? 'is-verified' : ''));
    const statusSym = m.status === 'cooling' ? '⏳' : (m.available === false ? '!' : (m.verified ? '✓' : '●'));
    const statusTxt = m.status === 'cooling'
      ? uiT('ai.statusCooling', 'Cooldown')
      : (m.verified ? uiT('ai.statusVerified', 'Verified') : uiT('ai.statusReady', 'Ready'));
    const meta = `${m.providerName || m.provider} · ${modelPickerTierLabel(m.tier)}${m.manual ? ` · ${manualTag}` : ''}`;
    items.push(
      `<div class="aiModelRow">`
      + `<button type="button" class="aiModelItem${isSel ? ' is-selected' : ''}${m.status === 'cooling' ? ' is-cooling' : ''}" role="option" aria-selected="${Boolean(isSel)}" data-ref="${esc(m.ref)}" data-provider="${esc(m.provider)}" data-model="${esc(m.model)}" data-provider-name="${esc(m.providerName || m.provider)}">`
      + `<span class="aiTierBadge aiTier${esc(m.tier || 'B')}">${esc(m.tier || 'B')}</span>`
      + `<span class="aiModelItemBody">`
      + `<span class="aiModelItemName">${esc(m.model)}</span>`
      + `<span class="aiModelItemMeta">${esc(meta)}</span>`
      + `</span>`
      + `<span class="aiModelItemRight" title="${esc(statusTxt)}">`
      + `<span class="aiModelStatusDot ${statusCls}">${statusSym}</span>`
      + `${isSel ? '<span>🔒</span>' : ''}`
      + `</span>`
      + `</button>`
      + `<button type="button" class="aiModelEditBtn" data-edit-conn="${esc(m.connId || '')}" data-edit-provider="${esc(m.provider || '')}" data-edit-model="${esc(m.model || '')}" data-edit-name="${esc(m.displayName || '')}" title="${esc(editAria)}" aria-label="${esc(editAria)}">✎</button>`
      + `</div>`,
    );
  }

  if (!allModels.length) {
    items.push(`<div class="aiModelEmpty">${esc(uiT('ai.noConnectedKeys', 'Connect an API key in Settings to list models.'))}</div>`);
  } else if (!filtered.length && q) {
    items.push(`<div class="aiModelEmpty">${esc(uiT('ai.noModelsMatch', 'No models match your search.'))}</div>`);
    if (getEditableConnections().length > 0) {
      const cleanQ = String(query || '').trim();
      const quickLbl = uiT('ai.quickAddModel', '＋ Add "{model}" manually').replace('{model}', cleanQ);
      items.push(`<button type="button" class="aiModelQuickAdd" data-quick-add="${esc(cleanQ)}">${esc(quickLbl)}</button>`);
    }
  }
  listEl.innerHTML = items.join('');
  state.modelPickerActiveIdx = -1;
  const statusBar = $('aiModelStatusBar');
  if (statusBar && !statusBar.classList.contains('is-error')) {
    const lockedModel = lockedRef
      ? (allModels.find((m) => m.ref === lockedRef) || { model: lockedRef.split(':').slice(1).join(':') || lockedRef })
      : null;
    const invalidConns = (state.hubState?.connections || []).filter((c) => c && (c.status === 'INVALID' || c.healthState === 'AUTH_ERROR'));
    if (lockedModel && isWeakLockedModel(lockedModel)) {
      const hintText = `${uiT('ai.lockedBadge', 'Locked')} · ${uiT('ai.tierC', 'Light')} (${lockedModel.model}). ${uiT('ai.lockedHintNext', 'No fallback model was used. Pick another model or switch back to Auto to continue.')}`;
      statusBar.classList.add('is-warn');
      statusBar.innerHTML = `<span>${esc(hintText)}</span> <button type="button" class="aiModelQuickAutoBtn" id="aiModelQuickAutoBtn">${esc(uiT('ai.autoLabel', 'AI: Auto'))}</button>`;
      statusBar.hidden = false;
      const qBtn = $('aiModelQuickAutoBtn');
      if (qBtn) qBtn.addEventListener('click', () => { selectModelFromPicker(''); }, { once: true });
    } else if (invalidConns.length > 0) {
      const provs = [...new Set(invalidConns.map((c) => c.provider).filter(Boolean))].join(', ');
      statusBar.classList.add('is-warn');
      statusBar.textContent = `⚠ ${invalidConns.length} invalid API key(s) paused (${provs}). Update or remove in Settings.`;
      statusBar.hidden = false;
    } else if (statusBar.classList.contains('is-warn')) {
      statusBar.classList.remove('is-warn');
      statusBar.hidden = true;
      statusBar.textContent = '';
    }
  }
}

function renderModelPicker(hub) {
  state.hubState = hub || {};
  const rows = (hub?.connections || []).filter((c) => c && c.status !== 'INVALID' && c.provider);
  state.hasUsableAi = rows.some((c) => c.status === 'VERIFIED' || (Array.isArray(c.models) && c.models.length > 0));
  const models = buildClientInterleavedModels(hub);
  state.availableModels = models;
  formatPickerModelTrigger(hub, models);
  const searchEl = $('aiModelSearch');
  if (searchEl) searchEl.placeholder = uiT('ai.searchPlaceholder', 'Search model or provider…');
  const refreshBtn = $('aiModelRefreshBtn');
  if (refreshBtn) {
    const rTitle = uiT('ai.refreshModels', 'Refresh latest models from API keys');
    refreshBtn.title = rTitle;
    refreshBtn.setAttribute('aria-label', rTitle);
  }
  const countEl = $('aiModelCount');
  if (countEl) {
    countEl.textContent = uiT('ai.modelCount', '{count} models').replace('{count}', String(models.length));
  }
  const addBtn = $('aiModelAddBtn');
  if (addBtn) addBtn.textContent = uiT('ai.addModelBtn', '＋ Add model');
  const manageBtn = $('aiModelManageBtn');
  if (manageBtn) manageBtn.textContent = uiT('ai.manageLabel', '＋ Add / manage AI…');
  const idEl = $('aiEditId');
  if (idEl) idEl.placeholder = uiT('ai.modelIdPlaceholder', 'Model ID (e.g. gemini-2.5-pro)');
  const nameEl = $('aiEditName');
  if (nameEl) nameEl.placeholder = uiT('ai.modelNamePlaceholder', 'Display name (optional)');
  const saveBtn = $('aiEditSaveBtn');
  if (saveBtn) saveBtn.textContent = uiT('ai.saveAndUseModel', 'Save & use');
  const delBtn = $('aiEditDeleteBtn');
  if (delBtn) delBtn.textContent = uiT('ai.deleteModel', 'Delete');
  const cancelBtn = $('aiEditCancelBtn');
  if (cancelBtn) cancelBtn.textContent = uiT('ai.cancel', 'Cancel');
  syncAutoTierControl(hub);
  renderModelPickerList(searchEl?.value || '');
}
function syncAutoTierControl(hub) {
  const sel = $('aiAutoTierSelect');
  const lbl = $('aiAutoTierLabel');
  const hint = $('aiAutoTierHint');
  const tier = ['medium', 'strong', 'max'].includes(String(hub?.autoTier || '').toLowerCase())
    ? String(hub.autoTier).toLowerCase()
    : 'medium';
  if (lbl) lbl.textContent = uiT('ai.autoTier.label', 'AI: Auto level');
  if (sel) {
    const opts = [
      ['medium', uiT('ai.autoTier.medium', 'Medium — Free accounts')],
      ['strong', uiT('ai.autoTier.strong', 'Strong — Balanced')],
      ['max', uiT('ai.autoTier.max', 'Max — Paid accounts')],
    ];
    opts.forEach(([val, text]) => {
      const opt = sel.querySelector(`option[value="${val}"]`);
      if (opt) opt.textContent = text;
    });
    sel.value = tier;
  }
  if (hint) {
    const hintKey = tier === 'medium'
      ? 'ai.autoTier.hintMedium'
      : (tier === 'strong' ? 'ai.autoTier.hintStrong' : 'ai.autoTier.hintMax');
    const fallback = tier === 'medium'
      ? 'Prefers balanced → light models; uses strong for planning. Recommended for free accounts.'
      : (tier === 'strong'
        ? 'Prefers strong models; flagship for planning if available, falls back to balanced on quota.'
        : 'Prefers flagship models; falls back to strong / balanced on quota. Recommended for paid accounts.');
    hint.textContent = uiT(hintKey, fallback);
  }
}
async function setAutoTierFromPicker(tier) {
  const clean = ['medium', 'strong', 'max'].includes(String(tier || '').toLowerCase()) ? String(tier).toLowerCase() : 'medium';
  const sel = $('aiAutoTierSelect');
  if (sel) sel.disabled = true;
  try {
    const res = await api('/api/ai/hub/routing', {
      method: 'POST',
      body: JSON.stringify({ autoTier: clean }),
    });
    const hub = res?.hub || (await loadHub());
    if (hub) {
      state.hubState = hub;
      syncAutoTierControl(hub);
    }
    const labelKey = clean === 'medium' ? 'ai.autoTier.medium' : (clean === 'strong' ? 'ai.autoTier.strong' : 'ai.autoTier.max');
    add('system', uiT('ai.autoTier.saved', 'AI Auto level set to {tier}.').replace('{tier}', uiT(labelKey, clean)), { force: true, ephemeral: true });
  } catch (e) {
    add('system', uiT('ai.modelSwitchError', 'Could not switch AI model: {error}').replace('{error}', e?.message || 'error'), { force: true, ephemeral: true });
  } finally {
    if (sel) sel.disabled = false;
  }
}
function renderProviderSelector(hub) { return renderModelPicker(hub); }

function positionModelPopover() {
  const btn = $('aiModelBtn');
  const pop = $('aiModelPopover');
  if (!btn || !pop || pop.hidden) return;
  const vv = window.visualViewport;
  const vw = Math.round(vv?.width || window.innerWidth || 1024);
  const vh = Math.round(vv?.height || window.innerHeight || 720);
  const vvTop = Math.round(vv?.offsetTop || 0);
  const rect = btn.getBoundingClientRect();
  const gap = 6;
  const pad = 8;
  const spaceBelow = (vvTop + vh) - rect.bottom - gap - pad;
  const spaceAbove = rect.top - vvTop - gap - pad;
  const openAbove = spaceBelow < 180 && spaceAbove > spaceBelow;
  const maxH = Math.max(140, Math.min(440, Math.floor(openAbove ? spaceAbove : spaceBelow)));
  const top = openAbove
    ? Math.max(vvTop + pad, Math.round(rect.top - gap - maxH))
    : Math.max(vvTop + pad, Math.min(vvTop + vh - pad - 120, Math.round(rect.bottom + gap)));
  pop.style.position = 'fixed';
  pop.style.top = `${top}px`;
  pop.style.maxHeight = `${maxH}px`;
  if (vw <= 1023) {
    pop.style.left = `${pad}px`;
    pop.style.right = `${pad}px`;
    pop.style.width = 'auto';
  } else {
    const popW = Math.min(360, vw - pad * 2);
    const isRtl = document.documentElement.dir === 'rtl';
    const rawLeft = isRtl ? rect.left : (rect.right - popW);
    const left = Math.max(pad, Math.min(vw - pad - popW, Math.round(rawLeft)));
    pop.style.left = `${left}px`;
    pop.style.right = 'auto';
    pop.style.width = `${popW}px`;
  }
}

function closeModelPicker({ focusTrigger = false } = {}) {
  const btn = $('aiModelBtn');
  const pop = $('aiModelPopover');
  closeModelEditor();
  if (pop) pop.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
  if (focusTrigger && btn) btn.focus();
}

function openModelPicker() {
  const btn = $('aiModelBtn');
  const pop = $('aiModelPopover');
  const search = $('aiModelSearch');
  if (!pop || !btn) return;
  pop.hidden = false;
  btn.setAttribute('aria-expanded', 'true');
  positionModelPopover();
  renderModelPickerList(search?.value || '');
  const isShortTouchLandscape = Boolean(
    window.innerHeight <= 520 && window.matchMedia?.('(pointer: coarse)')?.matches
  );
  if (!isShortTouchLandscape) {
    setTimeout(() => { try { search?.focus(); search?.select(); } catch {} }, 10);
  }
}

async function selectModelFromPicker(ref, provider = '', model = '', providerName = '') {
  const btn = $('aiModelBtn');
  closeModelPicker();
  if (btn) btn.disabled = true;
  try {
    const isAuto = !ref;
    const payload = isAuto
      ? { preferredProvider: '', preferredModel: '', preferredModels: [], lockPreferredModel: false, routingMode: 'AUTO' }
      : { preferredProvider: provider, preferredModel: ref, preferredModels: [ref], lockPreferredModel: true, routingMode: 'MANUAL' };
    const res = await api('/api/ai/hub/routing', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const hub = res?.hub || (await loadHub());
    if (hub) {
      renderHubList(hub);
      renderModelPicker(hub);
      renderModelSelectors(hub);
    }
    if (isAuto) {
      add('system', uiT('ai.modelAutoNotice', 'AI Model: Auto (automatically uses the strongest available model).'), { force: true, ephemeral: true });
    } else {
      const display = providerName ? `${providerName} · ${model || ref}` : (model || ref);
      const msg = uiT('ai.modelLockedNotice', 'Locked to {model}. Only this model will be used; if it runs out of quota or errors, work stops safely with a clear report.')
        .replace('{model}', display);
      add('system', msg, { force: true, ephemeral: true });
    }
  } catch (e) {
    const msg = uiT('ai.modelSwitchError', 'Could not switch AI model: {error}')
      .replace('{error}', e?.message || 'error');
    add('system', msg, { force: true, ephemeral: true });
  } finally {
    if (btn) btn.disabled = false;
  }
}

function fillModelOptionsFromList(models, provider) {
  const list = $('hubModelOptions');
  const input = $('hubModel');
  if (!list) return;
  const p = provider || $('hubProvider')?.value || 'ai';
  const opts = (models || []).map((m) => {
    const id = typeof m === 'string' ? m : (m.id || m.name || '');
    if (!id) return '';
    const value = id.includes(':') ? id : `${p}:${id}`;
    return `<option value="${esc(value)}">${esc(id)}</option>`;
  }).filter(Boolean);
  // Merge with existing options
  const seen = new Set();
  const merged = [];
  for (const html of opts) {
    const v = html.match(/value="([^"]*)"/)?.[1];
    if (v && !seen.has(v)) { seen.add(v); merged.push(html); }
  }
  for (const o of Array.from(list.options || [])) {
    if (o.value && !seen.has(o.value)) { seen.add(o.value); merged.push(`<option value="${esc(o.value)}">${esc(o.label || o.value)}</option>`); }
  }
  list.innerHTML = merged.join('');
  if (input && !input.value && models?.[0]) {
    const id = typeof models[0] === 'string' ? models[0] : models[0].id;
    if (id) input.value = id.includes(':') ? id : `${p}:${id}`;
  }
}

function renderModelSelectors(hub) {
  const list = $('hubModelOptions');
  const input = $('hubModel');
  if (!list && !input) return;
  const all = [];
  for (const c of (hub?.connections || [])) {
    const name = c.name || c.provider || 'provider';
    const models = (c.models || []).slice().sort((a, b) => Number(!!b.verified) - Number(!!a.verified));
    for (const m of models) {
      if (!m?.id) continue;
      all.push({ value: modelRef(c, m), label: `${name} · ${m.id}${m.verified ? '' : ''}` });
    }
  }
  if (list) {
    list.innerHTML = all.map((x) => `<option value="${esc(x.value)}">${esc(x.label)}</option>`).join('');
  }
  // Keep select-style compatibility if hubModel is still a <select>
  if (input && input.tagName === 'SELECT') {
    const current = input.value;
    input.innerHTML = `<option value="">Select model</option>` + all.map((x) => `<option value="${esc(x.value)}">${esc(x.label)}</option>`).join('');
    if (all.some((x) => x.value === current)) input.value = current;
  }
}
async function loadHub() {
  try {
    const hub = await api('/api/ai/hub');
    renderHubList(hub); renderProviderSelector(hub); renderModelSelectors(hub);
    if ($('hubModel')) {
      const pref = hub.preferredModels?.[0] || '';
      if (pref) $('hubModel').value = pref;
    }
    return hub;
  } catch (e) { if ($('settingsState')) $('settingsState').textContent = e.message; return null; }
}
function rememberProject(id) {
  try {
    if (id) localStorage.setItem('paf.projectId', id);
    else localStorage.removeItem('paf.projectId');
  } catch {}
}
function savedProjectId() {
  try {
    const q = new URLSearchParams(location.search).get('p');
    if (q) return q;
    return localStorage.getItem('paf.projectId');
  } catch { return null; }
}
async function loadProjects() {
  state.projects = await api('/api/projects');
  const select = $('projectSelect');
  const newAppLabel = typeof uiT === 'function' ? uiT('project.newApp', 'New app') : 'New app';
  select.innerHTML = `<option value="">${esc(newAppLabel)}</option>` + state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  select.value = state.projectId || '';
}

function renderImproveResume(session) {
  if (!session || !state.projectId) return;
  const box = document.createElement('div'); box.className = 'msg system';
  const title = document.createElement('div'); title.style.fontWeight = '600';
  title.textContent = (typeof uiT === 'function' ? uiT('resume.improvePaused', '⏸ Improve paused — request is saved') : '⏸ Improve paused — request is saved');
  box.appendChild(title);
  const body = document.createElement('div'); body.className = 'small';
  body.textContent = String(session.feedback || session.reason || '').slice(0, 400);
  body.style.whiteSpace = 'pre-wrap'; box.appendChild(body);
  const row = document.createElement('div'); row.className = 'actionCard';
  const resume = document.createElement('button'); resume.className = 'primary'; resume.textContent = (typeof uiT === 'function' ? uiT('resume.continueImprove', '▶ Continue Improve') : '▶ Continue Improve');
  resume.onclick = async () => {
    if (state.busy) return;
    setBusy(true, 'Continuing Improve…');
    try {
      const r = await api(`/api/projects/${state.projectId}/improve/resume`, { method: 'POST', body: '{}' });
      watch(r.jobId);
    } catch (e) { handleJobActionError(e); }
  };
  row.appendChild(resume); box.appendChild(row);
  const stick = chatNearBottom();
  $('chat').appendChild(box); if (stick) scrollBuilderChat(true);
}

function renderUpgradeSession(session) {
  if (!session) return;
  const reason = String(session.lastError?.message || session.pauseReason || '').slice(0, 200);
  const key = [session.status, session.currentStep || '', reason, (session.completedSteps || []).join(',')].join('|');
  // One card only — openProject + job.done both used to append duplicates
  if (state._upgradeSessionKey === key) return;
  state._upgradeSessionKey = key;
  document.querySelectorAll('.msg.ai.upgradeSessionCard').forEach((el) => el.remove());
  const box = document.createElement('div'); box.className = 'msg ai upgradeSessionCard';
  const title = document.createElement('div'); title.style.fontWeight = '700';
  const terminal = ['completed', 'completed_no_change', 'rolled_back'].includes(String(session.status || ''));
  const canResume = session.resumable !== false && !terminal;
  title.textContent = (session.status === 'paused' || session.lastError)
    ? '⏸ Upgrade paused — work is saved'
    : '🔧 Upgrade progress';
  box.appendChild(title);
  const body = document.createElement('div'); body.className = 'small';
  const completed = (session.completedSteps || []).join(', ') || 'none';
  const files = (session.changedFiles || []).join(', ') || 'none';
  body.textContent = `Step: ${session.currentStep || '—'}\nCompleted: ${completed}\nFiles changed: ${files}${reason ? `\nPause reason: ${reason}` : ''}`;
  body.style.whiteSpace = 'pre-wrap'; box.appendChild(body);
  const row = document.createElement('div'); row.className = 'actionCard';
  if (canResume) {
    const resume = document.createElement('button'); resume.className = 'primary'; resume.textContent = (typeof uiT === 'function' ? uiT('resume.continueUpgrade', '▶ Continue Upgrade') : '▶ Continue Upgrade');
    resume.onclick = async () => {
      if (state.busy) return;
      state._upgradeSessionKey = null; // allow a fresh card after resume
      setBusy(true, 'Continuing Upgrade from the saved plan…');
      try { const r = await api(`/api/projects/${state.projectId}/upgrade/resume`, { method: 'POST', body: '{}' }); watch(r.jobId); }
      catch (e) { handleJobActionError(e); }
    };
    row.appendChild(resume);
  }
  const stick = chatNearBottom();
  box.appendChild(row); $('chat').appendChild(box); if (stick) scrollBuilderChat(true);
}

async function openProject(id, announce = true) {
  state.projectId = id; state.pendingPlan = null; rememberProject(id); await loadProjects();
  try { window.dispatchEvent(new CustomEvent('paf-builder-project-changed', { detail: { projectId: id || null } })); } catch {}
  const p = await api(`/api/projects/${id}`);
  if (announce) { $('chat').innerHTML = ''; builderChatScroll?.setFollowingLatest(true); state._upgradeSessionKey = null; }
  const recent = Array.isArray(p.releases) ? p.releases : [];
  // Refresh/reconnect must use the authoritative current-job endpoint first. The
  // activity list is historical and can lag while a long Publish is still running.
  const currentJob = await api(`/api/jobs/current?projectId=${encodeURIComponent(id)}`).catch(() => null);
  if (currentJob?.active && currentJob.jobId) {
    add('system', `↻ ${currentJob.type || 'action'} is still running · ${currentJob.stage || 'working'}`);
    watch(currentJob.jobId);
  }
  const activity = await api(`/api/activity?projectId=${encodeURIComponent(id)}`).catch(() => ({items:[]}));
  const running = !currentJob?.active ? activity.items?.find((x) => x.running) : null;
  if (running) { add('system', `↻ ${running.type} is still running · ${running.stage || 'working'}`); watch(running.id); }
  const last = activity.items?.find((x) => !x.running);
  if (last?.status === 'failed' && last.error) add('system', `⚠ Last issue: ${String(last.error).split('\n')[0].slice(0, 220)}`);
  if (announce) {
    if (p.chat?.length) p.chat.forEach((m) => add(m.role === 'user' ? 'user' : m.role === 'assistant' ? 'ai' : 'system', m.message, { ephemeral: true, noTools: m.role !== 'assistant' && m.role !== 'ai' }));
    else add('ai', String(p.status || '').startsWith('UPGRADE')
      ? `Upgrade Workshop is open for ${p.name}. Tell me what you want to improve.`
      : `I’m ready to build ${p.name}. Tell me what you want next.`);
  }
  if (p.orchestratorPlan?.steps?.length) {
    let savedEvents = [];
    if (currentJob?.jobId) {
      const fullJob = await api(`/api/jobs/${currentJob.jobId}`).catch(() => null);
      if (Array.isArray(fullJob?.events)) {
        savedEvents = fullJob.events.filter((ev) => !window.PAFProgressChecklist?.isPlanChecklistText(ev.stage, ev.message));
        state.jobEvents[currentJob.jobId] = savedEvents.slice(-200);
      }
      if (fullJob?.currentAction) state.latestJobMeta[currentJob.jobId] = { currentAction: fullJob.currentAction };
    }
    renderOrchestratorCard(p.orchestratorPlan, {
      jobId: p.orchestratorPlan.jobId || currentJob?.jobId || null,
      events: savedEvents,
      currentAction: p.orchestratorPlan.currentAction || state.latestJobMeta?.[currentJob?.jobId]?.currentAction,
      jobStatus: p.orchestratorPlan.status,
    });
  }
  if (p.workPlan?.steps?.length && !p.orchestratorPlan?.steps?.length) renderWorkPlan(p.workPlan);
  const savedSecurityScan = Number(p.security?.critical) > 0 ? p.security : p.tests?.scan;
  if (Number(savedSecurityScan?.critical) > 0) {
    renderSecurityRepairAction(savedSecurityScan);
  } else {
    const savedSecurityReport = [
      ...(p.workPlan?.steps || []).map((step) => step.error || ''),
      p.workPlan?.handoff || '',
      ...(p.chat || []).filter((message) => message.role === 'assistant').slice(-20).map((message) => String(message.message || '')),
    ].reverse().find((text) => /RELEASE_SECURITY_BLOCKED|high-impact security issue|high-impact findings|security issue\(s\) must be fixed|public-release security gate/i.test(text));
    if (savedSecurityReport) renderRepairAction(savedSecurityReport);
  }
  if (p.upgradeSession && (p.upgradeSession.resumable !== false) && !['completed','completed_no_change','rolled_back'].includes(String(p.upgradeSession.status||''))) renderUpgradeSession(p.upgradeSession);
  if (p.actionSession && p.actionSession.resumable && p.actionSession.type === 'improve' && p.actionSession.status === 'paused') renderImproveResume(p.actionSession);
  try { renderIncompleteBanner(p); } catch {}

  if (Array.isArray(p.workHistory) && p.workHistory.length) renderWorkHistory(p.workHistory);
  if (p.verificationSummary) renderVerificationCard(p.verificationSummary);
  if (announce) add('system', `Project: ${p.name}`);
  setLive(p.runtime?.status === 'passed');
  if (typeof window.pafRefreshSplitPreview === 'function') window.pafRefreshSplitPreview(p, { force: true });
  if (announce) requestAnimationFrame(() => scrollBuilderChat(true));
}
const PLAN_APPROVAL_RE = /^(?:ok|okay|oke|duyệt|duyet|đồng ý|dong y|triển khai|trien khai|bắt đầu|bat dau|làm đi|lam di|chốt|chot|approve|approved|proceed|go ahead|yes|start|build it|do it)[.!?\s]*$/i;
const PLAN_REVISION_CUE_RE = /(?:^|[\s,.;:!?])(?:s[uử]a\s+(?:l[aạ]i\s+)?(?:k[eế]\s+ho[aạ]ch|plan|b[uư][oớ]c)|c[aậ]p\s+nh[aậ]t\s+(?:k[eế]\s+ho[aạ]ch|plan)|b[oổ]\s+sung\s+(?:v[aà]o\s+)?(?:k[eế]\s+ho[aạ]ch|plan|b[uư][oớ]c)|th[eê]m\s+(?:v[aà]o\s+)?(?:k[eế]\s+ho[aạ]ch|plan|b[uư][oớ]c)|th[eê]m\s+n[uữ]a\s+l[aà]|ngo[aà]i\s+ra\s+(?:th[eê]m|c[oò]n)|revise\s+(?:the\s+)?plan|update\s+(?:the\s+)?plan|modify\s+(?:the\s+)?plan|add\s+to\s+(?:the\s+)?plan|revisi\s+rencana)/iu;

function buildPlanDetailsDom(planData, isVi) {
  const wrap = document.createElement('div');
  wrap.className = 'orchPlanDetailsPanel';
  wrap.hidden = true;

  const details = planData.planDetails && typeof planData.planDetails === 'object' ? planData.planDetails : {};
  const tasks = Array.isArray(details.tasks) && details.tasks.length
    ? details.tasks
    : (Array.isArray(planData.mission?.tasks) ? planData.mission.tasks : []);
  const files = Array.isArray(details.files) && details.files.length
    ? details.files
    : [...new Set((planData.evidencePack?.targets || []).map((t) => t?.path).filter(Boolean))];
  const checks = Array.isArray(details.checks) ? details.checks : [];
  const extracted = Array.isArray(details.extractedItems) && details.extractedItems.length
    ? details.extractedItems
    : (Array.isArray(planData.nlu?.extractedItems) ? planData.nlu.extractedItems : []);
  const expectations = Array.isArray(details.expectations) && details.expectations.length
    ? details.expectations
    : (Array.isArray(planData.nlu?.expectations) ? planData.nlu.expectations : []);
  const inspected = Array.isArray(details.inspectedSources) && details.inspectedSources.length
    ? details.inspectedSources
    : (Array.isArray(planData.toolTrace) ? planData.toolTrace.filter((t) => t?.ok).map((t) => t.tool) : []);

  const addSection = (heading, lines = []) => {
    const clean = (lines || []).map((x) => String(x || '').trim()).filter(Boolean);
    if (!clean.length) return;
    const sec = document.createElement('div');
    sec.className = 'orchPlanDetailsSection';
    const h = document.createElement('div');
    h.className = 'orchPlanDetailsHeading';
    h.textContent = heading;
    sec.appendChild(h);
    const ul = document.createElement('ul');
    ul.className = 'orchPlanDetailsList';
    clean.forEach((line) => {
      const li = document.createElement('li');
      li.textContent = line;
      ul.appendChild(li);
    });
    sec.appendChild(ul);
    wrap.appendChild(sec);
  };

  addSection(
    uiT('plan.detailsUnderstood', isVi ? 'Ý chính AI đã hiểu từ yêu cầu của bạn' : 'What AI understood from your request'),
    [
      details.understoodGoal || planData.nlu?.understoodSummary || planData.displayMessage || '',
      extracted.length ? `${isVi ? 'Chi tiết cụ thể' : 'Requested items'}: ${extracted.join(', ')}` : '',
      details.selectedElementLabel ? `${isVi ? 'Phần tử đã chọn trên Preview' : 'Selected Preview element'}: ${details.selectedElementLabel}` : '',
      ...expectations,
    ],
  );

  if (tasks.length) {
    addSection(
      uiT('plan.detailsSteps', isVi ? 'Các bước kỹ thuật dự kiến' : 'Planned technical steps'),
      tasks.map((t, i) => {
        const tgt = Array.isArray(t.targets) && t.targets.length ? ` [${t.targets.slice(0, 4).join(', ')}]` : '';
        const goalTxt = t.goal && t.goal !== t.title ? ` — ${t.goal}` : '';
        return `${i + 1}. ${t.title || ''}${goalTxt}${tgt}`;
      }),
    );
  }

  if (details.templateChoice?.templateId || details.keepModifyAdd) {
    const tplLines = [];
    if (details.templateChoice?.templateId) {
      tplLines.push(`${isVi ? 'Template đã chọn' : 'Selected template'}: ${details.templateChoice.templateId}${details.inspectionMode ? ` (${details.inspectionMode})` : ''}`);
    }
    const kma = details.keepModifyAdd;
    if (kma?.keep?.length) tplLines.push(`${isVi ? 'Giữ nguyên' : 'Keep'}: ${kma.keep.slice(0, 6).join(', ')}`);
    if (kma?.modify?.length) tplLines.push(`${isVi ? 'Sửa đổi' : 'Modify'}: ${kma.modify.slice(0, 6).join(', ')}`);
    if (kma?.add?.length) tplLines.push(`${isVi ? 'Thêm mới' : 'Add'}: ${kma.add.slice(0, 6).join(', ')}`);
    if (tplLines.length) {
      addSection(
        uiT('plan.detailsTemplate', isVi ? 'Khung mẫu & phạm vi Giữ / Sửa / Thêm' : 'Template & Keep / Modify / Add'),
        tplLines,
      );
    }
  }

  addSection(
    uiT('plan.detailsFiles', isVi ? 'File / phạm vi dự kiến sửa' : 'Files & modules in scope'),
    files.length ? files : (details.screens?.length ? details.screens : []),
  );

  addSection(
    uiT('plan.detailsChecks', isVi ? 'Tiêu chí kiểm tra sau khi tạo' : 'Verification checks after build'),
    checks.length
      ? checks
      : [isVi ? 'Kiểm tra cú pháp JS/HTML/CSS, khởi chạy ứng dụng và xác nhận thay đổi trên Preview.' : 'Verify syntax, app runtime, and visual behavior in Preview.'],
  );

  if (inspected.length) {
    addSection(
      uiT('plan.detailsInspected', isVi ? 'Công cụ AI đã đọc kiểm tra trước' : 'Sources inspected before planning'),
      [[...new Set(inspected)].join(', ')],
    );
  }

  if (!wrap.children.length) {
    const empty = document.createElement('div');
    empty.className = 'orchPlanDetailsSection';
    empty.textContent = planData.fullMessage || planData.planText || '';
    wrap.appendChild(empty);
  }
  return wrap;
}


/** Mission already approved/running by Coordinator — no manual approve needed. */
function isMissionAlreadyStarted(mission) {
  if (!mission || typeof mission !== 'object') return false;
  const st = String(mission.status || '').toLowerCase();
  if (st === 'running' || st === 'approved' || st === 'done') return true;
  if (mission.approval?.approvedByCoordinator === true) return true;
  if (mission.approval?.by === 'coordinator') return true;
  return false;
}

function resolveMissionPlanHash(mission) {
  if (!mission || typeof mission !== 'object') return '';
  return String(
    mission.planHash
    || mission.approval?.planHash
    || mission.brief?.planHash
    || ''
  ).trim();
}

function renderPlanApprovalCard(planData) {
  const chat = $('chat');
  if (!chat) return null;
  const isVi = (typeof uiLocale === 'function' ? uiLocale() : 'en').toLowerCase().startsWith('vi');
  // v1.46.0: Always render the Plan card directly inside the chat stream (no embedded host redirect)
  const card = document.createElement('div');
  card.className = 'msg ai orchPlanCard';
  card.dataset.planCardId = planData.id;

  const header = document.createElement('div');
  header.className = 'orchPlanHeader';
  const title = document.createElement('div');
  title.className = 'orchPlanTitle';
  const alreadyStarted = isMissionAlreadyStarted(planData.mission);
  title.textContent = alreadyStarted
    ? (isVi ? '🧭 AI Điều phối · Đang triển khai' : '🧭 AI Coordinator · Executing')
    : (isVi ? '🧭 AI Điều phối · Kế hoạch chờ duyệt' : '🧭 AI Coordinator · Plan awaiting approval');
  const meta = document.createElement('div');
  meta.className = 'orchPlanMeta';
  const provParts = [planData.provider, planData.model].filter(Boolean);
  meta.textContent = provParts.length ? provParts.join(' · ') : (isVi ? 'Chưa sửa file nào' : 'No files modified yet');
  header.appendChild(title);
  header.appendChild(meta);
  card.appendChild(header);

  const body = document.createElement('div');
  body.className = 'orchPlanBody';
  body.textContent = planData.planText || '';
  card.appendChild(body);

  const note = document.createElement('div');
  note.className = 'orchPlanNote';
  if (planData.memoryNote) {
    note.textContent = planData.memoryNote;
    card.appendChild(note);
  } else {
    note.hidden = true;
    card.appendChild(note);
  }

  const detailsPanel = buildPlanDetailsDom(planData, isVi);
  card.appendChild(detailsPanel);

  const actions = document.createElement('div');
  actions.className = 'orchPlanActions';

  const approveBtn = document.createElement('button');
  approveBtn.type = 'button';
  approveBtn.className = 'orchApproveBtn';
  approveBtn.textContent = alreadyStarted
    ? (isVi ? '▶ Đang chạy — theo dõi' : '▶ Running — follow')
    : (isVi ? '✓ Duyệt & Triển khai' : '✓ Approve & Build');
  if (alreadyStarted) {
    approveBtn.classList.add('is-running');
    // Auto-follow without requiring another click when card is shown defensively
    try {
      setTimeout(() => {
        if (state.pendingPlan && state.pendingPlan.id === planData.id && !state.busy) {
          executeApprovedPlan({ ...planData, autoRun: true }).catch(() => {});
        }
      }, 400);
    } catch {}
  }

  let cardAutoOn = Boolean(planData.autoRun) || alreadyStarted;
  const autoBtn = document.createElement('button');
  autoBtn.type = 'button';
  autoBtn.className = `orchAutoToggle${cardAutoOn ? ' is-on' : ''}`;
  autoBtn.setAttribute('aria-pressed', cardAutoOn ? 'true' : 'false');
  const syncCardAutoBtn = () => {
    autoBtn.classList.toggle('is-on', cardAutoOn);
    autoBtn.setAttribute('aria-pressed', cardAutoOn ? 'true' : 'false');
    autoBtn.innerHTML = `<span class="pvAutoDot" aria-hidden="true"></span><span>${cardAutoOn
      ? uiT('plan.autoOn', isVi ? '⚡ Auto: Bật' : '⚡ Auto: ON')
      : uiT('plan.autoOff', isVi ? '⚡ Auto: Tắt' : '⚡ Auto: OFF')}</span>`;
    autoBtn.title = cardAutoOn
      ? uiT('plan.autoOnHint', isVi ? 'Auto đang BẬT — sẽ tự chạy hết các bước. Bấm để tắt.' : 'Auto is ON — runs all steps automatically. Click to turn OFF.')
      : uiT('plan.autoOffHint', isVi ? 'Auto đang TẮT — bấm để bật tự động chạy hết kế hoạch.' : 'Auto is OFF — click to turn ON full auto run.');
  };
  syncCardAutoBtn();

  const detailsBtn = document.createElement('button');
  detailsBtn.type = 'button';
  detailsBtn.className = 'orchDetailsBtn';
  detailsBtn.setAttribute('aria-expanded', 'false');
  const syncDetailsBtn = () => {
    const open = !detailsPanel.hidden;
    detailsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    detailsBtn.classList.toggle('is-open', open);
    detailsBtn.textContent = open
      ? uiT('plan.hideDetails', isVi ? '🔼 Ẩn chi tiết' : '🔼 Hide details')
      : uiT('plan.details', isVi ? '🔎 Xem chi tiết' : '🔎 Details');
  };
  syncDetailsBtn();
  detailsBtn.onclick = () => {
    detailsPanel.hidden = !detailsPanel.hidden;
    syncDetailsBtn();
  };

  const reviseBtn = document.createElement('button');
  reviseBtn.type = 'button';
  reviseBtn.className = 'orchReviseBtn';
  reviseBtn.textContent = isVi ? '✎ Bổ sung / Sửa' : '✎ Add / Revise';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'orchCancelBtn';
  cancelBtn.textContent = uiT('plan.cancel', isVi ? '✕ Hủy' : '✕ Cancel');

  const resolveCard = (statusLabel, isCancelled = false) => {
    card.classList.add('resolved');
    actions.innerHTML = '';
    const badge = document.createElement('span');
    badge.className = `orchPlanStatusBadge${isCancelled ? ' cancelled' : ''}`;
    badge.textContent = statusLabel;
    actions.appendChild(badge);
    if (detailsPanel.children.length) {
      actions.appendChild(detailsBtn);
    }
  };

  approveBtn.onclick = async () => {
    if (state.busy || !state.pendingPlan || state.pendingPlan.id !== planData.id) return;
    const approved = { ...state.pendingPlan, autoRun: cardAutoOn };
    state.pendingPlan = null;
    state.activeJobAutoRun = cardAutoOn;
    resolveCard(cardAutoOn
      ? uiT('plan.autoRunStarted', isVi ? '⚡ Auto BẬT — đang chạy hết kế hoạch…' : '⚡ Auto ON — running full plan…')
      : (isVi ? '✓ Đã duyệt — đang triển khai…' : '✓ Approved — executing…'));
    if (cardAutoOn && approved.projectId) {
      api(`/api/panel/workspaces/${encodeURIComponent(approved.projectId)}/autonomy`, {
        method: 'PUT',
        body: JSON.stringify({ autonomyLevel: 'auto' }),
      }).catch(() => {});
    }
    await executeApprovedPlan(approved);
  };

  autoBtn.onclick = () => {
    if (state.busy || !state.pendingPlan || state.pendingPlan.id !== planData.id) return;
    cardAutoOn = !cardAutoOn;
    state.pendingPlan = { ...state.pendingPlan, autoRun: cardAutoOn };
    state.activeJobAutoRun = cardAutoOn;
    syncCardAutoBtn();
  };

  reviseBtn.onclick = () => {
    const msgEl = $('message');
    if (state.pendingPlan && state.pendingPlan.id === planData.id) {
      const nextRevise = !state.pendingPlan.reviseMode;
      state.pendingPlan = { ...state.pendingPlan, reviseMode: nextRevise };
      reviseBtn.classList.toggle('is-revising', nextRevise);
      if (nextRevise) {
        note.hidden = false;
        note.textContent = isVi
          ? '✎ Đang ở chế độ chỉnh sửa kế hoạch này: nhập nội dung cần bổ sung hoặc sửa rồi gửi.'
          : '✎ Editing this plan: type your additions/revisions and send.';
      } else {
        if (planData.memoryNote) {
          note.textContent = planData.memoryNote;
        } else {
          note.hidden = true;
        }
      }
    }
    if (!msgEl) return;
    msgEl.placeholder = isVi
      ? 'Nhập nội dung cần bổ sung hoặc chỉnh sửa cho kế hoạch trên…'
      : 'Type additions or revisions to the plan above…';
    msgEl.focus();
  };

  cancelBtn.onclick = () => {
    const cancelledPlan = (state.pendingPlan && state.pendingPlan.id === planData.id) ? state.pendingPlan : planData;
    if (state.pendingPlan && state.pendingPlan.id === planData.id) state.pendingPlan = null;
    if (cancelledPlan?.missionId) {
      api(`/api/panel/missions/${encodeURIComponent(cancelledPlan.missionId)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ projectKey: cancelledPlan.projectId || state.projectId || '_general' }),
      }).catch(() => {});
    }
    resolveCard(isVi ? '✕ Đã hủy (chưa thay đổi dự án)' : '✕ Cancelled (no project changes)', true);
  };

  actions.appendChild(approveBtn);
  actions.appendChild(autoBtn);
  actions.appendChild(detailsBtn);
  actions.appendChild(reviseBtn);
  actions.appendChild(cancelBtn);
  card.appendChild(actions);

  chat.appendChild(card);
  if (typeof scrollBuilderChat === 'function') scrollBuilderChat(true);
  else chat.scrollTop = chat.scrollHeight;
  return card;
}


function uiLangCode() {
  try {
    const raw = String(typeof uiLocale === 'function' ? uiLocale() : (document.documentElement.lang || 'en')).toLowerCase();
    if (raw.startsWith('vi')) return 'vi';
    if (raw.startsWith('ko')) return 'ko';
    if (raw.startsWith('zh')) return 'zh';
    if (raw.startsWith('ja')) return 'ja';
    if (raw.startsWith('id')) return 'id';
    if (raw.startsWith('fil') || raw.startsWith('tl')) return 'fil';
    if (raw.startsWith('es')) return 'es';
    if (raw.startsWith('fr')) return 'fr';
    if (raw.startsWith('de')) return 'de';
    if (raw.startsWith('pt')) return 'pt';
    if (raw.startsWith('ar')) return 'ar';
    if (raw.startsWith('hi')) return 'hi';
    if (raw.startsWith('tr')) return 'tr';
    return (raw.split('-')[0] || 'en');
  } catch { return 'en'; }
}

function recoveryCopy(key, fallbackEn) {
  const code = uiLangCode();
  const map = {
    titleFailed: {
      en: '⚠ Build hit an issue',
      vi: '⚠ Có lỗi khi xây dựng app',
      ko: '⚠ 빌드 중 문제가 발생했습니다',
      zh: '⚠ 构建出现问题',
      ja: '⚠ ビルド中に問題が発生しました',
      id: '⚠ Terjadi masalah saat membangun',
      fil: '⚠ May problema sa pagbuo',
    },
    titleCancelled: {
      en: '⏸ Plan stopped midway',
      vi: '⏸ Đã tạm dừng kế hoạch',
      ko: '⏸ 계획이 중간에 중지되었습니다',
      zh: '⏸ 计划已中途停止',
    },
    bodySafe: {
      en: 'Your existing project files are safe. Choose one of the 3 options below:',
      vi: 'Mã nguồn hiện có vẫn an toàn. Bạn có thể chọn một trong 3 cách bên dưới:',
      ko: '기존 파일은 안전합니다. 아래 3가지 중 하나를 선택하세요:',
      zh: '现有项目文件是安全的。请选择以下 3 个操作之一：',
      ja: '既存のプロジェクトファイルは安全です。次の3つから選んでください:',
      id: 'File proyek Anda aman. Pilih salah satu dari 3 opsi di bawah:',
      fil: 'Ligtas ang iyong mga file. Pumili ng isa sa 3 opsyon:',
    },
    resume: { en: '▶ Resume', vi: '▶ Tiếp tục', ko: '▶ 계속', zh: '▶ 继续', ja: '▶ 続行', id: '▶ Lanjut', fil: '▶ Magpatuloy' },
    autoFix: { en: '🛠 Auto-fix', vi: '🛠 Tự sửa lỗi', ko: '🛠 자동 수정', zh: '🛠 自动修复', ja: '🛠 自動修正', id: '🛠 Perbaiki otomatis', fil: '🛠 Ayusin awtomatiko' },
    undo: { en: '↩ Undo', vi: '↩ Hoàn tác', ko: '↩ 되돌리기', zh: '↩ 撤销', ja: '↩ 元に戻す', id: '↩ Batalkan', fil: '↩ I-undo' },
    techDetails: { en: 'Technical details', vi: 'Chi tiết kỹ thuật', ko: '기술 세부정보', zh: '技术详情', ja: '技術詳細' },
    autoRetrying: {
      en: '↻ Retrying automatically (no user action needed)…',
      vi: '↻ Đang tự thử lại (không cần thao tác)…',
      ko: '↻ 자동으로 다시 시도 중…',
      zh: '↻ 正在自动重试…',
    },
  };
  const row = map[key] || {};
  const fromUi = (typeof uiT === 'function') ? uiT('recovery.' + key, '') : '';
  if (fromUi && fromUi !== ('recovery.' + key)) return fromUi;
  return row[code] || row[code.split('-')[0]] || row.en || fallbackEn || key;
}

function isPromotionOnlyFailure(text) {
  return /No verified changes were promoted|Isolated workspace discarded|TASK_SANDBOX_CONFLICT|settled without source promotion/i.test(String(text || ''));
}

function renderRecoveryCard(opts = {}) {
  const chat = $('chat');
  if (!chat) return null;
  const isVi = uiLangCode() === 'vi';
  const isCancelled = opts.status === 'cancelled';
  const reasonText = String(opts.reason || '').trim();
  const rawDetailEarly = String(opts.errorDetail || '').trim();
  // Auto-recover promotion-only failures — do not interrupt ordinary users with a 3-button card.
  if (!isCancelled && isPromotionOnlyFailure(reasonText + '\n' + rawDetailEarly)) {
    const key = String(opts.jobId || opts.missionId || 'promo') + ':auto';
    if (state._promoAutoRetried !== key) {
      state._promoAutoRetried = key;
      add('system', recoveryCopy('autoRetrying'));
      const mid = opts.missionId || state.lastFailedMissionId || null;
      const pid = opts.projectId || state.projectId;
      setTimeout(() => {
        if (state.busy) return;
        if (mid) {
          setBusy(true, recoveryCopy('autoRetrying'));
          api(`/api/panel/missions/${encodeURIComponent(mid)}/resume`, {
            method: 'POST',
            body: JSON.stringify({ projectKey: pid || '_general', autoRun: true }),
          }).then((r) => {
            if (r?.mission?.id && typeof watchMission === 'function') watchMission(r.mission.id, opts);
            else if (r?.jobId) watch(r.jobId);
            else setBusy(false);
          }).catch(() => {
            setBusy(false);
            // fall through to normal card once
            state._promoAutoRetried = key + ':shown';
            renderRecoveryCard({ ...opts, reason: reasonText || 'Retry needed' });
          });
        } else if (pid && typeof triggerQuickAiRepair === 'function') {
          triggerQuickAiRepair(rawDetailEarly || reasonText || 'Retry promote');
        }
      }, 400);
      return null;
    }
  }
  const card = document.createElement('div');
  card.className = 'msg ai recoveryCard';
  if (opts.jobId) card.dataset.recoveryJobId = String(opts.jobId);

  const title = document.createElement('div');
  title.className = 'recoveryCardTitle';
  title.textContent = opts.title || (isCancelled
    ? recoveryCopy('titleCancelled')
    : recoveryCopy('titleFailed'));
  card.appendChild(title);

  const body = document.createElement('div');
  body.className = 'recoveryCardBody';
  const safeNote = recoveryCopy('bodySafe');
  body.textContent = reasonText ? `${reasonText}\n${safeNote}` : safeNote;
  card.appendChild(body);

  const rawDetail = rawDetailEarly;
  if (rawDetail && rawDetail !== reasonText) {
    const det = document.createElement('details');
    det.className = 'recoveryCardDetails';
    const sum = document.createElement('summary');
    sum.textContent = recoveryCopy('techDetails');
    const pre = document.createElement('pre');
    pre.textContent = rawDetail.slice(0, 2000);
    det.appendChild(sum);
    det.appendChild(pre);
    card.appendChild(det);
  }

  const actions = document.createElement('div');
  actions.className = 'recoveryCardActions';

  const resumeBtn = document.createElement('button');
  resumeBtn.type = 'button';
  resumeBtn.className = 'recoveryBtn is-primary';
  resumeBtn.textContent = recoveryCopy('resume');
  resumeBtn.onclick = async () => {
    if (state.busy) return;
    resumeBtn.disabled = true;
    try {
      const pid = opts.projectId || state.projectId;
      const mid = opts.missionId || state.lastFailedMissionId || null;
      if (mid) {
        setBusy(true, isVi ? 'Đang tiếp tục kế hoạch đã lưu…' : 'Resuming saved mission…');
        const mr = await api(`/api/panel/missions/${encodeURIComponent(mid)}/resume`, {
          method: 'POST',
          body: JSON.stringify({
            projectKey: pid || '_general',
            autoRun: true,
            grantRecovery: true,
          }),
        });
        if (mr?.mission?.id) {
          watchMission(mr.mission.id, state.lastFailedPlan || {});
          return;
        }
      }
      if (state.lastFailedPlan && !pid) {
        await executeApprovedPlan(state.lastFailedPlan);
      } else if (pid) {
        setBusy(true, isVi ? 'Đang tiếp tục xây dựng…' : 'Resuming build…');
        const r = await api(`/api/projects/${encodeURIComponent(pid)}/resume`, {
          method: 'POST',
          body: JSON.stringify({ uiLocale: uiLocale(), message: reasonText || '' }),
        });
        if (r?.jobId) watch(r.jobId);
        else setBusy(false);
      } else {
        const msgEl = $('message');
        if (msgEl) {
          msgEl.value = isVi ? 'Tiếp tục xây dựng app' : 'Continue building app';
          msgEl.focus();
        }
      }
    } catch (err) {
      setBusy(false);
      add('ai', humanizeBuildError(err?.message || 'Could not resume.', isVi));
    } finally {
      resumeBtn.disabled = false;
    }
  };

  const fixBtn = document.createElement('button');
  fixBtn.type = 'button';
  fixBtn.className = 'recoveryBtn is-fix';
  fixBtn.textContent = recoveryCopy('autoFix');
  fixBtn.onclick = () => {
    if (state.busy) return;
    const pid = opts.projectId || state.projectId;
    if (pid) {
      triggerQuickAiRepair(rawDetail || reasonText || 'Repair the latest error');
    } else if (state.lastFailedPlan) {
      executeApprovedPlan(state.lastFailedPlan);
    }
  };

  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.className = 'recoveryBtn is-undo';
  undoBtn.textContent = recoveryCopy('undo');
  undoBtn.onclick = () => rollbackLast();

  actions.appendChild(resumeBtn);
  actions.appendChild(fixBtn);
  actions.appendChild(undoBtn);
  card.appendChild(actions);

  chat.appendChild(card);
  if (typeof scrollBuilderChat === 'function') scrollBuilderChat(true);
  else chat.scrollTop = chat.scrollHeight;
  return card;
}
window.pafRenderRecoveryCard = renderRecoveryCard;

async function watchMission(missionId, planData = {}) {
  const isVi = (typeof uiLocale === 'function' ? uiLocale() : 'en').toLowerCase().startsWith('vi');
  let projectKey = planData.projectId || state.projectId || '_general';
  let seenMissionEvents = 0;
  let lastJobId = null;
  let seenJobEvents = 0;
  state.lastFailedMissionId = missionId;

  const mapTaskStatus = (s) => {
    if (s === 'passed' || s === 'skipped') return 'done';
    if (s === 'failed' || s === 'blocked') return 'failed';
    if (s === 'running') return 'running';
    return 'pending';
  };

  while (true) {
    try {
      const query = projectKey && projectKey !== '_general'
        ? `?projectKey=${encodeURIComponent(projectKey)}`
        : '';
      const res = await api(`/api/panel/missions/${encodeURIComponent(missionId)}${query}`);
      const m = res?.mission || res;
      if (!m || !m.id) throw new Error('Mission state unavailable.');
      if (m.projectId && m.projectId !== '_general') {
        projectKey = m.projectId;
        if (state.projectId !== m.projectId) {
          state.projectId = m.projectId;
          await loadProjects();
          await openProject(m.projectId, false);
        }
      }

      const events = Array.isArray(m.events) ? m.events : [];
      for (let i = seenMissionEvents; i < events.length; i++) {
        const ev = events[i];
        event(ev.kind || 'mission', m.status === 'failed' ? 'failed' : 'running', ev.message || ev.kind || '');
      }
      seenMissionEvents = events.length;

      const activeTask = (m.tasks || []).find((t) => t.status === 'running' && t.jobId) || (m.tasks || []).slice().reverse().find((t) => t.jobId);
      if (activeTask?.jobId) {
        if (lastJobId !== activeTask.jobId) {
          lastJobId = activeTask.jobId;
          seenJobEvents = 0;
        }
        try {
          const job = await api(`/api/jobs/${encodeURIComponent(activeTask.jobId)}`);
          const jevs = Array.isArray(job?.events) ? job.events : [];
          for (let j = seenJobEvents; j < jevs.length; j++) {
            const jev = jevs[j];
            event(jev.stage, jev.status, jev.message, { jobId: activeTask.jobId, created_at: jev.created_at });
          }
          seenJobEvents = jevs.length;
        } catch { /* non-fatal job poll */ }
      }

      if (typeof window.pafUpdateSyntheticPlan === 'function') {
        window.pafUpdateSyntheticPlan(missionId, {
          tasks: (m.tasks || []).map((t) => ({ id: t.id, title: t.title, status: mapTaskStatus(t.status) })),
          events: events.slice(-8).map((ev) => ({ kind: ev.kind || 'step', message: ev.message || '' })),
          status: ['blocked', 'failed', 'paused'].includes(m.status) ? 'blocked' : 'running',
        }, {
          createIfMissing: true,
          title: m.title || planData.mission?.title || uiT('plan.activeTitle', 'Active plan'),
          projectId: m.projectId && m.projectId !== '_general' ? m.projectId : null,
        });
      }

      if (m.status === 'done') {
        setBusy(false);
        state.lastFailedMissionId = null;
        if (typeof window.pafFinalizeSyntheticPlan === 'function') {
          window.pafFinalizeSyntheticPlan(missionId, 'completed');
        }
        if (state.projectId && typeof window.pafRefreshSplitPreview === 'function') {
          window.pafRefreshSplitPreview(null, { force: true });
        }
        const passedFiles = [...new Set((m.tasks || []).flatMap((t) => Array.isArray(t.result?.filesChanged) ? t.result.filesChanged : []))];
        add('ai', isVi
          ? `✅ Đã hoàn thành kế hoạch "${m.title}"${passedFiles.length ? ` (${passedFiles.length} tệp đã cập nhật)` : ''}.`
          : `✅ Completed plan "${m.title}"${passedFiles.length ? ` (${passedFiles.length} files updated)` : ''}.`);
        return m;
      }

      if (['failed', 'paused', 'blocked', 'cancelled'].includes(m.status)) {
        setBusy(false);
        if (typeof window.pafFinalizeSyntheticPlan === 'function') {
          window.pafFinalizeSyntheticPlan(missionId, m.status === 'cancelled' ? 'cancelled' : 'blocked');
        }
        const failedTask = (m.tasks || []).find((t) => t.status === 'failed' || t.status === 'blocked');
        const reason = failedTask?.result?.summary
          || events.slice().reverse().find((e) => /error|fail|pause|block/i.test(String(e.kind || '')))?.message
          || (isVi ? 'Kế hoạch tạm dừng giữa chừng.' : 'Mission paused or blocked.');
        renderRecoveryCard({
          status: m.status === 'cancelled' ? 'cancelled' : 'failed',
          missionId: m.id,
          projectId: m.projectId && m.projectId !== '_general' ? m.projectId : state.projectId,
          reason: humanizeBuildError(reason, isVi),
          errorDetail: reason,
        });
        return m;
      }
    } catch (pollErr) {
      setBusy(false);
      renderRecoveryCard({
        status: 'failed',
        missionId,
        projectId: projectKey !== '_general' ? projectKey : state.projectId,
        reason: pollErr?.message || (isVi ? 'Mất kết nối theo dõi kế hoạch.' : 'Lost connection while tracking mission.'),
        errorDetail: pollErr?.stack || pollErr?.message || '',
      });
      return null;
    }
    await new Promise((r) => setTimeout(r, 900));
  }
}

async function executeApprovedPlan(planData) {
  if (!planData || state.busy) return;
  state.lastFailedPlan = planData;
  state.activeJobAutoRun = Boolean(planData.autoRun);
  const isVi = (typeof uiLocale === 'function' ? uiLocale() : 'en').toLowerCase().startsWith('vi');
  const projectId = planData.projectId || state.projectId || null;
  const files = Array.isArray(planData.files) ? planData.files : [];
  const selectedEl = planData.selectedElement ? normalizeClientSelectedEl(planData.selectedElement) : null;
  const payloadMessage = String(planData.fullMessage || '').trim();
  const approvedPlanText = String(planData.planText || '').trim().slice(0, 2600);
  setBusy(true, projectId
    ? (isVi ? 'Đang triển khai bản cập nhật đã duyệt…' : 'Agent is applying the approved update…')
    : (isVi ? 'Đang xây dựng ứng dụng theo kế hoạch đã duyệt…' : 'Agent is building your app from the approved plan…'));

  // Primary Unified Path: approve & execute via PanelDispatcher so Mission, TaskContractV3, handoffPacket, evidencePack & UPTC are preserved.
  const missionHash = resolveMissionPlanHash(planData.mission) || resolveMissionPlanHash(planData);
  const canUseDispatcher = Boolean(planData.missionId && !(files.length > 0 && !projectId));
  if (canUseDispatcher) {
    try {
      // Already started by Coordinator (Deep Planning) — just attach the watcher.
      if (isMissionAlreadyStarted(planData.mission)) {
        await watchMission(planData.missionId, planData);
        return;
      }
      if (files.length > 0 && projectId) {
        const attForm = new FormData();
        for (const f of files) attForm.append('files', f);
        await fetch(`/api/projects/${encodeURIComponent(projectId)}/attachments`, { method: 'POST', body: attForm }).catch(() => {});
      }
      const approveRes = await fetch(`/api/panel/missions/${encodeURIComponent(planData.missionId)}/approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectKey: projectId || '_general',
          approvedByUser: true,
          autoRun: true,
          planHash: missionHash || undefined,
        }),
      });
      const approveJson = await approveRes.json().catch(() => ({}));
      if (approveRes.ok && approveJson?.ok && approveJson?.mission?.id) {
        await watchMission(approveJson.mission.id, planData);
        return;
      }
      // Idempotent: mission already running/approved — treat as success and watch.
      const code = String(approveJson?.code || '');
      if (code === 'INVALID_STATE' || /already|running|approved/i.test(String(approveJson?.error || ''))) {
        await watchMission(planData.missionId, planData);
        return;
      }
      if (code !== 'MISSIONS_DISABLED') {
        throw new Error(approveJson?.error || 'Could not approve Mission.');
      }
    } catch (dispErr) {
      const msg = String(dispErr?.message || '');
      if (/MISSIONS_DISABLED/i.test(msg)) {
        // fall through to legacy chat path
      } else if (/INVALID_STATE|already|running|approved/i.test(msg)) {
        try {
          await watchMission(planData.missionId, planData);
          return;
        } catch {}
        setBusy(false);
        return;
      } else {
        setBusy(false);
        renderRecoveryCard({
          status: 'failed',
          missionId: planData.missionId,
          projectId,
          reason: dispErr?.message || (isVi ? 'Không thể bắt đầu kế hoạch.' : 'Could not start plan.'),
          errorDetail: dispErr?.stack || dispErr?.message || '',
        });
        return;
      }
    }
  }

  try {
    const url = projectId ? `/api/projects/${projectId}/chat` : '/api/chat';
    const form = new FormData();
    form.append('message', payloadMessage);
    form.append('uiLocale', uiLocale());
    form.append('planOnly', 'false');
    form.append('approvedPlan', 'true');
    form.append('autoRun', planData.autoRun ? 'true' : 'false');
    if (planData.missionId) form.append('missionId', String(planData.missionId));
    if (approvedPlanText) form.append('approvedPlanText', approvedPlanText);
    if (selectedEl) form.append('selectedElement', JSON.stringify(selectedEl));
    const approvedTplChoice = planData.templateChoice && typeof planData.templateChoice === 'object' ? planData.templateChoice : null;
    const approvedTplId = planData.templateId || approvedTplChoice?.templateId || null;
    const hasApprovedRealTemplate = Boolean(!projectId && approvedTplId && !approvedTplChoice?.useMinimalShell);
    if (approvedTplId) form.append('templateId', String(approvedTplId));
    if (approvedTplChoice) form.append('templateChoice', JSON.stringify(approvedTplChoice));
    try {
      const tplOn = typeof window.pafTemplatesEnabled === 'function' ? window.pafTemplatesEnabled() : false;
      form.append('preferTemplate', (tplOn || hasApprovedRealTemplate) ? 'true' : 'false');
    } catch { form.append('preferTemplate', hasApprovedRealTemplate ? 'true' : 'false'); }
    for (const f of files) form.append('files', f);
    const r = await fetch(url, { method: 'POST', body: form });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Agent could not start.');
    if (data.reply) {
      setBusy(false);
      add('ai', data.reply);
      return;
    }
    watch(data.jobId);
  } catch (e) {
    setBusy(false);
    if (e.jobId) {
      add('ai', `An action is already running (${e.data?.stage || 'working'}). I will follow that job instead of starting another one.`);
      watch(e.jobId);
    } else {
      renderRecoveryCard({
        status: 'failed',
        projectId,
        reason: e?.message || (isVi ? 'Không thể bắt đầu kế hoạch.' : 'Could not start plan.'),
        errorDetail: e?.stack || e?.message || '',
      });
    }
  }
}

function normalizeClientSelectedEl(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const classes = String(raw.classes || raw.className || '').replace(/\s+/g, ' ').trim().slice(0, 240) || null;
  const r = raw.rect && typeof raw.rect === 'object' ? raw.rect : null;
  const rect = r ? {
    x: Math.round(Number(r.x || 0)) || 0,
    y: Math.round(Number(r.y || 0)) || 0,
    width: Math.round(Number(r.width ?? r.w ?? 0)) || 0,
    height: Math.round(Number(r.height ?? r.h ?? 0)) || 0,
  } : null;
  const out = {
    tag: raw.tag ? String(raw.tag).trim().slice(0, 40) : null,
    kind: raw.kind ? String(raw.kind).trim().slice(0, 40) : null,
    friendlyLabel: raw.friendlyLabel ? String(raw.friendlyLabel).trim().slice(0, 140) : null,
    id: raw.id ? String(raw.id).trim().slice(0, 120) : null,
    selector: raw.selector ? String(raw.selector).trim().slice(0, 320) : null,
    parentSelector: raw.parentSelector ? String(raw.parentSelector).trim().slice(0, 240) : null,
    classes,
    text: raw.text ? String(raw.text).replace(/\s+/g, ' ').trim().slice(0, 300) : null,
    route: raw.route ? String(raw.route).trim().slice(0, 200) : null,
    rect,
    attributes: raw.attributes && typeof raw.attributes === 'object' && !Array.isArray(raw.attributes) ? raw.attributes : null,
    computed: raw.computed && typeof raw.computed === 'object' && !Array.isArray(raw.computed) ? raw.computed : null,
    htmlSnippet: raw.htmlSnippet ? String(raw.htmlSnippet).replace(/\s+/g, ' ').trim().slice(0, 280) : null,
  };
  return (out.selector || out.tag || out.id || out.text || out.classes || out.attributes) ? out : null;
}

async function sendMessage() {
  if (state.busy) return;
  const message = $('message').value.trim();
  const selectedEl = state.selectedElement ? normalizeClientSelectedEl(state.selectedElement) : null;
  if (!message && !state.files.length && !selectedEl) return;
  const isVi = (typeof uiLocale === 'function' ? uiLocale() : 'en').toLowerCase().startsWith('vi');

  // If user replies "ok/duyệt/approve" while a plan card is awaiting approval, execute it immediately.
  if (state.pendingPlan && !state.files.length && !selectedEl && PLAN_APPROVAL_RE.test(message)) {
    $('message').value = '';
    add('user', message);
    const approved = state.pendingPlan;
    state.pendingPlan = null;
    const oldCard = document.querySelector(`[data-plan-card-id="${approved.id}"]`);
    if (oldCard) {
      oldCard.classList.add('resolved');
      const act = oldCard.querySelector('.orchPlanActions');
      if (act) act.innerHTML = `<span class="orchPlanStatusBadge">${isVi ? '✓ Đã duyệt — đang triển khai…' : '✓ Approved — executing…'}</span>`;
    }
    await executeApprovedPlan(approved);
    return;
  }

  const CONTINUATION_RE = /^(?:tiếp tục tạo app|tiếp tục xây dựng|tiếp tục|tiep tuc tao app|tiep tuc|làm tiếp|lam tiep|chạy tiếp|chay tiep|khôi phục|khoi phuc|continue building|continue|resume|pick up where we left off)[.!?\s]*$/i;
  // Natural continuation intent: resume saved project context & drafts directly instead of re-planning from scratch.
  if (state.projectId && !state.files.length && !selectedEl && !state.pendingPlan && !state.awaitingChoices && CONTINUATION_RE.test(message)) {
    $('message').value = '';
    add('user', message);
    setBusy(true, isVi ? 'Đang khôi phục ngữ cảnh & tiếp tục xây dựng…' : 'Resuming from saved project context…');
    try {
      const r = await api(`/api/projects/${state.projectId}/resume`, {
        method: 'POST',
        body: JSON.stringify({ uiLocale: uiLocale(), message }),
      });
      if (r.recoveredFiles > 0) {
        add('ai', isVi
          ? `Đã khôi phục ${r.recoveredFiles} file bản nháp từ dự án và tiếp tục quá trình xây dựng.`
          : `Recovered ${r.recoveredFiles} draft file(s) and resumed the build.`);
      } else {
        add('ai', isVi
          ? 'Đã nạp lại ngữ cảnh dự án và tiếp tục xây dựng từ bước đang dở.'
          : 'Loaded saved project context and resumed building from where it stopped.');
      }
      if (r.jobId) watch(r.jobId);
      else setBusy(false);
    } catch (e) { handleJobActionError(e); }
    return;
  }

  if (state.awaitingChoices && state.projectId && message) {
    $('message').value = '';
    add('user', message);
    state.awaitingChoices = false;
    setBusy(true, 'Saving your custom answers…');
    try {
      const r = await api(`/api/projects/${state.projectId}/answer`, { method: 'POST', body: JSON.stringify({ answers: { custom: message, ...state.pendingAnswers }, uiLocale: uiLocale() }) });
      watch(r.jobId);
    } catch (e) { handleJobActionError(e); }
    return;
  }
  const files = state.files.slice(); state.files = []; renderFiles();
  const displayMessage = message
    || (selectedEl ? (isVi ? 'Chỉnh sửa giúp tôi phần tử đã chọn này.' : 'Please improve this selected element.') : '')
    || (files.length ? uiT('attach.defaultRequest', 'Please look at the attached files and help me with them.') : '');
  if (displayMessage || selectedEl || files.length) {
    add('user', displayMessage, {
      ...(selectedEl ? { selectedElement: selectedEl } : {}),
      ...(files.length ? { attachments: files.map((f) => ({ name: f.name, size: f.size, type: f.type, file: f })) } : {}),
    });
    $('message').value = '';
  }
  const githubUrl = parseGithubInput(message);
  if (githubUrl && !files.length) {
    setBusy(true, 'Importing public GitHub source…');
    try {
      const r = await api('/api/projects/upgrade/github', { method: 'POST', body: JSON.stringify({ url: githubUrl }) });
      add('ai', '🔧 GitHub source imported into the independent Upgrade Workshop.');
      watch(r.jobId);
    } catch (e) { handleJobActionError(e); }
    return;
  }
  const elMetaLine = selectedEl
    ? [
      `<${selectedEl.tag || 'element'}>`,
      selectedEl.friendlyLabel ? `label="${selectedEl.friendlyLabel}"` : '',
      selectedEl.selector ? `selector="${selectedEl.selector}"` : '',
      selectedEl.parentSelector ? `parent="${selectedEl.parentSelector}"` : '',
      selectedEl.id ? `id="${selectedEl.id}"` : '',
      selectedEl.classes ? `classes="${String(selectedEl.classes).slice(0, 120)}"` : '',
      selectedEl.text ? `text="${String(selectedEl.text).replace(/\s+/g, ' ').trim().slice(0, 160)}"` : '',
      selectedEl.route ? `route="${selectedEl.route}"` : '',
      selectedEl.attributes ? `attrs=${JSON.stringify(selectedEl.attributes).slice(0, 160)}` : '',
    ].filter(Boolean).join(' ')
    : '';
  const currentMessage = selectedEl
    ? `[Selected UI Element: ${elMetaLine}]\n${displayMessage}`
    : (message || 'Analyze these files and build the right app.');

  const priorPlan = state.pendingPlan && (state.pendingPlan.projectId || null) === (state.projectId || null)
    ? state.pendingPlan
    : null;
  const isRevisingPrior = Boolean(priorPlan && (priorPlan.reviseMode === true || PLAN_REVISION_CUE_RE.test(currentMessage)));
  const combinedFullMessage = isRevisingPrior
    ? `${priorPlan.fullMessage}\n\n[User revision/addition]\n${currentMessage}`
    : currentMessage;
  const combinedFiles = isRevisingPrior ? [...(priorPlan.files || []), ...files] : files;
  const effectiveSelectedEl = selectedEl || (isRevisingPrior ? priorPlan?.selectedElement : null) || null;

  if (selectedEl) {
    state.selectedElement = null;
    if (typeof window.pafRenderSelectedElement === 'function') window.pafRenderSelectedElement(null);
  }

  // Mandatory AI Coordinator (AI Panel) planning step for EVERY request before modifying files.
  let attachmentDigestText = '';
  if (combinedFiles.length) {
    setBusy(true, uiT('attach.reading', 'Reading your files…'));
    const digest = await readAttachmentsForPlanner(combinedFiles);
    attachmentDigestText = digest.text || '';
    if (digest.partial) add('ai', uiT('attach.readPartial', "I couldn't read some files automatically. I'll still use them when building."), { noTools: true, ephemeral: true });
  }
  setBusy(true, isVi ? '🧭 AI Điều phối đang phân tích & lập kế hoạch…' : '🧭 AI Coordinator is analyzing & drafting a plan…');
  try {
    const projectKey = state.projectId || '_general';
    const r = await fetch('/api/panel/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectKey,
        message: currentMessage,
        uiLocale: uiLocale(),
        makePlan: false,
        context: {
          projectId: state.projectId || null,
          confirmNewApp: true,
          isCoordinatorPlan: true,
          isRevision: isRevisingPrior,
          pendingMissionId: isRevisingPrior ? (priorPlan?.missionId || undefined) : undefined,
          originalRequest: isRevisingPrior ? String(priorPlan.fullMessage || '').slice(0, 2000) : undefined,
          priorPlanSummary: isRevisingPrior ? String(priorPlan.planText || '').slice(0, 1600) : undefined,
          attachmentNames: combinedFiles.map((f) => f.name).filter(Boolean).slice(0, 12),
          attachmentDigest: attachmentDigestText || undefined,
          selectedElement: effectiveSelectedEl,
          hasAttachments: combinedFiles.length > 0,
        },
      }),
    });
    const data = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok || !data?.ok || !data?.reply) {
      const errMsg = data?.error || data?.reply || (isVi ? 'Không thể kết nối AI Điều phối.' : 'Could not reach AI Coordinator.');
      const card = document.createElement('div');
      card.className = 'msg ai v142-card';
      const titleEl = document.createElement('p');
      titleEl.className = 'v142-card-title';
      titleEl.textContent = isVi ? 'Chưa thực hiện được' : 'Could not complete that';
      const bodyEl = document.createElement('p');
      bodyEl.className = 'v142-card-body';
      bodyEl.textContent = isVi
        ? 'Dữ liệu và file dự án của bạn vẫn an toàn. Hãy thử lại hoặc kiểm tra khóa AI.'
        : 'Your project files and data are safe. Try again or check your AI key.';
      const actRow = document.createElement('div');
      actRow.className = 'v142-card-actions';
      const primary = document.createElement('button');
      primary.type = 'button';
      primary.className = 'primary';
      primary.textContent = isVi ? 'Thử lại' : 'Try again';
      primary.onclick = () => {
        if ($('message')) $('message').value = displayMessage;
        sendMessage();
      };
      actRow.appendChild(primary);
      const det = document.createElement('details');
      det.className = 'v142-details';
      const sum = document.createElement('summary');
      sum.textContent = typeof uiT === 'function' ? uiT('err.techDetails', 'Technical details') : 'Technical details';
      const pre = document.createElement('pre');
      pre.textContent = String(errMsg);
      det.append(sum, pre);
      card.append(titleEl, bodyEl, actRow, det);
      const chat = $('chat');
      if (chat) { chat.appendChild(card); chat.scrollTop = chat.scrollHeight; }
      if (selectedEl && !state.selectedElement) {
        if (typeof window.pafRenderSelectedElement === 'function') window.pafRenderSelectedElement(selectedEl);
        else state.selectedElement = selectedEl;
      }
      if (combinedFiles.length) { state.files = combinedFiles; renderFiles(); }
      return;
    }

    // P0.2: Connect AI card (NO fake plan, NO Approve button, preserve typed idea!)
    if (data.needsAi || data.cardType === 'connect_ai' || data.noPlanCreated) {
      window.__pendingIdeaAfterConnect = data.pendingIdea || displayMessage;
      const card = document.createElement('div');
      card.className = 'msg ai v142-card';
      const lines = String(data.reply || '').split('\n').filter(Boolean);
      const titleEl = document.createElement('p');
      titleEl.className = 'v142-card-title';
      titleEl.textContent = lines[0] || (typeof uiT === 'function' ? uiT('st.connectTitle', 'Connect AI to get started') : 'Connect AI to get started');
      const bodyEl = document.createElement('p');
      bodyEl.className = 'v142-card-body';
      bodyEl.textContent = lines.slice(1).join('\n');
      const actRow = document.createElement('div');
      actRow.className = 'v142-card-actions';
      const connectBtn = document.createElement('button');
      connectBtn.type = 'button';
      connectBtn.className = 'primary';
      connectBtn.textContent = data.options?.[0]?.label || (isVi ? 'Kết nối AI (3 bước)' : 'Connect AI (3 steps)');
      connectBtn.onclick = () => { try { loadSettings(); } catch {} $('settings')?.removeAttribute('hidden'); };
      actRow.appendChild(connectBtn);
      card.append(titleEl, bodyEl, actRow);
      if (data.moreDetails?.offlineDraftAvailable) {
        const det = document.createElement('details');
        det.className = 'v142-details';
        const sum = document.createElement('summary');
        sum.textContent = data.moreDetails.label || (isVi ? 'Xem thêm' : 'More details');
        const draftBtn = document.createElement('button');
        draftBtn.type = 'button';
        draftBtn.className = 'secondaryBtn';
        draftBtn.style.marginTop = '8px';
        draftBtn.style.minHeight = '40px';
        draftBtn.style.padding = '6px 12px';
        draftBtn.style.borderRadius = '8px';
        draftBtn.textContent = data.moreDetails.offlineDraftBtn || (isVi ? 'Xem bản nháp không có AI' : 'View offline draft (no AI)');
        draftBtn.onclick = async () => {
          const dr = await fetch('/api/panel/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              projectKey,
              message: window.__pendingIdeaAfterConnect || displayMessage,
              uiLocale: uiLocale(),
              makePlan: true,
              context: { projectId: state.projectId || null, confirmNewApp: true, allowOfflineDraft: true },
            }),
          });
          const dj = await dr.json().catch(() => ({}));
          if (dj?.reply) add('ai', dj.reply);
        };
        const note = document.createElement('p');
        note.className = 'v142-card-body';
        note.style.marginTop = '6px';
        note.textContent = data.moreDetails.offlineDraftNote || '';
        det.append(sum, note, draftBtn);
        card.appendChild(det);
      }
      const chat = $('chat');
      if (chat) { chat.appendChild(card); chat.scrollTop = chat.scrollHeight; }
      if (combinedFiles.length) { state.files = combinedFiles; renderFiles(); }
      return;
    }

    // P0.3: CANCEL clears pending plan without creating a new one
    if (data.intent === 'CANCEL') {
      if (state.pendingPlan) {
        const oldCard = document.querySelector(`[data-plan-card-id="${state.pendingPlan.id}"]`);
        if (oldCard) {
          oldCard.classList.add('resolved');
          const act = oldCard.querySelector('.orchPlanActions');
          if (act) act.innerHTML = `<span class="orchPlanStatusBadge cancelled">${isVi ? 'Đã hủy' : 'Cancelled'}</span>`;
        }
        state.pendingPlan = null;
      }
      if (typeof window.pafSetSyntheticPlan === 'function') window.pafSetSyntheticPlan(null);
      add('ai', data.reply);
      return;
    }

    // P0.3: ASK / EXPLAIN answers ONLY, keeping pending plan untouched
    if (data.intent === 'ASK' && !data.mission?.isOfflineDraft && data.lane !== 'full_plan') {
      add('ai', data.reply);
      return;
    }
    if (data.intent === 'ASK' && data.planPreserved) {
      add('ai', data.reply);
      return;
    }

    // Only render Plan Approval Card when a REAL AI plan exists (never attach fake model labels)
    if (data.isOfflineDraft) {
      add('ai', data.reply);
      return;
    }

    // Deep Planning auto-start: Coordinator already approved + started the Mission.
    // Do NOT show "Approve" button — that causes INVALID_STATE (status=running).
    if (data.mission && isMissionAlreadyStarted(data.mission)) {
      if (data.reply) add('ai', data.reply);
      state.pendingPlan = null;
      try {
        if (typeof watchMission === 'function' && data.mission.id) {
          setBusy(true, (typeof uiLocale === 'function' && uiLocale().toLowerCase().startsWith('vi'))
            ? 'Đang triển khai theo kế hoạch đã xác nhận…'
            : 'Executing the confirmed plan…');
          await watchMission(data.mission.id, {
            id: `plan-auto-${data.mission.id}`,
            missionId: data.mission.id,
            mission: data.mission,
            projectId: data.mission.projectId || state.projectId || null,
            planText: String(data.reply || '').trim(),
            autoRun: true,
          });
        } else if (data.jobId) {
          watch(data.jobId);
        } else {
          setBusy(false);
        }
      } catch (autoErr) {
        setBusy(false);
        add('system', autoErr?.message || 'Mission is running.');
      }
      return;
    }

    const planObj = {
      id: `plan-${Date.now()}`,
      projectId: state.projectId || null,
      missionId: data.mission?.id || null,
      mission: data.mission || null,
      planDetails: data.planDetails || null,
      templateChoice: data.templateChoice || null,
      templateId: data.templateId || data.templateChoice?.templateId || null,
      templateBlueprint: data.templateBlueprint || null,
      nlu: data.nlu || null,
      evidencePack: data.evidencePack || null,
      toolTrace: Array.isArray(data.toolTrace) ? data.toolTrace : [],
      reviseMode: false,
      fullMessage: combinedFullMessage,
      displayMessage,
      planText: String(data.reply || '').trim(),
      provider: data.provider || '',
      model: data.model || '',
      files: combinedFiles,
      selectedElement: effectiveSelectedEl,
      memoryNote: (() => {
        const notes = [];
        const tplId = data.templateChoice?.templateId && !data.templateChoice?.useMinimalShell ? data.templateChoice.templateId : null;
        if (tplId) {
          const insp = data.templateBlueprint?.mode === 'tool-calling' ? 'tool-calling' : (data.templateBlueprint?.mode || 'inspected');
          notes.push(isVi ? `📦 Template: ${tplId} (${insp})` : `📦 Template: ${tplId} (${insp})`);
        }
        if (data.appliedPreferences) {
          notes.push(isVi ? `🧠 Đã áp dụng bộ nhớ dự án (${data.appliedPreferences})` : `🧠 Project memory applied (${data.appliedPreferences})`);
        } else if (data.toolTrace?.length) {
          notes.push(isVi ? `🔎 Đã khảo sát ${data.toolTrace.length} nguồn dữ liệu hiện có trước khi lập kế hoạch.` : `🔎 Inspected ${data.toolTrace.length} project source(s) before planning.`);
        }
        return notes.join(' · ');
      })(),
    };
    state.pendingPlan = planObj;
    if (priorPlan) {
      const oldCard = document.querySelector(`[data-plan-card-id="${priorPlan.id}"]`);
      if (oldCard) {
        oldCard.classList.add('resolved');
        const act = oldCard.querySelector('.orchPlanActions');
        if (act) act.innerHTML = `<span class="orchPlanStatusBadge cancelled">${isRevisingPrior
          ? (isVi ? '↻ Đã cập nhật ở bản kế hoạch mới bên dưới' : '↻ Superseded by revised plan below')
          : (isVi ? '↻ Đã chuyển sang yêu cầu mới bên dưới' : '↻ Superseded by new request below')}</span>`;
      }
    }
    renderPlanApprovalCard(planObj);
  } catch (e) {
    setBusy(false);
    if (selectedEl && !state.selectedElement) {
      if (typeof window.pafRenderSelectedElement === 'function') window.pafRenderSelectedElement(selectedEl);
      else state.selectedElement = selectedEl;
    }
    if (combinedFiles.length) { state.files = combinedFiles; renderFiles(); }
    add('ai', e.message || String(e), { small: isVi ? 'Chưa có file nào bị thay đổi.' : 'Nothing was changed.' });
  }
}
async function downloadZip(projectId, kind) {
  const url = `/api/projects/${projectId}/download?kind=${encodeURIComponent(kind || 'project')}`;
  const r = await fetch(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store' });
  if (!r.ok) {
    let msg = 'Could not create the ZIP.';
    try {
      const ct = r.headers.get('content-type') || '';
      if (ct.includes('json')) {
        const data = await r.json();
        msg = data.error || data.message || msg;
      } else {
        msg = (await r.text()).slice(0, 180) || msg;
      }
    } catch {}
    throw new Error(msg);
  }
  const blob = await r.blob();
  if (!blob || blob.size < 32) throw new Error('ZIP file was empty. Try again after the app finishes building.');
  const cd = r.headers.get('content-disposition') || '';
  const name = (cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i) || [])[1]
    ? decodeURIComponent((cd.match(/filename\*?=(?:UTF-8''|")?([^";]+)/i) || [])[1].replace(/"/g, ''))
    : `${kind || 'project'}.zip`;
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(href), 4000);
  add('ai', `ZIP ready: ${name}`);
}
function pickImportZip() {
  const input = $('importZipInput');
  if (!input) { add('ai', 'Import is not available in this screen.'); return; }
  input.onchange = async () => {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    setBusy(true, 'Importing ZIP…');
    try {
      const form = new FormData();
      form.append('file', file);
      form.append('idea', `Imported ZIP: ${file.name}`);
      const url = state.projectId ? `/api/projects/${state.projectId}/import` : '/api/projects/import';
      const r = await fetch(url, { method: 'POST', body: form });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'Import failed.');
      add('ai', `Importing ${file.name}. I will unpack it and flatten a wrapper folder if needed.`);
      watch(data.jobId);
    } catch (e) { handleJobActionError(e); }
  };
  input.click();
}
function parseGithubInput(text) {
  const raw = String(text || '').trim();
  const full = raw.match(/https?:\/\/(?:www\.)?github\.com\/([^/\s#?]+)\/([^/\s#?]+)/i);
  if (full) return `https://github.com/${full[1]}/${full[2].replace(/\.git$/i, '')}`;
  const short = raw.match(/^([^/\s#?]+)\/([^/\s#?]+)$/);
  if (short && !short[1].includes('.')) return `https://github.com/${short[1]}/${short[2].replace(/\.git$/i, '')}`;
  return '';
}
async function startUpgrade() {
  if (!state.projectId) {
    const request = add('ai', 'Dán link GitHub vào ô chat / Paste a GitHub URL in the chat box.');
    return;
    if (!request) return;
    const url = parseGithubInput(request.text) || request.text.trim();
    setBusy(true, 'Importing public GitHub source…');
    try { const r = await api('/api/projects/upgrade/github', { method: 'POST', body: JSON.stringify({ url }) }); add('ai', '🔧 GitHub source imported into the independent Upgrade Workshop.'); watch(r.jobId); }
    catch (e) { handleJobActionError(e); }
    return;
  }
  setBusy(true, 'Inspecting the existing app…');
  try {
    const r = await api(`/api/projects/${state.projectId}/upgrade/inspect`, { method: 'POST', body: '{}' });
    add('ai', '🔧 Upgrade Workshop started. I will inspect the existing app, repair only safe deterministic issues, and create a baseline before asking what you want to change.');
    watch(r.jobId);
  } catch (e) { handleJobActionError(e); }
}
async function askUpgradeRequest() {
  add('ai', 'Mô tả nâng cấp trong ô chat, hoặc đính kèm Rule / Describe the upgrade in chat or attach a Rule file.');
  return;
  if (!request) return;
  setBusy(true, 'Loading the Rule and inspecting the app…');
  try {
    let ruleText = '';
    for (const file of request.files || []) {
      if (/\.(rule|ya?ml|json|md)$/i.test(file.name || '')) ruleText += `${await file.text()}\n`;
    }
    const r = await api(`/api/projects/${state.projectId}/upgrade/request`, { method: 'POST', body: JSON.stringify({ request: request.text, ruleText }) });
    watch(r.jobId);
  } catch (e) { handleJobActionError(e); }
}
function renderUpgradeBaseline(result) {
  const health = result.baseline?.health?.status || result.knowledge?.runtime?.status || 'HEALTHY';
  const issues = result.issues || result.baseline?.knownIssues || [];
  const findings = issues.filter((i) => i.id !== 'healthy');
  add('ai', [
    '✓ App inspected',
    '✓ Security checked',
    '✓ Runtime checked',
    '✓ Existing features mapped',
    '✓ Baseline created',
    '',
    `APP CONDITION: ${health === 'HEALTHY' ? 'Healthy' : 'Needs Attention'}`,
    findings.length ? `Findings: ${findings.length}` : 'Findings: none blocking',
    `${result.safeRepairs?.length || 0} safe repair(s) applied.`,
    '',
    'Your app is ready for upgrade.',
  ].join('\n'));
}
function renderUpgradePlan(plan, request) {
  if (!plan) return;
  const box = document.createElement('div'); box.className = 'msg ai';
  const title = document.createElement('div'); title.textContent = '🔧 Upgrade Plan saved'; title.style.fontWeight = '700'; box.appendChild(title);
  const body = document.createElement('div'); body.className = 'small';
  body.textContent = `Problem: ${plan.root_cause || '—'}\n\nRecommended: ${plan.recommendation || '—'}\n\nRisk: ${plan.risk || 'unknown'}\n\nFiles: ${(plan.files || []).map(f => typeof f === 'string' ? f : f.path).join(', ') || 'none'}\n\nExpected: ${plan.expected_result || '—'}\n\nThe Builder will continue automatically. If an AI provider stops, the saved plan remains available to Continue Upgrade.`;
  const stick = chatNearBottom();
  body.style.whiteSpace = 'pre-wrap'; box.appendChild(body); $('chat').appendChild(box); if (stick) scrollBuilderChat(true);
}

async function startDiagnose() {
  if (!state.projectId) { add('ai', '🩺 Open or create an app first.'); return; }
  setBusy(true, 'Diagnosing the real project…');
  try { const r = await api(`/api/projects/${state.projectId}/diagnose`, { method: 'POST', body: '{}' }); add('ai', '🩺 I will inspect the project, evidence, runtime configuration, and recent repair history before suggesting any change.'); watch(r.jobId); }
  catch (e) { handleJobActionError(e); }
}
async function startSandboxDemo() {
  setBusy(true, 'Testing sandbox…');
  try {
    const r = await api('/api/projects/sandbox-demo', { method: 'POST', body: '{}' });
    add('ai', 'Starting Sandbox Benchmark: runtime + Internet/DNS + browser checks. This separates Sandbox network problems from app problems.');
    watch(r.jobId);
  } catch (e) { handleJobActionError(e); }
}

function renderImportDiffCard(diffData) {
  const d = diffData?.diff || diffData || {};
  const s = diffData?.summary || d.summary || {};
  const isVi = uiLocale().toLowerCase().startsWith('vi');
  const added = Array.isArray(d.added) ? d.added : [];
  const removed = Array.isArray(d.removed) ? d.removed : [];
  const modified = Array.isArray(d.modified) ? d.modified : [];
  const unchanged = Number(s.unchanged ?? d.unchangedCount ?? 0);

  document.querySelectorAll('.msg.system.importDiffCard').forEach((el) => el.remove());
  const box = document.createElement('div');
  box.className = 'msg system importDiffCard';

  const head = document.createElement('div');
  head.className = 'idiff-head';
  head.innerHTML = `<div class="idiff-title">📋 ${esc(isVi ? 'So sánh thay đổi từ ZIP import' : 'ZIP Import Comparison')}${d.filename ? ` · <span>${esc(d.filename)}</span>` : ''}</div>`
    + `<div class="idiff-badges">`
    + `<span class="idiff-badge idiff-add">+ ${added.length} ${esc(isVi ? 'Thêm' : 'Added')}</span>`
    + `<span class="idiff-badge idiff-del">- ${removed.length} ${esc(isVi ? 'Xóa' : 'Removed')}</span>`
    + `<span class="idiff-badge idiff-mod">~ ${modified.length} ${esc(isVi ? 'Sửa' : 'Modified')}</span>`
    + `<span class="idiff-badge idiff-eq">= ${unchanged} ${esc(isVi ? 'Giữ nguyên' : 'Unchanged')}</span>`
    + `</div>`;
  box.appendChild(head);

  const controls = document.createElement('div');
  controls.className = 'idiff-controls';
  const tabsWrap = document.createElement('div');
  tabsWrap.className = 'idiff-tabs';
  let activeTab = 'all';
  let query = '';
  const tabDefs = [
    ['all', `${isVi ? 'Tất cả' : 'All'} (${added.length + removed.length + modified.length})`],
    ['added', `+ ${isVi ? 'Thêm' : 'Added'} (${added.length})`],
    ['removed', `- ${isVi ? 'Xóa' : 'Removed'} (${removed.length})`],
    ['modified', `~ ${isVi ? 'Sửa' : 'Modified'} (${modified.length})`],
  ];
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'idiff-search';
  search.placeholder = isVi ? 'Lọc theo đường dẫn file…' : 'Filter by file path…';
  search.oninput = () => { query = search.value.trim().toLowerCase(); renderList(); };

  const list = document.createElement('div');
  list.className = 'idiff-list';

  function fmtSize(n) {
    const b = Number(n || 0);
    return b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`;
  }

  function renderList() {
    list.innerHTML = '';
    const rows = [];
    if (activeTab === 'all' || activeTab === 'modified') {
      for (const x of modified) rows.push({ kind: 'mod', mark: '~', path: x.path || x, meta: `${fmtSize(x.beforeSize)} → ${fmtSize(x.afterSize)}${x.addedLines != null ? ` (+${x.addedLines}/-${x.removedLines} lines)` : ''}`, snippet: x.snippet || '' });
    }
    if (activeTab === 'all' || activeTab === 'added') {
      for (const x of added) rows.push({ kind: 'add', mark: '+', path: x.path || x, meta: fmtSize(x.size), snippet: '' });
    }
    if (activeTab === 'all' || activeTab === 'removed') {
      for (const x of removed) rows.push({ kind: 'del', mark: '-', path: x.path || x, meta: fmtSize(x.size), snippet: '' });
    }
    const filtered = query ? rows.filter((r) => String(r.path).toLowerCase().includes(query)) : rows;
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'small';
      empty.textContent = isVi ? 'Không có file thay đổi trong mục này.' : 'No changed files in this category.';
      list.appendChild(empty);
      return;
    }
    for (const r of filtered) {
      const row = document.createElement('div');
      row.className = `idiff-row idiff-${r.kind}`;
      const main = document.createElement('div');
      main.className = 'idiff-row-main';
      const mark = document.createElement('span');
      mark.className = 'idiff-mark';
      mark.textContent = r.mark;
      const pEl = document.createElement('span');
      pEl.className = 'idiff-path';
      pEl.textContent = r.path;
      const mEl = document.createElement('span');
      mEl.className = 'idiff-meta';
      mEl.textContent = r.meta;
      main.append(mark, pEl, mEl);
      row.appendChild(main);
      if (r.snippet) {
        const snip = document.createElement('pre');
        snip.className = 'idiff-snippet';
        snip.textContent = r.snippet;
        row.appendChild(snip);
      }
      list.appendChild(row);
    }
  }

  for (const [id, label] of tabDefs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'idiff-tab' + (id === activeTab ? ' on' : '');
    btn.textContent = label;
    btn.onclick = () => {
      activeTab = id;
      tabsWrap.querySelectorAll('.idiff-tab').forEach((b) => b.classList.remove('on'));
      btn.classList.add('on');
      renderList();
    };
    tabsWrap.appendChild(btn);
  }
  controls.append(tabsWrap, search);
  box.append(controls, list);
  renderList();

  const chat = $('chat');
  if (chat) {
    const stick = chatNearBottom();
    chat.appendChild(box);
    if (stick) scrollBuilderChat(true);
  }
}

function offerImportCompareActions() {
  try {
    const row = document.createElement('div');
    row.className = 'quick-row import-compare-actions';
    row.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;margin:8px 0;';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = uiLocale().toLowerCase().startsWith('vi')
      ? '📋 Xem lại bảng so sánh ZIP import'
      : '📋 Show full ZIP import comparison';
    btn.onclick = () => showImportDiff();
    row.appendChild(btn);
    const host = document.getElementById('chat') || document.getElementById('messages') || document.body;
    host.appendChild(row);
  } catch { /* ignore */ }
}

async function showImportDiff() {
  if (!state.projectId) return add('system', uiT('msg.needProject', 'Create or open a project first.'));
  try {
    const locale = uiLocale().toLowerCase().startsWith('vi') ? 'vi' : 'en';
    const data = await api(`/api/projects/${state.projectId}/import-diff?locale=${locale}`);
    if (!data?.ok) throw new Error(data?.error || 'No comparison');
    renderImportDiffCard(data);
  } catch (err) {
    add('system', String(err.message || err));
  }
}

async function quick(action, extraPayload = {}) {
  // Versions / undo always available
  if (action === 'versions') return openVersions();
  if (action === 'rollback' || action === 'undo') return rollbackLast();
  if (state.busy) {
    if (action === 'run' || action === 'publish' || action === 'release') {
      add('system', uiT('msg.busy', 'Wait for the current step to finish…'), { force: true });
    }
    return;
  }
  state.lastNotice = '';
  if (action === 'script-run') return downloadScript('run');
  if (action === 'script-github') return downloadScript('github');
  if (action === 'docker') return inspectDocker();
  if (action === 'sandbox') return startSandboxDemo();
  if (action === 'upgrade') return startUpgrade();
  if (action === 'import') return pickImportZip();
  if (action === 'run') {
    try {
      const probe = await api('/api/sandbox-status');
      if (!probe?.ok) {
        add('ai', uiT('msg.runTip', 'Tip: open ⋯ and choose Sandbox if preview fails — that separates Builder/preview issues from your app.'), { force: true });
      }
    } catch {}
  }
  if (action === 'export') {
    if (!state.projectId) { add('ai', uiT('msg.zipNeedApp', 'Create an app first, then download ZIP.'), { force: true }); return; }
    add('ai', uiT('msg.zipPrep', 'Preparing a ZIP of your app…'), { force: true });
    try { await downloadZip(state.projectId, extraPayload.kind || 'project'); }
    catch (e) { add('ai', e.message); }
    return;
  }
  if (!state.projectId) { add('ai', uiT('msg.startIdea', 'Start with your app idea in the chat. I will create the project first.')); return; }
  setBusy(true, `${actionText(action)}…`);
  try {
    let r;
    if (action === 'release') action = 'publish';
  if (action === 'publish') {
      const checkOnly = extraPayload.verifyImage === true || extraPayload.recheck === true;
      r = await api(`/api/projects/${state.projectId}/release`, { method: 'POST', body: JSON.stringify({
        approved: true,
        confirm: true,
        push: true,
        uiLocale: uiLocale(),
        interactiveFields: true,
        forcePublish: checkOnly ? false : true,
        existingAction: extraPayload.existingAction || (checkOnly ? undefined : 'overwrite'),
        ...extraPayload,
      }) });
    }
    else if (action === 'improve' || action === 'edit') {
      setBusy(false);
      add('ai', uiT('msg.typeRequest', 'Type your request in the chat box. AI key required in Settings (Gemini default).'), { force: true });
      return;
    }
    else r = await api(`/api/projects/${state.projectId}/${action}`, { method: 'POST', body: '{}' });
    if (r.needsConfirmation || r.repoExists || r.requiresOverwrite) {
      setBusy(false);
      renderOverwriteConfirm(r);
      return;
    }
    watch(r.jobId);
  } catch (e) { handleJobActionError(e); }
}
async function askSafeAction(kind, initial = '') {
  return { text: initial || '', files: [] };
}

function stopJobWatch() {
  if (state.poll) clearTimeout(state.poll);
  state.poll = null;
}

async function recoverMissingJob(jobId, seq) {
  if (state.jobId !== jobId || state.watchSeq !== seq) return true;
  try {
    const projectId = state.projectId ? encodeURIComponent(state.projectId) : '';
    const current = await api(`/api/jobs/current?projectId=${projectId}`);
    if (state.jobId !== jobId || state.watchSeq !== seq) return true;
    if (current?.jobId) {
      if (current.jobId !== jobId) add('system', '↻ Reconnected to the latest project job. Chat stays on the result.');
      watch(current.jobId, { preserveEvents: false, resetFailures: true });
      return true;
    }
    // Keep waiting briefly instead of cancelling the visible work state.
    state.pollFailures = (state.pollFailures || 0) + 1;
    if (state.pollFailures < 8) {
      setBusy(true, 'Still working…');
      scheduleJobPoll(jobId, 1200);
      return true;
    }
    stopJobWatch();
    state.jobId = null;
    setBusy(false);
    add('system', '⚠ The current job is no longer available. No new action was started. You can safely retry the last action.');
    return true;
  } catch (recoveryError) {
    stopJobWatch();
    state.jobId = null;
    setBusy(false);
    add('system', `⚠ The current job could not be recovered (${recoveryError.message || 'job unavailable'}). No duplicate action was started.`);
    return true;
  }
}

function scheduleJobPoll(jobId, delay = 700) {
  stopJobWatch();
  const seq = state.watchSeq;
  state.poll = setTimeout(() => {
    if (seq !== state.watchSeq || state.jobId !== jobId) return;
    watch(jobId, { preserveEvents: true, resetFailures: false });
  }, delay);
}

async function watch(jobId, { preserveEvents = false, resetFailures = true } = {}) {
  if (state.jobId !== jobId) {
    state.jobId = jobId;
    state.watchSeq += 1;
    state.seenEvents = 0;
    state.pollFailures = 0;
  } else if (resetFailures) {
    state.pollFailures = 0;
  }
  if (!preserveEvents && state.seenEvents) state.seenEvents = 0;
  setBusy(true, state.pollFailures ? 'Still working…' : 'Working…');
    if (state.jobStartedAt) {
      const secs = Math.round((Date.now() - state.jobStartedAt) / 1000);
      if (secs >= 15) showSlowWaitCard(secs, (state.selectedModelRef || $('hubModel')?.value || 'AI'));
    }

  // Multiple UI paths can attach to the same job (for example a duplicate Publish
  // request receiving the existing jobId). Never issue overlapping GETs for the same
  // job, but allow a new job to take over while an obsolete request is finishing.
  // Check this BEFORE clearing the scheduled poll: an attach during an in-flight
  // request must not cancel the only continuation that will schedule the next poll.
  if (state.pollInFlight && state.pollInFlightJobId === jobId) return;
  stopJobWatch();
  const seq = state.watchSeq;
  state.pollInFlight = true;
  state.pollInFlightJobId = jobId;

  try {
    const job = await api(`/api/jobs/${jobId}`);
    if (state.jobId !== jobId || state.watchSeq !== seq) return;
    state.pollFailures = 0;
    const events = job.events || [];
    state.jobEvents[jobId] = events.filter((ev) => !window.PAFProgressChecklist?.isPlanChecklistText(ev.stage, ev.message)).slice(-200);
    if (job.currentAction) state.latestJobMeta[jobId] = { currentAction: job.currentAction };
    for (let i = state.seenEvents; i < events.length; i++) {
      const ev = events[i];
      event(ev.stage, ev.status, ev.message, { jobId, created_at: ev.created_at });
    }
    const shots = [
      job.result?.runtime?.e2e?.evidence?.beforeDataUrl,
      job.result?.runtime?.e2e?.evidence?.afterDataUrl,
    ].filter(Boolean);
    const cardPlan = job.orchestratorPlan?.steps?.length
      ? job.orchestratorPlan
      : (events.length ? buildFallbackJobPlan({ ...job, events }) : null);
    if (cardPlan) {
      renderOrchestratorCard(cardPlan, {
        jobId,
        events: state.jobEvents[jobId],
        currentAction: job.currentAction || cardPlan.currentAction,
        jobStatus: job.status,
        error: job.error || job.result?.error || '',
        screenshots: shots,
      });
      if (typeof window.pafUpdateSyntheticPlan === 'function') {
        const mappedTasks = Array.isArray(cardPlan.steps) && cardPlan.steps.length
          ? cardPlan.steps.map((s, idx) => ({
            id: s.id || `step-${idx + 1}`,
            title: s.label || s.title || s.name || `Step ${idx + 1}`,
            status: s.status === 'done' || s.status === 'completed'
              ? 'done'
              : (s.status === 'failed' || s.status === 'error'
                ? 'failed'
                : (s.status === 'running' || s.status === 'active' || s.status === 'in_progress' ? 'running' : 'pending')),
          }))
          : null;
        window.pafUpdateSyntheticPlan(jobId, {
          ...(mappedTasks ? { tasks: mappedTasks } : {}),
          events: events.slice(-8).map((ev) => ({ kind: ev.stage || 'step', message: ev.message || ev.status || '' })),
          status: job.status === 'failed' ? 'blocked' : 'running',
        }, { createIfMissing: true, title: job.type === 'create' || !state.projectId ? uiT('plan.newAppTitle', 'Building new app from plan') : uiT('plan.activeTitle', 'Active plan'), projectId: job.projectId || state.projectId || null });
      }
    }
    const jobOutcome = String(job.result?.outcome || '').toUpperCase();
    const isDiagnoseRepairJob = job.type === 'improve' && /^(?:DIAGNOSE_AND_FIX|SAFE REPAIR)\b/i.test(String(job.result?.feedback || ''));
    const canShowSoloHostKit = Boolean(job.result?.solohostFiles?.compose || job.result?.solohostFiles?.config)
      && job.result?.installReady !== false
      && job.result?.status !== 'github_actions_failed'
      && !['ROLLED_BACK', 'NO_CHANGE', 'NEEDS_ACTION', 'FAILED'].includes(jobOutcome)
      && !(isDiagnoseRepairJob && job.result?.installReady !== true);
    if (job.status === 'done' && canShowSoloHostKit) {
      const kitKey = `${jobId}:${(job.result.solohostFiles.compose || '').length}:${(job.result.solohostFiles.config || '').length}`;
      if (state._solohostKitShown !== kitKey) {
        state._solohostKitShown = kitKey;
        const sf = job.result.solohostFiles;
        const stick = chatNearBottom();
        $('chat').appendChild(renderSoloHostKitCard({
          compose: sf.compose, config: sf.config,
          guide: { en: '1) SoloHost → Add app  2) Copy each file  3) Save → Start' },
        }));
        if (stick) scrollBuilderChat(true); else maybeJump();
      }
    }
    state.seenEvents = events.length;

    // As soon as the job is bound to a real project, refresh the selector so the
    // name appears (no longer stuck on "New app") even while the build continues.
    try {
      const earlyPid = job.projectId || job.result?.projectId || null;
      if (earlyPid && earlyPid !== state.projectId) {
        state.projectId = earlyPid;
        rememberProject(earlyPid);
        loadProjects().then(() => {
          const sel = $('projectSelect');
          if (sel) sel.value = earlyPid;
        }).catch(() => {});
      } else if (earlyPid && state.projectId === earlyPid) {
        // Name may have been finalized server-side — refresh list once
        if (!state._nameRefreshedFor || state._nameRefreshedFor !== earlyPid) {
          state._nameRefreshedFor = earlyPid;
          loadProjects().then(() => {
            const sel = $('projectSelect');
            if (sel) sel.value = earlyPid;
          }).catch(() => {});
        }
      }
    } catch {}


    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      try {
        if (state._planProgressTimer) { clearTimeout(state._planProgressTimer); state._planProgressTimer = null; }
        if (job.status === 'cancelled') {
          state._planProgressHoldUntil = 0;
          setChatPlanProgress(0, { visible: false });
        } else {
          const failed = job.status === 'failed';
          const holdMs = failed ? 4500 : 1600;
          state._planProgressHoldUntil = Date.now() + holdMs;
          setChatPlanProgress(100, {
            label: failed ? 'Issue found' : 'Completed',
            visible: true,
            failed,
            complete: !failed,
          });
          state._planProgressTimer = setTimeout(() => {
            state._planProgressTimer = null;
            state._planProgressHoldUntil = 0;
            try { if (!state.busy) setChatPlanProgress(0, { visible: false }); } catch {}
          }, holdMs);
        }
      } catch {}
      stopJobWatch(); setBusy(false);
      if (typeof window.pafFinalizeSyntheticPlan === 'function') {
        window.pafFinalizeSyntheticPlan(jobId, job.status === 'done' ? 'completed' : 'cancelled');
      }
      const result = job.result || {};
      const finalPlan = result.orchestratorPlan?.steps?.length ? result.orchestratorPlan : cardPlan;
      if (finalPlan) {
        renderOrchestratorCard(finalPlan, {
          jobId,
          events: state.jobEvents[jobId],
          currentAction: job.currentAction || finalPlan.currentAction,
          jobStatus: job.status,
          error: job.error || result.error || '',
          screenshots: shots,
        });
      }
      const blockingScan = result.tested?.scan || result.security;
      if (result.projectId && result.projectId !== state.projectId) {
        state.projectId = result.projectId;
        await loadProjects();
        await openProject(result.projectId, false);
      } else if (
        state.projectId
        && ['done', 'failed', 'needs_action', 'waiting_approval', 'paused', 'cancelled'].includes(job.status)
        && typeof window.pafRefreshSplitPreview === 'function'
      ) {
        window.pafRefreshSplitPreview(null, { force: true });
      }
      if (job.status === 'done' && (job.type === 'import_app' || job.result?.importDiff || job.result?.compareAvailable)) {
        if (job.result?.importDiff) {
          renderImportDiffCard({ diff: job.result.importDiff, summary: job.result.importDiff.summary });
        } else if (state.projectId) {
          showImportDiff().catch(() => {});
        }
        offerImportCompareActions();
      }
      if (job.status === 'done' && (job.type === 'upgrade_inspect' || job.type === 'upgrade_github_import')) {
        if (result.projectId && result.projectId !== state.projectId) {
          state.projectId = result.projectId;
          await loadProjects();
          await openProject(result.projectId, false);
        }
        renderUpgradeBaseline(result);
        if (state.projectId) await askUpgradeRequest();
      }
      if (job.status === 'done' && job.type === 'upgrade_request' && result.plan && !result.execution) {
        renderUpgradePlan(result.plan, result.plan.request || '');
      }
      if (job.status === 'done' && job.type === 'upgrade_request' && result.execution) {
        const state = result.execution;
        const pending = (state.tasks || []).filter(t => ['pending','waiting_user','failed','blocked'].includes(t.status));
        add('ai', result.brief || `Rule ${state.status}. ${state.cycle || 0} cycle(s) completed.`);
        if (result.needsUserAction) add('ai', `🔑 ${result.needsUserAction}`);
        else if (pending.length) add('ai', `Next: Builder stopped safely with ${pending.length} task(s) remaining. No identical repair was repeated.`);
      }
      if (result.session) renderUpgradeSession(result.session);
      if (result.status === 'needs_field_choice') renderFieldChoiceCard(state.projectId);
      if (result.status === 'needs_confirmation' && result.code === 'UNREACHABLE') {
        add('system', 'SoloHost validator unreachable. Use Accept unverified on the next Publish, or retry later.');
      }
      if (result.paused && result.resumable) {
        setBusy(false);
        renderUpgradeSession(result.session || result.execution || null);
        if (result.brief) add('ai', result.brief);
        try {
          renderIncompleteBanner({ projectIncomplete: true, partialCheckpoint: true, id: state.projectId });
        } catch {}
      }
      const runtimeFailed = extractRuntime(result)?.status === 'failed';
      const needsRecoveryCard = job.status === 'failed'
        || job.status === 'cancelled'
        || (job.status === 'done' && (runtimeFailed || jobOutcome === 'ROLLED_BACK' || jobOutcome === 'FAILED'));
      if (needsRecoveryCard && state._recoveryShownForJobId !== jobId) {
        state._recoveryShownForJobId = jobId;
        const isViNow = uiLangCode() === 'vi';
        const rawErr = String(result.diagnosis?.brief || result.brief || job.error || result.error || (job.status === 'cancelled'
          ? recoveryCopy('titleCancelled')
          : recoveryCopy('titleFailed')));
        // Promotion discard: auto-retry via recovery card helper (no 3-button wall for ordinary users)
        const friendlyReason = (String(result.providerCode || '').startsWith('AI_LOCKED_MODEL_') || /Locked model .+ stopped/i.test(rawErr))
          ? formatLockedModelErrorUi(result, rawErr)
          : (typeof humanizeBuildError === 'function' ? humanizeBuildError(rawErr, isViNow) : rawErr);
        renderRecoveryCard({
          status: job.status === 'cancelled' ? 'cancelled' : 'failed',
          jobId,
          missionId: result.missionId || job.missionId || state.lastFailedMissionId || null,
          projectId: result.projectId || job.projectId || state.projectId || null,
          reason: friendlyReason,
          errorDetail: job.error || result.error || result.diagnosis?.brief || '',
        });
      }
      const reportFailure = Array.isArray(result.reports) && result.reports.find((r) => r.status === 'failed' || r.status === 'blocked');
      if (reportFailure) {
        const failure = `${reportFailure.action}: ${String(reportFailure.error || 'blocked').split('\n')[0].slice(0, 140)}`;
        add('ai', failure);
        if (!cardPlan && !result.orchestratorPlan) renderRepairAction(failure);
      }
      if (result.status === 'github_actions_failed' && result.diagnosis) {
        renderRepairAction(result.diagnosis);
      }
      if (Number(blockingScan?.critical) > 0) renderSecurityRepairAction(blockingScan);
      if (result.brief) add('ai', result.brief);
      else if (result.reply) add('ai', result.reply);
      else if (state.projectId) { await loadProjects(); }
      summarizeResult(result, job.status);
      if (result.guide) renderGuide(result.guide);
      const live = extractRuntime(result);
      if (live?.status === 'passed') setLive(true);
      if (live?.status === 'stopped' || result.status === 'released') setLive(Boolean(live?.status === 'passed'));
      if (chatNearBottom()) scrollBuilderChat(true); else maybeJump();
      return;
    }

    // A successful poll proves the backend still owns the job. Keep the chat in a
    // waiting state until the server records a terminal status.
    scheduleJobPoll(jobId, 700);
  } catch (e) {
    if (state.jobId !== jobId || state.watchSeq !== seq) return;
    if (e?.status === 404 || /Job not found/i.test(String(e?.message || ''))) {
      await recoverMissingJob(jobId, seq);
      return;
    }
    state.pollFailures += 1;
    const delay = Math.min(5000, 700 * (2 ** Math.min(state.pollFailures, 3)));
    setBusy(true, state.pollFailures === 1 ? 'Reconnecting…' : 'Still working…');
    if (state.pollFailures === 1) add('system', '↻ Still waiting for the current job. Chat stays open until the result arrives.');
    scheduleJobPoll(jobId, delay);
  } finally {
    if (state.pollInFlightJobId === jobId) {
      state.pollInFlight = false;
      state.pollInFlightJobId = null;
    }
  }
}
// Fix: `result.runtime` can be either the preview engine name as a plain string
// (e.g. "native-preview", set by src/runtime/native-preview.js) or, in older/other
// result shapes, an object carrying { status, previewPath, url, ... }. Treating the
// string case as the object silently made `runtime.status` always undefined, so the
// "Open the test UI" link (and the Live indicator) never rendered even after a
// successful Run. This only reads it as the runtime object when it actually is one.
function extractRuntime(result) {
  if (result?.runtime && typeof result.runtime === 'object') return result.runtime;
  if (result?.result?.runtime && typeof result.result.runtime === 'object') return result.result.runtime;
  if (result?.previewPath || result?.url || result?.publicUiUrl) return result;
  return null;
}

function renderSecurityRepairAction(scan) {
  const critical = Number(scan?.critical) || 0;
  if (critical < 1) return;
  const report = [
    'RELEASE_SECURITY_BLOCKED',
    scan.summary || `${critical} high-impact security issue(s) must be fixed before public release.`,
    scan.copy_for_ai || '',
  ].filter(Boolean).join('\n\n');
  renderRepairAction(report, critical);
}

function renderRepairAction(errorText, securityCount = 0) {
  if (!state.projectId) return;
  const box = document.createElement('div'); box.className = 'msg ai';
  const isSecurity = securityCount > 0 || /RELEASE_SECURITY_BLOCKED|security issue|security warning/i.test(errorText);
  if (isSecurity) {
    box.classList.add('securityRepairAction');
    document.querySelectorAll('.securityRepairAction').forEach((el) => el.remove());
  }
  const title = document.createElement('div');
  title.textContent = isSecurity ? '🛡️ Security fix available' : '🛠️ Fix this problem with AI';
  title.style.fontWeight = '700';
  box.appendChild(title);
  const note = document.createElement('div');
  note.className = 'small';
  note.textContent = isSecurity
    ? 'Public release is paused until all high-impact findings are fixed. Start a targeted AI repair; the security gate will run again and cannot be bypassed.'
    : 'AI will inspect the error, logs, recent activity, and affected files before changing anything.';
  box.appendChild(note);
  const row = document.createElement('div'); row.className = 'actionCard';
  const b = document.createElement('button');
  b.textContent = isSecurity
    ? `🛡️ Fix ${securityCount > 1 ? `${securityCount} security issues` : 'security issue'}`
    : '🛠️ Diagnose & Fix';
  b.onclick = async () => {
    if (state.busy) return;
    setBusy(true, isSecurity ? 'Fixing security…' : 'Diagnosing & fixing…');
    try {
      const feedback = (isSecurity ? 'SAFE REPAIR\n' : 'DIAGNOSE_AND_FIX\n')
        + 'USER REQUEST: diagnose and fix the problem\n\nEVIDENCE REPORT:\n' + String(errorText || '').slice(0, 8000);
      const form = new FormData();
      form.append('feedback', feedback);
      form.append('uiLocale', uiLocale());
      const response = await fetch('/api/projects/' + state.projectId + '/improve', { method: 'POST', body: form });
      const r = await response.json().catch(() => ({}));
      if (!response.ok) {
        setBusy(false);
        const needsKey = /AI key|not configured|AI_UNAVAILABLE|No active AI/i.test(String(r.error || ''));
        add('ai', needsKey
          ? (uiT('msg.needsAiKey', 'Deterministic checks only — add an AI key in ⚙ Settings (Gemini recommended) to let AI repair this.') + '\n' + (r.error || ''))
          : (r.error || 'Diagnose could not start.'), { force: true });
        return;
      }
      if (r.jobId) watch(r.jobId);
      else setBusy(false);
    } catch (e) {
      handleJobActionError(e);
    }
  };
  row.appendChild(b); box.appendChild(row);
  const stick = chatNearBottom();
  $('chat').appendChild(box); if (stick) scrollBuilderChat(true); else maybeJump();
}

function summarizeResult(result, status) {
  const runtime = extractRuntime(result);
  if (result?.provider || result?.model) { /* attribution shown on brief */ }
  if (status === 'failed' && !result.brief) {
    if (/JOB_TIMEOUT/i.test(String(result.error || ''))) {
      add('ai', 'Timed out — the AI or network took too long. Tap Cancel if still busy, or Switch model in Settings, then try again.');
    } else {
      add('ai', result.error || 'RESULT: Not ready.\nNEXT: Use Diagnose & Fix above, or tell me what you want changed.');
    }
    return;
  }
  if (runtime?.status === 'passed' && (runtime.previewPath || runtime.url || runtime.publicUiUrl)) {
    const rawPreviewUrl = runtime.publicUiUrl || runtime.previewPath || runtime.url;
    const freshPreviewUrl = /^\/preview\//.test(String(rawPreviewUrl)) && !/[?&]v=/.test(String(rawPreviewUrl))
      ? `${rawPreviewUrl}${String(rawPreviewUrl).includes('?') ? '&' : '?'}v=${Date.now().toString(36)}`
      : rawPreviewUrl;
    addLink('Open the test UI', freshPreviewUrl, freshPreviewUrl);
    const rtNote = (runtime.message && (runtime.message[uiLocale()] || runtime.message.en))
      || uiT('preview.notice', "Docker isn't available in preview — running isolated native/Node preview.");
    add('ai', rtNote);
  }
  if (Array.isArray(result.previewEnvWarnings) && result.previewEnvWarnings.length) {
    const isVi = uiLocale().toLowerCase().startsWith('vi');
    const warnMsg = result.previewEnvWarnings.map((w) => (isVi ? (w.vi || w.en) : (w.en || w.vi)) || String(w)).filter(Boolean).join('\n');
    if (warnMsg) add('system', `⚙ ${warnMsg}`);
  }
  if (Array.isArray(result.downloads)) {
    result.downloads.forEach((d) => addLink(
      d.kind === 'image' ? 'Download Docker image (.tar)' :
        (d.kind === 'solohost' ? 'Download SoloHost install kit' :
          (d.kind === 'github-fallback' ? 'Download Windows GitHub fallback (.ps1)' : 'Download project ZIP')),
      d.url, d.filename));
  } else if (result.imageFile?.status === 'passed' && result.imageFile?.filename) {
    addLink('Download Docker image (.tar)', `/api/projects/${state.projectId}/image`, result.imageFile.filename);
  }
  if (result.next) add('ai', `Next: ${result.next}`);
  const vsum = result.verificationSummary || result.result?.verificationSummary || result.tested?.verificationSummary;
  if (vsum?.channels) renderVerificationCard(vsum);
  const acc = result.acceptance || result.result?.acceptance;
  if (acc?.criteria?.length) renderAcceptanceCard(acc);
  const alts = result.alternatives || result.result?.alternatives;
  if (alts?.items?.length) renderAlternativesCard(alts);
  if (Array.isArray(result.questions) && result.questions.length) renderQuestions(result.questions);
  if (Array.isArray(result.checklist)) add('system', result.checklist.join('\n'));
  if (result.workPlan?.steps?.length) renderWorkPlan(result.workPlan);
  if (result.installReady) add('ai', 'Ready to install. The required file is available above.');
  if (result.fallback?.steps && !result.installReady) add('ai', result.fallback.steps.join('\n'));
  if (result.repoChoice && Array.isArray(result.choices)) renderRepoChoices(result.choices);
  if (result.githubPublish?.guide?.classic) {
    add('ai', '🔐 GitHub setup guide:\n' + result.githubPublish.guide.classic.join('\n') + '\n\n⚙ Workflow permission:\n' + (result.githubPublish.guide.workflow || []).join('\n'));
    if (result.githubPublish.guide.tokenUrl) addLink('Open GitHub token page', result.githubPublish.guide.tokenUrl, result.githubPublish.guide.tokenUrl);
  }
}
function statusBadgeMeta(status) {
  const s = String(status || 'NOT_TESTED').toUpperCase();
  if (s === 'PASS') return { cls: 'st-pass', text: uiT('verify.pass', 'PASS') };
  if (s === 'FAIL') return { cls: 'st-fail', text: uiT('verify.fail', 'FAIL') };
  if (s === 'TIMEOUT') return { cls: 'st-timeout', text: uiT('verify.timeout', 'TIMEOUT') };
  if (s === 'PARTIAL') return { cls: 'st-warning', text: uiT('verify.partial', 'PARTIAL') };
  if (s === 'WARNING') return { cls: 'st-warning', text: uiT('verify.warning', 'WARNING') };
  if (s === 'NOT_AVAILABLE') return { cls: 'st-na', text: uiT('verify.notAvailable', 'NOT AVAILABLE') };
  return { cls: 'st-nt', text: uiT('verify.notTested', 'NOT TESTED') };
}
function renderVerificationCard(summary) {
  if (!summary || !summary.channels) return;
  document.querySelectorAll('.msg.system.verificationSummaryCard').forEach((el) => el.remove());
  const box = document.createElement('div');
  box.className = 'msg system verificationSummaryCard';
  const head = document.createElement('div');
  head.className = 'vsum-head';
  const titleEl = document.createElement('span');
  titleEl.textContent = `🧪 ${uiT('verify.title', 'Verification status')}`;
  const overall = statusBadgeMeta(summary.overallStatus);
  const overallBadge = document.createElement('span');
  overallBadge.className = `vsum-badge ${overall.cls}`;
  overallBadge.textContent = overall.text;
  head.append(titleEl, overallBadge);
  box.appendChild(head);

  const grid = document.createElement('div');
  grid.className = 'vsum-grid';
  const order = [
    ['static', uiT('verify.static', 'Static')],
    ['tests', uiT('verify.tests', 'Unit / API tests')],
    ['build', uiT('verify.build', 'Build')],
    ['runtime', uiT('verify.runtime', 'Preview')],
    ['browser', uiT('verify.browser', 'Browser QA')],
    ['acceptance', uiT('verify.acceptance', 'Acceptance')],
  ];
  order.forEach(([key, label]) => {
    const ch = summary.channels[key];
    if (!ch) return;
    const meta = statusBadgeMeta(ch.status);
    const row = document.createElement('div');
    row.className = 'vsum-row';
    const lbl = document.createElement('span');
    lbl.className = 'vsum-label';
    lbl.textContent = label;
    const detail = document.createElement('span');
    detail.className = 'vsum-detail';
    detail.textContent = String(ch.detail || '').slice(0, 110);
    const badge = document.createElement('span');
    badge.className = `vsum-badge ${meta.cls}`;
    badge.textContent = meta.text;
    row.append(lbl, detail, badge);
    grid.appendChild(row);
  });
  box.appendChild(grid);
  $('chat').appendChild(box);
  maybeJump();
}
function renderAcceptanceCard(acc) {
  const box = document.createElement('div');
  box.className = 'msg system verifyCard';
  const head = document.createElement('div');
  head.className = 'verifyCardHead';
  const statusLabel = acc.passed
    ? uiT('acceptance.passed', 'Verified')
    : uiT('acceptance.failed', 'Needs fix');
  head.textContent = `${uiT('acceptance.title', '🎯 Acceptance criteria')} · ${acc.passedCount || 0}/${acc.totalCount || acc.criteria.length} (${statusLabel})`;
  box.appendChild(head);
  const list = document.createElement('div');
  list.className = 'verifyList';
  (acc.criteria || []).forEach((c) => {
    const row = document.createElement('div');
    const mark = c.status === 'passed' ? '✓' : c.status === 'failed' ? '✗' : '○';
    row.className = `verifyItem verify-${c.status || 'pending'}`;
    row.textContent = `${mark} ${c.label || c.id}${c.detail ? ` — ${c.detail}` : ''}`;
    list.appendChild(row);
  });
  box.appendChild(list);
  $('chat').appendChild(box); maybeJump();
}
function renderAlternativesCard(alts) {
  const box = document.createElement('div');
  box.className = 'msg ai altCard';
  const head = document.createElement('div');
  head.className = 'verifyCardHead';
  head.textContent = uiT('alternatives.title', '💡 Optimal next options');
  box.appendChild(head);
  if (alts.summary) {
    const note = document.createElement('div');
    note.className = 'small';
    note.textContent = alts.summary;
    box.appendChild(note);
  }
  const itemsWrap = document.createElement('div');
  itemsWrap.className = 'altList';
  (alts.items || []).forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'altItem';
    const title = document.createElement('div');
    title.className = 'altItemTitle';
    title.textContent = `${idx + 1}. ${item.title || ''}`;
    row.appendChild(title);
    if (item.description) {
      const desc = document.createElement('div');
      desc.className = 'small';
      desc.textContent = item.description;
      row.appendChild(desc);
    }
    if (item.suggestedPrompt) {
      const card = document.createElement('div');
      card.className = 'actionCard';
      const btn = document.createElement('button');
      btn.textContent = `⚡ ${uiT('alternatives.apply', 'Try this option')}`;
      btn.onclick = () => {
        if (state.busy) return;
        const msgEl = $('message');
        if (msgEl) msgEl.value = item.suggestedPrompt;
        handleTextCommand(item.suggestedPrompt);
      };
      card.appendChild(btn);
      row.appendChild(card);
    }
    itemsWrap.appendChild(row);
  });
  box.appendChild(itemsWrap);
  $('chat').appendChild(box); maybeJump();
}
function renderWorkHistory(history) {
  const box = document.createElement('div'); box.className = 'msg system';
  const title = document.createElement('div'); title.textContent = '🕘 Recent work'; title.style.fontWeight = '700'; box.appendChild(title);
  history.slice(-12).forEach((item) => {
    const row = document.createElement('div');
    const mark = item.status === 'done' ? '✓' : item.status === 'failed' ? '⚠' : '•';
    row.textContent = `${mark} ${item.type}: ${item.summary || item.error || item.status}`;
    box.appendChild(row);
  });
  $('chat').appendChild(box); maybeJump();
}
function renderWorkPlan(plan) {
  const box = document.createElement('div'); box.className = 'msg system';
  const title = document.createElement('div');
  title.textContent = `📋 Job plan · ${plan.status || 'running'}`;
  title.style.fontWeight = '700'; box.appendChild(title);
  (plan.steps || []).forEach((step) => {
    const row = document.createElement('div');
    const marker = step.status === 'done' ? '✓' : step.status === 'failed' ? '⚠' : step.status === 'blocked' ? '⏸' : step.status === 'running' ? '•' : '○';
    row.textContent = `${marker} ${step.order || ''}. ${step.goal || step.action || 'Step'}${step.error ? ` — ${step.error}` : ''}`;
    box.appendChild(row);
  });
  if (plan.handoff) {
    const note = document.createElement('div'); note.className = 'small'; note.textContent = plan.handoff; box.appendChild(note);
  }
  $('chat').appendChild(box); maybeJump();
}
function renderRepoChoices(choices) {
  const box = document.createElement('div'); box.className = 'msg ai';
  const title = document.createElement('div'); title.textContent = '📦 Repository already exists'; box.appendChild(title);
  const row = document.createElement('div'); row.className = 'actionCard';
  (choices || []).slice(0, 2).forEach((choice) => {
    const b = document.createElement('button'); b.textContent = choice.label; b.onclick = async () => {
      if (state.busy) return; setBusy(true, 'Publishing…');
      try {
        const body = { approved: true, confirm: true, push: true, interactiveFields: true, existingAction: choice.action, repoName: choice.repoName };
        const r = await api(`/api/projects/${state.projectId}/release`, { method: 'POST', body: JSON.stringify(body) });
        watch(r.jobId);
      } catch (e) { handleJobActionError(e); }
    }; row.appendChild(b);
  });
  box.appendChild(row); $('chat').appendChild(box); maybeJump();
}
function addLink(label, href, text) {
  const el = document.createElement('div'); el.className = 'msg ai';
  const p = document.createElement('div'); p.textContent = label; el.appendChild(p);
  // Fix: many embedded WebViews (including Pi Desktop's) don't support opening a new
  // tab/window at all — target="_blank" and window.open() silently do nothing when
  // tapped there. Resolve to an absolute URL (relative "/preview/..." only worked by
  // accident, and breaks if copied elsewhere) and, on click, try a new tab first;
  // if the environment blocks/ignores that, fall back to same-tab navigation, which
  // works everywhere. Desktop-browser users keep normal right-click/long-press.
  let absolute = href;
  try { absolute = new URL(href, window.location.origin).href; } catch {}
  const a = document.createElement('a');
  a.href = absolute; a.rel = 'noopener'; a.textContent = text || absolute; a.style.color = '#8b7cff'; a.style.fontWeight = '700';
  a.addEventListener('click', (e) => {
    // Same-tab is the reliable path in Pi Desktop WebViews. The preview page
    // itself has a project-aware Back link, so browser history cannot land on New App.
    e.preventDefault();
    window.location.assign(absolute);
  });
  el.appendChild(a);
  const stick = chatNearBottom();
  $('chat').appendChild(el); if (stick) scrollBuilderChat(true); else maybeJump();
}
function renderQuestions(questions) {
  const list = (questions || []).slice(0, 3);
  if (!list.length) return;
  state.pendingAnswers = {};
  state.awaitingChoices = true;
  const box = document.createElement('div'); box.className = 'msg ai';
  const title = document.createElement('div'); title.textContent = 'Choose every option below, or type your own answers in chat.'; box.appendChild(title);
  list.forEach((q, i) => {
    const key = q.id || `q${i}`;
    const qEl = document.createElement('div'); qEl.style.marginTop = '8px'; qEl.textContent = `${i + 1}. ${q.question}`; box.appendChild(qEl);
    const row = document.createElement('div'); row.className = 'actionCard';
    (q.options || []).slice(0, 4).forEach((option) => {
      const b = document.createElement('button'); b.textContent = option;
      b.onclick = () => {
        if (state.busy) return;
        state.pendingAnswers[key] = option;
        row.querySelectorAll('button').forEach((x) => { x.style.outline = ''; });
        b.style.outline = '2px solid #8b7cff';
        const left = list.filter((item, idx) => !state.pendingAnswers[item.id || `q${idx}`]).length;
        hint.textContent = left ? `${left} choice(s) left. Or type a custom answer in chat.` : 'All choices picked. Tap Continue.';
        go.disabled = left > 0;
      };
      row.appendChild(b);
    });
    box.appendChild(row);
  });
  const hint = document.createElement('div'); hint.className = 'small'; hint.textContent = 'Pick every choice, or type your own answers and send.'; box.appendChild(hint);
  const go = document.createElement('button'); go.textContent = 'Continue'; go.disabled = true; go.style.marginTop = '8px';
  go.onclick = () => submitQuestionAnswers(list);
  box.appendChild(go);
  const stick = chatNearBottom();
  $('chat').appendChild(box); if (stick) scrollBuilderChat(true); else maybeJump();
}
async function submitQuestionAnswers(questions) {
  if (state.busy) return;
  if (!state.projectId) { add('ai', 'Create the project first, then answer the choices.'); return; }
  const answers = { ...(state.pendingAnswers || {}) };
  questions.forEach((q, i) => { if (!answers[q.id || `q${i}`] && q.question) answers[q.id || `q${i}`] = q.question; });
  state.awaitingChoices = false;
  setBusy(true, 'Saving your choices…');
  try {
    const r = await api(`/api/projects/${state.projectId}/answer`, { method: 'POST', body: JSON.stringify({ answers, uiLocale: uiLocale() }) });
    watch(r.jobId);
  } catch (e) { handleJobActionError(e); }
}
async function inspectDocker() {
  if (state.busy) return;
  setBusy(true, 'Reading Docker apps…');
  try {
    const data = await api('/api/docker/containers?all=0');
    if (data.status !== 'passed') throw new Error(data.reason || data.error || 'Docker is not available.');
    if (!data.items.length) add('ai', 'No running Docker apps were found.');
    else {
      add('ai', `I found ${data.items.length} running Docker app(s). Pick one to analyze:`);
      const stick = chatNearBottom();
      data.items.slice(0, 20).forEach((c) => {
        const box = document.createElement('div'); box.className = 'msg system';
        const title = document.createElement('div'); title.textContent = `🐳 ${c.name} · ${c.image} · ${c.status}`; box.appendChild(title);
        const row = document.createElement('div'); row.className = 'actionCard';
        for (const [label, fn] of [['🔎 Check', () => inspectNamedContainer(c.name)], ['📥 Copy', () => importContainer(c.name)]]) { const b = document.createElement('button'); b.textContent = label; b.onclick = fn; row.appendChild(b); }
        box.appendChild(row); $('chat').appendChild(box);
      });
      if (stick) scrollBuilderChat(true); else maybeJump();
      add('ai', 'Choose Check to inspect an app, or Copy to turn it into a project for upgrades.');
    }
  } catch (e) { add('ai', e.message); }
  finally { setBusy(false); }
}
async function inspectNamedContainer(name) {
  if (state.busy) return;
  setBusy(true, 'Analyzing Docker app…');
  try {
    const r = await api(`/api/docker/containers/${encodeURIComponent(name)}/analyze`, { method: 'POST', body: '{}' });
    add('ai', `${r.container.name || name}\nImage: ${r.container.image}\nState: ${r.container.state}\nHealth: ${r.container.health}\nFindings: ${r.findings.length}`);
    if (r.logs) add('system', r.logs.slice(-3500), { small: 'Recent container logs' });
    if (r.findings.length) r.findings.forEach((f) => add(f.severity === 'critical' ? 'error' : 'system', `${f.title}: ${f.detail}`));
    add('ai', 'If you want, I can copy this running app into a project and work on it like any other app.');
  } catch (e) { add('ai', e.message); }
  finally { setBusy(false); }
}
async function handleTextCommand(text) {
  const m = text.match(/^(?:analyze|inspect|check)\s+(?:docker\s+)?(?:app|container)?\s*[:#]?\s*(\S+)$/i);
  if (m && !state.projectId) return inspectNamedContainer(m[1]);
  const c = text.match(/^(?:copy|import)\s+(?:docker\s+)?(?:app|container)?\s*[:#]?\s*(\S+)$/i);
  if (c && !state.projectId) return importContainer(c[1]);
  return sendMessage();
}
async function importContainer(name) {
  if (state.busy) return;
  setBusy(true, 'Copying Docker app into a project…');
  try { const r = await api(`/api/docker/containers/${encodeURIComponent(name)}/import`, { method: 'POST', body: '{}' }); state.projectId = r.projectId; await loadProjects(); await openProject(r.projectId, false); add('ai', 'The running Docker app is now a project. I can inspect, fix, test, and improve it here.'); } catch (e) { add('ai', e.message); } finally { setBusy(false); }
}
const MAX_ATTACH_BYTES = 20 * 1024 * 1024;
function renderFiles() {
  const host = $('attachments');
  if (!host) return;
  host.innerHTML = state.files.map((f, i) => {
    const over = Number(f?.size || 0) > MAX_ATTACH_BYTES;
    const sizeMb = f?.size ? `${(f.size / (1024 * 1024)).toFixed(f.size < 1024 * 1024 ? 2 : 1)} MB` : '';
    const statusTxt = over
      ? uiT('attach.tooLarge', 'Max 20 MB')
      : uiT('attach.statusQueued', 'Ready');
    return `<span class="attachment${over ? ' is-oversize' : ' is-ready'}" title="${esc(f.name)} ${esc(sizeMb)}">📎 ${esc(f.name)}${sizeMb ? ` · ${esc(sizeMb)}` : ''} <span class="attachmentStatus">${esc(statusTxt)}</span> <button type="button" data-remove="${i}" aria-label="${esc(uiT('attach.remove', 'Remove file'))}">×</button></span>`;
  }).join('');
}
function esc(v) { return String(v || '').replace(/[&<>'"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c])); }
function renderHubList(hub) {
  const box = $('hubList');
  if (!box) return;
  const rows = hub?.connections || [];
  if (!rows.length) {
    box.textContent = typeof uiT === 'function' ? uiT('st.noProviderConnected', 'No AI provider connected yet.') : 'No AI provider connected yet.';
    return;
  }
  box.innerHTML = rows.map((c) => {
    const models = c.models || [];
    const verified = models.filter(m => m.verified).length || 0;
    const modelIds = models.map(m => m.id).filter(Boolean).slice(0, 4).join(', ');
    const buttons = `<span class="hubActions"><button type="button" data-hub-refresh="${esc(c.id)}">↻</button><button type="button" data-hub-remove="${esc(c.id)}">×</button></span>`;
    return `<div class="hubRow"><span>${c.status === 'VERIFIED' && verified ? '✓' : '•'} ${esc(c.name)} · ${esc(c.masked || 'key')} · ${verified}/${models.length || 0} models${modelIds ? ` · ${esc(modelIds)}` : ''}</span>${buttons}</div>`;
  }).join('');
}
function simpleHubStatusText(rawMsg = '') {
  const s = String(rawMsg || '').toLowerCase();
  const t = (k, d) => (typeof uiT === 'function' ? uiT(k, d) : d);
  if (/invalid|401|403|api key|auth/.test(s)) return t('st.statusInvalidKey', 'Invalid key');
  if (/quota|rate[_ -]?limit|429|limit/.test(s)) {
    const m = String(rawMsg || '').match(/(\d{1,2}:\d{2})/);
    const base = t('st.statusLimitReached', 'Limit reached, try again later');
    return m ? `${base} (${m[1]})` : base;
  }
  return rawMsg || t('st.statusInvalidKey', 'Invalid key');
}
async function addHubProvider() {
  const provider = $('hubProvider')?.value;
  const apiKey = $('hubKey')?.value?.trim();
  const baseUrl = $('hubBase')?.value?.trim();
  const t = (k, d) => (typeof uiT === 'function' ? uiT(k, d) : d);
  if (!apiKey) { $('settingsState').textContent = t('st.pasteKey', 'Paste API key'); return; }
  $('settingsState').textContent = t('status.working', 'Working…');
  try {
    await api('/api/ai/hub/connect', { method: 'POST', body: JSON.stringify({ provider, apiKey, baseUrl }) });
    $('hubKey').value = ''; $('hubBase').value = '';
    await loadHub();
    $('settingsState').textContent = `${t('st.statusReady', 'Ready')} · ${provider}`;
    await loadStatus();
    // P0.2: Auto-continue preserved idea immediately after connecting AI
    const savedIdea = window.__pendingIdeaAfterConnect || '';
    if (savedIdea) {
      window.__pendingIdeaAfterConnect = '';
      try { $('settings').hidden = true; } catch {}
      const input = $('message');
      if (input) {
        input.value = savedIdea;
        sendMessage();
      }
    }
  } catch (e) { $('settingsState').textContent = simpleHubStatusText(e.message); }
}
async function refreshHub(id) {
  try {
    const r = await api('/api/ai/hub/refresh', { method: 'POST', body: JSON.stringify({ id }) });
    renderHubList(r.hub); renderProviderSelector(r.hub); renderModelSelectors(r.hub);
    $('settingsState').textContent = 'Models refreshed. Only previously verified models remain eligible until verified again.';
  } catch (e) { $('settingsState').textContent = e.message; }
}
async function removeHub(id) {
  try {
    const r = await api('/api/ai/hub/remove', { method: 'POST', body: JSON.stringify({ id }) });
    renderHubList(r.hub); renderProviderSelector(r.hub); renderModelSelectors(r.hub);
    $('settingsState').textContent = 'Connection removed.'; await loadStatus();
  } catch (e) { $('settingsState').textContent = e.message; }
}
async function loadSettings() {
  try {
    state.settings = await api('/api/settings');
    $('setGhOwner').value = state.settings.github?.owner || '';
    if ($('setMadeByBadge')) $('setMadeByBadge').checked = state.settings.branding?.madeByBadge !== false;
    $('settingsState').textContent = '';
    await loadHub();
  } catch {}
}
async function saveSettings() {
  try {
    const madeBy = $('setMadeByBadge') ? $('setMadeByBadge').checked : true;
    await api('/api/settings', {
      method: 'POST',
      body: JSON.stringify({
        GITHUB_TOKEN: $('setGhToken').value,
        GITHUB_OWNER: $('setGhOwner').value,
        ENABLE_MADE_BY_BADGE: madeBy ? 'true' : 'false',
        madeByBadge: madeBy,
        setupComplete: true,
      }),
    });
    $('setGhToken').value = '';
    $('settingsState').textContent = 'Saved.';
    await loadStatus(); await loadHub();
  } catch (e) { $('settingsState').textContent = e.message; }
}
function renderGuide(guide) {
  if (!guide?.label) return;
  const box = document.createElement('div'); box.className = 'msg ai';
  const t = document.createElement('div'); t.textContent = `Next step ${guide.step || ''}: ${guide.title || ''}`.trim(); box.appendChild(t);
  const d = document.createElement('div'); d.className = 'small'; d.textContent = guide.detail || ''; box.appendChild(d);
  if (guide.label && guide.action) {
    const row = document.createElement('div'); row.className = 'actionCard';
    const b = document.createElement('button'); b.textContent = guide.label; b.onclick = () => { if (state.busy) return; quick(guide.action, guide.payload || {}); }; row.appendChild(b);
    box.appendChild(row);
  }
  $('chat').appendChild(box); maybeJump();
}
const SAMPLE_IDEA_KEYS = [
  'welcome.sample.1',
  'welcome.sample.2',
  'welcome.sample.3',
  'welcome.sample.4',
  'welcome.sample.5',
  'welcome.sample.6',
];
let __lastSampleIdeaIdx = -1;
function pickRandomSampleIdea() {
  const pool = SAMPLE_IDEA_KEYS
    .map((key) => {
      const val = uiT(key, '');
      return (val && val !== key) ? val : '';
    })
    .filter(Boolean);
  if (!pool.length) return uiT('welcome.ideaText', 'Build a family expense tracker with categories and monthly budget charts');
  let idx = Math.floor(Math.random() * pool.length);
  if (pool.length > 1 && idx === __lastSampleIdeaIdx) idx = (idx + 1 + Math.floor(Math.random() * (pool.length - 1))) % pool.length;
  __lastSampleIdeaIdx = idx;
  return pool[idx];
}
function fillSampleIdeaText(text) {
  const msg = $('message');
  if (!msg) return;
  msg.value = String(text || '');
  msg.focus();
  msg.setSelectionRange(msg.value.length, msg.value.length);
}
function fillRandomSampleIdea() {
  fillSampleIdeaText(pickRandomSampleIdea());
}
function renderWelcome() {
  const chat = $('chat');
  if (!chat) return;
  chat.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'msg ai welcomeCard welcomeCardCentered';
  const title = uiT('welcome.title', 'What would you like to build?');
  const body = uiT('welcome.body', 'Describe your idea in your own words. AI will help you turn it into a working app. No coding experience needed.');
  const ideaLabel = uiT('welcome.idea', '💡 Try a sample idea');
  const importLabel = uiT('welcome.import', '📦 Import an existing project (ZIP or GitHub)');
  const connectPrompt = uiT('welcome.connectAiPrompt', "Connect an AI key when you're ready to build — your idea stays right in the chat box.");
  const connectBtnLabel = uiT('welcome.connectAiBtn', '⚙ Connect AI');
  box.innerHTML = `
    <h2 class="welcomeTitle">${esc(title)}</h2>
    <p class="welcomeBody">${esc(body)}</p>
    <div class="welcomeActions">
      <button type="button" class="primary welcomeIdeaBtn" data-welcome="idea">${esc(ideaLabel)}</button>
      <button type="button" class="welcomeImportBtn" data-welcome="import">${esc(importLabel)}</button>
    </div>`;
  chat.appendChild(box);
  if (!state.hasUsableAi) {
    const notice = document.createElement('div');
    notice.className = 'msg system welcomeConnectCard';
    notice.innerHTML = `<span>${esc(connectPrompt)}</span> <button type="button" class="welcomeConnectBtn" data-welcome="settings">${esc(connectBtnLabel)}</button>`;
    chat.appendChild(notice);
    const sb = notice.querySelector('[data-welcome="settings"]');
    if (sb) sb.onclick = () => {
      loadSettings();
      $('settings')?.removeAttribute('hidden');
    };
  }
  const bindWelcome = (sel, fn) => { const b = box.querySelector(sel); if (b) b.onclick = fn; };
  bindWelcome('[data-welcome="idea"]', fillRandomSampleIdea);
  bindWelcome('[data-welcome="import"]', () => {
    const zipInput = $('importZipInput');
    if (zipInput) {
      zipInput.click();
    } else if ($('message')) {
      $('message').value = 'https://github.com/';
      $('message').focus();
    }
  });
  builderChatScroll?.setFollowingLatest(true);
}

$('sendBtn').onclick = () => { if (state.busy) return cancelCurrentJob(); return handleTextCommand($('message').value.trim()); };

// UI_SIMPLE more menu
$('moreBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = $('moreMenu');
  if (!menu) return;
  menu.hidden = !menu.hidden;
});
document.addEventListener('click', () => { const m = $('moreMenu'); if (m) m.hidden = true; });
$('moreMenu')?.addEventListener('click', (e) => e.stopPropagation());
document.querySelectorAll('#moreMenu [data-more]').forEach((btn) => {
  btn.addEventListener('click', async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const act = btn.dataset.more;
    const menu = $('moreMenu');
    if (menu) menu.hidden = true;
    try {
      // Same actions as v1.7.4 data-action buttons (via quick)
      if (act === 'export') return quick('export');
      if (act === 'compare-import') return showImportDiff();
      if (act === 'import') return quick('import');
      if (act === 'sandbox') return quick('sandbox');
      if (act === 'script-run') return quick('script-run');
      if (act === 'script-github') return quick('script-github');
      if (act === 'rollback') return quick('rollback');
      if (act === 'versions') return quick('versions');
      if (act === 'compare-import') return showImportDiff();
    } catch (err) {
      add('ai', err.message || String(err));
    }
  });
});

$('message').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  // Enter sends (short commands). Shift+Enter inserts a newline. Ctrl/Cmd+Enter also sends.
  if (e.shiftKey) return;
  e.preventDefault();
  handleTextCommand(($('message').value || '').trim());
});
document.querySelectorAll('[data-action]').forEach((b) => {
  b.onclick = (e) => {
    // quickActions handles its own buttons
    if (b.closest('#quickActions')) return;
    e.preventDefault();
    const a = b.dataset.action;
    if (a === 'publish') quick('publish', { approved: true, confirm: true, push: true });
    else quick(a);
  };
});
if ($('liveBtn')) $('liveBtn').onclick = () => stopLive();
$('attachBtn').onclick = () => $('fileInput').click();
$('fileInput').onchange = () => { state.files.push(...Array.from($('fileInput').files || [])); renderFiles(); $('fileInput').value = ''; };
$('attachments').onclick = (e) => { const b = e.target.closest('[data-remove]'); if (b) { state.files.splice(Number(b.dataset.remove),1); renderFiles(); } };
$('settingsBtn').onclick = () => { loadSettings(); $('settings').hidden = false; };
$('closeSettings').onclick = () => $('settings').hidden = true;
$('saveSettings').onclick = saveSettings;
if ($('hubAdd')) $('hubAdd').onclick = addHubProvider;

function renderModelBadges(models) {
  const box = $('hubModelBadges');
  if (!box) return;
  box.innerHTML = '';
  (models || []).slice(0, 24).forEach((m) => {
    const id = m.id || m;
    const verified = m.verified === true;
    const failed = m.verified === false && m.lastError;
    const icon = verified ? '✅' : (failed ? '⚠' : '⚪');
    const span = document.createElement('button');
    span.type = 'button';
    span.className = 'ws-btn';
    span.style.cssText = 'font-size:12px;padding:2px 8px';
    span.textContent = `${icon} ${id}`;
    span.title = failed ? String(m.lastError || 'failed') : (verified ? 'verified' : 'untested');
    span.onclick = () => {
      if ($('hubModel')) $('hubModel').value = String(id).includes(':') ? id : `${($('hubProvider')?.value || 'gemini')}:${id}`;
    };
    box.appendChild(span);
  });
}

if ($('hubLoadModels')) $('hubLoadModels').onclick = async () => {
  const b = $('hubLoadModels'); const old = b.textContent;
  b.disabled = true; b.textContent = 'Loading…';
  try {
    const provider = ($('hubProvider')?.value || '').trim();
    const apiKey = ($('hubKey')?.value || '').trim();
    const baseUrl = ($('hubBase')?.value || '').trim();
    if (!provider) {
      $('settingsState').textContent = 'Choose an AI provider first.';
      return;
    }
    $('settingsState').textContent = apiKey
      ? `Fetching models from ${provider} with the key you entered…`
      : `Fetching models for ${provider} (using saved key if any)…`;
    const r = await api('/api/ai/hub/discover', {
      method: 'POST',
      body: JSON.stringify({ provider, apiKey, baseUrl }),
    });
    fillModelOptionsFromList(r.models || [], provider);
    if (r.hub) {
      renderHubList(r.hub);
      renderModelSelectors(r.hub);
    }
    const n = (r.models || []).length;
    // v2.1: Load models lists only — does not auto-fill model box or preferredModels
    if (typeof renderModelBadges === 'function') renderModelBadges(r.models || r || []);
    $('settingsState').textContent = n
      ? `Loaded ${n} model(s) from ${provider}. Type or pick a model, then ＋ Add.`
      : (r.warning || `No models returned for ${provider}. You can still type a model id manually.`);
  } catch (e) {
    $('settingsState').textContent = e.message || 'Could not load models. Check provider + API key.';
  } finally {
    b.disabled = false; b.textContent = old;
  }
};
if ($('hubRefresh')) $('hubRefresh').onclick = async () => { const rows = await api('/api/ai/hub'); for (const c of (rows.connections || [])) await refreshHub(c.id); };
$('hubList').addEventListener('click', (e) => { const r=e.target.closest('[data-hub-refresh]'); const x=e.target.closest('[data-hub-remove]'); if(r) refreshHub(r.dataset.hubRefresh); if(x) removeHub(x.dataset.hubRemove); });
if ($('hubProvider')) $('hubProvider').onchange = () => {
  const val = $('hubProvider').value;
  if ($('hubBaseWrap')) $('hubBaseWrap').hidden = val !== 'custom' && val !== 'ollama';
  if ($('hubBase')) {
    if (val === 'ollama' && !$('hubBase').value) $('hubBase').value = 'http://127.0.0.1:11434/v1';
    else if (val !== 'custom' && val !== 'ollama') $('hubBase').value = '';
  }
};
const PROVIDER_KEY_URLS = {
  gemini: 'https://aistudio.google.com/apikey',
  openai: 'https://platform.openai.com/api-keys',
  anthropic: 'https://console.anthropic.com/settings/keys',
  deepseek: 'https://platform.deepseek.com/api_keys',
  openrouter: 'https://openrouter.ai/keys',
  groq: 'https://console.groq.com/keys',
  mistral: 'https://console.mistral.ai/api-keys/',
  xai: 'https://console.x.ai/',
  together: 'https://api.together.ai/settings/api-keys',
  fireworks: 'https://fireworks.ai/account/api-keys',
  cerebras: 'https://cloud.cerebras.ai/',
  perplexity: 'https://www.perplexity.ai/settings/api',
  nvidia: 'https://build.nvidia.com/',
  cohere: 'https://dashboard.cohere.com/api-keys',
  qwen: 'https://dashscope.console.aliyun.com/apiKey',
};
if ($('stWizardKeyLink')) $('stWizardKeyLink').onclick = () => {
  const p = $('hubProvider')?.value || 'gemini';
  const url = PROVIDER_KEY_URLS[p];
  if (url) {
    window.open(url, '_blank', 'noopener,noreferrer');
  } else if (typeof $('stAiNoKey')?.click === 'function') {
    $('stAiNoKey').click();
  }
};
(function bindModelPickerEvents() {
  const picker = $('aiModelPicker');
  const btn = $('aiModelBtn');
  const pop = $('aiModelPopover');
  const search = $('aiModelSearch');
  const refreshBtn = $('aiModelRefreshBtn');
  const addBtn = $('aiModelAddBtn');
  const editor = $('aiModelEditor');
  const editId = $('aiEditId');
  const editName = $('aiEditName');
  const editSaveBtn = $('aiEditSaveBtn');
  const editDelBtn = $('aiEditDeleteBtn');
  const editCancelBtn = $('aiEditCancelBtn');
  const list = $('aiModelList');
  const manage = $('aiModelManageBtn');
  if (!picker || !btn || !pop) return;

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (pop.hidden) openModelPicker();
    else closeModelPicker();
  });

  refreshBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    refreshAllModelsFromKeys();
  });

  $('aiAutoTierSelect')?.addEventListener('change', (e) => {
    e.stopPropagation();
    setAutoTierFromPicker(e.target.value);
  });

  addBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (editor && !editor.hidden && !modelEditorCtx?.isEdit) closeModelEditor();
    else openModelEditor({ modelId: String(search?.value || '').trim(), isEdit: false });
  });

  editSaveBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    saveModelEditor();
  });

  editDelBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    deleteModelEditor();
  });

  editCancelBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    closeModelEditor();
  });

  [editId, editName].forEach((inputEl) => {
    inputEl?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveModelEditor();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeModelEditor();
      }
    });
  });

  search?.addEventListener('input', () => {
    renderModelPickerList(search.value);
  });

  const moveActive = (delta) => {
    if (!list) return;
    const opts = Array.from(list.querySelectorAll('.aiModelItem'));
    if (!opts.length) return;
    let idx = Number(state.modelPickerActiveIdx ?? -1);
    idx = (idx + delta + opts.length) % opts.length;
    state.modelPickerActiveIdx = idx;
    opts.forEach((el, i) => el.classList.toggle('is-active', i === idx));
    opts[idx].scrollIntoView({ block: 'nearest' });
  };

  search?.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); moveActive(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); moveActive(-1); }
    else if (e.key === 'Enter') {
      const opts = list ? Array.from(list.querySelectorAll('.aiModelItem')) : [];
      const idx = Number(state.modelPickerActiveIdx ?? -1);
      const target = idx >= 0 ? opts[idx] : opts[0];
      if (target) {
        e.preventDefault();
        selectModelFromPicker(target.dataset.ref || '', target.dataset.provider || '', target.dataset.model || '', target.dataset.providerName || '');
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (editor && !editor.hidden) closeModelEditor();
      else closeModelPicker({ focusTrigger: true });
    }
  });

  list?.addEventListener('click', (e) => {
    const editBtn = e.target.closest('.aiModelEditBtn');
    if (editBtn) {
      e.stopPropagation();
      openModelEditor({
        connId: editBtn.dataset.editConn || '',
        provider: editBtn.dataset.editProvider || '',
        modelId: editBtn.dataset.editModel || '',
        displayName: editBtn.dataset.editName || '',
        isEdit: true,
      });
      return;
    }
    const quickAdd = e.target.closest('.aiModelQuickAdd');
    if (quickAdd) {
      e.stopPropagation();
      openModelEditor({ modelId: quickAdd.dataset.quickAdd || '', isEdit: false });
      return;
    }
    const item = e.target.closest('.aiModelItem');
    if (!item) return;
    selectModelFromPicker(item.dataset.ref || '', item.dataset.provider || '', item.dataset.model || '', item.dataset.providerName || '');
  });

  manage?.addEventListener('click', () => {
    closeModelPicker();
    try { loadSettings(); } catch {}
    if ($('settings')) $('settings').hidden = false;
  });

  document.addEventListener('click', (e) => {
    if (!pop.hidden && !picker.contains(e.target)) closeModelPicker();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !pop.hidden) {
      if (editor && !editor.hidden) closeModelEditor();
      else closeModelPicker({ focusTrigger: true });
    }
  });

  const repositionIfOpen = () => {
    if (!pop.hidden) positionModelPopover();
  };
  window.addEventListener('resize', repositionIfOpen);
  window.addEventListener('orientationchange', () => setTimeout(repositionIfOpen, 60));
  window.visualViewport?.addEventListener('resize', repositionIfOpen);
  window.visualViewport?.addEventListener('scroll', repositionIfOpen);
  document.querySelector('.topRight')?.addEventListener('scroll', repositionIfOpen, { passive: true });

  window.addEventListener('paf-locale', () => {
    if (state.hubState) renderModelPicker(state.hubState);
  });
})();

function parseModelListFile(text) {
  const raw = String(text || '').trim();
  if (!raw) return [];
  try {
    const j = JSON.parse(raw);
    if (Array.isArray(j)) return j.map((x) => (typeof x === 'string' ? x : (x.id || x.name || ''))).filter(Boolean);
    if (Array.isArray(j.models)) return j.models.map((x) => (typeof x === 'string' ? x : (x.id || x.name || ''))).filter(Boolean);
    if (j.data && Array.isArray(j.data)) return j.data.map((x) => x.id || x).filter(Boolean);
  } catch {}
  return raw.split(/[\n,]+/).map((s) => s.trim()).filter((s) => s && !s.startsWith('#'));
}

async function importModelListFromFile(file) {
  if (!file) return;
  const text = await file.text();
  const models = parseModelListFile(text);
  if (!models.length) throw new Error('No model ids in file. Use JSON ["model-a"] or one id per line.');
  const provider = $('hubProvider')?.value || '';
  const r = await api('/api/ai/hub/models/import', {
    method: 'POST',
    body: JSON.stringify({ models, provider }),
  });
  await loadHub();
  if ($('hubModel') && r.preferredModels?.[0]) $('hubModel').value = r.preferredModels[0];
  if ($('settingsState')) $('settingsState').textContent = `Imported ${r.imported || models.length} model(s). Selected: ${r.preferredModels?.[0] || models[0]}`;
  return r;
}

$('projectSelect').onchange = async () => { if (state.busy) return; state.pendingPlan = null; state.projectId = $('projectSelect').value || null; if (state.projectId) await openProject(state.projectId); else { rememberProject(null); renderWelcome(); try { window.dispatchEvent(new CustomEvent('paf-builder-project-changed', { detail: { projectId: null } })); } catch {} } };
$('jumpDown').onclick = () => { scrollBuilderChat(true); $('jumpDown').hidden = true; };
$('chat').addEventListener('scroll', maybeJump);
window.addEventListener('focus', syncBuilderChatOnReturn);
document.addEventListener('visibilitychange', syncBuilderChatOnReturn);
setBusy(false, 'Ready');
$('chat').addEventListener('click', (e) => { const b = e.target.closest('[data-container]'); if (b) inspectNamedContainer(b.dataset.container); });

// Keep Builder's active project and live job view synchronized with AI Panel missions.
window.addEventListener('paf-panel-mission', (event) => {
  const detail = event?.detail || {};
  const mission = detail.mission || null;
  const projectId = detail.projectId || null;
  if (!mission) return;
  (async () => {
    if (projectId && state.projectId !== projectId) {
      await openProject(projectId, false);
    }
    const tasks = Array.isArray(mission.tasks) ? mission.tasks : [];
    // v1.25: only a mission that is RUNNING with a task that is RUNNING and owns a live job may be watched. Watching the
    // jobId of a paused/ready/pending/failed/cancelled task re-armed "Working…" and switched it off again every poll.
    const activeTask = mission.status === 'running'
      ? tasks.find((task) => task.status === 'running' && (task.jobId || task.job_id))
      : null;
    const jobId = activeTask?.jobId || activeTask?.job_id || null;
    if (jobId) {
      if (window.__pafPanelWatchedJob !== jobId) {
        window.__pafPanelWatchedJob = jobId;
        watch(jobId);
      }
    } else {
      window.__pafPanelWatchedJob = null;
      if (mission.status === 'running') {
        const latestProgress = (mission.events || []).slice().reverse().find((ev) => ev.kind === 'builder_progress' || ev.kind === 'task_started');
        if (latestProgress?.message && window.__pafPanelLastProgress !== latestProgress.message) {
          window.__pafPanelLastProgress = latestProgress.message;
          add('system', `↻ ${latestProgress.message}`);
        }
      }
    }
  })().catch((err) => {
    console.warn('[ai-panel] Builder project sync', err?.message || err);
  });
});


function renderOverwriteConfirm(result = {}) {
  const chat = $('chat');
  if (!chat) return;
  const box = document.createElement('div');
  box.className = 'msg ai';
  const msg = result.message || result.error || uiT('msg.repoExists', 'This GitHub repository already has content. Overwrite or cancel?');
  box.textContent = String(msg);
  const row = document.createElement('div');
  row.className = 'actionCard';
  const over = document.createElement('button');
  over.textContent = uiT('msg.overwrite', 'Overwrite');
  over.onclick = () => {
    box.remove();
    quick('publish', { approved: true, confirm: true, push: true, existingAction: 'overwrite', forcePublish: true });
  };
  const cancel = document.createElement('button');
  cancel.textContent = uiT('msg.cancel', 'Cancel');
  cancel.onclick = () => box.remove();
  row.appendChild(over);
  row.appendChild(cancel);
  box.appendChild(row);
  chat.appendChild(box);
  scrollBuilderChat(true);
}

/* ---------- Versions: clean copies saved before every plan (details hidden until opened) ---------- */
function versionTriggerText(v) {
  if (v.trigger === 'plan') return uiT('versions.beforePlan', 'Before plan');
  if (v.trigger === 'manual') return uiT('versions.manual', 'Saved by you');
  if (v.trigger === 'restore') return uiT('versions.beforeRestore', 'Before restore');
  return uiT('versions.initial', 'Initial version');
}
function verEl(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}
function fmtVersionTime(iso) {
  try { return new Date(iso).toLocaleString(uiLocale()); } catch { return String(iso || ''); }
}
async function openVersions() {
  const modal = $('versionsModal');
  if (!modal) return;
  modal.hidden = false;
  await renderVersions();
}
async function renderVersions() {
  const list = $('versionsList');
  const empty = $('versionsEmpty');
  const save = $('versionsSave');
  if (!list || !empty) return;
  list.textContent = '';
  if (!state.projectId) {
    empty.hidden = false;
    empty.textContent = uiT('versions.needProject', 'Open or create an app first.');
    if (save) save.disabled = true;
    return;
  }
  if (save) save.disabled = false;
  empty.hidden = false;
  empty.textContent = uiT('versions.loading', 'Loading versions…');
  let data;
  try { data = await api(`/api/projects/${state.projectId}/versions`); }
  catch (err) { empty.textContent = uiT('versions.error', 'Something went wrong. Please try again.'); return; }
  const versions = Array.isArray(data?.versions) ? data.versions : [];
  if (!versions.length) { empty.textContent = uiT('versions.empty', 'No versions yet. One is saved automatically before each plan runs.'); return; }
  empty.hidden = true;
  versions.forEach((v) => list.appendChild(buildVersionRow(v)));
}
function buildVersionRow(v) {
  const row = verEl('div', 'verRow');
  const head = verEl('button', 'verHead');
  head.type = 'button';
  head.setAttribute('aria-expanded', 'false');
  head.appendChild(verEl('span', 'vNum', `v${v.number}`));
  head.appendChild(verEl('span', 'vKind', versionTriggerText(v)));
  head.appendChild(verEl('span', 'vWhen', fmtVersionTime(v.createdAt)));
  if (v.label && v.label !== versionTriggerText(v)) head.appendChild(verEl('span', 'vLabel', v.label));
  const body = verEl('div', 'verBody');
  body.hidden = true;
  let loaded = false;
  head.addEventListener('click', async () => {
    const open = body.hidden;
    body.hidden = !open;
    head.setAttribute('aria-expanded', String(open));
    if (!open || loaded) return;
    loaded = true;
    try {
      const d = await api(`/api/projects/${state.projectId}/versions/${v.id}`);
      fillVersionBody(body, d.version || v);
    } catch (err) { body.textContent = uiT('versions.error', 'Something went wrong. Please try again.'); loaded = false; }
  });
  row.appendChild(head);
  row.appendChild(body);
  return row;
}
function fillVersionBody(body, v) {
  body.textContent = '';
  body.appendChild(verEl('h4', '', uiT('versions.requested', 'What you asked for')));
  const prompt = verEl('pre', 'verPrompt', v.prompt || uiT('versions.noPrompt', 'No request was recorded for this version.'));
  body.appendChild(prompt);
  if (Array.isArray(v.planOutline) && v.planOutline.length) {
    const ol = verEl('ol', 'verMeta');
    v.planOutline.forEach((t) => ol.appendChild(verEl('li', '', t)));
    body.appendChild(ol);
  }
  if (v.fileCount != null) body.appendChild(verEl('div', 'verMeta', `${v.fileCount} ${uiT('versions.files', 'files')}`));
  const actions = verEl('div', 'verActions');
  if (v.prompt) {
    const copy = verEl('button', '', uiT('versions.copy', 'Copy request'));
    copy.type = 'button';
    copy.addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(v.prompt); copy.textContent = uiT('versions.copied', 'Copied.'); } catch { /* clipboard blocked */ }
    });
    actions.appendChild(copy);
  }
  const restore = verEl('button', 'primary', uiT('versions.restore', '↩ Restore this version'));
  restore.type = 'button';
  restore.addEventListener('click', async () => {
    if (!window.confirm(uiT('versions.confirmRestore', 'Restore this version? Your current app is saved as a new version first, so you can undo this.'))) return;
    restore.disabled = true;
    try {
      await api(`/api/projects/${state.projectId}/versions/${v.id}/restore`, { method: 'POST', body: '{}' });
      add('system', uiT('versions.restored', 'Version restored.'), { force: true });
      await renderVersions();
    } catch (err) { restore.disabled = false; add('system', err.message || uiT('versions.error', 'Something went wrong. Please try again.'), { force: true }); }
  });
  actions.appendChild(restore);
  const del = verEl('button', 'danger', uiT('versions.delete', '🗑 Delete'));
  del.type = 'button';
  del.addEventListener('click', async () => {
    if (!window.confirm(uiT('versions.confirmDelete', 'Delete this version permanently? This cannot be undone.'))) return;
    try {
      await api(`/api/projects/${state.projectId}/versions/${v.id}/delete`, { method: 'POST', body: JSON.stringify({ confirm: true }) });
      add('system', uiT('versions.deleted', 'Version deleted.'), { force: true });
      await renderVersions();
    } catch (err) { add('system', err.message || uiT('versions.error', 'Something went wrong. Please try again.'), { force: true }); }
  });
  actions.appendChild(del);
  body.appendChild(actions);
}
function bindVersions() {
  const modal = $('versionsModal');
  if (!modal) return;
  const close = $('closeVersions');
  if (close) close.onclick = () => { modal.hidden = true; };
  modal.addEventListener('click', (e) => { if (e.target === modal) modal.hidden = true; });
  const save = $('versionsSave');
  if (save) save.onclick = async () => {
    if (!state.projectId) return;
    save.disabled = true;
    try {
      await api(`/api/projects/${state.projectId}/versions`, { method: 'POST', body: JSON.stringify({ label: uiT('versions.manual', 'Saved by you') }) });
      add('system', uiT('versions.saved', 'Version saved.'), { force: true });
      await renderVersions();
    } catch (err) { add('system', err.message || uiT('versions.error', 'Something went wrong. Please try again.'), { force: true }); }
    finally { save.disabled = false; }
  };
}
/* Quick actions — data-action → quick() (must run even if later init fails) */
(function wireQuickActions() {
  const root = document.getElementById('quickActions');
  if (!root) return;
  root.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action]');
    if (!btn || !root.contains(btn)) return;
    e.preventDefault();
    e.stopPropagation();
    const action = btn.getAttribute('data-action');
    if (!action) return;
    if (action === 'versions') {
      quick('versions');
      return;
    }
    if (state.busy && (action === 'run' || action === 'publish')) {
      const bar = document.getElementById('busyBar');
      if (bar && bar.hidden) state.busy = false;
    }
    if (state.busy) {
      add('system', uiT('msg.busy', 'Wait for the current step to finish…'), { force: true });
      return;
    }
    if (action === 'publish') {
      if (!state.projectId) { add('ai', uiT('msg.needApp', 'Open or create an app first.'), { force: true }); return; }
      quick('publish', { approved: true, confirm: true, push: true });
      return;
    }
    if (action === 'run') {
      if (!state.projectId) { add('ai', uiT('msg.needApp', 'Open or create an app first.'), { force: true }); return; }
      quick('run');
      return;
    }
    quick(action);
  });
})();

window.addEventListener('paf-locale', () => {
  try {
    if (!state.projectId) renderWelcome();
    if (window.pafI18n && typeof window.pafI18n.apply === 'function') window.pafI18n.apply();
  } catch {}
});

// Smart auto-scroll: keep following latest streaming content when near bottom,
// without ever fighting or blocking a user who scrolled up to read earlier messages.
(function bindSmartChatAutoScroll() {
  const chatEl = $('chat');
  if (!chatEl || typeof MutationObserver !== 'function') return;
  let scheduled = false;
  const obs = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (chatNearBottom()) scrollBuilderChat(true);
      else maybeJump();
    });
  });
  obs.observe(chatEl, { childList: true, subtree: true, characterData: true });
})();

bindVersions();
async function init() {
  try {
    await Promise.all([loadStatus(), loadProjects(), loadSettings(), loadHub()]);
    const id = savedProjectId();
    if (id && state.projects.some((p) => p.id === id)) await openProject(id, false);
    else {
      state.projectId = null;
      rememberProject(null);
      if ($('projectSelect')) $('projectSelect').value = '';
      renderWelcome();
    }
  } catch (err) {
    console.error('init failed', err);
    try { renderWelcome(); } catch (e2) { console.error(e2); }
  }
}
init();

/* Language: #langSelect & #langToggle wired in public/i18n.js */

/* v1.40.0 — Unified Workspace: Split-View Preview + Element Picker + Plan Mode + Quick Suggestions + Settings Diagnostics */
(function initUnifiedStudio() {
  const grid = $('workspaceGrid');
  const previewPane = $('previewPane');
  const previewFrame = $('previewFrame');
  const previewEmpty = $('previewEmpty');
  const previewTitle = $('previewTitle');
  const previewMeta = $('previewMeta');
  const previewOpenLink = $('previewOpenLink');
  const previewToggleBtn = $('previewToggleBtn');
  const previewCloseBtn = $('previewCloseBtn');
  const previewBackBtn = $('previewBackBtn');
  const previewFullscreenBtn = $('previewFullscreenBtn');
  const previewFullscreenLabel = $('previewFullscreenLabel');
  const previewModeMobileBtn = $('previewModeMobileBtn');
  const previewModeDesktopBtn = $('previewModeDesktopBtn');
  const previewFrameStage = $('previewFrameStage');
  const previewBody = $('previewBody');
  const previewReloadBtn = $('previewReloadBtn');
  const previewInspectBtn = $('previewInspectBtn');
  const previewInspectBanner = $('previewInspectBanner');
  const previewInspectCancelBtn = $('previewInspectCancelBtn');
  const planModeBtn = $('planModeBtn');
  const selectedElChip = $('selectedElChip');
  const selectedElText = $('selectedElText');
  const selectedElClear = $('selectedElClear');

  const PREVIEW_VIEWPORT_KEY = 'paf.previewViewport';
  let currentPreviewSlug = null;
  let inspectActive = false;
  let desktopFullscreen = false;
  let previewViewport = (() => {
    try {
      const saved = localStorage.getItem(PREVIEW_VIEWPORT_KEY);
      if (saved === 'desktop' || saved === 'mobile') return saved;
    } catch {}
    return 'mobile';
  })();

  // Natural responsive layout: single-pane chat on portrait phones; split-view on landscape (>=640px) & desktop (>=1024px)
  const splitMql = window.matchMedia
    ? window.matchMedia('(min-width: 1024px), (orientation: landscape) and (min-width: 640px)')
    : null;
  const isLandscapeDesktop = () => Boolean(splitMql?.matches);

  const KIND_LABELS_VI = {
    button: 'Nút bấm',
    link: 'Liên kết',
    input: 'Ô nhập liệu',
    image: 'Hình ảnh',
    heading: 'Tiêu đề',
    header: 'Thanh đầu trang',
    footer: 'Chân trang',
    form: 'Biểu mẫu',
    table: 'Bảng dữ liệu',
    text: 'Văn bản',
    section: 'Khối giao diện',
  };
  const KIND_LABELS_EN = {
    button: 'Button',
    link: 'Link',
    input: 'Input',
    image: 'Image',
    heading: 'Heading',
    header: 'Header',
    footer: 'Footer',
    form: 'Form',
    table: 'Table',
    text: 'Text',
    section: 'Section',
  };
  function friendlyElementName(el) {
    const isVi = uiLocale().toLowerCase().startsWith('vi');
    const dict = isVi ? KIND_LABELS_VI : KIND_LABELS_EN;
    const kind = el?.kind || '';
    const base = dict[kind] || (el?.tag ? `<${el.tag}>` : (isVi ? 'Phần tử' : 'Element'));
    const txt = String(el?.text || '').replace(/\s+/g, ' ').trim();
    if (txt) return `${base} "${txt.slice(0, 40)}"`;
    if (el?.id) return `${base} #${el.id}`;
    return base;
  }

  function applyPreviewFrameScale() {
    if (!previewFrame || !previewBody) return;
    const isMobile = previewViewport !== 'desktop';
    const hasFrame = !previewFrame.hidden;
    if (previewFrameStage) previewFrameStage.classList.toggle('is-empty', !hasFrame);
    previewBody.classList.remove('is-scaled');
    previewFrame.style.transform = '';
    if (!hasFrame || isMobile) {
      previewFrame.style.width = '';
      previewFrame.style.minWidth = '';
      previewFrame.style.height = '';
      previewFrame.style.minHeight = '';
      return;
    }
    // v1.46.0: Real 1280px desktop viewport at 100% scale with natural 2D scrolling (no thumbnail shrinking)
    const DESKTOP_W = 1280;
    const DESKTOP_H = 720;
    previewFrame.style.width = `${DESKTOP_W}px`;
    previewFrame.style.minWidth = `${DESKTOP_W}px`;
    previewFrame.style.height = '100%';
    previewFrame.style.minHeight = `${DESKTOP_H}px`;
  }

  function syncPreviewViewportUi() {
    const isMobile = previewViewport !== 'desktop';
    if (previewBody) {
      previewBody.classList.toggle('is-mobile-viewport', isMobile);
      previewBody.classList.toggle('is-desktop-viewport', !isMobile);
      previewBody.setAttribute('data-viewport', isMobile ? 'mobile' : 'desktop');
    }
    if (previewModeMobileBtn) {
      previewModeMobileBtn.classList.toggle('is-active', isMobile);
      previewModeMobileBtn.setAttribute('aria-pressed', isMobile ? 'true' : 'false');
    }
    if (previewModeDesktopBtn) {
      previewModeDesktopBtn.classList.toggle('is-active', !isMobile);
      previewModeDesktopBtn.setAttribute('aria-pressed', !isMobile ? 'true' : 'false');
    }
    applyPreviewFrameScale();
  }

  function setPreviewViewport(mode, { persist = true } = {}) {
    previewViewport = mode === 'desktop' ? 'desktop' : 'mobile';
    if (persist) {
      try { localStorage.setItem(PREVIEW_VIEWPORT_KEY, previewViewport); } catch {}
    }
    syncPreviewViewportUi();
  }

  if (typeof ResizeObserver !== 'undefined' && previewBody) {
    try {
      const ro = new ResizeObserver(() => applyPreviewFrameScale());
      ro.observe(previewBody);
    } catch {}
  }
  window.addEventListener('resize', applyPreviewFrameScale);

  function syncPreviewBackLabel() {
    const isVi = uiLocale().toLowerCase().startsWith('vi');
    if (previewBackBtn) {
      const narrow = !isLandscapeDesktop() && !desktopFullscreen;
      previewBackBtn.textContent = narrow
        ? (isVi ? '← Trở về' : '← Back')
        : (isVi ? '← Trở về Builder' : '← Back to Builder');
      previewBackBtn.setAttribute('aria-label', isVi ? 'Trở về App Builder' : 'Back to App Builder');
    }
    if (previewFullscreenLabel) {
      previewFullscreenLabel.textContent = desktopFullscreen
        ? uiT('preview.exitFullscreen', isVi ? 'Thu nhỏ' : 'Exit')
        : uiT('preview.fullscreen', isVi ? 'Toàn màn' : 'Full');
    }
    if (previewFullscreenBtn) {
      previewFullscreenBtn.title = isVi
        ? 'Xem toàn màn hình (có nút Trở về)'
        : 'Full-screen preview (with Back button)';
      previewFullscreenBtn.setAttribute('aria-pressed', desktopFullscreen ? 'true' : 'false');
      previewFullscreenBtn.classList.toggle('active', desktopFullscreen);
    }
    syncPreviewViewportUi();
    if (previewMeta) {
      const rtStatus = String(state.projects?.find((x) => x.slug === currentPreviewSlug)?.runtime?.status || '').toLowerCase();
      previewMeta.textContent = rtStatus === 'passed' ? 'Live' : '';
    }
  }

  function setDesktopFullscreen(on) {
    if (!grid || !previewPane) return;
    const next = Boolean(on);
    desktopFullscreen = next;
    if (next) {
      setPreviewOpen(true);
      if (state.projectId) refreshSplitPreview(null, { force: false });
    }
    grid.classList.toggle('preview-desktop-fullscreen', next);
    document.body.classList.toggle('desktop-preview-fullscreen', next);
    syncPreviewBackLabel();
  }
  window.pafGetPreviewViewport = () => previewViewport;
  window.pafSetPreviewViewport = setPreviewViewport;
  syncPreviewViewportUi();

  function setPreviewOpen(open) {
    if (!grid || !previewPane) return;
    const split = isLandscapeDesktop();
    const shouldOpen = Boolean(open);
    if (!shouldOpen && desktopFullscreen) {
      desktopFullscreen = false;
      grid.classList.remove('preview-desktop-fullscreen');
      document.body.classList.remove('desktop-preview-fullscreen');
    }
    syncPreviewBackLabel();
    grid.classList.toggle('preview-open', split && shouldOpen);
    grid.classList.toggle('mobile-preview-open', !split && shouldOpen);
    document.body.classList.toggle('mobile-preview-active', !split && shouldOpen);
    $('app')?.classList.toggle('has-desktop-preview', split && shouldOpen);
    previewPane.hidden = !shouldOpen;
    if (previewToggleBtn) {
      previewToggleBtn.classList.toggle('active', shouldOpen);
      previewToggleBtn.setAttribute('aria-pressed', shouldOpen ? 'true' : 'false');
    }
  }

  function pushInspectToFrame(enabled) {
    let sent = false;
    try {
      const fn = previewFrame?.contentWindow?.__pafSetInspect;
      if (typeof fn === 'function') {
        fn(Boolean(enabled));
        sent = true;
      }
    } catch {}
    if (!sent) {
      try {
        previewFrame?.contentWindow?.postMessage({ type: 'paf-inspect-toggle', enabled: Boolean(enabled) }, window.location.origin);
      } catch {}
    }
  }

  function setInspectMode(on, { syncFrame = true } = {}) {
    inspectActive = Boolean(on) && Boolean(currentPreviewSlug);
    if (previewInspectBtn) {
      previewInspectBtn.classList.toggle('active', inspectActive);
      previewInspectBtn.setAttribute('aria-pressed', inspectActive ? 'true' : 'false');
    }
    if (previewInspectBanner) {
      previewInspectBanner.hidden = !inspectActive;
    }
    if (syncFrame) pushInspectToFrame(inspectActive);
  }

  function renderSelectedElement(el) {
    if (!el) {
      state.selectedElement = null;
      if (selectedElChip) selectedElChip.hidden = true;
      if (selectedElText) selectedElText.textContent = '';
      const msg = $('message');
      if (msg) {
        msg.placeholder = uiT('chat.placeholder', 'Describe your app idea, paste a GitHub link, or say what to change…');
      }
      return;
    }
    const normalized = normalizeClientSelectedEl(el) || el;
    const friendlyLabel = friendlyElementName(normalized);
    state.selectedElement = { ...normalized, friendlyLabel };
    if (!selectedElChip || !selectedElText) return;
    const prefix = uiT('preview.selectedPrefix', uiLocale().toLowerCase().startsWith('vi') ? 'Selected:' : 'Selected:');
    selectedElText.textContent = `${prefix} ${friendlyLabel}`;
    selectedElText.title = normalized.selector || friendlyLabel;
    selectedElChip.hidden = false;
  }
  window.pafRenderSelectedElement = renderSelectedElement;

  function syncInspectAvailability() {
    if (!previewInspectBtn) return;
    const ready = Boolean(currentPreviewSlug);
    previewInspectBtn.disabled = !ready;
    previewInspectBtn.title = ready
      ? uiT('preview.pickElement', 'Pick')
      : uiT('preview.pickNoApp', 'Open or create an app first to pick an element');
  }

  function renderPreviewStatusCard(p, kind = 'empty') {
    if (!previewEmpty || !previewFrame) return;
    setInspectMode(false, { syncFrame: false });
    previewFrame.hidden = true;
    previewFrame.src = 'about:blank';
    applyPreviewFrameScale();
    previewEmpty.hidden = false;
    previewEmpty.classList.add('previewEmpty--bright');
    const isVi = uiLocale().toLowerCase().startsWith('vi');
    const title = kind === 'crashed'
      ? uiT('preview.statusCrashedTitle', isVi ? 'App bị lỗi khi chạy' : 'App stopped due to an error')
      : kind === 'starting'
        ? uiT('preview.statusStartingTitle', isVi ? 'App đang khởi động' : 'App is starting')
        : uiT('preview.statusEmptyTitle', isVi ? 'Chưa có file' : 'No app files yet');
    const body = kind === 'crashed'
      ? uiT('preview.statusCrashedBody', isVi ? 'Ứng dụng gặp lỗi khi mở. Bấm “Tự sửa lỗi” để hệ thống sửa giúp bạn.' : 'The app encountered an issue while starting. Tap “Auto-fix” to repair it.')
      : kind === 'starting'
        ? uiT('preview.statusStartingBody', isVi ? 'Vui lòng chờ vài giây rồi bấm “Chạy lại”.' : 'Please wait a moment and tap “Try again”.')
        : uiT('preview.statusEmptyBody', isVi ? 'Ứng dụng chưa có file nào. Hãy bấm “Chạy lại” hoặc mô tả app trong khung chat.' : 'This app does not have files yet. Tap “Try again” or describe it in chat.');
    const summaryRaw = String(p?.runtime?.error || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !/^\s*at\s+/.test(l)).slice(0, 4).join('\n');
    const fixLabel = uiT('preview.btnAutoFix', isVi ? 'Tự sửa lỗi' : 'Auto-fix');
    const retryLabel = uiT('preview.btnRetry', isVi ? 'Chạy lại' : 'Try again');
    const icon = kind === 'crashed' ? '⚠️' : kind === 'starting' ? '⏳' : '📄';
    previewEmpty.innerHTML = '';
    const card = document.createElement('div');
    card.className = 'previewStatusCard';
    const ic = document.createElement('div');
    ic.className = 'previewStatusIcon';
    ic.textContent = icon;
    const h3 = document.createElement('h3');
    h3.textContent = title;
    const desc = document.createElement('p');
    desc.textContent = body;
    card.appendChild(ic);
    card.appendChild(h3);
    card.appendChild(desc);
    if (summaryRaw && kind === 'crashed') {
      const pre = document.createElement('pre');
      pre.className = 'previewStatusLog';
      pre.textContent = summaryRaw.slice(0, 420);
      card.appendChild(pre);
    }
    const actions = document.createElement('div');
    actions.className = 'previewStatusActions';
    if (kind === 'crashed') {
      const fixBtn = document.createElement('button');
      fixBtn.type = 'button';
      fixBtn.className = 'previewStatusBtn primary';
      fixBtn.textContent = fixLabel;
      fixBtn.addEventListener('click', () => triggerPreviewAction('autofix', p));
      actions.appendChild(fixBtn);
    }
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'previewStatusBtn secondary';
    retryBtn.textContent = retryLabel;
    retryBtn.addEventListener('click', () => triggerPreviewAction('run', p));
    actions.appendChild(retryBtn);
    card.appendChild(actions);
    previewEmpty.appendChild(card);
  }

  function triggerPreviewAction(action, project) {
    const isVi = uiLocale().toLowerCase().startsWith('vi');
    const msg = $('message');
    if (action === 'autofix') {
      if (msg) {
        msg.value = isVi ? 'Tự sửa lỗi giúp tôi để app chạy lại bình thường' : 'Auto-fix this app so it runs properly again';
        msg.focus();
      }
      if (!isLandscapeDesktop()) setPreviewOpen(false);
      $('sendBtn')?.click?.();
    } else if (action === 'run') {
      if (project?.id && typeof runAction === 'function') {
        runAction('run');
      } else {
        refreshSplitPreview(project, { force: true });
      }
    }
  }

  function refreshSplitPreview(projectOrNull, { force = false } = {}) {
    if (!previewFrame || !previewEmpty) return;
    const p = projectOrNull && typeof projectOrNull === 'object' ? projectOrNull : state.projects?.find((x) => x.id === state.projectId);
    if (!p?.slug) {
      currentPreviewSlug = null;
      setInspectMode(false, { syncFrame: false });
      previewFrame.hidden = true;
      previewFrame.src = 'about:blank';
      applyPreviewFrameScale();
      previewEmpty.hidden = false;
      if (previewTitle) previewTitle.textContent = 'Preview';
      if (previewMeta) previewMeta.textContent = '';
      if (previewOpenLink) previewOpenLink.hidden = true;
      syncInspectAvailability();
      return;
    }
    const slugChanged = currentPreviewSlug !== p.slug;
    currentPreviewSlug = p.slug;
    if (previewTitle) previewTitle.textContent = p.name || p.slug;
    const rtStatus = String(p.runtime?.status || '').toLowerCase();
    const pStatus = String(p.status || '').toUpperCase();
    const hasFiles = !(pStatus === 'NEW' || pStatus === 'DRAFT' || pStatus === 'EMPTY' || Number(p.fileCount) === 0);
    if (previewMeta) previewMeta.textContent = rtStatus === 'passed' ? 'Live' : '';
    if (previewOpenLink) {
      const loc0 = (typeof uiLocale === 'function' ? uiLocale() : 'en') || 'en';
      previewOpenLink.href = `/preview/${encodeURIComponent(p.slug)}/?lang=${encodeURIComponent(String(loc0).slice(0, 8))}`;
      previewOpenLink.hidden = !hasFiles || rtStatus === 'failed';
    }
    const loc = (typeof uiLocale === 'function' ? uiLocale() : 'en') || 'en';
    try {
      document.cookie = `paf_ui_locale=${encodeURIComponent(loc)};path=/;max-age=31536000;SameSite=Lax`;
    } catch {}
    const previewUrl = `/preview/${encodeURIComponent(p.slug)}/__app__/?lang=${encodeURIComponent(String(loc).slice(0, 8))}&v=${Date.now().toString(36)}`;
    // Let preview load static fallback seamlessly even if the live backend is stopped/idled out.
    if (previewOpenLink) {
      previewOpenLink.href = `/preview/${encodeURIComponent(p.slug)}/?lang=${encodeURIComponent(String(loc).slice(0, 8))}`;
      previewOpenLink.hidden = false;
    }
    if (force || slugChanged || previewFrame.hidden) {
      setInspectMode(false, { syncFrame: false });
      previewEmpty.hidden = true;
      previewEmpty.classList.remove('previewEmpty--bright');
      previewFrame.hidden = false;
      applyPreviewFrameScale();
      previewFrame.src = previewUrl;
    }
    syncInspectAvailability();
  }
  window.pafRefreshSplitPreview = refreshSplitPreview;

  previewFrame?.addEventListener('load', () => {
    applyPreviewFrameScale();
    if (inspectActive) pushInspectToFrame(true);
  });

  // Natural default: split-view OPEN on landscape/desktop; single-pane chat (preview closed) on portrait phones
  setPreviewOpen(isLandscapeDesktop());
  syncInspectAvailability();
  if (splitMql?.addEventListener) {
    splitMql.addEventListener('change', (ev) => {
      if (desktopFullscreen) return;
      if (ev.matches) {
        setPreviewOpen(true);
        if (state.projectId) refreshSplitPreview(null, { force: false });
      } else {
        setPreviewOpen(false);
      }
    });
  }

  previewToggleBtn?.addEventListener('click', () => {
    if (desktopFullscreen) {
      setDesktopFullscreen(false);
      return;
    }
    const isOpen = grid?.classList.contains('preview-open') || grid?.classList.contains('mobile-preview-open');
    setPreviewOpen(!isOpen);
    if (!isOpen && state.projectId) refreshSplitPreview(null, { force: false });
  });
  previewModeMobileBtn?.addEventListener('click', () => {
    if (desktopFullscreen) setDesktopFullscreen(false);
    setPreviewViewport('mobile');
  });
  previewModeDesktopBtn?.addEventListener('click', () => {
    setPreviewViewport('desktop');
    setDesktopFullscreen(true);
  });
  previewFullscreenBtn?.addEventListener('click', () => {
    setDesktopFullscreen(!desktopFullscreen);
  });
  previewCloseBtn?.addEventListener('click', () => {
    setInspectMode(false);
    setDesktopFullscreen(false);
    setPreviewOpen(false);
  });
  previewBackBtn?.addEventListener('click', () => {
    setInspectMode(false);
    if (desktopFullscreen) {
      setDesktopFullscreen(false);
    } else {
      setPreviewOpen(false);
    }
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && (desktopFullscreen || document.body.classList.contains('desktop-preview-fullscreen') || document.body.classList.contains('mobile-preview-active'))) {
      setInspectMode(false);
      if (desktopFullscreen) setDesktopFullscreen(false);
      else setPreviewOpen(false);
    }
  });
  previewReloadBtn?.addEventListener('click', () => {
    if (state.projectId) refreshSplitPreview(null, { force: true });
  });
  previewInspectBtn?.addEventListener('click', () => {
    if (!currentPreviewSlug) {
      add('system', uiT('preview.pickNoApp', 'Open or create an app first to pick an element.'), { force: true });
      return;
    }
    setInspectMode(!inspectActive);
  });
  previewInspectCancelBtn?.addEventListener('click', () => setInspectMode(false));
  selectedElClear?.addEventListener('click', () => renderSelectedElement(null));

  window.addEventListener('message', (ev) => {
    if (ev.origin !== window.location.origin) return;
    const d = ev.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'paf-bridge-ready') {
      if (inspectActive) pushInspectToFrame(true);
    } else if (d.type === 'paf-element-selected' && d.element) {
      setInspectMode(false, { syncFrame: false });
      renderSelectedElement(d.element);
      // Exit full-screen preview or portrait overlay so user immediately sees the chat input with the element attached
      if (desktopFullscreen) setDesktopFullscreen(false);
      else if (!isLandscapeDesktop()) setPreviewOpen(false);
      const msg = $('message');
      if (msg) {
        if (!msg.value.trim()) {
          msg.placeholder = uiT('preview.changePlaceholder', uiLocale().toLowerCase().startsWith('vi') ? 'Mô tả điều bạn muốn sửa ở phần tử đã chọn…' : 'Describe what to change for the selected element…');
        }
        msg.focus();
      }
    } else if (d.type === 'paf-inspect-state') {
      setInspectMode(Boolean(d.enabled), { syncFrame: false });
    } else if (d.type === 'paf-preview-action' && (d.action === 'autofix' || d.action === 'run')) {
      const p = state.projects?.find((x) => x.id === (d.projectId || state.projectId));
      triggerPreviewAction(d.action, p || null);
    }
  });

  // Mandatory AI Coordinator plan-approval mode is always active by default
  state.planMode = true;

  // Quick suggestions (if present)
  $('quickSuggest')?.addEventListener('click', (e) => {
    const btn = e.target.closest('.suggestPill');
    if (!btn) return;
    if (btn.hasAttribute('data-random-idea')) {
      fillRandomSampleIdea();
      return;
    }
    const isVi = uiLocale().toLowerCase().startsWith('vi');
    const text = (isVi ? btn.getAttribute('data-suggest-vi') : btn.getAttribute('data-suggest-en')) || btn.textContent;
    const msg = $('message');
    if (msg) {
      msg.value = text;
      msg.focus();
    }
  });

  // Settings collapsed Feedback & Logs (lazy load only when opened — zero polling)
  const diag = $('stFeedbackLogsDetails');
  const logsView = $('stLogsView');
  const logsRefresh = $('stLogsRefresh');
  const diagExportBtn = $('stDiagExportBtn');
  if (diagExportBtn && !diagExportBtn.dataset.bound) {
    diagExportBtn.dataset.bound = '1';
    diagExportBtn.addEventListener('click', async () => {
      if (!state.projectId) {
        if (logsView) logsView.textContent = 'Select a project first to export diagnostics.';
        return;
      }
      try {
        const res = await fetch(`/api/projects/${encodeURIComponent(state.projectId)}/diagnostics?download=1`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `${state.projectId}-diagnostics.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      } catch (err) {
        if (logsView) logsView.textContent = err?.message || 'Could not export diagnostics.';
      }
    });
  }
  const fbNotices = $('stFbNotices');
  const fbSubmit = $('stFbSubmit');
  const fbStatus = $('stFbStatus');

  async function loadDiagLogs() {
    if (!logsView) return;
    logsView.textContent = 'Loading…';
    try {
      const r = await api('/api/logs');
      const items = Array.isArray(r?.logs) ? r.logs : (Array.isArray(r?.items) ? r.items : []);
      logsView.textContent = items.length
        ? items.slice(-80).map((x) => typeof x === 'string' ? x : `[${x.ts || x.t || ''}] ${x.level || ''} ${x.msg || x.message || JSON.stringify(x)}`).join('\n')
        : (r?.text || 'No logs available.');
    } catch (err) {
      logsView.textContent = err.message || 'Could not load logs.';
    }
  }

  async function loadDiagFeedback() {
    if (!fbNotices) return;
    try {
      const r = await api('/api/feedback/sync');
      const notices = Array.isArray(r?.notices) ? r.notices : (Array.isArray(r?.replies) ? r.replies : []);
      fbNotices.textContent = notices.length
        ? `${notices.length} notice(s)`
        : (uiLocale().toLowerCase().startsWith('vi') ? 'Chưa có phản hồi mới.' : 'No new replies.');
    } catch {
      fbNotices.textContent = '';
    }
  }

  diag?.addEventListener('toggle', () => {
    if (diag.open) {
      loadDiagLogs();
      loadDiagFeedback();
    }
  });
  logsRefresh?.addEventListener('click', loadDiagLogs);
  fbSubmit?.addEventListener('click', async () => {
    const message = $('stFbMessage')?.value?.trim() || '';
    const type = $('stFbType')?.value || 'improvement';
    if (!message) { if (fbStatus) fbStatus.textContent = 'Please enter a message.'; return; }
    fbSubmit.disabled = true;
    try {
      await api('/api/feedback', { method: 'POST', body: JSON.stringify({ event: 'feedback', type, message }) });
      if ($('stFbMessage')) $('stFbMessage').value = '';
      if (fbStatus) fbStatus.textContent = uiLocale().toLowerCase().startsWith('vi') ? 'Đã gửi góp ý.' : 'Feedback sent.';
    } catch (err) {
      if (fbStatus) fbStatus.textContent = err.message || 'Could not send feedback.';
    } finally {
      fbSubmit.disabled = false;
    }
  });

  // Keep preview Back/Desktop labels synced when the user switches UI language
  window.addEventListener('paf-locale', () => { syncPreviewBackLabel(); });

  // Also refresh preview whenever the project dropdown switches back to New app.
  window.addEventListener('paf-builder-project-changed', (ev) => {
    const pid = ev.detail?.projectId;
    if (!pid) refreshSplitPreview(null, { force: true });
    renderSelectedElement(null);
  });
})();




/* === Clean minimal mode always enabled (banner toggle removed) === */
const SIMPLE_MODE_KEY = 'paf.simpleMode';
function isSimpleMode() { return true; }
function setSimpleMode() {
  try { localStorage.setItem(SIMPLE_MODE_KEY, '1'); } catch {}
  document.body.classList.add('simple-mode');
  document.getElementById('simpleModeToggle')?.closest('label')?.remove();
}
function mountSimpleModeToggle() {
  setSimpleMode(true);
}
function formatLockedModelErrorUi(errOrResult, rawText = '') {
  const txt = String(rawText || errOrResult?.message || errOrResult?.brief || errOrResult || '').trim();
  const match = /Locked model\s+([^\s]+)\s+stopped\s*\(([^)]+)\)/i.exec(txt);
  const model = String(errOrResult?.lockedModelName || errOrResult?.lockedModel || match?.[1] || state.selectedModelRef || 'AI').trim();
  const reason = String(errOrResult?.reasonCode || match?.[2] || errOrResult?.providerCode || '').toUpperCase();
  let templateKey = 'ai.lockedFailedStopped';
  let fallback = 'Selected model ({model}) stopped safely due to an error.';
  if (reason === 'RATE_LIMITED' || reason === 'RATE_LIMIT' || /rate[- ]?limit|429/i.test(txt)) {
    templateKey = 'ai.lockedRateLimitStopped';
    fallback = 'Selected model ({model}) hit its rate limit.';
  } else if (reason === 'QUOTA_EXHAUSTED' || reason === 'AI_LOCKED_MODEL_EXHAUSTED' || /quota|balance|credit|402/i.test(txt)) {
    templateKey = 'ai.lockedQuotaStopped';
    fallback = 'Selected model ({model}) ran out of quota or balance.';
  } else if (reason === 'INVALID_CREDENTIAL' || reason === 'PERMISSION_DENIED' || reason === 'NO_KEY' || /401|403|invalid.*key|no_key/i.test(txt)) {
    templateKey = 'ai.lockedAuthStopped';
    fallback = 'The API key for selected model ({model}) is invalid or missing.';
  } else if (reason === 'MODEL_OR_ENDPOINT_UNAVAILABLE' || reason === 'MODEL_TOOL_CALLING_UNSUPPORTED' || /unavailable|tool/i.test(txt)) {
    templateKey = 'ai.lockedUnavailableStopped';
    fallback = 'Selected model ({model}) is unavailable or does not support required tools.';
  }
  const head = uiT(templateKey, fallback).replace('{model}', model);
  const next = uiT('ai.lockedHintNext', 'No fallback model was used. Pick another model or switch back to Auto to continue.');
  return `${head} ${next}`;
}

function humanizeBuildError(raw, isVi = false) {
  const txt = String(raw || '').replace(/\s+/g, ' ').trim();
  if (/AI_LOCKED_MODEL_EXHAUSTED|AI_LOCKED_MODEL_FAILED|Locked model .+ stopped|No fallback model was used/i.test(txt)) {
    return formatLockedModelErrorUi(null, txt);
  }
  if (/minimal shell|product_too_thin|product checklist/i.test(txt)) {
    return isVi
      ? 'Ứng dụng đã có khung cơ bản nhưng hệ thống đánh giá cần hoàn thiện thêm nội dung hoặc đồng bộ kế hoạch. Hãy bấm “Sửa giúp tôi” để tự hoàn thiện mà không mất file cũ.'
      : 'The app has a basic structure, but needs one more pass to complete real screens and logic. Tap “Fix for me” to finish it without losing existing files.';
  }
  if (/replied with text instead of calling|no_tool_call/i.test(txt)) {
    return isVi
      ? 'Model AI vừa trả lời bằng chữ thay vì tạo file code. Không có file nào bị mất — bấm “Sửa giúp tôi” để hệ thống tự đổi sang model tạo file khác và làm tiếp.'
      : 'The AI model replied with text instead of writing code files. No files were lost — tap “Fix for me” to automatically switch to another model and continue.';
  }
  if (/429|quota|rate.?limit|exhausted|balance/i.test(txt)) {
    return isVi
      ? 'Khóa AI đang hết lượt tạm thời (429/quota). Hãy bấm “Thử lại” để chuyển sang model dự phòng hoặc kiểm tra khóa trong Cài đặt.'
      : 'Your AI provider hit a temporary rate limit or quota cap. Tap “Try again” to switch to a backup model or check your key in Settings.';
  }
  if (/timeout|aborted|timed out/i.test(txt)) {
    return isVi
      ? 'Model AI phản hồi quá chậm và đã tự ngắt để tránh treo. Bấm “Thử lại” để chuyển sang model nhanh hơn.'
      : 'The AI model timed out and stopped early to avoid hanging. Tap “Try again” to switch to a faster model.';
  }
  if (/401|403|invalid.*key|api.?key|auth/i.test(txt)) {
    return isVi
      ? 'Khóa AI chưa hợp lệ hoặc chưa đủ quyền. Bấm “Nhập khóa” để kiểm tra lại trong Cài đặt.'
      : 'Your AI API key looks invalid or unauthorized. Tap “Enter key” to verify it in Settings.';
  }
  if (/no_progress|stopped without creating/i.test(txt)) {
    return isVi
      ? 'AI dừng sớm vì chưa tạo được file nào để tránh tốn lượt vô ích. Bấm “Sửa giúp tôi” để thử lại bằng model mạnh hơn.'
      : 'The AI stopped early without creating files to avoid wasting quota. Tap “Fix for me” to retry with a stronger model.';
  }
  return txt.slice(0, 220) || (isVi ? 'Đã xảy ra sự cố tạm thời. Hãy bấm “Thử lại”.' : 'A temporary error occurred. Please tap “Try again”.');
}

function renderFriendlyErrorCard({ title, body, actions = [] }) {
  const wrap = document.createElement('div');
  wrap.className = 'paf-error-card';
  const h = document.createElement('div');
  h.style.fontWeight = '700';
  h.textContent = title || '';
  const p = document.createElement('div');
  p.textContent = body || '';
  wrap.appendChild(h);
  wrap.appendChild(p);
  if (actions.length) {
    const row = document.createElement('div');
    row.className = 'paf-error-actions';
    actions.forEach((a, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = i === 0 ? 'primary' : 'secondary';
      b.textContent = a.label;
      b.addEventListener('click', (ev) => a.onClick(ev));
      row.appendChild(b);
    });
    wrap.appendChild(row);
  }
  return wrap;
}
document.addEventListener('DOMContentLoaded', () => {
  try { mountSimpleModeToggle(); } catch (e) { console.warn('simple mode mount', e); }
});


function renderIncompleteBanner(project) {
  try {
    const meta = project?.metadata || project || {};
    const incomplete = Boolean(meta.projectIncomplete || meta.partialCheckpoint || project?.incomplete || project?.status === 'incomplete');
    const existing = document.getElementById('pafIncompleteBanner');
    if (existing) existing.remove();
    if (!incomplete || !state.projectId) return;
    const isVi = (typeof uiLocale === 'function' ? uiLocale() : 'en').toLowerCase().startsWith('vi');
    const bar = document.createElement('div');
    bar.id = 'pafIncompleteBanner';
    bar.className = 'paf-error-card';
    bar.style.background = '#fff7ed';
    bar.style.borderColor = '#fdba74';
    bar.style.color = '#9a3412';
    const title = document.createElement('div');
    title.style.fontWeight = '700';
    title.textContent = isVi ? 'App chưa hoàn tất' : 'App not finished yet';
    const body = document.createElement('div');
    body.textContent = isVi
      ? 'Một số bước còn dang dở, nhưng file hợp lệ đã được giữ. Bấm Tiếp tục để làm tiếp — không mất việc đã làm.'
      : 'Some steps are incomplete, but valid files were kept. Tap Continue to resume — your work is not lost.';
    const row = document.createElement('div');
    row.className = 'paf-error-actions';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primary';
    btn.style.background = '#ea580c';
    btn.textContent = isVi ? 'Tiếp tục xây app' : 'Continue build';
    btn.onclick = () => { try { quick('continue_build'); } catch (e) { add('system', String(e.message || e)); } };
    const undo = document.createElement('button');
    undo.type = 'button';
    undo.className = 'secondary';
    undo.textContent = isVi ? 'Hoàn tác bản gần nhất' : 'Undo last change';
    undo.onclick = () => { try { rollbackLast(); } catch (e) { add('system', String(e.message || e)); } };
    row.appendChild(btn);
    row.appendChild(undo);
    bar.appendChild(title);
    bar.appendChild(body);
    bar.appendChild(row);
    const host = document.getElementById('chat') || document.querySelector('.chat-log') || document.body;
    host.prepend(bar);
  } catch (e) { console.warn('incomplete banner', e); }
}


/* DESKTOP_PREVIEW_LAYOUT_v1412 */
function syncDesktopPreviewLayout() {
  try {
    const grid = document.getElementById('workspaceGrid');
    const pane = document.getElementById('previewPane');
    if (!grid || !pane) return;
    const split = window.matchMedia('(min-width: 1024px), (orientation: landscape) and (min-width: 640px)').matches;
    const open = !pane.hidden && pane.getAttribute('aria-hidden') !== 'true';
    grid.classList.toggle('preview-open', split && open);
    grid.classList.toggle('mobile-preview-open', !split && open);
    document.body.classList.toggle('mobile-preview-active', !split && open);
    if (!open) {
      grid.classList.remove('preview-desktop-fullscreen');
      document.body.classList.remove('desktop-preview-fullscreen');
    }
  } catch {}
}
window.addEventListener('resize', () => { try { syncDesktopPreviewLayout(); } catch {} });
document.addEventListener('DOMContentLoaded', () => {
  try { syncDesktopPreviewLayout(); } catch {}
  // Observe preview pane visibility
  try {
    const pane = document.getElementById('previewPane');
    if (pane && typeof MutationObserver !== 'undefined') {
      new MutationObserver(syncDesktopPreviewLayout).observe(pane, { attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'class'] });
    }
  } catch {}
});


/* === Workspace splitter + pause incomplete v1.41.3 === */
function initWorkspaceSplitter() {
  const grid = document.getElementById('workspaceGrid');
  const split = document.getElementById('workspaceSplitter');
  const pane = document.getElementById('previewPane');
  if (!grid || !split) return;

  const KEY = 'paf.chatColPct';
  const defaultChatCol = 56;
  const minPct = 30;
  const maxPct = 70;
  try {
    const saved = localStorage.getItem(KEY);
    const pct = saved != null ? Number(saved) : defaultChatCol;
    grid.style.setProperty('--chat-col', `${Math.min(maxPct, Math.max(minPct, Number.isFinite(pct) ? pct : defaultChatCol))}%`);
  } catch { grid.style.setProperty('--chat-col', `${defaultChatCol}%`); }

  const showSplit = () => {
    const splitMode = window.matchMedia('(min-width: 1024px), (orientation: landscape) and (min-width: 640px)').matches;
    const open = pane && !pane.hidden && !grid.classList.contains('preview-desktop-fullscreen');
    split.hidden = !(splitMode && open);
    if (typeof syncDesktopPreviewLayout === 'function') syncDesktopPreviewLayout();
  };

  const getPct = () => {
    const raw = parseFloat(grid.style.getPropertyValue('--chat-col'));
    return Number.isFinite(raw) ? raw : defaultChatCol;
  };
  const applyPct = (pct) => {
    const clamped = Math.min(maxPct, Math.max(minPct, pct));
    grid.style.setProperty('--chat-col', `${clamped}%`);
    split.setAttribute('aria-valuenow', String(Math.round(clamped)));
    try { localStorage.setItem(KEY, String(Math.round(clamped))); } catch {}
  };

  split.setAttribute('role', 'separator');
  split.setAttribute('aria-orientation', 'vertical');
  split.setAttribute('aria-valuemin', String(minPct));
  split.setAttribute('aria-valuemax', String(maxPct));
  split.setAttribute('aria-valuenow', String(Math.round(getPct())));
  split.tabIndex = 0;

  let dragging = false;
  const onMove = (clientX) => {
    if (!dragging) return;
    const rect = grid.getBoundingClientRect();
    if (!rect.width) return;
    applyPct(((clientX - rect.left) / rect.width) * 100);
  };

  split.addEventListener('pointerdown', (e) => {
    if (split.hidden) return;
    dragging = true;
    document.body.classList.add('is-resizing-workspace');
    try { split.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });
  split.addEventListener('pointermove', (e) => onMove(e.clientX));
  split.addEventListener('keydown', (e) => {
    if (split.hidden) return;
    if (e.key === 'ArrowLeft') { applyPct(getPct() - 2); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { applyPct(getPct() + 2); e.preventDefault(); }
    else if (e.key === 'Home') { applyPct(48); e.preventDefault(); }
    else if (e.key === 'End') { applyPct(68); e.preventDefault(); }
  });
  const end = () => {
    dragging = false;
    document.body.classList.remove('is-resizing-workspace');
  };
  split.addEventListener('pointerup', end);
  split.addEventListener('pointercancel', end);
  window.addEventListener('resize', showSplit);
  document.addEventListener('DOMContentLoaded', showSplit);
  if (pane && typeof MutationObserver !== 'undefined') {
    new MutationObserver(showSplit).observe(pane, { attributes: true, attributeFilter: ['hidden', 'class'] });
  }
  showSplit();
}
try { initWorkspaceSplitter(); } catch (e) { console.warn('splitter', e); }

// When any job result is paused/resumable, surface incomplete banner for ordinary users
(function patchPausedIncomplete() {
  const orig = window.add;
  // Hook via polling path: enhance renderIncompleteBanner callers
  const prev = window.renderIncompleteBanner;
  // Monkey-patch is fragile; instead wrap after job poll success if we find a known string
})();

// Hybrid v1.43.0 — Embedded Plan View lifecycle sync (single-chat, survives reload)
(function initEmbeddedPlanSync() {
  // v1.46.0: Embedded Plan host retired in favor of chat Plan cards (.orchPlanCard / .orch-plan-card)
  const host = $('embeddedPlanHost');
  if (host) {
    host.hidden = true;
    host.setAttribute('aria-hidden', 'true');
    host.innerHTML = '';
  }
  const noop = () => {};
  window.pafSyncEmbeddedPlan = noop;
  window.pafSetSyntheticPlan = noop;
  window.pafUpdateSyntheticPlan = noop;
  window.pafFinalizeSyntheticPlan = noop;
})();

