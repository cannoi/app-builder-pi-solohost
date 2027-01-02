const I18N = {
  en: {
    'nav.menu': 'Menu', 'nav.orders': 'Orders', 'nav.manage': 'Manage', 'nav.cart': 'Cart',
    'hero.kicker': 'Crafted fresh daily · Local pickup & delivery',
    'hero.desc': 'Browse curated items, filter by category, and place an order in seconds. All products and orders save directly to SQLite on your SoloHost.',
    'hero.cta': 'Explore menu', 'action.addProduct': '+ Add item', 'action.refresh': 'Refresh',
    'action.addToCart': 'Add', 'action.edit': 'Edit', 'action.delete': 'Delete',
    'catalog.title': 'Featured collection', 'catalog.all': 'All',
    'catalog.empty': 'No matching items yet. Add your first product to get started.',
    'story.qualityTitle': 'Carefully selected', 'story.qualityDesc': 'Consistent quality, transparent pricing, and clear stock availability across every item.',
    'story.fastTitle': 'Simple ordering', 'story.fastDesc': 'Add items to your cart, adjust quantities, and confirm checkout with instant receipt tracking.',
    'story.localTitle': 'Self-hosted data', 'story.localDesc': 'Inventory and customer orders stay safely stored on your device with JSON backup support.',
    'orders.title': 'Recent orders', 'orders.empty': 'No orders yet. Place a test order from the Menu tab.',
    'manage.title': 'Inventory & products',
    'cart.title': 'Your cart', 'cart.empty': 'Your cart is empty. Add an item from the menu.', 'cart.total': 'Total',
    'checkout.name': 'Your name', 'checkout.phone': 'Phone', 'checkout.address': 'Delivery address or pickup note',
    'checkout.submit': 'Place order', 'toast.added': 'Added to cart', 'toast.ordered': 'Order confirmed!',
  },
  vi: {
    'nav.menu': 'Thực đơn', 'nav.orders': 'Đơn hàng', 'nav.manage': 'Quản lý', 'nav.cart': 'Giỏ hàng',
    'hero.kicker': 'Pha chế mỗi ngày · Nhận tại quầy & giao nhanh',
    'hero.desc': 'Chọn món yêu thích, lọc nhanh theo danh mục và đặt đơn trong vài giây. Mọi sản phẩm và đơn hàng lưu trực tiếp trong SQLite trên SoloHost.',
    'hero.cta': 'Xem thực đơn', 'action.addProduct': '+ Thêm món', 'action.refresh': 'Làm mới',
    'action.addToCart': 'Thêm', 'action.edit': 'Sửa', 'action.delete': 'Xóa',
    'catalog.title': 'Sản phẩm nổi bật', 'catalog.all': 'Tất cả',
    'catalog.empty': 'Chưa có sản phẩm phù hợp. Hãy thêm món đầu tiên.',
    'story.qualityTitle': 'Chọn lọc kỹ lưỡng', 'story.qualityDesc': 'Chất lượng đồng đều, giá niêm yết rõ ràng và cập nhật tồn kho tức thì.',
    'story.fastTitle': 'Đặt hàng tinh gọn', 'story.fastDesc': 'Thêm món vào giỏ, tăng giảm số lượng và xác nhận đơn có mã theo dõi ngay.',
    'story.localTitle': 'Lưu trữ chủ động', 'story.localDesc': 'Dữ liệu menu và đơn hàng nằm an toàn trên máy của bạn, hỗ trợ sao lưu JSON.',
    'orders.title': 'Đơn hàng gần đây', 'orders.empty': 'Chưa có đơn hàng nào. Hãy đặt thử một đơn từ mục Thực đơn.',
    'manage.title': 'Kho & danh mục sản phẩm',
    'cart.title': 'Giỏ hàng', 'cart.empty': 'Giỏ hàng đang trống. Chọn món từ thực đơn nhé.', 'cart.total': 'Tổng cộng',
    'checkout.name': 'Họ và tên', 'checkout.phone': 'Số điện thoại', 'checkout.address': 'Địa chỉ giao hoặc ghi chú nhận tại quán',
    'checkout.submit': 'Xác nhận đặt đơn', 'toast.added': 'Đã thêm vào giỏ', 'toast.ordered': 'Đã ghi nhận đơn hàng!',
  },
};

const state = {
  lang: 'en',
  products: [],
  orders: [],
  category: 'all',
  query: '',
  cart: [],
  view: 'shop',
};

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const t = (k) => (I18N[state.lang] || I18N.en)[k] || I18N.en[k] || k;

