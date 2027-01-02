import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(APP_ROOT, 'public');
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(APP_ROOT, 'data'));
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'gallery.sqlite');
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    filename TEXT NOT NULL,
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );
`);

const ALLOWED_TYPES = new Map([
  ['image/png', '.png'],
  ['image/jpeg', '.jpg'],
  ['image/gif', '.gif'],
  ['image/webp', '.webp'],
]);

const STATIC_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function detectImageMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png';
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 6 && buf.subarray(0, 6).toString('ascii').match(/^GIF8[79]a$/)) {
    return 'image/gif';
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function readRawBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        req.destroy();
        fail(Object.assign(new Error('Upload exceeds maximum allowed size (10 MB).'), { code: 'PAYLOAD_TOO_LARGE', status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', fail);
  });
}

function parseMultipart(bodyBuf, contentType) {
  const match = String(contentType || '').match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  if (!match) return { fields: {}, file: null };
  const boundary = `--${match[1] || match[2]}`;
  const sep = Buffer.from(boundary);
  const fields = {};
  let file = null;
  let pos = bodyBuf.indexOf(sep);
  while (pos !== -1) {
    pos += sep.length;
    if (bodyBuf[pos] === 0x2d && bodyBuf[pos + 1] === 0x2d) break; // -- closing
    if (bodyBuf[pos] === 0x0d && bodyBuf[pos + 1] === 0x0a) pos += 2;
    const headerEnd = bodyBuf.indexOf(Buffer.from('\r\n\r\n'), pos);
    if (headerEnd === -1) break;
    const headerText = bodyBuf.subarray(pos, headerEnd).toString('utf8');
    const dataStart = headerEnd + 4;
    const nextBoundary = bodyBuf.indexOf(sep, dataStart);
    if (nextBoundary === -1) break;
    let dataEnd = nextBoundary;
    if (bodyBuf[dataEnd - 2] === 0x0d && bodyBuf[dataEnd - 1] === 0x0a) dataEnd -= 2;
    const partData = bodyBuf.subarray(dataStart, dataEnd);

    const nameMatch = headerText.match(/name="([^"]+)"/i);
    const filenameMatch = headerText.match(/filename="([^"]*)"/i);
    const ctMatch = headerText.match(/Content-Type:\s*([^\r\n;]+)/i);
    const fieldName = nameMatch ? nameMatch[1] : '';
    if (filenameMatch) {
      if (!file) {
        file = {
          fieldName,
          filename: path.basename(filenameMatch[1] || 'upload'),
          contentType: (ctMatch ? ctMatch[1].trim() : 'application/octet-stream').toLowerCase(),
          data: partData,
        };
      }
    } else if (fieldName) {
      fields[fieldName] = partData.toString('utf8').trim();
    }
    pos = nextBoundary;
  }
  return { fields, file };
}

function rowToPhoto(row) {
  return {
    id: row.id,
    filename: row.filename,
    originalName: row.original_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    title: row.title || row.original_name,
    url: `/uploads/${encodeURIComponent(row.filename)}`,
    createdAt: row.created_at,
  };
}

async function handleUpload(req, res) {
  const contentType = String(req.headers['content-type'] || '');
  if (!/multipart\/form-data/i.test(contentType)) {
    return sendJson(res, 400, { ok: false, error: { code: 'INVALID_CONTENT_TYPE', message: 'Expected multipart/form-data upload.' } });
  }
  let body;
  try {
    body = await readRawBody(req, MAX_UPLOAD_BYTES + 256 * 1024);
  } catch (err) {
    return sendJson(res, err.status || 400, { ok: false, error: { code: err.code || 'UPLOAD_ERROR', message: err.message } });
  }
  const { fields, file } = parseMultipart(body, contentType);
  if (!file || !file.data || file.data.length === 0) {
    return sendJson(res, 400, { ok: false, error: { code: 'MISSING_FILE', message: 'Please choose an image file to upload.' } });
  }
  if (file.data.length > MAX_UPLOAD_BYTES) {
    return sendJson(res, 413, { ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message: 'Image exceeds 10 MB limit.' } });
  }
  const detectedMime = detectImageMime(file.data);
  if (!detectedMime || !ALLOWED_TYPES.has(detectedMime)) {
    return sendJson(res, 400, { ok: false, error: { code: 'INVALID_MIME', message: 'Only PNG, JPEG, GIF, and WebP images are allowed.' } });
  }
  if (file.contentType && file.contentType !== 'application/octet-stream' && !ALLOWED_TYPES.has(file.contentType)) {
    return sendJson(res, 400, { ok: false, error: { code: 'INVALID_MIME', message: `Unsupported file type: ${file.contentType}` } });
  }
  const id = crypto.randomUUID();
  const ext = ALLOWED_TYPES.get(detectedMime);
  const storedName = `${id}${ext}`;
  const target = path.join(UPLOADS_DIR, storedName);
  await fsp.writeFile(target, file.data);
  const createdAt = new Date().toISOString();
  const title = String(fields.title || file.filename || storedName).slice(0, 120);
  db.prepare(
    'INSERT INTO photos (id, filename, original_name, mime_type, size_bytes, title, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, storedName, String(file.filename || storedName).slice(0, 180), detectedMime, file.data.length, title, createdAt);
  const photo = rowToPhoto({
    id,
    filename: storedName,
    original_name: file.filename || storedName,
    mime_type: detectedMime,
    size_bytes: file.data.length,
    title,
    created_at: createdAt,
  });
  return sendJson(res, 201, { ok: true, photo });
}

async function serveFile(res, filePath, contentType) {
  try {
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return false;
    res.writeHead(200, {
      'Content-Type': contentType || 'application/octet-stream',
      'Content-Length': stat.size,
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(filePath).pipe(res);
    return true;
  } catch {
    return false;
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = decodeURIComponent(url.pathname);

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, 200, { ok: true, status: 'ok' });
    }
    if (req.method === 'GET' && pathname === '/ready') {
      db.prepare('SELECT 1').get();
      return sendJson(res, 200, { ok: true, status: 'ready' });
    }
    if (req.method === 'GET' && pathname === '/api/photos') {
      const rows = db.prepare('SELECT * FROM photos ORDER BY created_at DESC').all();
      return sendJson(res, 200, { ok: true, photos: rows.map(rowToPhoto) });
    }
    if (req.method === 'POST' && pathname === '/api/photos') {
      return await handleUpload(req, res);
    }
    const delMatch = pathname.match(/^\/api\/photos\/([a-zA-Z0-9-]+)$/);
    if (req.method === 'DELETE' && delMatch) {
      const row = db.prepare('SELECT * FROM photos WHERE id = ?').get(delMatch[1]);
      if (!row) return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Photo not found.' } });
      db.prepare('DELETE FROM photos WHERE id = ?').run(row.id);
      await fsp.rm(path.join(UPLOADS_DIR, path.basename(row.filename)), { force: true }).catch(() => {});
      return sendJson(res, 200, { ok: true, deleted: row.id });
    }
    if (req.method === 'GET' && pathname.startsWith('/uploads/')) {
      const safeName = path.basename(pathname.slice('/uploads/'.length));
      if (!safeName || safeName.includes('..')) {
        return sendJson(res, 400, { ok: false, error: { code: 'INVALID_PATH', message: 'Invalid filename.' } });
      }
      const target = path.resolve(UPLOADS_DIR, safeName);
      if (!target.startsWith(`${UPLOADS_DIR}${path.sep}`)) {
        return sendJson(res, 403, { ok: false, error: { code: 'FORBIDDEN', message: 'Forbidden path.' } });
      }
      const ext = path.extname(safeName).toLowerCase();
      const ok = await serveFile(res, target, STATIC_MIME[ext] || 'application/octet-stream');
      if (!ok) return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'File not found.' } });
      return;
    }

    if (req.method === 'GET') {
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const target = path.resolve(PUBLIC_DIR, rel);
      if (target.startsWith(`${PUBLIC_DIR}${path.sep}`) || target === path.join(PUBLIC_DIR, 'index.html')) {
        const ok = await serveFile(res, target, STATIC_MIME[path.extname(target).toLowerCase()]);
        if (ok) return;
      }
    }
    return sendJson(res, 404, { ok: false, error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: { code: 'INTERNAL_ERROR', message: String(err?.message || 'Internal error') } });
  }
});

server.requestTimeout = 30_000;
server.headersTimeout = 15_000;
server.listen(PORT, HOST, () => {
  console.log(`gallery-upload listening on http://${HOST}:${PORT}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { db.close(); } catch { /* ignore */ }
    server.close(() => process.exit(0));
  });
}
