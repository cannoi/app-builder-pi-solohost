import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAccessAuthEnabled,
  isPublicAccessPath,
  isAllowedRequestHost,
  isSameOriginMutationAllowed,
  checkRequestAccess,
  verifySubmittedPassword,
  createAccessSessionToken,
  buildAccessSetCookie,
  renderAccessLoginPage,
  getAccessPassword,
} from './security/access-auth.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.zip': 'application/zip',
};

export function createApp() {
  const routes = [];

  function add(method, route, handler) {
    const { regex, keys } = compile(route);
    routes.push({ method, regex, keys, handler, route });
  }

  const app = {
    get: (r, h) => add('GET', r, h),
    post: (r, h) => add('POST', r, h),
    put: (r, h) => add('PUT', r, h),
    patch: (r, h) => add('PATCH', r, h),
    delete: (r, h) => add('DELETE', r, h),
    options: (r, h) => add('OPTIONS', r, h),
    use() {},
    async handle(req, res) {
      const url = new URL(req.url, 'http://localhost');
      req.path = url.pathname;
      req.query = Object.fromEntries(url.searchParams);
      if (['POST', 'PUT', 'PATCH'].includes(req.method)) {
        const raw = await readBody(req);
        req.rawBody = raw;
        req.body = parseBody(req, raw);
      } else {
        req.body = {};
      }
      wrapRes(res);
      for (const route of routes) {
        if (route.method !== req.method) continue;
        const m = url.pathname.match(route.regex);
        if (!m) continue;
        req.params = {};
        route.keys.forEach((k, i) => { req.params[k] = decodeURIComponent(m[i + 1]); });
        try {
          await route.handler(req, res);
        } catch (err) {
          if (!res.headersSent) {
            const requestedStatus = Number(err?.statusCode);
            const status = requestedStatus >= 400 && requestedStatus <= 599 ? requestedStatus : 500;
            res.status(status).json({
              error: err.message || 'Something went wrong. Try again.',
              ...(err?.code ? { code: String(err.code) } : {}),
            });
          }
        }
        return;
      }
      res.status(404).json({ error: 'Not found' });
    },
  };
  return app;
}

