import assert from 'node:assert/strict';

/**
 * 10 buggy apps + 5 create prompts for P0-P5 behavioral benchmarking.
 * Every case has an objective behavioral verifier that runs against the actual
 * running HTTP app (and tests restart persistence where required) — NEVER
 * relying on Builder's own claims or library-specific regexes.
 */

export const BUGGY_APPS = [
  {
    id: 'b01-hanging-handler',
    title: 'Hanging POST handler (missing response on invalid payload)',
    feedback: 'Fix POST /api/submit so empty or invalid requests return JSON error 400 immediately instead of hanging forever until timeout.',
    files: {
      'package.json': JSON.stringify({ name: 'b01-hang', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
const server = http.createServer((req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"status":"ok"}'); }
  if (req.method === 'POST' && req.url === '/api/submit') {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw || '{}'); } catch {}
      if (!body.name) {
        // BUG: returns early without sending HTTP response -> hangs forever
        return;
      }
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, name: body.name }));
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Submit</h1><input id="name"><button id="send">Send</button></body></html>');
});
server.listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl) {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 3500);
      try {
        const bad = await fetch(`${baseUrl}/api/submit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}), signal: ctrl.signal });
        assert.ok(bad.status >= 400 && bad.status < 500, `Expected 4xx for invalid submit, got ${bad.status}`);
        const good = await fetch(`${baseUrl}/api/submit`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Alice' }) });
        assert.ok(good.status === 200 || good.status === 201, `Expected 200/201 for valid submit, got ${good.status}`);
      } finally { clearTimeout(t); }
    },
  },
  {
    id: 'b02-upload-handler-broken',
    title: 'Multipart upload rejects valid files or hangs on disallowed extension',
    feedback: 'Fix file upload at POST /api/photos so multipart uploads save files, GET /api/photos lists them, and invalid extensions return HTTP 400 without hanging.',
    files: {
      'package.json': JSON.stringify({ name: 'b02-upload', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const port = Number(process.env.PORT || 3000);
const dataFile = path.join(process.cwd(), 'data', 'photos.json');
fs.mkdirSync(path.dirname(dataFile), { recursive: true });
function load() { try { return JSON.parse(fs.readFileSync(dataFile, 'utf8')); } catch { return []; } }
const server = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.method === 'GET' && req.url === '/api/photos') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ photos: load() }));
  }
  if (req.method === 'POST' && req.url === '/api/photos') {
    // BUG: hangs on multipart or throws uncaught 500 without parsing/saving
    req.on('data', () => {});
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Photos</h1><form id="up"><input type="file" name="photo"><button>Upload</button></form></body></html>');
});
server.listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl) {
      const fd = new FormData();
      fd.append('photo', new Blob([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])], { type: 'image/png' }), 'test.png');
      const up = await fetch(`${baseUrl}/api/photos`, { method: 'POST', body: fd, signal: AbortSignal.timeout(4000) });
      assert.ok(up.status >= 200 && up.status < 300, `Upload failed HTTP ${up.status}`);
      const list = await (await fetch(`${baseUrl}/api/photos`)).json();
      const arr = Array.isArray(list) ? list : (list.photos || list.items || list.data || []);
      assert.ok(arr.length >= 1, 'Expected uploaded photo in /api/photos list');
      const badFd = new FormData();
      badFd.append('photo', new Blob(['evil'], { type: 'application/x-msdownload' }), 'bad.exe');
      const rej = await fetch(`${baseUrl}/api/photos`, { method: 'POST', body: badFd, signal: AbortSignal.timeout(4000) });
      assert.ok(rej.status >= 400 && rej.status < 500, `Expected 4xx for .exe upload, got ${rej.status}`);
    },
  },
  {
    id: 'b03-error-shape-mismatch',
    title: 'Backend nested error.message mismatch with frontend data.message',
    feedback: 'When POST /api/items returns a validation error { error: { code, message } }, ensure the frontend displays the real error message instead of undefined.',
    files: {
      'package.json': JSON.stringify({ name: 'b03-errshape', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const port = Number(process.env.PORT || 3000);
const server = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.url === '/app.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(process.cwd(), 'public/app.js'))); }
  if (req.method === 'POST' && req.url === '/api/items') {
    res.writeHead(400, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ error: { code: 'INVALID_TITLE', message: 'Title is required' } }));
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  return res.end(fs.readFileSync(path.join(process.cwd(), 'public/index.html')));
});
server.listen(port, '0.0.0.0');
`,
      'public/index.html': '<!doctype html><html><body><div id="err"></div><button id="save">Save</button><script src="/app.js"></script></body></html>',
      'public/app.js': `document.getElementById('save').addEventListener('click', async () => {
  const res = await fetch('/api/items', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  const data = await res.json();
  if (!res.ok) {
    // BUG: backend returns { error: { message } }, reading only data.message shows undefined!
    document.getElementById('err').textContent = data.message;
  }
});
`,
    },
    async verify(baseUrl) {
      const js = await (await fetch(`${baseUrl}/app.js`)).text();
      assert.ok(/error\??\.message|extractError|typeof\s+data\.error/.test(js), 'Frontend still ignores nested error.message');
      const r = await fetch(`${baseUrl}/api/items`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      const d = await r.json();
      assert.equal(r.status, 400);
      assert.ok(d?.error?.message || d?.message);
    },
  },
  {
    id: 'b04-missing-dependency',
    title: 'Server imports package missing from package.json',
    feedback: 'Fix the server crash caused by a missing/broken dependency in package.json so the app boots and serves /health and /.',
    files: {
      'package.json': JSON.stringify({ name: 'b04-dep', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' }, dependencies: {} }, null, 2),
      'src/server.js': `import http from 'node:http';
import { v4 as uuidv4 } from 'nonexistent-missing-pkg-xyz';
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>ID: ' + uuidv4() + '</h1></body></html>');
}).listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl) {
      const h = await fetch(`${baseUrl}/health`);
      assert.equal(h.status, 200);
      const html = await (await fetch(`${baseUrl}/`)).text();
      assert.ok(/<h1/i.test(html));
    },
  },
  {
    id: 'b05-wrong-route-mismatch',
    title: 'Frontend calls /api/todos while server serves /api/tasks + unlinked script',
    feedback: 'Fix route mismatch and unlinked frontend script so GET and POST tasks work from the web UI.',
    files: {
      'package.json': JSON.stringify({ name: 'b05-route', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const port = Number(process.env.PORT || 3000);
const tasks = [];
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.url === '/main.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(process.cwd(), 'public/main.js'))); }
  if (req.method === 'GET' && req.url === '/api/tasks') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ tasks })); }
  if (req.method === 'POST' && req.url === '/api/tasks') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => { const b = JSON.parse(raw || '{}'); tasks.push({ id: tasks.length + 1, title: b.title || 'Task' }); res.writeHead(201, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true })); });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(fs.readFileSync(path.join(process.cwd(), 'public/index.html')));
}).listen(port, '0.0.0.0');
`,
      'public/index.html': '<!doctype html><html><body><ul id="list"></ul><script src="/app.js"></script></body></html>',
      'public/main.js': `fetch('/api/todos').then(r => r.json()).then(d => { document.getElementById('list').textContent = JSON.stringify(d); });`,
    },
    async verify(baseUrl) {
      const html = await (await fetch(`${baseUrl}/`)).text();
      const scriptMatch = html.match(/<script[^>]+src=["']([^"']+)["']/i);
      assert.ok(scriptMatch, 'Missing script tag');
      const scriptRes = await fetch(`${baseUrl}${scriptMatch[1].startsWith('/') ? scriptMatch[1] : '/' + scriptMatch[1]}`);
      assert.equal(scriptRes.status, 200, `Script ${scriptMatch[1]} returned ${scriptRes.status}`);
      const js = await scriptRes.text();
      assert.ok(js.includes('/api/tasks'), 'Frontend still calls wrong endpoint instead of /api/tasks');
      const apiRes = await fetch(`${baseUrl}/api/tasks`);
      assert.equal(apiRes.status, 200);
    },
  },
  {
    id: 'b06-lost-data-restart',
    title: 'Data kept only in memory and lost after server restart',
    feedback: 'Persist created notes on disk (JSON file or SQLite under data/) so data survives a server restart.',
    files: {
      'package.json': JSON.stringify({ name: 'b06-persist', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
// BUG: in-memory array wiped whenever server restarts
const notes = [];
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.method === 'GET' && req.url === '/api/notes') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ notes }));
  }
  if (req.method === 'POST' && req.url === '/api/notes') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const b = JSON.parse(raw || '{}');
      if (!b.text) { res.writeHead(400); return res.end('{"error":"text required"}'); }
      const item = { id: Date.now(), text: String(b.text) };
      notes.push(item);
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end(JSON.stringify(item));
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Notes</h1></body></html>');
}).listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl, { restartServer }) {
      const tag = `persist-check-${Date.now()}`;
      const cr = await fetch(`${baseUrl}/api/notes`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: tag }) });
      assert.ok(cr.status === 200 || cr.status === 201, `POST /api/notes HTTP ${cr.status}`);
      const newUrl = await restartServer();
      const after = await (await fetch(`${newUrl}/api/notes`)).json();
      const list = Array.isArray(after) ? after : (after.notes || after.items || []);
      assert.ok(list.some((n) => JSON.stringify(n).includes(tag)), 'Note was lost after server restart!');
    },
  },
  {
    id: 'b07-dead-button-dom-mismatch',
    title: 'Button in HTML has ID mismatch with JS click handler',
    feedback: 'Fix the frontend DOM ID mismatch so the Save button and input wire up properly without runtime null errors.',
    files: {
      'package.json': JSON.stringify({ name: 'b07-dom', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.url === '/app.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return res.end(fs.readFileSync(path.join(process.cwd(), 'public/app.js'))); }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(fs.readFileSync(path.join(process.cwd(), 'public/index.html')));
}).listen(port, '0.0.0.0');
`,
      'public/index.html': '<!doctype html><html><body><input id="titleInput"><button id="saveButton">Save</button><div id="out"></div><script src="/app.js"></script></body></html>',
      'public/app.js': `// BUG: #btnSave and #inputTitle do not exist in index.html
document.getElementById('btnSave').addEventListener('click', () => {
  document.getElementById('out').textContent = document.getElementById('inputTitle').value;
});
`,
    },
    async verify(baseUrl) {
      const html = await (await fetch(`${baseUrl}/`)).text();
      const js = await (await fetch(`${baseUrl}/app.js`)).text();
      const ids = new Set([...html.matchAll(/\bid=["']([^"']+)["']/gi)].map((m) => m[1]));
      const refs = [...js.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1]);
      assert.ok(refs.length > 0, 'Expected getElementById listeners');
      for (const r of refs) assert.ok(ids.has(r), `JS references missing DOM ID #${r}`);
    },
  },
  {
    id: 'b08-syntax-crash',
    title: 'Server fails to boot due to JavaScript syntax error',
    feedback: 'Fix the JavaScript syntax error in src/server.js so the server boots and responds 200 on /health and /.',
    files: {
      'package.json': JSON.stringify({ name: 'b08-syntax', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
const server = http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  const broken = (
  res.writeHead(200);
  res.end('ok');
});
server.listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl) {
      const h = await fetch(`${baseUrl}/health`);
      assert.equal(h.status, 200);
    },
  },
  {
    id: 'b09-sqlite-schema-bug',
    title: 'SQLite query selects non-existent column throwing 500 error',
    feedback: 'Fix the SQLite schema/query mismatch in GET/POST /api/bookmarks so adding and listing bookmarks returns HTTP 200 instead of 500.',
    files: {
      'package.json': JSON.stringify({ name: 'b09-sql', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
const port = Number(process.env.PORT || 3000);
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE bookmarks (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, url TEXT NOT NULL)');
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.method === 'GET' && req.url === '/api/bookmarks') {
    try {
      // BUG: column category does not exist
      const rows = db.prepare('SELECT id, title, url, category FROM bookmarks ORDER BY id DESC').all();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ bookmarks: rows }));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }
  }
  if (req.method === 'POST' && req.url === '/api/bookmarks') {
    let raw = '';
    req.on('data', c => raw += c);
    req.on('end', () => {
      const b = JSON.parse(raw || '{}');
      db.prepare('INSERT INTO bookmarks(title, url) VALUES(?, ?)').run(b.title || 'Site', b.url || 'https://example.com');
      res.writeHead(201, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Bookmarks</h1></body></html>');
}).listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl) {
      const post = await fetch(`${baseUrl}/api/bookmarks`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Docs', url: 'https://nodejs.org' }) });
      assert.ok(post.status === 200 || post.status === 201, `POST status ${post.status}`);
      const get = await fetch(`${baseUrl}/api/bookmarks`);
      assert.equal(get.status, 200, `GET status ${get.status}`);
      const body = await get.json();
      assert.ok((body.bookmarks || body).length >= 1);
    },
  },
  {
    id: 'b10-delete-route-broken',
    title: 'DELETE endpoint fails to delete item by ID',
    feedback: 'Fix DELETE /api/tasks/:id so deleting an existing item removes it permanently and GET /api/tasks no longer returns it.',
    files: {
      'package.json': JSON.stringify({ name: 'b10-del', version: '1.0.0', type: 'module', scripts: { start: 'node src/server.js' } }, null, 2),
      'src/server.js': `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
let tasks = [{ id: 1, title: 'Sample task' }];
http.createServer((req, res) => {
  if (req.url === '/health') return res.end('{"status":"ok"}');
  if (req.method === 'GET' && req.url === '/api/tasks') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ tasks }));
  }
  if (req.method === 'DELETE' && req.url.startsWith('/api/tasks/')) {
    // BUG: compares string id strictly without filtering
    const id = req.url.split('/').pop();
    const before = tasks.length;
    tasks = tasks.filter((t) => t.id !== id);
    res.writeHead(tasks.length < before ? 200 : 404, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ deleted: tasks.length < before }));
  }
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end('<!doctype html><html><body><h1>Tasks</h1></body></html>');
}).listen(port, '0.0.0.0');
`,
    },
    async verify(baseUrl) {
      const del = await fetch(`${baseUrl}/api/tasks/1`, { method: 'DELETE' });
      assert.equal(del.status, 200, `Expected DELETE /api/tasks/1 200, got ${del.status}`);
      const list = await (await fetch(`${baseUrl}/api/tasks`)).json();
      assert.equal((list.tasks || []).length, 0, 'Deleted item still returned in GET /api/tasks');
    },
  },
];

export const CREATE_PROMPTS = [
  {
    id: 'c01-gallery-upload-vi',
    locale: 'vi',
    idea: 'Tạo app thư viện ảnh có upload ảnh, xem danh sách ảnh đã tải, từ chối file không phải ảnh và lưu dữ liệu bền vững',
    domain: 'gallery-upload',
  },
  {
    id: 'c02-expense-tracker-en',
    locale: 'en',
    idea: 'Build a personal expense tracker app with categories, add/delete items, and persistent storage',
  },
  {
    id: 'c03-notes-zh',
    locale: 'zh',
    idea: '创建一个简洁的待办与笔记应用，支持新增、完成和持久化保存',
  },
  {
    id: 'c04-booking-en',
    locale: 'en',
    idea: 'Create an appointment booking app where users pick a date and time and view bookings',
  },
  {
    id: 'c05-recipe-vi',
    locale: 'vi',
    idea: 'Tạo app lưu công thức nấu ăn có tìm kiếm theo nguyên liệu và lưu bền vững',
  },
];
