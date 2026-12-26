import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.resolve(__dirname, '../data'));
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, 'app.db');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';

await fs.mkdir(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  CREATE TABLE IF NOT EXISTS scores (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    player_name TEXT NOT NULL,
    score INTEGER NOT NULL DEFAULT 0,
    wave INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > 1024 * 1024) throw Object.assign(new Error('Payload too large'), { status: 413 });
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    if (pathname === '/health' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, status: 'ok' });
    }
    if (pathname === '/ready' && req.method === 'GET') {
      db.prepare('SELECT 1').get();
      return sendJson(res, 200, { ok: true, db: 'sqlite' });
    }

    if (pathname === '/api/scores' && req.method === 'GET') {
      const items = db.prepare('SELECT id, player_name, score, wave, created_at FROM scores ORDER BY score DESC, id DESC LIMIT 50').all();
      return sendJson(res, 200, { items });
    }

    if (pathname === '/api/scores' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const playerName = String(body.player_name ?? body.playerName ?? body.name ?? '').trim().slice(0, 60);
      const score = Number(body.score);
      const wave = Number.isFinite(Number(body.wave)) ? Math.max(1, Math.floor(Number(body.wave))) : 1;
      if (!playerName || !Number.isFinite(score) || score < 0) {
        return sendJson(res, 400, { error: { code: 'VALIDATION_ERROR', message: 'Player name and valid numeric score are required.' } });
      }
      const info = db.prepare('INSERT INTO scores (player_name, score, wave) VALUES (?, ?, ?)').run(playerName, Math.floor(score), wave);
      const item = db.prepare('SELECT id, player_name, score, wave, created_at FROM scores WHERE id = ?').get(info.lastInsertRowid);
      return sendJson(res, 201, { item, id: item.id });
    }

    if (pathname.startsWith('/api/scores/') && req.method === 'DELETE') {
      const id = Number(pathname.slice('/api/scores/'.length));
      if (!Number.isInteger(id) || id <= 0) {
        return sendJson(res, 400, { error: { code: 'INVALID_ID', message: 'Invalid score id.' } });
      }
      const info = db.prepare('DELETE FROM scores WHERE id = ?').run(id);
      if (info.changes === 0) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Score not found.' } });
      return sendJson(res, 200, { ok: true, deletedId: id });
    }

    if (req.method === 'GET') {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const target = path.resolve(PUBLIC_DIR, rel);
      if (!target.startsWith(PUBLIC_DIR)) return sendJson(res, 403, { error: 'Forbidden' });
      try {
        const buf = await fs.readFile(target);
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
        return res.end(buf);
      } catch {
        if (pathname !== '/') return sendJson(res, 404, { error: 'Not found' });
      }
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    return sendJson(res, err?.status || 500, { error: { code: 'SERVER_ERROR', message: String(err?.message || err) } });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Arcade game server running on http://${HOST}:${PORT}`);
});
