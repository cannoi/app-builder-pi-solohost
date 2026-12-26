const I18N = {
  en: {
    'filter.all': 'All', 'filter.todo': 'To do', 'filter.doing': 'Active', 'filter.done': 'Done',
    'action.new': '+ New', 'action.save': 'Save', 'action.cancel': 'Cancel', 'action.edit': 'Edit', 'action.delete': 'Delete',
    'field.title': 'Title', 'field.priority': 'Priority', 'field.status': 'Status', 'field.due': 'Due date', 'field.notes': 'Notes',
    'empty': 'Nothing here yet. Click "+ New" to create your first item.',
  },
  vi: {
    'filter.all': 'Tất cả', 'filter.todo': 'Cần làm', 'filter.doing': 'Đang làm', 'filter.done': 'Hoàn tất',
    'action.new': '+ Tạo mới', 'action.save': 'Lưu', 'action.cancel': 'Hủy', 'action.edit': 'Sửa', 'action.delete': 'Xóa',
    'field.title': 'Tiêu đề', 'field.priority': 'Mức ưu tiên', 'field.status': 'Trạng thái', 'field.due': 'Hạn', 'field.notes': 'Nội dung',
    'empty': 'Chưa có mục nào. Bấm "+ Tạo mới" để thêm ghi chú đầu tiên.',
  },
};

const state = { lang: 'en', items: [], filter: 'all', query: '' };
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const t = (k) => (I18N[state.lang] || I18N.en)[k] || k;

async function api(url, opts = {}) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return data;
}

function applyLang() {
  document.documentElement.lang = state.lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  $('#langSelect').value = state.lang;
}

function render() {
  const q = state.query.trim().toLowerCase();
  const list = state.items.filter((it) => {
    const fOk = state.filter === 'all' || it.status === state.filter;
    const qOk = !q || `${it.title || ''} ${it.notes || ''}`.toLowerCase().includes(q);
    return fOk && qOk;
  });
  $('#countLabel').textContent = `${list.length} / ${state.items.length}`;
  const grid = $('#cardsGrid');
  if (!list.length) {
    grid.innerHTML = `<div class="ws-empty">${esc(t('empty'))}</div>`;
    return;
  }
  grid.innerHTML = list.map((it) => `
    <article class="ws-card" data-tone="${esc(it.status === 'done' ? 'done' : (it.priority === 'high' ? 'high' : 'normal'))}">
      <div class="ws-card-meta">
        <span>${esc(it.priority || 'medium')}</span>
        <span aria-hidden="true">·</span>
        <span>${esc(it.status || 'todo')}</span>
        ${it.due_date ? `<span aria-hidden="true">·</span><span>${esc(it.due_date)}</span>` : ''}
      </div>
      <h3 class="ws-card-title">${esc(it.title || 'Untitled')}</h3>
      ${it.notes ? `<p class="ws-card-notes">${esc(it.notes)}</p>` : ''}
      <div class="ws-card-foot">
        <button type="button" class="ws-btn ws-btn-ghost" data-toggle="${esc(it.id)}">${it.status === 'done' ? '↺' : '✓'}</button>
        <div style="display:flex;gap:4px;">
          <button type="button" class="ws-btn ws-btn-ghost" data-edit="${esc(it.id)}">${esc(t('action.edit'))}</button>
          <button type="button" class="ws-btn ws-btn-danger" data-del="${esc(it.id)}">${esc(t('action.delete'))}</button>
        </div>
      </div>
    </article>
  `).join('');
  grid.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openModal(state.items.find((x) => x.id === b.dataset.edit))));
  grid.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async () => { await api(`/api/items/${encodeURIComponent(b.dataset.del)}`, { method: 'DELETE' }); await load(); }));
  grid.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
    const it = state.items.find((x) => x.id === b.dataset.toggle);
    if (!it) return;
    await api(`/api/items/${encodeURIComponent(it.id)}`, { method: 'PUT', body: JSON.stringify({ status: it.status === 'done' ? 'todo' : 'done' }) });
    await load();
  }));
}

function openModal(item = null) {
  $('#modalTitle').textContent = item ? t('action.edit') : t('action.new');
  $('#itemId').value = item?.id || '';
  $('#itemTitle').value = item?.title || '';
  $('#itemPriority').value = item?.priority || 'medium';
  $('#itemStatus').value = item?.status || 'todo';
  $('#itemDue').value = item?.due_date || '';
  $('#itemNotes').value = item?.notes || '';
  $('#formErr').hidden = true;
  $('#modalBackdrop').hidden = false;
}

async function load() {
  const data = await api('/api/items?pageSize=100');
  state.items = data.items || [];
  render();
}

async function init() {
  try {
    const meta = await api('/api/meta');
    const name = meta.appName || document.title;
    $('#brandTitle').textContent = name;
    $('#footerBrand').textContent = name;
    state.lang = meta.defaultLang === 'vi' ? 'vi' : (navigator.language?.startsWith('vi') ? 'vi' : 'en');
  } catch { /* defaults */ }
  if (localStorage.getItem('ws_theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  applyLang();
  await load();

  document.querySelectorAll('[data-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter;
      document.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      render();
    });
  });
  $('#searchInput').addEventListener('input', (e) => { state.query = e.target.value; render(); });
  $('#newBtn').addEventListener('click', () => openModal(null));
  $('#closeModalBtn').addEventListener('click', () => { $('#modalBackdrop').hidden = true; });
  $('#cancelBtn').addEventListener('click', () => { $('#modalBackdrop').hidden = true; });
  $('#langSelect').addEventListener('change', (e) => { state.lang = e.target.value; applyLang(); render(); });
  $('#themeBtn').addEventListener('click', () => {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    document.documentElement.setAttribute('data-theme', dark ? 'light' : 'dark');
    localStorage.setItem('ws_theme', dark ? 'light' : 'dark');
  });
  $('#itemForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('#itemId').value;
    const body = {
      title: $('#itemTitle').value.trim(),
      priority: $('#itemPriority').value,
      status: $('#itemStatus').value,
      due_date: $('#itemDue').value || undefined,
      notes: $('#itemNotes').value.trim(),
    };
    try {
      await api(id ? `/api/items/${encodeURIComponent(id)}` : '/api/items', { method: id ? 'PUT' : 'POST', body: JSON.stringify(body) });
      $('#modalBackdrop').hidden = true;
      await load();
    } catch (err) {
      $('#formErr').textContent = err.message;
      $('#formErr').hidden = false;
    }
  });
}

init();
