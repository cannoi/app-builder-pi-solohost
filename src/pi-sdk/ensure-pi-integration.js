/**
 * Ensure Pi Network SDK integration is COMPLETE and visible in product apps.
 * Fail-proof for vanilla Express + public/index.html apps (App Builder default).
 * Never overwrites existing user logic; only injects missing pieces.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.resolve(__dirname, '../../vendor/pi-sdk-integration');

async function exists(p) {
  try { await fs.access(p); return true; } catch { return false; }
}

async function readText(p) {
  try { return await fs.readFile(p, 'utf8'); } catch { return null; }
}

/** SoloHost compliance middleware (ESM-friendly string for product apps). */
export function solohostComplianceMiddlewareSource() {
  return `/**
 * SoloHost + Pi Browser compliance (App Builder).
 */
function applyPiSoloHostCompliance(app) {
  app.use(function (req, res, next) {
    try { res.removeHeader('X-Frame-Options'); } catch (_) {}
    res.setHeader(
      'Content-Security-Policy',
      "frame-ancestors 'self' https://sandbox.minepi.com https://*.pinet.com https://app-cdn.minepi.com"
    );
    next();
  });
  app.get('/validation-key.txt', function (req, res) {
    var key = process.env.PI_VALIDATION_KEY || '';
    res.status(200).type('text/plain; charset=utf-8').send(String(key));
  });
  return app;
}

function listenOptions() {
  return {
    port: Number(process.env.PORT || 8080),
    host: process.env.HOST || '0.0.0.0',
  };
}

module.exports = { applyPiSoloHostCompliance, listenOptions };
`;
}

const PI_ENV_BLOCK = `
# ── Pi Network (server only — never expose PI_API_KEY to the browser) ──
HOST=0.0.0.0
PORT=8080
PI_API_KEY=
PI_VALIDATION_KEY=
PI_SANDBOX=true
PI_API_BASE=https://api.minepi.com/v2
`;

