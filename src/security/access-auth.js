/**
 * Optional server-side access gate for BUILDER_ACCESS_PASSWORD / ACCESS_PASSWORD.
 * - When unset/empty: auth is disabled so local-first dev and single-user setups work seamlessly.
 * - When set: protects /api/*, /preview/*, and /downloads/* while keeping /health and /ready open
 *   for Docker/SoloHost healthchecks. Uses SHA-256 + timingSafeEqual and HMAC-signed session tokens.
 */
import crypto from 'node:crypto';

export const ACCESS_COOKIE_NAME = 'pab_access';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EPHEMERAL_SIGNING_KEY = crypto.randomBytes(32);

function signingKey() {
  const envKey = process.env.BUILDER_SESSION_SECRET || '';
  if (envKey.length >= 16) {
    return crypto.createHash('sha256').update(envKey).digest();
  }
  return EPHEMERAL_SIGNING_KEY;
}

function safeEqualText(a, b) {
  const da = crypto.createHash('sha256').update(String(a || '')).digest();
  const db = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(da, db);
}

export function getAccessPassword(cfg = null) {
  return String(cfg?.accessPassword || process.env.BUILDER_ACCESS_PASSWORD || process.env.ACCESS_PASSWORD || '').trim();
}

export function isAccessAuthEnabled(cfg = null) {
  return getAccessPassword(cfg).length > 0;
}

export function createAccessSessionToken(password) {
  const exp = Date.now() + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(12).toString('base64url');
  const payload = `${exp}.${nonce}`;
  const sig = crypto
    .createHmac('sha256', signingKey())
    .update(`${payload}.${crypto.createHash('sha256').update(password).digest('hex')}`)
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyAccessSessionToken(token, password) {
  if (!token || !password) return false;
  const parts = String(token).split('.');
  if (parts.length !== 3) return false;
  const [expRaw, nonce, sig] = parts;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp < Date.now() || !nonce || !sig) return false;
  const payload = `${expRaw}.${nonce}`;
  const expected = crypto
    .createHmac('sha256', signingKey())
    .update(`${payload}.${crypto.createHash('sha256').update(password).digest('hex')}`)
    .digest('base64url');
  return safeEqualText(sig, expected);
}

