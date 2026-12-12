/**
 * Anti-demo product acceptance: template shells must not PASS as finished products.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  evaluateProductDepth,
  detectDemoShellSignals,
  distinctiveDomainTerms,
  domainTermsFromIdea,
} from '../src/jobs/product-checklist.js';

async function writeTree(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body);
  }
}

test('distinctiveDomainTerms drops generic shop vocabulary', () => {
  const terms = distinctiveDomainTerms('Create a milk-tea shop app with menu and cart');
  assert.ok(terms.includes('milk') || terms.includes('tea') || terms.some((t) => t.includes('milk')));
  assert.ok(!terms.includes('menu'));
  assert.ok(!terms.includes('cart'));
  assert.ok(!terms.includes('shop'));
});

test('detectDemoShellSignals flags in-memory boba template', () => {
  const server = `
const menu = [
  { id: '1', name: 'Pearl Milk Tea', price: 4.50 },
  { id: '2', name: 'Taro Milk Tea', price: 5.00 },
];
const cart = [];
const items = [];
`;
  const r = detectDemoShellSignals({
    server,
    html: '<button>Add</button>',
    pkgJson: JSON.stringify({ name: 'std-ecommerce-marketplace' }),
    meta: { originalTemplateUntouched: true, templateId: 'std-ecommerce-marketplace' },
    idea: 'Create a milk-tea shop app with menu and cart',
  });
  assert.ok(r.issues.includes('template_untouched'));
  assert.ok(r.issues.includes('data_in_memory_only'));
  assert.ok(r.issues.includes('demo_hardcoded_menu'));
  assert.ok(r.issues.includes('template_package_name'));
});

test('evaluateProductDepth rejects untouched ecommerce template shell', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-demo-'));
  await writeTree(dir, {
    'package.json': JSON.stringify({
      name: 'std-ecommerce-marketplace',
      version: '1.0.0',
      type: 'module',
      scripts: { start: 'node src/server.js' },
    }, null, 2),
    'Dockerfile': 'FROM node:22-alpine\nCMD ["npm","start"]\n',
    'docker-compose.yml': 'services:\n  app:\n    image: x\n',
    'config_options.yml': 'title: Shop\nfields: []\n',
    '.builder-template.json': JSON.stringify({
      templateId: 'std-ecommerce-marketplace',
      originalTemplateUntouched: true,
      idea: 'Create a milk-tea shop app with menu and cart',
    }),
    'src/server.js': `import http from 'node:http';
const menu = [
  { id: '1', name: 'Pearl Milk Tea', price: 4.50 },
  { id: '2', name: 'Taro Milk Tea', price: 5.00 },
  { id: '3', name: 'Matcha Latte', price: 5.50 }
];
const cart = [];
const items = [];
const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (url.pathname === '/api/menu') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ menu }));
  }
  if (url.pathname === '/api/products' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ items }));
  }
  res.writeHead(404); res.end();
});
server.listen(process.env.PORT || 8080, '0.0.0.0');
`,
    'public/index.html': `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Shop Starter</title>
<style>
body{font-family:system-ui;margin:0;padding:1rem}
@media (max-width:640px){body{padding:.5rem}}
button{min-height:44px;min-width:44px}
label{display:block}
</style></head><body>
<header><h1>Shop Starter</h1></header>
<form id="mainForm" aria-label="Add product">
<label>Name <input name="name" required></label>
<label>Price <input name="price" required></label>
<button type="submit">Save</button>
</form>
<ul id="list"></ul>
<button type="button">🛒</button>
<script>
fetch('/api/menu').then(r=>r.json()).then(()=>{});
</script>
</body></html>
`,
  });

  const depth = await evaluateProductDepth(dir, {
    name: 'BobaCart',
    idea: 'Create a milk-tea shop app with menu and cart',
  });

  assert.equal(depth.ok, false, `expected fail, got score=${depth.score} issues=${depth.issues.join(',')}`);
  assert.ok(
    depth.issues.includes('template_untouched')
    || depth.issues.includes('demo_hardcoded_menu')
    || depth.issues.includes('data_in_memory_only')
    || depth.issues.includes('domain_not_customized')
    || depth.issues.includes('commerce_no_persistence'),
    `missing anti-demo issue: ${depth.issues.join(',')}`,
  );
  assert.equal(depth.tier, 'TEMPLATE_BASELINE_ONLY');
});

test('evaluateProductDepth accepts a customized persistent shop', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'anti-demo-ok-'));
  await writeTree(dir, {
    'package.json': JSON.stringify({ name: 'boba-cart-pro', version: '1.0.0', type: 'module' }),
    'Dockerfile': 'FROM node:22-alpine\nCMD ["node","src/server.js"]\n',
    'docker-compose.yml': 'services:\n  app:\n    image: x\n',
    'config_options.yml': 'title: Boba\nfields: []\n',
    '.builder-template.json': JSON.stringify({
      templateId: 'std-ecommerce-marketplace',
      originalTemplateUntouched: false,
      customizedAt: new Date().toISOString(),
    }),
    'src/server.js': `
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
const DATA = path.join(process.cwd(), 'data', 'orders.json');
async function load() {
  try { return JSON.parse(await fs.readFile(DATA, 'utf8')); } catch { return { menu: [], orders: [] }; }
}
async function save(db) {
  await fs.mkdir(path.dirname(DATA), { recursive: true });
  await fs.writeFile(DATA, JSON.stringify(db, null, 2));
}
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://x');
  const db = await load();
  if (url.pathname === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (url.pathname === '/api/menu' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ menu: db.menu }));
  }
  if (url.pathname === '/api/orders' && req.method === 'POST') {
    const chunks = []; for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    db.orders.push({ id: String(Date.now()), ...body, status: 'new' });
    await save(db);
    res.writeHead(201, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  res.writeHead(404); res.end();
});
server.listen(process.env.PORT || 8080, '0.0.0.0');
`,
    'public/index.html': `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Boba Cart — Milk Tea</title>
<style>
:root{--bg:#0f172a;--fg:#e2e8f0}
body{font-family:system-ui;margin:0;background:var(--bg);color:var(--fg)}
.wrap{max-width:960px;margin:0 auto;padding:1rem}
@media (max-width:640px){.wrap{padding:.75rem}}
button,.btn{min-height:44px;min-width:44px;padding:.6rem 1rem}
label{display:block;margin:.4rem 0}
</style></head><body><div class="wrap">
<header><h1>Boba Cart Milk Tea Shop</h1><p>Menu, cart and orders for milk-tea customers</p></header>
<nav aria-label="Main"><a href="#menu">Menu</a> <a href="#orders">Orders</a></nav>
<section id="menu" aria-label="Milk tea menu"></section>
<form id="orderForm" aria-label="Place order">
<label>Drink <input name="drink" required placeholder="Pearl milk tea"></label>
<label>Size <select name="size"><option>M</option><option>L</option></select></label>
<button type="submit">Place order</button>
</form>
<section id="orders" aria-label="Orders list"></section>
<script>
async function refresh(){
  const r = await fetch('/api/menu');
  const j = await r.json();
  document.getElementById('menu').textContent = JSON.stringify(j.menu||[]);
}
document.getElementById('orderForm').addEventListener('submit', async (e)=>{
  e.preventDefault();
  const body = Object.fromEntries(new FormData(e.target).entries());
  await fetch('/api/orders', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
  e.target.reset();
});
refresh();
</script></div></body></html>
`,
  });

  const depth = await evaluateProductDepth(dir, {
    name: 'Boba Cart',
    idea: 'Create a milk-tea shop app with menu and cart',
  });
  assert.equal(depth.ok, true, `expected pass, got score=${depth.score} issues=${depth.issues.join(',')}`);
  assert.notEqual(depth.tier, 'TEMPLATE_BASELINE_ONLY');
});