function fmtPrice(v) {
  const n = Number(v || 0);
  if (state.lang === 'vi' || n >= 1000) return `${Math.round(n).toLocaleString('vi-VN')} đ`;
  return `$${n.toFixed(2)}`;
}

function showToast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => { el.hidden = true; }, 2400);
}

function productSvg(cat = '', idx = 0) {
  const hues = [['#1f3a32', '#dce7e2'], ['#8c5a32', '#efe5d8'], ['#2f4858', '#dde6ec'], ['#4a5d4e', '#e3ebe4']];
  const [fg, bg] = hues[idx % hues.length];
  return `<svg viewBox="0 0 180 120" width="100%" height="100%" role="img" aria-label="${esc(cat || 'Product')}">
    <rect x="0" y="0" width="180" height="120" rx="10" fill="${bg}"/>
    <circle cx="90" cy="60" r="34" fill="${fg}" fill-opacity="0.12"/>
    <path d="M68 42h44l-5 44a8 8 0 0 1-8 7H81a8 8 0 0 1-8-7L68 42Z" fill="${fg}" fill-opacity="0.88"/>
    <path d="M64 42h52" stroke="${fg}" stroke-width="4" stroke-linecap="round"/>
    <path d="M96 42l8-18" stroke="${fg}" stroke-width="3.5" stroke-linecap="round"/>
    <circle cx="84" cy="78" r="3.2" fill="#fff" fill-opacity="0.85"/>
    <circle cx="94" cy="81" r="3.2" fill="#fff" fill-opacity="0.85"/>
    <circle cx="99" cy="72" r="2.8" fill="#fff" fill-opacity="0.85"/>
  </svg>`;
}

function applyTranslations() {
  document.documentElement.lang = state.lang;
  document.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  $('#langSelect').value = state.lang;
}

function setView(view) {
  state.view = view;
  ['shop', 'orders', 'manage'].forEach((v) => {
    $(`#view-${v}`).hidden = v !== view;
  });
  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  if (view === 'orders') loadOrders();
  if (view === 'manage') renderManage();
}

function renderFilters() {
  const cats = ['all', ...new Set(state.products.map((p) => String(p.category || '').trim()).filter(Boolean))];
  $('#categoryFilters').innerHTML = cats.map((c) => `
    <button type="button" class="sf-filter-btn ${state.category === c ? 'active' : ''}" data-cat="${esc(c)}" role="tab" aria-selected="${state.category === c}">
      ${esc(c === 'all' ? t('catalog.all') : c)}
    </button>
  `).join('');
  $('#categoryFilters').querySelectorAll('[data-cat]').forEach((b) => {
    b.addEventListener('click', () => { state.category = b.dataset.cat; renderFilters(); renderProducts(); });
  });
}

function filteredProducts() {
  const q = state.query.trim().toLowerCase();
  return state.products.filter((p) => {
    const catOk = state.category === 'all' || String(p.category || '').trim() === state.category;
    const qOk = !q || `${p.name || ''} ${p.sku || ''} ${p.category || ''}`.toLowerCase().includes(q);
    return catOk && qOk;
  });
}

function renderProducts() {
  const list = filteredProducts();
  const grid = $('#productGrid');
  if (!list.length) {
    grid.innerHTML = `<div class="sf-empty" style="grid-column:1/-1;">${esc(t('catalog.empty'))}</div>`;
    return;
  }
  grid.innerHTML = list.map((p, i) => `
    <article class="sf-card">
      <div class="sf-card-media">${productSvg(p.category, i)}</div>
      <div class="sf-card-body">
        <div class="sf-card-meta">
          <span>${esc(p.category || 'House')}</span>
          <span aria-hidden="true">·</span>
          <span>${esc(p.status === 'low_stock' ? 'Low stock' : (p.status === 'out_of_stock' ? 'Sold out' : 'Ready'))}</span>
        </div>
        <h3 class="sf-card-title">${esc(p.name)}</h3>
        <div class="sf-card-foot">
          <span class="sf-price">${esc(fmtPrice(p.price))}</span>
          <button type="button" class="sf-btn sf-btn-primary sf-add-btn" data-add-id="${esc(p.id)}" ${p.status === 'out_of_stock' ? 'disabled' : ''}>
            ${esc(t('action.addToCart'))}
          </button>
        </div>
      </div>
    </article>
  `).join('');
  grid.querySelectorAll('[data-add-id]').forEach((btn) => {
    btn.addEventListener('click', () => addToCart(btn.dataset.addId));
  });
}

