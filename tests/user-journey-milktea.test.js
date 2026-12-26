import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

import { runUserJourney } from '../src/qa/user-journey.js';
import { evaluateCompletionGate, createTaskEvidenceRecord } from '../src/qa/evidence.js';
import { closeAllBrowserSessions } from '../src/qa/browser/session.js';
import { closeSharedBrowser } from '../src/qa/browser/engine.js';

export async function createMilkTeaFixture(dir) {
  await fs.mkdir(path.join(dir, 'public', 'images'), { recursive: true });
  await fs.mkdir(path.join(dir, 'data'), { recursive: true });

  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({
    name: 'milktea-journey-fixture',
    version: '1.0.0',
    type: 'module',
    scripts: { start: 'node server.js' },
  }, null, 2));

  const svg = (color, label) => `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 120 120"><rect width="120" height="120" rx="16" fill="${color}"/><text x="60" y="66" text-anchor="middle" font-size="14" fill="#fff" font-family="sans-serif">${label}</text></svg>`;
  await fs.writeFile(path.join(dir, 'public', 'images', 'brown-sugar.svg'), svg('#7c4a21', 'Boba'));
  await fs.writeFile(path.join(dir, 'public', 'images', 'matcha.svg'), svg('#3d7a4a', 'Matcha'));
  await fs.writeFile(path.join(dir, 'public', 'images', 'peach.svg'), svg('#d96b43', 'Peach'));

  await fs.writeFile(path.join(dir, 'public', 'index.html'), `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>CloudCup MilkTea</title>
  <style>
    body { font-family: sans-serif; margin: 20px; background: #faf8f5; color: #222; }
    .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; }
    .menu-card { border: 1px solid #ddd; border-radius: 10px; padding: 12px; background: #fff; }
    .menu-card img { width: 80px; height: 80px; display: block; }
    .row { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
  </style>
</head>
<body>
  <h1 id="shop-title">CloudCup MilkTea</h1>
  <div class="row">
    <input id="search" placeholder="Search drinks..." />
    <select id="category">
      <option value="">All Categories</option>
      <option value="milktea">Milk Tea</option>
      <option value="matcha">Matcha</option>
      <option value="fruit">Fruit Tea</option>
    </select>
    <select id="sort">
      <option value="name">Name</option>
      <option value="price_asc">Price Low</option>
      <option value="price_desc">Price High</option>
    </select>
  </div>
  <section id="menu-grid" class="grid"></section>

  <h2>Cart</h2>
  <div id="cart"></div>
  <p>Total: $<span id="cart-total">0.00</span></p>

  <form id="checkout-form">
    <input id="customer-name" placeholder="Your name" required />
    <input id="customer-note" placeholder="Sugar/Ice note" />
    <button id="place-order-btn" type="submit">Submit Order</button>
  </form>
  <div id="order-status"></div>

  <h2>Recent Orders</h2>
  <ul id="recent-orders"></ul>

  <h2>Admin</h2>
  <form id="admin-login-form">
    <input id="admin-user" placeholder="Admin user" />
    <input id="admin-pass" type="password" placeholder="Admin password" />
    <button id="admin-login-btn" type="submit">Sign In</button>
  </form>
  <div id="admin-status"></div>
  <ul id="admin-orders"></ul>

  <script>
    const cart = new Map();
    let lastMenu = [];

    async function loadMenu() {
      const params = new URLSearchParams();
      const q = document.getElementById('search').value.trim();
      const cat = document.getElementById('category').value;
      const sort = document.getElementById('sort').value;
      if (q) params.set('q', q);
      if (cat) params.set('category', cat);
      if (sort) params.set('sort', sort);
      const res = await fetch('/api/menu?' + params.toString());
      const data = await res.json();
      lastMenu = data.items || [];
      const grid = document.getElementById('menu-grid');
      grid.innerHTML = lastMenu.map((item) => \`
        <article class="menu-card" data-id="\${item.id}">
          <img src="\${item.image}" alt="\${item.name}" />
          <h3>\${item.name}</h3>
          <p>\${item.description}</p>
          <p>$\${Number(item.price).toFixed(2)}</p>
          <button type="button" class="add-to-cart" data-id="\${item.id}">Add to Cart</button>
        </article>
      \`).join('');
      grid.querySelectorAll('.add-to-cart').forEach((btn) => {
        btn.addEventListener('click', () => {
          const id = Number(btn.dataset.id);
          const item = lastMenu.find((x) => x.id === id);
          if (!item) return;
          const prev = cart.get(id) || { ...item, qty: 0 };
          prev.qty += 1;
          cart.set(id, prev);
          renderCart();
        });
      });
    }

    function renderCart() {
      const el = document.getElementById('cart');
      const items = [...cart.values()];
      let total = 0;
      el.innerHTML = items.map((it) => {
        total += it.price * it.qty;
        return \`<div class="cart-row" data-id="\${it.id}">
          <span>\${it.name}</span>
          <button type="button" class="qty-dec" data-id="\${it.id}">-</button>
          <span class="qty-val">\${it.qty}</span>
          <button type="button" class="qty-inc" data-id="\${it.id}">+</button>
        </div>\`;
      }).join('') || '<p>Cart is empty</p>';
      document.getElementById('cart-total').textContent = total.toFixed(2);
      el.querySelectorAll('.qty-inc').forEach((b) => b.addEventListener('click', () => {
        const it = cart.get(Number(b.dataset.id));
        if (it) { it.qty += 1; renderCart(); }
      }));
      el.querySelectorAll('.qty-dec').forEach((b) => b.addEventListener('click', () => {
        const it = cart.get(Number(b.dataset.id));
        if (it) { it.qty -= 1; if (it.qty <= 0) cart.delete(it.id); renderCart(); }
      }));
    }

    async function loadOrders() {
      const res = await fetch('/api/orders');
      const data = await res.json();
      const ul = document.getElementById('recent-orders');
      ul.innerHTML = (data.orders || []).map((o) => \`<li class="order-item">#\${o.id} \${o.customer_name} ($\${Number(o.total).toFixed(2)})</li>\`).join('');
    }

    async function loadAdminOrders() {
      const res = await fetch('/api/admin/orders');
      if (!res.ok) return;
      const data = await res.json();
      document.getElementById('admin-orders').innerHTML = (data.orders || [])
        .map((o) => \`<li class="admin-order">#\${o.id} \${o.customer_name} - \${o.note || ''}</li>\`).join('');
    }

    document.getElementById('search').addEventListener('input', loadMenu);
    document.getElementById('category').addEventListener('change', loadMenu);
    document.getElementById('sort').addEventListener('change', loadMenu);

    document.getElementById('checkout-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const customerName = document.getElementById('customer-name').value.trim();
      const note = document.getElementById('customer-note').value.trim();
      const items = [...cart.values()].map((i) => ({ id: i.id, name: i.name, qty: i.qty, price: i.price }));
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ customerName, note, items }),
      });
      const data = await res.json();
      document.getElementById('order-status').textContent = res.ok ? \`Order confirmed #\${data.id}\` : \`Order error: \${data.error}\`;
      if (res.ok) {
        cart.clear();
        renderCart();
        await loadOrders();
      }
    });

    document.getElementById('admin-login-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const username = document.getElementById('admin-user').value.trim();
      const password = document.getElementById('admin-pass').value;
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      document.getElementById('admin-status').textContent = res.ok ? 'Admin signed in' : 'Invalid credentials';
      if (res.ok) await loadAdminOrders();
    });

    loadMenu();
    renderCart();
    loadOrders();
  </script>
</body>
</html>`);

  await fs.writeFile(path.join(dir, 'server.js'), `import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const ROOT = process.cwd();
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
await fs.mkdir(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'milktea.db'));
db.exec(\`
  CREATE TABLE IF NOT EXISTS menu_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    price REAL NOT NULL,
    description TEXT NOT NULL,
    image TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_name TEXT NOT NULL,
    note TEXT DEFAULT '',
    items_json TEXT NOT NULL,
    total REAL NOT NULL,
    created_at TEXT NOT NULL
  );
\`);

const seed = [
  ['brown-sugar', 'Brown Sugar Boba', 'milktea', 5.5, 'Caramelized brown sugar pearls with fresh milk', '/images/brown-sugar.svg'],
  ['matcha', 'Uji Matcha Latte', 'matcha', 6.0, 'Ceremonial Kyoto matcha layered over oat milk', '/images/matcha.svg'],
  ['peach', 'Jasmine Peach Tea', 'fruit', 4.5, 'Cold-brew jasmine tea with ripe peach slices', '/images/peach.svg'],
];
const upsert = db.prepare('INSERT OR IGNORE INTO menu_items (slug, name, category, price, description, image) VALUES (?, ?, ?, ?, ?, ?)');
for (const row of seed) upsert.run(...row);

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASS = process.env.ADMIN_PASS || '';
const sessions = new Set();

function safeEq(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { resolve({}); }
    });
  });
}

function getCookie(req, key) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const [k, v] = part.trim().split('=');
    if (k === key) return v || '';
  }
  return '';
}

function sendJson(res, status, obj, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && url.pathname === '/health') return sendJson(res, 200, { ok: true });

  if (req.method === 'GET' && url.pathname === '/') {
    const html = await fs.readFile(path.join(ROOT, 'public', 'index.html'), 'utf8');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  if (req.method === 'GET' && url.pathname.startsWith('/images/')) {
    const safe = path.basename(url.pathname);
    try {
      const svg = await fs.readFile(path.join(ROOT, 'public', 'images', safe));
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      res.end(svg);
    } catch {
      res.writeHead(404);
      res.end('Not found');
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/menu') {
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const cat = (url.searchParams.get('category') || '').trim();
    const sort = url.searchParams.get('sort') || 'name';
    let items = db.prepare('SELECT * FROM menu_items').all();
    if (q) items = items.filter((i) => i.name.toLowerCase().includes(q) || i.description.toLowerCase().includes(q));
    if (cat) items = items.filter((i) => i.category === cat);
    if (sort === 'price_asc') items.sort((a, b) => a.price - b.price);
    else if (sort === 'price_desc') items.sort((a, b) => b.price - a.price);
    else items.sort((a, b) => a.name.localeCompare(b.name));
    return sendJson(res, 200, { items });
  }

  if (req.method === 'GET' && url.pathname === '/api/orders') {
    const orders = db.prepare('SELECT id, customer_name, note, total, created_at FROM orders ORDER BY id DESC').all();
    return sendJson(res, 200, { orders });
  }

  if (req.method === 'POST' && url.pathname === '/api/orders') {
    const body = await readBody(req);
    const name = String(body.customerName || '').trim();
    const note = String(body.note || '').trim();
    const items = Array.isArray(body.items) ? body.items : [];
    if (!name || !items.length) return sendJson(res, 400, { error: 'Missing customerName or items' });
    const total = items.reduce((s, i) => s + Number(i.price || 0) * Math.max(1, Number(i.qty || 1)), 0);
    if (process.env.BROKEN_PERSIST === '1') {
      // Intentional defect for negative QA verification: HTTP 200 without DB INSERT
      return sendJson(res, 200, { ok: true, id: 999, total, persisted: false });
    }
    const info = db.prepare('INSERT INTO orders (customer_name, note, items_json, total, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, note, JSON.stringify(items), total, new Date().toISOString());
    return sendJson(res, 201, { ok: true, id: Number(info.lastInsertRowid), total });
  }

  if (req.method === 'POST' && url.pathname === '/api/admin/login') {
    const body = await readBody(req);
    if (!safeEq(body.username, ADMIN_USER) || !safeEq(body.password, ADMIN_PASS)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }
    const token = crypto.randomBytes(16).toString('hex');
    sessions.add(token);
    return sendJson(res, 200, { ok: true }, { 'set-cookie': \`milktea_sid=\${token}; HttpOnly; Path=/; SameSite=Lax\` });
  }

  if (req.method === 'GET' && url.pathname === '/api/admin/orders') {
    const sid = getCookie(req, 'milktea_sid');
    if (!sid || !sessions.has(sid)) return sendJson(res, 401, { error: 'Unauthorized' });
    const orders = db.prepare('SELECT id, customer_name, note, total, created_at FROM orders ORDER BY id DESC').all();
    return sendJson(res, 200, { orders });
  }

  res.writeHead(404);
  res.end('Not found');
});

const port = Number(process.env.PORT || 0);
server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  console.log('LISTENING:' + addr.port);
});
`);
}