/** Visible login UI + bootstrap script injected into product HTML. */
function piUiSnippet() {
  return `
<!-- PI_SDK_UI_START (App Builder — do not remove) -->
<style>
  #pi-login-btn,#pi-user-chip{
    display:inline-flex;align-items:center;gap:6px;
    border:0;border-radius:8px;padding:6px 12px;font-size:13px;font-weight:600;
    cursor:pointer;line-height:1.2;
  }
  #pi-login-btn{background:#7b2cbf;color:#fff}
  #pi-login-btn:hover{filter:brightness(1.08)}
  #pi-login-btn:disabled{opacity:.6;cursor:wait}
  #pi-user-chip{background:rgba(0,0,0,.15);color:inherit}
  #pi-auth-toast{
    position:fixed;left:50%;bottom:24px;transform:translateX(-50%);
    background:#111;color:#fff;padding:10px 16px;border-radius:10px;
    font-size:13px;z-index:9999;display:none;max-width:90vw;
  }
</style>
<script src="https://sdk.minepi.com/pi-sdk.js"></script>
<script src="/pi-connector.js"></script>
<script>
(function () {
  var sandbox = true;
  try {
    if (window.__PI_SANDBOX__ === false) sandbox = false;
  } catch (_) {}
  var pi = null;
  function toast(msg) {
    var el = document.getElementById('pi-auth-toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pi-auth-toast';
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.style.display = 'block';
    setTimeout(function () { el.style.display = 'none'; }, 3500);
  }
  function setLoggedIn(user) {
    var btn = document.getElementById('pi-login-btn');
    var chip = document.getElementById('pi-user-chip');
    if (btn) btn.style.display = 'none';
    if (chip) {
      chip.style.display = 'inline-flex';
      chip.textContent = '@' + (user && user.username ? user.username : 'Pioneer');
    }
    try { window.dispatchEvent(new CustomEvent('pi:authenticated', { detail: user })); } catch (_) {}
  }
  async function doLogin() {
    var btn = document.getElementById('pi-login-btn');
    if (btn) { btn.disabled = true; btn.textContent = '…'; }
    try {
      if (!pi) pi = new PiConnector({ sandbox: sandbox, backendBase: '/api/pi' });
      var user = await pi.authenticate();
      setLoggedIn(user);
      toast((document.documentElement.lang || '').indexOf('vi') === 0
        ? ('Đã đăng nhập: @' + user.username)
        : ('Signed in: @' + user.username));
      window.__piUser = user;
      window.__pi = pi;
    } catch (err) {
      console.error('[Pi] login failed', err);
      toast((err && err.message) ? err.message : 'Pi login failed');
      if (btn) {
        btn.disabled = false;
        btn.textContent = (document.documentElement.lang || '').indexOf('vi') === 0
          ? 'Đăng nhập Pi' : 'Sign in with Pi';
      }
    }
  }
  function ensureUi() {
    if (document.getElementById('pi-login-btn')) return;
    var host = document.querySelector('header .flex.items-center.space-x-3.mt-2, header .flex.items-center, header, nav, body');
    var wrap = document.createElement('div');
    wrap.id = 'pi-auth-bar';
    wrap.style.cssText = 'display:inline-flex;align-items:center;gap:8px;margin-left:8px';
    wrap.innerHTML =
      '<button type="button" id="pi-login-btn">' +
        ((document.documentElement.lang || '').indexOf('vi') === 0 ? 'Đăng nhập Pi' : 'Sign in with Pi') +
      '</button>' +
      '<span id="pi-user-chip" style="display:none"></span>';
    // Prefer right side of header
    var headerRight = document.querySelector('header .flex.items-center.space-x-3.mt-2, header > div > div:last-child');
    if (headerRight) headerRight.appendChild(wrap);
    else if (host) host.appendChild(wrap);
    else document.body.insertBefore(wrap, document.body.firstChild);
    document.getElementById('pi-login-btn').addEventListener('click', doLogin);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', ensureUi);
  } else {
    ensureUi();
  }
  window.piLogin = doLogin;
})();
</script>
<!-- PI_SDK_UI_END -->
`;
}

/** CJS mount helper for classic Express server.js apps */
function mountPiServerSnippet() {
  return `
// --- PI_SDK_MOUNT_START (App Builder) ---
try {
  const { applyPiSoloHostCompliance } = require('./server/pi-solohost-compliance');
  applyPiSoloHostCompliance(app);
} catch (e) {
  console.warn('[Pi] compliance middleware not loaded', e && e.message);
}
try {
  const createPiRouter = require('./server/pi-routes');
  const apiKey = process.env.PI_API_KEY;
  if (apiKey) {
    app.use('/api/pi', typeof createPiRouter === 'function' ? createPiRouter({ apiKey }) : createPiRouter);
  } else {
    console.warn('[Pi] PI_API_KEY not set — /api/pi routes disabled until configured');
    app.use('/api/pi', (req, res) => res.status(503).json({ error: 'PI_API_KEY not configured on server' }));
  }
} catch (e) {
  console.warn('[Pi] routes not mounted', e && e.message);
}
// --- PI_SDK_MOUNT_END ---
`;
}

/**
 * Inject visible Pi login UI into HTML if missing.
 */
async function injectHtmlUi(htmlPath) {
  let html = await readText(htmlPath);
  if (!html) return false;
  if (html.includes('PI_SDK_UI_START') || html.includes('id="pi-login-btn"')) {
    // Ensure scripts exist even if button was hand-written
    if (!html.includes('sdk.minepi.com/pi-sdk.js')) {
      html = html.replace(/<\/head>/i, '  <script src="https://sdk.minepi.com/pi-sdk.js"></script>\n</head>');
    }
    if (!html.includes('/pi-connector.js')) {
      html = html.replace(/<\/head>/i, '  <script src="/pi-connector.js"></script>\n</head>');
    }
    await fs.writeFile(htmlPath, html, 'utf8');
    return true;
  }
  const snippet = piUiSnippet();
  if (/<\/body>/i.test(html)) {
    html = html.replace(/<\/body>/i, snippet + '\n</body>');
  } else {
    html += '\n' + snippet;
  }
  await fs.writeFile(htmlPath, html, 'utf8');
  return true;
}

