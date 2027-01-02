const BASE_LOCALES = {
  en: {
    'nav.dashboard': 'Dashboard',
    'nav.list': 'Records',
    'nav.detail': 'Detail',
    'nav.settings': 'Settings',
    'action.add': '+ Add New',
    'action.save': 'Save',
    'action.cancel': 'Cancel',
    'action.edit': 'Edit',
    'action.delete': 'Delete',
    'dashboard.recent': 'Recent Activity',
    'dashboard.viewAll': 'View all records',
    'dashboard.total': 'Total Records',
    'list.search': 'Search',
    'list.filter': 'Status Filter',
    'list.sort': 'Sort',
    'list.empty': 'No records match your filters yet. Click "+ Add New" to create the first entry.',
    'detail.empty': 'Select any item from the list to view or edit full details.',
    'settings.styleTitle': 'Visual Style (Instant · 0 AI calls)',
    'settings.langTitle': 'Language & Pi 9-Language Pack',
    'settings.langDesc': 'Switch UI language or add all 9 Pi languages including Arabic RTL.',
    'settings.addPi9': '🌐 Add 9 Pi Languages',
    'settings.backupTitle': 'Backup & Restore Data',
    'settings.export': '⬇ Export JSON Backup',
    'settings.restore': '⬆ Restore JSON',
    'msg.saved': 'Saved to SQLite database.',
    'msg.deleted': 'Record deleted.',
    'msg.restored': 'Backup restored cleanly.',
    'msg.pi9Added': '9 Pi languages enabled.',
  },
  vi: {
    'nav.dashboard': 'Tổng quan',
    'nav.list': 'Danh sách',
    'nav.detail': 'Chi tiết',
    'nav.settings': 'Cài đặt',
    'action.add': '+ Thêm mới',
    'action.save': 'Lưu',
    'action.cancel': 'Huỷ',
    'action.edit': 'Sửa',
    'action.delete': 'Xoá',
    'dashboard.recent': 'Hoạt động gần đây',
    'dashboard.viewAll': 'Xem toàn bộ',
    'dashboard.total': 'Tổng hồ sơ',
    'list.search': 'Tìm kiếm',
    'list.filter': 'Lọc trạng thái',
    'list.sort': 'Sắp xếp',
    'list.empty': 'Chưa có dữ liệu phù hợp. Nhấn "+ Thêm mới" để tạo bản ghi đầu tiên.',
    'detail.empty': 'Chọn một mục từ danh sách để xem hoặc cập nhật chi tiết.',
    'settings.styleTitle': 'Đổi phong cách (1 cú bấm · 0 lượt AI)',
    'settings.langTitle': 'Ngôn ngữ & Gói 9 ngôn ngữ Pi',
    'settings.langDesc': 'Đổi ngôn ngữ giao diện hoặc bật đủ 9 ngôn ngữ Pi (bao gồm RTL tiếng Ả Rập).',
    'settings.addPi9': '🌐 Thêm 9 ngôn ngữ Pi',
    'settings.backupTitle': 'Sao lưu & Khôi phục dữ liệu',
    'settings.export': '⬇ Xuất bản sao lưu JSON',
    'settings.restore': '⬆ Khôi phục JSON',
    'msg.saved': 'Đã lưu bền vững vào SQLite.',
    'msg.deleted': 'Đã xoá bản ghi.',
    'msg.restored': 'Đã khôi phục dữ liệu.',
    'msg.pi9Added': 'Đã bật 9 ngôn ngữ Pi.',
  },
  id: { 'nav.dashboard': 'Dasbor', 'nav.list': 'Daftar', 'nav.detail': 'Detail', 'nav.settings': 'Pengaturan', 'action.add': '+ Tambah', 'action.save': 'Simpan', 'action.cancel': 'Batal' },
  fil: { 'nav.dashboard': 'Dashboard', 'nav.list': 'Listahan', 'nav.detail': 'Detalye', 'nav.settings': 'Mga Setting', 'action.add': '+ Magdagdag', 'action.save': 'I-save', 'action.cancel': 'Kanselahin' },
  es: { 'nav.dashboard': 'Panel', 'nav.list': 'Registros', 'nav.detail': 'Detalle', 'nav.settings': 'Ajustes', 'action.add': '+ Nuevo', 'action.save': 'Guardar', 'action.cancel': 'Cancelar' },
  'pt-BR': { 'nav.dashboard': 'Painel', 'nav.list': 'Registros', 'nav.detail': 'Detalhes', 'nav.settings': 'Configurações', 'action.add': '+ Novo', 'action.save': 'Salvar', 'action.cancel': 'Cancelar' },
  hi: { 'nav.dashboard': 'डैशबोर्ड', 'nav.list': 'सूची', 'nav.detail': 'विवरण', 'nav.settings': 'सेटिंग्स', 'action.add': '+ नया जोड़ें', 'action.save': 'सहेजें', 'action.cancel': 'रद्द करें' },
  ar: { 'nav.dashboard': 'لوحة التحكم', 'nav.list': 'السجلات', 'nav.detail': 'التفاصيل', 'nav.settings': 'الإعدادات', 'action.add': '+ إضافة جديد', 'action.save': 'حفظ', 'action.cancel': 'إلغاء' },
  tr: { 'nav.dashboard': 'Pano', 'nav.list': 'Kayıtlar', 'nav.detail': 'Detay', 'nav.settings': 'Ayarlar', 'action.add': '+ Yeni Ekle', 'action.save': 'Kaydet', 'action.cancel': 'İptal' },
};