export function parseCookieHeader(cookieHeader = '') {
  const out = {};
  for (const part of String(cookieHeader || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function isHttpsRequest(req) {
  const xfProto = String(req?.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (xfProto === 'https') return true;
  return Boolean(req?.socket?.encrypted);
}

export function buildAccessSetCookie(token, req, { clear = false } = {}) {
  const maxAge = clear ? 0 : Math.floor(SESSION_TTL_MS / 1000);
  const val = clear ? '' : encodeURIComponent(token);
  const parts = [`${ACCESS_COOKIE_NAME}=${val}`, 'Path=/', 'HttpOnly', `Max-Age=${maxAge}`];
  if (isHttpsRequest(req)) {
    parts.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    parts.push('SameSite=Lax');
  }
  return parts.join('; ');
}

function parseHostnameFromHeader(hostHeader = '') {
  const raw = String(hostHeader || '').split(',')[0].trim().toLowerCase();
  if (!raw || /[\s/@\\]/.test(raw)) return null;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    return end > 1 ? raw.slice(1, end) : null;
  }
  const colon = raw.indexOf(':');
  return colon > 0 ? raw.slice(0, colon) : raw;
}

function isIpLiteral(hostname = '') {
  return /^(?:\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname.includes(':');
}

export function isAllowedRequestHost(req, cfg = null) {
  if (process.env.BUILDER_TRUST_ALL_HOSTS === '1') return true;
  const rawHost = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim().toLowerCase();
  if (!rawHost) return true; // internal synthetic/mock req without Host header in unit tests
  if (/[\s/@\\]/.test(rawHost)) return false;
  const hostname = parseHostnameFromHeader(rawHost);
  if (!hostname) return false;

  const configuredRaw = String(cfg?.security?.allowedHosts || process.env.BUILDER_ALLOWED_HOSTS || '').trim();
  if (configuredRaw) {
    const allowed = configuredRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (['localhost', '127.0.0.1', '::1'].includes(hostname)) return true;
    return allowed.some((pattern) => {
      if (pattern.startsWith('*.')) {
        const suffix = pattern.slice(1);
        return hostname.endsWith(suffix) && hostname.length > suffix.length;
      }
      return hostname === pattern || rawHost === pattern;
    });
  }

  // Loopback, LAN IPs, single-label SoloHost/mDNS hostnames, and trusted local suffixes
  if (
    hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname === '127.0.0.1'
    || hostname === '::1'
    || isIpLiteral(hostname)
    || !hostname.includes('.')
    || hostname.endsWith('.local')
    || hostname.endsWith('.lan')
    || hostname.endsWith('.internal')
    || hostname.endsWith('.home.arpa')
    || hostname.endsWith('.ts.net')
    || hostname.endsWith('.run.app')
  ) {
    return true;
  }

  // Proxied traffic via SoloHost / Cloud Run reverse proxy carries forwarded headers
  if (req?.headers?.['x-forwarded-host'] || req?.headers?.['x-forwarded-proto'] || req?.headers?.forwarded) {
    return true;
  }

  return false;
}

export function isSameOriginMutationAllowed(req) {
  const method = String(req?.method || 'GET').toUpperCase();
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) return true;

  const secFetchSite = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;

  const host = String(req?.headers?.['x-forwarded-host'] || req?.headers?.host || '').split(',')[0].trim().toLowerCase();
  const origin = String(req?.headers?.origin || '').trim();
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (!host) return false;
      return originHost === host;
    } catch {
      return false;
    }
  }

  const referer = String(req?.headers?.referer || '').trim();
  if (referer) {
    try {
      const refHost = new URL(referer).host.toLowerCase();
      if (host && refHost !== host) return false;
    } catch {
      return false;
    }
  }

  return true;
}

export function checkRequestAccess(req, cfg = null) {
  const password = getAccessPassword(cfg);
  if (!password) return { ok: true, required: false, method: 'none' };

  const authHeader = String(req?.headers?.authorization || '').trim();
  if (/^bearer\s+/i.test(authHeader)) {
    const candidate = authHeader.replace(/^bearer\s+/i, '').trim();
    if (safeEqualText(candidate, password) || verifyAccessSessionToken(candidate, password)) {
      return { ok: true, required: true, method: 'bearer' };
    }
  }

  const headerPass = String(req?.headers?.['x-builder-access'] || '').trim();
  if (headerPass && safeEqualText(headerPass, password)) {
    return { ok: true, required: true, method: 'header' };
  }

  const cookies = parseCookieHeader(req?.headers?.cookie || '');
  const cookieToken = cookies[ACCESS_COOKIE_NAME] || '';
  if (cookieToken && verifyAccessSessionToken(cookieToken, password)) {
    if (!isSameOriginMutationAllowed(req)) {
      return { ok: false, required: true, reason: 'cross_origin_mutation' };
    }
    return { ok: true, required: true, method: 'cookie' };
  }

  return { ok: false, required: true, reason: 'unauthorized' };
}

export function isPublicAccessPath(pathname = '/') {
  const p = String(pathname || '/');
  if (p === '/health' || p === '/ready') return true;
  if (p === '/api/auth/status' || p === '/api/auth/login' || p === '/api/auth/logout') return true;
  if (p === '/favicon.ico' || p === '/ai-icon.png' || p === '/manifest.json') return true;
  return false;
}

export function verifySubmittedPassword(candidate, cfg = null) {
  const password = getAccessPassword(cfg);
  if (!password) return false;
  return safeEqualText(String(candidate || ''), password);
}

export function renderAccessLoginPage(errorMsg = '') {
  const safeErr = String(errorMsg || '').replace(/[<>&"']/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;' }[ch]));
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>App Builder — Sign In</title>
<style>
  *{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;font-family:system-ui,-apple-system,sans-serif;background:#0e1116;color:#e8eef6;padding:20px}
  form{width:100%;max-width:360px;background:#161b22;border:1px solid #2b3340;border-radius:16px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,.45)}
  h1{margin:0 0 8px;font-size:20px}p{margin:0 0 18px;font-size:13px;color:#9aa7b8;line-height:1.45}
  label{display:block;font-size:12px;color:#c7d2e0;margin-bottom:6px}
  input{width:100%;padding:11px 12px;border-radius:10px;border:1px solid #334052;background:#0e1116;color:#e8eef6;font-size:14px;outline:none}
  input:focus{border-color:#6e63ff}
  button{width:100%;margin-top:14px;padding:11px 14px;border:0;border-radius:10px;background:#5b4dff;color:#fff;font-weight:600;font-size:14px;cursor:pointer}
  .err{margin-top:12px;font-size:12px;color:#ff8f8f;min-height:16px}
</style></head><body>
<form id="loginForm">
  <h1>App Builder — Pi SoloHost</h1>
  <p>Enter the access password configured for this Builder instance.</p>
  <label for="pw">Access password</label>
  <input id="pw" name="password" type="password" autocomplete="current-password" required autofocus>
  <button type="submit">Unlock workspace</button>
  <div class="err" id="err">${safeErr}</div>
</form>
<script>
document.getElementById('loginForm').addEventListener('submit', async function (e) {
  e.preventDefault();
  var err = document.getElementById('err');
  err.textContent = '';
  try {
    var r = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({ password: document.getElementById('pw').value })
    });
    if (r.ok) { window.location.reload(); return; }
    var d = await r.json().catch(function () { return {}; });
    err.textContent = d.error || 'Incorrect password.';
  } catch (ex) { err.textContent = 'Connection failed. Try again.'; }
});
</script></body></html>`;
}