export function listen(app, { port, bind, publicDir, log, preview = null, cfg = null }) {
  const resolvedPublic = resolvePublicDir(publicDir);
    const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    // 1.8.1: same-origin only — no reflective CORS / credentials (SoloHost is loopback)
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    try {
      const url = new URL(req.url, 'http://localhost');
      req.path = url.pathname;

      if (!isAllowedRequestHost(req, cfg)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Host header is not allowed. Configure BUILDER_ALLOWED_HOSTS if accessing via a custom domain.' }));
        return;
      }

      if (!isSameOriginMutationAllowed(req)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ error: 'Cross-site mutation rejected by CSRF protection.', reason: 'cross_origin_mutation' }));
        return;
      }

      // 1.8.4: allow SoloHost gateway/LAN/IP hosts, block DNS-rebinding & cross-site CSRF even when password auth is off.
      if (url.pathname === '/api/auth/status' && req.method === 'GET') {
        const access = checkRequestAccess(req, cfg);
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ passwordRequired: isAccessAuthEnabled(cfg), authenticated: access.ok }));
        return;
      }
      if (url.pathname === '/api/auth/login' && req.method === 'POST') {
        if (!isAccessAuthEnabled(cfg)) {
          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: true, passwordRequired: false }));
          return;
        }
        const raw = await readBody(req);
        const body = parseBody(req, raw);
        if (!verifySubmittedPassword(body?.password, cfg)) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, error: 'Incorrect password.' }));
          return;
        }
        const token = createAccessSessionToken(getAccessPassword(cfg));
        res.setHeader('Set-Cookie', buildAccessSetCookie(token, req));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true, passwordRequired: true }));
        return;
      }
      if (url.pathname === '/api/auth/logout' && req.method === 'POST') {
        res.setHeader('Set-Cookie', buildAccessSetCookie('', req, { clear: true }));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (isAccessAuthEnabled(cfg) && !isPublicAccessPath(url.pathname)) {
        const access = checkRequestAccess(req, cfg);
        if (!access.ok) {
          const isApi = url.pathname.startsWith('/api/') || url.pathname.startsWith('/preview/') || url.pathname.startsWith('/downloads/');
          if (isApi) {
            res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end(JSON.stringify({ error: 'Authentication required.', reason: access.reason || 'unauthorized' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(renderAccessLoginPage());
          return;
        }
      }

      if (preview && url.pathname.startsWith('/preview/')) {
        await preview(req, res, url);
        return;
      }
      if ((req.method === 'GET' || req.method === 'HEAD') && serveUi(resolvedPublic, url.pathname, res, req.method === 'HEAD')) return;
      await app.handle(req, res);
    } catch (err) {
      // Root-cause fix for the ERR_EMPTY_RESPONSE / white-screen preview bug:
      // this top-level handler previously had no catch, so any error thrown or
      // rejected while proxying a preview (a race on project/runtime metadata,
      // an upstream connection edge case, etc.) crashed the request with zero
      // bytes ever sent — the browser reports that as ERR_EMPTY_RESPONSE, i.e.
      // a white screen with no way back. Every request now always gets a real
      // HTTP response, and the preview case gets a page with a way back to Builder.
      log?.error?.('Unhandled request error', { path: req.url, error: err?.message });
      if (!res.headersSent) {
        const isPreview = req.url?.startsWith('/preview/');
        const code = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 502;
        const headers = { 'Content-Type': isPreview ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8' };
        if (code === 413) headers.Connection = 'close';
        res.writeHead(code, headers);
        res.end(isPreview ? previewErrorPage() : JSON.stringify({ error: code === 413 ? (err.message || 'Request body too large') : 'Something went wrong. Try again.' }));
      } else {
        try { res.end(); } catch {}
      }
    }
  });
  server.listen(port, bind, () => {
    log?.info?.('Pi App Factory ready', {
      port,
      bind,
      ui: `http://${bind === '0.0.0.0' ? '127.0.0.1' : bind}:${port}/`,
      publicDir: resolvedPublic,
    });
  });
  return server;
}

function previewErrorPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Preview error</title>
<style>body{font-family:system-ui;background:#0e1116;color:#e8eef6;margin:0;padding:32px}a{color:#8b7cff}</style>
</head><body><h1>Preview error</h1><p>The preview could not load. Go back to chat and tap ▶ Run again.</p><p><a href="/">← Back to App Builder</a></p>
<script>setTimeout(function(){ try { if (window.top === window.self) window.location.href = '/'; } catch (e) {} }, 4000);</script>
</body></html>`;
}

function resolvePublicDir(publicDir) {
  const candidates = [
    publicDir,
    path.resolve(process.cwd(), 'public'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public'),
    '/app/public',
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) return dir;
  }
  return publicDir || path.resolve(process.cwd(), 'public');
}

function serveUi(publicDir, pathname, res, headOnly = false) {
  if (pathname.startsWith('/api') || pathname === '/health' || pathname === '/ready') return false;
  if (pathname === '/' || pathname === '/ui' || pathname === '/index.html') {
    const index = path.join(publicDir, 'index.html');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    if (headOnly) { res.end(); return true; }
    if (fs.existsSync(index)) fs.createReadStream(index).pipe(res);
    else res.end(FALLBACK_UI);
    return true;
  }
  return serveStatic(publicDir, pathname, res, headOnly);
}

const FALLBACK_UI = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Pi App Factory</title>
<style>body{font-family:system-ui;background:#0e1116;color:#e8eef6;margin:0;padding:24px}a,button{color:#fff;background:#5b4dff;border:0;border-radius:12px;padding:12px 16px;text-decoration:none;display:inline-block;margin-top:12px}</style></head>
<body><h1>App Builder — Pi SoloHost</h1><p>The main UI file is missing from this image. The API is still running.</p>
<p><a href="/health">Open health</a></p></body></html>`;

function serveStatic(publicDir, pathname, res, headOnly = false) {
  if (pathname === '/') return false;
  const rel = pathname.replace(/\\/g, '/').replace(/^\/+/, '');
  const segments = rel.split('/');
  if (!rel || rel.includes('\0') || segments.includes('..')) return false;
  // Block serving internal uploaded prompts/assets and dotfiles publicly over HTTP
  if (segments.some((s) => s.startsWith('.'))) return false;
  if (rel.toLowerCase().startsWith('assets/aistudio/')) return false;
  const resolvedRoot = path.resolve(publicDir);
  const file = path.resolve(resolvedRoot, rel);
  if (!file.startsWith(resolvedRoot + path.sep)) return false;
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return false;
  const stat = fs.statSync(file);
  const ext = path.extname(file).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
  };
  if (ext === '.zip') {
    headers['Content-Disposition'] = `attachment; filename="${path.basename(file).replace(/[^a-zA-Z0-9._-]/g, '_')}"`;
    headers['Cache-Control'] = 'no-store';
  }
  res.writeHead(200, headers);
  if (headOnly) { res.end(); return true; }
  fs.createReadStream(file).pipe(res);
  return true;
}

function compile(route) {
  const keys = [];
  const pattern = route.replace(/\/:([^/]+)/g, (_, k) => {
    keys.push(k);
    return '/([^/]+)';
  }).replace(/\*$/, '(.*)');
  return { regex: new RegExp(`^${pattern}$`), keys };
}

function wrapRes(res) {
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (obj) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(obj));
  };
}