const state = {
  meta: null,
  activeEntity: null,
  items: [],
  stats: { total: 0, byStatus: {} },
  page: 1,
  totalPages: 1,
  q: '',
  status: '',
  sort: 'updated_desc',
  selectedItem: null,
  editingId: null,
  lang: 'en',
  pi9Enabled: false,
  dark: false,
  screen: 'dashboard',
};

function t(key) {
  return BASE_LOCALES[state.lang]?.[key] || BASE_LOCALES.en[key] || key;
}

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function showToast(msg, isError = false) {
  const el = document.getElementById('statusToast');
  if (!el) return;
  el.textContent = msg;
  el.style.borderColor = isError ? 'var(--danger)' : 'var(--success)';
  el.hidden = false;
  setTimeout(() => { el.hidden = true; }, 3200);
}

function applyLocale(lang) {
  state.lang = BASE_LOCALES[lang] ? lang : 'en';
  document.documentElement.lang = state.lang;
  document.documentElement.dir = state.lang === 'ar' ? 'rtl' : 'ltr';
  document.querySelectorAll('[data-i18n]').forEach((el) => {
    const key = el.getAttribute('data-i18n');
    el.textContent = t(key);
  });
  renderAll();
}

function renderLangSelector() {
  const sel = document.getElementById('quickLangSelect');
  if (!sel) return;
  const langs = state.pi9Enabled ? ['en', 'vi', 'id', 'fil', 'es', 'pt-BR', 'hi', 'ar', 'tr'] : ['en', 'vi'];
  sel.innerHTML = langs.map((l) => `<option value="${l}" ${l === state.lang ? 'selected' : ''}>${l.toUpperCase()}</option>`).join('');
}

async function fetchJson(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error?.message || `HTTP ${res.status}`), { payload: data, status: res.status });
  return data;
}

async function loadRecords() {
  if (!state.activeEntity) return;
  const loading = document.getElementById('listLoading');
  if (loading) loading.hidden = false;
  try {
    const params = new URLSearchParams({
      q: state.q,
      status: state.status,
      sort: state.sort,
      page: String(state.page),
      pageSize: '10',
    });
    const out = await fetchJson(`/api/${encodeURIComponent(state.activeEntity.name)}?${params.toString()}`);
    state.items = out.items || [];
    state.totalPages = out.totalPages || 1;
    state.stats = out.stats || { total: state.items.length, byStatus: {} };
    if (!state.selectedItem && state.items.length) state.selectedItem = state.items[0];
  } catch (err) {
    showToast(err.message, true);
  } finally {
    if (loading) loading.hidden = true;
    renderAll();
  }
}

function switchScreen(name) {
  state.screen = name;
  document.querySelectorAll('.screen-panel').forEach((sec) => { sec.hidden = sec.id !== `screen-${name}`; });
  document.querySelectorAll('.nav-link').forEach((btn) => {
    const active = btn.getAttribute('data-screen') === name;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-current', active ? 'page' : 'false');
  });
  const heading = document.getElementById('screenHeading');
  if (heading) heading.textContent = t(`nav.${name}`);
  renderAll();
}

function primaryColumns() {
  const fields = state.activeEntity?.fields || [];
  return fields.slice(0, 4);
}

