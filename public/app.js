const $ = (id) => document.getElementById(id);
function uiT(key, fallback = '') {
  try {
    if (window.pafI18n && typeof window.pafI18n.t === 'function') return window.pafI18n.t(key);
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
  const chat = $('chat');
  if (!chat) return null;
  const planId = String(plan.id || 'active');
  const existing = chat.querySelector(`.orch-plan-card[data-orch-id="${CSS.escape(planId)}"]`);
  const stick = chatNearBottom();
  const jobId = opts.jobId || plan.jobId || state.jobId;
  const events = Array.isArray(opts.events) ? opts.events : (state.jobEvents?.[jobId] || []);
  const currentAction = opts.currentAction || plan.currentAction || state.latestJobMeta?.[jobId]?.currentAction || null;
  const jobStatus = opts.jobStatus || plan.status || 'running';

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
  if (!existing) {
    chat.appendChild(box);
    if (stick) scrollBuilderChat(true);
    else maybeJump();
  }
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
  if (!text) return;
  const textOut = role === 'user' ? text : compactNotice(text);
  if (role !== 'user' && shouldSkipNotice(textOut, meta)) return;
  const stick = chatNearBottom();
  const el = document.createElement('div'); el.className = `msg ${role}`; el.textContent = role === 'user' ? text : compactNotice(text);
  if (meta.small) { const s = document.createElement('span'); s.className = 'small'; s.textContent = meta.small; el.appendChild(s); }
  if (role === 'ai' && !meta.noTools) attachReplyTools(el);
  $('chat').appendChild(el); if (stick) scrollBuilderChat(true); else maybeJump();
  if (state.projectId && !meta.ephemeral) {
    fetch(`/api/projects/${state.projectId}/remember`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role, message: String(text).slice(0, 4000) }),
    }).catch(() => {});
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
}
function toast(message) { add('system', message); }
function setLive(on) {
  // Live·Stop control removed from ordinary UI (v1.14.2) — keep state only.
  state.live = !!on;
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

function setBusy(on, text = 'Working…') {
  state.busy = on;
  if (on) { state.jobStartedAt = Date.now(); state.slowOffered = false; }
  $('busyBar').hidden = !on;
  $('busyText').textContent = on ? text : 'Ready';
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
function renderProviderSelector(hub) {
  const top = $('aiSelect');
  if (!top) return;
  const rows = (hub?.connections || []).filter((c) => c.status !== 'INVALID');
  top.innerHTML = '<option value="">AI provider</option>' + rows.map((c) => `<option value="${esc(c.provider)}">${esc(c.name || c.provider)}</option>`).join('');
  const preferred = hub?.preferredProvider || '';
  if (preferred && rows.some((c) => c.provider === preferred)) top.value = preferred;
  else if (rows[0]) top.value = rows[0].provider;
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
  select.innerHTML = '<option value="">New app</option>' + state.projects.map((p) => `<option value="${p.id}">${esc(p.name)}</option>`).join('');
  select.value = state.projectId || '';
}

function renderImproveResume(session) {
  if (!session || !state.projectId) return;
  const box = document.createElement('div'); box.className = 'msg system';
  const title = document.createElement('div'); title.style.fontWeight = '600';
  title.textContent = '⏸ Improve paused — request is saved';
  box.appendChild(title);
  const body = document.createElement('div'); body.className = 'small';
  body.textContent = String(session.feedback || session.reason || '').slice(0, 400);
  body.style.whiteSpace = 'pre-wrap'; box.appendChild(body);
  const row = document.createElement('div'); row.className = 'actionCard';
  const resume = document.createElement('button'); resume.className = 'primary'; resume.textContent = '▶ Continue Improve';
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
    const resume = document.createElement('button'); resume.className = 'primary'; resume.textContent = '▶ Continue Upgrade';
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
  state.projectId = id; rememberProject(id); await loadProjects();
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
  if (Array.isArray(p.workHistory) && p.workHistory.length) renderWorkHistory(p.workHistory);
  if (p.verificationSummary) renderVerificationCard(p.verificationSummary);
  if (announce) add('system', `Project: ${p.name}`);
  setLive(p.runtime?.status === 'passed');
}
async function sendMessage() {
  if (state.busy) return;
  const message = $('message').value.trim();
  if (!message && !state.files.length) return;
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
  if (message) { add('user', message); $('message').value = ''; }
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
  // New app: there is exactly ONE creation flow — the AI Panel (discuss → plan → user approves → Builder executes).
  if (!state.projectId && typeof window.pafPanelHandoff === 'function') {
    const handed = await window.pafPanelHandoff({ message, files });
    if (handed?.ok) {
      add('ai', uiLocale().toLowerCase().startsWith('vi')
        ? '🧭 Yêu cầu đã chuyển cho AI điều phối. Hãy thảo luận và duyệt kế hoạch trong AI Panel — Builder chỉ bắt đầu sau khi bạn đồng ý.'
        : '🧭 Your request was handed to the AI Panel. Discuss and approve the plan there — Builder only starts after you agree.');
      return;
    }
  }
  setBusy(true, state.projectId ? 'AI is working on your app…' : 'AI is creating your app…');
  try {
    const url = state.projectId ? `/api/projects/${state.projectId}/chat` : '/api/chat';
    const form = new FormData(); form.append('message', message || 'Analyze these files and build the right app.');
    form.append('uiLocale', uiLocale());
    try {
      const tplOn = typeof window.pafTemplatesEnabled === 'function' ? window.pafTemplatesEnabled() : true;
      form.append('preferTemplate', tplOn ? 'true' : 'false');
    } catch { form.append('preferTemplate', 'true'); }

    for (const f of files) form.append('files', f);
    const r = await fetch(url, { method: 'POST', body: form });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Builder could not start.');
    if (data.reply) { setBusy(false); add('ai', data.reply); return; }
    watch(data.jobId);
  } catch (e) {
    setBusy(false);
    if (e.jobId) {
      add('ai', `An action is already running (${e.data?.stage || 'working'}). I will follow that job instead of starting another one.`);
      watch(e.jobId);
    } else add('ai', e.message, { small: 'Nothing was changed.' });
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
      if (secs >= 15) showSlowWaitCard(secs, ($('hubModel')?.value || $('aiSelect')?.value || 'AI'));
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
    for (let i = state.seenEvents; i < events.length; i++) event(events[i].stage, events[i].status, events[i].message, { jobId, created_at: events[i].created_at });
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

    if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
      stopJobWatch(); setBusy(false);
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
      }
      if (job.status === 'failed') {
        const failure = String(job.error || 'The action failed.').split('\n')[0].slice(0, 140);
        const oneLine = String(result.diagnosis?.brief || result.brief || failure).split('\n')[0].slice(0, 160);
        add('ai', oneLine);
        if (!cardPlan && !result.orchestratorPlan) renderRepairAction(failure);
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
      maybeJump();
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
    addLink('Open the test UI', runtime.publicUiUrl || runtime.previewPath || runtime.url, runtime.publicUiUrl || runtime.previewPath || runtime.url);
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
function renderFiles() { $('attachments').innerHTML = state.files.map((f, i) => `<span class="attachment">📎 ${esc(f.name)} <button data-remove="${i}">×</button></span>`).join(''); }
function esc(v) { return String(v || '').replace(/[&<>'"]/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;'}[c])); }
function renderHubList(hub) {
  const box = $('hubList');
  if (!box) return;
  const rows = hub?.connections || [];
  if (!rows.length) { box.textContent = 'No AI provider connected yet.'; return; }
  box.innerHTML = rows.map((c) => {
    const models = c.models || [];
    const verified = models.filter(m => m.verified).length || 0;
    const modelIds = models.map(m => m.id).filter(Boolean).slice(0, 4).join(', ');
    const buttons = `<span class="hubActions"><button type="button" data-hub-refresh="${esc(c.id)}">↻</button><button type="button" data-hub-remove="${esc(c.id)}">×</button></span>`;
    return `<div class="hubRow"><span>${c.status === 'VERIFIED' && verified ? '✓' : '•'} ${esc(c.name)} · ${esc(c.masked || 'key')} · ${verified}/${models.length || 0} models${modelIds ? ` · ${esc(modelIds)}` : ''}</span>${buttons}</div>`;
  }).join('');
}
async function addHubProvider() {
  const provider = $('hubProvider')?.value;
  const apiKey = $('hubKey')?.value?.trim();
  const baseUrl = $('hubBase')?.value?.trim();
  if (!apiKey) { $('settingsState').textContent = 'Paste an API key first.'; return; }
  $('settingsState').textContent = 'Checking token and discovering usable models…';
  try {
    const selectedModel = ($('hubModel')?.value || '').trim();
    const model = selectedModel.startsWith(provider + ':') ? selectedModel.slice(provider.length + 1) : selectedModel;
    const r = await api('/api/ai/hub/connect', { method: 'POST', body: JSON.stringify({ provider, apiKey, baseUrl, model }) });
    $('hubKey').value = ''; $('hubBase').value = '';
    if (selectedModel && selectedModel.startsWith(provider + ':')) {
      await api('/api/ai/hub/routing', { method: 'POST', body: JSON.stringify({ preferredProvider: provider, preferredModels: [selectedModel] }) });
    } else if (selectedModel && !selectedModel.includes(':')) {
      await api('/api/ai/hub/routing', { method: 'POST', body: JSON.stringify({ preferredProvider: provider, preferredModels: [`${provider}:${selectedModel}`] }) });
    }
    await loadHub();
    $('settingsState').textContent = `${provider} added. First key is used first. Tap Save if you also set GitHub.`;
    await loadStatus();
  } catch (e) { $('settingsState').textContent = e.message; }
}
async function refreshHub(id) {
  try {
    const r = await api('/api/ai/hub/refresh', { method: 'POST', body: JSON.stringify({ id }) });
    renderHubList(r.hub); $('settingsState').textContent = 'Models refreshed. Only previously verified models remain eligible until verified again.';
  } catch (e) { $('settingsState').textContent = e.message; }
}
async function removeHub(id) {
  try {
    const r = await api('/api/ai/hub/remove', { method: 'POST', body: JSON.stringify({ id }) });
    renderHubList(r.hub); $('settingsState').textContent = 'Connection removed.'; await loadStatus();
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
function renderWelcome() {
  const chat = $('chat');
  if (!chat) return;
  chat.innerHTML = '';
  const box = document.createElement('div');
  box.className = 'msg ai welcomeCard';
  const title = uiT('welcome.title', 'App Builder — Pi SoloHost');
  const body = uiT('welcome.body', 'Type an idea, paste a GitHub link to upgrade, attach a ZIP, or ask to change a feature. One chat — I route the rest.');
  const ideaLabel = uiT('welcome.idea', '💡 Sample idea');
  const ghLabel = uiT('welcome.github', '🔗 Paste GitHub link');
  const setLabel = uiT('welcome.settings', '⚙ Connect AI');
  box.innerHTML = `
    <h2>${title}</h2>
    <p>${body}</p>
    <div class="welcomeActions">
      <button type="button" class="primary" data-welcome="idea">${ideaLabel}</button>
      <button type="button" data-welcome="github">${ghLabel}</button>
      <button type="button" data-welcome="settings">${setLabel}</button>
    </div>`;
  chat.appendChild(box);
  const bindWelcome = (sel, fn) => { const b = box.querySelector(sel); if (b) b.onclick = fn; };
  bindWelcome('[data-welcome="idea"]', () => {
    if ($('message')) { $('message').value = uiT('welcome.ideaText', 'Create a simple sales app for a small shop'); $('message').focus(); }
  });
  bindWelcome('[data-welcome="github"]', () => {
    if ($('message')) { $('message').value = 'https://github.com/'; $('message').focus(); }
  });
  bindWelcome('[data-welcome="settings"]', () => {
    if (typeof openSettings === 'function') openSettings();
    else $('settings')?.removeAttribute('hidden');
  });
  const chip = $('contextChip');
  if (chip) {
    chip.hidden = false;
    chip.textContent = uiT('welcome.chip', '💡 Try: milk-tea shop app');
    chip.onclick = () => {
      $('message').value = uiT('welcome.chipText', 'Create a milk-tea shop app with menu and cart');
      $('message').focus();
    };
  }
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
if ($('aiSelect')) $('aiSelect').onchange = async () => {
  const provider = $('aiSelect').value; if (!provider) return;
  const hub = await api('/api/ai/hub');
  const conn = (hub.connections || []).find((c) => c.provider === provider);
  const rows = (conn?.models || []).slice();
  const auto = rows.find((m) => String(m.id || '').toLowerCase() === 'auto');
  const verified = rows.filter((m) => m.verified);
  const pick = auto ? [auto, ...verified.filter((m) => m.id !== auto.id)] : (verified.length ? verified : rows);
  const preferredModels = pick.slice(0, 2).map((m) => `${provider}:${m.id}`);
  const applied = await api('/api/ai/hub/routing', { method: 'POST', body: JSON.stringify({ preferredProvider: provider, preferredModels }) });
  await loadHub();
  const name = conn?.name || provider;
  add('system', `AI provider is now ${name}${preferredModels[0] ? ` · ${preferredModels[0].split(':').slice(1).join(':')}` : ''}.`);
  $('aiSelect').value = applied?.hub?.preferredProvider || provider;
};
if ($('hubModel')) $('hubModel').onchange = async () => {
  const first = $('hubModel').value;
  if (!first) return;
  await api('/api/ai/hub/routing', { method: 'POST', body: JSON.stringify({ preferredProvider: first.split(':')[0], preferredModels: [first] }) });
  await loadHub();
  if ($('settingsState')) $('settingsState').textContent = `Model selected: ${first}`;
};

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

$('projectSelect').onchange = async () => { if (state.busy) return; state.projectId = $('projectSelect').value || null; if (state.projectId) await openProject(state.projectId); else { rememberProject(null); renderWelcome(); try { window.dispatchEvent(new CustomEvent('paf-builder-project-changed', { detail: { projectId: null } })); } catch {} } };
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

bindVersions();
async function init() {
  try {
    await Promise.all([loadStatus(), loadProjects(), loadSettings()]);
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

