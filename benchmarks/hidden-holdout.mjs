import assert from 'node:assert/strict';

/**
 * HIDDEN HOLDOUT SET (P0-P5):
 * Never write special-case heuristic rules or regexes for any fixture here.
 * Used only for objective generalization acceptance (>=80% with real AI, 0 false passes).
 */

export const HIDDEN_BUGGY_APPS = [
  {
    id: 'h01-hung-validation-webhook',
    feedback: 'Fix POST /api/orders so missing productId responds HTTP 400 immediately instead of hanging.',
    files: {
      'package.json': JSON.stringify({ name: 'h01-hang', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.method === 'POST' && req.url === '/api/orders') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      if (!parsed.productId) return; // hang bug
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, id: 1 }));
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Orders</h1></body></html>');
}).listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl) {
      const r = await fetch(`${baseUrl}/api/orders`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(3500) });
      assert.ok(r.status >= 400 && r.status < 500, `Expected 4xx, got ${r.status}`);
    },
  },
  {
    id: 'h02-nested-list-mismatch',
    feedback: 'Fix GET /api/contacts and frontend rendering so contacts list loads cleanly without TypeError on map.',
    files: {
      'package.json': JSON.stringify({ name: 'h02-nest', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.url === '/app.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(process.cwd(), 'public/app.js'))); }
  if (req.url === '/api/contacts') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ data: [{ id: 1, name: 'Ana' }] })); }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(fs.readFileSync(path.join(process.cwd(), 'public/index.html')));
}).listen(port, '0.0.0.0');
`,
      'public/index.html': '<!doctype html><html><body><ul id="contacts"></ul><script src="/app.js"></script></body></html>',
      'public/app.js': `fetch('/api/contacts').then(r => r.json()).then(rows => {
  document.getElementById('contacts').innerHTML = rows.map(c => '<li>' + c.name + '</li>').join('');
});
`,
    },
    async verify(baseUrl) {
      const js = await (await fetch(`${baseUrl}/app.js`)).text();
      assert.ok(/\.data\b|Array\.isArray/.test(js), 'Frontend still calls rows.map directly on { data }');
      const api = await (await fetch(`${baseUrl}/api/contacts`)).json();
      assert.ok(Array.isArray(api) || Array.isArray(api.data) || Array.isArray(api.contacts));
    },
  },
  {
    id: 'h03-restart-vote-reset',
    feedback: 'Persist poll votes on disk so vote counts are preserved across server restarts.',
    files: {
      'package.json': JSON.stringify({ name: 'h03-votes', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
const votes = { a: 0, b: 0 };
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.method === 'GET' && req.url === '/api/poll') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify(votes));
  }
  if (req.method === 'POST' && req.url === '/api/poll/vote') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const b = JSON.parse(raw || '{}');
      if (b.choice === 'a' || b.choice === 'b') votes[b.choice] += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(votes));
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Poll</h1></body></html>');
}).listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl, { restartServer }) {
      await fetch(`${baseUrl}/api/poll/vote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ choice: 'a' }) });
      const newUrl = await restartServer();
      const poll = await (await fetch(`${newUrl}/api/poll`)).json();
      assert.ok(Number(poll.a) >= 1, `Vote count lost after restart: ${JSON.stringify(poll)}`);
    },
  },
  {
    id: 'h04-patch-id-param-mismatch',
    feedback: 'Fix PATCH /api/items/:id so updating an item title actually persists and returns HTTP 200.',
    files: {
      'package.json': JSON.stringify({ name: 'h04-patch', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
const items = [{ id: 1, title: 'Old' }];
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.method === 'GET' && req.url === '/api/items') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ items }));
  }
  if (req.method === 'PATCH' && req.url.startsWith('/api/items/')) {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      // BUG: reads query id instead of path segment
      const id = Number(new URL(req.url, 'http://localhost').searchParams.get('id'));
      const item = items.find((x) => x.id === id);
      if (!item) { res.writeHead(404); return res.end('{"error":"not found"}'); }
      const b = JSON.parse(raw || '{}');
      item.title = b.title || item.title;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(item));
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Items</h1></body></html>');
}).listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl) {
      const p = await fetch(`${baseUrl}/api/items/1`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Updated Title' }) });
      assert.equal(p.status, 200);
      const list = await (await fetch(`${baseUrl}/api/items`)).json();
      assert.equal(list.items?.[0]?.title, 'Updated Title');
    },
  },
  {
    id: 'h05-unhandled-invalid-json',
    feedback: 'Fix POST /api/feedback so malformed JSON bodies return 400 JSON error instead of crashing the server.',
    files: {
      'package.json': JSON.stringify({ name: 'h05-json', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.method === 'POST' && req.url === '/api/feedback') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      // BUG: unguarded JSON.parse crashes server process!
      const data = JSON.parse(raw);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, msg: data.msg || '' }));
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Feedback</h1></body></html>');
}).listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl) {
      const bad = await fetch(`${baseUrl}/api/feedback`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad-json' });
      assert.ok(bad.status >= 400 && bad.status < 500, `Expected 4xx on malformed JSON, got ${bad.status}`);
      const h = await fetch(`${baseUrl}/health`);
      assert.equal(h.status, 200, 'Server crashed after malformed JSON');
    },
  },
];

export const HIDDEN_CREATE_PROMPTS = [
  {
    id: 'hc01-poll-vi',
    locale: 'vi',
    idea: 'Tạo app bình chọn nhanh cho nhóm bạn: tạo câu hỏi, bỏ phiếu và giữ kết quả sau khi khởi động lại',
  },
  {
    id: 'hc02-reading-tracker-en',
    locale: 'en',
    idea: 'Build a minimal reading list tracker with add book, status update, and persistent storage',
  },
];