function renderDashboard() {
  const kpi = document.getElementById('kpiGrid');
  const recent = document.getElementById('recentListWrap');
  if (!kpi || !recent) return;
  const entries = Object.entries(state.stats?.byStatus || {});
  kpi.innerHTML = `
    <div class="card"><div style="color:var(--text-muted);font-size:0.85rem;">${escapeHtml(t('dashboard.total'))}</div><div style="font-size:1.7rem;font-weight:700;">${Number(state.stats?.total || 0)}</div></div>
    ${entries.slice(0, 2).map(([k, v]) => `<div class="card"><div style="color:var(--text-muted);font-size:0.85rem;">${escapeHtml(k)}</div><div style="font-size:1.7rem;font-weight:700;">${Number(v)}</div></div>`).join('')}
  `;
  if (!state.items.length) {
    recent.innerHTML = `<div class="empty-state">${escapeHtml(t('list.empty'))}</div>`;
    return;
  }
  const cols = primaryColumns();
  recent.innerHTML = `
    <div class="table-wrap"><table class="table">
      <thead><tr>${cols.map((c) => `<th>${escapeHtml(c.label)}</th>`).join('')}<th></th></tr></thead>
      <tbody>
        ${state.items.slice(0, 5).map((item) => `
          <tr>
            ${cols.map((c) => `<td>${escapeHtml(item[c.name] ?? '')}</td>`).join('')}
            <td><button type="button" class="btn btn-secondary" data-view-id="${escapeHtml(item.id)}">${escapeHtml(t('nav.detail'))}</button></td>
          </tr>
        `).join('')}
      </tbody>
    </table></div>
  `;
  recent.querySelectorAll('[data-view-id]').forEach((b) => b.addEventListener('click', () => {
    state.selectedItem = state.items.find((x) => x.id === b.getAttribute('data-view-id')) || null;
    switchScreen('detail');
  }));
}

function renderListScreen() {
  const wrap = document.getElementById('listTableContainer');
  const pageEl = document.getElementById('pageIndicator');
  if (pageEl) pageEl.textContent = `${state.page} / ${state.totalPages}`;
  if (!wrap) return;
  if (!state.items.length) {
    wrap.innerHTML = `<div class="empty-state">${escapeHtml(t('list.empty'))}</div>`;
    return;
  }
  const cols = primaryColumns();
  wrap.innerHTML = `
    <div class="table-wrap"><table class="table">
      <thead><tr>${cols.map((c) => `<th>${escapeHtml(c.label)}</th>`).join('')}<th>Actions</th></tr></thead>
      <tbody>
        ${state.items.map((item) => `
          <tr>
            ${cols.map((c) => `<td>${escapeHtml(item[c.name] ?? '')}</td>`).join('')}
            <td style="display:flex;gap:var(--space-1);flex-wrap:wrap;">
              <button type="button" class="btn btn-secondary" data-inspect-id="${escapeHtml(item.id)}">${escapeHtml(t('nav.detail'))}</button>
              <button type="button" class="btn btn-secondary" data-edit-id="${escapeHtml(item.id)}">${escapeHtml(t('action.edit'))}</button>
              <button type="button" class="btn btn-danger" data-del-id="${escapeHtml(item.id)}">${escapeHtml(t('action.delete'))}</button>
            </td>
          </tr>
        `).join('')}
      </tbody>
    </table></div>
  `;
  wrap.querySelectorAll('[data-inspect-id]').forEach((b) => b.addEventListener('click', () => {
    state.selectedItem = state.items.find((x) => x.id === b.getAttribute('data-inspect-id')) || null;
    switchScreen('detail');
  }));
  wrap.querySelectorAll('[data-edit-id]').forEach((b) => b.addEventListener('click', () => {
    const item = state.items.find((x) => x.id === b.getAttribute('data-edit-id'));
    if (item) openRecordModal(item);
  }));
  wrap.querySelectorAll('[data-del-id]').forEach((b) => b.addEventListener('click', async () => {
    try {
      await fetchJson(`/api/${encodeURIComponent(state.activeEntity.name)}/${encodeURIComponent(b.getAttribute('data-del-id'))}`, { method: 'DELETE' });
      showToast(t('msg.deleted'));
      await loadRecords();
    } catch (err) {
      showToast(err.message, true);
    }
  }));
}

