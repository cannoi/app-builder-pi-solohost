/**
 * Short rulebook injected into AI Panel/Builder prompts when Pi integration is requested.
 * Keep compact to save tokens.
 */
export const PI_SDK_RULEBOOK_SNIPPET = `
PI SOLOHOST + PI SDK v2.0 (mandatory when app uses Pi login/payments):
1) Server bind HOST=0.0.0.0 PORT=8080 (never 127.0.0.1 only).
2) CSP frame-ancestors: 'self' https://sandbox.minepi.com https://*.pinet.com https://app-cdn.minepi.com — do NOT set X-Frame-Options DENY/SAMEORIGIN on product routes.
3) GET /validation-key.txt → text/plain body = process.env.PI_VALIDATION_KEY only.
4) Frontend: load https://sdk.minepi.com/pi-sdk.js; Pi.init({ version:"2.0", sandbox: PI_SANDBOX }); use PiConnector if present.
5) Auth: Pi.authenticate(['username','payments'], onIncompletePaymentFound) then POST /api/pi/auth with accessToken; never trust client-only user.
6) Payments: createPayment callbacks → POST /api/pi/payments/approve, /complete, /incomplete; unlock paid features ONLY after /complete 200.
7) PI_API_KEY only on server (.env); never in frontend bundles.
8) Prefer existing vendor files under public/pi-connector.js and server/pi-*.js — do not reinvent.
9) MUST show a visible login control (id=pi-login-btn or text Sign in with Pi / Đăng nhập Pi). Commented pi-auth stubs are NOT integration.
10) After coding, run verifyPiIntegration — missing button or /api/pi mount is a FAIL.
`.trim();

export function wantsPiIntegration(text = '') {
  const s = String(text || '');
  return /\bpi\s*network\b/i.test(s)
    || /\bpi\s*sdk\b/i.test(s)
    || /\bpi\s*login\b/i.test(s)
    || /\bpi\s*auth\b/i.test(s)
    || /\bpi\s*pay/i.test(s)
    || /thanh\s*toán\s*pi/i.test(s)
    || /đăng\s*nhập\s*pi/i.test(s)
    || /\bminepi\b/i.test(s)
    || /\bcreatePayment\b/i.test(s)
    || /Pi\.authenticate/i.test(s);
}

export default { PI_SDK_RULEBOOK_SNIPPET, wantsPiIntegration };
