import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const APP_NAME = process.env.APP_NAME || 'Flashcard Học Từ Vựng';
const APP_SUMMARY = process.env.APP_SUMMARY || 'Tạo ứng dụng flashcard học từ vựng có chế độ luyện tập và theo dõi tiến độ';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
const ITEMS_FILE = path.join(DATA_DIR, 'items.json');
const API_ROUTE = "/api/notes";

function loadItems() {
  try {
    if (!fs.existsSync(ITEMS_FILE)) return [];
    const parsed = JSON.parse(fs.readFileSync(ITEMS_FILE, 'utf8'));
    return Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : []);
  } catch {
    return [];
  }
}

function saveItems(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = ITEMS_FILE + '.' + process.pid + '.' + Date.now() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ items: list }, null, 2), 'utf8');
  fs.renameSync(tmp, ITEMS_FILE);
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://' + (req.headers.host || 'localhost'));
  const pathname = url.pathname;

  if (pathname === '/health' || pathname === '/api/health') {
    return json(res, 200, { ok: true, app: APP_NAME, template: "std-education-knowledge", db: true });
  }
  if (pathname === '/ready' || pathname === '/api/ready') {
    const items = loadItems();
    return json(res, 200, { ok: true, db: true, storage: 'file', count: items.length });
  }
  if (pathname === '/api/info') {
    return json(res, 200, {
      name: APP_NAME,
      summary: APP_SUMMARY,
      category: "education-knowledge",
      features: ["title","content"],
      api: API_ROUTE,
      ui: "Knowledge notes",
    });
  }
  if (pathname === API_ROUTE && req.method === 'GET') {
    return json(res, 200, { items: loadItems() });
  }
  if (pathname === API_ROUTE && req.method === 'POST') {
    try {
      const body = await readBody(req);
      const entries = Object.entries(body && typeof body === 'object' ? body : {})
        .filter(([k, v]) => k !== 'id' && v !== undefined && String(v).trim() !== '');
      if (!entries.length) {
        return json(res, 400, { ok: false, error: { code: 'VALIDATION_ERROR', message: 'At least one non-empty field is required.' } });
      }
      const items = loadItems();
      const row = { id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 6), ...body, createdAt: new Date().toISOString() };
      items.unshift(row);
      if (items.length > 300) items.length = 300;
      saveItems(items);
      return json(res, 201, { ok: true, item: row });
    } catch {
      return json(res, 400, { ok: false, error: { code: 'INVALID_JSON', message: 'Invalid JSON body' } });
    }
  }
  if (pathname.startsWith(API_ROUTE + '/')) {
    const id = decodeURIComponent(pathname.slice(API_ROUTE.length + 1));
    if (req.method === 'PUT' || req.method === 'PATCH') {
      try {
        const body = await readBody(req);
        const items = loadItems();
        const idx = items.findIndex((it) => String(it.id) === id);
        if (idx === -1) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Item not found' } });
        items[idx] = { ...items[idx], ...body, id, updatedAt: new Date().toISOString() };
        saveItems(items);
        return json(res, 200, { ok: true, item: items[idx] });
      } catch {
        return json(res, 400, { ok: false, error: { code: 'INVALID_JSON', message: 'Invalid JSON body' } });
      }
    }
    if (req.method === 'DELETE') {
      const items = loadItems();
      const next = items.filter((it) => String(it.id) !== id);
      if (next.length === items.length) return json(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Item not found' } });
      saveItems(next);
      return json(res, 200, { ok: true, deletedId: id });
    }
  }

  let filePath = path.join(root, 'public', pathname === '/' ? 'index.html' : pathname.slice(1));
  if (!filePath.startsWith(path.join(root, 'public'))) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath);
    const type = ext === '.html' ? 'text/html; charset=utf-8'
      : ext === '.js' ? 'text/javascript; charset=utf-8'
      : ext === '.css' ? 'text/css; charset=utf-8'
      : 'application/octet-stream';
    let out = data;
    if (ext === '.html') {
      out = Buffer.from(String(data)
        .replaceAll('Flashcard Học Từ Vựng', APP_NAME)
        .replaceAll('Tạo ứng dụng flashcard học từ vựng có chế độ luyện tập và theo dõi tiến độ', APP_SUMMARY));
    }
    res.writeHead(200, { 'Content-Type': type });
    res.end(out);
  });
});

server.listen(PORT, HOST, () => {
  console.log(APP_NAME + ' listening on http://' + HOST + ':' + PORT);
});
