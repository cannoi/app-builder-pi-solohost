import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  detectInMemoryBackend,
  detectWeakOrderTotal,
  analyzeBackendFoundation,
  syncAppBranding,
  stampTemplateCustomized,
} from '../src/quality/backend-foundation.js';
import { evaluateProductDepth } from '../src/jobs/product-checklist.js';
import { runIndependentProductQa } from '../src/quality/independent-qa.js';

const BOB_SERVER = `
import http from 'node:http';
let items = [{ id: '1', name: 'Classic Pearl Milk Tea', price: '5.50' }];
let orders = [];
let finances = [{ id: '1', amount: '10' }];
const server = http.createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  if (pathname === '/health') return res.end(JSON.stringify({ ok: true }));
  if (pathname === '/api/products' && req.method === 'GET') return res.end(JSON.stringify({ products: items }));
  if (pathname === '/api/orders' && req.method === 'POST') {
    let body = '';
    for await (const c of req) body += c;
    const data = JSON.parse(body || '{}');
    const order = { id: String(Date.now()), items: data.items || [], total: data.total || '0.00', customer: data.customer || 'Guest' };
    orders.unshift(order);
    res.writeHead(201, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, order }));
  }
  res.end('ok');
});
server.listen(Number(process.env.PORT||8080), '127.0.0.1');
`;

test('detectInMemoryBackend flags let items/orders arrays', () => {
  const r = detectInMemoryBackend(BOB_SERVER);
  assert.equal(r.inMemoryOnly, true);
});

test('detectWeakOrderTotal flags body.total only', () => {
  const r = detectWeakOrderTotal(BOB_SERVER);
  assert.equal(r.weak, true);
  assert.equal(r.reason, 'order_total_trusts_client');
});

test('bobabliss-like depth fails memory + order total', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bob-qa-'));
  await fs.mkdir(path.join(dir, 'src'));
  await fs.mkdir(path.join(dir, 'public'));
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'std-ecommerce-marketplace', type: 'module' }));
  await fs.writeFile(path.join(dir, 'src/server.js'), BOB_SERVER);
  await fs.writeFile(path.join(dir, 'public/index.html'), '<html><body><form><input name="n"><button>Buy</button></form>Pearl Milk Tea Taro Milk Tea cart menu</body></html>');
  await fs.writeFile(path.join(dir, 'Dockerfile'), 'FROM node:22-alpine\\nCMD ["node","src/server.js"]\\n');
  await fs.writeFile(path.join(dir, 'docker-compose.yml'), 'services:\\n  app:\\n    image: ghcr.io/OWNER/std-ecommerce-marketplace:latest\\n');
  await fs.writeFile(path.join(dir, 'config_options.yml'), 'title: "Shop Starter"\\nfields: []\\n');
  await fs.writeFile(path.join(dir, '.builder-template.json'), JSON.stringify({ originalTemplateUntouched: true, idea: 'milk tea shop cart orders' }));

  const depth = await evaluateProductDepth(dir, { name: 'Boba', idea: 'milk tea boba shop with cart and orders' });
  assert.ok(depth.issues.includes('data_in_memory_only') || depth.issues.includes('order_total_not_server_side') || depth.issues.includes('template_package_name') || depth.issues.includes('demo_hardcoded_menu'), depth.issues);

  const qa = await runIndependentProductQa(dir, { idea: 'milk tea boba shop with cart and orders', name: 'Boba', runProbe: true });
  assert.equal(qa.acceptance.accepted, false);
  assert.ok(qa.demoShell || (qa.depth.issues || []).length > 0);

  const brand = await syncAppBranding(dir, { name: 'BobaBliss Milk Tea Studio', slug: 'bobabliss-app' });
  const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
  assert.equal(pkg.name, 'bobabliss-app');
  assert.ok(brand.changed.includes('package.json'));

  await stampTemplateCustomized(dir, { reason: 'test' });
  const meta = JSON.parse(await fs.readFile(path.join(dir, '.builder-template.json'), 'utf8'));
  assert.equal(meta.originalTemplateUntouched, false);
});