export async function startFixtureServer(dir, extraEnv = {}) {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: dir,
    env: { ...process.env, PORT: '0', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error(`Server start timeout: ${stderr}`)), 10_000);
    child.stdout.on('data', (chunk) => {
      const m = String(chunk).match(/LISTENING:(\d+)/);
      if (m) { clearTimeout(timer); resolve(Number(m[1])); }
    });
    child.stderr.on('data', (c) => { stderr += String(c); });
    child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Server exited ${code}: ${stderr}`)); });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    async stop() {
      if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((r) => child.once('exit', r));
      }
    },
  };
}

test.after(async () => {
  await closeAllBrowserSessions('milktea-after').catch(() => {});
  await closeSharedBrowser().catch(() => {});
});

test('MilkTea 13-step full-stack user journey passes UI/API/DB/Journey layers and completion gate', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'milktea-ok-'));
  const evDir = await fs.mkdtemp(path.join(os.tmpdir(), 'milktea-ev-'));
  const adminPass = crypto.randomBytes(8).toString('hex');
  await createMilkTeaFixture(dir);
  const srv = await startFixtureServer(dir, { ADMIN_USER: 'owner', ADMIN_PASS: adminPass });

  try {
    const res = await runUserJourney({
      name: 'milktea-e2e',
      baseUrl: srv.url,
      sourceDir: dir,
      evidenceDir: evDir,
      steps: [
        { id: '1_open', layer: 'ui', criterionId: 'open_app', tool: 'browser_navigate', args: { url: '/' }, assert: [{ type: 'title_contains', value: 'CloudCup MilkTea' }] },
        { id: '2_view_menu', layer: 'ui', criterionId: 'view_menu', tool: 'browser_assert', args: { assertions: [{ type: 'selector_count_gte', selector: '.menu-card', count: 3 }, { type: 'img_loaded', selector: '.menu-card img', count: 3 }] } },
        { id: '3_search', layer: 'ui', criterionId: 'search_filter', tool: 'browser_fill', args: { selector: '#search', value: 'Matcha' }, assert: [{ type: 'text_contains', value: 'Uji Matcha Latte' }] },
        { id: '4_filter', layer: 'ui', criterionId: 'search_filter', tool: 'browser_select', args: { selector: '#category', value: 'matcha' }, assert: [{ type: 'selector_count_eq', selector: '.menu-card', count: 1 }] },
        { id: '5_add_cart', layer: 'ui', criterionId: 'cart_ops', tool: 'browser_click', args: { selector: '.add-to-cart' }, assert: [{ type: 'text_contains', value: '6.00' }] },
        { id: '6_change_qty', layer: 'ui', criterionId: 'cart_ops', tool: 'browser_click', args: { selector: '.qty-inc' }, assert: [{ type: 'text_contains', value: '12.00' }] },
        { id: '7_fill_checkout', layer: 'ui', criterionId: 'checkout', tool: 'browser_fill', args: { selector: '#customer-name', value: 'Linh Nguyen' } },
        { id: '7b_fill_note', layer: 'ui', criterionId: 'checkout', tool: 'browser_fill', args: { selector: '#customer-note', value: 'Less ice' } },
        { id: '7c_submit_order', layer: 'ui', criterionId: 'checkout', tool: 'browser_submit', args: { selector: '#checkout-form', allowDestructive: true, waitMs: 200 }, assert: [{ type: 'text_contains', value: 'Order confirmed' }] },
        { id: '8_api_orders', layer: 'api', criterionId: 'order_persist', method: 'GET', path: '/api/orders', expectStatus: 200, expectJson: (j) => Array.isArray(j?.orders) && j.orders.some((o) => o.customer_name === 'Linh Nguyen' && Number(o.total) === 12) },
        { id: '9_db_orders', layer: 'database', criterionId: 'order_persist', table: 'orders', minRows: 1, expectContains: 'Linh Nguyen' },
        { id: '10_reload_persist', layer: 'ui', criterionId: 'reload_persist', tool: 'browser_navigate', args: { reload: true, waitUntil: 'networkidle' }, assert: [{ type: 'text_contains', value: 'Linh Nguyen' }] },
        { id: '11a_admin_unauth', layer: 'api', criterionId: 'admin_rbac', method: 'GET', path: '/api/admin/orders', expectStatus: 401 },
        { id: '11b_admin_user', layer: 'ui', criterionId: 'admin_rbac', tool: 'browser_fill', args: { selector: '#admin-user', value: 'owner' } },
        { id: '11c_admin_pass', layer: 'ui', criterionId: 'admin_rbac', tool: 'browser_fill', args: { selector: '#admin-pass', value: adminPass } },
        { id: '11d_admin_login', layer: 'ui', criterionId: 'admin_rbac', tool: 'browser_submit', args: { selector: '#admin-login-form', waitMs: 200 } },
        { id: '12_admin_verify', layer: 'ui', criterionId: 'admin_rbac', tool: 'browser_assert', args: { assertions: [{ type: 'text_contains', value: 'Admin signed in' }, { type: 'selector_count_gte', selector: '.admin-order', count: 1 }, { type: 'no_page_errors' }] } },
        { id: '13_journey', layer: 'journey', criterionId: 'full_journey' },
      ],
    });

    assert.equal(res.ok, true, JSON.stringify(res.steps.filter((s) => s.verdict !== 'PASS'), null, 2));
    assert.equal(res.layerSummary.ui.status, 'PASS');
    assert.equal(res.layerSummary.api.status, 'PASS');
    assert.equal(res.layerSummary.database.status, 'PASS');
    assert.equal(res.layerSummary.journey.status, 'PASS');

    const record = createTaskEvidenceRecord({
      mode: 'CREATE',
      originalRequest: 'MilkTea full-stack app',
      journeyResult: res,
      acceptanceCriteria: [
        { id: 'view_menu', text: 'Menu displays with loaded images', layers: ['browser'] },
        { id: 'order_persist', text: 'Order saved to API and SQLite DB', layers: ['api', 'database'] },
        { id: 'admin_rbac', text: 'Admin login gates orders list', layers: ['api', 'browser'] },
        { id: 'full_journey', text: 'Complete end-to-end journey', layers: ['journey'] },
      ],
    });
    const gate = evaluateCompletionGate({ record });
    assert.equal(gate.passed, true, JSON.stringify(gate.blockingReasons));
  } finally {
    await srv.stop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(evDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('MilkTea negative test: HTTP 200 without DB insert fails database & journey layers and completion gate', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'milktea-bad-'));
  const adminPass = crypto.randomBytes(8).toString('hex');
  await createMilkTeaFixture(dir);
  const srv = await startFixtureServer(dir, { ADMIN_USER: 'owner', ADMIN_PASS: adminPass, BROKEN_PERSIST: '1' });

  try {
    const res = await runUserJourney({
      name: 'milktea-broken-persist',
      baseUrl: srv.url,
      sourceDir: dir,
      stopOnCriticalFailure: false,
      steps: [
        {
          id: 'post_order',
          layer: 'api',
          criterionId: 'order_persist',
          method: 'POST',
          path: '/api/orders',
          body: { customerName: 'Ghost Order', items: [{ id: 1, name: 'Boba', qty: 1, price: 5.5 }] },
          expectStatus: 200,
        },
        {
          id: 'check_db',
          layer: 'database',
          criterionId: 'order_persist',
          table: 'orders',
          minRows: 1,
          expectContains: 'Ghost Order',
        },
        { id: 'journey', layer: 'journey', criterionId: 'order_persist' },
      ],
    });

    assert.equal(res.layerSummary.api.status, 'PASS');
    assert.equal(res.layerSummary.database.status, 'FAIL');
    assert.equal(res.layerSummary.journey.status, 'FAIL');
    assert.equal(res.ok, false);

    const gate = evaluateCompletionGate({
      acceptanceCriteria: [{ id: 'order_persist', text: 'Order saved to DB', layers: ['api', 'database', 'journey'] }],
      checks: res.checks,
    });
    assert.equal(gate.passed, false);
    assert.equal(gate.status, 'FAIL');
  } finally {
    await srv.stop();
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});