function renderDetailScreen() {
  const card = document.getElementById('detailCard');
  if (!card) return;
  if (!state.selectedItem) {
    card.innerHTML = `<div class="empty-state">${escapeHtml(t('detail.empty'))}</div>`;
    return;
  }
  const fields = state.activeEntity?.fields || [];
  card.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:var(--space-4);flex-wrap:wrap;gap:var(--space-2);">
      <h2 style="margin:0;">${escapeHtml(state.selectedItem.name || state.selectedItem.title || state.selectedItem.id)}</h2>
      <div style="display:flex;gap:var(--space-2);">
        <button type="button" id="detailEditBtn" class="btn btn-primary">${escapeHtml(t('action.edit'))}</button>
        <button type="button" id="detailDeleteBtn" class="btn btn-danger">${escapeHtml(t('action.delete'))}</button>
      </div>
    </div>
    ${fields.map((f) => `
      <div style="padding:var(--space-2) 0;border-bottom:1px solid var(--border);">
        <div style="font-size:0.8rem;color:var(--text-muted);">${escapeHtml(f.label)}</div>
        <div style="font-weight:600;">${escapeHtml(state.selectedItem[f.name] ?? '—')}</div>
      </div>
    `).join('')}
  `;
  document.getElementById('detailEditBtn')?.addEventListener('click', () => openRecordModal(state.selectedItem));
  document.getElementById('detailDeleteBtn')?.addEventListener('click', async () => {
    await fetchJson(`/api/${encodeURIComponent(state.activeEntity.name)}/${encodeURIComponent(state.selectedItem.id)}`, { method: 'DELETE' });
    state.selectedItem = null;
    showToast(t('msg.deleted'));
    await loadRecords();
    switchScreen('list');
  });
}

function renderSettingsScreen() {
  const row = document.getElementById('presetButtonsRow');
  if (!row) return;
  const presets = state.meta?.presets || ['solo-modern', 'clinical-calm', 'commerce-warm'];
  row.innerHTML = presets.map((pid) => `
    <button type="button" class="btn ${pid === state.meta?.designPreset ? 'btn-primary' : 'btn-secondary'}" data-preset-id="${escapeHtml(pid)}">${escapeHtml(pid)}</button>
  `).join('');
  row.querySelectorAll('[data-preset-id]').forEach((btn) => btn.addEventListener('click', async () => {
    const presetId = btn.getAttribute('data-preset-id');
    const out = await fetchJson('/api/design-preset', { method: 'POST', body: JSON.stringify({ presetId }) });
    if (out.tokens) {
      for (const [k, v] of Object.entries(out.tokens)) {
        const cssVar = `--${k.replace(/[A-Z]/g, (m) => '-' + m.toLowerCase())}`;
        document.documentElement.style.setProperty(cssVar, v);
      }
    }
    state.meta.designPreset = presetId;
    renderSettingsScreen();
    showToast(`Style: ${presetId} (0 AI)`);
  }));
}

function openRecordModal(item = null) {
  state.editingId = item ? item.id : null;
  document.getElementById('modalTitle').textContent = item ? t('action.edit') : t('action.add');
  const container = document.getElementById('formFieldsContainer');
  const errEl = document.getElementById('formGlobalError');
  errEl.hidden = true;
  errEl.textContent = '';

  const fields = state.activeEntity?.fields || [];
  container.innerHTML = fields.map((f) => {
    const val = item ? (item[f.name] ?? '') : (f.default ?? '');
    if (f.type === 'enum' && Array.isArray(f.options)) {
      return `
        <div class="form-group">
          <label class="form-label" for="fld_${escapeHtml(f.name)}">${escapeHtml(f.label)}${f.required ? ' *' : ''}</label>
          <select class="select" id="fld_${escapeHtml(f.name)}" name="${escapeHtml(f.name)}">
            ${f.options.map((o) => `<option value="${escapeHtml(o)}" ${String(val) === o ? 'selected' : ''}>${escapeHtml(o)}</option>`).join('')}
          </select>
          <div class="form-error" id="err_${escapeHtml(f.name)}"></div>
        </div>
      `;
    }
    if (f.type === 'textarea') {
      return `
        <div class="form-group">
          <label class="form-label" for="fld_${escapeHtml(f.name)}">${escapeHtml(f.label)}</label>
          <textarea class="textarea" id="fld_${escapeHtml(f.name)}" name="${escapeHtml(f.name)}">${escapeHtml(val)}</textarea>
          <div class="form-error" id="err_${escapeHtml(f.name)}"></div>
        </div>
      `;
    }
    const inputType = f.type === 'number' || f.type === 'currency' ? 'number' : (f.type === 'email' ? 'email' : (f.type === 'date' ? 'date' : 'text'));
    return `
      <div class="form-group">
        <label class="form-label" for="fld_${escapeHtml(f.name)}">${escapeHtml(f.label)}${f.required ? ' *' : ''}</label>
        <input class="input" id="fld_${escapeHtml(f.name)}" name="${escapeHtml(f.name)}" type="${inputType}" value="${escapeHtml(val)}">
        <div class="form-error" id="err_${escapeHtml(f.name)}"></div>
      </div>
    `;
  }).join('');

  document.getElementById('recordModalBackdrop').hidden = false;
}

function closeRecordModal() {
  document.getElementById('recordModalBackdrop').hidden = true;
}

function renderAll() {
  renderDashboard();
  renderListScreen();
  renderDetailScreen();
  renderSettingsScreen();
}

async function init() {
  state.meta = await fetchJson('/api/meta');
  state.activeEntity = state.meta.entities[0];
  document.getElementById('brandTitle').textContent = state.meta.appName;
  document.title = state.meta.appName;

  const statusField = (state.activeEntity?.fields || []).find((f) => f.name === 'status' && Array.isArray(f.options));
  const filterSel = document.getElementById('statusFilter');
  if (filterSel && statusField) {
    filterSel.innerHTML = `<option value="">All</option>${statusField.options.map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('')}`;
  }

  const urlLang = (() => {
    try { return new URLSearchParams(window.location.search).get('lang') || ''; } catch { return ''; }
  })();
  state.lang = BASE_LOCALES[urlLang] ? urlLang : (BASE_LOCALES[state.meta.defaultLang] ? state.meta.defaultLang : 'en');
  renderLangSelector();
  applyLocale(state.lang);
  await loadRecords();

  document.querySelectorAll('.nav-link').forEach((b) => b.addEventListener('click', () => switchScreen(b.getAttribute('data-screen'))));
  document.getElementById('dashGoListBtn')?.addEventListener('click', () => switchScreen('list'));
  document.getElementById('openCreateModalBtn')?.addEventListener('click', () => openRecordModal(null));
  document.getElementById('closeModalBtn')?.addEventListener('click', closeRecordModal);
  document.getElementById('cancelModalBtn')?.addEventListener('click', closeRecordModal);
  document.getElementById('themeModeBtn')?.addEventListener('click', () => {
    state.dark = !state.dark;
    document.documentElement.setAttribute('data-theme', state.dark ? 'dark' : 'light');
  });
  document.getElementById('quickLangSelect')?.addEventListener('change', (e) => applyLocale(e.target.value));
  document.getElementById('addPi9Btn')?.addEventListener('click', () => {
    state.pi9Enabled = true;
    renderLangSelector();
    showToast(t('msg.pi9Added'));
  });
  document.getElementById('searchInput')?.addEventListener('input', (e) => { state.q = e.target.value; state.page = 1; loadRecords(); });
  document.getElementById('statusFilter')?.addEventListener('change', (e) => { state.status = e.target.value; state.page = 1; loadRecords(); });
  document.getElementById('sortSelect')?.addEventListener('change', (e) => { state.sort = e.target.value; loadRecords(); });
  document.getElementById('prevPageBtn')?.addEventListener('click', () => { if (state.page > 1) { state.page -= 1; loadRecords(); } });
  document.getElementById('nextPageBtn')?.addEventListener('click', () => { if (state.page < state.totalPages) { state.page += 1; loadRecords(); } });

  document.getElementById('exportBackupBtn')?.addEventListener('click', () => { window.location.href = '/api/backup'; });
  document.getElementById('restoreBackupInput')?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const json = JSON.parse(await file.text());
      await fetchJson('/api/restore', { method: 'POST', body: JSON.stringify(json) });
      showToast(t('msg.restored'));
      await loadRecords();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById('recordForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const formData = new FormData(e.target);
    const body = Object.fromEntries(formData.entries());
    document.querySelectorAll('.form-error').forEach((el) => { el.textContent = ''; });
    const errGlobal = document.getElementById('formGlobalError');
    errGlobal.hidden = true;

    try {
      if (state.editingId) {
        await fetchJson(`/api/${encodeURIComponent(state.activeEntity.name)}/${encodeURIComponent(state.editingId)}`, { method: 'PUT', body: JSON.stringify(body) });
      } else {
        await fetchJson(`/api/${encodeURIComponent(state.activeEntity.name)}`, { method: 'POST', body: JSON.stringify(body) });
      }
      closeRecordModal();
      showToast(t('msg.saved'));
      await loadRecords();
    } catch (err) {
      const fields = err.payload?.error?.fields || {};
      for (const [fk, fv] of Object.entries(fields)) {
        const fel = document.getElementById(`err_${fk}`);
        if (fel) fel.textContent = fv;
      }
      errGlobal.textContent = err.message;
      errGlobal.hidden = false;
    }
  });
}

init().catch((err) => showToast(err.message, true));