function addToCart(productId) {
  const prod = state.products.find((p) => String(p.id) === String(productId));
  if (!prod) return;
  const hit = state.cart.find((c) => c.id === prod.id);
  if (hit) hit.qty += 1;
  else state.cart.push({ id: prod.id, name: prod.name, price: Number(prod.price || 0), qty: 1 });
  updateCartUi();
  showToast(t('toast.added'));
}

function updateCartUi() {
  const count = state.cart.reduce((s, c) => s + c.qty, 0);
  const total = state.cart.reduce((s, c) => s + c.price * c.qty, 0);
  $('#cartCount').textContent = `(${count})`;
  $('#cartTotal').textContent = fmtPrice(total);
  const body = $('#cartItems');
  if (!state.cart.length) {
    body.innerHTML = `<div class="sf-empty">${esc(t('cart.empty'))}</div>`;
    $('#submitOrderBtn').disabled = true;
    return;
  }
  $('#submitOrderBtn').disabled = false;
  body.innerHTML = state.cart.map((c) => `
    <div class="sf-cart-row">
      <div style="min-width:0;">
        <div style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(c.name)}</div>
        <div style="font-size:0.84rem;color:var(--text-muted);font-variant-numeric:tabular-nums;">${esc(fmtPrice(c.price * c.qty))}</div>
      </div>
      <div class="sf-qty">
        <button type="button" data-qty="-1" data-cid="${esc(c.id)}" aria-label="Decrease">−</button>
        <span>${c.qty}</span>
        <button type="button" data-qty="1" data-cid="${esc(c.id)}" aria-label="Increase">+</button>
      </div>
    </div>
  `).join('');
  body.querySelectorAll('[data-qty]').forEach((b) => {
    b.addEventListener('click', () => {
      const idx = state.cart.findIndex((x) => x.id === b.dataset.cid);
      if (idx === -1) return;
      state.cart[idx].qty += Number(b.dataset.qty);
      if (state.cart[idx].qty <= 0) state.cart.splice(idx, 1);
      updateCartUi();
    });
  });
}

function renderManage() {
  const el = $('#manageContainer');
  if (!state.products.length) {
    el.innerHTML = `<div class="sf-empty">${esc(t('catalog.empty'))}</div>`;
    return;
  }
  el.innerHTML = `<table class="sf-table"><thead><tr><th>Name</th><th>Category</th><th class="sf-num">Price</th><th class="sf-num">Stock</th><th>Status</th><th></th></tr></thead><tbody>
    ${state.products.map((p) => `<tr>
      <td style="font-weight:600;">${esc(p.name)}</td>
      <td>${esc(p.category || '—')}</td>
      <td class="sf-num">${esc(fmtPrice(p.price))}</td>
      <td class="sf-num">${esc(p.stock ?? 0)}</td>
      <td>${esc(p.status || 'in_stock')}</td>
      <td style="white-space:nowrap;text-align:right;">
        <button type="button" class="sf-btn sf-btn-ghost" data-edit="${esc(p.id)}">${esc(t('action.edit'))}</button>
        <button type="button" class="sf-btn sf-btn-danger" data-del="${esc(p.id)}">${esc(t('action.delete'))}</button>
      </td>
    </tr>`).join('')}
  </tbody></table>`;
  el.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openProductModal(state.products.find((p) => p.id === b.dataset.edit))));
  el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => deleteProduct(b.dataset.del)));
}

function renderOrders() {
  const el = $('#ordersContainer');
  if (!state.orders.length) {
    el.innerHTML = `<div class="sf-empty">${esc(t('orders.empty'))}</div>`;
    return;
  }
  el.innerHTML = `<table class="sf-table"><thead><tr><th>Customer</th><th>Phone</th><th>Items</th><th class="sf-num">Total</th><th>Status</th></tr></thead><tbody>
    ${state.orders.map((o) => `<tr>
      <td style="font-weight:600;">${esc(o.customer_name || o.name || 'Guest')}</td>
      <td>${esc(o.phone || '—')}</td>
      <td>${esc(o.items_summary || '—')}</td>
      <td class="sf-num">${esc(fmtPrice(o.total || 0))}</td>
      <td>${esc(o.status || 'new')}</td>
    </tr>`).join('')}
  </tbody></table>`;
}

function openProductModal(item = null) {
  $('#productModalTitle').textContent = item ? 'Edit item' : 'Add item';
  $('#prodId').value = item?.id || '';
  $('#prodName').value = item?.name || '';
  $('#prodSku').value = item?.sku || `ITEM-${Date.now().toString(36).slice(-4).toUpperCase()}`;
  $('#prodCategory').value = item?.category || '';
  $('#prodPrice').value = item?.price ?? '';
  $('#prodStock').value = item?.stock ?? 10;
  $('#prodStatus').value = item?.status || 'in_stock';
  $('#prodError').hidden = true;
  $('#productModalBackdrop').hidden = false;
}

