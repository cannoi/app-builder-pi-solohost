/**
 * App Builder Core Zero-Build Server (`templates/_core/src/server.js`):
 * - Node HTTP + built-in SQLite (/data/app.db) + Blueprint-driven CRUD + Backup/Restore
 * - Binds 0.0.0.0:PORT (default 8080) cleanly for SoloHost
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openAppDatabase } from './db.js';
import { validatePayload } from './validate.js';
import { hashPassword, verifyPassword, signSessionCookie, readSessionFromRequest, clearSessionCookie } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

function readJsonSafe(filePath, fallback = null) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return fallback; }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const LEVEL_RANK = { error: 0, warn: 1, info: 2, debug: 3 };
const LOG_LEVEL = String(process.env.LOG_LEVEL || 'info').toLowerCase();

function log(level, event, data = {}) {
  if ((LEVEL_RANK[level] ?? 2) > (LEVEL_RANK[LOG_LEVEL] ?? 2)) return;
  console.log(JSON.stringify({ ts: new Date().toISOString(), level, event, ...data }));
}

function sendJson(res, status, data, headers = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error('Invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

const PRESET_CSS = {
  'clinical-calm': { bg: '#f4f8f9', surface: '#ffffff', surfaceMuted: '#e6eff2', text: '#0f2329', textMuted: '#3e5962', border: '#cbdce1', primary: '#0b6e78', primaryContrast: '#ffffff', accent: '#0f766e' },
  'commerce-warm': { bg: '#faf6f2', surface: '#ffffff', surfaceMuted: '#f1e7dc', text: '#1f1610', textMuted: '#5b473a', border: '#dfd0c2', primary: '#b45309', primaryContrast: '#ffffff', accent: '#0f766e' },
  'education-crisp': { bg: '#f5f6fb', surface: '#ffffff', surfaceMuted: '#e8ebf7', text: '#13172b', textMuted: '#464d6d', border: '#cdd4ec', primary: '#3730a3', primaryContrast: '#ffffff', accent: '#0284c7' },
  'hospitality-bistro': { bg: '#fbf7f4', surface: '#ffffff', surfaceMuted: '#f2e6df', text: '#241414', textMuted: '#5f4343', border: '#e1c8c0', primary: '#881337', primaryContrast: '#ffffff', accent: '#3f6212' },
  'fintech-ledger': { bg: '#f2f7f5', surface: '#ffffff', surfaceMuted: '#e2ede9', text: '#0d1f19', textMuted: '#3a574d', border: '#c3d9d0', primary: '#047857', primaryContrast: '#ffffff', accent: '#0369a1' },
  'community-vibrant': { bg: '#f6f5fc', surface: '#ffffff', surfaceMuted: '#eae8f8', text: '#18142b', textMuted: '#4c4669', border: '#d2ceec', primary: '#6d28d9', primaryContrast: '#ffffff', accent: '#0891b2' },
  'productivity-slate': { bg: '#f5f7fa', surface: '#ffffff', surfaceMuted: '#e8edf3', text: '#0f172a', textMuted: '#475569', border: '#cbd5e1', primary: '#1d4ed8', primaryContrast: '#ffffff', accent: '#0d9488' },
  'publishing-editorial': { bg: '#f8f7f4', surface: '#ffffff', surfaceMuted: '#edeae4', text: '#1c1917', textMuted: '#57534e', border: '#d6d3cd', primary: '#292524', primaryContrast: '#ffffff', accent: '#9a3412' },
  'arcade-neon': { bg: '#f3f4fb', surface: '#ffffff', surfaceMuted: '#e4e7f7', text: '#111329', textMuted: '#43486e', border: '#c7ccf0', primary: '#4f46e5', primaryContrast: '#ffffff', accent: '#be185d' },
  'solo-modern': { bg: '#f4f6fb', surface: '#ffffff', surfaceMuted: '#e7ebf5', text: '#111827', textMuted: '#475569', border: '#cbd5e1', primary: '#4338ca', primaryContrast: '#ffffff', accent: '#0f766e' },
};

export function createAppServer({ dataDir = undefined } = {}) {
  const blueprint = readJsonSafe(path.join(ROOT_DIR, 'metadata', 'blueprint.json'), null);
  const templateMeta = readJsonSafe(path.join(ROOT_DIR, 'template.json'), {});
  const seedPayload = readJsonSafe(path.join(ROOT_DIR, 'data', 'seed.json'), {});
  const repo = openAppDatabase({ dataDir, blueprint });

  const entities = Array.isArray(blueprint?.entities) && blueprint.entities.length
    ? blueprint.entities
    : [{
        name: 'items',
        label: 'Records',
        fields: [
          { name: 'name', label: 'Name', type: 'text', required: true },
          { name: 'status', label: 'Status', type: 'enum', options: ['active', 'pending', 'done'], required: false, default: 'active' },
          { name: 'notes', label: 'Notes', type: 'textarea', required: false },
        ],
      }];
  const primaryEntity = entities[0];

  // Language-aware initial sample seeding (runs once cleanly per empty entity table)
  const appLang = process.env.DEFAULT_LANG || blueprint?.languages?.[0] || 'en';
  for (const ent of entities) {
    const localized = seedPayload?.[appLang]?.[ent.name] || seedPayload?.en?.[ent.name] || seedPayload?.[ent.name] || [];
    if (Array.isArray(localized) && localized.length) {
      repo.seedIfEmpty(ent.name, localized);
    }
  }

  // Optional default admin user when Blueprint requires authentication
  if (blueprint?.security?.authRequired) {
    const hasUsers = repo.db.prepare('SELECT COUNT(*) AS cnt FROM app_users').get();
    if (!hasUsers?.cnt) {
      const defaultPass = process.env.ADMIN_PASSWORD || 'admin1234';
      repo.db.prepare('INSERT INTO app_users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('usr_admin', 'admin', hashPassword(defaultPass), blueprint.roles?.[0]?.id || 'owner', new Date().toISOString());
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      const pathname = decodeURIComponent(url.pathname);
      const method = (req.method || 'GET').toUpperCase();

      // 1. Health & Readiness probes
      if (method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, { ok: true, service: process.env.APP_NAME || blueprint?.appName || templateMeta?.name || 'SoloHost App' });
      }
      if (method === 'GET' && pathname === '/ready') {
        const dbOk = repo.ping();
        return sendJson(res, dbOk ? 200 : 503, { ok: dbOk, db: dbOk ? 'ready' : 'error', dbPath: repo.dbPath });
      }

      // 2. Meta & Design info
      if (method === 'GET' && pathname === '/api/meta') {
        const savedPreset = repo.getSetting('designPreset', blueprint?.designPreset || 'solo-modern');
        const savedLang = repo.getSetting('lang', appLang);
        return sendJson(res, 200, {
          ok: true,
          appName: process.env.APP_NAME || blueprint?.appName || templateMeta?.name || 'SoloHost App',
          blueprint: blueprint || { appName: process.env.APP_NAME || 'SoloHost App', entities, screens: [] },
          entities,
          designPreset: savedPreset,
          presets: Object.keys(PRESET_CSS),
          defaultLang: savedLang,
          authRequired: Boolean(blueprint?.security?.authRequired),
        });
      }

      // Zero-AI 1-click theme preset switch
      if (method === 'POST' && pathname === '/api/design-preset') {
        const body = await readBody(req);
        const presetId = PRESET_CSS[body.presetId] ? body.presetId : 'solo-modern';
        repo.setSetting('designPreset', presetId);
        return sendJson(res, 200, { ok: true, presetId, tokens: PRESET_CSS[presetId], aiCalls: 0 });
      }

      // 3. Optional Auth endpoints
      if (method === 'POST' && pathname === '/api/auth/login') {
        const body = await readBody(req);
        const user = repo.db.prepare('SELECT * FROM app_users WHERE username = ?').get(String(body.username || ''));
        if (!user || !verifyPassword(body.password || '', user.password_hash)) {
          return sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Invalid username or password', fields: { password: 'Invalid credentials' } } });
        }
        return sendJson(res, 200, { ok: true, user: { id: user.id, username: user.username, role: user.role } }, {
          'Set-Cookie': signSessionCookie({ id: user.id, username: user.username, role: user.role }),
        });
      }
      if (method === 'POST' && pathname === '/api/auth/logout') {
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
      }
      if (method === 'GET' && pathname === '/api/auth/me') {
        const session = readSessionFromRequest(req);
        return sendJson(res, 200, { ok: true, user: session });
      }

      // Guard write routes if authRequired
      const requiresAuth = Boolean(blueprint?.security?.authRequired);
      const isApiWrite = pathname.startsWith('/api/') && !pathname.startsWith('/api/auth/') && method !== 'GET';
      if (requiresAuth && isApiWrite) {
        const session = readSessionFromRequest(req);
        if (!session) {
          return sendJson(res, 401, { error: { code: 'AUTH_REQUIRED', message: 'Authentication required', fields: {} } });
        }
      }

      // 4. Backup & Restore
      if (method === 'GET' && pathname === '/api/backup') {
        return sendJson(res, 200, repo.exportBackup(), {
          'Content-Disposition': 'attachment; filename="solohost-backup.json"',
        });
      }
      if (method === 'POST' && pathname === '/api/restore') {
        const body = await readBody(req, 8 * 1024 * 1024);
        try {
          const out = repo.restoreBackup(body);
          return sendJson(res, 200, out);
        } catch (err) {
          return sendJson(res, 400, { error: { code: err.code || 'INVALID_BACKUP', message: err.message, fields: {} } });
        }
      }

      // 5. Entity CRUD (/api/items aliases primary entity; /api/:entity routes any blueprint entity)
      const apiMatch = /^\/api\/([a-z0-9_-]+)(?:\/([^/]+))?$/i.exec(pathname);
      if (apiMatch && !['meta', 'backup', 'restore', 'design-preset', 'auth'].includes(apiMatch[1])) {
        const rawEntity = apiMatch[1];
        const recordId = apiMatch[2] || null;
        const targetEntity = rawEntity === 'items'
          ? primaryEntity
          : (entities.find((e) => e.name === rawEntity) || null);

        if (!targetEntity) {
          return sendJson(res, 404, { error: { code: 'UNKNOWN_ENTITY', message: `Unknown resource: ${rawEntity}`, fields: {} } });
        }

        if (method === 'GET' && !recordId) {
          const out = repo.listRecords(targetEntity.name, {
            q: url.searchParams.get('q') || '',
            status: url.searchParams.get('status') || '',
            sort: url.searchParams.get('sort') || 'updated_desc',
            page: url.searchParams.get('page') || 1,
            pageSize: url.searchParams.get('pageSize') || 20,
          });
          return sendJson(res, 200, { ...out, stats: repo.stats(targetEntity.name) });
        }

        if (method === 'GET' && recordId) {
          const item = repo.getRecord(targetEntity.name, recordId);
          if (!item) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Record not found', fields: {} } });
          return sendJson(res, 200, { item });
        }

        if (method === 'POST' && !recordId) {
          const body = await readBody(req);
          const check = validatePayload(targetEntity, body, { partial: false });
          if (!check.ok) return sendJson(res, 400, { error: check.error });
          const created = repo.createRecord(targetEntity.name, body);
          return sendJson(res, 201, { item: created });
        }

        if ((method === 'PUT' || method === 'PATCH') && recordId) {
          const body = await readBody(req);
          const check = validatePayload(targetEntity, body, { partial: true });
          if (!check.ok) return sendJson(res, 400, { error: check.error });
          const updated = repo.updateRecord(targetEntity.name, recordId, body);
          if (!updated) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Record not found', fields: {} } });
          return sendJson(res, 200, { item: updated });
        }

        if (method === 'DELETE' && recordId) {
          const deleted = repo.deleteRecord(targetEntity.name, recordId);
          if (!deleted) return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Record not found', fields: {} } });
          return sendJson(res, 200, { ok: true, id: recordId });
        }
      }

      // 6. Static assets
      let relPath = pathname === '/' ? '/index.html' : pathname;
      const resolved = path.resolve(PUBLIC_DIR, `.${relPath}`);
      if (resolved.startsWith(PUBLIC_DIR) && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        const ext = path.extname(resolved).toLowerCase();
        let body = fs.readFileSync(resolved);
        if (ext === '.html') {
          const appName = process.env.APP_NAME || blueprint?.appName || templateMeta?.name || 'SoloHost App';
          const langAttr = appLang || 'en';
          const dirAttr = langAttr === 'ar' ? 'rtl' : 'ltr';
          body = Buffer.from(
            body.toString('utf8')
              .replace(/\{\{APP_NAME\}\}/g, appName)
              .replace(/<html lang="[^"]*" dir="[^"]*">/, `<html lang="${langAttr}" dir="${dirAttr}">`),
            'utf8',
          );
        }
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        return res.end(body);
      }

      return sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Endpoint not found', fields: {} } });
    } catch (err) {
      log('error', 'request_error', { message: err?.message });
      return sendJson(res, err?.status || 500, {
        error: { code: 'SERVER_ERROR', message: err?.message || 'Internal error', fields: {} },
      });
    }
  });

  return { server, repo };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const HOST = process.env.HOST || process.env.BIND || '0.0.0.0';
  const PORT = Number(process.env.PORT || 8080);
  const { server, repo } = createAppServer();
  server.listen(PORT, HOST, () => {
    log('info', 'server_listening', { host: HOST, port: PORT, dbPath: repo.dbPath });
  });
  const shutdown = () => {
    server.close(() => {
      repo.close();
      process.exit(0);
    });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
