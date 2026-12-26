/**
 * Zero-dependency Authentication & RBAC using built-in node:crypto (scrypt + HMAC cookies).
 * Avoids native bcrypt modules that break under --ignore-scripts.
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

const SESSION_COOKIE = 'app_session';
const SECRET = process.env.SESSION_SECRET || randomBytes(32).toString('hex');

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  const derived = scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hex, 'hex');
  if (derived.length !== expected.length) return false;
  return timingSafeEqual(derived, expected);
}

export function signSessionCookie(payload = {}) {
  const data = Buffer.from(JSON.stringify({ ...payload, iat: Date.now() })).toString('base64url');
  const sig = createHmac('sha256', SECRET).update(data).digest('base64url');
  return `${SESSION_COOKIE}=${data}.${sig}; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`;
}

export function readSessionFromRequest(req) {
  const cookieHeader = String(req.headers?.cookie || '');
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k !== SESSION_COOKIE) continue;
    const raw = rest.join('=');
    const [data, sig] = raw.split('.');
    if (!data || !sig) return null;
    const expectedSig = createHmac('sha256', SECRET).update(data).digest('base64url');
    if (sig !== expectedSig) return null;
    try {
      return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
  }
  return null;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}