/**
 * Mount Pi routes + compliance into server entry if missing.
 */
async function injectServerMount(serverPath) {
  let src = await readText(serverPath);
  if (!src) return false;
  if (src.includes('PI_SDK_MOUNT_START') || /app\.use\(\s*['"]\/api\/pi['"]/.test(src)) {
    return false;
  }
  // Prefer after express() / const app =
  const mount = mountPiServerSnippet();
  if (/app\.use\(express\.json\(\)\)/.test(src)) {
    src = src.replace(/app\.use\(express\.json\(\)\);?/, (m) => m + '\n' + mount);
  } else if (/const app = express\(\)/.test(src)) {
    src = src.replace(/const app = express\(\);?/, (m) => m + '\n' + mount);
  } else if (/app\.listen\(/.test(src)) {
    src = src.replace(/app\.listen\(/, mount + '\napp.listen(');
  } else {
    src += '\n' + mount;
  }
  // Remove dead commented pi-auth stubs that confuse users
  src = src.replace(/\/\/\s*Initialize Pi authentication[\s\S]{0,200}?\/\/[^\n]*piAuth[^\n]*\n/g, '');
  src = src.replace(/\/\/\s*const piAuth = require\(['"]pi-auth['"]\);[^\n]*\n/g, '');
  src = src.replace(/\/\/\s*app\.use\(piAuth\.initialize\(\)\);[^\n]*\n/g, '');
  await fs.writeFile(serverPath, src, 'utf8');
  return true;
}

/**
 * Verify integration is complete — used by tests and Builder verify step.
 * @returns {{ ok: boolean, missing: string[], checks: object }}
 */
export async function verifyPiIntegration(sourceDir) {
  const root = path.resolve(sourceDir);
  const missing = [];
  const checks = {};

  const mustFiles = [
    ['public/pi-connector.js', 'frontend connector'],
    ['server/pi-routes.js', 'backend routes'],
    ['server/pi-service.js', 'backend service'],
    ['server/pi-solohost-compliance.js', 'SoloHost compliance'],
  ];
  for (const [rel, label] of mustFiles) {
    const ok = await exists(path.join(root, rel));
    checks[rel] = ok;
    if (!ok) missing.push(label + ' (' + rel + ')');
  }

  // HTML must expose login button or PI_SDK_UI marker
  const htmlCandidates = ['public/index.html', 'index.html', 'public/app.html'];
  let htmlOk = false;
  for (const rel of htmlCandidates) {
    const t = await readText(path.join(root, rel));
    if (!t) continue;
    if (t.includes('pi-login-btn') || t.includes('PI_SDK_UI_START') || /Sign in with Pi|Đăng nhập Pi/i.test(t)) {
      htmlOk = true;
      checks.htmlUi = rel;
      break;
    }
  }
  if (!htmlOk) {
    missing.push('visible Pi login button in HTML');
    checks.htmlUi = false;
  }

  // Server must mount /api/pi
  const serverCandidates = ['server.js', 'src/server.js', 'app.js', 'index.js'];
  let serverOk = false;
  for (const rel of serverCandidates) {
    const t = await readText(path.join(root, rel));
    if (!t) continue;
    if (t.includes('/api/pi') || t.includes('PI_SDK_MOUNT_START') || t.includes('createPiRouter')) {
      serverOk = true;
      checks.serverMount = rel;
      break;
    }
  }
  if (!serverOk) {
    missing.push('server mount of /api/pi');
    checks.serverMount = false;
  }

  // Env example
  const env = await readText(path.join(root, '.env.example'));
  checks.envExample = !!(env && /PI_API_KEY/.test(env));
  if (!checks.envExample) missing.push('.env.example with PI_API_KEY');

  return { ok: missing.length === 0, missing, checks };
}

/**
 * Full inject for a product source tree.
 */
export async function ensurePiIntegration(sourceDir, { force = false } = {}) {
  const written = [];
  const root = path.resolve(sourceDir);

  const copies = [
    ['frontend/pi-connector.js', 'public/pi-connector.js'],
    ['frontend/pi-share.js', 'public/pi-share.js'],
    ['backend/pi-service.js', 'server/pi-service.js'],
    ['backend/pi-routes.js', 'server/pi-routes.js'],
    ['examples/minimal-usage.html', 'public/pi-minimal-example.html'],
    ['docs/user-setup-guide.md', 'docs/pi-setup-guide.md'],
    ['docs/user-setup-guide-vi.md', 'docs/pi-setup-guide-vi.md'],
  ];

  for (const [relSrc, relDest] of copies) {
    const src = path.join(VENDOR, relSrc);
    const dest = path.join(root, relDest);
    if (!(await exists(src))) continue;
    if (force || !(await exists(dest))) {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.copyFile(src, dest);
      written.push(relDest);
    }
  }

  const complianceDest = path.join(root, 'server/pi-solohost-compliance.js');
  if (force || !(await exists(complianceDest))) {
    await fs.mkdir(path.dirname(complianceDest), { recursive: true });
    await fs.writeFile(complianceDest, solohostComplianceMiddlewareSource(), 'utf8');
    written.push('server/pi-solohost-compliance.js');
  }

  // Env
  const envExample = path.join(root, '.env.example');
  if (await exists(envExample)) {
    let cur = await fs.readFile(envExample, 'utf8');
    if (!/PI_API_KEY/.test(cur)) {
      cur = cur.trimEnd() + '\n' + PI_ENV_BLOCK;
      await fs.writeFile(envExample, cur, 'utf8');
      written.push('.env.example (PI block)');
    }
  } else {
    await fs.writeFile(envExample, PI_ENV_BLOCK.trimStart(), 'utf8');
    written.push('.env.example');
  }

  // Always ensure visible UI + server mount (the failure mode of Sofi POS)
  for (const rel of ['public/index.html', 'index.html']) {
    const p = path.join(root, rel);
    if (await exists(p)) {
      if (await injectHtmlUi(p)) written.push(rel + ' (Pi UI)');
      break;
    }
  }
  for (const rel of ['server.js', 'src/server.js', 'app.js', 'index.js']) {
    const p = path.join(root, rel);
    if (await exists(p)) {
      if (await injectServerMount(p)) written.push(rel + ' (Pi mount)');
      break;
    }
  }

  // README
  const readmeDest = path.join(root, 'docs/PI_INTEGRATION.md');
  if (force || !(await exists(readmeDest))) {
    await fs.mkdir(path.dirname(readmeDest), { recursive: true });
    await fs.writeFile(readmeDest, `# Pi Integration

1. Set \`PI_API_KEY\` in SoloHost env (from Pi Developer Portal).
2. \`PI_SANDBOX=true\` for Testnet.
3. Open app → click **Sign in with Pi** / **Đăng nhập Pi**.
4. Paid features unlock only after \`/api/pi/payments/complete\` succeeds.

Checklist: login button visible, /api/pi mounted, validation-key.txt, no PI_API_KEY in frontend.
`, 'utf8');
    written.push('docs/PI_INTEGRATION.md');
  }

  return written;
}

export function getVendorPiSdkRoot() {
  return VENDOR;
}

export default {
  ensurePiIntegration,
  verifyPiIntegration,
  getVendorPiSdkRoot,
  solohostComplianceMiddlewareSource,
};
