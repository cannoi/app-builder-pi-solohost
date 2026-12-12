import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { verifyRealBackendContract } from '../src/quality/backend-contract.js';

async function mkProject(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'paf-contract-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return dir;
}

test('Rejects localStorage entity persistence (LOCALSTORAGE_DATA_TRAP) while allowing UI preferences', async (t) => {
  const badDir = await mkProject({
    'package.json': '{"name":"bad-ls","type":"module"}',
    'server.js': `
      import express from 'express';
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync('./data/app.db');
      const app = express();
      app.get('/health', (_q, s) => s.json({ ok: true }));
      app.post('/api/tasks', (_q, s) => s.json({ ok: true }));
      app.listen(8080);
    `,
    'public/index.html': `
      <form id="f"><input id="t"/><button type="submit">Add</button></form>
      <script>
        const tasks = JSON.parse(localStorage.getItem('tasks') || '[]');
        localStorage.setItem('tasks', JSON.stringify(tasks));
        localStorage.setItem('theme', 'dark');
        document.getElementById('f').addEventListener('submit', () => fetch('/api/tasks', { method: 'POST' }));
      </script>
    `,
  });
  t.after(() => fs.rm(badDir, { recursive: true, force: true }));

  const res = await verifyRealBackendContract(badDir, { idea: 'Build a task manager' });
  assert.equal(res.ok, false);
  assert.ok(res.issueCodes.includes('LOCALSTORAGE_DATA_TRAP'));
  assert.ok(res.metrics.localStorageEntityKeys.includes('tasks'));
  assert.ok(res.metrics.localStoragePrefKeys.includes('theme'));
});

test('Rejects client-side RAM push mock (CLIENT_MEMORY_ARRAY_TRAP + FORM_MISSING_API_CALL)', async (t) => {
  const dir = await mkProject({
    'package.json': '{"name":"ram-client","type":"module"}',
    'public/index.html': `
      <form id="f"><input id="t"/><button type="submit">Save</button></form>
      <script>
        const products = [];
        document.getElementById('f').addEventListener('submit', (e) => {
          e.preventDefault();
          products.push({ title: 'Demo' });
        });
      </script>
    `,
  });
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const res = await verifyRealBackendContract(dir, { idea: 'Build an online store catalog' });
  assert.equal(res.ok, false);
  assert.ok(res.issueCodes.includes('CLIENT_MEMORY_ARRAY_TRAP'));
  assert.ok(res.issueCodes.includes('FORM_MISSING_API_CALL'));
});

test('Rejects UI calling missing backend route (UI_API_ROUTE_MISMATCH) and volatile server RAM store (SERVER_MEMORY_ONLY_TRAP)', async (t) => {
  const dir = await mkProject({
    'package.json': '{"name":"bad-server","type":"module"}',
    'server.js': `
      import express from 'express';
      const app = express();
      const orders = [];
      app.get('/health', (_q, s) => s.json({ ok: true }));
      app.post('/api/items', (q, s) => { orders.push(q.body); s.json({ ok: true }); });
      app.listen(8080);
    `,
    'public/index.html': `
      <form id="o"><button type="submit">Order</button></form>
      <script>
        document.getElementById('o').addEventListener('submit', () => fetch('/api/orders', { method: 'POST' }));
      </script>
    `,
  });
  t.after(() => fs.rm(dir, { recursive: true, force: true }));

  const res = await verifyRealBackendContract(dir, { idea: 'Order tracker' });
  assert.equal(res.ok, false);
  assert.ok(res.issueCodes.includes('UI_API_ROUTE_MISMATCH'));
  assert.ok(res.issueCodes.includes('SERVER_MEMORY_ONLY_TRAP'));
});

test('Passes real SQLite + fetch backend and allows UI theme/locale localStorage, and marks hello-ai-app static skeleton NOT_APPLICABLE', async (t) => {
  const goodDir = await mkProject({
    'package.json': '{"name":"real-crm","type":"module"}',
    'server.js': `
      import express from 'express';
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync('./data/app.db');
      db.exec('CREATE TABLE IF NOT EXISTS contacts (id INTEGER PRIMARY KEY, name TEXT)');
      const app = express();
      app.use(express.json());
      app.get('/health', (_q, s) => s.json({ ok: true }));
      app.get('/api/contacts', (_q, s) => s.json({ items: db.prepare('SELECT * FROM contacts').all() }));
      app.post('/api/contacts', (q, s) => {
        db.prepare('INSERT INTO contacts (name) VALUES (?)').run(String(q.body?.name || ''));
        s.status(201).json({ ok: true });
      });
      app.listen(8080);
    `,
    'public/index.html': `
      <form id="c"><input id="n"/><button type="submit">Add</button></form>
      <script>
        localStorage.setItem('app_locale', 'vi');
        localStorage.setItem('dark_mode', '1');
        fetch('/api/contacts');
        document.getElementById('c').addEventListener('submit', (e) => {
          e.preventDefault();
          fetch('/api/contacts', { method: 'POST', body: JSON.stringify({ name: 'An' }) });
        });
      </script>
    `,
  });
  t.after(() => fs.rm(goodDir, { recursive: true, force: true }));

  const goodRes = await verifyRealBackendContract(goodDir, { idea: 'Customer CRM app' });
  assert.equal(goodRes.ok, true, goodRes.summary);
  assert.equal(goodRes.status, 'PASS');
  assert.equal(goodRes.metrics.persistenceType, 'sqlite');
  assert.deepEqual(goodRes.metrics.localStorageEntityKeys, []);

  const helloRes = await verifyRealBackendContract(path.resolve('templates/hello-ai-app'));
  assert.equal(helloRes.ok, true);
  assert.equal(helloRes.status, 'NOT_APPLICABLE');
});
