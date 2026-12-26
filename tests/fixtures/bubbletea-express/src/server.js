import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');
const dataDir = process.env.DATA_DIR || path.join(rootDir, 'data');
await fs.mkdir(dataDir, { recursive: true });
const dbPath = process.env.DB_PATH || process.env.SQLITE_PATH || path.join(dataDir, 'bubbletea.sqlite');

const db = new DatabaseSync(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS menu (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    price INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    customerName TEXT NOT NULL,
    itemsJson TEXT NOT NULL,
    total INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
  );
  CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    author TEXT NOT NULL,
    rating INTEGER NOT NULL,
    comment TEXT NOT NULL,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  );
`);

if (db.prepare('SELECT COUNT(*) AS c FROM menu').get().c === 0) {
  const ins = db.prepare('INSERT INTO menu (name, category, price) VALUES (?, ?, ?)');
  ins.run('Classic Pearl Milk Tea', 'Milk Tea', 35000);
  ins.run('Matcha Cream Cheese', 'Matcha', 42000);
  ins.run('Oolong Peach Tea', 'Fruit Tea', 38000);
}
if (db.prepare('SELECT COUNT(*) AS c FROM reviews').get().c === 0) {
  const insRev = db.prepare('INSERT INTO reviews (author, rating, comment) VALUES (?, ?, ?)');
  insRev.run('Mina', 5, '진하고 맛있어요!');
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try { return JSON.parse(raw); } catch { return {}; }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const p = url.pathname;
  const m = (req.method || 'GET').toUpperCase();

  if (m === 'GET' && p === '/health') return sendJson(res, 200, { ok: true });
  if (m === 'GET' && p === '/ready') return sendJson(res, 200, { ok: true, db: true });

  if (m === 'GET' && p === '/api/menu') {
    return sendJson(res, 200, db.prepare('SELECT * FROM menu ORDER BY id ASC').all());
  }
  if (m === 'GET' && p === '/api/orders') {
    return sendJson(res, 200, db.prepare('SELECT * FROM orders ORDER BY id DESC').all());
  }
  if (m === 'POST' && p === '/api/orders') {
    const b = await readBody(req);
    const customerName = String(b.customerName || b.customer_name || '').trim();
    const items = Array.isArray(b.items) ? b.items : [];
    const total = Number(b.total || 0);
    if (!customerName || !items.length || !Number.isFinite(total) || total <= 0) {
      return sendJson(res, 400, { error: 'Customer name, items, and positive total are required.' });
    }
    const info = db.prepare('INSERT INTO orders (customerName, itemsJson, total) VALUES (?, ?, ?)').run(customerName, JSON.stringify(items), total);
    return sendJson(res, 201, { id: Number(info.lastInsertRowid), customerName, items, total, status: 'pending' });
  }

  if (m === 'GET' && p === '/api/reviews') {
    return sendJson(res, 200, db.prepare('SELECT * FROM reviews ORDER BY id DESC').all());
  }
  if (m === 'POST' && p === '/api/reviews') {
    const b = await readBody(req);
    const author = String(b.author || '').trim();
    const rating = Number(b.rating);
    const comment = String(b.comment || '').trim();
    if (!author || !Number.isFinite(rating) || rating < 1 || rating > 5 || !comment) {
      return sendJson(res, 400, { error: '작성자, 평점, 내용은 필수입니다.' });
    }
    const info = db.prepare('INSERT INTO reviews (author, rating, comment) VALUES (?, ?, ?)').run(author, rating, comment);
    return sendJson(res, 201, { id: Number(info.lastInsertRowid), author, rating, comment });
  }

  if (m === 'PUT' && p.startsWith('/api/reviews/')) {
    const id = Number(p.split('/').pop());
    const b = await readBody(req);
    const author = String(b.author || '').trim();
    const rating = Number(b.rating);
    const comment = String(b.comment || '').trim();
    if (!author || !Number.isFinite(rating) || !comment) {
      return sendJson(res, 400, { error: '작성자, 평점, 내용은 필수입니다.' });
    }
    db.prepare('UPDATE reviews SET author = ?, rating = ?, comment = ? WHERE id = ?').run(author, rating, comment, id);
    return sendJson(res, 200, { id, author, rating, comment });
  }
  if (m === 'DELETE' && p.startsWith('/api/reviews/')) {
    const id = Number(p.split('/').pop());
    db.prepare('DELETE FROM reviews WHERE id = ?').run(id);
    return sendJson(res, 200, { deleted: true, id });
  }

  const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
  const full = path.resolve(publicDir, rel);
  if (!full.startsWith(publicDir)) return sendJson(res, 403, { error: 'Forbidden' });
  try {
    const buf = await fs.readFile(full);
    res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
    return res.end(buf);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }
});

const PORT = Number(process.env.PORT || 3099);
server.listen(PORT, process.env.HOST || '127.0.0.1', () => {
  console.log(`BubbleTea Express listening on ${PORT}`);
});
