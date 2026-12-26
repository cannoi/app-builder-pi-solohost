/**
 * Optional simple self-hosted auth helpers for generated apps.
 * Not auto-injected unless the user/agent requests login.
 */
export const SIMPLE_AUTH_ROUTES_HINT = `
// Optional routes (Express):
// POST /api/auth/register { email, password }
// POST /api/auth/login    { email, password }
// POST /api/auth/logout
// GET  /api/auth/me
// Store password hashes only (scrypt/bcrypt). Data under ./data/
`;

export const SIMPLE_AUTH_DATA_DIR = 'data';

export function shouldOfferAuth(idea = '') {
  const s = String(idea || '');
  if (/(?:^|[^\p{L}])(login|sign[\s-]*up|register|password|auth(?:entication|orization)?)(?:$|[^\p{L}])/iu.test(s)) {
    return true;
  }
  // Vietnamese (with/without diacritics)
  if (/đăng\s*nhập|dang\s*nhap|tài\s*khoản|tai\s*khoan|mật\s*khẩu|mat\s*khau|đăng\s*ký|dang\s*ky/i.test(s)) {
    return true;
  }
  return false;
}

export default {
  SIMPLE_AUTH_ROUTES_HINT,
  SIMPLE_AUTH_DATA_DIR,
  shouldOfferAuth,
};