function readBody(req) {
  const ctype = String(req?.headers?.['content-type'] || '').toLowerCase();
  const isMultipart = ctype.includes('multipart/form-data');
  const maxBytes = isMultipart ? 80 * 1024 * 1024 : 4 * 1024 * 1024;
  const tooLargeErr = () => Object.assign(new Error(isMultipart ? 'Upload too large' : 'Request body too large'), { statusCode: 413 });
  const contentLength = Number(req?.headers?.['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    return Promise.reject(tooLargeErr());
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.resume();
        reject(tooLargeErr());
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (err) => { if (!settled) { settled = true; reject(err); } });
  });
}

function parseBody(req, raw) {
  const type = String(req.headers['content-type'] || '');
  if (type.includes('application/json')) {
    try { return JSON.parse(raw.toString('utf8') || '{}'); } catch { return {}; }
  }
  if (type.includes('multipart/form-data')) {
    return parseMultipart(type, raw);
  }
  return {};
}

function parseMultipart(type, raw) {
  const m = type.match(/boundary=([^;]+)/i);
  if (!m) return {};
  const boundary = Buffer.from(`--${m[1].trim()}`);
  const parts = splitBuffer(raw, boundary);
  const out = { file: null, files: [] };
  for (const part of parts) {
    const idx = indexOf(part, Buffer.from('\r\n\r\n'));
    if (idx < 0) continue;
    const head = part.slice(0, idx).toString('utf8');
    let body = part.slice(idx + 4);
    if (body.slice(-2).toString() === '\r\n') body = body.slice(0, -2);
    const name = /name="([^"]+)"/.exec(head)?.[1];
    const filename = /filename="([^"]+)"/.exec(head)?.[1];
    if (filename) { const item = { originalname: filename, buffer: body, mimetype: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1]?.trim() || 'application/octet-stream' }; out.files.push(item); if (!out.file) out.file = item; }
    else if (name) out[name] = body.toString('utf8');
  }
  return out;
}

function splitBuffer(buf, sep) {
  const parts = [];
  let start = 0;
  while (start < buf.length) {
    const i = indexOf(buf, sep, start);
    if (i < 0) break;
    if (i > start) parts.push(buf.slice(start, i));
    start = i + sep.length;
  }
  return parts;
}

function indexOf(buf, seq, from = 0) {
  return buf.indexOf(seq, from);
}

export async function exists(p) {
  try { await fsp.access(p); return true; } catch { return false; }
}