async function api(url, opts = {}) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `HTTP ${res.status}`);
  return data;
}

async function loadProducts() {
  const data = await api('/api/items?pageSize=100');
  state.products = data.items || [];
  renderFilters();
  renderProducts();
  if (state.view === 'manage') renderManage();
}

async function loadOrders() {
  try {
    const data = await api('/api/orders?pageSize=50');
    state.orders = data.items || [];
  } catch { state.orders = []; }
  renderOrders();
}

async function deleteProduct(id) {
  await api(`/api/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
  await loadProducts();
}

async function init() {
  try {
    const meta = await api('/api/meta');
    const name = meta.appName || document.title;
    $('#brandTitle').textContent = name;
    $('#heroHeading').textContent = name;
    $('#footerBrand').textContent = name;
    state.lang = meta.defaultLang === 'vi' ? 'vi' : (navigator.language?.startsWith('vi') ? 'vi' : 'en');
  } catch { /* defaults */ }
  const savedTheme = localStorage.getItem('sf_theme');
  if (savedTheme === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  $('#heroArt').innerHTML = productSvg('Signature', 0);
  applyTranslations();
  updateCartUi();
  await loadProducts();

  document.querySelectorAll('[data-view], [data-view-link]').forEach((el) => {
    el.addEventListener('click', () => setView(el.dataset.view || el.dataset.viewLink));
  });
  $('#searchInput').addEventListener('input', (e) => { state.query = e.target.value; renderProducts(); });
  $('#openCartBtn').addEventListener('click', () => { $('#cartBackdrop').hidden = false; });
  $('#closeCartBtn').addEventListener('click', () => { $('#cartBackdrop').hidden = true; });
  $('#cartBackdrop').addEventListener('click', (e) => { if (e.target.id === 'cartBackdrop') $('#cartBackdrop').hidden = true; });
  $('#heroAddProductBtn').addEventListener('click', () => openProductModal(null));
  $('#openCreateProductBtn').addEventListener('click', () => openProductModal(null));
  $('#closeProductModalBtn').addEventListener('click', () => { $('#productModalBackdrop').hidden = true; });
  $('#cancelProductModalBtn').addEventListener('click', () => { $('#productModalBackdrop').hidden = true; });
  $('#refreshOrdersBtn').addEventListener('click', loadOrders);
  $('#langSelect').addEventListener('change', (e) => { state.lang = e.target.value; applyTranslations(); renderFilters(); renderProducts(); updateCartUi(); });
  $('#themeToggleBtn').addEventListener('click', () => {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    document.documentElement.setAttribute('data-theme', dark ? 'light' : 'dark');
    localStorage.setItem('sf_theme', dark ? 'light' : 'dark');
  });

  $('#productForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('#prodId').value;
    const payload = {
      name: $('#prodName').value.trim(),
      sku: $('#prodSku').value.trim(),
      category: $('#prodCategory').value.trim() || 'Signature',
      price: Number($('#prodPrice').value),
      stock: Number($('#prodStock').value || 0),
      status: $('#prodStatus').value,
    };
    try {
      await api(id ? `/api/items/${encodeURIComponent(id)}` : '/api/items', { method: id ? 'PUT' : 'POST', body: JSON.stringify(payload) });
      $('#productModalBackdrop').hidden = true;
      await loadProducts();
    } catch (err) {
      $('#prodError').textContent = err.message;
      $('#prodError').hidden = false;
    }
  });

  $('#checkoutForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.cart.length) return;
    const total = state.cart.reduce((s, c) => s + c.price * c.qty, 0);
    const summary = state.cart.map((c) => `${c.qty}x ${c.name}`).join(', ');
    try {
      $('#checkoutError').hidden = true;
      await api('/api/orders', {
        method: 'POST',
        body: JSON.stringify({
          customer_name: $('#custName').value.trim(),
          phone: $('#custPhone').value.trim(),
          address: $('#custAddress').value.trim(),
          items_summary: summary,
          total,
          status: 'new',
        }),
      });
      state.cart = [];
      updateCartUi();
      $('#cartBackdrop').hidden = true;
      $('#checkoutForm').reset();
      showToast(t('toast.ordered'));
      setView('orders');
    } catch (err) {
      $('#checkoutError').textContent = err.message;
      $('#checkoutError').hidden = false;
    }
  });
}

init();
